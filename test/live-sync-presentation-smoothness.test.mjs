import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { createCameraEventBindings } from "../src/app/runtime/vision/animation-camera-events.js";
import { buildInPagePublisherScript } from "../src/server/ssr-stream-publisher.mjs";

function loadLiveSyncCore() {
  const src = readFileSync(new URL("../src/app/runtime/live-sync/runtime-live-sync-core.js", import.meta.url), "utf8");
  const sockets = [];
  class FakeWebSocket {
    static OPEN = 1;
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.listeners = new Map();
      this.sent = [];
      sockets.push(this);
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    send(data) {
      this.sent.push(data);
    }
    close() {
      this.readyState = 3;
    }
    emit(type, event) {
      for (const fn of this.listeners.get(type) ?? []) fn(event);
    }
  }
  const sandbox = {
    window: { location: { protocol: "http:", host: "127.0.0.1:4173" } },
    performance: { now: () => 10_000 },
    Date,
    WebSocket: FakeWebSocket,
    URL,
    console: { warn() {}, log() {} },
    structuredClone: (v) => JSON.parse(JSON.stringify(v)),
    setTimeout,
    clearTimeout,
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return { core: sandbox.window.TT_BEAMER_RUNTIME_LIVE_SYNC_CORE, sockets };
}

function makeLiveSyncCtx() {
  const counts = {
    polygonApply: 0,
    outsideNormalize: 0,
    insideNormalize: 0,
    roomNormalize: 0,
    pollSchedules: [],
  };
  const state = {
    boardId: "nemesis-lockdown-b",
    selectedBoard: "nemesis-lockdown-b",
    selectedLayout: "nemesis-lockdown-b",
    selectedRoomId: null,
    selectedRoomByBoard: {},
    runningAnimations: [],
    outsideFxByBoard: {},
    insideFxByBoard: {},
    roomFxByBoard: {},
    playAreasByBoard: {},
    selectedPlayAreaIdByBoard: {},
    shipPolygonsByBoard: {},
    audio: { enabled: false, volume: 1 },
    animationSpeed: 1,
    alignMode: false,
    roomDraft: {},
  };
  const liveSync = {
    lastAppliedVersion: 0,
    appliedMutationIds: new Set(),
    applyRejectCounters: { staleVersion: 0, duplicateMutation: 0 },
    terminalOneShotRevisionByKey: new Map(),
    terminalOneShotFingerprints: new Map(),
    activeSeenOneShotRunByTriggerRevision: new Map(),
    lastObservedGlobalClearRevision: 0,
    pendingMutations: new Map(),
    clientId: "ssr-client",
    wsConnected: false,
    socket: null,
    dirtyHintUntil: 0,
    socketGeneration: 0,
    reconnectTimerId: null,
    reconnectAttempts: 0,
  };
  const boards = [{ id: "nemesis-lockdown-b" }, { id: "nemesis-lockdown-a" }];
  const ctx = {
    state,
    liveSync,
    OUTPUT_ROLE_CONTROL: "control",
    OUTPUT_ROLE_FINAL: "final",
    getOutputRole: () => "final",
    shouldApplyMutationEnvelope: () => true,
    syncAlignModePanel: () => {},
    polygonContract: {
      applySnapshotPolygonState: ({ boardIds }) => {
        counts.polygonApply += 1;
        return {
          playAreasByBoard: Object.fromEntries(boardIds.map((id) => [id, [{ id: "out", kind: "outside", polygon: [[0, 0], [1, 0], [1, 1]] }]])),
          selectedPlayAreaIdByBoard: Object.fromEntries(boardIds.map((id) => [id, "out"])),
          issues: [],
        };
      },
      migratePlayAreaLayout: (areas) => areas,
    },
    getBoards: () => boards,
    SHIP_POLYGON_DEFAULT: { points: [] },
    normalizeShipPolygon: (p) => p,
    getSelectedPlayArea: () => ({ polygon: [[0, 0], [1, 0], [1, 1]] }),
    reportCanonicalPolygonIssues: () => {},
    normalizeOutsideFxProfile: (p) => { counts.outsideNormalize += 1; return { ...(p ?? {}), _norm: true }; },
    normalizeInsideFxProfile: (p) => { counts.insideNormalize += 1; return { ...(p ?? {}), _norm: true }; },
    normalizeRoomFxProfile: (p) => { counts.roomNormalize += 1; return { ...(p ?? {}), _norm: true }; },
    observeGlobalStopRevisions: () => {},
    observeGlobalClearRevision: () => {},
    getAnimationStartedAtEpochMs: (a) => Number(a?.startedAtEpochMs) || 0,
    filterRunningAnimationsForBoard: (anims, boardId) =>
      (Array.isArray(anims) ? anims : []).filter((a) => a && a.boardId === boardId),
    primeGlobalTriggerRuntimeTimestamps: (anims) => anims,
    reconcileHydratedAnimations: (anims) => anims,
    retainActiveSeenOneShotRuns: (anims) => anims,
    hydrateRunningAnimationStartTimestamps: (anims) =>
      (Array.isArray(anims) ? anims : []).map((a) => ({ ...a })),
    syncOutsideRuntimeMirror: () => {},
    warmGifAssetPath: () => {},
    warmBoardGifDefinitions: () => {},
    reconcileStopPendingFromSnapshot: () => {},
    clampAnimationSpeed: (v) => v,
    clampAudioVolumePercent: (v) => v,
    enforceAudioLifecycleGuard: () => {},
    hardStopRuntimeEffects: () => {},
    isControlCriticalMutationEnvelope: () => false,
    playSoundForAnimation: () => {},
    recordMutationTrace: () => {},
    refreshGlobalButtons: () => {},
    rememberAppliedMutationId: () => {},
    renderRoomOverlay: () => {},
    renderRunningAnimationsList: () => {},
    sendLiveMutationApplyAck: () => {},
    stopSoundsForInactiveAnimations: () => {},
    syncRuntimePanelsFromState: () => {},
    scheduleNextLiveSnapshotPoll: (delayMs) => { counts.pollSchedules.push(delayMs); },
    getLiveApiCandidates: () => ["http://127.0.0.1:4173"],
    resolveLiveWebSocketUrl: () => "ws://127.0.0.1:4173/api/live/ws",
    buildLiveSyncWsUrl: () => "ws://127.0.0.1:4173/api/live/ws",
    updateLiveSyncBadge: () => {},
    sendLiveHelloMessage: () => {},
    setServerLiveMutationAvailability: () => {},
  };
  return { ctx, counts };
}

test("observeModel with suppressingPresentationOnly pauses non-finale events while still stopping self-destruct on undo", (t) => {
  let raw;
  try {
    raw = readFileSync(new URL("../extensions/nemesis/boards/nemesis-lockdown-b.json", import.meta.url), "utf8");
  } catch {
    t.skip("Requires optional Nemesis add-on in extensions/nemesis");
    return;
  }
  const board = JSON.parse(raw).board;
  const zones = [{
    id: "room-01",
    polygon: [{ x: 0.1, y: 0.1 }, { x: 0.4, y: 0.1 }, { x: 0.4, y: 0.4 }, { x: 0.1, y: 0.4 }],
  }];
  const classes = ["track-marker", "autodestruction-red", "autodestruction-yellow", "alert-marker", "decompression-token", "sentry-gun"];
  const events = createCameraEventBindings(board, zones, [
    { scope: "inside", animationId: "facility-self-destruct", roomId: null },
  ]);

  let time = 10_000;
  let seq = 0;
  const feed = (objects, opts) => events.observeModel("nemesis", {
    frameId: `${time += 500}-1-${++seq}`,
    classes,
    coverage: [0, 0, 1, 1],
    objects,
  }, opts);

  // While facility-self-destruct is running (suppressingPresentationOnly=true),
  // explosion glare causing alert-marker / decompression-token / autodestruction-red
  // detections must NOT fire suppressed events, while moving track-marker away from
  // autodestruction-red MUST still emit stop for facility-self-destruct!
  const separatedObjects = [
    { kind: "track-marker", confidence: 0.9, anchor: [0.15, 0.9], box: [0.13, 0.88, 0.04, 0.04] },
    { kind: "autodestruction-red", confidence: 0.9, anchor: [0.65, 0.9], box: [0.63, 0.88, 0.04, 0.04] },
    { kind: "alert-marker", confidence: 0.9, anchor: [0.5, 0.5], box: [0.48, 0.48, 0.04, 0.04] },
    { kind: "decompression-token", confidence: 0.9, anchor: [0.25, 0.25], box: [0.23, 0.23, 0.04, 0.04] },
  ];

  const collected = [];
  for (let i = 0; i < 5; i += 1) {
    collected.push(...feed(separatedObjects, { suppressingPresentationOnly: true }));
  }

  assert.deepEqual(collected, [{
    scope: "inside",
    animationId: "facility-self-destruct",
    roomId: null,
    action: "stop",
    event: true,
  }]);
});

test("runtime-live-sync-core skips 5-board polygon/FX re-normalization when configRevision is unchanged and re-hydrates on bump", () => {
  const { core } = loadLiveSyncCore();
  const { ctx, counts } = makeLiveSyncCtx();
  core.init(ctx);

  const makeSnap = (configRevision, boardId = "nemesis-lockdown-b") => ({
    configRevision,
    selectedBoard: boardId,
    selectedLayout: boardId,
    outsideFxByBoard: { "nemesis-lockdown-b": { enabled: false }, "nemesis-lockdown-a": { enabled: false } },
    insideFxByBoard: { "nemesis-lockdown-b": { animations: [] }, "nemesis-lockdown-a": { animations: [] } },
    roomFxByBoard: { "nemesis-lockdown-b": { animations: [] }, "nemesis-lockdown-a": { animations: [] } },
    runtime: {
      selectedBoard: boardId,
      boardId,
      runningAnimations: [],
    },
  });

  core.applyLiveRuntimeSnapshot(makeSnap(1), { version: 1, mutationType: "context-update" });
  assert.equal(counts.polygonApply, 1);
  assert.equal(counts.outsideNormalize, 2);
  assert.equal(counts.insideNormalize, 2);
  assert.equal(counts.roomNormalize, 2);

  const stableInsideRef = ctx.state.insideFxByBoard["nemesis-lockdown-b"];

  // Burst of 5 runtime-only snapshots with the same configRevision=1 must skip all re-normalization
  // AND preserve exact insideFxByBoard references (keeps WeakMap caches hot).
  for (let v = 2; v <= 6; v += 1) {
    core.applyLiveRuntimeSnapshot(makeSnap(1), { version: v, mutationType: "camera-animation" });
  }
  assert.equal(counts.polygonApply, 1);
  assert.equal(counts.outsideNormalize, 2);
  assert.equal(counts.insideNormalize, 2);
  assert.equal(counts.roomNormalize, 2);
  assert.equal(ctx.state.insideFxByBoard["nemesis-lockdown-b"], stableInsideRef);

  // Config revision bump (e.g. outside-update or board config save) MUST re-hydrate.
  core.applyLiveRuntimeSnapshot(makeSnap(2), { version: 7, mutationType: "outside-update" });
  assert.equal(counts.polygonApply, 2);
  assert.equal(counts.outsideNormalize, 4);
  assert.equal(counts.insideNormalize, 4);
  assert.equal(counts.roomNormalize, 4);
});

test("WS live-session-update + state-dirty for already-applied version do not trigger redundant HTTP snapshot polls", () => {
  const { core, sockets } = loadLiveSyncCore();
  const { ctx, counts } = makeLiveSyncCtx();
  core.init(ctx);
  core.connectLiveSyncSocket();
  assert.equal(sockets.length, 1);
  const ws = sockets[0];

  const snapshot = {
    configRevision: 1,
    selectedBoard: "nemesis-lockdown-b",
    selectedLayout: "nemesis-lockdown-b",
    runtime: { selectedBoard: "nemesis-lockdown-b", boardId: "nemesis-lockdown-b", runningAnimations: [] },
  };

  // 1. live-session-update for v=10 applies immediately -> zero redundant polls!
  ws.emit("message", {
    data: JSON.stringify({
      type: "live-session-update",
      mutationType: "camera-animation",
      version: 10,
      session: { version: 10, snapshot },
    }),
  });
  assert.equal(ctx.liveSync.lastAppliedVersion, 10);
  assert.deepEqual(counts.pollSchedules, []);

  // 2. Immediately-following state-dirty for v=10 (no snapshot) -> skipped!
  ws.emit("message", {
    data: JSON.stringify({
      type: "state-dirty",
      mutationType: "camera-animation",
      version: 10,
      wake: true,
      session: { version: 10 },
    }),
  });
  assert.equal(ctx.liveSync.dirtyHintUntil, 0);
  assert.deepEqual(counts.pollSchedules, []);

  // 3. state-dirty for a NEWER missed version v=11 -> MUST wake & schedule catch-up poll!
  ws.emit("message", {
    data: JSON.stringify({
      type: "state-dirty",
      mutationType: "camera-animation",
      version: 11,
      wake: true,
      session: { version: 11 },
    }),
  });
  assert.ok(ctx.liveSync.dirtyHintUntil > 0);
  assert.deepEqual(counts.pollSchedules, [0]);
});

test("warmShipBreakup caches room Path2Ds and drawEmberSpray allocates zero Path2D objects per frame", (t) => {
  let raw;
  try {
    raw = readFileSync(new URL("../extensions/nemesis/boards/nemesis-lockdown-b.json", import.meta.url), "utf8");
  } catch {
    t.skip("Requires optional Nemesis add-on in extensions/nemesis");
    return;
  }
  const visualsSrc = readFileSync(new URL("../src/app/runtime/render/runtime-effect-visuals.js", import.meta.url), "utf8");
  const seqSrc = readFileSync(new URL("../src/app/lib/domain/effect-sequence.js", import.meta.url), "utf8");
  const board = JSON.parse(raw).board;

  let path2DConstructs = 0;
  class TrackingPath2D {
    constructor() { path2DConstructs += 1; }
    moveTo() {}
    lineTo() {}
    closePath() {}
    quadraticCurveTo() {}
    arc() {}
  }

  const noopCtx = () => ({
    canvas: { width: 1920, height: 1080 },
    globalAlpha: 1,
    globalCompositeOperation: "source-over",
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    save() {},
    restore() {},
    translate() {},
    rotate() {},
    scale() {},
    clip() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    closePath() {},
    quadraticCurveTo() {},
    arc() {},
    fill() {},
    stroke() {},
    fillRect() {},
    drawImage() {},
    createRadialGradient() { return { addColorStop() {} }; },
  });

  const windowObj = {};
  const sandbox = {
    window: windowObj,
    Path2D: TrackingPath2D,
    Float32Array,
    performance: { now: () => 5000 },
    document: {
      createElement: () => ({ width: 0, height: 0, getContext: () => noopCtx() }),
    },
    Math,
    Number,
    Array,
    Object,
    Map,
    Set,
    WeakMap,
    Infinity,
  };
  vm.createContext(sandbox);
  // Load effect-sequence helper functions onto window.TT_BEAMER_EFFECT_SEQUENCE via ESM-stripped eval
  vm.runInContext(seqSrc.replace(/\bexport\s+/g, ""), sandbox);
  vm.runInContext(visualsSrc, sandbox);

  let metricCalls = 0;
  const rooms = board.roomCatalog.slice(0, 20);
  const breakupDef = board.insideFx.animations.find((a) => a.id === "facility-self-destruct");
  const seq = sandbox.window.TT_BEAMER_EFFECT_SEQUENCE.makeEffectSequence(breakupDef.sequence, "ship-breakup", () => 0.42);
  const fakeCanvas = { width: 1920, height: 1080 };
  const fakeC = noopCtx();

  const visuals = sandbox.window.TT_BEAMER_RUNTIME_EFFECT_VISUALS;
  visuals.init({
    canvas: fakeCanvas,
    canvasCtx: fakeC,
    state: { alignMode: false, boardId: "nemesis-lockdown-b" },
    getBoard: () => ({ id: "nemesis-lockdown-b", rooms }),
    getRuntimeVisualCaps: () => ({ nonCriticalDensityScale: 1 }),
    getRoomRenderMetrics: (room) => {
      metricCalls += 1;
      const poly = (room.polygon ?? [[0.1, 0.1], [0.2, 0.1], [0.2, 0.2]]).map(([x, y]) => [x * 1920, y * 1080]);
      return { polygon: poly, centerX: poly[0][0], centerY: poly[0][1], minX: 0, minY: 0, width: 100, height: 100 };
    },
    clipToInsideShip: () => true,
    clipToPolygon: () => true,
    appendPolygonPath: () => {},
    resolveRoomGifRenderConfig: () => ({ frame: null }),
    warmCompactGifFrames: () => {},
  });

  visuals.warmShipBreakup("nemesis-lockdown-b", board.insideFx);
  assert.equal(metricCalls, rooms.length, "warmShipBreakup must pre-compute room metrics once");

  const fullMetrics = { centerX: 960, centerY: 540, minX: 0, minY: 0, width: 1920, height: 1080, radius: 540 };
  const drawOpts = { shipBoardId: "nemesis-lockdown-b", effectSequence: seq, opacity: 1, abortFade: 1 };

  metricCalls = 0;
  // First frame at first detonation builds the scene flash groups once, reusing pre-warmed room metrics!
  visuals.drawEffectVisual("ship-breakup", seq.detonations[0].time + 0.1, 1, null, fullMetrics, drawOpts);
  assert.equal(metricCalls, 0, "drawShipBreakup must reuse pre-warmed room metrics on first blast frame");

  // Subsequent frames across active detonations & sparks must construct ZERO Path2D objects!
  path2DConstructs = 0;
  for (let t = seq.detonations[0].time + 0.15; t < seq.durationMs / 1000; t += 0.25) {
    visuals.drawEffectVisual("ship-breakup", t, 1, null, fullMetrics, drawOpts);
  }
  assert.equal(path2DConstructs, 0, "steady-state drawShipBreakup + drawEmberSpray must allocate zero Path2D objects");
  assert.equal(metricCalls, 0);
});

test("server.mjs omits snapshot from state-dirty, encodes WS broadcasts once, and guards active presentations", () => {
  const serverSrc = readFileSync(new URL("../server.mjs", import.meta.url), "utf8");
  assert.match(serverSrc, /type !== "state-dirty" \? \{ snapshot: liveSessionState\.snapshot \} : \{\}/);
  assert.match(serverSrc, /if \(!encoded\) \{\s*encoded = encodeWebSocketTextFrame\(JSON\.stringify\(payload\)\);\s*\}\s*(?:try \{\s*)?client\.socket\.write\(encoded\);/);
  assert.match(serverSrc, /function activeSuppressingPresentation\(/);
  assert.match(serverSrc, /presentationActive,/);
  assert.match(serverSrc, /RUNTIME_ONLY_MUTATIONS = new Set\(/);
});

test("dashboard skips syncRuntimePanelsFromState and renderRoomOverlay on steady-state camera-animation snapshots", () => {
  const { core } = loadLiveSyncCore();
  const { ctx } = makeLiveSyncCtx();
  ctx.getOutputRole = () => "control";
  const calls = { panels: 0, overlay: 0, list: 0, buttons: 0, align: 0 };
  ctx.syncRuntimePanelsFromState = () => { calls.panels += 1; };
  ctx.renderRoomOverlay = () => { calls.overlay += 1; };
  ctx.renderRunningAnimationsList = () => { calls.list += 1; };
  ctx.refreshGlobalButtons = () => { calls.buttons += 1; };
  ctx.syncAlignModePanel = () => { calls.align += 1; };
  core.init(ctx);

  const makeSnap = (configRevision, alignMode = false) => ({
    configRevision,
    alignMode,
    selectedBoard: "nemesis-lockdown-b",
    selectedLayout: "nemesis-lockdown-b",
    outsideFxByBoard: { "nemesis-lockdown-b": { enabled: true } },
    runtime: {
      selectedBoard: "nemesis-lockdown-b",
      boardId: "nemesis-lockdown-b",
      alignMode,
      runningAnimations: [],
    },
  });

  // Initial snapshot runs full panel & overlay sync.
  core.applyLiveRuntimeSnapshot(makeSnap(1, false), { version: 1, mutationType: "context-update" });
  assert.equal(calls.panels, 1);
  assert.equal(calls.overlay, 1);
  assert.equal(calls.list, 1);
  assert.equal(calls.buttons, 1);

  // Burst of steady-state camera-animation updates must NOT rebuild panels/overlay (prevents canvas clearRect flash).
  for (let v = 2; v <= 6; v += 1) {
    core.applyLiveRuntimeSnapshot(makeSnap(1, false), { version: v, mutationType: "camera-animation" });
  }
  assert.equal(calls.panels, 1, "camera-animation burst must not re-run syncRuntimePanelsFromState / switchBoard");
  assert.equal(calls.overlay, 1, "camera-animation burst must not rebuild 76 SVG room polygons");
  assert.equal(calls.list, 6, "running animations list still updates on every snapshot");
  assert.equal(calls.buttons, 6, "global buttons still refresh on every snapshot");

  // Align-mode toggle or configRevision bump still runs full panel & overlay sync.
  core.applyLiveRuntimeSnapshot(makeSnap(1, true), { version: 7, mutationType: "context-update" });
  assert.equal(calls.panels, 2);
  assert.equal(calls.overlay, 2);
  core.applyLiveRuntimeSnapshot(makeSnap(2, true), { version: 8, mutationType: "outside-update" });
  assert.equal(calls.panels, 3);
  assert.equal(calls.overlay, 3);
});

test("ensureOutsideMp4Playback does not rewind looping outside MP4 when instanceId changes", () => {
  const mp4Src = readFileSync(new URL("../src/app/runtime/render/runtime-outside-mp4.js", import.meta.url), "utf8");
  const sandbox = {
    window: { location: { href: "http://127.0.0.1:4173/", origin: "http://127.0.0.1:4173" } },
    performance: { now: () => 5000 },
    URL,
    console: { warn() {}, log() {} },
    Map,
    Number,
    Math,
    String,
    Array,
    Boolean,
  };
  vm.createContext(sandbox);
  vm.runInContext(mp4Src, sandbox);
  const mod = sandbox.window.TT_BEAMER_RUNTIME_OUTSIDE_MP4;
  mod.init({ state: { boardId: "nemesis-lockdown-b" } });

  const video = {
    src: "http://127.0.0.1:4173/resources/animations/sandstorm.mp4",
    duration: 15,
    currentTime: 7.4,
    paused: false,
    ended: false,
    loop: true,
    muted: true,
    playsInline: true,
    defaultPlaybackRate: 1,
    playbackRate: 1,
    addEventListener() {},
    play: () => Promise.resolve(),
    pause() {},
  };

  // First call establishes playback state at currentTime ~0.05 (lifecycle start); advance to 7.4s.
  mod.ensureOutsideMp4Playback(video, {
    boardId: "nemesis-lockdown-b",
    lifecycleKey: "nemesis-lockdown-b|outside-sandstorm|mp4|/resources/animations/sandstorm.mp4|standard|forward",
    assetRef: "/resources/animations/sandstorm.mp4",
    playbackMode: "loop",
    instanceId: "outside-mirror:nemesis-lockdown-b:outside-sandstorm",
  });
  video.currentTime = 7.4;

  // Switching to server default instanceId in loop mode MUST keep currentTime at 7.4s!
  mod.ensureOutsideMp4Playback(video, {
    boardId: "nemesis-lockdown-b",
    lifecycleKey: "nemesis-lockdown-b|outside-sandstorm|mp4|/resources/animations/sandstorm.mp4|standard|forward",
    assetRef: "/resources/animations/sandstorm.mp4",
    playbackMode: "loop",
    instanceId: "default-nemesis-lockdown-b-outside-sandstorm-1234",
  });
  assert.equal(video.currentTime, 7.4, "looping outside MP4 must not rewind to 0 on instanceId reconciliation");
});

test("runtime-board-switch avoids redundant clearRect/src reload on same-board refresh and Win32 SSR forces 1x DPR", () => {
  const switchSrc = readFileSync(new URL("../src/app/runtime/core/runtime-board-switch.js", import.meta.url), "utf8");
  assert.match(switchSrc, /if \(isActualSwitch \|\| stripReloadQuery\(ctx\.boardImage\.getAttribute\("src"\)\) !== stripReloadQuery\(board\.src\)\)/);
  assert.match(switchSrc, /if \(isActualSwitch\) \{\s*ctx\.canvasCtx\.clearRect\(0, 0, ctx\.canvas\.width, ctx\.canvas\.height\);/);

  const hostSrc = readFileSync(new URL("../src/server/ssr-render-host.mjs", import.meta.url), "utf8");
  assert.match(hostSrc, /"--auto-accept-this-tab-capture",\s*"--force-device-scale-factor=1"/);
});

test("live-hello resets lastAppliedVersion after server restart so open tabs never freeze on stale versions", () => {
  const { core, sockets } = loadLiveSyncCore();
  const { ctx } = makeLiveSyncCtx();
  const { state, liveSync } = ctx;
  ctx.getOutputRole = () => "control";
  ctx.resolveLiveWebSocketUrl = () => "ws://127.0.0.1:4173/api/live/ws?role=control";
  ctx.syncAlignModeDirtyDashboardState = () => {};

  core.init(ctx);
  core.connectLiveSyncSocket();
  const ws = sockets[0];
  assert.ok(ws);

  const makeSnap = (animIds) => ({
    configRevision: 2,
    alignMode: false,
    selectedBoard: "nemesis-lockdown-b",
    selectedLayout: "nemesis-lockdown-b",
    runtime: {
      selectedBoard: "nemesis-lockdown-b",
      boardId: "nemesis-lockdown-b",
      alignMode: false,
      runningAnimations: animIds.map(id => ({ id, boardId: "nemesis-lockdown-b", scope: "room", roomId: "room-5", type: "fire" })),
    },
  });

  // Previous server session reached version 836.
  ws.emit("message", {
    data: JSON.stringify({
      type: "live-hello",
      clientId: "c1",
      serverBootId: "boot-old",
      session: { version: 836, snapshot: makeSnap(["old-fire"]) },
    }),
  });
  assert.equal(liveSync.lastAppliedVersion, 836);
  assert.deepEqual(Array.from(state.runningAnimations, a => a.id), ["old-fire"]);

  // Server restarts with a fresh bootId and version=2: client MUST reset and apply immediately.
  ws.emit("message", {
    data: JSON.stringify({
      type: "live-hello",
      clientId: "c2",
      serverBootId: "boot-new",
      session: { version: 2, snapshot: makeSnap(["fresh-kaputt"]) },
    }),
  });
  assert.equal(liveSync.lastAppliedVersion, 2);
  assert.deepEqual(Array.from(state.runningAnimations, a => a.id), ["fresh-kaputt"]);

  // Subsequent camera-animation update v=3 applies cleanly (not dropped as stale <= 836).
  ws.emit("message", {
    data: JSON.stringify({
      type: "live-session-update",
      mutationType: "camera-animation",
      version: 3,
      session: { version: 3, snapshot: makeSnap(["fresh-kaputt", "fresh-fire"]) },
    }),
  });
  assert.equal(liveSync.lastAppliedVersion, 3);
  assert.deepEqual(Array.from(state.runningAnimations, a => a.id), ["fresh-kaputt", "fresh-fire"]);
});

test("server.mjs sends activeTriggerTargets on lease, serverBootId on live-hello, and retry header on rejected model stop", () => {
  const serverSrc = readFileSync(new URL("../server.mjs", import.meta.url), "utf8");
  assert.match(serverSrc, /const SERVER_BOOT_ID = randomUUID\(\);/);
  assert.match(serverSrc, /serverBootId: SERVER_BOOT_ID,/);
  assert.match(serverSrc, /activeEventTargets, activeTriggerTargets, startedAnimations/);
  assert.match(serverSrc, /else if \(!native && action === "stop"\) \{\s*const owner = cameraAnimationOwner\(scope, animationId, roomId\);[\s\S]*?if \(stillRunning\) res\.setHeader\("X-Camera-Reading-Expired", "1"\);/);
});

test("ssr-stream-publisher keeps VP9 getDisplayMedia in realtime video mode for detail while preserving maintain-resolution", () => {
  const vp9Detail = buildInPagePublisherScript({
    encoderConfig: { codecPreference: "vp9", contentHint: "detail" },
  });
  assert.match(vp9Detail, /videoTrack\.contentHint = "motion";/, "VP9 detail on getDisplayMedia must use motion to exit libvpx kScreensharing frame-dropper");
  assert.match(vp9Detail, /const desiredPref = "maintain-resolution";/, "VP9 detail must keep maintain-resolution");

  const h264Detail = buildInPagePublisherScript({
    encoderConfig: { codecPreference: "h264", contentHint: "detail" },
  });
  assert.match(h264Detail, /videoTrack\.contentHint = "detail";/);
  assert.match(h264Detail, /const desiredPref = "maintain-resolution";/);

  const vp9Text = buildInPagePublisherScript({
    encoderConfig: { codecPreference: "vp9", contentHint: "text" },
  });
  assert.match(vp9Text, /videoTrack\.contentHint = "text";/);
  assert.match(vp9Text, /const desiredPref = "maintain-resolution";/);

  const vp9Motion = buildInPagePublisherScript({
    encoderConfig: { codecPreference: "vp9", contentHint: "motion" },
  });
  assert.match(vp9Motion, /videoTrack\.contentHint = "motion";/);
  assert.match(vp9Motion, /const desiredPref = "maintain-framerate";/);

  const vp9Default = buildInPagePublisherScript({
    encoderConfig: { codecPreference: "vp9", contentHint: "default" },
  });
  assert.match(vp9Default, /videoTrack\.contentHint = "";/);
  assert.match(vp9Default, /const desiredPref = "balanced";/);
});

test("runtime-gif-playback warms 128px anti-aliased compact frames from baked bitmaps and prefers them when compact=true", () => {
  const gifSrc = readFileSync(new URL("../src/app/runtime/render/runtime-gif-playback.js", import.meta.url), "utf8");
  const createdCanvases = [];
  const idleQueue = [];
  const windowObj = {
    requestIdleCallback(fn) { idleQueue.push(fn); },
  };
  const sandbox = {
    window: windowObj,
    document: {
      createElement(tag) {
        assert.equal(tag, "canvas");
        const drawCalls = [];
        const ctx2d = {
          imageSmoothingEnabled: false,
          imageSmoothingQuality: "low",
          drawImage(...args) { drawCalls.push(args); },
        };
        const canvas = { width: 0, height: 0, drawCalls, ctx2d, getContext: () => ctx2d };
        createdCanvases.push(canvas);
        return canvas;
      },
    },
    setTimeout: (fn) => { idleQueue.push(fn); return 1; },
    clearTimeout: () => {},
    setInterval: undefined,
    Map,
    Math,
    Number,
    String,
    Object,
    Array,
    Date,
    Error,
    Promise,
    performance: { now: () => 1000 },
  };
  vm.createContext(sandbox);
  vm.runInContext(gifSrc, sandbox);
  const mod = sandbox.window.TT_BEAMER_RUNTIME_GIF_PLAYBACK;
  mod.init({
    ROOM_GIF_ANIMATION_ASSETS: { fire: "/resources/animations/fire.gif" },
    clampGifPlaybackSpeed: (v) => v,
    clampRoomOpacity: (v) => v,
  });

  const path = "/resources/animations/fire.gif";
  const entry = mod.getGifPlaybackCacheEntry(path);
  const bitmaps = Array.from({ length: 6 }, (_, idx) => ({ id: idx, width: 498, height: 498 }));
  entry.status = "ready";
  entry.frameWidth = 498;
  entry.frameHeight = 498;
  entry.totalDurationMs = 240;
  entry.frames = bitmaps.map((bitmap) => ({ bitmap, durationMs: 40 }));

  // Before warming, compact=true falls back safely to bitmap.
  assert.strictEqual(mod.getGifPlaybackFrame(path, 0, "loop", "forward", "", true), bitmaps[0]);

  mod.warmCompactGifFrames(path);
  let guard = 0;
  while (idleQueue.length && guard++ < 10) {
    idleQueue.shift()();
  }
  assert.equal(createdCanvases.length, 6, "all 6 frames must be warmed across idle chunks");
  assert.equal(createdCanvases[0].width, 128);
  assert.equal(createdCanvases[0].height, 128);
  assert.equal(createdCanvases[0].ctx2d.imageSmoothingEnabled, true);
  assert.equal(createdCanvases[0].ctx2d.imageSmoothingQuality, "high");
  assert.strictEqual(createdCanvases[0].drawCalls[0][0], bitmaps[0]);

  // compact=true MUST return the 128x128 smooth canvas; compact=false MUST still return the full bitmap.
  assert.strictEqual(mod.getGifPlaybackFrame(path, 0, "loop", "forward", "", true), createdCanvases[0]);
  assert.strictEqual(mod.getGifPlaybackFrame(path, 0.08, "loop", "forward", "", true), createdCanvases[2]);
  assert.strictEqual(mod.getGifPlaybackFrame(path, 0, "loop", "forward", "", false), bitmaps[0]);

  // Cache invalidation MUST drop stale compact frames.
  assert.equal(mod.invalidateGifCacheForPath(path), true);
  assert.equal(entry.compactFrames, null);
  assert.equal(entry._compactWarming, false);
});

test("drawShipFire plays multi-room breakup fire GIFs at smooth native frame rate with compactFrame and fade-in", (t) => {
  let raw;
  try {
    raw = readFileSync(new URL("../extensions/nemesis/boards/nemesis-lockdown-b.json", import.meta.url), "utf8");
  } catch {
    t.skip("Requires optional Nemesis add-on in extensions/nemesis");
    return;
  }
  const visualsSrc = readFileSync(new URL("../src/app/runtime/render/runtime-effect-visuals.js", import.meta.url), "utf8");
  const seqSrc = readFileSync(new URL("../src/app/lib/domain/effect-sequence.js", import.meta.url), "utf8");
  const board = JSON.parse(raw).board;

  class StubPath2D { moveTo() {} lineTo() {} closePath() {} quadraticCurveTo() {} arc() {} }
  const drawEvents = [];
  const makeCtx = () => {
    const alphaStack = [];
    const c = {
      canvas: { width: 1920, height: 1080 },
      globalAlpha: 1,
      globalCompositeOperation: "source-over",
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      save() { alphaStack.push(c.globalAlpha); },
      restore() { if (alphaStack.length) c.globalAlpha = alphaStack.pop(); },
      translate() {},
      rotate() {},
      scale() {},
      clip() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      closePath() {},
      quadraticCurveTo() {},
      arc() {},
      fill() {},
      stroke() {},
      fillRect() {},
      drawImage(img) {
        if (img && img.tag === "fire-frame") drawEvents.push({ alpha: c.globalAlpha, age: img.age });
      },
      createRadialGradient() { return { addColorStop() {} }; },
    };
    return c;
  };
  const windowObj = {};
  const sandbox = {
    window: windowObj,
    Path2D: StubPath2D,
    Float32Array,
    performance: { now: () => 5000 },
    document: { createElement: () => ({ width: 0, height: 0, getContext: () => makeCtx() }) },
    Math, Number, Array, Object, Map, Set, WeakMap, Infinity,
  };
  vm.createContext(sandbox);
  vm.runInContext(seqSrc.replace(/\bexport\s+/g, ""), sandbox);
  vm.runInContext(visualsSrc, sandbox);

  const rooms = board.roomCatalog;
  const breakupDef = board.insideFx.animations.find((a) => a.id === "facility-self-destruct");
  const testSeqConfig = {
    ...breakupDef.sequence,
    explosionRoomIds: [rooms[0].id],
    aftermathRoomIds: [rooms[0].id],
    fireSpreadMs: 0,
  };
  const seq = sandbox.window.TT_BEAMER_EFFECT_SEQUENCE.makeEffectSequence(testSeqConfig, "ship-breakup", () => 0.42);
  const fakeC = makeCtx();
  const gifRequests = [];
  const visuals = sandbox.window.TT_BEAMER_RUNTIME_EFFECT_VISUALS;
  visuals.init({
    canvas: { width: 1920, height: 1080 },
    canvasCtx: fakeC,
    state: { alignMode: false, boardId: "nemesis-lockdown-b" },
    getBoard: () => ({ id: "nemesis-lockdown-b", rooms }),
    getRuntimeVisualCaps: () => ({ nonCriticalDensityScale: 1 }),
    getRoomRenderMetrics: (room) => {
      const poly = (room.polygon ?? [[0.1, 0.1], [0.2, 0.1], [0.2, 0.2]]).map(([x, y]) => [x * 1920, y * 1080]);
      return { polygon: poly, centerX: poly[0][0], centerY: poly[0][1], minX: 0, minY: 0, width: 100, height: 100 };
    },
    clipToInsideShip: () => true,
    clipToPolygon: () => true,
    appendPolygonPath: () => {},
    resolveRoomGifRenderConfig: (type, age, _intensity, opts) => {
      if (type === "fire") gifRequests.push({ age, compactFrame: opts.compactFrame });
      return { frame: { tag: "fire-frame", age } };
    },
    warmCompactGifFrames: () => {},
  });

  const fullMetrics = { centerX: 960, centerY: 540, minX: 0, minY: 0, width: 1920, height: 1080, radius: 540 };
  const drawOpts = { shipBoardId: "nemesis-lockdown-b", effectSequence: seq, opacity: 1, abortFade: 1 };
  const firstFireAt = sandbox.window.TT_BEAMER_EFFECT_SEQUENCE.shipFireStart(seq, rooms[0].id, seq.detonations[0].time);
  const frameA = firstFireAt + 0.100;
  const frameB = firstFireAt + 0.133;

  gifRequests.length = 0;
  drawEvents.length = 0;
  visuals.drawEffectVisual("ship-breakup", frameA, 1, null, fullMetrics, drawOpts);
  const reqsA = gifRequests.slice();
  const drawsA = drawEvents.slice();

  gifRequests.length = 0;
  drawEvents.length = 0;
  visuals.drawEffectVisual("ship-breakup", frameB, 1, null, fullMetrics, drawOpts);
  const reqsB = gifRequests.slice();
  const drawsB = drawEvents.slice();

  assert.ok(reqsA.length > 0, "expected active room fires in frameA");
  assert.ok(reqsA.every((r) => r.compactFrame === true), "drawShipFire must request compactFrame: true");
  assert.ok(
    Math.abs((reqsB[0].age - reqsA[0].age) - 0.033) < 0.001,
    "consecutive 30fps frames must advance fire GIF elapsed time smoothly (no 15 Hz quantization)",
  );
  assert.ok(
    drawsA.some((d, i) => drawsB[i] && drawsB[i].alpha > d.alpha),
    "fire fade-in alpha must advance smoothly between frames",
  );
});

test("runtime-effect-dither pattern cache eliminates OffscreenCanvas churn across fading solid-color alphas", async () => {
  if (typeof globalThis.ImageData !== "function") {
    globalThis.ImageData = class ImageData {
      constructor(w, h) {
        this.width = w;
        this.height = h;
        this.data = new Uint8ClampedArray(w * h * 4);
      }
    };
  }
  const origOffscreen = globalThis.OffscreenCanvas;
  let createdTiles = 0;
  let putImageCalls = 0;
  globalThis.OffscreenCanvas = class FakeOffscreenCanvas {
    constructor(w, h) {
      this.width = w;
      this.height = h;
      createdTiles += 1;
    }
    getContext() {
      return {
        putImageData(img) {
          putImageCalls += 1;
          this._lastImg = img;
        },
      };
    }
  };
  try {
    const dither = await import("../src/app/runtime/render/runtime-effect-dither.js");
    let createPatternCalls = 0;
    const fakeCtx = {
      createPattern(tile, repetition) {
        createPatternCalls += 1;
        return { tile, repetition, tag: `pat-${createPatternCalls}` };
      },
    };
    const first = dither.getDitheredSolidColorPattern(fakeCtx, "#12a4d9");
    assert.ok(first, "expected pattern for hex");
    assert.equal(first.repetition, "repeat");
    assert.equal(first.tile.width, 16);
    assert.equal(first.tile.height, 16);
    assert.equal(createdTiles, 1);
    assert.equal(putImageCalls, 1);
    assert.equal(createPatternCalls, 1);

    // Simulating 100 fading alpha ticks across 12 rooms of the same hex MUST
    // hit the cached pattern with ZERO new tile allocations or putImageData calls.
    for (let i = 0; i < 100; i += 1) {
      const pat = dither.getDitheredSolidColorPattern(fakeCtx, "#12a4d9");
      assert.strictEqual(pat, first);
    }
    assert.equal(createdTiles, 1, "fading solid-color rooms must not allocate extra dither tiles");
    assert.equal(putImageCalls, 1, "fading solid-color rooms must not re-run putImageData");
    assert.equal(createPatternCalls, 1, "fading solid-color rooms must reuse cached CanvasPattern");

    // Different hex gets its own cached tile & pattern.
    const second = dither.getDitheredSolidColorPattern(fakeCtx, "#ff4020");
    assert.notStrictEqual(second, first);
    assert.equal(createdTiles, 2);
  } finally {
    if (origOffscreen === undefined) delete globalThis.OffscreenCanvas;
    else globalThis.OffscreenCanvas = origOffscreen;
  }
});

test("vp9MaxBitrateMbps and receiverJitterBufferMs config validation, defaults, and encoder/publisher wiring", async () => {
  const { mkdtempSync, rmSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const cfgMod = await import("../src/server/ssr-server-rendering-config.mjs");
  const hostMod = await import("../src/server/ssr-render-host.mjs");

  // Defaults (uncapped VP9 beyond streamBitrateMbps, lowest-latency 0 ms smoothing buffer)
  const d = cfgMod.SERVER_RENDERING_DEFAULTS();
  assert.equal(d.vp9MaxBitrateMbps, 0);
  assert.equal(d.receiverJitterBufferMs, 0);

  // Validation
  assert.deepEqual(cfgMod.validateServerRenderingPatch({ vp9MaxBitrateMbps: 0 }), { valid: true });
  assert.deepEqual(cfgMod.validateServerRenderingPatch({ vp9MaxBitrateMbps: 8 }), { valid: true });
  assert.deepEqual(cfgMod.validateServerRenderingPatch({ vp9MaxBitrateMbps: 1 }), { valid: false, reason: "vp9MaxBitrateMbps-out-of-range" });
  assert.deepEqual(cfgMod.validateServerRenderingPatch({ vp9MaxBitrateMbps: 8.5 }), { valid: false, reason: "vp9MaxBitrateMbps-not-integer" });
  assert.deepEqual(cfgMod.validateServerRenderingPatch({ vp9MaxBitrateMbps: "8" }), { valid: false, reason: "vp9MaxBitrateMbps-wrong-type" });

  assert.deepEqual(cfgMod.validateServerRenderingPatch({ receiverJitterBufferMs: 0 }), { valid: true });
  assert.deepEqual(cfgMod.validateServerRenderingPatch({ receiverJitterBufferMs: 60 }), { valid: true });
  assert.deepEqual(cfgMod.validateServerRenderingPatch({ receiverJitterBufferMs: 250 }), { valid: true });
  assert.deepEqual(cfgMod.validateServerRenderingPatch({ receiverJitterBufferMs: -1 }), { valid: false, reason: "receiverJitterBufferMs-out-of-range" });
  assert.deepEqual(cfgMod.validateServerRenderingPatch({ receiverJitterBufferMs: 300 }), { valid: false, reason: "receiverJitterBufferMs-out-of-range" });
  assert.deepEqual(cfgMod.validateServerRenderingPatch({ receiverJitterBufferMs: 60.5 }), { valid: false, reason: "receiverJitterBufferMs-not-integer" });

  // Publisher capping: VP9 caps 16M -> 8M; VP9 uncapped (0) keeps 16M; H264 ignores VP9 cap.
  const vp9Capped = buildInPagePublisherScript({
    encoderConfig: { codecPreference: "vp9", bitrate: 16_000_000, vp9MaxBitrateMbps: 8 },
  });
  assert.match(vp9Capped, /maxBitrate:\s*8000000/);
  assert.match(vp9Capped, /videoGoogleStartBitrate:\s*8000/);

  const vp9Uncapped = buildInPagePublisherScript({
    encoderConfig: { codecPreference: "vp9", bitrate: 16_000_000, vp9MaxBitrateMbps: 0 },
  });
  assert.match(vp9Uncapped, /maxBitrate:\s*16000000/);

  const h264Unaffected = buildInPagePublisherScript({
    encoderConfig: { codecPreference: "h264", bitrate: 16_000_000, vp9MaxBitrateMbps: 8 },
  });
  assert.match(h264Unaffected, /maxBitrate:\s*16000000/);

  // resolveEncoderConfig defaults to uncapped VP9 (16M) + 0ms jitter buffer,
  // and applies explicit vp9MaxBitrateMbps / receiverJitterBufferMs when set.
  const tmp = mkdtempSync(path.join(tmpdir(), "ttb-vp9cap-"));
  try {
    mkdirSync(path.join(tmp, "config"), { recursive: true });
    writeFileSync(path.join(tmp, "config", "active-board.json"), JSON.stringify({ boardId: "nemesis-lockdown-b" }));
    writeFileSync(path.join(tmp, "config", "global-defaults.json"), JSON.stringify({
      serverRendering: { encoder: "x264-software", streamBitrateMbps: 16, streamFpsCap: 60, codecMode: "vp9" },
    }));
    const silent = { info() {}, warn() {}, error() {} };
    const resolved = await hostMod.resolveEncoderConfig({ rootDir: tmp, logger: silent });
    assert.equal(resolved.codecPreference, "vp9");
    assert.equal(resolved.streamBitrateMbps, 16);
    assert.equal(resolved.vp9MaxBitrateMbps, 0);
    assert.equal(resolved.effectiveBitrateMbps, 16);
    assert.equal(resolved.bitrate, 16_000_000);
    assert.equal(resolved.receiverJitterBufferMs, 0);

    // With explicit vp9MaxBitrateMbps: 8 + receiverJitterBufferMs: 100
    writeFileSync(path.join(tmp, "config", "global-defaults.json"), JSON.stringify({
      serverRendering: { encoder: "x264-software", streamBitrateMbps: 16, vp9MaxBitrateMbps: 8, receiverJitterBufferMs: 100, codecMode: "vp9" },
    }));
    const capped = await hostMod.resolveEncoderConfig({ rootDir: tmp, logger: silent });
    assert.equal(capped.effectiveBitrateMbps, 8);
    assert.equal(capped.bitrate, 8_000_000);
    assert.equal(capped.receiverJitterBufferMs, 100);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("receiver-webrtc-client applies default and live heartbeat jitterBufferTarget / playoutDelayHint", () => {
  const clientSrc = readFileSync(new URL("../src/app/runtime/output-receiver/receiver-webrtc-client.js", import.meta.url), "utf8");
  assert.match(clientSrc, /let targetJitterBufferMs = 0;/);
  assert.match(clientSrc, /rtpReceiver\.jitterBufferTarget = clampedMs > 0 \? clampedMs : null;/);
  assert.match(clientSrc, /rtpReceiver\.playoutDelayHint = clampedMs > 0 \? clampedMs \/ 1000 : null;/);
  assert.match(clientSrc, /applyJitterBufferTarget\(m\.serverInfo\.receiverJitterBufferMs\)/);
  assert.match(clientSrc, /applyJitterBufferTarget\(targetJitterBufferMs,\s*\{\s*force:\s*true\s*\}\)/);
});

test("server-rendering-panel reflects and emits vp9MaxBitrateMbps and receiverJitterBufferMs", () => {
  const panelSrc = readFileSync(new URL("../src/app/lib/ui/settings/server-rendering-panel.js", import.meta.url), "utf8");
  const listeners = new Map();
  const makeSelect = (opts) => ({
    value: String(opts[0]),
    options: opts.map((v) => ({ value: String(v) })),
    addEventListener(ev, fn) { listeners.set(this, { ...(listeners.get(this) || {}), [ev]: fn }); },
  });
  const ssrEncoderSelect = makeSelect(["auto", "nvenc"]);
  const ssrVp9BitrateCapSelect = makeSelect([6, 8, 10, 12, 0]);
  const ssrJitterBufferSelect = makeSelect([0, 30, 60, 100, 150]);
  const emitted = [];
  const sandbox = { window: {}, console, Promise, Math, Number, String, Array, Object };
  vm.createContext(sandbox);
  vm.runInContext(panelSrc, sandbox);
  let onSnapCb = null;
  sandbox.window.TT_BEAMER_SETTINGS_SERVER_RENDERING_PANEL.initServerRenderingPanel({
    refs: {
      ssrEncoderSelect,
      ssrVp9BitrateCapSelect,
      ssrJitterBufferSelect,
      ssrServerRenderingStatus: { textContent: "" },
    },
    emitLiveMutation: (type, payload) => emitted.push({ type, payload }),
    fetchGlobalDefaults: () => Promise.resolve({ serverRendering: { encoder: "auto", vp9MaxBitrateMbps: 10, receiverJitterBufferMs: 100 } }),
    onSnapshot: (cb) => { onSnapCb = cb; },
  });
  onSnapCb({ serverRendering: { encoder: "auto", vp9MaxBitrateMbps: 10, receiverJitterBufferMs: 100 } });
  assert.equal(ssrVp9BitrateCapSelect.value, "10");
  assert.equal(ssrJitterBufferSelect.value, "100");

  listeners.get(ssrVp9BitrateCapSelect).change({ target: { value: "6" } });
  listeners.get(ssrJitterBufferSelect).change({ target: { value: "150" } });
  assert.deepEqual(JSON.parse(JSON.stringify(emitted)), [
    { type: "serverRendering-update", payload: { vp9MaxBitrateMbps: 6 } },
    { type: "serverRendering-update", payload: { receiverJitterBufferMs: 150 } },
  ]);
});

test("runtime-draw-loop keeps projection-object canvas off-DOM on /ssr and composites into single output canvas", () => {
  const drawLoopSrc = readFileSync(new URL("../src/app/runtime/render/runtime-draw-loop.js", import.meta.url), "utf8");
  // Must keep objectCanvas off-DOM on OUTPUT_ROLE_FINAL (/ssr) so Windows Chrome never
  // promotes/demotes a second 1080p overlay <canvas> layer (root cause of 250-300 ms
  // TabCapture stalls on suppressOthers start/stop and elevator animation toggles).
  assert.match(drawLoopSrc, /if \(!objectCanvas\) \{\s*objectCanvas = document\.createElement\("canvas"\);\s*if \(!output\) \{/);
  assert.match(drawLoopSrc, /const outputOverlayCanvas = \(ctx\.getOutputRole\(\) === ctx\.OUTPUT_ROLE_FINAL && paintedObjects && objectCanvas\)/);
  assert.match(drawLoopSrc, /ctx\.postDrawMeshWarp\?\.\(canvas, c, outputOverlayCanvas\);/);

  const orchSrc = readFileSync(new URL("../src/app/runtime/runtime-orchestration.js", import.meta.url), "utf8");
  assert.match(orchSrc, /postDrawMeshWarp:\s*\(canvas, canvasCtx, overlayCanvas = null\)\s*=>\s*projectionPostDrawMeshWarp\(canvas, canvasCtx, overlayCanvas\)/);
});

test("WebGL mesh-warp renderer stencil-clips board mesh and composites off-DOM overlayCanvas into single #fx-gl-canvas", () => {
  const glSrc = readFileSync(new URL("../src/app/runtime/viewport/runtime-projection-gl-renderer.js", import.meta.url), "utf8");
  const calls = [];
  let ctxRequestedOpts = null;
  const fakeGl = {
    VERTEX_SHADER: 1,
    FRAGMENT_SHADER: 2,
    COMPILE_STATUS: 3,
    LINK_STATUS: 4,
    TEXTURE_2D: 5,
    TEXTURE0: 6,
    LINEAR: 7,
    CLAMP_TO_EDGE: 8,
    TEXTURE_MIN_FILTER: 9,
    TEXTURE_MAG_FILTER: 10,
    TEXTURE_WRAP_S: 11,
    TEXTURE_WRAP_T: 12,
    RGBA: 13,
    UNSIGNED_BYTE: 14,
    ARRAY_BUFFER: 15,
    STATIC_DRAW: 16,
    DYNAMIC_DRAW: 17,
    FLOAT: 18,
    TRIANGLES: 19,
    COLOR_BUFFER_BIT: 0x4000,
    STENCIL_BUFFER_BIT: 0x0400,
    STENCIL_TEST: 20,
    ALWAYS: 21,
    EQUAL: 22,
    KEEP: 23,
    REPLACE: 24,
    BLEND: 25,
    ONE: 26,
    ONE_MINUS_SRC_ALPHA: 27,
    UNPACK_FLIP_Y_WEBGL: 28,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: 29,
    getContextAttributes: () => ({ stencil: true, antialias: true }),
    createShader: () => ({}),
    shaderSource() {},
    compileShader() {},
    getShaderParameter: () => true,
    createProgram: () => ({}),
    attachShader() {},
    linkProgram() {},
    getProgramParameter: () => true,
    useProgram() {},
    getAttribLocation: (_p, name) => (name === "aPos" ? 0 : 1),
    getUniformLocation: (_p, name) => name,
    createTexture: () => ({ id: calls.length + 1 }),
    bindTexture(_t, tex) { calls.push(["bindTexture", tex]); },
    texParameteri() {},
    texImage2D(_t, _l, _if, _w, _h, _b, _f, _ty, src) { calls.push(["texImage2D", src]); },
    texSubImage2D(_t, _l, _x, _y, _f, _ty, src) { calls.push(["texSubImage2D", src]); },
    createBuffer: () => ({ id: calls.length + 1 }),
    bindBuffer() {},
    bufferData() {},
    viewport() {},
    pixelStorei(p, v) { calls.push(["pixelStorei", p, v]); },
    enableVertexAttribArray() {},
    vertexAttribPointer() {},
    activeTexture() {},
    uniform1i() {},
    uniform2f(loc, x, y) { calls.push(["uniform2f", loc, x, y]); },
    clearColor() {},
    clearStencil(s) { calls.push(["clearStencil", s]); },
    stencilMask(m) { calls.push(["stencilMask", m]); },
    clear(bits) { calls.push(["clear", bits]); },
    enable(cap) { calls.push(["enable", cap]); },
    disable(cap) { calls.push(["disable", cap]); },
    stencilFunc(fn, ref) { calls.push(["stencilFunc", fn, ref]); },
    stencilOp() {},
    colorMask(r, g, b, a) { calls.push(["colorMask", r, g, b, a]); },
    blendFuncSeparate(a, b, c, d) { calls.push(["blendFuncSeparate", a, b, c, d]); },
    drawArrays(mode, first, count) { calls.push(["drawArrays", mode, first, count]); },
  };
  const glCanvas = {
    width: 0,
    height: 0,
    style: { clipPath: "polygon(0% 0%, 100% 0%, 100% 100%)" },
    getBoundingClientRect: () => ({ width: 1920, height: 1080 }),
    getContext(_type, opts) { ctxRequestedOpts = opts; return fakeGl; },
    addEventListener() {},
  };
  const sandbox = {
    window: { devicePixelRatio: 1 },
    document: { getElementById: (id) => (id === "fx-gl-canvas" ? glCanvas : null), createElement: () => glCanvas },
    Float32Array,
    Float64Array,
    Uint8Array,
    Math,
    Number,
    Boolean,
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(glSrc, sandbox);

  const renderer = sandbox.window.TT_BEAMER_RUNTIME_PROJECTION_GL_RENDERER;
  renderer.init({
    outputRole: "final-output",
    OUTPUT_ROLE_FINAL: "final-output",
    grid: { srcXs: [0, 1], srcYs: [0, 1] },
    getPoint: (r, c) => ({ x: c ? 0.9 : 0.1, y: r ? 0.9 : 0.1 }),
  });

  const srcCanvas = { width: 1920, height: 1080 };
  const srcCtx = { save() {}, setTransform() {}, clearRect() {}, restore() {} };
  const overlayCanvas = { width: 1920, height: 1080, tag: "off-dom-overlay" };

  // Frame 1: WITHOUT overlay (e.g. during facility-self-destruct) -> stencil mask + board mesh only (2 drawArrays).
  calls.length = 0;
  assert.equal(renderer.postDrawMeshWarpGL(srcCanvas, srcCtx, null), true);
  assert.equal(ctxRequestedOpts.stencil, true, "WebGL context must request stencil buffer");
  assert.equal(renderer.hasStencilClip(), true);
  const drawsNoOverlay = calls.filter((c) => c[0] === "drawArrays");
  assert.equal(drawsNoOverlay.length, 2, "expected stencil-mask pass + dilated mesh pass with zero overlay draw");
  assert.ok(calls.some((c) => c[0] === "enable" && c[1] === fakeGl.STENCIL_TEST));
  assert.ok(!calls.some((c) => c[0] === "enable" && c[1] === fakeGl.BLEND), "blend must stay off when no overlay is active");

  // Frame 2: WITH off-DOM overlayCanvas -> stencil-clipped board mesh + premultiplied blended overlay quad (3 drawArrays).
  calls.length = 0;
  assert.equal(renderer.postDrawMeshWarpGL(srcCanvas, srcCtx, overlayCanvas), true);
  const drawsWithOverlay = calls.filter((c) => c[0] === "drawArrays");
  assert.equal(drawsWithOverlay.length, 3, "expected stencil pass + board mesh pass + full-screen overlay quad");
  assert.equal(drawsWithOverlay[2][3], 6, "overlay quad must draw 6 vertices (2 triangles)");
  assert.ok(calls.some((c) => c[0] === "enable" && c[1] === fakeGl.BLEND));
  assert.ok(calls.some((c) => c[0] === "blendFuncSeparate" && c[1] === fakeGl.ONE && c[2] === fakeGl.ONE_MINUS_SRC_ALPHA));
  assert.ok(calls.some((c) => c[0] === "disable" && c[1] === fakeGl.BLEND), "blend must be disabled cleanly after overlay pass");
  assert.ok(
    calls.some((c) => c[0] === "pixelStorei" && c[1] === fakeGl.UNPACK_PREMULTIPLY_ALPHA_WEBGL && c[2] === true),
    "overlay upload must use premultiplied alpha",
  );
  const lastPremul = calls.filter((c) => c[0] === "pixelStorei" && c[1] === fakeGl.UNPACK_PREMULTIPLY_ALPHA_WEBGL).pop();
  assert.equal(lastPremul[2], false, "UNPACK_PREMULTIPLY_ALPHA_WEBGL must be reset to false after overlay pass");
});

test("runtime-projection-mapping clears CSS clipPath under GL stencil clip and composites overlay in no-warp/2D paths", () => {
  const mapSrc = readFileSync(new URL("../src/app/runtime/viewport/runtime-projection-mapping.js", import.meta.url), "utf8");
  const fbSrc = readFileSync(new URL("../src/app/runtime/viewport/runtime-projection-2d-fallback-renderer.js", import.meta.url), "utf8");
  assert.match(mapSrc, /if \(glRenderer\.hasStencilClip\?\.\(\)\) \{[\s\S]*glCanvasEl\.style\.clipPath = "";/);
  assert.match(mapSrc, /compositeOverlay2D\(canvas, canvasCtx, overlayCanvas\);/);
  assert.match(mapSrc, /postDrawMeshWarp2D\(canvas, canvasCtx, overlayCanvas\);/);
  assert.match(fbSrc, /function postDrawMeshWarp2D\(canvas, canvasCtx, overlayCanvas = null\)/);
  assert.match(fbSrc, /canvasCtx\.drawImage\(overlayCanvas, 0, 0, w, h\);/);
});
