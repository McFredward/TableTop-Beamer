import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  detectAndTrackFiguresFromFrames,
  snapStandardBaseRadiusIn,
  computeLocalPatchMotionMad,
} from "../src/app/runtime/vision/table-object-scanner.js";
import {
  computeQuadToUnitHomography,
  createBaseSegVision,
  mapCameraNormToBoardNorm,
  projectDetectionsToBoard,
} from "../src/server/base-seg-vision.mjs";

function makeFrame(w, h, [r, g, b]) {
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = 255;
  }
  return { width: w, height: h, rgba };
}

function drawCircle(frame, cx, cy, r, [rC, gC, bC]) {
  const { width: w, height: h, rgba } = frame;
  const r2 = r * r;
  for (let y = Math.max(0, Math.floor(cy - r)); y <= Math.min(h - 1, Math.ceil(cy + r)); y++) {
    for (let x = Math.max(0, Math.floor(cx - r)); x <= Math.min(w - 1, Math.ceil(cx + r)); x++) {
      if ((x - cx) ** 2 + (y - cy) ** 2 <= r2) {
        const o = (y * w + x) * 4;
        rgba[o] = rC; rgba[o + 1] = gC; rgba[o + 2] = bC; rgba[o + 3] = 255;
      }
    }
  }
}

test("Stage 1: Zero-jitter Stillness Lock freezes position, radius & facing under camera noise; unlocks cleanly on real move", () => {
  const W = 592;
  const H = 317;
  const physicalSize = { width: 59.2, height: 31.7, unit: "in" }; // 10 px/in
  const ref = makeFrame(W, H, [152, 156, 154]);
  const live1 = makeFrame(W, H, [154, 158, 155]);
  // Two dark 50mm (~1.97", r=9.85px) miniatures
  drawCircle(live1, 180, 150, 10, [30, 34, 38]);
  drawCircle(live1, 410, 185, 10, [28, 32, 36]);

  const init = detectAndTrackFiguresFromFrames(ref, live1, {
    physicalSize,
    suppressProjectedOverlays: true,
    snapStandardBases: true,
  });
  assert.equal(init.length, 2, "Initial scan detects both miniatures");

  // Simulate 6 stationary frames with +/-4 RGB sensor noise + slight bright projected ring flicker
  let prevFigs = init;
  let prevLive = live1;
  for (let step = 1; step <= 6; step++) {
    const noisy = { width: W, height: H, rgba: new Uint8ClampedArray(live1.rgba.length) };
    for (let i = 0; i < live1.rgba.length; i += 4) {
      const n = ((i * 2654435761 + step * 1013904223) >>> 24) % 9 - 4;
      noisy.rgba[i] = Math.max(0, Math.min(255, live1.rgba[i] + n));
      noisy.rgba[i + 1] = Math.max(0, Math.min(255, live1.rgba[i + 1] + n));
      noisy.rgba[i + 2] = Math.max(0, Math.min(255, live1.rgba[i + 2] + n));
      noisy.rgba[i + 3] = 255;
    }
    const tracked = detectAndTrackFiguresFromFrames(ref, noisy, {
      physicalSize,
      previousFigures: prevFigs,
      previousLiveFrame: prevLive,
      suppressProjectedOverlays: true,
      lockStationary: true,
      snapStandardBases: true,
    });
    assert.equal(tracked.length, 2);
    for (const orig of init) {
      const cur = tracked.find(f => f.id === orig.id);
      assert.ok(cur, `Figure ${orig.id} must remain tracked`);
      assert.deepEqual(cur.position, orig.position, "Stationary miniature position must have 0.00 mm jitter");
      assert.equal(cur.baseRadius, orig.baseRadius, "Stationary miniature baseRadius must remain 100% frozen");
      assert.equal(cur.facingDeg, orig.facingDeg, "Stationary miniature facingDeg must remain 100% frozen");
    }
    prevFigs = tracked;
    prevLive = noisy;
  }

  // Now move left miniature by +6 inches (+60 px) while right miniature stays still!
  // Also lock left mini's baseRadius explicitly to 40mm (0.787 in) and verify move preserves the lock!
  const leftIdx = prevFigs.findIndex(f => f.position[0] < 0.5);
  const rightIdx = prevFigs.findIndex(f => f.position[0] >= 0.5);
  prevFigs[leftIdx] = { ...prevFigs[leftIdx], baseRadius: 0.787, baseRadiusLocked: true };
  const moved = makeFrame(W, H, [154, 158, 155]);
  drawCircle(moved, 240, 150, 10, [30, 34, 38]); // moved +60px right!
  drawCircle(moved, 410, 185, 10, [28, 32, 36]); // untouched!

  const madMoved = computeLocalPatchMotionMad(prevLive, moved, ref, prevFigs[leftIdx].position, 1.0, physicalSize);
  const madStill = computeLocalPatchMotionMad(prevLive, moved, ref, prevFigs[rightIdx].position, 1.0, physicalSize);
  assert.ok(madMoved.mad > 8, `Moved mini patch MAD should exceed motion threshold, got ${madMoved.mad.toFixed(2)}`);
  assert.ok(madStill.mad < 6.5, `Still mini patch MAD should stay below motion threshold, got ${madStill.mad.toFixed(2)}`);

  const afterMove = detectAndTrackFiguresFromFrames(ref, moved, {
    physicalSize,
    previousFigures: prevFigs,
    previousLiveFrame: prevLive,
    suppressProjectedOverlays: true,
    lockStationary: true,
  });
  const m1 = afterMove.find(f => f.id === prevFigs[leftIdx].id);
  const m2 = afterMove.find(f => f.id === prevFigs[rightIdx].id);
  assert.ok(Math.abs(m1.position[0] - 240 / W) < 0.02, `Moved mini must track to new x≈0.405, got ${m1.position[0]}`);
  assert.equal(m1.baseRadius, 0.787, "User-locked baseRadius must stay locked across movement");
  assert.deepEqual(m2.position, prevFigs[rightIdx].position, "Unmoved mini must stay 100% frozen while neighbor moves");
});

