import assert from "node:assert/strict";
import test from "node:test";
import { createAnimationCameraBindings, followDetectedCount } from "../src/app/runtime/vision/animation-camera-bindings.js";
import { checkCameraReading, filterCameraObjects } from "../src/app/runtime/vision/camera-board-readings.js";
import { boardRegion } from "../src/app/runtime/calibration/calibration-math.js";

const roomCatalog = [{ id: "room-1", name: "Workshop", polygon: [[0.1, 0.1], [0.4, 0.1], [0.4, 0.4], [0.1, 0.4]] }];
const cameraTrigger = { modelId: "custom", className: "Gold idol", minConfidence: 0.8, verificationOpacity: 0.42 };
const makeBoard = () => ({
  roomCatalog,
  roomFx: { animations: [{ id: "purple-glow", name: "Purple glow", cameraTrigger }] },
  insideFx: { animations: [{ id: "broadcast", name: "Broadcast", cameraTrigger: { ...cameraTrigger, modelId: "other" } }] },
  outsideFx: { animations: [{ id: "weather", name: "Weather", cameraTrigger: { ...cameraTrigger, modelId: "other" } }] },
});
const item = { kind: "Gold idol", confidence: 0.9, box: [0.14, 0.18, 0.04, 0.04], anchor: [0.16, 0.20] };

test("count announcements confirm a new piece across frames and ignore movement or a short occlusion", () => {
  const follow = followDetectedCount(item.kind, 0.8);
  const elsewhere = { ...item, box: [0.6, 0.18, 0.04, 0.04], anchor: [0.62, 0.2] };
  let n = 0;
  const read = (objects, time) => follow({ frameId: `${1795740000000 + time}-1-${++n}`, objects });
  assert.equal(read([item], 0), false);
  assert.equal(follow.count(), undefined);
  assert.equal(read([elsewhere], 600), false);
  assert.equal(follow.count(), 1);
  assert.equal(read([elsewhere, { ...elsewhere }], 1200), false);
  assert.equal(read([item, elsewhere], 1800), false);
  assert.equal(read([item, elsewhere], 2400), false);
  assert.equal(read([item, elsewhere], 3000), true);
  assert.equal(follow.count(), 2);
  assert.equal(read([item], 3600), false);
  assert.equal(read([item], 4200), false);
  assert.equal(read([item, elsewhere], 4800), false);
  assert.equal(read([item, elsewhere], 5400), false);
});

test("the sound can play again after a confirmed removal, without rearming under an occluder", () => {
  const follow = followDetectedCount(item.kind, 0.8);
  const hand = { ...item, kind: "hand" };
  let n = 0;
  const read = objects => follow({
    frameId: `${1795740000000 + n * 600}-1-${++n}`, coverage: [0, 0, 1, 1], objects,
  });
  assert.deepEqual([read([]), read([]), read([item]), read([item]), read([item])], [false, false, false, false, true]);
  assert.deepEqual(Array.from({ length: 5 }, () => read([hand])), Array(5).fill(false));
  assert.deepEqual([read([item]), read([item])], [false, false]);
  assert.deepEqual([read([]), read([]), read([]), read([]), read([item]), read([item]), read([item])],
    [false, false, false, false, false, false, true]);
});

test("nested detections and changing false positions never become a new announcement", () => {
  const follow = followDetectedCount(item.kind, 0.8);
  const alias = { ...item, box: [0.15, 0.19, 0.02, 0.02] };
  let n = 0;
  const read = objects => follow({ frameId: `${1795740000000 + n * 600}-1-${++n}`, objects });
  assert.equal(read([item]), false);
  assert.equal(read([item]), false);
  for (let i = 0; i < 4; i++) assert.equal(read([item, alias]), false);
  for (const x of [0.35, 0.55, 0.70, 0.35, 0.55]) {
    assert.equal(read([item, { ...item, box: [x, 0.5, 0.04, 0.04] }]), false);
  }
});

test("an animation can publish its sound on a confirmed board-wide increase", () => {
  const board = makeBoard();
  board.roomFx.animations[0].soundAssetRef = "/resources/sounds/alert.mp3";
  board.roomFx.animations[0].cameraTrigger = { ...cameraTrigger, soundRule: "count-increase" };
  const controller = createAnimationCameraBindings(board, { at: point => point }, 1, 1);
  let n = 0;
  const read = objects => controller.observe("custom", {
    frameId: `${1795740000000 + n * 600}-1-${++n}`, classes: [item.kind], coverage: [0, 0, 1, 1], objects,
  }).actions;
  assert.deepEqual(read([]), []);
  assert.deepEqual(read([]), []);
  assert.deepEqual(read([item]), []);
  assert(!read([item]).some(action => action.action === "announce"));
  assert(read([item]).some(action => action.action === "announce" && action.roomId === null));
  assert(!read([item]).some(action => action.action === "announce"));
});

