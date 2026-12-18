#!/usr/bin/env python3
"""
Local AI Battlemap Video Animator (Image-to-Video with Seamless Looping).

Supports:
  - ltx-video-distilled : Lightricks/LTX-Video-0.9.5 (LTXImageToVideoPipeline)
  - wan22-ti2v-5b       : Wan-AI/Wan2.2-TI2V-5B-Diffusers (WanImageToVideoPipeline)
  - wan21-flf2v-14b-fp8 : Wan-AI/Wan2.1-FLF2V-14B-720P-Diffusers (WanImageToVideoPipeline + native last_image loop)

Outputs H.264 yuv420p MP4 (+faststart) with guaranteed seamless looping:
  - Native FLF2V loop (first_frame == last_frame) for Wan 2.1 FLF2V 14B
  - Half-split xfade seamless loop (same math as scripts/loop_video.sh) for all other models / crossfade mode

Streams JSON progress events to stdout for live UI progress bar + ETA.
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
    # Fit inside max_long x max_short while preserving original aspect ratio closely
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


def find_ffmpeg():
    found = shutil.which("ffmpeg")
    if found:
        return found
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return "ffmpeg"


def encode_frames_to_mp4(frames, fps, out_path, loop_crossfade=False):
    import numpy as np
    from PIL import Image

    ffmpeg_bin = find_ffmpeg()
    with tempfile.TemporaryDirectory(prefix="ttb-i2v-enc-") as tmp:
        raw_mp4 = os.path.join(tmp, "raw.mp4")
        frames_dir = os.path.join(tmp, "frames")
        os.makedirs(frames_dir, exist_ok=True)

        w, h = None, None
        saved_count = 0
        for idx, fr in enumerate(frames):
            if isinstance(fr, Image.Image):
                im = fr.convert("RGB")
            else:
                arr = np.asarray(fr)
                if arr.dtype != np.uint8:
                    arr = np.clip(arr * (255.0 if arr.max() <= 1.05 else 1.0), 0, 255).astype(np.uint8)
                im = Image.fromarray(arr).convert("RGB")
            # Ensure even dimensions for yuv420p H.264
            iw, ih = im.size
            ew, eh = iw - (iw % 2), ih - (ih % 2)
            if (ew, eh) != (iw, ih):
                im = im.resize((ew, eh), Image.Resampling.LANCZOS)
            if w is None:
                w, h = im.size
            elif im.size != (w, h):
                im = im.resize((w, h), Image.Resampling.LANCZOS)
            im.save(os.path.join(frames_dir, f"frame_{idx:05d}.png"))
            saved_count += 1

        if saved_count < 2:
            raise RuntimeError("Video model produced too few frames.")

        cmd_raw = [
            ffmpeg_bin, "-y", "-loglevel", "error",
            "-framerate", str(fps),
            "-i", os.path.join(frames_dir, "frame_%05d.png"),
            "-c:v", "libx264", "-crf", "17", "-preset", "medium",
            "-pix_fmt", "yuv420p", "-movflags", "+faststart",
            raw_mp4,
        ]
        subprocess.run(cmd_raw, check=True)

        duration = saved_count / float(fps)
        if loop_crossfade and duration >= 1.2:
            # Exact half-split xfade seamless loop (mirrors scripts/loop_video.sh):
            # Starts at HALF, plays second half -> crossfades seamlessly across original seam into first half -> ends at HALF!
            half = duration / 2.0
            fade = min(half * 0.85, max(0.35, duration * 0.25))
            offset = max(0.05, half - fade)
            flt = (
                f"[0:v]split=2[vA][vB];"
                f"[vA]trim=0:{half:.4f},setpts=PTS-STARTPTS[v1];"
                f"[vB]trim=start={half:.4f},setpts=PTS-STARTPTS[v2];"
                f"[v2][v1]xfade=transition=fade:duration={fade:.4f}:offset={offset:.4f}[v]"
            )
            cmd_loop = [
                ffmpeg_bin, "-y", "-loglevel", "error",
                "-i", raw_mp4,
                "-filter_complex", flt,
                "-map", "[v]",
                "-c:v", "libx264", "-crf", "18", "-preset", "medium",
                "-pix_fmt", "yuv420p", "-movflags", "+faststart",
                out_path,
            ]
            subprocess.run(cmd_loop, check=True)
        else:
            shutil.copyfile(raw_mp4, out_path)


def build_motion_prompts(user_prompt):
    clean = (user_prompt or "").strip()
    if not clean:
        clean = "subtle ambient environmental motion, gentle flickering light, soft drifting mist and natural surface ripples"
    positive = (
        f"Static locked overhead top-down 2D battlemap view. {clean}. "
        "Completely stationary camera, zero camera movement, zero pan, zero zoom, zero tilt, "
        "preserving exact terrain layout, crisp textures, and smooth continuous ambient motion."
    )
    negative = (
        "camera movement, panning, zooming, tilting, rotating, shaking, morphing terrain, "
        "warping geometry, new objects appearing, characters walking, text, watermark, blurry, low quality"
    )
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
    # LTX-Video 0.9.5 (2B transformer): BF16 fits nicely in >=16 GB with offload, NF4 for <=14 GB
    return "nf4" if vram_gb < 15 else "bf16"


def maybe_load_transformer_quantized(model_dir, quant, torch_mod):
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


def make_step_callback(job_id, total_steps, start_pct=25, end_pct=88):
    t0 = time.monotonic()

    def _cb(_pipe, step_idx, _timestep, callback_kwargs):
        done = step_idx + 1
        frac = min(1.0, done / max(1, total_steps))
        pct = int(round(start_pct + frac * (end_pct - start_pct)))
        elapsed = max(0.1, time.monotonic() - t0)
        rem_steps = max(0, total_steps - done)
        eta = int(round((elapsed / max(1, done)) * rem_steps)) if rem_steps > 0 else 2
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
    bnb_cfg = maybe_load_transformer_quantized(args.model_dir, quant, torch_mod)
    if bnb_cfg is not None and torch_mod.cuda.is_available():
        try:
            from diffusers import LTXVideoTransformer3DModel
            load_kwargs["transformer"] = LTXVideoTransformer3DModel.from_pretrained(
                args.model_dir, subfolder="transformer", quantization_config=bnb_cfg, torch_dtype=dtype
            )
        except Exception:
            pass

    pipe = LTXImageToVideoPipeline.from_pretrained(args.model_dir, **load_kwargs)
    if torch_mod.cuda.is_available():
        pipe.enable_model_cpu_offload()
        if hasattr(pipe, "vae") and hasattr(pipe.vae, "enable_tiling"):
            try:
                pipe.vae.enable_tiling()
            except Exception:
                pass

    fps = 24
    # LTX requires width & height divisible by 32, and num_frames = 8*k + 1
    w, h = compute_video_dims(init_img.width, init_img.height, 768, 512, 32)
    target_sec = max(2.0, min(6.0, float(args.duration_sec or 4.0)))
    raw_frames = int(round(target_sec * fps))
    num_frames = max(49, min(145, ((raw_frames - 1) // 8) * 8 + 1))
    steps = max(12, min(40, int(args.steps or 24)))

    resized = init_img.resize((w, h), Image.Resampling.LANCZOS)
    gen = None
    if args.seed >= 0:
        gen = torch_mod.Generator(device="cuda" if torch_mod.cuda.is_available() else "cpu").manual_seed(args.seed)

    emit("progress", jobId=job_id, pct=24, stage=f"Generating {w}×{h} animated frames…", etaSec=None)
    call_kwargs = {
        "image": resized,
        "prompt": positive,
        "negative_prompt": negative,
        "width": w,
        "height": h,
        "num_frames": num_frames,
        "num_inference_steps": steps,
        "guidance_scale": 3.0,
        "callback_on_step_end": make_step_callback(job_id, steps),
    }
    if gen is not None:
        call_kwargs["generator"] = gen
    sig = inspect.signature(pipe.__call__)
    call_kwargs = {k: v for k, v in call_kwargs.items() if k in sig.parameters}

    with torch_mod.inference_mode():
        out = pipe(**call_kwargs)
    frames = out.frames[0]
    return frames, fps, True  # Always apply seamless xfade loop for LTX-Video


def run_wan_video(args, init_img, positive, negative, torch_mod, vram_gb):
    from diffusers import AutoencoderKLWan, WanImageToVideoPipeline
    from PIL import Image

    job_id = args.job_id
    is_14b = args.model_id == "wan21-flf2v-14b-fp8"
    quant = resolve_quantization(args.quantization, vram_gb, args.model_id)
    label = "Wan 2.1 FLF2V 14B" if is_14b else "Wan 2.2 TI2V-5B"
    emit("progress", jobId=job_id, pct=12, stage=f"Loading {label} model…", etaSec=None)

    dtype = torch_mod.bfloat16 if torch_mod.cuda.is_available() else torch_mod.float32
    load_kwargs = {"torch_dtype": dtype}
    try:
        load_kwargs["vae"] = AutoencoderKLWan.from_pretrained(
            args.model_dir, subfolder="vae", torch_dtype=torch_mod.float32
        )
    except Exception:
        pass

    bnb_cfg = maybe_load_transformer_quantized(args.model_dir, quant, torch_mod)
    if bnb_cfg is not None and torch_mod.cuda.is_available():
        try:
            from diffusers import WanTransformer3DModel
            load_kwargs["transformer"] = WanTransformer3DModel.from_pretrained(
                args.model_dir, subfolder="transformer", quantization_config=bnb_cfg, torch_dtype=dtype
            )
        except Exception:
            pass

    pipe = WanImageToVideoPipeline.from_pretrained(args.model_dir, **load_kwargs)
    if torch_mod.cuda.is_available():
        pipe.enable_model_cpu_offload()

    fps = 16 if is_14b else 24
    max_long = 960 if (is_14b and vram_gb >= 22) else 832
    max_short = 544 if (is_14b and vram_gb >= 22) else 480
    w, h = compute_video_dims(init_img.width, init_img.height, max_long, max_short, 16)
    target_sec = max(2.0, min(6.0, float(args.duration_sec or 4.0)))
    raw_frames = int(round(target_sec * fps))
    num_frames = max(33, min(121, ((raw_frames - 1) // 4) * 4 + 1))
    steps = max(16, min(40, int(args.steps or (28 if is_14b else 24))))

    resized = init_img.resize((w, h), Image.Resampling.LANCZOS)
    gen = None
    if args.seed >= 0:
        gen = torch_mod.Generator(device="cuda" if torch_mod.cuda.is_available() else "cpu").manual_seed(args.seed)

    sig = inspect.signature(pipe.__call__)
    use_native_flf2v = bool(is_14b and args.loop_strategy != "ffmpeg-crossfade" and "last_image" in sig.parameters)

    emit("progress", jobId=job_id, pct=24, stage=f"Generating {w}×{h} animated frames…", etaSec=None)
    call_kwargs = {
        "image": resized,
        "prompt": positive,
        "negative_prompt": negative,
        "width": w,
        "height": h,
        "num_frames": num_frames,
        "num_inference_steps": steps,
        "guidance_scale": 5.0,
        "callback_on_step_end": make_step_callback(job_id, steps),
    }
    if use_native_flf2v:
        call_kwargs["last_image"] = resized
    if gen is not None:
        call_kwargs["generator"] = gen
    call_kwargs = {k: v for k, v in call_kwargs.items() if k in sig.parameters}

    with torch_mod.inference_mode():
        out = pipe(**call_kwargs)
    frames = list(out.frames[0])
    if use_native_flf2v and len(frames) > 4:
        # Drop exact duplicate final frame so the native first->last cycle loops with zero pause!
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
        positive, negative = build_motion_prompts(args.prompt)

        if args.model_id == "ltx-video-distilled":
            frames, fps, apply_xfade = run_ltx_video(args, init_img, positive, negative, torch, vram_gb)
        elif args.model_id in ("wan22-ti2v-5b", "wan21-flf2v-14b-fp8"):
            frames, fps, apply_xfade = run_wan_video(args, init_img, positive, negative, torch, vram_gb)
        else:
            raise ValueError(f"Unsupported video model: {args.model_id}")

        if args.loop_strategy == "ffmpeg-crossfade":
            apply_xfade = True

        emit("progress", jobId=args.job_id, pct=92, stage="Creating seamless looping video…", etaSec=3)
        encode_frames_to_mp4(frames, fps, args.output, loop_crossfade=apply_xfade)

        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

        emit("done", jobId=args.job_id, stage="Animated loop ready!")
    except Exception as exc:
        emit("error", jobId=args.job_id, error=str(exc))
        sys.exit(1)


if __name__ == "__main__":
    main()
