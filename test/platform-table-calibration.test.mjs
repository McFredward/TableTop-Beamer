import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  createBlankPlatformBoard,
  normalizeTableShape,
} from "../src/app/lib/domain/platform-board.js";
import {
  shouldUseTableCalibration,
  detectTableContourFromFrame,
  fitTableCalibrationGeometry,
  computeMaxInscribedRectangle,
  buildInteriorTableProbes,
  pointInPolygonXY,
  solve4PointHomography,
  computeTablePhysicalSizeFromRigScale,
  deriveRigScaleFromBarMeasurement,
  deriveRigScaleFromTableSize,
} from "../src/app/runtime/calibration/table-calibration.js";
import {
  fitRadialDistortedPlane,
  gridPoint,
  normalizeGrid,
  projectPoint,
  PROJECTOR_BOUNDARY_DOTS,
  PROJECTOR_BEAM_BORDER_PATH,
  matchProjectorBoundaryDots,
  measureBeamBorderLine,
  refineRegisteredProjectorWithBoundary,
} from "../src/app/runtime/calibration/calibration-math.js";
import { refineBoardPerimeter } from "../src/app/runtime/calibration/calibration-board-perimeter.js";
import { createCalibrationSession } from "../src/server/calibration-session.mjs";

// Build a realistic synthetic RGBA + luma camera frame with a textured room floor and a table surface.
function renderSyntheticTableFrame(width, height, isTableAt, {
  floorRgb = [38, 42, 48],
  tableRgb = [165, 132, 92],
  noiseAmp = 6,
  addClutterSpot = false,
} = {}) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  const pixels = new Uint8Array(width * height);
  let seed = 1337;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let onTable = isTableAt(x, y);
      // Optional dark dice cup / terrain footprint sitting inside the table (must be hole-filled!)
      const inClutter = addClutterSpot && Math.hypot(x - width * 0.52, y - height * 0.48) < Math.min(width, height) * 0.04;
      const base = onTable && !inClutter ? tableRgb : floorRgb;
      const grain = Math.sin(x * 0.08 + y * 0.02) * 4 + rand() * noiseAmp;
      const r = Math.max(0, Math.min(255, Math.round(base[0] + grain)));
      const g = Math.max(0, Math.min(255, Math.round(base[1] + grain)));
      const b = Math.max(0, Math.min(255, Math.round(base[2] + grain)));
      const idx = y * width + x;
      rgba[idx * 4] = r;
      rgba[idx * 4 + 1] = g;
      rgba[idx * 4 + 2] = b;
      rgba[idx * 4 + 3] = 255;
      pixels[idx] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
    }
  }
  return { width, height, rgba, pixels };
}

test("Scenario T1: Auto-calibration dispatcher preserves printed board games & activates table mode for wargames", () => {
  const printedNemesis = {
    boardId: "nemesis",
    metadata: { imageSrc: "/assets/nemesis.jpg", source: "builtin" },
    platform: { gameCategory: "boardgame", surface: { backgroundMode: "image" } },
  };
  assert.equal(shouldUseTableCalibration(printedNemesis), false);

  const blankWargame = createBlankPlatformBoard({
    boardId: "opr-table",
    name: "OPR Table",
    gameCategory: "wargame",
    tableShapeFitMode: "table-shape",
  });
  assert.equal(shouldUseTableCalibration(blankWargame), true);
  assert.equal(blankWargame.platform.surface.tableShape.fitMode, "table-shape");

  const alreadyCalibratedTable = {
    boardId: "opr-table",
    metadata: { imageSrc: "/config/boards/assets/opr-table-table-abc.jpg", source: "platform-table" },
    platform: { gameCategory: "wargame", surface: { backgroundMode: "camera-snapshot" } },
  };
  assert.equal(shouldUseTableCalibration(alreadyCalibratedTable), true);
});

test("Scenario T2: Rectangular wooden table with interior terrain clutter detects clean rectangle & valid grid", () => {
  const camW = 640;
  const camH = 480;
  const projW = 1920;
  const projH = 1080;
  // Perspective-angled rectangular tabletop in camera pixels
  const camQuad = [
    { x: 115, y: 85 },
    { x: 525, y: 92 },
    { x: 552, y: 392 },
    { x: 92, y: 386 },
  ];
  const projQuad = [
    { x: 260, y: 120 },
    { x: 1660, y: 120 },
    { x: 1660, y: 960 },
    { x: 260, y: 960 },
  ];
  const HcamToProj = solve4PointHomography(camQuad, projQuad);
  const HprojToCam = solve4PointHomography(projQuad, camQuad);

  const frame = renderSyntheticTableFrame(camW, camH, (x, y) => pointInPolygonXY({ x, y }, camQuad), {
    floorRgb: [28, 32, 40],
    tableRgb: [158, 124, 86],
    addClutterSpot: true,
  });

  const inliers = [];
  for (let u = 0.15; u <= 0.85; u += 0.175) {
    for (let v = 0.15; v <= 0.85; v += 0.175) {
      inliers.push(projectPoint(HprojToCam, { x: 260 + u * 1400, y: 120 + v * 840 }));
    }
  }

  const detected = detectTableContourFromFrame(frame, { inlierCamPoints: inliers });
  assert.equal(detected.usedPlaneFallback, false);
  assert.ok(detected.contour.length >= 4);

  const fitted = fitTableCalibrationGeometry({
    cameraContour: detected.contour,
    cameraToProjector: pt => projectPoint(HcamToProj, pt),
    projectorToCamera: pt => projectPoint(HprojToCam, pt),
    projectorSize: { width: projW, height: projH },
    fitMode: "table-shape",
  });

  assert.equal(fitted.detectedKind, "rectangle");
  assert.equal(fitted.tableShape.contour, null, "Pure rectangle does not need a non-rectangular clip contour");
  // Expected aspect ratio is 1400 / 840 = 1.667
  assert.ok(Math.abs(fitted.aspectRatio - 1400 / 840) < 0.08, `Expected ~1.67 aspect, got ${fitted.aspectRatio}`);
  const grid = normalizeGrid(fitted.initialGrid, { width: projW, height: projH });
  assert.equal(grid.srcXs.length, 5);
  assert.equal(grid.points.length, 25);
});