test("Stage 1 & 2: Standard base size snapping + ONNX base detections fusion", () => {
  // Standard tabletop bases: 32mm (r=0.630"), 40mm (r=0.787"), 50mm (r=0.984")
  assert.ok(Math.abs(snapStandardBaseRadiusIn(0.61) * 2 * 25.4 - 32.0) < 0.1);
  assert.ok(Math.abs(snapStandardBaseRadiusIn(0.95) * 2 * 25.4 - 50.0) < 0.1);
  // Out-of-tolerance huge tank radius stays untouched
  assert.equal(snapStandardBaseRadiusIn(2.85), 2.85);

  // ONNX base detection fusion works even on unpainted white-on-white mini where pure diff sees nothing!
  const W = 440;
  const H = 300;
  const physicalSize = { width: 44, height: 30, unit: "in" };
  const blank = makeFrame(W, H, [220, 220, 220]);
  const fused = detectAndTrackFiguresFromFrames(blank, blank, {
    physicalSize,
    snapStandardBases: true,
    onnxBaseDetections: [
      { cx: 0.312, cy: 0.485, rxIn: 0.96, ryIn: 0.98, radiusIn: 0.97, conf: 0.93 },
      { cx: 0.684, cy: 0.562, rxIn: 0.62, ryIn: 0.64, radiusIn: 0.63, conf: 0.89 },
    ],
  });
  assert.equal(fused.length, 2, "ONNX base detections must be fused cleanly even with zero diff");
  assert.ok(Math.abs(fused[0].position[0] - 0.312) < 1e-4);
  assert.ok(Math.abs(fused[0].baseRadius * 2 * 25.4 - 50.0) < 0.2, "50mm base snaps cleanly");
  assert.ok(Math.abs(fused[1].baseRadius * 2 * 25.4 - 32.0) < 0.2, "32mm base snaps cleanly");
});

