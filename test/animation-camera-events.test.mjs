import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { animationEventKey, cameraAnimationEvents, createCameraEventBindings } from "../src/app/runtime/vision/animation-camera-events.js";
import { createGameObserver, makeGameLayout } from "../src/app/runtime/vision/game-observer.js";
import {
  audioStopTransition, capturePowerLights, cruisePulses, effectSoundPaths, effectStartTime, hyperspaceLightLevel, jumpAbortFrame, jumpVisualFade,
  makeEffectSequence, makeJumpAbortTransition,
  outsideBoost, powerFadeEnd, powerLevel,
  presentationFor, presentationPowerLevel, presentationReleaseLevel, releasingPresentationFor,
  retainsAnimation, roomOutageLevel, sequenceAudio, shipAfterSparks, shipFireStart,
  varySoundPlaybackRate,
} from "../src/app/lib/domain/effect-sequence.js";

const zone = (id, x) => ({ id, polygon: [
  { x, y: 0 }, { x: x + .4, y: 0 }, { x: x + .4, y: .5 }, { x, y: .5 },
] });
const zones = [zone("near", .1), zone("far", .6)];
const object = (kind, x, confidence = .95) => ({ kind, confidence, anchor: [x, .21], box: [x - .018, .15, .036, .07] });
const player = object("character", .3);
const blueCorpse = object("corpse", .42);
const newCorpse = object("corpse", .3);
const anotherPlayer = object("character", .78);
const classNames = ["character", "corpse", "alien", "fire", "malfunction", "decompression-token", "sentry-gun", "escape-pod"];
const defaults = { mode: "once", frames: 3, stableMs: 1100, windowMs: 7000, durationMs: 4500 };
const replacement = { kind: "replacement", modelId: "nemesis", addedClass: "corpse",
  removedClass: "character", minConfidence: .84 };
