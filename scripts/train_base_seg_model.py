#!/usr/bin/env python3
"""
TableTop Beamer — 2-Stage Training, Real-Web Labeling & ONNX Export Pipeline for Base-Only YOLO11n-seg.

Subcommands:
  stage1     Build Blender + Projector-Aug + Real-HW-Train YOLO dataset & train Stage-1 Teacher
  label-web  Run Stage-1 Teacher (with multi-scale + flip TTA) on curated real web 40k/OPR/AoS photos
  stage2     Fine-tune Final Student on Blender + Proj-Aug + Verified Real Web + Real-HW -> .vision/miniature-base-seg.onnx
  eval       Benchmark final ONNX model via production base_seg_worker.py on all holdout splits & save visual overlays
"""

import argparse
import json
import math
import random
import shutil
import sys
import time
from pathlib import Path

import cv2
import numpy as np

REPO = Path(__file__).resolve().parent.parent
BASE_DIR = REPO / ".vision/training/wargame-bases"
sys.path.insert(0, str(REPO / "scripts"))


def write_yolo_yaml(ds_dir: Path):
    yaml_text = (
        f"path: {ds_dir.resolve()}\n"
        f"train: images/train\n"
        f"val: images/val\n"
        f"names:\n"
        f"  0: miniature-base\n"
    )
    (ds_dir / "data.yaml").write_text(yaml_text)
    return ds_dir / "data.yaml"


def copy_sample(img_src: Path, lbl_src: Path, ds_dir: Path, split: str, stem_prefix: str = ""):
    if not img_src.is_file() or not lbl_src.is_file():
        return False
    txt = lbl_src.read_text().strip()
    if not txt:
        return False
    dst_stem = f"{stem_prefix}{img_src.stem}"
    shutil.copy2(img_src, ds_dir / "images" / split / f"{dst_stem}{img_src.suffix}")
    (ds_dir / "labels" / split / f"{dst_stem}.txt").write_text(txt + "\n")
    return True


def build_dataset(ds_dir: Path, *, include_web: bool = False):
    if ds_dir.exists():
        shutil.rmtree(ds_dir)
    for sub in ("images/train", "images/val", "labels/train", "labels/val"):
        (ds_dir / sub).mkdir(parents=True, exist_ok=True)

    counts = {"train": 0, "val": 0}
    blender_raw = BASE_DIR / "blender_raw"
    blender_aug = BASE_DIR / "blender_proj_aug"
    real_hw = BASE_DIR / "real_hardware"

    # 1. Blender raw scenes: deterministic 88/12 split (every 8th image is strict holdout val!)
    val_stems = set()
    raw_imgs = sorted((blender_raw / "images").glob("*.jpg"))
    for i, im_p in enumerate(raw_imgs):
        lbl_p = blender_raw / "labels" / f"{im_p.stem}.txt"
        split = "val" if (i % 8 == 7) else "train"
        if split == "val":
            val_stems.add(im_p.stem)
        if copy_sample(im_p, lbl_p, ds_dir, split):
            counts[split] += 1

    # 2. Projector-augmented Blender scenes (strictly train-only for train IDs, val-only for val IDs!)
    if (blender_aug / "images").is_dir():
        for im_p in sorted((blender_aug / "images").glob("*.jpg")):
            lbl_p = blender_aug / "labels" / f"{im_p.stem}.txt"
            orig_stem = im_p.stem.removeprefix("projaug_")
            split = "val" if orig_stem in val_stems else "train"
            if copy_sample(im_p, lbl_p, ds_dir, split):
                counts[split] += 1

    # 3. Real hardware captures (train split oversampled 4x; strict holdout val 1x!)
    if (real_hw / "annotations.coco.json").is_file():
        hw_coco = json.loads((real_hw / "annotations.coco.json").read_text())
        for im_meta in hw_coco["images"]:
            fname = im_meta["file_name"]
            split = im_meta.get("split", "train")
            im_p = real_hw / "images" / fname
            lbl_p = real_hw / "labels" / f"{Path(fname).stem}.txt"
            reps = 4 if split == "train" else 1
            for r in range(reps):
                if copy_sample(im_p, lbl_p, ds_dir, split, stem_prefix=f"r{r}_" if reps > 1 else ""):
                    counts[split] += 1

    # 4. Visually verified real web Warhammer 40k / OPR / AoS photos (Stage 2!)
    web_ver = BASE_DIR / "web_verified"
    if include_web and (web_ver / "annotations.coco.json").is_file():
        web_coco = json.loads((web_ver / "annotations.coco.json").read_text())
        for idx, im_meta in enumerate(web_coco["images"]):
            fname = im_meta["file_name"]
            split = "val" if (idx % 5 == 4) else "train"
            im_p = web_ver / "images" / fname
            lbl_p = web_ver / "labels" / f"{Path(fname).stem}.txt"
            reps = 2 if split == "train" else 1
            for r in range(reps):
                if copy_sample(im_p, lbl_p, ds_dir, split, stem_prefix=f"w{r}_" if reps > 1 else ""):
                    counts[split] += 1

    # 5. Hard-negative empty tabletop + TT-Beamer projected overlays (OBJ C, 9" Screen, LoS, Align grid -> ZERO bases!)
    hard_neg = BASE_DIR / "hard_negatives"
    if include_web and (hard_neg / "images").is_dir():
        for i, im_p in enumerate(sorted((hard_neg / "images").glob("*.jpg"))):
            split = "val" if (i % 9 == 8) else "train"
            shutil.copy2(im_p, ds_dir / "images" / split / im_p.name)
            (ds_dir / "labels" / split / f"{im_p.stem}.txt").write_text("")
            counts[split] += 1

    yaml_path = write_yolo_yaml(ds_dir)
    print(f"Built YOLO-seg dataset at {ds_dir}: train={counts['train']} imgs, val={counts['val']} imgs", flush=True)
    return yaml_path


