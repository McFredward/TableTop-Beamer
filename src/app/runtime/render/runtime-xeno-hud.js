// Immersive beamed Xeno-Player HUD (projector space) & direct Nemesis board highlights (board space).
// Zero external dependencies; renders cleanly on both Dashboard preview and /output/ (SSR -> Pi projector).

import {
  getActionCardSectionBounds,
  INTRUDER_ACTION_CARD_BACK,
} from "../../lib/domain/xeno-ai-cards.js";
import {
  computeProjectorBoardBounds,
  computeXenoHudBoardCorners,
  DEFAULT_XENO_AI_HUD_LAYOUT,
  normalizeXenoAiHudLayout,
  projectXenoHudCorners,
} from "../../lib/domain/xeno-ai.js";
import { getVirtualSurfaceNode } from "../../lib/domain/xeno-ai-topology.js";

const imageCache = new Map();

function getCachedImage(src) {
  if (!src) return null;
  let entry = imageCache.get(src);
  if (!entry) {
    const img = new Image();
    entry = { img, loaded: false, failed: false };
    img.onload = () => { entry.loaded = true; };
    img.onerror = () => { entry.failed = true; };
    img.src = src;
    imageCache.set(src, entry);
  }
  return entry.loaded ? entry.img : null;
}

// Compute the board-relative Card Scanner sub-rect inside the HUD so the vision observer
// can crop the exact physical slots where players lay 2-3 Attack or Event cards.
export function getCardScannerSubRect() {
  return { x: 0.025, y: 0.08, width: 0.95, height: 0.63 };
}

function drawChamferedRect(c, x, y, w, h, cut = 12) {
  const k = Math.min(cut, w * 0.25, h * 0.25);
  c.beginPath();
  c.moveTo(x + k, y);
  c.lineTo(x + w - k, y);
  c.lineTo(x + w, y + k);
  c.lineTo(x + w, y + h - k);
  c.lineTo(x + w - k, y + h);
  c.lineTo(x + k, y + h);
  c.lineTo(x, y + h - k);
  c.lineTo(x, y + k);
  c.closePath();
}

