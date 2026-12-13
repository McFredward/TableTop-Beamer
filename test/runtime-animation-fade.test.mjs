import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../src/app/runtime/core/runtime-animation-fade.js", import.meta.url), "utf8");

function fadeClock() {
  const window = {};
  const epoch = 100_000;
  let wallTime = epoch;
  runInNewContext(source, { window, Date: { now: () => wallTime } });
  return {
    at(animation, time) {
      wallTime = epoch + time;
      return window.TT_BEAMER_RUNTIME_ANIMATION_FADE.computeFadeMultiplier(animation, time);
    },
    prune(running) {
      return window.TT_BEAMER_RUNTIME_ANIMATION_FADE.pruneFadeInAnchors(running);
    },
    epoch,
  };
}

test("a finite animation fades to zero by its scheduled end", () => {
  const { at } = fadeClock();
  const animation = { id: "one-shot", fadeEnabled: true, fadeDurationMs: 800, startedAt: 100, durationMs: 3000 };
  assert.equal(at(animation, 100), 0);
  assert.equal(at(animation, 500), 0.5);
  assert.equal(at(animation, 1700), 1);
  assert.equal(at(animation, 2700), 0.5);
  assert.equal(at(animation, 3100), 0);
});

test("stopping during a fade-in continues from the visible opacity", () => {
  const { at, epoch } = fadeClock();
  const animation = { id: "camera-loop", fadeEnabled: true, fadeDurationMs: 800, hold: true };
  assert.equal(at(animation, 100), 0);
  assert.equal(at(animation, 500), 0.5);
  animation.fadeOutStartedAtEpochMs = epoch + 500;
  assert.equal(at(animation, 500), 0.5);
  assert.equal(at(animation, 900), 0.25);
  assert.equal(at(animation, 1300), 0);
});

test("cluster delays use each room once and preserve an explicit stagger override", () => {
  const draft = readFileSync(new URL("../src/app/runtime/animation/runtime-room-draft.js", import.meta.url), "utf8");
  const window = {};
  const math = Object.create(Math);
  let sample = .24;
  math.random = () => sample;
  runInNewContext(draft, { window, Math: math });
  const { init, buildClusterDispatchPlan } = window.TT_BEAMER_RUNTIME_ROOM_DRAFT;
  init({ CLUSTER_STAGGER_OFFSET_DEFAULT_MS: 100, clampClusterStaggerOffsetMs: value => value });
  const rooms = ["one", "two", "three", "two", "four"];
  const first = buildClusterDispatchPlan(rooms, { startWindowMs: 3650 });
  assert.deepEqual(new Set(first.map(entry => entry.roomId)), new Set(rooms));
  assert.equal(first.length, 4);
  assert.equal(first[0].startDelayMs, 0);
  assert.equal(first.at(-1).startDelayMs, 3650);
  assert.ok(first.slice(1).every((entry, i) => entry.startDelayMs > first[i].startDelayMs));
  sample = .81;
  const second = buildClusterDispatchPlan(rooms, { startWindowMs: 3650 });
  assert.notDeepEqual(first.map(entry => entry.roomId), second.map(entry => entry.roomId));
  const manual = buildClusterDispatchPlan(rooms, { staggerStart: true, staggerOffsetMs: 120, startWindowMs: 3650 });
  assert.deepEqual(Array.from(manual, entry => entry.startDelayMs), [0, 120, 240, 360]);
});

test("pruneFadeInAnchors keeps synthetic cluster member anchors alive across frames", () => {
  const { at, prune } = fadeClock();
  const cluster = {
    id: "default-nemesis-board-a-cluster-1",
    scope: "cluster",
    memberRoomIds: ["a-01", "room-22"],
    fadeEnabled: true,
    fadeDurationMs: 800,
    hold: true,
  };
  const syntheticMember = {
    ...cluster,
    id: `${cluster.id}:a-01`,
    scope: "room",
    roomId: "a-01",
  };

  assert.equal(at(syntheticMember, 100), 0);
  prune([cluster]);
  assert.equal(at(syntheticMember, 500), 0.5);
  prune([cluster]);
  assert.equal(at(syntheticMember, 900), 1);

  // Removing the cluster prunes its synthetic member anchors cleanly.
  prune([]);
  assert.equal(at(syntheticMember, 1200), 0);
});

test("live snapshots preserve future cluster member starts on the render clock", () => {
  const helper = readFileSync(new URL("../src/app/runtime/live-sync/runtime-live-sync-helpers.js", import.meta.url), "utf8");
  const window = {};
  runInNewContext(helper, { window, Date: { now: () => 10_000 }, performance: { now: () => 2000 } });
  const { init, hydrateRunningAnimationStartTimestamps } = window.TT_BEAMER_RUNTIME_LIVE_SYNC_HELPERS;
  init({ getAnimationStartedAtEpochMs: animation => animation.startedAtEpochMs });
  const [member, ordinaryRoom] = hydrateRunningAnimationStartTimestamps([
    { scope: "room", parentClusterRunId: "cluster", startedAtEpochMs: 12_500 },
    { scope: "room", startedAtEpochMs: 12_500 },
  ]);
  assert.equal(member.startedAt, 4500);
  assert.equal(ordinaryRoom.startedAt, 2000);
});
