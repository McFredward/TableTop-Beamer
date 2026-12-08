import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import test from "node:test";
import { createProjectionObjects } from "../src/server/projection-objects.mjs";
import { alignProjectionObjectToDock, boardPointAtProjection, cameraPointOnProjector, normalizeProjectionObject,
  placeProjectionObjectPose, projectionObjectBounds, projectionObjectCorners,
  resolveProjectionObjectDock } from "../src/app/lib/domain/projection-objects.js";

const surface = [
  [[0.10, 0.10, 0, 0], [0.90, 0.10, 1, 0], [0.90, 0.90, 1, 1]],
  [[0.10, 0.10, 0, 0], [0.90, 0.90, 1, 1], [0.10, 0.90, 0, 1]],
];
const room = { id: "car", polygon: [[0.8, 0.8], [0.9, 0.8], [0.9, 0.9], [0.8, 0.9]],
  meta: { projectionObject: { camera: { modelId: "test", className: "cart", minConfidence: 0.7 } } } };

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "ttb-projection-objects-"));
  const file = join(dir, "placements.json");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const time = 1796000000000;
  const published = [];
  const args = { file, getRooms: () => [room], publish: frame => published.push(frame), now: () => time };
  return { file, time, published, args, objects: createProjectionObjects(args) };
}

async function persisted(file, condition) {
  for (let attempt = 0; attempt < 50; attempt++) {
    try { if (condition(JSON.parse(await readFile(file, "utf8")))) return; } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await wait(10);
  }
  assert.fail("Object data was not persisted");
}

test("a manual drag is exclusive, projects one outline, cancels cleanly and persists the dropped position", async t => {
  const { file, published, args, objects } = await setup(t);
  const event = { boardId: "fixture", roomId: room.id, center: [0.85, 0.85] };
  const drag = (owner, phase, center = event.center) => objects.drag(owner, "fixture", { ...event, phase, center });
  drag("owner", "start");
  drag("other", "start", [0.5, 0.5]);
  drag("other", "move", [0.5, 0.5]);
  assert.deepEqual(published.at(-1).drag.center, event.center);
  drag("owner", "move", [0.25, 0.4]);
  assert.deepEqual(published.at(-1).drag.center, [0.25, 0.4]);
  objects.cancelDrag("owner");
  assert.equal(published.at(-1).drag, null);
  assert.equal(published.at(-1).centers.car, undefined);

  drag("owner", "start");
  drag("owner", "end", [0.25, 0.4]);
  assert.equal(published.at(-1).drag, null);
  assert.deepEqual(published.at(-1).centers.car, [0.25, 0.4]);
  await persisted(file, data => data.fixture.centers.car[0] === 0.25);
  const reloaded = createProjectionObjects(args);
  assert.deepEqual(reloaded.frame("fixture").centers.car, [0.25, 0.4]);
  assert.ok(reloaded.exportRoom("fixture", room).polygon[0][0] < 0.22);
});

test("camera placement requires coverage and repeated observations, and a manual drop takes control", async t => {
  const { file, time, objects } = await setup(t);
  objects.follow("fixture", room.id, true);
  assert.equal(objects.frame("fixture").automations.length, 0);
  assert.equal(cameraPointOnProjector(surface, [0.99, 0.5]), null);
  objects.rememberSurface("fixture", surface);
  await persisted(file, data => data.fixture.surface.length === 2);
  objects.follow("fixture", room.id, true);
  const observe = (offset, x = 0.4) => objects.observe("fixture", {
    frameId: `${time + offset}-1-1`, modelId: "test", classes: ["cart"],
    objects: [{ kind: "cart", confidence: 0.94, box: [x, 0.4, 0.2, 0.2] }],
  });
  observe(-3000, 0.95);
  observe(-2000);
  assert.equal(objects.frame("fixture").centers.car, undefined);
  observe(-1000);
  assert.deepEqual(objects.frame("fixture").centers.car, [0.5, 0.5]);
  assert.deepEqual(objects.frame("fixture").tracked, ["car"]);

  const drag = { boardId: "fixture", roomId: room.id, center: [0.35, 0.55] };
  objects.drag("manual", "fixture", { ...drag, phase: "start" });
  objects.drag("manual", "fixture", { ...drag, phase: "end" });
  observe(0);
  assert.deepEqual(objects.frame("fixture").centers.car, drag.center);
  assert.deepEqual(objects.frame("fixture").automations, []);
  await persisted(file, data => data.fixture.centers.car?.[0] === drag.center[0]);
});

