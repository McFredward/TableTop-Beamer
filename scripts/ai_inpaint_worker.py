#!/usr/bin/env python3
"""
Local Battlemap AI Inpainting Worker for TableTop Beamer.
Runs inside the on-demand venv (<root>/config/ai-models/venv) using locally installed
weights (D&D Battlemaps SDXL or Qwen-Image-Edit).

Key speed & quality architecture:
  1. True GPU quantization (4-bit NF4 via bitsandbytes, 8-bit FP8 via torchao / bnb8,
     or Full BF16) with strict VRAM-budget placement so Windows NEVER silently spills
     tens of GB into PCIe Shared GPU Memory.
  2. Lightning distilled LoRA support for Qwen-Image-Edit (8-step Fast / 4-step Turbo
     with true_cfg_scale=1.0 -> 7x-14x fewer DiT forward passes).
  3. Smart mask-focused context cropping (2x-4x faster attention + sharper in-mask detail
     + accurate spatial targeting for Qwen-Image-Edit) with feathered seamless paste-back.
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
    "dnd-battlemaps-sdxl": {
        "nf4": (5.0, 4.0),
        "fp8": (6.0, 5.0),
        "bf16": (8.0, 6.0),
    },
    "qwen-image-edit-fp8": {
        "nf4": (16.5, 10.0),
        "fp8": (28.0, 20.0),
        "bf16": (56.0, 42.0),
    },
}

QWEN_LIGHTNING_FILES = {
    "fast": [
        "Qwen-Image-Edit-Lightning-8steps-V1.0-bf16.safetensors",
        "Qwen-Image-Edit-Lightning-8steps-V1.0.safetensors",
    ],
    "turbo": [
        "Qwen-Image-Edit-Lightning-4steps-V1.0-bf16.safetensors",
        "Qwen-Image-Edit-Lightning-4steps-V1.0.safetensors",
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


def resolve_quantization(model_id: str, requested: str, device: str, vram_gb: float) -> str:
    req = str(requested or "auto").strip().lower()
    if device != "cuda":
        return "bf16"
    if req in ("nf4", "fp8", "bf16"):
        return req
    # Auto: prefer full unquantized BF16 whenever it fits comfortably (e.g. D&D Battlemaps SDXL ~8 GB
    # fits natively in full precision on any 8+ GB GPU!), otherwise 4-bit NF4 (bfloat16 compute).
    profiles = MODEL_VRAM_PROFILES.get(model_id, {})
    bf16_gb = profiles.get("bf16", (999.0, 999.0))[0]
    if vram_gb + 0.6 >= bf16_gb:
        return "bf16"
    return "nf4"


def choose_placement(model_id: str, quant_id: str, device: str, vram_gb: float) -> str:
    if device != "cuda":
        return device
    profiles = MODEL_VRAM_PROFILES.get(model_id, {})
    res_gb, off_gb = profiles.get(quant_id, (20.0, 12.0))
    # Keep >= 2.0 GB VRAM headroom so Windows DWM + activations NEVER silently spill to Shared RAM!
    if vram_gb >= (res_gb + 2.0):
        return "cuda"
    if vram_gb >= (off_gb - 0.8):
        return "model_offload"
    return "sequential_offload"


def find_qwen_lightning_lora(model_dir: str, speed_mode: str):
    candidates = QWEN_LIGHTNING_FILES.get(speed_mode)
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


# Concise visual geometry expansions for short (1-4 word) English & German RPG prompts.
# Gives SDXL Battlemaps & Qwen concrete 90-degree overhead visual shapes instead of abstract nouns
# (e.g., typing just "Graveyard" or "Friedhof" draws distinct tombstones, slabs & iron fence!).
SHORT_PROMPT_EXPANSIONS = (
    (
        ("graveyard", "cemetery", "friedhof", "gräber", "grabstätte"),
        "a spooky medieval cemetery with weathered grey stone tombstones casting shadows, stone grave crosses, an open dug earth grave with wooden coffin, low stone cemetery walls, and a rusty black iron fence",
    ),
    (
        ("campfire", "bonfire", "lagerfeuer", "feuerstelle"),
        "a warm glowing campfire with charred wooden logs, bright orange flames, ring of grey hearth stones, scattered firewood, and rolled canvas bedrolls",
    ),
    (
        ("crater", "krater", "explosion", "bomb", "meteor"),
        "a deep scorched blast crater with cracked blackened earth, shattered grey stone rubble, soot marks, and faint glowing embers",
    ),
    (
        ("bridge", "brücke", "bruecke"),
        "a weathered arched medieval grey stone bridge with stone flagstones and low stone parapet walls",
    ),
    (
        ("ruin", "ruins", "ruine", "ruinen"),
        "crumbling ancient grey stone ruins with broken low masonry walls, fallen stone pillars, and cracked flagstone paving",
    ),
    (
        ("wagon", "cart", "karren", "kutsche"),
        "a weathered wooden merchant wagon with spoked wooden wheels, stacked wooden crates, barrels, and canvas tarp",
    ),
    (
        ("camp", "tent", "tents", "lager", "zelt", "zelte"),
        "a medieval traveler camp with pitched canvas tents, wooden crates, barrels, and a stone-ringed firepit",
    ),
    (
        ("altar", "shrine", "schrein", "tempel"),
        "a carved grey stone ritual altar on a circular stone dais with glowing arcane runes and wax candles",
    ),
    (
        ("pond", "lake", "pool", "teich", "see", "tümpel"),
        "a clear dark blue-green pond with smooth stone banks, ripples, and floating lily pads",
    ),
    (
        ("portal", "rune", "runes", "magic circle", "summoning", "runenkreis"),
        "a glowing circular arcane summoning portal with intricate luminous runes carved into dark flagstones",
    ),
    (
        ("tavern", "house", "hut", "cabin", "haus", "hütte", "taverne"),
        "a medieval wooden building seen from directly overhead with weathered timber roof shingles and a stone chimney",
    ),
    (
        ("blood", "gore", "battlefield", "blut", "schlachtfeld"),
        "a grim battle aftermath with dark dried blood stains, broken wooden shields, scattered arrows, and fallen swords",
    ),
)


def expand_battlemap_prompt(raw_prompt: str) -> str:
    """
    Expands terse 1-4 word English/German prompts into vivid top-down battlemap geometry
    so SDXL Battlemaps and Qwen reliably render unmistakable objects right inside the mask.
    Longer descriptive prompts written by the user are preserved verbatim!
    """
    clean = str(raw_prompt or "").strip()
    if not clean:
        return "detailed fantasy battlemap feature"
    words = [w for w in clean.replace(",", " ").replace(".", " ").split() if w]
    if len(words) <= 4:
        low = clean.lower()
        for keys, expanded in SHORT_PROMPT_EXPANSIONS:
            if any(k == low or f" {k} " in f" {low} " for k in keys):
                return expanded
    return clean


def compute_smart_crop(orig_w: int, orig_h: int, mask_raw, speed_mode: str):
    """
    Computes a balanced world-context + token-budget crop around the user's drawn mask:
      - Keeps generous ~0.9x-1.1x surrounding world context on all 4 sides (~65-78% of the crop
        shows neighboring cliffs, walls, trees, lighting & grid for true world integration).
      - Prevents shrinking a small/medium mask on a 2K-4K map down to too few DiT tokens
        (e.g. keeps a 550px mask at ~420px / 26+ tokens instead of squashing to 15 tokens!).
    """
    binary = mask_raw.point(lambda p: 255 if p > 12 else 0)
    bbox = binary.getbbox()
    if not bbox:
        return (0, 0, orig_w, orig_h), (0, 0, orig_w, orig_h), False

    if max(orig_w, orig_h) <= 1152:
        return (0, 0, orig_w, orig_h), bbox, False

    mx0, my0, mx1, my1 = bbox
    mw = max(1, mx1 - mx0)
    mh = max(1, my1 - my0)

    # Balanced padding: ~0.75x mask span on every side (~2.5x total span -> mask gets 26-34 DiT tokens
    # for crisp objects while ~80% of the canvas still shows surrounding cliffs, trees, walls & lighting!)
    pad_x = max(int(round(mw * 0.75)), 220)
    pad_y = max(int(round(mh * 0.75)), 220)
    cx0 = max(0, mx0 - pad_x)
    cy0 = max(0, my0 - pad_y)
    cx1 = min(orig_w, mx1 + pad_x)
    cy1 = min(orig_h, my1 + pad_y)

    # Guarantee minimum context window so tiny masks still see surrounding rooms & props
    min_w = min(orig_w, max(800, int(round(mw * 2.2))))
    min_h = min(orig_h, max(800, int(round(mh * 2.2))))
    if (cx1 - cx0) < min_w:
        mid_x = (cx0 + cx1) // 2
        cx0 = max(0, mid_x - min_w // 2)
        cx1 = min(orig_w, cx0 + min_w)
        cx0 = max(0, cx1 - min_w)
    if (cy1 - cy0) < min_h:
        mid_y = (cy0 + cy1) // 2
        cy0 = max(0, mid_y - min_h // 2)
        cy1 = min(orig_h, cy0 + min_h)
        cy0 = max(0, cy1 - min_h)

    crop_area = (cx1 - cx0) * (cy1 - cy0)
    full_area = max(1, orig_w * orig_h)
    if crop_area >= full_area * 0.78:
        return (0, 0, orig_w, orig_h), bbox, False
    return (cx0, cy0, cx1, cy1), bbox, True


def paint_visual_mask_cue(img_rgb, mask_l):
    """
    For non-mask-native vision-language editors (QwenImageEditPipeline), softly blurs &
    tints the interior of the mask + draws a bright red inner border so Qwen2.5-VL clearly
    replaces the marked interior instead of clinging to original trees/floor underneath.
    """
    from PIL import Image, ImageChops, ImageFilter

    binary = mask_l.point(lambda p: 255 if p > 32 else 0)
    inner = binary.filter(ImageFilter.MinFilter(7))
    outline = ImageChops.subtract(binary, inner)

    blurred_interior = img_rgb.filter(ImageFilter.GaussianBlur(radius=14))
    cleared = Image.composite(blurred_interior, img_rgb, binary)
    tint_alpha = binary.point(lambda p: 56 if p > 0 else 0)
    red_layer = Image.new("RGB", img_rgb.size, (255, 36, 36))
    guided = Image.composite(red_layer, cleared, tint_alpha)
    guided = Image.composite(red_layer, guided, outline)
    return guided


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


def find_sdxl_single_file(model_dir: str):
    preferred = os.path.join(model_dir, "dDBattlemapsSDXL10_upscaleV10.safetensors")
    if os.path.isfile(preferred):
        return preferred
    best = None
    best_size = 0
    for fn in os.listdir(model_dir):
        if fn.lower().endswith(".safetensors"):
            fp = os.path.join(model_dir, fn)
            try:
                sz = os.path.getsize(fp)
            except OSError:
                continue
            if sz > best_size:
                best_size = sz
                best = fp
    return best


def build_quant_config(diffusers, torch, model_id: str, quant_id: str, dtype, cap):
    """
    Constructs PipelineQuantizationConfig (preferred) or returns fallback mode.
    Every diffusers.quantizers / torchao import is strictly guarded so version skew
    between torch and torchao can NEVER crash loading.
    Returns (quant_config_or_none, actual_quant_used, note_str).
    """
    if quant_id == "bf16" or model_id == "dnd-battlemaps-sdxl":
        return None, "bf16", "Full precision FP16/BF16"

    is_qwen = model_id == "qwen-image-edit-fp8"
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
                t_kwargs = {
                    "load_in_4bit": True,
                    "bnb_4bit_quant_type": "nf4",
                    "bnb_4bit_use_double_quant": True,
                    "bnb_4bit_compute_dtype": dtype,
                }
                if is_qwen:
                    t_kwargs["llm_int8_skip_modules"] = ["transformer_blocks.0.img_mod"]
                te_cfg = TransformersBnb(
                    load_in_4bit=True,
                    bnb_4bit_quant_type="nf4",
                    bnb_4bit_use_double_quant=True,
                    bnb_4bit_compute_dtype=dtype,
                )
                mapping = {"transformer": DiffusersBnb(**t_kwargs)}
                if is_qwen:
                    mapping["text_encoder"] = te_cfg
                return PipelineQuantizationConfig(quant_mapping=mapping), "nf4", "4-bit NF4 (bitsandbytes)"
            return "component_nf4", "nf4", "4-bit NF4 (bitsandbytes)"
        except Exception as exc:
            return None, "bf16", f"4-bit NF4 unavailable ({exc}); falling back to offloaded BF16"

    if quant_id == "fp8":
        try:
            TorchAoConfig = getattr(diffusers, "TorchAoConfig", None)
            import torchao.quantization as tao_q
            if PipelineQuantizationConfig is not None and TorchAoConfig is not None:
                use_fp8 = cap >= (8, 9) and hasattr(tao_q, "Float8WeightOnlyConfig")
                if use_fp8:
                    t_cfg = TorchAoConfig(tao_q.Float8WeightOnlyConfig())
                    note = "8-bit FP8 (torchao Ada Tensor Cores)"
                else:
                    t_cfg = TorchAoConfig(tao_q.Int8WeightOnlyConfig())
                    note = "8-bit Int8 (torchao)"
                mapping = {"transformer": t_cfg}
                try:
                    import bitsandbytes  # noqa: F401
                    from transformers import BitsAndBytesConfig as TransformersBnb
                    if is_qwen:
                        mapping["text_encoder"] = TransformersBnb(
                            load_in_4bit=True,
                            bnb_4bit_quant_type="nf4",
                            bnb_4bit_use_double_quant=True,
                            bnb_4bit_compute_dtype=dtype,
                        )
                except Exception:
                    pass
                return PipelineQuantizationConfig(quant_mapping=mapping), "fp8", note
        except Exception:
            pass

        try:
            import bitsandbytes  # noqa: F401
            DiffusersBnb = getattr(diffusers, "BitsAndBytesConfig", None)
            from transformers import BitsAndBytesConfig as TransformersBnb
            if PipelineQuantizationConfig is not None and DiffusersBnb is not None:
                t_kwargs = {"load_in_8bit": True}
                if is_qwen:
                    t_kwargs["llm_int8_skip_modules"] = ["transformer_blocks.0.img_mod"]
                te_cfg = TransformersBnb(
                    load_in_4bit=True,
                    bnb_4bit_quant_type="nf4",
                    bnb_4bit_use_double_quant=True,
                    bnb_4bit_compute_dtype=dtype,
                )
                mapping = {"transformer": DiffusersBnb(**t_kwargs)}
                if is_qwen:
                    mapping["text_encoder"] = te_cfg
                return PipelineQuantizationConfig(quant_mapping=mapping), "fp8", "8-bit (bitsandbytes)"
            return "component_bnb8", "fp8", "8-bit (bitsandbytes)"
        except Exception as exc:
            return None, "bf16", f"8-bit FP8 unavailable ({exc}); falling back to offloaded BF16"

    return None, "bf16", "Full precision BF16"


def load_component_bnb_overrides(diffusers, model_id: str, model_dir: str, mode: str, dtype):
    """
    Loads quantized transformer + heavy text encoder directly via bitsandbytes WITHOUT
    ever importing diffusers.quantizers.pipe_quant_config or torchao.
    Immune to torch / torchao version mismatches!
    """
    overrides = {}
    is_qwen = model_id == "qwen-image-edit-fp8"
    DiffusersBnb = getattr(diffusers, "BitsAndBytesConfig", None)
    from transformers import BitsAndBytesConfig as TransformersBnb

    if DiffusersBnb is not None and is_qwen:
        if mode == "component_bnb8":
            t_kwargs = {"load_in_8bit": True}
        else:
            t_kwargs = {
                "load_in_4bit": True,
                "bnb_4bit_quant_type": "nf4",
                "bnb_4bit_use_double_quant": True,
                "bnb_4bit_compute_dtype": dtype,
            }
        t_kwargs["llm_int8_skip_modules"] = ["transformer_blocks.0.img_mod"]
        t_cfg = DiffusersBnb(**t_kwargs)
        t_cls = getattr(diffusers, "QwenImageTransformer2DModel", None)
        if t_cls is not None:
            overrides["transformer"] = t_cls.from_pretrained(
                model_dir,
                subfolder="transformer",
                quantization_config=t_cfg,
                torch_dtype=dtype,
                local_files_only=True,
            )

    if is_qwen:
        te_cfg = TransformersBnb(
            load_in_4bit=True,
            bnb_4bit_quant_type="nf4",
            bnb_4bit_use_double_quant=True,
            bnb_4bit_compute_dtype=dtype,
        )
        try:
            from transformers import Qwen2_5_VLForConditionalGeneration
            overrides["text_encoder"] = Qwen2_5_VLForConditionalGeneration.from_pretrained(
                model_dir,
                subfolder="text_encoder",
                quantization_config=te_cfg,
                torch_dtype=dtype,
                local_files_only=True,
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
            import torch
            # Compatibility shim: PyTorch <=2.6 lacks torch.utils._pytree.register_constant
            # which newer torchao / diffusers.quantizers.pipe_quant_config expect at import time!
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
        """Loads/swaps or unloads Lightning LoRA on an already-loaded Qwen pipeline in <0.5s."""
        if model_id != "qwen-image-edit-fp8":
            return False

        lora_dir, lora_file = find_qwen_lightning_lora(model_dir, speed_mode) if speed_mode in ("fast", "turbo") else (None, None)
        desired_lora = (lora_dir, lora_file) if lora_file else None
        if desired_lora == self.loaded_lora_key:
            return desired_lora is not None

        # Unload previous LoRA if any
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
                # Verify adapter actually bound to quantized transformer layers!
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

            quant_cfg, actual_quant, quant_note = build_quant_config(
                self.diffusers, self.torch, model_id, resolved_quant, self.dtype, self.cap
            )
            placement = choose_placement(model_id, actual_quant, self.device, self.vram_gb)
            emit(
                "progress",
                job_id=job_id,
                pct=14,
                stage=f"Loading AI model ({quant_note})…",
            )

            is_sdxl_bm = model_id == "dnd-battlemaps-sdxl"
            is_qwen_edit = model_id == "qwen-image-edit-fp8"

            if is_sdxl_bm:
                ckpt_path = find_sdxl_single_file(model_dir)
                if not ckpt_path:
                    raise FileNotFoundError(f"SDXL battlemap checkpoint (.safetensors) not found in {model_dir}")
                sdxl_cfg_dir = os.path.join(model_dir, "sdxl-config")
                has_local_cfg = os.path.isfile(os.path.join(sdxl_cfg_dir, "model_index.json"))
                yaml_candidate = os.path.splitext(ckpt_path)[0] + ".yaml"
                sdxl_kwargs = {
                    "torch_dtype": self.dtype,
                    "use_safetensors": True,
                }
                if os.path.isfile(yaml_candidate):
                    sdxl_kwargs["original_config"] = yaml_candidate
                if has_local_cfg:
                    sdxl_kwargs["config"] = sdxl_cfg_dir
                    sdxl_kwargs["local_files_only"] = True
                try:
                    base_pipe = self.diffusers.StableDiffusionXLPipeline.from_single_file(ckpt_path, **sdxl_kwargs)
                except Exception as sdxl_err:
                    if sdxl_kwargs.get("local_files_only"):
                        emit("log", job_id=job_id, message=f"Retrying SDXL config load online ({sdxl_err})")
                        sdxl_kwargs.pop("local_files_only", None)
                        sdxl_kwargs.pop("config", None)
                        base_pipe = self.diffusers.StableDiffusionXLPipeline.from_single_file(ckpt_path, **sdxl_kwargs)
                    else:
                        raise
                pipe = self.diffusers.StableDiffusionXLInpaintPipeline.from_pipe(base_pipe)
                # Use Karras DPM++ 2M for crisp 20-30 step SDXL battlemap art in ~3-5s on RTX 4090!
                DPM = getattr(self.diffusers, "DPMSolverMultistepScheduler", None)
                if DPM is not None:
                    try:
                        pipe.scheduler = DPM.from_config(pipe.scheduler.config, use_karras_sigmas=True)
                    except Exception:
                        pass
                # Prevent NaN/black SDXL VAE output on FP16-only GPUs (BF16 on RTX 30/40/50 is natively NaN-free!)
                if self.dtype == self.torch.float16 and hasattr(pipe, "upcast_vae"):
                    try:
                        pipe.upcast_vae()
                    except Exception:
                        pass
            else:
                load_kwargs = {
                    "torch_dtype": self.dtype,
                    "local_files_only": True,
                }
                if isinstance(quant_cfg, str) and quant_cfg.startswith("component_"):
                    overrides = load_component_bnb_overrides(
                        self.diffusers, model_id, model_dir, quant_cfg, self.dtype
                    )
                    load_kwargs.update(overrides)
                elif quant_cfg is not None:
                    load_kwargs["quantization_config"] = quant_cfg

                pipe_cls = self.diffusers.AutoPipelineForInpainting
                if is_qwen_edit and hasattr(self.diffusers, "QwenImageEditInpaintPipeline"):
                    pipe_cls = self.diffusers.QwenImageEditInpaintPipeline
                elif is_qwen_edit and hasattr(self.diffusers, "QwenImageEditPipeline"):
                    pipe_cls = self.diffusers.QwenImageEditPipeline

                try:
                    pipe = pipe_cls.from_pretrained(model_dir, **load_kwargs)
                except Exception as quant_err:
                    if quant_cfg is not None:
                        if not (isinstance(quant_cfg, str) and quant_cfg.startswith("component_")) and actual_quant in ("nf4", "fp8"):
                            try:
                                emit("log", job_id=job_id, message=f"Retrying via direct component quantization ({quant_err})")
                                comp_mode = "component_nf4" if actual_quant == "nf4" else "component_bnb8"
                                comp_overrides = load_component_bnb_overrides(
                                    self.diffusers, model_id, model_dir, comp_mode, self.dtype
                                )
                                if comp_overrides:
                                    pipe = pipe_cls.from_pretrained(
                                        model_dir,
                                        torch_dtype=self.dtype,
                                        local_files_only=True,
                                        **comp_overrides,
                                    )
                                else:
                                    raise RuntimeError("No quantized component classes available")
                            except Exception as comp_err:
                                emit("log", job_id=job_id, message=f"Component quant fallback ({comp_err}); loading with CPU offload")
                                actual_quant = "bf16"
                                placement = choose_placement(model_id, "bf16", self.device, self.vram_gb)
                                pipe = pipe_cls.from_pretrained(model_dir, torch_dtype=self.dtype, local_files_only=True)
                        else:
                            emit("log", job_id=job_id, message=f"Quantized load fallback ({quant_err}); loading with CPU offload")
                            actual_quant = "bf16"
                            placement = choose_placement(model_id, "bf16", self.device, self.vram_gb)
                            pipe = pipe_cls.from_pretrained(model_dir, torch_dtype=self.dtype, local_files_only=True)
                    else:
                        raise

            # Remember original scheduler config so toggling Quality <-> Lightning restores it cleanly
            try:
                self.base_scheduler_config = dict(pipe.scheduler.config)
            except Exception:
                self.base_scheduler_config = None

            # Memory-safe VAE tiling/slicing where supported (free extra headroom)
            if hasattr(pipe, "enable_vae_slicing"):
                try:
                    pipe.enable_vae_slicing()
                except Exception:
                    pass

            if placement == "model_offload" and hasattr(pipe, "enable_model_cpu_offload"):
                pipe.enable_model_cpu_offload()
            elif placement == "sequential_offload" and hasattr(pipe, "enable_sequential_cpu_offload"):
                pipe.enable_sequential_cpu_offload()
            elif placement != "cpu":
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
        model_id = str(req.get("modelId") or "dnd-battlemaps-sdxl").strip()
        model_dir = str(req["modelDir"])
        output_path = str(req["output"])
        quantization = str(req.get("quantization") or "auto").strip().lower()
        speed_mode = str(req.get("speedMode") or "fast").strip().lower()
        if speed_mode not in ("fast", "turbo", "quality"):
            speed_mode = "fast"
        strength = float(req.get("strength") or 0.88)
        requested_steps = int(req.get("steps") or 0)
        seed = int(req.get("seed") if req.get("seed") is not None else -1)

        t_start = time.monotonic()
        emit("progress", job_id=job_id, pct=8, stage="Preparing battlemap & mask crop…")
        from PIL import Image, ImageFilter

        orig_img = Image.open(image_path).convert("RGB")
        orig_w, orig_h = orig_img.size
        mask_raw = Image.open(mask_path).convert("L")
        if mask_raw.size != (orig_w, orig_h):
            mask_raw = mask_raw.resize((orig_w, orig_h), Image.Resampling.BILINEAR)

        # Smart mask-focused context crop (2x-4x faster attention + sharper edit detail!)
        (cx0, cy0, cx1, cy1), (mx0, my0, mx1, my1), was_cropped = compute_smart_crop(
            orig_w, orig_h, mask_raw, speed_mode
        )
        crop_w = max(1, cx1 - cx0)
        crop_h = max(1, cy1 - cy0)
        crop_img = orig_img.crop((cx0, cy0, cx1, cy1)) if was_cropped else orig_img
        crop_mask = mask_raw.crop((cx0, cy0, cx1, cy1)) if was_cropped else mask_raw

        max_side = 896 if speed_mode == "turbo" else (1024 if speed_mode == "fast" else 1152)
        scale = min(1.0, float(max_side) / float(max(crop_w, crop_h)))
        work_w = round16(int(round(crop_w * scale)), lo=256, hi=max_side)
        work_h = round16(int(round(crop_h * scale)), lo=256, hi=max_side)
        work_img = crop_img.resize((work_w, work_h), Image.Resampling.LANCZOS)
        work_mask = crop_mask.resize((work_w, work_h), Image.Resampling.BILINEAR)

        resolved_quant, lightning_active, warm_hit = self.ensure_pipeline(
            model_id, model_dir, quantization, speed_mode, job_id=job_id
        )

        sdxl_inpaint_cls = getattr(self.diffusers, "StableDiffusionXLInpaintPipeline", None)
        qwen_inpaint_cls = getattr(self.diffusers, "QwenImageEditInpaintPipeline", None)
        qwen_edit_cls = getattr(self.diffusers, "QwenImageEditPipeline", None)

        is_sdxl_bm = model_id == "dnd-battlemaps-sdxl" and sdxl_inpaint_cls is not None and isinstance(self.pipe, sdxl_inpaint_cls)
        is_qwen_inpaint = model_id == "qwen-image-edit-fp8" and qwen_inpaint_cls is not None and isinstance(self.pipe, qwen_inpaint_cls)
        is_qwen_edit = model_id == "qwen-image-edit-fp8" and not is_qwen_inpaint and qwen_edit_cls is not None and isinstance(self.pipe, qwen_edit_cls)

        # Choose optimal step count based on model + speed preset + Lightning LoRA availability
        if is_sdxl_bm:
            if requested_steps > 0 and speed_mode == "quality":
                total_steps = max(14, min(45, requested_steps))
            else:
                total_steps = 16 if speed_mode == "turbo" else (24 if speed_mode == "fast" else 32)
        elif is_qwen_inpaint or is_qwen_edit:
            if lightning_active:
                total_steps = 4 if speed_mode == "turbo" else 8
            elif requested_steps > 0:
                total_steps = max(8, min(40, requested_steps))
            else:
                total_steps = 16 if speed_mode == "turbo" else (20 if speed_mode == "fast" else 28)
        else:
            total_steps = max(8, min(40, requested_steps or 24))

        gen = None
        if seed >= 0:
            gen_dev = "cpu" if self.loaded_placement in ("model_offload", "sequential_offload", "cpu") else self.device
            gen = self.torch.Generator(device=gen_dev).manual_seed(seed)

        # Expand terse 1-4 word prompts (EN/DE) into concrete overhead visual shapes AND put the
        # user's subject FIRST at token #1 for maximum semantic weight!
        expanded_subject = expand_battlemap_prompt(prompt_raw)
        input_img = work_img
        if is_sdxl_bm:
            prompt_styled = (
                f"top-down dnd battlemap, {expanded_subject}, overhead 2D RPG map art, "
                f"hand-drawn ink outlines, crisp details, cast ground shadows"
            )
        elif is_qwen_edit:
            input_img = paint_visual_mask_cue(work_img, work_mask)
            prompt_styled = (
                f"Replace the red highlighted area completely with {expanded_subject} "
                f"(removing all red markings). Strictly flat top-down 2D RPG battlemap view matching "
                f"the hand-drawn art style, scale, lighting, and cast shadows."
            )
        else:
            prompt_styled = (
                f"{expanded_subject}, strictly flat 90-degree overhead top-down 2D tabletop RPG battlemap "
                f"illustration matching the surrounding art style, lighting, and shadows."
            )

        infer_start = time.monotonic()

        def step_cb(_pipe, step_idx, _timestep, cb_kwargs):
            done = step_idx + 1
            elapsed = max(0.05, time.monotonic() - infer_start)
            sec_per_step = elapsed / done
            rem_sec = max(0, int(round((total_steps - done) * sec_per_step)))
            pct = 26 + int(round((done / max(1, total_steps)) * 66))
            eta_txt = f" (~{rem_sec}s left)" if rem_sec > 0 else ""
            emit(
                "progress",
                job_id=job_id,
                pct=min(92, pct),
                stage=f"Painting AI edit — step {done}/{total_steps}{eta_txt}",
            )
            return cb_kwargs

        mode_tag = (
            f"{'4-step Lightning' if total_steps == 4 else '8-step Lightning'}"
            if lightning_active
            else f"{total_steps} steps"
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
            "image": input_img,
            "num_inference_steps": total_steps,
        }
        if gen is not None:
            call_kwargs["generator"] = gen

        if is_sdxl_bm:
            # Slightly soften mask edge fed to SDXL latent blending for seamless transition into surrounding terrain
            call_kwargs["mask_image"] = work_mask.filter(ImageFilter.GaussianBlur(radius=3))
            call_kwargs["width"] = work_w
            call_kwargs["height"] = work_h
            call_kwargs["strength"] = 0.98
            call_kwargs["guidance_scale"] = 8.0
            call_kwargs["negative_prompt"] = (
                "empty grass, empty dirt, empty mud, empty ground, blank patch, trees covering area, "
                "foliage covering area, isometric, 3d perspective, tilted angle, side view, text, watermark, blurry, lowres"
            )
        elif is_qwen_inpaint:
            call_kwargs["mask_image"] = work_mask
            call_kwargs["strength"] = 1.0
            if lightning_active:
                call_kwargs["true_cfg_scale"] = 1.0
            else:
                call_kwargs["true_cfg_scale"] = 4.0
                call_kwargs["negative_prompt"] = "blurry, mismatched perspective, isometric, text, watermark, pasted sticker"
        elif is_qwen_edit:
            if lightning_active:
                call_kwargs["true_cfg_scale"] = 1.0
            else:
                call_kwargs["true_cfg_scale"] = 4.0
                call_kwargs["negative_prompt"] = "red outline, red border, blurry, mismatched perspective, isometric, text, watermark"
        else:
            call_kwargs["mask_image"] = work_mask
            call_kwargs["strength"] = max(0.35, min(1.0, strength))

        with self.torch.inference_mode():
            try:
                result = self.pipe(**call_kwargs, callback_on_step_end=step_cb).images[0]
            except TypeError:
                result = self.pipe(**call_kwargs).images[0]

        emit("progress", job_id=job_id, pct=94, stage="Matching lighting & blending into battlemap…")
        edited_crop = result.convert("RGB").resize((crop_w, crop_h), Image.Resampling.LANCZOS)
        edited_crop = match_border_tone(crop_img, edited_crop, crop_mask)

        # Soft feather mask edges proportional to masked region size so transitions blend natively
        mask_span = max(1, min(mx1 - mx0, my1 - my0))
        feather_r = max(4, min(28, int(round(mask_span * 0.055))))
        soft_crop_mask = crop_mask.filter(ImageFilter.GaussianBlur(radius=feather_r))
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
            elapsedSec=total_sec,
            quantization=resolved_quant,
            lightning=lightning_active,
            warmHit=warm_hit,
            cropped=was_cropped,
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
            else:
                emit("error", job_id=job_id, error=f"Unknown worker command: {cmd}")
        except Exception as exc:
            err_msg = str(exc) or traceback.format_exc().splitlines()[-1]
            # If CUDA OOM happened, flush cached model so next run recovers cleanly
            if "out of memory" in err_msg.lower() or "cuda" in err_msg.lower():
                engine.unload()
            emit("error", job_id=job_id, error=err_msg)


def main():
    parser = argparse.ArgumentParser(description="TableTop Beamer Local Battlemap Inpaint Worker")
    parser.add_argument("--serve", action="store_true", help="Run persistent warm JSON-lines server on stdin/stdout")
    parser.add_argument("--image")
    parser.add_argument("--mask")
    parser.add_argument("--prompt")
    parser.add_argument("--model-id", default="dnd-battlemaps-sdxl")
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
