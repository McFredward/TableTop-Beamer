import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  evaluateFigureLineOfSight,
  evaluateObjectiveControl,
  terrainObjectsToOcclusionRooms,
} from "../src/app/lib/domain/table-objects.js";
import {
  scanTerrainFromFrames,
  detectAndTrackFiguresFromFrames,
} from "../src/app/runtime/vision/table-object-scanner.js";

function createMatFrame(width, height, baseRgb = [26, 30, 38]) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = baseRgb[0];
    rgba[i * 4 + 1] = baseRgb[1];
    rgba[i * 4 + 2] = baseRgb[2];
    rgba[i * 4 + 3] = 255;
  }
  return { width, height, rgba };
}

function cloneFrame(frame) {
  return { width: frame.width, height: frame.height, rgba: new Uint8ClampedArray(frame.rgba) };
}

function paintRect(frame, x0, y0, x1, y1, rgb) {
  const px0 = Math.max(0, Math.floor(x0 * frame.width));
  const px1 = Math.min(frame.width - 1, Math.ceil(x1 * frame.width));
  const py0 = Math.max(0, Math.floor(y0 * frame.height));
  const py1 = Math.min(frame.height - 1, Math.ceil(y1 * frame.height));
  for (let y = py0; y <= py1; y++) {
    for (let x = px0; x <= px1; x++) {
      const off = (y * frame.width + x) * 4;
      frame.rgba[off] = rgb[0];
      frame.rgba[off + 1] = rgb[1];
      frame.rgba[off + 2] = rgb[2];
    }
  }
}

function paintCircle(frame, cxNorm, cyNorm, radPx, rgb, { rimRgb = null, frontPipDeg = null, pipRgb = [250, 250, 250] } = {}) {
  const cx = cxNorm * frame.width;
  const cy = cyNorm * frame.height;
  const x0 = Math.max(0, Math.floor(cx - radPx - 1));
  const x1 = Math.min(frame.width - 1, Math.ceil(cx + radPx + 1));
  const y0 = Math.max(0, Math.floor(cy - radPx - 1));
  const y1 = Math.min(frame.height - 1, Math.ceil(cy + radPx + 1));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const d = Math.hypot(x - cx, y - cy);
      if (d > radPx) continue;
      const useRgb = rimRgb && d > radPx * 0.68 ? rimRgb : rgb;
      const off = (y * frame.width + x) * 4;
      frame.rgba[off] = useRgb[0];
      frame.rgba[off + 1] = useRgb[1];
      frame.rgba[off + 2] = useRgb[2];
    }
  }
  if (frontPipDeg !== null) {
    const a = (frontPipDeg * Math.PI) / 180;
    const px = cx + Math.cos(a) * radPx * 0.78;
    const py = cy + Math.sin(a) * radPx * 0.78;
    const pr = Math.max(2.5, radPx * 0.24);
    for (let y = Math.max(0, Math.floor(py - pr)); y <= Math.min(frame.height - 1, Math.ceil(py + pr)); y++) {
      for (let x = Math.max(0, Math.floor(px - pr)); x <= Math.min(frame.width - 1, Math.ceil(px + pr)); x++) {
        if (Math.hypot(x - px, y - py) <= pr) {
          const off = (y * frame.width + x) * 4;
          frame.rgba[off] = pipRgb[0];
          frame.rgba[off + 1] = pipRgb[1];
          frame.rgba[off + 2] = pipRgb[2];
        }
      }
    }
  }
}