test("editing a dock previews only an outline and never persists a loose object's position", async t => {
  const { objects, published } = await setup(t);
  const drag = { boardId: "fixture", roomId: room.id, center: [0.35, 0.55], previewOnly: true };
  objects.drag("manual", "fixture", { ...drag, phase: "start" });
  assert.equal(published.at(-1).drag.previewOnly, true);
  objects.drag("manual", "fixture", { ...drag, center: [0.4, 0.5], phase: "move" });
  assert.deepEqual(published.at(-1).drag.center, [0.4, 0.5]);
  objects.drag("manual", "fixture", { ...drag, phase: "end", previewOnly: false });
  assert.deepEqual(published.at(-1).boardPlacements, {});
  assert.equal(published.at(-1).drag, null);
});

test("board-relative objects snap outside the board and export placement separately from the original start", async t => {
  const { file, args, published } = await setup(t);
  const at = [0.51, 1.07];
  const imageSrc = "/resources/projection-objects/tile.png";
  const docked = {
    id: "platform",
    polygon: [[0.10, 1], [0.24, 1], [0.24, 1.14], [0.10, 1.14]],
    meta: { projectionObject: normalizeProjectionObject({
      space: "board", imageSrc, defaultDock: "first",
      docks: [{ id: "first", at: [0.17, 1.07] }, { id: "second", label: "Second", at, radius: [0.04, 0.06] }],
    }) },
  };
  const objects = createProjectionObjects({ ...args, getRooms: () => [docked] });
  const drag = (phase, center) => objects.drag("owner", "fixture", { boardId: "fixture", roomId: docked.id, phase, center });
  drag("start", [0.17, 1.07]);
  drag("move", [0.52, 1.095]);
  assert.equal(published.at(-1).drag.dockId, "second");
  assert.deepEqual(published.at(-1).drag.center, at);
  drag("end", [0.52, 1.095]);
  await persisted(file, data => data.fixture.boardPlacements.platform.dockId === "second");
  const exported = objects.exportRoom("fixture", docked);
  assert.equal(exported.meta.projectionObject.defaultDock, "first");
  assert.equal(exported.meta.projectionObject.imageSrc, imageSrc);
  assert.deepEqual(exported.meta.projectionObject.placement, { center: at, dockId: "second" });
  assert.ok(exported.polygon.every(([, y]) => y >= 1));

  drag("start", at);
  drag("end", [0.63, 1.10]);
  await persisted(file, data => data.fixture.boardPlacements.platform.dockId === null);
  assert.deepEqual(published.at(-1).boardPlacements.platform.center, [0.63, 1.10]);

  docked.meta.projectionObject = normalizeProjectionObject({ ...docked.meta.projectionObject, snapEnabled: false });
  const nearDock = [0.52, 1.095];
  drag("start", at);
  drag("move", nearDock);
  assert.deepEqual(published.at(-1).drag.center, nearDock);
  assert.equal(published.at(-1).drag.dockId, null);
  drag("end", nearDock);
  await persisted(file, data => data.fixture.boardPlacements.platform.center[0] === nearDock[0]);
  const unsnapped = objects.exportRoom("fixture", docked).meta.projectionObject;
  assert.deepEqual(unsnapped.placement, { center: nearDock, dockId: null });
  assert.equal(unsnapped.snapEnabled, false);
  assert.equal(unsnapped.docks.length, 2);
});

