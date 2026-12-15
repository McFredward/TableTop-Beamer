// Realistic Scenario Tests: Physical Scale, Parametric Shapes, 3D Projector Shadow Masking,
// Camera Partial/Full Occlusion behind L-Shaped 3D Ruins, Smart Label Clamping, and 2D LoS.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  computeProjectorCoverage,
  formatDistance,
  generateParametricPolygon,
  measureBoardDistance,
  normalizePhysicalSize,
  resolveLayerVisibility,
  toUnit,
  unitToBoard,
} from "../src/app/lib/domain/platform-board.js";
import {
  calibratePoseFromReferenceHeights,
  check2dLineOfSight,
  computeBoardOcclusionMasks,
  evaluateCameraVisibilityAtPoint,
  evaluateShadowImpact,
  findNearestLitPosition,
  isPointInProjectorShadow,
  projectPointShadow,
} from "../src/app/lib/domain/occlusion-geometry.js";

test("Scenario A: 44x30 in wargame table physical unit math, aspect-correct circles & projector coverage", () => {
  const size = normalizePhysicalSize({ width: 44, height: 30, unit: "in" });
  assert.equal(size.width, 44);
  assert.equal(size.height, 30);

  // 40mm objective marker radius = 20mm ≈ 0.7874", plus 3" control ring = 3.7874"
  const markerRadiusIn = toUnit(20, "mm", "in");
  assert.ok(Math.abs(markerRadiusIn - 0.7874) < 0.001);

  // Measure horizontal 9" Deep Strike distance
  const nineInX = unitToBoard(9, "x", size, "in");
  const dist = measureBoardDistance([0.2, 0.5], [0.2 + nineInX, 0.5], size, "in");
  assert.ok(Math.abs(dist.inches - 9.0) < 1e-6);
  assert.ok(Math.abs(dist.cm - 22.86) < 0.01);
  assert.equal(formatDistance(dist.inches, "in"), '9.0"');

  // Parametric 9" circle must have physically equal radius in X and Y despite 44:30 aspect ratio
  const circle = generateParametricPolygon({ kind: "circle", radius: 9, unit: "in", segments: 36 }, [0.5, 0.5], size);
  assert.equal(circle.length, 36);
  for (const pt of circle) {
    const r = measureBoardDistance([0.5, 0.5], pt, size, "in").inches;
    assert.ok(Math.abs(r - 9.0) < 1e-4, `Expected exact 9" radius, got ${r}`);
  }

  // Regression guard: placing a real-unit (9") template on a board WITHOUT physicalSize must NOT blow up to 900% board width!
  const fallbackCircle = generateParametricPolygon({ kind: "circle", radius: 9, unit: "in", segments: 12 }, [0.5, 0.5], null);
  for (const [x, y] of fallbackCircle) {
    assert.ok(Math.abs(x - 0.5) < 0.5 && Math.abs(y - 0.5) < 0.5, `Fallback radius must stay reasonable on board without physicalSize, got [${x}, ${y}]`);
  }

  // Projector coverage: 44x30 fits inside projector with HUD margins on left and right
  const covFit = computeProjectorCoverage([[0.15, 0.08], [0.85, 0.08], [0.85, 0.92], [0.15, 0.92]], size);
  assert.equal(covFit.fullBoardInside, true);
  assert.equal(covFit.overflows, false);
  assert.ok(covFit.hudMargins.left > 8, "Should report physical HUD margin on left");

  // Full 60x44 table overflowing a narrow throw projector reports overflow clearly
  const covOverflow = computeProjectorCoverage([[-0.08, -0.05], [1.08, -0.05], [1.08, 1.05], [-0.08, 1.05]], { width: 60, height: 44, unit: "in" });
  assert.equal(covOverflow.overflows, true);
});

