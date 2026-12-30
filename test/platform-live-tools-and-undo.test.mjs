import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fitTableCalibrationGeometry } from "../src/app/runtime/calibration/table-calibration.js";
import {
  buildBoardToCameraMapper,
  buildRectificationLut,
  warpRgbaWithLut,
} from "../src/app/runtime/vision/live-table-camera.js";
import {
  detectAndTrackFiguresFromFrames,
  scanTerrainFromFrames,
} from "../src/app/runtime/vision/table-object-scanner.js";

function makeSolidFrame(w, h, [r, g, b]) {
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = 255;
  }
  return { width: w, height: h, rgba };
}

function drawCircle(frame, cx, cy, rPx, [r, g, b]) {
  const { width: w, height: h, rgba } = frame;
  const r2 = rPx * rPx;
  for (let y = Math.max(0, Math.floor(cy - rPx)); y <= Math.min(h - 1, Math.ceil(cy + rPx)); y++) {
    for (let x = Math.max(0, Math.floor(cx - rPx)); x <= Math.min(w - 1, Math.ceil(cx + rPx)); x++) {
      if ((x - cx) ** 2 + (y - cy) ** 2 <= r2) {
        const o = (y * w + x) * 4;
        rgba[o] = r;
        rgba[o + 1] = g;
        rgba[o + 2] = b;
        rgba[o + 3] = 255;
      }
    }
  }
}

function drawAdditiveRing(frame, cx, cy, rOuter, rInner, [dr, dg, db]) {
  const { width: w, height: h, rgba } = frame;
  for (let y = Math.max(0, Math.floor(cy - rOuter)); y <= Math.min(h - 1, Math.ceil(cy + rOuter)); y++) {
    for (let x = Math.max(0, Math.floor(cx - rOuter)); x <= Math.min(w - 1, Math.ceil(cx + rOuter)); x++) {
      const d = Math.hypot(x - cx, y - cy);
      if (d >= rInner && d <= rOuter) {
        const o = (y * w + x) * 4;
        rgba[o] = Math.min(255, rgba[o] + dr);
        rgba[o + 1] = Math.min(255, rgba[o + 1] + dg);
        rgba[o + 2] = Math.min(255, rgba[o + 2] + db);
      }
    }
  }
}

test("Point 1: Top-right table corner slightly past projector beam stays collinear and classifies cleanly as rectangle", () => {
  // Simulate a white rectangular table on a brown floor whose physical top-right corner
  // sits at projY = -16px (slightly above the projector's y=0 beam edge), tilted ~1.2 deg.
  const W = 1920;
  const H = 1080;
  const rawTL = { x: 90, y: 12 };
  const rawTR = { x: 1882, y: -16 };
  const rawBR = { x: 1858, y: 936 };
  const rawBL = { x: 122, y: 954 };

  // Build synthetic camera image (1:1 with projector for exact analytical check)
  const frame = makeSolidFrame(W, H, [95, 72, 52]); // brown parquet floor
  const gray = new Uint8Array(W * H);
  // Fill table interior polygon in crisp off-white
  const poly = [rawTL, rawTR, rawBR, rawBL];
  const pointIn = (px, py) => {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const xi = poly[i].x, yi = poly[i].y, xj = poly[j].x, yj = poly[j].y;
      if (((yi > py) !== (yj > py)) && (px < ((xj - xi) * (py - yi)) / (yj - yi) + xi)) inside = !inside;
    }
    return inside;
  };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (pointIn(x, y)) {
        frame.rgba[i * 4] = 228;
        frame.rgba[i * 4 + 1] = 230;
        frame.rgba[i * 4 + 2] = 232;
        gray[i] = 230;
      } else {
        gray[i] = 77;
      }
    }
  }
  frame.pixels = gray;

  const fitted = fitTableCalibrationGeometry({
    cameraContour: poly,
    cameraToProjector: p => ({ x: p.x, y: p.y }),
    projectorToCamera: p => ({ x: p.x, y: p.y }),
    projectorSize: { width: W, height: H },
    fitMode: "table-shape",
    frame,
  });

  assert.equal(fitted.detectedKind, "rectangle", "Slight top overhang must not chamfer rectangle into a polygon");
  assert.equal(fitted.clippedEdges.top, true, "Must flag top edge as beam-limited");
  assert.equal(fitted.clippedEdges.right, false);

  // Expected exact intersection of right edge (rawTR -> rawBR) with y = 0 (100% projector beam reach)
  const t = (0 - rawTR.y) / (rawBR.y - rawTR.y);
  const expectedTrX = rawTR.x + t * (rawBR.x - rawTR.x);
  const tr = fitted.projectorCorners[1];
  assert.ok(Math.abs(tr.y) < 0.1, `TR.y should reach full top beam edge 0, got ${tr.y}`);
  assert.ok(Math.abs(tr.x - expectedTrX) < 3.5, `TR.x (${tr.x.toFixed(1)}) should stay collinear with physical right edge (${expectedTrX.toFixed(1)})`);
});

