#!/usr/bin/env python3
"""
Persistent warm GPU Text-to-Speech daemon for TT-Beamer's Nemesis AI Xeno Player.
Runs Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign (Apache 2.0) kept hot in GPU VRAM so
German & English voice generation is lifelike, studio-quality, and fast (~1-2s on RTX 4090).

Protocol: JSON-lines over stdin -> stdout (all third-party logs redirected to stderr).
"""

import argparse
import base64
import io
import json
import os
import sys
import time
import warnings

os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
warnings.filterwarnings("ignore", message=".*sox.*", category=UserWarning)

MODEL_ID = os.environ.get("TT_BEAMER_QWEN_TTS_MODEL", "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign")

# Keep original stdout exclusively for clean JSON-lines RPC; redirect library prints to stderr.
PROTO_OUT = sys.stdout
sys.stdout = sys.stderr


def send_json(obj):
    PROTO_OUT.write(json.dumps(obj, ensure_ascii=False) + "\n")
    PROTO_OUT.flush()


def resolve_device_and_dtype():
    import torch

    if torch.cuda.is_available():
        torch.backends.cuda.matmul.allow_tf32 = True
        torch.backends.cudnn.allow_tf32 = True
        try:
            torch.set_float32_matmul_precision("high")
        except Exception:
            pass
        bf16 = hasattr(torch.cuda, "is_bf16_supported") and torch.cuda.is_bf16_supported()
        dtype = torch.bfloat16 if bf16 else torch.float16
        gpu_name = torch.cuda.get_device_name(0)
        return "cuda:0", dtype, gpu_name

    if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
        return "mps", torch.float16, "Apple Silicon (MPS)"

    return "cpu", torch.float32, "CPU"


def pick_attention_impl(device):
    if not str(device).startswith("cuda"):
        return "sdpa"
    try:
        import flash_attn  # noqa: F401
        return "flash_attention_2"
    except Exception:
        return "sdpa"


def trim_silence(wav, sr, threshold=0.004, pad_sec=0.08):
    import numpy as np

    arr = np.asarray(wav, dtype=np.float32).reshape(-1)
    if arr.size == 0:
        return arr
    # Normalize gentle peak headroom (-1 dBFS max) without squashing dynamics
    peak = float(np.max(np.abs(arr)))
    if peak > 0.96:
        arr = arr * (0.94 / peak)
    above = np.flatnonzero(np.abs(arr) > threshold)
    if above.size == 0:
        return arr
    pad = int(sr * pad_sec)
    start = max(0, int(above[0]) - int(sr * 0.03))
    end = min(arr.size, int(above[-1]) + pad)
    return arr[start:end]


def encode_wav_base64(wav, sr):
    import soundfile as sf

    buf = io.BytesIO()
    sf.write(buf, wav, int(sr), format="WAV", subtype="PCM_16")
    return base64.b64encode(buf.getvalue()).decode("ascii")


def load_model(model_id):
    import torch
    from qwen_tts import Qwen3TTSModel

    device, dtype, gpu_name = resolve_device_and_dtype()
    attn_impl = pick_attention_impl(device)
    send_json({
        "event": "status",
        "stage": f"Loading {model_id.split('/')[-1]} onto {gpu_name} ({attn_impl})…",
        "device": device,
        "gpuName": gpu_name,
        "attnImpl": attn_impl,
    })

    t0 = time.perf_counter()
    load_kwargs = {
        "device_map": device,
        "dtype": dtype,
        "attn_implementation": attn_impl,
    }
    try:
        model = Qwen3TTSModel.from_pretrained(model_id, **load_kwargs)
    except TypeError:
        # Fallback for older transformers/qwen-tts versions expecting torch_dtype
        load_kwargs["torch_dtype"] = load_kwargs.pop("dtype")
        model = Qwen3TTSModel.from_pretrained(model_id, **load_kwargs)
    except Exception:
        if attn_impl == "flash_attention_2":
            load_kwargs["attn_implementation"] = "sdpa"
            attn_impl = "sdpa"
            model = Qwen3TTSModel.from_pretrained(model_id, **load_kwargs)
        else:
            raise

    # Short CUDA warmup so kernels & KV-cache allocators are ready before Turn 1
    if str(device).startswith("cuda"):
        send_json({"event": "status", "stage": f"Warming up GPU kernels on {gpu_name}…", "device": device, "gpuName": gpu_name})
        try:
            with torch.inference_mode():
                model.generate_voice_design(
                    text="Bereit.",
                    language="German",
                    instruct="A deep, calm male voice.",
                    max_new_tokens=64,
                )
            torch.cuda.synchronize()
        except Exception as err:
            print(f"[xeno_tts_worker] warmup warning (non-fatal): {err}", file=sys.stderr)

    load_ms = int((time.perf_counter() - t0) * 1000)
    return model, device, gpu_name, attn_impl, load_ms