test("Scenario B: Angled ceiling projector + 2-point height calibration + non-convex L-ruin occlusion mask", () => {
  const size = { width: 44, height: 30, unit: "in" };
  // Realistic short-throw ceiling projector mounted slightly behind the north edge (y = -8"), 65" above table
  const trueProjector = { x: 22, y: -8, z: 65, unit: "in" };

  // Simulate user placing a 4" calibration box at 3 table locations and clicking its projected roof shadow corner
  const refFloors = [[0.2, 0.3], [0.8, 0.35], [0.55, 0.75]];
  const samples = refFloors.map(floorPoint => ({
    floorPoint,
    shadowPoint: projectPointShadow(floorPoint, 4, "in", trueProjector, size),
    height: 4,
    heightUnit: "in",
  }));
  const solved = calibratePoseFromReferenceHeights(samples, size);
  assert.ok(solved, "3D rig pose should solve cleanly from reference height samples");
  assert.ok(Math.abs(solved.x - trueProjector.x) < 0.02, `Expected x≈22, got ${solved.x}`);
  assert.ok(Math.abs(solved.y - trueProjector.y) < 0.02, `Expected y≈-8, got ${solved.y}`);
  assert.ok(Math.abs(solved.z - trueProjector.z) < 0.02, `Expected z≈65, got ${solved.z}`);
  assert.ok(solved.rmsError < 0.01);

  // Build a non-convex 5"-tall L-shaped wargame ruin near center (in normalized board coordinates)
  // Top bar: x in [0.40, 0.62], y in [0.35, 0.42]; Left wing: x in [0.40, 0.47], y in [0.35, 0.60]
  const lRuinPoly = [
    [0.40, 0.35],
    [0.62, 0.35],
    [0.62, 0.42],
    [0.47, 0.42],
    [0.47, 0.60],
    [0.40, 0.60],
  ];
  // Camera mounted centrally (nadir) at (22", 15", 65"), slightly behind projector
  const rigPose = {
    projector: trueProjector,
    camera: { x: 22, y: 15, z: 65, unit: "in" },
  };
  const masks = computeBoardOcclusionMasks({
    rooms: [{
      id: "ruin-l1",
      name: "Central L-Ruin",
      polygon: lRuinPoly,
      meta: { elevation: { height: 5, unit: "in", occludesFloor: true, blocksLoS: true } },
    }],
    rigPose,
    physicalSize: size,
  });

  // 1. Floor point IN FRONT of the ruin (north of y=0.35, closer to projector at y=-8") must NOT be masked!
  assert.equal(isPointInProjectorShadow([0.50, 0.28], masks), false, "Front floor must stay fully lit");

  // 2. Floor point BEHIND the top wall of the ruin (south of y=0.42, in projector ray shadow!) MUST be masked
  // Projector is at y=-8" (norm -0.267); ruin top wall at y=0.42 (12.6") casts shadow south by:
  // deltaY = 5/(65-5) * (12.6 - (-8)) = 1.717" (~0.057 norm) => up to y ≈ 0.477!
  assert.equal(isPointInProjectorShadow([0.55, 0.45], masks), true, "Floor right behind 5\" wall must be masked so floor FX never bleed onto the wall/roof");

  // 3. Floor point in the open lower-right pocket of the L-ruin, PAST the shadow of the top wall (x=0.56, y=0.56),
  // must NOT be falsely masked (proves non-convex sweep avoids convex-hull over-masking!)
  assert.equal(isPointInProjectorShadow([0.56, 0.56], masks), false, "Concave inner courtyard beyond shadow must remain lit");

  // 4. Smart Label Clamping: label placed at shadowed point [0.55, 0.45] shifts cleanly to a lit point
  const clamped = findNearestLitPosition([0.55, 0.45], masks);
  assert.equal(clamped.shifted, true);
  assert.equal(isPointInProjectorShadow(clamped.point, masks), false, "Smart-clamped label must land on lit floor");

  // 5. Shadow Advisor flags an objective placed directly in the ruin's shadow
  const advice = evaluateShadowImpact(masks, [
    { id: "obj-1", label: "Center Objective", point: [0.55, 0.45] },
    { id: "obj-2", label: "Open Objective", point: [0.15, 0.50] },
  ]);
  assert.equal(advice.hasWarnings, true);
  assert.equal(advice.warningCount, 1);
  assert.equal(advice.warnings[0].id, "obj-1");
  assert.equal(advice.warnings[0].projectorShadowed, true);

  // 6. 2D Footprint Line-of-Sight check across the L-ruin
  const losBlocked = check2dLineOfSight([0.30, 0.48], [0.58, 0.48], masks.losBlockers);
  assert.equal(losBlocked.clear, false, "LoS crossing left ruin wing should be blocked");
  const losClear = check2dLineOfSight([0.20, 0.20], [0.80, 0.20], masks.losBlockers);
  assert.equal(losClear.clear, true, "Open firing lane north of ruin should be clear");
});

