#!/usr/bin/env python3
"""
TableTop Beamer — Real-Time Tabletop Object Masking & Base Segmentation Worker.

Runs TWO complementary vision pipelines inside a single persistent Python worker using ONLY
opencv-python-headless + numpy (+ optional onnxruntime for bare-table Base-AI detection):

  1. Photometric Foreground Object Masker (`mode="foreground-mask"` — used automatically whenever
     a Battlemap is projected, or on calibrated tables without ONNX):
       - Rectifies the live camera frame into flat board [0..1]x[0..1] space using the exact
         calibrated 77-triangle optical mesh (`grid` + `surface`, cached LUT -> <2ms/frame).
       - Aligns the exact projected Battlemap frame (`battlemapBase64` or `battlemapPath`) with
         cached ECC affine alignment and models the projector->table->camera color transfer +
         table-seam albedo + per-row DLP rolling-shutter banding.
       - Closed-loop blackout immunity: zeroes out `prevBlackoutPolys` (+ `prevBlackoutPadMm`)
         in the expected projection so projected #000000 masks NEVER snowball and removed figures
         unmask cleanly!
       - Extracts pixel-accurate silhouette polygons (`polyNorm`) of ANY physical object on the
         table (minis with wings/weapons, tanks, dice, 3D terrain) without needing base classes!
       - Built-in motion/hand gate prevents moving hands from flashing blackout masks.

  2. Rectified Base-Only YOLO11-seg ONNX Detector (`mode="onnx"` / `"auto"` on bare tables):
       - Rectifies the table surface before ONNX inference (dramatically boosting confidence and
         eliminating outside-table clutter) and returns crisp base polygons + physical radii.

Protocol (persistent NDJSON over stdin/stdout):
  Request:
    {"id": 1, "mode": "auto"|"foreground-mask"|"onnx", "imageBase64": "...",
     "grid": {...}, "surface": [...], "boardWidthIn": 59.2, "boardHeightIn": 31.8,
     "battlemapBase64": "...", "battlemapKey": "...", "battlemapPath": "...",
     "battlemapFit": "stretch", "battlemapRotationDeg": 90, "battlemapBrightness": 1.0,
     "tableRefPath": "...", "prevBlackoutPolys": [...], "prevBlackoutPadMm": 3.0,
     "fogOfWar": {...}, "conf": 0.35, "iou": 0.45}
"""

import argparse
import base64
import hashlib
import json
import math
import os
import sys
import time
from pathlib import Path

import cv2
import numpy as np

try:
    import onnxruntime as ort
except Exception:
    ort = None


def select_providers(device: str):
    if ort is None:
        return []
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


def decode_jpeg_base64(b64_str: str):
    if not b64_str:
        return None
    if "," in b64_str and b64_str.startswith("data:"):
        b64_str = b64_str.split(",", 1)[1]
    raw = base64.b64decode(b64_str)
    arr = np.frombuffer(raw, dtype=np.uint8)
    return cv2.imdecode(arr, cv2.IMREAD_COLOR)


