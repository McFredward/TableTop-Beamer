"""Geometry regressions for tiled inference. Uses the vision Python environment."""

import sys
import unittest
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace

try:
    import numpy as np
    from PIL import Image
    import supervision as sv
except ImportError as error:
    raise unittest.SkipTest("Run with the TT-Beamer vision Python environment") from error

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "extensions" / "nemesis" / "scripts"))

try:
    from board_context_review import refine_board_context, review_anchors
except ImportError:
    refine_board_context = None
    review_anchors = None
from board_vision import predict_tiled, refine_small_objects, resize_detections
from marker_appearance import review_fire_markers
from stream_board_vision import DetailDetector, annotate, board_objects


class PixelPredictor:
    """Stand-in detector with exact boxes and masks for colored source pixels."""

    def predict(self, image, **_):
        rgb = np.asarray(image)
        masks = [rgb[:, :, channel] == 255 for channel in (0, 1)]
        boxes, ids, names, used_masks = [], [], [], []
        for class_id, (name, mask) in enumerate(zip(("alien", "fire"), masks, strict=True)):
            ys, xs = np.nonzero(mask)
            if xs.size:
                boxes.append((xs.min(), ys.min(), xs.max() + 1, ys.max() + 1))
                ids.append(class_id)
                names.append(name)
                used_masks.append(mask)
        if not boxes:
            return sv.Detections.empty()
        return sv.Detections(xyxy=np.array(boxes, dtype=np.float32), mask=np.array(used_masks),
                             confidence=np.full(len(boxes), 0.9), class_id=np.array(ids),
                             data={"class_name": np.array(names)})


class TileCoordinatesTest(unittest.TestCase):
    def test_overlap_mask_and_anchor_are_mapped_back_to_camera_roi(self):
        pixels = np.zeros((300, 800, 3), dtype=np.uint8)
        pixels[90:126, 345:375, 0] = 255  # Present in both overlapping tiles.
        pixels[177:192, 737:755, 1] = 255
        image = Image.fromarray(pixels)
        detections = predict_tiled(PixelPredictor(), image, 0.5, 500)
        self.assertEqual(len(detections), 2)
        self.assertIsInstance(detections.mask, sv.CompactMask)
        np.testing.assert_allclose(detections.xyxy, [[345, 90, 375, 126], [737, 177, 755, 192]])
        self.assertEqual(detections.mask.area.tolist(), [1080, 270])

        payload = board_objects("frame", {"alien", "fire"}, detections, image.size,
                                (1600, 600), (320, 60, 800, 300), np)
        self.assertEqual(payload["coverage"], [0.2, 0.1, 0.5, 0.5])
        alien = next(item for item in payload["objects"] if item["kind"] == "alien")
        np.testing.assert_allclose(alien["anchor"], [(320 + 359.5) / 1600, (60 + 124.5) / 600])

        preview = image.resize((400, 150))
        scaled = resize_detections(detections, image.size, preview.size)
        np.testing.assert_allclose(scaled.xyxy, detections.xyxy / 2)
        self.assertEqual(scaled.mask.image_shape, (150, 400))
        jpeg = annotate(preview, scaled, (sv.MaskAnnotator(), sv.BoxAnnotator(), sv.LabelAnnotator()), np)
        self.assertTrue(jpeg.startswith(b"\xff\xd8"))

        with_contours = board_objects("frame", {"alien", "fire"}, detections, image.size,
                                     (1600, 600), (320, 60, 800, 300), np, include_contours=True)
        shape = next(item["contours"][0] for item in with_contours["objects"] if item["kind"] == "alien")
        np.testing.assert_allclose(np.min(shape, axis=0), [(320 + 345) / 1600, (60 + 90) / 600], atol=1e-5)

    def test_reduced_overlap_keeps_the_board_covered_with_four_overview_tiles(self):
        image = Image.new("RGB", (2290, 1400))
        calls = []

        class Detector:
            def predict(self, tile, **_):
                calls.append(tile.size)
                return sv.Detections.empty()

        predict_tiled(Detector(), image, .25, 1280, overlap_fraction=.20)
        self.assertEqual(calls, [(1280, 1280)] * 4)

    def test_empty_tiles_publish_a_valid_empty_observation(self):
        image = Image.new("RGB", (800, 300))
        detections = predict_tiled(PixelPredictor(), image, 0.5, 500)
        payload = board_objects("frame", {"fire"}, detections, image.size, image.size, None, np)
        self.assertEqual(payload["objects"], [])
        self.assertEqual(payload["classes"], ["fire"])