test("Stage 2 Server Mapper: nonlinear camera->projector->board inverse maps exact bases & radii", () => {
  // Simple identity homography & synthetic 2x2 grid + 2-triangle surface covering [0.1..0.9] -> [0..1]
  const H = computeQuadToUnitHomography([[100, 50], [900, 50], [900, 550], [100, 550]]);
  assert.ok(H && H.length === 3);

  const surface = [
    [[0.1, 0.1, 0.0, 0.0], [0.9, 0.1, 1.0, 0.0], [0.9, 0.9, 1.0, 1.0]],
    [[0.1, 0.1, 0.0, 0.0], [0.9, 0.9, 1.0, 1.0], [0.1, 0.9, 0.0, 1.0]],
  ];
  const grid = {
    srcXs: [0, 1],
    srcYs: [0, 1],
    points: [
      { row: 0, col: 0, x: 0, y: 0 },
      { row: 0, col: 1, x: 1, y: 0 },
      { row: 1, col: 0, x: 0, y: 1 },
      { row: 1, col: 1, x: 1, y: 1 },
    ],
  };
  const mid = mapCameraNormToBoardNorm(0.5, 0.5, grid, surface);
  assert.ok(mid && Math.abs(mid[0] - 0.5) < 1e-6 && Math.abs(mid[1] - 0.5) < 1e-6);

  const projected = projectDetectionsToBoard([
    {
      cx: 0.5,
      cy: 0.5,
      polyNorm: [
        [0.5 + 0.02, 0.5],
        [0.5, 0.5 + 0.02],
        [0.5 - 0.02, 0.5],
        [0.5, 0.5 - 0.02],
      ],
      conf: 0.91,
    },
  ], grid, surface, 40, 40);
  assert.equal(projected.length, 1);
  assert.ok(Math.abs(projected[0].cx - 0.5) < 1e-4);
  assert.ok(Math.abs(projected[0].radiusIn - 1.0) < 0.02, `Expected 1.0" radius, got ${projected[0].radiusIn}`);
});

test("Manual Align Unsaved on /output/ race-condition fix: coalescing queue + no premature localStorage dirty broadcast", () => {
  const persistSrc = fs.readFileSync(
    path.join(process.cwd(), "src/app/runtime/viewport/runtime-projection-profile-persistence.js"),
    "utf8",
  );
  assert.match(
    persistSrc,
    /_alignModeDirtyQueuedValue\s*=\s*want/,
    "_postAlignModeDirtyToServer must queue latest dirty state instead of silently dropping false while true is in-flight",
  );
  assert.match(
    persistSrc,
    /if\s*\(!ctx\?\.alignModeDirtyEndpoint\)/,
    "profile-persistence init must skip premature localStorage dirty recompute on /output/ thin loader",
  );
  const loaderSrc = fs.readFileSync(
    path.join(process.cwd(), "src/app/runtime/output-receiver/output-align-mode-loader.js"),
    "utf8",
  );
  const earlyCaptureMatches = loaderSrc.match(/PERSIST_EARLY\?\.captureRemoteBaseline/g) || [];
  assert.ok(
    earlyCaptureMatches.length >= 2,
    "output-align-mode-loader must capture remote baseline immediately after W4 grid seeding before yielding",
  );
});

test("Stage 2 Fusion Guard: rejects projected hollow white ghost rings while keeping real physical bases", () => {
  const W = 440;
  const H = 300;
  const physicalSize = { width: 44, height: 30, unit: "in" };
  const ref = makeFrame(W, H, [170, 172, 170]);
  const live = makeFrame(W, H, [170, 172, 170]);
  // Real dark miniature base on the left
  drawCircle(live, 130, 140, 10, [30, 32, 36]);
  // Purely projected bright white ring on the right (brighter than table, zero physical darkness)
  drawCircle(live, 300, 180, 10, [242, 245, 248]);
  drawCircle(live, 300, 180, 7, [172, 174, 172]);

  const fused = detectAndTrackFiguresFromFrames(ref, live, {
    physicalSize,
    suppressProjectedOverlays: true,
    snapStandardBases: true,
    onnxBaseDetections: [
      { cx: 130 / W, cy: 140 / H, rxIn: 0.98, ryIn: 0.98, radiusIn: 0.98, conf: 0.84 },
      { cx: 300 / W, cy: 180 / H, rxIn: 0.80, ryIn: 0.80, radiusIn: 0.80, conf: 0.72 },
    ],
  });
  assert.equal(fused.length, 1, "Projected bright ghost ring must be rejected; only real physical mini remains");
  assert.ok(Math.abs(fused[0].position[0] - 130 / W) < 0.01);
});

