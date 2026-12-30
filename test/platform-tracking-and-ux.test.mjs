import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  detectAndTrackFiguresFromFrames,
  extractPolarOrientationSignature,
} from "../src/app/runtime/vision/table-object-scanner.js";
import { createOutputCameraUpload } from "../src/server/output-camera-upload.mjs";
import { chooseBestBattlemapRotation, normalizeBoardSurface } from "../src/app/lib/domain/platform-board.js";
import { normalizeFogOfWar, normalizeStamp } from "../src/app/lib/domain/spontaneous-tools.js";
import { createBaseSegVision } from "../src/server/base-seg-vision.mjs";

function makeSolidFrame(w, h, [r, g, b, a = 255]) {
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = a;
  }
  return { width: w, height: h, rgba };
}

function paintCircle(frame, cx, cy, rPx, [r, g, b, a = 255]) {
  const { width: w, height: h, rgba } = frame;
  const r2 = rPx * rPx;
  for (let y = Math.max(0, Math.floor(cy - rPx)); y <= Math.min(h - 1, Math.ceil(cy + rPx)); y++) {
    for (let x = Math.max(0, Math.floor(cx - rPx)); x <= Math.min(w - 1, Math.ceil(cx + rPx)); x++) {
      if ((x - cx) ** 2 + (y - cy) ** 2 <= r2) {
        const o = (y * w + x) * 4;
        rgba[o] = r;
        rgba[o + 1] = g;
        rgba[o + 2] = b;
        rgba[o + 3] = a;
      }
    }
  }
}

function paintRing(frame, cx, cy, rOuter, rInner, [r, g, b, a = 255]) {
  const { width: w, height: h, rgba } = frame;
  for (let y = Math.max(0, Math.floor(cy - rOuter)); y <= Math.min(h - 1, Math.ceil(cy + rOuter)); y++) {
    for (let x = Math.max(0, Math.floor(cx - rOuter)); x <= Math.min(w - 1, Math.ceil(cx + rOuter)); x++) {
      const d = Math.hypot(x - cx, y - cy);
      if (d >= rInner && d <= rOuter) {
        const o = (y * w + x) * 4;
        rgba[o] = r;
        rgba[o + 1] = g;
        rgba[o + 2] = b;
        rgba[o + 3] = a;
      }
    }
  }
}

function paintWingedMini(frame, cx, cy, baseR, wingAngleDeg, bodyRgb = [38, 42, 48]) {
  // Solid circular base
  paintCircle(frame, cx, cy, baseR, bodyRgb);
  // Thin protruding wing extending 2.6 * baseR out along wingAngleDeg
  const rad = (wingAngleDeg * Math.PI) / 180;
  const cosA = Math.cos(rad);
  const sinA = Math.sin(rad);
  const { width: w, height: h, rgba } = frame;
  for (let t = baseR * 0.6; t <= baseR * 2.55; t += 0.6) {
    const halfThick = Math.max(1.4, baseR * 0.24 * (1 - (t / (baseR * 3.0)) * 0.4));
    for (let s = -halfThick; s <= halfThick; s += 0.6) {
      const px = Math.round(cx + cosA * t - sinA * s);
      const py = Math.round(cy + sinA * t + cosA * s);
      if (px >= 0 && px < w && py >= 0 && py < h) {
        const o = (py * w + px) * 4;
        rgba[o] = bodyRgb[0];
        rgba[o + 1] = bodyRgb[1];
        rgba[o + 2] = bodyRgb[2];
        rgba[o + 3] = 255;
      }
    }
  }
}

function angularDiff(a, b) {
  const d = Math.abs((((a - b) % 360) + 540) % 360 - 180);
  return d;
}

test("Point 1: Exact projectorMask subtraction, winged-mini inscribed base lock, close-mini split, 2-frame confirm & hand freeze", () => {
  const W = 440;
  const H = 300;
  const physicalSize = { width: 44, height: 30, unit: "in" }; // 10 px/in
  const emptyWhiteTable = makeSolidFrame(W, H, [222, 224, 226]);

  // 1a. DLP Projector overlay subtraction: 2 real dark minis + huge DLP green/cyan projected Move ring + center OBJ circle!
  const withProjector = { width: W, height: H, rgba: new Uint8ClampedArray(emptyWhiteTable.rgba) };
  const projMask = makeSolidFrame(W, H, [0, 0, 0, 0]);
  // Projected center OBJ circle at (0.50, 0.50) + big 6" Move ring around mini 1
  paintCircle(withProjector, 220, 150, 26, [155, 225, 235]);
  paintCircle(projMask, 220, 150, 26, [120, 220, 240, 220]);
  paintRing(withProjector, 120, 150, 62, 56, [120, 235, 175]);
  paintRing(projMask, 120, 150, 62, 56, [50, 211, 163, 240]);
  // Two real dark miniatures (mini 1 at x=120, y=150; mini 2 at x=320, y=150)
  paintCircle(withProjector, 120, 150, 8, [34, 38, 44]);
  paintCircle(withProjector, 320, 150, 8, [34, 38, 44]);

  const detectedMasked = detectAndTrackFiguresFromFrames(emptyWhiteTable, withProjector, {
    physicalSize,
    projectorMask: projMask,
    suppressProjectedOverlays: true,
  });
  assert.equal(detectedMasked.length, 2, `Expected exactly 2 real figures with zero DLP phantoms, got ${detectedMasked.length}`);

  // 1b. Winged miniature: base center at (0.30, 0.50) = (132, 150) with a long wing sticking to the right (+25px)!
  const withWing = { width: W, height: H, rgba: new Uint8ClampedArray(emptyWhiteTable.rgba) };
  paintWingedMini(withWing, 132, 150, 8.5, 20, [36, 40, 46]);
  const [winged] = detectAndTrackFiguresFromFrames(emptyWhiteTable, withWing, { physicalSize });
  assert.ok(winged, "Winged miniature must be detected");
  const errPx = Math.hypot(winged.position[0] * W - 132, winged.position[1] * H - 150);
  assert.ok(errPx < 4.5, `Inscribed base circle must lock onto true base center (<4.5px), got ${errPx.toFixed(1)}px error`);

  // 1c. Two close-standing 32mm minis just 1.45" (14.5px) apart center-to-center!
  const closeFrame = { width: W, height: H, rgba: new Uint8ClampedArray(emptyWhiteTable.rgba) };
  paintCircle(closeFrame, 190, 150, 7.5, [35, 70, 175]);
  paintCircle(closeFrame, 205, 150, 7.5, [185, 42, 54]);
  const closeFigs = detectAndTrackFiguresFromFrames(emptyWhiteTable, closeFrame, { physicalSize });
  assert.equal(closeFigs.length, 2, `Two close-standing figures 1.5" apart must split cleanly into 2, got ${closeFigs.length}`);

  // 1d. 2-frame stationary confirmation & hand intrusion freeze
  const pendingBuffer = [];
  const transientBlip = { width: W, height: H, rgba: new Uint8ClampedArray(withProjector.rgba) };
  paintCircle(transientBlip, 360, 220, 7, [40, 44, 52]); // new candidate on frame 1
  const afterBlip1 = detectAndTrackFiguresFromFrames(emptyWhiteTable, transientBlip, {
    physicalSize,
    previousFigures: detectedMasked,
    projectorMask: projMask,
    suppressProjectedOverlays: true,
    allowSpawnNew: { pendingBuffer, confirmDistIn: 0.85 },
  });
  assert.equal(afterBlip1.length, 2, "Single-frame blip must NOT spawn immediately during live tracking");

  const afterBlip2 = detectAndTrackFiguresFromFrames(emptyWhiteTable, transientBlip, {
    physicalSize,
    previousFigures: afterBlip1,
    projectorMask: projMask,
    suppressProjectedOverlays: true,
    allowSpawnNew: { pendingBuffer, confirmDistIn: 0.85 },
  });
  assert.equal(afterBlip2.length, 3, "Stationary real figure present on 2 consecutive frames must confirm and spawn");

  // Hand reaching across >25% of table must freeze previous tracks cleanly
  const handFrame = { width: W, height: H, rgba: new Uint8ClampedArray(withProjector.rgba) };
  for (let y = 40; y < 260; y++) {
    for (let x = 140; x < 340; x++) {
      const o = (y * W + x) * 4;
      handFrame.rgba[o] = 175;
      handFrame.rgba[o + 1] = 132;
      handFrame.rgba[o + 2] = 108;
    }
  }
  const frozen = detectAndTrackFiguresFromFrames(emptyWhiteTable, handFrame, {
    physicalSize,
    previousFigures: detectedMasked,
    freezeOnLargeIntrusion: true,
  });
  assert.equal(frozen.length, 2, "Large hand intrusion must freeze previous figure tracks without spawning phantoms");
});

test("Point 5: User-set Front ('Vorne') stays locked during sideways move AND tracks real physical rotation via 36-bin polar signature", () => {
  const W = 440;
  const H = 300;
  const physicalSize = { width: 44, height: 30, unit: "in" };
  const refFrame = makeSolidFrame(W, H, [220, 222, 224]);

  // Frame 1: Winged miniature at (0.30, 0.50) with wing protruding at 25°; user defines Front = 25°!
  const f1 = { width: W, height: H, rgba: new Uint8ClampedArray(refFrame.rgba) };
  paintWingedMini(f1, 132, 150, 9, 25, [35, 45, 58]);
  const [initFig] = detectAndTrackFiguresFromFrames(refFrame, f1, { physicalSize });
  assert.ok(initFig);
  const sig = extractPolarOrientationSignature(f1, initFig.position, 9, 25, { refFrame });
  assert.ok(sig && sig.bins.length === 36 && sig.anisotropy > 0.1, "Must extract strong 36-bin polar orientation signature");

  const lockedFig = {
    ...initFig,
    facingDeg: 25,
    facingSource: "manual",
    facingLockedByUser: true,
    orientationSignature: sig,
  };

  // Frame 2: Move figure 6" STRAIGHT DOWN (90°) WITHOUT rotating it (wing still at 25°)!
  const f2 = { width: W, height: H, rgba: new Uint8ClampedArray(refFrame.rgba) };
  paintWingedMini(f2, 132, 210, 9, 25, [35, 45, 58]);
  const [afterMove] = detectAndTrackFiguresFromFrames(refFrame, f2, {
    physicalSize,
    previousFigures: [lockedFig],
  });
  assert.ok(afterMove.facingLockedByUser === true, "facingLockedByUser must persist across tracking");
  assert.ok(
    angularDiff(afterMove.facingDeg, 25) < 15,
    `Sideways move must respect user Front (~25°), NOT snap to 90° move direction (got ${afterMove.facingDeg}°)`,
  );

  // Frame 3: Physically rotate figure +60° (wing now points at 85°)!
  const f3 = { width: W, height: H, rgba: new Uint8ClampedArray(refFrame.rgba) };
  paintWingedMini(f3, 132, 210, 9, 85, [35, 45, 58]);
  const [afterTurn] = detectAndTrackFiguresFromFrames(refFrame, f3, {
    physicalSize,
    previousFigures: [afterMove],
  });
  assert.equal(afterTurn.facingSource, "user-tracked");
  assert.ok(
    angularDiff(afterTurn.facingDeg, 85) < 16,
    `Physical +60° rotation must be tracked smoothly to ~85° (got ${afterTurn.facingDeg}°)`,
  );
});

