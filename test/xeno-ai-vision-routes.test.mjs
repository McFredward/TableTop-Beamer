import test from "node:test";
import assert from "node:assert/strict";
import { projectorPointOnCamera, cameraPointOnProjector } from "../src/app/lib/domain/projection-objects.js";
import {
  buildCameraProjectionHomographies,
  createTriggerPadDetector,
  detectObjectInCameraQuad,
  detectOffBoardPlayerBoardCrops,
  findOffBoardInterestRegions,
  fitHomography2D,
  fitSurfaceProjectorToCameraHomography,
  hudSubRectCorners,
  mapProjectorRectToCamera,
  summarizeBoardDetections,
} from "../builtin-addons/nemesis/page/xeno-trigger-observer.js";
import { applyHomography2D } from "../builtin-addons/nemesis/page/domain/xeno-ai.js";
import { createXenoAiRouteHandler } from "../builtin-addons/nemesis/server/xeno-ai-routes.mjs";

test("projectorPointOnCamera is the exact inverse of cameraPointOnProjector", () => {
  // Simple calibrated 2-triangle surface mapping camera [0.1..0.9, 0.1..0.9] <-> projector [0..1, 0..1]
  const surface = [
    [[0.1, 0.1, 0, 0], [0.9, 0.1, 1, 0], [0.9, 0.9, 1, 1]],
    [[0.1, 0.1, 0, 0], [0.9, 0.9, 1, 1], [0.1, 0.9, 0, 1]],
  ];
  const camPt = projectorPointOnCamera(surface, [0.5, 0.25]);
  assert.ok(camPt);
  assert.ok(Math.abs(camPt[0] - 0.5) < 1e-6);
  assert.ok(Math.abs(camPt[1] - 0.3) < 1e-6);

  const back = cameraPointOnProjector(surface, camPt);
  assert.ok(Math.abs(back[0] - 0.5) < 1e-6);
  assert.ok(Math.abs(back[1] - 0.25) < 1e-6);

  const corners = hudSubRectCorners({ x: 0.05, y: 0.1, width: 0.25, height: 0.7, rotationDeg: 0 }, { x: 0.5, y: 0.7, width: 0.4, height: 0.25 });
  const mapped = mapProjectorRectToCamera(corners, { surface });
  assert.equal(mapped.length, 4);
});

test("mapProjectorRectToCamera extrapolates via fitted homography for HUDs positioned beside the measured board mesh", () => {
  // Mesh only covers projX in [0.20..0.60], projY in [0.10..0.80] (linearly mapped to cam = 0.05 + 0.8 * proj)
  const makeVert = (px, py) => [0.05 + 0.8 * px, 0.08 + 0.75 * py, px, py];
  const surface = [
    [makeVert(0.2, 0.1), makeVert(0.6, 0.1), makeVert(0.6, 0.8)],
    [makeVert(0.2, 0.1), makeVert(0.6, 0.8), makeVert(0.2, 0.8)],
  ];
  // Projector point at x = 0.075 (left table margin outside mesh!) returns null from triangle lookup
  assert.equal(projectorPointOnCamera(surface, [0.075, 0.4]), null);
  const homography = fitSurfaceProjectorToCameraHomography(surface);
  assert.ok(homography);
  const extrap = homography([0.075, 0.4]);
  assert.ok(extrap);
  assert.ok(Math.abs(extrap[0] - (0.05 + 0.8 * 0.075)) < 1e-5);
  assert.ok(Math.abs(extrap[1] - (0.08 + 0.75 * 0.4)) < 1e-5);

  // Full 4-corner rect beside the board maps cleanly into camera coordinates!
  const leftHudCorners = [[0.075, 0.25], [0.195, 0.25], [0.195, 0.63], [0.075, 0.63]];
  const camCorners = mapProjectorRectToCamera(leftHudCorners, { surface });
  assert.equal(camCorners?.length, 4);
  assert.ok(Math.abs(camCorners[0][0] - (0.05 + 0.8 * 0.075)) < 1e-5);
});

test("detectObjectInCameraQuad and TriggerPadDetector trigger reliably when an ONNX game piece is placed on the Trigger Pad", () => {
  const padQuad = [[0.10, 0.50], [0.20, 0.50], [0.20, 0.65], [0.10, 0.65]];
  const detections = {
    objects: [
      { kind: "character", confidence: 0.88, anchor: [0.55, 0.40], box: [0.52, 0.35, 0.05, 0.06] },
      { kind: "alien", confidence: 0.74, anchor: [0.15, 0.58], box: [0.13, 0.53, 0.04, 0.06] },
    ],
  };
  const hit = detectObjectInCameraQuad(detections, padQuad);
  assert.equal(hit.occupied, true);
  assert.equal(hit.hit.kind, "alien");

  const det = createTriggerPadDetector({ threshold: 0.22, occupyStableMs: 600, clearStableMs: 500 });
  const staticPatch = new Uint8Array(64).fill(40);
  // Baseline established while empty
  assert.equal(det.observe(staticPatch, 0, { onnxOccupied: false }).changed, false);
  // Even with low contrast pixel diff, EdgeCrafter ONNX detection marks the pad occupied after debounce!
  assert.equal(det.observe(staticPatch, 200, { onnxOccupied: true }).pending, "occupied");
  const occ = det.observe(staticPatch, 900, { onnxOccupied: true });
  assert.equal(occ.changed, true);
  assert.equal(occ.state, "occupied");
  // Removing the piece clears the pad after clearStableMs
  assert.equal(det.observe(staticPatch, 1100, { onnxOccupied: false }).pending, "empty");
  const clr = det.observe(staticPatch, 1700, { onnxOccupied: false });
  assert.equal(clr.changed, true);
  assert.equal(clr.state, "empty");
});

test("TriggerPadDetector detects small Noise tokens and red dice on a bright white table while ignoring global brightness drift", () => {
  const side = 48;
  const makeRgbPatch = (r, g, b) => {
    const arr = new Uint8Array(side * side * 3);
    for (let i = 0; i < arr.length; i += 3) {
      arr[i] = r; arr[i + 1] = g; arr[i + 2] = b;
    }
    return arr;
  };
  const pasteSquare = (base, x0, y0, size, r, g, b) => {
    const copy = Uint8Array.from(base);
    for (let y = y0; y < y0 + size; y++) {
      for (let x = x0; x < x0 + size; x++) {
        const p = (y * side + x) * 3;
        copy[p] = r; copy[p + 1] = g; copy[p + 2] = b;
      }
    }
    return copy;
  };

  const emptyWhite = makeRgbPatch(242, 246, 250);
  const dimmedWhite = makeRgbPatch(206, 210, 214); // -15% ambient exposure shift!
  // Small 8x8 red die (~2.7% of pad area) placed on the white table
  const withRedDie = pasteSquare(emptyWhite, 20, 20, 8, 185, 28, 32);

  const det = createTriggerPadDetector({ threshold: 0.214, occupyStableMs: 800, clearStableMs: 600 });
  det.observe(emptyWhite, 0);

  // Global brightness drop must NOT false-trigger!
  assert.equal(det.observe(dimmedWhite, 500).state, "empty");
  assert.equal(det.observe(dimmedWhite, 1600).state, "empty");

  // Small red die triggers occupied reliably!
  det.observe(withRedDie, 2000);
  assert.equal(det.observe(withRedDie, 2300).pending, "occupied");
  const occ = det.observe(withRedDie, 3200);
  assert.equal(occ.changed, true);
  assert.equal(occ.state, "occupied");
  assert.ok(occ.score > 0.45, `Expected strong small-token score, got ${occ.score}`);
  assert.ok(occ.blobPixels >= 60);

  // Removing the die clears the pad cleanly!
  det.observe(emptyWhite, 3600);
  assert.equal(det.observe(emptyWhite, 3900).pending, "empty");
  const clr = det.observe(emptyWhite, 4600);
  assert.equal(clr.changed, true);
  assert.equal(clr.state, "empty");

  // Projected red bezel color bleed strictly along outer 2px rim must NOT keep pad stuck occupied!
  const withBezelBleed = Uint8Array.from(emptyWhite);
  for (let x = 0; x < side; x++) {
    for (const y of [0, 1, side - 2, side - 1]) {
      const p = (y * side + x) * 3;
      withBezelBleed[p] = 255; withBezelBleed[p + 1] = 25; withBezelBleed[p + 2] = 45;
    }
  }
  det.observe(withBezelBleed, 5000);
  const bleedRes = det.observe(withBezelBleed, 6200);
  assert.equal(bleedRes.state, "empty");
  assert.equal(bleedRes.blobPixels, 0);
});