test("dashboard coordinates invert an angled projector mapping beyond the board", () => {
  const remap = (x, y) => ({ x: 0.08 + 0.82 * x - 0.04 * y, y: 0.06 + 0.035 * x + 0.73 * y });
  const actual = [0.83, 1.08];
  const { x, y } = remap(...actual);
  const recovered = boardPointAtProjection(remap, [x, y]);
  assert.ok(recovered.every((value, i) => Math.abs(value - actual[i]) < 1e-6));
});

test("the calibrated outline meets the dock edge on preview and drop as profiles change", async t => {
  const { args, file, published } = await setup(t);
  const dock = { id: "lower", at: [0.51, 1.07], radius: [0.04, 0.02], alignEdge: "top" };
  const tile = {
    id: "platform",
    polygon: [[0.10, 1], [0.24, 1], [0.24, 1.14], [0.10, 1.14]],
    meta: { projectionObject: { space: "board", docks: [dock] } },
  };
  const objects = createProjectionObjects({ ...args, getRooms: () => [tile] });
  const boardId = "fixture";
  const center = [0.51, 1.19];
  const aspect = 1.5;
  for (const [name, top] of [["wide", 1.09], ["narrow", 1.11]]) {
    const corners = [[0.455, top], [0.595, top], [0.595, 1.27], [0.455, 1.27]];
    const outline = [[0.46, top + 0.005], [0.59, top + 0.01], [0.595, 1.27], [0.455, 1.27]];
    const object = { roomId: tile.id, center, corners, outline, aspect, rotationDeg: 0 };
    objects.activateProfile(boardId, name, null, { objects: [object] });
    const shape = objects.frame(boardId).shapes[tile.id];
    const resolved = resolveProjectionObjectDock(tile, dock, shape);
    assert.ok(Math.abs(resolved.at[0] - 0.495) < 1e-8);
    assert.ok(Math.abs(resolved.at[1] - (1 + center[1] - top - 0.005)) < 1e-8);
    const event = { boardId, roomId: tile.id, center: resolved.at, rotationDeg: 16, aspect };
    objects.drag("owner", boardId, { ...event, phase: "start" });
    const preview = published.at(-1).drag;
    assert.deepEqual(preview.center, resolved.at);
    assert.equal(preview.dockId, dock.id);
    const pose = { ...shape, ...preview };
    const bounds = projectionObjectBounds(placeProjectionObjectPose(tile.polygon, pose, "board"));
    assert.ok(Math.abs(bounds.top - 1) < 1e-8, JSON.stringify(bounds));
    objects.drag("owner", boardId, { ...event, phase: "end" });
    const placement = published.at(-1).boardPlacements[tile.id];
    assert.deepEqual(placement.center, preview.center);
    await persisted(file, data => data.fixture.boardPlacements[tile.id].center[1] === placement.center[1]);
  }
});

test("dock correction follows the configured edge and angle for any movable object", () => {
  const tile = { ...room, meta: { projectionObject: { space: "board" } } };
  const dock = { at: [0.6, 0.6], alignEdge: "left", rotationDeg: 90 };
  const shape = { aspect: 1.5, localCorners: [[-0.09, -0.05], [0.07, -0.05], [0.07, 0.05], [-0.09, 0.05]] };
  const resolved = resolveProjectionObjectDock(tile, dock, shape);
  const bounds = projectionObjectBounds(placeProjectionObjectPose(tile.polygon,
    { ...shape, center: resolved.at, rotationDeg: resolved.rotationDeg }, "board"));
  assert.ok(Math.abs(resolved.at[0] - dock.at[0]) < 1e-8);
  assert.ok(Math.abs(bounds.top - 0.525) < 1e-8);
});