test("Scenario T3: Round dining table supports BOTH 'table-shape' (circular clip) AND 'rectangle' (inscribed square with zero overhang)", () => {
  const camW = 640;
  const camH = 480;
  const projW = 1920;
  const projH = 1080;
  // Identity-scale top-down projector mapping centered on camera
  const camToProj = ({ x, y }) => ({ x: 420 + (x / camW) * 1080, y: 60 + (y / camH) * 960 });
  const projToCam = ({ x, y }) => ({ x: ((x - 420) / 1080) * camW, y: ((y - 60) / 960) * camH });

  // True circle in projector space (center 960,540, radius 360px -> diameter 720px)
  const circleRadiusProj = 360;
  const frame = renderSyntheticTableFrame(camW, camH, (x, y) => {
    const p = camToProj({ x, y });
    return Math.hypot(p.x - 960, p.y - 540) <= circleRadiusProj;
  }, {
    floorRgb: [35, 38, 45],
    tableRgb: [190, 178, 158],
  });

  const inliers = [];
  for (let a = 0; a < 16; a++) {
    for (const r of [90, 210, 310]) {
      const ang = (Math.PI * 2 * a) / 16;
      inliers.push(projToCam({ x: 960 + Math.cos(ang) * r, y: 540 + Math.sin(ang) * r }));
    }
  }
  const detected = detectTableContourFromFrame(frame, { inlierCamPoints: inliers });
  assert.equal(detected.usedPlaneFallback, false);

  // Mode A: Adapt to table shape -> detects "circle", aspect ~1.0, smooth 64-vertex circular contour!
  const shapeFit = fitTableCalibrationGeometry({
    cameraContour: detected.contour,
    cameraToProjector: camToProj,
    projectorToCamera: projToCam,
    projectorSize: { width: projW, height: projH },
    fitMode: "table-shape",
  });
  assert.equal(shapeFit.detectedKind, "circle");
  assert.equal(shapeFit.tableShape.fitMode, "table-shape");
  assert.ok(Math.abs(shapeFit.aspectRatio - 1.0) < 0.08, `Expected ~1.0 aspect for circle, got ${shapeFit.aspectRatio}`);
  assert.ok(Array.isArray(shapeFit.tableShape.contour) && shapeFit.tableShape.contour.length >= 24);
  // Probes MUST exclude the 4 OBB corners (0,0),(1,0),(1,1),(0,1) which sit in empty air outside the round table!
  const probes = buildInteriorTableProbes(shapeFit.initialGrid, shapeFit.boardMapper);
  assert.ok(probes.length >= 16, `Expected >=16 interior probes on round table, got ${probes.length}`);
  for (const probe of probes) {
    assert.ok(Math.hypot(probe.source.x - 0.5, probe.source.y - 0.5) < 0.49, "Every probe dot must physically land inside the round tabletop!");
  }
  normalizeGrid(shapeFit.initialGrid, { width: projW, height: projH });

  // Mode B: Force rectangular -> inscribes maximum square strictly INSIDE the circle (zero overhang onto floor!)
  const rectFit = fitTableCalibrationGeometry({
    cameraContour: detected.contour,
    cameraToProjector: camToProj,
    projectorToCamera: projToCam,
    projectorSize: { width: projW, height: projH },
    fitMode: "rectangle",
  });
  assert.equal(rectFit.detectedKind, "circle");
  assert.equal(rectFit.tableShape.fitMode, "rectangle");
  assert.equal(rectFit.tableShape.contour, null);
  assert.ok(Math.abs(rectFit.aspectRatio - 1.0) < 0.12, `Inscribed rectangle in circle should be ~square, got ${rectFit.aspectRatio}`);
  for (const corner of rectFit.projectorCorners) {
    const distFromCenter = Math.hypot(corner.x - 960, corner.y - 540);
    assert.ok(
      distFromCenter <= circleRadiusProj + 3,
      `Every corner of forced rectangle must stay ON the round table (dist ${distFromCenter.toFixed(1)} <= ${circleRadiusProj})`,
    );
  }
  normalizeGrid(rectFit.initialGrid, { width: projW, height: projH });
});

test("Scenario T4: Rotated oval table (18° tilt, 1.65:1) aligns OBB cleanly & switches between oval contour and inscribed rectangle", () => {
  const camW = 640;
  const camH = 480;
  const projW = 1920;
  const projH = 1080;
  const camToProj = ({ x, y }) => ({ x: 160 + (x / camW) * 1600, y: 60 + (y / camH) * 960 });
  const projToCam = ({ x, y }) => ({ x: ((x - 160) / 1600) * camW, y: ((y - 60) / 960) * camH });

  const angleRad = (18 * Math.PI) / 180;
  const cosA = Math.cos(angleRad);
  const sinA = Math.sin(angleRad);
  const rx = 495; // major semi-axis
  const ry = 300; // minor semi-axis -> aspect 1.65

  const isInsideOval = (px, py) => {
    const dx = px - 960;
    const dy = py - 540;
    const lx = dx * cosA + dy * sinA;
    const ly = -dx * sinA + dy * cosA;
    return (lx * lx) / (rx * rx) + (ly * ly) / (ry * ry) <= 1.0;
  };

  const frame = renderSyntheticTableFrame(camW, camH, (x, y) => {
    const p = camToProj({ x, y });
    return isInsideOval(p.x, p.y);
  }, {
    floorRgb: [30, 34, 42],
    tableRgb: [62, 118, 88], // green gaming felt oval
  });

  const inliers = [];
  for (let a = 0; a < 16; a++) {
    for (const s of [0.35, 0.7]) {
      const ang = (Math.PI * 2 * a) / 16;
      const lx = Math.cos(ang) * rx * s;
      const ly = Math.sin(ang) * ry * s;
      const px = 960 + lx * cosA - ly * sinA;
      const py = 540 + lx * sinA + ly * cosA;
      inliers.push(projToCam({ x: px, y: py }));
    }
  }

  const detected = detectTableContourFromFrame(frame, { inlierCamPoints: inliers });
  const ovalFit = fitTableCalibrationGeometry({
    cameraContour: detected.contour,
    cameraToProjector: camToProj,
    projectorToCamera: projToCam,
    projectorSize: { width: projW, height: projH },
    fitMode: "table-shape",
  });
  assert.equal(ovalFit.detectedKind, "oval");
  assert.ok(Math.abs(ovalFit.aspectRatio - 1.65) < 0.12, `Expected ~1.65 oval aspect, got ${ovalFit.aspectRatio}`);
  assert.ok(ovalFit.tableShape.contour.length >= 24);
  normalizeGrid(ovalFit.initialGrid, { width: projW, height: projH });

  const rectFit = fitTableCalibrationGeometry({
    cameraContour: detected.contour,
    cameraToProjector: camToProj,
    projectorToCamera: projToCam,
    projectorSize: { width: projW, height: projH },
    fitMode: "rectangle",
  });
  assert.equal(rectFit.tableShape.fitMode, "rectangle");
  assert.equal(rectFit.tableShape.contour, null);
  for (const corner of rectFit.projectorCorners) {
    // Allow tiny 5px rasterization tolerance on the 495px oval
    const dx = corner.x - 960;
    const dy = corner.y - 540;
    const lx = dx * cosA + dy * sinA;
    const ly = -dx * sinA + dy * cosA;
    const normR = (lx * lx) / ((rx + 6) ** 2) + (ly * ly) / ((ry + 6) ** 2);
    assert.ok(normR <= 1.0, `Inscribed rectangle corner must lie strictly inside rotated oval (normR=${normR.toFixed(3)})`);
  }
  normalizeGrid(rectFit.initialGrid, { width: projW, height: projH });
});

test("Scenario T5: Oversized table (larger than projector throw) & low-contrast fallback never fail", () => {
  const projW = 1920;
  const projH = 1080;
  // Table extends well beyond projector [0..1920]x[0..1080]
  const hugeContour = [
    { x: -300, y: -200 },
    { x: 2220, y: -200 },
    { x: 2220, y: 1280 },
    { x: -300, y: 1280 },
  ];
  const fitted = fitTableCalibrationGeometry({
    cameraContour: hugeContour,
    cameraToProjector: p => p,
    projectorToCamera: p => p,
    projectorSize: { width: projW, height: projH },
    fitMode: "table-shape",
  });
  assert.equal(fitted.clippedToProjector, true);
  const grid = normalizeGrid(fitted.initialGrid, { width: projW, height: projH });
  assert.equal(grid.points.length, 25);

  // Uniform low-contrast frame (table & floor identical color) -> cleanly falls back to plane inliers
  const flatFrame = renderSyntheticTableFrame(320, 240, () => true, {
    floorRgb: [40, 40, 40],
    tableRgb: [40, 40, 40],
    noiseAmp: 1,
  });
  const inliers = [
    { x: 60, y: 50 },
    { x: 260, y: 50 },
    { x: 260, y: 190 },
    { x: 60, y: 190 },
  ];
  const fallback = detectTableContourFromFrame(flatFrame, { inlierCamPoints: inliers });
  assert.equal(fallback.usedPlaneFallback, true);
  assert.ok(fallback.contour.length >= 4);

  // Max inscribed rectangle sanity check on a unit circle
  const unitCircle = Array.from({ length: 64 }, (_, i) => {
    const a = (2 * Math.PI * i) / 64;
    return { x: 0.5 + 0.5 * Math.cos(a), y: 0.5 + 0.5 * Math.sin(a) };
  });
  const rect = computeMaxInscribedRectangle(unitCircle, 128);
  assert.ok(rect.areaRatio > 0.44 && rect.areaRatio < 0.52, `Inscribed square in unit circle should cover ~0.48-0.50, got ${rect.areaRatio}`);
});