test("TriggerPadDetector learns multi-frame empty surface after settle delay and detects red cube on wood & dark tables", () => {
  const side = 48;
  const makeSurface = (r, g, b, jitter = 0) => {
    const arr = new Uint8Array(side * side * 3);
    for (let i = 0; i < arr.length; i += 3) {
      const d = ((i * 7) % 5) - 2;
      arr[i] = Math.max(0, Math.min(255, r + d * jitter));
      arr[i + 1] = Math.max(0, Math.min(255, g + d * jitter));
      arr[i + 2] = Math.max(0, Math.min(255, b + d * jitter));
    }
    return arr;
  };
  const pasteRedCube = (base, x0, y0, size) => {
    const copy = Uint8Array.from(base);
    for (let y = y0; y < y0 + size; y++) {
      for (let x = x0; x < x0 + size; x++) {
        const p = (y * side + x) * 3;
        copy[p] = 212; copy[p + 1] = 30; copy[p + 2] = 34;
      }
    }
    return copy;
  };

  // Reddish-brown wood table! Must NOT false-trigger when empty!
  const woodEmptyA = makeSurface(156, 108, 82, 2);
  const woodEmptyB = makeSurface(154, 107, 81, 2);
  const woodWithRedCube = pasteRedCube(woodEmptyA, 20, 20, 8);

  const det = createTriggerPadDetector({ threshold: 0.24, occupyStableMs: 700, clearStableMs: 500, calibrationFrames: 3 });
  det.resetBaseline({ settleDelayMs: 1000, nowMs: 0 });
  assert.equal(det.isCalibrating(500), true);
  // Frames during projector settle window stay calibrating and never false-trigger
  assert.equal(det.observe(woodWithRedCube, 500).calibrating, true);
  // After settle window, learn 3 clean empty wood frames
  assert.equal(det.observe(woodEmptyA, 1100).calibrating, true);
  assert.equal(det.observe(woodEmptyB, 1300).calibrating, true);
  const learned = det.observe(woodEmptyA, 1500);
  assert.equal(learned.calibrating, false);
  assert.equal(learned.state, "empty");

  // Empty wood with noise stays empty
  const stillEmpty = det.observe(woodEmptyB, 2500);
  assert.equal(stillEmpty.state, "empty");
  assert.equal(stillEmpty.redPixels, 0);

  // Placing an 8x8 red cube on reddish wood triggers reliably via red-chroma delta!
  det.observe(woodWithRedCube, 2700);
  const pending = det.observe(woodWithRedCube, 2900);
  assert.equal(pending.pending, "occupied");
  assert.ok(pending.redPixels >= 40, `Expected red cube pixels >= 40, got ${pending.redPixels}`);
  const occ = det.observe(woodWithRedCube, 3700);
  assert.equal(occ.changed, true);
  assert.equal(occ.state, "occupied");

  // Moving HUD to a dark mat & calling resetBaseline cleanly re-learns the new surface without false positives!
  const darkMat = makeSurface(34, 38, 44, 1);
  det.resetBaseline({ settleDelayMs: 800, nowMs: 4000 });
  assert.equal(det.observe(darkMat, 4500).calibrating, true);
  assert.equal(det.observe(darkMat, 4900).calibrating, true);
  assert.equal(det.observe(darkMat, 5100).calibrating, true);
  assert.equal(det.observe(darkMat, 5300).calibrating, false);
  assert.equal(det.observe(darkMat, 6200).state, "empty");
});

test("TriggerPadDetector rejects moving hands, debounces marker placement, and clears on marker removal", () => {
  const det = createTriggerPadDetector({ threshold: 0.16, occupyStableMs: 1000, clearStableMs: 800 });
  const emptyPatch = new Uint8Array(64).fill(30);
  const markerPatch = new Uint8Array(64).fill(180);
  const handMovingA = new Uint8Array(64).fill(210);
  const handMovingB = new Uint8Array(64).fill(70);

  // Establish baseline
  assert.equal(det.observe(emptyPatch, 0).changed, false);

  // Rapidly moving hand across pad -> rejected!
  assert.equal(det.observe(handMovingA, 300).moving, true);
  assert.equal(det.observe(handMovingB, 600).moving, true);
  assert.equal(det.getState(), "empty");

  // Marker placed & held steady
  assert.equal(det.observe(markerPatch, 1000).moving, true); // initial transition delta vs handMovingB
  assert.equal(det.observe(markerPatch, 1400).pending, "occupied");
  assert.equal(det.observe(markerPatch, 2000).changed, false); // only 600ms
  const occ = det.observe(markerPatch, 2500); // 1100ms >= 1000ms
  assert.equal(occ.changed, true);
  assert.equal(occ.state, "occupied");

  // Marker removed & stays empty
  assert.equal(det.observe(emptyPatch, 3000).moving, true); // transition frame
  assert.equal(det.observe(emptyPatch, 3400).pending, "empty");
  const clr = det.observe(emptyPatch, 4300); // 900ms >= 800ms
  assert.equal(clr.changed, true);
  assert.equal(clr.state, "empty");
});

test("summarizeBoardDetections assigns pieces to rooms and corridors accurately", () => {
  const board = {
    roomCatalog: [
      { id: "r1", name: "001", polygon: [[0.1, 0.1], [0.3, 0.1], [0.3, 0.3], [0.1, 0.3]] },
      { id: "c1", name: "001-002", polygon: [[0.3, 0.15], [0.5, 0.15], [0.5, 0.25], [0.3, 0.25]] },
    ],
  };
  const reg = { at: ({ x, y }) => ({ x: x * 1000, y: y * 1000 }) };
  const detections = {
    objects: [
      { kind: "alien", confidence: 0.9, anchor: [0.2, 0.2] },
      { kind: "character", confidence: 0.85, anchor: [0.22, 0.22] },
      { kind: "noise", confidence: 0.8, anchor: [0.4, 0.2] },
    ],
  };
  const summary = summarizeBoardDetections(board, detections, reg, 1000, 1000);
  assert.equal(summary.byRoom["001"].alien, 1);
  assert.equal(summary.byRoom["001"].character, 1);
  assert.equal(summary.byCorridor["001-002"].noise, 1);
});

test("Xeno AI routes block remote LAN clients from accessing provider credentials", async () => {
  const replies = [];
  const handler = createXenoAiRouteHandler({
    engine: { getPublicSnapshot: () => ({ supported: true, enabled: false }) },
    providers: { getAllStatuses: async () => ({ activeProvider: "codex-cli" }) },
    credentialsStore: { getActiveProvider: () => "codex-cli", getModel: () => "gpt-5.4" },
    getActiveBoardId: () => "nemesis-board-a",
    updateBoardXenoConfig: async () => {},
    parseJsonBody: async () => ({}),
    sendJson: (_res, code, body) => replies.push({ code, body }),
  });

  // Remote LAN request to /api/xeno-ai/providers -> 403 Forbidden!
  const remoteReq = { method: "GET", headers: { host: "192.168.0.16:4173" }, socket: { remoteAddress: "192.168.0.42" } };
  await handler(remoteReq, {}, "/api/xeno-ai/providers", new URLSearchParams());
  assert.equal(replies[0].code, 403);

  // Localhost request to /api/xeno-ai/providers -> 200 OK!
  const localReq = { method: "GET", headers: { host: "127.0.0.1:4173" }, socket: { remoteAddress: "127.0.0.1" } };
  await handler(localReq, {}, "/api/xeno-ai/providers", new URLSearchParams());
  assert.equal(replies[1].code, 200);
  assert.equal(replies[1].body.activeProvider, "codex-cli");
});