function wrapAllTextLines(c, text, maxWidth) {
  const words = String(text || "").split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const lines = [];
  let line = "";
  for (const w of words) {
    const candidate = line ? `${line} ${w}` : w;
    if (c.measureText(candidate).width <= maxWidth) {
      line = candidate;
    } else {
      if (line) lines.push(line);
      line = w;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function fitWrappedText(c, text, maxWidth, maxHeight, {
  maxFont = 14,
  minFont = 6.5,
  weight = "500",
  family = "system-ui, -apple-system, sans-serif",
  lineFactor = 1.25,
} = {}) {
  const clean = String(text || "").trim();
  if (!clean) return { fontSize: maxFont, lineHeight: maxFont * lineFactor, lines: [] };
  const safeW = Math.max(24, maxWidth);
  const safeH = Math.max(12, maxHeight);
  let chosen = null;
  for (let fs = maxFont; fs >= minFont; fs -= 0.5) {
    c.font = `${weight} ${fs}px ${family}`;
    const lines = wrapAllTextLines(c, clean, safeW);
    const lh = Math.max(fs + 2, fs * lineFactor);
    if (lines.length * lh <= safeH) {
      chosen = { fontSize: fs, lineHeight: lh, lines };
      break;
    }
    chosen = { fontSize: fs, lineHeight: lh, lines };
  }
  return chosen;
}

function shortCardTag(card) {
  const map = {
    pursuit: "PUR",
    coordinated_hunt: "HUNT",
    planning: "PLAN",
    metamorphosis: "META",
    self_healing: "HEAL",
  };
  const tag = map[card.specialEffectId] || "ACT";
  return `${tag}·${card.moveDirection}`;
}

function phasePalette(phase) {
  switch (phase) {
    case "scanning":
      return { accent: "#f5a623", glow: "rgba(245, 166, 35, 0.35)", label: "SCANNING BOARD" };
    case "thinking":
      return { accent: "#ff3355", glow: "rgba(255, 51, 85, 0.42)", label: "HIVE THINKING" };
    case "card_scan":
      return { accent: "#ff7a29", glow: "rgba(255, 122, 41, 0.42)", label: "CARD SCANNER" };
    case "active_play":
      return { accent: "#ff2644", glow: "rgba(255, 38, 68, 0.50)", label: "INTRUDER ACTION" };
    case "passed":
      return { accent: "#6495a8", glow: "rgba(100, 149, 168, 0.25)", label: "PASSED" };
    case "error":
      return { accent: "#ff5533", glow: "rgba(255, 85, 51, 0.4)", label: "SIGNAL LOST" };
    default:
      return { accent: "#25e08a", glow: "rgba(37, 224, 138, 0.30)", label: "STANDBY" };
  }
}

function createXenoHudController() {
  let snapshot = null; // latest { supported, enabled, busy, config, match }
  let hudCanvas = null;
  let lastPlayedTimestamp = 0;
  let lastSoundTurn = -1;
  let positionEditMode = false;
  let draggingLayout = false;
  let localLayoutOverride = null;
  let lastBoardMetricsKey = "";
  const listeners = new Set();
  const boardMetricsListeners = new Set();

  function getActiveProjectionMapping() {
    return window.TT_BEAMER_RUNTIME_PROJECTION_MAPPING ?? null;
  }

  function getDashboardBoardRect() {
    const stage = document.getElementById("stage");
    const area = stage?.closest(".projection-area") || document.querySelector(".projection-area");
    if (!stage || !area) return null;
    const areaRect = area.getBoundingClientRect();
    const stageRect = stage.getBoundingClientRect();
    if (!(stageRect.width > 0 && stageRect.height > 0 && areaRect.width > 0 && areaRect.height > 0)) return null;
    return {
      area,
      stage,
      areaRect,
      stageRect,
      boardX: stageRect.left - areaRect.left,
      boardY: stageRect.top - areaRect.top,
      boardW: stageRect.width,
      boardH: stageRect.height,
      boardAspect: stageRect.width / stageRect.height,
    };
  }

  function getBoardAspect(board, fallbackW = 16, fallbackH = 9) {
    if (board?.imageWidth > 0 && board?.imageHeight > 0) {
      return board.imageWidth / board.imageHeight;
    }
    const m = getDashboardBoardRect();
    if (m?.boardAspect > 0.1) return m.boardAspect;
    return fallbackW > 0 && fallbackH > 0 ? fallbackW / fallbackH : 16 / 9;
  }

  function getDashboardScreenRect() {
    if (!isHudActive()) return null;
    const m = getDashboardBoardRect();
    if (!m) return null;
    const layout = getActiveHudLayout();
    const boardCorners = computeXenoHudBoardCorners(layout, m.boardAspect);
    const screenCorners = boardCorners.map(([u, v]) => [
      m.stageRect.left + u * m.stageRect.width,
      m.stageRect.top + v * m.stageRect.height,
    ]);
    const xs = screenCorners.map(p => p[0]);
    const ys = screenCorners.map(p => p[1]);
    const left = Math.min(...xs);
    const right = Math.max(...xs);
    const top = Math.min(...ys);
    const bottom = Math.max(...ys);
    return {
      left,
      right,
      top,
      bottom,
      width: right - left,
      height: bottom - top,
      centerX: (left + right) / 2,
      centerY: (top + bottom) / 2,
      corners: screenCorners,
    };
  }

  function getTableMarginRequirement(boardId = null) {
    const zero = { left: 0, right: 0, top: 0, bottom: 0 };
    if (!isHudActive()) return zero;
    if (boardId && snapshot?.match?.boardId && snapshot.match.boardId !== boardId) return zero;
    const margins = { left: 0, right: 0, top: 0, bottom: 0 };
    const mapping = getActiveProjectionMapping();
    if (mapping?.hasGridDisplacements?.() && typeof mapping.remapPoint === "function") {
      const proj = computeProjectorBoardBounds(mapping.remapPoint).margins;
      margins.left = Math.max(margins.left, Math.min(0.72, proj.left));
      margins.right = Math.max(margins.right, Math.min(0.72, proj.right));
      margins.top = Math.max(margins.top, Math.min(0.55, proj.top));
      margins.bottom = Math.max(margins.bottom, Math.min(0.55, proj.bottom));
    }
    // Also ensure the committed HUD layout itself always fits comfortably inside .projection-area
    const committed = normalizeXenoAiHudLayout(snapshot?.config?.hudLayout ?? DEFAULT_XENO_AI_HUD_LAYOUT);
    const corners = computeXenoHudBoardCorners(committed, getBoardAspect(null));
    const xs = corners.map(p => p[0]);
    const ys = corners.map(p => p[1]);
    margins.left = Math.max(margins.left, Math.min(0.75, Math.max(0, -Math.min(...xs) + 0.02)));
    margins.right = Math.max(margins.right, Math.min(0.75, Math.max(0, Math.max(...xs) - 1 + 0.02)));
    margins.top = Math.max(margins.top, Math.min(0.60, Math.max(0, -Math.min(...ys) + 0.02)));
    margins.bottom = Math.max(margins.bottom, Math.min(0.60, Math.max(0, Math.max(...ys) - 1 + 0.02)));
    return margins;
  }

  function playCue(kind) {
    if (!snapshot?.config?.boardHighlights?.soundEffects) return;
    // Play subtle non-intrusive alien cue via existing Nemesis audio assets if audio is allowed
    const src = kind === "attack"
      ? "/resources/sounds/ambience/nemesis-alien-corridor-shriek.ogg"
      : "/resources/sounds/ambience/nemesis-alien-low-growl.ogg";
    try {
      const audio = new Audio(src);
      audio.volume = 0.28;
      void audio.play().catch(() => {});
    } catch {}
  }

  function applySnapshot(next) {
    const prevTurn = snapshot?.match?.turnNumber ?? -1;
    const prevPhase = snapshot?.match?.phase ?? null;
    const prevEnabled = Boolean(snapshot?.enabled);
    const prevLayoutJson = JSON.stringify(snapshot?.config?.hudLayout ?? null);
    snapshot = next && typeof next === "object" ? next : null;
    const curTurn = snapshot?.match?.turnNumber ?? -1;
    const curPhase = snapshot?.match?.phase ?? null;
    if (curPhase === "active_play" && (curTurn !== prevTurn || prevPhase !== "active_play")) {
      lastPlayedTimestamp = performance.now();
      if (curTurn !== lastSoundTurn) {
        lastSoundTurn = curTurn;
        playCue(snapshot?.match?.activePlay?.mode === "attack" ? "attack" : "card");
      }
    }
    const nextEnabled = Boolean(snapshot?.enabled);
    const nextLayoutJson = JSON.stringify(snapshot?.config?.hudLayout ?? null);
    if (nextEnabled !== prevEnabled || (!draggingLayout && nextLayoutJson !== prevLayoutJson)) {
      window.TT_BEAMER_PROJECTION_OBJECTS?.update?.();
    }
    window.TT_BEAMER_RUNTIME_LIFECYCLE_CLUSTER_PADS?.updateClusterPadsRect?.();
    for (const fn of listeners) {
      try { fn(snapshot); } catch {}
    }
  }

  function subscribe(fn) {
    listeners.add(fn);
    if (snapshot) fn(snapshot);
    return () => listeners.delete(fn);
  }

  function getSnapshot() {
    return snapshot;
  }

  function getActiveHudLayout() {
    return normalizeXenoAiHudLayout(localLayoutOverride ?? snapshot?.config?.hudLayout ?? DEFAULT_XENO_AI_HUD_LAYOUT);
  }

  function setPositionEditMode(enabled) {
    positionEditMode = Boolean(enabled);
  }

  function setDragging(active) {
    draggingLayout = Boolean(active);
  }

  function setLocalLayoutOverride(layout) {
    localLayoutOverride = layout ? normalizeXenoAiHudLayout(layout) : null;
  }

  function onDashboardBoardMetrics(fn) {
    boardMetricsListeners.add(fn);
    return () => boardMetricsListeners.delete(fn);
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 1. BOARD-SPACE HIGHLIGHTS (rooms, corridors, attack reticle, special FX)
  // ───────────────────────────────────────────────────────────────────────────

  function roomCentroid(room, width, height) {
    const poly = room?.polygon;
    if (!Array.isArray(poly) || !poly.length) return null;
    let sx = 0, sy = 0;
    for (const pt of poly) {
      sx += pt[0] * width;
      sy += pt[1] * height;
    }
    return [sx / poly.length, sy / poly.length];
  }

  function traceRoomPoly(c, room, width, height) {
    const poly = room?.polygon;
    if (!Array.isArray(poly) || poly.length < 3) return false;
    c.beginPath();
    c.moveTo(poly[0][0] * width, poly[0][1] * height);
    for (let i = 1; i < poly.length; i++) {
      c.lineTo(poly[i][0] * width, poly[i][1] * height);
    }
    c.closePath();
    return true;
  }

  let spotlightMaskCanvas = null;
  let spotlightMaskCtx = null;
  let spotlightAlpha = 0;
  let lastSpotlightHighlights = null;
  let scanSweepAlpha = 0;
  let tableScanAlpha = 0;
  let lastBoardFrameNow = 0;
  let lastHudFrameNow = 0;
  let lastScanFocus = null;

  // Dark, menacing Nemesis sci-fi horror palettes for off-board predatory searchlight findings.
  // Never defaults to "CREW SIGNAL" / "SIGNAL" — generic unmarked spots stay badge-free so players
  // never confuse a fallback label with Nemesis's physical SIGNAL slot!
  function getFindingTheme(category, label) {
    const cleanLabel = typeof label === "string" && label.trim() ? label.trim().toUpperCase() : null;
    switch (category) {
      case "slime":
        return { accent: "#72d638", rgb: [88, 174, 38], coreRgb: [198, 232, 150], badgeBg: "rgba(5, 14, 3, 0.96)", text: "#c8f09c", label: cleanLabel || "SLIME DETECTED" };
      case "wound":
        return { accent: "#e11d38", rgb: [204, 18, 42], coreRgb: [255, 148, 160], badgeBg: "rgba(22, 2, 5, 0.96)", text: "#ffb8c2", label: cleanLabel || "SERIOUS WOUND" };
      case "larva":
        return { accent: "#c82368", rgb: [188, 24, 96], coreRgb: [250, 155, 192], badgeBg: "rgba(22, 3, 13, 0.96)", text: "#f7bad4", label: cleanLabel || "LARVA HOST" };
      case "contamination":
        return { accent: "#d97706", rgb: [196, 88, 12], coreRgb: [248, 196, 122], badgeBg: "rgba(20, 8, 2, 0.96)", text: "#f8d49a", label: cleanLabel || "CONTAMINATED" };
      case "ammo":
        return { accent: "#d64545", rgb: [176, 44, 52], coreRgb: [238, 172, 174], badgeBg: "rgba(18, 4, 6, 0.96)", text: "#f2c2c4", label: cleanLabel || "LOW AMMO" };
      case "hazard":
        return { accent: "#dc2626", rgb: [198, 28, 34], coreRgb: [250, 164, 142], badgeBg: "rgba(22, 4, 4, 0.96)", text: "#fecaca", label: cleanLabel || "HAZARD ZONE" };
      default:
        return { accent: "#c92a3e", rgb: [176, 22, 42], coreRgb: [242, 154, 150], badgeBg: "rgba(18, 3, 6, 0.96)", text: "#f5c0c6", label: cleanLabel };
    }
  }

  function lerpRgb(a, b, f) {
    const t = Math.max(0, Math.min(1, f));
    return [
      Math.round(a[0] + (b[0] - a[0]) * t),
      Math.round(a[1] + (b[1] - a[1]) * t),
      Math.round(a[2] + (b[2] - a[2]) * t),
    ];
  }

  function rgbaStr(rgb, a) {
    return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${Math.max(0, Math.min(1, a)).toFixed(3)})`;
  }

  // Seeded deterministic PRNG so /ssr and Dashboard render the exact same unique show per scanSeed
  // while every new scan gets a completely different patrol order, sweep axis, and hunt rhythm!
  function makeScanPrng(seed) {
    let s = (Math.abs(Math.trunc(Number(seed) || 0)) ^ 0x9e3779b9) >>> 0;
    if (!s) s = 0x51a7c3d1;
    return () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 0x100000000;
    };
  }

  // Ominous derelict-ship predatory roaming palette (deep blood crimson -> burned amber-rust ->
  // arterial wine -> sickly acid-ash). Zero playful neon cyan/violet/rainbow tones!
  function samplePredatoryRoamRgb(t, phaseOffset = 0) {
    const stops = [
      [188, 16, 30],   // arterial blood crimson
      [184, 58, 14],   // burned bio-hazard rust/amber
      [142, 12, 38],   // abyssal dark wine
      [108, 134, 46],  // sickly dark acid-olive
    ];
    const pos = (((t * 0.11 + phaseOffset) % stops.length) + stops.length) % stops.length;
    const i0 = Math.floor(pos);
    const i1 = (i0 + 1) % stops.length;
    const f = pos - i0;
    const smooth = f * f * (3 - 2 * f);
    return lerpRgb(stops[i0], stops[i1], smooth);
  }

  // Irregular failing-bulkhead optical flicker (subtle eerie micro-stutter, never smooth toy bounce)
  function samplePredatoryFlicker(t, seedPhase = 0) {
    const slow = 0.90 + 0.10 * Math.sin(t * 2.7 + seedPhase);
    const glitchWave = Math.sin(t * 19.3 + seedPhase * 2.1) * Math.sin(t * 7.1 - seedPhase);
    const dip = glitchWave > 0.88 ? 0.72 : 1.0;
    return slow * dip;
  }

  // Sharp angular chamfered/tactical optical aperture (replaces bouncy wobbly bubble!):
  // `sharpness` 0 -> taut predatory elliptical spotlight lens; 1 -> razor chamfered military-horror reticle frame.
  function tracePredatoryAperture(c, rx, ry, sharpness = 0.4) {
    const k = Math.max(0, Math.min(1, sharpness));
    if (k < 0.25) {
      // Clean taut optical searchlight ellipse (zero cartoonish amoeba wobble!)
      c.beginPath();
      c.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
      c.closePath();
      return;
    }
    // Chamfered 8-corner tactical optics frame morphing smoothly from wide octagon -> sharp target box
    const cutFrac = 0.44 - 0.26 * k;
    const cx = rx * cutFrac;
    const cy = ry * cutFrac;
    c.beginPath();
    c.moveTo(-rx + cx, -ry);
    c.lineTo(rx - cx, -ry);
    c.lineTo(rx, -ry + cy);
    c.lineTo(rx, ry - cy);
    c.lineTo(rx - cx, ry);
    c.lineTo(-rx + cx, ry);
    c.lineTo(-rx, ry - cy);
    c.lineTo(-rx, -ry + cy);
    c.closePath();
  }

  // Stark, menacing military-horror telemetry callout tag (strictly off-board, only on verified findings!)
  function drawOffBoardFindingBadge(c, cx, cy, theme, alpha, canvasW, canvasH, now = 0) {
    if (!theme?.label || alpha <= 0.05) return;
    c.save();
    const flick = 0.88 + 0.12 * samplePredatoryFlicker(now * 0.001, cx * 0.02);
    c.globalAlpha = Math.max(0, Math.min(1, alpha * flick));
    const fontSize = Math.max(10, Math.min(13.5, Math.round(Math.min(canvasW, canvasH) * 0.015)));
    c.font = `800 ${fontSize}px monospace`;
    const tagText = `▸ ${theme.label}`;
    const textW = c.measureText(tagText).width;
    const padX = 9;
    const boxW = textW + padX * 2 + 4;
    const boxH = fontSize + 10;
    const bx = Math.max(10, Math.min(canvasW - boxW - 10, cx - boxW / 2));
    const by = Math.max(10, Math.min(canvasH - boxH - 10, cy - boxH / 2));

    // Sharp beveled dark steel plate with razor left threat bar (no playful bubble/diamond!)
    drawChamferedRect(c, bx, by, boxW, boxH, 4);
    c.fillStyle = theme.badgeBg;
    c.fill();
    c.strokeStyle = theme.accent;
    c.lineWidth = 1.4;
    c.shadowColor = theme.accent;
    c.shadowBlur = 8;
    c.stroke();
    c.shadowBlur = 0;

    // Razor vertical crimson/acid threat bar on left edge
    c.fillStyle = theme.accent;
    c.fillRect(bx + 1, by + 2, 3, boxH - 4);

    c.fillStyle = theme.text;
    c.textAlign = "left";
    c.textBaseline = "middle";
    c.fillText(tagText, bx + padX + 2, by + boxH / 2 + 0.5);
    c.restore();
  }

  // Find the nearest anchor on the board perimeter to cast a volumetric searchlight cone outward
  // onto the surrounding tabletop (like a watchtower spotlight sweeping from the ship!).
  function findBoardPerimeterAnchor(boardPoly, tx, ty, fallbackCx, fallbackCy) {
    if (!Array.isArray(boardPoly) || boardPoly.length < 4) {
      return [fallbackCx, fallbackCy];
    }
    const bcx = boardPoly.reduce((s, p) => s + p[0], 0) / boardPoly.length;
    const bcy = boardPoly.reduce((s, p) => s + p[1], 0) / boardPoly.length;
    const dx = tx - bcx;
    const dy = ty - bcy;
    if (Math.hypot(dx, dy) < 1) return [bcx, bcy];

    let bestPt = [bcx, bcy];
    let bestT = Infinity;
    for (let i = 0; i < boardPoly.length; i++) {
      const a = boardPoly[i];
      const b = boardPoly[(i + 1) % boardPoly.length];
      const ex = b[0] - a[0];
      const ey = b[1] - a[1];
      const denom = dx * ey - dy * ex;
      if (Math.abs(denom) < 1e-7) continue;
      const rx = a[0] - bcx;
      const ry = a[1] - bcy;
      const tRay = (rx * ey - ry * ex) / denom;
      const uSeg = (rx * dy - ry * dx) / denom;
      if (tRay > 0 && uSeg >= -0.001 && uSeg <= 1.001 && tRay < bestT) {
        bestT = tRay;
        bestPt = [bcx + dx * tRay, bcy + dy * tRay];
      }
    }
    return bestPt;
  }

  // Draw the menacing predatory searchlight cone ("Lichtkegel") — NO eyeball, NO playful bubble!
  // Casts a razor-edged dark-horror thermal/optical beam from the ship hull perimeter onto the table,
  // with subtle failing-power micro-flicker, fine CRT scanlines, drifting dark spores, and crisp
  // tactical lock-on brackets when pausing over a real off-board discovery.
  function drawOffBoardSearchlightCone(c, width, height, {
    origX,
    origY,
    tx,
    ty,
    rx,
    ry,
    angle,
    sharpness,
    rgb,
    coreRgb,
    lockAmount,
    seedPhase = 0,
    isOffProjector = false,
    findingTheme = null,
    hudPixelCorners = null,
    now,
    alpha,
  }) {
    if (alpha <= 0.015) return;
    const t = now * 0.001;
    const lock = Math.max(0, Math.min(1, lockAmount));
    const flicker = samplePredatoryFlicker(t, seedPhase);
    const pulse = 0.5 + 0.5 * Math.sin(t * 4.4 + seedPhase);

    c.save();
    c.globalAlpha = Math.max(0, Math.min(1, alpha * flicker));
    try {
      const dx = tx - origX;
      const dy = ty - origY;
      const dist = Math.hypot(dx, dy);
      const beamDir = dist > 2 ? Math.atan2(dy, dx) : angle;
      const perpX = -Math.sin(beamDir);
      const perpY = Math.cos(beamDir);

      // 1. Sharp Volumetric Predator Searchlight Beam ("Lichtkegel") cast from the ship hull
      if (dist > 14) {
        const originHalfW = Math.max(4, Math.min(13, Math.min(rx, ry) * (0.13 - 0.04 * lock)));
        const relA = beamDir - angle;
        const poolHalfPerp = Math.hypot(rx * Math.sin(relA), ry * Math.cos(relA));
        const targetHalfW = Math.max(18, poolHalfPerp * 0.92);

        const drawConeLayer = (widthScale, peakAlpha, useCore = false) => {
          const w0 = originHalfW * widthScale;
          const w1 = targetHalfW * widthScale;
          const grad = c.createLinearGradient(origX, origY, tx + Math.cos(beamDir) * w1 * 0.25, ty + Math.sin(beamDir) * w1 * 0.25);
          const col = useCore ? coreRgb : rgb;
          grad.addColorStop(0, rgbaStr(col, peakAlpha * 0.16));
          grad.addColorStop(0.28, rgbaStr(col, peakAlpha * 0.72));
          grad.addColorStop(0.76, rgbaStr(col, peakAlpha));
          grad.addColorStop(0.95, rgbaStr(col, peakAlpha * 0.22));
          grad.addColorStop(1, rgbaStr(col, 0));
          c.fillStyle = grad;
          c.beginPath();
          c.moveTo(origX - perpX * w0, origY - perpY * w0);
          c.lineTo(origX + perpX * w0, origY + perpY * w0);
          c.lineTo(tx + perpX * w1, ty + perpY * w1);
          c.arc(tx, ty, w1, beamDir + Math.PI * 0.5, beamDir - Math.PI * 0.5, true);
          c.closePath();
          c.fill();
        };

        // Layered menacing volumetric cone (deep dark outer wash + sharp taut inner shaft)
        drawConeLayer(1.06, 0.09 + 0.03 * lock, false);
        drawConeLayer(0.74, 0.13 + 0.06 * lock, false);
        drawConeLayer(0.32, 0.09 + 0.04 * pulse, true);

        // Razor subtle optical edge guide-rays framing the searchlight cone
        c.strokeStyle = rgbaStr(rgb, 0.22 + 0.18 * lock);
        c.lineWidth = 1.1;
        for (const side of [-1, 1]) {
          c.beginPath();
          c.moveTo(origX + perpX * originHalfW * side, origY + perpY * originHalfW * side);
          c.lineTo(tx + perpX * targetHalfW * 0.94 * side, ty + perpY * targetHalfW * 0.94 * side);
          c.stroke();
        }

        // Faint drifting ash/bio-spores suspended inside the beam
        c.save();
        for (let m = 0; m < 7; m++) {
          const frac = ((m * 0.141 + t * 0.055 + seedPhase * 0.1) % 0.78) + 0.12;
          const lateral = Math.sin(t * 0.8 + m * 2.9 + seedPhase) * 0.44;
          const halfWAt = originHalfW + (targetHalfW - originHalfW) * frac;
          const mx = origX + dx * frac + perpX * halfWAt * lateral;
          const my = origY + dy * frac + perpY * halfWAt * lateral;
          const moteA = Math.sin(((frac - 0.12) / 0.78) * Math.PI) * (0.18 + 0.16 * Math.sin(t * 5.2 + m * 2.3));
          c.fillStyle = rgbaStr(coreRgb, moteA);
          c.fillRect(mx - 1, my - 1, 2, 2);
        }
        c.restore();
      }

      // 2. Menacing Predatory Thermal / Optical Target Aperture at (tx, ty)
      c.save();
      c.translate(tx, ty);
      c.rotate(angle);

      // Subtle dark shadow aura around the beam rim so light feels like slicing through darkness (not a floating bubble!)
      const darkRimR = Math.max(rx, ry) * 1.42;
      const darkAura = c.createRadialGradient(0, 0, Math.min(rx, ry) * 0.82, 0, 0, darkRimR);
      darkAura.addColorStop(0, "rgba(0, 0, 0, 0)");
      darkAura.addColorStop(0.45, rgbaStr(rgb, 0.14 + 0.08 * lock));
      darkAura.addColorStop(0.78, "rgba(0, 0, 0, 0.34)");
      darkAura.addColorStop(1, "rgba(0, 0, 0, 0)");
      c.fillStyle = darkAura;
      c.beginPath();
      c.arc(0, 0, darkRimR, 0, Math.PI * 2);
      c.fill();

      // Clipped interior: dark-hollow thermal wash + crisp CRT/bio-scanner scanlines + internal sweep bar
      c.save();
      tracePredatoryAperture(c, rx, ry, sharpness);
      c.clip();

      const poolGrad = c.createRadialGradient(0, 0, Math.min(rx, ry) * 0.15, 0, 0, Math.max(rx, ry) * 1.04);
      poolGrad.addColorStop(0, rgbaStr(coreRgb, 0.03));
      poolGrad.addColorStop(0.68, rgbaStr(rgb, 0.12 + 0.06 * lock));
      poolGrad.addColorStop(0.95, rgbaStr(rgb, 0.34 + 0.16 * lock));
      poolGrad.addColorStop(1, rgbaStr(coreRgb, 0.16));
      c.fillStyle = poolGrad;
      c.fillRect(-rx - 4, -ry - 4, (rx + 4) * 2, (ry + 4) * 2);

      // Fine horizontal tactical CRT scanlines inside the beam pool
      c.strokeStyle = rgbaStr(rgb, 0.11 + 0.08 * lock);
      c.lineWidth = 1;
      for (let sy = -ry + 3; sy < ry; sy += 6) {
        c.beginPath();
        c.moveTo(-rx, sy);
        c.lineTo(rx, sy);
        c.stroke();
      }

      // Razor-thin internal thermal scan sweep across the illuminated card/object while dwelling!
      if (lock > 0.22) {
        const sweepPos = ((t * 1.15 + seedPhase) % 1) * 2 - 1; // -1..1
        const ly = sweepPos * ry;
        const barH = Math.max(12, ry * 0.34);
        const lg = c.createLinearGradient(0, ly - barH, 0, ly + 4);
        lg.addColorStop(0, rgbaStr(rgb, 0));
        lg.addColorStop(0.75, rgbaStr(rgb, 0.28 * lock));
        lg.addColorStop(0.96, rgbaStr(coreRgb, 0.65 * lock));
        lg.addColorStop(1, rgbaStr(rgb, 0));
        c.fillStyle = lg;
        c.fillRect(-rx, ly - barH, rx * 2, barH + 4);
      }
      c.restore();

      // Razor chromatic-aberration double rim (menacing predator optics edge!)
      tracePredatoryAperture(c, rx, ry, sharpness);
      c.strokeStyle = rgbaStr(rgb, 0.72 + 0.26 * lock);
      c.lineWidth = 1.9 + 1.1 * lock;
      c.shadowColor = rgbaStr(rgb, 0.85);
      c.shadowBlur = 10 + 8 * lock;
      c.stroke();

      c.shadowBlur = 0;
      c.strokeStyle = rgbaStr(coreRgb, 0.38 + 0.32 * lock);
      c.lineWidth = 0.9;
      c.stroke();

      // Sharp military-horror corner lock-on brackets & cold hairlines (zero bouncy bubbles!)
      if (lock > 0.22 && !isOffProjector) {
        const tickAlpha = Math.min(1, (lock - 0.22) / 0.35);
        // Tightening snap-in as lock approaches 1.0
        const snapPad = 14 - 8 * tickAlpha;
        const bx0 = -rx - snapPad, by0 = -ry - snapPad;
        const bw = (rx + snapPad) * 2, bh = (ry + snapPad) * 2;
        const cl = Math.max(11, Math.min(bw, bh) * 0.20);
        c.strokeStyle = rgbaStr(coreRgb, 0.88 * tickAlpha);
        c.lineWidth = 2.0;
        c.lineCap = "square";
        const drawBracket = (x0, y0, sx, sy) => {
          c.beginPath();
          c.moveTo(x0, y0 + sy * cl);
          c.lineTo(x0, y0);
          c.lineTo(x0 + sx * cl, y0);
          c.stroke();
        };
        drawBracket(bx0, by0, 1, 1);
        drawBracket(bx0 + bw, by0, -1, 1);
        drawBracket(bx0 + bw, by0 + bh, -1, -1);
        drawBracket(bx0, by0 + bh, 1, -1);

        // Cold hairline crosshair ticks along the 4 edges (never covering card center text!)
        c.strokeStyle = rgbaStr(rgb, 0.65 * tickAlpha);
        c.lineWidth = 1.2;
        const tickLen = Math.max(6, Math.min(rx, ry) * 0.14);
        c.beginPath();
        c.moveTo(-rx - snapPad - tickLen, 0); c.lineTo(-rx - snapPad + 2, 0);
        c.moveTo(rx + snapPad - 2, 0); c.lineTo(rx + snapPad + tickLen, 0);
        c.moveTo(0, -ry - snapPad - tickLen); c.lineTo(0, -ry - snapPad + 2);
        c.moveTo(0, ry + snapPad - 2); c.lineTo(0, ry + snapPad + tickLen);
        c.stroke();
      }
      c.restore();

      // 3. Stark telemetry finding tag ONLY when dwelling on a verified finding with an explicit label!
      //    Choose above vs below (or beside) so the badge NEVER gets clipped by the Xeno Hive HUD!
      if (findingTheme?.label && lock > 0.30) {
        const badgeAlpha = Math.min(1, (lock - 0.30) / 0.30) * alpha;
        let badgeX = tx;
        const aboveY = ty - ry - 20;
        const belowY = ty + ry + 20;
        let badgeY = ty > height * 0.5 ? aboveY : belowY;
        if (isOffProjector) {
          badgeX = tx + (tx < width * 0.5 ? rx * 0.95 + 16 : -(rx * 0.95 + 16));
        }
        if (Array.isArray(hudPixelCorners) && hudPixelCorners.length === 4) {
          const hMinX = Math.min(...hudPixelCorners.map(p => p[0])) - 18;
          const hMaxX = Math.max(...hudPixelCorners.map(p => p[0])) + 18;
          const hMinY = Math.min(...hudPixelCorners.map(p => p[1])) - 18;
          const hMaxY = Math.max(...hudPixelCorners.map(p => p[1])) + 18;
          const hitsHud = (bx, by) => bx >= hMinX && bx <= hMaxX && by >= hMinY && by <= hMaxY;
          if (hitsHud(badgeX, badgeY)) {
            const altY = badgeY === aboveY ? belowY : aboveY;
            if (altY >= 24 && altY <= height - 24 && !hitsHud(badgeX, altY)) {
              badgeY = altY;
            } else {
              // Place cleanly beside the finding box away from the HUD
              badgeX = tx < (hMinX + hMaxX) * 0.5 ? (tx - rx - 76) : (tx + rx + 76);
              badgeY = Math.max(24, Math.min(height - 24, ty));
            }
          }
        }
        drawOffBoardFindingBadge(c, badgeX, badgeY, findingTheme, badgeAlpha, width, height, now);
      }
    } finally {
      c.restore();
    }
  }

  // Off-board dynamic roving searchlight layer ONLY (main board uses the classic crimson scan sweep,
  // and this layer strictly masks out BOTH the game board AND the Xeno Hive HUD / Trigger Pad!).
  function drawOffBoardScanFocusLayer(c, width, height, {
    now,
    alpha,
    hudPixelCorners,
    boardPoly,
    scanFocus,
    output,
    dashMetrics,
    remapPoint,
  }) {
    if (alpha <= 0.005) return;
    const spots = Array.isArray(scanFocus?.tableSpots) ? scanFocus.tableSpots : [];
    const t = now * 0.001;

    // Build real off-board waypoints from detected findings + organic tabletop patrol points
    const resolveSpotCoords = (spot) => {
      let tx = null, ty = null, tw = null, th = null;
      if (output) {
        if (Number.isFinite(spot.px) && Number.isFinite(spot.py)) {
          tx = spot.px * width;
          ty = spot.py * height;
          tw = (spot.pw || 0.14) * width;
          th = (spot.ph || 0.16) * height;
        } else if (typeof remapPoint === "function" && Number.isFinite(spot.bx) && Number.isFinite(spot.by)) {
          const mp = remapPoint(spot.bx, spot.by);
          if (mp && Number.isFinite(mp.x) && Number.isFinite(mp.y)) {
            tx = mp.x * width;
            ty = mp.y * height;
            tw = (spot.bw || 0.16) * width * 0.7;
            th = (spot.bh || 0.18) * height * 0.7;
          }
        }
      } else if (dashMetrics && Number.isFinite(spot.bx) && Number.isFinite(spot.by)) {
        tx = dashMetrics.boardX + spot.bx * dashMetrics.boardW;
        ty = dashMetrics.boardY + spot.by * dashMetrics.boardH;
        tw = (spot.bw || 0.18) * dashMetrics.boardW;
        th = (spot.bh || 0.20) * dashMetrics.boardH;
      } else if (Number.isFinite(spot.px) && Number.isFinite(spot.py)) {
        tx = spot.px * width;
        ty = spot.py * height;
        tw = (spot.pw || 0.14) * width;
        th = (spot.ph || 0.16) * height;
      }
      if (!Number.isFinite(tx) || !Number.isFinite(ty)) return null;
      const isOff = Boolean(spot.offProjector || tx < 24 || tx > width - 24 || ty < 24 || ty > height - 24);
      let drawX = tx;
      let drawY = ty;
      if (isOff) {
        // Clamp off-projector target cleanly onto the visible rim facing the player
        const cx = width * 0.5, cy = height * 0.5;
        const dx = tx - cx, dy = ty - cy;
        const insetX = Math.max(46, Math.min(72, width * 0.055));
        const insetY = Math.max(44, Math.min(68, height * 0.068));
        const halfW = Math.max(10, cx - insetX);
        const halfH = Math.max(10, cy - insetY);
        const s = Math.min(
          Math.abs(dx) > 1e-5 ? halfW / Math.abs(dx) : Infinity,
          Math.abs(dy) > 1e-5 ? halfH / Math.abs(dy) : Infinity,
        );
        drawX = cx + dx * s;
        drawY = cy + dy * s;
      }
      const theme = getFindingTheme(spot.category, spot.label);
      return {
        x: drawX,
        y: drawY,
        rx: isOff ? Math.max(30, Math.min(48, Math.min(width, height) * 0.05)) : Math.max(44, Math.min(125, (tw || 120) * 0.48)),
        ry: isOff ? Math.max(26, Math.min(42, Math.min(width, height) * 0.044)) : Math.max(40, Math.min(115, (th || 120) * 0.48)),
        isFinding: true,
        isOffProjector: isOff,
        theme,
        dwellSec: 2.9,
      };
    };

    const pointInPoly = (px, py, poly) => {
      if (!Array.isArray(poly) || poly.length < 3) return false;
      let inside = false;
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const [xi, yi] = poly[i], [xj, yj] = poly[j];
        if (((yi > py) !== (yj > py)) && (px < ((xj - xi) * (py - yi)) / (yj - yi) + xi)) inside = !inside;
      }
      return inside;
    };

    const scanSeed = Number.isFinite(Number(scanFocus?.scanSeed))
      ? Number(scanFocus.scanSeed)
      : Math.trunc((Number(scanFocus?.updatedAt) || 1) % 1000003);
    const rand = makeScanPrng(scanSeed);
    const seedPhase = rand() * Math.PI * 2;
    const roamColorOffset = rand() * 4;
    const reverseOrder = rand() > 0.5;
    const snapHuntStyle = rand() > 0.48; // varies between taut predatory snap-dart vs slow prowling stalk!

    const waypoints = [];
    for (const spot of spots) {
      const wp = resolveSpotCoords(spot);
      if (wp) waypoints.push(wp);
    }
    // Vary waypoint visiting order per scanSeed so repeated scans never play the exact same sequence!
    if (waypoints.length > 1) {
      const shift = Math.floor(rand() * waypoints.length);
      if (shift > 0) waypoints.push(...waypoints.splice(0, shift));
      if (reverseOrder) waypoints.reverse();
    }

    // Broad set of perimeter margin anchors shuffled uniquely per scanSeed!
    const roamCandidates = [
      [0.09, 0.20],
      [0.10, 0.52],
      [0.11, 0.80],
      [0.36, 0.06],
      [0.62, 0.07],
      [0.40, 0.93],
      [0.64, 0.92],
      [0.90, 0.18],
      [0.91, 0.50],
      [0.89, 0.82],
    ];
    for (let i = roamCandidates.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [roamCandidates[i], roamCandidates[j]] = [roamCandidates[j], roamCandidates[i]];
    }
    const validRoam = [];
    for (const [ux, uy] of roamCandidates) {
      const rxp = ux * width;
      const ryp = uy * height;
      if (pointInPoly(rxp, ryp, boardPoly)) continue;
      if (pointInPoly(rxp, ryp, hudPixelCorners)) continue;
      if (waypoints.some(w => Math.hypot(w.x - rxp, w.y - ryp) < Math.min(width, height) * 0.14)) continue;
      validRoam.push({
        x: rxp,
        y: ryp,
        rx: Math.max(38, Math.min(78, Math.min(width, height) * (0.065 + rand() * 0.03))),
        ry: Math.max(24, Math.min(54, Math.min(width, height) * (0.042 + rand() * 0.025))),
        isFinding: false,
        isOffProjector: false,
        theme: null,
        dwellSec: snapHuntStyle ? (0.35 + rand() * 0.35) : (0.65 + rand() * 0.45),
      });
    }

    // Build a unique hunt path per scan (sometimes sweeping 2 roam points before snapping to a finding!)
    const path = [];
    if (waypoints.length) {
      let roamPtr = 0;
      const leadWithRoam = rand() > 0.45;
      if (leadWithRoam && validRoam.length) {
        path.push(validRoam[roamPtr++ % validRoam.length]);
      }
      for (let i = 0; i < waypoints.length; i++) {
        path.push(waypoints[i]);
        if (validRoam.length) {
          path.push(validRoam[roamPtr++ % validRoam.length]);
          if (snapHuntStyle && validRoam.length > 2 && i === 0) {
            path.push(validRoam[roamPtr++ % validRoam.length]);
          }
        }
      }
    } else {
      for (const r of validRoam.slice(0, 5)) path.push(r);
    }
    if (!path.length) return;

    // Variable glide cadence & per-scan start offset so the show never starts at the same spot!
    const glideSec = snapHuntStyle ? 1.10 : 1.55;
    const segDurs = path.map(wp => glideSec + wp.dwellSec);
    const totalCycle = segDurs.reduce((s, d) => s + d, 0);
    const timeOffset = rand() * totalCycle;
    let cycleT = (((t + timeOffset) % totalCycle) + totalCycle) % totalCycle;
    let curIdx = 0;
    for (let i = 0; i < path.length; i++) {
      if (cycleT < segDurs[i]) { curIdx = i; break; }
      cycleT -= segDurs[i];
    }
    const prevIdx = (curIdx - 1 + path.length) % path.length;
    const fromWp = path[prevIdx];
    const toWp = path[curIdx];

    const roamRgb = samplePredatoryRoamRgb(t, roamColorOffset);
    const defaultCore = [245, 168, 152];
    const fromRgb = fromWp.theme ? fromWp.theme.rgb : roamRgb;
    const toRgb = toWp.theme ? toWp.theme.rgb : roamRgb;
    const fromCore = fromWp.theme ? fromWp.theme.coreRgb : defaultCore;
    const toCore = toWp.theme ? toWp.theme.coreRgb : defaultCore;

    let curX = toWp.x;
    let curY = toWp.y;
    let curRx = toWp.rx;
    let curRy = toWp.ry;
    let curAngle = 0;
    let lockAmount = 0;
    let curRgb = toRgb;
    let curCoreRgb = toCore;
    let sharpness = 0.25;

    if (cycleT < glideSec && path.length > 1) {
      const f = cycleT / glideSec;
      // Predatory stalking snap-ease: swift hunt acceleration, razor halt onto target
      const ease = snapHuntStyle
        ? (f < 0.5 ? 4 * f * f * f : 1 - Math.pow(-2 * f + 2, 3) / 2)
        : (f * f * (3 - 2 * f));
      const mx = (fromWp.x + toWp.x) * 0.5;
      const my = (fromWp.y + toWp.y) * 0.5;
      const ddx = toWp.x - fromWp.x;
      const ddy = toWp.y - fromWp.y;
      const arcFlip = reverseOrder ? -1 : 1;
      const arcMag = snapHuntStyle ? 0.08 : 0.16;
      const arcSign = (curIdx % 2 === 0 ? 1 : -1) * arcFlip * arcMag;
      const ctrlX = mx - ddy * arcSign;
      const ctrlY = my + ddx * arcSign;
      const inv = 1 - ease;
      curX = inv * inv * fromWp.x + 2 * inv * ease * ctrlX + ease * ease * toWp.x;
      curY = inv * inv * fromWp.y + 2 * inv * ease * ctrlY + ease * ease * toWp.y;

      const tanX = 2 * inv * (ctrlX - fromWp.x) + 2 * ease * (toWp.x - ctrlX);
      const tanY = 2 * inv * (ctrlY - fromWp.y) + 2 * ease * (toWp.y - ctrlY);
      const travelAngle = Math.hypot(tanX, tanY) > 1e-3 ? Math.atan2(tanY, tanX) : 0;

      // Elongate into a taut razor searchlight slit mid-sweep (never a bouncy bubble!)
      const midFlight = Math.sin(ease * Math.PI);
      const baseRx = fromWp.rx + (toWp.rx - fromWp.rx) * ease;
      const baseRy = fromWp.ry + (toWp.ry - fromWp.ry) * ease;
      curRx = baseRx * (1 + 0.42 * midFlight);
      curRy = baseRy * (1 - 0.30 * midFlight);
      curAngle = travelAngle * midFlight;
      curRgb = lerpRgb(fromRgb, toRgb, ease);
      curCoreRgb = lerpRgb(fromCore, toCore, ease);
      lockAmount = toWp.isFinding ? Math.max(0, (f - 0.72) / 0.28) * 0.65 : 0;
      sharpness = 0.15 + lockAmount * 0.75;
    } else {
      const dwellF = (cycleT - glideSec) / Math.max(0.1, toWp.dwellSec);
      const fadeIn = Math.min(1, dwellF / 0.14);
      const fadeOut = Math.min(1, (1 - dwellF) / 0.14);
      const env = Math.min(fadeIn, fadeOut);
      lockAmount = toWp.isFinding ? Math.max(0.28, env) : 0.16 * env;

      // Cold micro-tracking jitter on findings vs deliberate horizontal prowling sweep on patrol
      const driftR = toWp.isFinding ? 2.5 : 12;
      curX = toWp.x + Math.cos(t * 2.2 + seedPhase) * driftR;
      curY = toWp.y + Math.sin(t * 1.4 - seedPhase) * driftR * 0.55;
      curRx = toWp.rx * (toWp.isFinding ? (1.03 - 0.04 * lockAmount) : (1.12 + 0.08 * Math.sin(t * 1.8)));
      curRy = toWp.ry * (toWp.isFinding ? (1.03 - 0.04 * lockAmount) : (0.86 - 0.06 * Math.sin(t * 1.8)));
      curAngle = toWp.isFinding ? 0 : Math.sin(t * 0.75 + seedPhase) * 0.28;
      curRgb = toWp.theme ? lerpRgb(roamRgb, toWp.theme.rgb, 0.45 + 0.55 * lockAmount) : roamRgb;
      curCoreRgb = toWp.theme ? toWp.theme.coreRgb : defaultCore;
      sharpness = toWp.isFinding ? (0.45 + 0.55 * lockAmount) : 0.18;
    }

    const [origX, origY] = findBoardPerimeterAnchor(boardPoly, curX, curY, width * 0.5, height * 0.5);

    c.save();
    try {
      // Strict exclusion mask: keep both the Xeno Hive HUD (+10px) AND the main game board clear
      // so the off-board searchlight cone NEVER bleeds onto the board or Trigger Pad!
      c.beginPath();
      c.rect(0, 0, width, height);
      if (Array.isArray(hudPixelCorners) && hudPixelCorners.length === 4) {
        const hcx = hudPixelCorners.reduce((s, p) => s + p[0], 0) / 4;
        const hcy = hudPixelCorners.reduce((s, p) => s + p[1], 0) / 4;
        const padPx = 10;
        const expandedHud = hudPixelCorners.map(([x, y]) => {
          const dx = x - hcx;
          const dy = y - hcy;
          const d = Math.max(1, Math.hypot(dx, dy));
          return [x + (dx / d) * padPx, y + (dy / d) * padPx];
        });
        c.moveTo(expandedHud[0][0], expandedHud[0][1]);
        for (let i = 1; i < 4; i++) c.lineTo(expandedHud[i][0], expandedHud[i][1]);
        c.closePath();
      }
      if (Array.isArray(boardPoly) && boardPoly.length === 4) {
        c.moveTo(boardPoly[0][0], boardPoly[0][1]);
        for (let i = 1; i < 4; i++) c.lineTo(boardPoly[i][0], boardPoly[i][1]);
        c.closePath();
      }
      c.clip("evenodd");

      drawOffBoardSearchlightCone(c, width, height, {
        origX,
        origY,
        tx: curX,
        ty: curY,
        rx: curRx,
        ry: curRy,
        angle: curAngle,
        sharpness,
        rgb: curRgb,
        coreRgb: curCoreRgb,
        lockAmount,
        seedPhase,
        isOffProjector: Boolean(toWp.isOffProjector && cycleT >= glideSec * 0.72),
        findingTheme: toWp.isFinding ? toWp.theme : null,
        hudPixelCorners,
        now,
        alpha,
      });
    } finally {
      c.restore();
    }
  }

  function ensureSpotlightMask(width, height) {
    if (!spotlightMaskCanvas) {
      spotlightMaskCanvas = document.createElement("canvas");
      spotlightMaskCtx = spotlightMaskCanvas.getContext("2d");
    }
    if (spotlightMaskCanvas.width !== width) spotlightMaskCanvas.width = width;
    if (spotlightMaskCanvas.height !== height) spotlightMaskCanvas.height = height;
    return spotlightMaskCtx;
  }

  // Menacing classic on-board crimson laser sweep with per-scan choreography variety
  // ("sweep_lr", "sweep_rl", "sweep_tb", "dual_pincer") + live AI Scout room lock-on flares!
  function drawFullBoardScanningSweep(c, width, height, now, alpha = 1, {
    includeDarkVeil = true,
    scanFocus = null,
    findRoomByName = null,
  } = {}) {
    const t = now * 0.001;
    const choreography = scanFocus?.choreography || "sweep_lr";
    const seedPhase = ((Number(scanFocus?.scanSeed) || 0) % 997) * 0.013;
    const flick = samplePredatoryFlicker(t, seedPhase);

    c.save();
    c.globalAlpha = Math.max(0, Math.min(1, alpha * flick));
    try {
      if (includeDarkVeil) {
        // Dark oppressive ship-power-dip veil so crimson laser & scouted rooms pop ominously
        c.fillStyle = "rgba(0, 0, 0, 0.42)";
        c.fillRect(0, 0, width, height);
      }

      const drawVerticalBeam = (beamX, dirSign) => {
        const trailW = Math.max(90, width * 0.20);
        const startX = beamX - dirSign * trailW;
        const endX = beamX + dirSign * trailW * 0.16;
        const grad = c.createLinearGradient(startX, 0, endX, 0);
        grad.addColorStop(0, "rgba(210, 12, 34, 0)");
        grad.addColorStop(0.55, "rgba(215, 16, 40, 0.18)");
        grad.addColorStop(0.86, "rgba(235, 22, 48, 0.54)");
        grad.addColorStop(0.95, "rgba(255, 170, 180, 0.82)");
        grad.addColorStop(1, "rgba(235, 22, 48, 0)");
        c.fillStyle = grad;
        c.fillRect(Math.min(startX, endX), 0, Math.abs(endX - startX), height);

        c.strokeStyle = "#e81938";
        c.lineWidth = Math.max(4, width * 0.0044);
        c.shadowColor = "#d90f30";
        c.shadowBlur = 22;
        c.beginPath();
        c.moveTo(beamX, 0);
        c.lineTo(beamX, height);
        c.stroke();

        c.strokeStyle = "#ffdce2";
        c.lineWidth = Math.max(1.4, width * 0.0014);
        c.shadowBlur = 6;
        c.beginPath();
        c.moveTo(beamX, 0);
        c.lineTo(beamX, height);
        c.stroke();
        c.shadowBlur = 0;

        const tickStep = Math.max(36, Math.round(height / 16));
        c.strokeStyle = "rgba(235, 65, 90, 0.42)";
        c.lineWidth = 1.4;
        for (let y = tickStep * 0.5; y < height; y += tickStep) {
          const len = 10 + 13 * (0.5 + 0.5 * Math.sin(t * 7 + y * 0.08));
          c.beginPath();
          c.moveTo(beamX - dirSign * len, y);
          c.lineTo(beamX - dirSign * 2, y);
          c.stroke();
        }
      };

      const drawHorizontalBeam = (beamY, dirSign) => {
        const trailH = Math.max(70, height * 0.22);
        const startY = beamY - dirSign * trailH;
        const endY = beamY + dirSign * trailH * 0.16;
        const grad = c.createLinearGradient(0, startY, 0, endY);
        grad.addColorStop(0, "rgba(210, 12, 34, 0)");
        grad.addColorStop(0.55, "rgba(215, 16, 40, 0.18)");
        grad.addColorStop(0.86, "rgba(235, 22, 48, 0.54)");
        grad.addColorStop(0.95, "rgba(255, 170, 180, 0.82)");
        grad.addColorStop(1, "rgba(235, 22, 48, 0)");
        c.fillStyle = grad;
        c.fillRect(0, Math.min(startY, endY), width, Math.abs(endY - startY));

        c.strokeStyle = "#e81938";
        c.lineWidth = Math.max(4, height * 0.0055);
        c.shadowColor = "#d90f30";
        c.shadowBlur = 22;
        c.beginPath();
        c.moveTo(0, beamY);
        c.lineTo(width, beamY);
        c.stroke();

        c.strokeStyle = "#ffdce2";
        c.lineWidth = Math.max(1.4, height * 0.0018);
        c.shadowBlur = 6;
        c.beginPath();
        c.moveTo(0, beamY);
        c.lineTo(width, beamY);
        c.stroke();
        c.shadowBlur = 0;
      };

      // Compute primary sweep front(s) & proximity function for live scouted room lock-ons
      let proximityToBeam = () => 0;
      if (choreography === "sweep_rl") {
        const progress = 1.14 - ((t * 0.40) % 1.28);
        const bx = progress * width;
        drawVerticalBeam(bx, -1);
        proximityToBeam = (cx) => Math.max(0, 1 - Math.abs(cx - bx) / (width * 0.22));
      } else if (choreography === "sweep_tb") {
        const progress = ((t * 0.44) % 1.28) - 0.14;
        const by = progress * height;
        drawHorizontalBeam(by, 1);
        proximityToBeam = (_cx, cy) => Math.max(0, 1 - Math.abs(cy - by) / (height * 0.24));
      } else if (choreography === "dual_pincer") {
        // Two menacing crimson beams sweeping inward from opposite bulkheads!
        const p = ((t * 0.34) % 1.15);
        const bxL = (p * 0.56 - 0.04) * width;
        const bxR = (1.04 - p * 0.56) * width;
        drawVerticalBeam(bxL, 1);
        drawVerticalBeam(bxR, -1);
        proximityToBeam = (cx) => Math.max(
          0,
          1 - Math.min(Math.abs(cx - bxL), Math.abs(cx - bxR)) / (width * 0.20),
        );
      } else {
        const progress = ((t * 0.42) % 1.28) - 0.14;
        const bx = progress * width;
        drawVerticalBeam(bx, 1);
        proximityToBeam = (cx) => Math.max(0, 1 - Math.abs(cx - bx) / (width * 0.22));
      }

      // Live AI Scout / Telemetry room lock-on flares on the board (makes every scan visibly react
      // to real rooms — Larvae, Intruders, Combat Contact, Movement — differently each turn!)
      const focusRooms = Array.isArray(scanFocus?.rooms) ? scanFocus.rooms : [];
      if (focusRooms.length && typeof findRoomByName === "function") {
        for (let idx = 0; idx < focusRooms.length; idx++) {
          const item = focusRooms[idx];
          const roomObj = findRoomByName(item.room);
          if (!roomObj) continue;
          const ctr = roomCentroid(roomObj, width, height);
          if (!ctr) continue;
          const prox = proximityToBeam(ctr[0], ctr[1]);
          // Subtle lingering predatory pulse on the highest-priority scouted rooms, flaring hot as the laser crosses!
          const basePulse = (idx < 2 ? 0.28 : 0.14) * (0.55 + 0.45 * Math.sin(t * 3.8 + idx * 1.9 + seedPhase));
          const flare = Math.min(1, basePulse + prox * 0.85);
          if (flare <= 0.08) continue;

          const isLarvaCue = typeof item.cue === "string" && item.cue.includes("LARVA");
          const strokeCol = isLarvaCue ? `rgba(214, 34, 114, ${0.88 * flare})` : `rgba(235, 28, 52, ${0.86 * flare})`;
          const fillCol = isLarvaCue ? `rgba(170, 18, 86, ${0.22 * flare})` : `rgba(195, 16, 36, ${0.20 * flare})`;

          if (traceRoomPoly(c, roomObj, width, height)) {
            c.fillStyle = fillCol;
            c.fill();
            c.strokeStyle = strokeCol;
            c.lineWidth = Math.max(2.2, width * 0.0028);
            c.shadowColor = strokeCol;
            c.shadowBlur = 12 * flare;
            c.stroke();
            c.shadowBlur = 0;
          }

          // Sharp tactical corner lock brackets over the scouted room center
          const r = Math.max(16, Math.min(34, width * 0.022)) * (1.15 - 0.22 * flare);
          const cl = r * 0.52;
          c.strokeStyle = `rgba(255, 200, 208, ${0.85 * flare})`;
          c.lineWidth = 1.8;
          for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
            const x0 = ctr[0] + sx * r;
            const y0 = ctr[1] + sy * r;
            c.beginPath();
            c.moveTo(x0, y0 - sy * cl);
            c.lineTo(x0, y0);
            c.lineTo(x0 - sx * cl, y0);
            c.stroke();
          }
        }
      }
    } finally {
      c.restore();
    }
  }

  function drawBoardHighlights(c, board, { width, height, now = performance.now() } = {}) {
    const dt = lastBoardFrameNow > 0 ? Math.min(80, Math.max(4, now - lastBoardFrameNow)) : 16;
    lastBoardFrameNow = now;

    const active = Boolean(
      snapshot?.enabled
      && snapshot?.config?.boardHighlights?.enabled
      && snapshot.match
      && board
      && snapshot.match.boardId === board.id,
    );
    const match = active ? snapshot.match : null;
    const wantScan = Boolean(match && (match.phase === "scanning" || match.phase === "thinking"));
    const liveHighlights = match?.activePlay?.highlights;
    const hasLiveHighlights = Boolean(
      !wantScan && liveHighlights && (liveHighlights.rooms?.length || liveHighlights.corridors?.length),
    );

    // Smooth ease-in / ease-out blend between normal board animations and Xeno Scan/Spotlight modes!
    scanSweepAlpha = wantScan
      ? Math.min(1, scanSweepAlpha + dt / 420)
      : Math.max(0, scanSweepAlpha - dt / 450);

    if (hasLiveHighlights) {
      lastSpotlightHighlights = liveHighlights;
      spotlightAlpha = Math.min(1, spotlightAlpha + dt / 520);
    } else {
      spotlightAlpha = Math.max(0, spotlightAlpha - dt / 680);
      if (spotlightAlpha <= 0.004) lastSpotlightHighlights = null;
    }

    if (wantScan && match?.scanFocus) {
      lastScanFocus = match.scanFocus;
    } else if (scanSweepAlpha <= 0.004) {
      lastScanFocus = null;
    }

    const rooms = board?.rooms ?? [];
    const aspectRatio = height > 0 ? width / height : 1.5;
    const activeBoardId = snapshot?.match?.boardId || board?.id || board?.boardId || null;
    const makeVirtualCircleRoom = node => {
      const [cx, cy] = node.center;
      const rx = node.radius;
      const ry = node.radius * aspectRatio;
      const polygon = [];
      for (let i = 0; i < 20; i++) {
        const a = (i / 20) * Math.PI * 2;
        polygon.push([cx + Math.cos(a) * rx, cy + Math.sin(a) * ry]);
      }
      return { id: node.id, name: node.id, polygon, isVirtualSurfaceNode: true };
    };
    const findRoomByName = (name, preferredId = null) => {
      const found = (preferredId && rooms.find(r => r.id === preferredId))
        || rooms.find(r => r.name === name);
      if (found) return found;
      const vNode = getVirtualSurfaceNode(activeBoardId, name);
      return vNode ? makeVirtualCircleRoom(vNode) : null;
    };

    if (scanSweepAlpha > 0.005) {
      const scanEase = scanSweepAlpha * scanSweepAlpha * (3 - 2 * scanSweepAlpha);
      // Menacing on-board crimson scanning sweep + live AI Scout room lock-on flares
      drawFullBoardScanningSweep(c, width, height, now, scanEase, {
        scanFocus: lastScanFocus,
        findRoomByName,
      });
    }

    const highlights = hasLiveHighlights ? liveHighlights : lastSpotlightHighlights;
    if (!board || !highlights || spotlightAlpha <= 0.004) return;

    const spotEase = spotlightAlpha * spotlightAlpha * (3 - 2 * spotlightAlpha);

    const t = now * 0.001;
    const pulse = 0.5 + 0.5 * Math.sin(t * 5.2);

    c.save();
    c.globalAlpha = spotEase;
    try {
      // 2. SPOTLIGHT DIMMING VEIL:
      // Dim ALL other running animations AND the outside background across the entire board (~84% dark),
      // punching crisp luminous cutouts ONLY over the highlighted Xeno rooms and movement corridors so
      // the target location becomes the single unmistakably brightest spotlight on the table!
      const mctx = ensureSpotlightMask(width, height);
      if (mctx) {
        mctx.save();
        mctx.globalCompositeOperation = "source-over";
        mctx.clearRect(0, 0, width, height);
        mctx.fillStyle = "rgba(0, 0, 0, 0.84)";
        mctx.fillRect(0, 0, width, height);

        mctx.globalCompositeOperation = "destination-out";
        // Cut out highlighted rooms with a soft feathered halo
        for (const item of highlights.rooms ?? []) {
          const room = findRoomByName(item.room);
          if (!room) continue;
          if (traceRoomPoly(mctx, room, width, height)) {
            mctx.fillStyle = "#ffffff";
            mctx.shadowColor = "#ffffff";
            mctx.shadowBlur = Math.max(18, width * 0.018);
            mctx.fill();
            mctx.lineWidth = Math.max(12, width * 0.012);
            mctx.strokeStyle = "#ffffff";
            mctx.stroke();
            mctx.shadowBlur = 0;
          }
          const ctr = roomCentroid(room, width, height);
          if (ctr) {
            const haloR = Math.max(46, width * 0.055);
            const g = mctx.createRadialGradient(ctr[0], ctr[1], haloR * 0.35, ctr[0], ctr[1], haloR);
            g.addColorStop(0, "rgba(255, 255, 255, 1)");
            g.addColorStop(0.7, "rgba(255, 255, 255, 0.72)");
            g.addColorStop(1, "rgba(255, 255, 255, 0)");
            mctx.fillStyle = g;
            mctx.beginPath();
            mctx.arc(ctr[0], ctr[1], haloR, 0, Math.PI * 2);
            mctx.fill();
          }
        }
        // Cut out highlighted corridors and movement paths
        for (const corr of highlights.corridors ?? []) {
          const corrRoom = findRoomByName(corr.corridorName, corr.corridorRoomId);
          if (corrRoom && traceRoomPoly(mctx, corrRoom, width, height)) {
            mctx.fillStyle = "#ffffff";
            mctx.fill();
            mctx.lineWidth = Math.max(10, width * 0.01);
            mctx.strokeStyle = "#ffffff";
            mctx.stroke();
          }
          const pFrom = roomCentroid(findRoomByName(corr.from), width, height);
          const pTo = roomCentroid(findRoomByName(corr.to), width, height);
          if (pFrom && pTo) {
            mctx.strokeStyle = "rgba(255, 255, 255, 0.92)";
            mctx.lineWidth = Math.max(22, width * 0.024);
            mctx.lineCap = "round";
            mctx.beginPath();
            mctx.moveTo(pFrom[0], pFrom[1]);
            mctx.lineTo(pTo[0], pTo[1]);
            mctx.stroke();
          }
        }
        mctx.restore();
        c.drawImage(spotlightMaskCanvas, 0, 0);
      }

      // A) Draw Corridor movement paths first (under room badges)
      for (const corr of highlights.corridors ?? []) {
        const corrRoom = findRoomByName(corr.corridorName, corr.corridorRoomId);
        const fromRoom = findRoomByName(corr.from);
        const toRoom = findRoomByName(corr.to);
        const pFrom = roomCentroid(fromRoom, width, height);
        const pTo = roomCentroid(toRoom, width, height);

        if (corrRoom && traceRoomPoly(c, corrRoom, width, height)) {
          c.fillStyle = corr.breakDoor
            ? `rgba(255, 95, 35, ${0.42 + 0.24 * pulse})`
            : `rgba(255, 42, 74, ${0.34 + 0.24 * pulse})`;
          c.fill();
          c.strokeStyle = corr.breakDoor ? "#ffd040" : "#ff4468";
          c.lineWidth = Math.max(3.5, width * 0.004);
          c.stroke();
        }

        // Animated directional arrow & flowing chevrons along source -> destination
        if (pFrom && pTo) {
          const dx = pTo[0] - pFrom[0];
          const dy = pTo[1] - pFrom[1];
          const dist = Math.hypot(dx, dy);
          if (dist > 8) {
            const angle = Math.atan2(dy, dx);
            c.save();
            c.strokeStyle = `rgba(255, 95, 115, ${0.78 + 0.22 * pulse})`;
            c.lineWidth = Math.max(4, width * 0.005);
            c.shadowColor = "#ff2a4a";
            c.shadowBlur = 12;
            c.setLineDash([14, 10]);
            c.lineDashOffset = -t * 72;
            c.beginPath();
            c.moveTo(pFrom[0], pFrom[1]);
            c.lineTo(pTo[0], pTo[1]);
            c.stroke();
            c.setLineDash([]);
            c.shadowBlur = 0;

            // Flowing chevron arrows
            const chevronCount = Math.max(2, Math.min(5, Math.floor(dist / 65)));
            for (let i = 0; i < chevronCount; i++) {
              const frac = ((i / chevronCount) + ((t * 0.55) % 1)) % 1;
              if (frac < 0.14 || frac > 0.88) continue;
              const px = pFrom[0] + dx * frac;
              const py = pFrom[1] + dy * frac;
              const sz = Math.max(10, width * 0.012);
              c.save();
              c.translate(px, py);
              c.rotate(angle);
              c.strokeStyle = "#ffffff";
              c.lineWidth = Math.max(3, width * 0.0032);
              c.beginPath();
              c.moveTo(-sz * 0.65, -sz * 0.65);
              c.lineTo(sz * 0.45, 0);
              c.lineTo(-sz * 0.65, sz * 0.65);
              c.stroke();
              c.restore();
            }

            // Purely visual door-breach diamond pulse on corridor midpoint (never draw text onto the board!)
            if (corr.breakDoor) {
              const mx = (pFrom[0] + pTo[0]) / 2;
              const my = (pFrom[1] + pTo[1]) / 2;
              const r = Math.max(12, width * 0.015) * (0.9 + 0.22 * pulse);
              c.save();
              c.translate(mx, my);
              c.rotate(Math.PI / 4);
              c.fillStyle = `rgba(255, 85, 25, ${0.42 + 0.28 * pulse})`;
              c.strokeStyle = "#ffe04a";
              c.lineWidth = Math.max(2.5, width * 0.003);
              c.shadowColor = "#ff6a22";
              c.shadowBlur = 14;
              c.fillRect(-r, -r, r * 2, r * 2);
              c.strokeRect(-r, -r, r * 2, r * 2);
              c.restore();
            }
            c.restore();
          }
        }
      }

      // B) Draw High-Intensity Spotlight Room Highlights
      for (const item of highlights.rooms ?? []) {
        const room = findRoomByName(item.room);
        if (!room) continue;
        const center = roomCentroid(room, width, height);
        const role = item.role;

        let stroke = "#ff2d52";
        let fill = `rgba(255, 48, 82, ${0.34 + 0.22 * pulse})`;
        if (role === "source") {
          stroke = "#ffc233";
          fill = `rgba(255, 194, 51, ${0.26 + 0.18 * pulse})`;
        } else if (role === "pursuit") {
          stroke = "#ffb833";
          fill = `rgba(255, 180, 40, ${0.32 + 0.22 * pulse})`;
        } else if (role === "heal") {
          stroke = "#28f094";
          fill = `rgba(40, 240, 148, ${0.32 + 0.20 * pulse})`;
        } else if (role === "metamorphosis") {
          stroke = "#df4dff";
          fill = `rgba(223, 77, 255, ${0.34 + 0.22 * pulse})`;
        }

        if (traceRoomPoly(c, room, width, height)) {
          // Bright luminous white-tinted spotlight fill so the room glows cleanly on the physical board
          c.fillStyle = fill;
          c.fill();
          c.fillStyle = `rgba(255, 255, 255, ${0.14 + 0.12 * pulse})`;
          c.fill();

          // Outer intense neon glow stroke
          c.strokeStyle = stroke;
          c.lineWidth = Math.max(5, width * 0.0075);
          c.shadowColor = stroke;
          c.shadowBlur = 22 + 12 * pulse;
          c.stroke();
          c.shadowBlur = 0;

          // Inner razor-sharp white spotlight rim
          c.strokeStyle = `rgba(255, 255, 255, ${0.72 + 0.28 * pulse})`;
          c.lineWidth = Math.max(2, width * 0.0024);
          c.stroke();
        }

        if (center) {
          const [cx, cy] = center;
          const rBase = Math.max(24, width * 0.030);

          // Attack reticle + animated crimson claw slashes
          if (role === "attack") {
            const ringR = rBase * (0.85 + 0.42 * ((t * 1.1) % 1));
            c.strokeStyle = `rgba(255, 70, 95, ${1 - ((t * 1.1) % 1)})`;
            c.lineWidth = 3.5;
            c.beginPath();
            c.arc(cx, cy, ringR, 0, Math.PI * 2);
            c.stroke();

            // Rotating target reticle
            c.save();
            c.translate(cx, cy);
            c.rotate(t * 0.9);
            c.strokeStyle = "#ffffff";
            c.lineWidth = 3;
            for (let k = 0; k < 4; k++) {
              c.rotate(Math.PI / 2);
              c.beginPath();
              c.moveTo(rBase * 0.42, 0);
              c.lineTo(rBase * 0.98, 0);
              c.stroke();
            }
            c.restore();

            // Organic triple claw slash
            c.save();
            c.strokeStyle = `rgba(255, 240, 244, ${0.7 + 0.3 * pulse})`;
            c.lineWidth = 3.5;
            for (const offset of [-11, 0, 11]) {
              c.beginPath();
              c.moveTo(cx - rBase * 0.55 + offset, cy - rBase * 0.55 - offset * 0.35);
              c.lineTo(cx + rBase * 0.55 + offset, cy + rBase * 0.55 - offset * 0.35);
              c.stroke();
            }
            c.restore();
          } else if (role === "pursuit" || role === "destination") {
            const wave = (t * 0.85) % 1;
            c.strokeStyle = role === "pursuit"
              ? `rgba(255, 220, 90, ${1 - wave})`
              : `rgba(255, 90, 115, ${1 - wave})`;
            c.lineWidth = 3.5;
            c.beginPath();
            c.arc(cx, cy, rBase * (0.4 + 1.0 * wave), 0, Math.PI * 2);
            c.stroke();
          }
        }
      }
    } finally {
      c.restore();
    }
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 2. BEAMED RECTANGULAR XENO-PLAYER HUD (projector space [0..1, 0..1])
  // ───────────────────────────────────────────────────────────────────────────

  function ensureHudCanvas(output) {
    let parent;
    let width;
    let height;
    if (output) {
      parent = document.body;
      width = window.innerWidth;
      height = window.innerHeight;
    } else {
      parent = document.querySelector(".projection-area");
      if (!parent) return null;
      width = parent.clientWidth;
      height = parent.clientHeight;
    }
    if (!width || !height) return null;

    if (!hudCanvas || hudCanvas.parentElement !== parent) {
      hudCanvas?.remove();
      hudCanvas = document.createElement("canvas");
      hudCanvas.id = "xeno-ai-hud-canvas";
      hudCanvas.setAttribute("aria-hidden", "true");
      Object.assign(hudCanvas.style, {
        position: output ? "fixed" : "absolute",
        inset: "0",
        width: "100%",
        height: "100%",
        pointerEvents: "none",
        zIndex: output ? "35" : "18",
      });
      parent.append(hudCanvas);
    }
    if (hudCanvas.width !== width) hudCanvas.width = width;
    if (hudCanvas.height !== height) hudCanvas.height = height;
    return { canvas: hudCanvas, ctx: hudCanvas.getContext("2d"), width, height };
  }

  function hideHudCanvas() {
    if (hudCanvas) {
      const c = hudCanvas.getContext("2d");
      c?.clearRect(0, 0, hudCanvas.width, hudCanvas.height);
    }
  }

  function drawRedCubeIcon(c, cx, cy, size) {
    const r = Math.max(4, size * 0.5);
    const dx = r * 0.86;
    const dy = r * 0.48;
    c.save();
    // Top face (cool ice-cyan — strictly zero red light so projector bleed never false-triggers red-cube CV!)
    c.beginPath();
    c.moveTo(cx, cy - r);
    c.lineTo(cx + dx, cy - r + dy);
    c.lineTo(cx, cy - r + dy * 2);
    c.lineTo(cx - dx, cy - r + dy);
    c.closePath();
    c.fillStyle = "#7dd3fc";
    c.fill();
    // Left face (medium cyan)
    c.beginPath();
    c.moveTo(cx - dx, cy - r + dy);
    c.lineTo(cx, cy - r + dy * 2);
    c.lineTo(cx, cy + r);
    c.lineTo(cx - dx, cy + r - dy);
    c.closePath();
    c.fillStyle = "#38bdf8";
    c.fill();
    // Right face (deep slate-blue)
    c.beginPath();
    c.moveTo(cx + dx, cy - r + dy);
    c.lineTo(cx, cy - r + dy * 2);
    c.lineTo(cx, cy + r);
    c.lineTo(cx + dx, cy + r - dy);
    c.closePath();
    c.fillStyle = "#0369a1";
    c.fill();
    // Crisp white edge outline
    c.strokeStyle = "rgba(224, 242, 254, 0.9)";
    c.lineWidth = Math.max(0.8, size * 0.07);
    c.beginPath();
    c.moveTo(cx, cy - r);
    c.lineTo(cx + dx, cy - r + dy);
    c.lineTo(cx + dx, cy + r - dy);
    c.lineTo(cx, cy + r);
    c.lineTo(cx - dx, cy + r - dy);
    c.lineTo(cx - dx, cy - r + dy);
    c.closePath();
    c.stroke();
    c.restore();
  }

  function drawCubePadBox(c, padX, padY, padW, padH, { topLabel, subLabel, accentColor, showCubeIcon = true, pulse = 0, calibratingWell = false } = {}) {
    // CRITICAL FOR CAMERA VISION ON WHITE TABLES:
    // 1. Inner drop square is STRICTLY #000000 (zero projected light) with STATIC neutral white corner ticks
    //    that NEVER change color across phases -> removing the red cube always drops score back to ~0.00!
    // 2. All colored text labels & the 3D cube icon sit STRICTLY in the top/bottom strips OUTSIDE
    //    the exact `getXenoTriggerWellSubRect` interior (x+0.08w, y+0.23h, 0.84w x 0.59h)!
    // 3. During brief active auto-lock calibration (`calibratingWell`), we flash pure #00f0ff cyan
    //    strictly inside that exact well rectangle so the 4K camera locks onto its exact table pixels!
    c.fillStyle = "#000000";
    c.fillRect(padX, padY, padW, padH);

    const f1 = Math.max(6, Math.min(11, Math.round(padW * 0.115)));
    const topH = Math.max(12, Math.min(22, padH * 0.21));

    // Top header strip with monochrome cyan 3D cube icon + phase prompt (zero red channels!)
    const padAccent = calibratingWell ? "rgba(56, 232, 255, 0.55)" : (accentColor || "#38bdf8");
    const iconSz = showCubeIcon && !calibratingWell ? Math.max(8, Math.min(14, topH * 0.68)) : 0;
    c.font = `bold ${f1}px monospace`;
    c.fillStyle = padAccent;
    c.textBaseline = "middle";
    if (showCubeIcon && !calibratingWell) {
      const tw = Math.min(padW - iconSz - 8, c.measureText(topLabel).width);
      const startX = padX + (padW - (iconSz + 4 + tw)) / 2;
      drawRedCubeIcon(c, startX + iconSz * 0.5, padY + topH * 0.52, iconSz);
      c.textAlign = "left";
      c.fillText(topLabel, startX + iconSz + 4, padY + topH * 0.54, Math.max(16, padW - iconSz - 8));
    } else {
      c.textAlign = "center";
      c.fillText(topLabel, padX + padW / 2, padY + topH * 0.54, Math.max(18, padW - 6));
    }

    // Exact inner drop well matching `getXenoTriggerWellSubRect` 1:1 (x+8%, y+23%, 84% x 59%)
    const ix = padX + padW * 0.08;
    const iy = padY + padH * 0.23;
    const iw = Math.max(12, padW * 0.84);
    const ih = Math.max(12, padH * 0.59);
    if (calibratingWell) {
      // Maximum-lumen pure white (#ffffff, zero red excess!) solid beacon strictly inside the exact
      // well rect: delivers 3x projector lumens across all 3 RGB channels so even bright white tables
      // under ceiling lights lock pixel-exact in 1 camera frame!
      c.fillStyle = "#ffffff";
      c.fillRect(ix, iy, iw, ih);
    }
    const corner = Math.min(iw, ih) * 0.24;
    c.strokeStyle = calibratingWell ? "#ffffff" : "rgba(205, 228, 244, 0.82)";
    c.lineWidth = Math.max(1.8, Math.min(iw, ih) * 0.034);
    const drawCorner = (x0, y0, sx, sy) => {
      c.beginPath();
      c.moveTo(x0, y0 + sy * corner);
      c.lineTo(x0, y0);
      c.lineTo(x0 + sx * corner, y0);
      c.stroke();
    };
    drawCorner(ix, iy, 1, 1);
    drawCorner(ix + iw, iy, -1, 1);
    drawCorner(ix + iw, iy + ih, -1, -1);
    drawCorner(ix, iy + ih, 1, -1);

    // Subtle cool-spectrum outer pulse line ONLY along the very bottom strip (outside CV ROI, zero red bleed)
    c.fillStyle = padAccent;
    c.globalAlpha = 0.55 + 0.45 * pulse;
    c.fillRect(padX + 2, padY + padH - 2, padW - 4, 2);
    c.globalAlpha = 1;

    c.font = `600 ${Math.max(5.5, f1 - 1.5)}px monospace`;
    c.fillStyle = "rgba(235, 242, 248, 0.86)";
    c.textAlign = "center";
    c.textBaseline = "bottom";
    c.fillText(subLabel, padX + padW / 2, padY + padH - 3, Math.max(18, padW - 6));
  }

  function drawTriggerPad(c, padX, padY, padW, padH, match, palette, pulse) {
    const calibratingWell = match.triggerPad?.calibrating === true;
    if (calibratingWell) {
      drawCubePadBox(c, padX, padY, padW, padH, {
        topLabel: "ALIGNING PAD",
        subLabel: "KEEP EMPTY",
        accentColor: "#00f0ff",
        showCubeIcon: false,
        pulse,
        calibratingWell: true,
      });
      return;
    }
    const occupied = match.triggerPad?.state === "occupied";
    const isActivePlay = match.phase === "active_play" || (match.phase === "passed" && match.activePlay);
    const isCardScan = match.phase === "card_scan";
    const scanGate = match.activePlay?.cardScan?.padGate || (occupied ? "remove_to_scan" : "ready_to_scan");
    const isRemoveToScan = scanGate === "remove_to_scan" || scanGate === "awaiting_clear";
    const isBusy = match.phase === "scanning" || match.phase === "thinking"
      || (isCardScan && match.activePlay?.cardScan?.status === "scanning");
    const hasBoardHighlights = Boolean(
      match.activePlay?.highlights?.rooms?.length || match.activePlay?.highlights?.corridors?.length,
    );
    // - If a cube is on the pad during active play/pass: REMOVE CUBE to mark executed / acknowledge.
    // - If a post-scan Attack (with active board highlights!) has an empty pad: DROP CUBE to mark executed & clear board highlight.
    // - If a cube is still sitting on the pad in standby right after clearing an Attack: REMOVE CUBE so pad is ready.
    const needsRemoveCube = isActivePlay && occupied;
    const needsDropToAcknowledge = match.phase === "active_play" && !occupied && hasBoardHighlights;
    const needsRemoveInStandby = (match.phase === "standby" || match.phase === "error") && occupied;
    // Strictly cool-spectrum (cyan/emerald/sky/white) accents on the Trigger Pad itself so zero
    // projected red channels can ever spill into the red-cube camera ROI!
    const accentColor = needsRemoveCube || needsDropToAcknowledge
      ? "#38e8ff"
      : isCardScan
        ? "#60a5fa"
        : occupied
          ? "#7dd3fc"
          : "#25e08a";

    const topLabel = isBusy
      ? "THINKING..."
      : needsRemoveCube || needsRemoveInStandby
        ? "REMOVE CUBE"
        : needsDropToAcknowledge
          ? "DROP CUBE"
          : isCardScan
            ? (isRemoveToScan ? "REMOVE CUBE" : "DROP CUBE")
            : "DROP CUBE";
    const subLabel = isBusy
      ? "PLEASE WAIT"
      : needsRemoveCube
        ? (match.phase === "passed" ? "WHEN READY" : "WHEN EXECUTED")
        : needsDropToAcknowledge
          ? "WHEN EXECUTED"
          : needsRemoveInStandby
            ? "READY"
            : isCardScan
              ? "TO SCAN CARDS"
              : match.phase === "passed"
                ? "NEXT ROUND"
                : isActivePlay
                  ? "NEXT TURN"
                  : "INTRUDER TURN";

    drawCubePadBox(c, padX, padY, padW, padH, {
      topLabel,
      subLabel,
      accentColor,
      showCubeIcon: true,
      pulse,
    });
  }

  function drawScanPad(c, scanX, scanY, scanW, scanH, turnPadX, pulse) {
    drawCubePadBox(c, scanX, scanY, scanW, scanH, {
      topLabel: "SCAN CUBE",
      subLabel: "SLIDE HERE",
      accentColor: "#60a5fa",
      showCubeIcon: true,
      pulse,
    });
    // Glowing animated left-arrow between TURN PAD -> SCAN PAD
    const gapX = scanX + scanW;
    const gapW = turnPadX - gapX;
    if (gapW >= 8) {
      const cy = scanY + scanH * 0.52;
      const shift = Math.sin(pulse * Math.PI) * Math.min(3, gapW * 0.16);
      c.save();
      c.fillStyle = `rgba(255, 165, 55, ${0.65 + 0.35 * pulse})`;
      c.font = `bold ${Math.max(10, Math.min(18, Math.round(gapW * 0.72)))}px monospace`;
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.fillText("◀", gapX + gapW / 2 - shift, cy);
      c.restore();
    }
  }

  function drawPlayedCardStage(c, sx, sy, sw, sh, match, now, palette, pulse) {
    const play = match.activePlay;
    if (match.phase === "passed" || play?.action === "pass") {
      const passInfo = play?.action === "pass"
        ? play
        : (match.lastPassSummary ?? { keptCount: match.handCount ?? 0, discardedCards: [] });
      const occupied = match.triggerPad?.state === "occupied";
      const markerPadEnabled = snapshot?.config?.triggerZone?.cameraEnabled !== false;

      // Pure #000000 interior so the beamer emits zero hazy grey box on light tables
      c.fillStyle = "#000000";
      drawChamferedRect(c, sx, sy, sw, sh, 12);
      c.fill();
      c.strokeStyle = palette.accent;
      c.lineWidth = 2.2;
      c.stroke();

      c.fillStyle = "#a8d8eb";
      c.font = `bold ${Math.max(14, Math.min(28, Math.round(sw * 0.08)))}px monospace`;
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.fillText("INTRUDER PLAYER PASSES", sx + sw / 2, sy + sh * 0.22, sw - 16);

      const kept = passInfo.keptCount ?? match.handCount ?? 0;
      const disc = passInfo.discardedCards ?? [];
      c.fillStyle = "rgba(220, 235, 245, 0.9)";
      c.font = `600 ${Math.max(9.5, Math.min(16, Math.round(sw * 0.045)))}px monospace`;
      c.fillText(
        passInfo.autoPassedEmptyHand
          ? `Round ${match.round} Done · 0 Cards Left (Auto-Pass)`
          : `Round ${match.round} Done · Kept ${kept} · Discarded ${disc.length}`,
        sx + sw / 2,
        sy + sh * 0.36,
        sw - 16,
      );

      // Show public cards discarded when passing (persists even after removing cube!)
      if (disc.length) {
        const cardH = Math.min(sh * 0.38, 124);
        const cardW = cardH * (450 / 628);
        const gap = 8;
        const totalW = disc.length * cardW + (disc.length - 1) * gap;
        let cx = sx + (sw - totalW) / 2;
        const cy = sy + sh * 0.45;
        c.save();
        c.imageSmoothingEnabled = true;
        c.imageSmoothingQuality = "high";
        for (const card of disc) {
          const img = getCachedImage(card.imageRef);
          if (img) c.drawImage(img, cx, cy, cardW, cardH);
          c.strokeStyle = "rgba(168, 216, 235, 0.65)";
          c.lineWidth = 1.4;
          c.strokeRect(cx, cy, cardW, cardH);
          cx += cardW + gap;
        }
        c.restore();
      }

      const prompt = markerPadEnabled
        ? (occupied ? "REMOVE RED CUBE WHEN READY" : "DROP RED CUBE TO START NEXT ROUND")
        : "TRIGGER NEXT ROUND IN DASHBOARD";
      c.fillStyle = occupied ? "#ffd27a" : "#7ee8ff";
      c.font = `bold ${Math.max(8, Math.min(13, Math.round(sw * 0.04)))}px monospace`;
      c.textAlign = "center";
      c.textBaseline = "bottom";
      c.fillText(prompt, sx + sw / 2, sy + sh - 8, sw - 14);
      return;
    }
    if (!play) return;

    // Active card play with section highlight, 3D-style flip entrance, and crisp 1080p vector rules box
    const card = play.card;
    const flipProgress = Math.min(1, Math.max(0, (now - lastPlayedTimestamp) / 420));
    const scaleX = Math.max(0.06, Math.abs(Math.cos((1 - flipProgress) * Math.PI * 0.5)));
    const showBack = flipProgress < 0.2;

    const hasScanOverlay = Boolean(play.cardScan?.status === "chosen" && (play.cardScan?.chosenCardImageRef || play.cardScan?.chosenCardName));
    const badgeStripH = hasScanOverlay ? Math.max(13, Math.min(22, Math.round(sw * 0.056))) : 0;

    // Pre-compute the directive/rules text BEFORE sizing the card artwork above it so we NEVER cut off text mid-sentence!
    const printedSuffix = hasScanOverlay && play.cardScan.chosenCardPrintedTitle
      && play.cardScan.chosenCardPrintedTitle.toUpperCase() !== String(play.cardScan.chosenCardName || "").toUpperCase()
      ? ` (${play.cardScan.chosenCardPrintedTitle})`
      : "";
    const headerTitle = hasScanOverlay
      ? `${play.cardScan.chosenCardName || "CHOSEN CARD"}${printedSuffix}${play.cardScan.chosenCardMeta ? ` · ${play.cardScan.chosenCardMeta}` : ""}`
      : play.mode === "move"
        ? `▶ MOVE · CORRIDOR #${card?.moveDirection ?? "?"}`
        : play.mode === "attack"
          ? (play.isLarvaAttack ? "▶ INFESTATION · NO ATTACK CARDS" : `▶ ATTACK · DRAW ${card?.attackDrawCount ?? 1}`)
          : `▶ EFFECT · ${card?.specialEffectName || "ACTION"}`;
    const bodyText = hasScanOverlay
      ? (play.cardScan.chosenCardText || play.cardScan.reasoningPublic || play.publicDirective || "")
      : (play.publicDirective || card?.specialEffectText || "");

    const titleFont = Math.max(8, Math.min(15, Math.round(sw * 0.044)));
    const idealBodyFont = Math.max(8, Math.min(13.5, Math.round(sw * 0.037)));
    const textInnerW = Math.max(36, sw - 14);
    c.font = `500 ${idealBodyFont}px system-ui, -apple-system, sans-serif`;
    const idealLines = wrapAllTextLines(c, bodyText, textInnerW);
    const idealLh = Math.max(idealBodyFont + 2.5, idealBodyFont * 1.24);
    const neededBoxH = Math.ceil(14 + titleFont + 4 + idealLines.length * idealLh + 4);
    const minDirectiveH = Math.max(40, Math.round(sh * 0.22));
    const maxDirectiveH = Math.max(minDirectiveH, Math.round(sh * 0.44));
    const directiveH = Math.max(minDirectiveH, Math.min(maxDirectiveH, neededBoxH));

    const availH = Math.max(60, sh - directiveH - badgeStripH - 6);
    const cardRatio = 450 / 628;
    const maxCardW = sw * 0.98;
    let cardH = availH;
    let cardW = cardH * cardRatio;
    if (cardW > maxCardW) {
      cardW = maxCardW;
      cardH = cardW / cardRatio;
    }
    const cardX = sx + (sw - cardW) / 2;
    const cardY = sy + badgeStripH + (availH - cardH) / 2;

    c.save();
    c.imageSmoothingEnabled = true;
    c.imageSmoothingQuality = "high";

    if (hasScanOverlay) {
      // Show the chosen Event or Attack card FULL-SIZE & centered with dramatic reveal glow!
      const kindTag = play.cardScan.kind === "attack" ? "ATTACK" : (card?.specialEffectName || "EVENT");
      const slotTag = `✓ CHOSEN · SLOT ${play.cardScan.chosenSlotIndex + 1} (${kindTag})`;
      c.fillStyle = `rgba(255, 138, 41, ${0.26 + 0.14 * pulse})`;
      c.strokeStyle = "#ffae38";
      c.lineWidth = 1.8;
      c.shadowColor = "rgba(255, 154, 46, 0.65)";
      c.shadowBlur = 10;
      drawChamferedRect(c, sx, sy, sw, badgeStripH - 1, 5);
      c.fill();
      c.stroke();
      c.shadowBlur = 0;
      c.fillStyle = "#fff1d0";
      c.font = `bold ${Math.max(9.5, Math.min(14, Math.round(sw * 0.042)))}px monospace`;
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.fillText(slotTag, sx + sw / 2, sy + (badgeStripH - 1) / 2, sw - 10);

      const scanImg = getCachedImage(play.cardScan.chosenCardImageRef);
      if (scanImg) {
        c.drawImage(scanImg, cardX, cardY, cardW, cardH);
      } else {
        c.fillStyle = "#161b26";
        c.fillRect(cardX, cardY, cardW, cardH);
      }
      c.strokeStyle = "#ffae38";
      c.lineWidth = Math.max(2.6, cardW * 0.015);
      c.shadowColor = "rgba(255, 154, 46, 0.72)";
      c.shadowBlur = 12 + 8 * pulse;
      c.strokeRect(cardX, cardY, cardW, cardH);
      c.shadowBlur = 0;
      // Crisp luminous corner lock-on ticks around the chosen card
      const cl = Math.max(10, Math.min(cardW, cardH) * 0.14);
      c.strokeStyle = "#fff4cc";
      c.lineWidth = 2.2;
      for (const [cx0, cy0, dx, dy] of [
        [cardX - 2, cardY - 2, 1, 1],
        [cardX + cardW + 2, cardY - 2, -1, 1],
        [cardX + cardW + 2, cardY + cardH + 2, -1, -1],
        [cardX - 2, cardY + cardH + 2, 1, -1],
      ]) {
        c.beginPath();
        c.moveTo(cx0, cy0 + dy * cl);
        c.lineTo(cx0, cy0);
        c.lineTo(cx0 + dx * cl, cy0);
        c.stroke();
      }
    } else {
      const img = getCachedImage(showBack ? INTRUDER_ACTION_CARD_BACK : card?.imageRef);
      c.save();
      c.translate(cardX + cardW / 2, cardY + cardH / 2);
      c.scale(scaleX, 1);
      c.translate(-cardW / 2, -cardH / 2);

      if (img) {
        c.drawImage(img, 0, 0, cardW, cardH);
      } else {
        c.fillStyle = "#220a10";
        c.fillRect(0, 0, cardW, cardH);
      }

      // Dim the two UNPLAYED sections & brightly highlight the PLAYED section!
      const activeBounds = !showBack && play.mode ? getActionCardSectionBounds(card, play.mode) : null;
      if (activeBounds) {
        const active = activeBounds;
        const topY = active.y * cardH;
        const botY = (active.y + active.h) * cardH;
        const moveBounds = getActionCardSectionBounds(card, "move");
        const dimStart = Math.min(topY, (moveBounds?.y ?? 0.20) * cardH);
        c.fillStyle = "rgba(4, 6, 10, 0.72)";
        if (topY > dimStart) c.fillRect(0, dimStart, cardW, topY - dimStart);
        c.fillRect(0, botY, cardW, Math.max(0, cardH - botY));

        const rx = active.x * cardW;
        const ry = topY;
        const rw = active.w * cardW;
        const rh = active.h * cardH;
        c.strokeStyle = "#ff2f52";
        c.lineWidth = Math.max(2.5, cardW * 0.015);
        c.shadowColor = "#ff2f52";
        c.shadowBlur = 12 + 8 * pulse;
        c.strokeRect(rx, ry, rw, rh);
        c.shadowBlur = 0;

        const modeLabel = play.mode === "move" ? "▶ MOVE" : play.mode === "attack" ? "▶ ATTACK" : "▶ EFFECT";
        c.font = `bold ${Math.max(10, Math.round(cardW * 0.06))}px system-ui, sans-serif`;
        const bw = c.measureText(modeLabel).width + 12;
        const bh = Math.max(16, Math.round(cardW * 0.085));
        c.fillStyle = "#ff2644";
        c.fillRect(rx, Math.max(0, ry - bh + 2), bw, bh);
        c.fillStyle = "#ffffff";
        c.textAlign = "left";
        c.textBaseline = "middle";
        c.fillText(modeLabel, rx + 6, Math.max(0, ry - bh + 2) + bh / 2);
      }
      c.restore();
    }
    c.restore();

    // Bottom high-contrast native-vector card title + full auto-fitted rules/directive box (NEVER truncated!)
    const dy = sy + badgeStripH + availH + 5;
    const dBoxH = Math.max(38, sy + sh - dy);
    c.fillStyle = "#000000";
    c.strokeStyle = hasScanOverlay ? "#ff9a2e" : palette.accent;
    c.lineWidth = 2;
    c.fillRect(sx, dy, sw, dBoxH);
    c.strokeRect(sx, dy, sw, dBoxH);

    c.save();
    c.beginPath();
    c.rect(sx + 3, dy + 3, sw - 6, dBoxH - 6);
    c.clip();
    c.fillStyle = hasScanOverlay ? "#ffbe6b" : "#ff6b86";
    c.font = `700 ${titleFont}px system-ui, -apple-system, sans-serif`;
    c.textAlign = "left";
    c.textBaseline = "top";
    c.fillText(headerTitle, sx + 7, dy + 5, textInnerW);

    const textStartY = dy + 7 + titleFont + 2;
    const availTextH = Math.max(14, dy + dBoxH - 5 - textStartY);
    const fitted = fitWrappedText(c, bodyText, textInnerW, availTextH, {
      maxFont: idealBodyFont,
      minFont: 6.5,
      weight: "500",
      lineFactor: 1.22,
    });
    c.font = `500 ${fitted.fontSize}px system-ui, -apple-system, sans-serif`;
    c.fillStyle = "#f8fafc";
    fitted.lines.forEach((line, idx) => {
      c.fillText(line, sx + 7, textStartY + idx * fitted.lineHeight, textInnerW);
    });
    c.restore();
  }

  function drawCardScannerStage(c, sx, sy, sw, sh, match, now, pulse) {
    const scan = match.activePlay?.cardScan;
    if (!scan) return;
    const t = now * 0.001;
    const isAttack = scan.kind === "attack";
    const isScanning = scan.status === "scanning";
    const title = isScanning
      ? (isAttack ? "OPTICAL SCAN · EVALUATING ATTACKS" : "OPTICAL SCAN · DECODING EVENTS")
      : isAttack
        ? `DRAW ${scan.slotCount} ATTACK CARDS · PLACE BELOW`
        : "PLANNING · PLACE 3 EVENT CARDS BELOW";

    // Pure #000000 stage backdrop so awaiting_cards stays glare-free for studio-clean 4K capture!
    c.fillStyle = "#000000";
    drawChamferedRect(c, sx, sy, sw, sh, 10);
    c.fill();
    c.strokeStyle = isScanning ? "#38e8ff" : "#ff8a2e";
    c.lineWidth = isScanning ? 2.4 : 2;
    if (isScanning) {
      c.shadowColor = "rgba(56, 232, 255, 0.65)";
      c.shadowBlur = 12;
    }
    c.stroke();
    c.shadowBlur = 0;

    // Top holographic header bar
    const fTitle = Math.max(8, Math.min(13, Math.round(sw * 0.036)));
    const headBarH = fTitle + 12;
    c.fillStyle = isScanning ? "rgba(12, 46, 62, 0.85)" : "rgba(42, 20, 6, 0.72)";
    c.fillRect(sx + 3, sy + 3, sw - 6, headBarH);
    c.fillStyle = isScanning ? "#38e8ff" : "#ff8a2e";
    c.fillRect(sx + 3, sy + 3 + headBarH - 1.5, sw - 6, 1.5);
    c.font = `bold ${fTitle}px monospace`;
    c.fillStyle = isScanning ? "#bff6ff" : "#ffd29b";
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.fillText(title, sx + sw / 2, sy + 3 + headBarH / 2, sw - 14);

    const slotCount = scan.slotCount || 3;
    const gap = Math.max(7, sw * 0.026);
    const slotPillH = Math.max(15, Math.min(22, Math.round(sw * 0.052)));
    const topPad = headBarH + 10 + slotPillH + 6;
    const footerH = isScanning ? Math.max(30, fTitle * 2.4 + 10) : (fTitle + 16);
    const slotW = (sw - gap * (slotCount + 1)) / slotCount;
    const slotH = Math.min(sh - topPad - footerH, slotW * (628 / 450));
    const slotY = sy + topPad + Math.max(0, (sh - topPad - footerH - slotH) / 2);

    // During active scanning (AFTER 4K capture has already been taken!), sweep sequentially slot-by-slot
    const scanCycle = (t * 0.92) % slotCount;
    const activeScanIdx = Math.floor(scanCycle);
    const slotLocalProgress = scanCycle - activeScanIdx; // 0..1 sweep down & up

    for (let i = 0; i < slotCount; i++) {
      const x = sx + gap + i * (slotW + gap);
      const isFocusedSlot = isScanning && i === activeScanIdx;
      const slotDone = isScanning && i < activeScanIdx;

      // Sleek slot badge pill STRICTLY ABOVE each card slot (zero bleed onto card artwork!)
      const pillY = slotY - slotPillH - 5;
      const pillAccent = isFocusedSlot ? "#38e8ff" : slotDone ? "#25e08a" : "#ff9a38";
      c.fillStyle = isFocusedSlot
        ? "rgba(16, 72, 92, 0.92)"
        : slotDone
          ? "rgba(10, 52, 34, 0.88)"
          : "rgba(38, 18, 6, 0.85)";
      drawChamferedRect(c, x, pillY, slotW, slotPillH, 4);
      c.fill();
      c.strokeStyle = pillAccent;
      c.lineWidth = isFocusedSlot ? 1.8 : 1.2;
      c.stroke();

      c.fillStyle = isFocusedSlot ? "#e0fbff" : slotDone ? "#9effcf" : "#ffd6a0";
      c.font = `bold ${Math.max(7.5, Math.min(12, Math.round(slotW * 0.125)))}px monospace`;
      c.textAlign = "center";
      c.textBaseline = "middle";
      const slotText = isFocusedSlot
        ? `SCAN #${i + 1}`
        : slotDone
          ? `✓ SLOT ${i + 1}`
          : `SLOT ${i + 1}`;
      c.fillText(slotText, x + slotW / 2, pillY + slotPillH / 2 + 0.5, slotW - 6);

      // Strictly #000000 unlit slot interior during awaiting_cards for studio-clean 4K capture!
      c.fillStyle = "#000000";
      c.fillRect(x, slotY, slotW, slotH);

      // Subtle dashed card placement frame
      c.strokeStyle = isFocusedSlot
        ? "rgba(56, 232, 255, 0.85)"
        : isScanning
          ? (slotDone ? "rgba(37, 224, 138, 0.65)" : "rgba(255, 160, 64, 0.55)")
          : `rgba(255, 136, 46, ${0.58 + 0.28 * pulse})`;
      c.lineWidth = isFocusedSlot ? 2.2 : 1.5;
      if (!isScanning) c.setLineDash([6, 4]);
      c.strokeRect(x, slotY, slotW, slotH);
      c.setLineDash([]);

      // High-tech illuminated corner lock-on brackets (tighten inward on active scanning slot!)
      const inset = isFocusedSlot ? (1 + 2.5 * Math.sin(slotLocalProgress * Math.PI)) : 0;
      const cl = Math.max(9, Math.min(slotW, slotH) * 0.18);
      c.save();
      c.strokeStyle = isFocusedSlot ? "#7ef4ff" : slotDone ? "#4ade80" : "#ffbe6b";
      c.lineWidth = isFocusedSlot ? 2.8 : 2.1;
      if (isFocusedSlot) {
        c.shadowColor = "#38e8ff";
        c.shadowBlur = 10;
      }
      for (const [bx, by, dx, dy] of [
        [x + inset, slotY + inset, 1, 1],
        [x + slotW - inset, slotY + inset, -1, 1],
        [x + slotW - inset, slotY + slotH - inset, -1, -1],
        [x + inset, slotY + slotH - inset, 1, -1],
      ]) {
        c.beginPath();
        c.moveTo(bx, by + dy * cl);
        c.lineTo(bx, by);
        c.lineTo(bx + dx * cl, by);
        c.stroke();
      }
      c.restore();

      // EPIC HOLOGRAPHIC LASER SCAN OVERLAY strictly during `status === "scanning"`
      // (after the 4K camera frame has already been captured!)
      if (isScanning) {
        c.save();
        c.beginPath();
        c.rect(x + 1, slotY + 1, slotW - 2, slotH - 2);
        c.clip();

        if (isFocusedSlot) {
          // Ping-pong laser sweep across the physical card
          const sweepFrac = 0.5 - 0.5 * Math.cos(slotLocalProgress * Math.PI * 2);
          const laserY = slotY + 4 + sweepFrac * (slotH - 8);
          const trailH = Math.max(24, slotH * 0.34);

          // Soft luminous holographic wash trailing behind the laser bar
          const wash = c.createLinearGradient(0, laserY - trailH, 0, laserY + trailH * 0.45);
          wash.addColorStop(0, "rgba(56, 232, 255, 0)");
          wash.addColorStop(0.58, "rgba(56, 232, 255, 0.24)");
          wash.addColorStop(0.76, "rgba(255, 92, 42, 0.46)");
          wash.addColorStop(1, "rgba(56, 232, 255, 0)");
          c.fillStyle = wash;
          c.fillRect(x, laserY - trailH, slotW, trailH * 1.45);

          // Delicate optical micro-scanlines inside the active band
          c.strokeStyle = "rgba(180, 248, 255, 0.22)";
          c.lineWidth = 1;
          for (let sy2 = Math.max(slotY, laserY - trailH * 0.7); sy2 < Math.min(slotY + slotH, laserY + 8); sy2 += 6) {
            c.beginPath();
            c.moveTo(x + 3, sy2);
            c.lineTo(x + slotW - 3, sy2);
            c.stroke();
          }

          // Razor-sharp glowing holographic laser core bar
          c.strokeStyle = "#38e8ff";
          c.lineWidth = 3.2;
          c.shadowColor = "#38e8ff";
          c.shadowBlur = 14;
          c.beginPath();
          c.moveTo(x + 2, laserY);
          c.lineTo(x + slotW - 2, laserY);
          c.stroke();
          c.strokeStyle = "#ffffff";
          c.lineWidth = 1.2;
          c.shadowBlur = 4;
          c.stroke();
          c.shadowBlur = 0;

          // Center optical crosshair lock-on reticle tracking the laser
          const rx = x + slotW * 0.5;
          const rr = Math.max(8, slotW * 0.14);
          c.strokeStyle = "rgba(255, 198, 92, 0.82)";
          c.lineWidth = 1.4;
          c.beginPath();
          c.arc(rx, laserY, rr, 0, Math.PI * 2);
          c.stroke();
        } else if (slotDone) {
          // Faint emerald confirmation edge shimmer on already-scanned slots
          c.fillStyle = `rgba(37, 224, 138, ${0.08 + 0.05 * pulse})`;
          c.fillRect(x, slotY, slotW, slotH);
        } else {
          // Subtle standby scan grid tick on queued slots
          const waitY = slotY + ((t * 48 + i * 28) % Math.max(16, slotH));
          c.strokeStyle = "rgba(255, 138, 46, 0.35)";
          c.lineWidth = 1.5;
          c.beginPath();
          c.moveTo(x + 4, waitY);
          c.lineTo(x + slotW - 4, waitY);
          c.stroke();
        }
        c.restore();
      }
    }

    // Bottom status / live bio-optical spectrum footer
    const markerPadEnabled = snapshot?.config?.triggerZone?.cameraEnabled !== false;
    const scanGate = scan.padGate || (match.triggerPad?.state === "occupied" ? "remove_to_scan" : "ready_to_scan");
    const isRemoveToScan = scanGate === "remove_to_scan" || scanGate === "awaiting_clear";

    if (isScanning) {
      // Animated holographic spectrum analyzer + telemetry ticker
      const barAreaW = Math.min(sw - 20, 220);
      const barCount = 18;
      const barGap = 3;
      const bw = Math.max(3, (barAreaW - (barCount - 1) * barGap) / barCount);
      const barBaseY = sy + sh - fTitle - 8;
      const maxBarH = Math.max(8, Math.min(16, footerH * 0.42));
      const startX = sx + (sw - (barCount * bw + (barCount - 1) * barGap)) / 2;
      for (let b = 0; b < barCount; b++) {
        const wave = 0.28 + 0.72 * Math.abs(Math.sin(t * 7.2 + b * 0.55));
        const bh = Math.max(3, maxBarH * wave);
        c.fillStyle = b % 3 === 0 ? "#ff8a2e" : "#38e8ff";
        c.fillRect(startX + b * (bw + barGap), barBaseY - bh, bw, bh);
      }
      const phases = [
        "DECODING CARD ARTWORK & BANNERS...",
        "MATCHING INTRUDER SYMBOLS & HP...",
        "SELECTING OPTIMAL HIVE ACTION...",
      ];
      const phaseTxt = phases[Math.floor(t / 1.8) % phases.length];
      c.fillStyle = "#aef5ff";
      c.font = `bold ${Math.max(7, fTitle - 1.5)}px monospace`;
      c.textAlign = "center";
      c.textBaseline = "bottom";
      c.fillText(phaseTxt, sx + sw / 2, sy + sh - 3, sw - 12);
    } else {
      c.fillStyle = scan.lastWarning ? "#ffbd59" : "rgba(255, 228, 195, 0.94)";
      c.font = `600 ${Math.max(7, fTitle - 1.5)}px monospace`;
      c.textAlign = "center";
      c.textBaseline = "bottom";
      const scanPrompt = scan.lastWarning
        ? (markerPadEnabled
            ? (isRemoveToScan ? "NO CARDS SEEN · LAY CARDS & REMOVE CUBE TO SCAN" : "NO CARDS SEEN · LAY CARDS & DROP CUBE TO SCAN")
            : "NO CARDS SEEN · PLACE CARDS & CLICK SCAN CARDS")
        : (markerPadEnabled
            ? (isRemoveToScan ? "LAY CARDS FACE-UP · REMOVE RED CUBE TO SCAN" : "LAY CARDS FACE-UP · DROP RED CUBE ON PAD TO SCAN")
            : "LAY FACE-UP · CLICK SCAN CARDS IN DASHBOARD");
      c.fillText(scanPrompt, sx + sw / 2, sy + sh - 5, sw - 12);
    }
  }

  function drawStandbyCardStage(c, sx, sy, sw, sh, match, palette, now = performance.now()) {
    // Replaces the old large radar/ECG animation with crisp, large cards (especially the last used card!)
    // on a pure #000000 background for maximum 1080p projector clarity on both white & dark tables.
    c.fillStyle = "#000000";
    c.fillRect(sx, sy, sw, sh);

    const disc = match.discardCards ?? [];
    const lastUsed = disc.length ? disc[disc.length - 1] : null;
    const isBusyScan = match.phase === "scanning" || match.phase === "thinking";
    const isError = match.phase === "error";

    const topStripH = Math.max(14, Math.min(24, Math.round(sw * 0.056)));
    const footerH = Math.max(24, Math.min(48, Math.round(sh * 0.14)));
    const availH = Math.max(48, sh - topStripH - footerH - 10);
    const cardRatio = 450 / 628;
    let cardH = availH;
    let cardW = cardH * cardRatio;
    if (cardW > sw * 0.96) {
      cardW = sw * 0.96;
      cardH = cardW / cardRatio;
    }
    const cardX = sx + (sw - cardW) / 2;
    const cardY = sy + topStripH + 4 + (availH - cardH) / 2;

    // Top context strip
    const hasScoutLock = match.scanFocus?.source === "ai_scout";
    const roundDraw = !isBusyScan && !isError && match.phase === "standby" ? match.lastRoundDraw : null;
    const topLabel = isBusyScan
      ? (match.phase === "thinking"
          ? (hasScoutLock ? "HIVE MIND · TABLE LOCK" : "HIVE MIND THINKING...")
          : "SCANNING FULL TABLE...")
      : isError
        ? "AI ERROR"
        : roundDraw
          ? `ROUND ${roundDraw.round} · DREW +${roundDraw.drawn} CARDS (HAND ${roundDraw.handCount}/${roundDraw.handLimit})`
          : lastUsed
            ? `LAST USED CARD · DISCARD (${disc.length})`
            : `HIVE DECK READY · HAND ${match.handCount}/${match.handLimit}`;
    c.fillStyle = isBusyScan ? "#ff4460" : isError ? "#ff7755" : roundDraw ? "#34f5a8" : "#ffd6a0";
    c.font = `bold ${Math.max(8, Math.min(13, Math.round(sw * 0.04)))}px monospace`;
    c.textAlign = "center";
    c.textBaseline = "top";
    c.fillText(topLabel, sx + sw / 2, sy + 4, sw - 8);

    // Large centered card (Card Back highlighting freshly drawn hand when a new round auto-drew, else Last Used Card)
    c.save();
    c.imageSmoothingEnabled = true;
    c.imageSmoothingQuality = "high";
    const img = getCachedImage(roundDraw ? (match.cardBackRef || INTRUDER_ACTION_CARD_BACK) : (lastUsed?.imageRef || match.cardBackRef || INTRUDER_ACTION_CARD_BACK));
    if (img) {
      c.drawImage(img, cardX, cardY, cardW, cardH);
    } else {
      c.fillStyle = "#080c12";
      c.fillRect(cardX, cardY, cardW, cardH);
    }
    c.strokeStyle = isBusyScan ? "#ff2a4a" : roundDraw ? "#25e08a" : lastUsed ? "#ff6b86" : palette.accent;
    c.lineWidth = Math.max(2, cardW * 0.012);
    if (roundDraw) {
      c.shadowColor = "rgba(37, 224, 138, 0.7)";
      c.shadowBlur = 12;
    }
    c.strokeRect(cardX, cardY, cardW, cardH);
    c.shadowBlur = 0;
    c.restore();

    // Compact bottom status caption (cycles clearly through full-table + crew phases while thinking)
    const markerPadEnabled = snapshot?.config?.triggerZone?.cameraEnabled !== false;
    const thinkingCaptions = [
      "SCANNING BOARD & CREW BOARDS...",
      "ANALYZING CREW & THREATS...",
      "PLANNING INTRUDER ACTION...",
    ];
    const thinkingCaption = thinkingCaptions[Math.floor((now * 0.001) / 3.2) % thinkingCaptions.length];
    const caption = isError
      ? (match.lastError || "AI error — retry or check provider")
      : isBusyScan
        ? (match.phase === "thinking" ? thinkingCaption : "SCANNING FULL TABLE & CREW...")
        : roundDraw
          ? (markerPadEnabled
              ? `NEW ROUND READY (+${roundDraw.drawn} DRAWN${roundDraw.reshuffled ? " · RESHUFFLED" : ""}) · DROP CUBE FOR TURN`
              : `NEW ROUND READY (+${roundDraw.drawn} DRAWN) · TRIGGER TURN IN DASHBOARD`)
          : match.phase === "passed"
            ? (markerPadEnabled ? "PASSED · DROP CUBE TO START NEXT ROUND" : "PASSED · TRIGGER NEXT ROUND IN DASHBOARD")
            : lastUsed
              ? `${lastUsed.specialEffectName} · MOVE #${lastUsed.moveDirection} · ATK ${lastUsed.attackDrawCount}`
              : (markerPadEnabled ? "DROP RED CUBE ON PAD FOR INTRUDER TURN" : "READY · TRIGGER INTRUDER TURN IN DASHBOARD");

    c.fillStyle = isError ? "#ff7755" : roundDraw ? "#7ffad0" : "#f1f5f9";
    c.font = `600 ${Math.max(7, Math.min(13, Math.round(sw * 0.038)))}px system-ui, -apple-system, sans-serif`;
    c.textAlign = "center";
    c.textBaseline = "bottom";
    c.fillText(caption, sx + sw / 2, sy + sh - 4, sw - 8);
  }

  function drawPublicHandAndDiscard(c, x, y, w, h, match) {
    // Panel showing strictly PUBLIC Xeno Player info:
    // Hand count (fanned card backs), Deck count, and face-up Discard Pile!
    // Pure #000000 fill = zero grey/blue projector fog on white tables.
    c.fillStyle = "#000000";
    c.strokeStyle = "rgba(180, 210, 230, 0.42)";
    c.lineWidth = 1.5;
    c.fillRect(x, y, w, h);
    c.strokeRect(x, y, w, h);

    const pad = Math.max(4, Math.min(8, Math.round(w * 0.032)));
    const fLabel = Math.max(6.5, Math.min(13, Math.round(w * 0.05)));
    const backImg = getCachedImage(match.cardBackRef || INTRUDER_ACTION_CARD_BACK);

    // Left half: Larger Hand Card Backs + Deck count
    const leftW = w * 0.49;
    c.fillStyle = "#8fd4b8";
    c.font = `bold ${fLabel}px monospace`;
    c.textAlign = "left";
    c.textBaseline = "top";
    c.fillText(`HAND ${match.handCount}/${match.handLimit}`, x + pad, y + 4, Math.max(18, leftW - pad - 4));

    const footerReserve = Math.max(12, fLabel + 4);
    const cardH = Math.max(22, Math.min(h - fLabel - footerReserve - 6, 128));
    const cardW = cardH * (450 / 628);
    const fanStartX = x + pad;
    const fanY = y + fLabel + 6;
    c.save();
    c.imageSmoothingEnabled = true;
    c.imageSmoothingQuality = "high";
    for (let i = 0; i < (match.handCount ?? 0); i++) {
      const step = Math.min(cardW * 0.62, Math.max(6, (leftW - cardW - pad * 1.4) / Math.max(1, (match.handCount || 1) - 1)));
      const ox = fanStartX + i * step;
      if (backImg) {
        c.drawImage(backImg, ox, fanY, cardW, cardH);
      } else {
        c.fillStyle = "#164436";
        c.fillRect(ox, fanY, cardW, cardH);
      }
      c.strokeStyle = "rgba(55, 240, 160, 0.65)";
      c.lineWidth = 1.2;
      c.strokeRect(ox, fanY, cardW, cardH);
    }
    c.restore();

    c.fillStyle = "rgba(180, 210, 225, 0.82)";
    c.font = `600 ${Math.max(6, fLabel - 1)}px monospace`;
    c.textBaseline = "bottom";
    c.fillText(`DECK: ${match.deckCount}/10`, x + pad, y + h - 3, Math.max(18, leftW - pad - 2));

    // Right half: Much Larger Public Face-Up Discard Pile!
    const rx = x + leftW + 4;
    const rw = Math.max(20, w - leftW - 6);
    c.fillStyle = "#ff8599";
    c.font = `bold ${fLabel}px monospace`;
    c.textAlign = "left";
    c.textBaseline = "top";
    const discLabel = rw < 62 ? `DISC(${match.discardCount})` : `DISCARD (${match.discardCount})`;
    c.fillText(discLabel, rx, y + 4, rw - 2);

    const disc = match.discardCards ?? [];
    if (disc.length) {
      const top = disc[disc.length - 1];
      const topImg = getCachedImage(top.imageRef);
      const thumbH = Math.max(22, Math.min(h - fLabel - 10, 134));
      const thumbW = Math.min(rw * 0.68, thumbH * (450 / 628));
      const drawH = thumbW / (450 / 628);
      if (topImg) {
        c.save();
        c.imageSmoothingEnabled = true;
        c.imageSmoothingQuality = "high";
        c.drawImage(topImg, rx, fanY, thumbW, drawH);
        c.restore();
        c.strokeStyle = "rgba(255, 90, 115, 0.78)";
        c.lineWidth = 1.3;
        c.strokeRect(rx, fanY, thumbW, drawH);
      }
      // Compact public list of all discarded cards clipped cleanly inside Discard box
      const listX = rx + thumbW + 5;
      const listW = Math.max(12, (x + w - 4) - listX);
      if (listW >= 24) {
        c.save();
        c.beginPath();
        c.rect(listX, fanY, listW, drawH);
        c.clip();
        c.font = `600 ${Math.max(7, fLabel - 2)}px monospace`;
        c.fillStyle = "rgba(235, 220, 225, 0.88)";
        const maxRows = Math.max(2, Math.floor(drawH / 12));
        disc.slice(-maxRows).reverse().forEach((card, idx) => {
          c.fillText(shortCardTag(card), listX, fanY + idx * 12, listW - 2);
        });
        c.restore();
      }
    } else {
      c.fillStyle = "rgba(160, 175, 190, 0.55)";
      c.font = `600 ${Math.max(8, fLabel - 1)}px monospace`;
      c.fillText("Empty", rx, fanY + 8);
    }
  }

  function isHudActive() {
    return Boolean(snapshot?.enabled && snapshot?.match);
  }

  function drawProjectorHud({
    now = performance.now(),
    output = false,
    uiView = "dashboard",
    alignMode = false,
    targetContext = null,
    targetWidth = 0,
    targetHeight = 0,
    board = null,
    remapPoint = null,
  } = {}) {
    if (!snapshot?.enabled || !snapshot?.match) {
      if (!targetContext) hideHudCanvas();
      return false;
    }
    if (!output && (alignMode || uiView !== "dashboard")) {
      if (!targetContext) hideHudCanvas();
      return false;
    }
    let c;
    let width;
    let height;
    if (targetContext && targetWidth > 0 && targetHeight > 0) {
      c = targetContext;
      width = targetWidth;
      height = targetHeight;
    } else {
      const target = ensureHudCanvas(output);
      if (!target) return false;
      c = target.ctx;
      width = target.width;
      height = target.height;
      c.clearRect(0, 0, width, height);
    }

    const match = snapshot.match;
    const layout = getActiveHudLayout();
    const mapping = getActiveProjectionMapping();
    const activeRemap = typeof remapPoint === "function" ? remapPoint : mapping?.remapPoint;

    let pixelCorners;
    let boardPoly = null;
    let dashMetrics = null;
    if (output) {
      // Output / SSR: map board-normalized HUD corners 1:1 through the active projection warp!
      const boardAspect = getBoardAspect(board, width, height);
      const boardCorners = computeXenoHudBoardCorners(layout, boardAspect);
      const projCorners = projectXenoHudCorners(boardCorners, activeRemap);
      pixelCorners = projCorners.map(([px, py]) => [px * width, py * height]);
      const rawBoardCorners = [[0, 0], [1, 0], [1, 1], [0, 1]];
      boardPoly = projectXenoHudCorners(rawBoardCorners, activeRemap).map(([px, py]) => [px * width, py * height]);
    } else {
      // Dashboard: render in exact 1:1 board-relative pixels anchored to #stage!
      const m = getDashboardBoardRect();
      if (!m) return false;
      dashMetrics = m;
      boardPoly = [
        [m.boardX, m.boardY],
        [m.boardX + m.boardW, m.boardY],
        [m.boardX + m.boardW, m.boardY + m.boardH],
        [m.boardX, m.boardY + m.boardH],
      ];
      const key = `${m.boardX.toFixed(1)}|${m.boardY.toFixed(1)}|${m.boardW.toFixed(1)}|${m.boardH.toFixed(1)}`;
      if (key !== lastBoardMetricsKey) {
        lastBoardMetricsKey = key;
        for (const fn of boardMetricsListeners) {
          try { fn(m); } catch {}
        }
      }
      // Show subtle projector throw boundary while dragging or editing position when a mapping is active
      if ((positionEditMode || draggingLayout) && mapping?.hasGridDisplacements?.() && typeof activeRemap === "function") {
        const projPoly = computeProjectorBoardBounds(activeRemap).polygon;
        if (projPoly.length === 4) {
          const pts = projPoly.map(([u, v]) => [m.boardX + u * m.boardW, m.boardY + v * m.boardH]);
          c.save();
          c.strokeStyle = "rgba(56, 232, 255, 0.42)";
          c.lineWidth = 1.5;
          c.setLineDash([7, 5]);
          c.beginPath();
          c.moveTo(pts[0][0], pts[0][1]);
          for (let i = 1; i < pts.length; i++) c.lineTo(pts[i][0], pts[i][1]);
          c.closePath();
          c.stroke();
          c.setLineDash([]);
          const labelX = Math.max(8, Math.min(width - 120, Math.min(...pts.map(p => p[0])) + 8));
          const labelY = Math.max(16, Math.min(height - 10, Math.min(...pts.map(p => p[1])) + 14));
          c.fillStyle = "rgba(56, 232, 255, 0.78)";
          c.font = "bold 10px monospace";
          c.textAlign = "left";
          c.textBaseline = "top";
          c.fillText("PROJECTOR AREA", labelX, labelY);
          c.restore();
        }
      }
      const boardCorners = computeXenoHudBoardCorners(layout, m.boardAspect);
      pixelCorners = boardCorners.map(([u, v]) => [m.boardX + u * m.boardW, m.boardY + v * m.boardH]);
    }

    // Track off-board focus fade & draw ONLY off-board bio-iris locks outside the game board & HUD!
    const hudDt = lastHudFrameNow > 0 ? Math.min(80, Math.max(4, now - lastHudFrameNow)) : 16;
    lastHudFrameNow = now;
    const wantTableScan = Boolean(
      snapshot?.config?.boardHighlights?.enabled !== false
      && (match.phase === "scanning" || match.phase === "thinking"),
    );
    tableScanAlpha = wantTableScan
      ? Math.min(1, tableScanAlpha + hudDt / 420)
      : Math.max(0, tableScanAlpha - hudDt / 450);
    if (wantTableScan && match.scanFocus) {
      lastScanFocus = match.scanFocus;
    }
    if (tableScanAlpha > 0.005) {
      const scanEase = tableScanAlpha * tableScanAlpha * (3 - 2 * tableScanAlpha);
      drawOffBoardScanFocusLayer(c, width, height, {
        now,
        alpha: scanEase,
        hudPixelCorners: pixelCorners,
        boardPoly,
        scanFocus: wantTableScan ? (match.scanFocus ?? lastScanFocus) : lastScanFocus,
        output,
        dashMetrics,
        remapPoint: activeRemap,
      });
    }

    const [pTL, pTR, pBR, pBL] = pixelCorners;
    const vx = ((pTR[0] - pTL[0]) + (pBR[0] - pBL[0])) / 2;
    const vy = ((pTR[1] - pTL[1]) + (pBR[1] - pBL[1])) / 2;
    const ux = ((pBL[0] - pTL[0]) + (pBR[0] - pTR[0])) / 2;
    const uy = ((pBL[1] - pTL[1]) + (pBR[1] - pTR[1])) / 2;
    const pw = Math.max(80, Math.hypot(vx, vy));
    const ph = Math.max(80, Math.hypot(ux, uy));
    if (!Number.isFinite(pw) || !Number.isFinite(ph) || pw < 20 || ph < 20) return false;
    const pcx = (pTL[0] + pTR[0] + pBR[0] + pBL[0]) / 4;
    const pcy = (pTL[1] + pTR[1] + pBR[1] + pBL[1]) / 4;
    const ox = pcx - (vx + ux) / 2;
    const oy = pcy - (vy + uy) / 2;

    const palette = phasePalette(match.phase);
    const pulse = 0.5 + 0.5 * Math.sin(now * 0.0045);

    c.save();
    try {
      c.transform(vx / pw, vy / pw, ux / ph, uy / ph, ox, oy);

      // Outer bio-metallic frame — pure #000000 interior so the beamer emits ZERO milky wash on white tables!
      drawChamferedRect(c, 0, 0, pw, ph, 14);
      c.fillStyle = "#000000";
      c.fill();
      c.strokeStyle = palette.accent;
      c.lineWidth = positionEditMode ? 3 : 2.2;
      c.stroke();

      // Compact Header bar
      const headerH = Math.max(16, Math.min(34, ph * 0.062));
      c.fillStyle = "#000000";
      c.fillRect(3, 3, pw - 6, headerH);
      c.fillStyle = palette.accent;
      c.fillRect(3, 3 + headerH - 2, pw - 6, 2);

      const fHead = Math.max(7, Math.min(15, Math.round(pw * 0.042)));
      // Phase badge on right (compact on tiny Dashboard previews)
      const fBadge = Math.max(6, fHead - 2);
      c.font = `bold ${fBadge}px monospace`;
      const badgeW = Math.min(pw * 0.44, c.measureText(palette.label).width + Math.max(6, fBadge));
      const badgeH = headerH * 0.68;
      const bx = pw - badgeW - Math.max(5, pw * 0.025);
      const by = 3 + (headerH - badgeH) / 2;

      c.font = `bold ${fHead}px monospace`;
      c.fillStyle = "#ffffff";
      c.textAlign = "left";
      c.textBaseline = "middle";
      const titleMaxW = Math.max(24, bx - 12);
      c.fillText(`INTRUDER HIVE · R${match.round}`, Math.max(6, pw * 0.028), 3 + headerH / 2, titleMaxW);

      c.font = `bold ${fBadge}px monospace`;
      c.fillStyle = palette.glow;
      c.fillRect(bx, by, badgeW, badgeH);
      c.strokeStyle = palette.accent;
      c.lineWidth = 1.2;
      c.strokeRect(bx, by, badgeW, badgeH);
      c.fillStyle = "#ffffff";
      c.textAlign = "center";
      c.fillText(palette.label, bx + badgeW / 2, by + badgeH / 2 + 0.5, badgeW - 4);

      // Main Card Stage area (maximizes card legibility on 1080p!)
      const pad = Math.max(5, pw * 0.022);
      const stageY = headerH + 6;
      const tp = layout.triggerPad;
      const padX = tp.x * pw;
      const padY = tp.y * ph;
      const padW = tp.width * pw;
      const padH = tp.height * ph;
      const stageH = Math.max(76, padY - stageY - 6);
      const stageW = pw - pad * 2;

      if (match.phase === "card_scan") {
        drawCardScannerStage(c, pad, stageY, stageW, stageH, match, now, pulse);
      } else if (match.phase === "active_play" || match.phase === "passed") {
        drawPlayedCardStage(c, pad, stageY, stageW, stageH, match, now, palette, pulse);
      } else {
        drawStandbyCardStage(c, pad, stageY, stageW, stageH, match, palette, now);
      }

      // Bottom row: Left = Larger Public Hand/Deck/Discard info.
      // When Marker Trigger Pad is enabled (default), ALWAYS draw the SINGLE calibrated Red Cube Pad
      // (no fragile second slide-to-scan pad — same pad handles Turn, Card Scan, and Executed!);
      // when disabled, omit the Marker Pad area completely and give Hand/Discard 100% of the HUD width!
      const markerPadEnabled = snapshot?.config?.triggerZone?.cameraEnabled !== false;
      const infoX = pad;
      const infoY = padY;
      if (!markerPadEnabled) {
        drawPublicHandAndDiscard(c, infoX, infoY, pw - pad * 2, padH, match);
      } else {
        const infoW = Math.max(60, padX - pad * 1.5);
        drawPublicHandAndDiscard(c, infoX, infoY, infoW, padH, match);
        drawTriggerPad(c, padX, padY, padW, padH, match, palette, pulse);
      }

      // Position-edit overlay indicator on dashboard
      if (positionEditMode && !output) {
        c.strokeStyle = "#38e8ff";
        c.lineWidth = 2;
        c.setLineDash([8, 6]);
        c.strokeRect(-2, -2, pw + 4, ph + 4);
        c.setLineDash([]);
        c.fillStyle = "#38e8ff";
        c.font = "bold 12px monospace";
        c.textAlign = "center";
        c.fillText("DRAG / RESIZE IN DASHBOARD", pw / 2, -10);
      }
    } finally {
      c.restore();
    }
    return true;
  }

  return {
    applySnapshot,
    subscribe,
    getSnapshot,
    isHudActive,
    getActiveHudLayout,
    getDashboardBoardRect,
    getDashboardScreenRect,
    getTableMarginRequirement,
    onDashboardBoardMetrics,
    setPositionEditMode,
    setDragging,
    setLocalLayoutOverride,
    drawBoardHighlights,
    drawProjectorHud,
    getCardScannerSubRect,
  };
}

const controller = createXenoHudController();
window.TT_BEAMER_XENO_HUD = controller;
window.TT_BEAMER_XENO_AI = {
  applySnapshot: controller.applySnapshot,
  subscribe: controller.subscribe,
  getSnapshot: controller.getSnapshot,
};

export default controller;
