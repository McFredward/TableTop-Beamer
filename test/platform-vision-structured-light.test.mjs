// Realistic Scenario Tests:
//   - Synthetic 3D Structured-Light Terrain Scan (Gray-Code stripes + stereo parallax + blind spots)
//   - Zero-Training ArUco Magic Tokens (Auto-scale 4 corners, Rotation Range Dial)
//   - Occlusion-Aware Ghost-Memory Tracking (no flicker/loss when entering camera blind spots!)
//   - Dual-Camera Visibility Fusion (Camera B recovers unit occluded from Camera A)

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  computeStructuredLightTerrainMasks,
  createOcclusionAwareTracker,
  decodeGrayCodeCaptures,
  fuseMultiCameraObservations,
  generateGrayCodePatterns,
  resolveMarkerEffects,
  resolveScaleCornersFromMarkers,
  sampleGrayCodePattern,
} from "../src/app/lib/domain/vision-platform.js";
import { computeBoardOcclusionMasks } from "../src/app/lib/domain/occlusion-geometry.js";
import { followDetectedCount } from "../src/app/runtime/vision/animation-camera-bindings.js";

test("Scenario D: Synthetic 3D Structured-Light Gray-Code scan detects elevated ruin & camera blind spot", () => {
  const cols = 32;
  const rows = 24;
  const camW = 64;
  const camH = 48;
  const { patterns } = generateGrayCodePatterns(cols, rows);
  assert.equal(patterns.length, (5 + 5) * 2, "32x24 grid requires 5 X-bits + 5 Y-bits in pos/neg pairs");

  // Simulate realistic camera observing the table with a 3D ruin occupying projector cols [14..18], rows [10..14].
  // Because the ruin has height z > 0 and stereo baseline between projector and camera, rays hitting the ruin
  // appear shifted in camera X by +4 camera pixels (+0.0625 norm disparity!).
  // Furthermore, camera pixels in cols [19..20] (immediately behind the ruin from camera's viewpoint) are
  // occluded by the ruin wall (camera blind spot -> dark / no contrast).
  const captures = new Map();
  const ambient = 40;
  const projBright = 170;

  for (const pat of patterns) {
    const buf = new Uint8Array(camW * camH);
    for (let cy = 0; cy < camH; cy++) {
      for (let cx = 0; cx < camW; cx++) {
        // Default flat-table projector cell under this camera pixel
        let pCol = Math.floor((cx / camW) * cols);
        let pRow = Math.floor((cy / camH) * rows);

        // Camera blind spot strip behind the ruin (no projector light visible to camera)
        const inCameraBlindStrip = (pCol >= 19 && pCol <= 20 && pRow >= 10 && pRow <= 14);
        if (inCameraBlindStrip) {
          buf[cy * camW + cx] = ambient;
          continue;
        }

        // Ruin roof/wall visible to camera at shifted camera coordinates (parallax shift of +2 projector cells!)
        const onElevatedRuinInCam = (pCol >= 16 && pCol <= 18 && pRow >= 10 && pRow <= 14);
        if (onElevatedRuinInCam) {
          // Ray actually came from projector col (pCol - 2), hitting the elevated building before the floor!
          pCol = pCol - 2;
        }

        const lit = sampleGrayCodePattern(pat, pCol, pRow);
        buf[cy * camW + cx] = ambient + (lit ? projBright : 0);
      }
    }
    captures.set(pat.id, buf);
  }

  const decoded = decodeGrayCodeCaptures({ width: camW, height: camH, cols, rows, captures, minContrast: 20 });
  assert.ok(decoded.validPixels > camW * camH * 0.85, "Most pixels outside blind strip should decode cleanly");

  const masks = computeStructuredLightTerrainMasks({
    decoded,
    flatProjectorToCamera: ([u, v]) => [u, v],
    gridCols: cols,
    gridRows: rows,
    disparityThresholdNorm: 0.02,
    disparityToHeightScale: 100,
  });

  // Check clear floor cell (col=4, row=4): NOT occluded, NOT blind spot
  const clearIdx = 4 * cols + 4;
  assert.equal(masks.projectorGrid.cells[clearIdx], 0, "Clear floor should not be masked");
  assert.equal(masks.cameraBlindSpotGrid.cells[clearIdx], 0, "Clear floor should not be blind spot");

  // Check elevated building projector ray (col=15, row=12 -> decoded at shifted camera col 17): MUST be masked!
  const ruinIdx = 12 * cols + 15;
  assert.equal(masks.projectorGrid.cells[ruinIdx], 1, "Projector ray hitting 3D ruin must be flagged in projectorOcclusionGrid");
  assert.ok(masks.heightGrid.cells[ruinIdx] > 0, "Elevated building cell must record positive height estimate");

  // Check camera blind-spot cell behind the ruin (col=19, row=12): flagged in cameraBlindSpotGrid!
  const blindIdx = 12 * cols + 19;
  assert.equal(masks.cameraBlindSpotGrid.cells[blindIdx], 1, "Blind strip behind ruin must be flagged in cameraBlindSpotGrid");
  assert.ok(masks.stats.occludedProjectorCount > 0);
  assert.ok(masks.stats.blindSpotCount > 0);
});