def render_battlemap_to_board(bm_bgr, out_w: int, out_h: int, fit: str = "stretch", rot_deg: int = 0, brightness: float = 1.0):
    img = bm_bgr
    rot = int(rot_deg or 0) % 360
    if rot == 90:
        img = cv2.rotate(img, cv2.ROTATE_90_CLOCKWISE)
    elif rot == 180:
        img = cv2.rotate(img, cv2.ROTATE_180)
    elif rot == 270:
        img = cv2.rotate(img, cv2.ROTATE_90_COUNTERCLOCKWISE)

    sh, sw = img.shape[:2]
    if fit == "cover":
        scale = max(out_w / float(sw), out_h / float(sh))
        dw, dh = max(out_w, int(round(sw * scale))), max(out_h, int(round(sh * scale)))
        resized = cv2.resize(img, (dw, dh), interpolation=cv2.INTER_AREA)
        x0 = max(0, (dw - out_w) // 2)
        y0 = max(0, (dh - out_h) // 2)
        out = resized[y0:y0 + out_h, x0:x0 + out_w]
    elif fit == "contain":
        scale = min(out_w / float(sw), out_h / float(sh))
        dw, dh = max(1, int(round(sw * scale))), max(1, int(round(sh * scale)))
        resized = cv2.resize(img, (dw, dh), interpolation=cv2.INTER_AREA)
        out = np.zeros((out_h, out_w, 3), dtype=np.uint8)
        x0 = (out_w - dw) // 2
        y0 = (out_h - dh) // 2
        out[y0:y0 + dh, x0:x0 + dw] = resized
    else:
        out = cv2.resize(img, (out_w, out_h), interpolation=cv2.INTER_AREA)

    br = float(brightness if brightness is not None else 1.0)
    if br < 0.99 or br > 1.01:
        out = np.clip(out.astype(np.float32) * max(0.15, min(1.35, br)), 0, 255).astype(np.uint8)
    return out


class RectifierCache:
    """Builds and caches fast board-space remap LUTs from TT-Beamer's 77-triangle optical mesh."""

    def __init__(self):
        self._luts = {}

    def _make_key(self, cam_w, cam_h, out_w, out_h, grid, surface):
        sig = json.dumps({"g": grid, "s": surface}, separators=(",", ":"), sort_keys=True)
        h = hashlib.sha1(sig.encode("utf-8")).hexdigest()[:16]
        return f"{cam_w}x{cam_h}->{out_w}x{out_h}:{h}"

    def rectify(self, cam_bgr, out_w, out_h, grid, surface):
        if not grid or not surface:
            return None, None
        cam_h, cam_w = cam_bgr.shape[:2]
        key = self._make_key(cam_w, cam_h, out_w, out_h, grid, surface)
        lut = self._luts.get(key)
        if lut is None:
            lut = self._build_lut(cam_w, cam_h, out_w, out_h, grid, surface)
            if lut is None:
                return None, None
            if len(self._luts) > 8:
                self._luts.clear()
            self._luts[key] = lut
        map_x, map_y = lut
        rect = cv2.remap(cam_bgr, map_x, map_y, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
        return rect, key

    def _build_lut(self, cam_w, cam_h, out_w, out_h, grid, surface):
        src_xs = grid.get("srcXs") or []
        src_ys = grid.get("srcYs") or []
        points = grid.get("points") or []
        if len(src_xs) < 2 or len(src_ys) < 2 or not points:
            return None
        cols = len(src_xs)
        rows = len(src_ys)
        pts2d = np.zeros((rows, cols, 2), dtype=np.float64)
        for r in range(rows):
            for c in range(cols):
                pts2d[r, c] = [float(src_xs[c]), float(src_ys[r])]
        for pt in points:
            r = pt.get("row")
            c = pt.get("col")
            if isinstance(r, int) and isinstance(c, int) and 0 <= r < rows and 0 <= c < cols:
                pts2d[r, c] = [float(pt["x"]), float(pt["y"])]

        gw, gh = 128, 72
        us = np.linspace(0.0, 1.0, gw)
        vs = np.linspace(0.0, 1.0, gh)
        xs_arr = np.array(src_xs, dtype=np.float64)
        ys_arr = np.array(src_ys, dtype=np.float64)

        proj_x = np.zeros((gh, gw), dtype=np.float64)
        proj_y = np.zeros((gh, gw), dtype=np.float64)
        for j, v in enumerate(vs):
            r = int(np.clip(np.searchsorted(ys_arr, v, side="right") - 1, 0, rows - 2))
            ty = (v - ys_arr[r]) / max(1e-9, ys_arr[r + 1] - ys_arr[r])
            for i, u in enumerate(us):
                c = int(np.clip(np.searchsorted(xs_arr, u, side="right") - 1, 0, cols - 2))
                tx = (u - xs_arr[c]) / max(1e-9, xs_arr[c + 1] - xs_arr[c])
                p00, p10 = pts2d[r, c], pts2d[r, c + 1]
                p01, p11 = pts2d[r + 1, c], pts2d[r + 1, c + 1]
                p = (1.0 - tx) * (1.0 - ty) * p00 + tx * (1.0 - ty) * p10 + (1.0 - tx) * ty * p01 + tx * ty * p11
                proj_x[j, i] = p[0]
                proj_y[j, i] = p[1]

        tris = np.array(surface, dtype=np.float64)
        if tris.ndim != 3 or tris.shape[1] < 3 or tris.shape[2] < 4:
            return None
        a_p, b_p, c_p = tris[:, 0, 2:4], tris[:, 1, 2:4], tris[:, 2, 2:4]
        a_c, b_c, c_c = tris[:, 0, 0:2], tris[:, 1, 0:2], tris[:, 2, 0:2]
        v0 = c_p - a_p
        v1 = b_p - a_p
        den = v0[:, 0] * v1[:, 1] - v1[:, 0] * v0[:, 1]
        valid = np.abs(den) > 1e-12
        if not np.any(valid):
            return None
        a_p, b_p, c_p = a_p[valid], b_p[valid], c_p[valid]
        a_c, b_c, c_c = a_c[valid], b_c[valid], c_c[valid]
        v0, v1, inv_den = v0[valid], v1[valid], 1.0 / den[valid]

        P = np.stack([proj_x.ravel(), proj_y.ravel()], axis=1)
        v2 = P[:, None, :] - a_p[None, :, :]
        u_bc = (v2[:, :, 0] * v1[None, :, 1] - v1[None, :, 0] * v2[:, :, 1]) * inv_den[None, :]
        v_bc = (v0[None, :, 0] * v2[:, :, 1] - v2[:, :, 0] * v0[None, :, 1]) * inv_den[None, :]
        w_bc = 1.0 - u_bc - v_bc
        min_bc = np.minimum(np.minimum(u_bc, v_bc), w_bc)
        best_t = np.argmax(min_bc, axis=1)
        idx = np.arange(len(P))
        u_b = u_bc[idx, best_t]
        v_b = v_bc[idx, best_t]
        w_b = w_bc[idx, best_t]
        cam_pts = w_b[:, None] * a_c[best_t] + v_b[:, None] * b_c[best_t] + u_b[:, None] * c_c[best_t]
        map_x = cv2.resize((cam_pts[:, 0].reshape(gh, gw) * cam_w).astype(np.float32), (out_w, out_h), interpolation=cv2.INTER_LINEAR)
        map_y = cv2.resize((cam_pts[:, 1].reshape(gh, gw) * cam_h).astype(np.float32), (out_w, out_h), interpolation=cv2.INTER_LINEAR)
        return map_x, map_y


class ForegroundObjectMasker:
    """Pixel-accurate photometric foreground masker for Battlemaps & calibrated tabletops."""

    def __init__(self, rectifier: RectifierCache):
        self.rectifier = rectifier
        self._bm_cache_key = None
        self._bm_cache_img = None
        self._warp_cache_key = None
        self._warp_cache_mat = None
        self._ref_cache_path = None
        self._ref_cache_img = None
        self._prev_cam_s = None
        self._last_bm_key = None
        self._motion_touched_mask = None
        self._prev_output_dets = []
        self._bm_video_min = None
        self._bm_video_max = None
        self._bm_video_scene_key = None

    def _load_table_ref(self, ref_path: str, out_w: int, out_h: int):
        if not ref_path or not os.path.isfile(ref_path):
            return None
        if self._ref_cache_path != ref_path or self._ref_cache_img is None:
            img = cv2.imread(ref_path, cv2.IMREAD_COLOR)
            if img is None:
                return None
            self._ref_cache_path = ref_path
            self._ref_cache_img = img
        return cv2.resize(self._ref_cache_img, (out_w, out_h), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0

    def _load_battlemap(self, req, out_w: int, out_h: int):
        bm_key = req.get("battlemapKey") or ""
        bm_b64 = req.get("battlemapBase64")
        if bm_b64:
            img = decode_jpeg_base64(bm_b64)
            if img is not None:
                resized = cv2.resize(img, (out_w, out_h), interpolation=cv2.INTER_AREA)
                if bm_key:
                    self._bm_cache_key = bm_key
                    self._bm_cache_img = resized
                return resized
        if bm_key and self._bm_cache_key == bm_key and self._bm_cache_img is not None:
            if self._bm_cache_img.shape[1] == out_w and self._bm_cache_img.shape[0] == out_h:
                return self._bm_cache_img
            return cv2.resize(self._bm_cache_img, (out_w, out_h), interpolation=cv2.INTER_AREA)
        bm_path = req.get("battlemapPath")
        if bm_path and os.path.isfile(bm_path):
            raw = cv2.imread(bm_path, cv2.IMREAD_COLOR)
            if raw is not None:
                rendered = render_battlemap_to_board(
                    raw, out_w, out_h,
                    fit=req.get("battlemapFit") or "stretch",
                    rot_deg=int(req.get("battlemapRotationDeg") or 0),
                    brightness=float(req.get("battlemapBrightness") if req.get("battlemapBrightness") is not None else 1.0),
                )
                if bm_key:
                    self._bm_cache_key = bm_key
                    self._bm_cache_img = rendered
                return rendered
        return None

    def _rasterize_polys(self, polys, W: int, H: int, pad_px: int = 0):
        mask = np.zeros((H, W), dtype=np.uint8)
        if not polys:
            return mask
        hole_polys = []
        for entry in polys:
            if isinstance(entry, dict):
                outer = entry.get("outer")
                holes = entry.get("holes") or []
            else:
                outer = entry
                holes = []
            if not isinstance(outer, list) or len(outer) < 3:
                continue
            pts = np.array([[int(round(float(p[0]) * W)), int(round(float(p[1]) * H))] for p in outer], dtype=np.int32)
            cv2.fillPoly(mask, [pts], 255)
            for h in holes:
                if isinstance(h, list) and len(h) >= 3:
                    hole_polys.append(np.array([[int(round(float(p[0]) * W)), int(round(float(p[1]) * H))] for p in h], dtype=np.int32))
        if pad_px > 0 and np.any(mask):
            k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (pad_px * 2 + 1, pad_px * 2 + 1))
            mask = cv2.dilate(mask, k)
        if hole_polys:
            hole_mask = np.zeros((H, W), dtype=np.uint8)
            for hpts in hole_polys:
                cv2.fillPoly(hole_mask, [hpts], 255)
            if pad_px > 0 and np.any(hole_mask):
                k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (pad_px * 2 + 1, pad_px * 2 + 1))
                hole_mask = cv2.erode(hole_mask, k)
            mask[hole_mask > 127] = 0
        return mask

    def _rasterize_fog(self, fog, W: int, H: int):
        if not isinstance(fog, dict) or not fog.get("enabled"):
            return None
        mask = np.full((H, W), 255, dtype=np.uint8)
        for op in fog.get("operations") or []:
            if not isinstance(op, dict):
                continue
            val = 255 if op.get("mode") == "hide" else 0
            if op.get("shape") == "circle" and op.get("center"):
                cx = int(round(float(op["center"][0]) * W))
                cy = int(round(float(op["center"][1]) * H))
                rx = max(1, int(round(float(op.get("rx", 0.05)) * W)))
                ry = max(1, int(round(float(op.get("ry", 0.05)) * H)))
                cv2.ellipse(mask, (cx, cy), (rx, ry), 0, 0, 360, val, thickness=cv2.FILLED)
            elif op.get("rect") and len(op["rect"]) == 4:
                x0 = int(round(float(op["rect"][0]) * W))
                y0 = int(round(float(op["rect"][1]) * H))
                x1 = int(round(float(op["rect"][2]) * W))
                y1 = int(round(float(op["rect"][3]) * H))
                cv2.rectangle(mask, (x0, y0), (x1, y1), val, thickness=cv2.FILLED)
        return mask

    def _rasterize_fx_brushes(self, fx_strokes, W: int, H: int, board_w_in: float, board_h_in: float):
        if not isinstance(fx_strokes, list) or not fx_strokes:
            return None
        mask = np.zeros((H, W), dtype=np.uint8)
        for st in fx_strokes:
            if not isinstance(st, dict):
                continue
            pts = st.get("points") or []
            if not pts:
                continue
            is_erase = st.get("fxMode") == "erase"
            size_in = max(0.35, float(st.get("brushSizeIn") or 3.0))
            # Pad paint strokes slightly (+28%) to cover licking flame tips & smoke; erase strokes use exact 1.0x brush size
            pad_mul = 1.0 if is_erase else 1.28
            diam_px = int(round(((size_in / max(4.0, board_w_in)) * W + (size_in / max(4.0, board_h_in)) * H) * 0.5 * pad_mul))
            thick = max(8 if is_erase else 12, diam_px)
            draw_val = 0 if is_erase else 255
            pix = np.array([[int(round(float(p[0]) * W)), int(round(float(p[1]) * H))] for p in pts if len(p) >= 2], dtype=np.int32)
            if len(pix) == 1:
                cv2.circle(mask, (int(pix[0][0]), int(pix[0][1])), max(4, thick // 2), draw_val, thickness=-1)
            elif len(pix) >= 2:
                cv2.polylines(mask, [pix], isClosed=False, color=draw_val, thickness=thick, lineType=cv2.LINE_AA)
                cv2.circle(mask, (int(pix[0][0]), int(pix[0][1])), max(4, thick // 2), draw_val, thickness=-1)
                cv2.circle(mask, (int(pix[-1][0]), int(pix[-1][1])), max(4, thick // 2), draw_val, thickness=-1)
        return mask if np.any(mask) else None

    def detect(self, cam_bgr, req):
        t0 = time.perf_counter()
        board_w_in = max(4.0, float(req.get("boardWidthIn", 59.2)))
        board_h_in = max(4.0, float(req.get("boardHeightIn", 31.8)))
        aspect = max(0.4, min(3.5, board_w_in / board_h_in))
        W = 960
        H = max(240, min(960, int(round(W / aspect))))

        grid = req.get("grid")
        surface = req.get("surface")
        cam_rect, cal_key = self.rectifier.rectify(cam_bgr, W, H, grid, surface)
        if cam_rect is None:
            cam_rect = cv2.resize(cam_bgr, (W, H), interpolation=cv2.INTER_AREA)
            cal_key = "raw"

        c_s = cam_rect.astype(np.float32) / 255.0
        r_s = self._load_table_ref(req.get("tableRefPath"), W, H)
        bm_bgr = self._load_battlemap(req, W, H)
        has_battlemap = bm_bgr is not None

        if not has_battlemap and r_s is None:
            return [], (time.perf_counter() - t0) * 1000.0, "foreground-no-ref"

        # Motion/hand detection between consecutive frames (keyed on sceneStaticKey so animated
        # video frames do NOT reset motion detection or thrash ECC warp calibration!)
        req_static_key = req.get("sceneStaticKey") or req.get("battlemapKey") or ""
        is_animated_scene = bool(req.get("isAnimated"))
        bm_switched = bool(req_static_key and self._last_bm_key is not None and req_static_key != self._last_bm_key)
        self._last_bm_key = req_static_key or self._last_bm_key
        motion_mask = np.zeros((H, W), dtype=np.uint8)
        if not bm_switched and self._prev_cam_s is not None and self._prev_cam_s.shape == c_s.shape:
            frame_diff = np.mean(np.abs(c_s - self._prev_cam_s), axis=2)
            motion_raw = (frame_diff > 0.075).astype(np.uint8) * 255
            motion_mask = cv2.dilate(motion_raw, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (21, 21)))
        self._prev_cam_s = c_s.copy()

        # Closed-loop previously projected blackout polygons (dilated by active blackoutPaddingMm!)
        prev_polys = req.get("prevBlackoutPolys") or []
        pad_mm = float(req.get("prevBlackoutPadMm") or 0.0)
        pad_px = max(0, int(round((pad_mm / 25.4) / board_w_in * W)))
        prev_mask = self._rasterize_polys(prev_polys, W, H, pad_px=pad_px) if prev_polys else None
        fog_mask = self._rasterize_fog(req.get("fogOfWar"), W, H)
        fx_mask = self._rasterize_fx_brushes(req.get("fxBrushStrokes"), W, H, board_w_in, board_h_in)

        if has_battlemap:
            b_s = bm_bgr.astype(np.float32) / 255.0
            warp_key = f"{cal_key}:{req_static_key}:{W}x{H}"
            if req_static_key and self._warp_cache_key == warp_key:
                warp_full = self._warp_cache_mat
            else:
                warp_full = None
                try:
                    c_g = cv2.cvtColor(cam_rect, cv2.COLOR_BGR2GRAY)
                    b_g = cv2.cvtColor(bm_bgr, cv2.COLOR_BGR2GRAY)
                    c_sm = cv2.resize(c_g, (120, 68), interpolation=cv2.INTER_AREA)
                    b_sm = cv2.resize(b_g, (120, 68), interpolation=cv2.INTER_AREA)
                    warp = np.eye(2, 3, dtype=np.float32)
                    crit = (cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 30, 5e-4)
                    cc, warp = cv2.findTransformECC(c_sm, b_sm, warp, cv2.MOTION_AFFINE, crit)
                    wf = warp.copy()
                    wf[0, 2] *= (W / 120.0)
                    wf[1, 2] *= (H / 68.0)
                    if cc >= 0.40 and abs(wf[0, 0] - 1.0) < 0.16 and abs(wf[1, 1] - 1.0) < 0.16 and abs(wf[0, 2]) < W * 0.12 and abs(wf[1, 2]) < H * 0.12:
                        warp_full = wf
                except Exception:
                    warp_full = None
                if req_static_key:
                    self._warp_cache_key = warp_key
                    self._warp_cache_mat = warp_full

            b_al = cv2.warpAffine(b_s, warp_full, (W, H), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_REPLICATE) if warp_full is not None else b_s
            b_proj = b_al.copy()
            if prev_mask is not None:
                b_proj[prev_mask > 127] = 0.0
            if fog_mask is not None:
                b_proj[fog_mask > 127] = 0.0
            b_blur = cv2.GaussianBlur(b_proj, (5, 5), 1.0)

            r_use = r_s if r_s is not None else np.full_like(c_s, 0.72)

            sW, sH = 120, 68
            s_c = cv2.resize(c_s, (sW, sH), interpolation=cv2.INTER_AREA)
            s_b = cv2.resize(b_blur, (sW, sH), interpolation=cv2.INTER_AREA)
            s_r = cv2.resize(r_use, (sW, sH), interpolation=cv2.INTER_AREA)
            yy, xx = np.mgrid[0:sH, 0:sW].astype(np.float32)
            xx = xx / sW - 0.5
            yy = yy / sH - 0.5

            valid = (s_c.max(axis=2) < 0.94)
            if prev_mask is not None:
                pm_dil = cv2.dilate((prev_mask > 127).astype(np.uint8), np.ones((7, 7), np.uint8))
                valid = valid & (cv2.resize(pm_dil, (sW, sH), interpolation=cv2.INTER_NEAREST) == 0)
            if fog_mask is not None:
                valid = valid & (cv2.resize((fog_mask > 127).astype(np.uint8), (sW, sH), interpolation=cv2.INTER_NEAREST) == 0)
            if fx_mask is not None:
                valid = valid & (cv2.resize((fx_mask > 127).astype(np.uint8), (sW, sH), interpolation=cv2.INTER_NEAREST) == 0)
            if np.count_nonzero(valid) < 200:
                valid = np.ones((sH, sW), dtype=bool)
            valid_w = valid.reshape(-1, 1).astype(np.float32)

            def feats(bf, rf, xf, yf):
                b0c, b1c, b2c = bf[:, :, 0], bf[:, :, 1], bf[:, :, 2]
                r0c, r1c, r2c = rf[:, :, 0], rf[:, :, 1], rf[:, :, 2]
                # Physically-grounded Ridge model (NO sqrt(b) singularity at b=0!) so extrapolating
                # to projector=(0,0,0) inside blackout masks is rock-solid even on bright maps!
                return np.stack([
                    np.ones_like(xf),
                    b0c, b1c, b2c,
                    b0c * b0c, b1c * b1c, b2c * b2c,
                    r0c, r1c, r2c,
                    b0c * r0c, b1c * r1c, b2c * r2c,
                    xf, yf, xf * xf, yf * yf,
                ], axis=-1)

            X = feats(s_b, s_r, xx, yy).reshape(-1, 17)
            Y = s_c.reshape(-1, 3)
            wts = valid_w.copy()
            reg = np.diag([
                0.0,
                0.02, 0.02, 0.02,
                0.8, 0.8, 0.8,
                0.25, 0.25, 0.25,
                0.15, 0.15, 0.15,
                0.2, 0.2, 0.4, 0.4,
            ]).astype(np.float32)
            coef = np.zeros((17, 3), dtype=np.float32)
            for _ in range(3):
                Xw = X * wts
                Yw = Y * wts
                A = Xw.T @ Xw + reg
                B_rhs = Xw.T @ Yw
                coef = np.linalg.solve(A, B_rhs).astype(np.float32)
                pred_s = np.clip(X @ coef, 0.0, 1.0)
                err = np.linalg.norm(Y - pred_s, axis=1, keepdims=True)
                v_err = err[valid_w[:, 0] > 0.5]
                mad = float(np.median(v_err)) + 1e-4 if len(v_err) else 0.05
                wts = valid_w / np.maximum(1.0, err / (1.8 * mad))

            yy_f, xx_f = np.mgrid[0:H, 0:W].astype(np.float32)
            xx_f = xx_f / W - 0.5
            yy_f = yy_f / H - 0.5
            pred = np.clip(np.tensordot(feats(b_blur, r_use, xx_f, yy_f), coef, axes=([2], [0])), 0.0, 1.0)
            res = c_s - pred
            row_med = cv2.GaussianBlur(np.median(res, axis=1, keepdims=True), (1, 5), 1.0)
            pred_band = np.clip(pred + row_med, 0.0, 1.0)

            # Estimate ambient empty-table luminance (when b_proj == 0)
            amb = np.clip(
                coef[0] + r_use[:, :, 0:1] * coef[7] + r_use[:, :, 1:2] * coef[8] + r_use[:, :, 2:3] * coef[9]
                + xx_f[:, :, None] * coef[13] + yy_f[:, :, None] * coef[14]
                + (xx_f[:, :, None] ** 2) * coef[15] + (yy_f[:, :, None] ** 2) * coef[16]
                + row_med,
                0.0, 1.0,
            )
            amb_mean = float(amb.mean())
            b_luma = 0.114 * b_blur[:, :, 0] + 0.587 * b_blur[:, :, 1] + 0.299 * b_blur[:, :, 2]
        else:
            # Bare-table reference subtraction (no battlemap projected)
            sW, sH = 120, 68
            s_c = cv2.resize(c_s, (sW, sH), interpolation=cv2.INTER_AREA)
            s_r = cv2.resize(r_s, (sW, sH), interpolation=cv2.INTER_AREA)
            yy, xx = np.mgrid[0:sH, 0:sW].astype(np.float32)
            xx = xx / sW - 0.5
            yy = yy / sH - 0.5
            X = np.stack([np.ones_like(xx), s_r[:, :, 0], s_r[:, :, 1], s_r[:, :, 2], xx, yy, xx * xx, yy * yy], axis=-1).reshape(-1, 8)
            Y = s_c.reshape(-1, 3)
            wts = np.ones((len(X), 1), dtype=np.float32)
            coef = np.zeros((8, 3), dtype=np.float32)
            for _ in range(3):
                coef, _, _, _ = np.linalg.lstsq(X * wts, Y * wts, rcond=None)
                err = np.linalg.norm(Y - np.clip(X @ coef, 0.0, 1.0), axis=1, keepdims=True)
                mad = float(np.median(err)) + 1e-4
                wts = 1.0 / np.maximum(1.0, err / (1.8 * mad))
            yy_f, xx_f = np.mgrid[0:H, 0:W].astype(np.float32)
            xx_f = xx_f / W - 0.5
            yy_f = yy_f / H - 0.5
            Xf = np.stack([np.ones_like(xx_f), r_s[:, :, 0], r_s[:, :, 1], r_s[:, :, 2], xx_f, yy_f, xx_f * xx_f, yy_f * yy_f], axis=-1)
            pred = np.clip(np.tensordot(Xf, coef, axes=([2], [0])), 0.0, 1.0)
            row_med = cv2.GaussianBlur(np.median(c_s - pred, axis=1, keepdims=True), (1, 5), 1.0)
            pred_band = np.clip(pred + row_med, 0.0, 1.0)
            amb_mean = float(pred_band.mean())
            b_luma = np.zeros((H, W), dtype=np.float32)

        # Two-stage coarse-to-fine limb-accurate foreground segmentation:
        # Stage A (half-res 480px, 5x5 shift ±6mm): immune to calibration jitter and bright UI rings;
        #   locks onto real physical miniatures/terrain with zero false positives.
        # Stage B (full-res 960px, per-object tight ROI with ±1px shift ±1.5mm and NO fat MORPH_CLOSE):
        #   carves individual outstretched arms, swords, wings, and inner holes (RETR_CCOMP)!
        c_luma = 0.114 * c_s[:, :, 0] + 0.587 * c_s[:, :, 1] + 0.299 * c_s[:, :, 2]
        p_luma = 0.114 * pred_band[:, :, 0] + 0.587 * pred_band[:, :, 1] + 0.299 * pred_band[:, :, 2]

        # Automatic animated-video & FX-brush exclusion:
        # 1) Moving battlemap video pixels fluctuate between capture time and camera arrival (~300-500ms lag).
        #    Track the per-pixel temporal range (max - min) of projected frames and subtract it from expected
        #    p_luma so moving flames/water/clouds NEVER trigger fake figures while genuinely dark minis still do!
        if has_battlemap and is_animated_scene:
            if (
                self._bm_video_scene_key != req_static_key
                or self._bm_video_min is None
                or self._bm_video_min.shape != p_luma.shape
            ):
                self._bm_video_scene_key = req_static_key
                self._bm_video_min = p_luma.copy()
                self._bm_video_max = p_luma.copy()
            else:
                # Track running dynamic range with slow relaxation so active video motion stays covered
                self._bm_video_min = np.minimum(self._bm_video_min + 0.015, p_luma)
                self._bm_video_max = np.maximum(self._bm_video_max - 0.015, p_luma)
            vid_var = np.maximum(0.0, self._bm_video_max - self._bm_video_min)
            vid_var_blur = cv2.GaussianBlur(vid_var, (7, 7), 1.6)
            p_luma = np.maximum(0.0, p_luma - vid_var_blur * 0.92)
        else:
            self._bm_video_scene_key = None
            self._bm_video_min = None
            self._bm_video_max = None

        cW = max(240, W // 2)
        cH = max(120, H // 2)
        sx = float(W) / float(cW)
        sy = float(H) / float(cH)
        c_luma_c = cv2.resize(c_luma, (cW, cH), interpolation=cv2.INTER_AREA)
        p_luma_c = cv2.resize(p_luma, (cW, cH), interpolation=cv2.INTER_AREA)
        b_luma_c = cv2.resize(b_luma, (cW, cH), interpolation=cv2.INTER_AREA)
        fog_c = cv2.resize(fog_mask, (cW, cH), interpolation=cv2.INTER_NEAREST) if fog_mask is not None else None
        fx_c = cv2.resize(fx_mask, (cW, cH), interpolation=cv2.INTER_NEAREST) if fx_mask is not None else None
        prev_c = cv2.resize(prev_mask, (cW, cH), interpolation=cv2.INTER_NEAREST) if prev_mask is not None else None
        motion_c = cv2.resize(motion_mask, (cW, cH), interpolation=cv2.INTER_NEAREST)

        # Compute both ±2px (±6mm, immune to heavy jitter) and ±1px (±3mm, preserves small 20-32mm minis!)
        min_dark_c = np.full((cH, cW), 999.0, dtype=np.float32)
        min_bright_c = np.full((cH, cW), 999.0, dtype=np.float32)
        min_dark_1c = np.full((cH, cW), 999.0, dtype=np.float32)
        min_bright_1c = np.full((cH, cW), 999.0, dtype=np.float32)
        for dy in (-2, -1, 0, 1, 2):
            for dx in (-2, -1, 0, 1, 2):
                sh_l = np.roll(np.roll(p_luma_c, dy, axis=0), dx, axis=1)
                dark = np.maximum(0.0, sh_l - c_luma_c)
                min_dark_c = np.minimum(min_dark_c, dark)
                bright = np.maximum(0.0, c_luma_c - sh_l)
                min_bright_c = np.minimum(min_bright_c, bright)
                if abs(dx) <= 1 and abs(dy) <= 1:
                    min_dark_1c = np.minimum(min_dark_1c, dark)
                    min_bright_1c = np.minimum(min_bright_1c, bright)

        # Combine: primary signal is physical darkness occlusion; ONLY on genuinely very dark
        # non-UI map patches (b_luma < 0.20, c_luma < 0.78) allow bright white minis to trigger too.
        if has_battlemap:
            dark_zone_c = (b_luma_c < 0.20) & (p_luma_c < 0.35) & (c_luma_c < 0.78)
            score_c = np.where(dark_zone_c, np.maximum(min_dark_c, min_bright_c * 0.55), min_dark_c)
            score_1c = np.where(dark_zone_c, np.maximum(min_dark_1c, min_bright_1c * 0.55), min_dark_1c)
        else:
            score_c = min_dark_c
            score_1c = min_dark_1c

        # Keep a slim border trim so miniatures near table rims (including right side!) are masked reliably
        for arr in (score_c, score_1c):
            arr[:3, :] = 0.0
            arr[-3:, :] = 0.0
            arr[:, :3] = 0.0
            arr[:, -3:] = 0.0
            if fog_c is not None:
                arr[fog_c > 127] = 0.0
            # 2) FX Brush animations (Fire, Blood, Lava, Ice, Lightning, Smoke, etc.) are projected
            #    effects and MUST NEVER be detected as physical figures! Zero out FX-covered pixels
            #    unless a figure was ALREADY locked there (prev_c) before the FX was painted!
            if fx_c is not None:
                fx_suppress = (fx_c > 127) if prev_c is None else ((fx_c > 127) & (prev_c <= 127))
                arr[fx_suppress] = 0.0

        interior = score_c[8:-8, 8:-8]
        if fog_c is not None:
            unfog = fog_c[8:-8, 8:-8] == 0
            interior = interior[unfog] if np.count_nonzero(unfog) > 200 else interior
        noise_med = float(np.median(interior)) if interior.size else 0.01
        noise_mad = float(np.median(np.abs(interior - noise_med))) + 1e-4 if interior.size else 0.01
        thr_high = max(0.20, noise_med + 8.5 * noise_mad)
        thr_low = max(0.11, noise_med + 4.5 * noise_mad)
        fine_thr = max(0.095, noise_med + 3.6 * noise_mad)

        # Dual-sensitivity seed & grow:
        #   - Large/normal objects use ±2px score_c with 3x3 opening (zero false positives)
        #   - Small 20-32mm miniatures use ±1px score_1c (so ±6mm shift doesn't erase them!)
        #     and previously locked objects get closed-loop hysteresis inside active blackouts!
        seed_large_c = cv2.morphologyEx((score_c >= thr_high).astype(np.uint8), cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)))
        seed_small_c = (score_1c >= max(0.22, thr_high * 1.06)).astype(np.uint8)
        if prev_c is not None:
            seed_prev_c = ((score_1c >= max(0.13, thr_high * 0.68)) & (prev_c > 127)).astype(np.uint8)
            seed_c = np.maximum(np.maximum(seed_large_c, seed_small_c), seed_prev_c)
            grow_raw = (score_c >= thr_low) | (score_1c >= max(0.145, thr_low * 1.25)) | ((score_1c >= max(0.09, thr_low * 0.78)) & (prev_c > 127))
        else:
            seed_c = np.maximum(seed_large_c, seed_small_c)
            grow_raw = (score_c >= thr_low) | (score_1c >= max(0.145, thr_low * 1.25))
        grow_c = cv2.morphologyEx(grow_raw.astype(np.uint8), cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)))

        num_l, labels_c, stats_c, centroids_c = cv2.connectedComponentsWithStats(grow_c, connectivity=8)
        detections = []
        det_luma_meta = []
        active_moving_area = int(np.count_nonzero(motion_mask))
        # Track motion touching previously masked regions (for closed-loop unmask probing)
        if self._motion_touched_mask is None or self._motion_touched_mask.shape != (H, W):
            self._motion_touched_mask = np.zeros((H, W), dtype=np.uint8)
        if active_moving_area > 120:
            self._motion_touched_mask = cv2.bitwise_or(self._motion_touched_mask, motion_mask)

        # If a large hand/arm is actively sweeping across the table, hold previous masks steady!
        if active_moving_area > int(W * H * 0.06) and self._prev_output_dets:
            return [m["det"] for m in self._prev_output_dets], (time.perf_counter() - t0) * 1000.0, "foreground-motion-hold"

        neigh_kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (21, 21))
        attach_kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))

        for lbl in range(1, num_l):
            area_c = int(stats_c[lbl, cv2.CC_STAT_AREA])
            if area_c < 8 or area_c > int(cW * cH * 0.25):
                continue
            comp_c = (labels_c == lbl)
            was_prev = prev_c is not None and int(np.count_nonzero((prev_c > 127) & comp_c)) > max(2, int(area_c * 0.20))
            seed_px = int(np.count_nonzero(seed_c & comp_c))
            peak_2 = float(score_c[comp_c].max())
            peak_1 = float(score_1c[comp_c].max())
            peak = max(peak_2, peak_1)

            if was_prev:
                # Hysteresis for already-masked miniatures (blackout lowers projected luminance inside the mask!)
                if seed_px < 2 or peak < max(0.13, thr_high * 0.68):
                    continue
            else:
                # Small new miniature (area_c 8..44) needs a crisp ±1px core; Stage B 960px verifies silhouette!
                min_seed = 4 if area_c < 45 else 7
                min_peak = max(0.22, thr_high * 1.06) if area_c < 45 else max(0.24, thr_high * 1.10)
                if seed_px < min_seed or peak < min_peak:
                    continue

            # Hand / moving-object gate: ignore brand-new blobs that are actively moving right now
            overlap_motion_c = int(np.count_nonzero((motion_c > 0) & comp_c))
            if not was_prev and overlap_motion_c > int(area_c * 0.40):
                continue

            # Stage B: Full-resolution 960px limb-accurate refinement inside object's tight ROI
            bx_c = int(stats_c[lbl, cv2.CC_STAT_LEFT])
            by_c = int(stats_c[lbl, cv2.CC_STAT_TOP])
            bw_c = int(stats_c[lbl, cv2.CC_STAT_WIDTH])
            bh_c = int(stats_c[lbl, cv2.CC_STAT_HEIGHT])
            pad_roi = 18
            x0 = max(4, int(math.floor(bx_c * sx)) - pad_roi)
            y0 = max(4, int(math.floor(by_c * sy)) - pad_roi)
            x1 = min(W - 4, int(math.ceil((bx_c + bw_c) * sx)) + pad_roi)
            y1 = min(H - 4, int(math.ceil((by_c + bh_c) * sy)) + pad_roi)
            rw = x1 - x0
            rh = y1 - y0

            poly_norm = None
            holes_norm = []
            area_full = int(round(area_c * sx * sy))
            cx_norm = float(centroids_c[lbl][0]) / cW
            cy_norm = float(centroids_c[lbl][1]) / cH
            rx_in = (float(bw_c) * 0.5 / cW) * board_w_in
            ry_in = (float(bh_c) * 0.5 / cH) * board_h_in

            if rw >= 10 and rh >= 10:
                rc_s = c_s[y0:y1, x0:x1]
                rp_s = pred_band[y0:y1, x0:x1]
                rc_l = c_luma[y0:y1, x0:x1]
                rp_l = p_luma[y0:y1, x0:x1]
                rb_l = b_luma[y0:y1, x0:x1]

                rp_l_pad = cv2.copyMakeBorder(rp_l, 1, 1, 1, 1, cv2.BORDER_REPLICATE)
                rp_s_pad = cv2.copyMakeBorder(rp_s, 1, 1, 1, 1, cv2.BORDER_REPLICATE)
                fine_dark = np.full((rh, rw), 999.0, dtype=np.float32)
                fine_bright = np.full((rh, rw), 999.0, dtype=np.float32)
                fine_col = np.full((rh, rw), 999.0, dtype=np.float32)
                for dy in (-1, 0, 1):
                    for dx in (-1, 0, 1):
                        sh_l = rp_l_pad[1 + dy:1 + dy + rh, 1 + dx:1 + dx + rw]
                        sh_s = rp_s_pad[1 + dy:1 + dy + rh, 1 + dx:1 + dx + rw]
                        d_val = np.maximum(0.0, sh_l - rc_l)
                        fine_dark = np.minimum(fine_dark, d_val)
                        b_val = np.maximum(0.0, rc_l - sh_l)
                        fine_bright = np.minimum(fine_bright, b_val)
                        c_val = np.linalg.norm(rc_s - sh_s, axis=2)
                        fine_col = np.minimum(fine_col, c_val)

                # Color residual gated to non-bright-UI pixels captures painted light-toned arms/swords
                # without ever letting bright projected rings/lines leak into the mask.
                dark_col = np.where(rc_l <= rp_l + 0.035, fine_col * 0.42, 0.0)
                fine_score = np.maximum(fine_dark, dark_col)
                if has_battlemap:
                    dark_zone_r = (rb_l < 0.20) & (rp_l < 0.35) & (rc_l < 0.78)
                    fine_score = np.where(dark_zone_r, np.maximum(fine_score, fine_bright * 0.55), fine_score)
                if fog_mask is not None:
                    fine_score[fog_mask[y0:y1, x0:x1] > 127] = 0.0
                if fx_mask is not None and not was_prev:
                    fine_score[fx_mask[y0:y1, x0:x1] > 127] = 0.0

                # Map coarse object & other-object exclusions into ROI without fat blob closing
                cx0 = max(0, int(math.floor(x0 / sx)))
                cy0 = max(0, int(math.floor(y0 / sy)))
                cx1 = min(cW, max(cx0 + 1, int(math.ceil(x1 / sx))))
                cy1 = min(cH, max(cy0 + 1, int(math.ceil(y1 / sy))))
                comp_roi = cv2.resize(comp_c[cy0:cy1, cx0:cx1].astype(np.uint8), (rw, rh), interpolation=cv2.INTER_NEAREST)
                seed_roi = cv2.resize((seed_c & comp_c)[cy0:cy1, cx0:cx1].astype(np.uint8), (rw, rh), interpolation=cv2.INTER_NEAREST)
                other_c = ((labels_c[cy0:cy1, cx0:cx1] > 0) & (labels_c[cy0:cy1, cx0:cx1] != lbl)).astype(np.uint8)
                other_roi = cv2.resize(other_c, (rw, rh), interpolation=cv2.INTER_NEAREST)

                # Allow thin arms/weapons protruding past coarse ±2px silhouette while keeping neighbor objects separate
                neigh_roi = cv2.dilate(comp_roi, neigh_kernel)
                if np.any(other_roi):
                    neigh_roi[cv2.dilate(other_roi, attach_kernel) > 0] = 0

                eff_fine_thr = max(0.075, fine_thr * 0.80) if was_prev else fine_thr
                fine_cand = ((fine_score >= eff_fine_thr).astype(np.uint8)) & neigh_roi
                n_fc, flabels, fstats, _ = cv2.connectedComponentsWithStats(fine_cand, connectivity=8)
                core_mask = np.zeros((rh, rw), dtype=np.uint8)
                for fl in range(1, n_fc):
                    f_comp = (flabels == fl)
                    if np.any(f_comp & (seed_roi > 0)):
                        core_mask[f_comp] = 1
                if np.any(core_mask):
                    # Also keep close limb tips (e.g. narrow sword/spear tip with 1-2px optical pinch)
                    core_near = cv2.dilate(core_mask, attach_kernel)
                    for fl in range(1, n_fc):
                        if fstats[fl, cv2.CC_STAT_AREA] < 10:
                            continue
                        f_comp = (flabels == fl)
                        if not np.any(core_mask & f_comp) and np.any(f_comp & (core_near > 0)):
                            core_mask[f_comp] = 1

                fine_area = int(np.count_nonzero(core_mask))
                min_fine_area = 16 if was_prev else 22
                # Small newly detected blobs MUST prove a crisp 960px core (blocks single-pixel jitter!)
                if not was_prev and area_c < 45:
                    fine_peak = float(fine_score[core_mask > 0].max()) if fine_area > 0 else 0.0
                    if fine_area < 22 or fine_peak < max(0.21, thr_high * 0.98):
                        continue
                if fine_area >= min_fine_area:
                    cnts, hier = cv2.findContours(core_mask * 255, cv2.RETR_CCOMP, cv2.CHAIN_APPROX_NONE)
                    if cnts and hier is not None:
                        hier0 = hier[0]
                        outer_indices = [i for i in range(len(cnts)) if hier0[i][3] == -1]
                        if outer_indices:
                            best_idx = max(outer_indices, key=lambda i: cv2.contourArea(cnts[i]))
                            best_cnt = cnts[best_idx]
                            perim = cv2.arcLength(best_cnt, True)
                            eps = max(0.75, min(2.2, 0.0022 * perim))
                            approx = cv2.approxPolyDP(best_cnt, eps, True).reshape(-1, 2)
                            if len(approx) >= 4:
                                if len(approx) > 180:
                                    idxs = np.linspace(0, len(approx) - 1, 180, dtype=int)
                                    approx = approx[idxs]
                                poly_norm = [[round(float(p[0] + x0) / W, 5), round(float(p[1] + y0) / H, 5)] for p in approx]

                                # Extract inner holes (e.g., open gap between raised arm/weapon and torso)
                                child_holes = []
                                for hi in range(len(cnts)):
                                    if hier0[hi][3] != best_idx:
                                        continue
                                    h_area = cv2.contourArea(cnts[hi])
                                    if h_area < 14.0:
                                        continue
                                    child_holes.append((h_area, cnts[hi]))
                                child_holes.sort(key=lambda item: item[0], reverse=True)
                                for _, hcnt in child_holes[:6]:
                                    hperim = cv2.arcLength(hcnt, True)
                                    heps = max(0.8, min(2.0, 0.004 * hperim))
                                    happrox = cv2.approxPolyDP(hcnt, heps, True).reshape(-1, 2)
                                    if len(happrox) < 3:
                                        continue
                                    if len(happrox) > 48:
                                        hidxs = np.linspace(0, len(happrox) - 1, 48, dtype=int)
                                        happrox = happrox[hidxs]
                                    holes_norm.append([[round(float(p[0] + x0) / W, 5), round(float(p[1] + y0) / H, 5)] for p in happrox])

                                area_full = fine_area
                                ys_m, xs_m = np.nonzero(core_mask)
                                cx_norm = float(xs_m.mean() + x0) / W
                                cy_norm = float(ys_m.mean() + y0) / H
                                rx_in = (float(xs_m.max() - xs_m.min() + 1) * 0.5 / W) * board_w_in
                                ry_in = (float(ys_m.max() - ys_m.min() + 1) * 0.5 / H) * board_h_in

            if poly_norm is None:
                comp_u8 = comp_c.astype(np.uint8) * 255
                cnts, _ = cv2.findContours(comp_u8, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
                if not cnts:
                    continue
                best_cnt = max(cnts, key=cv2.contourArea)
                eps = max(0.75, 0.004 * cv2.arcLength(best_cnt, True))
                approx = cv2.approxPolyDP(best_cnt, eps, True).reshape(-1, 2)
                if len(approx) < 4:
                    continue
                if len(approx) > 120:
                    idxs = np.linspace(0, len(approx) - 1, 120, dtype=int)
                    approx = approx[idxs]
                poly_norm = [[round(float(p[0]) / cW, 5), round(float(p[1]) / cH, 5)] for p in approx]

            area_in2 = (float(area_full) / float(W * H)) * board_w_in * board_h_in
            rad_in = math.sqrt(max(0.05, area_in2) / math.pi)

            det_obj = {
                "cx": round(cx_norm, 5),
                "cy": round(cy_norm, 5),
                "rxIn": round(rx_in, 3),
                "ryIn": round(ry_in, 3),
                "radiusIn": round(rad_in, 3),
                "diamMm": round(rad_in * 2.0 * 25.4, 1),
                "conf": round(min(0.99, peak / 0.9), 4),
                "source": "foreground-mask",
                "polyNorm": poly_norm,
            }
            if holes_norm:
                det_obj["holesNorm"] = holes_norm
            # Record mean camera luminance inside this figure for closed-loop stationary-lock stability!
            obj_entry = {"outer": poly_norm, "holes": holes_norm}
            obj_mask = self._rasterize_polys([obj_entry], W, H, pad_px=0)
            obj_mean_luma = float(c_luma[obj_mask > 127].mean()) if np.any(obj_mask > 127) else float(c_luma_c[comp_c].mean())
            detections.append(det_obj)
            det_luma_meta.append({"det": det_obj, "meanLuma": obj_mean_luma})

        # Closed-loop stationary-lock safeguard (ALL room lighting levels, crucial for small figures!):
        # Once a miniature is masked by black projection (prev_mask), the expected signal drops from
        # (projector - mini) down to (ambient - mini). For small 20-32mm minis this can oscillate near
        # threshold if unchecked. Whenever NO motion touched the figure's neighborhood AND the camera
        # luminance inside its polygon stayed identically dark as when it was detected, keep it locked!
        # The moment a hand lifts/moves it (motion_mask hits OR empty-table brightness jumps up), it unmasks immediately!
        if has_battlemap and prev_polys and self._prev_output_dets:
            for prev_meta in self._prev_output_dets:
                prev_det = prev_meta["det"]
                prev_mean_luma = float(prev_meta.get("meanLuma", 0.0))
                p_poly = prev_det.get("polyNorm")
                if not p_poly:
                    continue
                already_found = any(
                    math.hypot((d["cx"] - prev_det["cx"]) * board_w_in, (d["cy"] - prev_det["cy"]) * board_h_in) < 1.1
                    for d in detections
                )
                if already_found:
                    continue
                p_entry = {"outer": p_poly, "holes": prev_det.get("holesNorm") or []}
                p_mask_exact = self._rasterize_polys([p_entry], W, H, pad_px=0)
                p_mask_pad = self._rasterize_polys([p_entry], W, H, pad_px=8)
                inside_px = int(np.count_nonzero(p_mask_exact > 127))
                if inside_px < 10:
                    continue
                touched_px = int(np.count_nonzero((self._motion_touched_mask > 0) & (p_mask_pad > 0)))
                touched = touched_px > max(18, int(inside_px * 0.14))
                if touched:
                    continue
                cur_mean_luma = float(c_luma[p_mask_exact > 127].mean())
                cur_pred_luma = float(p_luma[p_mask_exact > 127].mean())
                # Keep locked only if image inside mask stayed unchanged & physically darker than empty ambient table
                unchanged_dark = abs(cur_mean_luma - prev_mean_luma) < 0.045 and (amb_mean < 0.16 or cur_mean_luma < cur_pred_luma - 0.055)
                if unchanged_dark:
                    detections.append(prev_det)
                    det_luma_meta.append({"det": prev_det, "meanLuma": prev_mean_luma})
        if active_moving_area <= 120:
            self._motion_touched_mask.fill(0)

        self._prev_output_dets = det_luma_meta
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        return detections, elapsed_ms, "foreground-mask"


class BaseSegDetector:
    def __init__(self, onnx_path: str, device: str = "auto"):
        if ort is None:
            raise RuntimeError("onnxruntime is not installed")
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

    def detect(self, img_bgr, *, conf_thr=0.35, iou_thr=0.45, homography=None,
               board_w_in=59.2, board_h_in=31.7, max_det=60):
        t0 = time.perf_counter()
        orig_h, orig_w = img_bgr.shape[:2]
        padded, ratio, pad_x, pad_y = letterbox(img_bgr, self.in_h, self.in_w)
        blob = cv2.cvtColor(padded, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
        blob = np.transpose(blob, (2, 0, 1))[None, ...]

        outputs = self.session.run(None, {self.input_name: blob})
        preds = outputs[0]
        protos = outputs[1] if len(outputs) > 1 else None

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
                    crop_proto = proto_hw[:, py1:py2, px1:px2]
                    logits = np.tensordot(mask_coeffs[i], crop_proto, axes=([0], [0]))
                    prob = (1.0 / (1.0 + np.exp(-np.clip(logits, -20.0, 20.0)))).astype(np.float32)
                    xs = (((np.arange(ix1, ix2, dtype=np.float32) + 0.5) * ratio + pad_x) * sx_proto - 0.5) - px1
                    ys = (((np.arange(iy1, iy2, dtype=np.float32) + 0.5) * ratio + pad_y) * sy_proto - 0.5) - py1
                    map_x = np.broadcast_to(xs[None, :], (ch_box, cw_box))
                    map_y = np.broadcast_to(ys[:, None], (ch_box, cw_box))
                    mask_up = cv2.remap(prob, map_x, map_y, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
                    bin_mask = (mask_up >= 0.58).astype(np.uint8)
                    cnts, _ = cv2.findContours(bin_mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
                    if cnts:
                        best_cnt = max(cnts, key=cv2.contourArea)
                        if cv2.contourArea(best_cnt) >= 12:
                            origin_x = float(ix1)
                            origin_y = float(iy1)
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

            if H_mat is not None:
                center_board = apply_homography_pts([[cx_px, cy_px]], H_mat)[0]
                poly_board = apply_homography_pts(poly_px, H_mat)
                cx_norm = float(center_board[0])
                cy_norm = float(center_board[1])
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
                "source": "base-onnx",
                "bboxPx": [round(ox1, 1), round(oy1, 1), round(ox2, 1), round(oy2, 1)],
                "polyPx": poly_px,
                "polyNorm": poly_norm,
            })

        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        return detections, elapsed_ms


def run_stdio_server(detector, masker: ForegroundObjectMasker, rectifier: RectifierCache):
    provider = detector.provider if detector is not None else "OpenCV-Photometric"
    in_size = [detector.in_w, detector.in_h] if detector is not None else [480, 270]
    sys.stdout.write(json.dumps({"ready": True, "provider": provider, "inputSize": in_size, "hasOnnx": detector is not None}) + "\n")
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
                img = decode_jpeg_base64(req["imageBase64"])
            elif req.get("imagePath"):
                img = cv2.imread(str(req["imagePath"]), cv2.IMREAD_COLOR)
            if img is None:
                raise ValueError("Failed to decode input image")

            req_mode = str(req.get("mode") or "auto").lower()
            has_bm = bool(req.get("battlemapBase64") or req.get("battlemapPath") or req.get("battlemapKey"))
            board_w_in = float(req.get("boardWidthIn", 59.2))
            board_h_in = float(req.get("boardHeightIn", 31.7))

            if req_mode == "foreground-mask" or (req_mode == "auto" and has_bm) or detector is None:
                dets, ms, used_mode = masker.detect(img, req)
                resp = {
                    "id": req_id,
                    "ok": True,
                    "provider": "Photometric-Masker" if has_bm or detector is None else provider,
                    "mode": used_mode,
                    "alreadyProjected": True,
                    "elapsedMs": round(ms, 2),
                    "detections": dets,
                }
            else:
                # Bare-table ONNX: rectify to flat board space first when calibration mesh is available!
                grid = req.get("grid")
                surface = req.get("surface")
                if grid and surface:
                    aspect = max(0.4, min(3.5, board_w_in / max(1.0, board_h_in)))
                    rw = 960
                    rh = max(320, min(960, int(round(rw / aspect))))
                    rect_img, _ = rectifier.rectify(img, rw, rh, grid, surface)
                    if rect_img is not None:
                        dets, ms = detector.detect(
                            rect_img,
                            conf_thr=float(req.get("conf", 0.35)),
                            iou_thr=float(req.get("iou", 0.45)),
                            homography=None,
                            board_w_in=board_w_in,
                            board_h_in=board_h_in,
                        )
                        resp = {
                            "id": req_id,
                            "ok": True,
                            "provider": detector.provider,
                            "mode": "onnx-rectified",
                            "alreadyProjected": True,
                            "elapsedMs": round(ms, 2),
                            "detections": dets,
                        }
                        sys.stdout.write(json.dumps(resp) + "\n")
                        sys.stdout.flush()
                        continue

                dets, ms = detector.detect(
                    img,
                    conf_thr=float(req.get("conf", 0.35)),
                    iou_thr=float(req.get("iou", 0.45)),
                    homography=req.get("homography"),
                    board_w_in=board_w_in,
                    board_h_in=board_h_in,
                )
                resp = {
                    "id": req_id,
                    "ok": True,
                    "provider": detector.provider,
                    "mode": "onnx-raw",
                    "alreadyProjected": False,
                    "elapsedMs": round(ms, 2),
                    "detections": dets,
                }
        except Exception as exc:
            resp = {"id": req_id, "ok": False, "error": str(exc), "detections": []}
        sys.stdout.write(json.dumps(resp) + "\n")
        sys.stdout.flush()


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--model", default=None, help="Optional path to miniature-base-seg.onnx")
    p.add_argument("--device", default="auto", choices=["auto", "cpu", "cuda", "directml"])
    p.add_argument("--image", default=None, help="Optional single-shot image path for CLI smoke test")
    p.add_argument("--conf", type=float, default=0.35)
    args = p.parse_args()

    det = None
    if args.model and os.path.isfile(args.model) and ort is not None:
        try:
            det = BaseSegDetector(args.model, device=args.device)
        except Exception as exc:
            sys.stderr.write(f"[base_seg_worker] ONNX unavailable, using photometric masker only: {exc}\n")
            det = None
    rectifier = RectifierCache()
    masker = ForegroundObjectMasker(rectifier)
    if args.image:
        img = cv2.imread(args.image, cv2.IMREAD_COLOR)
        if img is None:
            raise SystemExit(f"Could not read image: {args.image}")
        if det is None:
            raise SystemExit("No ONNX model loaded for single-shot CLI test")
        dets, ms = det.detect(img, conf_thr=args.conf)
        print(json.dumps({"ok": True, "provider": det.provider, "elapsedMs": round(ms, 2), "count": len(dets), "detections": dets}, indent=2))
        return
    run_stdio_server(det, masker, rectifier)


if __name__ == "__main__":
    main()
