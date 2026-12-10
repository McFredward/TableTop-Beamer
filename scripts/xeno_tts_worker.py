#!/usr/bin/env python3
"""
Unified persistent warm GPU/CPU Text-to-Speech daemon for TT-Beamer's Nemesis AI Xeno Player.
Supports 4 selectable local neural engines kept warm in memory:
  - qwen3-0.6b  : Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice (fast GPU, ~1.5-2.5s, native DE/EN)
  - qwen3-1.7b  : Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign (peak GPU acting, native DE/EN)
  - chatterbox  : Resemble AI ChatterboxMultilingualTTS (fast expressive GPU, ~1-2s, native DE/EN)
  - kokoro      : Kokoro-82M (ultra-fast <0.2s GPU/CPU, studio EN)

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
warnings.filterwarnings("ignore", message=".*weight_norm.*", category=FutureWarning)
warnings.filterwarnings("ignore", message=".*weight_norm.*", category=UserWarning)

QWEN_MODELS = {
    "qwen3-1.7b": os.environ.get("TT_BEAMER_QWEN_TTS_17B_MODEL", "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign"),
    "qwen3-0.6b": os.environ.get("TT_BEAMER_QWEN_TTS_06B_MODEL", "Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice"),
}

QWEN_06B_SPEAKERS = {
    "abyss": "Ryan",
    "whisper": "Aiden",
    "apex": "Uncle_Fu",
    "mother": "Serena",
    "clinical": "Dylan",
}

CHATTERBOX_PROFILES = {
    "abyss": (0.45, 0.55),
    "whisper": (0.35, 0.40),
    "apex": (0.72, 0.50),
    "mother": (0.38, 0.60),
    "clinical": (0.42, 0.55),
}

KOKORO_VOICES = {
    "abyss": ("am_onyx", 0.90),
    "whisper": ("am_fenrir", 0.88),
    "apex": ("bm_george", 0.93),
    "mother": ("bf_isabella", 0.92),
    "clinical": ("bm_lewis", 0.97),
}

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
        try:
            torch.backends.cuda.enable_flash_sdp(True)
            torch.backends.cuda.enable_mem_efficient_sdp(True)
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


def trim_silence(wav, sr, threshold=0.004, pad_sec=0.07):
    import numpy as np

    arr = np.asarray(wav, dtype=np.float32).reshape(-1)
    if arr.size == 0:
        return arr
    peak = float(np.max(np.abs(arr)))
    if peak > 0.96:
        arr = arr * (0.94 / peak)
    above = np.flatnonzero(np.abs(arr) > threshold)
    if above.size == 0:
        return arr
    pad = int(sr * pad_sec)
    start = max(0, int(above[0]) - int(sr * 0.025))
    end = min(arr.size, int(above[-1]) + pad)
    return arr[start:end]


def encode_wav_base64(wav, sr):
    import soundfile as sf

    buf = io.BytesIO()
    sf.write(buf, wav, int(sr), format="WAV", subtype="PCM_16")
    return base64.b64encode(buf.getvalue()).decode("ascii")


def load_qwen(engine_id, model_override=None):
    import torch
    from qwen_tts import Qwen3TTSModel

    model_id = model_override or QWEN_MODELS[engine_id]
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
    load_kwargs = {"device_map": device, "dtype": dtype, "attn_implementation": attn_impl}
    try:
        model = Qwen3TTSModel.from_pretrained(model_id, **load_kwargs)
    except TypeError:
        load_kwargs["torch_dtype"] = load_kwargs.pop("dtype")
        model = Qwen3TTSModel.from_pretrained(model_id, **load_kwargs)
    except Exception:
        if attn_impl == "flash_attention_2":
            load_kwargs["attn_implementation"] = "sdpa"
            attn_impl = "sdpa"
            model = Qwen3TTSModel.from_pretrained(model_id, **load_kwargs)
        else:
            raise

    if str(device).startswith("cuda"):
        send_json({"event": "status", "stage": f"Warming up GPU kernels on {gpu_name}…", "device": device, "gpuName": gpu_name})
        try:
            with torch.inference_mode():
                if engine_id == "qwen3-0.6b":
                    model.generate_custom_voice(
                        text="Bereit.",
                        language="German",
                        speaker="Ryan",
                        instruct="Deep calm voice.",
                        max_new_tokens=48,
                    )
                else:
                    model.generate_voice_design(
                        text="Bereit.",
                        language="German",
                        instruct="A deep, calm male voice.",
                        max_new_tokens=48,
                    )
            torch.cuda.synchronize()
        except Exception as err:
            print(f"[xeno_tts_worker] warmup warning (non-fatal): {err}", file=sys.stderr)

    load_ms = int((time.perf_counter() - t0) * 1000)

    def synth(text, lang_code, voice_profile, instruct, seed):
        language = "English" if lang_code == "en" else "German"
        if isinstance(seed, int):
            torch.manual_seed(seed)
            if torch.cuda.is_available():
                torch.cuda.manual_seed_all(seed)
        est_seconds = max(3.5, min(22.0, len(text) / 12.0 + 2.5))
        max_tokens = int(est_seconds * 13)
        with torch.inference_mode():
            if engine_id == "qwen3-0.6b":
                speaker = QWEN_06B_SPEAKERS.get(voice_profile, "Ryan")
                wavs, sr = model.generate_custom_voice(
                    text=text,
                    language=language,
                    speaker=speaker,
                    instruct=instruct,
                    max_new_tokens=max_tokens,
                )
            else:
                wavs, sr = model.generate_voice_design(
                    text=text,
                    language=language,
                    instruct=instruct,
                    max_new_tokens=max_tokens,
                )
        if torch.cuda.is_available():
            torch.cuda.synchronize()
        return wavs[0], int(sr)

    return synth, model_id, device, gpu_name, attn_impl, load_ms


def load_chatterbox():
    import torch
    from chatterbox.mtl_tts import ChatterboxMultilingualTTS

    device, _dtype, gpu_name = resolve_device_and_dtype()
    dev_short = "cuda" if str(device).startswith("cuda") else device
    send_json({
        "event": "status",
        "stage": f"Loading Chatterbox Multilingual onto {gpu_name}…",
        "device": dev_short,
        "gpuName": gpu_name,
    })
    t0 = time.perf_counter()
    model = ChatterboxMultilingualTTS.from_pretrained(device=dev_short)
    if dev_short == "cuda":
        try:
            with torch.inference_mode():
                model.generate("Bereit.", language_id="de", exaggeration=0.45, cfg_weight=0.5)
            torch.cuda.synchronize()
        except Exception as err:
            print(f"[xeno_tts_worker] chatterbox warmup warning: {err}", file=sys.stderr)
    load_ms = int((time.perf_counter() - t0) * 1000)

    def synth(text, lang_code, voice_profile, _instruct, seed):
        if isinstance(seed, int):
            torch.manual_seed(seed)
            if torch.cuda.is_available():
                torch.cuda.manual_seed_all(seed)
        exag, cfg_w = CHATTERBOX_PROFILES.get(voice_profile, (0.45, 0.55))
        with torch.inference_mode():
            wav_tensor = model.generate(
                text,
                language_id="en" if lang_code == "en" else "de",
                exaggeration=exag,
                cfg_weight=cfg_w,
            )
        if torch.cuda.is_available():
            torch.cuda.synchronize()
        arr = wav_tensor.detach().cpu().float().numpy().reshape(-1)
        return arr, int(model.sr)

    return synth, "ResembleAI/chatterbox", dev_short, gpu_name, "native", load_ms


def load_kokoro():
    import numpy as np
    import torch
    from kokoro import KPipeline

    device, _dtype, gpu_name = resolve_device_and_dtype()
    dev_short = "cuda" if str(device).startswith("cuda") else ("mps" if device == "mps" else "cpu")
    send_json({
        "event": "status",
        "stage": f"Loading Kokoro-82M onto {gpu_name}…",
        "device": dev_short,
        "gpuName": gpu_name,
    })
    t0 = time.perf_counter()
    try:
        pipe_a = KPipeline(lang_code="a", repo_id="hexgrad/Kokoro-82M", device=dev_short)
    except TypeError:
        pipe_a = KPipeline(lang_code="a", repo_id="hexgrad/Kokoro-82M")
    try:
        pipe_b = KPipeline(lang_code="b", repo_id="hexgrad/Kokoro-82M", model=pipe_a.model)
    except TypeError:
        pipe_b = KPipeline(lang_code="b", repo_id="hexgrad/Kokoro-82M")
    pipelines = {"a": pipe_a, "b": pipe_b}

    # Tiny warmup
    try:
        with torch.inference_mode():
            for _, _, _audio in pipelines["a"]("Ready.", voice="am_onyx", speed=0.92):
                break
        if torch.cuda.is_available():
            torch.cuda.synchronize()
    except Exception as err:
        print(f"[xeno_tts_worker] kokoro warmup warning: {err}", file=sys.stderr)
    load_ms = int((time.perf_counter() - t0) * 1000)

    def synth(text, _lang_code, voice_profile, _instruct, _seed):
        voice_name, speed = KOKORO_VOICES.get(voice_profile, ("am_onyx", 0.90))
        pipe_key = "b" if voice_name.startswith("b") else "a"
        pipe = pipelines[pipe_key]
        chunks = []
        with torch.inference_mode():
            for _gs, _ps, audio in pipe(text, voice=voice_name, speed=speed):
                if audio is not None:
                    if hasattr(audio, "detach"):
                        audio = audio.detach().cpu().float().numpy()
                    chunks.append(np.asarray(audio, dtype=np.float32).reshape(-1))
        if torch.cuda.is_available():
            torch.cuda.synchronize()
        if not chunks:
            raise RuntimeError("Kokoro produced empty audio")
        return np.concatenate(chunks), 24000

    return synth, "hexgrad/Kokoro-82M", dev_short, gpu_name, "native", load_ms


def main():
    parser = argparse.ArgumentParser(description="TT-Beamer multi-model local neural TTS worker")
    parser.add_argument("--engine", default="qwen3-1.7b", choices=["qwen3-0.6b", "qwen3-1.7b", "chatterbox", "kokoro"])
    parser.add_argument("--model", default=None)
    parser.add_argument("--preload-only", action="store_true")
    args = parser.parse_args()

    try:
        if args.engine in ("qwen3-0.6b", "qwen3-1.7b"):
            synth_fn, model_id, device, gpu_name, attn_impl, load_ms = load_qwen(args.engine, args.model)
        elif args.engine == "chatterbox":
            synth_fn, model_id, device, gpu_name, attn_impl, load_ms = load_chatterbox()
        elif args.engine == "kokoro":
            synth_fn, model_id, device, gpu_name, attn_impl, load_ms = load_kokoro()
        else:
            raise ValueError(f"Unsupported engine: {args.engine}")
    except Exception as err:
        send_json({"event": "fatal", "error": str(err)})
        sys.exit(1)

    send_json({
        "event": "ready",
        "engine": args.engine,
        "model": model_id,
        "device": device,
        "gpuName": gpu_name,
        "attnImpl": attn_impl,
        "loadMs": load_ms,
    })

    if args.preload_only:
        return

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
            send_json({"id": req_id, "ok": True, "engine": args.engine, "device": device, "gpuName": gpu_name, "model": model_id})
            continue

        if cmd == "shutdown":
            send_json({"id": req_id, "ok": True})
            break

        if cmd != "synthesize":
            send_json({"id": req_id, "ok": False, "error": f"Unknown cmd: {cmd}"})
            continue

        text = str(req.get("text") or "").strip()
        lang_code = "en" if str(req.get("language") or "de").lower().startswith("en") else "de"
        voice_profile = str(req.get("voiceProfile") or "abyss").strip().lower()
        instruct = str(req.get("instruct") or "A deep, calm, menacing male sci-fi narrator voice.").strip()
        seed = req.get("seed")

        if not text:
            send_json({"id": req_id, "ok": False, "error": "Empty text"})
            continue

        t0 = time.perf_counter()
        try:
            raw_wav, sr = synth_fn(text, lang_code, voice_profile, instruct, seed)
            wav = trim_silence(raw_wav, sr)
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
                "engine": args.engine,
            })
        except Exception as err:
            send_json({"id": req_id, "ok": False, "error": str(err)})


if __name__ == "__main__":
    main()