function paintTankWithBarrel(frame, cxNorm, cyNorm, angleDeg, rgb) {
  const cx = cxNorm * frame.width;
  const cy = cyNorm * frame.height;
  const a = (angleDeg * Math.PI) / 180;
  const cosA = Math.cos(a);
  const sinA = Math.sin(a);
  // Rectangular hull (-14..+10 along forward axis, -8..+8 across) + forward protruding gun barrel (+10..+24, -2..+2)
  for (let y = Math.max(0, Math.floor(cy - 30)); y <= Math.min(frame.height - 1, Math.ceil(cy + 30)); y++) {
    for (let x = Math.max(0, Math.floor(cx - 30)); x <= Math.min(frame.width - 1, Math.ceil(cx + 30)); x++) {
      const dx = x - cx;
      const dy = y - cy;
      const lx = dx * cosA + dy * sinA;
      const ly = -dx * sinA + dy * cosA;
      const inHull = lx >= -14 && lx <= 10 && Math.abs(ly) <= 8;
      const inBarrel = lx >= 10 && lx <= 25 && Math.abs(ly) <= 2.5;
      if (inHull || inBarrel) {
        const off = (y * frame.width + x) * 4;
        frame.rgba[off] = rgb[0];
        frame.rgba[off + 1] = rgb[1];
        frame.rgba[off + 2] = rgb[2];
      }
    }
  }
}

function angularDiff(a, b) {
  const d = Math.abs(((a % 360) + 360) % 360 - ((b % 360) + 360) % 360);
  return d > 180 ? 360 - d : d;
}

test("Scenario O1: Zero-training Terrain Scanner detects placed buildings & generates 3D occlusion rooms", () => {
  const size = { width: 44, height: 30, unit: "in" };
  const empty = createMatFrame(440, 300);
  const withTerrain = cloneFrame(empty);
  // L-shaped ruin in center + rectangular container at bottom right
  paintRect(withTerrain, 0.36, 0.30, 0.56, 0.40, [155, 145, 132]);
  paintRect(withTerrain, 0.36, 0.30, 0.44, 0.58, [155, 145, 132]);
  paintRect(withTerrain, 0.70, 0.65, 0.84, 0.80, [130, 92, 62]);

  const buildings = scanTerrainFromFrames(empty, withTerrain, { physicalSize: size });
  assert.equal(buildings.length, 2, `Expected 2 buildings detected, got ${buildings.length}`);
  assert.ok(buildings.every(b => b.polygon.length >= 4 && b.source === "camera-scan"));

  const occlusionRooms = terrainObjectsToOcclusionRooms(buildings);
  assert.equal(occlusionRooms.length, 2);
  assert.ok(occlusionRooms.every(r => r.meta.elevation.height > 0 && r.meta.elevation.blocksProjector));
});