test("Stage 2 Live ONNX Worker E2E: detects exact 2/2 physical bases on real projected tabletop capture", async (t) => {
  const vision = createBaseSegVision({ rootDir: process.cwd() });
  const st = vision.status();
  const sampleImg = path.join(process.cwd(), ".vision/training/wargame-bases/real_hardware/images/hw_day_grid_5.jpg");
  if (!st.available || !fs.existsSync(sampleImg)) {
    t.skip("Local ONNX model or real hardware sample image not present in checkout");
    return;
  }
  try {
    const jpeg = fs.readFileSync(sampleImg);
    const res = await vision.detectBasesFromJpeg(jpeg, { boardWidthIn: 59.2, boardHeightIn: 31.7, conf: 0.40 });
    assert.equal(res.ok, true, `ONNX worker failed: ${res.error || "unknown"}`);
    assert.equal(res.available, true);
    assert.equal(res.detections.length, 2, `Expected exact 2 real miniature bases on projected grid capture, got ${res.detections.length}`);
    const sorted = [...res.detections].sort((a, b) => a.cx - b.cx);
    assert.ok(Math.abs(sorted[0].cx - 0.311) < 0.015 && Math.abs(sorted[0].cy - 0.413) < 0.015, "Left mini base center accurate");
    assert.ok(Math.abs(sorted[1].cx - 0.721) < 0.015 && Math.abs(sorted[1].cy - 0.477) < 0.015, "Right mini base center accurate");
    assert.ok(res.detections.every(d => Array.isArray(d.polyNorm) && d.polyNorm.length >= 5), "Base segmentation polygons returned");
    assert.ok(Number(res.elapsedMs) < 500, `Expected fast inference, got ${res.elapsedMs}ms`);
  } finally {
    vision.stop();
  }
});

