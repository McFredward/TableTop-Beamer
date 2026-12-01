import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { cameraAnimationEvents, createCameraEventBindings } from "../src/app/runtime/vision/animation-camera-events.js";

const zone = (id, x) => ({ id, polygon: [
  { x, y: 0 }, { x: x + .4, y: 0 }, { x: x + .4, y: .5 }, { x, y: .5 },
] });
const zones = [zone("near", .1), zone("far", .6)];
const object = (kind, x, confidence = .95) => ({ kind, confidence, anchor: [x, .21], box: [x - .018, .15, .036, .07] });
const player = object("character", .3);
const blueCorpse = object("corpse", .42);
const newCorpse = object("corpse", .3);
const anotherPlayer = object("character", .78);
const classNames = ["character", "corpse", "alien", "fire", "malfunction", "decompression-token"];
const defaults = { mode: "once", frames: 3, stableMs: 1100, windowMs: 7000, durationMs: 4500 };
const replacement = { kind: "replacement", modelId: "nemesis", addedClass: "corpse",
  removedClass: "character", minConfidence: .84 };
const definition = (id, condition) => ({ id, cameraEvent: { ...defaults, conditions: [condition] } });
const init = (board, active) => {
  const events = createCameraEventBindings(board, zones, active);
  let frame = 0;
  let time = 10_000;
  return { events, readings(objects, count = 4, coverage = [0, 0, 1, 1]) {
    const actions = [];
    for (let i = 0; i < count; i++) {
      actions.push(...events.observeModel("nemesis", { objects, coverage, classes: classNames,
        frameId: `${time += 550}-1-${++frame}` }));
    }
    return actions;
  } };
};
const casualtyBoard = { insideFx: { animations: [definition("protocol", replacement)] } };
const scene = [player, anotherPlayer, blueCorpse];

test("a confirmed corpse and player loss in its room count as one casualty after the starting corpse", () => {
  const replay = init(casualtyBoard);
  assert.deepEqual(replay.readings(scene), []);
  assert.deepEqual(replay.readings([anotherPlayer, blueCorpse, newCorpse], 2), []);
  const [action] = replay.readings([anotherPlayer, blueCorpse, newCorpse], 1);
  assert.deepEqual(action, { scope: "inside", animationId: "protocol", roomId: null, action: "start", event: true });
  replay.events.acknowledge(action, true);
  assert.deepEqual(replay.readings([anotherPlayer, blueCorpse, newCorpse]), []);
  assert.deepEqual(replay.readings(scene), []);
  assert.deepEqual(replay.readings([anotherPlayer, blueCorpse, newCorpse]), []);
});

test("a corpse alone, a player alone, moves, low confidence and obscured figures do not confirm a casualty", () => {
  for (const changed of [
    [...scene, newCorpse],
    [anotherPlayer, blueCorpse],
    [anotherPlayer, object("corpse", .34)],
    [anotherPlayer, blueCorpse, object("corpse", .3, .71)],
    [anotherPlayer, blueCorpse, newCorpse, object("alien", .3)],
    [anotherPlayer, blueCorpse, newCorpse, object("character", .3, .42)],
    [anotherPlayer, blueCorpse, object("corpse", .72)],
  ]) {
    const replay = init(casualtyBoard);
    replay.readings(scene);
    assert.deepEqual(replay.readings(changed), []);
  }
  const moving = init(casualtyBoard);
  moving.readings(scene);
  assert.deepEqual(moving.readings([object("character", .65), anotherPlayer, blueCorpse, newCorpse]), []);
  const cropped = init(casualtyBoard);
  cropped.readings(scene);
  assert.deepEqual(cropped.readings([anotherPlayer, blueCorpse, newCorpse], 4, [.55, 0, .45, 1]), []);
});

test("two independently confirmed transitions may happen on different frames", () => {
  const replay = init(casualtyBoard);
  replay.readings(scene);
  assert.deepEqual(replay.readings([anotherPlayer, blueCorpse]), []);
  assert.equal(replay.readings([anotherPlayer, blueCorpse, newCorpse]).length, 1);
});