test("Point 2: Live camera rectification mapper + LUT warps tilted camera frame into exact top-down tabletop with zero black wedges", () => {
  // Build a 3x3 normalized projector grid & Delaunay surface mapping board [0..1]^2 -> camera subregion [0.1..0.9]x[0.15..0.85]
  const src = [0, 0.5, 1];
  const gridPoints = [];
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      gridPoints.push({ row: r, col: c, x: 0.1 + src[c] * 0.8, y: 0.15 + src[r] * 0.7 });
    }
  }
  // Surface triangles covering [0..1]x[0..1] where cam = proj (plus slight 1:1 shift)
  const verts = [
    [0.0, 0.0, 0.0, 0.0],
    [1.0, 0.0, 1.0, 0.0],
    [1.0, 1.0, 1.0, 1.0],
    [0.0, 1.0, 0.0, 1.0],
    [0.5, 0.5, 0.5, 0.5],
  ];
  const surface = [
    [verts[0], verts[1], verts[4]],
    [verts[1], verts[2], verts[4]],
    [verts[2], verts[3], verts[4]],
    [verts[3], verts[0], verts[4]],
  ];

  const mapper = buildBoardToCameraMapper({
    grid: { srcXs: src, srcYs: src, points: gridPoints },
    surface,
  });
  assert.ok(mapper, "Mapper should initialize cleanly from saved profile grid + surface");

  const lut = buildRectificationLut(mapper, 160, 100);
  const rawCam = makeSolidFrame(320, 200, [30, 30, 30]);
  // Paint tabletop subregion bright green and a red landmark right at board center (0.5, 0.5) -> cam (0.5, 0.5)
  for (let y = 30; y <= 170; y++) {
    for (let x = 32; x <= 288; x++) {
      const o = (y * 320 + x) * 4;
      rawCam.rgba[o] = 200;
      rawCam.rgba[o + 1] = 205;
      rawCam.rgba[o + 2] = 210;
    }
  }
  drawCircle(rawCam, 160, 100, 12, [220, 40, 40]);

  const warped = warpRgbaWithLut(rawCam, lut);
  assert.equal(warped.width, 160);
  assert.equal(warped.height, 100);

  // Center of warped image must be the red landmark!
  const mid = (50 * 160 + 80) * 4;
  assert.ok(warped.rgba[mid] > 200 && warped.rgba[mid + 1] < 70, "Warped center must sample red landmark");
  // Corners of warped image must be clean tabletop off-white (no black wedges!)
  const br = (99 * 160 + 159) * 4;
  assert.ok(warped.rgba[br] > 180 && warped.rgba[br + 1] > 180, "Warped bottom-right must stay clean off-white");
});