test("Scenario C: Angled camera partial vs full occlusion of miniatures & floor tokens behind 3D wall", () => {
  const size = { width: 44, height: 30, unit: "in" };
  // Camera mounted angled toward north edge (x=22", y=3", z=55")
  const rigPose = {
    projector: { x: 22, y: 0, z: 60, unit: "in" },
    camera: { x: 22, y: 3, z: 55, unit: "in" },
  };
  // Tall 6" wall spanning center horizontally: y in [0.46, 0.50] (13.8" to 15")
  // Camera shadow behind south edge (y=15") extends south by 6/(55-6)*(15-3) = 1.47" (to y ≈ 16.47", norm 0.549)
  const wallPoly = [[0.35, 0.46], [0.65, 0.46], [0.65, 0.50], [0.35, 0.50]];
  const masks = computeBoardOcclusionMasks({
    rooms: [{ id: "tall-wall", name: "Bastion Wall", polygon: wallPoly, meta: { elevation: { height: 6, unit: "in" } } }],
    rigPose,
    physicalSize: size,
  });

  // Point right behind the wall at y = 0.535 (16.05", 1.05" south of wall)
  const behindWall = [0.50, 0.535];

  // Flat ArUco floor chip (0.1" tall) is COMPLETELY hidden from camera
  const chipVis = evaluateCameraVisibilityAtPoint(behindWall, masks, { objectHeight: 0.1 });
  assert.equal(chipVis.occluded, true);
  assert.equal(chipVis.visibleFraction, 0);

  // Infantry miniature (1.3" tall) tucked tightly behind a 6" wall: remaining height 4.7" casts shadow 1.15" > 1.05" -> still fully occluded!
  const infantryVis = evaluateCameraVisibilityAtPoint(behindWall, masks, { objectHeight: 1.3 });
  assert.equal(infantryVis.occluded, true);

  // Tall dreadnought/walker (3.5" tall) at same spot: remaining wall height 2.5" casts only ~0.57" shadow < 1.05" -> PARTIALLY visible!
  const walkerVis = evaluateCameraVisibilityAtPoint(behindWall, masks, { objectHeight: 3.5 });
  assert.equal(walkerVis.occluded, false);
  assert.equal(walkerVis.partial, true);
  assert.ok(walkerVis.visibleFraction > 0 && walkerVis.visibleFraction < 1);

  // Unit far in the open (y = 0.75) is 100% visible
  const openVis = evaluateCameraVisibilityAtPoint([0.50, 0.75], masks, { objectHeight: 1.3 });
  assert.equal(openVis.occluded, false);
  assert.equal(openVis.partial, false);
  assert.equal(openVis.visibleFraction, 1);
});

test("Scenario C2: Role-scoped board layers (GM-only Fog of War / hidden traps vs Player view)", () => {
  const layers = [
    { id: "map", name: "Map", visibleOnProjector: true, visibleOnDashboard: true, renderPlane: "floor" },
    { id: "gm-traps", name: "GM Traps", visibleOnProjector: false, visibleOnDashboard: true, renderPlane: "overlay", roles: ["gm"] },
    { id: "fog", name: "Fog of War", visibleOnProjector: true, visibleOnDashboard: true, renderPlane: "overlay" },
  ];
  const gmVis = resolveLayerVisibility(layers, { surface: "dashboard", clientRole: "gm" });
  const playerVis = resolveLayerVisibility(layers, { surface: "dashboard", clientRole: "player-a" });
  const projVis = resolveLayerVisibility(layers, { surface: "projector" });

  assert.equal(gmVis.get("gm-traps").visible, true, "GM sees hidden traps on dashboard");
  assert.equal(playerVis.get("gm-traps").visible, false, "Players cannot see GM-only traps on their phones");
  assert.equal(projVis.get("gm-traps").visible, false, "Projector never projects GM-only traps");
  assert.equal(projVis.get("fog").visible, true, "Projector projects Fog of War");
});
