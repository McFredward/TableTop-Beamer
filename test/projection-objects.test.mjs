import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import test from "node:test";
import { createProjectionObjects } from "../src/server/projection-objects.mjs";
import { cameraPointOnProjector } from "../src/app/lib/domain/projection-objects.js";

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
