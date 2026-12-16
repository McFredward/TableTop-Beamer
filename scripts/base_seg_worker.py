#!/usr/bin/env python3
"""
TableTop Beamer — Real-Time Base-Only Miniature Instance Segmentation ONNX Worker.

Runs our fine-tuned YOLO11-seg Base-Only ONNX model (.vision/miniature-base-seg.onnx) using
ONLY onnxruntime + opencv-python-headless + numpy (100% compatible with TT-Beamer's portable
.vision/venv on Windows DirectML/CUDA/CPU and Linux CPU/ROCm/CUDA — ZERO torch/ultralytics!).

Protocol (persistent NDJSON over stdin/stdout):
  Request:
    {"id": 1, "imagePath": "...", "imageBase64": "...", "conf": 0.30, "iou": 0.45,
     "homography": [[...],[...],[...]], "boardWidthIn": 59.2, "boardHeightIn": 31.7}
  Response:
    {"id": 1, "ok": true, "provider": "CPUExecutionProvider", "elapsedMs": 22.4,
     "detections": [{"cx": 0.287, "cy": 0.478, "rxIn": 0.98, "ryIn": 0.98,
                     "radiusIn": 0.98, "diamMm": 49.8, "conf": 0.92,
                     "bboxPx": [x0, y0, x1, y1], "polyPx": [[x,y], ...], "polyNorm": [[u,v], ...]}]}
"""

import argparse
import base64
import json
import math
import sys
import time
from pathlib import Path

import cv2
import numpy as np
import onnxruntime as ort


def select_providers(device: str):
    avail = ort.get_available_providers()
    if device == "cpu":
        return ["CPUExecutionProvider"]
    if device == "cuda" and "CUDAExecutionProvider" in avail:
        return ["CUDAExecutionProvider", "CPUExecutionProvider"]
    if device == "directml" and "DmlExecutionProvider" in avail:
        return ["DmlExecutionProvider", "CPUExecutionProvider"]
    if device == "auto":
        order = []
        for p in ("CUDAExecutionProvider", "DmlExecutionProvider", "CoreMLExecutionProvider", "CPUExecutionProvider"):
            if p in avail:
                order.append(p)
        return order or ["CPUExecutionProvider"]
    return ["CPUExecutionProvider"]


def letterbox(img_bgr, new_h, new_w):
    h, w = img_bgr.shape[:2]
    r = min(new_w / w, new_h / h)
    rw, rh = int(round(w * r)), int(round(h * r))
    dw, dh = (new_w - rw) * 0.5, (new_h - rh) * 0.5
    resized = cv2.resize(img_bgr, (rw, rh), interpolation=cv2.INTER_LINEAR)
    top, bottom = int(round(dh - 0.1)), int(round(dh + 0.1))
    left, right = int(round(dw - 0.1)), int(round(dw + 0.1))
    padded = cv2.copyMakeBorder(resized, top, bottom, left, right, cv2.BORDER_CONSTANT, value=(114, 114, 114))
    return padded, r, left, top


def nms_boxes(boxes, scores, iou_thr=0.45):
    if len(boxes) == 0:
        return []
    x1, y1, x2, y2 = boxes[:, 0], boxes[:, 1], boxes[:, 2], boxes[:, 3]
    areas = np.maximum(0.0, x2 - x1) * np.maximum(0.0, y2 - y1)
    order = scores.argsort()[::-1]
    keep = []
    while order.size > 0:
        i = int(order[0])
        keep.append(i)
        if order.size == 1:
            break
        xx1 = np.maximum(x1[i], x1[order[1:]])
        yy1 = np.maximum(y1[i], y1[order[1:]])
        xx2 = np.minimum(x2[i], x2[order[1:]])
        yy2 = np.minimum(y2[i], y2[order[1:]])
        inter = np.maximum(0.0, xx2 - xx1) * np.maximum(0.0, yy2 - yy1)
        iou = inter / np.maximum(1e-6, areas[i] + areas[order[1:]] - inter)
        order = order[1:][iou <= iou_thr]
    return keep


def apply_homography_pts(pts, H):
    arr = np.asarray(pts, dtype=np.float64)
    ones = np.ones((arr.shape[0], 1), dtype=np.float64)
    hom = np.hstack([arr, ones]) @ H.T
    w = np.where(np.abs(hom[:, 2:3]) < 1e-9, 1e-9, hom[:, 2:3])
    return hom[:, :2] / w


