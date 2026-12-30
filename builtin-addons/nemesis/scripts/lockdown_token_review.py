"""Verify Lockdown double-sided token states from their local core pixels.

Global transformer context (for example, surrounding blue powered rooms or
warm standby glow) can flip mutually opposite token faces such as
``power-on`` vs ``power-off`` or ``autodestruction-yellow`` vs
``autodestruction-red``. Inspecting only the token's own interior keeps both
decisions local and immune to room lighting.
"""

POWER_PAIR = ("power-on", "power-off")
AUTODESTRUCTION_PAIR = ("autodestruction-yellow", "autodestruction-red")
MIN_TOKEN_SPAN_PX = 14.0


def _class_id_map(class_names):
    if isinstance(class_names, dict):
        return {name: int(index) for index, name in class_names.items() if isinstance(name, str)}
    return {name: index for index, name in enumerate(class_names) if isinstance(name, str)}


def classify_power_token(image, box, np):
    """Return ``'power-on'``, ``'power-off'``, or ``None`` from core pixels only."""
    x0, y0, x1, y1 = (float(v) for v in box)
    width, height = x1 - x0, y1 - y0
    if min(width, height) < MIN_TOKEN_SPAN_PX:
        return None
    left = max(0, int(round(x0 + 0.18 * width)))
    top = max(0, int(round(y0 + 0.18 * height)))
    right = min(image.width, int(round(x1 - 0.18 * width)))
    bottom = min(image.height, int(round(y1 - 0.18 * height)))
    if right - left < 4 or bottom - top < 4:
        return None

    core = np.asarray(image.crop((left, top, right, bottom)), dtype=np.float32)
    if core.ndim != 3 or core.shape[2] < 3 or not core.size:
        return None
    rgb = core[:, :, :3]
    lum = rgb.mean(axis=2)
    bright = rgb[lum >= np.percentile(lum, 70)]
    if not len(bright):
        return None

    red = float(bright[:, 0].mean())
    green = float(bright[:, 1].mean())
    blue = float(bright[:, 2].mean())
    if max(red, green, blue) < 28.0:
        return None

    top_gr = green / max(red, 1.0)
    top_br = blue / max(red, 1.0)
    cool_fraction = float(((rgb[:, :, 1] >= 0.88 * rgb[:, :, 0]) & (lum >= 80.0)).mean())

    # Physical Lockdown tokens: blue/white lightning on power-on has high G/R
    # and bright neutral/cool pixels; red power-off ink strongly suppresses G.
    if (top_gr >= 0.78 and cool_fraction >= 0.025) or (top_gr >= 0.92 and top_br >= 0.95):
        return "power-on"
    if top_gr <= 0.71 and cool_fraction <= 0.015:
        return "power-off"
    return None


def classify_autodestruction_token(image, box, np):
    """Return ``'autodestruction-yellow'``, ``'autodestruction-red'``, or ``None``."""
    x0, y0, x1, y1 = (float(v) for v in box)
    width, height = x1 - x0, y1 - y0
    if min(width, height) < MIN_TOKEN_SPAN_PX:
        return None
    left = max(0, int(np.floor(x0)))
    top = max(0, int(np.floor(y0)))
    right = min(image.width, int(np.ceil(x1)))
    bottom = min(image.height, int(np.ceil(y1)))
    if right - left < 8 or bottom - top < 8:
        return None

    patch = np.asarray(image.crop((left, top, right, bottom)), dtype=np.float32)
    if patch.ndim != 3 or patch.shape[2] < 3 or not patch.size:
        return None
    rgb = patch[:, :, :3]
    cx = (x0 + x1) * 0.5 - left
    cy = (y0 + y1) * 0.5 - top
    radius = min(width, height) * 0.48
    if radius < 4.0:
        return None

    yy, xx = np.mgrid[0:rgb.shape[0], 0:rgb.shape[1]]
    inside = np.hypot(xx - cx, yy - cy) <= 0.82 * radius
    interior = rgb[inside]
    if len(interior) < 12:
        return None

    lum = interior.mean(axis=1)
    bright = interior[lum >= np.percentile(lum, 58)]
    if len(bright) < 6:
        return None

    chroma = bright[:, 0] - np.minimum(bright[:, 1], bright[:, 2])
    colored = bright[chroma >= np.percentile(chroma, 40)]
    if len(colored) < 4:
        return None

    red = float(colored[:, 0].mean())
    green = float(colored[:, 1].mean())
    blue = float(colored[:, 2].mean())
    mean_chroma = red - min(green, blue)
    if red < 40.0 or mean_chroma < 18.0:
        return None

    mean_hue = 60.0 * (green - blue) / max(mean_chroma, 5.0)
    pixel_chroma = np.maximum(colored[:, 0] - np.minimum(colored[:, 1], colored[:, 2]), 5.0)
    median_hue = float(np.median(60.0 * (colored[:, 1] - colored[:, 2]) / pixel_chroma))
    effective_hue = 0.5 * (mean_hue + median_hue)

    if effective_hue <= 22.0:
        return "autodestruction-red"
    if effective_hue >= 24.5:
        return "autodestruction-yellow"
    return None


