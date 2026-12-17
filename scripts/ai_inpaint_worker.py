#!/usr/bin/env python3
"""
Local Battlemap AI Inpainting Worker for TableTop Beamer.
Runs inside the on-demand venv (<root>/config/ai-models/venv) using locally installed
weights (Qwen-Image-Edit or FLUX.1 Fill [dev]) and composites the generated edit cleanly
strictly inside the user's rectangle/brush mask so unmasked map pixels remain 100% locked.
"""

import argparse
import json
import os
import sys


def emit(event: str, **kwargs):
    payload = {"event": event, **kwargs}
    print(json.dumps(payload), flush=True)


def pick_device_and_dtype(torch):
    if torch.cuda.is_available():
        props = torch.cuda.get_device_properties(0)
        vram_gb = props.total_memory / (1024 ** 3)
        dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
        return "cuda", dtype, vram_gb
    if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
        return "mps", torch.float16, 16.0
    return "cpu", torch.float32, 0.0


def round16(n: int, lo: int = 256, hi: int = 1536) -> int:
    clamped = max(lo, min(hi, int(n)))
    return max(lo, (clamped // 16) * 16)


def main():
    parser = argparse.ArgumentParser(description="TableTop Beamer Local Battlemap Inpaint Worker")
    parser.add_argument("--image", required=True)
    parser.add_argument("--mask", required=True)
    parser.add_argument("--prompt", required=True)
    parser.add_argument("--model-id", required=True)
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--strength", type=float, default=0.88)
    parser.add_argument("--steps", type=int, default=28)
    parser.add_argument("--seed", type=int, default=-1)
    args = parser.parse_args()

    emit("progress", pct=8, stage="Loading AI engine…")
    import torch
    from PIL import Image, ImageFilter

    orig_img = Image.open(args.image).convert("RGB")
    orig_w, orig_h = orig_img.size
    mask_raw = Image.open(args.mask).convert("L")
    if mask_raw.size != (orig_w, orig_h):
        mask_raw = mask_raw.resize((orig_w, orig_h), Image.Resampling.BILINEAR)

    # Compute working resolution preserving aspect ratio (max 1280px long side for fast high-res edits)
    scale = min(1.0, 1280.0 / max(orig_w, orig_h))
    work_w = round16(int(round(orig_w * scale)))
    work_h = round16(int(round(orig_h * scale)))
    work_img = orig_img.resize((work_w, work_h), Image.Resampling.LANCZOS)
    work_mask = mask_raw.resize((work_w, work_h), Image.Resampling.BILINEAR)

    device, dtype, vram_gb = pick_device_and_dtype(torch)
    use_offload = device == "cuda" and vram_gb < 20.0

    emit("progress", pct=18, stage="Loading local AI model…")
    import diffusers

    pipe = None
    is_flux_fill = args.model_id == "flux1-fill-dev-fp8"
    is_qwen_edit = args.model_id == "qwen-image-edit-fp8"

    if is_flux_fill and hasattr(diffusers, "FluxFillPipeline"):
        pipe = diffusers.FluxFillPipeline.from_pretrained(args.model_dir, torch_dtype=dtype, local_files_only=True)
    elif is_qwen_edit and hasattr(diffusers, "QwenImageEditPipeline"):
        pipe = diffusers.QwenImageEditPipeline.from_pretrained(args.model_dir, torch_dtype=dtype, local_files_only=True)
    else:
        pipe = diffusers.AutoPipelineForInpainting.from_pretrained(args.model_dir, torch_dtype=dtype, local_files_only=True)

    if use_offload and hasattr(pipe, "enable_model_cpu_offload"):
        pipe.enable_model_cpu_offload()
    elif device != "cpu":
        pipe = pipe.to(device)

    gen = None
    if args.seed >= 0:
        gen = torch.Generator(device="cpu" if use_offload else device).manual_seed(args.seed)

    total_steps = max(8, min(50, int(args.steps)))
    prompt_styled = (
        f"Top-down RPG battlemap view matching the exact art style, lighting and perspective of the existing map: {args.prompt.strip()}"
    )

    def step_cb(_pipe, step_idx, _timestep, cb_kwargs):
        pct = 28 + int(round(((step_idx + 1) / max(1, total_steps)) * 64))
        emit("progress", pct=min(92, pct), stage=f"Painting AI edit (step {step_idx + 1}/{total_steps})…")
        return cb_kwargs

    emit("progress", pct=26, stage="Painting AI edit…")
    call_kwargs = {
        "prompt": prompt_styled,
        "image": work_img,
        "num_inference_steps": total_steps,
    }
    if gen is not None:
        call_kwargs["generator"] = gen

    if is_flux_fill and hasattr(diffusers, "FluxFillPipeline") and isinstance(pipe, diffusers.FluxFillPipeline):
        call_kwargs["mask_image"] = work_mask
        call_kwargs["width"] = work_w
        call_kwargs["height"] = work_h
        call_kwargs["guidance_scale"] = 30.0
    elif is_qwen_edit and hasattr(diffusers, "QwenImageEditPipeline") and isinstance(pipe, diffusers.QwenImageEditPipeline):
        call_kwargs["true_cfg_scale"] = 4.0
        call_kwargs["negative_prompt"] = "blurry, mismatched perspective, isometric, text, watermark"
    else:
        call_kwargs["mask_image"] = work_mask
        call_kwargs["strength"] = max(0.35, min(1.0, float(args.strength)))

    try:
        result = pipe(**call_kwargs, callback_on_step_end=step_cb).images[0]
    except TypeError:
        result = pipe(**call_kwargs).images[0]

    emit("progress", pct=94, stage="Blending seamlessly into battlemap…")
    edited_full = result.convert("RGB").resize((orig_w, orig_h), Image.Resampling.LANCZOS)
    # Soft feather mask edges (~0.6% of map dimension) so the edit blends naturally while keeping unmasked map 100% intact
    feather_r = max(2, int(round(min(orig_w, orig_h) * 0.006)))
    soft_mask = mask_raw.filter(ImageFilter.GaussianBlur(radius=feather_r))
    blended = Image.composite(edited_full, orig_img, soft_mask)

    os.makedirs(os.path.dirname(os.path.abspath(args.output)), exist_ok=True)
    blended.save(args.output, format="PNG")
    emit("done", pct=100, stage="New battlemap version saved!")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr, flush=True)
        sys.exit(1)