test("auto calibration keeps a board and restores the default of an unobserved artwork object", async t => {
  const { args, file } = await setup(t);
  const dock = { id: "default", at: [0.17, 1.07] };
  const lift = { ...room, meta: { projectionObject: { space: "board", camera: { artwork: true },
    defaultDock: dock.id, docks: [dock] } } };
  const other = { ...lift, id: "other" };
  const getRooms = () => [lift, other];
  const objects = createProjectionObjects({ ...args, getRooms });
  const center = [0.8, 1.15], aspect = 1.5, rotationDeg = 0;
  const corners = [[0.75, 1.1], [0.85, 1.1], [0.85, 1.2], [0.75, 1.2]];
  const measured = roomId => ({ roomId, center, corners, aspect, rotationDeg });
  objects.activateProfile("fixture", "previous", null, { surface, objects: [measured(lift.id)] }, { applyPlacement: true });
  assert.deepEqual(objects.frame("fixture").boardPlacements[lift.id].center, center);
  const calibration = objects.profileCalibration("fixture", { surface, objects: [measured(other.id)] });
  const before = objects.frame("fixture");
  const preview = objects.calibrationPreview("fixture", calibration);
  assert.deepEqual(objects.frame("fixture"), before);
  objects.activateProfile("fixture", "autocalibrated", null, calibration, { applyPlacement: true });
  const frame = objects.frame("fixture");
  assert.deepEqual(preview.boardPlacements, frame.boardPlacements);
  assert.deepEqual({ ...preview.shapes }, frame.shapes);
  assert.equal(frame.calibrated, true);
  assert.equal(frame.shapes[lift.id], undefined);
  assert.deepEqual(frame.boardPlacements[lift.id], { dockId: dock.id, center: dock.at });
  assert.deepEqual(frame.boardPlacements[other.id].center, center);
  await persisted(file, data => data.fixture.boardPlacements[lift.id].dockId === dock.id);
});

test("a manual window edits one object's contour independently and reloads with its profile", async t => {
  const { args, file, published } = await setup(t);
  const tile = { ...room, meta: { projectionObject: { space: "board" } } };
  const objects = createProjectionObjects({ ...args, getRooms: () => [tile] });
  const boardId = "fixture";
  objects.activateProfile(boardId, "original", null, { surface });
  const corners = [[0.56, 1.03], [0.72, 1.02], [0.74, 1.18], [0.55, 1.15]];
  const outline = [[0.57, 1.045], [0.71, 1.03], [0.728, 1.176], [0.558, 1.142]];
  const center = [0.65, 1.07], aspect = 1.5, rotationDeg = 19;
  const edit = { roomId: tile.id, center, corners, outline, aspect, rotationDeg };
  assert.equal(objects.editAlignment(boardId, { ...edit, outline: [outline[0], outline[2], outline[1], outline[3]] }), false);
  assert.equal(objects.editAlignment(boardId, edit), true);
  assert.equal(published.at(-1).alignmentDirty, true);
  assert.deepEqual(published.at(-1).alignmentPlacements[tile.id], { center, rotationDeg, aspect, dockId: null });
  const draft = objects.alignmentDraft(boardId);
  assert.deepEqual(draft, [edit]);
  objects.discardAlignment(boardId);
  assert.deepEqual(objects.alignmentDraft(boardId), []);
  assert.equal(published.at(-1).shapes[tile.id], undefined);
  const saved = objects.profileCalibration(boardId, { surface, objects: draft });
  objects.rememberAlignment(boardId, draft);
  objects.activateProfile(boardId, "edited", null, saved);
  const fixed = objects.frame(boardId).shapes[tile.id];
  assert.equal(objects.frame(boardId).alignmentDirty, false);
  const restored = placeProjectionObjectPose(tile.polygon, { ...fixed, center, rotationDeg }, "board");
  assert.ok(restored.every(([x, y], i) => Math.hypot(x - outline[i][0], y - outline[i][1]) < 1e-8));
  assert.ok(objects.frame(boardId).calibrated);
  await persisted(file, data => data.fixture.boardPlacements[tile.id].center[0] === center[0]);
});