test("Terrain & Cardboard Box Immunity: onnxAuthoritative ignores massive static boxes/terrain, never freezes, and pauses only on moving hand", () => {
  const W = 592;
  const H = 317;
  const physicalSize = { width: 59.2, height: 31.7, unit: "in" }; // 10 px/in
  const emptyTable = makeFrame(W, H, [175, 178, 176]);
  const terrainTable = makeFrame(W, H, [175, 178, 176]);

  // Draw 3 giant black/brown cardboard boxes & 3D ruins covering >35% of the table (>12" wide!)
  const drawRect = (frame, x0, y0, x1, y1, [r, g, b]) => {
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const o = (y * frame.width + x) * 4;
        frame.rgba[o] = r; frame.rgba[o + 1] = g; frame.rgba[o + 2] = b; frame.rgba[o + 3] = 255;
      }
    }
  };
  drawRect(terrainTable, 40, 60, 190, 260, [22, 24, 28]);   // 15" x 20" Nemesis box!
  drawRect(terrainTable, 260, 40, 400, 170, [95, 72, 50]);  // 14" x 13" ruin block!
  drawRect(terrainTable, 440, 180, 560, 290, [48, 52, 58]); // 12" x 11" bunker!

  // 1) Empty of figures (only boxes/terrain): onnxAuthoritative with [] must yield EXACTLY 0 figures!
  const zeroFigs = detectAndTrackFiguresFromFrames(emptyTable, terrainTable, {
    physicalSize,
    onnxBaseDetections: [],
    onnxAuthoritative: true,
    suppressProjectedOverlays: true,
    freezeOnLargeIntrusion: true,
    snapStandardBases: true,
  });
  assert.equal(zeroFigs.length, 0, "Terrain/cardboard boxes alone must never produce phantom figures");

  // 2) Place 3 real miniatures (one right next to the giant Nemesis box!)
  drawCircle(terrainTable, 210, 130, 12, [30, 32, 36]);
  drawCircle(terrainTable, 465, 115, 12, [32, 34, 38]);
  drawCircle(terrainTable, 375, 240, 12, [28, 30, 34]);
  const initialDetections = [
    { cx: 210 / W, cy: 130 / H, rxIn: 1.18, ryIn: 1.18, radiusIn: 1.18, conf: 0.80 },
    { cx: 465 / W, cy: 115 / H, rxIn: 1.18, ryIn: 1.18, radiusIn: 1.18, conf: 0.84 },
    { cx: 375 / W, cy: 240 / H, rxIn: 1.18, ryIn: 1.18, radiusIn: 1.18, conf: 0.78 },
  ];
  const scan1 = detectAndTrackFiguresFromFrames(emptyTable, terrainTable, {
    physicalSize,
    onnxBaseDetections: initialDetections,
    onnxAuthoritative: true,
    suppressProjectedOverlays: true,
    freezeOnLargeIntrusion: true,
    snapStandardBases: true,
  });
  assert.equal(scan1.length, 3, "Must detect all 3 miniatures alongside massive cardboard boxes");

  // 3) Move Mini 1 while giant cardboard boxes sit statically on the table: MUST NOT freeze!
  const terrainTableMoved = { width: W, height: H, rgba: new Uint8ClampedArray(terrainTable.rgba) };
  drawCircle(terrainTableMoved, 210, 130, 14, [175, 178, 176]); // lifted from old spot
  drawCircle(terrainTableMoved, 250, 210, 12, [30, 32, 36]);   // placed at new spot!
  const movedDetections = [
    { cx: 250 / W, cy: 210 / H, rxIn: 1.18, ryIn: 1.18, radiusIn: 1.18, conf: 0.81 },
    initialDetections[1],
    initialDetections[2],
  ];
  const scan2 = detectAndTrackFiguresFromFrames(emptyTable, terrainTableMoved, {
    physicalSize,
    previousFigures: scan1,
    previousLiveFrame: terrainTable,
    onnxBaseDetections: movedDetections,
    onnxAuthoritative: true,
    suppressProjectedOverlays: true,
    freezeOnLargeIntrusion: true,
    lockStationary: true,
    snapStandardBases: true,
  });
  assert.equal(scan2.length, 3);
  const movedUnit = scan2.find(f => f.id === scan1[0].id);
  const stillUnit = scan2.find(f => f.id === scan1[1].id);
  assert.ok(Math.abs(movedUnit.position[0] - 250 / W) < 0.01, "Moved miniature must track smoothly despite >35% static terrain");
  assert.deepEqual(stillUnit.position, scan1[1].position, "Unmoved miniature must remain frozen at 0.00 mm jitter");

  // 4) Moving human hand/arm suddenly crosses >25% of frame: pauses tracking cleanly for that 1 tick!
  const handFrame = { width: W, height: H, rgba: new Uint8ClampedArray(terrainTableMoved.rgba) };
  drawRect(handFrame, 120, 0, 480, 220, [215, 170, 145]);
  const handTick = detectAndTrackFiguresFromFrames(emptyTable, handFrame, {
    physicalSize,
    previousFigures: scan2,
    previousLiveFrame: terrainTableMoved,
    onnxBaseDetections: [initialDetections[2]], // hand occluded other 2 minis!
    onnxAuthoritative: true,
    suppressProjectedOverlays: true,
    freezeOnLargeIntrusion: true,
    lockStationary: true,
  });
  assert.equal(handTick.length, 3, "Moving hand covering table must pause tracking cleanly without dropping figures");
});

test("server.mjs detectBaseObjects is archived cleanly in v2.3.0 and preserved in archive snapshot", () => {
  const srvSrc = fs.readFileSync(path.join(process.cwd(), "server.mjs"), "utf8");
  const archSrc = fs.readFileSync(path.join(process.cwd(), "archive/wargame-figure-detection/server-detect-bases.snapshot.mjs"), "utf8");
  assert.ok(!srvSrc.includes("getCameraCalibrationMapForBoard"), "Undefined helper typo must not exist in server.mjs");
  assert.match(srvSrc, /detectBaseObjects:[\s\S]*?archived:\s*true/);
  assert.match(archSrc, /detectBaseObjects:[\s\S]*?getPlatformCameraCalibrationMap\(targetBoardId\)/);
});

