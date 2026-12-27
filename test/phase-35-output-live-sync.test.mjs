// Phase 35 D-02-B1 / D-02-B2 — bootOutputLiveSync export-shape contract +
// audio-binder consumer wiring tests.
//
// RED on master: src/app/runtime/output-receiver/output-live-sync.js does
// not exist yet. ERR_MODULE_NOT_FOUND is the EXPECTED failure — proof the
// rail is real. When 35-B-PLAN lands the module + refactors output-audio-binder
// to consume it, this test transitions to GREEN automatically.

import test from "node:test";
import assert from "node:assert/strict";

// Minimal browser-like global polyfill so the module import doesn't blow up
// at top-level. The module only uses these inside bootOutputLiveSync().
function installBrowserGlobals() {
  globalThis.window = {
    location: { protocol: "http:", host: "127.0.0.1:0" },
    WebSocket: class FakeWS {
      constructor() {
        this.readyState = 0;
      }
      addEventListener() {}
      removeEventListener() {}
      close() {}
      send() {}
    },
  };
  globalThis.WebSocket = globalThis.window.WebSocket;
  if (typeof globalThis.fetch !== "function") {
    globalThis.fetch = async () => ({ ok: false, json: async () => ({}) });
  }
  globalThis.setInterval = (fn, ms) => 0;
  globalThis.clearInterval = () => {};
  // Don't override setTimeout/clearTimeout — Node has them.
}

test("D-02-B1: bootOutputLiveSync is exported from output-live-sync.js", async () => {
  const mod = await import(
    "../src/app/runtime/output-receiver/output-live-sync.js"
  );
  assert.equal(
    typeof mod.bootOutputLiveSync,
    "function",
    "bootOutputLiveSync export missing",
  );
});

test("D-02-B1: bootOutputLiveSync subscription has 7 callback registrars + 3 getters + stop", async () => {
  installBrowserGlobals();
  const mod = await import(
    "../src/app/runtime/output-receiver/output-live-sync.js"
  );
  const sub = mod.bootOutputLiveSync({
    logger: { warn() {}, info() {}, error() {} },
    role: "final-output",
    url: "ws://127.0.0.1:0/api/live/ws?role=final-output",
  });

  // 7 callback registrars
  for (const name of [
    "onAnimationStart",
    "onAnimationStop",
    "onClearAll",
    "onAlignModeChange",
    "onProjectionProfileChange",
    "onConnect",
    "onDisconnect",
  ]) {
    assert.equal(
      typeof sub[name],
      "function",
      `subscription is missing callback registrar: ${name}`,
    );
  }

  // 3 getters
  for (const name of [
    "getActiveProjectionProfileId",
    "getAlignMode",
    "getCurrentClientId",
  ]) {
    assert.equal(
      typeof sub[name],
      "function",
      `subscription is missing getter: ${name}`,
    );
  }

  // stop()
  assert.equal(
    typeof sub.stop,
    "function",
    "subscription is missing stop()",
  );
  sub.stop();
});

test("D-02-B2: output-audio-binder.js imports + uses bootOutputLiveSync", async () => {
  // Static-source check: after Track B's refactor, output-audio-binder.js
  // must consume the new shared subscription module.
  const fs = await import("node:fs/promises");
  const src = await fs.readFile(
    new URL(
      "../src/app/runtime/output-receiver/output-audio-binder.js",
      import.meta.url,
    ),
    "utf8",
  );
  assert.match(
    src,
    /from\s+["'].*output-live-sync.*["']/,
    "audio-binder must import bootOutputLiveSync from output-live-sync.js",
  );
  assert.match(
    src,
    /onAnimationStart|onAnimationStop|onClearAll/,
    "audio-binder must subscribe to live-sync animation callbacks",
  );
});

test("the output reloads only when its deployed revision changes", async (t) => {
  installBrowserGlobals();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false });
  t.after(() => { globalThis.fetch = originalFetch; });

  let reloads = 0;
  let socket;
  window.location.reload = () => { reloads++; };
  globalThis.WebSocket = class extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      socket = this;
    }
    close() { this.closed = true; }
  };
  const { bootOutputLiveSync } = await import("../src/app/runtime/output-receiver/output-live-sync.js");
  const live = bootOutputLiveSync({ logger: {}, enableCalibration: true });
  t.after(live.stop);
  assert.match(socket.url, /[?&]calibration=1\b/);

  function hello(outputRevision) {
    socket.dispatchEvent(new MessageEvent("message", {
      data: JSON.stringify({ type: "live-hello", outputRevision }),
    }));
  }
  hello("revision-one");
  hello("revision-one");
  assert.equal(reloads, 0);
  hello("revision-two");
  assert.equal(reloads, 1);
  assert.equal(socket.closed, true);
});

