"""Unit tests for Lockdown token verification and ROI expansion for movable objects."""

import sys
import unittest
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "builtin-addons" / "nemesis" / "scripts"))

from lockdown_token_review import (
    classify_autodestruction_token,
    classify_power_token,
    review_lockdown_tokens,
)
from stream_board_vision import expand_roi_for_objects


class FakeDetections:
    """Minimal Detections container compatible with supervision.Detections indexing."""

    def __init__(self, xyxy, confidence, class_id, class_name):
        self.xyxy = np.asarray(xyxy, dtype=np.float32)
        self.confidence = np.asarray(confidence, dtype=np.float32)
        self.class_id = np.asarray(class_id, dtype=int)
        self.data = {"class_name": np.asarray(class_name)}

    def __len__(self):
        return len(self.xyxy)

    def __getitem__(self, item):
        if isinstance(item, slice):
            return FakeDetections(
                self.xyxy[item].copy(),
                self.confidence[item].copy(),
                self.class_id[item].copy(),
                self.data["class_name"][item].copy(),
            )
        return FakeDetections(
            self.xyxy[item],
            self.confidence[item],
            self.class_id[item],
            self.data["class_name"][item],
        )


def make_power_patch(state, surround_rgb=(30, 120, 220)):
    """Draw a synthetic power token surrounded by arbitrary room lighting."""
    image = Image.new("RGB", (220, 220), surround_rgb)
    draw = ImageDraw.Draw(image)
    # Token sits at [60, 60, 160, 160]
    draw.rectangle((60, 60, 160, 160), fill=(32, 34, 38))
    if state == "power-on":
        draw.rectangle((76, 76, 144, 144), fill=(95, 138, 185))
        draw.rectangle((84, 86, 94, 134), fill=(220, 232, 240))
        draw.rectangle((126, 86, 136, 134), fill=(220, 232, 240))
    else:
        draw.rectangle((76, 76, 144, 144), fill=(138, 62, 54))
        draw.rectangle((96, 88, 124, 132), fill=(48, 34, 30))
        # Warm standby animation highlights on the red token must not flip it to power-on.
        draw.ellipse((78, 96, 90, 112), fill=(176, 108, 76))
        draw.ellipse((130, 96, 142, 112), fill=(176, 108, 76))
    return image, (60.0, 60.0, 160.0, 160.0)


def make_autodestruction_patch(color):
    """Draw a synthetic trefoil autodestruction token in [40, 40, 100, 100]."""
    image = Image.new("RGB", (140, 140), (140, 96, 56))
    draw = ImageDraw.Draw(image)
    draw.ellipse((40, 40, 100, 100), fill=(42, 30, 24))
    wedge_rgb = (218, 166, 94) if color == "yellow" else (216, 128, 92)
    for start in (0, 120, 240):
        draw.pieslice((45, 45, 95, 95), start=start, end=start + 62, fill=wedge_rgb)
    center_rgb = (32, 26, 20) if color == "yellow" else (238, 198, 182)
    draw.ellipse((64, 64, 76, 76), fill=center_rgb)
    return image, (40.0, 40.0, 100.0, 100.0)


class LockdownTokenReviewTest(unittest.TestCase):
    def test_power_token_ignores_blue_room_surround_and_warm_standby_glow(self):
        off_img, box = make_power_patch("power-off", surround_rgb=(20, 160, 255))
        self.assertEqual(classify_power_token(off_img, box, np), "power-off")

        on_img, box = make_power_patch("power-on", surround_rgb=(180, 45, 30))
        self.assertEqual(classify_power_token(on_img, box, np), "power-on")

    def test_autodestruction_token_distinguishes_yellow_and_coral_red(self):
        yel_img, box = make_autodestruction_patch("yellow")
        self.assertEqual(classify_autodestruction_token(yel_img, box, np), "autodestruction-yellow")

        red_img, box = make_autodestruction_patch("red")
        self.assertEqual(classify_autodestruction_token(red_img, box, np), "autodestruction-red")

    def test_review_relabels_and_deduplicates_conflicting_power_pair(self):
        off_img, box = make_power_patch("power-off", surround_rgb=(25, 165, 255))
        classes = ("alien", "power-on", "power-off", "autodestruction-yellow", "autodestruction-red")
        detections = FakeDetections(
            xyxy=[box, [box[0] + 2, box[1] + 2, box[2] - 2, box[3] - 2], [5, 5, 35, 35]],
            confidence=[0.96, 0.72, 0.88],
            class_id=[1, 2, 0],
            class_name=["power-on", "power-off", "alien"],
        )
        reviewed = review_lockdown_tokens(off_img, detections, classes, np)
        self.assertEqual(len(reviewed), 2)
        self.assertEqual(reviewed.data["class_name"].tolist(), ["power-off", "alien"])
        self.assertEqual(reviewed.class_id.tolist(), [2, 0])
        self.assertAlmostEqual(float(reviewed.confidence[0]), 0.96, places=4)

    def test_review_relabels_red_autodestruction_without_truncating_label(self):
        red_img, box = make_autodestruction_patch("red")
        classes = ("power-on", "power-off", "autodestruction-yellow", "autodestruction-red")
        # Intentionally short initial string dtype (<U8) to ensure relabeling never truncates.
        detections = FakeDetections(
            xyxy=[box],
            confidence=[0.95],
            class_id=[2],
            class_name=["autodestruction-yellow"],
        )
        reviewed = review_lockdown_tokens(red_img, detections, classes, np)
        self.assertEqual(reviewed.data["class_name"].tolist(), ["autodestruction-red"])
        self.assertEqual(reviewed.class_id.tolist(), [3])

    def test_review_is_noop_for_models_without_lockdown_classes(self):
        off_img, box = make_power_patch("power-off")
        classes = ("alien", "fire")
        detections = FakeDetections(xyxy=[box], confidence=[0.9], class_id=[0], class_name=["alien"])
        reviewed = review_lockdown_tokens(off_img, detections, classes, np)
        self.assertIs(reviewed, detections)

    def test_expand_roi_includes_tracked_elevator_below_board_roi(self):
        roi = (790, 250, 2290, 1400)  # Ends at y=1650; elevator sits around y=1730..1980 on 4K frame.
        elevator = [{
            "roomId": "elevator",
            "corners": [[0.43, 0.80], [0.51, 0.80], [0.51, 0.92], [0.43, 0.92]],
        }]
        expanded = expand_roi_for_objects(roi, elevator, (3840, 2160))
        self.assertEqual(expanded[0], 790)
        self.assertEqual(expanded[1], 250)
        self.assertEqual(expanded[2], 2290)
        self.assertGreaterEqual(expanded[1] + expanded[3], int(0.92 * 2160) + 24)
        self.assertLessEqual(expanded[1] + expanded[3], 2160)

        # Already inside ROI -> unchanged.
        inside = [{"roomId": "elevator", "corners": [[0.40, 0.40], [0.50, 0.40], [0.50, 0.50], [0.40, 0.50]]}]
        self.assertEqual(expand_roi_for_objects(roi, inside, (3840, 2160)), roi)

        # Small 1-2px corner jitter on tracked elevator produces identical quantized ROI (no log/tile churn).
        jittered = [{
            "roomId": "elevator",
            "corners": [[0.43, 0.80], [0.51, 0.80], [0.51, 0.9205], [0.43, 0.9205]],
        }]
        self.assertEqual(expand_roi_for_objects(roi, jittered, (3840, 2160)), expanded)


if __name__ == "__main__":
    unittest.main()
