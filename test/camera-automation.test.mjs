import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import {
  createCameraAutomation, createCameraClusterAnimations, removeCameraAnimations, resolveCameraSlotCluster,
} from "../src/server/camera-automation.mjs";
import { readBitmap } from "../src/app/runtime/calibration/calibration-images.js";
import {
  isSteadyArtworkReading, shouldThrottleArtworkObservation,
} from "../src/app/runtime/vision/camera-automation-observer.js";
import { filterCameraObjects } from "../src/app/runtime/vision/camera-board-readings.js";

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

test("Lockdown power slot triggers expand into staggered S01-S03 clusters and clean up members on disable", (t) => {
  const nemesisBoardsDir = new URL("../extensions/nemesis/boards/", import.meta.url);
  for (const boardId of ["nemesis-lockdown-a", "nemesis-lockdown-b"]) {
    let raw;
    try {
      raw = readFileSync(new URL(`${boardId}.json`, nemesisBoardsDir), "utf8");
    } catch {
      t.skip("Requires optional Nemesis add-on in extensions/nemesis");
      return;
    }
    const { board } = JSON.parse(raw);
    const powerDef = board.roomFx.animations.find(item => item.id === "facility-power-light");
    const nonSlot = board.roomCatalog.find(room => room.name === "018");
    assert.equal(resolveCameraSlotCluster(board, powerDef, nonSlot.id), null);

    for (const [slotName, clusterName] of [["P01", "S01"], ["P02", "S02"], ["P03", "S03"]]) {
      const slot = board.roomCatalog.find(room => room.name === slotName);
      const resolved = resolveCameraSlotCluster(board, powerDef, slot.id);
      assert.ok(resolved);
      assert.equal(resolved.cluster.name, clusterName);
      assert.ok(resolved.roomIds.length >= 10);
      if (boardId === "nemesis-lockdown-b") {
        const unpoweredSurfaceNames = new Set([
          "001", "002", "003", "004", "001-002", "001-003", "001-004", "002-003", "002-004", "004-003",
          "005", "006", "007", "008", "005-006", "005-008", "006-007", "007-008",
        ]);
        const nameById = new Map(board.roomCatalog.map(r => [r.id, r.name]));
        const leaked = resolved.roomIds.map(id => nameById.get(id)).filter(n => unpoweredSurfaceNames.has(n));
        assert.deepEqual(leaked, [], `Lockdown B ${clusterName} must not include unpowered upper surface buildings`);
      }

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

test("readBitmap reuses one OffscreenCanvas across calls, resizes it, and clears stale pixels", () => {
  const originalOffscreenCanvas = globalThis.OffscreenCanvas;
  const created = [];
  class FakeOffscreenCanvas {
    constructor(width, height) {
      this.width = width;
      this.height = height;
      this.clears = 0;
      this.draws = 0;
      this.lastColor = 0;
      created.push(this);
    }
    getContext() {
      return {
        clearRect: () => {
          this.clears += 1;
          this.lastColor = 0;
        },
        drawImage: (bitmap) => {
          this.draws += 1;
          this.lastColor = bitmap.fill;
        },
        getImageData: (_x, _y, w, h) => {
          const data = new Uint8ClampedArray(w * h * 4);
          for (let i = 0; i < data.length; i += 4) {
            data[i] = this.lastColor;
            data[i + 1] = this.lastColor;
            data[i + 2] = this.lastColor;
            data[i + 3] = 255;
          }
          return { data };
        },
      };
    }
  }
  globalThis.OffscreenCanvas = FakeOffscreenCanvas;
  try {
    const first = readBitmap({ width: 4, height: 2, fill: 100 });
    const second = readBitmap({ width: 4, height: 2, fill: 200 });
    const third = readBitmap({ width: 6, height: 3, fill: 50 }, true);
    assert.equal(created.length, 1);
    assert.equal(created[0].clears, 3);
    assert.equal(created[0].draws, 3);
    assert.equal(created[0].width, 6);
    assert.equal(created[0].height, 3);
    assert.equal(first.pixels[0], 100);
    assert.equal(second.pixels[0], 200);
    assert.equal(third.rgba.length, 6 * 3 * 4);
  } finally {
    globalThis.OffscreenCanvas = originalOffscreenCanvas;
  }
});

test("artwork tracking throttles only when all rooms are steadily locked and resumes immediately on movement or miss", () => {
  const roomIds = ["elevator"];
  const prev = new Map();
  const firstFound = new Map([["elevator", { cameraCenter: [0.47, 0.85] }]]);
  // First reading has no previous center -> stay unthrottled so 2-frame server lock completes at full speed.
  assert.equal(isSteadyArtworkReading(prev, firstFound, roomIds), false);

  prev.set("elevator", [0.47, 0.85]);
  const steadyFound = new Map([["elevator", { cameraCenter: [0.471, 0.851] }]]);
  assert.equal(isSteadyArtworkReading(prev, steadyFound, roomIds), true);

  const movedFound = new Map([["elevator", { cameraCenter: [0.50, 0.85] }]]);
  assert.equal(isSteadyArtworkReading(prev, movedFound, roomIds), false);

  const missedFound = new Map();
  assert.equal(isSteadyArtworkReading(prev, missedFound, roomIds), false);

  const artwork = { key: "lockdown:2", frameId: "1000-2-1", steady: true, lastObservedAt: 5000 };
  assert.equal(shouldThrottleArtworkObservation(artwork, "lockdown:2", "1000-2-1", 6000), true);
  assert.equal(shouldThrottleArtworkObservation(artwork, "lockdown:2", "1500-2-2", 5500), true);
  assert.equal(shouldThrottleArtworkObservation(artwork, "lockdown:2", "2000-2-3", 5800), false);
  assert.equal(shouldThrottleArtworkObservation({ ...artwork, steady: false }, "lockdown:2", "1500-2-2", 5200), false);
  assert.equal(shouldThrottleArtworkObservation(artwork, "lockdown:3", "1500-3-1", 5200), false);
});

test("drawRoomComposition checks cluster membership without allocating buildClusterMemberRuntimeViews", () => {
  let clusterViewBuilds = 0;
  const drawCalls = [];
  const defs = {
    "facility-power-light": { id: "facility-power-light", assetType: "coded", assetRef: "solid-color", speed: 1, intensity: 1 },
    "noise-flicker": {
      id: "noise-flicker",
      assetType: "coded",
      assetRef: "hull-flicker",
      breaksSolidColor: true,
      inactiveColorAnimationId: "facility-power-light",
      inactiveColorHex: "#ff2a1f",
      speed: 1,
      intensity: 1,
    },
  };
  const runningAnimations = [
    {
      id: "cluster-s01",
      boardId: "nemesis-lockdown-a",
      scope: "cluster",
      type: "facility-power-light",
      memberRoomIds: ["room-1", "room-2"],
      startedAt: 1000,
    },
  ];
  const sandbox = {
    window: { TT_BEAMER_RUNTIME_DRAW_LOOP_CLUSTER_PADS: { init() {} } },
    performance: { now: () => 2000 },
    Math,
    Number,
    Array,
    String,
    Object,
    Set,
    Map,
    Date,
    RegExp,
    isFinite,
  };
  const source = readFileSync(new URL("../src/app/runtime/render/runtime-draw-loop.js", import.meta.url), "utf8");
  vm.runInNewContext(source, sandbox, { filename: "runtime-draw-loop.js" });
  sandbox.window.TT_BEAMER_RUNTIME_DRAW_LOOP.init({
    state: { runningAnimations, animationSpeed: 1 },
    canvasCtx: { save() {}, restore() {}, clip() {} },
    ROOM_GIF_ANIMATION_ASSETS: {},
    getRuntimeQualityScale: () => 1,
    normalizeRoomAssetRefForType: (_type, ref) => ref || "",
    clampRoomOpacity: (v) => (Number.isFinite(v) ? v : 1),
    buildClusterMemberRuntimeViews() {
      clusterViewBuilds += 1;
      return [];
    },
    getRoomAnimationDefinitionById: (id) => defs[id] ?? null,
    normalizeRoomAssetType: (t) => t || "coded",
    resolveRoomCodedEffectType: (ref) => defs[ref]?.assetRef ?? ref,
    clampRoomSpeed: (s) => s,
    isHullFlickerLampOff: () => false,
    isPowerOutageLampOff: () => false,
    drawEffectVisual: (effectType, _age, _intensity, _room, _metrics, opts) => {
      drawCalls.push({ effectType, flickerColorHex: opts?.flickerColorHex ?? null });
    },
  });

  const metrics = { minX: 0, minY: 0, maxX: 10, maxY: 10, width: 10, height: 10, centerX: 5, centerY: 5 };
  // Solid-color room inside lit cluster -> checks breaking gates with zero buildClusterMemberRuntimeViews calls.
  sandbox.window.TT_BEAMER_RUNTIME_DRAW_LOOP.drawRoomComposition(
    { boardId: "nemesis-lockdown-a", type: "facility-power-light", roomAssetType: "coded", roomAssetRef: "solid-color", intensity: 1 },
    0.5,
    { id: "room-1" },
    metrics,
  );
  // Noise flicker in unlit room-3 -> draws red emergency flicker; in lit room-1 -> cuts solid-color on off-gate AND draws white flicker on on-gate.
  sandbox.window.TT_BEAMER_RUNTIME_DRAW_LOOP.drawRoomComposition(
    { boardId: "nemesis-lockdown-a", type: "noise-flicker", roomAssetType: "coded", roomAssetRef: "hull-flicker", intensity: 1 },
    0.5,
    { id: "room-3" },
    metrics,
  );
  sandbox.window.TT_BEAMER_RUNTIME_DRAW_LOOP.drawRoomComposition(
    { boardId: "nemesis-lockdown-a", type: "noise-flicker", roomAssetType: "coded", roomAssetRef: "hull-flicker", intensity: 1 },
    0.5,
    { id: "room-1" },
    metrics,
  );

  assert.equal(clusterViewBuilds, 0);
  assert.deepEqual(drawCalls, [
    { effectType: "solid-color", flickerColorHex: null },
    { effectType: "hull-flicker", flickerColorHex: "#ff2a1f" },
    { effectType: "hull-flicker", flickerColorHex: null },
  ]);
});

test("room definition lookups normalize the profile once per task and never serve a replaced profile", async () => {
  let normalizations = 0;
  const sandbox = { window: {}, queueMicrotask, structuredClone, Math, Number, Array, String, Object, Set, Map, JSON, RegExp, isFinite };
  vm.runInNewContext(readFileSync(new URL("../src/app/runtime/state/runtime-fx-normalizers.js", import.meta.url), "utf8"),
    sandbox, { filename: "runtime-fx-normalizers.js" });
  const normalizers = sandbox.window.TT_BEAMER_RUNTIME_FX_NORMALIZERS;
  const state = { boardId: "b", roomFxByBoard: { b: { animations: [
    { id: "power", name: "Power", assetType: "coded", assetRef: "power-light" },
    { id: "flicker", name: "Flicker", assetType: "coded", assetRef: "hull-flicker", inactiveColorTransitionMs: 1600 },
  ] } } };
  normalizers.init({
    state,
    OUTSIDE_ANIMATION_ASSET_TYPES: ["coded", "gif", "mp4"],
    ALL_SOUND_ASSET_PATHS: [],
    SOUND_MAPPING_NONE: "none",
    createDefaultRoomAnimationDefinitions: () => { normalizations += 1; return [{ id: "kaputt", name: "Kaputt", assetType: "coded", assetRef: "intruder-alert" }]; },
    normalizeRoomAssetRefForType: (_type, ref, fallback) => ref || fallback,
    toRootAssetPath: value => value,
  });
  for (let i = 0; i < 200; i += 1) {
    assert.equal(normalizers.getRoomAnimationDefinitionById("flicker", "b").inactiveColorTransitionMs, 1600);
    assert.equal(normalizers.getRoomAnimationDefinitionById("power", "b").assetRef, "power-light");
  }
  const perTask = normalizations;
  assert.ok(perTask > 0 && perTask <= 4, `expected one profile normalization in this task, saw ${perTask} default builds`);

  state.roomFxByBoard.b = { animations: [{ id: "flicker", name: "Flicker", assetType: "coded", assetRef: "hull-flicker", inactiveColorTransitionMs: 400 }] };
  assert.equal(normalizers.getRoomAnimationDefinitionById("flicker", "b").inactiveColorTransitionMs, 400);
  await Promise.resolve();
  normalizations = 0;
  normalizers.getRoomAnimationDefinitionById("flicker", "b");
  const afterTask = normalizations;
  normalizers.getRoomAnimationDefinitionById("flicker", "b");
  assert.ok(afterTask > 0, "the cache must be dropped after the task");
  assert.equal(normalizations, afterTask);
  assert.equal(normalizers.getRoomAnimationDefinitionById("power", "b"), null);
});

test("the dashboard preview frame cap applies only to the control dashboard, never to /ssr or /output", () => {
  function framesRendered(role, dashboardPreview, alignMode = false) {
    const state = { runtimePerf: {}, dashboardPreview, alignMode };
    const sandbox = {
      window: { TT_BEAMER_RUNTIME_DRAW_LOOP_CLUSTER_PADS: { init() {} } },
      requestAnimationFrame: () => 0,
      performance: { now: () => 0 },
      Math, Number, Array, String, Object, Set, Map, Date, RegExp, isFinite,
    };
    vm.runInNewContext(readFileSync(new URL("../src/app/runtime/render/runtime-draw-loop.js", import.meta.url), "utf8"),
      sandbox, { filename: "runtime-draw-loop.js" });
    const loop = sandbox.window.TT_BEAMER_RUNTIME_DRAW_LOOP;
    loop.init({ state, getOutputRole: () => role, OUTPUT_ROLE_FINAL: "final-output" });
    for (let t = 0; t <= 1000; t += 1000 / 60) {
      try { loop.draw(t); } catch { /* the rest of the frame needs a full runtime; only the gate matters here */ }
    }
    return state.runtimePerf.frameIndex;
  }
  const dashboard30 = framesRendered("control", { maxFps: 30, maxPixelRatio: 1 });
  assert.ok(dashboard30 >= 29 && dashboard30 <= 32, `dashboard at 30 FPS rendered ${dashboard30} frames`);
  assert.ok(framesRendered("control", { maxFps: 0, maxPixelRatio: 0 }) >= 60);
  assert.ok(framesRendered("control", { maxFps: 15, maxPixelRatio: 1 }, true) >= 60, "align mode keeps full rate");
  assert.ok(framesRendered("final-output", { maxFps: 15, maxPixelRatio: 1 }) >= 60, "/ssr and /output ignore the preview cap");
});

test("hull-flicker smoothly transitions from red to white after a room's staggered power light starts", () => {
  let nowMs = 1000;
  const drawCalls = [];
  const defs = {
    "facility-power-light": { id: "facility-power-light", assetType: "coded", assetRef: "power-light", speed: 1, intensity: 1 },
    "lichtflackern": {
      id: "lichtflackern",
      assetType: "coded",
      assetRef: "hull-flicker",
      inactiveColorAnimationId: "facility-power-light",
      inactiveColorHex: "#ff2620",
      inactiveColorTransitionMs: 1000,
      speed: 1,
      intensity: 1,
    },
  };
  const runningAnimations = [
    {
      id: "cluster-s01",
      boardId: "nemesis-lockdown-a",
      scope: "cluster",
      type: "facility-power-light",
      memberRoomIds: ["room-1"],
      startedAt: 1000,
    },
    {
      id: "member-room-1",
      parentClusterRunId: "cluster-s01",
      boardId: "nemesis-lockdown-a",
      scope: "room",
      roomId: "room-1",
      type: "facility-power-light",
      startedAt: 2500, // Staggered start 1.5s in the future!
    },
  ];
  const sandbox = {
    window: { TT_BEAMER_RUNTIME_DRAW_LOOP_CLUSTER_PADS: { init() {} } },
    performance: { now: () => nowMs },
    Math, Number, Array, String, Object, Set, Map, Date, RegExp, isFinite,
  };
  const source = readFileSync(new URL("../src/app/runtime/render/runtime-draw-loop.js", import.meta.url), "utf8");
  vm.runInNewContext(source, sandbox, { filename: "runtime-draw-loop.js" });
  sandbox.window.TT_BEAMER_RUNTIME_DRAW_LOOP.init({
    state: { runningAnimations, animationSpeed: 1 },
    canvasCtx: { save() {}, restore() {}, clip() {} },
    ROOM_GIF_ANIMATION_ASSETS: {},
    getRuntimeQualityScale: () => 1,
    normalizeRoomAssetRefForType: (_type, ref) => ref || "",
    clampRoomOpacity: (v) => (Number.isFinite(v) ? v : 1),
    buildClusterMemberRuntimeViews: () => [],
    getRoomAnimationDefinitionById: (id) => defs[id] ?? null,
    normalizeRoomAssetType: (t) => t || "coded",
    resolveRoomCodedEffectType: (ref) => defs[ref]?.assetRef ?? ref,
    clampRoomSpeed: (s) => s,
    isHullFlickerLampOff: () => false,
    isPowerOutageLampOff: () => false,
    drawEffectVisual: (_effectType, _age, _intensity, _room, _metrics, opts) => {
      drawCalls.push({ hex: opts?.flickerColorHex ?? null, blend: opts?.flickerColorBlend ?? 0 });
    },
  });
  const metrics = { minX: 0, minY: 0, maxX: 10, maxY: 10, width: 10, height: 10, centerX: 5, centerY: 5 };
  const anim = { id: "flicker-1", boardId: "nemesis-lockdown-a", type: "lichtflackern", roomAssetType: "coded", roomAssetRef: "hull-flicker", intensity: 1 };
  const drawAt = (t) => {
    nowMs = t;
    sandbox.window.TT_BEAMER_RUNTIME_DRAW_LOOP.drawRoomComposition(anim, 0.5, { id: "room-1" }, metrics);
    return drawCalls.at(-1);
  };

  // Before staggered start (t=1000, 2000): stays full red (blend=1) despite parent cluster having startedAt=1000.
  assert.deepEqual(drawAt(1000), { hex: "#ff2620", blend: 1 });
  assert.deepEqual(drawAt(2000), { hex: "#ff2620", blend: 1 });

  // Staggered power light reaches room-1 at t=2500 -> smoothly ramps down over 1000ms (stepped in <=250ms ticks).
  let mid;
  for (let t = 2600; t <= 3000; t += 100) mid = drawAt(t);
  assert.equal(mid.hex, "#ff2620");
  assert.ok(mid.blend > 0.2 && mid.blend < 0.8, `expected smooth mid blend, got ${mid.blend}`);

  let end;
  for (let t = 3100; t <= 3600; t += 100) end = drawAt(t);
  assert.deepEqual(end, { hex: null, blend: 0 });
});

test("filterCameraObjects preserves escape-pod and track-marker detections near board edges while dropping distant clutter", () => {
  const width = 1000;
  const height = 1000;
  const registration = {
    contains: ({ x, y }) => x >= 0 && x <= width && y >= 0 && y <= height,
    referenceAt: ({ x, y }) => ({ x: x / width, y: y / height }),
  };
  const objects = [
    { kind: "escape-pod", anchor: [0.42, 1.04], box: [0.39, 1.00, 0.06, 0.08] },
    { kind: "escape-pod", anchor: [0.42, -0.04], box: [0.39, -0.08, 0.06, 0.08] },
    { kind: "escape-pod", anchor: [0.42, 1.15], box: [0.39, 1.11, 0.06, 0.08] },
    { kind: "track-marker", anchor: [0.35, 1.03], box: [0.34, 1.01, 0.02, 0.03] },
    { kind: "fire", anchor: [0.42, 1.04], box: [0.40, 1.02, 0.04, 0.04] },
  ];
  const filtered = filterCameraObjects({ objects }, { registration, width, height });
  assert.deepEqual(
    filtered.objects.map(item => [item.kind, item.anchor[1]]),
    [["escape-pod", 1.04], ["escape-pod", -0.04], ["track-marker", 1.03]],
  );
});