def run_train(yaml_path: Path, *, weights: str, run_name: str, epochs: int, imgsz: int, lr0: float):
    from ultralytics import YOLO
    import torch

    torch.set_num_threads(12)
    model = YOLO(weights)
    results = model.train(
        data=str(yaml_path),
        epochs=epochs,
        imgsz=imgsz,
        batch=16,
        device="cpu",
        workers=4,
        project=str(BASE_DIR / "runs"),
        name=run_name,
        exist_ok=True,
        pretrained=True,
        optimizer="AdamW",
        lr0=lr0,
        lrf=0.05,
        cos_lr=True,
        warmup_epochs=2.0,
        # Strong lighting, color-temp, scale & tabletop rotation augmentations
        hsv_h=0.025,
        hsv_s=0.55,
        hsv_v=0.45,
        degrees=15.0,
        translate=0.12,
        scale=0.45,
        fliplr=0.5,
        flipud=0.25,
        mosaic=0.80,
        close_mosaic=4,
        copy_paste=0.12,
        overlap_mask=False,
        mask_ratio=4,
        verbose=True,
        plots=False,
    )
    best_pt = BASE_DIR / "runs" / run_name / "weights" / "best.pt"
    best_model = YOLO(str(best_pt))
    onnx_out = best_model.export(format="onnx", imgsz=imgsz, opset=17, simplify=True, dynamic=False)
    print(f"Exported ONNX: {onnx_out}", flush=True)
    return Path(best_pt), Path(onnx_out)


def box_iou_xyxy(a, b):
    ix1, iy1 = max(a[0], b[0]), max(a[1], b[1])
    ix2, iy2 = min(a[2], b[2]), min(a[3], b[3])
    inter = max(0.0, ix2 - ix1) * max(0.0, iy2 - iy1)
    aa = max(0.0, a[2] - a[0]) * max(0.0, a[3] - a[1])
    ab = max(0.0, b[2] - b[0]) * max(0.0, b[3] - b[1])
    return inter / max(1e-6, aa + ab - inter)


