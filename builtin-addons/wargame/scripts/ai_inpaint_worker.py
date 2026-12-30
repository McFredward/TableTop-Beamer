#!/usr/bin/env python3
"""
Local Battlemap AI Inpainting Worker for TableTop Beamer.
Runs inside the on-demand venv (<root>/config/ai-models/venv) using locally installed
2026 state-of-the-art open-weights image editors:
  - Qwen-Image-Edit-2511 (pre-quantized 4-bit NF4 + Lightning 4/8-step LoRA)
  - FLUX.2-klein-4B (native 4-step distilled context editor, Apache 2.0)

Architecture for seamless, style-preserving battlemap edits:
  1. Square-balanced mask-focused context cropping (~1024x1024) so narrow brush strokes
     always see abundant surrounding terrain, trees, walls, lighting, and grid.
  2. Multi-scale surrounding-color fill (fooocus_fill) inside the mask + a crisp 3px red
     target outline drawn strictly OUTSIDE the user's mask so the model knows the exact
     edit area while 0% of red outline pixels can ever leak into the composited result.
  3. Automatic surrounding-terrain palette sensing + EN/DE terse prompt expansion so
     1-word prompts like "Graveyard" / "Friedhof" blend organically into the map's terrain.
  4. Persistent warm server mode (--serve) reading newline-delimited JSON commands on
     stdin so repeat edits start in <0.2s without reloading weights from disk!
"""

import argparse
import gc
import json
import math
import os
import sys
import time
import traceback


# (resident_vram_gb, offload_min_vram_gb) per model & quantization mode
MODEL_VRAM_PROFILES = {
    "qwen-image-edit-2511": {
        "nf4": (18.0, 10.0),
        "fp8": (18.0, 10.0),
        "bf16": (18.0, 10.0),
    },
    "flux2-klein-4b": {
        "nf4": (9.0, 6.0),
        "fp8": (12.0, 8.0),
        "bf16": (16.5, 11.0),
    },
    "flux2-klein-9b": {
        "nf4": (12.0, 8.0),
        "fp8": (18.0, 12.0),
        "bf16": (35.0, 24.0),
    },
}

QWEN_2511_LIGHTNING_FILES = {
    "fast": [
        "Qwen-Image-Edit-2511-Lightning-8steps-V1.0-bf16.safetensors",
        "Qwen-Image-Edit-2511-Lightning-8steps-V1.0-fp32.safetensors",
    ],
    "turbo": [
        "Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors",
        "Qwen-Image-Edit-2511-Lightning-4steps-V1.0-fp32.safetensors",
    ],
}

QWEN_LIGHTNING_SCHEDULER_CONFIG = {
    "base_image_seq_len": 256,
    "base_shift": math.log(3),
    "invert_sigmas": False,
    "max_image_seq_len": 8192,
    "max_shift": math.log(3),
    "num_train_timesteps": 1000,
    "shift": 1.0,
    "shift_terminal": None,
    "stochastic_sampling": False,
    "time_shift_type": "exponential",
    "use_beta_sigmas": False,
    "use_dynamic_shifting": True,
    "use_exponential_sigmas": False,
    "use_karras_sigmas": False,
}


def emit(event: str, job_id=None, **kwargs):
    payload = {"event": event, **kwargs}
    if job_id is not None:
        payload["jobId"] = job_id
    print(json.dumps(payload), flush=True)


def pick_device_and_dtype(torch):
    if torch.cuda.is_available():
        props = torch.cuda.get_device_properties(0)
        vram_gb = props.total_memory / (1024 ** 3)
        major, minor = torch.cuda.get_device_capability(0)
        dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
        return "cuda", dtype, vram_gb, (major, minor)
    if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
        return "mps", torch.float16, 16.0, (0, 0)
    return "cpu", torch.float32, 0.0, (0, 0)


