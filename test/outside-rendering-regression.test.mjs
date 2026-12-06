import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import polygonClipping from "polygon-clipping";

function loadRuntime(sandbox, file) {
  const path = new URL(`../src/app/runtime/render/${file}.js`, import.meta.url);
  vm.runInNewContext(readFileSync(path, "utf8"), sandbox);
}

function createVideo() {
  return {
    paused: true,
    readyState: 4,
    videoWidth: 1280,
    videoHeight: 720,
    duration: 15,
    currentTime: 0,
    activeCallbacks: new Map(),
    nextCallbackId: 0,
    addEventListener() {},
    async play() { this.paused = false; },
    pause() { this.paused = true; },
    requestVideoFrameCallback(callback) {
      const id = ++this.nextCallbackId;
      this.activeCallbacks.set(id, callback);
      return id;
    },
    cancelVideoFrameCallback(id) {
      this.activeCallbacks.delete(id);
    },
    presentFrame(now) {
      const [id, callback] = this.activeCallbacks.entries().next().value;
      this.activeCallbacks.delete(id);
      callback(now, { mediaTime: this.currentTime, presentedFrames: id });
    },
  };
}

test("the union of all Outside areas and its Inside complement partition the canvas", () => {
  const rectangle = (x, y, w, h) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
  class Path2D {
    rings = [];
    moveTo(x, y) { this.rings.push([[x, y]]); }
    lineTo(x, y) { this.rings.at(-1).push([x, y]); }
    closePath() {}
  }
  const sandbox = { window: { polygonClipping }, Path2D };
  vm.runInNewContext(readFileSync(new URL("../src/app/runtime/state/runtime-room-geometry.js", import.meta.url), "utf8"), sandbox);
  loadRuntime(sandbox, "runtime-canvas-clip");
  const frame = rectangle(0, 0, 1, 1);
  const state = { boardId: "test", playAreasByBoard: { test: [
    { kind: "outside", polygon: frame, holes: [rectangle(.1, .1, .6, .6), rectangle(.4, .3, .55, .55)] },
    { kind: "outside", polygon: rectangle(.2, .2, .3, .3) },
    { kind: "outside", polygon: rectangle(.38, .35, .18, .3).reverse() },
  ] } };
  const canvas = { width: 100, height: 100 };
  const geometry = sandbox.window.TT_BEAMER_RUNTIME_ROOM_GEOMETRY;
  geometry.init({ state, canvas, polygonContract: { FULL_PLAY_AREA: frame },
    mapNormalizedPointToPixels: (x, y, width, height) => [x * width, y * height] });
  let visible;
  const canvasCtx = {
    clip(path, rule) {
      assert.equal(rule, "evenodd");
      visible = (x, y) => path.rings.reduce((count, ring) => {
        let inside = false;
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const [a, b] = ring[j], [c, d] = ring[i];
          if ((b > y) !== (d > y) && x < a + (y - b) * (c - a) / (d - b)) inside = !inside;
        }
        return count + Number(inside);
      }, 0) % 2 !== 0;
    },
  };
  const clip = sandbox.window.TT_BEAMER_RUNTIME_CANVAS_CLIP;
  clip.init({ state, canvas, canvasCtx, getPlayAreaPolygonsPixels: geometry.getPlayAreaPolygonsPixels });
  const samples = [[5, 5, true], [75, 50, false], [65, 50, false], [30, 25, true], [44, 42, true]];
  assert.ok(clip.clipToOutsideShip());
  for (const [x, y, outside] of samples) assert.equal(visible(x, y), outside);
  assert.ok(clip.clipToInsideShip());
  for (const [x, y, outside] of samples) assert.equal(visible(x, y), !outside);
  const unchanged = clip.getPlayAreaClipPolygons("test", "inside");
  assert.equal(clip.getPlayAreaClipPolygons("test", "inside"), unchanged, "geometry is reused between frames");

  state.playAreasByBoard.test = state.playAreasByBoard.test.slice(1);
  assert.ok(clip.clipToOutsideShip());
  assert.equal(visible(5, 5), false, "deleting Surroundings removes exterior coverage");
  assert.equal(visible(44, 42), true, "the remaining Outside areas still overlap");
  state.playAreasByBoard.test = [];
  assert.equal(clip.clipToOutsideShip(), false);
  assert.ok(clip.clipToInsideShip());
  assert.equal(visible(5, 5), true);
  assert.equal(visible(44, 42), true);
});

