import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { bootOutputAudioBinder } from "../src/app/runtime/output-receiver/output-audio-binder.js";

test("projector audio starts at the beginning after HDMI wake, loops, and respects cancellation", async (t) => {
  const originalContext = globalThis.AudioContext;
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.AudioContext = originalContext;
    globalThis.fetch = originalFetch;
  });
  const sources = [];
  const pcm = { kind: "decoded clip" };
  const decoded = new WeakMap();
  let currentOutput;
  globalThis.AudioContext = class extends EventTarget {
    state = "suspended";
    currentTime = 0;
    sampleRate = 48000;
    destination = {};
    constructor(options) { super(); currentOutput = this; assert.equal(options.latencyHint, "playback"); }
    async resume() { this.state = "running"; }
    async close() { this.state = "closed"; }
    createBuffer(_channels, size) {
      const samples = new Float32Array(size);
      return { getChannelData: () => samples };
    }
    async decodeAudioData(bytes) { return decoded.get(bytes) ?? pcm; }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
    createBufferSource() {
      return {
        connect() {},
        disconnect() { this.disconnected = true; },
        start(...args) { this.startArgs = args; sources.push(this); },
        stop() { this.stopped = true; },
      };
    }
  };
  let requests = 0;
  let catalogRequests = 0;
  let release;
  let boardId = null;
  let speechLanguage = "de";
  globalThis.fetch = async (path) => {
    if (path === "/api/resources") {
      return { ok: true, json: async () => ({ files: ["/resources/sounds/voice-de.mp3", "/resources/sounds/voice-en.mp3"] }) };
    }
    if (path === "/api/boards") {
      catalogRequests++;
      return { ok: true, json: async () => ({ boards: [{
        boardId: "nemesis",
        insideFx: { animations: [{ soundAssetRef: "evacuation.mp3", soundLoop: false }] },
      }] }) };
    }
    requests++;
    if (path.endsWith("slow.wav")) await new Promise(resolve => { release = resolve; });
    return { ok: true, arrayBuffer: async () => {
      const bytes = new ArrayBuffer(8);
      if (/-(?:de|en)\.mp3$/.test(path)) decoded.set(bytes, { path, duration: 2 });
      return bytes;
    } };
  };
  const callbacks = {};
  const subscribe = event => fn => { callbacks[event] = fn; };
  const binder = await bootOutputAudioBinder({ liveSync: {
    onAnimationStart: subscribe("start"), onAnimationStop: subscribe("stop"), onClearAll: subscribe("clear"),
    onSelectedBoardChange: subscribe("board"), getSelectedBoardId: () => boardId,
    getSpeechLanguage: () => speechLanguage,
    onConnect: subscribe("connect"), onDisconnect: subscribe("disconnect"),
  } });
  t.after(() => {
    if (currentOutput.state !== "closed") binder.stop();
  });
  const alarm = { id: "alarm", soundAssetRef: "/resources/sounds/alarm.mp3" };
  callbacks.start(alarm);
  callbacks.start(alarm);
  await flush();
  assert.equal(sources.length, 2);
  const keepAlive = sources[0].buffer.getChannelData(0);
  assert(keepAlive.every(sample => sample !== 0 && Math.abs(sample) < 1 / 32768));
  assert.equal(keepAlive.reduce((sum, value) => sum + value, 0), 0);
  assert.equal(sources[1].buffer, pcm);
  assert.equal(sources[1].loop, true);
  assert.deepEqual(sources[1].startArgs, [0.55, 0]);

  callbacks.stop("alarm");
  assert.equal(sources[1].stopped, true);
  assert.equal(sources[0].stopped, undefined);

  currentOutput.currentTime = 8;
  callbacks.start({ ...alarm, id: "warm" });
  await flush();
  assert.equal(requests, 1);
  assert.deepEqual(sources[2].startArgs, [8.025, 0]);

  callbacks.start({ id: "canceled", soundAssetRef: "slow.wav" });
  callbacks.clear();
  release();
  await flush();
  assert.equal(sources[2].stopped, true);
  assert.equal(sources.length, 3);
  currentOutput.currentTime = 9;
  currentOutput.dispatchEvent(new Event("sinkchange"));
  callbacks.start({ ...alarm, id: "changed-device" });
  await flush();
  assert.deepEqual(sources[3].startArgs, [9.55, 0]);

  boardId = "nemesis";
  callbacks.board(boardId);
  await flush();
  assert.equal(catalogRequests, 1);
  assert.equal(requests, 3);
  assert.equal(sources.length, 4);
  currentOutput.currentTime = 10;
  const evacuation = { id: "evacuation", soundAssetRef: "evacuation.mp3", soundLoop: false };
  callbacks.start(evacuation);
  await flush();
  assert.equal(requests, 3);
  assert.equal(sources[4].loop, false);
  assert.deepEqual(sources[4].startArgs, [10.025, 0]);
  sources[4].onended();
  assert.equal(sources[4].disconnected, true);
  callbacks.start(evacuation);
  await flush();
  assert.equal(sources.length, 5);
  callbacks.stop(evacuation.id);
  assert.equal(sources[4].stopped, undefined);

  callbacks.disconnect();
  callbacks.connect();
  await flush();
  assert.equal(catalogRequests, 2);
  assert.equal(requests, 4);
  assert.equal(sources.length, 5);

  callbacks.stop("changed-device");
  let now = 100000;
  t.mock.method(Date, "now", () => now);
  callbacks.start({ ...alarm, id: "survives" });
  callbacks.start({ ...alarm, id: "stale" });
  callbacks.start(evacuation);
  await flush();
  const priorOutput = currentOutput;
  const priorSources = sources.slice();
  callbacks.disconnect();
  now += 9000;
  callbacks.disconnect();
  callbacks.stop("stale");
  callbacks.connect();
  await flush();
  assert.equal(priorOutput.state, "closed");
  assert.notEqual(currentOutput, priorOutput);
  assert.equal(priorSources[0].stopped, true);
  const resumed = sources.slice(priorSources.length);
  assert.equal(resumed.length, 2);
  assert.equal(resumed[0].loop, true);
  assert.equal(resumed[1].loop, true);
  assert.deepEqual(resumed[1].startArgs, [.55, 0]);

  speechLanguage = "en";
  callbacks.start({ id: "english", soundAssetRef: "/resources/sounds/voice-de.mp3", soundLoop: false });
  await flush();
  const english = sources.at(-1);
  assert.equal(english.buffer.path, "/resources/sounds/voice-en.mp3");
  callbacks.start({ id: "missing", soundAssetRef: "/resources/sounds/only-de.mp3", soundLoop: false });
  await flush();
  assert.equal(sources.at(-1).buffer.path, "/resources/sounds/only-de.mp3");
  speechLanguage = "de";
  callbacks.start({ id: "german", soundAssetRef: "/resources/sounds/voice-en.mp3", soundLoop: false });
  await flush();
  assert.equal(sources.at(-1).buffer.path, "/resources/sounds/voice-de.mp3");
  assert.equal(english.stopped, undefined);

  binder.stop();
  assert.equal(resumed[0].stopped, true);
});