test("Point 3: Active 3D checker test pattern detects low-contrast white/grey minis & overlay-safe live tracking follows moves without phantom rings", () => {
  const W = 320;
  const H = 200;
  const physicalSize = { width: 44, height: 30, unit: "in" };
  const cols = 16;
  const rows = 10;

  // Empty white tabletop
  const emptyRef = makeSolidFrame(W, H, [212, 214, 216]);

  // 1) Active structured-light test: place a VERY low-contrast light-grey miniature (RGB 200,202,204 — diff ~12, invisible to plain ambient diff!)
  //    centered at (0.35, 0.45) inside an expected-DARK checker cell!
  const darkWithLowContrastMini = makeSolidFrame(W, H, [212, 214, 216]);
  // Pick a center strictly inside an expected-dark cell: cell (col=5, row=4) => (5+4)=9 (odd => dark!)
  const miniCx = Math.round(((5.5) / cols) * W);
  const miniCy = Math.round(((4.5) / rows) * H);
  drawCircle(darkWithLowContrastMini, miniCx, miniCy, 7, [199, 201, 203]);

  // Build matching checker pattern frame: bright cells jump +36 luminance, dark cells +0,
  // EXCEPT the raised 3D miniature intercepts adjacent bright light (+34 lum inside dark cell)!
  const checkerFrame = { width: W, height: H, rgba: new Uint8ClampedArray(darkWithLowContrastMini.rgba) };
  for (let y = 0; y < H; y++) {
    const cellR = Math.floor(((y + 0.5) / H) * rows);
    for (let x = 0; x < W; x++) {
      const cellC = Math.floor(((x + 0.5) / W) * cols);
      const isBright = (cellR + cellC) % 2 === 0;
      const o = (y * W + x) * 4;
      const lift = isBright ? 36 : 0;
      checkerFrame.rgba[o] = Math.min(255, checkerFrame.rgba[o] + lift);
      checkerFrame.rgba[o + 1] = Math.min(255, checkerFrame.rgba[o + 1] + lift);
      checkerFrame.rgba[o + 2] = Math.min(255, checkerFrame.rgba[o + 2] + lift);
    }
  }
  // Raised 3D miniature top intercepts the adjacent bright stripe -> phase-shift bright spot right on the mini!
  drawCircle(checkerFrame, miniCx, miniCy, 6, [242, 244, 246]);

  const withoutPattern = detectAndTrackFiguresFromFrames(emptyRef, darkWithLowContrastMini, { physicalSize });
  const withPattern = detectAndTrackFiguresFromFrames(emptyRef, darkWithLowContrastMini, {
    physicalSize,
    patternFrame: checkerFrame,
    patternSpec: { mode: "checker", cols, rows },
  });
  assert.equal(withoutPattern.length, 0, "Low-contrast grey mini on white table is below ambient diff alone");
  assert.equal(withPattern.length, 1, "Active 3D checker pattern must detect the raised low-contrast miniature!");

  // 2) Overlay-safe continuous live tracking: move a painted blue figure 6" right while
  //    a bright glowing additive cyan ring stays projected at the old position!
  const frameStep1 = makeSolidFrame(W, H, [195, 198, 200]);
  drawCircle(frameStep1, 96, 100, 7, [40, 80, 175]);
  const tracked1 = detectAndTrackFiguresFromFrames(emptyRef, frameStep1, { physicalSize });
  assert.equal(tracked1.length, 1);

  const frameStep2 = makeSolidFrame(W, H, [195, 198, 200]);
  // Old spot has ONLY a bright additive cyan projected ring (no physical miniature inside!)
  drawAdditiveRing(frameStep2, 96, 100, 9, 6, [0, 52, 60]);
  // New spot 48px (~6.6") to the right has the moved physical miniature!
  drawCircle(frameStep2, 144, 100, 7, [40, 80, 175]);

  const tracked2 = detectAndTrackFiguresFromFrames(emptyRef, frameStep2, {
    physicalSize,
    previousFigures: tracked1,
    suppressProjectedOverlays: true,
  });
  assert.equal(tracked2.length, 1, "Overlay-safe live tracking must NOT leave a phantom figure on the old projected ring");
  assert.equal(tracked2[0].id, tracked1[0].id, "Moved figure must keep its persistent ID");
  assert.ok(tracked2[0].position[0] > 0.40, `Tracked figure should follow movement to new X (~0.45), got ${tracked2[0].position[0]}`);

  // 3) Terrain scanner handles slightly mismatched aspect/dimensions gracefully without throwing
  const slightlyDifferentTerrain = makeSolidFrame(300, 180, [212, 214, 216]);
  for (let y = 50; y <= 110; y++) {
    for (let x = 100; x <= 170; x++) {
      const o = (y * 300 + x) * 4;
      slightlyDifferentTerrain.rgba[o] = 75;
      slightlyDifferentTerrain.rgba[o + 1] = 68;
      slightlyDifferentTerrain.rgba[o + 2] = 62;
    }
  }
  const terrain = scanTerrainFromFrames(emptyRef, slightlyDifferentTerrain, { physicalSize });
  assert.equal(terrain.length, 1, "Terrain scan must auto-align frame sizes and detect the 3D building");
});