class DetailDetectorTest(unittest.TestCase):
    def test_high_base_confidence_is_kept_for_markers_when_the_correction_agrees(self):
        import torch

        head = torch.nn.Linear(1, 1)
        with torch.no_grad():
            head.weight.zero_()
            head.bias.fill_(2.0)

        class Checkpoint:
            model = SimpleNamespace(model=SimpleNamespace(class_embed=head), class_names=["malfunction"])

            @property
            def class_names(self):
                return self.model.class_names

            def inference(self, *, compile):
                snapshot = deepcopy(self.model.model.class_embed)
                return SimpleNamespace(predict=lambda x, **_: snapshot(x))

        detector = DetailDetector(Checkpoint(), {
            "classes": {},
            "overviewReview": {"malfunction": {"weights": [4.], "bias": -4.,
                                              "maxConfidence": .79, "preserveConfidence": .82,
                                              "preserveAgreement": .45}},
        }, torch)
        with detector.using_variant("overview"):
            torch.testing.assert_close(detector.predict(torch.tensor([[0.], [1.]])), torch.tensor([[-2.], [2.]]))

    def test_added_labels_can_outnumber_the_checkpoint_slots_and_boosts_require_evidence(self):
        try:
            import torch
        except ImportError as error:
            self.skipTest(str(error))

        head = torch.nn.Linear(1, 3)
        with torch.no_grad():
            head.weight.copy_(torch.tensor([[0.], [8.], [0.]]))
            head.bias.copy_(torch.tensor([-3., -4., 0.]))

        class Checkpoint:
            model = SimpleNamespace(model=SimpleNamespace(class_embed=head), class_names=["character", "dice"])

            @property
            def class_names(self):
                return self.model.class_names

            def inference(self, *, compile):
                snapshot = deepcopy(self.model.model.class_embed)
                return SimpleNamespace(class_names=list(self.class_names), predict=lambda x, **_: snapshot(x))

        checkpoint = Checkpoint()
        detector = DetailDetector(checkpoint, {
            "classes": {"character": {"weights": [0.], "bias": 6.,
                                      "proposalSupport": {"classes": ["character", "dice"], "minConfidence": 0.1}}},
            "additionalClasses": {"corpse": {"weights": [0.], "bias": -1.}, "door": {"weights": [2.], "bias": -2.}},
            "larvaReview": {"overview": {"weights": [-2.], "bias": 1.}, "detail": {"weights": [4.], "bias": -1.}},
            "negativeReview": {"weights": [20.], "bias": -30., "minConfidence": 0.8},
        }, torch)
        self.assertEqual(checkpoint.class_names, ["character", "dice"])
        self.assertEqual(detector.classes, ["character", "dice", "corpse", "door"])
        self.assertEqual(detector.predictor.class_names, [*detector.classes, "larva"])
        actual = detector.predict(torch.tensor([[0.], [1.], [2.]]))
        torch.testing.assert_close(actual[:2], torch.tensor([[-3., -4., -1., -2., -1.], [3., 4., -1., 0., 3.]]))
        self.assertTrue(torch.isneginf(actual[2]).all())