test("the rotation of an outside dock is applied on preview, drop and export", async t => {
  const { file, args, published } = await setup(t);
  const at = [0.51, 1.07];
  const docked = {
    id: "platform",
    polygon: [[0.10, 1], [0.24, 1], [0.24, 1.14], [0.10, 1.14]],
    meta: { projectionObject: normalizeProjectionObject({ space: "board",
      docks: [{ id: "dock", at, rotationDeg: -35 }] }) },
  };
  const objects = createProjectionObjects({ ...args, getRooms: () => [docked] });
  const drag = (phase, center) => objects.drag("owner", "fixture", {
    boardId: "fixture", roomId: docked.id, phase, center, rotationDeg: 61, aspect: 1.5,
  });
  const near = [0.52, 1.08];
  drag("start", near);
  assert.deepEqual(published.at(-1).drag.center, at);
  assert.equal(published.at(-1).drag.rotationDeg, -35);
  drag("move", [0.63, 1.1]);
  assert.equal(published.at(-1).drag.rotationDeg, 61);
  drag("end", near);
  const placement = { center: at, dockId: "dock", rotationDeg: -35, aspect: 1.5 };
  await persisted(file, data => data.fixture.boardPlacements.platform.rotationDeg === -35);
  const reloaded = createProjectionObjects(args);
  assert.deepEqual(reloaded.frame("fixture").boardPlacements.platform, placement);
  const exported = normalizeProjectionObject(objects.exportRoom("fixture", docked).meta.projectionObject);
  assert.deepEqual(exported.placement, placement);
  assert.equal(exported.docks[0].rotationDeg, -35);
});

test("artwork tracking follows a movable room without a model or fixed dock", async t => {
  const { args, file, time } = await setup(t);
  const room = {
    id: "tile", polygon: [[0.10, 1], [0.24, 1], [0.24, 1.14], [0.10, 1.14]],
    meta: { projectionObject: normalizeProjectionObject({ space: "board", camera: { artwork: true },
      imageSrc: "/resources/projection-objects/tile.png", defaultDock: "first",
      docks: [{ id: "first", at: [0.17, 1.07] }] }) },
  };
  const objects = createProjectionObjects({ ...args, getRooms: () => [room] });
  objects.syncCamera("fixture");
  assert.deepEqual(objects.bindings("fixture"), [{ roomId: "tile", artwork: true }]);
  function observe(offset, boardCenter, cameraCenter) {
    objects.observeArtwork("fixture", `${time + offset}-1-1`, [{ roomId: "tile", boardCenter, cameraCenter }]);
  }
  observe(-700, [0.58, 1.09]);
  assert.equal(objects.frame("fixture").tracked.length, 0);
  observe(-600, [0.59, 1.09]);
  assert.deepEqual(objects.frame("fixture").boardCenters.tile, [0.585, 1.09]);
  observe(-500);
  assert.deepEqual(objects.frame("fixture").boardCenters.tile, [0.585, 1.09]);
  const drag = (phase, center) => objects.drag("manual", "fixture", { boardId: "fixture", roomId: "tile", phase, center });
  drag("start", [0.59, 1.09]);
  drag("end", [0.64, 1.09]);
  assert.deepEqual(objects.frame("fixture").automations, ["tile"]);
  assert.equal(objects.frame("fixture").tracked.length, 0);
  observe(-400, [0.72, 1.08]);
  observe(-300, [0.72, 1.08]);
  assert.deepEqual(objects.frame("fixture").boardCenters.tile, [0.72, 1.08]);

  objects.rememberSurface("fixture", surface, [{ roomId: "tile", center: [0.69, 1.09] }]);
  objects.syncCamera("fixture");
  assert.deepEqual(objects.frame("fixture").boardPlacements.tile, { center: [0.69, 1.09], dockId: null });
  assert.deepEqual(objects.frame("fixture").tracked, []);
  await persisted(file, data => data.fixture.boardPlacements.tile.center[0] === 0.69);
  const grid = { srcXs: [0, 1], srcYs: [0, 1], points: [
    { row: 0, col: 0, x: 0, y: 0 }, { row: 0, col: 1, x: 1, y: 0 },
    { row: 1, col: 0, x: 0, y: 1 }, { row: 1, col: 1, x: 1, y: 1 },
  ] };
  objects.activateProfile("fixture", "projection", grid, { surface });
  observe(-200, [0.70, 1.09], [0.76, 0.80]);
  observe(-100, [0.70, 1.09], [0.76, 0.80]);
  assert.deepEqual(objects.frame("fixture").tracked, ["tile"]);
  assert.ok(Math.abs(objects.frame("fixture").boardCenters.tile[0] - 0.825) < 1e-10);
  objects.disableCamera();
  assert.deepEqual(objects.frame("fixture").automations, []);
  assert.deepEqual(objects.frame("fixture").boardPlacements.tile.center, [0.69, 1.09]);
});

