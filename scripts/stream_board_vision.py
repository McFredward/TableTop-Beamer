"""Run a local detector on the latest TT-Beamer camera frames."""

import argparse
import hashlib
import io
import json
import re
import sys
import time
from collections import deque
from contextlib import contextmanager, nullcontext
from http.client import HTTPException
from pathlib import Path
from threading import Event, Thread
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from board_marker_shape import marker_features
from board_vision import (
    SMALL_OBJECT_CROP_SIZE, SMALL_PROPOSAL_THRESHOLD, add_tile_option, parse_roi,
    predict_tiled, refine_small_objects, resize_detections,
)


def _load_optional_addon_hook(module_name, attr_name, fallback):
    root = Path(__file__).resolve().parents[1]
    script_dirs = [
        *sorted((root / "extensions").glob("*/scripts")),
        root / "scripts",
    ]
    for sdir in script_dirs:
        if (sdir / f"{module_name}.py").is_file():
            sdir_str = str(sdir)
            if sdir_str not in sys.path:
                sys.path.insert(0, sdir_str)
            try:
                mod = __import__(module_name)
                fn = getattr(mod, attr_name, None)
                if callable(fn):
                    return fn
            except Exception:
                continue
    return fallback


refine_board_context = _load_optional_addon_hook(
    "board_context_review",
    "refine_board_context",
    lambda _detail, _image, detections, _thresh, recent, _reduced, **_kw: (detections, recent),
)
review_lockdown_tokens = _load_optional_addon_hook(
    "lockdown_token_review",
    "review_lockdown_tokens",
    lambda _analysis, detections, _names, _np: detections,
)


def _load_camera_model_presets():
    root = Path(__file__).resolve().parents[1]
    models = []
    candidates = [
        *sorted((root / "extensions").glob("*/camera-models.json")),
        root / "config" / "camera-models.json",
    ]
    for path in candidates:
        if not path.is_file():
            continue
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data.get("models"), list):
                addon_dir = path.parent if path.parent.name != "config" else None
                for model in data["models"]:
                    if isinstance(model, dict) and addon_dir is not None:
                        model = {**model, "_addonDir": str(addon_dir)}
                        if isinstance(model.get("checkpoints"), list):
                            model["checkpoints"] = [
                                ({**cp, "_addonDir": str(addon_dir)} if isinstance(cp, dict) else cp)
                                for cp in model["checkpoints"]
                            ]
                    models.append(model)
        except Exception:
            continue
    return {"models": models}


def _resolve_adapter_path(preset, rel_path):
    root = Path(__file__).resolve().parents[1]
    addon_dir = preset.get("_addonDir") if isinstance(preset, dict) else None
    if addon_dir:
        candidate = Path(addon_dir) / rel_path
        if candidate.is_file():
            return candidate
    return root / "config" / rel_path


def identify_checkpoint(checkpoint, model_id=None):
    with checkpoint.open("rb") as source:
        digest = hashlib.file_digest(source, "sha256").hexdigest()
    presets = _load_camera_model_presets()
    preset = next(({**entry, **variant} for entry in presets["models"]
                   for variant in entry.get("checkpoints", [entry]) if variant["checkpointSha256"] == digest), {})
    stable_id = model_id or preset.get("id", "checkpoint-" + digest[:20])
    identity = {"modelId": stable_id, "modelName": preset.get("name") if stable_id == preset.get("id")
                else model_id or checkpoint.stem[:120]}
    return identity, preset


def mask_contours(masks, index, box, np):
    from PIL import Image
    from supervision import mask_to_polygons

    if hasattr(masks, "crop"):
        offset_x, offset_y = masks.offsets[index]
        mask = masks.crop(index)
    else:
        offset_x = offset_y = 0
        mask = masks[index]
    x0, y0, x1, y1 = box
    left, top = max(int(x0), offset_x), max(int(y0), offset_y)
    right = min(int(np.ceil(x1)), offset_x + mask.shape[1])
    bottom = min(int(np.ceil(y1)), offset_y + mask.shape[0])
    if right <= left or bottom <= top:
        return []
    crop = Image.fromarray(mask[top - offset_y:bottom - offset_y, left - offset_x:right - offset_x])
    crop.thumbnail((128, 128), Image.Resampling.NEAREST)
    polygons = mask_to_polygons(np.asarray(crop, dtype=bool))

    def area(points):
        x, y = points.T
        return abs(np.dot(x, np.roll(y, 1)) - np.dot(y, np.roll(x, 1)))

    scale = [(right - left) / crop.width, (bottom - top) / crop.height]
    result = []
    for polygon in sorted(polygons, key=area, reverse=True)[:2]:
        samples = np.linspace(0, len(polygon), min(len(polygon), 24), endpoint=False, dtype=int)
        result.append(polygon[samples] * scale + [left, top])
    return result


