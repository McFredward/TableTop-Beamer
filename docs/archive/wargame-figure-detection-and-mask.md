# Archived Feature: Wargame / RPG Automatic Figure Detection & Silhouette Mask

**Status:** Archived and removed from active UI/runtime in **v2.3.0** (shelved due to tracking instability on small miniatures under live projection).
**Scope:** Applies **exclusively** to the **Wargame / RPG** board mode (`wargame`).

> **Scope Boundary:**
> - **Nemesis & Nemesis: Lockdown** camera automation (`Camera effects`), board vision, Trigger Pad, Card Scanner, and AI Intruder Player are completely unaffected and remain active.
> - **Wargame / RPG Manual Cutout** (`Cutout` brush/rectangle tool for masking physical buildings and terrain) remains active in v2.3.0.
> - The dashboard topbar slot previously occupied by `Figure detection` (`#platform-live-track`) now holds the **`Live camera`** switch (`#platform-live-camera-switch`) in v2.3.0.

---

## 1. Feature Summary

The shelved Wargame / RPG automatic figure detection pipeline attempted to detect physical miniatures placed on a projected battlemap via the overhead Raspberry Pi camera and:

1. **Blackout Masking on Projector (`/output/`):** Paint `#000000` silhouette polygons (with optional inner holes via `evenodd` fill and millimeter padding) directly onto the projected battlemap so projector light would not wash out painted miniatures.
2. **Dashboard Contour Preview:** Draw dashed cyan/teal contours around detected miniatures on the Dashboard live camera canvas without obscuring the physical figures.
3. **Tool Snapping:** Snap Radius, Cone, and Measure tools onto the nearest detected miniature base center.

---

## 2. Architecture & Data Flow

1. **Dashboard Controls (`src/app/runtime/ui/platform-controls.js` & `index.html`)**
   - Topbar switch `#platform-live-track` (`Figure detection`) started a `1400ms` polling loop (`runAnonymousBaseScan`).
   - Before each scan, the dashboard captured the currently projected scene (Battlemap + Grid + Fog + Stamps + Rulers, excluding blackout masks) via `renderProjectedBattlemapDataUrlAsync(640, capH)` so projected light could be subtracted.
   - Map Display drawer exposed `#platform-bm-mask-figures-toggle` (`Cut out figures: On/Off`).
   - Table Setup exposed `#platform-base-detection-card` (`Snap to objects` and `Blackout on map`).
   - Returned detections passed through `stabilizeAnonymousBases` (0.25" stillness hysteresis, 2-frame miss-grace) before syncing to `POST /api/platform/bases/sync`.

2. **Server & Vision Worker (`server.mjs`, `src/server/base-seg-vision.mjs`, `scripts/base_seg_worker.py`)**
   - `POST /api/platform/vision/detect-bases` routed requests to `detectBaseObjects(...)` in `server.mjs`.
   - `createBaseSegVision` spawned a persistent Python worker (`scripts/base_seg_worker.py`) communicating over line-delimited JSON on stdin/stdout.
   - Two detection modes:
     - **Photometric Differential Masker (`foreground-mask`):** Compared the rectified camera frame against the expected projected battlemap appearance (accounting for projector-to-camera color transfer, previous blackout polygons, Fog of War, and animated FX brush strokes) to extract limb-accurate foreground silhouettes with holes.
     - **Base-Only YOLO11-seg ONNX (`auto`):** Optional fine-tuned ONNX segmentation model (`.vision/miniature-base-seg.onnx`) mapped from camera normalized space to board normalized space via `projectDetectionsToBoard` (77-triangle optical calibration mesh + warp grid).

3. **Overlay Renderer (`src/app/runtime/render/runtime-platform-overlay.js`)**
   - `drawDetectedBasesAndBlackout(c, width, height, output, hasBattlemap)` painted `#000000` blackout masks on `/output/` and dashed outlines on Dashboard.

---

## 3. Known Limitations That Motivated Shelving in v2.3.0

- **Small miniature instability (20–32 mm bases):** Large miniatures and terrain blocks tracked relatively stably, whereas small figures near the edges of the projection frequently flickered, lost lock during closed-loop blackout, or produced oversized mask blobs.
- **Closed-loop projector/camera coupling:** Masking a miniature to `#000000` removes projector light on that region in the next camera frame; combined with DLP rainbow/banding, auto-exposure drift, and animated video/FX battlemaps, small contrast shifts caused false unmasking or ghost detections.
- **UI clutter vs. reliability:** Having an experimental automatic toggle prominently in the camera row confused users when it behaved inconsistently; moving `Live camera` to the camera row and using the deterministic manual `Cutout` brush/rectangle provides a much cleaner v2.3.0 experience.

---

## 4. Preserved Archive Files

All code removed or deactivated in v2.3.0 is preserved verbatim under [`archive/wargame-figure-detection/`](../../archive/wargame-figure-detection/):

| File | Contents |
| --- | --- |
| `archive/wargame-figure-detection/README.md` | Quick overview of archived snapshots |
| `archive/wargame-figure-detection/figure-detection-controls.snapshot.js` | Removed UI markup (`#platform-live-track`, `#platform-bm-mask-figures-toggle`, `#platform-base-detection-card`), polling loop (`runAnonymousBaseScan`), and stabilization (`stabilizeAnonymousBases`) from `platform-controls.js` |
| `archive/wargame-figure-detection/projector-blackout-mask.snapshot.js` | `drawDetectedBasesAndBlackout` projector & dashboard renderer from `runtime-platform-overlay.js` |
| `archive/wargame-figure-detection/server-detect-bases.snapshot.mjs` | Server `detectBaseObjects` orchestration block from `server.mjs` |
| `archive/wargame-figure-detection/base-seg-vision.snapshot.mjs` | Verbatim copy of `src/server/base-seg-vision.mjs` |
| `archive/wargame-figure-detection/base_seg_worker.snapshot.py` | Verbatim copy of `scripts/base_seg_worker.py` |

---

## 5. How to Restore / Re-Implement Later

When revisiting automatic RPG / Wargame figure masking (for example, with an IR camera, depth sensor, or improved segmentation model):

1. Restore `server-detect-bases.snapshot.mjs` into `server.mjs` (re-connecting `createBaseSegVision` & `projectDetectionsToBoard` from `src/server/base-seg-vision.mjs`).
2. Re-enable `drawDetectedBasesAndBlackout` in `src/app/runtime/render/runtime-platform-overlay.js` using `projector-blackout-mask.snapshot.js`.
3. Restore the client polling/stabilization loop and UI controls from `figure-detection-controls.snapshot.js` into `src/app/runtime/ui/platform-controls.js` (keeping `#platform-live-camera-switch` in the topbar or placing Figure Detection under a dedicated experimental toggle).
4. Re-run the closed-loop synthetic tests in `test/platform-base-detection-and-align-dirty.test.mjs` and validate physically with both 25–32 mm small miniatures and large 50+ mm models under animated battlemaps.