test("Xeno AI routes enforce activation credential gate (412), auto-verify API keys on first entry (422 vs 200), and support transient HUD preview", async () => {
  const replies = [];
  let savedKey = "";
  let verifiedMap = {};
  let activeProvider = "anthropic-api";
  let persistedConfigCalls = 0;
  let transientLayout = null;
  let enabledState = false;

  let nextBody = {};
  const handler = createXenoAiRouteHandler({
    engine: {
      getPublicSnapshot: () => ({ supported: true, enabled: enabledState, config: { hudLayout: transientLayout || { x: 0.02, y: 0.12, width: 0.25, height: 0.74, rotationDeg: 0 } } }),
      setEnabled: async (_b, on) => { enabledState = on; return { supported: true, enabled: on }; },
      setTransientHudLayout: (_b, l) => { transientLayout = l; return { supported: true, enabled: enabledState, config: { hudLayout: l } }; },
      clearTransientHudLayout: () => { transientLayout = null; },
      onBoardChanged: () => {},
    },
    providers: {
      getAccessReadiness: async () => ({ ready: Boolean(savedKey), activeProvider, reason: savedKey ? "ok" : "no_credentials" }),
      verifyProvider: async (prov, { apiKeyOverride } = {}) => {
        if (apiKeyOverride !== "sk-ant-good-key-123456") throw new Error("Anthropic API 401: invalid key");
        return { ok: true, verified: true, providerId: prov, model: "claude-sonnet-4-5", elapsedMs: 42, fingerprint: "abc123" };
      },
      getAllStatuses: async () => ({ activeProvider, readiness: { ready: Boolean(savedKey) }, statuses: { [activeProvider]: { authenticated: Boolean(savedKey), verified: Boolean(verifiedMap[activeProvider]) } } }),
      invalidateReadinessCache: () => {},
    },
    credentialsStore: {
      getActiveProvider: () => activeProvider,
      getModel: () => "claude-sonnet-4-5",
      setApiKey: async (_p, k) => { savedKey = k; },
      clearApiKey: async () => { savedKey = ""; verifiedMap = {}; },
      updateSettings: async ({ provider } = {}) => { if (provider) activeProvider = provider; },
      setVerification: async (p, v) => { verifiedMap[p] = v; },
      clearVerification: async (p) => { delete verifiedMap[p]; },
    },
    getActiveBoardId: () => "nemesis-board-a",
    updateBoardXenoConfig: async () => { persistedConfigCalls++; },
    parseJsonBody: async () => nextBody,
    sendJson: (_res, code, body) => replies.push({ code, body }),
  });

  const postLocal = () => ({ method: "POST", headers: { host: "127.0.0.1:4173", origin: "http://127.0.0.1:4173" }, socket: { remoteAddress: "127.0.0.1" } });

  // 1. Activating without credentials -> 412 needsSetup: true
  nextBody = { boardId: "nemesis-board-a", enabled: true };
  await handler(postLocal(), {}, "/api/xeno-ai/enable", new URLSearchParams());
  assert.equal(replies.at(-1).code, 412);
  assert.equal(replies.at(-1).body.needsSetup, true);
  assert.equal(enabledState, false);

  // 2. Entering an invalid API key -> 422 rejected, NOT saved!
  nextBody = { providerId: "anthropic-api", apiKey: "sk-ant-bad-key-000000" };
  await handler(postLocal(), {}, "/api/xeno-ai/providers/api-key", new URLSearchParams());
  assert.equal(replies.at(-1).code, 422);
  assert.equal(savedKey, "");

  // 3. Entering a valid API key -> auto-verified & saved (200)
  nextBody = { providerId: "anthropic-api", apiKey: "sk-ant-good-key-123456" };
  await handler(postLocal(), {}, "/api/xeno-ai/providers/api-key", new URLSearchParams());
  assert.equal(replies.at(-1).code, 200);
  assert.equal(replies.at(-1).body.verified, true);
  assert.equal(savedKey, "sk-ant-good-key-123456");

  // 4. Now activating succeeds (200)!
  nextBody = { boardId: "nemesis-board-a", enabled: true };
  await handler(postLocal(), {}, "/api/xeno-ai/enable", new URLSearchParams());
  assert.equal(replies.at(-1).code, 200);
  assert.equal(enabledState, true);

  // 5. Transient HUD drag preview broadcasts live WITHOUT disk write; final save persists
  nextBody = { boardId: "nemesis-board-a", transient: true, hudLayout: { x: 0.4, y: 0.1, width: 0.3, height: 0.5 } };
  await handler(postLocal(), {}, "/api/xeno-ai/config", new URLSearchParams());
  assert.equal(replies.at(-1).code, 200);
  assert.equal(persistedConfigCalls, 0);
  assert.ok(Math.abs(transientLayout.x - 0.4) < 1e-6);

  nextBody = { boardId: "nemesis-board-a", transient: false, hudLayout: { x: 0.4, y: 0.1, width: 0.3, height: 0.5 } };
  await handler(postLocal(), {}, "/api/xeno-ai/config", new URLSearchParams());
  assert.equal(replies.at(-1).code, 200);
  assert.equal(persistedConfigCalls, 1);
});

test("Wizard setup/install/login-input routes work locally and block remote LAN access", async () => {
  const replies = [];
  let nextBody = {};
  const handler = createXenoAiRouteHandler({
    engine: { getPublicSnapshot: () => ({ supported: true, enabled: false }) },
    providers: {
      installCli: (id) => ({ providerId: id, status: "installing", message: "Installiere…", error: null }),
      startSubscriptionSetup: async (id) => ({ providerId: id, phase: "installing", message: "Installiere…" }),
      getSetupStatus: async (id) => ({ providerId: id, phase: "awaiting_login", url: "https://example.test/login", code: "ABCD-1234" }),
      submitLoginInput: async (id) => ({ providerId: id, phase: "authenticated", authenticated: true }),
      invalidateReadinessCache: () => {},
    },
    credentialsStore: { getActiveProvider: () => "codex-cli", getModel: () => "gpt-5.4" },
    getActiveBoardId: () => "nemesis-board-a",
    updateBoardXenoConfig: async () => {},
    parseJsonBody: async () => nextBody,
    sendJson: (_res, code, body) => replies.push({ code, body }),
  });

  const remotePost = { method: "POST", headers: { host: "192.168.0.16:4173", origin: "http://192.168.0.16:4173" }, socket: { remoteAddress: "192.168.0.88" } };
  const localPost = { method: "POST", headers: { host: "127.0.0.1:4173", origin: "http://127.0.0.1:4173" }, socket: { remoteAddress: "127.0.0.1" } };
  const localGet = { method: "GET", headers: { host: "127.0.0.1:4173" }, socket: { remoteAddress: "127.0.0.1" } };

  nextBody = { providerId: "codex-cli" };
  await handler(remotePost, {}, "/api/xeno-ai/providers/setup", new URLSearchParams());
  assert.equal(replies.at(-1).code, 403);

  await handler(localPost, {}, "/api/xeno-ai/providers/setup", new URLSearchParams());
  assert.equal(replies.at(-1).code, 200);
  assert.equal(replies.at(-1).body.phase, "installing");

  await handler(localGet, {}, "/api/xeno-ai/providers/setup-status", new URLSearchParams("providerId=codex-cli"));
  assert.equal(replies.at(-1).code, 200);
  assert.equal(replies.at(-1).body.code, "ABCD-1234");

  nextBody = { providerId: "codex-cli", code: "123456" };
  await handler(localPost, {}, "/api/xeno-ai/providers/login-input", new URLSearchParams());
  assert.equal(replies.at(-1).code, 200);
  assert.equal(replies.at(-1).body.authenticated, true);
});