test("Scenario T6: Calibration session allows live preview updates & Server + Real Chromium verify oval table-shape output clipping", async (t) => {
  // 1. Calibration session allows updating review preview live (Adapt to table shape <-> Force rectangular)
  const session = createCalibrationSession();
  const fakeOutput = { id: "out-1", socket: { destroyed: false } };
  const started = session.start({ boardId: "b1", generation: 1, gridAt: null, output: fakeOutput });
  const pat = session.pattern(started.id, [{ x: 0.5, y: 0.5 }]);
  assert.equal(session.shown(started.id, pat.step, "out-1", 1920, 1080, { generation: 1, sequence: 10 }), true);
  const frameReady = { generation: 1, sequence: 15 };
  assert.ok(session.review(started.id, frameReady, { id: started.id, boardId: "b1", tableShape: { fitMode: "table-shape" } }));
  // Live second review update while already reviewing MUST succeed without re-capturing camera dots!
  assert.ok(session.review(started.id, frameReady, { id: started.id, boardId: "b1", tableShape: { fitMode: "rectangle" } }));
  assert.equal(session.preview().tableShape.fitMode, "rectangle");

  const { existsSync } = await import("node:fs");
  if (!existsSync(path.join(process.cwd(), "extensions", "wargame", "index.mjs"))) {
    return;
  }

  // 2. Real server.mjs + Headless Chromium verification of table-calibration persistence & pixel-level oval clipping!
  const findFreePort = (startAt = 5420) => new Promise((resolve, reject) => {
    const tryPort = (p) => {
      const s = net.createServer();
      s.unref();
      s.once("error", () => (p < startAt + 80 ? tryPort(p + 1) : reject(new Error("no port"))));
      s.listen(p, "127.0.0.1", () => { const chosen = s.address().port; s.close(() => resolve(chosen)); });
    };
    tryPort(startAt);
  });

  const tempDir = mkdtempSync(path.join(tmpdir(), "ttb-table-cal-"));
  const port = await findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ["server.mjs"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      TT_BEAMER_PLATFORM_STATE_PATH: path.join(tempDir, "platform-state.json"),
      TT_BEAMER_LIVE_LOG_PATH: path.join(tempDir, "live-sync.jsonl"),
      TT_BEAMER_XENO_STATE_PATH: path.join(tempDir, "xeno-state.json"),
    },
  });

  let createdBoardId = null;
  let savedAssetPath = null;
  try {
    for (let i = 0; i < 60; i++) {
      await delay(150);
      try {
        const r = await fetch(`${baseUrl}/api/platform/catalog`);
        if (r.ok) break;
      } catch {}
    }

    // Create a blank wargame board with table-shape mode
    const createRes = await fetch(`${baseUrl}/api/platform/boards/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: baseUrl },
      body: JSON.stringify({
        boardId: `oval-cal-test-${Date.now().toString(36)}`,
        name: "Oval Test Table",
        gameCategory: "wargame",
        width: 48,
        height: 30,
        unit: "in",
        tableShapeFitMode: "table-shape",
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    createdBoardId = created.board.boardId;

    // Starting auto-calibration on a fresh server (selectedBoard === null) with the dashboard's active boardId
    // must sync selectedBoard automatically instead of failing with "Select the board you want to calibrate."
    const startCalRes = await fetch(`${baseUrl}/api/calibration`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: baseUrl },
      body: JSON.stringify({ action: "start", boardId: createdBoardId }),
    });
    const startCalBody = await startCalRes.json();
    assert.notEqual(
      startCalBody.error,
      "Select the board you want to calibrate.",
      "Auto-calibration start must accept and sync the active dashboard boardId even when liveSessionState.selectedBoard was null",
    );
    const liveAfterStart = await (await fetch(`${baseUrl}/api/live/snapshot`)).json();
    assert.equal(liveAfterStart?.session?.snapshot?.selectedBoard, createdBoardId);

    // Apply a calibrated oval table shape + tiny valid PNG snapshot via /api/platform/table-calibration/apply
    const ovalContour = Array.from({ length: 48 }, (_, i) => {
      const a = (2 * Math.PI * i) / 48;
      return [Number((0.5 + 0.5 * Math.cos(a)).toFixed(4)), Number((0.5 + 0.5 * Math.sin(a)).toFixed(4))];
    });
    const tinyPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const applyRes = await fetch(`${baseUrl}/api/platform/table-calibration/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: baseUrl },
      body: JSON.stringify({
        boardId: createdBoardId,
        tableShape: normalizeTableShape({
          fitMode: "table-shape",
          detectedKind: "oval",
          contour: ovalContour,
          aspectRatio: 1.5,
          calibratedAt: "2026-12-15T13:30:00Z",
        }),
        imageDataUrl: tinyPng,
        imageWidth: 1500,
        imageHeight: 1000,
        syncAspectHeight: true,
      }),
    });
    assert.equal(applyRes.status, 200);
    const applied = await applyRes.json();
    assert.equal(applied.ok, true);
    assert.equal(applied.tableShape.detectedKind, "oval");
    assert.equal(applied.snapshot.config.physicalSize.width, 48);
    assert.equal(applied.snapshot.config.physicalSize.height, 32, "Height must sync cleanly to 48 / 1.5 = 32 in");
    assert.ok(applied.image?.imageSrc?.startsWith("/config/boards/assets/"));
    savedAssetPath = path.join(process.cwd(), applied.image.imageSrc.replace(/^\//, ""));
    assert.equal(existsSync(savedAssetPath), true, "Rectified table snapshot asset must exist on disk");

    // Verify explicit physicalSize + globalRigScale persistence (from the 1-time global ruler wizard!)
    const scaleApplyRes = await fetch(`${baseUrl}/api/platform/table-calibration/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: baseUrl },
      body: JSON.stringify({
        boardId: createdBoardId,
        tableShape: applied.tableShape,
        physicalSize: { width: 60, height: 32, unit: "in" },
        globalRigScale: { projectorWidthIn: 65.45, projectorHeightIn: 36.82, unit: "in", source: "scale-wizard" },
      }),
    });
    assert.equal(scaleApplyRes.status, 200);
    const scaledApplied = await scaleApplyRes.json();
    assert.equal(scaledApplied.snapshot.config.physicalSize.width, 60);
    assert.equal(scaledApplied.snapshot.config.physicalSize.height, 32);
    assert.equal(scaledApplied.snapshot.config.physicalSize.unit, "in");
    assert.equal(scaledApplied.snapshot.globalRigScale.projectorWidthIn, 65.45);
    const rigGetRes = await fetch(`${baseUrl}/api/platform/rig-scale`);
    assert.equal(rigGetRes.status, 200);
    const rigGetJson = await rigGetRes.json();
    assert.equal(rigGetJson.rigScale.projectorWidthIn, 65.45);
    assert.equal(rigGetJson.rigScale.projectorHeightIn, 36.82);

    const scalePreviewRes = await fetch(`${baseUrl}/api/platform/rig-scale/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: baseUrl },
      body: JSON.stringify({ boardId: createdBoardId, scaleCheck: { barSpan: 0.30, width: 60, height: 32, unit: "in", spotlight: true } }),
    });
    assert.equal(scalePreviewRes.status, 204);
    await fetch(`${baseUrl}/api/platform/rig-scale/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: baseUrl },
      body: JSON.stringify({ boardId: createdBoardId, scaleCheck: null }),
    });

    // Verify real Chromium HTML5 Canvas pixel-level output clipping to oval contour!
    const puppeteer = (await import("puppeteer")).default;
    const { detectChromiumBinary } = await import("../src/server/ssr-browser-detect.mjs");
    const detected = await detectChromiumBinary();
    const browser = await puppeteer.launch({
      headless: true,
      ...(detected?.path ? { executablePath: detected.path } : {}),
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    try {
      const page = await browser.newPage();
      await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded", timeout: 15000 });
      await page.waitForFunction(() => Boolean(window.TT_BEAMER_PLATFORM_OVERLAY), { timeout: 10000 });

      const pixelCheck = await page.evaluate(({ boardId, snap }) => {
        const canvas = document.createElement("canvas");
        canvas.width = 400;
        canvas.height = 400;
        const c = canvas.getContext("2d");
        // Paint full bright green animation across the entire board canvas (including corners outside the oval!)
        c.fillStyle = "rgba(0, 255, 128, 1)";
        c.fillRect(0, 0, 400, 400);
        window.TT_BEAMER_PLATFORM_OVERLAY.setSnapshot(snap);
        window.TT_BEAMER_PLATFORM_OVERLAY.drawBoardPlatformOverlays(c, { id: boardId, rooms: [] }, {
          width: 400,
          height: 400,
          output: true,
        });
        const centerPx = c.getImageData(200, 200, 1, 1).data;
        const cornerPx = c.getImageData(8, 8, 1, 1).data; // outside the oval rim!
        return {
          centerAlpha: centerPx[3],
          centerGreen: centerPx[1],
          cornerAlpha: cornerPx[3],
        };
      }, { boardId: createdBoardId, snap: applied.snapshot });

      assert.equal(pixelCheck.centerAlpha, 255, "Pixels inside the calibrated oval table must stay 100% visible");
      assert.ok(pixelCheck.centerGreen >= 200, "Interior animation color must be preserved");
      assert.equal(pixelCheck.cornerAlpha, 0, "Pixels outside the oval table rim MUST be clipped to alpha 0 on projector output!");

      // Verify calibration preview renders the cyan projected Measure Bar cleanly!
      const barCheck = await page.evaluate(({ boardId }) => {
        const canvas = document.createElement("canvas");
        canvas.width = 640;
        canvas.height = 360;
        const c = canvas.getContext("2d");
        window.TT_BEAMER_PLATFORM_OVERLAY.setCalibrationPreview({
          id: "cal-bar-test",
          boardId,
          tableShape: { fitMode: "table-shape", detectedKind: "rectangle", contour: null, aspectRatio: 1.875 },
          scaleCheck: { barSpan: 0.30, width: 60, height: 32, unit: "in" },
        });
        window.TT_BEAMER_PLATFORM_OVERLAY.drawBoardPlatformOverlays(c, { id: boardId, rooms: [] }, {
          width: 640, height: 360, output: true,
        });
        // Sample right on the horizontal cyan bar center (x=320, y=Math.round(360*0.64)=230)
        const barPx = c.getImageData(320, Math.round(360 * 0.64), 1, 1).data;
        window.TT_BEAMER_PLATFORM_OVERLAY.setCalibrationPreview(null);
        return { r: barPx[0], g: barPx[1], b: barPx[2], a: barPx[3] };
      }, { boardId: createdBoardId });
      assert.ok(barCheck.g > 160 && barCheck.b > 180 && barCheck.a === 255, `Projected cyan measure bar must render vividly, got ${JSON.stringify(barCheck)}`);

      // Verify rectifyTableSnapshotToDataUrl seamlessly edge-clamps a bottom-right corner slightly outside camera FOV (no black corner strip!)
      const cornerFix = await page.evaluate(async () => {
        const mod = await import("/src/app/runtime/calibration/table-calibration.js");
        const sw = 160, sh = 100;
        const rgba = new Uint8ClampedArray(sw * sh * 4);
        for (let i = 0; i < sw * sh; i++) {
          rgba[i * 4] = 180; rgba[i * 4 + 1] = 184; rgba[i * 4 + 2] = 188; rgba[i * 4 + 3] = 255;
        }
        const mapper = { at: ({ x, y }) => ({ x: 6 + x * 162, y: 4 + y * 92 }) }; // BR at x=168 > sw=160
        const out = mod.rectifyTableSnapshotToDataUrl({ width: sw, height: sh, rgba }, mapper, {
          fitMode: "table-shape", detectedKind: "rectangle", aspectRatio: 1.88, contour: null,
        }, { maxDim: 160 });
        const img = new Image();
        await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = out.dataUrl; });
        const c = document.createElement("canvas");
        c.width = img.width; c.height = img.height;
        const ctx = c.getContext("2d");
        ctx.drawImage(img, 0, 0);
        return Array.from(ctx.getImageData(img.width - 2, img.height - 2, 1, 1).data);
      });
      assert.ok(cornerFix[0] > 150 && cornerFix[1] > 150, `Out-of-FOV corner must blend seamlessly instead of pitch black, got ${cornerFix}`);
    } finally {
      await browser.close();
    }
  } finally {
    proc.kill("SIGTERM");
    await delay(250);
    rmSync(tempDir, { recursive: true, force: true });
    // Clean up temporary test board JSON & generated assets from config/boards/
    if (createdBoardId) {
      rmSync(path.join(process.cwd(), "config", "boards", `${createdBoardId}.json`), { force: true });
      rmSync(path.join(process.cwd(), "config", "boards", "assets", `${createdBoardId}-surface.svg`), { force: true });
    }
    if (savedAssetPath) rmSync(savedAssetPath, { force: true });
  }
});

test("Scenario T7: Opposite 180°-rotated ceiling projector & steep perspective trapezoid stay camera-upright and classify as rectangle", () => {
  const projW = 1280;
  const projH = 720;
  // Simulate a steep off-axis ceiling projector mounted 180° opposite the camera:
  // camera TL (150, 90) -> projector BR (1060, 610), camera BR (820, 460) -> projector TL (260, 120),
  // with strong perspective trapezoid taper in projector pixels!
  const camQuad = [
    { x: 150, y: 90 },
    { x: 810, y: 110 },
    { x: 840, y: 460 },
    { x: 120, y: 440 },
  ];
  const projTrapezoid = [
    { x: 1050, y: 600 }, // camera TL -> projector BR
    { x: 240, y: 580 },  // camera TR -> projector BL
    { x: 320, y: 120 },  // camera BR -> projector TL (strong keystone taper!)
    { x: 960, y: 140 },  // camera BL -> projector TR
  ];
  const Hc2p = solve4PointHomography(camQuad, projTrapezoid);
  const Hp2c = solve4PointHomography(projTrapezoid, camQuad);
  const fitted = fitTableCalibrationGeometry({
    cameraContour: camQuad,
    cameraToProjector: p => projectPoint(Hc2p, p),
    projectorToCamera: p => projectPoint(Hp2c, p),
    projectorSize: { width: projW, height: projH },
    fitMode: "table-shape",
  });
  assert.equal(fitted.detectedKind, "rectangle", "Sharp keystoned perspective trapezoid must classify as rectangle");
  // Verify Board (0,0) aligns with camera TOP-LEFT (not flipped 180° to camera bottom-right!)
  const camTL = fitted.boardMapper.at({ x: 0, y: 0 });
  const camTR = fitted.boardMapper.at({ x: 1, y: 0 });
  const camBR = fitted.boardMapper.at({ x: 1, y: 1 });
  assert.ok(camTL.x < camTR.x && camTL.y < camBR.y, `Expected upright camera alignment, got TL=(${camTL.x},${camTL.y}) TR=(${camTR.x},${camTR.y}) BR=(${camBR.x},${camBR.y})`);
  assert.ok(Math.hypot(camTL.x - 150, camTL.y - 90) < 4, "Board (0,0) must map to camera top-left");
  normalizeGrid(fitted.initialGrid, { width: projW, height: projH });
});

test("Scenario T8: Richly printed Grimdark battlemat over oak parquet floor with cast shadow & specular glare segments cleanly via floor-exclusion", () => {
  const w = 640;
  const h = 360;
  const rgba = new Uint8ClampedArray(w * h * 4);
  const pixels = new Uint8Array(w * h);
  // Table sits at [160..480] x [80..280] (aspect 320/200 = 1.6)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      const inTable = x >= 160 && x <= 480 && y >= 80 && y <= 280;
      let r, g, b;
      if (inTable) {
        // High-variance printed battlemat: charred charcoal borders, tan rubble patches, red lava rivers, dark craters!
        const edgeDist = Math.min(x - 160, 480 - x, y - 80, 280 - y);
        if (edgeDist < 12) {
          r = 34; g = 33; b = 35;
        } else if (Math.abs((x - 390) + 0.25 * (y - 180)) < 14) {
          r = 195; g = 42; b = 28; // bright lava crack
        } else if (((x >> 4) + (y >> 4)) % 3 === 0) {
          r = 168; g = 148; b = 118; // tan rubble matching floor luminance!
        } else {
          r = 52; g = 46; b = 42; // dark soot/ruins
        }
      } else {
        // Warm oak parquet floor with 1px horizontal plank seams + bottom cast shadow + ceiling glare!
        r = 175; g = 149; b = 123;
        if (y % 18 === 0) { r -= 42; g -= 38; b -= 34; } // thin plank mortar seam
        if (x >= 164 && x <= 482 && y > 280 && y <= 298) {
          // Cast table shadow directly under bottom edge (darker warm wood)
          const f = 0.62 + 0.38 * ((y - 280) / 18);
          r = Math.round(r * f); g = Math.round(g * f); b = Math.round(b * f);
        } else if (y > 298 && y <= 330 && x >= 220 && x <= 420) {
          // Overhead ceiling lamp glossy reflection (+white glare)
          r = Math.min(255, r + 26); g = Math.min(255, g + 34); b = Math.min(255, b + 40);
        }
      }
      rgba[idx * 4] = r;
      rgba[idx * 4 + 1] = g;
      rgba[idx * 4 + 2] = b;
      rgba[idx * 4 + 3] = 255;
      pixels[idx] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
    }
  }

  const inliers = [];
  for (const u of [0.18, 0.5, 0.82]) {
    for (const v of [0.18, 0.5, 0.82]) {
      inliers.push({ x: 160 + u * 320, y: 80 + v * 200 });
    }
  }
  const detected = detectTableContourFromFrame({ width: w, height: h, rgba, pixels }, { inlierCamPoints: inliers });
  assert.equal(detected.usedPlaneFallback, false, "Patterned battlemat must segment cleanly without plane fallback");
  const xs = detected.contour.map(p => p.x);
  const ys = detected.contour.map(p => p.y);
  assert.ok(Math.abs(Math.min(...xs) - 160) < 10, `Left edge off: ${Math.min(...xs)}`);
  assert.ok(Math.abs(Math.max(...xs) - 480) < 10, `Right edge off: ${Math.max(...xs)}`);
  assert.ok(Math.abs(Math.min(...ys) - 80) < 10, `Top edge off: ${Math.min(...ys)}`);
  assert.ok(Math.abs(Math.max(...ys) - 280) < 12, `Bottom edge should exclude cast shadow & glare, got ${Math.max(...ys)}`);
});

test("Scenario T9: Wide-angle barrel-distorted camera (k1=0.16) + bright side gradient + leaf seams snaps to exact 4 table edges", () => {
  const cw = 960;
  const ch = 540;
  const projW = 1920;
  const projH = 1080;
  const aspect = cw / ch;
  const trueK1 = 0.16;

  // Undistorted camera -> distorted camera (barrel distortion)
  const distort = (ux, uy) => {
    const nx = ux / cw - 0.5;
    const ny = uy / ch - 0.5;
    const ru = Math.hypot(nx * aspect, ny);
    if (ru < 1e-9) return { x: ux, y: uy };
    let rd = ru;
    for (let i = 0; i < 8; i++) rd -= (rd * (1 + trueK1 * rd * rd) - ru) / (1 + 3 * trueK1 * rd * rd);
    const s = rd / ru;
    return { x: (0.5 + nx * s) * cw, y: (0.5 + ny * s) * ch };
  };
  const undistort = (cx, cy) => {
    const nx = cx / cw - 0.5;
    const ny = cy / ch - 0.5;
    const r2 = (nx * aspect) * (nx * aspect) + ny * ny;
    const f = 1 + trueK1 * r2;
    return { x: (0.5 + nx * f) * cw, y: (0.5 + ny * f) * ch };
  };

  // True physical table occupies projector [0.08..0.92] x [0.06..0.90] (undistorted cam [90..870] x [45..495])
  const projCornersTrue = [
    { x: projW * 0.08, y: projH * 0.06 },
    { x: projW * 0.92, y: projH * 0.06 },
    { x: projW * 0.92, y: projH * 0.90 },
    { x: projW * 0.08, y: projH * 0.90 },
  ];
  const undistCamCornersTrue = [
    { x: 90, y: 45 },
    { x: 870, y: 45 },
    { x: 870, y: 495 },
    { x: 90, y: 495 },
  ];
  const Hp2u = solve4PointHomography(projCornersTrue, undistCamCornersTrue);
  const Hu2p = solve4PointHomography(undistCamCornersTrue, projCornersTrue);

  // Build synthetic 9x7 projector dots: inner 25 dots are seed inliers; outer tabletop ring + floor outlier in allPairs!
  const allPairs = [];
  const seedInliers = [];
  let id = 1;
  for (let r = 0; r < 7; r++) {
    for (let c = 0; c < 9; c++) {
      const px = ((c + 0.5) / 9) * projW;
      const py = ((r + 0.5) / 7) * projH;
      const onTable = px >= projW * 0.08 && px <= projW * 0.92 && py >= projH * 0.06 && py <= projH * 0.90;
      const u = projectPoint(Hp2u, { x: px, y: py });
      const d = distort(u.x, u.y);
      const pair = onTable
        ? { id, src: { x: px, y: py }, dst: d }
        : { id, src: { x: px, y: py }, dst: { x: d.x + 55, y: d.y + 40 } }; // floor parallax jump!
      allPairs.push(pair);
      if (onTable && c >= 2 && c <= 6 && r >= 1 && r <= 5) seedInliers.push(pair);
      id++;
    }
  }
  const baseFit = { at: pt => projectPoint(Hp2u, pt), matrix: Hp2u, inverse: Hu2p, inliers: seedInliers };
  const planeFit = fitRadialDistortedPlane(allPairs, baseFit, cw, ch, { width: projW, height: projH }, 10, ch * 0.18);
  assert.ok(Math.abs(planeFit.lensK1 - trueK1) < 0.015, `Expected k1 ≈ ${trueK1}, got ${planeFit.lensK1}`);
  assert.ok(planeFit.inliers.length > seedInliers.length + 10, `Expected outer tabletop dots recovered (${planeFit.inliers.length} vs ${seedInliers.length})`);
  // Floor outliers must remain excluded
  for (const inl of planeFit.inliers) {
    assert.ok(inl.src.x >= projW * 0.08 && inl.src.x <= projW * 0.92 && inl.src.y >= projH * 0.06 && inl.src.y <= projH * 0.90, "Floor outlier must not enter tabletop inliers");
  }

  // Render realistic barrel-distorted white dining table with curved bright-left lighting & 2 thin dark vertical leaf seams!
  const rgba = new Uint8ClampedArray(cw * ch * 4);
  const pixels = new Uint8Array(cw * ch);
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const u = undistort(x, y);
      const inTable = u.x >= 90 && u.x <= 870 && u.y >= 45 && u.y <= 495;
      let r, g, b;
      if (inTable) {
        const tx = (u.x - 90) / 780;
        // Curved non-linear lighting (bright left edge L=198 -> shaded center L=136 -> right L=152)
        const bright = 136 + 62 * Math.pow(Math.max(0, 1 - tx * 1.9), 2) + 16 * Math.max(0, tx - 0.5);
        r = Math.round(bright - 4);
        g = Math.round(bright + 2);
        b = Math.round(bright + 6);
        // Two thin vertical table leaf seams
        if (Math.abs(u.x - 410) < 1.5 || Math.abs(u.x - 560) < 1.5) { r = 28; g = 30; b = 32; }
      } else {
        // Dark room couch on left, warm oak floor on top/right
        if (x < 90 && y > 120) { r = 42; g = 45; b = 36; }
        else { r = 98; g = 74; b = 44; }
      }
      const idx = y * cw + x;
      rgba[idx * 4] = r; rgba[idx * 4 + 1] = g; rgba[idx * 4 + 2] = b; rgba[idx * 4 + 3] = 255;
      pixels[idx] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
    }
  }

  const frame = { width: cw, height: ch, rgba, pixels };
  const camToProj = pt => {
    const res = { ...planeFit.inverseAt(pt) };
    for (let i = 0; i < 4; i++) {
      const a = planeFit.at(res);
      const b = planeFit.at({ x: res.x + 1, y: res.y });
      const c = planeFit.at({ x: res.x, y: res.y + 1 });
      const det = (b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y);
      const ux = ((pt.x - a.x) * (c.y - a.y) - (pt.y - a.y) * (c.x - a.x)) / det;
      const uy = ((pt.y - a.y) * (b.x - a.x) - (pt.x - a.x) * (b.y - a.y)) / det;
      res.x += ux; res.y += uy;
      if (Math.hypot(ux, uy) < 0.05) break;
    }
    return res;
  };
  const det = detectTableContourFromFrame(frame, { inlierCamPoints: planeFit.inliers.map(p => p.dst) });
  assert.equal(det.usedPlaneFallback, false);
  const fitted = fitTableCalibrationGeometry({
    cameraContour: det.contour,
    cameraToProjector: camToProj,
    projectorToCamera: pt => planeFit.at(pt),
    projectorSize: { width: projW, height: projH },
    fitMode: "table-shape",
    frame,
  });
  assert.equal(fitted.detectedKind, "rectangle", "Wide-angle rectangular table must classify cleanly as rectangle");
  assert.equal(fitted.tableShape.contour, null, "Clean rectangle must have no jagged clip contour");
  // Verify ALL 4 fitted projector corners land within 8px of the true physical corners (zero edge shrinkage!)
  for (let i = 0; i < 4; i++) {
    const err = Math.hypot(fitted.projectorCorners[i].x - projCornersTrue[i].x, fitted.projectorCorners[i].y - projCornersTrue[i].y);
    assert.ok(err < 8, `Corner ${i} drifted by ${err.toFixed(1)}px (expected < 8px)`);
  }
  normalizeGrid(fitted.initialGrid, { width: projW, height: projH });
});

test("Scenario T10: 1-time global rig scale reference automatically sizes every future table, battlemat, and rotated mat in exact inches/cm", () => {
  // Projector physically covers 65.45" x 36.82" (16:9) on the tabletop plane.
  const trueProjWIn = 65.45;
  const trueProjHIn = 36.82;

  const makeRectNormGrid = (cx, cy, wIn, hIn, angleRad = 0) => {
    const ux = Math.cos(angleRad);
    const uy = Math.sin(angleRad);
    const vx = -uy;
    const vy = ux;
    const srcXs = [0, 0.5, 1];
    const srcYs = [0, 0.5, 1];
    const points = [];
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        const lx = (srcXs[c] - 0.5) * wIn;
        const ly = (srcYs[r] - 0.5) * hIn;
        const pxIn = cx + lx * ux + ly * vx;
        const pyIn = cy + lx * uy + ly * vy;
        points.push({ row: r, col: c, x: pxIn / trueProjWIn, y: pyIn / trueProjHIn });
      }
    }
    return { srcXs, srcYs, points };
  };

  // Step 1: First-time calibration on a 60" x 32" extended dining table -> user measures 30% cyan bar as 18.0"
  const bigTableGrid = makeRectNormGrid(trueProjWIn * 0.5, trueProjHIn * 0.5, 60.0, 32.0, 0);
  const derived = deriveRigScaleFromBarMeasurement(bigTableGrid, {
    barLength: 18.0,
    unit: "in",
    barSpan: 0.30,
    projectorSize: { width: 1920, height: 1080 },
  });
  assert.ok(derived, "Bar measurement must derive valid global rig scale");
  assert.ok(Math.abs(derived.rigScale.projectorWidthIn - trueProjWIn) < 0.15, `projWIn off: ${derived.rigScale.projectorWidthIn}`);
  assert.ok(Math.abs(derived.rigScale.projectorHeightIn - trueProjHIn) < 0.15, `projHIn off: ${derived.rigScale.projectorHeightIn}`);
  assert.ok(Math.abs(derived.physicalSize.width - 60.0) < 0.2);
  assert.ok(Math.abs(derived.physicalSize.height - 32.0) < 0.2);

  // Step 2: Later, user puts down a 44" x 30" Warhammer battlemat -> ZERO user input needed!
  const matGrid = makeRectNormGrid(trueProjWIn * 0.5, trueProjHIn * 0.5, 44.0, 30.0, 0);
  const autoMatIn = computeTablePhysicalSizeFromRigScale(matGrid, derived.rigScale, "in");
  assert.ok(Math.abs(autoMatIn.width - 44.0) < 0.2, `Expected 44.0", got ${autoMatIn.width}`);
  assert.ok(Math.abs(autoMatIn.height - 30.0) < 0.2, `Expected 30.0", got ${autoMatIn.height}`);

  // Step 3: Even a 25°-rotated 36" x 24" skirmish mat auto-sizes accurately in cm!
  const rotatedGrid = makeRectNormGrid(trueProjWIn * 0.5, trueProjHIn * 0.5, 36.0, 24.0, (25 * Math.PI) / 180);
  const autoRotCm = computeTablePhysicalSizeFromRigScale(rotatedGrid, derived.rigScale, "cm");
  assert.ok(Math.abs(autoRotCm.width - 36.0 * 2.54) < 0.6, `Expected ${(36 * 2.54).toFixed(1)}cm, got ${autoRotCm.width}`);
  assert.ok(Math.abs(autoRotCm.height - 24.0 * 2.54) < 0.6, `Expected ${(24 * 2.54).toFixed(1)}cm, got ${autoRotCm.height}`);

  // Step 4: Advanced tilted-projector override (independent width & height!)
  const tilted = deriveRigScaleFromTableSize(bigTableGrid, { width: 60.0, height: 35.0, unit: "in" });
  const autoTilted = computeTablePhysicalSizeFromRigScale(bigTableGrid, tilted.rigScale, "in");
  assert.ok(Math.abs(autoTilted.width - 60.0) < 0.2);
  assert.ok(Math.abs(autoTilted.height - 35.0) < 0.2);
});