test("Scenario O2: Persistent visual appearance keeps Blue & Red teams distinct across melee crossover & auto-tags reinforcements", () => {
  const size = { width: 44, height: 30, unit: "in" };
  const terrainRef = createMatFrame(440, 300);
  const blueArmor = [35, 105, 235];
  const blueRim = [20, 75, 200];
  const redArmor = [230, 42, 58];
  const redRim = [190, 25, 40];

  // Frame 1: Initial deployment (Blue at x=0.40, Red at x=0.52)
  const frame1 = cloneFrame(terrainRef);
  paintCircle(frame1, 0.40, 0.50, 9, blueArmor, { rimRgb: blueRim });
  paintCircle(frame1, 0.52, 0.50, 9, redArmor, { rimRgb: redRim });

  const initial = detectAndTrackFiguresFromFrames(terrainRef, frame1, { physicalSize: size });
  assert.equal(initial.length, 2);
  // User tags the left figure as Blue ("Marine A") and right figure as Red ("Ork A")
  const tagged = initial.map(fig => fig.position[0] < 0.46
    ? { ...fig, id: "marine-a", name: "Marine A", team: "blue", color: "#38bdf8" }
    : { ...fig, id: "ork-a", name: "Ork A", team: "red", color: "#f43f5e" });

  // Frame 2: MELEE CROSSOVER! Marine A & Ork A swap sides cleanly (each is now closer to the enemy's old spot!)
  const frame2 = cloneFrame(terrainRef);
  paintCircle(frame2, 0.53, 0.50, 9, blueArmor, { rimRgb: blueRim }); // Blue moved to RIGHT!
  paintCircle(frame2, 0.39, 0.50, 9, redArmor, { rimRgb: redRim });   // Red moved to LEFT!

  const afterMelee = detectAndTrackFiguresFromFrames(terrainRef, frame2, {
    physicalSize: size,
    previousFigures: tagged,
  });
  const marineAfter = afterMelee.find(f => f.id === "marine-a");
  const orkAfter = afterMelee.find(f => f.id === "ork-a");
  assert.ok(marineAfter && orkAfter, "Both figures must preserve their exact IDs across melee crossover");
  assert.equal(marineAfter.team, "blue");
  assert.equal(orkAfter.team, "red");
  assert.ok(marineAfter.position[0] > 0.48, `Blue Marine must follow the blue figure to right side (got x=${marineAfter.position[0]})`);
  assert.ok(orkAfter.position[0] < 0.44, `Red Ork must follow the red figure to left side (got x=${orkAfter.position[0]})`);

  // Frame 3: Reinforcements arrive (1 new Blue Marine at bottom-left, 1 new Red Ork at top-right) -> auto-classified by learned Team Prototypes!
  const frame3 = cloneFrame(frame2);
  paintCircle(frame3, 0.18, 0.78, 9, blueArmor, { rimRgb: blueRim });
  paintCircle(frame3, 0.82, 0.22, 9, redArmor, { rimRgb: redRim });

  const withReinforcements = detectAndTrackFiguresFromFrames(terrainRef, frame3, {
    physicalSize: size,
    previousFigures: afterMelee,
  });
  assert.equal(withReinforcements.length, 4);
  const newBlue = withReinforcements.find(f => f.position[0] < 0.25 && f.position[1] > 0.70);
  const newRed = withReinforcements.find(f => f.position[0] > 0.75 && f.position[1] < 0.30);
  assert.equal(newBlue?.team, "blue", "New blue reinforcement must be auto-classified as Blue!");
  assert.equal(newRed?.team, "red", "New red reinforcement must be auto-classified as Red!");
});

test("Scenario O3: 3-Tier Zero-Training Rotation Estimation (Front-Pip, Elongated Tank+Barrel PCA, Movement Vector)", () => {
  const size = { width: 44, height: 30, unit: "in" };
  const terrainRef = createMatFrame(640, 440);

  // 1. Round miniature with bright white front pip at 120°
  const pipFrame = cloneFrame(terrainRef);
  paintCircle(pipFrame, 0.30, 0.50, 14, [45, 55, 72], { frontPipDeg: 120, pipRgb: [255, 255, 255] });
  const [pipFig] = detectAndTrackFiguresFromFrames(terrainRef, pipFrame, { physicalSize: size });
  assert.equal(pipFig.facingSource, "front-pip");
  assert.ok(angularDiff(pipFig.facingDeg, 120) < 16, `Expected front-pip facing ~120°, got ${pipFig.facingDeg}°`);

  // 2. Elongated tank with forward protruding gun barrel pointing at 35°
  const tankFrame = cloneFrame(terrainRef);
  paintTankWithBarrel(tankFrame, 0.65, 0.50, 35, [110, 155, 95]);
  const [tankFig] = detectAndTrackFiguresFromFrames(terrainRef, tankFrame, { physicalSize: size });
  assert.equal(tankFig.facingSource, "shape");
  assert.ok(angularDiff(tankFig.facingDeg, 35) < 15, `Expected tank PCA+barrel facing ~35°, got ${tankFig.facingDeg}°`);

  // 3. Round unmarked infantry moving from (0.25, 0.50) -> (0.45, 0.50) (east = 0°)
  const move1 = cloneFrame(terrainRef);
  paintCircle(move1, 0.25, 0.50, 11, [60, 140, 210]);
  const [fStart] = detectAndTrackFiguresFromFrames(terrainRef, move1, { physicalSize: size });
  const move2 = cloneFrame(terrainRef);
  paintCircle(move2, 0.45, 0.50, 11, [60, 140, 210]);
  const [fMoved] = detectAndTrackFiguresFromFrames(terrainRef, move2, {
    physicalSize: size,
    previousFigures: [fStart],
  });
  assert.equal(fMoved.facingSource, "movement");
  assert.ok(angularDiff(fMoved.facingDeg, 0) < 8, `Expected movement facing ~0°, got ${fMoved.facingDeg}°`);
});

