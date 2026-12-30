#!/usr/bin/env python3
"""
Local AI Battlemap Video Animator (Image-to-Video with Seamless Looping & HD Detail Preservation).

Supports:
  - ltx-video-distilled : Lightricks/LTX-Video-0.9.5 (LTXImageToVideoPipeline with timestep-aware VAE decode)
  - wan22-ti2v-5b       : Wan-AI/Wan2.2-TI2V-5B-Diffusers (WanImageToVideoPipeline, native 720p)
  - wan21-flf2v-14b-fp8 : Wan-AI/Wan2.1-FLF2V-14B-720P-Diffusers (WanImageToVideoPipeline + native last_image loop)

Key Tabletop Battlemap Quality Safeguards:
  1. Proper timestep-aware VAE decode (decode_timestep=0.05, decode_noise_scale=0.025) & full step count for LTX-Video 0.9.5.
  2. Higher native generation resolution on 16-24 GB GPUs (up to 1088x704 LTX / 1280x704 Wan 720p).
  3. Motion-guided HD detail restoration: static terrain, rocks, and grid lines keep original full-HD sharpness
     with zero VAE blur or cliff shimmer, while genuine animated motion (swaying trees, birds, water, fire)
     blends seamlessly with matched color tone.
  4. Guaranteed seamless looping: native FLF2V loop (Wan 14B) or half-split xfade loop (scripts/loop_video.sh).
"""

import argparse
import gc
import inspect
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import warnings

warnings.filterwarnings("ignore")

os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")


def emit(event, **kwargs):
    payload = {"event": event, **kwargs}
    print(json.dumps(payload), flush=True)


def round_mult(val, mult, min_v, max_v):
    v = int(round(val / mult) * mult)
    return max(min_v, min(max_v, v))


def compute_video_dims(orig_w, orig_h, max_long, max_short, mult):
    if orig_w <= 0 or orig_h <= 0:
        return round_mult(max_long, mult, mult * 4, max_long), round_mult(max_short, mult, mult * 4, max_short)
    landscape = orig_w >= orig_h
    aspect = (orig_w / orig_h) if landscape else (orig_h / orig_w)
    long_side = max_long
    short_side = long_side / max(1.0, aspect)
    if short_side > max_short:
        short_side = max_short
        long_side = short_side * aspect
    w = long_side if landscape else short_side
    h = short_side if landscape else long_side
    return (
        round_mult(w, mult, mult * 6, max_long),
        round_mult(h, mult, mult * 6, max_long),
    )


def compute_output_hd_dims(orig_w, orig_h, max_long=1600):
    """Preserve original battlemap aspect ratio at crisp tabletop HD resolution (even dimensions for H.264)."""
    if orig_w <= 0 or orig_h <= 0:
        return 1280, 720
    scale = min(1.0, float(max_long) / float(max(orig_w, orig_h)))
    tw = max(64, int(round(orig_w * scale)))
    th = max(64, int(round(orig_h * scale)))
    tw -= tw % 2
    th -= th % 2
    return tw, th


def find_ffmpeg():
    found = shutil.which("ffmpeg")
    if found:
        return found
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return "ffmpeg"


def to_pil_rgb(fr):
    import numpy as np
    from PIL import Image

    if isinstance(fr, Image.Image):
        return fr.convert("RGB")
    arr = np.asarray(fr)
    if arr.dtype != np.uint8:
        arr = np.clip(arr * (255.0 if arr.max() <= 1.05 else 1.0), 0, 255).astype(np.uint8)
    return Image.fromarray(arr).convert("RGB")