test("Scenario T11: Beam-clipped top edge & partial-FOV right edge do not block refineBoardPerimeter convergence on reachable table sides", async () => {
  const cw = 800;
  const ch = 450;
  const projW = 1600;
  const projH = 900;
  // Camera <-> projector linear map:
  // proj (0..1600, 0..900) maps to cam (10..820, 26..440) -> top beam edge is at camY = 26,
  // and projector right beam reaches camX = 820 (slightly past the 800px camera sensor!).
  const projToCam = ({ x, y }) => ({
    x: 10 + (x / projW) * 810,
    y: 26 + (y / projH) * 414,
  });
  const camToProj = ({ x, y }) => ({
    x: ((x - 10) / 810) * projW,
    y: ((y - 26) / 414) * projH,
  });
  const projector = {
    projectorToCamera: projToCam,
    cameraToProjector: camToProj,
    correction: (pos, target, obs) => ({
      x: ((target.x - obs.x) / 810) * projW,
      y: ((target.y - obs.y) / 414) * projH,
    }),
  };

  // True physical white tabletop:
  // - TOP edge sits at camY = 18 (8px ABOVE projY = 0 beam limit -> physically clipped!)
  // - BOTTOM edge sits at camY = 398
  // - LEFT edge sits at camX = 70
  // - RIGHT edge tilts from camX = 760 (top) to camX = 806 (bottom, extending 6px past sensor border -> partial side!)
  const isTable = (x, y) => {
    const rightAtY = 760 + ((y - 18) / (398 - 18)) * 46;
    return y >= 18 && y <= 398 && x >= 70 && x <= rightAtY;
  };
  const dark = renderSyntheticTableFrame(cw, ch, isTable, {
    floorRgb: [46, 48, 54],
    tableRgb: [195, 198, 202],
    noiseAmp: 2,
  });

  // Start with a slightly off initial 9x9 grid:
  // - TOP pinned at y = 0 (beam limit)
  // - LEFT 6px too far left (camX = 64 -> onto floor)
  // - BOTTOM 7px too high (camY = 391 -> unused table strip!)
  // - RIGHT 5px too far left
  const initCamCorners = [
    { x: 64, y: 26 },
    { x: 755, y: 26 },
    { x: 801, y: 391 },
    { x: 64, y: 391 },
  ];
  const initProjCorners = initCamCorners.map(camToProj);
  const H = solve4PointHomography(
    [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }],
    initProjCorners,
  );
  const lines = Array.from({ length: 9 }, (_, i) => i / 8);
  const grid = {
    srcXs: lines,
    srcYs: lines,
    points: lines.map(y => lines.map(x => projectPoint(H, { x, y }))),
  };
  const board = { at: s => projToCam(gridPoint(grid, s.x, s.y)) };

  const renderLit = (pathPts) => {
    const pix = new Uint8Array(dark.pixels);
    const camPts = pathPts.map(p => projToCam({
      x: Math.max(0, Math.min(1, p.x)) * projW,
      y: Math.max(0, Math.min(1, p.y)) * projH,
    }));
    for (let i = 0; i < camPts.length; i++) {
      const a = camPts[i];
      const b = camPts[(i + 1) % camPts.length];
      const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) * 2));
      for (let s = 0; s <= steps; s++) {
        const cx = a.x + (b.x - a.x) * (s / steps);
        const cy = a.y + (b.y - a.y) * (s / steps);
        for (let dy = -3; dy <= 3; dy++) {
          for (let dx = -3; dx <= 3; dx++) {
            const x = Math.round(cx + dx);
            const y = Math.round(cy + dy);
            if (x < 0 || x >= cw || y < 0 || y >= ch) continue;
            pix[y * cw + x] = Math.min(255, Math.round(pix[y * cw + x] + 95 * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / 2.2)));
          }
        }
      }
    }
    return { width: cw, height: ch, pixels: pix };
  };

  const rim = await refineBoardPerimeter({
    grid,
    board,
    projector,
    size: { width: projW, height: projH },
    dark,
    scale: 1,
    searchPx: 18,
    maxStepPx: 10,
    clampToBounds: true,
    edgeInsetPx: 0,
    allowPartialSides: true,
    capture: async (pathPts) => renderLit(pathPts),
  });

  assert.equal(rim.perimeter.sides, 4, "Partial-FOV right side must remain active (4/4 sides)");
  assert.ok(rim.perimeter.error < 1.5, `Reachable table edges must converge to < 1.5px P90 (not poisoned by beam-clipped top), got ${rim.perimeter.error}`);
  // TOP row must use 100% of the projector beam (y === 0)
  for (const pt of rim.grid.points[0]) {
    assert.equal(pt.y, 0, `Beam-clipped top row must sit flush at y=0, got ${pt.y}`);
  }
  // BOTTOM edge must expand onto camY ≈ 398 (within 1.5px)
  const botMidCam = projToCam(rim.grid.points[8][4]);
  assert.ok(Math.abs(botMidCam.y - 398) < 1.5, `Bottom edge should converge to camY=398, got ${botMidCam.y.toFixed(2)}`);
  // LEFT edge must snap inward onto camX ≈ 70 (within 1.5px)
  const leftMidCam = projToCam(rim.grid.points[4][0]);
  assert.ok(Math.abs(leftMidCam.x - 70) < 1.5, `Left edge should converge to camX=70, got ${leftMidCam.x.toFixed(2)}`);
  normalizeGrid(rim.grid, { width: projW, height: projH });
});