const definition = (id, condition) => ({ id, cameraEvent: { ...defaults, conditions: [condition] } });
const init = (board, active, boardZones = zones) => {
  const events = createCameraEventBindings(board, boardZones, active);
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

function tryLoadNemesisBoard(boardId) {
  try {
    return JSON.parse(readFileSync(new URL(`../extensions/nemesis/boards/${boardId}.json`, import.meta.url), "utf8")).board;
  } catch {
    return null;
  }
}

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

test("either Nemesis marker starts one silent siren per room until both are gone", (t) => {
  if (!tryLoadNemesisBoard("nemesis-board-a")) { t.skip("Requires optional Nemesis add-on in extensions/nemesis"); return; }
  for (const side of ["a", "b"]) {
    const { board } = JSON.parse(readFileSync(new URL(`../extensions/nemesis/boards/nemesis-board-${side}.json`, import.meta.url)));
    const { definition: siren, rule } = cameraAnimationEvents(board).find(item => item.definition.id === "decompression-siren");
    assert.equal(siren.assetRef, "rotating-siren");
    assert.equal(siren.soundAssetRef, "none");
    assert.equal(siren.backgroundSoundAssetRef, undefined);
    assert.equal(rule.logic, "any");
    const decompression = object("decompression-token", .2);
    const sentry = object("sentry-gun", .4);
    for (const first of [decompression, sentry]) {
      const replay = init(board);
      const [start] = replay.readings([first]);
      assert.equal(start.animationId, siren.id);
      assert.equal(start.roomId, "near");
      replay.events.acknowledge(start, true);
      assert.deepEqual(replay.readings([decompression, sentry]), []);
      assert.deepEqual(replay.readings([sentry], 10), []);
      assert.deepEqual(replay.readings([], 12), [{ ...start, action: "stop" }]);
    }
  }
});

test("both Nemesis sides export the finale events and per-track routing", (t) => {
  if (!tryLoadNemesisBoard("nemesis-board-a")) { t.skip("Requires optional Nemesis add-on in extensions/nemesis"); return; }
  for (const side of ["a", "b"]) {
    const { board } = JSON.parse(readFileSync(new URL(`../extensions/nemesis/boards/nemesis-board-${side}.json`, import.meta.url)));
    const rules = cameraAnimationEvents(board);
    const events = createCameraEventBindings(board, zones);
    assert.deepEqual(events.observeTracks([
      { kind: "round", status: "confirmed", value: 1 }, { kind: "self-destruct", status: "confirmed", value: 2 },
    ], "10000-1-1"), []);
    const [explosion] = events.observeTracks([
      { kind: "round", status: "confirmed", value: 0 }, { kind: "self-destruct", status: "confirmed", value: 0 },
    ], "10500-1-2");
    assert.equal(explosion.animationId, "self-destruct-explosion");
    const { definition: finale, rule } = rules.find(item => item.definition.id === explosion.animationId);
    assert.ok(rule.suppressOthers && rule.mode === "track-hold");
    assert.deepEqual(finale.sequence.aftermathRoomIds, board.roomCatalog
      .filter(room => /^(\d{3}|TC(?:-\d+)?)$/.test(room.name)).map(room => room.id));
    const [jump] = events.observeTracks([
      { kind: "round", status: "confirmed", value: 0 }, { kind: "self-destruct", status: "confirmed", value: 2 },
    ], "11000-1-3");
    assert.equal(jump.animationId, "hyperspace-jump");
  }
});

test("Nemesis switches occupied escape pods from locked to unlocked after the manual protocol", (t) => {
  if (!tryLoadNemesisBoard("nemesis-board-a")) { t.skip("Requires optional Nemesis add-on in extensions/nemesis"); return; }
  for (const side of ["a", "b"]) {
    const { board } = JSON.parse(readFileSync(new URL(`../extensions/nemesis/boards/nemesis-board-${side}.json`, import.meta.url)));
    const rules = cameraAnimationEvents(board);
    const { definition: locked, rule } = rules.find(item => item.definition.id === "pod-standby");
    const { definition: unlocked, rule: unlockedRule } = rules.find(item => item.definition.id === "pod-emergency");
    assert.equal(locked.colorHex, "#ef231d");
    assert.equal(unlocked.colorHex, "#2dcc48");
    assert.equal(locked.defaultRoomIds, undefined);
    assert.equal(unlocked.defaultRoomIds, undefined);
    assert.equal(rule.mode, "while");
    assert.deepEqual(rule.roomIds.map(id => board.roomCatalog.find(room => room.id === id).name).sort(),
      ["A-1", "A-2", "B-1", "B-2"]);
    assert.deepEqual(unlockedRule.roomIds, rule.roomIds);
    assert.ok(!rules.some(({ definition }) => definition.id === "casualty-protocol"));

    const [slot, otherSlot] = rule.roomIds;
    const boardZones = [zone(slot, .1), { ...zone(otherSlot, .1), polygon: zone(otherSlot, .1).polygon
      .map(point => ({ ...point, y: point.y + .5 })) }, zone("ordinary-room", .6)];
    const modelReplay = init(board, [], boardZones);
    const pod = object("escape-pod", .28);
    const anotherPod = { ...pod, anchor: [.28, .71], box: [.262, .65, .036, .07] };
    const outsideSlot = object("escape-pod", .8);
    assert.deepEqual(modelReplay.readings([], 8), []);
    assert.deepEqual(modelReplay.readings([outsideSlot], 8), []);
    assert.deepEqual(modelReplay.readings([pod, outsideSlot], 2), []);
    const [start] = modelReplay.readings([pod, outsideSlot]);
    assert.deepEqual(start, { scope: "room", animationId: locked.id, roomId: slot, action: "start", event: true });
    modelReplay.events.acknowledge(start, true);
    assert.deepEqual(modelReplay.readings([object("hand", .28)], 6), []);
    modelReplay.events.syncStartedAnimations([animationEventKey("outside", "casualty-protocol")]);
    assert.deepEqual(modelReplay.readings([pod], 4), []);

    const protocol = animationEventKey("inside", "casualty-protocol");
    modelReplay.events.syncStartedAnimations([protocol]);
    const open = { ...start, animationId: unlocked.id };
    const switchActions = [{ ...start, action: "stop" }, open];
    assert.deepEqual(modelReplay.readings([pod, outsideSlot], 4), switchActions);
    for (const action of switchActions) modelReplay.events.acknowledge(action, true);
    assert.deepEqual(modelReplay.readings([pod, outsideSlot], 10), []);

    const reconnected = init(board, [], boardZones);
    reconnected.events.syncStartedAnimations([protocol]);
    assert.deepEqual(reconnected.readings([pod, anotherPod, outsideSlot], 5), [open, { ...open, roomId: otherSlot }]);
    assert.deepEqual(modelReplay.readings([outsideSlot], 6), [{ ...open, action: "stop" }]);
    modelReplay.events.acknowledge({ ...open, action: "stop" }, true);
    modelReplay.events.syncStartedAnimations([]);
    assert.deepEqual(modelReplay.readings([pod], 5), [start]);
  }
});

test("track effects repeat after a confirmed move away, including after the observer reconnects", (t) => {
  if (!tryLoadNemesisBoard("nemesis-board-a")) { t.skip("Requires optional Nemesis add-on in extensions/nemesis"); return; }
  const { board } = JSON.parse(readFileSync(new URL("../extensions/nemesis/boards/nemesis-board-a.json", import.meta.url)));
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
  const destructId = "self-destruct-explosion";
  assert.deepEqual(read(round(1), destruct(0)), [[destructId, "start"]]);
  events = createCameraEventBindings(board, zones, [{ scope: "inside", animationId: destructId, roomId: null }]);
  assert.deepEqual(read(round(1), destruct(0)), []);
  assert.deepEqual(read(round(1), destruct(1, "checking")), []);
  assert.deepEqual(read(round(1), destruct(1)), [[destructId, "stop"]]);
  assert.deepEqual(read(round(1), destruct(0)), [[destructId, "start"]]);
  assert.deepEqual(read(round(1), off), [[destructId, "stop"]]);
  assert.deepEqual(read(round(0), off), [["hyperspace-jump", "start"]]);
  assert.deepEqual(read(round(0), destruct(0)), [["self-destruct-explosion", "start"], ["hyperspace-jump", "stop"]]);
});

test("the first confirmed zero starts self-destruct and an outdated target does not block a retry", (t) => {
  if (!tryLoadNemesisBoard("nemesis-board-a")) { t.skip("Requires optional Nemesis add-on in extensions/nemesis"); return; }
  for (const side of ["a", "b"]) {
    const { board } = JSON.parse(readFileSync(new URL(`../extensions/nemesis/boards/nemesis-board-${side}.json`, import.meta.url)));
    const target = { scope: "inside", animationId: "self-destruct-explosion", roomId: null };
    const start = { ...target, action: "start", event: true };
    const events = createCameraEventBindings(board, zones);
    const read = (sequence, status = "confirmed") => events.observeTracks([
      { kind: "self-destruct", status, value: 0 },
    ], `${10000 + sequence * 250}-1-${sequence}`);
    assert.deepEqual(read(1, "checking"), []);
    assert.deepEqual(read(2), [start]);
    events.acknowledge(start, true);
    events.syncTrackTargets([target]);
    assert.deepEqual(read(3), []);

    events.syncTrackTargets([]);
    assert.deepEqual(read(4), [start]);
    events.acknowledge(start, false);
    assert.deepEqual(read(5), [start]);
  }
});

test("the skull and round zero select the failed-jump variant on both board sides", (t) => {
  if (!tryLoadNemesisBoard("nemesis-board-a")) { t.skip("Requires optional Nemesis add-on in extensions/nemesis"); return; }
  for (const side of ["a", "b"]) {
    const { board } = JSON.parse(readFileSync(new URL(`../extensions/nemesis/boards/nemesis-board-${side}.json`, import.meta.url)));
    const events = createCameraEventBindings(board, zones);
    const skull = { kind: "self-destruct", status: "confirmed", value: 0 };
    const round = { kind: "round", status: "confirmed", value: 0 };
    const actions = events.observeTracks([round, skull], "10500-1-2");
    assert.deepEqual(actions, [{
      scope: "inside", animationId: "self-destruct-explosion", roomId: null, action: "start", event: true, abortRound: 0,
    }]);
    events.acknowledge(actions[0], true);
    assert.deepEqual(events.observeTracks([round, skull], "11000-1-3"), []);

    const normal = createCameraEventBindings(board, zones);
    const [alreadyStarted] = normal.observeTracks([skull], "10500-1-2");
    assert.equal(alreadyStarted.abortRound, undefined);
    normal.acknowledge(alreadyStarted, true);
    assert.deepEqual(normal.observeTracks([round, skull], "11000-1-3"), actions);
    normal.acknowledge(actions[0], true);
    assert.deepEqual(normal.observeTracks([round, skull], "11500-1-4"), []);
  }
});

test("the model count rule uses stable distinct boxes and the configured threshold", () => {
  const effect = definition("destruction", { kind: "count", modelId: "nemesis",
    className: "fire", minCount: 9, minConfidence: .9 });
  effect.cameraEvent.mode = "hold";
  const replay = init({ insideFx: { animations: [effect] } });
  const markers = Array.from({ length: 9 }, (_, i) => object("fire", .1 + .09 * i));
  assert.deepEqual(replay.readings([...markers.slice(0, 8), markers[0]]), []);
  assert.deepEqual(replay.readings(markers, 2), []);
  const [start] = replay.readings(markers, 1);
  assert.equal(start.animationId, "destruction");
  replay.events.acknowledge(start, true);
  assert.deepEqual(replay.readings([], 2), []);
  assert.deepEqual(replay.readings([], 1), [{ ...start, action: "stop" }]);
});

test("the server sequence fixes each impact sound to its visual detonation and schedules zero at jump time", () => {
  const sound = "/resources/sounds/test.mp3";
  const settings = { durationMs: 18000, detonationCount: 25, maxParallel: 3, impactSound: sound };
  const blast = makeEffectSequence(settings, "ship-breakup", () => .63);
  const animation = { id: "finale", boardId: "nemesis", startedAtEpochMs: 10000, effectSequence: blast };
  const [warning, ...cues] = sequenceAudio(animation);
  assert.equal(warning.soundPhaseEndsAtEpochMs, 28000);
  assert.equal(cues.length, 25);
  assert.ok(cues.every(cue => cue.soundPhaseEndsAtEpochMs === warning.soundPhaseEndsAtEpochMs));
  assert.equal(sequenceAudio({ ...animation, effectSequence: { ...blast, keepAlarm: true } })[0].soundPhaseEndsAtEpochMs, undefined);
  assert.deepEqual(cues.map(cue => cue.startedAtEpochMs), blast.detonations.map(hit => 10000 + hit.time * 1000));
  assert.ok(blast.detonations.every(hit => hit.time < 18));
  assert.notDeepEqual(blast.detonations, makeEffectSequence(settings, "ship-breakup", () => .26).detonations);
  animation.effectSequence = makeEffectSequence({ countdownSeconds: 8, countdownVoice: sound, impactSound: sound }, "hyperspace-jump");
  const [alarm, ...steps] = sequenceAudio(animation);
  assert.equal(alarm.soundPhaseEndsAtEpochMs, 18000);
  assert.deepEqual(steps.at(-2), { ...steps.at(-2), soundOffsetSec: 0, startedAtEpochMs: 18000 });
  assert.equal(steps.at(-1).startedAtEpochMs, 18000);
  assert.deepEqual(sequenceAudio({ ...animation, fadeOutStartedAtEpochMs: 16000 }), []);
  assert.deepEqual(sequenceAudio({ ...animation, fadeOutStartedAtEpochMs: 18100 }), []);
});

test("stopping a presentation fades a playing voice, drops queued speech and lets a naturally ended run finish", () => {
  const sequence = makeEffectSequence({ introVoice: "/resources/sounds/test.mp3", announcementDelayMs: 950 },
    "warning-beacons", () => .44);
  const effect = { id: "alert", boardId: "facility", startedAtEpochMs: 10000, durationMs: 9000,
    fadeDurationMs: 650, effectSequence: sequence };
  const [, voice] = sequenceAudio(effect);
  assert.equal(audioStopTransition(voice, { at: 10200, durationMs: 650 }, 10200), undefined);
  assert.deepEqual(audioStopTransition(voice, { at: 12500, durationMs: 650 }, 12500), { at: 12500, durationMs: 650 });
  assert.deepEqual(audioStopTransition(voice, undefined, 12500), { at: 12500, durationMs: 650 });
  assert.deepEqual(audioStopTransition(voice, undefined, 19000), { finish: true });
  assert.deepEqual(sequenceAudio({ ...effect, fadeOutStartedAtEpochMs: 12500 }), []);
});

test("finale lighting fades by room and hyperspace pulses persist at cruise", () => {
  const blast = makeEffectSequence({ fadeWindowMs: 6500, roomFadeMs: 1700, powerFlicker: true },
    "ship-breakup", () => .43);
  const sampleRoom = id => Array.from({ length: 83 }, (_, tick) => powerLevel(blast, tick * 100, id));
  const port = sampleRoom("port");
  const starboard = sampleRoom("starboard");
  assert.equal(port[0], 1);
  assert.equal(starboard[0], 1);
  assert.notDeepEqual(port, starboard);
  assert.ok(port.some((level, tick) => tick > 0 && level > port[tick - 1]));
  assert.equal(powerLevel(blast, powerFadeEnd(blast), "port"), 0);

  const jump = makeEffectSequence({
    keepOutside: true, showCountdown: false, outsideSpeed: 2.35, outsideIntensity: 1.46,
  }, "hyperspace-jump", () => .5);
  assert.equal(jump.showCountdown, false);
  const spacing = jump.chargePulses.slice(1).map((pulse, index) => pulse.time - jump.chargePulses[index].time);
  assert.ok(spacing.length > 3 && spacing[0] > spacing.at(-1) * 2);
  const cruise = cruisePulses(jump, 250);
  assert.equal(cruise.length, 2);
  assert.deepEqual(cruisePulses(JSON.parse(JSON.stringify(jump)), 250), cruise);
  assert.notDeepEqual(cruisePulses(jump, 255), cruise);
  const animation = { effectSequence: jump, startedAtEpochMs: 20000 };
  assert.deepEqual(outsideBoost(animation, 20000), { speed: 1, intensity: 1 });
  assert.equal(outsideBoost(animation, 25000).speed, 1 + (2.35 - 1) / 4);
  assert.deepEqual(outsideBoost(animation, 90000), { speed: 2.35, intensity: 1.46 });
});

test("finales use one scheduled start, preserve selected overlays and cue alternate sounds on the same timeline", () => {
  const sound = name => `/resources/sounds/${name}.mp3`;
  const blast = makeEffectSequence({ durationMs: 18000, detonationCount: 6, audioLeadMs: 1250,
    audioOffsetMs: 60, retainAnimationIds: ["intruder-alert"], impactSound: sound("boom"),
    alternateImpactSound: sound("sharp"), hullSound: sound("hull") }, "ship-breakup", () => .5);
  const startedAtEpochMs = effectStartTime(blast, 10000, 10400, true);
  assert.equal(startedAtEpochMs, 11250);
  assert.equal(effectStartTime(blast, 10000, 14000, true), 14000);
  assert.equal(effectStartTime(blast, 10000, 10400, false), 10400);
  const animation = { id: "blast", effectSequence: blast, startedAtEpochMs, boardId: "nemesis" };
  assert.equal(retainsAnimation(animation, { scope: "global", type: "intruder-alert", boardId: "nemesis" }), true);
  assert.equal(retainsAnimation(animation, { scope: "room", type: "intruder-alert", boardId: "nemesis" }), false);
  assert.equal(retainsAnimation(animation, { scope: "global", type: "intruder-alert", boardId: "another" }), false);
  assert.deepEqual(effectSoundPaths(animation), [sound("boom"), sound("sharp"), sound("hull")]);
  const [alarm, hull, ...impacts] = sequenceAudio(animation);
  assert.equal(alarm.soundStartAtEpochMs, 11310);
  assert.equal(hull.soundStartAtEpochMs, 11310);
  assert.equal(hull.soundPhaseEndsAtEpochMs, 29310);
  assert.deepEqual(impacts.slice(0, 3).map(impact => impact.soundAssetRef), ["boom", "sharp", "boom"].map(sound));
  assert.deepEqual(impacts.map(impact => impact.soundStartAtEpochMs),
    blast.detonations.map(detonation => startedAtEpochMs + detonation.time * 1000 + 60));

  const jump = makeEffectSequence({ earlyPulseMs: 1420, latePulseMs: 230, earlyTravelMs: 920, lateTravelMs: 250,
    pulseDirection: "right-to-left", impactSound: sound("jump"), audioOffsetMs: 60 }, "hyperspace-jump", () => .5);
  assert.ok(jump.chargePulses.length >= 15);
  assert.ok(jump.chargePulses.at(-1).travelSeconds < jump.chargePulses[0].travelSeconds / 2);
  assert.ok([...jump.chargePulses, ...cruisePulses(jump, 30)].every(pulse => pulse.direction === 1));
  assert.equal(sequenceAudio({ ...animation, effectSequence: jump }).at(-1).soundStartAtEpochMs, 21310);
});

test("an exclusive held finale wins by priority and releases smoothly while fading", () => {
  const room = { id: "room", boardId: "nemesis", scope: "room", type: "power", startedAtEpochMs: 1000 };
  const mine = { id: "mine", boardId: "nemesis", scope: "room", type: "mine-lamps", startedAtEpochMs: 1000 };
  const jump = { ...room, id: "jump", scope: "global", hold: true, suppressOthers: true, cameraEventPriority: 1 };
  const seq = makeEffectSequence({ durationMs: 22000, fadeWindowMs: 2000, roomFadeMs: 1000,
    retainRoomAnimationIds: ["mine-lamps"] }, "ship-breakup", () => .5);
  const blast = { ...jump, id: "blast", cameraEventPriority: 3, fadeEnabled: true, fadeDurationMs: 1000, effectSequence: seq };
  assert.equal(presentationFor([room, jump, blast], "nemesis", 30000), blast);
  assert.equal(presentationFor([room, jump, { ...blast, fadeOutStartedAtEpochMs: 30000 }], "nemesis", 30000), jump);
  assert.equal(presentationFor([room, { ...jump, startedAtEpochMs: 31000 }], "nemesis", 30000), undefined);

  const fadingBlast = { ...blast, fadeOutStartedAtEpochMs: 30000 };
  assert.equal(releasingPresentationFor([room, mine, fadingBlast], "nemesis", 30000), fadingBlast);
  assert.equal(releasingPresentationFor([room, mine, fadingBlast], "nemesis", 30500), fadingBlast);
  assert.equal(releasingPresentationFor([room, mine, fadingBlast], "nemesis", 31000), undefined);
  assert.equal(presentationReleaseLevel(fadingBlast, fadingBlast, 30000, "r1"), 1);
  assert.equal(presentationReleaseLevel(fadingBlast, mine, 30000, "r1"), 1);
  assert.equal(presentationReleaseLevel(fadingBlast, room, 30000, "r1"), 0);
  const mid = presentationReleaseLevel(fadingBlast, room, 30500, "r1");
  assert.ok(mid > 0.45 && mid < 0.55, `expected smooth midpoint crossfade, got ${mid}`);
  assert.equal(presentationReleaseLevel(fadingBlast, room, 31000, "r1"), 1);
});

test("ship-breakup detonation waves keep bounded spacing across random seeds to avoid silent gaps", () => {
  for (let s = 1; s <= 40; s++) {
    let state = s * 7919;
    const rng = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296;
    const seq = makeEffectSequence({ durationMs: 22000, detonationCount: 28, maxParallel: 3,
      flashGroups: [{ roomIds: ["r1", "r2"] }] }, "ship-breakup", rng);
    const waveTimes = [...new Set(seq.detonations.map(d => d.wave))]
      .map(w => Math.min(...seq.detonations.filter(d => d.wave === w).map(d => d.time)))
      .sort((a, b) => a - b);
    const maxGap = Math.max(...waveTimes.slice(1).map((t, i) => t - waveTimes[i]));
    assert.ok(maxGap <= 1.95, `seed ${s} had excessive inter-wave gap ${maxGap.toFixed(2)}s`);
  }
});

test("the introduction precedes the full countdown and speech replaces the zero cue", () => {
  const sound = name => `/resources/sounds/${name}.mp3`;
  const sequence = makeEffectSequence({ introDurationMs: 2600, countdownSeconds: 10, introVoice: sound("intro"),
    countdownVoice: sound("count"), jumpVoice: sound("voice"), impactSound: sound("drive"),
    jumpVoiceWindowMs: 1900, lightFlickerAmount: .78 }, "hyperspace-jump", () => .5);
  const base = 10000;
  const sounds = sequenceAudio({ id: "jump", startedAtEpochMs: base, effectSequence: sequence });
  assert.equal(sequence.durationMs, 12600);
  assert.equal(sounds.find(cue => cue.id === "jump:intro").soundStartAtEpochMs, base);
  assert.equal(sounds.find(cue => cue.id === "jump:voice-0").soundStartAtEpochMs, base + 2600);
  const digits = sounds.filter(cue => cue.id.startsWith("jump:voice-"));
  assert.deepEqual(digits.map(cue => cue.soundOffsetSec), [10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
  const voice = sounds.find(cue => cue.id === "jump:jump-voice");
  assert.equal(voice.soundStartAtEpochMs, base + 12600);
  assert.equal(sounds.at(-1).soundStartAtEpochMs, voice.soundStartAtEpochMs);
  assert.equal(sounds.at(-1).duckUntil, voice.soundStartAtEpochMs + 1900);
  const flicker = id => Array.from({ length: 60 }, (_, i) => hyperspaceLightLevel(sequence, i / 5, id));
  assert.notDeepEqual(flicker("room"), flicker("corridor"));
  assert.ok(flicker("corridor").some(level => level === 0) && flicker("corridor").some(level => level > .1));
});

test("detonations assign distinct styles and sounds while fire retains its own ignition time", () => {
  let seed = 600;
  const random = () => (seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) / 4294967296;
  const sound = name => `/resources/sounds/${name}.mp3`;
  const sequence = makeEffectSequence({
    durationMs: 22000, detonationCount: 24, detonationStyles: ["shockwave", "rupture", "electrical", "cascade", "unknown"],
    impactSound: sound("blast"), alternateImpactSound: sound("alternate"), ruptureSound: sound("rip"),
    electricalSound: sound("arc"), cascadeSound: sound("cluster"), breakupVoice: sound("dying"),
  }, "ship-breakup", random);
  const sounds = sequenceAudio({ id: "blast", startedAtEpochMs: 10000, effectSequence: sequence });
  const impacts = sounds.filter(cue => cue.id.startsWith("blast:impact-"));
  assert.deepEqual(new Set(sequence.detonations.map(cue => cue.style)), new Set(["shockwave", "rupture", "electrical", "cascade"]));
  assert.equal(new Set(impacts.map(cue => cue.soundAssetRef)).size, 5);
  assert.ok(new Set(sequence.detonations.map(cue => cue.size)).size > 12);
  assert.deepEqual(impacts.map(cue => cue.soundPlaybackRate), sequence.detonations.map(cue => cue.soundRate));
  assert.equal(sounds.find(cue => cue.id === "blast:breakup-voice").soundAssetRef, sound("dying"));
  const firstRoom = shipFireStart(sequence, "room-a", 3.2);
  const nextRoom = shipFireStart(sequence, "room-b", 3.9);
  assert.ok(firstRoom > 3.2 && nextRoom > firstRoom && nextRoom < 4.5);
  assert.ok(shipFireStart(sequence, "untouched") < 22);
});

test("spark bursts alternate locations and sharp accents follow existing detonation times", () => {
  const crackSound = "/resources/sounds/test-crack.mp3";
  const settings = { durationMs: 12000, detonationCount: 8, impactSound: "/resources/sounds/test-blast.mp3" };
  const enhanced = { ...settings, sparkRoomIds: ["room"], sparkCorridorIds: ["hall"],
    sparkBurstCount: 6, crackSound, crackCount: 3, audioOffsetMs: 60 };
  const baseline = makeEffectSequence(settings, "ship-breakup", () => .42);
  const sequence = makeEffectSequence(enhanced, "ship-breakup", () => .42);
  assert.deepEqual(makeEffectSequence(enhanced, "ship-breakup", () => .42), sequence);
  assert.deepEqual(sequence.detonations.map(({ crack, ...hit }) => hit), baseline.detonations);
  assert.deepEqual(sequence.sparkBursts.map(burst => burst.roomId), ["room", "hall", "room", "hall", "room", "hall"]);
  assert.ok(sequence.sparkBursts.every((burst, index, list) =>
    burst.time > (list[index - 1]?.time ?? 0) && burst.time + burst.duration < sequence.durationMs / 1000));
  assert.deepEqual(baseline.sparkBursts, []);

  const cues = sequenceAudio({ id: "finale", startedAtEpochMs: 30000, effectSequence: sequence });
  const accents = cues.filter(cue => cue.soundAssetRef === crackSound);
  assert.equal(accents.length, 3);
  for (const accent of accents) {
    const index = Number(accent.id.split("-").at(-1));
    const impact = cues.find(cue => cue.id === `finale:impact-${index}`);
    assert.equal(accent.soundStartAtEpochMs, impact.soundStartAtEpochMs);
    assert.equal(accent.soundPhaseEndsAtEpochMs, 42060);
  }
  assert.ok(effectSoundPaths({ sequence: enhanced }).includes(crackSound));
});

test("the five-count jump and extended failure speech keep their configured timing on both boards", (t) => {
  if (!tryLoadNemesisBoard("nemesis-board-a")) { t.skip("Requires optional Nemesis add-on in extensions/nemesis"); return; }
  for (const side of ["a", "b"]) {
    const { board } = JSON.parse(readFileSync(new URL(`../extensions/nemesis/boards/nemesis-board-${side}.json`, import.meta.url)));
    const wrap = (id, asset) => {
      const def = board.insideFx.animations.find(item => item.id === id);
      return { id, startedAtEpochMs: 20000, soundAssetRef: def.soundAssetRef,
        effectSequence: makeEffectSequence(def.sequence, asset, () => .5) };
    };
    const jump = wrap("hyperspace-jump", "hyperspace-jump");
    const timeline = sequenceAudio(jump);
    assert.equal(jump.effectSequence.durationMs, 6600);
    assert.equal(jump.effectSequence.pulseDirection, -1);
    assert.ok(jump.effectSequence.hullGlow > 0);
    assert.equal(jump.effectSequence.hullPulseHz, .5);
    assert.match(timeline.find(cue => cue.id.endsWith(":intro")).soundAssetRef, /jump-count-prefix/);
    const digits = timeline.filter(cue => cue.id.includes(":voice-"));
    assert.deepEqual(digits.map(cue => cue.soundOffsetSec), [5, 4, 3, 2, 1]);
    assert.equal(digits[0].soundStartAtEpochMs, 21660);
    assert.equal(timeline.at(-1).soundStartAtEpochMs, 26660);
    assert.ok(cruisePulses(jump.effectSequence, 20).every(pulse => pulse.direction === -1));

    const blast = wrap("self-destruct-explosion", "ship-breakup");
    const [alarm, , warning] = sequenceAudio(blast);
    assert.match(alarm.soundAssetRef, /warning-alarm/);
    assert.equal(alarm.duckUntil, 26860);
    assert.equal(alarm.soundPhaseEndsAtEpochMs, 42060);
    assert.equal(warning.id, "self-destruct-explosion:breakup-voice");
    assert.equal(warning.soundDurationSec, 14.9);
    assert.match(warning.soundAssetRef, /voice-extended/);
    assert.ok(blast.effectSequence.sparkBursts.length > 10);
    assert.equal(blast.effectSequence.detonations.filter(hit => hit.crack).length, 6);
  }
});

test("the warp shutdown inherits the running scene and keeps drifting through most of the breakup", (t) => {
  if (!tryLoadNemesisBoard("nemesis-board-a")) { t.skip("Requires optional Nemesis add-on in extensions/nemesis"); return; }
  const { board } = JSON.parse(readFileSync(new URL("../extensions/nemesis/boards/nemesis-board-a.json", import.meta.url)));
  const definitions = board.insideFx.animations;
  const warpDef = definitions.find(item => item.id === "hyperspace-jump");
  const warp = makeEffectSequence(warpDef.sequence, "hyperspace-jump");
  const definition = definitions.find(item => item.id === "self-destruct-explosion");
  const breakup = makeEffectSequence(definition.sequence, "ship-breakup");
  const now = 15000;
  const startedAtEpochMs = now + breakup.audioLeadMs;
  const jump = { id: "jump", effectSequence: warp, startedAtEpochMs: now - 6500, suppressOthers: true };
  const abortedJump = makeJumpAbortTransition(breakup, jump, warpDef, now, startedAtEpochMs);
  const event = { id: "fail", boardId: board.boardId, startedAtEpochMs, suppressOthers: true,
    effectSequence: { ...breakup, abortedJump } };
  assert.equal(abortedJump.elapsed, 6500);
  assert.equal(abortedJump.warp, warp);
  assert.equal(abortedJump.brightness, warpDef.intensity * warpDef.opacity);
  assert.equal(presentationFor([event], board.boardId, now), event);
  assert.deepEqual(outsideBoost(event, now), outsideBoost(jump, now));
  assert.deepEqual(outsideBoost(event, now + breakup.jumpAbort.collapseMs), { speed: 1, intensity: 1 });
  const ageAtStart = -abortedJump.leadMs;
  const start = jumpAbortFrame(event.effectSequence, ageAtStart);
  assert.equal(start.age, 6.5);
  assert.equal(start.startAge, start.age);
  assert.equal(start.progress, 0);
  assert.equal(start.handoff, 0);
  assert.ok(start.durationMs >= breakup.durationMs * .9);
  const frameAt = elapsed => jumpAbortFrame(event.effectSequence, ageAtStart + elapsed);
  const firstSecond = frameAt(1000);
  const late = frameAt(start.durationMs - 1000);
  const last = frameAt(start.durationMs);
  assert.ok(firstSecond.handoff > .9 && firstSecond.handoff < 1);
  assert.equal(frameAt(1200).handoff, 1);
  assert.ok(late.progress < 1 && late.age < last.age);
  assert.ok(last.age - late.age < (firstSecond.age - start.age) / 4);
  assert.equal(last.progress, 1);
  const intruder = { id: "intruder", type: "intruder-alert", scope: "global", boardId: board.boardId };
  const roomFire = { id: "room-fire", scope: "room" };
  assert.equal(presentationPowerLevel(event, intruder, ageAtStart), 0);
  assert.equal(presentationPowerLevel(event, intruder, ageAtStart + 1800), 1);
  assert.equal(presentationPowerLevel(event, roomFire, ageAtStart + 500, "a-01"), 0);
  const cruising = { ...jump, startedAtEpochMs: now - 10500 };
  const cruisingAbort = makeJumpAbortTransition(breakup, cruising, warpDef, now, startedAtEpochMs);
  assert.equal(jumpAbortFrame({ ...breakup, abortedJump: cruisingAbort }, ageAtStart).age, 10.5);
  const shortBreakup = { ...event.effectSequence, durationMs: 4000 };
  assert.equal(jumpAbortFrame(shortBreakup, 4000).progress, 1);
});

test("the breakup hands off from the actual jump age, including while it is queued or fading", () => {
  const warp = makeEffectSequence({ countdownSeconds: 5 }, "hyperspace-jump");
  const breakup = makeEffectSequence({ jumpAbort: { jumpAnimationId: "warp", audioFadeMs: 1200 } }, "ship-breakup");
  const now = 15000;
  const jump = { id: "warp", effectSequence: warp, opacity: .8, fadeEnabled: true, fadeDurationMs: 600, hold: true };
  const pending = makeJumpAbortTransition(breakup, { ...jump, startedAtEpochMs: now + 250 }, null, now, now);
  assert.equal(pending.brightness, 0);
  assert.equal(pending.elapsed, 0);
  assert.equal(pending.sourceId, jump.id);
  const simultaneous = makeJumpAbortTransition(breakup, null, null, now, now);
  assert.equal(simultaneous.brightness, 0);
  assert.equal(simultaneous.elapsed, 0);
  const prelude = { ...jump, startedAtEpochMs: now - 200 };
  const early = makeJumpAbortTransition(breakup, prelude, null, now, now);
  assert.equal(early.elapsed, 200);
  assert.equal(early.brightness, .8 * jumpVisualFade(prelude, now));
  assert.ok(early.brightness > 0 && early.brightness < early.nominalBrightness);
  const stopping = { ...jump, startedAtEpochMs: now - 1700, fadeOutStartedAtEpochMs: now - 300 };
  const interruptedFade = makeJumpAbortTransition(breakup, stopping, null, now, now);
  assert.equal(interruptedFade.brightness, .4);
});

test("Nemesis uses one dedicated jump abort announcement and preserves standalone breakup speech", (t) => {
  if (!tryLoadNemesisBoard("nemesis-board-a")) { t.skip("Requires optional Nemesis add-on in extensions/nemesis"); return; }
  for (const boardId of ["nemesis-board-a", "nemesis-board-b"]) {
    const { board } = JSON.parse(readFileSync(new URL(`../extensions/nemesis/boards/${boardId}.json`, import.meta.url)));
    const definition = board.insideFx.animations.find(item => item.id === "self-destruct-explosion");
    const breakup = makeEffectSequence(definition.sequence, "ship-breakup");
    const now = 15000;
    const startedAtEpochMs = now + breakup.audioLeadMs;
    const abortedJump = { sourceId: "warp", leadMs: breakup.audioLeadMs };
    const event = { id: "fail", boardId, startedAtEpochMs, effectSequence: { ...breakup, abortedJump } };
    const cues = sequenceAudio(event);
    const warning = cues.find(cue => cue.id === "fail:jump-abort");
    assert.equal(warning.soundAssetRef, "/resources/sounds/nemesis-jump-abort-voice-de.mp3");
    assert.equal(warning.soundStartAtEpochMs, startedAtEpochMs + 60);
    for (const bed of cues.slice(0, 2)) {
      assert.equal(bed.soundStartAtEpochMs, now + 60);
      assert.equal(bed.soundFadeInMs, breakup.jumpAbort.audioFadeMs);
    }
    assert.equal(warning.soundDurationSec, breakup.jumpAbort.voiceWindowMs / 1000);
    assert.ok(!cues.some(cue => cue.id === "fail:breakup-voice"));
    assert.ok(effectSoundPaths(definition).includes(warning.soundAssetRef));
    const standalone = sequenceAudio({ ...event, effectSequence: breakup });
    assert.ok(!standalone.some(cue => cue.id === warning.id));
    assert.ok(standalone.some(cue => cue.id === "fail:breakup-voice"));

    const { continueWithBreakupVoice, ...originalAbort } = definition.sequence.jumpAbort;
    const legacy = makeEffectSequence({ ...definition.sequence, jumpAbort: originalAbort }, "ship-breakup");
    const followedByBreakup = sequenceAudio({ ...event, effectSequence: { ...legacy, abortedJump: {} } });
    assert.equal(followedByBreakup.find(cue => cue.id === "fail:breakup-voice").soundStartAtEpochMs,
      warning.soundStartAtEpochMs + breakup.jumpAbort.voiceWindowMs);
  }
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

test("manual play-once coded cues use their configured event durations", (t) => {
  if (!tryLoadNemesisBoard("nemesis-board-a")) { t.skip("Requires optional Nemesis add-on in extensions/nemesis"); return; }
  const window = {};
  const source = readFileSync(new URL("../src/app/runtime/animation/runtime-runtime-controls.js", import.meta.url), "utf8");
  runInNewContext(source, { window });
  const { board } = JSON.parse(readFileSync(new URL("../extensions/nemesis/boards/nemesis-board-a.json", import.meta.url)));
  for (const [id, durationMs] of [["self-destruct-explosion", 9000], ["hyperspace-jump", 5800]]) {
    const cue = board.insideFx.animations.find(item => item.id === id);
    cue.playbackMode = "play-once-disappear";
    cue.cameraEvent.durationMs = durationMs;
  }
  const { board: lockdown } = JSON.parse(readFileSync(new URL("../extensions/nemesis/boards/nemesis-lockdown-a.json", import.meta.url)));
  const manualCue = { ...lockdown.insideFx.animations.find(item => item.id === "alert-procedure") };
  assert.equal(manualCue.manualDurationMs, 9000);
  delete manualCue.cameraEvent;
  board.insideFx.animations.push(manualCue);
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
  controls.upsertGlobalAnimation("casualty-protocol", 4);
  controls.upsertGlobalAnimation(manualCue.id, 4);
  assert.deepEqual(commands.map(command => command.animation.durationSec), [9, 5.8, 4.5, 9]);
  assert.equal(commands.at(-1).animation.soundAssetRef, manualCue.soundAssetRef);
  assert.equal(commands.at(-1).animation.soundLoop, false);
  assert.ok(commands.every(command => command.mutationType === "trigger-global" && !command.loopUntilStopped));
});

test("Lockdown uses the respective OG alarm for each event and separates self-destruct flashes by area", (t) => {
  if (!tryLoadNemesisBoard("nemesis-board-a")) { t.skip("Requires optional Nemesis add-on in extensions/nemesis"); return; }
  const load = boardId => JSON.parse(readFileSync(new URL(`../extensions/nemesis/boards/${boardId}.json`, import.meta.url))).board;
  const original = load("nemesis-board-a").insideFx.animations;
  const originalJump = original.find(item => item.id === "hyperspace-jump");
  const originalDestruct = original.find(item => item.id === "self-destruct-explosion");
  for (const boardId of ["nemesis-lockdown-a", "nemesis-lockdown-b"]) {
    const board = load(boardId);
    const alert = board.insideFx.animations.find(item => item.id === "alert-procedure");
    const selfDestruct = board.insideFx.animations.find(item => item.id === "facility-self-destruct");
    assert.equal(alert.soundAssetRef, originalJump.soundAssetRef);
    assert.equal(selfDestruct.soundAssetRef, originalDestruct.soundAssetRef);
    assert.equal(alert.cameraEvent.mode, "entry");
    assert.equal(alert.cameraEvent.conditions[0].kind, "count");
    assert.equal(alert.cameraEvent.conditions[0].className, "alert-marker");
    assert.equal(selfDestruct.cameraEvent.conditions[0].kind, "track-meet");
    assert.equal(board.insideFx.animations.find(item => item.id === "intruder-alert").sequence.flashGroupsFrom, selfDestruct.id);
    const sequence = makeEffectSequence(alert.sequence, alert.assetRef);
    const printedSirens = board.roomCatalog.filter(room => /^R\d+$/.test(room.name)).map(room => room.id);
    const mineLights = board.roomCatalog.filter(room => /^Mine light \d+$/.test(room.name)).map(room => room.id);
    assert.deepEqual(sequence.beaconRoomIds, [...printedSirens, ...mineLights]);
    assert.deepEqual(sequence.beaconColorsByRoom, Object.fromEntries(mineLights.map(id => [id, "#ffa12b"])));
    assert.deepEqual(sequence.beaconBeamOnlyRoomIds, mineLights);
    assert.equal(sequence.beaconBeamWidth, 72);
    assert.ok(alert.speed < 1);
    const [alarm, announcement] = sequenceAudio({ ...alert, startedAtEpochMs: 20000, durationMs: alert.manualDurationMs, effectSequence: sequence });
    assert.equal(alarm.soundStartAtEpochMs, 20000);
    assert.equal(alarm.soundLoop, false);
    assert.equal(alarm.soundPhaseEndsAtEpochMs, 29000);
    assert.equal(announcement.soundStartAtEpochMs, 20950);
    assert.equal(announcement.soundAssetRef, alert.sequence.introVoice);
    assert.equal(announcement.soundPhaseEndsAtEpochMs, undefined);
    const destruction = makeEffectSequence(selfDestruct.sequence, selfDestruct.assetRef);
    assert.equal(destruction.flashGroups.length, boardId.endsWith("a") ? 3 : 5);
    assert.equal(destruction.warningBeaconAnimationId, alert.id);
    assert.deepEqual(destruction.powerLightAnimationIds,
      [board.roomFx.selectedAnimationId, "alert-room-consoles", "facility-generator-online"]);
    assert.deepEqual(destruction.warningBeaconIntensityByRoom, {});
    assert.deepEqual(sequence.beaconIntensityByRoom, Object.fromEntries(mineLights.map(id => [id, .32])));
    assert.equal(board.insideFx.animations.find(item => item.id === "hull-flicker").sequence.flashGroupsFrom, selfDestruct.id);
    const outage = board.insideFx.animations.find(item => item.id === "power-outage");
    const outageSequence = makeEffectSequence(outage.sequence, outage.assetRef);
    assert.equal(outageSequence.staggerPowerByRoom, true);
    assert.equal(outage.loopUntilStopped, true);
    const presentation = { boardId, effectSequence: destruction };
    const lamp = { id: "fixture-mine", boardId, type: "mine-lamps", scope: "room" };
    assert.equal(retainsAnimation(presentation, lamp), mineLights.length > 0);
    if (mineLights.length) assert.equal(presentationPowerLevel(presentation, lamp, 30000, mineLights[0]), 1);
    const flashes = destruction.flashGroups.flatMap(group => group.roomIds);
    assert.equal(new Set(flashes).size, flashes.length);
    assert.ok(destruction.detonations.every(detonation => Number.isInteger(detonation.wave)));
    assert.ok(destruction.intruderAlertIntensity > 0);
    assert.ok(destruction.alarmVolume >= 0.6, `${boardId} self-destruct alarm should be clearly audible`);
    assert.equal(destruction.hullSound, originalDestruct.sequence.hullSound);
    assert.equal(destruction.detonations.length, 28);
    // Lockdown self-destruct fire must ONLY ignite rooms (never corridors), while corridors still spark & flash!
    const nameById = new Map(board.roomCatalog.map(room => [room.id, room.name]));
    const roomOnlyIds = board.roomCatalog.filter(room => /^\d{3}$/.test(room.name)).map(room => room.id);
    const corridorIds = board.roomCatalog.filter(room => /^\d{3}-\d{3}$/.test(room.name)).map(room => room.id);
    assert.deepEqual(destruction.explosionRoomIds, roomOnlyIds);
    assert.deepEqual(destruction.aftermathRoomIds, roomOnlyIds);
    assert.ok(destruction.aftermathRoomIds.every(id => /^\d{3}$/.test(nameById.get(id))),
      `${boardId} self-destruct aftermathRoomIds must only burn rooms, never corridors`);
    assert.ok(corridorIds.length >= 30 && corridorIds.every(id => selfDestruct.sequence.sparkCorridorIds.includes(id)),
      `${boardId} corridors must keep electrical sparks during self-destruct`);
    assert.ok(corridorIds.every(id => destruction.afterSparkRoomIds.includes(id)),
      `${boardId} corridors must keep electrical after-sparks after self-destruct`);
    assert.ok(selfDestruct.fadeDurationMs >= 1000, `${boardId} self-destruct undo crossfade should be smooth`);
    const [destructAlarm, hullBed, systemFailure] = sequenceAudio({ ...selfDestruct, startedAtEpochMs: 20000, effectSequence: destruction });
    assert.equal(destructAlarm.soundAssetRef, originalDestruct.soundAssetRef);
    assert.equal(hullBed.soundAssetRef, originalDestruct.sequence.hullSound);
    assert.equal(systemFailure.soundAssetRef, "/resources/sounds/lockdown-facility-failure-de.mp3");
  }
});

test("room outages stagger random light failures, share their exact schedule with sound and leave unrelated effects alone", () => {
  const settings = { powerLightAnimationIds: ["lamp"], staggerPowerByRoom: true, fadeWindowMs: 8200, roomFadeMs: 1400,
    powerFlicker: true, powerLossSound: "/resources/sounds/drop.mp3" };
  const rooms = Array.from({ length: 5 }, (_, i) => ({ id: `light-${i}`, roomId: `room-${i}`, boardId: "facility",
    scope: "room", type: "lamp", startedAtEpochMs: 800, hold: true }));
  const now = 1000;
  const run = (kind, random) => capturePowerLights(makeEffectSequence(settings, kind, random), "facility", rooms, now);
  for (const kind of ["power-outage", "ship-breakup"]) {
    const sequence = run(kind, () => .35);
    const schedule = Object.entries(sequence.powerRoomOffsetsMs).sort((a, b) => a[1] - b[1]);
    assert.notDeepEqual(sequence.powerRoomOffsetsMs, run(kind, () => .92).powerRoomOffsetsMs);
    assert.equal(schedule.length, 5);
    assert.equal(schedule[0][1], 340);
    assert.equal(schedule.at(-1)[1], 8200);
    assert.ok(schedule.slice(1).every(([_, time], i) => time - schedule[i][1] > 1600));
    const outage = { id: "blackout", boardId: "facility", startedAtEpochMs: now, effectSequence: sequence };
    const cues = sequenceAudio(outage).filter(event => event.soundAssetRef === settings.powerLossSound);
    assert.deepEqual(cues.map(event => event.soundStartAtEpochMs - now).sort((a, b) => a - b),
      schedule.map(([, delay]) => delay));
    const [early] = schedule[0];
    const [late] = schedule.at(-1);
    assert.equal(roomOutageLevel(outage, rooms[0], 3500, early, 1), 0);
    assert.equal(roomOutageLevel(outage, rooms[0], 3500, late, 1), 1);
    assert.equal(roomOutageLevel(outage, { type: "mine" }, 3500, early, 1), 1);
    assert.equal(roomOutageLevel(outage, rooms[0], 3500, early, .5), .5);
  }
});

test("the power outage snapshots only visibly active power lights on this board", () => {
  const sequence = makeEffectSequence({ fadeWindowMs: 2000, roomFadeMs: 1500, powerFlicker: true,
    powerLightAnimationIds: ["power"] }, "ship-breakup", () => .5);
  const now = 20000;
  const room = (roomId, overrides = {}) => ({ id: roomId, roomId, boardId: "facility", scope: "room",
    type: "power", startedAtEpochMs: now - 1000, hold: true, ...overrides });
  const cluster = { ...room("level"), scope: "cluster", memberRoomIds: ["lab", "lift", "hall"],
    memberStartDelays: { hall: 1200 } };
  const lit = room("lit");
  const snapshot = capturePowerLights(sequence, "facility", [
    lit, room("wrong-board", { boardId: "other" }), room("fire", { type: "fire" }),
    room("pending", { startedAtEpochMs: now + 25 }), room("hidden", { opacity: 0 }),
    room("expired", { hold: false, durationMs: 1000 }),
    room("off", { fadeOutStartedAtEpochMs: now - 800 }), cluster,
    room("lift", { parentClusterRunId: "level", startedAtEpochMs: now + 25 }),
  ], now);
  assert.deepEqual(snapshot.litRoomIds, ["lit", "lab"]);
  const presentation = { id: "finale", boardId: "facility", effectSequence: snapshot };
  assert.equal(presentationPowerLevel(presentation, lit, -500, "lit"), 1);
  assert.ok(presentationPowerLevel(presentation, lit, 2000, "lit") < 1);
  assert.equal(presentationPowerLevel(presentation, lit, 3500, "lit"), 0);
  assert.equal(presentationPowerLevel(presentation, room("new"), 0, "new"), 0);
  assert.deepEqual(capturePowerLights(sequence, "facility", [], now).litRoomIds, []);
  const powerLossSound = "/resources/sounds/lockdown-power-drop.mp3";
  const pending = { id: "finale", boardId: "facility", startedAtEpochMs: now,
    effectSequence: { ...snapshot, powerLossSound, powerLossVolume: .56 } };
  const powerCue = sequenceAudio(pending).filter(sound => sound.soundAssetRef === powerLossSound);
  assert.equal(powerCue.length, 1);
  assert.ok(powerCue[0].soundStartAtEpochMs > now && powerCue[0].soundStartAtEpochMs < now + sequence.fadeWindowMs);
  assert(!sequenceAudio({ ...pending, effectSequence: { ...pending.effectSequence, litRoomIds: [] } })
    .some(sound => sound.soundAssetRef === powerLossSound));
});

test("dense outages leave a minimum gap between electrical shutdown sounds", () => {
  const powerLossSound = "/resources/sounds/drop.mp3";
  const settings = { powerLightAnimationIds: ["lamp"], staggerPowerByRoom: true, fadeWindowMs: 3700,
    powerLossSound, powerLossMinSpacingMs: 1550 };
  const lights = Array.from({ length: 16 }, (_, i) => ({ id: `light-${i}`, roomId: `room-${i}`,
    boardId: "facility", scope: "room", type: "lamp", startedAtEpochMs: 800, hold: true }));
  const now = 1000;
  for (const kind of ["power-outage", "ship-breakup"]) {
    const sequence = capturePowerLights(makeEffectSequence(settings, kind, () => .35), "facility", lights, now);
    const cues = sequenceAudio({ id: "blackout", boardId: "facility", startedAtEpochMs: now, effectSequence: sequence })
      .filter(cue => cue.soundAssetRef === powerLossSound);
    assert.equal(Object.keys(sequence.powerRoomOffsetsMs).length, lights.length);
    assert.ok(cues.length > 1 && cues.length < lights.length);
    assert.ok(cues.slice(1).every((cue, i) => cue.soundStartAtEpochMs - cues[i].soundStartAtEpochMs >= 1550));
  }
});

test("one-shot pitch variation stays within its configured range", () => {
  assert.equal(varySoundPlaybackRate(undefined, () => 0), 1);
  assert.equal(varySoundPlaybackRate(.12, () => 0), .88);
  assert.equal(varySoundPlaybackRate(.12, () => .5), 1);
  assert.equal(varySoundPlaybackRate(.12, () => 1), 1.12);
  assert.equal(varySoundPlaybackRate(.9, () => 1), 1.2);
});

test("afterburn sparks keep appearing at irregular times on OG and Lockdown", (t) => {
  if (!tryLoadNemesisBoard("nemesis-board-a")) { t.skip("Requires optional Nemesis add-on in extensions/nemesis"); return; }
  for (const boardId of ["nemesis-board-a", "nemesis-board-b", "nemesis-lockdown-a", "nemesis-lockdown-b"]) {
    const { board } = JSON.parse(readFileSync(new URL(`../extensions/nemesis/boards/${boardId}.json`, import.meta.url)));
    for (const destruction of board.insideFx.animations.filter(effect => effect.assetRef === "ship-breakup")) {
      const sequence = makeEffectSequence(destruction.sequence, destruction.assetRef, () => .48);
      const start = sequence.durationMs / 1000;
      assert.deepEqual(shipAfterSparks(sequence, start - 1), []);
      const events = new Map();
      for (let age = start; age < start + 75; age += .05) {
        for (const spark of shipAfterSparks(sequence, age)) events.set(spark.time, spark);
      }
      assert.ok(events.size >= 12);
      assert.ok(new Set([...events.values()].map(spark => spark.roomId)).size >= 5);
      assert.ok(Math.max(...events.keys()) > start + 65);
      const times = [...events.keys()].sort((a, b) => a - b);
      assert.ok(new Set(times.slice(1).map((time, index) => Math.round((time - times[index]) * 10))).size >= 5);
    }
  }
});

test("Lockdown A and B wire power clusters, power-slot generators, elevator light, autodestruction holds, room triggers, and alien ambience", (t) => {
  if (!tryLoadNemesisBoard("nemesis-lockdown-a")) { t.skip("Requires optional Nemesis add-on in extensions/nemesis"); return; }
  for (const [boardId, powerSlotIds, flickerId, fireId] of [
    ["nemesis-lockdown-a", ["room-65", "room-66", "room-67"], "lichtflackern", "feuer"],
    ["nemesis-lockdown-b", ["room-61", "room-62", "room-63"], "flicker", "fire"],
  ]) {
    const { board } = JSON.parse(readFileSync(new URL(`../extensions/nemesis/boards/${boardId}.json`, import.meta.url)));
    const byId = list => new Map(list.map(entry => [entry.id, entry]));
    const rooms = byId(board.roomFx.animations);
    const inside = byId(board.insideFx.animations);

    assert.deepEqual(rooms.get(flickerId).cameraTrigger, { modelId: "nemesis", className: "noise", minConfidence: 0.62 });
    assert.equal(rooms.get(flickerId).inactiveColorAnimationId, "facility-power-light");
    assert.equal(rooms.get(flickerId).inactiveColorHex, "#ff2620");
    assert.deepEqual(rooms.get("alarm").cameraTrigger, {
      modelId: "nemesis", className: "alien", minConfidence: 0.62, soundRule: "count-increase",
    });
    assert.deepEqual(rooms.get("kaputt").cameraTrigger, {
      modelId: "nemesis", className: "malfunction", minConfidence: 0.62, verificationOpacity: 0.12,
    });
    assert.deepEqual(rooms.get(fireId).cameraTrigger, {
      modelId: "nemesis", className: "fire", minConfidence: 0.62, verificationOpacity: 0.42,
    });
    assert.deepEqual(rooms.get("decompression-siren").cameraEvent, {
      mode: "while",
      logic: "any",
      frames: 3,
      stableMs: 950,
      windowMs: 8000,
      durationMs: null,
      conditions: [
        { kind: "presence", modelId: "nemesis", className: "decompression-token", minConfidence: 0.37 },
        { kind: "presence", modelId: "nemesis", className: "sentry-gun", minConfidence: 0.55 },
      ],
    });
    assert.deepEqual(rooms.get("facility-power-light").cameraTrigger, {
      modelId: "nemesis",
      className: "power-on",
      minConfidence: 0.58,
      clearClassName: "power-off",
      slotClusters: { P01: "S01", P02: "S02", P03: "S03" },
      roomIds: ["elevator"],
    });
    assert.equal(inside.get("hull-flicker").cameraEvent, undefined);
    assert.equal(rooms.get("facility-generator-online").cameraEvent, undefined);
    assert.deepEqual(rooms.get("facility-generator-online").cameraTrigger, {
      modelId: "nemesis",
      className: "power-on",
      minConfidence: 0.58,
      clearClassName: "power-off",
      verificationOpacity: 0.15,
      roomIds: powerSlotIds,
    });
    assert.equal(rooms.get("facility-generator-standby").defaultRoomIds, undefined);
    assert.deepEqual(rooms.get("facility-generator-standby").cameraTrigger, {
      modelId: "nemesis",
      className: "power-off",
      minConfidence: 0.58,
      clearClassName: "power-on",
      verificationOpacity: 0.15,
      roomIds: powerSlotIds,
    });
    assert.deepEqual(rooms.get("elevator-light").cameraTrigger, {
      kind: "projection-object-move",
      roomIds: ["elevator"],
      minMoveDistance: 0.08,
    });
    assert.equal(rooms.get("elevator-light").playbackMode, "play-once-disappear");
    const elevatorRoom = board.roomCatalog.find(room => room.id === "elevator");
    assert.equal(elevatorRoom.meta.projectionObject.camera.snapToDocks, true);
    assert.equal(elevatorRoom.meta.projectionObject.camera.positionDeadband, 0.015);
    assert.equal(elevatorRoom.meta.projectionObject.camera.rotationDeadbandDeg, 4.5);
    const flicker = board.roomFx.animations.find(anim => anim.assetRef === "hull-flicker" && anim.inactiveColorAnimationId);
    assert.equal(flicker.inactiveColorTransitionMs, 1600);
    assert.equal(board.shipAmbience.alienSounds?.modelId, "nemesis");
    assert.equal(board.shipAmbience.alienSounds?.className, "alien");

    const bindings = createCameraEventBindings(board, []);
    let seq = 0;
    const step = (objects, timeMs) => {
      const actions = bindings.observeModel("nemesis", {
        frameId: `${1795740000000 + timeMs}-1-${++seq}`,
        classes: ["power-on", "power-off", "alert-marker", "autodestruction-yellow", "autodestruction-red"],
        coverage: [0, 0, 1, 1],
        objects,
      });
      for (const action of actions) bindings.acknowledge(action, true);
      return actions;
    };
    const yellow = { kind: "autodestruction-yellow", confidence: 0.9, box: [0.4, 0.9, 0.03, 0.04], anchor: [0.415, 0.92] };
    const red = { kind: "autodestruction-red", confidence: 0.9, box: [0.4, 0.9, 0.03, 0.04], anchor: [0.415, 0.92] };
    const alertTok = { kind: "alert-marker", confidence: 0.85, box: [0.5, 0.04, 0.03, 0.04], anchor: [0.515, 0.06] };

    // Yellow autodestruction no longer triggers Hull Flicker.
    for (const t of [0, 600, 1300]) assert.deepEqual(step([yellow], t), []);

    // Alert marker triggers BOTH alert-procedure (entry) and intruder-alert (hold);
    // removing alert-marker confirms removal and re-arms alert-procedure so it fires again later!
    assert.deepEqual(step([alertTok], 1800), []);
    assert.deepEqual(step([alertTok], 2400), []);
    assert.deepEqual(step([alertTok], 3100), [
      { scope: "inside", animationId: "intruder-alert", roomId: null, action: "start", event: true },
      { scope: "inside", animationId: "alert-procedure", roomId: null, action: "start", event: true },
    ]);
    // Stays quiet while alert-marker remains on the board.
    assert.deepEqual(step([alertTok], 3800), []);
    // Confirmed removal stops intruder-alert and re-arms alert-procedure.
    assert.deepEqual(step([], 4400), []);
    assert.deepEqual(step([], 5000), []);
    assert.deepEqual(step([], 5700), [
      { scope: "inside", animationId: "intruder-alert", roomId: null, action: "stop", event: true },
      { scope: "inside", animationId: "alert-procedure", roomId: null, action: "stop", event: true },
    ]);
    // Re-appearing alert-marker fires alert-procedure a second time!
    assert.deepEqual(step([alertTok], 6300), []);
    assert.deepEqual(step([alertTok], 6900), []);
    assert.deepEqual(step([alertTok], 7600), [
      { scope: "inside", animationId: "intruder-alert", roomId: null, action: "start", event: true },
      { scope: "inside", animationId: "alert-procedure", roomId: null, action: "start", event: true },
    ]);
    // Adding red autodestruction triggers self-destruct-warning while keeping intruder-alert held even if alert-marker leaves!
    assert.deepEqual(step([red], 8200), []);
    assert.deepEqual(step([red], 8800), []);
    assert.deepEqual(step([red], 9500), [
      { scope: "inside", animationId: "alert-procedure", roomId: null, action: "stop", event: true },
      { scope: "inside", animationId: "self-destruct-warning", roomId: null, action: "start", event: true },
    ]);
    // Clearing red autodestruction finally stops intruder-alert and re-arms self-destruct-warning.
    assert.deepEqual(step([], 10100), []);
    assert.deepEqual(step([], 10700), []);
    assert.deepEqual(step([], 11400), [
      { scope: "inside", animationId: "intruder-alert", roomId: null, action: "stop", event: true },
      { scope: "inside", animationId: "self-destruct-warning", roomId: null, action: "stop", event: true },
    ]);

    assert.deepEqual(inside.get("alert-procedure").cameraEvent, {
      mode: "entry",
      logic: "all",
      frames: 3,
      stableMs: 1200,
      durationMs: 9000,
      priority: 2,
      conditions: [{
        kind: "count",
        modelId: "nemesis",
        className: "alert-marker",
        minConfidence: 0.55,
        minCount: 1,
        region: "track",
      }],
    });
    assert.deepEqual(inside.get("self-destruct-warning").cameraEvent, {
      mode: "entry",
      logic: "all",
      frames: 3,
      stableMs: 1200,
      durationMs: 15000,
      priority: 2,
      conditions: [{
        kind: "count",
        modelId: "nemesis",
        className: "autodestruction-red",
        minConfidence: 0.58,
        minCount: 1,
        region: "track",
      }],
    });
    assert.equal(inside.get("self-destruct-warning").soundAssetRef, "/resources/sounds/lockdown-self-destruct-activated-de.mp3");
    assert.deepEqual(inside.get("facility-self-destruct").cameraEvent, {
      mode: "hold",
      frames: 3,
      stableMs: 1200,
      suppressOthers: true,
      priority: 3,
      conditions: [{
        kind: "track-meet",
        modelId: "nemesis",
        className: "track-marker",
        targetClasses: ["autodestruction-yellow", "autodestruction-red"],
        minConfidence: 0.55,
      }],
    });
  }
});

test("Lockdown track-meet triggers on same-slot underneath/overlapping/covered tokens without adjacent false triggers", (t) => {
  if (!tryLoadNemesisBoard("nemesis-board-a")) { t.skip("Requires optional Nemesis add-on in extensions/nemesis"); return; }
  const load = boardId => JSON.parse(readFileSync(new URL(`../extensions/nemesis/boards/${boardId}.json`, import.meta.url))).board;
  const identityBoardAt = ([x, y]) => ({ x, y });
  const classes = ["track-marker", "alert-marker", "autodestruction-yellow", "autodestruction-red"];
  const mkObj = (kind, u, v) => ({ kind, confidence: 0.88, box: [u - 0.012, v - 0.018, 0.024, 0.036], anchor: [u, v] });

  // 1. Board B (horizontal top track): markers on adjacent slots (11 vs 10) NEVER trigger facility-self-destruct,
  //    while same-slot underneath/stacked autodestruction tokens DO trigger facility-self-destruct!
  {
    const boardB = load("nemesis-lockdown-b");
    const bindings = createCameraEventBindings(boardB, [], [], { boardAt: identityBoardAt });
    let seq = 0;
    const step = (objects, timeMs) => {
      const actions = bindings.observeModel("nemesis", {
        frameId: `${1795750000000 + timeMs}-1-${++seq}`, classes, coverage: [0, 0, 1, 1], objects,
      });
      for (const action of actions) bindings.acknowledge(action, true);
      return actions;
    };
    // Adjacent slots: track-marker on 11 (u=0.574) vs autodestruction-yellow on 10 (u=0.605) -> must NOT trigger!
    for (const t of [0, 600, 1300, 2000]) {
      assert.deepEqual(step([mkObj("track-marker", 0.574, 0.044), mkObj("autodestruction-yellow", 0.605, 0.044)], t), []);
    }
    // Same slot 10, placed directly underneath each other (v=0.044 and v=0.088) -> triggers facility-self-destruct after 3 frames / 1.2s!
    const underPair = [mkObj("track-marker", 0.605, 0.044), mkObj("autodestruction-yellow", 0.606, 0.088)];
    assert.deepEqual(step(underPair, 2600), []);
    assert.deepEqual(step(underPair, 3200), []);
    assert.deepEqual(step(underPair, 3900), [
      { scope: "inside", animationId: "facility-self-destruct", roomId: null, action: "start", event: true },
    ]);
    // Clear hold before testing vertical cover on slot 6.
    for (const t of [4500, 5100, 5800]) {
      step([mkObj("track-marker", 0.673, 0.044), mkObj("autodestruction-yellow", 0.736, 0.044)], t);
    }
    // Full vertical stacking fallback: autodestruction-yellow stably confirmed on slot 6 (u=0.736),
    // then completely hidden underneath track-marker arriving on slot 6 -> triggers facility-self-destruct!
    assert.ok(!step([mkObj("track-marker", 0.736, 0.044)], 6400).some(a => a.animationId === "facility-self-destruct"));
    assert.ok(!step([mkObj("track-marker", 0.736, 0.044)], 7000).some(a => a.animationId === "facility-self-destruct"));
    const sdStart = step([mkObj("track-marker", 0.736, 0.044)], 7700);
    assert.ok(sdStart.some(a => a.animationId === "facility-self-destruct" && a.action === "start"));
  }

  // 2. Board A (vertical left track): markers placed side-by-side/underneath on slot 04 (v=0.305, u=0.030 & u=0.064) trigger!
  {
    const boardA = load("nemesis-lockdown-a");
    const bindings = createCameraEventBindings(boardA, [], [], { boardAt: identityBoardAt });
    let seq = 0;
    const step = (objects, timeMs) => {
      const actions = bindings.observeModel("nemesis", {
        frameId: `${1795760000000 + timeMs}-1-${++seq}`, classes, coverage: [0, 0, 1, 1], objects,
      });
      for (const action of actions) bindings.acknowledge(action, true);
      return actions;
    };
    const sidePair = [mkObj("track-marker", 0.030, 0.305), mkObj("autodestruction-red", 0.064, 0.307)];
    assert.ok(!step(sidePair, 0).some(a => a.animationId === "facility-self-destruct"));
    assert.ok(!step(sidePair, 600).some(a => a.animationId === "facility-self-destruct"));
    const out = step(sidePair, 1300);
    assert.ok(out.some(a => a.animationId === "facility-self-destruct" && a.action === "start"));
  }
});

test("Lockdown track-meet stops facility-self-destruct when autodestruction token is removed while track-marker remains on slot", (t) => {
  if (!tryLoadNemesisBoard("nemesis-board-a")) { t.skip("Requires optional Nemesis add-on in extensions/nemesis"); return; }
  const boardB = JSON.parse(readFileSync(new URL("../extensions/nemesis/boards/nemesis-lockdown-b.json", import.meta.url))).board;
  const identityBoardAt = ([x, y]) => ({ x, y });
  const classes = ["track-marker", "alert-marker", "autodestruction-yellow", "autodestruction-red"];
  const mkObj = (kind, u, v, confidence = 0.88) => ({
    kind, confidence, box: [u - 0.012, v - 0.018, 0.024, 0.036], anchor: [u, v],
  });

  // Case A: autodestruction-red confirmed on slot 03 (u=0.831), then track-marker placed beside it on slot 03,
  // then autodestruction-red lifted off the board while track-marker stays on slot 03 -> MUST stop!
  {
    const bindings = createCameraEventBindings(boardB, [], [], { boardAt: identityBoardAt });
    let seq = 0;
    const step = (objects, timeMs) => {
      const actions = bindings.observeModel("nemesis", {
        frameId: `${1795770000000 + timeMs}-1-${++seq}`, classes, coverage: [0, 0, 1, 1], objects,
      }, { suppressingPresentationOnly: true });
      for (const action of actions) bindings.acknowledge(action, true);
      return actions;
    };
    const autoOn03 = mkObj("autodestruction-red", 0.831, 0.044);
    const trackOn04 = mkObj("track-marker", 0.800, 0.044);
    const trackOn03 = mkObj("track-marker", 0.831, 0.075);

    // 1. Confirm autodestruction-red on slot 03 while track-marker is on slot 04.
    for (const t of [0, 700, 1400, 2100]) {
      assert.deepEqual(step([trackOn04, autoOn03], t), []);
    }
    // 2. Place track-marker beside autodestruction-red on slot 03 -> starts facility-self-destruct.
    assert.deepEqual(step([trackOn03, autoOn03], 2800), []);
    assert.deepEqual(step([trackOn03, autoOn03], 3500), []);
    assert.deepEqual(step([trackOn03, autoOn03], 4200), [
      { scope: "inside", animationId: "facility-self-destruct", roomId: null, action: "start", event: true },
    ]);
    // 3. Remove autodestruction-red off the board, leaving track-marker on slot 03 -> MUST stop after 3 frames / 1.2s!
    assert.deepEqual(step([trackOn03], 4900), []);
    assert.deepEqual(step([trackOn03], 5600), []);
    assert.deepEqual(step([trackOn03], 6300), [
      { scope: "inside", animationId: "facility-self-destruct", roomId: null, action: "stop", event: true },
    ]);
  }

  // Case B: autodestruction-yellow vertically covered by track-marker on slot 06 (u=0.736),
  // then hand lifts track-marker for 1 frame to remove autodestruction-yellow and sets track-marker back on empty slot 06 -> MUST stop!
  {
    const bindings = createCameraEventBindings(boardB, [], [], { boardAt: identityBoardAt });
    let seq = 0;
    const step = (objects, timeMs) => {
      const actions = bindings.observeModel("nemesis", {
        frameId: `${1795780000000 + timeMs}-1-${++seq}`, classes, coverage: [0, 0, 1, 1], objects,
      }, { suppressingPresentationOnly: true });
      for (const action of actions) bindings.acknowledge(action, true);
      return actions;
    };
    const autoOn06 = mkObj("autodestruction-yellow", 0.736, 0.044);
    const trackOn07 = mkObj("track-marker", 0.705, 0.044);
    const trackOn06 = mkObj("track-marker", 0.736, 0.044);
    const weakTrackOn06 = mkObj("track-marker", 0.736, 0.044, 0.40);

    // 1. Confirm autodestruction-yellow on slot 06.
    for (const t of [0, 700, 1400]) assert.deepEqual(step([trackOn07, autoOn06], t), []);
    // 2. Cover squarely with track-marker -> starts facility-self-destruct.
    assert.deepEqual(step([trackOn06], 2100), []);
    assert.deepEqual(step([trackOn06], 2800), []);
    assert.deepEqual(step([trackOn06], 3500), [
      { scope: "inside", animationId: "facility-self-destruct", roomId: null, action: "start", event: true },
    ]);
    // A single weak-confidence flicker on track-marker while still stacked must NOT clear cover.
    assert.deepEqual(step([weakTrackOn06], 4200), []);
    assert.deepEqual(step([trackOn06], 4900), []);
    // 3. Hand lifts track-marker (1 frame empty) to pick up hidden autodestruction-yellow, then sets track-marker back on empty slot 06.
    assert.deepEqual(step([], 5600), []);
    assert.deepEqual(step([trackOn06], 6300), []);
    assert.deepEqual(step([trackOn06], 7000), [
      { scope: "inside", animationId: "facility-self-destruct", roomId: null, action: "stop", event: true },
    ]);
  }
});

test("damage-cube suppresses overlapping false fire readings and triggers no room effect on its own", (t) => {
  if (!tryLoadNemesisBoard("nemesis-board-a")) { t.skip("Requires optional Nemesis add-on in extensions/nemesis"); return; }
  const boardB = JSON.parse(readFileSync(new URL("../extensions/nemesis/boards/nemesis-lockdown-b.json", import.meta.url))).board;
  const room024 = boardB.roomCatalog.find(r => r.name === "024");
  assert.ok(room024, "Expected Room 024 in Lockdown B");
  const cx = room024.polygon.reduce((sum, [x]) => sum + x, 0) / room024.polygon.length;
  const cy = room024.polygon.reduce((sum, [, y]) => sum + y, 0) / room024.polygon.length;

  const layout = makeGameLayout(boardB, { at: ({ x, y }) => ({ x, y }) }, 1, 1);
  const observer = createGameObserver(layout, { kinds: ["fire", "alien"], minConfidence: 0.62 });
  const classes = ["alien", "fire", "dice", "damage-cube"];
  let seq = 0;
  const step = (objects, timeMs) => observer.observe({
    frameId: `${1795800000000 + timeMs}-1-${++seq}`, classes, coverage: [0, 0, 1, 1], objects,
  });

  // 1. Two red damage-cubes alone trigger zero active effects.
  const cubeA = { kind: "damage-cube", confidence: 0.86, box: [cx - 0.008, cy - 0.008, 0.016, 0.016], anchor: [cx, cy] };
  const cubeB = { kind: "damage-cube", confidence: 0.82, box: [cx + 0.014, cy - 0.008, 0.016, 0.016], anchor: [cx + 0.022, cy] };
  for (const t of [0, 700, 1400]) {
    assert.deepEqual(step([cubeA, cubeB], t).effects.filter(e => e.active), []);
  }

  // 2. A false fire reading overlapping cubeA is suppressed by the confident damage-cube blocker!
  const falseFire = { kind: "fire", confidence: 0.78, box: [cx - 0.007, cy - 0.007, 0.015, 0.015], anchor: [cx, cy] };
  for (const t of [2100, 2800, 3500]) {
    assert.deepEqual(step([cubeA, falseFire], t).effects.filter(e => e.active), []);
  }

  // 3. A genuine non-overlapping fire marker elsewhere in Room 024 still confirms and activates.
  const realFire = { kind: "fire", confidence: 0.88, box: [cx - 0.032, cy + 0.018, 0.018, 0.018], anchor: [cx - 0.023, cy + 0.027] };
  assert.deepEqual(step([cubeA, realFire], 4200).effects.filter(e => e.active), []);
  const started = step([cubeA, realFire], 4900).effects.filter(e => e.active);
  assert.ok(started.some(e => e.kind === "fire" && e.roomId === room024.id && e.active),
    `Expected active fire in Room 024, got ${JSON.stringify(started)}`);
});

test("configurable count detection regions: board track strip, selected custom zones, and anywhere-on-board", (t) => {
  if (!tryLoadNemesisBoard("nemesis-board-a")) { t.skip("Requires optional Nemesis add-on in extensions/nemesis"); return; }
  const load = name => JSON.parse(readFileSync(new URL(`../extensions/nemesis/boards/${name}.json`, import.meta.url))).board;
  const identityBoardAt = ([x, y]) => ({ x, y });
  const classes = ["track-marker", "alert-marker", "autodestruction-yellow", "autodestruction-red"];
  const mkObj = (kind, u, v, confidence = 0.9) => ({
    kind, confidence, box: [u - 0.012, v - 0.016, 0.024, 0.032], anchor: [u, v],
  });

  // 1. Lockdown B (config-driven cameraTracks.timeTrack + region: "track"):
  {
    const boardB = load("nemesis-lockdown-b");
    assert.ok(boardB.cameraTracks?.timeTrack?.slots?.length === 16, "Lockdown B board JSON must define cameraTracks.timeTrack");
    const bindings = createCameraEventBindings(boardB, [], [], { boardAt: identityBoardAt });
    let seq = 0;
    const step = (objects, timeMs) => {
      const actions = bindings.observeModel("nemesis", {
        frameId: `${1795810000000 + timeMs}-1-${++seq}`, classes, coverage: [0, 0, 1, 1], objects,
      });
      for (const action of actions) bindings.acknowledge(action, true);
      return actions;
    };
    // Stray misclassified alert-marker & autodestruction-red in rooms/Mars/off-board MUST NOT trigger!
    const strayAlertInRoom = mkObj("alert-marker", 0.55, 0.52);
    const strayRedInRoom = mkObj("autodestruction-red", 0.72, 0.48);
    const strayAlertOnTable = mkObj("alert-marker", 1.06, 0.25);
    for (const t of [0, 700, 1400, 2100]) {
      assert.deepEqual(step([strayAlertInRoom, strayRedInRoom, strayAlertOnTable], t), []);
    }
    // Genuine alert-marker ON the Lockdown B Time Track (slot 05, u=0.767, v=0.044) triggers cleanly!
    const trackAlert = mkObj("alert-marker", 0.767, 0.044);
    assert.deepEqual(step([trackAlert], 2800), []);
    assert.deepEqual(step([trackAlert], 3500), []);
    const triggered = step([trackAlert], 4200);
    assert.ok(triggered.some(a => a.animationId === "alert-procedure" && a.action === "start"));
    assert.ok(triggered.some(a => a.animationId === "intruder-alert" && a.action === "start"));
  }

  // 2. Lockdown A (config-driven cameraTracks.timeTrack + region: "track"):
  {
    const boardA = load("nemesis-lockdown-a");
    assert.ok(boardA.cameraTracks?.timeTrack?.slots?.length === 16, "Lockdown A board JSON must define cameraTracks.timeTrack");
    const bindings = createCameraEventBindings(boardA, [], [], { boardAt: identityBoardAt });
    let seq = 0;
    const step = (objects, timeMs) => {
      const actions = bindings.observeModel("nemesis", {
        frameId: `${1795820000000 + timeMs}-1-${++seq}`, classes, coverage: [0, 0, 1, 1], objects,
      });
      for (const action of actions) bindings.acknowledge(action, true);
      return actions;
    };
    const strayInRoom = mkObj("autodestruction-red", 0.48, 0.50);
    for (const t of [0, 700, 1400, 2100]) {
      assert.deepEqual(step([strayInRoom], t), []);
    }
    const trackRed = mkObj("autodestruction-red", 0.030, 0.305);
    assert.deepEqual(step([trackRed], 2800), []);
    assert.deepEqual(step([trackRed], 3500), []);
    const triggered = step([trackRed], 4200);
    assert.ok(triggered.some(a => a.animationId === "self-destruct-warning" && a.action === "start"));
    assert.ok(triggered.some(a => a.animationId === "intruder-alert" && a.action === "start"));
  }

  // 3. Custom board with its OWN board.cameraTracks.timeTrack + custom region:"rooms" + unrestricted default:
  {
    const customBoard = {
      boardId: "custom-board-zero-hardcode",
      cameraTracks: {
        timeTrack: { label: "Custom Edge Track", bounds: { minX: 0.85, maxX: 0.98, minY: 0.1, maxY: 0.9 } },
      },
      insideFx: {
        animations: [
          {
            id: "track-only-event",
            cameraEvent: {
              mode: "hold", frames: 2, stableMs: 0,
              conditions: [{ kind: "count", modelId: "nemesis", className: "alert-marker", minConfidence: 0.5, minCount: 1, region: "track" }],
            },
          },
          {
            id: "zone-only-event",
            cameraEvent: {
              mode: "hold", frames: 2, stableMs: 0,
              conditions: [{ kind: "count", modelId: "nemesis", className: "alert-marker", minConfidence: 0.5, minCount: 1, region: "rooms", roomIds: ["custom-zone-1"] }],
            },
          },
          {
            id: "anywhere-event",
            cameraEvent: {
              mode: "hold", frames: 2, stableMs: 0,
              conditions: [{ kind: "count", modelId: "nemesis", className: "alert-marker", minConfidence: 0.5, minCount: 1 }],
            },
          },
        ],
      },
    };
    const customZones = [
      { id: "custom-zone-1", name: "Alarm Strip", corridor: false, polygon: [{ x: 0.1, y: 0.1 }, { x: 0.3, y: 0.1 }, { x: 0.3, y: 0.25 }, { x: 0.1, y: 0.25 }] },
    ];
    const bindings = createCameraEventBindings(customBoard, customZones, [], { boardAt: identityBoardAt });
    let seq = 0;
    const step = (objects, timeMs) => {
      const actions = bindings.observeModel("nemesis", {
        frameId: `${1795830000000 + timeMs}-1-${++seq}`, classes, coverage: [0, 0, 1, 1], objects,
      });
      for (const action of actions) bindings.acknowledge(action, true);
      return actions;
    };
    // Center of board: ONLY unrestricted "anywhere-event" fires (proves zero hardcoded class filtering!).
    step([mkObj("alert-marker", 0.5, 0.5)], 0);
    const centerActions = step([mkObj("alert-marker", 0.5, 0.5)], 500);
    assert.deepEqual(centerActions.map(a => `${a.animationId}:${a.action}`), ["anywhere-event:start"]);

    // Move marker into custom-zone-1 (0.2, 0.18): "zone-only-event" starts, "track-only-event" stays off.
    step([mkObj("alert-marker", 0.2, 0.18)], 1000);
    const zoneActions = step([mkObj("alert-marker", 0.2, 0.18)], 1500);
    assert.deepEqual(zoneActions.map(a => `${a.animationId}:${a.action}`), ["zone-only-event:start"]);

    // Move marker onto custom board.cameraTracks.timeTrack (0.91, 0.5): "zone-only-event" stops, "track-only-event" starts!
    step([mkObj("alert-marker", 0.91, 0.5)], 2000);
    const trackActions = step([mkObj("alert-marker", 0.91, 0.5)], 2500);
    assert.deepEqual(trackActions.map(a => `${a.animationId}:${a.action}`).sort(), ["track-only-event:start", "zone-only-event:stop"]);
  }
});

test("simultaneous corridor hull-flicker and power-outage instances use distinct deterministic seeds per room", () => {
  const visualsSrc = readFileSync(new URL("../src/app/runtime/render/runtime-effect-visuals.js", import.meta.url), "utf8");
  const factorySrc = readFileSync(new URL("../src/app/runtime/core/runtime-animation-factory.js", import.meta.url), "utf8");
  const sandbox = { window: {}, performance: { now: () => 0 }, Math };
  runInNewContext(factorySrc, sandbox);
  const { flickerNoise } = sandbox.window.TT_BEAMER_RUNTIME_ANIMATION_FACTORY;
  runInNewContext(visualsSrc, sandbox);
  const visuals = sandbox.window.TT_BEAMER_RUNTIME_EFFECT_VISUALS;
  visuals.init({ flickerNoise });

  // Sample 120 time steps (0..12s) for 4 corridors started at the exact same millisecond (identical age!)
  const seeds = ["corridor-001-002:a1", "corridor-003-004:a2", "corridor-005-006:a3", "corridor-007-008:a4"];
  const timelines = seeds.map(seed => {
    const bits = [];
    for (let i = 0; i < 120; i += 1) {
      const age = i * 0.1;
      const g = visuals.computeHullFlickerGate(age, 1, 1, seed);
      // isHullFlickerLampOff MUST stay in exact lockstep with computeHullFlickerGate for the same seed!
      assert.equal(visuals.isHullFlickerLampOff(age, 1, 1, seed), !g.isOnPeriod);
      bits.push(g.isOnPeriod ? 1 : 0);
    }
    return bits;
  });

  // Every pair of corridors must differ meaningfully (never blinking in unison!)
  for (let i = 0; i < timelines.length; i += 1) {
    assert.ok(timelines[i].some(b => b === 1) && timelines[i].some(b => b === 0), `Seed ${seeds[i]} must blink on and off`);
    for (let j = i + 1; j < timelines.length; j += 1) {
      const diffs = timelines[i].filter((b, idx) => b !== timelines[j][idx]).length;
      assert.ok(diffs >= 15, `Corridors ${seeds[i]} and ${seeds[j]} blinked too similarly (${diffs}/120 differing samples)`);
    }
  }
});