test("a native larva can activate the same room alarm and count rule as an alien", () => {
  const board = makeBoard();
  const alarm = board.roomFx.animations[0];
  alarm.cameraTrigger = { modelId: "nemesis", className: "alien", minConfidence: 0.62, soundRule: "count-increase" };
  alarm.soundAssetRef = "/resources/sounds/alert.mp3";
  const controller = createAnimationCameraBindings(board, { at: point => point }, 1, 1);
  let sequence = 0;
  const read = objects => controller.observe("nemesis", {
    frameId: `${1795740000000 + sequence * 650}-1-${++sequence}`, classes: ["alien", "larva"],
    effectAliases: { alien: ["larva"] }, coverage: [0, 0, 1, 1], objects,
  }).actions.map(action => action.action);
  const larva = { ...item, kind: "larva", confidence: 0.98 };
  assert.deepEqual(read([]), []);
  assert.deepEqual(read([]), []);
  assert.deepEqual(read([larva]), ["start"]);
  assert.deepEqual(read([larva]), []);
  assert.deepEqual(read([larva]), ["announce"]);
  assert.equal(larva.kind, "larva");
});

test("a confirmed room stop rearms its announcement even while another alien is occluded", () => {
  const board = makeBoard();
  board.roomCatalog = [...roomCatalog, { id: "other-room", name: "021",
    polygon: [[0.45, 0.1], [0.85, 0.1], [0.85, 0.4], [0.45, 0.4]] }];
  board.roomFx.animations[0].soundAssetRef = "/resources/sounds/alert.mp3";
  board.roomFx.animations[0].cameraTrigger = { ...cameraTrigger, className: "alien", soundRule: "count-increase",
    verificationOpacity: undefined };
  const controller = createAnimationCameraBindings(board, { at: point => point }, 1, 1);
  const first = { ...item, kind: "alien" };
  const later = { ...first, anchor: [0.55, 0.22], box: [0.51, 0.16, 0.08, 0.08] };
  const returned = { ...later, anchor: [0.73, 0.24], box: [0.69, 0.18, 0.08, 0.08] };
  const hand = { ...first, kind: "hand" };
  let n = 0;
  const read = objects => controller.observe("custom", {
    frameId: `${1795740000000 + n * 600}-1-${++n}`, classes: ["alien"], coverage: [0, 0, 1, 1], objects,
  }).actions;

  read([first, later]);
  read([first, later]);
  for (let i = 0; i < 3; i++) assert.deepEqual(read([hand]), []);
  assert.deepEqual(read([hand, later]), []);
  for (let i = 0; i < 3; i++) assert.deepEqual(read([hand]), []);
  assert.deepEqual(read([hand]).map(({ action, roomId }) => [action, roomId]), [["stop", "other-room"]]);
  assert(!read([hand, returned]).some(({ action }) => action === "announce"));
  assert(!read([hand, returned]).some(({ action }) => action === "announce"));
  assert.equal(read([hand, returned]).filter(({ action }) => action === "announce").length, 1);
  for (let i = 0; i < 4; i++) assert.deepEqual(read([first, returned]), []);
  for (let i = 0; i < 4; i++) read([first]);
  for (let i = 0; i < 4; i++) assert(!read([returned]).some(({ action }) => action === "announce"));
});

test("a visible defect is checked once after its projection starts", () => {
  const board = makeBoard();
  board.roomFx.animations[0].cameraTrigger = { ...cameraTrigger, className: "malfunction", verificationOpacity: 0.12 };
  const controller = createAnimationCameraBindings(board, { at: point => point }, 1, 1);
  const marker = { ...item, kind: "malfunction" };
  let n = 0;
  const read = () => controller.observe("custom", {
    frameId: `${1795740000000 + n * 600}-1-${++n}`, classes: [marker.kind],
    coverage: [0, 0, 1, 1], objects: [marker],
  }).actions.map(action => action.action);
  assert.deepEqual(read(), []);
  assert.deepEqual(read(), ["start"]);
  assert.deepEqual(read(), ["verify"]);
  assert.deepEqual(read(), []);
});