test("Points 4 & 5: Real Server + Headless Chromium verify modular dashboard dock, zero view leaks, Delete & Ctrl+Z/Ctrl+Y (tabletop + movable object)", async (t) => {
  if (!fs.existsSync(path.join(process.cwd(), "extensions", "wargame", "index.mjs"))) {
    t.skip("Requires optional Wargame add-on in extensions/wargame");
    return;
  }
  const puppeteer = (await import("puppeteer")).default;
  const port = 4395;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ttb-5pts-e2e-"));
  const proc = spawn(process.execPath, ["server.mjs"], {
    env: {
      ...process.env,
      PORT: String(port),
      TT_BEAMER_SSR_ENABLE: "0",
      TT_BEAMER_PLATFORM_STATE_PATH: path.join(tmpDir, "platform-state.json"),
      TT_BEAMER_LIVE_LOG_PATH: path.join(tmpDir, "live.jsonl"),
    },
    stdio: "ignore",
  });

  const wait = ms => new Promise(r => setTimeout(r, ms));
  let createdBoardId = null;
  let browser = null;
  try {
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/boards`);
        if (r.ok) break;
      } catch {}
      await wait(120);
    }

    // Verify new camera calibration-map & scan pattern REST routes
    const createResp = await fetch(`http://127.0.0.1:${port}/api/platform/boards/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "E2E Modular Wargame",
        gameCategory: "wargame",
        width: 44,
        height: 30,
        unit: "in",
        kitId: "tactical-battlefield",
        features: { physicalScale: true, measuringTools: true, layers: true, terrainOcclusion3d: true, tableHud: false },
      }),
    });
    const created = await createResp.json();
    createdBoardId = created.board.boardId;

    const calMap = await (await fetch(`http://127.0.0.1:${port}/api/platform/camera/calibration-map?boardId=${encodeURIComponent(createdBoardId)}`)).json();
    assert.equal(calMap.ok, true);
    assert.equal(calMap.boardId, createdBoardId);

    const patResp = await (await fetch(`http://127.0.0.1:${port}/api/platform/scan/pattern`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ boardId: createdBoardId, mode: "checker", cols: 16, rows: 10 }),
    })).json();
    assert.equal(patResp.ok, true);
    assert.equal(patResp.mode, "checker");

    await fetch(`http://127.0.0.1:${port}/api/platform/tools/ruler`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ boardId: createdBoardId, ruler: { id: "e2e-ruler", start: [0.2, 0.5], end: [0.6, 0.5], color: "#38bdf8", persistent: true } }),
    });

    const { detectChromiumBinary } = await import("../src/server/ssr-browser-detect.mjs");
    const detected = await detectChromiumBinary();
    browser = await puppeteer.launch({
      headless: true,
      ...(detected?.path ? { executablePath: detected.path } : {}),
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });

    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "networkidle2" });
    await wait(700);

    // 1. Switch to Modular Wargame board -> dock open, ALL empty classic panels hidden!
    await page.select("#board-select", createdBoardId);
    await wait(800);
    const wgVis = await page.evaluate(() => {
      const hidden = id => {
        const el = document.getElementById(id);
        return !el || el.hidden || el.classList.contains("modular-panel-hidden") || getComputedStyle(el).display === "none";
      };
      return {
        dockVisible: !hidden("dashboard-modular-tools-dock"),
        quickHidden: hidden("quick-mode-panel"),
        roomHidden: hidden("room-animation-panel"),
        insideHidden: hidden("inside-global-panel"),
        outsideHidden: hidden("outside-global-panel"),
        runningHidden: hidden("running-overview-panel"),
        toolsBtnHidden: hidden("dashboard-platform-tools-button"),
      };
    });
    assert.deepEqual(wgVis, {
      dockVisible: true,
      quickHidden: true,
      roomHidden: true,
      insideHidden: true,
      outsideHidden: true,
      runningHidden: true,
      toolsBtnHidden: true,
    });

    // 2. Select ruler -> Delete key removes it -> Ctrl+Z restores it -> Ctrl+Y deletes it again!
    await page.evaluate(() => window.TT_BEAMER_PLATFORM_CONTROLS?.selectObject?.({ kind: "ruler", id: "e2e-ruler" }));
    await wait(150);
    await page.keyboard.press("Delete");
    await wait(450);
    assert.equal(await page.evaluate(() => window.TT_BEAMER_PLATFORM_OVERLAY?.getSnapshot?.()?.rulers?.length), 0);

    await page.keyboard.down("Control");
    await page.keyboard.press("z");
    await page.keyboard.up("Control");
    await wait(450);
    assert.equal(await page.evaluate(() => window.TT_BEAMER_PLATFORM_OVERLAY?.getSnapshot?.()?.rulers?.length), 1);

    await page.keyboard.down("Control");
    await page.keyboard.press("y");
    await page.keyboard.up("Control");
    await wait(450);
    assert.equal(await page.evaluate(() => window.TT_BEAMER_PLATFORM_OVERLAY?.getSnapshot?.()?.rulers?.length), 0);

    // 3. Switch to Settings and back -> ZERO view-exclusivity-violation console errors!
    const settingsBtnId = await page.evaluate(() => [...document.querySelectorAll("button")].find(b => /settings/i.test(b.textContent || ""))?.id);
    if (settingsBtnId) {
      await page.click(`#${settingsBtnId}`);
      await wait(500);
      assert.equal(await page.evaluate(() => document.getElementById("dashboard-modular-tools-dock")?.hidden), true);
      await page.evaluate(() => [...document.querySelectorAll("button")].find(b => /dashboard/i.test(b.textContent || ""))?.click());
      await wait(400);
    }

    // 4. Switch to Classic Nemesis Board A -> ALL classic panels visible, dock hidden, AND Dashboard Ctrl+Z works for movable objects!
    await page.select("#board-select", "nemesis-board-a");
    await wait(800);
    const nemVis = await page.evaluate(() => {
      const hidden = id => {
        const el = document.getElementById(id);
        return !el || el.hidden || el.classList.contains("modular-panel-hidden") || getComputedStyle(el).display === "none";
      };
      return {
        dockHidden: hidden("dashboard-modular-tools-dock"),
        quickVisible: !hidden("quick-mode-panel"),
        roomVisible: !hidden("room-animation-panel"),
        insideVisible: !hidden("inside-global-panel"),
        outsideVisible: !hidden("outside-global-panel"),
      };
    });
    assert.deepEqual(nemVis, {
      dockHidden: true,
      quickVisible: true,
      roomVisible: true,
      insideVisible: true,
      outsideVisible: true,
    });

    // Verify Dashboard Ctrl+Z/Ctrl+Y works for classic board-game movable object undo entries (e.g. Nemesis Elevator)
    const objUndoRes = await page.evaluate(() => {
      window.__elevatorLog = [];
      window.TT_BEAMER_DASHBOARD_UNDO.setActiveBoardId("nemesis-board-a");
      window.TT_BEAMER_DASHBOARD_UNDO.push({
        boardId: "nemesis-board-a",
        label: "Move Elevator",
        undo: () => window.__elevatorLog.push("undo-elevator"),
        redo: () => window.__elevatorLog.push("redo-elevator"),
      });
      return true;
    });
    assert.equal(objUndoRes, true);
    await page.keyboard.down("Control");
    await page.keyboard.press("z");
    await page.keyboard.up("Control");
    await wait(150);
    await page.keyboard.down("Control");
    await page.keyboard.press("y");
    await page.keyboard.up("Control");
    await wait(150);
    const elevatorLog = await page.evaluate(() => window.__elevatorLog);
    assert.deepEqual(elevatorLog, ["undo-elevator", "redo-elevator"]);

    assert.deepEqual(errors, [], `Expected zero console/page errors, got: ${JSON.stringify(errors)}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (createdBoardId) {
      fs.rmSync(path.join(process.cwd(), "config", "boards", `${createdBoardId}.json`), { force: true });
      fs.rmSync(path.join(process.cwd(), "config", "boards", "assets", `${createdBoardId}-surface.svg`), { force: true });
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
    proc.kill("SIGKILL");
  }
});