test("decompression follows the detected room and keeps its visual until a confirmed removal", () => {
  const board = { roomFx: { animations: [{
    id: "siren", cameraEvent: { ...defaults, mode: "while", conditions: [
      { kind: "presence", modelId: "nemesis", className: "decompression-token", minConfidence: .8 },
    ] },
  }] } };
  const replay = init(board);
  const marker = object("decompression-token", .3);
  assert.deepEqual(replay.readings([marker], 2), []);
  const [start] = replay.readings([marker]);
  assert.equal(start.roomId, "near");
  replay.events.acknowledge(start, true);
  assert.deepEqual(replay.readings([object("character", .3)], 8), []);
  const [stop] = replay.readings([], 10);
  assert.deepEqual(stop, { ...start, action: "stop" });
  replay.events.acknowledge(stop, true);

  const reconnected = init(board, [{ scope: "room", animationId: "siren", roomId: "near" }]);
  assert.deepEqual(reconnected.readings([], 5, [.72, 0, .28, 1]), []);
  assert.deepEqual(reconnected.readings([marker]), []);
  assert.equal(reconnected.readings([], 10)[0].action, "stop");
});

test("both Nemesis sides export matching final events, default pod rooms and per-track routing", () => {
  for (const side of ["a", "b"]) {
    const { board } = JSON.parse(readFileSync(new URL(`../config/boards/nemesis-board-${side}.json`, import.meta.url)));
    const rules = cameraAnimationEvents(board);
    assert.equal(rules.length, 7);
    const standby = board.roomFx.animations.find(item => item.id === "pod-standby");
    const pods = rules.find(item => item.definition.id === "pod-emergency").rule;
    assert.deepEqual(pods.roomIds, standby.defaultRoomIds);
    assert.equal(pods.roomIds.length, 4);
    assert.equal(pods.replacesAnimationId, standby.id);
    assert.equal(pods.delayMs, 10000);

    const events = createCameraEventBindings(board, zones);
    assert.deepEqual(events.observeTracks([
      { kind: "round", status: "confirmed", value: 1 }, { kind: "self-destruct", status: "confirmed", value: 2 },
    ], "10000-1-1"), []);
    const [aftermath, explosion] = events.observeTracks([
      { kind: "round", status: "confirmed", value: 0 }, { kind: "self-destruct", status: "confirmed", value: 0 },
    ], "10500-1-2");
    assert.equal(explosion.animationId, "self-destruct-explosion");
    assert.equal(aftermath.animationId, "self-destruct-fire");
    const fire = rules.find(item => item.definition.id === aftermath.animationId).rule;
    const explosionDuration = rules.find(item => item.definition.id === explosion.animationId).rule.durationMs;
    assert.ok(fire.delayMs < explosionDuration && fire.delayMs >= explosionDuration - 800);
    assert.deepEqual(fire.roomIds, board.roomCatalog
      .filter(room => /^(\d{3}|TC(?:-\d+)?)$/.test(room.name)).map(room => room.id));
    const [jump] = events.observeTracks([
      { kind: "round", status: "confirmed", value: 0 }, { kind: "self-destruct", status: "confirmed", value: 2 },
    ], "11000-1-3");
    assert.equal(jump.animationId, "hyperspace-jump");
  }
});