def board_objects(frame_id, classes, detections, size, original_size, roi, np, *, include_contours=False):
    width, height = size
    original_width, original_height = original_size
    x, y, roi_width, roi_height = roi or (0, 0, original_width, original_height)
    sx, sy = roi_width / width / original_width, roi_height / height / original_height
    left, top = x / original_width, y / original_height
    objects = []
    corrections = detections.data.get("reclassified_box")
    replaced_labels = detections.data.get("reclassified_kind")
    verified_markers = detections.data.get("marker_verified")
    for i, (label, score, box) in enumerate(zip(detections.data.get("class_name", []), detections.confidence,
                                                 detections.xyxy, strict=True)):
        if label not in classes:
            continue
        x0, y0, x1, y1 = (float(v) for v in box)
        x0, y0, x1, y1 = max(0, x0), max(0, y0), min(width, x1), min(height, y1)
        if x1 <= x0 or y1 <= y0:
            continue
        cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
        if label in {"alien", "character"}:
            cy = y0 + 0.92 * (y1 - y0)
            if detections.mask is not None:
                if hasattr(detections.mask, "crop"):
                    dx, dy = detections.mask.offsets[i]
                    ys, xs = np.nonzero(detections.mask.crop(i))
                    ys, xs = ys + dy, xs + dx
                else:
                    ys, xs = np.nonzero(detections.mask[i])
                base = ys >= cy
                if base.any():
                    cx = min(x1, max(x0, float(np.median(xs[base]))))
                    cy = min(y1, float(np.median(ys[base])))
        item = {
            "kind": label, "confidence": float(score),
            "box": [left + x0 * sx, top + y0 * sy, (x1 - x0) * sx, (y1 - y0) * sy],
            "anchor": [left + cx * sx, top + cy * sy],
        }
        if verified_markers is not None and verified_markers[i] and label == "fire":
            item["markerVerified"] = True
        if include_contours and detections.mask is not None and len(objects) < 256:
            contours = mask_contours(detections.mask, i, (x0, y0, x1, y1), np)
            if contours:
                item["contours"] = [np.round(np.clip(polygon * [sx, sy] + [left, top], 0, 1), 5).tolist()
                                    for polygon in contours]
        if corrections is not None and replaced_labels[i] in classes and np.isfinite(corrections[i]).all():
            a, b, c, d = corrections[i].tolist()
            a, b, c, d = max(0, a), max(0, b), min(width, c), min(height, d)
            if c > a and d > b:
                item["reclassifiedFrom"] = {"kind": str(replaced_labels[i]),
                                            "box": [left + a * sx, top + b * sy, (c - a) * sx, (d - b) * sy]}
        objects.append(item)
    return {
        "frameId": frame_id, "classes": sorted(classes),
        "objects": sorted(objects, key=lambda item: -item["confidence"])[:256],
        "coverage": [left, top, roi_width / original_width, roi_height / original_height],
    }


def annotate(image, detections, annotators, np):
    from PIL import Image

    mask, box, label = annotators
    scene = np.array(image)[:, :, ::-1].copy()
    if detections.mask is not None and len(detections):
        scene = mask.annotate(scene, detections)
    if len(detections):
        labels = [
            f"{name or f'class {class_id}'} {confidence:.0%}"
            for name, class_id, confidence in zip(
                detections.data["class_name"], detections.class_id, detections.confidence, strict=True
            )
        ]
        scene = box.annotate(scene, detections)
        scene = label.annotate(scene, detections, labels=labels)
    jpeg = io.BytesIO()
    Image.fromarray(scene[:, :, ::-1]).save(jpeg, format="JPEG", quality=88)
    return jpeg.getvalue()


def get_frame(url, last_frame, *, inference=True):
    query = {"purpose": "inference"} if inference else {}
    if last_frame:
        query["after"] = last_frame
    try:
        with urlopen(url + "/api/camera/latest.jpg?" + urlencode(query), timeout=2) as response:
            if response.status == 204:
                return None
            return response.headers["X-Camera-Frame-Id"], response.read()
    except HTTPError as error:
        if error.code == 503:
            return None
        raise


