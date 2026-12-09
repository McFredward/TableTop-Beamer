import test from "node:test";
import assert from "node:assert/strict";
import { projectorPointOnCamera, cameraPointOnProjector } from "../src/app/lib/domain/projection-objects.js";
import {
  createTriggerPadDetector,
  hudSubRectCorners,
  mapProjectorRectToCamera,
  summarizeBoardDetections,
} from "../src/app/runtime/vision/xeno-trigger-observer.js";
import { createXenoAiRouteHandler } from "../src/server/xeno-ai-routes.mjs";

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