test("Scenario E: Zero-training ArUco tokens, rotation range dial, Ghost-Memory in blind spots & Dual-Camera fusion", () => {
  const size = { width: 44, height: 30, unit: "in" };
  const wallPoly = [[0.42, 0.44], [0.58, 0.44], [0.58, 0.48], [0.42, 0.48]];
  const camAMasks = computeBoardOcclusionMasks({
    rooms: [{ id: "wall", name: "Center Wall", polygon: wallPoly, meta: { elevation: { height: 6, unit: "in" } } }],
    rigPose: {
      projector: { x: 22, y: 0, z: 60, unit: "in" },
      camera: { x: 22, y: 2, z: 50, unit: "in" }, // North-mounted Camera A: blind zone is SOUTH of wall (~y=0.50..0.54)
    },
    physicalSize: size,
  });
  const camBMasks = computeBoardOcclusionMasks({
    rooms: [{ id: "wall", name: "Center Wall", polygon: wallPoly, meta: { elevation: { height: 6, unit: "in" } } }],
    rigPose: {
      projector: { x: 22, y: 0, z: 60, unit: "in" },
      camera: { x: 22, y: 28, z: 50, unit: "in" }, // South-mounted Camera B: sees south of wall clearly!
    },
    physicalSize: size,
  });

  const bindings = [
    { id: "c-tl", markerId: 0, mode: "scale-corner", corner: "tl" },
    { id: "c-tr", markerId: 1, mode: "scale-corner", corner: "tr" },
    { id: "c-br", markerId: 2, mode: "scale-corner", corner: "br" },
    { id: "c-bl", markerId: 3, mode: "scale-corner", corner: "bl" },
    {
      id: "screen-chip",
      markerId: 10,
      mode: "spawn-stamp",
      stampTemplate: { kind: "circle", radius: 9, unit: "in", color: "#f59e0b", label: '9" SCREEN' },
    },
    {
      id: "range-dial",
      markerId: 11,
      mode: "spawn-stamp",
      stampTemplate: { kind: "circle", radius: 6, unit: "in", color: "#38bdf8", label: '6" MOVE' },
      rotationPresets: [
        { label: '6" MOVE', radius: 6, color: "#38bdf8" },
        { label: '12" SHORT', radius: 12, color: "#22c55e" },
        { label: '18" MID', radius: 18, color: "#f59e0b" },
        { label: '24" LONG', radius: 24, color: "#ef4444" },
      ],
    },
  ];

  // 1. 4 Corner ArUco markers auto-resolve board corners on a blank battlemat
  const corners = resolveScaleCornersFromMarkers([
    { markerId: 0, center: [0.1, 0.1] },
    { markerId: 1, center: [0.9, 0.1] },
    { markerId: 2, center: [0.9, 0.9] },
    { markerId: 3, center: [0.1, 0.9] },
  ], bindings);
  assert.equal(corners.ready, true);
  assert.deepEqual(corners.corners, [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]);

  // 2. Occlusion-Aware Tracker + Ghost Memory
  let t = 1000;
  const tracker = createOcclusionAwareTracker({ clearConfirmFrames: 3, clearConfirmMs: 600, now: () => t });

  // Frame 1: Chip #10 placed right at the edge of Camera A's blind spot behind wall (y=0.52);
  // Chip #11 placed in open field (y=0.80) rotated to 180 deg -> should dial to 18" MID!
  let snap = tracker.update([
    { markerId: 10, center: [0.50, 0.52], rotationDeg: 0, objectHeight: 0.1 },
    { markerId: 11, center: [0.25, 0.80], rotationDeg: 180, objectHeight: 0.1 },
  ], { masks: camAMasks, timestamp: t });

  let fx = resolveMarkerEffects(snap, bindings, t);
  const dialStamp = fx.stamps.find(s => s.id === "marker-stamp-11");
  assert.equal(dialStamp.radius, 18, "Rotating range dial chip to 180° must select 18\" MID preset");
  assert.equal(dialStamp.label, '18" MID');

  // Frames 2..6: Both chips vanish from Camera A (Chip #10 is behind the wall in blind spot; Chip #11 was picked up in open field!)
  for (let i = 0; i < 5; i++) {
    t += 300;
    snap = tracker.update([], { masks: camAMasks, timestamp: t });
  }
  const chip10 = snap.find(s => s.markerId === 10);
  const chip11 = snap.find(s => s.markerId === 11);
  assert.equal(chip10.status, "occluded", "Chip behind 3D wall MUST enter Ghost Memory ('occluded'), never flicker/delete!");
  assert.equal(chip11.status, "removed", "Chip removed in open unobstructed space MUST clear cleanly");

  // Resolved stamp for Ghost-Memory chip stays active (dashed) at last known position!
  fx = resolveMarkerEffects(snap, bindings, t);
  const ghostStamp = fx.stamps.find(s => s.id === "marker-stamp-10");
  assert.ok(ghostStamp, "Occluded chip stamp must remain active via Ghost Memory");
  assert.equal(ghostStamp.trackingStatus, "occluded");
  assert.equal(ghostStamp.dashed, true);

  // 3. Dual-Camera Fusion: Camera B (south side) sees Chip #10 live behind the wall!
  const fused = fuseMultiCameraObservations([
    { cameraId: "cam-north", masks: camAMasks, observations: [] },
    { cameraId: "cam-south", masks: camBMasks, observations: [{ markerId: 10, center: [0.51, 0.525], rotationDeg: 45, confidence: 0.98 }] },
  ]);
  assert.equal(fused.length, 1);
  assert.equal(fused[0].cameraId, "cam-south");
  assert.equal(fused[0].visibleFraction, 1, "South camera has unobstructed view behind the wall");

  // Feeding fused detections brings Chip #10 immediately back to 'visible' with updated pose!
  t += 200;
  snap = tracker.update(fused, { masks: camBMasks, timestamp: t });
  const recovered = snap.find(s => s.markerId === 10);
  assert.equal(recovered.status, "visible");
  assert.deepEqual(recovered.center, [0.51, 0.525]);
});