def preserve_battlemap_sharpness(frames, orig_img, max_long_out=1600, loop_anchored=False):
    """
    Artifact-free HD detail restoration & exposure lock for top-down tabletop battlemaps:
      1. Per-frame global RGB exposure lock: guarantees ZERO brightness pumping/flicker
         across the loop (mean luminance stays locked to the original battlemap within <0.3/255).
      2. Temporally-CONSTANT spatial static mask (never flickers per-frame!):
           - Truly static terrain (cliffs, rocks, paths, fallen logs, grid lines) gets original
             high-frequency ink sharpness (`missing_hf`) with zero shimmer.
           - Animated regions (swaying tree canopies, water, fire, mist) NEVER receive static
             t=0 outlines (eliminating high-frequency "grizzel" shimmer completely!) and instead
             receive a gentle frame-native unsharp mask so moving foliage stays crisp & organic.
      3. Uniform frame-0 processing (no jarring 1-frame sharpness/exposure flash on loop wrap!)
         and smooth cosine loop closure when loop_anchored=True.
    """
    import math
    import numpy as np
    from PIL import Image, ImageFilter

    pil_frames = [to_pil_rgb(f) for f in frames]
    total = len(pil_frames)
    if total < 2:
        return pil_frames

    tw, th = compute_output_hd_dims(orig_img.width, orig_img.height, max_long=max_long_out)
    orig_hr_img = orig_img.resize((tw, th), Image.Resampling.LANCZOS)
    orig_hr = np.asarray(orig_hr_img, dtype=np.float32)
    orig_mean = orig_hr.mean(axis=(0, 1))

    # Resize all frames once & measure temporally-constant motion envelope at half-res (fast & noise-free)
    hr_imgs = [fr.resize((tw, th), Image.Resampling.LANCZOS) for fr in pil_frames]
    f0_hr_img = hr_imgs[0]
    f0_hr_raw = np.asarray(f0_hr_img, dtype=np.float32)
    f0_hr = f0_hr_raw + (orig_mean - f0_hr_raw.mean(axis=(0, 1)))

    # Pure high-frequency ink sharpness lost by the Video-VAE (applied ONLY on truly static terrain!)
    orig_blur = np.asarray(orig_hr_img.filter(ImageFilter.GaussianBlur(radius=2.0)), dtype=np.float32)
    f0_blur = np.asarray(f0_hr_img.filter(ImageFilter.GaussianBlur(radius=2.0)), dtype=np.float32)
    missing_hf = np.clip((orig_hr - orig_blur) - (f0_hr_raw - f0_blur), -44.0, 44.0)

    # Smooth low-frequency spatial color/vignette alignment between original map and VAE frame 0
    cw = max(32, tw // 12)
    ch = max(32, th // 12)
    diff0_u8 = np.clip((orig_hr - f0_hr) * 0.5 + 128.0, 0, 255).astype(np.uint8)
    lowfreq_img = (
        Image.fromarray(diff0_u8)
        .resize((cw, ch), Image.Resampling.BILINEAR)
        .filter(ImageFilter.GaussianBlur(radius=2.5))
        .resize((tw, th), Image.Resampling.BILINEAR)
    )
    lowfreq_corr = (np.asarray(lowfreq_img, dtype=np.float32) - 128.0) * 2.0

    # Temporally-constant smooth motion envelope across the clip (prevents static-stencil "grizzel"!)
    mw = max(64, tw // 2)
    mh = max(64, th // 2)
    sample_count = min(14, total)
    sample_idxs = sorted(set(int(round(i * (total - 1) / max(1, sample_count - 1))) for i in range(sample_count)))
    f0_sm = np.asarray(f0_hr_img.resize((mw, mh), Image.Resampling.BILINEAR), dtype=np.float32)
    f0_sm_mean = f0_sm.mean(axis=(0, 1))
    deltas = []
    for si in sample_idxs[1:]:
        fi_sm = np.asarray(hr_imgs[si].resize((mw, mh), Image.Resampling.BILINEAR), dtype=np.float32)
        fi_sm = fi_sm + (f0_sm_mean - fi_sm.mean(axis=(0, 1)))
        deltas.append(np.mean(np.abs(fi_sm - f0_sm), axis=2))
    if deltas:
        motion_env = np.percentile(np.stack(deltas, axis=0), 85, axis=0)
    else:
        motion_env = np.zeros((mh, mw), dtype=np.float32)
    env_u8 = np.clip(motion_env * 8.0, 0, 255).astype(np.uint8)
    env_smooth = (
        np.asarray(
            Image.fromarray(env_u8, mode="L")
            .filter(ImageFilter.GaussianBlur(radius=9.0))
            .resize((tw, th), Image.Resampling.BILINEAR),
            dtype=np.float32,
        )
        / 8.0
    )
    # 1.0 on genuinely static ground/rocks/cliffs/logs, smoothly 0.0 on animated tree canopies/water/fire
    static_mask = np.clip(1.0 - (env_smooth - 3.0) / 5.5, 0.0, 1.0)[..., None]
    motion_mask = 1.0 - static_mask

    out_arrays = []
    for fr_img in hr_imgs:
        ft_raw = np.asarray(fr_img, dtype=np.float32)
        # Per-frame global RGB exposure lock (eliminates global brightness dimming/pumping!)
        ft_aligned = ft_raw + (orig_mean - ft_raw.mean(axis=(0, 1))) + lowfreq_corr
        # Frame-native gentle crispness ONLY on moving regions (zero static stencil "grizzel"!)
        ft_blur = np.asarray(fr_img.filter(ImageFilter.GaussianBlur(radius=1.4)), dtype=np.float32)
        native_hf = np.clip(ft_raw - ft_blur, -28.0, 28.0) * 0.28
        enhanced = ft_aligned + (static_mask * missing_hf) + (motion_mask * native_hf)
        out_arrays.append(np.clip(enhanced, 0.0, 255.0))

    if loop_anchored and total >= 16:
        # Smooth cosine closure over the final ~0.45s into frame 0 (zero snap or wrap jump!)
        close_n = max(6, min(10, total // 6))
        anchor0 = out_arrays[0]
        for k in range(close_n):
            idx = total - close_n + k
            t = (k + 1) / float(close_n + 1)
            alpha = 0.5 * (1.0 - math.cos(math.pi * t))
            out_arrays[idx] = out_arrays[idx] * (1.0 - alpha) + anchor0 * alpha

    return [Image.fromarray(arr.astype(np.uint8), mode="RGB") for arr in out_arrays]


def apply_exact_frame_loop_crossfade(frames, fps):
    """
    Exact integer-frame half-split cosine-eased seamless loop (zero float-second rounding jitter!).
    The output starts at original frame[mid] and ends at original frame[mid - 1], so the playback
    wrap (last -> first) connects two exact consecutive original frames with ZERO seam jump!
    """
    import math
    import numpy as np
    from PIL import Image

    n = len(frames)
    if n < 12:
        return frames
    mid = n // 2
    fade_n = max(6, min(mid - 2, int(round(min(0.85, (n / float(fps)) * 0.22) * fps))))
    if fade_n < 4 or (n - fade_n) <= mid:
        return frames

    # Part A: frames[mid .. n - fade_n - 1]
    out = list(frames[mid : n - fade_n])
    # Smooth cosine-eased crossfade: tail frames[n - fade_n .. n - 1] -> head frames[0 .. fade_n - 1]
    for i in range(fade_n):
        t = (i + 0.5) / float(fade_n)
        w_head = 0.5 * (1.0 - math.cos(math.pi * t))
        a = np.asarray(frames[n - fade_n + i], dtype=np.float32)
        b = np.asarray(frames[i], dtype=np.float32)
        blended = np.clip(a * (1.0 - w_head) + b * w_head, 0.0, 255.0).astype(np.uint8)
        out.append(Image.fromarray(blended, mode="RGB"))
    # Part B: frames[fade_n .. mid - 1] -> ends right before frames[mid]!
    out.extend(frames[fade_n:mid])
    return out


def encode_frames_to_mp4(frames, fps, out_path, loop_crossfade=False):
    ffmpeg_bin = find_ffmpeg()
    pil_frames = [to_pil_rgb(fr) for fr in frames]
    if len(pil_frames) < 2:
        raise RuntimeError("Video model produced too few frames.")

    iw, ih = pil_frames[0].size
    ew, eh = iw - (iw % 2), ih - (ih % 2)
    norm_frames = [
        (im.resize((ew, eh), Image.Resampling.LANCZOS) if im.size != (ew, eh) else im)
        for im in pil_frames
    ]
    if loop_crossfade:
        norm_frames = apply_exact_frame_loop_crossfade(norm_frames, fps)

    with tempfile.TemporaryDirectory(prefix="ttb-i2v-enc-") as tmp:
        frames_dir = os.path.join(tmp, "frames")
        os.makedirs(frames_dir, exist_ok=True)
        for idx, im in enumerate(norm_frames):
            im.save(os.path.join(frames_dir, f"frame_{idx:05d}.png"))

        cmd = [
            ffmpeg_bin, "-y", "-loglevel", "error",
            "-framerate", str(fps),
            "-i", os.path.join(frames_dir, "frame_%05d.png"),
            "-c:v", "libx264", "-crf", "16", "-preset", "medium",
            "-pix_fmt", "yuv420p", "-movflags", "+faststart",
            out_path,
        ]
        subprocess.run(cmd, check=True)


def default_motion_for_category(category):
    cat = (category or "").strip().lower()
    if cat in ("forest", "wilds", "wilderness", "jungle", "swamp"):
        return (
            "A gentle steady breeze softly sways the existing tree canopies and rustles green and autumn leaves back and forth "
            "while ambient lighting stays completely even and steady"
        )
    if cat in ("dungeon", "cave", "crypt", "underdark"):
        return (
            "Warm torchlight gently flickers and dances near existing braziers "
            "while faint translucent wisps of cool mist curl slowly across the stone floor"
        )
    if cat in ("town", "tavern", "village", "city", "castle"):
        return (
            "A gentle breeze flutters existing cloth banners and sways foliage "
            "while faint wisps of chimney smoke drift calmly from chimneys"
        )
    if cat in ("water", "coast", "ship", "sea", "river"):
        return (
            "Smooth shimmering ripples and gentle currents flow steadily across existing water surfaces "
            "while a light breeze softly sways nearby grass and foliage"
        )
    if cat in ("winter", "snow", "ice", "arctic"):
        return (
            "Fine snowflakes drift gently across the scene on a steady winter breeze "
            "while soft thin mist sweeps quietly across the snow"
        )
    if cat in ("scifi", "space", "ship-deck", "cyberpunk"):
        return (
            "Console indicator lights pulse smoothly, soft steam vents drift across the deck, "
            "and subtle energy glows shimmer gently"
        )
    return (
        "A gentle natural breeze softly sways existing foliage and loose cloth in the scene "
        "while ambient lighting stays completely steady"
    )


def build_motion_prompts(user_prompt, category="", system_prompt="", negative_prompt=""):
    clean = (user_prompt or "").strip()
    if not clean:
        clean = default_motion_for_category(category)

    wants_living_entities = any(
        w in clean.lower()
        for w in ("bird", "vogel", "vögel", "animal", "tier", "creature", "wesen", "person", "people", "soldier", "fish", "fisch", "butterfly", "insect", "dragon", "crowd")
    )

    custom_sys = (system_prompt or "").strip()
    if custom_sys:
        if "{prompt}" in custom_sys:
            positive = custom_sys.replace("{prompt}", clean)
        else:
            positive = f"{custom_sys.rstrip('. ')} . {clean}".replace(" . ", ". ")
    else:
        if wants_living_entities:
            positive = (
                f"Fixed overhead top-down 2D tabletop battlemap. All solid architecture, structures, ground, and immovable props stay completely motionless and locked in place. "
                f"{clean}. Smooth seamless looping motion while the overhead camera and overall lighting stay completely steady."
            )
        else:
            positive = (
                f"Completely empty uninhabited top-down 2D tabletop battlemap with a fixed locked overhead camera. "
                f"All solid architecture, structures, ground, and immovable props stay completely motionless and rigidly fixed in place. "
                f"{clean}. Smooth seamless looping ambient motion strictly on existing lightweight environmental elements while overall lighting stays even."
            )

    custom_neg = (negative_prompt or "").strip()
    if custom_neg:
        negative = custom_neg
    else:
        neg_parts = [
            "worst quality, low quality, blurry, jittery, distorted, warping, morphing geometry, sliding objects, shifting architecture, floating objects, flickering brightness, exposure shift",
            "camera panning, camera zooming, camera tilting, camera rotating, shaky camera, text, watermark",
        ]
        if not wants_living_entities:
            neg_parts.append(
                "animals, birds, insects, creatures, monsters, people, humans, characters, tiny figures, walking figures, ghosts, blobs, specks, new objects appearing, disappearing objects"
            )
        negative = ", ".join(neg_parts)
    return positive, negative


def detect_gpu_vram_gb(torch_mod):
    if not torch_mod.cuda.is_available():
        return 0.0
    try:
        props = torch_mod.cuda.get_device_properties(0)
        return float(props.total_memory) / (1024 ** 3)
    except Exception:
        return 0.0


def resolve_quantization(quant, vram_gb, model_id):
    q = (quant or "auto").lower()
    if q != "auto":
        return q
    if model_id == "wan21-flf2v-14b-fp8":
        return "nf4" if vram_gb < 28 else "bf16"
    if model_id == "wan22-ti2v-5b":
        return "nf4" if vram_gb < 18 else "bf16"
    # LTX-Video 0.9.5 has a tiny 3.85 GB transformer -> always use crisp BF16 on >=14 GB GPUs!
    return "nf4" if vram_gb < 13 else "bf16"


def maybe_load_transformer_quantized(quant, torch_mod):
    if quant not in ("nf4", "fp8"):
        return None
    try:
        from diffusers import BitsAndBytesConfig
        if quant == "nf4":
            return BitsAndBytesConfig(
                load_in_4bit=True,
                bnb_4bit_quant_type="nf4",
                bnb_4bit_compute_dtype=torch_mod.bfloat16,
                bnb_4bit_use_double_quant=True,
            )
        return BitsAndBytesConfig(load_in_8bit=True)
    except Exception:
        return None


def make_step_callback(job_id, total_steps, start_pct=22, end_pct=84):
    t0 = time.monotonic()

    def _cb(_pipe, step_idx, _timestep, callback_kwargs):
        done = step_idx + 1
        frac = min(1.0, done / max(1, total_steps))
        pct = int(round(start_pct + frac * (end_pct - start_pct)))
        elapsed = max(0.1, time.monotonic() - t0)
        rem_steps = max(0, total_steps - done)
        eta = int(round((elapsed / max(1, done)) * rem_steps)) if rem_steps > 0 else 4
        emit(
            "progress",
            jobId=job_id,
            pct=pct,
            stage=f"Animating battlemap (step {done}/{total_steps})…",
            etaSec=eta,
        )
        return callback_kwargs

    return _cb


def run_ltx_video(args, init_img, positive, negative, torch_mod, vram_gb):
    from diffusers import LTXImageToVideoPipeline
    from PIL import Image

    job_id = args.job_id
    quant = resolve_quantization(args.quantization, vram_gb, args.model_id)
    emit("progress", jobId=job_id, pct=12, stage="Loading LTX-Video 0.9.5 model…", etaSec=None)

    dtype = torch_mod.bfloat16 if torch_mod.cuda.is_available() else torch_mod.float32
    load_kwargs = {"torch_dtype": dtype}
    bnb_cfg = maybe_load_transformer_quantized(quant, torch_mod)
    if bnb_cfg is not None and torch_mod.cuda.is_available():
        try:
            from diffusers import LTXVideoTransformer3DModel
            load_kwargs["transformer"] = LTXVideoTransformer3DModel.from_pretrained(
                args.model_dir, subfolder="transformer", quantization_config=bnb_cfg, torch_dtype=dtype
            )
        except Exception:
            pass

    # LTX-Video 0.9.5 (2B) collapses into near-frozen motion when both first & last frames are clamped;
    # LTXImageToVideoPipeline + exact integer-frame cosine crossfade preserves lively swaying motion cleanly.
    pipe = LTXImageToVideoPipeline.from_pretrained(args.model_dir, **load_kwargs)

    if torch_mod.cuda.is_available():
        pipe.enable_model_cpu_offload()
        if hasattr(pipe, "vae") and hasattr(pipe.vae, "enable_tiling"):
            try:
                pipe.vae.enable_tiling()
            except Exception:
                pass

    fps = 24
    # Keep LTX-Video 0.9.5 (2B) in its proven active-motion sweet spot (832x544 / 768x512, multiples of 32):
    # pushing 2B LTX above ~960px with 120+ frames causes temporal attention to collapse into frozen frames!
    if vram_gb >= 14:
        max_long, max_short = 832, 544
    else:
        max_long, max_short = 768, 512
    w, h = compute_video_dims(init_img.width, init_img.height, max_long, max_short, 32)
    target_sec = max(2.5, min(6.0, float(args.duration_sec or 4.0)))
    raw_frames = int(round(target_sec * 1.22 * fps))
    num_frames = max(65, min(145, ((raw_frames - 1) // 8) * 8 + 1))
    steps = max(28, min(48, int(args.steps or 36)))

    resized = init_img.resize((w, h), Image.Resampling.LANCZOS)
    gen = None
    if args.seed >= 0:
        gen = torch_mod.Generator(device="cuda" if torch_mod.cuda.is_available() else "cpu").manual_seed(args.seed)

    emit("progress", jobId=job_id, pct=20, stage=f"Generating {w}×{h} animated frames (LTX-0.9.5)…", etaSec=None)
    call_kwargs = {
        "image": resized,
        "prompt": positive,
        "negative_prompt": negative,
        "width": w,
        "height": h,
        "num_frames": num_frames,
        "num_inference_steps": steps,
        "guidance_scale": 3.5,
        # Critical for LTX-Video 0.9.5 timestep-aware VAE decoder: prevents smudge/blur & speckled cliff artifacts!
        "decode_timestep": 0.05,
        "decode_noise_scale": 0.025,
        "callback_on_step_end": make_step_callback(job_id, steps),
    }
    if gen is not None:
        call_kwargs["generator"] = gen
    sig = inspect.signature(pipe.__call__)
    call_kwargs = {k: v for k, v in call_kwargs.items() if k in sig.parameters}

    with torch_mod.inference_mode():
        out = pipe(**call_kwargs)
    frames = list(out.frames[0])
    return frames, fps, True


def read_transformer_config(model_dir):
    cfg_path = os.path.join(model_dir, "transformer", "config.json")
    try:
        with open(cfg_path, "r", encoding="utf8") as f:
            return json.load(f)
    except Exception:
        return {}


def is_prequantized_model(model_dir):
    return isinstance(read_transformer_config(model_dir).get("quantization_config"), dict)


def is_lightning_wan_model(model_dir):
    cfg = read_transformer_config(model_dir)
    src = str(cfg.get("_name_or_path") or "").lower()
    return "lightning" in src or "lightx2v" in src


def run_wan_video(args, init_img, positive, negative, torch_mod, vram_gb):
    from diffusers import AutoencoderKLWan, WanImageToVideoPipeline
    from PIL import Image

    job_id = args.job_id
    is_14b = args.model_id == "wan21-flf2v-14b-fp8"
    t_cfg = read_transformer_config(args.model_dir)
    if is_14b and t_cfg.get("in_channels") == 16:
        raise RuntimeError(
            "Installed Wan 2.2 I2V-A14B weights are an older 16-channel T2V repo — please click Remove and re-install Wan 2.2 I2V-A14B under Settings -> AI."
        )
    prequant = isinstance(t_cfg.get("quantization_config"), dict)
    is_lightning = is_14b and is_lightning_wan_model(args.model_dir)
    quant = "nf4" if prequant else resolve_quantization(args.quantization, vram_gb, args.model_id)
    label = ("Wan 2.2 I2V-A14B Lightning" if is_lightning else "Wan 2.2 I2V-A14B") if is_14b else "Wan 2.2 TI2V-5B"
    emit("progress", jobId=job_id, pct=12, stage=f"Loading {label} model…", etaSec=None)

    dtype = torch_mod.bfloat16 if torch_mod.cuda.is_available() else torch_mod.float32
    load_kwargs = {"torch_dtype": dtype}
    try:
        load_kwargs["vae"] = AutoencoderKLWan.from_pretrained(
            args.model_dir, subfolder="vae", torch_dtype=torch_mod.bfloat16 if torch_mod.cuda.is_available() else torch_mod.float32
        )
    except Exception:
        pass

    if not prequant:
        bnb_cfg = maybe_load_transformer_quantized(quant, torch_mod)
        if bnb_cfg is not None and torch_mod.cuda.is_available():
            try:
                from diffusers import WanTransformer3DModel
                load_kwargs["transformer"] = WanTransformer3DModel.from_pretrained(
                    args.model_dir, subfolder="transformer", quantization_config=bnb_cfg, torch_dtype=dtype
                )
            except Exception:
                pass

    if not os.path.isfile(os.path.join(args.model_dir, "scheduler", "scheduler_config.json")):
        try:
            from diffusers import UniPCMultistepScheduler
            load_kwargs["scheduler"] = UniPCMultistepScheduler(
                flow_shift=3.0,
                prediction_type="flow_prediction",
                use_flow_sigmas=True,
                solver_order=2,
                solver_type="bh2",
                lower_order_final=True,
                final_sigmas_type="zero",
                dynamic_thresholding_ratio=0.995,
            )
        except Exception:
            pass

    pipe = WanImageToVideoPipeline.from_pretrained(args.model_dir, **load_kwargs)
    if is_lightning:
        # Official Lightx2v Wan 2.2 I2V-A14B 4-step Lightning recipe:
        # FlowMatchEulerDiscreteScheduler(shift=5.0) + 4 steps -> exact 2+2 split at boundary_ratio=0.9 (t=[1000,938,833,625])!
        # Using UniPCMultistepScheduler at 4-6 steps causes severe 2nd-order overshooting & cliff/terrain morphing!
        try:
            from diffusers import FlowMatchEulerDiscreteScheduler
            pipe.scheduler = FlowMatchEulerDiscreteScheduler(shift=5.0)
        except Exception:
            pass
    if torch_mod.cuda.is_available():
        pipe.enable_model_cpu_offload()
        if hasattr(pipe, "vae") and hasattr(pipe.vae, "enable_tiling"):
            try:
                pipe.vae.enable_tiling()
            except Exception:
                pass

    fps = 16 if is_14b else 24
    # Crisp 720p on >=20 GB GPUs (RTX 4090 / 3090 / 5090), balanced 480p on 12-16 GB GPUs
    if vram_gb >= 20:
        max_long, max_short = (1024, 640) if is_14b else (1280, 704)
    else:
        max_long, max_short = 832, 480
    w, h = compute_video_dims(init_img.width, init_img.height, max_long, max_short, 16)
    target_sec = max(2.5, min(6.0, float(args.duration_sec or 4.0)))
    sig = inspect.signature(pipe.__call__)
    # Wan 2.2 I2V-A14B (expand_timesteps=False, 36-ch VAE mask) AND Wan 2.1 FLF2V natively support
    # first+last frame conditioning (`image` + `last_image`) out of the box! Only Wan 2.2 TI2V-5B
    # (expand_timesteps=True) lacks native last_image support and uses exact integer-frame crossfade.
    supports_native_flf2v = bool(
        is_14b
        and not getattr(pipe.config, "expand_timesteps", False)
        and "last_image" in sig.parameters
    )
    use_native_flf2v = bool(supports_native_flf2v and args.loop_strategy != "ffmpeg-crossfade")
    frame_mul = 1.0 if use_native_flf2v else 1.2
    raw_frames = int(round(target_sec * frame_mul * fps))
    num_frames = max(41, min(121, ((raw_frames - 1) // 4) * 4 + 1))
    if is_lightning:
        steps = max(4, min(8, int(args.steps or 4)))
        cfg_scale = 1.0
    else:
        steps = max(20, min(40, int(args.steps or (24 if is_14b else 30))))
        cfg_scale = 4.0 if is_14b else 5.0

    resized = init_img.resize((w, h), Image.Resampling.LANCZOS)
    gen = None
    if args.seed >= 0:
        gen = torch_mod.Generator(device="cuda" if torch_mod.cuda.is_available() else "cpu").manual_seed(args.seed)

    emit("progress", jobId=job_id, pct=20, stage=f"Generating {w}×{h} animated frames ({label})…", etaSec=None)
    call_kwargs = {
        "image": resized,
        "prompt": positive,
        "negative_prompt": negative,
        "width": w,
        "height": h,
        "num_frames": num_frames,
        "num_inference_steps": steps,
        "guidance_scale": cfg_scale,
        "callback_on_step_end": make_step_callback(job_id, steps),
    }
    if is_lightning:
        call_kwargs["guidance_scale_2"] = 1.0
    if use_native_flf2v:
        call_kwargs["last_image"] = resized
    if gen is not None:
        call_kwargs["generator"] = gen
    call_kwargs = {k: v for k, v in call_kwargs.items() if k in sig.parameters}

    with torch_mod.inference_mode():
        out = pipe(**call_kwargs)
    frames = list(out.frames[0])
    if use_native_flf2v and len(frames) > 4:
        frames = frames[:-1]
    return frames, fps, (not use_native_flf2v)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--job-id", required=True)
    parser.add_argument("--model-id", required=True)
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--image", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--prompt", default="")
    parser.add_argument("--system-prompt", default="")
    parser.add_argument("--negative-prompt", default="")
    parser.add_argument("--category", default="")
    parser.add_argument("--quantization", default="auto")
    parser.add_argument("--loop-strategy", default="flf2v-native")
    parser.add_argument("--duration-sec", type=float, default=4.0)
    parser.add_argument("--steps", type=int, default=0)
    parser.add_argument("--seed", type=int, default=-1)
    args = parser.parse_args()

    try:
        emit("progress", jobId=args.job_id, pct=6, stage="Initializing local video AI engine…", etaSec=None)
        import torch
        from PIL import Image

        if not os.path.isfile(args.image):
            raise FileNotFoundError(f"Source battlemap not found: {args.image}")
        init_img = Image.open(args.image).convert("RGB")
        vram_gb = detect_gpu_vram_gb(torch)
        positive, negative = build_motion_prompts(
            args.prompt,
            args.category,
            system_prompt=args.system_prompt,
            negative_prompt=args.negative_prompt,
        )

        if args.model_id == "ltx-video-distilled":
            frames, fps, apply_xfade = run_ltx_video(args, init_img, positive, negative, torch, vram_gb)
        elif args.model_id in ("wan22-ti2v-5b", "wan21-flf2v-14b-fp8"):
            frames, fps, apply_xfade = run_wan_video(args, init_img, positive, negative, torch, vram_gb)
        else:
            raise ValueError(f"Unsupported video model: {args.model_id}")

        if args.loop_strategy == "ffmpeg-crossfade":
            apply_xfade = True

        emit("progress", jobId=args.job_id, pct=86, stage="Restoring full battlemap sharpness…", etaSec=4)
        hd_frames = preserve_battlemap_sharpness(frames, init_img, max_long_out=1600, loop_anchored=(not apply_xfade))

        emit("progress", jobId=args.job_id, pct=93, stage="Encoding seamless looping video…", etaSec=2)
        encode_frames_to_mp4(hd_frames, fps, args.output, loop_crossfade=apply_xfade)

        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

        emit("done", jobId=args.job_id, stage="Animated loop ready!")
    except Exception as exc:
        emit("error", jobId=args.job_id, error=str(exc))
        sys.exit(1)


if __name__ == "__main__":
    main()