test("Xeno AI thought logs route is loopback-only and calibration-surface route exposes active surface", async () => {
  const replies = [];
  const fakeSurface = [[[0.1, 0.1, 0.2, 0.2], [0.8, 0.1, 0.7, 0.2], [0.8, 0.8, 0.7, 0.7]]];
  const handler = createXenoAiRouteHandler({
    engine: {
      getPublicSnapshot: () => ({ supported: true, enabled: true }),
      getThoughtLogs: async ({ limit }) => ({
        logPath: "/tmp/xeno-ai-thoughts.jsonl",
        entries: [{ eventType: "turn_decision", thoughtProcess: "Ambush Soldier in 006", limit }],
      }),
    },
    providers: {},
    credentialsStore: { getActiveProvider: () => "antigravity-cli", getModel: () => "" },
    getActiveBoardId: () => "nemesis-lockdown-b",
    getCalibrationSurface: (boardId) => (boardId === "nemesis-lockdown-b" ? fakeSurface : null),
    updateBoardXenoConfig: async () => {},
    parseJsonBody: async () => ({}),
    sendJson: (_res, code, body) => replies.push({ code, body }),
  });

  const remoteGet = { method: "GET", headers: { host: "192.168.0.16:4173" }, socket: { remoteAddress: "192.168.0.42" } };
  const localGet = { method: "GET", headers: { host: "127.0.0.1:4173" }, socket: { remoteAddress: "127.0.0.1" } };

  // Thought logs are strictly local-only
  await handler(remoteGet, {}, "/api/xeno-ai/logs", new URLSearchParams("limit=10"));
  assert.equal(replies.at(-1).code, 403);

  await handler(localGet, {}, "/api/xeno-ai/logs", new URLSearchParams("limit=10"));
  assert.equal(replies.at(-1).code, 200);
  assert.equal(replies.at(-1).body.entries[0].thoughtProcess, "Ambush Soldier in 006");

  // Calibration surface returns active triangles for Lockdown B
  await handler(localGet, {}, "/api/xeno-ai/calibration-surface", new URLSearchParams("boardId=nemesis-lockdown-b"));
  assert.equal(replies.at(-1).code, 200);
  assert.equal(replies.at(-1).body.surface.length, 1);
});

test("TriggerPadDetector holds occupied state when hand covers marker and scanDetector ignores non-red shadows", () => {
  const side = 48;
  const makeRgb = (r, g, b) => {
    const arr = new Uint8Array(side * side * 3);
    for (let i = 0; i < arr.length; i += 3) {
      arr[i] = r; arr[i + 1] = g; arr[i + 2] = b;
    }
    return arr;
  };
  const pasteSquare = (base, x0, y0, size, r, g, b) => {
    const copy = Uint8Array.from(base);
    for (let y = y0; y < y0 + size; y++) {
      for (let x = x0; x < x0 + size; x++) {
        const p = (y * side + x) * 3;
        copy[p] = r; copy[p + 1] = g; copy[p + 2] = b;
      }
    }
    return copy;
  };

  const emptyWhite = makeRgb(242, 246, 250);
  const redCube = pasteSquare(emptyWhite, 20, 20, 8, 210, 28, 34);
  const handSkinCoveringPad = makeRgb(198, 152, 128); // stationary hand covering entire pad!
  const darkSleeveCoveringPad = makeRgb(48, 52, 58);  // stationary dark sleeve covering pad!
  const cardCorner = pasteSquare(emptyWhite, 14, 14, 14, 52, 62, 74); // grey/dark card edge, NOT red!

  // 1. Main Turn Pad: covering placed red cube with hand for 3000ms MUST hold occupied (never false-clear or re-trigger!)
  const det = createTriggerPadDetector({ threshold: 0.24, occupyStableMs: 700, clearStableMs: 600 });
  det.observe(emptyWhite, 0);
  det.observe(redCube, 500);
  assert.equal(det.observe(redCube, 1400).state, "occupied");

  // Stationary hand covers red cube for 3000ms (5x clearStableMs!)
  for (const t of [2000, 2800, 3600, 5000]) {
    const h = det.observe(handSkinCoveringPad, t);
    assert.equal(h.state, "occupied", `Hand occlusion at t=${t} must NOT clear occupied pad`);
    assert.equal(h.changed, false);
    assert.equal(h.occluded, true);
  }
  // Dark sleeve covers pad too -> still holds occupied!
  assert.equal(det.observe(darkSleeveCoveringPad, 6200).state, "occupied");
  assert.equal(det.observe(darkSleeveCoveringPad, 7200).state, "occupied");

  // Hand moves away revealing the SAME red cube -> MUST NOT emit changed=true (no new turn triggered!)
  const back1 = det.observe(redCube, 7600);
  const back2 = det.observe(redCube, 8800);
  assert.equal(back1.state, "occupied");
  assert.equal(back1.changed, false);
  assert.equal(back2.state, "occupied");
  assert.equal(back2.changed, false);

  // Removing the red cube cleanly back to empty table DOES clear!
  det.observe(emptyWhite, 9200);
  assert.equal(det.observe(emptyWhite, 9600).pending, "empty");
  const clr = det.observe(emptyWhite, 10400);
  assert.equal(clr.changed, true);
  assert.equal(clr.state, "empty");

  // Stationary hand resting on an EMPTY pad must NEVER false-trigger occupied!
  for (const t of [11000, 12000, 13500]) {
    const r = det.observe(handSkinCoveringPad, t);
    assert.equal(r.state, "empty");
    assert.equal(r.changed, false);
  }

  // 2. Slide-to-Scan Pad (requireRedMarker=true): dark card corner / hand shadow NEVER triggers scan, red cube DOES!
  const scanDet = createTriggerPadDetector({ threshold: 0.24, occupyStableMs: 700, clearStableMs: 600, requireRedMarker: true });
  scanDet.observe(emptyWhite, 0);
  assert.equal(scanDet.observe(cardCorner, 500).state, "empty");
  assert.equal(scanDet.observe(cardCorner, 1800).state, "empty");
  assert.equal(scanDet.observe(handSkinCoveringPad, 2500).state, "empty");
  assert.equal(scanDet.observe(handSkinCoveringPad, 4000).state, "empty");
  scanDet.observe(redCube, 4500);
  const scanOcc = scanDet.observe(redCube, 5600);
  assert.equal(scanOcc.changed, true);
  assert.equal(scanOcc.state, "occupied");
});