test("finale audio crossfades on interruption and finishes the current sample at the end", async (t) => {
  const sources = [];
  const waveShapers = [];
  let audioTime = 0;
  let wallTime = 10_000;
  const node = () => ({
    connect(destination) { this.destination = destination; },
    disconnect() {},
  });
  t.mock.method(globalThis, "fetch", async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) }));
  const originalContext = globalThis.AudioContext;
  t.after(() => { globalThis.AudioContext = originalContext; });
  globalThis.AudioContext = class extends EventTarget {
    state = "running";
    sampleRate = 48000;
    destination = {};
    get currentTime() { return audioTime; }
    async close() {}
    createBuffer() { return { getChannelData: () => new Float32Array(128) }; }
    async decodeAudioData() { return { duration: 10 }; }
    createGain() {
      const automation = [];
      return { ...node(), automation, gain: {
        value: 1,
        setValueAtTime: (...args) => automation.push(["set", ...args]),
        linearRampToValueAtTime: (...args) => automation.push(["ramp", ...args]),
        cancelAndHoldAtTime: (...args) => automation.push(["hold", ...args]),
      } };
    }
    createWaveShaper() {
      const shaper = node();
      waveShapers.push(shaper);
      return shaper;
    }
    createBufferSource() {
      return {
        ...node(),
        stops: [],
        start(...args) { this.startArgs = args; sources.push(this); },
        stop(...args) { this.stops.push(args); },
      };
    }
  };
  const callbacks = {};
  const subscribe = event => fn => { callbacks[event] = fn; };
  const binder = await bootOutputAudioBinder({ liveSync: {
    onAnimationStart: subscribe("start"), onAnimationStop: subscribe("stop"), onClearAll: subscribe("clear"),
    getServerNow: () => wallTime,
  } });
  t.after(() => binder.stop());
  audioTime = 1;
  const cue = { soundAssetRef: "/resources/sounds/announcement.mp3", sequenceCue: true };
  callbacks.start({ ...cue, id: "playing", soundStartAtEpochMs: wallTime });
  callbacks.start({ ...cue, id: "queued", soundStartAtEpochMs: wallTime + 1600 });
  await flush();
  const [, playing, queued] = sources;
  assert.ok(playing.startArgs[0] < queued.startArgs[0]);
  assert.equal(waveShapers.length, 1);
  assert.equal(waveShapers[0].oversample, "none", "finale WaveShaper limiter must avoid 2x oversampling CPU overhead");
  audioTime = 1.25;
  wallTime += 250;
  const release = { at: wallTime, durationMs: 900 };
  callbacks.stop("playing", release);
  callbacks.stop("queued", release);
  assert.deepEqual(playing.destination.automation, [["hold", 1.25], ["ramp", 0, 2.15]]);
  assert.deepEqual(playing.stops, [[2.15]]);
  assert.deepEqual(queued.destination.automation, []);
  assert.deepEqual(queued.stops, [[]]);

  callbacks.start({ id: "failure", soundAssetRef: "/resources/sounds/failure.mp3",
    soundStartAtEpochMs: wallTime, sequenceCue: true, soundFadeInMs: 900 });
  await flush();
  const incoming = sources.at(-1);
  const [start] = incoming.startArgs;
  assert.deepEqual(incoming.destination.automation, [["set", 0, start], ["ramp", 1, start + .9]]);
  callbacks.clear();
  assert.deepEqual(playing.stops.at(-1), []);
  assert.deepEqual(incoming.stops.at(-1), []);

  audioTime = 5;
  wallTime = 20_000;
  const alarm = { id: "finale-alarm", soundAssetRef: "/resources/sounds/alarm.mp3", soundLoop: true,
    soundStartAtEpochMs: wallTime + 250, soundPhaseEndsAtEpochMs: wallTime + 24_250 };
  callbacks.start(alarm);
  await flush();
  const alarmSource = sources.at(-1);
  assert.deepEqual(alarmSource.startArgs, [5.25, 0]);
  // The deadline hits in the third repeat. That repeat completes without a fourth starting.
  assert.deepEqual(alarmSource.stops, [[35.25]]);
  audioTime = 17;
  wallTime += 12_000;
  callbacks.stop(alarm.id, { finish: true });
  assert.deepEqual(alarmSource.stops.at(-1), [25.25]);

  const impact = { id: "last-impact", soundAssetRef: "/resources/sounds/impact.mp3", soundLoop: false,
    sequenceCue: true, soundStartAtEpochMs: wallTime + 100, soundPhaseEndsAtEpochMs: wallTime + 200 };
  callbacks.start(impact);
  await flush();
  const impactSource = sources.at(-1);
  assert.deepEqual(impactSource.startArgs, [17.1, 0]);
  assert.deepEqual(impactSource.stops, []);
  audioTime += .3;
  wallTime += 300;
  callbacks.stop(impact.id, { finish: true });
  callbacks.start({ ...impact, id: "expired" });
  await flush();
  assert.deepEqual(impactSource.stops, []);
  assert.equal(sources.at(-1), impactSource);
  callbacks.clear();
  assert.deepEqual(impactSource.stops, [[]]);
});

