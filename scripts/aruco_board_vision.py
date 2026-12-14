#!/usr/bin/env python3
"""Zero-training ArUco marker detector companion for TableTop Beamer.

Polls the live camera frame from TT-Beamer (/api/camera/frame), detects standard
ArUco fiducial tags using OpenCV (no ML weights or training required), and posts
the detections to /api/platform/vision/markers so any physical chip triggers
parametric overlays (e.g. 9" screens, range dials, smoke/craters, or state triggers).
"""

import argparse
import json
import math
import time
import urllib.error
import urllib.request

try:
    import cv2
    import numpy as np
except ImportError as exc:  # pragma: no cover
    raise SystemExit(f"OpenCV (opencv-contrib-python or opencv-python) and numpy are required: {exc}")


DICTIONARIES = {
    "DICT_4X4_50": getattr(cv2.aruco, "DICT_4X4_50", 0),
    "DICT_4X4_100": getattr(cv2.aruco, "DICT_4X4_100", 1),
    "DICT_5X5_100": getattr(cv2.aruco, "DICT_5X5_100", 5),
    "DICT_APRILTAG_36h11": getattr(cv2.aruco, "DICT_APRILTAG_36h11", 20),
}


def detect_aruco_markers(frame_bgr, dictionary_name="DICT_4X4_50"):
    h, w = frame_bgr.shape[:2]
    if h <= 0 or w <= 0:
        return []
    dict_id = DICTIONARIES.get(dictionary_name, DICTIONARIES["DICT_4X4_50"])
    aruco_dict = cv2.aruco.getPredefinedDictionary(dict_id)
    params = cv2.aruco.DetectorParameters()
    if hasattr(cv2.aruco, "ArucoDetector"):
        detector = cv2.aruco.ArucoDetector(aruco_dict, params)
        corners, ids, _ = detector.detectMarkers(frame_bgr)
    else:
        corners, ids, _ = cv2.aruco.detectMarkers(frame_bgr, aruco_dict, parameters=params)
    if ids is None or len(ids) == 0:
        return []
    results = []
    for quad, raw_id in zip(corners, ids.flatten()):
        pts = quad[0]
        cx = float(pts[:, 0].mean()) / w
        cy = float(pts[:, 1].mean()) / h
        dx = float(pts[1][0] - pts[0][0])
        dy = float(pts[1][1] - pts[0][1])
        rotation_deg = math.degrees(math.atan2(dy, dx))
        results.append({
            "markerId": int(raw_id),
            "center": [round(cx, 5), round(cy, 5)],
            "rotationDeg": round(rotation_deg, 2),
            "corners": [[round(float(p[0]) / w, 5), round(float(p[1]) / h, 5)] for p in pts],
            "confidence": 1.0,
        })
    return results


def fetch_frame(server_url, last_frame_id):
    url = f"{server_url.rstrip('/')}/api/camera/frame"
    if last_frame_id:
        url += f"?after={last_frame_id}"
    req = urllib.request.Request(url, method="GET")
    with urllib.request.urlopen(req, timeout=5) as resp:
        if resp.status == 204:
            return None, last_frame_id
        frame_id = resp.headers.get("X-Camera-Frame-Id", "")
        raw = resp.read()
    arr = np.frombuffer(raw, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    return img, frame_id


def post_markers(server_url, board_id, camera_id, markers):
    payload = json.dumps({
        "boardId": board_id,
        "cameraId": camera_id,
        "observations": markers,
    }).encode("utf-8")
    req = urllib.request.Request(
        f"{server_url.rstrip('/')}/api/platform/vision/markers",
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=5) as resp:
        resp.read()


def main():
    parser = argparse.ArgumentParser(description="Zero-training ArUco detector for TT-Beamer")
    parser.add_argument("--server", default="http://127.0.0.1:4173", help="TT-Beamer server base URL")
    parser.add_argument("--board-id", default="", help="Optional boardId override (defaults to active board)")
    parser.add_argument("--camera-id", default="primary", help="Camera identifier for multi-camera fusion")
    parser.add_argument("--dictionary", default="DICT_4X4_50", choices=sorted(DICTIONARIES.keys()))
    parser.add_argument("--interval", type=float, default=0.25, help="Polling interval in seconds")
    args = parser.parse_args()

    last_frame_id = None
    print(f"[aruco-vision] Watching {args.server} using {args.dictionary} (camera={args.camera_id})")
    while True:
        try:
            img, frame_id = fetch_frame(args.server, last_frame_id)
            if img is not None:
                last_frame_id = frame_id
                markers = detect_aruco_markers(img, args.dictionary)
                post_markers(args.server, args.board_id or None, args.camera_id, markers)
        except urllib.error.HTTPError as exc:
            if exc.code not in (204, 404, 503):
                print(f"[aruco-vision] HTTP {exc.code}: {exc.reason}")
        except Exception as exc:
            print(f"[aruco-vision] Error: {exc}")
        time.sleep(max(0.05, args.interval))


if __name__ == "__main__":
    main()