test("manual and camera rotations preserve the object's orientation across round-trips", async t => {
  const { args, file, time } = await setup(t);
  const room = {
    id: "tile", polygon: [[0.10, 1], [0.24, 1], [0.24, 1.14], [0.10, 1.14]],
    meta: { projectionObject: normalizeProjectionObject({ space: "board", camera: { artwork: true },
      imageSrc: "/resources/projection-objects/tile.png", docks: [{ id: "first", at: [0.17, 1.07], alignEdge: "top" }] }) },
  };
  const objects = createProjectionObjects({ ...args, getRooms: () => [room] });
  const rotation = { center: [0.4, 1.14], rotationDeg: 90, aspect: 1.5 };
  for (const phase of ["start", "end"]) objects.drag("viewer", "fixture", {
    ...rotation, boardId: "fixture", roomId: "tile", phase, rotate: true,
  });
  const recorded = { ...rotation, dockId: null };
  assert.deepEqual(objects.frame("fixture").boardPlacements.tile, recorded);
  await persisted(file, data => data.fixture.boardPlacements.tile.rotationDeg === 90);
  const copy = objects.exportRoom("fixture", room);
  assert.deepEqual(normalizeProjectionObject(copy.meta.projectionObject).placement, recorded);
  const bounds = projectionObjectBounds(placeProjectionObjectPose(copy.polygon, recorded, "board"));
  assert.ok(Math.abs(bounds.bottom - bounds.top - 0.21) < 1e-8);
  assert.ok(Math.abs(bounds.right - bounds.left - 0.14 / 1.5) < 1e-8);

  objects.syncCamera("fixture");
  function read(first, angle) {
    const corners = projectionObjectCorners(room.polygon, { ...rotation, rotationDeg: angle }, "board");
    for (const offset of [first, first + 100]) objects.observeArtwork("fixture", `${time + offset}-1-1`,
      [{ roomId: "tile", boardCenter: rotation.center, boardCorners: corners, boardAspect: rotation.aspect }]);
    return corners;
  }
  read(-400, 0);
  const turned = read(-200, 90);
  const estimate = objects.frame("fixture").poses.tile;
  assert.equal(estimate.rotationDeg, 90);
  assert.equal(estimate.corners, undefined);
  assert.ok(Math.hypot(...estimate.center.map((value, i) => value - rotation.center[i])) < 1e-8);

  const nearby = { center: [0.179, 1.082],
    corners: [[0.109, 1.012], [0.249, 1.012], [0.249, 1.152], [0.109, 1.152]] };
  const aligned = alignProjectionObjectToDock(room, nearby);
  assert.equal(aligned.center[0], nearby.center[0]);
  assert.ok(Math.abs(aligned.corners[0][1] - 1) < 1e-8);
  const free = { ...nearby, center: rotation.center, corners: turned };
  assert.equal(alignProjectionObjectToDock(room, free), free);
});