test("a saved model and class control an arbitrary room animation through glare and removal", () => {
  const controller = createAnimationCameraBindings(makeBoard(), { at: point => point }, 1, 1);
  let sequence = 0;
  const advance = (modelId, objects = [], glare = false) => controller.observe(modelId, {
    frameId: `${1795740000000 + sequence * 700}-1-${++sequence}`, classes: [item.kind],
    coverage: [0, 0, 1, 1], objects, fireOverexposed: () => glare,
  });
  const room = (action) => ({ action, scope: "room", animationId: "purple-glow", roomId: "room-1" });
  const weak = { ...item, confidence: 0.7 };
  assert.deepEqual(advance("unknown", [item]).actions, []);
  assert.deepEqual(advance("custom", [weak]).actions, []);
  assert.deepEqual(advance("custom", [weak]).actions, []);
  assert.deepEqual(advance("custom", [item]).actions, []);
  assert.deepEqual(advance("custom", [item]).actions, [room("start")]);
  assert.deepEqual(advance("custom", [], true).actions, [room("verify")]);
  assert.equal(advance("custom", [], true).effects[0].active, true);
  assert.deepEqual(advance("custom").actions, []);
  assert.deepEqual(advance("custom").actions, [room("stop")]);
  assert.deepEqual(advance("custom").actions, []);
});

test("a second detector can bind inside and outside animations independently of room bindings", () => {
  const controller = createAnimationCameraBindings(makeBoard(), { at: point => point }, 1, 1);
  const first = { frameId: "1795740000000-1-1", classes: [item.kind], coverage: [0, 0, 1, 1], objects: [item] };
  assert.deepEqual(controller.modelIds, ["custom", "other"]);
  assert.deepEqual(controller.observe("other", first).actions, []);
  assert.deepEqual(controller.observe("other", { ...first, frameId: "1795740000700-1-2" }).actions, [
    { action: "start", scope: "inside", animationId: "broadcast", roomId: null },
    { action: "start", scope: "outside", animationId: "weather", roomId: null },
  ]);
});

test("a strong result starts on one frame and a temporary feed gap leaves observations visible", () => {
  const controller = createAnimationCameraBindings(makeBoard(), { at: point => point }, 1, 1);
  const first = { frameId: "1795740000000-1-1", classes: [item.kind],
    coverage: [0, 0, 1, 1], objects: [{ ...item, confidence: 0.97 }] };
  const result = controller.observe("custom", first);
  assert.deepEqual(result.actions, [{ action: "start", scope: "room", animationId: "purple-glow", roomId: "room-1" }]);
  assert.deepEqual(controller.snapshots(), result.effects);
  assert.deepEqual(controller.observe("custom", { ...first, classes: [], objects: [] }).actions, []);
  assert.deepEqual(controller.snapshots(), result.effects);
  controller.retry("custom", result.actions[0]);
  assert.deepEqual(controller.observe("custom", { ...first, frameId: "1795740003100-1-2" }).actions, result.actions);
});

test("the fast path for fire still requires independent visual evidence", () => {
  const board = makeBoard();
  board.roomFx.animations[0] = { id: "fire", name: "Fire", cameraTrigger: { ...cameraTrigger, className: "fire" } };
  const create = () => createAnimationCameraBindings(board, { at: point => point }, 1, 1);
  const first = { frameId: "1795740000000-1-1", classes: ["fire"], coverage: [0, 0, 1, 1],
    objects: [{ ...item, kind: "fire", confidence: 0.98 }] };
  assert.deepEqual(create().observe("custom", first).actions, []);
  assert.equal(create().observe("custom", { ...first, confirmFire: () => true }).actions[0].action, "start");
  assert.deepEqual(create().observe("custom", { ...first, confirmFire: () => true, fireOverexposed: () => true }).actions, []);
});

test("a missing verification photo only blocks classes that require it", async () => {
  const board = makeBoard();
  board.roomFx.animations.push({
    id: "alarm", name: "Alarm", cameraTrigger: { modelId: "custom", className: "alien" },
  });
  const bindings = createAnimationCameraBindings(board, { at: point => point }, 1, 1);
  const model = { modelId: "custom", frameId: "1795740000000-1-1", classes: ["fire", "alien", item.kind],
    coverage: [0, 0, 1, 1], objects: [item, { ...item, kind: "alien", confidence: 0.97 }] };
  const checked = await checkCameraReading(model, { geometry: {}, bindings, checkedModels: new Map() },
    new AbortController().signal, null, model.frameId);
  assert.deepEqual(checked.classes, ["alien", item.kind]);
  assert.deepEqual(bindings.observe("custom", checked).actions, [
    { scope: "room", animationId: "alarm", roomId: "room-1", action: "start" },
  ]);
});