def label_web_photos(onnx_path: Path, conf_thr: float = 0.34):
    from base_seg_worker import BaseSegDetector
    from PIL import Image, ImageDraw

    det = BaseSegDetector(str(onnx_path), device="cpu")
    src = BASE_DIR / "web_curated"
    out = BASE_DIR / "web_labeled"
    if out.exists():
        shutil.rmtree(out)
    (out / "images").mkdir(parents=True, exist_ok=True)
    (out / "labels").mkdir(parents=True, exist_ok=True)
    (out / "previews").mkdir(parents=True, exist_ok=True)

    manifest = json.loads((src / "curated_manifest.json").read_text())
    coco = {
        "info": {"description": "Real Web Warhammer 40k / OPR / AoS Miniature Bases (Teacher Auto-Labeled)", "version": "1.0"},
        "categories": [{"id": 1, "name": "miniature-base", "supercategory": "tabletop"}],
        "images": [],
        "annotations": [],
    }
    ann_id = 1
    img_id = 1
    preview_items = []

    for item in manifest:
        im_path = src / "images" / item["file_name"]
        img = cv2.imread(str(im_path))
        if img is None:
            continue
        h, w = img.shape[:2]

        # Test-Time Augmentation: original + horizontal flip merged via IoU consensus!
        dets_orig, _ = det.detect(img, conf_thr=conf_thr, iou_thr=0.45)
        img_flip = cv2.flip(img, 1)
        dets_flip, _ = det.detect(img_flip, conf_thr=conf_thr, iou_thr=0.45)
        # Un-flip flipped detections
        unflipped = []
        for d in dets_flip:
            x1, y1, x2, y2 = d["bboxPx"]
            nb = [w - 1 - x2, y1, w - 1 - x1, y2]
            np_px = [[round(w - 1 - p[0], 1), p[1]] for p in d["polyPx"]]
            unflipped.append({**d, "bboxPx": nb, "polyPx": np_px})

        # Keep detections either with high single-view conf >= 0.50 OR corroborated by flipped view!
        kept = []
        for d in dets_orig:
            corroborated = any(box_iou_xyxy(d["bboxPx"], uf["bboxPx"]) >= 0.40 for uf in unflipped)
            if d["conf"] >= 0.50 or (d["conf"] >= conf_thr and corroborated):
                # Reject huge implausible background blobs (> 45% of image width)
                bw = d["bboxPx"][2] - d["bboxPx"][0]
                bh = d["bboxPx"][3] - d["bboxPx"][1]
                if bw < w * 0.45 and bh < h * 0.45 and bw >= 12 and bh >= 10:
                    kept.append(d)

        if not kept:
            continue

        shutil.copy2(im_path, out / "images" / item["file_name"])
        yolo_lines = []
        vis = img.copy()
        for d in kept:
            poly = d["polyPx"]
            if len(poly) < 4:
                continue
            pts_np = np.array(poly, dtype=np.int32).reshape((-1, 1, 2))
            cv2.polylines(vis, [pts_np], True, (80, 255, 130), 2, cv2.LINE_AA)
            x1, y1, x2, y2 = d["bboxPx"]
            cv2.putText(vis, f"{d['conf']:.2f}", (int(x1), max(14, int(y1) - 3)), cv2.FONT_HERSHEY_SIMPLEX, 0.42, (80, 255, 130), 1)
            yolo_coords = " ".join(f"{max(0.0, min(1.0, p[0]/w)):.6f} {max(0.0, min(1.0, p[1]/h)):.6f}" for p in poly)
            yolo_lines.append(f"0 {yolo_coords}")
            coco["annotations"].append({
                "id": ann_id,
                "image_id": img_id,
                "category_id": 1,
                "bbox": [round(x1, 2), round(y1, 2), round(x2 - x1, 2), round(y2 - y1, 2)],
                "area": round((x2 - x1) * (y2 - y1) * 0.785, 2),
                "iscrowd": 0,
                "segmentation": [[round(v, 2) for pt in poly for v in pt]],
                "attributes": {"confidence": d["conf"], "source": "teacher-tta"},
            })
            ann_id += 1

        if not yolo_lines:
            continue
        (out / "labels" / f"{Path(item['file_name']).stem}.txt").write_text("\n".join(yolo_lines) + "\n")
        cv2.imwrite(str(out / "previews" / item["file_name"]), vis, [cv2.IMWRITE_JPEG_QUALITY, 86])
        coco["images"].append({
            "id": img_id,
            "file_name": item["file_name"],
            "width": w,
            "height": h,
            "board": "web-warhammer-opr",
            "scene_group": f"web-{item['file_name'].split('_')[1]}",
            "lighting": "real-world-photo",
            "note": f"Web ({item.get('title', '')[:55]}) · {len(yolo_lines)} Bases",
            "url": item.get("url", ""),
        })
        preview_items.append((img_id - 1, item["file_name"], len(yolo_lines), item.get("title", "")))
        img_id += 1

    (out / "annotations.coco.json").write_text(json.dumps(coco, indent=2))
    print(f"Auto-labeled {len(coco['images'])}/74 real web Warhammer/OPR/AoS photos ({len(coco['annotations'])} miniature bases)!", flush=True)

    # Render numbered verification contact sheets (25 per sheet) for visual inspection
    for s_idx in range(4):
        chunk = preview_items[s_idx*25:(s_idx+1)*25]
        if not chunk:
            break
        tw, th = 280, 200
        canvas = Image.new("RGB", (tw * 5, th * 5), (18, 20, 26))
        dr = ImageDraw.Draw(canvas)
        for j, (idx_num, fname, nb, title) in enumerate(chunk):
            r, c = divmod(j, 5)
            im = Image.open(out / "previews" / fname).convert("RGB")
            im.thumbnail((tw - 6, th - 24))
            canvas.paste(im, (c * tw + 3, r * th + 20))
            dr.rectangle([c * tw + 2, r * th + 2, (c + 1) * tw - 2, r * th + 19], fill=(15, 23, 42))
            dr.text((c * tw + 6, r * th + 4), f"W#{idx_num:02d} ({nb}b) {title[:24]}", fill=(110, 255, 175))
        canvas.save(out / f"labeled_sheet_{s_idx}.jpg", quality=88)
    print("Saved labeled web verification sheets!", flush=True)