test("profile geometry stays fixed through noisy detections and returns when the profile is reloaded", async t => {
  const { args, file, time } = await setup(t);
  const room = {
    id: "tile", polygon: [[0.10, 1], [0.24, 1], [0.24, 1.14], [0.10, 1.14]],
    meta: { projectionObject: normalizeProjectionObject({ space: "board", camera: { artwork: true },
      imageSrc: "/resources/projection-objects/tile.png" }) },
  };
  const objects = createProjectionObjects({ ...args, getRooms: () => [room] });
  const center = [0.4, 1.14], aspect = 1.5;
  const measured = [[0.322, 1.073], [0.482, 1.076], [0.468, 1.211], [0.328, 1.219]];
  const outline = [[0.326, 1.072], [0.481, 1.077], [0.465, 1.213], [0.324, 1.223]];
  const trackingCorners = [[0.343, 1.084], [0.470, 1.082], [0.458, 1.195], [0.341, 1.200]];
  const id = "fixture";
  const profile = objects.profileCalibration(id, {
    objects: [{ roomId: room.id, center, corners: measured, outline, trackingCorners, aspect }],
  });
  const alternate = objects.profileCalibration(id, { objects: [{ roomId: room.id, center, corners:
    [[0.33, 1.07], [0.47, 1.07], [0.47, 1.21], [0.33, 1.21]], aspect }] });
  objects.activateProfile(id, "measured", null, profile, { applyPlacement: true });
  const staticShape = objects.frame(id).shapes.tile;
  const placed = placeProjectionObjectPose(room.polygon, { ...staticShape, center }, "board");
  assert.ok(placed.every(([x, y], i) => Math.hypot(x - outline[i][0], y - outline[i][1]) < 1e-8));
  objects.syncCamera(id);
  let timestamp = time - 2000;
  function observe(pose, jitter = 0, scale = 1) {
    const corners = projectionObjectCorners(room.polygon, { ...pose, localCorners: staticShape.localTrackingCorners }, "board");
    const warped = corners.map(([x, y]) => [pose.center[0] + (x - pose.center[0]) * scale + jitter,
      pose.center[1] + (y - pose.center[1]) * scale - jitter]);
    objects.observeArtwork(id, `${timestamp += 100}-1-1`, [{
      roomId: room.id, boardCenter: pose.center, boardCorners: warped, boardAspect: aspect,
    }]);
  }
  const upright = { center, rotationDeg: 0, aspect };
  observe(upright);
  observe(upright);
  const stable = objects.frame(id).poses.tile;
  assert.ok(Math.hypot(...stable.center.map((value, i) => value - center[i])) < 1e-8);
  for (const jitter of [-0.001, 0.0007, 0.0015, -0.0013, 0.0011]) observe({ ...upright, rotationDeg: jitter * 400 }, jitter, 1.03);
  assert.deepEqual(objects.frame(id).poses.tile, stable);

  const rotated = { center: [0.63, 1.19], rotationDeg: 41, aspect };
  observe(rotated, -0.001, 1.02);
  observe(rotated, 0.001, 0.98);
  const frame = objects.frame(id);
  assert.ok(Math.abs(frame.poses.tile.rotationDeg - 41) < .05);
  assert.ok(Math.hypot(frame.poses.tile.center[0] - 0.63, frame.poses.tile.center[1] - 1.19) < .001);
  assert.equal(frame.poses.tile.corners, undefined);
  assert.deepEqual(frame.shapes.tile, staticShape);
  objects.activateProfile(id, "alternate", null, alternate);
  assert.notDeepEqual(objects.frame(id).shapes.tile, staticShape);
  objects.activateProfile(id, "measured", null, profile);
  assert.deepEqual(objects.frame(id).shapes.tile, staticShape);
  assert.deepEqual(JSON.parse(JSON.stringify(profile)).objects[0].corners, measured);
  assert.deepEqual(profile.objects[0].trackingCorners, trackingCorners);
  await persisted(file, data => data.fixture.boardPlacements.tile.center[0] === center[0]);
});

