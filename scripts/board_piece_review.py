"""Verify visually similar board pieces with a small ONNX image classifier."""

import numpy as np
import onnxruntime as ort
import supervision as sv
from PIL import Image


class BoardPieceReview:
    def __init__(self, path, rules, detector_classes):
        self.labels = np.asarray(rules["classes"])
        self.class_ids = {name: index for index, name in enumerate(detector_classes)}
        self.reviewed = [name for name in self.labels if name in self.class_ids]
        self.verify_class = rules["verifyClass"]
        self.verify_index = self.labels.tolist().index(self.verify_class)
        self.verification_confidence = rules["verificationConfidence"]
        self.relabel_confidence = rules["relabelConfidence"]
        options = ort.SessionOptions()
        options.intra_op_num_threads = 1
        self.session = ort.InferenceSession(str(path), sess_options=options, providers=["CPUExecutionProvider"])

    def probabilities(self, image, boxes):
        patches = []
        for left, top, right, bottom in boxes:
            span = 1.30 * max(right - left, bottom - top)
            side = max(1, round(span))
            x = round((left + right - span) / 2)
            y = round((top + bottom - span) / 2)
            patch = image.crop((x, y, x + side, y + side)).resize((76, 76), Image.Resampling.BILINEAR)
            patches.append(np.asarray(patch.crop((6, 6, 70, 70)), dtype=np.float32))
        batch = np.ascontiguousarray(np.asarray(patches).transpose(0, 3, 1, 2))
        batch *= 1 / 255
        return self.session.run(["probabilities"], {"images": batch})[0]

    def apply(self, image, detections):
        if not len(detections):
            return detections
        relevant = np.isin(detections.data["class_name"], self.reviewed)
        if not relevant.any():
            return detections
        candidates = detections[relevant]
        labels = candidates.data["class_name"]
        scores = self.probabilities(image, candidates.xyxy)
        winners = scores.argmax(axis=1)
        estimates = self.labels[winners]
        certainty = scores[np.arange(len(candidates)), winners]
        gated = labels == self.verify_class
        verified = gated & (scores[:, self.verify_index] >= self.verification_confidence)
        ordinary_class = np.isin(estimates, self.reviewed) & (estimates != self.verify_class)
        relabel = ordinary_class & ~verified & (labels != estimates) & (certainty >= self.relabel_confidence)
        labels[relabel] = estimates[relabel]
        candidates.class_id[relabel] = [self.class_ids[label] for label in labels[relabel]]
        candidates.confidence[relabel] = np.minimum(candidates.confidence[relabel], certainty[relabel])
        keep = ~gated | verified | relabel
        if verified.any():
            overlap = sv.box_iou_batch(candidates.xyxy, candidates.xyxy[verified]).max(axis=1)
            shadowed = ~gated & (estimates == self.verify_class) & (certainty >= self.relabel_confidence)
            keep &= ~(shadowed & (overlap >= .70))
        reviewed = candidates[keep].with_nms(threshold=.70, class_agnostic=True)
        return sv.Detections.merge([detections[~relevant], reviewed])