test("Scenario O4: Figure-to-Figure LoS (Clear / Cover / Blocked), Ghost-Memory in blind spots & Objective Control", () => {
  const size = { width: 44, height: 30, unit: "in" };
  const terrain = [
    { id: "wall", name: "Ruin", kind: "blocking", blocksLoS: true, grantsCover: true, height: 5, polygon: [[0.45, 0.35], [0.55, 0.35], [0.55, 0.65], [0.45, 0.65]] },
    { id: "crater", name: "Crater", kind: "cover", blocksLoS: false, grantsCover: true, height: 1, polygon: [[0.45, 0.72], [0.55, 0.72], [0.55, 0.88], [0.45, 0.88]] },
  ];
  const marine = { id: "m1", name: "Marine", team: "blue", position: [0.25, 0.50], baseRadius: 0.63, baseUnit: "in" };
  const orkBlocked = { id: "o1", name: "Ork 1", team: "red", position: [0.75, 0.50], baseRadius: 0.63, baseUnit: "in" };
  const orkClear = { id: "o2", name: "Ork 2", team: "red", position: [0.50, 0.12], baseRadius: 0.63, baseUnit: "in" };
  const orkCornerCover = { id: "o2b", name: "Ork 2b", team: "red", position: [0.75, 0.15], baseRadius: 0.63, baseUnit: "in" };
  const orkCover = { id: "o3", name: "Ork 3", team: "red", position: [0.50, 0.80], baseRadius: 0.63, baseUnit: "in" };

  const blocked = evaluateFigureLineOfSight(marine, orkBlocked, terrain, size);
  assert.equal(blocked.status, "blocked");
  assert.ok(blocked.hitPoint, "Blocked LoS must provide exact wall hitPoint");
  assert.ok(Math.abs(blocked.distance - (22 - 1.26)) < 0.2);

  const clear = evaluateFigureLineOfSight(marine, orkClear, terrain, size);
  assert.equal(clear.status, "clear");
  assert.equal(clear.hitPoint, null);

  const cornerCover = evaluateFigureLineOfSight(marine, orkCornerCover, terrain, size);
  assert.equal(cornerCover.status, "cover", "Glancing past a blocking ruin corner must grant Cover!");

  const cover = evaluateFigureLineOfSight(marine, orkCover, terrain, size);
  assert.equal(cover.status, "cover");
  assert.ok(cover.coverTerrainIds.includes("crater"));

  // Ghost-Memory preserves occluded figure inside camera blind spot
  const terrainRef = createMatFrame(320, 220);
  const emptyLive = cloneFrame(terrainRef); // figure vanished into camera blind spot!
  const blindSpot = [[[0.45, 0.30], [0.65, 0.30], [0.65, 0.70], [0.45, 0.70]]];
  const ghostTracked = detectAndTrackFiguresFromFrames(terrainRef, emptyLive, {
    physicalSize: size,
    previousFigures: [{ ...marine, position: [0.52, 0.50], source: "camera-track" }],
    blindSpotPolygons: blindSpot,
  });
  assert.equal(ghostTracked.length, 1);
  assert.equal(ghostTracked[0].trackingStatus, "occluded");

  // Objective Control evaluation
  const objControl = evaluateObjectiveControl(
    [
      { id: "obj-1", name: "Alpha", center: [0.25, 0.50], controlRadius: 3, unit: "in" },
      { id: "obj-2", name: "Beta", center: [0.75, 0.50], controlRadius: 3, unit: "in" },
    ],
    [marine, orkBlocked],
    size,
  );
  assert.equal(objControl[0].controller, "blue");
  assert.equal(objControl[1].controller, "red");
});