test("camera dock snap and deadbands prevent jitter and fire onMove only on real dock/position changes", async t => {
  const { args, time } = await setup(t);
  const moves = [];
  const room = {
    id: "elevator",
    polygon: [[0.115, 1], [0.256, 1], [0.256, 1.1455], [0.115, 1.1455]],
    meta: {
      projectionObject: normalizeProjectionObject({
        space: "board",
        imageSrc: "/resources/projection-objects/elevator.jpg",
        camera: { artwork: true, snapToDocks: true, positionDeadband: 0.015, rotationDeadbandDeg: 4.5 },
        docks: [
          { id: "s-01", label: "S-01", at: [0.1855, 1.07275], radius: [0.072, 0.072], alignEdge: "top" },
          { id: "s-02", label: "S-02", at: [0.512, 1.07275], radius: [0.072, 0.072], alignEdge: "top" },
          { id: "s-03", label: "S-03", at: [0.83, 1.07275], radius: [0.072, 0.072], alignEdge: "top" },
        ],
        defaultDock: "s-01",
      }),
    },
  };
  const objects = createProjectionObjects({ ...args, getRooms: () => [room], onMove: event => moves.push(event) });
  objects.syncCamera("fixture");
  let ts = time - 3000;
  function send(center, rotationDeg = 0) {
    const corners = projectionObjectCorners(room.polygon, { center, rotationDeg, aspect: 1.5 }, "board");
    objects.observeArtwork("fixture", `${ts += 150}-1-1`, [
      { roomId: "elevator", boardCenter: center, boardCorners: corners, boardAspect: 1.5 },
    ]);
  }

  // Initial detection at S-01 (same as defaultDock) -> snaps flush to S-01, no spurious move trigger.
  send([0.194, 1.084], 2.8);
  send([0.192, 1.081], -2.2);
  const s01Pose = objects.frame("fixture").poses.elevator;
  assert.deepEqual(s01Pose.center, [0.1855, 1.07275]);
  assert.equal(s01Pose.rotationDeg, 0);
  assert.equal(moves.length, 0);

  // Jitter while resting at S-01 -> stays locked on S-01 with zero pose updates and zero moves.
  for (const [dx, dy, deg] of [[0.018, 0.014, 3.8], [-0.014, -0.01, -3.5], [0.011, 0.009, 2.4]]) {
    send([0.1855 + dx, 1.07275 + dy], deg);
  }
  assert.deepEqual(objects.frame("fixture").poses.elevator, s01Pose);
  assert.equal(moves.length, 0);

  // Move to S-02 -> snaps flush to S-02 and emits one real move event.
  send([0.525, 1.088], 3.1);
  send([0.521, 1.084], 1.9);
  const s02Pose = objects.frame("fixture").poses.elevator;
  assert.deepEqual(s02Pose.center, [0.512, 1.07275]);
  assert.equal(s02Pose.rotationDeg, 0);
  assert.equal(moves.length, 1);
  assert.equal(moves[0].roomId, "elevator");
  assert.equal(moves[0].fromDockId, "s-01");
  assert.equal(moves[0].toDockId, "s-02");
  assert.equal(moves[0].dockChanged, true);
  assert.ok(moves[0].distance > 0.3);

  // Move to S-03 -> snaps flush to S-03 and emits a second move event.
  send([0.818, 1.081], -2.5);
  send([0.822, 1.079], -1.8);
  assert.deepEqual(objects.frame("fixture").poses.elevator.center, [0.83, 1.07275]);
  assert.equal(moves.length, 2);
  assert.equal(moves[1].toDockId, "s-03");

  // Free-floating away from all docks -> respects positionDeadband & rotationDeadbandDeg.
  send([0.35, 1.30], 15);
  send([0.352, 1.301], 16);
  const freePose = objects.frame("fixture").poses.elevator;
  assert.equal(moves.length, 3);
  send([freePose.center[0] + 0.008, freePose.center[1] - 0.006], freePose.rotationDeg + 3.0);
  send([freePose.center[0] + 0.009, freePose.center[1] - 0.005], freePose.rotationDeg + 3.1);
  assert.deepEqual(objects.frame("fixture").poses.elevator, freePose);
  assert.equal(moves.length, 3);
});