test("ship ambience expires when snapshots go silent and stops immediately on socket close", async (t) => {
  installBrowserGlobals();
  t.mock.method(globalThis, "fetch", async () => ({ ok: false }));
  const { bootOutputLiveSync, AMBIENCE_SNAPSHOT_EXPIRY_MS } = await import("../src/app/runtime/output-receiver/output-live-sync.js");
  assert.equal(AMBIENCE_SNAPSHOT_EXPIRY_MS, 12_000);
  let expiry;
  const setTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    if (delay === AMBIENCE_SNAPSHOT_EXPIRY_MS) {
      expiry = callback;
      return 99999;
    }
    return setTimeout(callback, delay, ...args);
  });
  let socket;
  globalThis.WebSocket = class extends EventTarget {
    constructor() { super(); socket = this; }
    close() {}
  };
  const live = bootOutputLiveSync({ logger: {} });
  t.after(live.stop);
  const received = [];
  live.onShipAmbienceChange(mix => received.push(mix));
  const boardId = "nemesis-board-a";
  function hello() {
    socket.dispatchEvent(new MessageEvent("message", {
      data: JSON.stringify({
        type: "live-hello",
        session: { snapshot: {
          selectedBoard: boardId,
          shipAmbienceEnabled: true,
          shipAmbienceConfig: {
            volume: .6, maxVolume: .7, fadeMs: 1800, loopCrossfadeMs: 250,
            layers: [{ assetRef: "/resources/sounds/ambience/test.ogg", volume: .2 }],
          },
        } },
      }),
    }));
  }
  hello();
  assert.equal(received.at(-1).volume, .6);
  expiry();
  assert.equal(live.getShipAmbience(), null);
  assert.equal(received.at(-1), null);
  hello();
  assert.equal(received.at(-1).volume, .6);
  socket.dispatchEvent(new Event("close"));
  assert.equal(live.getShipAmbience(), null);
  assert.equal(received.at(-1), null);
});

test("long one-shot cameraSounds are not cut off at 10s while playing and finish cleanly after durationMs", async (t) => {
  installBrowserGlobals();
  t.mock.method(globalThis, "fetch", async () => ({ ok: false }));
  let fakeNow = 1_000_000;
  t.mock.method(Date, "now", () => fakeNow);

  let socket;
  globalThis.WebSocket = class extends EventTarget {
    constructor() { super(); socket = this; }
    close() {}
  };
  const { bootOutputLiveSync } = await import("../src/app/runtime/output-receiver/output-live-sync.js");
  const live = bootOutputLiveSync({ logger: {} });
  t.after(live.stop);

  const started = [];
  const stopped = [];
  live.onAnimationStart(anim => started.push(anim.id));
  live.onAnimationStop((id, transition) => stopped.push({ id, transition }));

  const boardId = "nemesis-lockdown-a";
  const sound = {
    id: "camera-event-sound-long",
    boardId,
    startedAtEpochMs: fakeNow,
    cameraEventInstance: true,
    soundAssetRef: "/resources/sounds/lockdown-self-destruct-activated-de.mp3",
    soundLoop: false,
    soundVolume: 0.92,
    durationMs: 18_000,
    fadeDurationMs: 700,
  };

  function sendSnapshot(cameraSounds) {
    socket.dispatchEvent(new MessageEvent("message", {
      data: JSON.stringify({
        type: "live-hello",
        session: { snapshot: { selectedBoard: boardId, runtime: { runningAnimations: [], cameraSounds } } },
      }),
    }));
  }

  sendSnapshot([sound]);
  assert.deepEqual(started, [sound.id]);
  assert.deepEqual(stopped, []);

  // Previously this 10s+ snapshot dropped the sound and faded it out mid-sentence.
  fakeNow += 12_500;
  sendSnapshot([sound]);
  assert.deepEqual(stopped, [], "must stay alive past 10s while within durationMs");

  // Once past durationMs + retention grace, stop uses { finish: true } so one-shot audio is never truncated.
  fakeNow += 11_000; // 23.5s elapsed (> 18s + 5s)
  sendSnapshot([sound]);
  assert.deepEqual(stopped, [{ id: sound.id, transition: { finish: true } }]);
});

test("camera-config-changed WebSocket envelope emits onCameraConfigChange and dispatches window event for live same-PC /output/ activation", async (t) => {
  installBrowserGlobals();
  const dispatched = [];
  globalThis.window.dispatchEvent = (ev) => { dispatched.push(ev?.type); return true; };
  t.mock.method(globalThis, "fetch", async () => ({ ok: false }));

  let socket;
  globalThis.WebSocket = class extends EventTarget {
    constructor() { super(); socket = this; }
    close() {}
  };
  const { bootOutputLiveSync } = await import("../src/app/runtime/output-receiver/output-live-sync.js");
  const live = bootOutputLiveSync({ logger: {} });
  t.after(live.stop);

  let callbackCount = 0;
  live.onCameraConfigChange(() => { callbackCount += 1; });

  socket.dispatchEvent(new MessageEvent("message", {
    data: JSON.stringify({ type: "camera-config-changed" }),
  }));

  assert.equal(callbackCount, 1);
  assert.deepEqual(dispatched, ["tt-beamer:camera-config-changed"]);
});