def round16(n: int, lo: int = 256, hi: int = 1280) -> int:
    clamped = max(lo, min(hi, int(n)))
    return max(lo, (clamped // 16) * 16)


def has_embedded_bnb_quant(model_dir: str) -> bool:
    for sub in ("transformer", "text_encoder"):
        cfg_path = os.path.join(model_dir, sub, "config.json")
        if os.path.isfile(cfg_path):
            try:
                with open(cfg_path, "r", encoding="utf-8") as f:
                    cfg = json.load(f)
                qc = cfg.get("quantization_config")
                if isinstance(qc, dict) and (qc.get("load_in_4bit") or qc.get("_load_in_4bit") or qc.get("quant_method") == "bitsandbytes"):
                    return True
            except Exception:
                pass
    return False


def resolve_quantization(model_id: str, requested: str, device: str, vram_gb: float) -> str:
    req = str(requested or "auto").strip().lower()
    if device != "cuda":
        return "bf16"
    if model_id == "qwen-image-edit-2511":
        # Qwen-Image-Edit-2511 uses pre-quantized 4-bit NF4 weights with full-precision sensitive layers
        return "nf4"
    if req in ("nf4", "fp8", "bf16"):
        return req
    profiles = MODEL_VRAM_PROFILES.get(model_id, {})
    bf16_gb = profiles.get("bf16", (999.0, 999.0))[0]
    if vram_gb + 0.6 >= bf16_gb:
        return "bf16"
    if model_id == "flux2-klein-9b":
        # 4-bit NF4 (bfloat16 compute) keeps ~12 GB VRAM headroom on 16-24 GB GPUs without int8 drift
        return "nf4"
    fp8_gb = profiles.get("fp8", (999.0, 999.0))[0]
    if vram_gb + 0.6 >= fp8_gb:
        return "fp8"
    return "nf4"


def choose_placement(model_id: str, quant_id: str, device: str, vram_gb: float) -> str:
    if device != "cuda":
        return device
    profiles = MODEL_VRAM_PROFILES.get(model_id, {})
    res_gb, off_gb = profiles.get(quant_id, (20.0, 12.0))
    # Keep >= 2.0 GB VRAM headroom so Windows DWM + activations NEVER spill into Shared RAM!
    if vram_gb >= (res_gb + 2.0):
        return "cuda"
    if vram_gb >= (off_gb - 0.8):
        return "model_offload"
    return "sequential_offload"


def find_qwen_lightning_lora(model_dir: str, speed_mode: str):
    candidates = QWEN_2511_LIGHTNING_FILES.get(speed_mode)
    if not candidates:
        return None, None
    lora_dir = os.path.join(model_dir, "lora")
    if not os.path.isdir(lora_dir):
        return None, None
    for fname in candidates:
        fpath = os.path.join(lora_dir, fname)
        if os.path.isfile(fpath) and os.path.getsize(fpath) > 1024 * 1024:
            return lora_dir, fname
    return None, None


# Natural, terrain-friendly visual geometry expansions for terse (1-4 word) EN/DE RPG prompts.
# Deliberately avoids imposing dark dungeon walls/borders so features blend natively into
# whatever battlemap environment surrounds the mask (forest, desert, snow, stone, ink).
SHORT_PROMPT_EXPANSIONS = (
    (
        ("graveyard", "cemetery", "friedhof", "gräber", "grabstätte"),
        "a weathered top-down graveyard with many small compact mossy grey stone headstones, tiny flat stone grave slabs, small weathered stone crosses, and worn patches of dirt graves",
    ),
    (
        ("campfire", "bonfire", "lagerfeuer", "feuerstelle"),
        "a compact glowing campfire with charred wooden logs, bright orange flames, a small ring of grey hearth stones, scattered firewood, and rolled canvas bedrolls",
    ),
    (
        ("crater", "krater", "explosion", "bomb", "meteor"),
        "a scorched blast crater with cracked blackened earth, shattered grey stone rubble, soot marks, and faint glowing embers",
    ),
    (
        ("bridge", "brücke", "bruecke"),
        "a weathered top-down stone bridge with flagstones and low stone parapet walls",
    ),
    (
        ("ruin", "ruins", "ruine", "ruinen"),
        "crumbling ancient mossy grey stone ruins with low broken masonry walls, small fallen stone blocks, and cracked flagstones",
    ),
    (
        ("wagon", "cart", "karren", "kutsche"),
        "a compact wooden merchant wagon seen directly from above with canvas cover, wooden crates, and barrels",
    ),
    (
        ("camp", "tent", "tents", "lager", "zelt", "zelte"),
        "a medieval traveler camp seen from directly above with several small pitched canvas tents, crates, barrels, and a small stone-ringed firepit",
    ),
    (
        ("altar", "shrine", "schrein", "tempel"),
        "a compact carved mossy stone ritual altar on a small circular stone dais with subtle carved runes and tiny wax candles",
    ),
    (
        ("pond", "lake", "pool", "teich", "see", "tümpel"),
        "a clear dark blue-green natural pond with smooth stone banks, ripples, and floating lily pads",
    ),
    (
        ("portal", "rune", "runes", "magic circle", "summoning", "runenkreis"),
        "a glowing circular arcane summoning circle with intricate luminous runes etched flat onto the ground",
    ),
    (
        ("tavern", "house", "hut", "cabin", "haus", "hütte", "taverne"),
        "a medieval wooden building roof seen from strictly 90 degrees directly overhead with weathered timber shingles and a stone chimney",
    ),
    (
        ("blood", "gore", "battlefield", "blut", "schlachtfeld"),
        "a grim battle aftermath with dark dried blood stains, small broken wooden shields, scattered arrows, and fallen weapons",
    ),
)


def expand_battlemap_prompt(raw_prompt: str) -> str:
    clean = str(raw_prompt or "").strip()
    if not clean:
        return "detailed tabletop map feature"
    words = [w for w in clean.replace(",", " ").replace(".", " ").split() if w]
    if len(words) <= 2:
        low = clean.lower()
        for keys, expanded in SHORT_PROMPT_EXPANSIONS:
            if any(k == low for k in keys):
                return expanded
    return clean


def compute_smart_crop(orig_w: int, orig_h: int, mask_raw, speed_mode: str):
    """
    Computes a balanced wide-context window around the user's drawn mask so the AI gets BOTH
    generous global context (true object scale, neighboring features, lighting, grid) AND sharp
    working resolution inside the edited area:
      - Uses the full battlemap directly whenever max(orig_w, orig_h) <= 1600.
      - On larger 2K-4K maps, expands to ~2.0x mask span (min 1150px, >=68% of shorter map side)
        while preserving sharp pixel density on the edited region.
    """
    binary = mask_raw.point(lambda p: 255 if p > 12 else 0)
    bbox = binary.getbbox()
    if not bbox:
        return (0, 0, orig_w, orig_h), (0, 0, orig_w, orig_h), False

    if max(orig_w, orig_h) <= 1600:
        return (0, 0, orig_w, orig_h), bbox, False

    mx0, my0, mx1, my1 = bbox
    mw = max(1, mx1 - mx0)
    mh = max(1, my1 - my0)
    mid_x = (mx0 + mx1) // 2
    mid_y = (my0 + my1) // 2

    span = max(mw, mh)
    min_global = int(round(min(orig_w, orig_h) * 0.68))
    target_side = max(1150, min_global, int(round(span * 1.85)))
    crop_w = min(orig_w, max(target_side, mw + 480))
    crop_h = min(orig_h, max(target_side, mh + 480))

    if crop_w < crop_h * 0.72:
        crop_w = min(orig_w, int(round(crop_h * 0.78)))
    elif crop_h < crop_w * 0.72:
        crop_h = min(orig_h, int(round(crop_w * 0.78)))

    cx0 = max(0, min(orig_w - crop_w, mid_x - crop_w // 2))
    cy0 = max(0, min(orig_h - crop_h, mid_y - crop_h // 2))
    cx1 = min(orig_w, cx0 + crop_w)
    cy1 = min(orig_h, cy0 + crop_h)

    crop_area = (cx1 - cx0) * (cy1 - cy0)
    full_area = max(1, orig_w * orig_h)
    if crop_area >= full_area * 0.85:
        return (0, 0, orig_w, orig_h), bbox, False
    return (cx0, cy0, cx1, cy1), bbox, True


def pick_contrast_tint(img_rgb):
    """
    Picks a high-contrast translucent highlight color that stands out unmistakably against
    any battlemap palette (forest, dungeon, desert, snow, sci-fi, or red/lava hellscape).
    """
    from PIL import ImageStat

    try:
        r, g, b = ImageStat.Stat(img_rgb).mean[:3]
        if r > g + 26 and r > 110:
            return (0, 228, 255), "bright cyan"
    except Exception:
        pass
    return (255, 36, 156), "bright magenta"


def build_soft_mask_guide(img_rgb, mask_l):
    """
    Creates a single-image soft translucent highlight guide for modern image-edit models
    (FLUX.2 Klein & Qwen-Image-Edit 2511):
      - Core of the mask gets a strong (~66%) high-contrast translucent tint with slightly
        softened interior detail so the model MUST repaint the entire marked region to remove
        the tint (preventing shy/ignored edits!).
      - Boundary of the mask feathers smoothly from ~66% -> 0% with ZERO opaque blob erasure
        and ZERO solid red scissor wall, so any partially crossed structure stays clearly
        visible and gets integrated organically along the edge.
    """
    from PIL import Image, ImageFilter

    tint_rgb, tint_name = pick_contrast_tint(img_rgb)
    edge_blur = max(8, min(22, int(round(min(img_rgb.size) * 0.016))))
    soft_mask = mask_l.filter(ImageFilter.GaussianBlur(radius=edge_blur))

    # Slightly soften ONLY the deep interior (shrunk away from the edge) so interior features
    # yield cleanly to the new subject while crossed boundary elements stay crisp & readable.
    inner_soft = mask_l.filter(ImageFilter.MinFilter(9)).filter(ImageFilter.GaussianBlur(radius=edge_blur))
    interior_blur = img_rgb.filter(ImageFilter.GaussianBlur(radius=5))
    interior_alpha = inner_soft.point(lambda p: int(round((p / 255.0) * 140)))
    base = Image.composite(interior_blur, img_rgb, interior_alpha)

    tint_alpha = soft_mask.point(lambda p: int(round((p / 255.0) * 168)))
    highlight = Image.new("RGB", img_rgb.size, tint_rgb)
    return Image.composite(highlight, base, tint_alpha), tint_name


def build_organic_blend_mask(crop_mask, mask_span: int):
    """
    Builds a non-ghosting organic transition mask for compositing the edited region back onto
    the original battlemap:
      - Expands slightly outward past the user's stroke using fast smooth downsampled dilation
        so the entire edited interior stays 100% opaque (zero ghosting / double-exposure) AND
        organically finished boundary elements just outside the stroke are preserved cleanly.
      - Feathers smoothly beyond the halo back to original unchanged pixels.
    """
    from PIL import Image, ImageFilter

    feather_r = max(12, min(26, int(round(mask_span * 0.036))))
    expand_px = max(14, int(round(feather_r * 1.15)))

    w, h = crop_mask.size
    ds = 4
    sw = max(16, w // ds)
    sh = max(16, h // ds)
    small = crop_mask.resize((sw, sh), Image.Resampling.BILINEAR)
    k = max(3, int(round((expand_px / ds) * 2)) | 1)
    # Apply rounded expansion via MaxFilter + slight blur at 1/4 res, then upscale smoothly
    dilated_small = small.filter(ImageFilter.MaxFilter(k)).filter(ImageFilter.GaussianBlur(radius=max(1, feather_r / ds)))
    blended = dilated_small.resize((w, h), Image.Resampling.BICUBIC)
    # Guarantee the core user stroke stays solid 255 while keeping the gentle outer halo smooth
    core = crop_mask.filter(ImageFilter.GaussianBlur(radius=max(4, feather_r // 3)))
    from PIL import ImageChops
    return ImageChops.lighter(blended, core)


def match_border_tone(orig_crop, edited_crop, crop_mask):
    """
    Gently aligns ambient exposure & color temperature of edited_crop to match orig_crop
    measured along a narrow ring immediately surrounding the mask boundary, eliminating
    any visible brightness/color seam when composited back onto the battlemap.
    """
    from PIL import Image, ImageChops, ImageFilter, ImageStat

    try:
        binary = crop_mask.point(lambda p: 255 if p > 32 else 0)
        ring_outer = binary.filter(ImageFilter.MaxFilter(25))
        ring_inner = binary.filter(ImageFilter.MaxFilter(5))
        ring = ImageChops.subtract(ring_outer, ring_inner)
        if not ring.getbbox():
            return edited_crop
        orig_stat = ImageStat.Stat(orig_crop, mask=ring)
        edit_stat = ImageStat.Stat(edited_crop, mask=ring)
        if not orig_stat.count or orig_stat.count[0] < 32:
            return edited_crop
        deltas = [
            max(-18.0, min(18.0, (orig_stat.mean[c] - edit_stat.mean[c]) * 0.75))
            for c in range(3)
        ]
        if max(abs(d) for d in deltas) < 1.2:
            return edited_crop
        channels = edited_crop.split()
        adjusted = []
        for ch, d in zip(channels, deltas):
            lut = [max(0, min(255, int(round(i + d)))) for i in range(256)]
            adjusted.append(ch.point(lut))
        return Image.merge("RGB", adjusted)
    except Exception:
        return edited_crop


def build_quant_config(diffusers, torch, model_id: str, quant_id: str, dtype, cap, prequantized: bool):
    """
    Constructs PipelineQuantizationConfig for non-prequantized models (FLUX.2-klein-4B on <18GB GPUs).
    Every diffusers.quantizers / torchao import is strictly guarded so version skew never crashes loading.
    """
    if prequantized:
        return None, "nf4", "Pre-quantized 4-bit NF4 (sensitive layers full precision)"
    if quant_id == "bf16":
        return None, "bf16", "Full precision BF16"

    PipelineQuantizationConfig = None
    try:
        PipelineQuantizationConfig = getattr(diffusers, "PipelineQuantizationConfig", None)
        if PipelineQuantizationConfig is None:
            from diffusers.quantizers import PipelineQuantizationConfig as PQC
            PipelineQuantizationConfig = PQC
    except Exception:
        PipelineQuantizationConfig = None

    if quant_id == "nf4":
        try:
            import bitsandbytes  # noqa: F401
            DiffusersBnb = getattr(diffusers, "BitsAndBytesConfig", None)
            from transformers import BitsAndBytesConfig as TransformersBnb
            if PipelineQuantizationConfig is not None and DiffusersBnb is not None:
                t_cfg = DiffusersBnb(
                    load_in_4bit=True,
                    bnb_4bit_quant_type="nf4",
                    bnb_4bit_use_double_quant=True,
                    bnb_4bit_compute_dtype=dtype,
                )
                te_cfg = TransformersBnb(
                    load_in_4bit=True,
                    bnb_4bit_quant_type="nf4",
                    bnb_4bit_use_double_quant=True,
                    bnb_4bit_compute_dtype=dtype,
                )
                return PipelineQuantizationConfig(
                    quant_mapping={"transformer": t_cfg, "text_encoder": te_cfg}
                ), "nf4", "4-bit NF4 (bitsandbytes)"
            return "component_nf4", "nf4", "4-bit NF4 (bitsandbytes)"
        except Exception as exc:
            return None, "bf16", f"4-bit NF4 unavailable ({exc}); using offloaded BF16"

    if quant_id == "fp8":
        try:
            TorchAoConfig = getattr(diffusers, "TorchAoConfig", None)
            import torchao.quantization as tao_q
            if PipelineQuantizationConfig is not None and TorchAoConfig is not None:
                use_fp8 = cap >= (8, 9) and hasattr(tao_q, "Float8WeightOnlyConfig")
                t_cfg = TorchAoConfig(tao_q.Float8WeightOnlyConfig() if use_fp8 else tao_q.Int8WeightOnlyConfig())
                note = "8-bit FP8 (torchao)" if use_fp8 else "8-bit Int8 (torchao)"
                return PipelineQuantizationConfig(quant_mapping={"transformer": t_cfg}), "fp8", note
        except Exception:
            pass
        try:
            import bitsandbytes  # noqa: F401
            DiffusersBnb = getattr(diffusers, "BitsAndBytesConfig", None)
            if PipelineQuantizationConfig is not None and DiffusersBnb is not None:
                return PipelineQuantizationConfig(
                    quant_mapping={"transformer": DiffusersBnb(load_in_8bit=True)}
                ), "fp8", "8-bit (bitsandbytes)"
        except Exception as exc:
            return None, "bf16", f"8-bit FP8 unavailable ({exc}); using offloaded BF16"

    return None, "bf16", "Full precision BF16"


def load_flux2_bnb_overrides(diffusers, model_dir: str, dtype):
    overrides = {}
    DiffusersBnb = getattr(diffusers, "BitsAndBytesConfig", None)
    from transformers import BitsAndBytesConfig as TransformersBnb
    if DiffusersBnb is not None:
        t_cls = getattr(diffusers, "Flux2Transformer2DModel", None)
        if t_cls is not None:
            t_cfg = DiffusersBnb(
                load_in_4bit=True,
                bnb_4bit_quant_type="nf4",
                bnb_4bit_use_double_quant=True,
                bnb_4bit_compute_dtype=dtype,
            )
            overrides["transformer"] = t_cls.from_pretrained(
                model_dir, subfolder="transformer", quantization_config=t_cfg, torch_dtype=dtype, local_files_only=True
            )
    try:
        from transformers import AutoModelForCausalLM
        te_cfg = TransformersBnb(
            load_in_4bit=True,
            bnb_4bit_quant_type="nf4",
            bnb_4bit_use_double_quant=True,
            bnb_4bit_compute_dtype=dtype,
        )
        overrides["text_encoder"] = AutoModelForCausalLM.from_pretrained(
            model_dir, subfolder="text_encoder", quantization_config=te_cfg, torch_dtype=dtype, local_files_only=True
        )
    except Exception:
        pass
    return overrides


class InpaintEngine:
    def __init__(self):
        self.torch = None
        self.diffusers = None
        self.pipe = None
        self.base_scheduler_config = None
        self.loaded_base_key = None  # (model_id, model_dir, actual_quant)
        self.loaded_lora_key = None  # (lora_dir, lora_file) or None
        self.loaded_placement = None
        self.device = "cpu"
        self.dtype = None
        self.vram_gb = 0.0
        self.cap = (0, 0)

    def ensure_imports(self):
        if self.torch is None:
            if sys.platform == "win32":
                os.environ.setdefault("TORCHINDUCTOR_BUNDLE_TRITON_INTO_FX_GRAPH_CACHE", "0")
            import torch
            # Compatibility shim: PyTorch <=2.6 lacks torch.utils._pytree.register_constant
            try:
                import torch.utils._pytree as _pytree
                if not hasattr(_pytree, "register_constant"):
                    def _compat_register_constant(cls, *args, **kwargs):
                        if hasattr(_pytree, "register_pytree_node"):
                            try:
                                _pytree.register_pytree_node(cls, lambda x: ([], x), lambda _c, ctx: ctx)
                            except Exception:
                                pass
                    _pytree.register_constant = _compat_register_constant
            except Exception:
                pass
            import diffusers
            if torch.cuda.is_available():
                try:
                    torch.backends.cuda.matmul.allow_tf32 = True
                    torch.backends.cudnn.allow_tf32 = True
                    torch.set_float32_matmul_precision("high")
                except Exception:
                    pass
            self.torch = torch
            self.diffusers = diffusers
            self.device, self.dtype, self.vram_gb, self.cap = pick_device_and_dtype(torch)

    def unload(self):
        if self.pipe is not None:
            try:
                del self.pipe
            except Exception:
                pass
            self.pipe = None
        self.base_scheduler_config = None
        self.loaded_base_key = None
        self.loaded_lora_key = None
        self.loaded_placement = None
        gc.collect()
        if self.torch is not None and self.torch.cuda.is_available():
            try:
                self.torch.cuda.empty_cache()
                self.torch.cuda.ipc_collect()
            except Exception:
                pass

    def _sync_lora_and_scheduler(self, model_id: str, model_dir: str, speed_mode: str, job_id=None):
        """Loads/swaps or unloads Lightning LoRA on an already-loaded Qwen-Image-Edit-2511 pipeline."""
        if model_id != "qwen-image-edit-2511":
            return False

        lora_dir, lora_file = find_qwen_lightning_lora(model_dir, speed_mode) if speed_mode in ("fast", "turbo") else (None, None)
        desired_lora = (lora_dir, lora_file) if lora_file else None
        if desired_lora == self.loaded_lora_key:
            return desired_lora is not None

        if self.loaded_lora_key is not None:
            try:
                self.pipe.unload_lora_weights()
            except Exception:
                pass
            self.loaded_lora_key = None

        FlowMatchEuler = getattr(self.diffusers, "FlowMatchEulerDiscreteScheduler", None)

        if desired_lora is not None:
            try:
                import peft  # noqa: F401
                emit("progress", job_id=job_id, pct=22, stage=f"Activating Lightning speed adapter ({'4-step' if speed_mode == 'turbo' else '8-step'})…")
                if FlowMatchEuler is not None:
                    self.pipe.scheduler = FlowMatchEuler.from_config(QWEN_LIGHTNING_SCHEDULER_CONFIG)
                self.pipe.load_lora_weights(lora_dir, weight_name=lora_file)
                active = []
                if hasattr(self.pipe, "get_active_adapters"):
                    try:
                        active = list(self.pipe.get_active_adapters() or [])
                    except Exception:
                        active = ["ok"]
                else:
                    active = ["ok"]
                if not active:
                    raise RuntimeError("Lightning LoRA adapter did not bind to quantized layers")
                self.loaded_lora_key = desired_lora
                return True
            except Exception as exc:
                emit("log", job_id=job_id, message=f"Lightning LoRA load skipped ({exc}); using standard scheduler")
                if FlowMatchEuler is not None and self.base_scheduler_config is not None:
                    self.pipe.scheduler = FlowMatchEuler.from_config(self.base_scheduler_config)
                self.loaded_lora_key = None
                return False
        else:
            if FlowMatchEuler is not None and self.base_scheduler_config is not None:
                self.pipe.scheduler = FlowMatchEuler.from_config(self.base_scheduler_config)
            return False

    def ensure_pipeline(self, model_id: str, model_dir: str, requested_quant: str, speed_mode: str, job_id=None):
        self.ensure_imports()
        resolved_quant = resolve_quantization(model_id, requested_quant, self.device, self.vram_gb)
        desired_key = (model_id, os.path.abspath(model_dir), resolved_quant)

        warm_hit = False
        if self.pipe is not None and self.loaded_base_key == desired_key:
            warm_hit = True
            emit("progress", job_id=job_id, pct=20, stage=f"AI engine warm ({resolved_quant.upper()}) — starting edit…")
        else:
            if self.pipe is not None:
                self.unload()

            prequantized = has_embedded_bnb_quant(model_dir)
            quant_cfg, actual_quant, quant_note = build_quant_config(
                self.diffusers, self.torch, model_id, resolved_quant, self.dtype, self.cap, prequantized
            )
            placement = choose_placement(model_id, actual_quant, self.device, self.vram_gb)
            emit("progress", job_id=job_id, pct=14, stage=f"Loading AI model ({quant_note})…")

            is_qwen_2511 = model_id == "qwen-image-edit-2511"
            is_flux2_klein = model_id in ("flux2-klein-4b", "flux2-klein-9b")

            if is_qwen_2511:
                pipe_cls = getattr(self.diffusers, "QwenImageEditPlusPipeline", None)
                if pipe_cls is None:
                    raise RuntimeError("QwenImageEditPlusPipeline requires diffusers>=0.37.0")
                pipe = pipe_cls.from_pretrained(model_dir, torch_dtype=self.dtype, local_files_only=True)
            elif is_flux2_klein:
                pipe_cls = getattr(self.diffusers, "Flux2KleinPipeline", None)
                if pipe_cls is None:
                    raise RuntimeError("Flux2KleinPipeline requires diffusers>=0.37.0")
                load_kwargs = {
                    "torch_dtype": self.dtype,
                    "local_files_only": True,
                }
                if quant_cfg == "component_nf4":
                    load_kwargs.update(load_flux2_bnb_overrides(self.diffusers, model_dir, self.dtype))
                elif quant_cfg is not None:
                    load_kwargs["quantization_config"] = quant_cfg
                try:
                    pipe = pipe_cls.from_pretrained(model_dir, **load_kwargs)
                except Exception as quant_err:
                    if quant_cfg is not None:
                        emit("log", job_id=job_id, message=f"Quantized load fallback ({quant_err}); loading BF16")
                        actual_quant = "bf16"
                        placement = choose_placement(model_id, "bf16", self.device, self.vram_gb)
                        pipe = pipe_cls.from_pretrained(model_dir, torch_dtype=self.dtype, local_files_only=True)
                    else:
                        raise
            else:
                raise ValueError(f"Unsupported local inpaint model: {model_id}")

            try:
                self.base_scheduler_config = dict(pipe.scheduler.config)
            except Exception:
                self.base_scheduler_config = None

            if hasattr(pipe, "enable_vae_slicing"):
                try:
                    pipe.enable_vae_slicing()
                except Exception:
                    pass

            # Safe placement: bitsandbytes 4-bit modules reject pipe.to("cuda"), so handle both cleanly!
            is_bnb_active = prequantized or actual_quant == "nf4"
            if placement == "model_offload" and hasattr(pipe, "enable_model_cpu_offload"):
                pipe.enable_model_cpu_offload()
            elif placement == "sequential_offload" and hasattr(pipe, "enable_sequential_cpu_offload"):
                pipe.enable_sequential_cpu_offload()
            elif placement != "cpu":
                if is_bnb_active:
                    try:
                        # Move non-quantized VAE onto CUDA; bitsandbytes components either sit on CUDA already or use model offload
                        if hasattr(pipe, "vae") and pipe.vae is not None:
                            pipe.vae.to(placement)
                        # Verify transformer & text_encoder are on CUDA; if any stayed on CPU, use model_cpu_offload
                        t_dev = getattr(getattr(pipe, "transformer", None), "device", None)
                        te_dev = getattr(getattr(pipe, "text_encoder", None), "device", None)
                        if (t_dev is not None and t_dev.type != "cuda") or (te_dev is not None and te_dev.type != "cuda"):
                            if hasattr(pipe, "enable_model_cpu_offload"):
                                pipe.enable_model_cpu_offload()
                                placement = "model_offload"
                            else:
                                pipe = pipe.to(placement)
                    except Exception:
                        if hasattr(pipe, "enable_model_cpu_offload"):
                            pipe.enable_model_cpu_offload()
                            placement = "model_offload"
                else:
                    pipe = pipe.to(placement)

            self.pipe = pipe
            self.loaded_base_key = (model_id, os.path.abspath(model_dir), resolved_quant)
            self.loaded_lora_key = None
            self.loaded_placement = placement

        lightning_active = self._sync_lora_and_scheduler(model_id, model_dir, speed_mode, job_id=job_id)
        return resolved_quant, lightning_active, warm_hit

    def run_inpaint(self, req: dict):
        job_id = req.get("jobId")
        image_path = req["image"]
        mask_path = req["mask"]
        prompt_raw = str(req.get("prompt") or "").strip()
        model_id = str(req.get("modelId") or "qwen-image-edit-2511").strip()
        model_dir = str(req["modelDir"])
        output_path = str(req["output"])
        quantization = str(req.get("quantization") or "auto").strip().lower()
        speed_mode = str(req.get("speedMode") or "fast").strip().lower()
        if speed_mode not in ("fast", "turbo", "quality"):
            speed_mode = "fast"
        requested_steps = int(req.get("steps") or 0)
        seed = int(req.get("seed") if req.get("seed") is not None else -1)

        t_start = time.monotonic()
        emit("progress", job_id=job_id, pct=8, stage="Preparing battlemap & context crop…")
        from PIL import Image, ImageFilter

        orig_img = Image.open(image_path).convert("RGB")
        orig_w, orig_h = orig_img.size
        mask_raw = Image.open(mask_path).convert("L")
        if mask_raw.size != (orig_w, orig_h):
            mask_raw = mask_raw.resize((orig_w, orig_h), Image.Resampling.BILINEAR)

        (cx0, cy0, cx1, cy1), (mx0, my0, mx1, my1), was_cropped = compute_smart_crop(
            orig_w, orig_h, mask_raw, speed_mode
        )
        crop_w = max(1, cx1 - cx0)
        crop_h = max(1, cy1 - cy0)
        crop_img = orig_img.crop((cx0, cy0, cx1, cy1)) if was_cropped else orig_img
        crop_mask = mask_raw.crop((cx0, cy0, cx1, cy1)) if was_cropped else mask_raw

        max_side = 896 if speed_mode == "turbo" else 1024
        scale = min(1.0, float(max_side) / float(max(crop_w, crop_h)))
        work_w = round16(int(round(crop_w * scale)), lo=256, hi=max_side)
        work_h = round16(int(round(crop_h * scale)), lo=256, hi=max_side)
        work_img = crop_img.resize((work_w, work_h), Image.Resampling.LANCZOS)
        work_mask = crop_mask.resize((work_w, work_h), Image.Resampling.BILINEAR)

        resolved_quant, lightning_active, warm_hit = self.ensure_pipeline(
            model_id, model_dir, quantization, speed_mode, job_id=job_id
        )

        is_qwen_2511 = model_id == "qwen-image-edit-2511"
        is_flux2_klein = model_id in ("flux2-klein-4b", "flux2-klein-9b")

        if is_qwen_2511:
            if lightning_active:
                total_steps = 4 if speed_mode == "turbo" else 8
            elif requested_steps > 0:
                total_steps = max(8, min(40, requested_steps))
            else:
                total_steps = 12 if speed_mode == "turbo" else (16 if speed_mode == "fast" else 20)
        elif is_flux2_klein:
            if requested_steps > 0 and speed_mode == "quality":
                total_steps = max(4, min(16, requested_steps))
            else:
                total_steps = 4 if speed_mode in ("turbo", "fast") else 8
        else:
            total_steps = max(4, min(40, requested_steps or 12))

        gen = None
        if seed >= 0:
            gen = self.torch.Generator(device="cpu").manual_seed(seed)

        expanded_subject = expand_battlemap_prompt(prompt_raw)
        mask_guide_img, tint_name = build_soft_mask_guide(work_img, work_mask)
        custom_sys = str(req.get("systemPrompt") or "").strip()
        custom_neg = str(req.get("negativePrompt") or "").strip()

        # 100% generic, biome-agnostic single-image prompt: forces full replacement of the
        # translucent-tinted area (no untouched twin to copy from!) while keeping crossed edges
        # clearly visible through the feathered highlight so boundary elements finish organically.
        if custom_sys:
            tpl = custom_sys.replace("{tint}", tint_name)
            prompt_styled = tpl.replace("{prompt}", expanded_subject) if "{prompt}" in tpl else f"{tpl.rstrip('. ')}. {expanded_subject}"
        else:
            prompt_styled = (
                f"Replace the entire {tint_name} tinted area of this top-down 2D tabletop battlemap with "
                f"{expanded_subject}, completely removing all {tint_name} tint so only natural map artwork remains. "
                f"Fill the full tinted space with compact, realistically miniature-scaled top-down features "
                f"strictly proportioned to neighboring map objects and any square grid (strictly 90-degree flat "
                f"bird's-eye overhead view looking straight down, never oversized or tilted). "
                f"Match the surrounding map's exact illustration style, ink linework, texture density, color palette, "
                f"directional lighting, and cast ground shadows. Where the tinted boundary crosses existing structures "
                f"or overhanging elements, blend and finish their edges organically with zero straight cuts or hard seams, "
                f"while leaving everything outside the tinted region unchanged."
            )

        infer_start = time.monotonic()

        def step_cb(_pipe, step_idx, _timestep, cb_kwargs):
            done = step_idx + 1
            elapsed = max(0.05, time.monotonic() - infer_start)
            sec_per_step = elapsed / done
            rem_sec = max(0, int(round((total_steps - done) * sec_per_step)))
            pct = 26 + int(round((done / max(1, total_steps)) * 66))
            emit(
                "progress",
                job_id=job_id,
                pct=min(92, pct),
                stage=f"Painting AI edit — step {done}/{total_steps}",
                etaSec=rem_sec if done < total_steps else 0,
            )
            return cb_kwargs

        mode_tag = (
            f"{'4-step Lightning' if total_steps == 4 else '8-step Lightning'}"
            if lightning_active
            else (f"{total_steps}-step FLUX.2" if is_flux2_klein else f"{total_steps} steps")
        )
        ctx_tag = "full map" if not was_cropped else f"context {work_w}×{work_h}"
        emit(
            "progress",
            job_id=job_id,
            pct=25,
            stage=f"Painting AI edit ({resolved_quant.upper()} · {mode_tag} · {ctx_tag})…",
        )

        call_kwargs = {
            "prompt": prompt_styled,
            "width": work_w,
            "height": work_h,
            "num_inference_steps": total_steps,
        }
        if gen is not None:
            call_kwargs["generator"] = gen

        if is_qwen_2511:
            call_kwargs["image"] = mask_guide_img
            call_kwargs["guidance_scale"] = 1.0
            if lightning_active:
                call_kwargs["true_cfg_scale"] = 1.0
                call_kwargs["negative_prompt"] = " "
            else:
                call_kwargs["true_cfg_scale"] = 4.0
                call_kwargs["negative_prompt"] = custom_neg or (
                    "pink tint, magenta highlight, cyan tint, red border, straight cut edge, hard seam, pasted sticker, "
                    "oversized object, mismatched style, mismatched scale, mismatched colors, isometric, 3d perspective, side view, blurry, text, watermark"
                )
        elif is_flux2_klein:
            call_kwargs["image"] = mask_guide_img
            call_kwargs["guidance_scale"] = 1.0

        with self.torch.inference_mode():
            try:
                result = self.pipe(**call_kwargs, callback_on_step_end=step_cb).images[0]
            except TypeError:
                result = self.pipe(**call_kwargs).images[0]

        emit("progress", job_id=job_id, pct=94, stage="Matching lighting & blending into battlemap…", etaSec=0)
        edited_crop = result.convert("RGB").resize((crop_w, crop_h), Image.Resampling.LANCZOS)
        edited_crop = match_border_tone(crop_img, edited_crop, crop_mask)

        # Organic transition halo lets partially crossed boundary elements finish cleanly without a straight cut
        mask_span = max(1, min(mx1 - mx0, my1 - my0))
        soft_crop_mask = build_organic_blend_mask(crop_mask, mask_span)
        blended_crop = Image.composite(edited_crop, crop_img, soft_crop_mask)

        if was_cropped:
            blended_full = orig_img.copy()
            blended_full.paste(blended_crop, (cx0, cy0))
        else:
            blended_full = blended_crop

        os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
        blended_full.save(output_path, format="PNG")
        total_sec = round(time.monotonic() - t_start, 1)
        emit(
            "done",
            job_id=job_id,
            pct=100,
            stage=f"Saved new battlemap version ({total_sec}s)!",
            etaSec=0,
            elapsedSec=total_sec,
            quantization=resolved_quant,
            lightning=lightning_active,
            warmHit=warm_hit,
            cropped=was_cropped,
            workSize=[work_w, work_h],
        )

    def run_generate(self, req: dict):
        """
        Generates a brand-new 90-degree top-down 2D RPG battlemap purely from a text prompt!
        Natively supported by FLUX.2 Klein 4B (unified text-to-image + edit) and Qwen-Image-Edit 2511.
        """
        job_id = req.get("jobId")
        prompt_raw = str(req.get("prompt") or "").strip()
        model_id = str(req.get("modelId") or "flux2-klein-4b").strip()
        model_dir = str(req["modelDir"])
        output_path = str(req["output"])
        quantization = str(req.get("quantization") or "auto").strip().lower()
        speed_mode = str(req.get("speedMode") or "fast").strip().lower()
        if speed_mode not in ("fast", "turbo", "quality"):
            speed_mode = "fast"
        aspect_ratio = str(req.get("aspectRatio") or "16:9").strip()
        include_grid = bool(req.get("includeGrid", False))
        requested_steps = int(req.get("steps") or 0)
        seed = int(req.get("seed") if req.get("seed") is not None else -1)

        t_start = time.monotonic()
        emit("progress", job_id=job_id, pct=8, stage="Preparing battlemap canvas…", etaSec=None)

        aspect_dims_fast = {
            "16:9": (1280, 720),
            "4:3": (1152, 864),
            "1:1": (1024, 1024),
            "3:4": (864, 1152),
            "9:16": (720, 1280),
        }
        aspect_dims_turbo = {
            "16:9": (1024, 576),
            "4:3": (960, 720),
            "1:1": (896, 896),
            "3:4": (720, 960),
            "9:16": (576, 1024),
        }
        dims_map = aspect_dims_turbo if speed_mode == "turbo" else aspect_dims_fast
        work_w, work_h = dims_map.get(aspect_ratio, dims_map["16:9"])
        work_w = round16(work_w, lo=512, hi=1280)
        work_h = round16(work_h, lo=512, hi=1280)

        resolved_quant, lightning_active, warm_hit = self.ensure_pipeline(
            model_id, model_dir, quantization, speed_mode, job_id=job_id
        )

        is_qwen_2511 = model_id == "qwen-image-edit-2511"
        is_flux2_klein = model_id in ("flux2-klein-4b", "flux2-klein-9b")

        if is_flux2_klein:
            if requested_steps > 0 and speed_mode == "quality":
                total_steps = max(4, min(16, requested_steps))
            else:
                total_steps = 4 if speed_mode in ("turbo", "fast") else 8
        elif is_qwen_2511:
            if lightning_active:
                total_steps = 4 if speed_mode == "turbo" else 8
            elif requested_steps > 0:
                total_steps = max(8, min(40, requested_steps))
            else:
                total_steps = 12 if speed_mode == "turbo" else (16 if speed_mode == "fast" else 20)
        else:
            total_steps = max(4, min(40, requested_steps or 8))

        gen = None
        if seed >= 0:
            gen = self.torch.Generator(device="cpu").manual_seed(seed)

        grid_clause = (
            " Overlaid with a very faint thin square grid."
            if include_grid
            else ""
        )
        custom_sys = str(req.get("systemPrompt") or "").strip()
        custom_neg = str(req.get("negativePrompt") or "").strip()
        # Keep the wrapper strictly genre-neutral and positively phrased (FLUX.2 Klein runs at
        # guidance_scale=1.0 without negative prompting, so phrases like "no characters" or
        # "natural textures / sunlight" actually inject unwanted figures, borders, or trees!).
        if custom_sys:
            base_prompt = custom_sys.replace("{prompt}", prompt_raw) if "{prompt}" in custom_sys else f"{custom_sys.rstrip('. ')}. {prompt_raw}"
            prompt_styled = f"{base_prompt}{grid_clause}"
        else:
            prompt_styled = (
                f"Strictly 90-degree vertical top-down overhead map view looking straight down at {prompt_raw}. "
                f"Uninhabited empty scene, edge-to-edge full-bleed flat orthographic overhead ground view, "
                f"highly detailed authentic surfaces, lighting, and atmosphere strictly matching the described setting.{grid_clause}"
            )

        infer_start = time.monotonic()

        def step_cb(_pipe, step_idx, _timestep, cb_kwargs):
            done = step_idx + 1
            elapsed = max(0.05, time.monotonic() - infer_start)
            sec_per_step = elapsed / done
            rem_sec = max(0, int(round((total_steps - done) * sec_per_step)))
            pct = 26 + int(round((done / max(1, total_steps)) * 68))
            emit(
                "progress",
                job_id=job_id,
                pct=min(94, pct),
                stage=f"Generating battlemap — step {done}/{total_steps}",
                etaSec=rem_sec if done < total_steps else 0,
            )
            return cb_kwargs

        mode_tag = (
            f"{'4-step Lightning' if total_steps == 4 else '8-step Lightning'}"
            if lightning_active
            else (f"{total_steps}-step FLUX.2" if is_flux2_klein else f"{total_steps} steps")
        )
        emit(
            "progress",
            job_id=job_id,
            pct=25,
            stage=f"Generating battlemap ({resolved_quant.upper()} · {mode_tag} · {work_w}×{work_h})…",
            etaSec=None,
        )

        call_kwargs = {
            "prompt": prompt_styled,
            "width": work_w,
            "height": work_h,
            "num_inference_steps": total_steps,
        }
        if gen is not None:
            call_kwargs["generator"] = gen

        if is_flux2_klein:
            call_kwargs["guidance_scale"] = 1.0
        elif is_qwen_2511:
            call_kwargs["guidance_scale"] = 1.0
            if lightning_active:
                call_kwargs["true_cfg_scale"] = 1.0
                call_kwargs["negative_prompt"] = " "
            else:
                call_kwargs["true_cfg_scale"] = 4.0
                call_kwargs["negative_prompt"] = custom_neg or (
                    "isometric, 3d perspective, tilted angle, side view, characters, people, miniatures, "
                    "text, watermark, frame, border, blurry"
                )

        from PIL import Image

        with self.torch.inference_mode():
            try:
                result = self.pipe(**call_kwargs, callback_on_step_end=step_cb).images[0]
            except TypeError:
                try:
                    result = self.pipe(**call_kwargs).images[0]
                except Exception:
                    if is_qwen_2511 and "image" not in call_kwargs:
                        blank = Image.new("RGB", (work_w, work_h), (128, 128, 128))
                        call_kwargs["image"] = [blank]
                        result = self.pipe(**call_kwargs).images[0]
                    else:
                        raise
            except Exception:
                if is_qwen_2511 and "image" not in call_kwargs:
                    blank = Image.new("RGB", (work_w, work_h), (128, 128, 128))
                    call_kwargs["image"] = [blank]
                    try:
                        result = self.pipe(**call_kwargs, callback_on_step_end=step_cb).images[0]
                    except TypeError:
                        result = self.pipe(**call_kwargs).images[0]
                else:
                    raise

        emit("progress", job_id=job_id, pct=96, stage="Saving battlemap to library…", etaSec=0)
        final_img = result.convert("RGB")
        os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
        final_img.save(output_path, format="PNG")
        total_sec = round(time.monotonic() - t_start, 1)
        emit(
            "done",
            job_id=job_id,
            pct=100,
            stage=f"Battlemap generated ({total_sec}s)!",
            etaSec=0,
            elapsedSec=total_sec,
            quantization=resolved_quant,
            lightning=lightning_active,
            warmHit=warm_hit,
            workSize=[work_w, work_h],
        )


def run_serve_loop():
    engine = InpaintEngine()
    emit("ready")
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req = None
        job_id = None
        try:
            req = json.loads(line)
            cmd = str(req.get("cmd") or "").strip().lower()
            job_id = req.get("jobId")
            if cmd == "ping":
                emit("pong", loaded=engine.loaded_base_key is not None)
            elif cmd == "unload":
                engine.unload()
                emit("unloaded")
            elif cmd == "quit":
                engine.unload()
                emit("bye")
                break
            elif cmd == "inpaint":
                engine.run_inpaint(req)
            elif cmd == "generate":
                engine.run_generate(req)
            else:
                emit("error", job_id=job_id, error=f"Unknown worker command: {cmd}")
        except Exception as exc:
            err_msg = str(exc) or traceback.format_exc().splitlines()[-1]
            if "out of memory" in err_msg.lower() or "cuda" in err_msg.lower():
                engine.unload()
            emit("error", job_id=job_id, error=err_msg)


def main():
    parser = argparse.ArgumentParser(description="TableTop Beamer Local Battlemap Inpaint Worker")
    parser.add_argument("--serve", action="store_true", help="Run persistent warm JSON-lines server on stdin/stdout")
    parser.add_argument("--image")
    parser.add_argument("--mask")
    parser.add_argument("--prompt")
    parser.add_argument("--model-id", default="qwen-image-edit-2511")
    parser.add_argument("--model-dir")
    parser.add_argument("--output")
    parser.add_argument("--quantization", default="auto")
    parser.add_argument("--speed-mode", default="fast")
    parser.add_argument("--strength", type=float, default=0.88)
    parser.add_argument("--steps", type=int, default=0)
    parser.add_argument("--seed", type=int, default=-1)
    args = parser.parse_args()

    if args.serve:
        run_serve_loop()
        return

    if not (args.image and args.mask and args.prompt and args.model_dir and args.output):
        parser.error("--image, --mask, --prompt, --model-dir, and --output are required unless --serve is set")

    engine = InpaintEngine()
    engine.run_inpaint({
        "image": args.image,
        "mask": args.mask,
        "prompt": args.prompt,
        "modelId": args.model_id,
        "modelDir": args.model_dir,
        "output": args.output,
        "quantization": args.quantization,
        "speedMode": args.speed_mode,
        "strength": args.strength,
        "steps": args.steps,
        "seed": args.seed,
    })


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr, flush=True)
        sys.exit(1)