test("a perspective board edge excludes pieces and corrections whose anchors lie on the table", async () => {
  const at = ({ x, y }) => ({ x: 0.2 + 0.6 * x - 0.1 * y, y: 0.2 + 0.55 * y });
  const registration = { at, contains: boardRegion(at) };
  const bindings = createAnimationCameraBindings(makeBoard(), registration, 1, 1);
  const slope = { ...item, confidence: 0.99, box: [0.14, 0.22, 0.06, 0.09], anchor: [0.166, 0.28] };
  const onBoard = { ...item, box: [0.10, 0.40, 0.11, 0.20], anchor: [0.19, 0.59],
    reclassifiedFrom: { kind: "dice", box: slope.box } };
  const model = { modelId: "other", frameId: "1795740000000-1-1", classes: [item.kind, "dice"], coverage: [0, 0, 1, 1],
    objects: [slope, onBoard] };
  const setup = { width: 1, height: 1, registration, bindings, checkedModels: new Map() };
  const checked = await checkCameraReading(model, setup, new AbortController().signal);
  assert.deepEqual(checked.objects, [{ ...item, box: onBoard.box, anchor: onBoard.anchor }]);
  assert.deepEqual(checked.coverage, model.coverage);
  assert.equal(model.objects.length, 2);
});

test("boxes spanning several rooms are removed in board coordinates while large aliens remain", () => {
  const at = ({ x, y }) => ({ x: 0.2 + 0.6 * x - 0.08 * y, y: 0.2 + 0.55 * y });
  const referenceAt = ({ x, y }) => {
    const v = (y - 0.2) / 0.55;
    return { x: (x - 0.2 + 0.08 * v) / 0.6, y: v };
  };
  const giant = { kind: "character", confidence: 0.99, box: [0.32, 0.31, 0.3, 0.27], anchor: [0.47, 0.55] };
  const alien = { kind: "alien", confidence: 0.96, box: [0.32, 0.31, 0.124, 0.14], anchor: [0.38, 0.44],
    reclassifiedFrom: { kind: giant.kind, box: giant.box } };
  const corrected = filterCameraObjects({ objects: [giant, alien] },
    { width: 1, height: 1, registration: { contains: boardRegion(at), referenceAt } });
  assert.deepEqual(corrected.objects, [{ kind: alien.kind, confidence: alien.confidence, box: alien.box, anchor: alien.anchor }]);
});

test("a blue projection pulse requests a dimmed malfunction check before clearing the effect", async () => {
  const board = makeBoard();
  board.roomFx.animations[0].cameraTrigger = {
    ...cameraTrigger, className: "malfunction", verificationOpacity: 0.38,
  };
  const bindings = createAnimationCameraBindings(board, { at: point => point }, 1, 1);
  const setup = { width: 16, height: 16, bindings, checkedModels: new Map() };
  const controller = new AbortController();
  const camera = color => ({ width: 16, height: 16, rgba: Uint8Array.from({ length: 16 * 16 * 4 }, (_, i) => color[i % 4]) });
  const before = camera([80, 90, 95, 255]);
  const glare = camera([60, 115, 242, 255]);
  const mark = { ...item, kind: "malfunction", confidence: 0.94 };
  async function analyze(sequence, photo, objects = []) {
    const frameId = `${1795740000000 + sequence * 3000}-1-${sequence}`;
    const model = { modelId: "custom", frameId, objects, classes: ["malfunction"], coverage: [0, 0, 1, 1] };
    return bindings.observe("custom", await checkCameraReading(model, setup, controller.signal, photo, frameId));
  }
  assert.equal((await analyze(1, before, [mark])).actions.length, 0);
  assert.equal((await analyze(2, before, [mark])).actions[0].action, "start");
  const covered = await analyze(3, glare);
  assert.equal(covered.actions[0].action, "verify");
  assert.equal(covered.effects[0].status, "overexposed");
  assert.equal((await analyze(4, before)).effects[0].active, true);
  assert.equal((await analyze(5, before)).actions[0].action, "stop");
});

