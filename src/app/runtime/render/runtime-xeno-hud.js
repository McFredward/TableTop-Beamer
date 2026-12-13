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

  // Compute smooth cycling lock-on alpha [0..1] for off-board tabletop spots (player character boards, etc.)
  // so 1–2 spots quietly lock on for ~2.9s each with an organic cross-fade during scanning/thinking.
  function computeOffBoardSpotAlphas(spots, now) {
    const spotAlphas = new Map();
    if (!Array.isArray(spots) || !spots.length) return spotAlphas;
    if (spots.length === 1) {
      // Single off-board target: breathe smoothly while locked on without empty gaps
      const w = Number.isFinite(spots[0]?.weight) ? (0.78 + 0.22 * spots[0].weight) : 1;
      spotAlphas.set(spots[0].id, w);
      return spotAlphas;
    }

    const t = now * 0.001;
    const slotDuration = 2.9;
    const activeWindow = spots.length >= 3 ? 1.38 : 1.24;
    const totalCycle = Math.max(slotDuration, spots.length * slotDuration);

    for (let i = 0; i < spots.length; i++) {
      const centerT = (i + 0.5) * slotDuration;
      const dist = Math.abs(((t % totalCycle) - centerT + totalCycle * 1.5) % totalCycle - totalCycle * 0.5);
      const halfSpan = (slotDuration * activeWindow) * 0.5;
      if (dist >= halfSpan) continue;
      const norm = 1 - dist / halfSpan;
      const env = Math.min(1, norm * 2.3);
      const smooth = env * env * (3 - 2 * env);
      const weight = Number.isFinite(spots[i]?.weight) ? (0.75 + 0.25 * spots[i].weight) : 1;
      spotAlphas.set(spots[i].id, Math.max(0, Math.min(1, smooth * weight)));
    }
    return spotAlphas;
  }

  // Distinct Nemesis Bio-Optical Iris / Motion-Tracker Lock animation for interesting OFF-BOARD tabletop
  // spots (e.g. player character boards) — organic dual counter-rotating optical iris rings, soft perimeter
  // aura, sweeping radar shimmer, and expanding heartbeat bio-sonar ripple (strictly NO boxy UI frame & NO text!).
  function drawOffBoardBioIrisLock(c, cx, cy, w, h, now, alpha) {
    if (alpha <= 0.015 || !(w > 12 && h > 12)) return;
    const t = now * 0.001;
    const lockScale = 1 + (1 - Math.min(1, alpha * 1.2)) * 0.24;
    const rx = Math.max(38, w * 0.52) * lockScale;
    const ry = Math.max(38, h * 0.52) * lockScale;
    const rMean = (rx + ry) * 0.5;
    const aspectY = ry / Math.max(1, rx);
    const breath = 0.5 + 0.5 * Math.sin(t * 4.4 + cx * 0.012);

    c.save();
    c.globalAlpha = Math.max(0, Math.min(1, alpha));
    c.translate(cx, cy);
    try {
      // Work in normalized circular space scaled smoothly to match the player board's proportions
      c.scale(1, aspectY);

      // 1. Expanding heartbeat bio-sonar ripple (concentrated crimson-amber wave fading to #000000)
      for (let p = 0; p < 2; p++) {
        const phase = (t * 0.46 + p * 0.5 + cx * 0.001) % 1;
        const rippleR = rx * (0.86 + phase * 0.52);
        const rippleAlpha = Math.pow(1 - phase, 1.65) * 0.52;
        if (rippleAlpha > 0.012) {
          c.strokeStyle = p === 0
            ? `rgba(255, 58, 86, ${rippleAlpha})`
            : `rgba(255, 128, 62, ${rippleAlpha * 0.78})`;
          c.lineWidth = Math.max(1.4, (1 - phase) * 2.8);
          c.beginPath();
          c.arc(0, 0, rippleR, 0, Math.PI * 2);
          c.stroke();
        }
      }

      // 2. Soft perimeter glow ring (hollow center so the physical character board stays 100% legible!)
      const haloGrad = c.createRadialGradient(0, 0, rx * 0.58, 0, 0, rx * 1.14);
      haloGrad.addColorStop(0, "rgba(255, 36, 68, 0)");
      haloGrad.addColorStop(0.68, `rgba(255, 42, 74, ${0.14 + 0.08 * breath})`);
      haloGrad.addColorStop(0.84, `rgba(255, 118, 56, ${0.16 + 0.08 * breath})`);
      haloGrad.addColorStop(1, "rgba(255, 36, 68, 0)");
      c.fillStyle = haloGrad;
      c.beginPath();
      c.arc(0, 0, rx * 1.14, 0, Math.PI * 2);
      c.fill();

      // 3. Delicate rotating bio-radar shimmer wedge grazing along the ring interior
      const sweepAngle = t * 1.35 + cy * 0.01;
      const wedgeSteps = 8;
      const wedgeSpan = 0.88;
      for (let s = 0; s < wedgeSteps; s++) {
        const f0 = s / wedgeSteps;
        const f1 = (s + 1) / wedgeSteps;
        const a0 = sweepAngle - wedgeSpan * (1 - f0);
        const a1 = sweepAngle - wedgeSpan * (1 - f1);
        c.strokeStyle = `rgba(255, 120, 96, ${0.06 + 0.34 * f1 * f1})`;
        c.lineWidth = Math.max(3, rMean * 0.075);
        c.beginPath();
        c.arc(0, 0, rx * 0.89, a0, a1);
        c.stroke();
      }

      // 4. Outer segmented predator-iris arcs (3 curved arcs rotating slowly clockwise)
      const outerRot = t * 0.42;
      const outerSpan = (Math.PI * 2) / 3;
      const arcLen = outerSpan * 0.56;
      const drawIrisArcs = (stroke, lineW, blur, radius) => {
        c.strokeStyle = stroke;
        c.lineWidth = lineW;
        c.lineCap = "round";
        c.shadowColor = "#ff2448";
        c.shadowBlur = blur;
        for (let k = 0; k < 3; k++) {
          const start = outerRot + k * outerSpan;
          c.beginPath();
          c.arc(0, 0, radius, start, start + arcLen);
          c.stroke();
        }
      };
      drawIrisArcs("#ff2e52", Math.max(2.6, rMean * 0.026), 16, rx);
      drawIrisArcs("#ffd9e2", 1.2, 4, rx);
      c.shadowBlur = 0;

      // 5. Inner counter-rotating fine dashed bio-telemetry ring (warm amber-crimson)
      const innerRot = -t * 0.62;
      c.save();
      c.rotate(innerRot);
      c.strokeStyle = `rgba(255, 146, 86, ${0.55 + 0.25 * breath})`;
      c.lineWidth = Math.max(1.3, rMean * 0.012);
      const dashLen = Math.max(6, rx * 0.12);
      c.setLineDash([dashLen, dashLen * 0.72]);
      c.beginPath();
      c.arc(0, 0, rx * 0.82, 0, Math.PI * 2);
      c.stroke();
      c.setLineDash([]);
      c.restore();

      // 6. Four fine orbital precision needles pointing inward from N/E/S/W + tiny glowing pinpoints
      const needleOuter = rx * 1.11;
      const needleInner = rx * 0.90;
      c.strokeStyle = `rgba(255, 198, 210, ${0.72 + 0.24 * breath})`;
      c.lineWidth = 1.6;
      c.beginPath();
      for (let q = 0; q < 4; q++) {
        const ang = (q * Math.PI) / 2;
        const ca = Math.cos(ang);
        const sa = Math.sin(ang);
        c.moveTo(ca * needleOuter, sa * needleOuter);
        c.lineTo(ca * needleInner, sa * needleInner);
      }
      c.stroke();

      c.fillStyle = "#ffe8ee";
      c.shadowColor = "#ff3b5c";
      c.shadowBlur = 8;
      for (let q = 0; q < 4; q++) {
        const ang = (q * Math.PI) / 2;
        c.beginPath();
        c.arc(Math.cos(ang) * needleInner, Math.sin(ang) * needleInner, 2.2, 0, Math.PI * 2);
        c.fill();
      }
      c.shadowBlur = 0;
    } finally {
      c.restore();
    }
  }

  // Matching directional bio-sonar pulse arc on the nearest projector edge when an interesting
  // off-board player board sits just outside the physical projector throw!
  function drawOffProjectorBioEdgePulse(c, width, height, targetX, targetY, now, alpha) {
    if (alpha <= 0.015) return;
    const cx = width * 0.5;
    const cy = height * 0.5;
    const dx = targetX - cx;
    const dy = targetY - cy;
    const len = Math.hypot(dx, dy);
    if (len < 1) return;

    const inset = Math.max(18, Math.min(34, Math.min(width, height) * 0.028));
    const halfW = Math.max(10, cx - inset);
    const halfH = Math.max(10, cy - inset);
    const tx = Math.abs(dx) > 1e-5 ? halfW / Math.abs(dx) : Infinity;
    const ty = Math.abs(dy) > 1e-5 ? halfH / Math.abs(dy) : Infinity;
    const scale = Math.min(tx, ty);
    const ex = cx + dx * scale;
    const ey = cy + dy * scale;
    const angle = Math.atan2(dy, dx);
    const t = now * 0.001;
    const pulse = 0.5 + 0.5 * Math.sin(t * 5.2);

    c.save();
    c.globalAlpha = Math.max(0, Math.min(1, alpha));
    c.translate(ex, ey);
    c.rotate(angle);
    try {
      const arcR = Math.max(26, Math.min(48, Math.min(width, height) * 0.044));

      // Two soft outward-expanding bio-sonar arcs radiating past the projector edge
      for (let w = 0; w < 2; w++) {
        const phase = (t * 0.68 + w * 0.5) % 1;
        const r = arcR * (0.65 + phase * 0.85);
        const a = Math.pow(1 - phase, 1.5) * 0.72;
        c.strokeStyle = w === 0 ? `rgba(255, 48, 82, ${a})` : `rgba(255, 136, 68, ${a * 0.85})`;
        c.lineWidth = Math.max(1.5, (1 - phase) * 3.2);
        c.beginPath();
        c.arc(-arcR * 0.55, 0, r, -0.78, 0.78);
        c.stroke();
      }

      // Crisp inner glowing bio-iris edge arc
      c.strokeStyle = "#ff2e52";
      c.lineWidth = 3.0;
      c.lineCap = "round";
      c.shadowColor = "#ff1e42";
      c.shadowBlur = 16;
      c.beginPath();
      c.arc(-arcR * 0.55, 0, arcR * (0.88 + 0.09 * pulse), -0.62, 0.62);
      c.stroke();

      c.strokeStyle = "#ffe8ee";
      c.lineWidth = 1.3;
      c.shadowBlur = 5;
      c.beginPath();
      c.arc(-arcR * 0.55, 0, arcR * (0.88 + 0.09 * pulse), -0.48, 0.48);
      c.stroke();

      // Subtle glowing pinpoint anchor dot
      c.fillStyle = "#ff9a62";
      c.beginPath();
      c.arc(arcR * 0.14, 0, 2.8, 0, Math.PI * 2);
      c.fill();
      c.shadowBlur = 0;
    } finally {
      c.restore();
    }
  }

  // Off-board dynamic tabletop focus layer ONLY (keeps the main game board untouched for its classic
  // board-only scanning sweep, and strictly masks out both the game board and the Xeno Hive HUD / Trigger Pad!).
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
    const spots = Array.isArray(scanFocus?.tableSpots) ? scanFocus.tableSpots : [];
    if (alpha <= 0.005 || !spots.length) return;
    c.save();
    try {
      // Strict exclusion mask: keep both the Xeno Hive HUD (+10px) AND the main game board clear
      // so off-board bio-iris animations NEVER bleed onto the board or Trigger Pad!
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

      const spotAlphas = computeOffBoardSpotAlphas(spots, now);
      for (const spot of spots) {
        const spotA = (spotAlphas.get(spot.id) ?? 0) * alpha;
        if (spotA <= 0.015) continue;

        let tx = null;
        let ty = null;
        let tw = null;
        let th = null;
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

        if (!Number.isFinite(tx) || !Number.isFinite(ty)) continue;
        const isOutsideCanvas = spot.offProjector
          || tx < 16 || tx > width - 16
          || ty < 16 || ty > height - 16;

        if (isOutsideCanvas) {
          drawOffProjectorBioEdgePulse(c, width, height, tx, ty, now, spotA);
        } else {
          drawOffBoardBioIrisLock(c, tx, ty, tw, th, now, spotA);
        }
      }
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

  function drawFullBoardScanningSweep(c, width, height, now, alpha = 1, { includeDarkVeil = true } = {}) {
    const t = now * 0.001;
    // Continuous crimson scanner sweep across the ENTIRE table / board
    const progress = ((t * 0.42) % 1.28) - 0.14;
    const beamX = progress * width;
    const trailW = Math.max(90, width * 0.20);

    c.save();
    c.globalAlpha = Math.max(0, Math.min(1, alpha));
    try {
      if (includeDarkVeil) {
        // Subtle dark veil on the board so the crimson beam & reticles pop dramatically over running animations
        c.fillStyle = "rgba(0, 0, 0, 0.34)";
        c.fillRect(0, 0, width, height);
      }

      // Trailing crimson holographic wash behind the moving laser
      const grad = c.createLinearGradient(beamX - trailW, 0, beamX + trailW * 0.18, 0);
      grad.addColorStop(0, "rgba(255, 18, 48, 0)");
      grad.addColorStop(0.55, "rgba(255, 22, 54, 0.18)");
      grad.addColorStop(0.86, "rgba(255, 34, 68, 0.52)");
      grad.addColorStop(0.95, "rgba(255, 190, 200, 0.85)");
      grad.addColorStop(1, "rgba(255, 34, 68, 0)");
      c.fillStyle = grad;
      c.fillRect(beamX - trailW, 0, trailW * 1.18, height);

      // Razor-sharp glowing laser core line
      c.strokeStyle = "#ff2a4a";
      c.lineWidth = Math.max(4, width * 0.0045);
      c.shadowColor = "#ff1e42";
      c.shadowBlur = 24;
      c.beginPath();
      c.moveTo(beamX, 0);
      c.lineTo(beamX, height);
      c.stroke();

      c.strokeStyle = "#ffe5ea";
      c.lineWidth = Math.max(1.5, width * 0.0015);
      c.shadowBlur = 8;
      c.beginPath();
      c.moveTo(beamX, 0);
      c.lineTo(beamX, height);
      c.stroke();
      c.shadowBlur = 0;

      // Subtle telemetry scan ticks trailing inside the beam
      const tickStep = Math.max(36, Math.round(height / 16));
      c.strokeStyle = "rgba(255, 95, 120, 0.45)";
      c.lineWidth = 1.5;
      for (let y = tickStep * 0.5; y < height; y += tickStep) {
        const len = 10 + 14 * (0.5 + 0.5 * Math.sin(t * 7 + y * 0.08));
        c.beginPath();
        c.moveTo(beamX - len, y);
        c.lineTo(beamX - 2, y);
        c.stroke();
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
      // Classic board-only crimson scanning sweep across the game board (unchanged!)
      drawFullBoardScanningSweep(c, width, height, now, scanEase);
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

  function drawCubePadBox(c, padX, padY, padW, padH, { topLabel, subLabel, accentColor, showCubeIcon = true, pulse = 0 } = {}) {
    // CRITICAL FOR CAMERA VISION ON WHITE TABLES:
    // 1. Inner drop square is STRICTLY #000000 (zero projected light) with STATIC neutral white corner ticks
    //    that NEVER change color across phases -> removing the red cube always drops score back to ~0.00!
    // 2. All colored text labels & the 3D red cube icon sit STRICTLY in the top/bottom strips OUTSIDE
    //    the center -0.22 CV ROI!
    c.fillStyle = "#000000";
    c.fillRect(padX, padY, padW, padH);

    const f1 = Math.max(6, Math.min(11, Math.round(padW * 0.115)));
    const topH = Math.max(12, Math.min(20, padH * 0.19));
    const botH = Math.max(10, Math.min(16, padH * 0.14));

    // Top header strip with monochrome cyan 3D cube icon + phase prompt (zero red channels!)
    const padAccent = accentColor || "#38bdf8";
    const iconSz = showCubeIcon ? Math.max(8, Math.min(14, topH * 0.72)) : 0;
    c.font = `bold ${f1}px monospace`;
    c.fillStyle = padAccent;
    c.textBaseline = "middle";
    if (showCubeIcon) {
      const tw = Math.min(padW - iconSz - 8, c.measureText(topLabel).width);
      const startX = padX + (padW - (iconSz + 4 + tw)) / 2;
      drawRedCubeIcon(c, startX + iconSz * 0.5, padY + topH * 0.52, iconSz);
      c.textAlign = "left";
      c.fillText(topLabel, startX + iconSz + 4, padY + topH * 0.54, Math.max(16, padW - iconSz - 8));
    } else {
      c.textAlign = "center";
      c.fillText(topLabel, padX + padW / 2, padY + topH * 0.54, Math.max(18, padW - 6));
    }

    // Static neutral corner brackets framing the pure-#000000 drop interior
    const ix = padX + 3;
    const iy = padY + topH + 1;
    const iw = Math.max(12, padW - 6);
    const ih = Math.max(12, padH - topH - botH - 2);
    const corner = Math.min(iw, ih) * 0.24;
    c.strokeStyle = "rgba(205, 228, 244, 0.76)";
    c.lineWidth = Math.max(1.8, Math.min(iw, ih) * 0.032);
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
      // Show the chosen Event or Attack card FULL-SIZE & centered (2x+ larger on 1080p beamers!)
      const kindTag = play.cardScan.kind === "attack" ? "ATTACK" : (card?.specialEffectName || "EVENT");
      const slotTag = `▶ ${kindTag} · CHOSEN SLOT ${play.cardScan.chosenSlotIndex}`;
      c.fillStyle = "rgba(255, 138, 41, 0.22)";
      c.strokeStyle = "#ff9a2e";
      c.lineWidth = 1.5;
      c.fillRect(sx, sy, sw, badgeStripH - 2);
      c.strokeRect(sx, sy, sw, badgeStripH - 2);
      c.fillStyle = "#ffd6a0";
      c.font = `bold ${Math.max(10, Math.min(14, Math.round(sw * 0.042)))}px system-ui, sans-serif`;
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.fillText(slotTag, sx + sw / 2, sy + (badgeStripH - 2) / 2, sw - 10);

      const scanImg = getCachedImage(play.cardScan.chosenCardImageRef);
      if (scanImg) {
        c.drawImage(scanImg, cardX, cardY, cardW, cardH);
      } else {
        c.fillStyle = "#161b26";
        c.fillRect(cardX, cardY, cardW, cardH);
      }
      c.strokeStyle = "#ff9a2e";
      c.lineWidth = Math.max(2.5, cardW * 0.014);
      c.shadowColor = "rgba(255, 154, 46, 0.55)";
      c.shadowBlur = 10 + 6 * pulse;
      c.strokeRect(cardX, cardY, cardW, cardH);
      c.shadowBlur = 0;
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
    const isAttack = scan.kind === "attack";
    const title = isAttack
      ? `DRAW ${scan.slotCount} ATTACK CARDS · PLACE BELOW`
      : "PLANNING · PLACE 3 EVENT CARDS BELOW";

    // Pure #000000 background & slot interiors so ZERO projector glare washes out physical cards!
    c.fillStyle = "#000000";
    c.fillRect(sx, sy, sw, sh);
    c.strokeStyle = "#ff8a2e";
    c.lineWidth = 2;
    c.strokeRect(sx, sy, sw, sh);

    const fTitle = Math.max(8, Math.min(13, Math.round(sw * 0.036)));
    c.font = `bold ${fTitle}px monospace`;
    c.fillStyle = "#ffbe6b";
    c.textAlign = "center";
    c.textBaseline = "top";
    c.fillText(title, sx + sw / 2, sy + 6, sw - 12);

    const slotCount = scan.slotCount || 3;
    const gap = Math.max(6, sw * 0.024);
    const slotLabelH = Math.max(12, Math.min(18, Math.round(sw * 0.044)));
    const topPad = fTitle + 12 + slotLabelH;
    const footerH = fTitle + 10;
    const slotW = (sw - gap * (slotCount + 1)) / slotCount;
    const slotH = Math.min(sh - topPad - footerH, slotW * (628 / 450));
    const slotY = sy + topPad + Math.max(0, (sh - topPad - footerH - slotH) / 2);

    for (let i = 0; i < slotCount; i++) {
      const x = sx + gap + i * (slotW + gap);
      // Label STRICTLY ABOVE each card slot — never projected across card artwork/title!
      c.fillStyle = "#ffaa4c";
      c.font = `bold ${Math.max(8, Math.min(13, Math.round(slotW * 0.14)))}px monospace`;
      c.textAlign = "center";
      c.textBaseline = "bottom";
      c.fillText(`SLOT ${i}`, x + slotW / 2, slotY - 3, slotW);

      // Strictly #000000 unlit slot interior for studio-clean 4K camera capture
      c.fillStyle = "#000000";
      c.fillRect(x, slotY, slotW, slotH);
      c.strokeStyle = scan.status === "scanning"
        ? `rgba(255, 195, 70, ${0.65 + 0.35 * pulse})`
        : "rgba(255, 132, 46, 0.92)";
      c.lineWidth = 2;
      c.strokeRect(x, slotY, slotW, slotH);
    }

    c.fillStyle = scan.lastWarning ? "#ffbd59" : "rgba(255, 225, 190, 0.9)";
    c.font = `600 ${Math.max(7, fTitle - 2)}px monospace`;
    c.textAlign = "center";
    c.textBaseline = "bottom";
    const markerPadEnabled = snapshot?.config?.triggerZone?.cameraEnabled !== false;
    const scanGate = scan.padGate || (match.triggerPad?.state === "occupied" ? "remove_to_scan" : "ready_to_scan");
    const isRemoveToScan = scanGate === "remove_to_scan" || scanGate === "awaiting_clear";
    const scanPrompt = scan.status === "scanning"
      ? "IDENTIFYING CARDS VIA 4K CAMERA..."
      : scan.lastWarning
        ? (markerPadEnabled
            ? (isRemoveToScan ? "NO CARDS SEEN · LAY CARDS & REMOVE CUBE TO SCAN" : "NO CARDS SEEN · LAY CARDS & DROP CUBE TO SCAN")
            : "NO CARDS SEEN · PLACE CARDS & CLICK SCAN CARDS")
        : (markerPadEnabled
            ? (isRemoveToScan ? "LAY CARDS FACE-UP · REMOVE RED CUBE TO SCAN" : "LAY CARDS FACE-UP · DROP RED CUBE ON PAD TO SCAN")
            : "LAY FACE-UP · CLICK SCAN CARDS IN DASHBOARD");
    c.fillText(scanPrompt, sx + sw / 2, sy + sh - 4, sw - 12);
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
    const topLabel = isBusyScan
      ? (match.phase === "thinking"
          ? (hasScoutLock ? "HIVE MIND · TABLE LOCK" : "HIVE MIND THINKING...")
          : "SCANNING FULL TABLE...")
      : isError
        ? "AI ERROR"
        : lastUsed
          ? `LAST USED CARD · DISCARD (${disc.length})`
          : `HIVE DECK READY · HAND ${match.handCount}/${match.handLimit}`;
    c.fillStyle = isBusyScan ? "#ff4460" : isError ? "#ff7755" : "#ffd6a0";
    c.font = `bold ${Math.max(8, Math.min(13, Math.round(sw * 0.04)))}px monospace`;
    c.textAlign = "center";
    c.textBaseline = "top";
    c.fillText(topLabel, sx + sw / 2, sy + 4, sw - 8);

    // Large centered card (Last Used Card from Discard, or Action Card Back before Turn 1)
    c.save();
    c.imageSmoothingEnabled = true;
    c.imageSmoothingQuality = "high";
    const img = getCachedImage(lastUsed?.imageRef || match.cardBackRef || INTRUDER_ACTION_CARD_BACK);
    if (img) {
      c.drawImage(img, cardX, cardY, cardW, cardH);
    } else {
      c.fillStyle = "#080c12";
      c.fillRect(cardX, cardY, cardW, cardH);
    }
    c.strokeStyle = isBusyScan ? "#ff2a4a" : lastUsed ? "#ff6b86" : palette.accent;
    c.lineWidth = Math.max(2, cardW * 0.012);
    c.strokeRect(cardX, cardY, cardW, cardH);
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
        : match.phase === "passed"
          ? (markerPadEnabled ? "PASSED · DROP CUBE TO START NEXT ROUND" : "PASSED · TRIGGER NEXT ROUND IN DASHBOARD")
          : lastUsed
            ? `${lastUsed.specialEffectName} · MOVE #${lastUsed.moveDirection} · ATK ${lastUsed.attackDrawCount}`
            : (markerPadEnabled ? "DROP RED CUBE ON PAD FOR INTRUDER TURN" : "READY · TRIGGER INTRUDER TURN IN DASHBOARD");

    c.fillStyle = isError ? "#ff7755" : "#f1f5f9";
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