class BaseSegDetector:
    def __init__(self, onnx_path: str, device: str = "auto"):
        providers = select_providers(device)
        opts = ort.SessionOptions()
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        opts.intra_op_num_threads = 4
        self.session = ort.InferenceSession(str(onnx_path), sess_options=opts, providers=providers)
        self.provider = self.session.get_providers()[0]
        inp = self.session.get_inputs()[0]
        self.input_name = inp.name
        shape = inp.shape
        self.in_h = int(shape[2]) if isinstance(shape[2], int) and shape[2] > 0 else 640
        self.in_w = int(shape[3]) if isinstance(shape[3], int) and shape[3] > 0 else 640

    def detect(self, img_bgr, *, conf_thr=0.40, iou_thr=0.45, homography=None,
               board_w_in=59.2, board_h_in=31.7, max_det=60):
        t0 = time.perf_counter()
        orig_h, orig_w = img_bgr.shape[:2]
        padded, ratio, pad_x, pad_y = letterbox(img_bgr, self.in_h, self.in_w)
        blob = cv2.cvtColor(padded, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
        blob = np.transpose(blob, (2, 0, 1))[None, ...]

        outputs = self.session.run(None, {self.input_name: blob})
        preds = outputs[0]
        protos = outputs[1] if len(outputs) > 1 else None

        # Ultralytics YOLO11-seg output0 shape: [1, 4 + nc + nm, num_anchors] -> transpose to [N, C]
        if preds.ndim == 3:
            preds = preds[0]
        if preds.shape[0] < preds.shape[1]:
            preds = preds.T

        nm = int(protos.shape[1]) if (protos is not None and protos.ndim == 4) else 0
        nc = preds.shape[1] - 4 - nm
        if nc < 1:
            return [], (time.perf_counter() - t0) * 1000.0

        box_xywh = preds[:, :4]
        cls_scores = preds[:, 4:4 + nc]
        scores = cls_scores.max(axis=1)
        keep_conf = scores >= conf_thr
        if not np.any(keep_conf):
            return [], (time.perf_counter() - t0) * 1000.0

        box_xywh = box_xywh[keep_conf]
        scores = scores[keep_conf]
        mask_coeffs = preds[keep_conf, 4 + nc:] if nm > 0 else None

        # Convert xywh (in letterbox pixels) to xyxy
        boxes = np.empty_like(box_xywh)
        boxes[:, 0] = box_xywh[:, 0] - box_xywh[:, 2] * 0.5
        boxes[:, 1] = box_xywh[:, 1] - box_xywh[:, 3] * 0.5
        boxes[:, 2] = box_xywh[:, 0] + box_xywh[:, 2] * 0.5
        boxes[:, 3] = box_xywh[:, 1] + box_xywh[:, 3] * 0.5

        keep_idx = nms_boxes(boxes, scores, iou_thr=iou_thr)[:max_det]
        boxes = boxes[keep_idx]
        scores = scores[keep_idx]
        if mask_coeffs is not None:
            mask_coeffs = mask_coeffs[keep_idx]

        # Decode segmentation masks in proto space (mh x mw)
        proto_hw = protos[0] if (protos is not None and protos.ndim == 4) else None
        mh, mw = (proto_hw.shape[1], proto_hw.shape[2]) if proto_hw is not None else (0, 0)
        sx_proto = mw / float(self.in_w) if mw else 0.0
        sy_proto = mh / float(self.in_h) if mh else 0.0

        H_mat = None
        if homography is not None:
            try:
                H_arr = np.asarray(homography, dtype=np.float64)
                if H_arr.shape == (3, 3):
                    H_mat = H_arr
            except Exception:
                H_mat = None

        detections = []
        for i in range(len(boxes)):
            bx1, by1, bx2, by2 = boxes[i]
            # Un-letterbox bbox to original image pixels
            ox1 = float(np.clip((bx1 - pad_x) / ratio, 0, orig_w - 1))
            oy1 = float(np.clip((by1 - pad_y) / ratio, 0, orig_h - 1))
            ox2 = float(np.clip((bx2 - pad_x) / ratio, 0, orig_w - 1))
            oy2 = float(np.clip((by2 - pad_y) / ratio, 0, orig_h - 1))
            if (ox2 - ox1) < 5 or (oy2 - oy1) < 5:
                continue

            poly_px = None
            cx_px = (ox1 + ox2) * 0.5
            cy_px = (oy1 + oy2) * 0.5
            rx_px = (ox2 - ox1) * 0.5
            ry_px = (oy2 - oy1) * 0.5

            if proto_hw is not None and mask_coeffs is not None:
                # Reconstruct mask inside exact bbox crop [ox1..ox2, oy1..oy2] using align_corners=False
                # proto-to-image mapping (matches Ultralytics process_mask with zero top-left leak/shift!)
                ix1 = max(0, int(math.floor(ox1)))
                iy1 = max(0, int(math.floor(oy1)))
                ix2 = min(orig_w, int(math.ceil(ox2)))
                iy2 = min(orig_h, int(math.ceil(oy2)))
                px1 = max(0, int(math.floor(bx1 * sx_proto)) - 1)
                py1 = max(0, int(math.floor(by1 * sy_proto)) - 1)
                px2 = min(mw, int(math.ceil(bx2 * sx_proto)) + 2)
                py2 = min(mh, int(math.ceil(by2 * sy_proto)) + 2)
                cw_box = ix2 - ix1
                ch_box = iy2 - iy1
                if px2 > px1 + 1 and py2 > py1 + 1 and cw_box >= 4 and ch_box >= 4:
                    crop_proto = proto_hw[:, py1:py2, px1:px2]  # [nm, ch, cw]
                    logits = np.tensordot(mask_coeffs[i], crop_proto, axes=([0], [0]))
                    prob = (1.0 / (1.0 + np.exp(-np.clip(logits, -20.0, 20.0)))).astype(np.float32)
                    xs = (((np.arange(ix1, ix2, dtype=np.float32) + 0.5) * ratio + pad_x) * sx_proto - 0.5) - px1
                    ys = (((np.arange(iy1, iy2, dtype=np.float32) + 0.5) * ratio + pad_y) * sy_proto - 0.5) - py1
                    map_x = np.broadcast_to(xs[None, :], (ch_box, cw_box))
                    map_y = np.broadcast_to(ys[:, None], (ch_box, cw_box))
                    mask_up = cv2.remap(prob, map_x, map_y, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
                    bin_mask = (mask_up >= 0.48).astype(np.uint8)
                    cnts, _ = cv2.findContours(bin_mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
                    if cnts:
                        best_cnt = max(cnts, key=cv2.contourArea)
                        if cv2.contourArea(best_cnt) >= 12:
                            origin_x = float(ix1)
                            origin_y = float(iy1)
                            # Subsample contour cleanly to <= 24 points
                            eps = 0.012 * cv2.arcLength(best_cnt, True)
                            approx = cv2.approxPolyDP(best_cnt, eps, True).reshape(-1, 2).astype(np.float64)
                            if len(approx) >= 5:
                                poly_px = [[round(float(p[0] + origin_x), 1), round(float(p[1] + origin_y), 1)] for p in approx]
                            M = cv2.moments(best_cnt)
                            if M["m00"] > 1e-5:
                                cx_px = float(M["m10"] / M["m00"] + origin_x)
                                cy_px = float(M["m01"] / M["m00"] + origin_y)
                            if len(best_cnt) >= 5:
                                try:
                                    (ecx, ecy), (ma, MA), _ang = cv2.fitEllipse(best_cnt)
                                    # Only accept ellipse fit if sane relative to bbox
                                    if 0.35 * (ox2 - ox1) <= min(ma, MA) <= 1.35 * max(ox2 - ox1, oy2 - oy1):
                                        cx_px = float(ecx + origin_x)
                                        cy_px = float(ecy + origin_y)
                                        rx_px = float(max(ma, MA) * 0.5)
                                        ry_px = float(min(ma, MA) * 0.5)
                                except Exception:
                                    pass

            if poly_px is None:
                poly_px = [
                    [round(cx_px + math.cos(2 * math.pi * k / 16) * rx_px, 1),
                     round(cy_px + math.sin(2 * math.pi * k / 16) * ry_px, 1)]
                    for k in range(16)
                ]

            # Project into normalized board [0..1] space using homography if supplied (otherwise image-norm)
            if H_mat is not None:
                center_board = apply_homography_pts([[cx_px, cy_px]], H_mat)[0]
                poly_board = apply_homography_pts(poly_px, H_mat)
                cx_norm = float(center_board[0])
                cy_norm = float(center_board[1])
                # Compute physical radius directly from projected rim points in board inches!
                dx_in = (poly_board[:, 0] - cx_norm) * float(board_w_in)
                dy_in = (poly_board[:, 1] - cy_norm) * float(board_h_in)
                dists_in = np.hypot(dx_in, dy_in)
                rad_in = float(np.median(dists_in)) if len(dists_in) else 0.63
                rx_in = float(np.max(np.abs(dx_in))) if len(dx_in) else rad_in
                ry_in = float(np.max(np.abs(dy_in))) if len(dy_in) else rad_in
                poly_norm = [[round(float(p[0]), 5), round(float(p[1]), 5)] for p in poly_board]
            else:
                cx_norm = float(cx_px / orig_w)
                cy_norm = float(cy_px / orig_h)
                rx_in = float((rx_px / orig_w) * board_w_in)
                ry_in = float((ry_px / orig_h) * board_h_in)
                rad_in = (rx_in + ry_in) * 0.5
                poly_norm = [[round(p[0] / orig_w, 5), round(p[1] / orig_h, 5)] for p in poly_px]

            detections.append({
                "cx": round(cx_norm, 5),
                "cy": round(cy_norm, 5),
                "rxIn": round(rx_in, 3),
                "ryIn": round(ry_in, 3),
                "radiusIn": round(rad_in, 3),
                "diamMm": round(rad_in * 2.0 * 25.4, 1),
                "conf": round(float(scores[i]), 4),
                "bboxPx": [round(ox1, 1), round(oy1, 1), round(ox2, 1), round(oy2, 1)],
                "polyPx": poly_px,
                "polyNorm": poly_norm,
            })

        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        return detections, elapsed_ms


def run_stdio_server(detector: BaseSegDetector):
    sys.stdout.write(json.dumps({"ready": True, "provider": detector.provider, "inputSize": [detector.in_w, detector.in_h]}) + "\n")
    sys.stdout.flush()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            img = None
            if req.get("imageBase64"):
                raw = base64.b64decode(req["imageBase64"])
                arr = np.frombuffer(raw, dtype=np.uint8)
                img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
            elif req.get("imagePath"):
                img = cv2.imread(str(req["imagePath"]), cv2.IMREAD_COLOR)
            if img is None:
                raise ValueError("Failed to decode input image")
            dets, ms = detector.detect(
                img,
                conf_thr=float(req.get("conf", 0.40)),
                iou_thr=float(req.get("iou", 0.45)),
                homography=req.get("homography"),
                board_w_in=float(req.get("boardWidthIn", 59.2)),
                board_h_in=float(req.get("boardHeightIn", 31.7)),
            )
            resp = {"id": req_id, "ok": True, "provider": detector.provider, "elapsedMs": round(ms, 2), "detections": dets}
        except Exception as exc:
            resp = {"id": req_id, "ok": False, "error": str(exc), "detections": []}
        sys.stdout.write(json.dumps(resp) + "\n")
        sys.stdout.flush()


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--model", required=True, help="Path to miniature-base-seg.onnx")
    p.add_argument("--device", default="auto", choices=["auto", "cpu", "cuda", "directml"])
    p.add_argument("--image", default=None, help="Optional single-shot image path for CLI smoke test")
    p.add_argument("--conf", type=float, default=0.40)
    args = p.parse_args()

    det = BaseSegDetector(args.model, device=args.device)
    if args.image:
        img = cv2.imread(args.image, cv2.IMREAD_COLOR)
        if img is None:
            raise SystemExit(f"Could not read image: {args.image}")
        dets, ms = det.detect(img, conf_thr=args.conf)
        print(json.dumps({"ok": True, "provider": det.provider, "elapsedMs": round(ms, 2), "count": len(dets), "detections": dets}, indent=2))
        return
    run_stdio_server(det)


if __name__ == "__main__":
    main()