test("Lockdown power slots scope power-on triggers to P01-P03, hold through glare, and clear quickly on power-off", () => {
  const board = {
    roomCatalog: [
      { id: "room-65", name: "P01", polygon: [[0.07, 0.85], [0.12, 0.85], [0.12, 0.92], [0.07, 0.92]] },
      { id: "room-66", name: "P02", polygon: [[0.36, 0.80], [0.41, 0.80], [0.41, 0.87], [0.36, 0.87]] },
      { id: "room-18", name: "018", polygon: [[0.50, 0.20], [0.65, 0.20], [0.65, 0.35], [0.50, 0.35]] },
    ],
    roomFx: {
      animations: [{
        id: "facility-power-light",
        name: "Power / Light",
        cameraTrigger: {
          modelId: "nemesis",
          className: "power-on",
          minConfidence: 0.58,
          clearClassName: "power-off",
          slotClusters: { P01: "S01", P02: "S02", P03: "S03" },
        },
      }],
    },
    insideFx: { animations: [] },
    outsideFx: { animations: [] },
  };
  const controller = createAnimationCameraBindings(board, { at: point => point }, 1, 1);
  let sequence = 0;
  const read = (objects, stepMs = 700) => controller.observe("nemesis", {
    frameId: `${1795740000000 + sequence * stepMs}-1-${++sequence}`,
    classes: ["power-on", "power-off", "hand"],
    coverage: [0, 0, 1, 1],
    objects,
  });
  const onP01 = { kind: "power-on", confidence: 0.93, box: [0.08, 0.86, 0.03, 0.04], anchor: [0.095, 0.88] };
  const offP01 = { kind: "power-off", confidence: 0.88, box: [0.082, 0.862, 0.03, 0.04], anchor: [0.097, 0.882] };
  const strayOn018 = { kind: "power-on", confidence: 0.95, box: [0.55, 0.25, 0.03, 0.04], anchor: [0.565, 0.27] };
  const handOverP01 = { kind: "hand", confidence: 0.9, box: [0.06, 0.84, 0.07, 0.09], anchor: [0.095, 0.885] };

  // A stray power-on token in an ordinary room never triggers a section.
  assert.deepEqual(read([strayOn018]).actions, []);
  assert.deepEqual(read([strayOn018]).actions, []);

  // Strong reading in P01 starts immediately.
  assert.deepEqual(read([onP01]).actions, [
    { action: "start", scope: "room", animationId: "facility-power-light", roomId: "room-65" },
  ]);

  // Brief glare/vanish (2 empty frames) keeps the section lit.
  assert.deepEqual(read([]).actions, []);
  assert.deepEqual(read([]).actions, []);
  assert.equal(read([onP01]).effects[0].active, true);

  // Hand occlusion holds active even if power-off were somehow falsely read beneath it.
  assert.deepEqual(read([handOverP01, offP01]).actions, []);
  assert.deepEqual(read([handOverP01, offP01]).actions, []);

  // Flipping the token cleanly to power-off stops the section after 2 frames.
  assert.deepEqual(read([offP01]).actions, []);
  assert.deepEqual(read([offP01]).actions, [
    { action: "stop", scope: "room", animationId: "facility-power-light", roomId: "room-65" },
  ]);

  // Removing power-on to an empty slot (no power-off) clears only after FLIP_CLEAR_CONFIRMATION (4 frames & 1800ms).
  assert.deepEqual(read([onP01]).actions, [
    { action: "start", scope: "room", animationId: "facility-power-light", roomId: "room-65" },
  ]);
  assert.deepEqual(read([]).actions, []);
  assert.deepEqual(read([]).actions, []);
  assert.deepEqual(read([]).actions, []);
  assert.deepEqual(read([]).actions, [
    { action: "stop", scope: "room", animationId: "facility-power-light", roomId: "room-65" },
  ]);
});

test("filterCameraObjects keeps power tokens docked on the Lockdown elevator below the board edge", () => {
  const at = ({ x, y }) => ({ x: 0.1 + 0.8 * x, y: 0.08 + 0.72 * y });
  const referenceAt = ({ x, y }) => ({ x: (x - 0.1) / 0.8, y: (y - 0.08) / 0.72 });
  const registration = { contains: boardRegion(at), referenceAt };
  const camPoint = (rx, ry) => {
    const p = at({ x: rx, y: ry });
    return [p.x, p.y];
  };
  const makeObj = (kind, rx, ry) => {
    const [cx, cy] = camPoint(rx, ry);
    return { kind, confidence: 0.9, box: [cx - 0.015, cy - 0.015, 0.03, 0.03], anchor: [cx, cy] };
  };
  const elevatorPowerOn = makeObj("power-on", 0.51, 1.08);
  const elevatorPowerOff = makeObj("power-off", 0.18, 1.12);
  const offTablePower = makeObj("power-on", 0.50, 1.32);
  const offBoardFire = makeObj("fire", 0.51, 1.08);
  const filtered = filterCameraObjects(
    { objects: [elevatorPowerOn, elevatorPowerOff, offTablePower, offBoardFire] },
    { width: 1, height: 1, registration },
  );
  assert.deepEqual(filtered.objects, [elevatorPowerOn, elevatorPowerOff]);
});

