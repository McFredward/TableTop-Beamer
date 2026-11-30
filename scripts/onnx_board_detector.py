"""Run a fixed-size ONNX board detector that returns class logits and normalized boxes."""

import os
import sys
from importlib.util import find_spec
from pathlib import Path

import numpy as np
import onnxruntime as ort
import supervision as sv
from PIL import Image


PROVIDERS = {"cuda": "CUDAExecutionProvider", "migraphx": "MIGraphXExecutionProvider",
             "directml": "DmlExecutionProvider", "coreml": "CoreMLExecutionProvider",
             "cpu": "CPUExecutionProvider"}


def preload_cuda():
    if os.name == "nt":
        # cuDNN can load NVRTC lazily by name after ORT has loaded its DLLs.
        site = Path(ort.__file__).resolve().parent.parent
        libraries = list((site / "nvidia").glob("*/bin"))
        if (torch := find_spec("torch")) and torch.origin:
            libraries.append(Path(torch.origin).parent / "lib")
        os.environ["PATH"] = os.pathsep.join([*(str(folder) for folder in libraries if folder.is_dir()),
                                              os.environ.get("PATH", "")])
    ort.preload_dlls()


class OnnxDeviceUnavailable(RuntimeError):
    pass


def create_session(checkpoint, device):
    options = ort.SessionOptions()
    options.intra_op_num_threads = min(4, os.cpu_count() or 1)
    options.inter_op_num_threads = 1
    provider = PROVIDERS[device]
    if device == "migraphx":
        import onnxruntime_ep_migraphx as amd

        if "ORT_MIGRAPHX_CACHE_DIR" not in os.environ:
            cache = Path(checkpoint).resolve().parent / "migraphx-cache"
            cache.mkdir(exist_ok=True)
            os.environ["ORT_MIGRAPHX_CACHE_DIR"] = str(cache)
        if provider not in ort.get_available_providers():
            ort.register_execution_provider_library(amd.get_ep_name(), amd.get_library_path())
        devices = [entry for entry in ort.get_ep_devices() if entry.ep_name == provider]
        if not devices:
            raise OnnxDeviceUnavailable("ONNX Runtime found no ROCm-capable GPU")
        options.add_provider_for_devices(devices[:1], {})
        return ort.InferenceSession(str(checkpoint), sess_options=options, enable_fallback=False)

    if provider not in ort.get_available_providers():
        raise OnnxDeviceUnavailable(f"ONNX Runtime has no {provider}")
    if device == "cuda":
        preload_cuda()
    if device == "directml":
        options.enable_mem_pattern = False
        options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    providers = [provider] if device == "cpu" else [provider, PROVIDERS["cpu"]]
    return ort.InferenceSession(str(checkpoint), sess_options=options, providers=providers, enable_fallback=False)


def verify_accelerator(session, checkpoint, device, input_size):
    if session.get_providers()[0] != PROVIDERS[device]:
        raise OnnxDeviceUnavailable(f"ONNX Runtime did not activate {PROVIDERS[device]}")
    sample = {"images": np.random.default_rng(73).random((1, 3, input_size, input_size), dtype=np.float32)}
    outputs = ["logits", "boxes"]
    accelerated = session.run(outputs, sample)
    if not all(np.isfinite(result).all() for result in accelerated):
        raise ValueError("The accelerator produced non-finite results")
    if device in {"migraphx", "directml", "coreml"}:
        cpu = create_session(checkpoint, "cpu").run(outputs, sample)
        # Top-K query order can vary between runtimes. Compare the strongest scores as a set.
        strongest = np.sort(accelerated[0].max(axis=-1), axis=-1)[..., -16:]
        expected = np.sort(cpu[0].max(axis=-1), axis=-1)[..., -16:]
        if not np.allclose(strongest, expected, atol=.08, rtol=.02):
            raise ValueError("The accelerator failed the ONNX inference check")


class OnnxBoardDetector:
    def __init__(self, checkpoint, classes, input_size, device):
        self.class_names = tuple(classes)
        self.input_size = input_size
        available = ort.get_available_providers()
        candidates = [name for name, provider in PROVIDERS.items() if provider in available or
                      (name == "migraphx" and find_spec("onnxruntime_ep_migraphx"))] if device == "auto" else [device]
        for selected in candidates:
            try:
                session = create_session(checkpoint, selected)
                if selected != "cpu":
                    verify_accelerator(session, checkpoint, selected, input_size)
            except Exception as error:
                if selected == "cpu":
                    raise
                if device != "auto":
                    raise OnnxDeviceUnavailable(str(error)) from error
                print(f"[vision] {selected} failed: {error}. Trying another runtime.", file=sys.stderr, flush=True)
                session = None
                continue
            self.session = session
            self.device = selected
            break

        image_input, = self.session.get_inputs()
        if (image_input.name != "images" or image_input.shape != [1, 3, input_size, input_size]
                or {out.name for out in self.session.get_outputs()} != {"logits", "boxes"}):
            raise ValueError("The ONNX graph does not match the registered detector format")
        self.labels = np.asarray(self.class_names)

    def predict(self, image, threshold, *, include_source_image=False):
        width, height = image.size
        resized = image.resize((self.input_size, self.input_size), Image.Resampling.BILINEAR)
        pixels = np.ascontiguousarray(np.asarray(resized, dtype=np.float32).transpose(2, 0, 1)[None])
        pixels *= 1 / 255
        logits, boxes = self.session.run(["logits", "boxes"], {"images": pixels})
        logits, boxes = logits[0], boxes[0]
        if logits.shape != (len(boxes), len(self.class_names)):
            raise ValueError("The ONNX outputs do not match the registered classes")

        flat = logits.ravel()
        # EdgeCrafter scores up to 300 box and class pairs before board-wide NMS.
        count = min(300, len(flat))
        top = np.argpartition(-flat, count - 1)[:count]
        scores = 1 / (1 + np.exp(-np.clip(flat[top], -80, 80)))
        queries, class_ids = np.divmod(top, len(self.class_names))
        centers, half_size = boxes[queries, :2], boxes[queries, 2:] / 2
        corners = np.column_stack((centers - half_size, centers + half_size))
        np.clip(corners, 0, 1, out=corners)
        corners *= np.asarray([width, height, width, height], dtype=np.float32)
        keep = (scores >= threshold) & np.all(corners[:, 2:] > corners[:, :2], axis=1)
        return sv.Detections(xyxy=corners[keep], confidence=scores[keep], class_id=class_ids[keep],
                             data={"class_name": self.labels[class_ids[keep]]})


if __name__ == "__main__":
    checkpoint, device, input_size = sys.argv[1:]
    try:
        detector = OnnxBoardDetector(checkpoint, (), int(input_size), device)
    except OnnxDeviceUnavailable as error:
        sys.exit(f"[vision] {device} inference check failed: {error}")
    print(f"[vision] {detector.device} inference check passed.", flush=True)
