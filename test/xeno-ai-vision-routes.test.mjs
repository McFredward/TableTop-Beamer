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