test("Lockdown generator animations target P01-P03 tokens and elevator-light follows the live moving Elevator", () => {
  const board = {
    roomCatalog: [
      { id: "room-61", name: "P01", polygon: [[0.10, 0.43], [0.15, 0.43], [0.15, 0.50], [0.10, 0.50]] },
      { id: "room-11", name: "018", polygon: [[0.45, 0.20], [0.55, 0.20], [0.55, 0.30], [0.45, 0.30]] },
      {
        id: "elevator",
        name: "Elevator",
        polygon: [[0.10, 1.00], [0.24, 1.00], [0.24, 1.14], [0.10, 1.14]],
        meta: { projectionObject: { space: "board", camera: { artwork: true } } },
      },
    ],
    roomFx: {
      animations: [
        {
          id: "facility-generator-online",
          name: "Generator · Online",
          cameraTrigger: {
            modelId: "nemesis", className: "power-on", minConfidence: 0.58,
            clearClassName: "power-off", roomIds: ["room-61"],
          },
        },
        {
          id: "facility-generator-standby",
          name: "Generator · Standby",
          cameraTrigger: {
            modelId: "nemesis", className: "power-off", minConfidence: 0.58,
            clearClassName: "power-on", roomIds: ["room-61"],
          },
        },
        {
          id: "elevator-light",
          name: "Elevator · Docked",
          cameraTrigger: {
            modelId: "nemesis", className: "power-on", minConfidence: 0.58,
            clearClassName: "power-off", roomIds: ["elevator"],
          },
        },
      ],
    },
    insideFx: { animations: [] },
    outsideFx: { animations: [] },
  };
  const controller = createAnimationCameraBindings(board, { at: point => point }, 1, 1);
  let seq = 0;
  const read = objects => controller.observe("nemesis", {
    frameId: `${1795740000000 + seq * 700}-1-${++seq}`,
    classes: ["power-on", "power-off"],
    coverage: [0, 0, 1, 1.25],
    objects,
  }).actions;

  const onRoom018 = { kind: "power-on", confidence: 0.94, box: [0.48, 0.23, 0.03, 0.04], anchor: [0.495, 0.25] };
  const onP01 = { kind: "power-on", confidence: 0.94, box: [0.11, 0.45, 0.03, 0.04], anchor: [0.125, 0.47] };
  const offP01 = { kind: "power-off", confidence: 0.93, box: [0.11, 0.45, 0.03, 0.04], anchor: [0.125, 0.47] };
  const onElevDock1 = { kind: "power-on", confidence: 0.94, box: [0.17, 1.05, 0.03, 0.04], anchor: [0.185, 1.07] };
  const onElevDock2 = { kind: "power-on", confidence: 0.94, box: [0.50, 1.05, 0.03, 0.04], anchor: [0.515, 1.07] };
  const offElevDock2 = { kind: "power-off", confidence: 0.93, box: [0.50, 1.05, 0.03, 0.04], anchor: [0.515, 1.07] };

  // Generator room 018 never triggers generator animations.
  assert.deepEqual(read([onRoom018]), []);

  // Power-on on P01 starts generator-online on P01; flipping to power-off swaps to generator-standby.
  assert.deepEqual(read([onP01]), [
    { scope: "room", animationId: "facility-generator-online", roomId: "room-61", action: "start" },
  ]);
  assert.deepEqual(read([offP01]), [
    { scope: "room", animationId: "facility-generator-standby", roomId: "room-61", action: "start" },
  ]);
  assert.deepEqual(read([offP01]), [
    { scope: "room", animationId: "facility-generator-online", roomId: "room-61", action: "stop" },
  ]);

  // Move Elevator dynamically to dock s-02; token at old dock s-01 is ignored, token at live dock s-02 starts elevator-light.
  controller.setZonePolygon("elevator", [[0.43, 1.00], [0.57, 1.00], [0.57, 1.14], [0.43, 1.14]]);
  assert.deepEqual(read([offP01, onElevDock1]), []);
  assert.deepEqual(read([offP01, onElevDock2]), [
    { scope: "room", animationId: "elevator-light", roomId: "elevator", action: "start" },
  ]);
  // Flipping token in Elevator to power-off stops elevator-light after 2 frames.
  assert.deepEqual(read([offP01, offElevDock2]), []);
  assert.deepEqual(read([offP01, offElevDock2]), [
    { scope: "room", animationId: "elevator-light", roomId: "elevator", action: "stop" },
  ]);
});