test("Scenario O5: Real server.mjs REST APIs for terrain/figures/auto-tag/LoS/9\" screen/FX sync with 3D occlusion", async () => {
  const findFreePort = (startAt = 5510) => new Promise((resolve, reject) => {
    const tryPort = (p) => {
      const s = net.createServer();
      s.unref();
      s.once("error", () => (p < startAt + 80 ? tryPort(p + 1) : reject(new Error("no port"))));
      s.listen(p, "127.0.0.1", () => { const chosen = s.address().port; s.close(() => resolve(chosen)); });
    };
    tryPort(startAt);
  });

  const tempDir = mkdtempSync(path.join(tmpdir(), "ttb-objs-srv-"));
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

  try {
    for (let i = 0; i < 60; i++) {
      await delay(150);
      try {
        const r = await fetch(`${baseUrl}/api/platform/catalog`);
        if (r.ok) break;
      } catch {}
    }

    const post = (url, body) => fetch(`${baseUrl}${url}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: baseUrl },
      body: JSON.stringify(body),
    });

    // 1. Scan a blocking 5" building -> verify 3D occlusion masks immediately pick it up!
    const scanRes = await post("/api/platform/objects/terrain/scan", {
      terrainObjects: [{
        id: "b1",
        name: "Center Ruin",
        kind: "blocking",
        height: 5,
        unit: "in",
        polygon: [[0.44, 0.35], [0.56, 0.35], [0.56, 0.65], [0.44, 0.65]],
        source: "camera-scan",
      }],
    });
    assert.equal(scanRes.status, 200);
    const scanData = await scanRes.json();
    assert.equal(scanData.snapshot.terrainObjects.length, 1);
    assert.ok(scanData.snapshot.occlusion.pieceCount >= 1, "Scanned building must feed 3D occlusion masks automatically");

    // 2. Sync 3 figures (1 Blue, 1 Red, 1 untagged Neutral matching Blue's color) -> auto-tag assigns Neutral to Blue!
    const blueApp = { meanRgb: [35, 100, 230], rimRgb: [25, 80, 200], hist: [0, 0, 0, 0, 0, 0.85, 0.15, 0, 0, 0, 0, 0] };
    const redApp = { meanRgb: [225, 45, 55], rimRgb: [195, 30, 40], hist: [0.85, 0.15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
    const syncRes = await post("/api/platform/objects/figures/sync", {
      figureObjects: [
        { id: "m1", name: "Marine 1", team: "blue", position: [0.22, 0.50], appearance: blueApp },
        { id: "o1", name: "Ork 1", team: "red", position: [0.78, 0.50], appearance: redApp },
        { id: "m2", name: "Unit 3", team: "neutral", position: [0.26, 0.65], appearance: blueApp },
      ],
    });
    assert.equal(syncRes.status, 200);

    const tagRes = await post("/api/platform/objects/figures/auto-tag", {});
    assert.equal(tagRes.status, 200);
    const tagData = await tagRes.json();
    assert.equal(tagData.taggedCount, 1);
    assert.equal(tagData.snapshot.figureObjects.find(f => f.id === "m2").team, "blue");

    // 3. Evaluate Figure-to-Figure LoS (Marine 1 -> Ork 1 through Center Ruin -> blocked!)
    const losRes = await post("/api/platform/objects/los", { fromFigureId: "m1", toFigureId: "o1" });
    assert.equal(losRes.status, 200);
    const losData = await losRes.json();
    assert.equal(losData.los.status, "blocked");
    assert.ok(losData.los.hitPoint);

    // 4. Activate Red 9" Deep-Strike Screen + Trigger blocked Laser Shot FX
    const screenRes = await post("/api/platform/objects/screen", { team: "red", radius: 9, unit: "in" });
    assert.equal(screenRes.status, 200);
    assert.equal((await screenRes.json()).snapshot.teamScreenActive.team, "red");

    const fxRes = await post("/api/platform/objects/fx", { kind: "laser", fromFigureId: "m1", toFigureId: "o1" });
    assert.equal(fxRes.status, 200);
    const fxData = await fxRes.json();
    assert.equal(fxData.fx.blocked, true);
    assert.ok(fxData.fx.hitPoint);
  } finally {
    proc.kill("SIGTERM");
    await delay(250);
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Scenario O6: Cast shadow suppression, touching melee base splitting & unpainted grey minis with colored team base rims", () => {
  const size = { width: 44, height: 30, unit: "in" };
  // Warm sand tabletop mat
  const empty = createMatFrame(640, 440, [215, 192, 152]);
  const terrainFrame = cloneFrame(empty);

  // Paint a crisp grey tower at [0.45..0.55, 0.35..0.55] PLUS a huge harsh dark sand shadow beside it [0.33..0.45, 0.35..0.55]
  for (let y = Math.floor(0.35 * 440); y < Math.floor(0.55 * 440); y++) {
    for (let x = Math.floor(0.33 * 640); x < Math.floor(0.45 * 640); x++) {
      const off = (y * 640 + x) * 4;
      // Cool-tinted dark cast shadow on warm sand (same hue family, darkened 50%)
      terrainFrame.rgba[off] = 104;
      terrainFrame.rgba[off + 1] = 95;
      terrainFrame.rgba[off + 2] = 79;
    }
    for (let x = Math.floor(0.45 * 640); x < Math.floor(0.55 * 640); x++) {
      const off = (y * 640 + x) * 4;
      // Solid neutral grey stone tower
      terrainFrame.rgba[off] = 152;
      terrainFrame.rgba[off + 1] = 150;
      terrainFrame.rgba[off + 2] = 148;
    }
  }
  const scanned = scanTerrainFromFrames(empty, terrainFrame, { physicalSize: size });
  assert.equal(scanned.length, 1);
  const minX = Math.min(...scanned[0].polygon.map(p => p[0]));
  assert.ok(minX >= 0.41, `Cast shadow beside tower should be suppressed (detected minX=${minX.toFixed(3)}, shadow started at 0.33)`);

  // Paint TWO TOUCHING unpainted grey plastic minis (identical grey [118,120,122] body, Blue vs Red base rim!)
  // Base radius = 12px (~0.82"), placed 23px (~1.58") apart so their rims literally touch!
  const t1 = cloneFrame(terrainFrame);
  paintCircle(t1, 0.22, 0.50, 12, [118, 120, 122], { rimRgb: [25, 95, 240] });
  paintCircle(t1, 0.22 + 23 / 640, 0.50, 12, [118, 120, 122], { rimRgb: [235, 35, 45] });
  const det1 = detectAndTrackFiguresFromFrames(terrainFrame, t1, { physicalSize: size });
  assert.equal(det1.length, 2, `Expected touching melee pair to split into 2 figures, got ${det1.length}`);

  const sorted1 = det1.slice().sort((a, b) => a.position[0] - b.position[0]);
  const tagged1 = [
    { ...sorted1[0], id: "grey-blue", team: "blue", color: "#38bdf8" },
    { ...sorted1[1], id: "grey-red", team: "red", color: "#f43f5e" },
  ];

  // Turn 2: The two identical grey minis cross sides completely in melee!
  const t2 = cloneFrame(terrainFrame);
  paintCircle(t2, 0.22, 0.50, 12, [118, 120, 122], { rimRgb: [235, 35, 45] });
  paintCircle(t2, 0.22 + 25 / 640, 0.50, 12, [118, 120, 122], { rimRgb: [25, 95, 240] });
  const det2 = detectAndTrackFiguresFromFrames(terrainFrame, t2, { physicalSize: size, previousFigures: tagged1 });
  assert.equal(det2.length, 2);
  const fBlue = det2.find(f => f.id === "grey-blue");
  const fRed = det2.find(f => f.id === "grey-red");
  assert.ok(fBlue && fRed, "Both grey-plastic minis must retain their exact IDs across melee crossover");
  assert.ok(fBlue.position[0] > fRed.position[0], "Blue-rimmed grey mini must track to the right side using base rim color!");
});