test("Daylight drift, cast shadow & unmasked projected HUD pill produce zero phantom figures", () => {
  const W = 592;
  const H = 317;
  const physicalSize = { width: 59.2, height: 31.7, unit: "in" }; // 10 px/in

  // Reference captured at night under cool LEDs [139, 148, 151]
  const nightRef = makeSolidFrame(W, H, [139, 148, 151]);

  // Live frame captured in warm daylight [150, 157, 154] (color-temp shift + auto-exposure drift!)
  const daytimeLive = makeSolidFrame(W, H, [150, 157, 154]);

  // 1) Two real dark physical miniatures (one winged on left, one standard on right)
  paintWingedMini(daytimeLive, 170, 152, 9.5, -35, [34, 42, 46]);
  paintCircle(daytimeLive, 396, 207, 9.5, [28, 36, 40]);

  // 2) Soft warm-daylight cast shadow adjacent to winged mini (~78% of shifted daytime table)
  paintCircle(daytimeLive, 149, 105, 11, [118, 123, 121]);

  // 3) Unmasked projected OBJ C HUD pill + bright amber/white text in center of table
  //    (no projectorMask supplied — simulates misaligned or unmasked projection!)
  paintCircle(daytimeLive, 287, 196, 20, [132, 134, 130]); // translucent dark HUD pill on white table (minY ~75% ref)
  paintRing(daytimeLive, 287, 196, 24, 19, [226, 186, 98]); // bright amber projected ring
  paintCircle(daytimeLive, 287, 196, 6, [232, 232, 224]);   // bright white projected text core

  const figures = detectAndTrackFiguresFromFrames(nightRef, daytimeLive, {
    physicalSize,
    suppressProjectedOverlays: true,
  });

  assert.equal(
    figures.length,
    2,
    `Expected exactly 2 real miniatures under daylight drift + cast shadow + unmasked projected HUD, got ${figures.length}: ${JSON.stringify(figures.map(f => f.position))}`,
  );
  const xs = figures.map(f => f.position[0]).sort((a, b) => a - b);
  assert.ok(Math.abs(xs[0] - 170 / W) < 0.03, `Left winged mini x mismatch: ${xs[0]}`);
  assert.ok(Math.abs(xs[1] - 396 / W) < 0.03, `Right mini x mismatch: ${xs[1]}`);
});