def evaluate_onnx(onnx_path: Path, conf_thr: float = 0.30):
    from base_seg_worker import BaseSegDetector

    det = BaseSegDetector(str(onnx_path), device="cpu")
    eval_dir = BASE_DIR / "eval_overlays"
    if eval_dir.exists():
        shutil.rmtree(eval_dir)
    (eval_dir / "images").mkdir(parents=True, exist_ok=True)

    # Evaluate across 3 strict holdout groups:
    #   1) Real Hardware Holdout (diag_squished_live.jpg + frame_5 + frame_8)
    #   2) Blender Holdout Val (sample 16 holdout scenes incl. proj-aug)
    #   3) Real Web Warhammer/OPR Holdout (val split)
    eval_coco = {
        "info": {"description": "TT-Beamer Base-Only ONNX Model Predictions on Holdout & Real Hardware", "version": "1.0"},
        "categories": [{"id": 1, "name": "miniature-base", "supercategory": "tabletop"}],
        "images": [],
        "annotations": [],
    }
    ann_id = 1
    img_id = 1

    def eval_group(group_name, items):
        nonlocal img_id, ann_id
        tp = fp = fn = 0
        center_errs_px = []
        rad_rel_errs = []
        times_ms = []
        for fname, im_path, gt_boxes, gt_polys, note in items:
            img = cv2.imread(str(im_path))
            if img is None:
                continue
            h, w = img.shape[:2]
            preds, ms = det.detect(img, conf_thr=conf_thr, iou_thr=0.45)
            times_ms.append(ms)

            # Match preds to GT by IoU >= 0.45
            matched_gt = set()
            matched_pred = set()
            for pi, pr in enumerate(preds):
                best_iou, best_gi = 0.0, -1
                for gi, gb in enumerate(gt_boxes):
                    if gi in matched_gt:
                        continue
                    iou = box_iou_xyxy(pr["bboxPx"], gb)
                    if iou > best_iou:
                        best_iou, best_gi = iou, gi
                if best_iou >= 0.45 and best_gi >= 0:
                    matched_gt.add(best_gi)
                    matched_pred.add(pi)
                    tp += 1
                    gb = gt_boxes[best_gi]
                    gcx, gcy = (gb[0] + gb[2]) * 0.5, (gb[1] + gb[3]) * 0.5
                    pcx, pcy = (pr["bboxPx"][0] + pr["bboxPx"][2]) * 0.5, (pr["bboxPx"][1] + pr["bboxPx"][3]) * 0.5
                    center_errs_px.append(math.hypot(pcx - gcx, pcy - gcy))
                    gr = ((gb[2] - gb[0]) + (gb[3] - gb[1])) * 0.25
                    prad = ((pr["bboxPx"][2] - pr["bboxPx"][0]) + (pr["bboxPx"][3] - pr["bboxPx"][1])) * 0.25
                    rad_rel_errs.append(abs(prad - gr) / max(1.0, gr))
                else:
                    fp += 1
            fn += (len(gt_boxes) - len(matched_gt))

            # Draw crisp side-by-side GT (green) vs ONNX Predicted (cyan) overlay!
            vis = img.copy()
            for poly in gt_polys:
                pts = np.array(poly, dtype=np.int32).reshape((-1, 1, 2))
                cv2.polylines(vis, [pts], True, (80, 235, 110), 2, cv2.LINE_AA)
            for pr in preds:
                pts = np.array(pr["polyPx"], dtype=np.int32).reshape((-1, 1, 2))
                cv2.polylines(vis, [pts], True, (255, 220, 40), 2, cv2.LINE_AA)
                x1, y1, x2, y2 = pr["bboxPx"]
                cv2.circle(vis, (int((x1+x2)/2), int((y1+y2)/2)), 3, (255, 220, 40), -1)
                cv2.putText(vis, f"{pr['conf']:.2f}", (int(x1), max(14, int(y1) - 4)), cv2.FONT_HERSHEY_SIMPLEX, 0.45, (255, 235, 90), 1, cv2.LINE_AA)
            out_name = f"eval_{group_name}_{fname}"
            cv2.imwrite(str(eval_dir / "images" / out_name), vis, [cv2.IMWRITE_JPEG_QUALITY, 90])

            eval_coco["images"].append({
                "id": img_id,
                "file_name": out_name,
                "width": w,
                "height": h,
                "board": f"eval-{group_name}",
                "scene_group": group_name,
                "lighting": f"{ms:.1f}ms ({det.provider})",
                "note": f"Grün=GT · Cyan=ONNX ({len(preds)}/{len(gt_boxes)} Bases) · {note}",
            })
            for pr in preds:
                x1, y1, x2, y2 = pr["bboxPx"]
                eval_coco["annotations"].append({
                    "id": ann_id, "image_id": img_id, "category_id": 1,
                    "bbox": [round(x1, 2), round(y1, 2), round(x2 - x1, 2), round(y2 - y1, 2)],
                    "area": round((x2 - x1) * (y2 - y1) * 0.785, 2),
                    "iscrowd": 0,
                    "segmentation": [[round(v, 2) for pt in pr["polyPx"] for v in pt]],
                    "attributes": {"confidence": pr["conf"]},
                })
                ann_id += 1
            img_id += 1

        prec = tp / max(1, tp + fp)
        rec = tp / max(1, tp + fn)
        mean_c = sum(center_errs_px) / max(1, len(center_errs_px))
        mean_r = (sum(rad_rel_errs) / max(1, len(rad_rel_errs))) * 100.0
        mean_ms = sum(times_ms) / max(1, len(times_ms))
        print(f"  [{group_name:14s}] P={prec:.3f} R={rec:.3f} (TP={tp} FP={fp} FN={fn}) | centerErr={mean_c:.2f}px | radErr={mean_r:.1f}% | {mean_ms:.1f}ms/img", flush=True)
        return {"precision": round(prec, 4), "recall": round(rec, 4), "tp": tp, "fp": fp, "fn": fn,
                "meanCenterErrPx": round(mean_c, 2), "meanRadErrPct": round(mean_r, 2), "meanMs": round(mean_ms, 2)}

    def load_coco_group(coco_path: Path, img_root: Path, filter_fn, limit=25):
        c = json.loads(coco_path.read_text())
        by_img = {}
        for a in c["annotations"]:
            by_img.setdefault(a["image_id"], []).append(a)
        rows = []
        for idx, im_m in enumerate(c["images"]):
            if not filter_fn(idx, im_m):
                continue
            anns = by_img.get(im_m["id"], [])
            gboxes = [[a["bbox"][0], a["bbox"][1], a["bbox"][0] + a["bbox"][2], a["bbox"][1] + a["bbox"][3]] for a in anns]
            gpolys = [[(a["segmentation"][0][k], a["segmentation"][0][k+1]) for k in range(0, len(a["segmentation"][0]), 2)] for a in anns if a.get("segmentation")]
            rows.append((im_m["file_name"], img_root / im_m["file_name"], gboxes, gpolys, im_m.get("note", "")))
            if len(rows) >= limit:
                break
        return rows

    print("\n=== BASE-ONLY ONNX MODEL BENCHMARK (Production onnxruntime worker) ===")
    summary = {}
    summary["real_hw_holdout"] = eval_group(
        "real-hw",
        load_coco_group(BASE_DIR / "real_hardware/annotations.coco.json", BASE_DIR / "real_hardware/images",
                        lambda i, m: m.get("split") == "val", limit=10),
    )
    summary["blender_holdout"] = eval_group(
        "blender-val",
        load_coco_group(BASE_DIR / "blender_raw/annotations.coco.json", BASE_DIR / "blender_raw/images",
                        lambda i, m: (i % 8 == 7), limit=24),
    )
    if (BASE_DIR / "blender_proj_aug/annotations.coco.json").is_file():
        summary["blender_proj_val"] = eval_group(
            "blender-proj",
            load_coco_group(BASE_DIR / "blender_proj_aug/annotations.coco.json", BASE_DIR / "blender_proj_aug/images",
                            lambda i, m: (int(m["file_name"].split("_")[-1].split(".")[0]) % 8 == 7), limit=16),
        )
    if (BASE_DIR / "web_verified/annotations.coco.json").is_file():
        summary["web_real_val"] = eval_group(
            "web-val",
            load_coco_group(BASE_DIR / "web_verified/annotations.coco.json", BASE_DIR / "web_verified/images",
                            lambda i, m: (i % 5 == 4), limit=20),
        )
    hn_dir = BASE_DIR / "hard_negatives" / "images"
    if hn_dir.is_dir():
        hn_files = sorted(hn_dir.glob("*.jpg"))
        hn_val = [(p.name, p, [], [], "Hard Negative: Projected overlays only, 0 bases") for i, p in enumerate(hn_files) if (i % 6 == 5)]
        if hn_val:
            summary["hard_neg_val"] = eval_group("hard-neg", hn_val)

    (eval_dir / "annotations.coco.json").write_text(json.dumps(eval_coco, indent=2))
    (eval_dir / "metrics.json").write_text(json.dumps(summary, indent=2))
    print(f"Saved {len(eval_coco['images'])} visual evaluation overlays + metrics.json!", flush=True)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("cmd", choices=["stage1", "label-web", "stage2", "eval"])
    p.add_argument("--epochs", type=int, default=20)
    p.add_argument("--imgsz", type=int, default=512)
    p.add_argument("--conf", type=float, default=0.32)
    args = p.parse_args()

    if args.cmd == "stage1":
        yaml_p = build_dataset(BASE_DIR / "yolo_stage1", include_web=False)
        run_train(yaml_p, weights="yolo11n-seg.pt", run_name="stage1_teacher", epochs=args.epochs, imgsz=args.imgsz, lr0=0.004)
    elif args.cmd == "label-web":
        onnx_p = BASE_DIR / "runs/stage1_teacher/weights/best.onnx"
        label_web_photos(onnx_p, conf_thr=args.conf)
    elif args.cmd == "stage2":
        yaml_p = build_dataset(BASE_DIR / "yolo_final", include_web=True)
        teacher_pt = BASE_DIR / "runs/stage1_teacher/weights/best.pt"
        _, onnx_p = run_train(yaml_p, weights=str(teacher_pt), run_name="stage2_student", epochs=args.epochs, imgsz=args.imgsz, lr0=0.002)
        prod_onnx = REPO / ".vision/miniature-base-seg.onnx"
        shutil.copy2(onnx_p, prod_onnx)
        print(f"Installed production Base-Only ONNX model at {prod_onnx} ({prod_onnx.stat().st_size / 1e6:.2f} MB)!", flush=True)
    elif args.cmd == "eval":
        prod_onnx = REPO / ".vision/miniature-base-seg.onnx"
        evaluate_onnx(prod_onnx, conf_thr=args.conf)


if __name__ == "__main__":
    main()