class SmallObjectRefinementTest(unittest.TestCase):
    def test_a_recognized_player_can_replace_a_dice_or_alien_alias_in_the_same_position(self):
        image = Image.new("RGB", (800, 720))
        box = [350, 310, 450, 390]
        labels = np.array(["dice", "alien", "malfunction"])
        coarse = sv.Detections(xyxy=np.array([box, box, [473, 300, 530, 365]], dtype=np.float32),
                               confidence=np.array([0.31, 0.65, 0.92]),
                               class_id=np.array([2, 0, 3]), data={"class_name": labels})

        class PlayerOnCloseCrop:
            def predict(self, _crop, **_):
                return sv.Detections(xyxy=np.array([[302, 310, 402, 390], [302, 310, 402, 390]], dtype=np.float32),
                                     confidence=np.array([0.94, 0.68]), class_id=np.array([1, 0]),
                                     data={"class_name": np.array(["character", "alien"])})

        result, _ = refine_small_objects(PlayerOnCloseCrop(), image, coarse, ["character", "alien"], 0.25)
        self.assertEqual(set(result.data["class_name"]), {"character", "malfunction"})
        payload = board_objects("frame", {"alien", "character", "dice", "malfunction"}, result, image.size, image.size, None, np)
        player = next(piece for piece in payload["objects"] if piece["kind"] == "character")
        self.assertEqual(player["reclassifiedFrom"]["kind"], "alien")

    def test_a_borderline_defect_proposal_stays_uncertain_when_the_detail_pass_runs_out_of_time(self):
        image = Image.new("RGB", (800, 720))
        coarse = sv.Detections(xyxy=np.array([[350, 310, 430, 390], [550, 500, 630, 581]], dtype=np.float32),
                               confidence=np.array([0.74, 0.93]), class_id=np.array([2, 2]),
                               data={"class_name": np.array(["malfunction", "malfunction"])})
        result, recent = refine_small_objects(None, image, coarse, ["alien", "malfunction"], 0.25,
                                              review_malfunctions=True, deadline=0)
        np.testing.assert_allclose(result.confidence, [0.60, 0.93])
        np.testing.assert_allclose(coarse.confidence, [0.74, 0.93])
        self.assertEqual(recent, [])

    def test_a_close_view_recovers_a_weak_defect_without_removing_a_nearby_fire_marker(self):
        image = Image.new("RGB", (800, 720))
        box = [350, 310, 450, 390]
        fire = [322, 360, 392, 434]
        coarse = sv.Detections(xyxy=np.array([box, fire], dtype=np.float32), confidence=np.array([0.19, 0.83]),
                               class_id=np.array([2, 1]), data={"class_name": np.array(["malfunction", "fire"])})

        class DefectOnCloseCrop:
            def predict(self, crop, **_):
                left = 16 if crop.width == 768 else 112
                top = 0 if crop.height == 720 else 62
                boxes = np.array([box, [319, 252, 482, 431]], dtype=np.float32) - [left, top, left, top]
                return sv.Detections(xyxy=boxes,
                                     confidence=np.array([0.76, 0.92]), class_id=np.array([2, 0]),
                                     data={"class_name": np.array(["malfunction", "alien"])})

        result, recent = refine_small_objects(DefectOnCloseCrop(), image, coarse, ["alien", "malfunction"], 0.25,
                                              review_malfunctions=True)
        self.assertEqual(set(result.data["class_name"]), {"fire", "malfunction"})
        self.assertEqual(recent[0][0], "malfunction")
        again, _ = refine_small_objects(DefectOnCloseCrop(), image, sv.Detections.empty(), ["alien", "malfunction"],
                                        0.25, recent, review_malfunctions=True)
        self.assertEqual(again.data["class_name"].tolist(), ["malfunction"])

    def test_a_matching_character_prevents_amplifying_a_weak_alien_label(self):
        image = Image.new("RGB", (800, 720))
        box = (350, 310, 450, 390)
        coarse = sv.Detections(xyxy=np.array([box, box], dtype=np.float32),
                               confidence=np.array([0.41, 0.13]), class_id=np.array([1, 0]),
                               data={"class_name": np.array(["character", "alien"])})

        class RejectCrop:
            def predict(self, *_args, **_kwargs):
                raise AssertionError("A stronger character already explains this box")

        result, recent = refine_small_objects(RejectCrop(), image, coarse, ["alien"], 0.25)
        self.assertEqual(result.data["class_name"].tolist(), ["character"])
        self.assertEqual(recent, [])

    def test_a_verified_larva_replaces_a_conflicting_malfunction_label(self):
        image = Image.new("RGB", (800, 720), (0, 0, 255))
        reduced = Image.new("RGB", image.size)
        box = (350, 310, 450, 390)
        coarse = sv.Detections(xyxy=np.array([box, box], dtype=np.float32),
                               confidence=np.array([0.1, 0.75]), class_id=np.array([1, 2]),
                               data={"class_name": np.array(["character", "malfunction"])})

        class LarvaOnClearCrop:
            def predict(self, crop, **_):
                if crop.getpixel((0, 0)) != (0, 0, 0):
                    raise AssertionError("The bright projected change should be reduced")
                return sv.Detections(xyxy=np.array([[238, 248, 338, 328]], dtype=np.float32),
                                     confidence=np.array([0.8]), class_id=np.array([0]),
                                     data={"class_name": np.array(["alien"])})

        result, recent = refine_small_objects(LarvaOnClearCrop(), image, coarse, ["alien"], 0.25,
                                              reduced_projection=reduced)
        self.assertEqual(result.data["class_name"].tolist(), ["alien"])
        np.testing.assert_array_equal(result.xyxy, [box])
        payload = board_objects("frame", {"alien", "malfunction"}, result, image.size, image.size, None, np)
        self.assertEqual(payload["objects"][0]["reclassifiedFrom"]["kind"], "malfunction")
        np.testing.assert_allclose(payload["objects"][0]["reclassifiedFrom"]["box"], [350/800, 310/720, 100/800, 80/720])
        again, _ = refine_small_objects(LarvaOnClearCrop(), image, sv.Detections.empty(), ["alien"], 0.25,
                                        recent, reduced)
        self.assertEqual(again.data["class_name"].tolist(), ["alien"])