test("Pi first-connect dropout prevention & healthy HDMI audio fast-path", () => {
  const serverSrc = fs.readFileSync(path.join(process.cwd(), "server.mjs"), "utf8");
  assert.match(
    serverSrc,
    /TT_BEAMER_AUTO_RECOVER_PI_AUDIO\s*===\s*["']1["'][\s\S]{0,160}recoverAudioAfterReconnect/,
    "server.mjs must gate automatic Pi HDMI/Chromium reset on first camera frame behind TT_BEAMER_AUTO_RECOVER_PI_AUDIO=1",
  );
  const piScript = fs.readFileSync(path.join(process.cwd(), "scripts", "setup-pi-output.sh"), "utf8");
  assert.match(
    piScript,
    /if \[\[ \$recover == true \]\]; then[\s\S]{0,240}audio_binding_file[\s\S]{0,120}exit 0/,
    "setup-pi-output.sh --recover-audio must exit early without killing Chromium/HDMI when HDMI audio is already healthy",
  );
});

test("Point 4: OutputCameraUpload dynamic targetFps & highResMode headers", async () => {
  const store = createOutputCameraUpload({ address: "127.0.0.1" });
  assert.equal(store.getTargetFps(), 10, "Default live camera target FPS should be 10");
  assert.equal(store.getHighResMode(), false);
  store.setTargetFps(15);
  assert.equal(store.getTargetFps(), 15);
  const tinyJpeg = Buffer.from([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x40, 0x00, 0x40, 0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9,
  ]);
  const fakeReq = {
    socket: { remoteAddress: "127.0.0.1" },
    headers: {
      host: "127.0.0.1:4399",
      origin: "http://127.0.0.1:4399",
      "content-type": "image/jpeg",
      "content-length": String(tinyJpeg.length),
    },
  };
  const up1 = await store.upload(fakeReq, async () => tinyJpeg);
  assert.equal(up1.code, 204);
  assert.equal(up1.headers["X-Camera-Target-Fps"], "15");
  assert.equal(up1.headers["X-Camera-High-Res"], "0");

  store.setHighResMode(true);
  assert.equal(store.getHighResMode(), true);
  const up2 = await store.upload(fakeReq, async () => tinyJpeg);
  assert.equal(up2.code, 204);
  assert.equal(up2.headers["X-Camera-Target-Fps"], "3");
  assert.equal(up2.headers["X-Camera-High-Res"], "1");

  store.setTargetFps(99);
  assert.equal(store.getTargetFps(), 30, "Target FPS clamps safely at 30");
  store.setHighResMode(false);
  assert.equal(store.getHighResMode(), false);
});

test("Points 2, 3, 4, 5, 6 & 7: Full E2E Server + Headless Chromium (Zero Hover Blink, Click-Measure Snap, Stream FPS API, Figure Rings, Auto-Track Select & Manual Align Table Rim)", async (t) => {
  if (!fs.existsSync(path.join(process.cwd(), "extensions", "wargame", "index.mjs"))) {
    t.skip("Requires optional Wargame add-on in extensions/wargame");
    return;
  }
  const puppeteer = (await import("puppeteer")).default;
  const { detectChromiumBinary } = await import("../src/server/ssr-browser-detect.mjs");
  const port = 4399;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ttb-7pts-e2e-"));
  const proc = spawn(process.execPath, ["server.mjs"], {
    env: {
      ...process.env,
      PORT: String(port),
      TT_BEAMER_SSR_ENABLE: "0",
      TT_BEAMER_OUTPUT_CAMERA_IP: "127.0.0.1",
      TT_BEAMER_PLATFORM_STATE_PATH: path.join(tmpDir, "platform-state.json"),
      TT_BEAMER_LIVE_LOG_PATH: path.join(tmpDir, "live.jsonl"),
    },
    stdio: "ignore",
  });

  const wait = ms => new Promise(r => setTimeout(r, ms));
  let createdBoardId = null;
  let uploadedBattlemapName = null;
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

    // Point 4 REST API: set & read stream FPS cleanly via calibration-map
    const fpsResp = await (await fetch(`http://127.0.0.1:${port}/api/platform/camera/stream-settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fps: 15 }),
    })).json();
    assert.equal(fpsResp.ok, true);
    assert.equal(fpsResp.targetFps, 15);

    // Built-in Wargame mode check: automatically present, non-exportable (403), non-deletable (409)!
    const boardsList = await (await fetch(`http://127.0.0.1:${port}/api/boards`)).json();
    const wargameEntry = (boardsList.runtimeBoards || []).find(b => b.id === "wargame");
    assert.ok(wargameEntry, `Built-in Wargame board must appear automatically in /api/boards runtimeBoards (got: ${JSON.stringify((boardsList.runtimeBoards || []).map(b => b.id))})`);
    assert.equal(wargameEntry.exportable, false, "Built-in Wargame board must be non-exportable");

    const exportResp = await fetch(`http://127.0.0.1:${port}/api/boards/bundle-export?boardId=wargame`);
    assert.equal(exportResp.status, 403, "Exporting built-in Wargame board must be blocked with 403");

    const delResp = await fetch(`http://127.0.0.1:${port}/api/boards/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ boardId: "wargame" }),
    });
    assert.equal(delResp.status, 409, "Deleting built-in Wargame board must be blocked with 409");

    // Seed 2 anonymous detected bases on built-in "wargame" board (no unit IDs, no names!)
    await fetch(`http://127.0.0.1:${port}/api/platform/bases/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        boardId: "wargame",
        bases: [
          { id: "base-1", x: 0.30, y: 0.50, radiusIn: 0.75, conf: 0.94 },
          { id: "base-2", x: 0.65, y: 0.50, radiusIn: 0.75, conf: 0.91 },
        ],
      }),
    });

    const detected = await detectChromiumBinary();
    browser = await puppeteer.launch({
      headless: true,
      ...(detected?.path ? { executablePath: detected.path } : {}),
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 920 });
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });

    // Cold-start directly on built-in "wargame" board -> 9 stateless tools, Base detection in camera row,
    // Delete hidden & Export disabled, ZERO Unit 1/2 / Scan figures / Visible layers clutter!
    await fetch(`http://127.0.0.1:${port}/api/live/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mutationType: "context-update", payload: { selectedBoard: "wargame", selectedLayout: "wargame" } }),
    });
    await page.evaluateOnNewDocument(() => {
      try { window.localStorage.setItem("tt-beamer.last-board-id.v1", "wargame"); } catch {}
    });
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "networkidle2" });
    await wait(900);

    const coldStartTools = await page.evaluate(() => {
      const dock = document.getElementById("dashboard-modular-tools-dock");
      const grid = document.getElementById("platform-primary-tool-grid");
      const camEffects = document.getElementById("camera-automation-switch");
      const liveCam = document.getElementById("platform-live-camera-switch");
      const delBtn = document.getElementById("board-delete-current");
      const expBtn = document.getElementById("bundle-export-board");
      const dockText = dock?.textContent || "";
      return {
        boardSelectVal: document.getElementById("board-select")?.value || "",
        boardSelectText: document.getElementById("board-select")?.selectedOptions?.[0]?.textContent?.trim() || "",
        dockHeading: dock?.querySelector("h2")?.textContent?.trim() || "",
        dockVisible: Boolean(dock && !dock.hidden && !dock.classList.contains("modular-panel-hidden") && !dock.classList.contains("view-hidden") && getComputedStyle(dock).display !== "none"),
        toolButtonCount: grid ? grid.querySelectorAll("button").length : 0,
        toolIconCount: grid ? grid.querySelectorAll("button svg").length : 0,
        toolIds: grid ? Array.from(grid.querySelectorAll("button")).map(b => b.dataset.toolId) : [],
        cameraEffectsHidden: Boolean(camEffects && camEffects.hidden),
        liveCamInCameraRow: Boolean(liveCam && !liveCam.hidden && liveCam.closest(".dashboard-camera-row")),
        figureDetectRemoved: !document.getElementById("platform-live-track"),
        deleteBtnHidden: Boolean(delBtn && delBtn.hidden),
        exportBtnDisabled: Boolean(expBtn && expBtn.disabled),
        hasVisibleLayers: dockText.includes("Visible layers"),
        hasScanFigures: dockText.includes("Scan figures"),
        hasUnit1: dockText.includes("Unit 1"),
        hasRemovedTools: dockText.includes("Select / Move") || dockText.includes("Line of Sight") || dockText.includes("Blast"),
        hasGridDrawer: Boolean(document.getElementById("platform-grid-drawer")),
        hasBattlemapDrawer: Boolean(document.getElementById("platform-battlemap-drawer")),
      };
    });
    assert.deepEqual(coldStartTools, {
      boardSelectVal: "wargame",
      boardSelectText: "Wargame / RPG",
      dockHeading: "Wargame / RPG",
      dockVisible: true,
      toolButtonCount: 11,
      toolIconCount: 11,
      toolIds: ["ruler", "fog", "fx", "draw", "erase", "radius", "box", "cone", "cutout", "note", "ping"],
      cameraEffectsHidden: true,
      liveCamInCameraRow: true,
      figureDetectRemoved: true,
      deleteBtnHidden: true,
      exportBtnDisabled: true,
      hasVisibleLayers: false,
      hasScanFigures: false,
      hasUnit1: false,
      hasRemovedTools: false,
      hasGridDrawer: true,
      hasBattlemapDrawer: true,
    }, `Cold start on built-in Wargame / RPG must show 11 icon VTT tools (including FX Brush & Erase, no Select/Move, LoS, or Blast), topbar Live camera switch, Grid & Battlemap drawers, and zero unit clutter: ${JSON.stringify(coldStartTools)}`);

    // Point 1 (Camera-less gating): without an active camera, camera-dependent controls must be disabled with clear tooltips!
    const cameraOffGate = await page.evaluate(async () => {
      await window.TT_BEAMER_PLATFORM_CONTROLS?.refreshCameraAvailability?.();
      const liveCam = document.getElementById("platform-live-camera-switch");
      const fpsSel = document.getElementById("platform-live-fps-select");
      return {
        liveCamDisabled: Boolean(liveCam?.disabled),
        liveCamTitleHasCamera: /camera/i.test(liveCam?.title || ""),
        fpsDisabled: Boolean(fpsSel?.disabled),
      };
    });
    assert.deepEqual(cameraOffGate, {
      liveCamDisabled: true,
      liveCamTitleHasCamera: true,
      fpsDisabled: true,
    }, `Without a camera, camera-dependent controls must be disabled with tooltips: ${JSON.stringify(cameraOffGate)}`);

    // Zero Hover Blink: button DOM node remains identical across snapshot updates
    const hoverStable = await page.evaluate(() => {
      const btn = document.querySelector('#platform-primary-tool-grid button[data-tool-id="ruler"]');
      const snap = structuredClone(window.TT_BEAMER_PLATFORM_OVERLAY.getSnapshot());
      window.TT_BEAMER_PLATFORM_CONTROLS.applySnapshot(snap);
      const after = document.querySelector('#platform-primary-tool-grid button[data-tool-id="ruler"]');
      return Boolean(btn) && btn === after;
    });
    assert.equal(hoverStable, true, "Primary tool button DOM node must stay mounted (zero hover blink!)");

    // Stateless Radius tool places a 6" circle stamp right where clicked (no stale automatic base-snap in v2.3.0)
    await page.click('#platform-primary-tool-grid button[data-tool-id="radius"]');
    await wait(200);
    const box = await page.evaluate(() => {
      const el = document.getElementById("fx-canvas") || document.getElementById("board-image");
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    });
    await page.mouse.click(box.left + 0.305 * box.width, box.top + 0.502 * box.height);
    await wait(350);
    const placedRadius = await page.evaluate(() => window.TT_BEAMER_PLATFORM_OVERLAY.getSnapshot().stamps[0]);
    assert.ok(placedRadius && placedRadius.kind === "circle" && placedRadius.radius === 6, "Radius click must place 6\" circle stamp");
    assert.ok(Math.abs(placedRadius.center[0] - 0.305) < 0.015 && Math.abs(placedRadius.center[1] - 0.502) < 0.015, "Radius must place cleanly at clicked coordinates");

    // Click-to-click Measure places a clean ruler with NO "Unit A" label
    await page.click('#platform-primary-tool-grid button[data-tool-id="ruler"]');
    await wait(200);
    await page.mouse.click(box.left + 0.302 * box.width, box.top + 0.50 * box.height);
    await wait(150);
    await page.mouse.move(box.left + 0.65 * box.width, box.top + 0.50 * box.height, { steps: 5 });
    await wait(150);
    await page.mouse.click(box.left + 0.65 * box.width, box.top + 0.50 * box.height);
    await wait(400);
    const measured = await page.evaluate(() => window.TT_BEAMER_PLATFORM_OVERLAY.getSnapshot().rulers[0]);
    assert.ok(measured, "Click-to-click measure must create a ruler");
    assert.equal(measured.label, "", "Measure tool must NOT add 'Unit 1 <-> Unit 2' labels");
    assert.ok(Math.abs(measured.start[0] - 0.302) < 0.02 && Math.abs(measured.end[0] - 0.65) < 0.02, "Ruler endpoints must match clicked points");

    // Verify VTT DM tools: Freehand Pen + Eraser, Arrow, Box / Area, Note / Label & Touch stage lock!
    await page.click('#platform-primary-tool-grid button[data-tool-id="draw"]');
    await wait(150);
    const touchStageLocked = await page.evaluate(() => document.body.dataset.platformTouchStage === "1");
    assert.equal(touchStageLocked, true, "Selecting a drawing tool must lock touch scrolling on stage");
    await page.mouse.move(box.left + 0.20 * box.width, box.top + 0.25 * box.height);
    await page.mouse.down();
    await page.mouse.move(box.left + 0.35 * box.width, box.top + 0.32 * box.height, { steps: 6 });
    await page.mouse.up();
    await wait(300);

    // Switch Freehand sub-tool to Eraser and drag across the stroke -> must erase it cleanly!
    await page.click('button[data-draw-mode="eraser"]');
    await wait(120);
    await page.mouse.move(box.left + 0.27 * box.width, box.top + 0.24 * box.height);
    await page.mouse.down();
    await page.mouse.move(box.left + 0.28 * box.width, box.top + 0.34 * box.height, { steps: 5 });
    await page.mouse.up();
    await wait(300);
    const freehandAfterErase = await page.evaluate(() => (window.TT_BEAMER_PLATFORM_OVERLAY.getSnapshot().stamps ?? []).filter(s => s.kind === "freehand").length);
    assert.equal(freehandAfterErase, 0, "Freehand Eraser sweep must remove touched freehand stroke");

    // Draw again with Highlighter + Arrow so both exist!
    await page.click('button[data-draw-mode="highlighter"]');
    await wait(100);
    await page.mouse.move(box.left + 0.20 * box.width, box.top + 0.25 * box.height);
    await page.mouse.down();
    await page.mouse.move(box.left + 0.35 * box.width, box.top + 0.32 * box.height, { steps: 6 });
    await page.mouse.up();
    await wait(250);

    await page.click('button[data-draw-mode="arrow"]');
    await wait(100);
    await page.mouse.move(box.left + 0.22 * box.width, box.top + 0.62 * box.height);
    await page.mouse.down();
    await page.mouse.move(box.left + 0.38 * box.width, box.top + 0.56 * box.height, { steps: 5 });
    await page.mouse.up();
    await wait(250);

    await page.click('#platform-primary-tool-grid button[data-tool-id="box"]');
    await wait(150);
    await page.mouse.move(box.left + 0.55 * box.width, box.top + 0.20 * box.height);
    await page.mouse.down();
    await page.mouse.move(box.left + 0.72 * box.width, box.top + 0.38 * box.height, { steps: 5 });
    await page.mouse.up();
    await wait(300);

    await page.click('#platform-primary-tool-grid button[data-tool-id="note"]');
    await wait(150);
    await page.mouse.click(box.left + 0.45 * box.width, box.top + 0.70 * box.height);
    await wait(350);

    // Point 7: Inline direct label editor MUST open immediately upon creating a Note!
    const inlineCreated = await page.evaluate(() => Boolean(document.getElementById("platform-note-inline-input")));
    assert.equal(inlineCreated, true, "Placing a Note must open the inline text editor immediately");
    await page.evaluate(() => {
      const inp = document.getElementById("platform-note-inline-input");
      inp.value = "Secret Trap";
      inp.dispatchEvent(new Event("input", { bubbles: true }));
      inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await wait(300);
    const createdNoteLabel = await page.evaluate(() => (window.TT_BEAMER_PLATFORM_OVERLAY.getSnapshot().stamps ?? []).find(s => s.kind === "note")?.label);
    assert.equal(createdNoteLabel, "Secret Trap", "Inline label editor on create must save edited text");

    // Exit note tool -> click existing Note on board -> inline editor MUST reopen to edit text!
    await page.click('#platform-active-tool-pill');
    await wait(150);
    await page.mouse.click(box.left + 0.45 * box.width, box.top + 0.70 * box.height);
    await wait(250);
    const inlineReopened = await page.evaluate(() => document.getElementById("platform-note-inline-input")?.value ?? null);
    assert.equal(inlineReopened, "Secret Trap", "Clicking an existing Note must reopen inline label editor with its text");
    await page.evaluate(() => {
      const inp = document.getElementById("platform-note-inline-input");
      inp.value = "Boss Door";
      inp.dispatchEvent(new Event("input", { bubbles: true }));
      document.getElementById("platform-note-inline-save")?.click();
    });
    await wait(300);
    const editedNoteLabel = await page.evaluate(() => (window.TT_BEAMER_PLATFORM_OVERLAY.getSnapshot().stamps ?? []).find(s => s.kind === "note")?.label);
    assert.equal(editedNoteLabel, "Boss Door", "Editing an existing Note inline must persist updated label");

    // Point 11: Paint a freeform animated FX Brush stroke (Fire) on the board!
    await page.click('#platform-primary-tool-grid button[data-tool-id="fx"]');
    await wait(150);
    const fxPresetCount = await page.evaluate(() => document.querySelectorAll('#platform-fx-brush-presets button[data-fx-anim-id]').length);
    assert.ok(fxPresetCount >= 10, `FX Brush must offer at least 10 built-in presets (Fire, Ice, etc.), got ${fxPresetCount}`);
    await page.mouse.move(box.left + 0.14 * box.width, box.top + 0.45 * box.height);
    await page.mouse.down();
    await page.mouse.move(box.left + 0.24 * box.width, box.top + 0.50 * box.height, { steps: 5 });
    await page.mouse.up();
    await wait(350);

    const vttKinds = await page.evaluate(() => (window.TT_BEAMER_PLATFORM_OVERLAY.getSnapshot().stamps ?? []).map(s => s.kind));
    assert.ok(vttKinds.includes("freehand"), `Freehand highlighter must create freehand stamp, got ${JSON.stringify(vttKinds)}`);
    assert.ok(vttKinds.includes("arrow"), `Freehand arrow must create arrow stamp, got ${JSON.stringify(vttKinds)}`);
    assert.ok(vttKinds.includes("rect"), `Box tool must create rect stamp, got ${JSON.stringify(vttKinds)}`);
    assert.ok(vttKinds.includes("note"), `Note tool must create note stamp, got ${JSON.stringify(vttKinds)}`);
    assert.ok(vttKinds.includes("fx-brush"), `FX Brush tool must create fx-brush stamp, got ${JSON.stringify(vttKinds)}`);

    // Point 3: "On the table" header MUST include its own Clear all button!
    const hasOnTableClear = await page.evaluate(() => Boolean(document.getElementById("platform-on-table-clear-btn")));
    assert.equal(hasOnTableClear, true, "On the table section must show a Clear all button");

    // Point 2 + Partial FX Eraser: Universal Erase tool sweeps-deletes drawings/shapes/notes/rulers,
    // while PARTIALLY erasing FX Brush regions (Size + Hardness) without deleting the whole FX stroke!
    await page.click('#platform-primary-tool-grid button[data-tool-id="erase"]');
    await wait(150);
    const eraseSliders = await page.evaluate(() => ({
      hasSize: Boolean(document.getElementById("platform-erase-size-range")),
      hasHardness: Boolean(document.getElementById("platform-erase-hardness-range")),
      hardnessMin: document.getElementById("platform-erase-hardness-range")?.getAttribute("min") || "",
    }));
    assert.deepEqual(eraseSliders, { hasSize: true, hasHardness: true, hardnessMin: "0.10" }, "Erase tool must expose Size and recalibrated 10%-100% Hardness sliders");

    // Sweep across the placed 6" radius circle (0.30, 0.50), note (0.45, 0.70), and partially clip edge of FX brush (0.19, 0.48)
    await page.mouse.move(box.left + 0.25 * box.width, box.top + 0.48 * box.height);
    await page.mouse.down();
    await page.mouse.move(box.left + 0.30 * box.width, box.top + 0.50 * box.height, { steps: 6 });
    await page.mouse.move(box.left + 0.45 * box.width, box.top + 0.70 * box.height, { steps: 6 });
    await page.mouse.up();
    await wait(400);
    const afterUniversalErase = await page.evaluate(() => {
      const s = window.TT_BEAMER_PLATFORM_OVERLAY.getSnapshot();
      const fx = (s.stamps ?? []).filter(x => x.kind === "fx-brush");
      return {
        hasRadius: (s.stamps ?? []).some(x => x.kind === "circle"),
        hasNote: (s.stamps ?? []).some(x => x.kind === "note"),
        hasFxPaint: fx.some(x => x.fxMode !== "erase"),
        hasFxErase: fx.some(x => x.fxMode === "erase"),
      };
    });
    assert.deepEqual(afterUniversalErase, { hasRadius: false, hasNote: false, hasFxPaint: true, hasFxErase: true },
      `Erase tool must delete shapes/notes while partially erasing FX brushes (keeping paint stroke + adding erase mask): ${JSON.stringify(afterUniversalErase)}`);

    // Now completely erase the entire FX brush with a large 10" sharp eraser -> MUST auto-prune from "On the table"!
    await page.evaluate(() => {
      const s = document.getElementById("platform-erase-size-range");
      const h = document.getElementById("platform-erase-hardness-range");
      if (s) { s.value = "10"; s.dispatchEvent(new Event("input")); s.dispatchEvent(new Event("change")); }
      if (h) { h.value = "1"; h.dispatchEvent(new Event("input")); }
    });
    await page.mouse.move(box.left + 0.14 * box.width, box.top + 0.46 * box.height);
    await page.mouse.down();
    await page.mouse.move(box.left + 0.28 * box.width, box.top + 0.52 * box.height, { steps: 8 });
    await page.mouse.up();
    await wait(450);
    const afterFullFxErase = await page.evaluate(() => {
      const s = window.TT_BEAMER_PLATFORM_OVERLAY.getSnapshot();
      const fx = (s.stamps ?? []).filter(x => x.kind === "fx-brush");
      const onTableText = document.querySelector(".platform-on-table-wrap")?.textContent || "";
      return { fxCount: fx.length, hasFireInOnTable: /\bFire\b/i.test(onTableText) };
    });
    assert.deepEqual(afterFullFxErase, { fxCount: 0, hasFireInOnTable: false },
      `Fully erased FX brush must be auto-pruned from stamps and removed from "On the table": ${JSON.stringify(afterFullFxErase)}`);

    // FX Brush tool must ALSO provide its own Paint FX / FX Eraser toggle sharing Size & Hardness!
    await page.click('#platform-primary-tool-grid button[data-tool-id="fx"]');
    await wait(120);
    const fxModeBtns = await page.evaluate(() => ({
      hasPaint: Boolean(document.getElementById("platform-fx-mode-paint")),
      hasErase: Boolean(document.getElementById("platform-fx-mode-erase")),
    }));
    assert.deepEqual(fxModeBtns, { hasPaint: true, hasErase: true }, "FX Brush must expose Paint FX / FX Eraser mode toggle");
    await page.click("#platform-fx-open-editor-btn");
    await wait(350);
    const brushEditorState = await page.evaluate(() => {
      const pageEl = document.getElementById("animation-editor-page");
      const activeTab = document.querySelector('.anim-editor-scope-tabs button[aria-selected="true"]')?.dataset?.animScope;
      const previewCanvas = document.getElementById("brush-editor-preview-canvas");
      const paneText = document.getElementById("anim-editor-pane")?.textContent || "";
      const rowCount = document.querySelectorAll("#anim-editor-list .brush-editor-row").length;
      return {
        open: Boolean(pageEl && !pageEl.hidden),
        activeTab,
        hasLivePreviewCanvas: Boolean(previewCanvas),
        hasAtLeast10Presets: rowCount >= 10,
        rowCount,
        hasRoomPolygonLogic: /assigned rooms|room selection/i.test(paneText),
      };
    });
    assert.deepEqual({
      open: brushEditorState.open,
      activeTab: brushEditorState.activeTab,
      hasLivePreviewCanvas: brushEditorState.hasLivePreviewCanvas,
      hasAtLeast10Presets: brushEditorState.hasAtLeast10Presets,
      hasRoomPolygonLogic: brushEditorState.hasRoomPolygonLogic,
    }, {
      open: true,
      activeTab: "brush",
      hasLivePreviewCanvas: true,
      hasAtLeast10Presets: true,
      hasRoomPolygonLogic: false,
    }, `Settings -> Animations Brush tab must open with >=10 presets, live canvas preview, and no room logic: ${JSON.stringify(brushEditorState)}`);
    // Create a custom brush animation via '+' and then delete it cleanly via #brush-editor-delete-btn!
    await page.click("#anim-editor-add");
    await wait(350);
    const afterAddBrushCount = await page.evaluate(() => document.querySelectorAll("#anim-editor-list .brush-editor-row").length);
    assert.equal(afterAddBrushCount, brushEditorState.rowCount + 1, "Clicking + in Brush tab must add a custom brush animation");
    await page.click("#brush-editor-delete-btn");
    await wait(350);
    const afterDeleteBrushCount = await page.evaluate(() => document.querySelectorAll("#anim-editor-list .brush-editor-row").length);
    assert.equal(afterDeleteBrushCount, brushEditorState.rowCount, "Clicking Delete must remove the custom brush animation cleanly");
    await page.click("#anim-editor-back");
    await wait(250);

    // Points 4 & 5: Fog of War — 9 animations (incl. Embers, Storm, Blizzard, Toxic, Void), DM peek gated without camera,
    // AND Reveal all MUST keep Fog of War ENABLED (not turn it off)!
    await page.click('#platform-primary-tool-grid button[data-tool-id="fog"]');
    await wait(150);
    const fogUiCheck = await page.evaluate(() => ({
      effectIds: Array.from(document.querySelectorAll('button[data-fog-effect]')).map(b => b.dataset.fogEffect),
      dmPeekDisabledNoCam: Boolean(document.getElementById("platform-fog-dm-peek")?.disabled),
    }));
    assert.deepEqual(fogUiCheck.effectIds, ["solid", "mist", "clouds", "arcane", "embers", "storm", "blizzard", "toxic", "void"],
      `Fog of War must expose all 9 animations, got ${JSON.stringify(fogUiCheck.effectIds)}`);
    assert.equal(fogUiCheck.dmPeekDisabledNoCam, true, "DM peek must be disabled until a live camera is active");

    await page.click('button[data-fog-effect="embers"]');
    await wait(200);
    await page.click("#platform-fog-soft-edge");
    await wait(200);
    await page.click("#platform-fog-reveal-all");
    await wait(250);
    const fogAfterRevealAll = await (await fetch(`http://127.0.0.1:${port}/api/platform/state?boardId=wargame`)).json();
    assert.equal(fogAfterRevealAll.snapshot.fogOfWar.effect, "embers", "Fog effect must switch to 'embers'");
    assert.equal(fogAfterRevealAll.snapshot.fogOfWar.softEdge, false, "Soft edge toggle must persist");
    assert.equal(fogAfterRevealAll.snapshot.fogOfWar.enabled, true, "Reveal all MUST keep Fog of War enabled!");
    assert.equal(fogAfterRevealAll.snapshot.fogOfWar.operations.length, 1, "Reveal all must place a full-table reveal op");
    assert.deepEqual(fogAfterRevealAll.snapshot.fogOfWar.operations[0].rect, [0, 0, 1, 1], "Reveal all op must cover [0,0,1,1]");
    // Turn fog explicitly OFF before blackout pixel test
    await page.click("#platform-fog-toggle");
    await wait(200);

    // Simulate a connected live camera frame via POST /api/camera/frame -> verify Figure mask unlocks and toggles ON/OFF!
    const fakeCamJpegB64 = await page.evaluate(() => {
      const cv = document.createElement("canvas");
      cv.width = 64;
      cv.height = 48;
      const ctx = cv.getContext("2d");
      ctx.fillStyle = "#334155";
      ctx.fillRect(0, 0, 64, 48);
      return cv.toDataURL("image/jpeg", 0.8).split(",")[1];
    });
    const camFrameBuf = Buffer.from(fakeCamJpegB64, "base64");
    const camUploadRes = await fetch(`http://127.0.0.1:${port}/api/camera/frame`, {
      method: "POST",
      headers: {
        Origin: `http://127.0.0.1:${port}`,
        "Content-Type": "image/jpeg",
        "Content-Length": String(camFrameBuf.length),
      },
      body: camFrameBuf,
    });
    assert.equal(camUploadRes.status, 204, `Test camera frame upload must succeed (204), got ${camUploadRes.status}`);
    await page.evaluate(() => window.TT_BEAMER_PLATFORM_CONTROLS?.refreshCameraAvailability?.());
    await wait(200);
    const liveCamUnlocked = await page.evaluate(() => !document.getElementById("platform-live-camera-switch")?.disabled);
    assert.equal(liveCamUnlocked, true, "Topbar Live camera switch must unlock once a camera is streaming");

    const liveCamBefore = await page.evaluate(() => document.getElementById("platform-live-camera-switch")?.getAttribute("aria-checked"));
    await page.click("#platform-live-camera-switch");
    await wait(250);
    const liveCamAfter1 = await page.evaluate(() => document.getElementById("platform-live-camera-switch")?.getAttribute("aria-checked"));
    assert.notEqual(liveCamAfter1, liveCamBefore, "Clicking topbar Live camera switch must toggle its checked state");
    await page.click("#platform-live-camera-switch");
    await wait(250);
    const liveCamAfter2 = await page.evaluate(() => document.getElementById("platform-live-camera-switch")?.getAttribute("aria-checked"));
    assert.equal(liveCamAfter2, liveCamBefore, "Clicking topbar Live camera switch a second time must restore state");

    // Upload a bright green PORTRAIT test Battlemap PNG (90x160) -> verify auto-orientation picks
    // rotationDeg=90 & fit="stretch" for landscape table, and verify /output/ renders pure #000000
    // exact silhouette polygon right on the detected miniature and bright green outside!
    const testMapPngBase64 = await page.evaluate(() => {
      const cv = document.createElement("canvas");
      cv.width = 90;
      cv.height = 160;
      const ctx = cv.getContext("2d");
      ctx.fillStyle = "#22c55e";
      ctx.fillRect(0, 0, 90, 160);
      return cv.toDataURL("image/png").split(",")[1];
    });
    const upResp = await (await fetch(`http://127.0.0.1:${port}/api/platform/battlemaps/upload?filename=e2e-test-map.png`, {
      method: "POST",
      headers: { "Content-Type": "image/png", "X-Battlemap-Filename": "e2e-test-map.png" },
      body: Buffer.from(testMapPngBase64, "base64"),
    })).json();
    assert.equal(upResp.ok, true);
    uploadedBattlemapName = upResp.item.name;

    await fetch(`http://127.0.0.1:${port}/api/platform/bases/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        boardId: "wargame",
        bases: [{
          id: "base-blk",
          x: 0.50,
          y: 0.50,
          radiusIn: 1.0,
          conf: 0.95,
          polyNorm: [
            [0.46, 0.45],
            [0.54, 0.45],
            [0.54, 0.55],
            [0.46, 0.55],
          ],
        }],
      }),
    });
    await fetch(`http://127.0.0.1:${port}/api/platform/battlemap`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        boardId: "wargame",
        battlemap: { src: upResp.item.src, name: upResp.item.name, mediaType: "image", brightness: 1.0, blackoutBases: true, blackoutPaddingMm: 3 },
      }),
    });
    // Default fit must be "stretch" (not "cover"!)
    const defaultFitCheck = await (await fetch(`http://127.0.0.1:${port}/api/platform/state?boardId=wargame`)).json();
    assert.equal(defaultFitCheck.snapshot.battlemap.fit, "stretch", "Default battlemap fit must be 'stretch'");
    assert.equal(defaultFitCheck.snapshot.config.surface.dashboardBattlemapOpacity, 0, "Default Dashboard battlemap overlay opacity must be 0 (live camera only)");

    // Clear stamps/rulers so pixel test measures pure Battlemap vs Blackout silhouette
    await fetch(`http://127.0.0.1:${port}/api/platform/tools/stamp`, {
      method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ boardId: "wargame", all: true }),
    });
    await fetch(`http://127.0.0.1:${port}/api/platform/tools/ruler`, {
      method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ boardId: "wargame", all: true }),
    });

    // Verify Battlemap drawer opens cleanly with ZERO infinite DOM rebuild loop,
    // keeping #platform-battlemap-upload-btn stable, #platform-battlemap-file persistently mounted,
    // AND live sliders (Brightness + Dashboard map + Grid Opacity) sync on `input` (WITHOUT mouse release!)
    // while keeping the dragged <input type="range"> DOM node 100% intact!
    const bmDrawerState = await page.evaluate(async () => {
      const sum = document.querySelector("#platform-battlemap-drawer > summary");
      if (!sum) return { error: "missing battlemap summary" };
      sum.click();
      await new Promise(r => setTimeout(r, 150));
      const detBefore = document.getElementById("platform-battlemap-drawer");
      const btnBefore = document.getElementById("platform-battlemap-library-btn");
      const fileEl = document.getElementById("platform-battlemap-file");
      await new Promise(r => setTimeout(r, 350));
      const detAfter = document.getElementById("platform-battlemap-drawer");
      const btnAfter = document.getElementById("platform-battlemap-library-btn");

      // Test live `input` event (NO `change` event!) on Brightness & Dashboard map sliders
      const brRange = document.getElementById("platform-bm-brightness-range");
      const dashRange = document.getElementById("platform-bm-dash-opacity-range");
      const dashDefaultVal = dashRange ? Number(dashRange.value) : -1;
      if (brRange) {
        brRange.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));
        brRange.value = "0.62";
        brRange.dispatchEvent(new Event("input", { bubbles: true }));
      }
      await new Promise(r => setTimeout(r, 180));
      const brStillSameNode = Boolean(brRange && document.getElementById("platform-bm-brightness-range") === brRange);
      if (brRange) {
        brRange.value = "1";
        brRange.dispatchEvent(new Event("input", { bubbles: true }));
        brRange.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
      }
      await new Promise(r => setTimeout(r, 180));

      // Also test Grid Opacity live `input` sync!
      document.querySelector("#platform-grid-drawer > summary")?.click();
      await new Promise(r => setTimeout(r, 100));
      const gridRange = document.getElementById("platform-grid-opacity-range");
      if (gridRange) {
        gridRange.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 2 }));
        gridRange.value = "0.74";
        gridRange.dispatchEvent(new Event("input", { bubbles: true }));
      }
      await new Promise(r => setTimeout(r, 180));
      const gridStillSameNode = Boolean(gridRange && document.getElementById("platform-grid-opacity-range") === gridRange);
      if (gridRange) {
        gridRange.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 2 }));
      }

      return {
        isOpen: Boolean(detAfter?.open),
        sameDrawerNode: detBefore === detAfter,
        sameUploadBtnNode: Boolean(btnBefore && btnBefore === btnAfter),
        fileInputMountedOnBody: Boolean(fileEl && fileEl.parentElement === document.body),
        dashDefaultVal,
        brStillSameNode,
        gridStillSameNode,
        summaryTitle: sum.querySelector("span")?.textContent?.trim() || "",
        hasDuplicateMaskPad: Boolean(document.getElementById("platform-bm-pad-range")),
        hasCutOutFiguresToggle: Boolean(document.getElementById("platform-bm-mask-figures-toggle")),
        liveCamLabel: document.querySelector("#platform-live-camera-switch .dashboard-switch-label")?.childNodes?.[0]?.textContent?.trim() || "",
      };
    });
    assert.deepEqual(bmDrawerState, {
      isOpen: true,
      sameDrawerNode: true,
      sameUploadBtnNode: true,
      fileInputMountedOnBody: true,
      dashDefaultVal: 0,
      brStillSameNode: true,
      gridStillSameNode: true,
      summaryTitle: "Map display",
      hasDuplicateMaskPad: false,
      hasCutOutFiguresToggle: false,
      liveCamLabel: "Live camera",
    }, `Battlemap drawer & v2.3.0 topbar Live camera switch (with shelved figure detection removed) must match spec: ${JSON.stringify(bmDrawerState)}`);

    // Verify server-side Figure detection is archived in v2.3.0: detect-bases MUST return disabled:true, archived:true & 0 detections!
    const detectDisabledRes = await (await fetch(`http://127.0.0.1:${port}/api/platform/vision/detect-bases`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ boardId: "wargame" }),
    })).json();
    assert.equal(detectDisabledRes.detections.length, 0, "detect-bases must return 0 detections when RPG figure detection is archived");
    assert.equal(detectDisabledRes.disabled, true, "detect-bases must report disabled:true in v2.3.0");
    assert.equal(detectDisabledRes.archived, true, "detect-bases must report archived:true in v2.3.0");

    // Verify FX Brush exposes Size, Opacity & Hardness live sliders AND keeps them global across effect switches!
    await page.click('button[data-tool-id="fx"]');
    await wait(150);
    const fxSliders = await page.evaluate(() => {
      const sizeEl = document.getElementById("platform-fx-size-range");
      const opEl = document.getElementById("platform-fx-opacity-range");
      const hardEl = document.getElementById("platform-fx-hardness-range");
      if (sizeEl && opEl && hardEl) {
        sizeEl.value = "7.5";
        sizeEl.dispatchEvent(new Event("input", { bubbles: true }));
        opEl.value = "0.60";
        opEl.dispatchEvent(new Event("input", { bubbles: true }));
        hardEl.value = "0.85";
        hardEl.dispatchEvent(new Event("input", { bubbles: true }));
      }
      return {
        hasSize: Boolean(sizeEl),
        hasOpacity: Boolean(opEl),
        hasHardness: Boolean(hardEl),
      };
    });
    assert.deepEqual(fxSliders, { hasSize: true, hasOpacity: true, hasHardness: true }, "FX Brush must expose Size, Opacity & Hardness controls");
    // Switch to a different FX Brush effect -> Size, Opacity & Hardness must stay unchanged!
    const fxSwitched = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('#platform-fx-brush-presets button[data-fx-anim-id]'));
      const inactive = btns.find(b => !b.classList.contains("rd-btn-primary")) || btns[1] || btns[0];
      inactive?.click();
      return {
        switchedId: inactive?.dataset.fxAnimId || null,
        sizeAfter: document.getElementById("platform-fx-size-range")?.value,
        opacityAfter: document.getElementById("platform-fx-opacity-range")?.value,
        hardnessAfter: document.getElementById("platform-fx-hardness-range")?.value,
      };
    });
    assert.ok(fxSwitched.switchedId, "Must have another FX Brush effect to switch to");
    assert.equal(Number(fxSwitched.sizeAfter), 7.5, "FX Brush Size slider must persist when switching effects");
    assert.ok(Math.abs(Number(fxSwitched.opacityAfter) - 0.6) < 0.01, `FX Brush Opacity slider must persist when switching effects, got ${fxSwitched.opacityAfter}`);
    assert.ok(Math.abs(Number(fxSwitched.hardnessAfter) - 0.85) < 0.01, `FX Brush Hardness slider must persist when switching effects, got ${fxSwitched.hardnessAfter}`);
    await page.click('button[data-tool-id="fx"]');
    await wait(100);

    // Verify Radius tool lets user choose between inches (in) and centimeters (cm) and persists cm stamps!
    await page.click('button[data-tool-id="radius"]');
    await wait(150);
    const radiusUnitCheck = await page.evaluate(() => ({
      units: Array.from(document.querySelectorAll('#platform-radius-unit-chips button[data-radius-unit]')).map(b => b.dataset.radiusUnit),
    }));
    assert.deepEqual(radiusUnitCheck.units, ["in", "cm"], "Radius tool must allow choosing in or cm");
    await page.click('#platform-radius-unit-chips button[data-radius-unit="cm"]');
    await wait(120);
    const radiusCmState = await page.evaluate(() => ({
      cmActive: document.querySelector('#platform-radius-unit-chips button[data-radius-unit="cm"]')?.getAttribute("aria-pressed"),
      optText: document.getElementById("platform-tool-options")?.textContent || "",
    }));
    assert.equal(radiusCmState.cmActive, "true");
    assert.match(radiusCmState.optText, /15 cm/, "Switching Radius to cm must display cm presets");
    // Click on stage to place a cm Radius circle
    const stageBoxForTools = await page.$eval("#stage", el => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    });
    await page.mouse.click(stageBoxForTools.x + stageBoxForTools.w * 0.28, stageBoxForTools.y + stageBoxForTools.h * 0.28);
    await wait(300);
    const radiusSnap = await (await fetch(`http://127.0.0.1:${port}/api/platform/state?boardId=wargame`)).json();
    const placedCmCircle = (radiusSnap.snapshot.stamps || []).find(s => s.kind === "circle" && s.unit === "cm");
    assert.ok(placedCmCircle, `Placing a Radius in cm mode must persist a unit="cm" circle stamp, got ${JSON.stringify(radiusSnap.snapshot.stamps)}`);
    assert.match(placedCmCircle.label || "", /cm/i);
    await fetch(`http://127.0.0.1:${port}/api/platform/tools/stamp`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ boardId: "wargame", id: placedCmCircle.id }),
    });
    await wait(150);
    await page.click('button[data-tool-id="radius"]');
    await wait(100);

    // Verify Manual Cutout tool (replaces Beam / Line!) supports Rectangle & Brush masks + Clear cutouts!
    await page.click('button[data-tool-id="cutout"]');
    await wait(150);
    const cutoutShapes = await page.evaluate(() =>
      Array.from(document.querySelectorAll('#platform-cutout-shape-chips button[data-cutout-shape]')).map(b => b.dataset.cutoutShape));
    assert.deepEqual(cutoutShapes, ["rect", "brush"], "Cutout tool must offer Rectangle and Brush shapes");
    // Drag a Rectangle cutout over top-left quadrant (12%..26%, 14%..34%)
    await page.mouse.move(stageBoxForTools.x + stageBoxForTools.w * 0.12, stageBoxForTools.y + stageBoxForTools.h * 0.14);
    await page.mouse.down();
    await page.mouse.move(stageBoxForTools.x + stageBoxForTools.w * 0.26, stageBoxForTools.y + stageBoxForTools.h * 0.34, { steps: 4 });
    await page.mouse.up();
    await wait(300);
    // Switch to Brush cutout -> verify size slider & paint a stroke
    await page.click('#platform-cutout-shape-chips button[data-cutout-shape="brush"]');
    await wait(120);
    const hasCutoutSizeSlider = await page.evaluate(() => Boolean(document.getElementById("platform-cutout-size-range")));
    assert.equal(hasCutoutSizeSlider, true, "Cutout Brush mode must expose a brush size slider");
    await page.mouse.move(stageBoxForTools.x + stageBoxForTools.w * 0.72, stageBoxForTools.y + stageBoxForTools.h * 0.20);
    await page.mouse.down();
    await page.mouse.move(stageBoxForTools.x + stageBoxForTools.w * 0.80, stageBoxForTools.y + stageBoxForTools.h * 0.28, { steps: 4 });
    await page.mouse.up();
    await wait(300);
    const cutoutSnap = await (await fetch(`http://127.0.0.1:${port}/api/platform/state?boardId=wargame`)).json();
    const cutoutStamps = (cutoutSnap.snapshot.stamps || []).filter(s => s.kind === "cutout");
    assert.equal(cutoutStamps.some(s => s.cutoutShape === "rect"), true, "Must persist rectangular Cutout mask");
    assert.equal(cutoutStamps.some(s => s.cutoutShape === "brush"), true, "Must persist brushed Cutout mask");
    // Test Clear cutouts button removes all cutouts cleanly
    await page.click("#platform-cutout-clear-btn");
    await wait(250);
    const afterClearCutout = await (await fetch(`http://127.0.0.1:${port}/api/platform/state?boardId=wargame`)).json();
    assert.equal((afterClearCutout.snapshot.stamps || []).filter(s => s.kind === "cutout").length, 0, "Clear cutouts must remove all manual cutouts");
    await page.click('button[data-tool-id="cutout"]');
    await wait(100);

    // Verify Measure tool exposes selectable display units (in, cm, mm, ft, m, sq) and persists unit on created rulers!
    await page.click('button[data-tool-id="ruler"]');
    await wait(150);
    const measureUnits = await page.evaluate(() =>
      Array.from(document.querySelectorAll('#platform-measure-unit-chips button[data-measure-unit]')).map(b => b.dataset.measureUnit));
    assert.deepEqual(measureUnits, ["in", "cm", "mm", "ft", "m", "sq"], "Measure tool must allow choosing display unit");
    await page.click('#platform-measure-unit-chips button[data-measure-unit="cm"]');
    await wait(120);
    const cmActive = await page.evaluate(() =>
      document.querySelector('#platform-measure-unit-chips button[data-measure-unit="cm"]')?.getAttribute("aria-pressed"));
    assert.equal(cmActive, "true", "Selecting cm unit in Measure tool must mark cm active");
    await page.click('button[data-tool-id="ruler"]');
    await wait(100);

    // Verify server ACTUALLY received the Grid Opacity live `input` update (even without `change`!)
    const liveGridSnap = await (await fetch(`http://127.0.0.1:${port}/api/platform/state?boardId=wargame`)).json();
    assert.ok(Math.abs(liveGridSnap.snapshot.config.surface.gridOverlay.opacity - 0.74) < 0.02,
      `Grid opacity slider must sync live on input before pointer release, got ${liveGridSnap.snapshot.config.surface.gridOverlay.opacity}`);

    // Test picking portrait library battlemap auto-orients rotationDeg to 90° with fit="stretch"!
    await page.click(".platform-bm-pick");
    await wait(350);
    const autoOrientSnap = await (await fetch(`http://127.0.0.1:${port}/api/platform/state?boardId=wargame`)).json();
    assert.equal(autoOrientSnap.snapshot.battlemap.fit, "stretch", "Picking battlemap must default to Stretch");
    assert.equal(autoOrientSnap.snapshot.battlemap.rotationDeg, 90, "Portrait battlemap on landscape table must auto-rotate 90° for minimum stretch");
    // Ensure brightness=1.0 for clean pixel assertions below
    await fetch(`http://127.0.0.1:${port}/api/platform/battlemap`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ boardId: "wargame", battlemap: { brightness: 1.0, blackoutBases: true, blackoutPaddingMm: 3 } }),
    });
    await wait(250);

    // Verify /output/ does NOT show the Dashboard "Fullscreen" button or stage chrome! (Point 10)
    const outputPage = await browser.newPage();
    await outputPage.setViewport({ width: 1280, height: 720 });
    await outputPage.goto(`http://127.0.0.1:${port}/output/`, { waitUntil: "domcontentloaded" });
    await wait(900);
    const outputFullscreenCheck = await outputPage.evaluate(() => {
      const chrome = document.getElementById("platform-stage-chrome");
      const fsBtn = document.getElementById("platform-stage-fullscreen-btn");
      const chromeVisible = Boolean(chrome && getComputedStyle(chrome).display !== "none" && !chrome.hidden);
      const fsVisible = Boolean(fsBtn && getComputedStyle(fsBtn).display !== "none");
      return { chromeVisible, fsVisible };
    });
    await outputPage.close();
    assert.deepEqual(outputFullscreenCheck, { chromeVisible: false, fsVisible: false },
      `/output/ must NEVER display the Dashboard Fullscreen button or stage chrome: ${JSON.stringify(outputFullscreenCheck)}`);

    // Verify /ssr REAL WebGL-composited projector output screenshot:
    // center miniature base = pure #000000 black (ZERO projector light), background = bright green battlemap!
    const ssrPage = await browser.newPage();
    await ssrPage.setViewport({ width: 1280, height: 720 });
    await ssrPage.goto(`http://127.0.0.1:${port}/ssr`, { waitUntil: "domcontentloaded" });
    await wait(1400);
    const ssrShotB64 = await ssrPage.screenshot({ encoding: "base64", type: "png" });
    const blackoutCheck = await ssrPage.evaluate(async (b64) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; });
      const cv = document.createElement("canvas");
      cv.width = img.width;
      cv.height = img.height;
      const ctx = cv.getContext("2d");
      ctx.drawImage(img, 0, 0);
      const onBase = Array.from(ctx.getImageData(Math.round(cv.width * 0.5), Math.round(cv.height * 0.5), 1, 1).data);
      const onMap = Array.from(ctx.getImageData(Math.round(cv.width * 0.28), Math.round(cv.height * 0.28), 1, 1).data);
      return { onBase, onMap, w: cv.width, h: cv.height };
    }, ssrShotB64);
    await ssrPage.close();
    assert.ok(blackoutCheck, "/ssr projector screenshot must render");
    assert.ok(blackoutCheck.onBase[1] >= 120,
      `Automatic RPG figure blackout is archived in v2.3.0 so battlemap must project continuously (no stale detected-base hole), got ${JSON.stringify(blackoutCheck.onBase)}`);
    assert.ok(blackoutCheck.onMap[1] >= 120,
      `Battlemap outside base must project bright green map pixels, got ${JSON.stringify(blackoutCheck.onMap)}`);

    // Verify Fog of War on /ssr: enable Fog (hard edge, solid black) with a revealed cutout box on left [0.08..0.42, 0.15..0.85]
    // -> revealed area on left stays bright green, fogged area on right turns pure #000000 black!
    await fetch(`http://127.0.0.1:${port}/api/platform/fog`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        boardId: "wargame",
        fogOfWar: {
          enabled: true,
          effect: "solid",
          softEdge: false,
          operations: [{ id: "rev-1", mode: "reveal", shape: "rect", rect: [0.08, 0.15, 0.42, 0.85] }],
        },
      }),
    });
    // Also add a manual physical Cutout rect inside the revealed Fog zone ([0.10..0.28, 0.30..0.70]) ->
    // proves Cutout punches pure #000000 black through BOTH battlemap AND revealed Fog on /ssr projector output!
    const cutoutPostRes = await fetch(`http://127.0.0.1:${port}/api/platform/tools/stamp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        boardId: "wargame",
        stamp: { id: "cutout-building-1", kind: "cutout", cutoutShape: "rect", rect: [0.10, 0.30, 0.28, 0.70], label: "Tavern" },
      }),
    });
    assert.equal(cutoutPostRes.ok, true, "POST cutout stamp must succeed");
    const fogPage = await browser.newPage();
    await fogPage.setViewport({ width: 1280, height: 720 });
    await fogPage.goto(`http://127.0.0.1:${port}/ssr`, { waitUntil: "domcontentloaded" });
    await wait(1200);
    const fogShotB64 = await fogPage.screenshot({ encoding: "base64", type: "png" });
    const fogCheck = await fogPage.evaluate(async (b64) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; });
      const cv = document.createElement("canvas");
      cv.width = img.width;
      cv.height = img.height;
      const ctx = cv.getContext("2d");
      ctx.drawImage(img, 0, 0);
      const cutoutPx = Array.from(ctx.getImageData(Math.round(cv.width * 0.24), Math.round(cv.height * 0.50), 1, 1).data);
      const revealed = Array.from(ctx.getImageData(Math.round(cv.width * 0.36), Math.round(cv.height * 0.50), 1, 1).data);
      const hidden = Array.from(ctx.getImageData(Math.round(cv.width * 0.66), Math.round(cv.height * 0.50), 1, 1).data);
      return { cutoutPx, revealed, hidden };
    }, fogShotB64);
    await fogPage.close();
    assert.ok(fogCheck.cutoutPx[0] <= 2 && fogCheck.cutoutPx[1] <= 2 && fogCheck.cutoutPx[2] <= 2,
      `Manual physical Cutout must project pure #000000 black over revealed battlemap, got ${JSON.stringify(fogCheck.cutoutPx)}`);
    assert.ok(fogCheck.revealed[1] >= 120, `Revealed Fog of War cutout must project green battlemap, got ${JSON.stringify(fogCheck.revealed)}`);
    assert.ok(fogCheck.hidden[0] <= 2 && fogCheck.hidden[1] <= 2 && fogCheck.hidden[2] <= 2,
      `Unrevealed Fog of War area must project pure #000000 black, got ${JSON.stringify(fogCheck.hidden)}`);
    // Clear Cutout & Fog of War afterwards
    await fetch(`http://127.0.0.1:${port}/api/platform/tools/stamp`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ boardId: "wargame", id: "cutout-building-1" }),
    });
    await fetch(`http://127.0.0.1:${port}/api/platform/fog`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ boardId: "wargame", fogOfWar: { clear: true, enabled: false } }),
    });

    // Manual Align on /output/ renders clean emerald table perimeter + quarter crosshairs, ZERO inside/outside rooms!
    const outPage = await browser.newPage();
    await outPage.setViewport({ width: 1280, height: 720 });
    await outPage.goto(`http://127.0.0.1:${port}/output/`, { waitUntil: "domcontentloaded" });
    await wait(1000);
    await page.evaluate(() => document.getElementById("align-mode-button")?.click());
    await wait(800);
    const alignStats = await outPage.evaluate(() => ({
      hasTablePerimeter: Boolean(document.querySelector("#room-overlay .table-align-perimeter")),
      guideLineCount: document.querySelectorAll("#room-overlay .table-align-guide-line").length,
      classicRoomCount: document.querySelectorAll("#room-overlay .room-zone").length,
      shipMaskCount: document.querySelectorAll("#room-overlay .ship-zone-mask").length,
    }));
    assert.deepEqual(alignStats, {
      hasTablePerimeter: true,
      guideLineCount: 6,
      classicRoomCount: 0,
      shipMaskCount: 0,
    });
    await page.evaluate(() => document.getElementById("align-mode-button")?.click());
    await outPage.close();

    assert.deepEqual(errors, [], `Expected zero console/page errors, got: ${JSON.stringify(errors)}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (uploadedBattlemapName) {
      fs.rmSync(path.join(process.cwd(), "config", "battlemaps", uploadedBattlemapName), { force: true });
    }
    if (createdBoardId) {
      fs.rmSync(path.join(process.cwd(), "config", "boards", `${createdBoardId}.json`), { force: true });
      fs.rmSync(path.join(process.cwd(), "config", "boards", "assets", `${createdBoardId}-surface.svg`), { force: true });
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
    proc.kill("SIGKILL");
  }
});

test("Battlemap auto-orientation (least stretch), Dashboard overlay default 0%, Fog of War & VTT stamps", () => {
  // Landscape table (59.2 x 31.8) + portrait battlemap (1728 x 2448) -> rotate 90° for least stretch!
  assert.equal(chooseBestBattlemapRotation(1728, 2448, 59.2, 31.8), 90);
  // Landscape table + landscape battlemap -> 0°
  assert.equal(chooseBestBattlemapRotation(3840, 2160, 59.2, 31.8), 0);
  // Portrait table + landscape battlemap -> 90°
  assert.equal(chooseBestBattlemapRotation(1920, 1080, 30, 44), 90);
  // Square battlemap -> 0° (tie keeps upright)
  assert.equal(chooseBestBattlemapRotation(1024, 1024, 59.2, 31.8), 0);

  // Dashboard battlemap overlay defaults to 0 (pure live camera only)
  assert.equal(normalizeBoardSurface({}).dashboardBattlemapOpacity, 0);
  assert.equal(normalizeBoardSurface({ dashboardBattlemapOpacity: 0.45 }).dashboardBattlemapOpacity, 0.45);
  assert.equal(normalizeBoardSurface({ dashboardBattlemapOpacity: 3.5 }).dashboardBattlemapOpacity, 1);

  // Freehand & Note stamps
  const fh = normalizeStamp({ kind: "freehand", points: [[0.1, 0.2], [0.2, 0.25], [0.3, 0.4]], strokeWidth: 6, color: "#38bdf8" });
  assert.ok(fh && fh.kind === "freehand" && fh.points.length === 3);
  assert.ok(Math.abs(fh.center[0] - 0.2) < 1e-4 && Math.abs(fh.center[1] - 0.3) < 1e-4);
  const note = normalizeStamp({ kind: "note", center: [0.4, 0.6], label: "Trap DC 15", color: "#f43f5e" });
  assert.ok(note && note.kind === "note" && note.label === "Trap DC 15");

  // Fog of War normalization
  const fog = normalizeFogOfWar({
    enabled: true,
    operations: [
      { id: "r1", mode: "reveal", shape: "rect", rect: [0.6, 0.7, 0.2, 0.3] },
      { id: "h1", mode: "hide", shape: "circle", center: [0.4, 0.5], rx: 0.1, ry: 0.12 },
    ],
  });
  assert.equal(fog.enabled, true);
  assert.equal(fog.operations.length, 2);
  assert.deepEqual(fog.operations[0].rect, [0.2, 0.3, 0.6, 0.7]);
  assert.equal(fog.operations[1].mode, "hide");
});

test("Photometric Foreground Object Masker extracts pixel-exact silhouette on textured Battlemap with closed-loop stability", async (t) => {
  const vision = createBaseSegVision({ rootDir: process.cwd() });
  if (!vision.status().available) {
    t.skip("Python vision venv not installed in this environment");
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ttb-fg-mask-"));
  try {
    // Generate realistic textured forest-like Battlemap + simulated camera frame with a winged figure
    // using Python OpenCV (zero external Node image deps) and run through createBaseSegVision worker!
    const pyPath = path.resolve(process.cwd(), ".vision", "base-trainer-venv", "bin", "python");
    const pyBin = fs.existsSync(pyPath) ? pyPath : (fs.existsSync(path.resolve(process.cwd(), ".vision", "venv", "Scripts", "python.exe"))
      ? path.resolve(process.cwd(), ".vision", "venv", "Scripts", "python.exe")
      : path.resolve(process.cwd(), ".vision", "venv", "bin", "python"));
    if (!fs.existsSync(pyBin)) {
      t.skip("No local Python venv found");
      return;
    }
    const genCode = `
import cv2, numpy as np, sys
out_dir = sys.argv[1]
W, H = 640, 360
rng = np.random.default_rng(7)
# Textured colorful battlemap + bright glowing cyan 6" radius circle & ruler line projected ON TOP!
bm = np.zeros((H, W, 3), dtype=np.uint8)
bm[:, :] = (65, 165, 95)
for cx, cy, r, col in [(180, 120, 48, (35, 95, 45)), (440, 220, 56, (40, 105, 50)), (320, 95, 38, (55, 120, 75))]:
    cv2.circle(bm, (cx, cy), r, col, -1)
    cv2.circle(bm, (cx, cy), r, (25, 50, 28), 2)
for x in range(0, W, 32): cv2.line(bm, (x, 0), (x, H), (45, 90, 55), 1)
for y in range(0, H, 32): cv2.line(bm, (0, y), (W, y), (45, 90, 55), 1)
# Paint projected 6" glowing blue radius circle around miniature + ruler line!
ov = bm.copy()
cv2.circle(ov, (140, 200), 62, (248, 189, 56), -1)
bm = cv2.addWeighted(ov, 0.22, bm, 0.78, 0)
cv2.circle(bm, (140, 200), 62, (248, 189, 56), 2)
cv2.line(bm, (140, 200), (420, 260), (248, 189, 56), 2)
cv2.imwrite(out_dir + "/bm.jpg", bm)

# Clean empty table ref
ref = np.full((H, W, 3), 185, dtype=np.uint8)
cv2.imwrite(out_dir + "/ref.jpg", ref)

# Camera frame = ambient(0.32) + 0.58 * projector(bm) + slight blur/noise
def make_cam(bm_proj, with_mini=True):
    amb = np.full((H, W, 3), 82.0, dtype=np.float32)
    cam = np.clip(amb + 0.58 * cv2.GaussianBlur(bm_proj.astype(np.float32), (3, 3), 0.7), 0, 255).astype(np.uint8)
    if with_mini:
        # Arbitrary winged miniature silhouette at (0.22, 0.55)
        cv2.circle(cam, (140, 200), 18, (22, 26, 20), -1)
        cv2.ellipse(cam, (132, 174), (6, 22), -10, 0, 360, (18, 22, 18), -1)
    return cam

cv2.imwrite(out_dir + "/cam_mini.jpg", make_cam(bm, with_mini=True))
# Closed-loop: projector blacks out miniature region, miniature removed -> empty ambient table!
bm_blk = bm.copy()
cv2.circle(bm_blk, (140, 200), 26, (0, 0, 0), -1)
cv2.ellipse(bm_blk, (132, 174), (12, 28), -10, 0, 360, (0, 0, 0), -1)
cv2.imwrite(out_dir + "/cam_removed.jpg", make_cam(bm_blk, with_mini=False))
`;
    const pyProc = spawn(pyBin, ["-c", genCode, tmpDir]);
    await new Promise((resolve, reject) => {
      pyProc.once("exit", code => code === 0 ? resolve() : reject(new Error(`gen exited ${code}`)));
    });

    const camMiniJpeg = fs.readFileSync(path.join(tmpDir, "cam_mini.jpg"));
    const camRemovedJpeg = fs.readFileSync(path.join(tmpDir, "cam_removed.jpg"));
    const bmPath = path.join(tmpDir, "bm.jpg");
    const refPath = path.join(tmpDir, "ref.jpg");

    // Frame 1: miniature present on complex textured battlemap -> detects exact 1 silhouette, 0 false trees!
    const r1 = await vision.detectBasesFromJpeg(camMiniJpeg, {
      mode: "foreground-mask",
      battlemapPath: bmPath,
      battlemapKey: "synth-forest-1",
      battlemapFit: "stretch",
      tableRefPath: refPath,
      boardWidthIn: 48,
      boardHeightIn: 27,
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.detections.length, 1, `Expected exactly 1 masked figure silhouette (0 trees), got ${JSON.stringify(r1.detections)}`);
    const det1 = r1.detections[0];
    assert.ok(Math.abs(det1.cx - 140 / 640) < 0.04 && Math.abs(det1.cy - 196 / 360) < 0.06,
      `Detected silhouette centroid must match miniature, got (${det1.cx}, ${det1.cy})`);
    assert.ok(Array.isArray(det1.polyNorm) && det1.polyNorm.length >= 6,
      `Must return detailed pixel-accurate silhouette polyNorm, got ${det1.polyNorm?.length}`);

    // Frame 2: closed-loop blackout active & miniature removed -> unmasks back to 0 objects!
    const r2 = await vision.detectBasesFromJpeg(camRemovedJpeg, {
      mode: "foreground-mask",
      battlemapPath: bmPath,
      battlemapKey: "synth-forest-1",
      battlemapFit: "stretch",
      tableRefPath: refPath,
      prevBlackoutPolys: [det1.polyNorm],
      prevBlackoutPadMm: 4,
      boardWidthIn: 48,
      boardHeightIn: 27,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.detections.length, 0, `Removed miniature inside blackout mask must unmask cleanly to 0 objects, got ${JSON.stringify(r2.detections)}`);

    // Frame 3 (Point 9): Multi-arm miniature with two outstretched arms separated by a narrow gap + inner loop hole ->
    // Fine 960px ROI masker must carve BOTH individual arms (leaving the gap between arms UNMASKED, NOT a merged blob!)
    const armGenCode = `
import cv2, numpy as np, sys
out_dir = sys.argv[1]
W, H = 960, 540
bm = np.full((H, W, 3), (85, 175, 110), dtype=np.uint8)
cv2.imwrite(out_dir + "/bm_arms.jpg", bm)
ref = np.full((H, W, 3), 185, dtype=np.uint8)
cv2.imwrite(out_dir + "/ref_arms.jpg", ref)
amb = np.full((H, W, 3), 82.0, dtype=np.float32)
cam = np.clip(amb + 0.58 * bm.astype(np.float32), 0, 255).astype(np.uint8)
# Draw a miniature torso at (480, 270) with:
# - Left outstretched arm & raised sword curving upward (leaving an open bay above the shoulder)
# - Right outstretched arm & weapon separated by a clear ~16px gap from upper spear
cv2.circle(cam, (480, 270), 22, (18, 20, 18), -1)          # torso/base
cv2.line(cam, (462, 268), (410, 240), (16, 18, 16), 7)    # upper-left arm
cv2.line(cam, (462, 276), (412, 304), (16, 18, 16), 7)    # lower-left arm (gap at 425, 272!)
cv2.line(cam, (498, 266), (552, 236), (16, 18, 16), 7)    # upper-right arm
cv2.line(cam, (498, 276), (552, 306), (16, 18, 16), 7)    # lower-right arm (gap at 538, 272!)
# Closed arm loop on top connected to torso creating an inner hole around (480, 234)
cv2.ellipse(cam, (480, 234), (20, 18), 0, 0, 360, (16, 18, 16), 7)
cv2.imwrite(out_dir + "/cam_arms.jpg", cam)
`;
    const pyArm = spawn(pyBin, ["-c", armGenCode, tmpDir]);
    await new Promise((resolve, reject) => {
      pyArm.once("exit", code => code === 0 ? resolve() : reject(new Error(`armGen exited ${code}`)));
    });
    const r3 = await vision.detectBasesFromJpeg(fs.readFileSync(path.join(tmpDir, "cam_arms.jpg")), {
      mode: "foreground-mask",
      battlemapPath: path.join(tmpDir, "bm_arms.jpg"),
      battlemapKey: "synth-arms-1",
      battlemapFit: "stretch",
      tableRefPath: path.join(tmpDir, "ref_arms.jpg"),
      boardWidthIn: 48,
      boardHeightIn: 27,
    });
    assert.equal(r3.ok, true);
    assert.equal(r3.detections.length, 1, `Multi-arm miniature must detect as 1 connected figure, got ${r3.detections.length}`);
    const armDet = r3.detections[0];
    // Helper: ray-cast point-in-polygon check
    const inPoly = (pt, poly) => {
      let inside = false;
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const [xi, yi] = poly[i];
        const [xj, yj] = poly[j];
        if (((yi > pt[1]) !== (yj > pt[1])) && (pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi + 1e-12) + xi)) {
          inside = !inside;
        }
      }
      return inside;
    };
    // Both outstretched arm tips MUST be masked inside polyNorm!
    assert.equal(inPoly([415 / 960, 243 / 540], armDet.polyNorm), true, "Upper-left outstretched arm must be masked");
    assert.equal(inPoly([417 / 960, 301 / 540], armDet.polyNorm), true, "Lower-left outstretched arm must be masked");
    assert.equal(inPoly([546 / 960, 239 / 540], armDet.polyNorm), true, "Upper-right outstretched arm must be masked");
    assert.equal(inPoly([546 / 960, 303 / 540], armDet.polyNorm), true, "Lower-right outstretched arm must be masked");
    // Open gaps BETWEEN the outstretched arms MUST stay UNMASKED (proving arms are carved individually, NOT a fat blob!)
    assert.equal(inPoly([425 / 960, 272 / 540], armDet.polyNorm), false, "Gap between left arms must stay UNMASKED (not a merged blob!)");
    assert.equal(inPoly([538 / 960, 272 / 540], armDet.polyNorm), false, "Gap between right arms must stay UNMASKED (not a merged blob!)");
    // Inner loop hole must be captured in holesNorm!
    assert.ok(Array.isArray(armDet.holesNorm) && armDet.holesNorm.length >= 1,
      `Closed arm loop must preserve inner hole in holesNorm, got ${JSON.stringify(armDet.holesNorm)}`);
    assert.equal(inPoly([480 / 960, 234 / 540], armDet.holesNorm[0]), true, "Center of inner loop hole must lie inside holesNorm[0]");

    // Frame 4-6: Small 25mm miniature on the RIGHT side of a 59" table alongside a large miniature!
    // Must detect reliably on Frame 1, stay 100% LOCKED during closed-loop blackout (no ping-pong!),
    // and unmask immediately when removed!
    const smallGenCode = `
import cv2, numpy as np, sys
out_dir = sys.argv[1]
W, H = 960, 540
rng = np.random.default_rng(77)
bm = np.full((H, W, 3), (75, 165, 115), dtype=np.uint8)
# Subtle cobblestone variation across table
noise = rng.integers(-14, 15, size=(H, W, 3), dtype=np.int16)
bm = np.clip(bm.astype(np.int16) + noise, 20, 240).astype(np.uint8)
cv2.imwrite(out_dir + "/bm_small.jpg", bm)
ref = np.full((H, W, 3), 185, dtype=np.uint8)
cv2.imwrite(out_dir + "/ref_small.jpg", ref)

def render_cam(proj, has_large=True, has_small=True, cam_noise_seed=1):
    r = np.random.default_rng(cam_noise_seed)
    # Realistic dimmer ambient room (amb ~ 62) with slightly dimmer right-side vignette
    xx = np.linspace(1.0, 0.86, W, dtype=np.float32)[None, :, None]
    amb = np.full((H, W, 3), 62.0, dtype=np.float32) * xx
    cam = amb + 0.56 * xx * cv2.GaussianBlur(proj.astype(np.float32), (3, 3), 0.7)
    if has_large:
        cv2.circle(cam, (240, 270), 26, (20.0, 22.0, 20.0), -1)
    if has_small:
        # Small 25mm miniature (~15px diameter at 960px on a 59" table!) positioned on the RIGHT side!
        cv2.circle(cam, (855, 290), 8, (22.0, 24.0, 22.0), -1)
    cam += r.normal(0.0, 1.5, size=cam.shape)
    return np.clip(cam, 0, 255).astype(np.uint8)

cv2.imwrite(out_dir + "/cam_small_1.jpg", render_cam(bm, True, True, 1))
bm_blk = bm.copy()
cv2.circle(bm_blk, (240, 270), 30, (0, 0, 0), -1)
cv2.circle(bm_blk, (855, 290), 12, (0, 0, 0), -1)
cv2.imwrite(out_dir + "/cam_small_2_blackout_still.jpg", render_cam(bm_blk, True, True, 2))
cv2.imwrite(out_dir + "/cam_small_3_small_removed.jpg", render_cam(bm_blk, True, False, 3))
`;
    const pySmall = spawn(pyBin, ["-c", smallGenCode, tmpDir]);
    await new Promise((resolve, reject) => {
      pySmall.once("exit", code => code === 0 ? resolve() : reject(new Error(`smallGen exited ${code}`)));
    });
    const rSmall1 = await vision.detectBasesFromJpeg(fs.readFileSync(path.join(tmpDir, "cam_small_1.jpg")), {
      mode: "foreground-mask",
      battlemapPath: path.join(tmpDir, "bm_small.jpg"),
      battlemapKey: "synth-small-right-1",
      battlemapFit: "stretch",
      tableRefPath: path.join(tmpDir, "ref_small.jpg"),
      boardWidthIn: 59.2,
      boardHeightIn: 31.8,
    });
    assert.equal(rSmall1.ok, true);
    assert.equal(rSmall1.detections.length, 2, `Must detect BOTH large and small right-side 25mm miniature, got ${JSON.stringify(rSmall1.detections)}`);
    const hasRightMini1 = rSmall1.detections.some(d => d.cx > 0.82 && Math.abs(d.cy - 290 / 540) < 0.08);
    assert.equal(hasRightMini1, true, `Small 25mm miniature on the right side must be detected: ${JSON.stringify(rSmall1.detections)}`);

    // Closed-loop frame while BOTH remain stationary under blackout -> BOTH must stay locked (0 flicker!)
    const rSmall2 = await vision.detectBasesFromJpeg(fs.readFileSync(path.join(tmpDir, "cam_small_2_blackout_still.jpg")), {
      mode: "foreground-mask",
      battlemapPath: path.join(tmpDir, "bm_small.jpg"),
      battlemapKey: "synth-small-right-1",
      battlemapFit: "stretch",
      tableRefPath: path.join(tmpDir, "ref_small.jpg"),
      prevBlackoutPolys: rSmall1.detections.map(d => d.polyNorm),
      prevBlackoutPadMm: 1.5,
      boardWidthIn: 59.2,
      boardHeightIn: 31.8,
    });
    assert.equal(rSmall2.ok, true);
    assert.equal(rSmall2.detections.length, 2, `Small right-side miniature must stay locked stably during closed-loop blackout, got ${JSON.stringify(rSmall2.detections)}`);

    // Remove small right-side miniature -> must unmask immediately while large figure stays masked!
    const rSmall3 = await vision.detectBasesFromJpeg(fs.readFileSync(path.join(tmpDir, "cam_small_3_small_removed.jpg")), {
      mode: "foreground-mask",
      battlemapPath: path.join(tmpDir, "bm_small.jpg"),
      battlemapKey: "synth-small-right-1",
      battlemapFit: "stretch",
      tableRefPath: path.join(tmpDir, "ref_small.jpg"),
      prevBlackoutPolys: rSmall2.detections.map(d => d.polyNorm),
      prevBlackoutPadMm: 1.5,
      boardWidthIn: 59.2,
      boardHeightIn: 31.8,
    });
    assert.equal(rSmall3.ok, true);
    assert.equal(rSmall3.detections.length, 1, `Removed small miniature must unmask cleanly while large figure stays masked, got ${JSON.stringify(rSmall3.detections)}`);
    assert.ok(rSmall3.detections[0].cx < 0.4, "Remaining masked figure must be the left large miniature");

    // Frame 7: FX Brush animation (flickering fire painted on table) MUST NEVER be detected as a figure,
    // while a real physical miniature outside the FX brush IS still cleanly detected!
    const fxGenCode = `
import cv2, numpy as np, sys
out_dir = sys.argv[1]
W, H = 960, 540
bm = np.full((H, W, 3), (85, 165, 115), dtype=np.uint8)
# Paint a bright FX Fire stroke in the expected battlemap at (0.68, 0.50), while camera captured a
# slightly later dimmer soot flicker (simulating 350ms projector-to-camera animation phase lag!)
bm_fx = bm.copy()
cv2.circle(bm_fx, (650, 270), 42, (60, 210, 255), -1)
cv2.imwrite(out_dir + "/bm_fx.jpg", bm_fx)
ref = np.full((H, W, 3), 185, dtype=np.uint8)
cv2.imwrite(out_dir + "/ref_fx.jpg", ref)
amb = np.full((H, W, 3), 75.0, dtype=np.float32)
# Camera sees darker fire phase at (650, 270) PLUS a real dark physical miniature at (240, 270)!
cam_proj = bm.copy()
cv2.circle(cam_proj, (650, 270), 42, (10, 40, 95), -1)
cam = np.clip(amb + 0.58 * cam_proj.astype(np.float32), 0, 255).astype(np.uint8)
cv2.circle(cam, (240, 270), 22, (18, 20, 18), -1)
cv2.imwrite(out_dir + "/cam_fx.jpg", cam)
`;
    const pyFx = spawn(pyBin, ["-c", fxGenCode, tmpDir]);
    await new Promise((resolve, reject) => {
      pyFx.once("exit", code => code === 0 ? resolve() : reject(new Error(`fxGen exited ${code}`)));
    });
    const rFx = await vision.detectBasesFromJpeg(fs.readFileSync(path.join(tmpDir, "cam_fx.jpg")), {
      mode: "foreground-mask",
      battlemapPath: path.join(tmpDir, "bm_fx.jpg"),
      battlemapKey: "synth-fx-1",
      sceneStaticKey: "synth-fx-1",
      isAnimated: true,
      fxBrushStrokes: [{ points: [[650 / 960, 270 / 540]], brushSizeIn: 5.5 }],
      battlemapFit: "stretch",
      tableRefPath: path.join(tmpDir, "ref_fx.jpg"),
      boardWidthIn: 59.2,
      boardHeightIn: 31.8,
    });
    assert.equal(rFx.ok, true);
    assert.equal(rFx.detections.length, 1, `FX Brush animation must NOT be detected as a figure (only the 1 real mini!), got ${JSON.stringify(rFx.detections)}`);
    assert.ok(rFx.detections[0].cx < 0.35, `Only the real left miniature should be detected, not the right FX fire: ${JSON.stringify(rFx.detections)}`);

    // Frame 8: When an FX Brush area is PARTIALLY ERASED (fxMode="erase"), a real miniature at that spot is detected again!
    const fxErasedGenCode = `
import cv2, numpy as np, sys
out_dir = sys.argv[1]
W, H = 960, 540
bm = np.full((H, W, 3), (85, 165, 115), dtype=np.uint8)
amb = np.full((H, W, 3), 75.0, dtype=np.float32)
cam = np.clip(amb + 0.58 * bm.astype(np.float32), 0, 255).astype(np.uint8)
cv2.circle(cam, (240, 270), 22, (18, 20, 18), -1)
cv2.circle(cam, (650, 270), 22, (18, 20, 18), -1)
cv2.imwrite(out_dir + "/bm_fx2.jpg", bm)
cv2.imwrite(out_dir + "/cam_fx2.jpg", cam)
`;
    const pyFx2 = spawn(pyBin, ["-c", fxErasedGenCode, tmpDir]);
    await new Promise((resolve, reject) => {
      pyFx2.once("exit", code => code === 0 ? resolve() : reject(new Error(`fxErasedGen exited ${code}`)));
    });
    const rFxStillPainted = await vision.detectBasesFromJpeg(fs.readFileSync(path.join(tmpDir, "cam_fx2.jpg")), {
      mode: "foreground-mask",
      battlemapPath: path.join(tmpDir, "bm_fx2.jpg"),
      battlemapKey: "synth-fx-2",
      sceneStaticKey: "synth-fx-2",
      isAnimated: true,
      fxBrushStrokes: [{ fxMode: "paint", points: [[650 / 960, 270 / 540]], brushSizeIn: 5.5 }],
      battlemapFit: "stretch",
      tableRefPath: path.join(tmpDir, "ref_fx.jpg"),
      boardWidthIn: 59.2,
      boardHeightIn: 31.8,
    });
    assert.equal(rFxStillPainted.detections.length, 1, "Painted FX stroke must mask right spot");

    const rFxErased = await vision.detectBasesFromJpeg(fs.readFileSync(path.join(tmpDir, "cam_fx2.jpg")), {
      mode: "foreground-mask",
      battlemapPath: path.join(tmpDir, "bm_fx2.jpg"),
      battlemapKey: "synth-fx-3",
      sceneStaticKey: "synth-fx-3",
      isAnimated: true,
      fxBrushStrokes: [
        { fxMode: "paint", points: [[650 / 960, 270 / 540]], brushSizeIn: 5.5 },
        { fxMode: "erase", points: [[650 / 960, 270 / 540]], brushSizeIn: 7.5 },
      ],
      battlemapFit: "stretch",
      tableRefPath: path.join(tmpDir, "ref_fx.jpg"),
      boardWidthIn: 59.2,
      boardHeightIn: 31.8,
    });
    assert.equal(rFxErased.ok, true);
    assert.equal(rFxErased.detections.length, 2, `Erasing the FX mask over the right spot must restore detection there, got ${JSON.stringify(rFxErased.detections)}`);
  } finally {
    vision.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