test("Xeno AI routes require a connected camera to enable the AI option or activate Xeno Player", async () => {
  const replies = [];
  let camConnected = false;
  let visible = false;
  let enabled = false;
  let nextBody = {};
  const handler = createXenoAiRouteHandler({
    engine: {
      getPublicSnapshot: () => ({ supported: true, enabled, showInDashboard: visible, cameraConnected: camConnected }),
      setShowInDashboard: async (v) => { visible = v; return { supported: true, enabled, showInDashboard: visible, cameraConnected: camConnected }; },
      setEnabled: async (_b, v) => { enabled = v; return { supported: true, enabled, showInDashboard: visible, cameraConnected: camConnected }; },
    },
    providers: { getAccessReadiness: async () => ({ ready: true }) },
    credentialsStore: { getActiveProvider: () => "openai-api", getModel: () => "gpt-5.4" },
    getActiveBoardId: () => "nemesis-lockdown-b",
    isCameraConnected: () => camConnected,
    updateBoardXenoConfig: async () => {},
    parseJsonBody: async () => nextBody,
    sendJson: (_res, code, body) => replies.push({ code, body }),
  });

  const post = { method: "POST", headers: { host: "127.0.0.1:4173", origin: "http://127.0.0.1:4173" }, socket: { remoteAddress: "127.0.0.1" } };

  // Without camera: enabling visibility OR enabling Xeno returns 412 needsCamera=true!
  nextBody = { showInDashboard: true };
  await handler(post, {}, "/api/xeno-ai/ui-visibility", new URLSearchParams());
  assert.equal(replies.at(-1).code, 412);
  assert.equal(replies.at(-1).body.needsCamera, true);

  nextBody = { enabled: true };
  await handler(post, {}, "/api/xeno-ai/enable", new URLSearchParams());
  assert.equal(replies.at(-1).code, 412);
  assert.equal(replies.at(-1).body.needsCamera, true);

  // Turning OFF still works without camera
  nextBody = { showInDashboard: false };
  await handler(post, {}, "/api/xeno-ai/ui-visibility", new URLSearchParams());
  assert.equal(replies.at(-1).code, 200);

  // Once camera connects: both succeed with 200!
  camConnected = true;
  nextBody = { showInDashboard: true };
  await handler(post, {}, "/api/xeno-ai/ui-visibility", new URLSearchParams());
  assert.equal(replies.at(-1).code, 200);
  assert.equal(replies.at(-1).body.showInDashboard, true);

  nextBody = { enabled: true };
  await handler(post, {}, "/api/xeno-ai/enable", new URLSearchParams());
  assert.equal(replies.at(-1).code, 200);
  assert.equal(replies.at(-1).body.enabled, true);
});

test("TriggerPadDetector holds an unchanged red cube through severe auto-exposure dimming, projector tint shifts, off-center placement, holdOccupied, and glitch frames, then clears cleanly when removed", () => {
  const side = 48;
  const makeRgb = (r, g, b) => {
    const arr = new Uint8Array(side * side * 3);
    for (let i = 0; i < arr.length; i += 3) {
      arr[i] = r; arr[i + 1] = g; arr[i + 2] = b;
    }
    return arr;
  };
  const pasteCube = (base, x0, y0, size, r, g, b) => {
    const copy = Uint8Array.from(base);
    for (let y = y0; y < y0 + size; y++) {
      for (let x = x0; x < x0 + size; x++) {
        const p = (y * side + x) * 3;
        copy[p] = r; copy[p + 1] = g; copy[p + 2] = b;
      }
    }
    return copy;
  };

  // Dark tabletop surface with an off-center small 6x6 red cube near the edge (x=4, y=20)
  const emptyDark = makeRgb(34, 36, 42);
  const dimCubePlaced = pasteCube(emptyDark, 4, 20, 6, 92, 22, 24);
  // Severe -40% camera auto-exposure dimming when bright card renders next to pad (cube R drops to 54, below old 70 cutoff!)
  const severeAeDimEmpty = makeRgb(20, 21, 25);
  const severeAeDimCube = pasteCube(severeAeDimEmpty, 4, 20, 6, 54, 15, 16);
  // Warm projector spill across pad while cube stays put
  const warmSpillCube = pasteCube(makeRgb(50, 42, 40), 4, 20, 6, 102, 28, 26);

  const det = createTriggerPadDetector({
    threshold: 0.24,
    occupyStableMs: 700,
    clearStableMs: 1200,
    minClearFrames: 3,
  });

  // Learn empty baseline
  det.observe(emptyDark, 0);
  assert.equal(det.getState(), "empty");

  // Off-center red cube (x=4) triggers occupied reliably thanks to expanded inner ROI
  det.observe(dimCubePlaced, 500);
  const occ = det.observe(dimCubePlaced, 1300);
  assert.equal(occ.changed, true);
  assert.equal(occ.state, "occupied");

  // Severe -40% AE dimming while cube is UNCHANGED for 4 seconds must NEVER false-clear!
  for (const t of [1900, 2500, 3100, 3800, 4600, 5400]) {
    const res = det.observe(severeAeDimCube, t);
    assert.equal(res.state, "occupied", `Unchanged cube falsely cleared under AE dimming at t=${t}`);
    assert.equal(res.changed, false);
  }

  // Warm projector spill while cube is UNCHANGED must NEVER false-clear!
  for (const t of [6000, 6600, 7400]) {
    const res = det.observe(warmSpillCube, t);
    assert.equal(res.state, "occupied", `Unchanged cube falsely cleared under projector spill at t=${t}`);
    assert.equal(res.changed, false);
  }

  // holdOccupied=true during active scanning/thinking holds even if a single frame looks blank
  assert.equal(det.observe(emptyDark, 8000, { holdOccupied: true }).state, "occupied");
  assert.equal(det.observe(emptyDark, 9600, { holdOccupied: true }).state, "occupied");

  // Single/double glitch frames (< minClearFrames) must NOT clear
  assert.equal(det.observe(emptyDark, 10200).state, "occupied");
  assert.equal(det.observe(emptyDark, 11500).state, "occupied"); // only 2 frames < minClearFrames=3
  // Back to cube resets clear streak
  assert.equal(det.observe(dimCubePlaced, 12000).state, "occupied");

  // Actually removing the cube for >= clearStableMs AND >= 3 frames DOES clear cleanly!
  assert.equal(det.observe(emptyDark, 12600).state, "occupied");
  assert.equal(det.observe(emptyDark, 13200).state, "occupied");
  const cleared = det.observe(emptyDark, 14000);
  assert.equal(cleared.changed, true);
  assert.equal(cleared.state, "empty");
});

test("GET /api/xeno-ai/thoughts gates on allowThoughtViewer opt-in and serves sanitized thoughts when enabled", async () => {
  const replies = [];
  let allowThoughts = false;
  const sampleEntries = [
    {
      timestamp: "2026-12-10T19:30:00.000Z",
      eventType: "turn_decision",
      matchId: "m1",
      round: 1,
      turnNumber: 1,
      action: "play_card",
      mode: "attack",
      thoughtProcess: "Ambushes isolated Scout in room 014.",
      tacticalMemory: "Scout is wounded in 014.",
    },
  ];
  const handler = createXenoAiRouteHandler({
    engine: {
      getPublicSnapshot: () => ({ supported: true, enabled: true, showInDashboard: true, allowThoughtViewer: allowThoughts }),
      isThoughtViewerAllowed: () => allowThoughts,
      setAllowThoughtViewer: async (v) => {
        allowThoughts = Boolean(v);
        return { supported: true, enabled: true, showInDashboard: true, allowThoughtViewer: allowThoughts };
      },
      getThoughts: async ({ matchId }) => ({
        entries: matchId ? sampleEntries.filter(e => e.matchId === matchId) : sampleEntries,
      }),
    },
    providers: {},
    credentialsStore: { getActiveProvider: () => "codex-cli", getModel: () => "gpt-5.4" },
    getActiveBoardId: () => "nemesis-lockdown-a",
    updateBoardXenoConfig: async () => {},
    parseJsonBody: async () => ({ boardId: "nemesis-lockdown-a", allowThoughtViewer: true }),
    sendJson: (_res, code, body) => replies.push({ code, body }),
  });

  const remoteGet = { method: "GET", headers: { host: "192.168.0.16:4173" }, socket: { remoteAddress: "192.168.0.50" } };
  // Disabled by default -> returns allowed: false and empty entries
  await handler(remoteGet, {}, "/api/xeno-ai/thoughts", new URLSearchParams("matchId=m1"));
  assert.equal(replies.at(-1).code, 200);
  assert.equal(replies.at(-1).body.allowed, false);
  assert.deepEqual(replies.at(-1).body.entries, []);

  // Enable allowThoughtViewer via POST /api/xeno-ai/ui-visibility (even without camera check firing)
  const postReq = { method: "POST", headers: { host: "127.0.0.1:4173", origin: "http://127.0.0.1:4173" }, socket: { remoteAddress: "127.0.0.1" } };
  await handler(postReq, {}, "/api/xeno-ai/ui-visibility", new URLSearchParams());
  assert.equal(replies.at(-1).code, 200);
  assert.equal(replies.at(-1).body.allowThoughtViewer, true);

  // Now GET /api/xeno-ai/thoughts works even from LAN Dashboard tablet!
  await handler(remoteGet, {}, "/api/xeno-ai/thoughts", new URLSearchParams("matchId=m1"));
  assert.equal(replies.at(-1).code, 200);
  assert.equal(replies.at(-1).body.allowed, true);
  assert.equal(replies.at(-1).body.entries.length, 1);
  assert.equal(replies.at(-1).body.entries[0].thoughtProcess, "Ambushes isolated Scout in room 014.");
});