test("outside MP4 copies each new frame once and keeps the last frame during seeks", () => {
  const copies = [];
  const paints = [];
  const video = createVideo();
  let failCapture = false;
  const frameCanvas = { getContext: () => ({
    drawImage(source) {
      if (failCapture) throw new Error("frame unavailable");
      copies.push(source);
    },
  }) };
  let now = 1000;
  const definition = { id: "sandstorm", assetType: "mp4", assetRef: "/sandstorm.mp4", intensity: 0.9, speed: 1 };
  const outside = { enabled: true };
  const canvasCtx = { save() {}, restore() {}, drawImage: (...args) => paints.push(args) };
  const sandbox = {
    window: { TT_BEAMER_RUNTIME_ANIMATION_FADE: { computeFadeMultiplier: () => 1 } },
    document: { createElement: tag => tag === "video" ? video : frameCanvas },
    performance: { now: () => now },
  };
  loadRuntime(sandbox, "runtime-outside-mp4");
  loadRuntime(sandbox, "runtime-draw-loop");
  const { window } = sandbox;
  window.TT_BEAMER_RUNTIME_DRAW_LOOP_CLUSTER_PADS = { init() {} };
  const mp4 = window.TT_BEAMER_RUNTIME_OUTSIDE_MP4;
  const drawLoop = window.TT_BEAMER_RUNTIME_DRAW_LOOP;
  const dependencies = {
    state: { boardId: "lockdown", runningAnimations: [], animationSpeed: 1 },
    canvas: { width: 1920, height: 1080 },
    canvasCtx,
    getSelectedOutsideAnimationDefinition: () => definition,
    getMp4PerformanceControls: () => ({ tier: "balanced" }),
  };
  mp4.init(dependencies);
  drawLoop.init({
    ...dependencies,
    ...mp4,
    getOutsideFxProfile: () => outside,
    resolveOutsideTimeline: () => ({}),
    clipToOutsideShip: () => true,
    clampOutsideSpeed: x => x,
    clampOutsideIntensity: x => x,
  });

  mp4.prewarmBoardOutsideMp4Asset("lockdown");
  assert.equal(video.paused, true);
  drawLoop.drawOutsideFxLayer(now);
  assert.equal(video.paused, false);
  assert.equal(video.activeCallbacks.size, 1);
  assert.deepEqual(copies, [video]);
  assert.deepEqual(paints[0], [frameCanvas, 0, 0, 1920, 1080]);
  assert.equal(frameCanvas.width, 1280);
  assert.equal(frameCanvas.height, 720);

  video.presentFrame(now += 34);
  assert.equal(copies.length, 1);
  drawLoop.drawOutsideFxLayer(now);
  drawLoop.drawOutsideFxLayer(now += 16);
  assert.equal(copies.length, 2);
  assert.equal(paints.length, 3);

  video.seeking = true;
  video.presentFrame(now += 34);
  drawLoop.drawOutsideFxLayer(now);
  assert.equal(copies.length, 2);
  assert.equal(paints.length, 4);
  video.seeking = false;
  drawLoop.drawOutsideFxLayer(now += 16);
  assert.equal(copies.length, 3);

  video.presentFrame(now += 16);
  failCapture = true;
  drawLoop.drawOutsideFxLayer(now);
  assert.equal(copies.length, 3);
  assert.equal(paints.length, 6);
  failCapture = false;
  drawLoop.drawOutsideFxLayer(now += 16);
  assert.equal(copies.length, 4);

  for (let i = 0; i < 5; i++) {
    const staleCallback = video.activeCallbacks.values().next().value;
    outside.enabled = false;
    drawLoop.drawOutsideFxLayer(now += 16);
    assert.equal(video.paused, true);
    assert.equal(video.activeCallbacks.size, 0);

    outside.enabled = true;
    drawLoop.drawOutsideFxLayer(now += 16);
    assert.equal(video.paused, false);
    assert.equal(video.activeCallbacks.size, 1);
    staleCallback(now);
    assert.equal(video.activeCallbacks.size, 1);
  }

  Object.assign(dependencies.canvas, { width: 640, height: 360 });
  video.presentFrame(now += 34);
  drawLoop.drawOutsideFxLayer(now);
  assert.equal(frameCanvas.width, 640);
  assert.equal(frameCanvas.height, 360);
});

test("an outside MP4 stops independently of inside and room playback of the same asset", () => {
  const sandbox = { window: {}, document: { createElement: createVideo } };
  loadRuntime(sandbox, "runtime-outside-mp4");
  const mp4 = sandbox.window.TT_BEAMER_RUNTIME_OUTSIDE_MP4;
  mp4.init({ state: { boardId: "lockdown" } });
  const assetRef = "/sandstorm.mp4";
  const outside = mp4.getOutsideVideoElement(assetRef).video;
  const inside = mp4.getRoomVideoElement(assetRef, { scope: "inside" }).video;
  const room = mp4.getRoomVideoElement(assetRef).video;
  assert.equal(new Set([outside, inside, room]).size, 3);

  mp4.ensureOutsideMp4Playback(outside, { assetRef });
  mp4.ensureRoomMp4Playback(inside, { assetRef, scope: "inside", targetRate: 0.5 });
  mp4.ensureRoomMp4Playback(room, { assetRef, targetRate: 2 });
  mp4.clearOutsideMp4PlaybackState();

  assert.equal(outside.paused, true);
  assert.equal(inside.paused, false);
  assert.equal(room.paused, false);
  assert.equal(inside.playbackRate, 0.5);
  assert.equal(room.playbackRate, 2);
});

test("SSR draw cap bounds rendering on a 240 Hz browser and keeps native timing below the cap", () => {
  let nextFrame;
  const window = { TT_BEAMER_RUNTIME_DRAW_LOOP_CLUSTER_PADS: { init() {} } };
  loadRuntime({
    window,
    requestAnimationFrame: callback => { nextFrame = callback; },
    performance: { now: () => 0 },
  }, "runtime-draw-loop");
  const drawLoop = window.TT_BEAMER_RUNTIME_DRAW_LOOP;
  const state = {
    runningAnimations: [],
    runtimePerf: { frameIndex: 0 },
    mobilePerf: { lastFrameAt: null, frameDeltaSamples: [], pendingTriggerAt: null },
    roomDraft: {},
  };
  drawLoop.init({
    state,
    canvas: {},
    canvasCtx: { clearRect() {} },
    isHeavyInteractionActive: () => true,
    recordRuntimeFrameCost() {},
  });
  drawLoop.setFrameRateCap(60);
  drawLoop.startDrawLoop();
  for (let i = 0; i < 240; i++) nextFrame(i * 1000 / 240);
  assert.equal(state.runtimePerf.frameIndex, 60);
  for (let i = 0; i < 24; i++) nextFrame(1000 + i * 1000 / 24);
  assert.equal(state.runtimePerf.frameIndex, 84);
});