test("cameraTrigger combines slotClusters and explicit roomIds so power-light also illuminates the Elevator", () => {
  const board = {
    roomCatalog: [
      { id: "room-61", name: "P01", polygon: [[0.08, 0.42], [0.18, 0.42], [0.18, 0.52], [0.08, 0.52]] },
      { id: "room-01", name: "001", polygon: [[0.20, 0.20], [0.35, 0.20], [0.35, 0.35], [0.20, 0.35]] },
      {
        id: "elevator", name: "Elevator",
        polygon: [[0.11, 1.00], [0.25, 1.00], [0.25, 1.14], [0.11, 1.14]],
        meta: { projectionObject: { space: "board", camera: { artwork: true } } },
      },
    ],
    roomFx: {
      animations: [{
        id: "facility-power-light", name: "Power / Light",
        cameraTrigger: {
          modelId: "nemesis", className: "power-on", clearClassName: "power-off", minConfidence: 0.58,
          slotClusters: { P01: "S01" }, roomIds: ["elevator"],
        },
      }],
    },
    insideFx: { animations: [] },
    outsideFx: { animations: [] },
  };
  const controller = createAnimationCameraBindings(board, { at: point => point }, 1, 1);
  let seq = 0;
  const read = objects => controller.observe("nemesis", {
    frameId: `${1795741000000 + seq * 700}-1-${++seq}`,
    classes: ["power-on", "power-off"],
    coverage: [0, 0, 1, 1.25],
    objects,
  }).actions;

  const onP01 = { kind: "power-on", confidence: 0.94, box: [0.11, 0.45, 0.03, 0.04], anchor: [0.125, 0.47] };
  const onElev = { kind: "power-on", confidence: 0.94, box: [0.17, 1.05, 0.03, 0.04], anchor: [0.185, 1.07] };
  const offElev = { kind: "power-off", confidence: 0.93, box: [0.17, 1.05, 0.03, 0.04], anchor: [0.185, 1.07] };

  assert.deepEqual(read([onP01, onElev]), [
    { scope: "room", animationId: "facility-power-light", roomId: "room-61", action: "start" },
    { scope: "room", animationId: "facility-power-light", roomId: "elevator", action: "start" },
  ]);
  assert.deepEqual(read([onP01, offElev]), []);
  assert.deepEqual(read([onP01, offElev]), [
    { scope: "room", animationId: "facility-power-light", roomId: "elevator", action: "stop" },
  ]);
});