test("track effects repeat after a confirmed move away, including after the observer reconnects", () => {
  const { board } = JSON.parse(readFileSync(new URL("../config/boards/nemesis-board-a.json", import.meta.url)));
  const round = (value, status = "confirmed") => ({ kind: "round", status, value });
  const destruct = (value, status = "confirmed") => ({ kind: "self-destruct", status, value });
  const off = destruct(null, "inactive");
  let events = createCameraEventBindings(board, zones);
  let time = 10_000;
  const read = (...readings) => {
    const actions = events.observeTracks(readings, `${time += 550}-1-1`);
    actions.forEach(action => events.acknowledge(action, true));
    return actions.map(action => [action.animationId, action.action]);
  };
  assert.deepEqual(read(round(0), off), [["hyperspace-jump", "start"]]);
  assert.deepEqual(read(round(0), off), []);
  assert.deepEqual(read(round(1, "checking"), off), []);
  assert.deepEqual(read(round(0), off), []);
  assert.deepEqual(read(round(1), off), [["hyperspace-jump", "stop"]]);
  assert.deepEqual(read(round(0), off), [["hyperspace-jump", "start"]]);
  assert.deepEqual(read(round(1), off), [["hyperspace-jump", "stop"]]);
  const destructEffects = ["self-destruct-fire", "self-destruct-explosion"];
  assert.deepEqual(read(round(1), destruct(0)), destructEffects.map(id => [id, "start"]));
  events = createCameraEventBindings(board, zones, destructEffects.map((id, i) => ({
    scope: i === 0 ? "room" : "inside", animationId: id, roomId: null,
  })));
  assert.deepEqual(read(round(1), destruct(0)), []);
  assert.deepEqual(read(round(1), destruct(1, "checking")), []);
  assert.deepEqual(read(round(1), destruct(1)), destructEffects.map(id => [id, "stop"]));
  assert.deepEqual(read(round(1), destruct(0)), destructEffects.map(id => [id, "start"]));
  assert.deepEqual(read(round(1), off), destructEffects.map(id => [id, "stop"]));
});

test("the model count rule uses stable distinct boxes and the configured threshold", () => {
  const replay = init({ insideFx: { animations: [definition("destruction",
    { kind: "count", modelId: "nemesis", className: "fire", minCount: 9, minConfidence: .9 })] } });
  const markers = Array.from({ length: 9 }, (_, i) => object("fire", .1 + .09 * i));
  assert.deepEqual(replay.readings([...markers.slice(0, 8), markers[0]]), []);
  assert.deepEqual(replay.readings(markers, 2), []);
  assert.equal(replay.readings(markers, 1)[0].animationId, "destruction");
});

test("the render client preserves the future start of a delayed camera event", () => {
  const window = {};
  const source = readFileSync(new URL("../src/app/runtime/live-sync/runtime-live-sync-helpers.js", import.meta.url), "utf8");
  runInNewContext(source, { window, Date: { now: () => 25_000 }, performance: { now: () => 500 } });
  const helpers = window.TT_BEAMER_RUNTIME_LIVE_SYNC_HELPERS;
  helpers.init({ getAnimationStartedAtEpochMs: animation => animation.startedAtEpochMs });
  const [delayed] = helpers.hydrateRunningAnimationStartTimestamps([{ cameraEventInstance: true, startedAtEpochMs: 35_000 }]);
  assert.equal(delayed.startedAt, 10_500);
});

test("manual play-once coded cues use their configured event durations", () => {
  const window = {};
  const source = readFileSync(new URL("../src/app/runtime/animation/runtime-runtime-controls.js", import.meta.url), "utf8");
  runInNewContext(source, { window });
  const { board } = JSON.parse(readFileSync(new URL("../config/boards/nemesis-board-a.json", import.meta.url)));
  const controls = window.TT_BEAMER_RUNTIME_RUNTIME_CONTROLS;
  const commands = [];
  controls.init({
    state: { boardId: board.boardId, runningAnimations: [] },
    getInsideFxProfile: () => board.insideFx,
    getOutsideFxProfile: () => board.outsideFx,
    getGlobalAnimationCategory: () => "inside-ship",
    getOutputRole: () => "control",
    OUTPUT_ROLE_CONTROL: "control",
    createAnimation: animation => animation,
    buildAnimationSnapshotForLiveSync: animation => animation,
    getAnimationLabel: id => id,
    triggerFeedback: {},
    emitLiveMutation: async (mutationType, payload) => commands.push({ mutationType, ...payload }),
  });
  controls.upsertGlobalAnimation("self-destruct-explosion", 4);
  controls.upsertGlobalAnimation("hyperspace-jump", 4);
  assert.deepEqual(commands.map(command => command.animation.durationSec), [9, 5.8]);
  assert.ok(commands.every(command => command.mutationType === "trigger-global" && !command.loopUntilStopped));
});
