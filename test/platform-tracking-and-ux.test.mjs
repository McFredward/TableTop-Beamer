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

test("Points 2, 3, 4, 5, 6 & 7: Full E2E Server + Headless Chromium (Zero Hover Blink, Click-Measure Snap, Stream FPS API, Figure Rings, Auto-Track Select & Manual Align Table Rim)", async () => {
  const puppeteer = (await import("puppeteer")).default;
  const { detectChromiumBinary } = await import("../src/server/ssr-browser-detect.mjs");
  const port = 4399;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ttb-7pts-e2e-"));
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
      const liveTrack = document.getElementById("platform-live-track");
      const delBtn = document.getElementById("board-delete-current");
      const expBtn = document.getElementById("bundle-export-board");
      const dockText = dock?.textContent || "";
      return {
        boardSelectVal: document.getElementById("board-select")?.value || "",
        dockVisible: Boolean(dock && !dock.hidden && !dock.classList.contains("modular-panel-hidden") && !dock.classList.contains("view-hidden") && getComputedStyle(dock).display !== "none"),
        toolButtonCount: grid ? grid.querySelectorAll("button").length : 0,
        cameraEffectsHidden: Boolean(camEffects && camEffects.hidden),
        liveTrackInCameraRow: Boolean(liveTrack && !liveTrack.hidden && liveTrack.closest(".dashboard-camera-row")),
        deleteBtnHidden: Boolean(delBtn && delBtn.hidden),
        exportBtnDisabled: Boolean(expBtn && expBtn.disabled),
        hasVisibleLayers: dockText.includes("Visible layers"),
        hasScanFigures: dockText.includes("Scan figures"),
        hasUnit1: dockText.includes("Unit 1"),
        hasGridDrawer: Boolean(document.getElementById("platform-grid-drawer")),
        hasBattlemapDrawer: Boolean(document.getElementById("platform-battlemap-drawer")),
      };
    });
    assert.deepEqual(coldStartTools, {
      boardSelectVal: "wargame",
      dockVisible: true,
      toolButtonCount: 9,
      cameraEffectsHidden: true,
      liveTrackInCameraRow: true,
      deleteBtnHidden: true,
      exportBtnDisabled: true,
      hasVisibleLayers: false,
      hasScanFigures: false,
      hasUnit1: false,
      hasGridDrawer: true,
      hasBattlemapDrawer: true,
    }, `Cold start on built-in Wargame must show 9 stateless tools, Grid & Battlemap drawers, and zero unit clutter: ${JSON.stringify(coldStartTools)}`);

    // Zero Hover Blink: button DOM node remains identical across snapshot updates
    const hoverStable = await page.evaluate(() => {
      const btn = document.querySelector('#platform-primary-tool-grid button[data-tool-id="ruler"]');
      const snap = structuredClone(window.TT_BEAMER_PLATFORM_OVERLAY.getSnapshot());
      window.TT_BEAMER_PLATFORM_CONTROLS.applySnapshot(snap);
      const after = document.querySelector('#platform-primary-tool-grid button[data-tool-id="ruler"]');
      return Boolean(btn) && btn === after;
    });
    assert.equal(hoverStable, true, "Primary tool button DOM node must stay mounted (zero hover blink!)");

    // Stateless Radius tool snaps cleanly onto anonymous detected base-1!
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
    assert.ok(Math.abs(placedRadius.center[0] - 0.30) < 0.005 && Math.abs(placedRadius.center[1] - 0.50) < 0.005, "Radius must snap cleanly to detected base center");

    // Click-to-click Measure between 2 anonymous detected bases snaps rim-to-rim with NO "Unit A" label!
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
    assert.equal(measured.label, "", "Anonymous base snap must NOT add 'Unit 1 <-> Unit 2' labels");
    assert.ok(measured.start[0] > 0.31 && measured.end[0] < 0.64, "Endpoints must snap cleanly to base rims");

    // Toggle Base detection switch ON & OFF without any console errors
    await page.click("#platform-live-track");
    await wait(250);
    const baseDetectChecked = await page.evaluate(() => document.getElementById("platform-live-track")?.getAttribute("aria-checked"));
    assert.equal(baseDetectChecked, "true");
    await page.click("#platform-live-track");
    await wait(250);

    // Upload a bright green test Battlemap PNG + activate with Base Blackout ON -> verify /output/ renders
    // pure #000000 black right on detected miniature bases and bright green outside!
    const testMapPngBase64 = await page.evaluate(() => {
      const cv = document.createElement("canvas");
      cv.width = 160;
      cv.height = 90;
      const ctx = cv.getContext("2d");
      ctx.fillStyle = "#22c55e";
      ctx.fillRect(0, 0, 160, 90);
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
        bases: [{ id: "base-blk", x: 0.50, y: 0.50, radiusIn: 1.0, conf: 0.95 }],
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
    // Clear stamps/rulers so pixel test measures pure Battlemap vs Blackout disk
    await fetch(`http://127.0.0.1:${port}/api/platform/tools/stamp`, {
      method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ boardId: "wargame", all: true }),
    });
    await fetch(`http://127.0.0.1:${port}/api/platform/tools/ruler`, {
      method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ boardId: "wargame", all: true }),
    });

    // Verify Battlemap drawer opens cleanly with ZERO infinite DOM rebuild loop,
    // keeping #platform-battlemap-upload-btn stable and #platform-battlemap-file persistently mounted!
    const bmDrawerState = await page.evaluate(async () => {
      const sum = document.querySelector("#platform-battlemap-drawer > summary");
      if (!sum) return { error: "missing battlemap summary" };
      sum.click();
      await new Promise(r => setTimeout(r, 150));
      const detBefore = document.getElementById("platform-battlemap-drawer");
      const btnBefore = document.getElementById("platform-battlemap-upload-btn");
      const fileEl = document.getElementById("platform-battlemap-file");
      await new Promise(r => setTimeout(r, 450));
      const detAfter = document.getElementById("platform-battlemap-drawer");
      const btnAfter = document.getElementById("platform-battlemap-upload-btn");
      return {
        isOpen: Boolean(detAfter?.open),
        sameDrawerNode: detBefore === detAfter,
        sameUploadBtnNode: Boolean(btnBefore && btnBefore === btnAfter),
        fileInputMountedOnBody: Boolean(fileEl && fileEl.parentElement === document.body),
      };
    });
    assert.deepEqual(bmDrawerState, {
      isOpen: true,
      sameDrawerNode: true,
      sameUploadBtnNode: true,
      fileInputMountedOnBody: true,
    }, "Opening Battlemap drawer must NOT trigger an infinite toggle->rebuild freeze loop");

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
    assert.ok(blackoutCheck.onBase[0] <= 2 && blackoutCheck.onBase[1] <= 2 && blackoutCheck.onBase[2] <= 2,
      `Detected miniature base on battlemap must be pure #000000 black (zero projector light), got ${JSON.stringify(blackoutCheck.onBase)}`);
    assert.ok(blackoutCheck.onMap[1] >= 120,
      `Battlemap outside base must project bright green map pixels, got ${JSON.stringify(blackoutCheck.onMap)}`);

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
