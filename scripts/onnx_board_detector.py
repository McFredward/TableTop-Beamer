"""Run a fixed-size ONNX board detector that returns class logits and normalized boxes."""

import os

import numpy as np
import onnxruntime as ort
import supervision as sv
from PIL import Image


class OnnxDeviceUnavailable(RuntimeError):
    pass


class OnnxBoardDetector:
    def __init__(self, checkpoint, classes, input_size, device):
        self.class_names = tuple(classes)
        self.input_size = input_size
        providers = ["CPUExecutionProvider"]
        if device != "cpu" and "CUDAExecutionProvider" in ort.get_available_providers():
            ort.preload_dlls()
            providers.insert(0, "CUDAExecutionProvider")
        elif device == "cuda":
            raise OnnxDeviceUnavailable("ONNX Runtime CUDA is unavailable in the worker's Python environment")

        options = ort.SessionOptions()
        options.intra_op_num_threads = min(4, os.cpu_count() or 1)
        options.inter_op_num_threads = 1
        self.session = ort.InferenceSession(str(checkpoint), sess_options=options, providers=providers)
        self.device = "cuda" if self.session.get_providers()[0] == "CUDAExecutionProvider" else "cpu"
        if device == "cuda" and self.device != "cuda":
            raise OnnxDeviceUnavailable("ONNX Runtime could not load the CUDA or cuDNN libraries")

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