test("buildCameraProjectionHomographies recovers rotated 180-deg ceiling camera -> projector & board mappings", () => {
  // Simulate 180-degree rotated ceiling camera where:
  // camX = 0.90 - 0.80 * px, camY = 0.88 - 0.76 * py
  const makeVert = (px, py) => [0.90 - 0.80 * px, 0.88 - 0.76 * py, px, py];
  const surface = [
    [makeVert(0.1, 0.1), makeVert(0.9, 0.1), makeVert(0.9, 0.9)],
    [makeVert(0.1, 0.1), makeVert(0.9, 0.9), makeVert(0.1, 0.9)],
  ];
  const gridRemap = (u, v) => ({ x: 0.25 + u * 0.55, y: 0.15 + v * 0.70 });
  const proj = buildCameraProjectionHomographies({ surface, gridRemap, camWidth: 1920, camHeight: 1080, boardAspect: 1.5 });
  assert.ok(proj && proj.camToProjH && proj.camToBoardH);

  // Verify inverse maps rotated camera coordinate right back to projector [0.85, 0.40]
  const testCamX = 0.90 - 0.80 * 0.85;
  const testCamY = 0.88 - 0.76 * 0.40;
  const outProj = applyHomography2D(proj.camToProjH, testCamX, testCamY);
  assert.ok(Math.abs(outProj[0] - 0.85) < 1e-4);
  assert.ok(Math.abs(outProj[1] - 0.40) < 1e-4);

  // And maps cleanly to board space u = (0.85 - 0.25) / 0.55 > 1.0 (off-board right margin!)
  const outBoard = applyHomography2D(proj.camToBoardH, testCamX, testCamY);
  assert.ok(Math.abs(outBoard[0] - (0.85 - 0.25) / 0.55) < 1e-3);
  assert.ok(outBoard[0] > 1.0);

  // Standalone fitHomography2D sanity check
  const H = fitHomography2D([
    { srcX: 0, srcY: 0, dstX: 0.2, dstY: 0.1 },
    { srcX: 1, srcY: 0, dstX: 0.8, dstY: 0.1 },
    { srcX: 1, srcY: 1, dstX: 0.8, dstY: 0.9 },
    { srcX: 0, srcY: 1, dstX: 0.2, dstY: 0.9 },
  ]);
  const pt = applyHomography2D(H, 0.5, 0.5);
  assert.ok(Math.abs(pt[0] - 0.5) < 1e-5 && Math.abs(pt[1] - 0.5) < 1e-5);
});

test("findOffBoardInterestRegions ignores blank table, board & HUD interiors, and detects off-board player sheets & new wounds", () => {
  const W = 96;
  const H = 54;
  const makeTable = (base = 175) => {
    const buf = new Uint8Array(W * H * 3);
    for (let i = 0; i < buf.length; i += 3) {
      buf[i] = base;
      buf[i + 1] = base - 4;
      buf[i + 2] = base - 8;
    }
    return buf;
  };
  const boardQuad = [[0.24, 0.12], [0.76, 0.12], [0.76, 0.88], [0.24, 0.88]];
  const hudQuad = [[0.03, 0.12], [0.22, 0.12], [0.22, 0.88], [0.03, 0.88]];

  // 1. Uniform blank table produces zero off-board hotspots
  const blank = makeTable(180);
  assert.deepEqual(
    findOffBoardInterestRegions(blank, null, W, H, { excludeQuads: [boardQuad, hudQuad] }),
    [],
  );

  // 2. High-contrast printed artwork INSIDE board & HUD + one real player board on the RIGHT (x=0.81..0.95, y=0.32..0.68)
  const frame1 = makeTable(180);
  const paintChecker = (buf, x0, y0, x1, y1, colorA, colorB) => {
    for (let y = Math.floor(y0 * H); y < Math.floor(y1 * H); y++) {
      for (let x = Math.floor(x0 * W); x < Math.floor(x1 * W); x++) {
        const col = ((x + y) & 1) ? colorA : colorB;
        const p = (y * W + x) * 3;
        buf[p] = col[0];
        buf[p + 1] = col[1];
        buf[p + 2] = col[2];
      }
    }
  };
  paintChecker(frame1, 0.30, 0.25, 0.70, 0.75, [20, 40, 80], [230, 210, 180]); // inside board -> MUST BE EXCLUDED
  paintChecker(frame1, 0.06, 0.25, 0.19, 0.75, [10, 10, 15], [240, 60, 80]);   // inside HUD -> MUST BE EXCLUDED
  paintChecker(frame1, 0.81, 0.32, 0.95, 0.68, [25, 35, 55], [225, 195, 120]); // player board on right -> DETECTED!

  const spots1 = findOffBoardInterestRegions(frame1, null, W, H, { excludeQuads: [boardQuad, hudQuad] });
  assert.equal(spots1.length, 1, `Expected 1 off-board player-board cluster, got ${JSON.stringify(spots1)}`);
  assert.ok(spots1[0].cx > 0.78, `Expected cluster on right table margin, got cx=${spots1[0].cx}`);
  assert.equal(spots1[0].changed, false);
  assert.equal(spots1[0].label, undefined, "Generic off-board regions must not emit filler text labels");

  // 3. Next turn: global exposure drops by -18 AND player places red wound markers on a second board at bottom-right (0.81..0.95, 0.72..0.92)
  const frame2 = Uint8Array.from(frame1, v => Math.max(0, v - 18));
  paintChecker(frame2, 0.81, 0.74, 0.95, 0.92, [220, 28, 32], [185, 35, 35]);

  const spots2 = findOffBoardInterestRegions(frame2, frame1, W, H, { excludeQuads: [boardQuad, hudQuad] });
  assert.ok(spots2.length >= 1);
  assert.equal(spots2[0].changed, true, "Newly changed player-board region must rank #1 with changed=true");
  assert.equal(spots2[0].label, undefined, "Changed generic regions must NOT emit TABLETOP ACTIVITY text");
  assert.ok(spots2[0].cy > 0.62, `Expected changed spot in lower-right region, got cy=${spots2[0].cy}`);
});

