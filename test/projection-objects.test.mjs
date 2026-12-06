import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import test from "node:test";
import { createProjectionObjects } from "../src/server/projection-objects.mjs";
import { alignProjectionObjectToDock, boardPointAtProjection, cameraPointOnProjector, normalizeProjectionObject,
  placeProjectionObjectPose, projectionObjectBounds, projectionObjectCorners } from "../src/app/lib/domain/projection-objects.js";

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
  assert.deepEqual(objects.frame("fixture").boardCenters.tile, [0.59, 1.09]);
  observe(-500);
  assert.deepEqual(objects.frame("fixture").boardCenters.tile, [0.59, 1.09]);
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
  observe(-200, [0.70, 1.09], [0.76, 0.80]);
  observe(-100, [0.70, 1.09], [0.76, 0.80]);
  assert.deepEqual(objects.frame("fixture").tracked, ["tile"]);
  assert.equal(objects.frame("fixture").boardCenters.tile, undefined);
  assert.ok(Math.abs(objects.frame("fixture").centers.tile[0] - 0.825) < 1e-10);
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
      [{ roomId: "tile", boardCenter: rotation.center, boardCorners: corners }]);
    return corners;
  }
  read(-400, 0);
  const turned = read(-200, 90);
  assert.deepEqual(objects.frame("fixture").poses.tile.corners, turned);

  const nearby = { center: [0.179, 1.082],
    corners: [[0.109, 1.012], [0.249, 1.012], [0.249, 1.152], [0.109, 1.152]] };
  const aligned = alignProjectionObjectToDock(room, nearby);
  assert.equal(aligned.center[0], nearby.center[0]);
  assert.ok(Math.abs(aligned.corners[0][1] - 1) < 1e-8);
  const free = { ...nearby, center: rotation.center, corners: turned };
  assert.equal(alignProjectionObjectToDock(room, free), free);
});
