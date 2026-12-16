#!/usr/bin/env python3
"""
Generate realistic TT-Beamer projector overlay augmentations on top of Blender 3D base renders.

Draws authentic additive-blended TT-Beamer overlays directly onto ~50% of training scenes:
  - White/cyan/blue/red miniature base rings (half dead-on, half deliberately offset 5-16px
    to immunize the model against projector-ring feedback loops!)
  - Dashed amber 9" Screen circles & cyan 6" Move circles
  - Green LoS CLEAR lines & OBJ C · Neutral center circles
  - Cyan Manual Align 9×9 grid lines & handle dots

Ground-truth z=0 base polygons remain 100% identical to the physical bases!
"""

import argparse
import json
import math
import random
from pathlib import Path

import cv2
import numpy as np


def draw_dashed_circle(overlay, cx, cy, r, color, thickness=2, dash_deg=7):
    for a0 in range(0, 360, dash_deg * 2):
        cv2.ellipse(overlay, (int(cx), int(cy)), (int(r), int(r)), 0, a0, a0 + dash_deg, color, thickness, cv2.LINE_AA)


def apply_ttb_projector_overlays(img_bgr, anns, rng):
    h, w = img_bgr.shape[:2]
    overlay = np.zeros_like(img_bgr, dtype=np.uint8)

    # 1. Optional Manual Align cyan grid (20% of augmented scenes — matches user's real setup!)
    if rng.random() < 0.22:
        gx0, gy0 = int(w * rng.uniform(0.06, 0.14)), int(h * rng.uniform(0.05, 0.12))
        gx1, gy1 = int(w * rng.uniform(0.86, 0.94)), int(h * rng.uniform(0.86, 0.94))
        nx, ny = rng.choice([7, 9]), rng.choice([7, 9])
        grid_col = (210, 240, 170)  # BGR cyan-mint
        for i in range(nx):
            x = int(gx0 + (gx1 - gx0) * i / (nx - 1))
            cv2.line(overlay, (x, gy0), (x, gy1), grid_col, 1, cv2.LINE_AA)
        for j in range(ny):
            y = int(gy0 + (gy1 - gy0) * j / (ny - 1))
            cv2.line(overlay, (gx0, y), (gx1, y), grid_col, 1, cv2.LINE_AA)
        for i in range(nx):
            x = int(gx0 + (gx1 - gx0) * i / (nx - 1))
            for j in range(ny):
                y = int(gy0 + (gy1 - gy0) * j / (ny - 1))
                cv2.circle(overlay, (x, y), 4, (240, 248, 255), -1, cv2.LINE_AA)
                if i < nx - 1:
                    mx = int(x + (gx1 - gx0) / (nx - 1) * 0.5)
                    cv2.rectangle(overlay, (mx - 6, y - 3), (mx + 6, y + 3), (190, 235, 160), -1)

    # 2. Optional center OBJ circle + translucent label pill (55% of augmented scenes)
    if rng.random() < 0.55:
        ocx = int(w * rng.uniform(0.32, 0.68))
        ocy = int(h * rng.uniform(0.30, 0.68))
        orad = int(min(w, h) * rng.uniform(0.08, 0.15))
        col = rng.choice([(245, 245, 245), (245, 210, 90), (110, 140, 250)])
        cv2.circle(overlay, (ocx, ocy), orad, col, 2, cv2.LINE_AA)
        cv2.circle(overlay, (ocx, ocy), orad, tuple(int(c * 0.14) for c in col), -1, cv2.LINE_AA)
        cv2.rectangle(overlay, (ocx - 36, ocy - 10), (ocx + 36, ocy + 10), (220, 220, 220), 1, cv2.LINE_AA)
        cv2.putText(overlay, "OBJ C", (ocx - 24, ocy + 4), cv2.FONT_HERSHEY_SIMPLEX, 0.42, (245, 245, 245), 1, cv2.LINE_AA)

    # 3. Miniature base rings (dead-on OR deliberately offset 4-14px!) + 9" Screen / 6" Move rings
    centers = []
    ring_colors = [(250, 250, 250), (255, 200, 70), (100, 120, 255), (140, 245, 175)]
    for ann in anns:
        bx, by, bw, bh = ann["bbox"]
        cx, cy = bx + bw * 0.5, by + bh * 0.5
        rx, ry = max(4.0, bw * 0.5), max(4.0, bh * 0.5)
        centers.append((cx, cy, max(rx, ry)))
        if rng.random() < 0.72:
            # 50% slightly offset (teaches model to IGNORE misaligned projector rings!)
            dx = rng.uniform(-rx * 0.45, rx * 0.45) if rng.random() < 0.5 else rng.uniform(-2, 2)
            dy = rng.uniform(-ry * 0.55, ry * 0.25) if rng.random() < 0.5 else rng.uniform(-2, 2)
            r_scale = rng.uniform(0.82, 1.18)
            col = rng.choice(ring_colors)
            cv2.ellipse(
                overlay,
                (int(cx + dx), int(cy + dy)),
                (max(3, int(rx * r_scale)), max(3, int(ry * r_scale))),
                0, 0, 360, col, rng.choice([1, 2]), cv2.LINE_AA,
            )
            # Tiny facing chevron
            ang = rng.uniform(0, math.tau)
            tx = int(cx + dx + math.cos(ang) * (rx * r_scale + 5))
            ty = int(cy + dy + math.sin(ang) * (ry * r_scale + 5))
            cv2.circle(overlay, (tx, ty), 3, col, -1, cv2.LINE_AA)
        # Dashed 9" Screen or 6" Move ring around 1-2 figures
        if rng.random() < 0.22:
            big_r = max(rx, ry) * rng.uniform(3.2, 5.5)
            ring_col = rng.choice([(85, 195, 250), (245, 205, 80), (140, 235, 160)])  # BGR amber / cyan / green
            draw_dashed_circle(overlay, cx, cy, big_r, ring_col, thickness=rng.choice([1, 2]))

    # 4. Optional LoS green measurement line between 2 miniatures
    if len(centers) >= 2 and rng.random() < 0.45:
        c1, c2 = rng.sample(centers, 2)
        cv2.line(overlay, (int(c1[0]), int(c1[1])), (int(c2[0]), int(c2[1])), (175, 255, 180), 2, cv2.LINE_AA)

    # Realistic additive screen blend (projector light adds brightness cleanly without painting pure black!)
    strength = rng.uniform(0.45, 0.85)
    base_f = img_bgr.astype(np.float32) / 255.0
    ov_f = (overlay / 255.0) * strength
    # Screen blend: 1 - (1 - A) * (1 - B)
    out = 1.0 - (1.0 - base_f) * (1.0 - ov_f)
    # Subtle daylight/night WB drift & sensor noise
    wb = np.array([rng.uniform(0.92, 1.08), rng.uniform(0.95, 1.05), rng.uniform(0.92, 1.08)], dtype=np.float32)
    out = np.clip(out * wb, 0.0, 1.0)
    if rng.random() < 0.5:
        noise = np.random.default_rng(rng.randint(0, 999999)).normal(0, rng.uniform(0.005, 0.018), out.shape).astype(np.float32)
        out = np.clip(out + noise, 0.0, 1.0)
    return (out * 255.0).astype(np.uint8)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--src", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--fraction", type=float, default=0.55)
    p.add_argument("--seed", type=int, default=777)
    args = p.parse_args()

    rng = random.Random(args.seed)
    src = Path(args.src)
    out = Path(args.out)
    (out / "images").mkdir(parents=True, exist_ok=True)
    (out / "labels").mkdir(parents=True, exist_ok=True)

    coco = json.loads((src / "annotations.coco.json").read_text())
    anns_by_img = {}
    for a in coco["annotations"]:
        anns_by_img.setdefault(a["image_id"], []).append(a)

    out_coco = {
        "info": {"description": "TT-Beamer Projector-Overlay Augmented Blender Base Dataset", "version": "1.0"},
        "categories": coco["categories"],
        "images": [],
        "annotations": [],
    }
    ann_id = 1
    img_id = 1
    for im_meta in coco["images"]:
        if rng.random() > args.fraction:
            continue
        im_path = src / "images" / im_meta["file_name"]
        lbl_path = src / "labels" / (Path(im_meta["file_name"]).stem + ".txt")
        if not im_path.is_file() or not lbl_path.is_file():
            continue
        img = cv2.imread(str(im_path))
        anns = anns_by_img.get(im_meta["id"], [])
        if img is None or not anns:
            continue
        aug = apply_ttb_projector_overlays(img, anns, rng)
        new_name = f"projaug_{im_meta['file_name']}"
        cv2.imwrite(str(out / "images" / new_name), aug, [cv2.IMWRITE_JPEG_QUALITY, 88])
        (out / "labels" / (Path(new_name).stem + ".txt")).write_text(lbl_path.read_text())

        out_coco["images"].append({
            **im_meta,
            "id": img_id,
            "file_name": new_name,
            "scene_group": f"{im_meta.get('scene_group', 'blender')}-proj",
            "note": f"Beamer-Overlay Aug · {im_meta.get('note', '')}",
        })
        for a in anns:
            out_coco["annotations"].append({**a, "id": ann_id, "image_id": img_id})
            ann_id += 1
        img_id += 1

    (out / "annotations.coco.json").write_text(json.dumps(out_coco, indent=2))
    print(f"Generated {len(out_coco['images'])} projector-augmented Blender scenes ({len(out_coco['annotations'])} bases)!")


if __name__ == "__main__":
    main()