test("Scenario E2: Existing camera-automation followDetectedCount honors custom occluderClasses & blindSpot callback", () => {
  const inBlindSpot = ([x, y, w, h]) => (x + w / 2) > 0.45 && (y + h / 2) > 0.45;
  const follow = followDetectedCount("unit-token", 0.6, {
    occluderClasses: ["terrain-ruin", "hand"],
    isBoxBlindSpot: inBlindSpot,
  });

  // Establish 1 token at [0.48, 0.48, 0.04, 0.04] (inside blind spot zone)
  const makeFrame = (ts, objects) => ({
    frameId: `${ts}-1-${ts}`,
    coverage: [0, 0, 1, 1],
    objects,
  });
  follow(makeFrame(1000, [{ kind: "unit-token", confidence: 0.9, box: [0.48, 0.48, 0.04, 0.04] }]));
  follow(makeFrame(1400, [{ kind: "unit-token", confidence: 0.9, box: [0.48, 0.48, 0.04, 0.04] }]));
  assert.equal(follow.count(), 1);

  // Token temporarily vanishes in blind spot -> count MUST stay 1 (never falsely drop to 0!)
  for (let ts = 2000; ts <= 5000; ts += 600) {
    follow(makeFrame(ts, []));
  }
  assert.equal(follow.count(), 1, "Blind-spot-aware count observer must not drop count when box is inside blind spot");
});