test("Hardened TriggerPadDetector (requireRedMarker + minOccupyFrames) rejects neutral shadows, flickering/static red edge bleed, thin bezel strips, and giant red occlusions while detecting real red cubes cleanly", () => {
  const side = 48;
  const makeRgb = (r, g, b) => {
    const arr = new Uint8Array(side * side * 3);
    for (let i = 0; i < arr.length; i += 3) {
      arr[i] = r; arr[i + 1] = g; arr[i + 2] = b;
    }
    return arr;
  };
  const paintRect = (base, x0, y0, w, h, r, g, b) => {
    const copy = Uint8Array.from(base);
    for (let y = y0; y < y0 + h; y++) {
      for (let x = x0; x < x0 + w; x++) {
        const p = (y * side + x) * 3;
        copy[p] = r; copy[p + 1] = g; copy[p + 2] = b;
      }
    }
    return copy;
  };

  const emptyWhite = makeRgb(240, 242, 245);
  // Empty surface with a pulsing/static red projector artifact on top-left corner inside the margin (x=6..13, y=6..10)
  const emptyWithStaticRedA = paintRect(emptyWhite, 6, 6, 8, 5, 245, 25, 35);
  const emptyWithStaticRedB = paintRect(emptyWhite, 6, 6, 8, 5, 220, 40, 48);
  const emptyWithFlicker = paintRect(emptyWhite, 6, 6, 8, 5, 255, 18, 28);

  // Neutral dark 6x6 shadow in center -> MUST NEVER trigger when requireRedMarker=true!
  const neutralShadow = paintRect(emptyWithStaticRedA, 20, 20, 6, 6, 175, 178, 182);
  // Thin 2px red bezel strip hugging the inner margin edge (x=5..42, y=5..6) -> MUST be rejected!
  const thinRedBezel = paintRect(emptyWithStaticRedA, 5, 5, 34, 2, 235, 25, 35);
  // Giant red card/sleeve covering >55% of the interior -> MUST be treated as occlusion, NOT a cube!
  const giantRedCard = paintRect(emptyWithStaticRedA, 5, 5, 36, 30, 215, 28, 34);
  // Genuine 7x7 red damage cube placed in center -> MUST trigger cleanly after minOccupyFrames=2 & occupyStableMs!
  const realRedCube = paintRect(emptyWithStaticRedA, 20, 20, 7, 7, 215, 28, 34);

  const det = createTriggerPadDetector({
    threshold: 0.32,
    occupyStableMs: 900,
    clearStableMs: 900,
    minOccupyFrames: 2,
    minClearFrames: 3,
    calibrationFrames: 3,
    requireRedMarker: true,
  });

  // 1. Multi-frame calibration learns empty surface + masks static/flickering red corner pixels
  det.resetBaseline({ settleDelayMs: 2000, nowMs: 0 });
  assert.equal(det.observe(realRedCube, 1000).calibrating, true);
  assert.equal(det.observe(emptyWithStaticRedA, 2100).calibrating, true);
  assert.equal(det.observe(emptyWithStaticRedB, 2500).calibrating, true);
  const ready = det.observe(emptyWithStaticRedA, 2900);
  assert.equal(ready.calibrating, false);
  assert.equal(ready.state, "empty");
  assert.ok(ready.maskedPixels >= 40, `Expected static red pixels masked, got ${ready.maskedPixels}`);

  // 2. Pulsing red corner, neutral shadow, thin bezel strip, and giant red card all NEVER false-trigger!
  for (const [label, frame] of [
    ["flicker", emptyWithFlicker],
    ["shadow", neutralShadow],
    ["thinBezel", thinRedBezel],
    ["giantRedCard", giantRedCard],
  ]) {
    det.observe(frame, 3500);
    const res = det.observe(frame, 5000);
    assert.equal(res.state, "empty", `Case ${label} must NEVER trigger occupied`);
    assert.equal(res.changed, false);
  }
  assert.equal(det.observe(giantRedCard, 5500).occluded, true);

  // 3. Single glitch frame of red cube followed by empty does NOT trigger occupied (minOccupyFrames=2!)
  assert.equal(det.observe(realRedCube, 6000).state, "empty");
  assert.equal(det.observe(emptyWithStaticRedA, 6500).state, "empty");

  // 4. Genuine sustained red cube (2+ frames & >= 900ms) triggers occupied cleanly!
  const p1 = det.observe(realRedCube, 7000);
  assert.equal(p1.pending, "occupied");
  assert.equal(p1.state, "empty");
  assert.ok(p1.redPixels >= 40);
  const p2 = det.observe(realRedCube, 7500); // 2nd frame, only 500ms < 900ms
  assert.equal(p2.state, "empty");
  const occ = det.observe(realRedCube, 8100); // >= 2 frames & 1100ms >= 900ms
  assert.equal(occ.changed, true);
  assert.equal(occ.state, "occupied");

  // 5. Removing the cube clears cleanly after 3 frames & 900ms
  assert.equal(det.observe(emptyWithStaticRedA, 8600).state, "occupied");
  assert.equal(det.observe(emptyWithStaticRedA, 9100).state, "occupied");
  const clr = det.observe(emptyWithStaticRedA, 9700);
  assert.equal(clr.changed, true);
  assert.equal(clr.state, "empty");
});

test("POST /api/xeno-ai/config persists excludeMetamorphosis house rule and triggers live engine sync", async () => {
  const replies = [];
  let savedPatch = null;
  let boardChangedCalls = 0;
  const handler = createXenoAiRouteHandler({
    engine: {
      getPublicSnapshot: () => ({ supported: true, enabled: true, config: { excludeMetamorphosis: Boolean(savedPatch?.excludeMetamorphosis) } }),
      onBoardChanged: () => { boardChangedCalls += 1; },
    },
    providers: {},
    credentialsStore: {},
    getActiveBoardId: () => "nemesis-board-a",
    updateBoardXenoConfig: async (_boardId, patch) => { savedPatch = patch; },
    parseJsonBody: async () => ({ boardId: "nemesis-board-a", excludeMetamorphosis: true }),
    sendJson: (_res, code, body) => replies.push({ code, body }),
  });
  const req = {
    method: "POST",
    headers: { host: "127.0.0.1:4173", origin: "http://127.0.0.1:4173" },
    socket: { remoteAddress: "127.0.0.1" },
  };
  await handler(req, {}, "/api/xeno-ai/config", new URLSearchParams());
  assert.equal(replies.at(-1).code, 200);
  assert.equal(savedPatch?.excludeMetamorphosis, true);
  assert.equal(boardChangedCalls, 1);
});

