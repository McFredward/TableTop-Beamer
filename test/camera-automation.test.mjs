import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  createCameraAutomation, createCameraClusterAnimations, removeCameraAnimations, resolveCameraSlotCluster,
} from "../src/server/camera-automation.mjs";

test("switching off invalidates pending camera commands and reenabling requires a fresh reading", () => {
  let now = 1000;
  const automation = createCameraAutomation(() => now);
  assert.deepEqual(automation.status(), { enabled: false, phase: "off" });
  assert.equal(automation.heartbeat("first", "active"), null);
  assert.equal(automation.setEnabled(true), true);
  assert.equal(automation.accepts(undefined, now), false);
  const { token } = automation.heartbeat("first", "active");
  assert.equal(automation.heartbeat("second", "active"), null);
  assert.equal(automation.accepts(token, now - 1), false);
  assert.equal(automation.accepts(token, now), true);
  automation.setEnabled(false);
  assert.equal(automation.accepts(token, now), false);

  now += 500;
  automation.setEnabled(true);
  const next = automation.heartbeat("second", "model").token;
  assert.notEqual(next, token);
  assert.equal(automation.accepts(token, now), false);
  assert.equal(automation.accepts(next, now - 1), false);
  assert.equal(automation.accepts(next, now), true);
  now += 15_001;
  assert.equal(automation.status().phase, "host");
  assert.notEqual(automation.heartbeat("first", "active").token, next);
});

test("disabling camera effects stops only its instances, including the associated outside layer", () => {
  const boardId = "nemesis-board-b";
  const cameraFire = { boardId, id: "camera-fire", scope: "room", cameraTriggerOwner: '["room","feuer","r1"]' };
  const cameraWeather = { boardId, id: "camera-weather", scope: "global", type: "sandstorm",
    cameraTriggerOwner: '["outside","sandstorm",null]' };
  const alarm = { boardId, id: "manual-alarm", scope: "global", type: "intruder-alert" };
  const profiles = { [boardId]: { enabled: true, selectedAnimationId: "sandstorm" }, other: { enabled: true } };
  const stopped = removeCameraAnimations({ boardId, runningAnimations: [cameraFire, cameraWeather, alarm] }, profiles);
  assert.deepEqual(stopped.runtime.runningAnimations, [alarm]);
  assert.deepEqual(stopped.runtime.stoppedCameraAnimationIds, [cameraFire.id, cameraWeather.id]);
  assert.deepEqual(stopped.outsideFxByBoard, {
    [boardId]: { enabled: false, selectedAnimationId: "sandstorm" }, other: { enabled: true },
  });
});

test("model progress follows the selected board and the current observer lease", () => {
  let now = 1000;
  const automation = createCameraAutomation(() => now);
  automation.setEnabled(true);
  automation.heartbeat("first", "registering", { boardId: "a", modelIds: ["nemesis"] });
  assert.deepEqual(automation.modelIds("a"), ["nemesis"]);
  assert.deepEqual(automation.modelIds("b"), []);
  assert.equal(automation.heartbeat("second", "model", { boardId: "a", modelIds: ["other"] }), null);
  assert.deepEqual(automation.modelIds("a"), ["nemesis"]);
  now += 15_001;
  assert.deepEqual(automation.modelIds("a"), []);
});

test("Lockdown power slot triggers expand into staggered S01-S03 clusters and clean up members on disable", () => {
  for (const boardId of ["nemesis-lockdown-a", "nemesis-lockdown-b"]) {
    const { board } = JSON.parse(readFileSync(new URL(`../config/boards/${boardId}.json`, import.meta.url), "utf8"));
    const powerDef = board.roomFx.animations.find(item => item.id === "facility-power-light");
    const nonSlot = board.roomCatalog.find(room => room.name === "018");
    assert.equal(resolveCameraSlotCluster(board, powerDef, nonSlot.id), null);

    for (const [slotName, clusterName] of [["P01", "S01"], ["P02", "S02"], ["P03", "S03"]]) {
      const slot = board.roomCatalog.find(room => room.name === slotName);
      const resolved = resolveCameraSlotCluster(board, powerDef, slot.id);
      assert.ok(resolved);
      assert.equal(resolved.cluster.name, clusterName);
      assert.ok(resolved.roomIds.length >= 10);

      let nextId = 0;
      const owner = JSON.stringify(["room", powerDef.id, slot.id]);
      const { clusterAnimation, memberAnimations } = createCameraClusterAnimations({
        boardId,
        definition: powerDef,
        cluster: resolved.cluster,
        roomIds: resolved.roomIds,
        owner,
        observedAt: 10_000,
        now: 20_000,
        idFactory: () => `cam-${++nextId}`,
        random: () => 0.5,
      });
      assert.equal(clusterAnimation.scope, "cluster");
      assert.equal(clusterAnimation.clusterName, clusterName);
      assert.equal(clusterAnimation.cameraTriggerOwner, owner);
      assert.equal(clusterAnimation.clusterSoundMode, "once");
      assert.equal(clusterAnimation.soundAssetRef, powerDef.clusterSoundAssetRef);
      assert.equal(clusterAnimation.clusterStartMode, "staggered");
      assert.equal(memberAnimations.length, resolved.roomIds.length);
      assert.deepEqual(clusterAnimation.memberAnimationIds, memberAnimations.map(item => item.id));
      assert.ok(memberAnimations.every(item => item.scope === "room" && item.parentClusterRunId === clusterAnimation.id &&
        item.soundAssetRef === "none" && item.cameraTriggerOwner === undefined));
      const delays = Object.values(clusterAnimation.memberStartDelays);
      assert.equal(Math.min(...delays), 0);
      assert.equal(Math.max(...delays), powerDef.clusterStartWindowMs);

      const manual = { boardId, id: "manual-room", scope: "room", type: "alert-room-consoles" };
      const immediate = removeCameraAnimations({
        boardId,
        runningAnimations: [clusterAnimation, ...memberAnimations, manual],
      }, {});
      assert.deepEqual(immediate.runtime.runningAnimations, [manual]);
      assert.equal(immediate.runtime.stoppedCameraAnimationIds.length, 1 + memberAnimations.length);

      const fadingIds = new Set([clusterAnimation.id, ...clusterAnimation.memberAnimationIds]);
      const fading = removeCameraAnimations({
        boardId,
        runningAnimations: [clusterAnimation, ...memberAnimations, manual],
      }, {}, fadingIds);
      assert.equal(fading.runtime.runningAnimations.length, 2 + memberAnimations.length);
    }
  }
});