def _box_iou(a, b):
    ix0 = max(float(a[0]), float(b[0]))
    iy0 = max(float(a[1]), float(b[1]))
    ix1 = min(float(a[2]), float(b[2]))
    iy1 = min(float(a[3]), float(b[3]))
    iw = max(0.0, ix1 - ix0)
    ih = max(0.0, iy1 - iy0)
    inter = iw * ih
    if inter <= 0.0:
        return 0.0
    area_a = max(0.0, float(a[2] - a[0])) * max(0.0, float(a[3] - a[1]))
    area_b = max(0.0, float(b[2] - b[0])) * max(0.0, float(b[3] - b[1]))
    union = area_a + area_b - inter
    return inter / union if union > 0.0 else 0.0


def _deduplicate_pair(detections, labels, pair_set, np, iou_threshold=0.50):
    indices = [i for i, label in enumerate(labels) if label in pair_set]
    if len(indices) < 2:
        return np.ones(len(detections), dtype=bool)
    order = sorted(indices, key=lambda i: -float(detections.confidence[i]))
    keep = np.ones(len(detections), dtype=bool)
    accepted = []
    for idx in order:
        box = detections.xyxy[idx]
        if any(_box_iou(box, detections.xyxy[other]) >= iou_threshold for other in accepted):
            keep[idx] = False
        else:
            accepted.append(idx)
    return keep


def review_lockdown_tokens(image, detections, class_names, np):
    """Verify opposite-face Lockdown tokens using local pixel cues and resolve duplicates."""
    if not len(detections):
        return detections
    class_ids = _class_id_map(class_names)
    check_power = all(name in class_ids for name in POWER_PAIR)
    check_autodestruction = all(name in class_ids for name in AUTODESTRUCTION_PAIR)
    if not check_power and not check_autodestruction:
        return detections

    raw_labels = detections.data.get("class_name")
    if raw_labels is None:
        return detections
    labels = [str(label) for label in raw_labels]
    has_power = check_power and any(label in POWER_PAIR for label in labels)
    has_auto = check_autodestruction and any(label in AUTODESTRUCTION_PAIR for label in labels)
    if not has_power and not has_auto:
        return detections

    updated = detections[:]
    new_labels = np.asarray(labels, dtype="<U80")
    new_class_ids = np.asarray(updated.class_id, dtype=int).copy()

    for i, (label, box) in enumerate(zip(labels, updated.xyxy, strict=True)):
        verified = None
        if has_power and label in POWER_PAIR:
            verified = classify_power_token(image, box, np)
        elif has_auto and label in AUTODESTRUCTION_PAIR:
            verified = classify_autodestruction_token(image, box, np)
        if verified and verified != label:
            new_labels[i] = verified
            new_class_ids[i] = class_ids[verified]

    updated.data["class_name"] = new_labels
    updated.class_id = new_class_ids

    keep = np.ones(len(updated), dtype=bool)
    if has_power:
        keep &= _deduplicate_pair(updated, new_labels, set(POWER_PAIR), np)
    if has_auto:
        keep &= _deduplicate_pair(updated, new_labels, set(AUTODESTRUCTION_PAIR), np)
    return updated if keep.all() else updated[keep]