test("Scenario T12: 4-param off-center lens model + beam-boundary dot & laser-border test patterns recover projector-side top-edge bow while rejecting floor outliers", () => {
  const cw = 960;
  const ch = 540;
  const projW = 1920;
  const projH = 1080;
  const aspect = cw / ch;
  // Realistic off-center wide-angle Pi lens (cx0=0.53, cy0=0.55, k1=0.145, k2=0.04)
  const trueCx0 = 0.53;
  const trueCy0 = 0.55;
  const trueK1 = 0.145;
  const trueK2 = 0.04;

  const distort = (ux, uy) => {
    const nx = ux / cw - trueCx0;
    const ny = uy / ch - trueCy0;
    const ru = Math.hypot(nx * aspect, ny);
    if (ru < 1e-9) return { x: ux, y: uy };
    let rd = ru;
    for (let i = 0; i < 10; i++) {
      const r2 = rd * rd;
      rd -= (rd * (1 + trueK1 * r2 + trueK2 * r2 * r2) - ru) / (1 + 3 * trueK1 * r2 + 5 * trueK2 * r2 * r2);
    }
    const s = rd / ru;
    return { x: (trueCx0 + nx * s) * cw, y: (trueCy0 + ny * s) * ch };
  };

  // True physical projector-to-camera mapping INCLUDING a +11px upward projector-lens bow near y=0
  // (which interior 9x7 dots stopping at y=0.071 CANNOT observe directly!).
  const projCorners = [
    { x: 0, y: 0 }, { x: projW, y: 0 }, { x: projW, y: projH }, { x: 0, y: projH },
  ];
  const undistCamCorners = [
    { x: 40, y: 20 }, { x: 920, y: 20 }, { x: 960, y: 530 }, { x: 0, y: 530 },
  ];
  const Hp2u = solve4PointHomography(projCorners, undistCamCorners);
  const trueProjToCam = (pt) => {
    const u = projectPoint(Hp2u, pt);
    const d = distort(u.x, u.y);
    // Projector-side optical bow localized to the top 6% of the projector throw (up to -11px at y=0!)
    const ny = pt.y / projH;
    const topBow = ny < 0.06 ? -11.0 * Math.pow((0.06 - ny) / 0.06, 1.5) : 0;
    return { x: d.x, y: d.y + topBow };
  };

  // Build interior 9x7 dots (rows 0..5 on tabletop, row 6 on floor)
  const interiorPairs = [];
  let id = 1;
  for (let r = 0; r < 6; r++) {
    for (let c = 0; c < 9; c++) {
      const src = { x: ((c + 0.5) / 9) * projW, y: ((r + 0.5) / 7) * projH };
      interiorPairs.push({ id: id++, src, dst: trueProjToCam(src) });
    }
  }
  const baseFit = { at: pt => projectPoint(Hp2u, pt), matrix: Hp2u, inverse: solve4PointHomography(undistCamCorners, projCorners), inliers: interiorPairs };
  const initialFit = fitRadialDistortedPlane(interiorPairs, baseFit, cw, ch, { width: projW, height: projH }, 10, ch * 0.18);

  // 1. Verify 4-param lens model recovered off-center optical center & tight interior accuracy!
  assert.ok(Math.abs(initialFit.lensCenter.x - trueCx0) < 0.03, `Expected cx0 ≈ ${trueCx0}, got ${initialFit.lensCenter.x}`);
  assert.ok(Math.abs(initialFit.lensCenter.y - trueCy0) < 0.03, `Expected cy0 ≈ ${trueCy0}, got ${initialFit.lensCenter.y}`);
  const intErrs = interiorPairs.map(p => Math.hypot(initialFit.baseAt(p.src).x - p.dst.x, initialFit.baseAt(p.src).y - p.dst.y));
  const meanIntErr = intErrs.reduce((s, e) => s + e, 0) / intErrs.length;
  assert.ok(meanIntErr < 0.6, `4-param lens model should achieve <0.6px mean error on interior dots, got ${meanIntErr.toFixed(2)}px`);

  // Before boundary test patterns, top beam edge (y=0.002) is mispredicted by ~10px due to projector-side bow!
  const beforeTopErr = Math.abs(initialFit.at({ x: projW * 0.5, y: projH * 0.002 }).y - trueProjToCam({ x: projW * 0.5, y: projH * 0.002 }).y);
  assert.ok(beforeTopErr > 7, `Baseline interior-only extrapolation should miss top projector bow (>7px), got ${beforeTopErr.toFixed(1)}px`);

  const registeredProjector = {
    count: initialFit.inliers.length,
    lensK1: initialFit.lensK1,
    lensK2: initialFit.lensK2,
    lensCenter: initialFit.lensCenter,
    planeTol: 10,
    inlierPairs: initialFit.inliers,
    fit: initialFit,
    projectorToCamera: pt => initialFit.at(pt),
    cameraToProjector: pt => initialFit.inverseAt(pt),
  };

  // 2. Simulate Test Pattern 1 (PROJECTOR_BOUNDARY_DOTS):
  // - TOP dots land on the white tabletop (with the real projector bow!)
  // - BOTTOM dots fall off the table onto the lower floor (+58px parallax jump -> MUST be rejected!)
  const detectedBoundary = [];
  for (const bDot of PROJECTOR_BOUNDARY_DOTS) {
    const src = { x: bDot.x * projW, y: bDot.y * projH };
    const cam = trueProjToCam(src);
    if (bDot.side === "top") {
      detectedBoundary.push({ x: cam.x, y: cam.y, contrast: 95 });
    } else if (bDot.side === "bottom") {
      detectedBoundary.push({ x: cam.x + 12, y: cam.y + 58, contrast: 80 }); // floor parallax outlier!
    }
  }
  const matchedDots = matchProjectorBoundaryDots(detectedBoundary, registeredProjector, { width: projW, height: projH }, { width: cw, height: ch });
  assert.ok(matchedDots.filter(m => m.side === "top").length >= 7, `Expected >=7 top boundary dots matched, got ${matchedDots.filter(m => m.side === "top").length}`);
  assert.equal(matchedDots.filter(m => m.side === "bottom").length, 0, "Floor-parallax bottom boundary dots must be rejected!");

  // 3. Simulate Test Pattern 2 (PROJECTOR_BEAM_BORDER_PATH laser line on dark frame):
  const darkPixels = new Uint8Array(cw * ch).fill(140);
  const borderPixels = new Uint8Array(darkPixels);
  for (let i = 0; i < PROJECTOR_BEAM_BORDER_PATH.length; i++) {
    const a = PROJECTOR_BEAM_BORDER_PATH[i];
    const b = PROJECTOR_BEAM_BORDER_PATH[(i + 1) % PROJECTOR_BEAM_BORDER_PATH.length];
    // Draw TOP edge on tabletop (i === 0); shift BOTTOM edge onto floor by +58px (i === 2)
    for (let s = 0; s <= 120; s++) {
      const t = s / 120;
      const src = { x: (a.x + (b.x - a.x) * t) * projW, y: (a.y + (b.y - a.y) * t) * projH };
      const cam = trueProjToCam(src);
      const cy = i === 2 ? cam.y + 58 : cam.y;
      for (let dy = -3; dy <= 3; dy++) {
        for (let dx = -3; dx <= 3; dx++) {
          const x = Math.round(cam.x + dx);
          const y = Math.round(cy + dy);
          if (x < 0 || x >= cw || y < 0 || y >= ch) continue;
          borderPixels[y * cw + x] = Math.min(255, Math.round(borderPixels[y * cw + x] + 105 * Math.exp(-((x - cam.x) ** 2 + (y - cy) ** 2) / 2.2)));
        }
      }
    }
  }
  const borderMeasured = measureBeamBorderLine(
    { width: cw, height: ch, pixels: darkPixels },
    { width: cw, height: ch, pixels: borderPixels },
    registeredProjector,
    { width: projW, height: projH },
  );
  assert.ok(borderMeasured.edges.top && borderMeasured.edges.top.count >= 8, "Top beam laser border must be measured directly");
  assert.equal(borderMeasured.edges.bottom, null, "Floor-parallax bottom beam border must be rejected");

  // 4. Augment registeredProjector with measured boundary observations and verify top bow is recovered!
  const refined = refineRegisteredProjectorWithBoundary(
    registeredProjector,
    [...matchedDots, ...borderMeasured.pairs],
    cw,
    ch,
    { width: projW, height: projH },
  );
  assert.ok((refined.boundaryCount ?? 0) >= 15, "Refined projector must incorporate verified boundary observations");
  const afterTopErr = Math.abs(refined.projectorToCamera({ x: projW * 0.5, y: projH * 0.002 }).y - trueProjToCam({ x: projW * 0.5, y: projH * 0.002 }).y);
  assert.ok(afterTopErr < 1.5, `Boundary test patterns must recover projector-side top bow to <1.5px, got ${afterTopErr.toFixed(2)}px`);
  const afterMidErr = Math.hypot(
    refined.projectorToCamera({ x: projW * 0.5, y: projH * 0.5 }).x - trueProjToCam({ x: projW * 0.5, y: projH * 0.5 }).x,
    refined.projectorToCamera({ x: projW * 0.5, y: projH * 0.5 }).y - trueProjToCam({ x: projW * 0.5, y: projH * 0.5 }).y,
  );
  assert.ok(afterMidErr < 1.0, `Interior accuracy must stay <1.0px after boundary anchoring, got ${afterMidErr.toFixed(2)}px`);
});