test("detectOffBoardPlayerBoardCrops detects Character Boards around rectangular & round tables at arbitrary continuous angles, excludes HUD, and stays upright under rotated cameras", () => {
  const angularDiffDeg = (a, b) => {
    let d = ((a - b + 540) % 360) - 180;
    return Math.abs(d);
  };

  // Helper: paint an oriented high-contrast printed Character Board centered at isotropic (cxIso, cyIso)
  // with long-axis angle `thetaDeg` (so upright rotation needed is `-thetaDeg` modulo 360)
  const paintOrientedBoard = (rgb, W, H, cxIso, cyIso, bwIso, bhIso, thetaDeg) => {
    const aspect = W / H;
    const rad = (thetaDeg * Math.PI) / 180;
    const cosT = Math.cos(rad), sinT = Math.sin(rad);
    for (let y = 0; y < H; y++) {
      const iy = (y + 0.5) / H;
      for (let x = 0; x < W; x++) {
        const ix = ((x + 0.5) / W) * aspect;
        const dx = ix - cxIso;
        const dy = iy - cyIso;
        const u = dx * cosT + dy * sinT;
        const v = -dx * sinT + dy * cosT;
        if (Math.abs(u) <= bwIso / 2 && Math.abs(v) <= bhIso / 2) {
          const p = (y * W + x) * 3;
          // High-contrast printed cardboard pattern (alternating dark charcoal & light text/icons)
          const checker = (Math.floor((u + bwIso) * 90) + Math.floor((v + bhIso) * 90)) % 2 === 0;
          const val = checker ? 38 : 104;
          rgb[p] = val; rgb[p + 1] = val + 5; rgb[p + 2] = val + 10;
        }
      }
    }
  };

  // --- Scenario 1: Rectangular table (horizontal + sideways boards + projected HUD exclusion) ---
  const W = 160, H = 90;
  const aspect = W / H;
  const rgb = new Uint8Array(W * H * 3).fill(218);
  const boardQuad = [[0.26, 0.22], [0.74, 0.22], [0.74, 0.76], [0.26, 0.76]];
  const hudQuad = [[0.78, 0.26], [0.97, 0.26], [0.97, 0.72], [0.78, 0.72]];
  // Physical board scale: w = 0.48*1.778 = 0.853, h = 0.54 -> cmIso ~ 0.0099 -> Character Board ~ 0.18 x 0.12
  const bw = 0.18, bh = 0.12;
  // 1. Top-left board (slightly tilted -12 deg around 180 -> theta = 168 deg -> rot = -168 deg)
  paintOrientedBoard(rgb, W, H, 0.14 * aspect, 0.14, bw, bh, 168);
  // 2. Mid-left sideways board (facing right -> theta = +90 deg -> rot = -90 deg)
  paintOrientedBoard(rgb, W, H, 0.11 * aspect, 0.50, bw, bh, 90);
  // 3. Bottom-left board (upright -> theta = 0 deg -> rot = 0 deg)
  paintOrientedBoard(rgb, W, H, 0.14 * aspect, 0.86, bw, bh, 0);
  // 4. Inside projected HUD quad on the right -> MUST be excluded!
  paintOrientedBoard(rgb, W, H, 0.87 * aspect, 0.50, bw, bh, -90);

  const crops = detectOffBoardPlayerBoardCrops(rgb, W, H, { boardQuad, hudQuad, maxBoards: 6, aspect });
  const byLabel = Object.fromEntries(crops.map(c => [c.label, c]));

  assert.ok(byLabel["TOP-LEFT"], "Must detect top-left player board");
  assert.ok(angularDiffDeg(byLabel["TOP-LEFT"].rotationDeg, -168) <= 6, `Expected ~-168°, got ${byLabel["TOP-LEFT"].rotationDeg}°`);
  assert.ok(byLabel["LEFT"], "Must detect mid-left sideways player board");
  assert.ok(angularDiffDeg(byLabel["LEFT"].rotationDeg, -90) <= 6, `Expected ~-90°, got ${byLabel["LEFT"].rotationDeg}°`);
  assert.ok(byLabel["BOTTOM-LEFT"], "Must detect bottom-left upright player board");
  assert.ok(angularDiffDeg(byLabel["BOTTOM-LEFT"].rotationDeg, 0) <= 6, `Expected ~0°, got ${byLabel["BOTTOM-LEFT"].rotationDeg}°`);
  assert.equal(byLabel["RIGHT"], undefined, "Must exclude projected Xeno HUD area");

  // --- Scenario 2: Round table with 5 players at arbitrary non-cardinal continuous angles ---
  const roundRgb = new Uint8Array(W * H * 3);
  // Dark floor outside the round table + warm cream round tabletop in the middle
  for (let y = 0; y < H; y++) {
    const iy = (y + 0.5) / H;
    for (let x = 0; x < W; x++) {
      const ix = ((x + 0.5) / W) * aspect;
      const inTable = Math.hypot(ix - 0.5 * aspect, iy - 0.5) <= 0.49;
      const p = (y * W + x) * 3;
      roundRgb[p] = inTable ? 216 : 36;
      roundRgb[p + 1] = inTable ? 205 : 32;
      roundRgb[p + 2] = inTable ? 186 : 28;
    }
  }
  const rBoardQuad = [[0.35, 0.32], [0.65, 0.32], [0.65, 0.68], [0.35, 0.68]];
  const rBw = 0.125, rBh = 0.083;
  // 5 round-table seats at arbitrary continuous angles around the circle (including TOP & BOTTOM & 45-deg diagonals!)
  const seats = [
    { azDeg: -135, jitter: 5 },  // TOP-LEFT diagonal (~-140 deg upright rot)
    { azDeg: -50, jitter: -4 },  // TOP-RIGHT diagonal (~+144 deg upright rot)
    { azDeg: 36, jitter: 6 },    // BOTTOM-RIGHT diagonal (~+48 deg upright rot)
    { azDeg: 95, jitter: -3 },   // BOTTOM (~-2 deg upright rot)
    { azDeg: 170, jitter: 4 },   // LEFT (~-84 deg upright rot)
  ];
  const expectedSeats = [];
  for (const s of seats) {
    const az = (s.azDeg * Math.PI) / 180;
    const cxIso = 0.5 * aspect + Math.cos(az) * 0.37;
    const cyIso = 0.5 + Math.sin(az) * 0.37;
    const thetaDeg = s.azDeg - 90 + s.jitter; // long axis tangent to circle, top edge facing board center!
    let expRot = -thetaDeg;
    while (expRot <= -180) expRot += 360;
    while (expRot > 180) expRot -= 360;
    paintOrientedBoard(roundRgb, W, H, cxIso, cyIso, rBw, rBh, thetaDeg);
    expectedSeats.push({ cx: cxIso / aspect, cy: cyIso, expRot });
  }

  const roundCrops = detectOffBoardPlayerBoardCrops(roundRgb, W, H, { boardQuad: rBoardQuad, maxBoards: 6, aspect });
  assert.equal(roundCrops.length, 5, `Expected all 5 round-table boards, got ${roundCrops.length}`);
  for (const exp of expectedSeats) {
    const match = roundCrops.find(c => Math.hypot((c.cx - exp.cx) * aspect, c.cy - exp.cy) < 0.06);
    assert.ok(match, `Missing round-table board near (${exp.cx.toFixed(2)}, ${exp.cy.toFixed(2)})`);
    assert.ok(
      angularDiffDeg(match.rotationDeg, exp.expRot) <= 8,
      `Round-table angle mismatch at (${exp.cx.toFixed(2)}, ${exp.cy.toFixed(2)}): expected ${exp.expRot.toFixed(1)}°, got ${match.rotationDeg}°`,
    );
  }

  // --- Scenario 3: 180-degree physically rotated ceiling camera (rotate whole image 180 deg!) ---
  const rot180Rgb = new Uint8Array(W * H * 3);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const src = ((H - 1 - y) * W + (W - 1 - x)) * 3;
      const dst = (y * W + x) * 3;
      rot180Rgb[dst] = roundRgb[src];
      rot180Rgb[dst + 1] = roundRgb[src + 1];
      rot180Rgb[dst + 2] = roundRgb[src + 2];
    }
  }
  const rot180Quad = rBoardQuad.map(([nx, ny]) => [1 - nx, 1 - ny]);
  const rot180Crops = detectOffBoardPlayerBoardCrops(rot180Rgb, W, H, { boardQuad: rot180Quad, maxBoards: 6, aspect });
  assert.equal(rot180Crops.length, 5, "Must still detect all 5 boards under a 180-deg rotated ceiling camera");
  for (const exp of expectedSeats) {
    const rx = 1 - exp.cx, ry = 1 - exp.cy;
    let expRot180 = exp.expRot + 180;
    while (expRot180 <= -180) expRot180 += 360;
    while (expRot180 > 180) expRot180 -= 360;
    const match = rot180Crops.find(c => Math.hypot((c.cx - rx) * aspect, c.cy - ry) < 0.06);
    assert.ok(match, `Missing 180-deg rotated camera board near (${rx.toFixed(2)}, ${ry.toFixed(2)})`);
    assert.ok(
      angularDiffDeg(match.rotationDeg, expRot180) <= 8,
      `180-deg camera rotation mismatch: expected ${expRot180.toFixed(1)}°, got ${match.rotationDeg}°`,
    );
  }
});
