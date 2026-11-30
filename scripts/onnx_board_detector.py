"""Run a fixed-size ONNX board detector that returns class logits and normalized boxes."""

import os
import sys
from importlib.util import find_spec
from pathlib import Path

import numpy as np
import onnxruntime as ort
import supervision as sv
from PIL import Image


PROVIDERS = {"cuda": "CUDAExecutionProvider", "directml": "DmlExecutionProvider",
             "coreml": "CoreMLExecutionProvider", "cpu": "CPUExecutionProvider"}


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


class OnnxBoardDetector:
    def __init__(self, checkpoint, classes, input_size, device):
        self.class_names = tuple(classes)
        self.input_size = input_size
        available = ort.get_available_providers()
        selected = device
        if device == "auto":
            selected = next(key for key, provider in PROVIDERS.items() if provider in available)
        if PROVIDERS[selected] not in available:
            raise OnnxDeviceUnavailable(f"ONNX Runtime {selected} is unavailable in the worker's Python environment")
        if selected == "cuda":
            try:
                preload_cuda()
            except OSError as error:
                if device != "auto":
                    raise OnnxDeviceUnavailable(str(error)) from error
                selected = "cpu"

        options = ort.SessionOptions()
        options.intra_op_num_threads = min(4, os.cpu_count() or 1)
        options.inter_op_num_threads = 1
        if selected == "directml":
            options.enable_mem_pattern = False
            options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        providers = [PROVIDERS[selected]] if selected == "cpu" else [PROVIDERS[selected], PROVIDERS["cpu"]]
        outputs = ["logits", "boxes"]
        try:
            self.session = ort.InferenceSession(str(checkpoint), sess_options=options, providers=providers)
            if selected != "cpu" and self.session.get_providers()[0] == PROVIDERS[selected]:
                sample = {"images": np.random.default_rng(73).random((1, 3, input_size, input_size), dtype=np.float32)}
                accelerated = self.session.run(outputs, sample)
                if not all(np.isfinite(result).all() for result in accelerated):
                    raise ValueError("The accelerator produced non-finite results")
                if selected in {"directml", "coreml"}:
                    reference = ort.InferenceSession(str(checkpoint), sess_options=options, providers=[PROVIDERS["cpu"]])
                    cpu = reference.run(outputs, sample)
                    # Top-K query order can vary between runtimes. Compare the strongest scores as a set.
                    strongest = np.sort(accelerated[0].max(axis=-1), axis=-1)[..., -16:]
                    expected = np.sort(cpu[0].max(axis=-1), axis=-1)[..., -16:]
                    if not np.allclose(strongest, expected, atol=.08, rtol=.02):
                        if device != "auto":
                            raise ValueError("The accelerator failed the ONNX inference check")
                        print(f"[vision] {selected} failed the inference check. Using CPU inference.", file=sys.stderr, flush=True)
                        self.session = reference
        except Exception as error:
            if selected == "cpu":
                raise
            if device != "auto":
                raise OnnxDeviceUnavailable(str(error)) from error
            print(f"[vision] {selected} initialization failed. Using CPU inference.", file=sys.stderr, flush=True)
            self.session = ort.InferenceSession(str(checkpoint), sess_options=options, providers=[PROVIDERS["cpu"]])
        actual = self.session.get_providers()[0]
        self.device = next(key for key, provider in PROVIDERS.items() if actual == provider)
        if device != "auto" and self.device != device:
            raise OnnxDeviceUnavailable(f"ONNX Runtime could not start the requested {device} accelerator")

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