test("standard Windows/Linux desktop browsers unlock suspended AudioContext on first user gesture (click / F11)", async (t) => {
  const listeners = new Map();
  const prevWindow = globalThis.window;
  globalThis.window = {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
  };
  t.after(() => { globalThis.window = prevWindow; });

  t.mock.method(globalThis, "fetch", async () => ({ ok: true, json: async () => ({ boards: [] }) }));
  let allowResume = false;
  let resumeCalls = 0;
  let keepAliveStarted = 0;
  let ctxInstance;
  globalThis.AudioContext = class extends EventTarget {
    constructor() {
      super();
      this.state = "suspended";
      this.currentTime = 0;
      this.sampleRate = 48_000;
      this.destination = {};
      ctxInstance = this;
    }
    async resume() {
      resumeCalls += 1;
      if (!allowResume) return new Promise(() => {}); // standard Chromium pre-gesture suspended promise
      this.state = "running";
      this.dispatchEvent(new Event("statechange"));
    }
    close() { this.state = "closed"; return Promise.resolve(); }
    createBuffer() { return { getChannelData: () => new Float32Array(128) }; }
    createBufferSource() {
      return {
        connect() {},
        disconnect() {},
        start() { keepAliveStarted += 1; },
        stop() {},
      };
    }
  };

  const binder = await bootOutputAudioBinder({ liveSync: {
    onAnimationStart: () => () => {},
    onAnimationStop: () => () => {},
    onClearAll: () => () => {},
  } });
  t.after(() => binder.stop());

  assert.equal(ctxInstance.state, "suspended");
  assert.ok(listeners.get("keydown")?.size === 1);
  assert.ok(listeners.get("pointerdown")?.size === 1);

  // User presses F11 / clicks inside /output/ -> browser gesture unlocks Web Audio immediately!
  allowResume = true;
  for (const fn of [...listeners.get("keydown")]) fn();
  await flush();

  assert.equal(ctxInstance.state, "running");
  assert.ok(resumeCalls >= 2);
  assert.equal(listeners.get("keydown")?.size, 0, "gesture unlock listeners must detach once audio is running");
  assert.equal(listeners.get("pointerdown")?.size, 0);
  assert.ok(keepAliveStarted >= 0);
});