def main():
    parser = argparse.ArgumentParser(description="TT-Beamer Qwen3-TTS GPU worker")
    parser.add_argument("--model", default=MODEL_ID)
    parser.add_argument("--preload-only", action="store_true")
    args = parser.parse_args()

    try:
        model, device, gpu_name, attn_impl, load_ms = load_model(args.model)
    except Exception as err:
        send_json({"event": "fatal", "error": str(err)})
        sys.exit(1)

    send_json({
        "event": "ready",
        "model": args.model,
        "device": device,
        "gpuName": gpu_name,
        "attnImpl": attn_impl,
        "loadMs": load_ms,
    })

    if args.preload_only:
        return

    import torch

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as err:
            send_json({"id": None, "ok": False, "error": f"Invalid JSON: {err}"})
            continue

        req_id = req.get("id")
        cmd = req.get("cmd", "synthesize")

        if cmd == "ping":
            send_json({"id": req_id, "ok": True, "device": device, "gpuName": gpu_name, "model": args.model})
            continue

        if cmd == "shutdown":
            send_json({"id": req_id, "ok": True})
            break

        if cmd != "synthesize":
            send_json({"id": req_id, "ok": False, "error": f"Unknown cmd: {cmd}"})
            continue

        text = str(req.get("text") or "").strip()
        language = "English" if str(req.get("language") or "de").lower().startswith("en") else "German"
        instruct = str(req.get("instruct") or "A deep, calm, menacing male sci-fi narrator voice.").strip()
        seed = req.get("seed")

        if not text:
            send_json({"id": req_id, "ok": False, "error": "Empty text"})
            continue

        t0 = time.perf_counter()
        try:
            if isinstance(seed, int):
                torch.manual_seed(seed)
                if torch.cuda.is_available():
                    torch.cuda.manual_seed_all(seed)

            # Cap max_new_tokens proportionally to text length for faster, tighter generation (~12.5 Hz codec)
            est_seconds = max(5.0, min(28.0, len(text) / 10.0 + 4.0))
            max_tokens = int(est_seconds * 13)

            with torch.inference_mode():
                wavs, sr = model.generate_voice_design(
                    text=text,
                    language=language,
                    instruct=instruct,
                    max_new_tokens=max_tokens,
                )
            if torch.cuda.is_available():
                torch.cuda.synchronize()

            wav = trim_silence(wavs[0], sr)
            duration_sec = round(float(len(wav)) / max(1, int(sr)), 2)
            wav_b64 = encode_wav_base64(wav, sr)
            elapsed_ms = int((time.perf_counter() - t0) * 1000)

            send_json({
                "id": req_id,
                "ok": True,
                "wavBase64": wav_b64,
                "sampleRate": int(sr),
                "durationSec": duration_sec,
                "elapsedMs": elapsed_ms,
                "device": device,
                "gpuName": gpu_name,
            })
        except Exception as err:
            send_json({"id": req_id, "ok": False, "error": str(err)})


if __name__ == "__main__":
    main()