def get_projection_objects(url, frame_id):
    """Fetch camera corners of tracked movable projection objects for this frame."""
    try:
        with urlopen(url + "/api/camera/projection-objects?" + urlencode({"frameId": frame_id}), timeout=0.4) as response:
            if response.status != 200:
                return None
            payload = json.loads(response.read().decode("utf-8"))
            return payload if isinstance(payload, list) else None
    except (OSError, HTTPException, ValueError):
        return None


def expand_roi_for_objects(roi, objects, image_size):
    """Expand a configured ROI so tracked movable objects outside it remain visible."""
    if not roi or not objects:
        return roi
    img_w, img_h = image_size
    x, y, width, height = roi
    orig_left, orig_top, orig_right, orig_bottom = x, y, x + width, y + height
    left, top, right, bottom = orig_left, orig_top, orig_right, orig_bottom
    for item in objects:
        corners = item.get("corners") if isinstance(item, dict) else None
        if not isinstance(corners, list) or len(corners) < 3:
            continue
        xs = []
        ys = []
        for point in corners:
            if (isinstance(point, (list, tuple)) and len(point) == 2
                    and isinstance(point[0], (int, float)) and isinstance(point[1], (int, float))):
                xs.append(float(point[0]) * img_w)
                ys.append(float(point[1]) * img_h)
        if len(xs) < 3:
            continue
        ox0, ox1 = min(xs), max(xs)
        oy0, oy1 = min(ys), max(ys)
        margin = max(24, int(round(0.20 * max(ox1 - ox0, oy1 - oy0))))
        left = min(left, max(0, int(ox0) - margin))
        top = min(top, max(0, int(oy0) - margin))
        right = max(right, min(img_w, int(ox1 + 0.999) + margin))
        bottom = max(bottom, min(img_h, int(oy1 + 0.999) + margin))
    if left < orig_left:
        left = (left // 32) * 32
    if top < orig_top:
        top = (top // 32) * 32
    if right > orig_right:
        right = min(img_w, ((right + 31) // 32) * 32)
    if bottom > orig_bottom:
        bottom = min(img_h, ((bottom + 31) // 32) * 32)
    return left, top, right - left, bottom - top


def collect_projection_samples(url, samples):
    last_id = None
    while True:
        try:
            frame = get_frame(url, last_id, inference=False)
            if frame:
                last_id = frame[0]
                samples.append(frame)
        except (OSError, HTTPException):
            pass
        time.sleep(0.25)


def reduce_projection(image, frame_id, samples, original_size, roi, np):
    """Reduce changing projector highlights using a short history with no inference wait."""
    from PIL import Image

    timestamp, generation, _ = map(int, frame_id.split("-"))
    prior = [jpeg for identity, jpeg in samples if (parts := list(map(int, identity.split("-"))))[1] == generation
             and 0 < timestamp - parts[0] <= 3700]
    if len(prior) < 2:
        return None
    minimum = np.array(image)
    for jpeg in prior:
        try:
            with Image.open(io.BytesIO(jpeg)) as source:
                if source.size != original_size:
                    continue
                if roi:
                    x, y, width, height = roi
                    source = source.crop((x, y, x + width, y + height))
                np.minimum(minimum, np.asarray(source.convert("RGB")), out=minimum)
        except OSError:
            continue
    return Image.fromarray(minimum)


class WorkerFailure(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class DetailDetector:
    """Apply learned corrections and extra class logits to the board detector."""

    def __init__(self, model, adapter, torch):
        head = model.model.model.class_embed
        base_classes = list(model.class_names)
        extra_classes = adapter.get("additionalClasses", {})
        larva_review = adapter.get("larvaReview")
        negative_review = adapter.get("negativeReview")
        self.classes = [*base_classes, *extra_classes]
        prediction_classes = [*self.classes, "larva"] if larva_review else self.classes
        if (extra_classes or larva_review) and (len(base_classes) > head.out_features or
                                               len(set(prediction_classes)) != len(prediction_classes)):
            raise ValueError("The detail adapter cannot map its extra classes to the checkpoint head")
        self.variant = "legacy"
        context = adapter.get("contextReview", {})
        self.has_context_review = bool(context)
        self.has_overview_review = bool(adapter.get("overviewReview") or extra_classes)
        self.marker_shape = adapter.get("markerShape")
        self.marker_shape_near_fire = adapter.get("markerShapeNearFire", self.marker_shape)
        self.projected_marker_shape = adapter.get("projectedMarkerShape")
        self.escape_pod_shape = adapter.get("escapePodShape")
        marker_review = {**context, **adapter.get("markerReview", {})}
        if not self.has_overview_review and "malfunction" in adapter["classes"] and "markerReview" not in adapter:
            marker_review["malfunction"] = adapter["classes"]["malfunction"]
        variants = {
            "legacy": adapter["classes"],
            "player": {**adapter["classes"], **adapter.get("playerReview", {})},
            "context": context,
            "figure": {**context, **adapter.get("figureReview", {})},
            "marker": marker_review,
            "flame": {**context, **adapter.get("flameReview", {})},
            "overview": adapter.get("overviewReview", {}),
        }
        if extra_classes:
            head.register_buffer("detail_extra_weights", head.weight.new_tensor([row["weights"] for row in extra_classes.values()]),
                                 persistent=False)
            head.register_buffer("detail_extra_bias", head.bias.new_tensor([row["bias"] for row in extra_classes.values()]),
                                 persistent=False)
        if larva_review:
            for variant, row in larva_review.items():
                head.register_buffer(f"detail_larva_weights_{variant}", head.weight.new_tensor([row["weights"]]),
                                     persistent=False)
                head.register_buffer(f"detail_larva_bias_{variant}", head.bias.new_tensor([row["bias"]]),
                                     persistent=False)
        if negative_review:
            head.register_buffer("detail_negative_weights", head.weight.new_tensor([negative_review["weights"]]),
                                 persistent=False)
            head.register_buffer("detail_negative_bias", head.bias.new_tensor([negative_review["bias"]]),
                                 persistent=False)
        proposal_rules = {}
        for name, rows in variants.items():
            weights = torch.zeros_like(head.weight)
            bias = torch.zeros_like(head.bias)
            preserve = torch.full_like(head.bias, 1)
            agreement = torch.zeros_like(head.bias)
            limit = torch.full_like(head.bias, 1)
            suppress = torch.zeros_like(head.bias, dtype=torch.bool)
            proposal_rules[name] = []
            for label, row in rows.items():
                class_index = base_classes.index(label)
                weights[class_index] = torch.as_tensor(row["weights"], device=weights.device, dtype=weights.dtype)
                bias[class_index] = row["bias"]
                preserve[class_index] = row.get("preserveConfidence", 1)
                agreement[class_index] = row.get("preserveAgreement", 0)
                limit[class_index] = row.get("maxConfidence", 1)
                suppress[class_index] = row.get("suppressOnly", False)
                if support := row.get("proposalSupport"):
                    sources = [base_classes.index(source) for source in support["classes"]]
                    proposal_rules[name].append((class_index, sources, support["minConfidence"], support.get("strongConfidence", 1)))
            for key, value in (("weights", weights), ("bias", bias), ("preserve", preserve), ("agreement", agreement.logit()),
                               ("limit", limit.logit()), ("suppress", suppress)):
                head.register_buffer(f"detail_{key}_{name}", value, persistent=False)

        # Small-piece crops and player reviews share one inference model.
        def correct(layer, args, output):
            weights, bias, preserve, agreement, limit, suppress = (
                getattr(layer, f"detail_{key}_{self.variant}")
                for key in ("weights", "bias", "preserve", "agreement", "limit", "suppress")
            )
            learned = torch.nn.functional.linear(args[0], weights, bias)
            corrected = output + learned
            adjusted = torch.minimum(corrected, limit)
            adjusted = torch.where(suppress, torch.minimum(adjusted, output), adjusted)
            adjusted = torch.where((output.sigmoid() >= preserve) & (corrected >= agreement),
                                   torch.maximum(output, adjusted), adjusted)
            for class_index, sources, minimum, strong in proposal_rules[self.variant]:
                detected = adjusted[..., class_index]
                supported = (output[..., sources].amax(dim=-1).sigmoid() >= minimum) | (detected.sigmoid() >= strong)
                adjusted[..., class_index] = torch.where(supported, detected, torch.minimum(detected, output[..., class_index]))
            scores = [adjusted[..., :len(base_classes)] if extra_classes or larva_review else adjusted]
            if extra_classes:
                scores.append(torch.nn.functional.linear(args[0], layer.detail_extra_weights, layer.detail_extra_bias))
            if larva_review:
                variant = "overview" if self.variant == "overview" else "detail"
                scores.append(torch.nn.functional.linear(args[0], getattr(layer, f"detail_larva_weights_{variant}"),
                                                         getattr(layer, f"detail_larva_bias_{variant}")))
            result = torch.cat(scores, dim=-1) if len(scores) > 1 else scores[0]
            if negative_review:
                negative = torch.nn.functional.linear(args[0], layer.detail_negative_weights, layer.detail_negative_bias)
                result = result.masked_fill(negative.sigmoid() >= negative_review["minConfidence"], -torch.inf)
            return result

        hook = head.register_forward_hook(correct)
        try:
            if extra_classes or larva_review:
                model.model.class_names = prediction_classes
            self.predictor = model.inference(compile=False)
        finally:
            if extra_classes or larva_review:
                model.model.class_names = base_classes
            hook.remove()

    def predict(self, *args, **options):
        return self.predictor.predict(*args, antialias=True, **options)

    def predict_player(self, *args, **options):
        with self.using_variant("player"):
            return self.predict(*args, **options)

    def predict_context(self, *args, purpose, **options):
        variant = {"marker": "marker", "general": "marker", "flame": "flame", "figure": "figure"}.get(purpose, "context")
        with self.using_variant(variant):
            return self.predict(*args, **options)

    def rank_markers(self, gray, boxes, np):
        return self._rank_marker_shape(self.marker_shape, gray, boxes, np)

    def rank_markers_near_fire(self, gray, boxes, np):
        return self._rank_marker_shape(self.marker_shape_near_fire, gray, boxes, np)

    def rank_projected_markers(self, gray, boxes, np):
        return self._rank_marker_shape(self.projected_marker_shape, gray, boxes, np)

    def match_escape_pods(self, gray, boxes, np):
        scores = self._rank_marker_shape(self.escape_pod_shape, gray, boxes, np)
        return scores >= self.escape_pod_shape["minConfidence"] if scores is not None else None

    @staticmethod
    def _rank_marker_shape(row, gray, boxes, np):
        if not row or not len(boxes):
            return None
        features = marker_features(gray, boxes, np)
        logits = features @ np.asarray(row["weights"]) + row["bias"]
        return 1 / (1 + np.exp(-logits))

    @contextmanager
    def using_variant(self, variant):
        previous = self.variant
        self.variant = variant
        try:
            yield
        finally:
            self.variant = previous


class ModelProgress:
    def __init__(self, url, model_id):
        self.url = url + "/api/camera/model-status"
        self.model_id = model_id
        self.current = {"phase": "starting"}
        self.changed = Event()
        self.closed = Event()
        self.worker = None
        if model_id:
            self.worker = Thread(target=self.heartbeat, daemon=True)
            self.worker.start()

    def show(self, phase):
        if self.current["phase"] != phase:
            self.current = {"phase": phase}
            self.changed.set()

    def publish(self, status):
        request = Request(self.url, data=json.dumps({"modelId": self.model_id, **status}).encode(),
                          headers={"Content-Type": "application/json"})
        try:
            with urlopen(request, timeout=1):
                pass
        except (OSError, HTTPException):
            # Progress is optional when reconnecting or talking to an older TT-Beamer.
            pass

    def heartbeat(self):
        while not self.closed.is_set():
            self.changed.clear()
            self.publish(self.current)
            self.changed.wait(3)

    def finish(self, phase, error=None):
        if self.worker:
            self.closed.set()
            self.changed.set()
            self.worker.join()
            self.publish({"phase": phase, **({"error": error} if error else {})})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=4173, help="Local TT-Beamer port")
    parser.add_argument("--model", choices=("seg-2xlarge", "seg-large", "seg-nano", "large"),
                        help="RF-DETR variant. Uses the registered checkpoint variant or seg-2xlarge by default.")
    parser.add_argument("--checkpoint", type=Path, help="Trusted local checkpoint for the selected model")
    parser.add_argument("--game", action="store_true", help="Publish checkpoint classes to Game observation")
    parser.add_argument("--objects-only", action="store_true", help="Skip the separately rendered JPEG preview in game mode")
    parser.add_argument("--model-id", help="Stable name used by animation bindings. Defaults to the registered ID or a checkpoint hash.")
    parser.add_argument("--device", choices=("auto", "cuda", "migraphx", "directml", "coreml", "cpu"), default="auto")
    parser.add_argument("--threshold", type=float, default=0.45)
    parser.add_argument("--max-fps", type=float, default=3)
    parser.add_argument("--roi", type=parse_roi, help="Optional crop x,y,width,height in raw camera pixels")
    add_tile_option(parser)
    args = parser.parse_args()
    if not 0 <= args.threshold <= 1 or not 0 < args.max_fps <= 5 or not 0 < args.port <= 65535:
        parser.error("Use a threshold from 0 to 1, an FPS limit above 0 and at most 5, and a valid port")
    if args.objects_only and not args.game:
        parser.error("--objects-only requires --game")
    if args.model_id and not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}", args.model_id):
        parser.error("Model ID must use up to 80 letters, numbers, periods, underscores or hyphens")
    url = f"http://127.0.0.1:{args.port}"
    progress = ModelProgress(url, args.model_id if args.game else None)
    try:
        if args.game and not args.checkpoint:
            raise WorkerFailure("checkpoint", "--game needs a checkpoint trained on the board-game classes")
        if args.checkpoint and not args.checkpoint.is_file():
            raise WorkerFailure("checkpoint", f"Checkpoint not found: {args.checkpoint}")
        try:
            model_identity, preset = identify_checkpoint(args.checkpoint, args.model_id) if args.checkpoint else ({}, {})
        except OSError as error:
            raise WorkerFailure("checkpoint", str(error)) from error
        if args.game and not progress.model_id:
            progress = ModelProgress(url, model_identity["modelId"])
        if not args.game:
            model_identity = {}
        run_detector(args, url, model_identity, preset, progress)
    except WorkerFailure as error:
        progress.finish("error", error.code)
        parser.error(str(error))
    except KeyboardInterrupt:
        progress.finish("stopped")
    except Exception:
        progress.finish("error", "worker")
        raise


def run_detector(args, url, model_identity, preset, progress):
    use_onnx = preset.get("backend") == "onnx"
    if args.checkpoint and args.checkpoint.suffix.lower() == ".onnx" and not use_onnx:
        raise WorkerFailure("checkpoint", "Unrecognized ONNX checkpoint. Install the registered camera model bundle.")
    if use_onnx and args.model:
        raise WorkerFailure("checkpoint", "A registered ONNX checkpoint already selects its detector")
    model_name = args.model or preset.get("variant") or "seg-2xlarge"
    if args.tile_size is None:
        args.tile_size = preset.get("tileSize")
    small_objects = preset.get("smallObjectClasses", []) if model_name == "large" else []
    try:
        import numpy as np
        from PIL import Image
        import supervision as sv
    except ImportError as error:
        raise WorkerFailure("dependencies", "Install Pillow and Supervision as described in docs/UTILITIES.md") from error

    detail = None
    marker_appearance = None
    piece_review = None
    progress.show("loading")
    if use_onnx:
        try:
            from onnx_board_detector import OnnxBoardDetector, OnnxDeviceUnavailable
        except ImportError as error:
            raise WorkerFailure("dependencies", "Install ONNX Runtime as described in docs/UTILITIES.md") from error
        print(f"Loading EdgeCrafter {model_name} on {args.device}…", flush=True)
        try:
            overview_predictor = OnnxBoardDetector(args.checkpoint, preset["classes"], preset["inputSize"], args.device)
        except OnnxDeviceUnavailable as error:
            raise WorkerFailure("device", str(error)) from error
        except ValueError as error:
            raise WorkerFailure("checkpoint", str(error)) from error
        device = overview_predictor.device
        names = overview_predictor.class_names
        if review_rules := preset.get("pieceReview"):
            from board_piece_review import BoardPieceReview
            path = _resolve_adapter_path(preset, review_rules["fileName"])
            piece_review = BoardPieceReview(path, review_rules, names)
        progress.show("preparing")
    else:
        if args.device not in {"auto", "cpu", "cuda"}:
            raise WorkerFailure("device", "RF-DETR supports CPU and CUDA inference")
        try:
            import torch
            from rfdetr import RFDETRLarge, RFDETRSeg2XLarge, RFDETRSegLarge, RFDETRSegNano
        except ImportError as error:
            raise WorkerFailure("dependencies", "Install PyTorch and RF-DETR as described in docs/UTILITIES.md") from error

        has_cuda = torch.cuda.is_available()
        if args.device == "cuda" and not has_cuda:
            raise WorkerFailure("device", "CUDA requested but unavailable in this PyTorch environment")
        device = ("cuda" if has_cuda else "cpu") if args.device == "auto" else args.device
        model_type = {
            "seg-2xlarge": RFDETRSeg2XLarge, "seg-large": RFDETRSegLarge,
            "seg-nano": RFDETRSegNano, "large": RFDETRLarge,
        }[model_name]
        weights = {"pretrain_weights": str(args.checkpoint.resolve())} if args.checkpoint else {}
        print(f"Loading RF-DETR {model_name} on {device}…", flush=True)
        model = model_type(device=device, **weights)
        progress.show("preparing")
        if small_objects and preset.get("detailAdapter"):
            adapter_path = _resolve_adapter_path(preset, preset["detailAdapter"])
            detail = DetailDetector(model, json.loads(adapter_path.read_text(encoding="utf-8")), torch)
        if detail and preset.get("markerAppearance"):
            from marker_appearance import MarkerAppearance, review_fire_markers
            marker_path = _resolve_adapter_path(preset, preset["markerAppearance"])
            marker_appearance = MarkerAppearance.load(marker_path, device)
        overview_predictor = detail if detail and detail.has_overview_review else model.inference(compile=False)
        names = detail.classes if detail else model.class_names
        del model
    context_review = detail is not None and detail.has_context_review
    classes = {name for name in (names.values() if hasattr(names, "values") else names)
               if isinstance(name, str) and name and name == name.strip() and len(name) <= 80}
    if args.game:
        if not classes:
            raise WorkerFailure("checkpoint", "The checkpoint does not define any usable classes")
        if len(classes) > 128:
            raise WorkerFailure("checkpoint", "Game observation supports up to 128 published classes per detector")
        print(f"Publishing detector {model_identity['modelId']}", flush=True)
    annotations = (
        sv.MaskAnnotator(opacity=0.42),
        sv.BoxAnnotator(thickness=2),
        sv.LabelAnnotator(text_scale=0.7, text_padding=5, smart_position=True),
    )
    print(f"Reading camera frames from {url}", flush=True)
    progress.show("waiting-camera")
    projection_samples = deque(maxlen=5)
    if small_objects:
        Thread(target=collect_projection_samples, args=(url, projection_samples), daemon=True).start()
    last_frame = None
    refinement_key = None
    recent_small_objects = []
    review_number = 0
    shown_connection_error = False
    published = False
    cached_projection_objects = None
    logged_expanded_roi = None
    detection_threshold = min(args.threshold, 0.25) if args.game else args.threshold
    refinement_budget = 5.2 if "malfunction" in small_objects else 4.4
    overview_limit = 1600 if not args.tile_size else None
    if args.tile_size and use_onnx and device == "cpu":
        # Full-resolution 4K tiling can outlast the camera frame's freshness
        # window on a CPU. Publish boxes in original frame coordinates as usual.
        overview_limit = 1920
    while True:
        started = time.monotonic()
        try:
            capture = get_frame(url, last_frame)
            if not capture:
                if not published and not last_frame:
                    progress.show("waiting-camera")
                time.sleep(0.2)
                continue
            last_frame, jpeg = capture
            try:
                with Image.open(io.BytesIO(jpeg)) as source:
                    image = source.convert("RGB")
            except OSError:
                continue
            original_size = image.size
            active_roi = args.roi
            if active_roi:
                x, y, width, height = active_roi
                if x + width > image.width or y + height > image.height:
                    raise WorkerFailure("frame-size", "The ROI must fit inside the live camera image")
                generation = last_frame.split("-")[1] if "-" in last_frame else ""
                now_mono = time.monotonic()
                tracked_objects = get_projection_objects(url, last_frame)
                if tracked_objects:
                    cached_projection_objects = (generation, now_mono, tracked_objects)
                elif (cached_projection_objects and cached_projection_objects[0] == generation
                      and now_mono - cached_projection_objects[1] <= 20.0):
                    tracked_objects = cached_projection_objects[2]
                else:
                    cached_projection_objects = None
                if tracked_objects:
                    active_roi = expand_roi_for_objects(active_roi, tracked_objects, original_size)
                    if active_roi != args.roi and (
                        logged_expanded_roi is None
                        or max(abs(a - b) for a, b in zip(active_roi, logged_expanded_roi)) >= 64
                    ):
                        logged_expanded_roi = active_roi
                        print(f"[vision] Expanded ROI {args.roi} -> {active_roi} to include tracked objects.", flush=True)
                x, y, width, height = active_roi
                image = image.crop((x, y, x + width, y + height))
            refine = small_objects and (args.tile_size or max(image.size)) > SMALL_OBJECT_CROP_SIZE
            previous_frames = projection_samples.copy() if refine else ()
            analysis = image
            if overview_limit and max(image.size) > overview_limit:
                analysis = image.copy() if refine else image
                analysis.thumbnail((overview_limit, overview_limit), Image.Resampling.LANCZOS)
            threshold = min(detection_threshold, SMALL_PROPOSAL_THRESHOLD) if refine else detection_threshold

            if not published:
                progress.show("inference")
            inference_start = time.monotonic()
            with detail.using_variant("overview") if overview_predictor is detail else nullcontext():
                if args.tile_size:
                    # The close review recovers small pieces. A slightly smaller
                    # overview overlap avoids nearly identical tiles at the ROI edge.
                    detections = predict_tiled(overview_predictor, analysis, threshold, args.tile_size,
                                               overlap_fraction=0.20 if context_review else 0.25)
                else:
                    detections = overview_predictor.predict(analysis, threshold=threshold, include_source_image=False)
            if refine:
                detections = resize_detections(detections, analysis.size, image.size)
                current_key = (last_frame.split("-")[1], image.size)
                if current_key != refinement_key:
                    refinement_key, recent_small_objects = current_key, []
                    review_number = 0
                reduced = reduce_projection(image, last_frame, previous_frames, original_size, active_roi, np)
                if context_review:
                    proposals = detections
                    detections, recent_small_objects = refine_board_context(
                        detail, image, detections, detection_threshold, recent_small_objects, reduced,
                        deadline=started + refinement_budget, survey=review_number % 4 == 3,
                    )
                    if marker_appearance:
                        detections = review_fire_markers(marker_appearance, image, proposals, detections,
                                                         detail.classes.index("fire"), sv, np)
                    review_number += 1
                else:
                    detections, recent_small_objects = refine_small_objects(
                        detail or overview_predictor, image, detections, small_objects, detection_threshold, recent_small_objects, reduced,
                        review_malfunctions=detail is not None, deadline=started + refinement_budget,
                    )
                analysis = image
            if piece_review:
                detections = piece_review.apply(analysis, detections)
            detections = review_lockdown_tokens(analysis, detections, names, np)
            elapsed = (time.monotonic() - inference_start) * 1000
            preview_classes = classes if args.game else set(detections.data.get("class_name", [])) & classes
            if preview_classes or not args.game:
                payload = board_objects(last_frame, preview_classes, detections, analysis.size, original_size,
                                        active_roi, np, include_contours=True)
                payload.update(model_identity, previewOnly=not args.game, preview={
                    "variant": model_name, "weights": "checkpoint" if args.checkpoint else "pretrained",
                    "device": device, "elapsed": round(elapsed, 1),
                })
                request = Request(url + "/api/camera/board-objects", method="POST",
                                  data=json.dumps(payload, allow_nan=False).encode("utf-8"),
                                  headers={"Content-Type": "application/json"})
                try:
                    with urlopen(request, timeout=2):
                        published = True
                        progress.show("running")
                except HTTPError as error:
                    if error.code not in (404, 409):
                        raise
            if not args.objects_only:
                annotated = detections
                if args.game and len(annotated):
                    included = (np.asarray(annotated.data["class_name"]) != "track-marker") & (annotated.confidence >= args.threshold)
                    annotated = annotated[included]
                prediction_size = analysis.size
                analysis.thumbnail((1600, 1600), Image.Resampling.LANCZOS)
                annotated = resize_detections(annotated, prediction_size, analysis.size)
                result = annotate(analysis, annotated, annotations, np)
                original_width, original_height = original_size
                x, y, width, height = active_roi or (0, 0, original_width, original_height)
                coverage = [x / original_width, y / original_height, width / original_width, height / original_height]
                request = Request(url + "/api/camera/vision.jpg", method="POST", data=result, headers={
                    "Content-Type": "image/jpeg",
                    "X-Camera-Frame-Id": last_frame,
                    "X-Vision-Model": model_name,
                    "X-Vision-Weights": "checkpoint" if args.checkpoint else "pretrained",
                    "X-Vision-Device": device,
                    "X-Vision-Count": str(len(annotated)),
                    "X-Vision-Masks": str(len(annotated) if annotated.mask is not None else 0),
                    "X-Vision-MS": f"{elapsed:.1f}",
                    "X-Vision-Coverage": ",".join(str(value) for value in coverage),
                })
                try:
                    with urlopen(request, timeout=2):
                        pass
                except HTTPError as error:
                    if error.code != 409:
                        raise
            shown_connection_error = False
        except (OSError, HTTPException) as error:
            if isinstance(error, HTTPError) and 400 <= error.code < 500:
                raise WorkerFailure("server", f"TT-Beamer rejected the detector request with HTTP {error.code}") from error
            published = False
            last_frame = None
            progress.show("reconnecting")
            if not shown_connection_error:
                print(f"Waiting for TT-Beamer: {error}", file=sys.stderr, flush=True)
                shown_connection_error = True
            time.sleep(1)
        time.sleep(max(0, 1 / args.max_fps - (time.monotonic() - started)))


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