test("Board-switch never triggers false 'Unsaved on /output/' from /ssr or inactive align mode", async (t) => {
  // 1) Static contract checks for all 4 client-side guards
  const persistSrc = fs.readFileSync(path.join(process.cwd(), "src/app/runtime/viewport/runtime-projection-profile-persistence.js"), "utf8");
  const liveSyncSrc = fs.readFileSync(path.join(process.cwd(), "src/app/runtime/live-sync/runtime-live-sync-core.js"), "utf8");
  const outputSyncSrc = fs.readFileSync(path.join(process.cwd(), "src/app/runtime/output-receiver/output-live-sync.js"), "utf8");
  const projObjSrc = fs.readFileSync(path.join(process.cwd(), "src/app/runtime/ui/projection-objects.js"), "utf8");

  assert.match(persistSrc, /function _isInteractiveOutputClient\(\)[\s\S]*?pathname !== "\/ssr"/, "/ssr must never POST /api/align-mode-dirty");
  assert.ok((liveSyncSrc.match(/captureRemoteBaseline/g) || []).length >= 4, "runtime-live-sync-core must capture remote baseline on all grid apply paths");
  assert.match(outputSyncSrc, /captureRemoteBaseline/, "output-live-sync must capture remote baseline on baseline grid snapshots");
  assert.match(projObjSrc, /Boolean\(frames\.get\(frame\.boardId\)\?\.alignmentDirty\)\s*!==\s*Boolean\(frame\.alignmentDirty\)/, "projection-objects must coerce alignmentDirty to boolean before flagging dirtyChanged");

  // 2) Live server E2E: /api/align-mode-dirty ignores dirty=true while alignMode is OFF,
  //    accepts dirty=true while alignMode is ON, and board-switch resets dirty to false.
  const port = await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ttb-dirty-guard-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const proc = spawn(process.execPath, ["server.mjs"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      TT_BEAMER_SSR_ENABLE: "0",
      TT_BEAMER_VISION_AUTOSTART: "0",
      TT_BEAMER_LIVE_LOG_PATH: path.join(tmpDir, "live-sync.jsonl"),
    },
    stdio: "ignore",
  });
  t.after(() => { try { proc.kill("SIGTERM"); } catch {} });

  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 40; i++) {
    try { if ((await fetch(`${base}/api/health`)).ok) { ready = true; break; } } catch {}
    await new Promise(r => setTimeout(r, 150));
  }
  assert.equal(ready, true, "server did not start in time");

  // Switch board with alignMode=false
  await fetch(`${base}/api/live/command`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mutationType: "context-update", payload: { selectedBoard: "nemesis-board-b", selectedLayout: "nemesis-board-b" } }),
  });

  // Stale dirty=true POST while alignMode=false MUST be ignored
  const ignoredRes = await fetch(`${base}/api/align-mode-dirty`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ dirty: true }),
  });
  const ignoredJson = await ignoredRes.json();
  assert.equal(ignoredRes.status, 200);
  assert.equal(ignoredJson.alignModeDirtyOnOutput, false, "dirty=true must be ignored while alignMode is false");
  assert.equal(ignoredJson.ignored, "align-mode-inactive");

  // Wait past 100ms rate limit, enable alignMode=true, then dirty=true MUST be accepted
  await new Promise(r => setTimeout(r, 130));
  await fetch(`${base}/api/live/command`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mutationType: "context-update", payload: { alignMode: true } }),
  });
  const activeRes = await fetch(`${base}/api/align-mode-dirty`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ dirty: true }),
  });
  const activeJson = await activeRes.json();
  assert.equal(activeRes.status, 200);
  assert.equal(activeJson.alignModeDirtyOnOutput, true, "dirty=true must be accepted while alignMode is active");

  // Board switch clears dirty back to false
  await fetch(`${base}/api/live/command`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mutationType: "context-update", payload: { selectedBoard: "nemesis-board-a", selectedLayout: "nemesis-board-a" } }),
  });
  const snapRes = await fetch(`${base}/api/live/snapshot`);
  const snapJson = await snapRes.json();
  assert.equal(snapJson.session?.snapshot?.alignModeDirtyOnOutput, false, "board switch must clear alignModeDirtyOnOutput");
});