@unittest.skipIf(refine_board_context is None, "Requires optional Nemesis add-on in extensions/nemesis")
class BoardContextReviewTest(unittest.TestCase):
    @staticmethod
    def detections(objects):
        classes = ["fire", "dice", "malfunction", "alien", "character", "corpse", "door", "xeno-corpse", "larva"]
        return sv.Detections(xyxy=np.array([box for _, _, box in objects], dtype=np.float32),
                             confidence=np.array([score for _, score, _ in objects]),
                             class_id=np.array([classes.index(label) for label, _, _ in objects]),
                             data={"class_name": np.array([label for label, _, _ in objects])})

    def test_clear_minis_resolve_only_their_own_conflicting_labels(self):
        corpse = [310, 275, 410, 350]
        player = [510, 286, 628, 388]
        true_fire = [376, 292, 442, 356]
        true_die = [580, 300, 645, 358]
        coarse = self.detections([
            ("corpse", .90, corpse), ("fire", .91, corpse), ("alien", .67, corpse),
            ("corpse", .91, [332, 300, 383, 337]),
            ("character", .89, player), ("dice", .62, player),
            ("fire", .83, true_fire), ("dice", .91, true_die),
        ])
        image = Image.new("RGB", (960, 800))
        result, _ = refine_board_context(None, image, coarse, .25, deadline=0)
        payload = board_objects("frame", {"corpse", "character", "fire", "dice", "alien"},
                                result, image.size, image.size, None, np)
        self.assertCountEqual([piece["kind"] for piece in payload["objects"]], ["corpse", "character", "fire", "dice"])
        minis = {piece["kind"]: piece for piece in payload["objects"] if piece.get("reclassifiedFrom")}
        self.assertEqual(minis["corpse"]["reclassifiedFrom"]["kind"], "fire")
        self.assertEqual(minis["character"]["reclassifiedFrom"]["kind"], "dice")

    def test_a_large_player_proposal_gets_a_figure_review_before_competing_crops(self):
        adult = [135, 160, 360, 315]
        different_player = [560, 460, 780, 610]
        coarse = self.detections([("character", .78, adult), ("alien", .14, adult),
                                  ("character", .91, different_player)])
        center, purpose = next(review_anchors(coarse, [], sv, np))
        self.assertEqual(purpose, "figure")
        np.testing.assert_allclose(center, [247.5, 237.5])

    def test_a_verified_large_alien_replaces_its_aliases_and_keeps_nearby_pieces(self):
        adult = [132, 145, 350, 298]
        alias = [132, 143, 351, 296]
        fragment = [152, 155, 273, 266]
        player = [355, 211, 432, 289]
        larva = [288, 247, 340, 294]
        fire = [303, 282, 373, 346]
        coarse = self.detections([("character", .90, alias), ("alien", .89, adult),
                                  ("alien", .83, fragment), ("character", .94, player),
                                  ("alien", .90, larva), ("fire", .90, fire)])
        result, _ = refine_board_context(None, Image.new("RGB", (960, 800)), coarse, .25, deadline=0)
        np.testing.assert_allclose(result.xyxy, [adult, player, larva, fire])

    def test_xeno_token_replaces_its_own_defect_alias_and_keeps_the_adjacent_gear(self):
        token = [310, 275, 376, 345]
        gear = [362, 284, 427, 350]
        coarse = self.detections([("xeno-corpse", .93, token), ("malfunction", .79, token), ("malfunction", .86, gear)])
        result, _ = refine_board_context(None, Image.new("RGB", (960, 800)), coarse, .25, deadline=0)
        self.assertEqual(result.data["class_name"].tolist(), ["xeno-corpse", "malfunction"])
        np.testing.assert_allclose(result.xyxy, [token, gear])

    def test_capsule_review_preserves_the_neighboring_player(self):
        capsule = [160, 140, 264, 315]
        player = [240, 190, 310, 269]
        coarse = self.detections([("character", .88, capsule), ("character", .91, player)])
        image = Image.new("RGB", (960, 800))
        image.paste((255, 255, 255), (170, 150, 200, 180))

        class Predictor:
            def match_escape_pods(self, gray, boxes, _np):
                return np.array([gray.getpixel((int(x + 20), int(y + 20))) == 255 for x, y, *_ in boxes])

        result, _ = refine_board_context(Predictor(), image, coarse, .25, deadline=0)
        np.testing.assert_allclose(result.xyxy, [player])

    def test_two_well_supported_defects_share_a_native_resolution_crop(self):
        first = [200, 205, 260, 265]
        second = [510, 245, 570, 305]
        weak = [358, 514, 432, 570]
        coarse = self.detections([("malfunction", .79, first), ("malfunction", .78, second),
                                  ("malfunction", .80, weak)])
        center, purpose = next(review_anchors(coarse, [], sv, np, marker_shape=np.array([.81, .92, .30])))
        self.assertEqual(purpose, "marker")
        np.testing.assert_allclose(center, [385, 255])

    def test_projected_gear_keeps_its_confidence_with_independent_shape_confirmation(self):
        gear = [260, 254, 330, 321]
        player = [203, 293, 283, 367]
        other = [425, 250, 490, 322]

        class Predictor:
            def rank_markers(self, _gray, boxes, _np):
                return np.full(len(boxes), 0.12)

            def rank_projected_markers(self, _gray, boxes, _np):
                return np.full(len(boxes), 0.95)

        coarse = self.detections([("malfunction", .79, gear), ("character", .96, player), ("malfunction", .52, other)])
        result, _ = refine_board_context(Predictor(), Image.new("RGB", (960, 800)), coarse, .25, deadline=0)
        self.assertEqual(result.data["class_name"].tolist(), ["malfunction", "character"])
        np.testing.assert_allclose(result.confidence, [.79, .96])

    def test_a_larva_review_keeps_the_adjacent_player_and_corpse(self):
        larva = [278, 254, 338, 321]
        player = [338, 267, 420, 356]
        corpse = [215, 286, 299, 367]
        coarse = self.detections([("larva", .55, larva), ("character", .89, larva),
                                  ("character", .95, player), ("corpse", .91, corpse)])
        detail = self.detections([("larva", .91, larva), ("character", .94, larva),
                                 ("character", .96, player), ("corpse", .92, corpse)])

        class Predictor:
            def predict_context(self, _crop, *, purpose, **_options):
                self.purpose = purpose
                return detail[:]

        predictor = Predictor()
        result, _ = refine_board_context(predictor, Image.new("RGB", (960, 800)), coarse, .25)
        self.assertEqual(predictor.purpose, "figure")
        self.assertCountEqual(result.data["class_name"], ["alien", "character", "corpse"])
        self.assertEqual(result.data["reclassified_kind"][result.data["class_name"] == "alien"].item(), "character")
        np.testing.assert_allclose(result.xyxy[result.data["class_name"] == "character"], [player])

    def test_a_weak_larva_hint_uses_a_tighter_crop_and_discards_room_sized_aliens(self):
        larva = [196, 215, 262, 279]
        corpse = [108, 212, 178, 285]
        loose = [174, 193, 274, 288]
        coarse = self.detections([("larva", .32, loose), ("corpse", .46, loose), ("corpse", .93, corpse)])
        detail = self.detections([("larva", .91, larva), ("alien", .89, larva),
                                  ("alien", .97, [42, 49, 396, 415]), ("corpse", .92, corpse)])

        class Predictor:
            def predict_context(self, crop, *, purpose, **_options):
                if crop.size != (512, 512) or purpose != "figure":
                    raise AssertionError("Expected the tight miniature review")
                return detail[:]

        result, _ = refine_board_context(Predictor(), Image.new("RGB", (960, 800)), coarse, .25)
        self.assertCountEqual(result.data["class_name"], ["alien", "corpse"])
        np.testing.assert_allclose(result.xyxy[result.data["class_name"] == "alien"], [larva])

    def test_crowded_marker_review_keeps_larva_and_bridges_only_the_missing_marker(self):
        nearby = [240, 205, 302, 270]
        larva = [304, 223, 369, 278]
        missing = np.array([600, 490, 665, 554])
        coarse = self.detections([("malfunction", .79, nearby)])
        detail = self.detections([("malfunction", .94, nearby), ("alien", .91, larva)])

        class Predictor:
            def rank_markers(self, _image, boxes, _np):
                return np.full(len(boxes), 0.95)

            def predict_context(self, crop, **_options):
                return detail[:] if crop.getpixel((0, 0)) == (0, 0, 0) else sv.Detections.empty()

        image = Image.new("RGB", (960, 800), "white")
        image.paste("black", (0, 0, 30, 30))
        result, recent = refine_board_context(Predictor(), image, coarse, .25,
                                              [(np.array(nearby), "marker"), (missing, "marker")])
        self.assertCountEqual(result.data["class_name"], ["malfunction", "alien", "malfunction"])
        self.assertAlmostEqual(result.confidence[np.flatnonzero((result.xyxy == missing).all(axis=1))[0]], .57)
        self.assertCountEqual([kind for _, kind in recent], ["marker", "marker-gap"])
        again, _ = refine_board_context(Predictor(), image, coarse, .25, recent)
        self.assertCountEqual(again.data["class_name"], ["malfunction", "alien"])

    def test_upright_and_lying_doors_replace_only_labels_at_the_door(self):
        upright = [125, 175, 201, 314]
        lying = [325, 400, 465, 476]
        figure = [185, 262, 264, 367]
        fire = [419, 443, 478, 505]
        coarse = self.detections([
            ("door", .94, upright), ("character", .87, upright),
            ("door", .85, lying), ("malfunction", .83, lying),
            ("corpse", .74, [358, 411, 425, 467]),
            ("character", .93, figure), ("fire", .88, fire),
        ])
        result, _ = refine_board_context(None, Image.new("RGB", (960, 800)), coarse, .25, deadline=0)
        self.assertCountEqual(result.data["class_name"].tolist(), ["door", "door", "character", "fire"])
        self.assertEqual(result.data["reclassified_kind"].tolist(), ["character", "malfunction", "", ""])

    def test_one_close_view_keeps_the_marker_and_die_as_independent_pieces(self):
        fire = [296, 308, 359, 368]
        die = [201, 263, 278, 331]
        coarse = self.detections([("dice", .86, die), ("fire", .66, die), ("fire", .30, fire)])
        detail = self.detections([("dice", .97, die), ("fire", .39, die), ("fire", .95, fire)])

        class Predictor:
            def predict_context(self, crop, **_):
                self.size = crop.size
                return detail[:]

        predictor = Predictor()
        image = Image.new("RGB", (960, 800))
        result, recent = refine_board_context(predictor, image, coarse, .25)
        self.assertEqual(predictor.size, (768, 768))
        self.assertEqual(result.data["class_name"].tolist(), ["dice", "fire"])
        self.assertEqual(result.data["reclassified_kind"].tolist(), ["fire", ""])
        np.testing.assert_allclose(result.xyxy, [die, fire])
        self.assertEqual(len(recent), 1)

    def test_fire_prioritizes_a_nearby_defect_proposal_with_uncertain_shape(self):
        marker = [240, 205, 302, 270]
        fire = [245, 278, 306, 338]
        coarse = self.detections([("fire", .91, fire), ("malfunction", .79, marker)])
        detail = self.detections([("fire", .94, fire), ("malfunction", .97, marker)])

        class Predictor:
            def rank_markers(self, _gray, boxes, _np):
                return np.full(len(boxes), 0.4)

            def predict_context(self, _crop, *, purpose, **_):
                if purpose != "marker":
                    raise AssertionError("The defect and fire should share the marker review")
                return detail[:]

        result, _ = refine_board_context(Predictor(), Image.new("RGB", (960, 800)), coarse, .25)
        self.assertCountEqual(result.data["class_name"].tolist(), ["fire", "malfunction"])
        self.assertAlmostEqual(result.confidence[result.data["class_name"] == "malfunction"][0], .97)

    def test_two_weak_dice_proposals_can_schedule_a_close_view_for_unseeded_fire(self):
        first = [230, 250, 305, 310]
        second = [345, 250, 420, 310]
        flame = [281, 306, 354, 367]
        coarse = self.detections([("dice", .48, first), ("dice", .39, second), ("fire", .7, second)])
        detail = self.detections([("dice", .95, first), ("dice", .94, second), ("fire", .93, flame)])

        class Predictor:
            def predict_context(self, _crop, *, purpose, **_):
                if purpose != "flame":
                    raise AssertionError("The nearby dice should get a joint fire review")
                return detail[:]

        actual, _ = refine_board_context(Predictor(), Image.new("RGB", (960, 800)), coarse, .25)
        self.assertEqual(actual.data["class_name"].tolist(), ["dice", "dice", "fire"])
        np.testing.assert_allclose(actual.xyxy, [first, second, flame])

    def test_a_competing_dice_box_vetoes_only_overlapping_fire_during_the_overview(self):
        fire = [296, 308, 359, 368]
        die = [201, 263, 278, 331]
        coarse = self.detections([("dice", .46, die), ("fire", .74, die), ("fire", .76, fire)])
        image = Image.new("RGB", (960, 800))
        result, _ = refine_board_context(None, image, coarse, .25, deadline=0)
        self.assertEqual(result.data["class_name"].tolist(), ["dice", "fire"])
        np.testing.assert_allclose(result.xyxy, [die, fire])

    def test_a_decisive_fire_result_removes_only_its_own_weak_dice_label(self):
        fire = [296, 308, 359, 368]
        die = [201, 263, 278, 331]
        coarse = self.detections([("fire", .94, fire), ("dice", .55, fire), ("dice", .91, die)])
        result, _ = refine_board_context(None, Image.new("RGB", (960, 800)), coarse, .25, deadline=0)
        self.assertEqual(result.data["class_name"].tolist(), ["fire", "dice"])
        np.testing.assert_allclose(result.xyxy, [fire, die])

    def test_the_marker_review_promotes_a_real_flame_and_keeps_the_adjacent_die(self):
        fire = [296, 308, 359, 368]
        die = [201, 263, 278, 331]
        coarse = self.detections([("dice", .94, fire), ("dice", .92, die)])

        class Classifier:
            def rank(self, _image, boxes):
                scores = np.array([[[.99, .01, 0, 0], [.98, .02, 0, 0]],
                                   [[.01, .99, 0, 0], [.01, .99, 0, 0]]])
                return scores, np.repeat(boxes[:, None], 2, axis=1)

        image = Image.new("RGB", (960, 800))
        actual = review_fire_markers(Classifier(), image, coarse, coarse, 0, sv, np)
        payload = board_objects("frame", {"dice", "fire"}, actual, image.size, image.size, None, np)
        self.assertEqual([(o["kind"], o.get("markerVerified")) for o in payload["objects"]],
                         [("fire", True), ("dice", None)])
        np.testing.assert_allclose(actual.xyxy, [die, fire])

    def test_close_views_reject_projected_fire_and_defect_but_keep_real_markers(self):
        boxes = [[100, 100, 165, 163], [200, 100, 265, 163], [300, 100, 365, 163], [400, 100, 465, 163]]
        detections = self.detections(list(zip(["fire", "malfunction"] * 2, [.94, .88, .92, .90], boxes)))

        class Classifier:
            def rank(self, _image, candidates):
                values = {100: [.04, .02, .06, .88], 200: [.03, .05, .15, .77],
                          300: [.87, .03, .04, .06], 400: [.03, .02, .93, .02]}
                scores = np.array([values[int(box[0])] for box in candidates])
                return np.repeat(scores[:, None], 9, axis=1), np.repeat(candidates[:, None], 9, axis=1)

        result = review_fire_markers(Classifier(), Image.new("RGB", (600, 400)), detections, detections, 0, sv, np)
        self.assertEqual(result.data["class_name"].tolist(), ["fire", "malfunction"])
        np.testing.assert_allclose(result.xyxy, boxes[2:])

    def test_a_defect_without_an_overview_box_survives_next_to_fire_and_a_large_alien(self):
        fire = [286, 328, 350, 388]
        alien = [310, 204, 497, 357]
        defect = [267, 280, 331, 344]
        coarse = self.detections([("fire", .82, fire), ("alien", .92, alien)])
        detail = self.detections([("fire", .95, fire), ("alien", .91, alien), ("malfunction", .88, defect)])

        class Predictor:
            def predict_context(self, *_args, **_options):
                return detail[:]

        result, _ = refine_board_context(Predictor(), Image.new("RGB", (960, 800)), coarse, .25)
        self.assertEqual(set(result.data["class_name"]), {"fire", "alien", "malfunction"})

    def test_marker_review_cannot_reclassify_a_confident_nearby_player(self):
        fire = [286, 328, 350, 388]
        player = [363, 254, 475, 361]
        coarse = self.detections([("fire", .82, fire), ("character", .88, player)])
        detail = self.detections([("fire", .95, fire), ("alien", .92, player)])

        class Predictor:
            def predict_context(self, *_args, **_options):
                return detail[:]

        result, _ = refine_board_context(Predictor(), Image.new("RGB", (960, 800)), coarse, .25)
        self.assertEqual(set(result.data["class_name"]), {"fire", "character"})

    def test_a_larva_can_replace_a_character_without_replacing_the_player_next_to_it(self):
        player = [275, 390, 375, 489]
        larva = [308, 308, 369, 366]
        alias = [291, 282, 388, 372]
        coarse = self.detections([("character", .86, alias), ("alien", .19, larva), ("character", .88, player)])
        detail = self.detections([("character", .94, player), ("character", .43, larva), ("alien", .88, larva)])

        class Predictor:
            def predict_context(self, *_args, **_options):
                return detail[:]

        result, _ = refine_board_context(Predictor(), Image.new("RGB", (960, 800)), coarse, .25)
        self.assertEqual(result.data["class_name"].tolist(), ["character", "alien"])
        self.assertEqual(result.data["reclassified_kind"].tolist(), ["", "character"])
        np.testing.assert_allclose(result.xyxy, [player, larva])


if __name__ == "__main__":
    unittest.main()