test("syncActiveTargets verifies and stops orphaned server room animations after a lease/setup reset without flickering real tokens", () => {
  const board = {
    roomCatalog: [
      { id: "room-11", name: "018", polygon: [[0.50, 0.48], [0.60, 0.48], [0.60, 0.58], [0.50, 0.58]] },
      { id: "room-16", name: "025", polygon: [[0.85, 0.65], [0.98, 0.65], [0.98, 0.78], [0.85, 0.78]] },
      { id: "room-13", name: "026", polygon: [[0.68, 0.72], [0.78, 0.72], [0.78, 0.82], [0.68, 0.82]] },
    ],
    roomFx: {
      animations: [
        { id: "kaputt", name: "Malfunction", cameraTrigger: { modelId: "nemesis", className: "malfunction", minConfidence: 0.62, verificationOpacity: 0.12 } },
        { id: "fire", name: "Fire", cameraTrigger: { modelId: "nemesis", className: "fire", minConfidence: 0.62, verificationOpacity: 0.42 } },
      ],
    },
    insideFx: { animations: [] },
    outsideFx: { animations: [] },
  };
  const controller = createAnimationCameraBindings(board, { at: point => point }, 1, 1);

  // Simulate a fresh worker after lease handover: server still runs kaputt in empty room-11,
  // fire in empty room-16 (at edge of ROI, with a character miniature inside), and fire in room-13
  // (where a real fire token is temporarily hidden by bright fire projection until verify dims it).
  controller.syncActiveTargets([
    { scope: "room", animationId: "kaputt", roomId: "room-11" },
    { scope: "room", animationId: "fire", roomId: "room-16" },
    { scope: "room", animationId: "fire", roomId: "room-13" },
  ]);

  let seq = 0;
  let now = 1796832000000;
  const charIn16 = { kind: "character", confidence: 0.95, box: [0.90, 0.69, 0.03, 0.05], anchor: [0.915, 0.73] };
  const realFireIn13 = { kind: "fire", confidence: 0.93, box: [0.72, 0.76, 0.02, 0.025], anchor: [0.73, 0.772] };

  // Frame 1: bright projection hides room-13 fire and overexposes room-16; room-11 is empty.
  // All three seeded rooms immediately request verify (dimming) and none stops prematurely.
  const f1 = controller.observe("nemesis", {
    frameId: `${now}-2-${++seq}`,
    classes: ["malfunction", "fire", "character"],
    coverage: [0.20, 0.11, 0.75, 0.85], // room-16 outer right edge (0.98) exceeds 0.95, center (0.915) is inside
    objects: [charIn16],
    fireOverexposed: box => box[0] > 0.8,
    malfunctionOverexposed: () => false,
  }).actions;
  assert.deepEqual(f1, [
    { scope: "room", animationId: "kaputt", roomId: "room-11", action: "verify" },
    { scope: "room", animationId: "fire", roomId: "room-16", action: "verify" },
    { scope: "room", animationId: "fire", roomId: "room-13", action: "verify" },
  ]);

  // Frame 2 (t + 800ms, dimmed): room-13 real fire token becomes visible again -> stays ON with zero stop/start!
  // room-11 and room-16 are now dimmed & empty (not overexposed), counting toward clear confirmation.
  now += 800;
  const f2 = controller.observe("nemesis", {
    frameId: `${now}-2-${++seq}`,
    classes: ["malfunction", "fire", "character"],
    coverage: [0.20, 0.11, 0.75, 0.85],
    objects: [charIn16, realFireIn13],
    fireOverexposed: () => false,
    malfunctionOverexposed: () => false,
  }).actions;
  assert.deepEqual(f2, []);

  // Frame 3 (t + 1600ms, dimmed): room-11 has 3 frames + 1600ms >= 1500ms -> stops!
  now += 800;
  const f3 = controller.observe("nemesis", {
    frameId: `${now}-2-${++seq}`,
    classes: ["malfunction", "fire", "character"],
    coverage: [0.20, 0.11, 0.75, 0.85],
    objects: [charIn16, realFireIn13],
    fireOverexposed: () => false,
    malfunctionOverexposed: () => false,
  }).actions;
  assert.deepEqual(f3, [
    { scope: "room", animationId: "kaputt", roomId: "room-11", action: "stop" },
  ]);

  // Frame 4 (t + 2400ms, dimmed): room-16 (which started clearing on frame 2 after dimming) now has 3 frames + 1600ms -> stops!
  // room-13 real fire stays untouched.
  now += 800;
  const f4 = controller.observe("nemesis", {
    frameId: `${now}-2-${++seq}`,
    classes: ["malfunction", "fire", "character"],
    coverage: [0.20, 0.11, 0.75, 0.85],
    objects: [charIn16, realFireIn13],
    fireOverexposed: () => false,
    malfunctionOverexposed: () => false,
  }).actions;
  assert.deepEqual(f4, [
    { scope: "room", animationId: "fire", roomId: "room-16", action: "stop" },
  ]);

  // pendingStops prevents re-seeding while a stop POST is in flight.
  const pendingStops = new Set([JSON.stringify(["room", "fire", "room-16"])]);
  controller.syncActiveTargets([{ scope: "room", animationId: "fire", roomId: "room-16" }], { pendingStops });
  now += 800;
  const f5 = controller.observe("nemesis", {
    frameId: `${now}-2-${++seq}`,
    classes: ["malfunction", "fire", "character"],
    coverage: [0.20, 0.11, 0.75, 0.85],
    objects: [charIn16, realFireIn13],
    fireOverexposed: () => false,
    malfunctionOverexposed: () => false,
  }).actions;
  assert.deepEqual(f5, []);
});

test("checkCameraReading with skipVisibility skips camera bitmap fetch during suppressing presentation", async () => {
  const board = makeBoard();
  board.roomFx.animations[0].cameraTrigger = {
    ...cameraTrigger, className: "malfunction", verificationOpacity: 0.38,
  };
  const bindings = createAnimationCameraBindings(board, { at: point => point }, 1, 1);
  const setup = { width: 16, height: 16, bindings, checkedModels: new Map() };
  const model = { modelId: "custom", frameId: "1795740000000-1-1", objects: [item], classes: ["malfunction"], coverage: [0, 0, 1, 1] };
  const origFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => { fetched += 1; throw new Error("should not fetch bitmap"); };
  try {
    const reading = await checkCameraReading(model, setup, new AbortController().signal, undefined, undefined, { skipVisibility: true });
    assert.equal(fetched, 0);
    assert.equal(reading.objects.length, 1);
    assert.equal(reading.malfunctionOverexposed, undefined);
  } finally {
    globalThis.fetch = origFetch;
  }
});
