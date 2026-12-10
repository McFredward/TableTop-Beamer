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
  return { x: 0.03, y: 0.12, width: 0.94, height: 0.59 };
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

function wrapTextLines(c, text, maxWidth, maxLines = 4) {
  const words = String(text || "").split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const w of words) {
    const candidate = line ? `${line} ${w}` : w;
    if (c.measureText(candidate).width <= maxWidth) {
      line = candidate;
    } else {
      if (line) lines.push(line);
      line = w;
      if (lines.length >= maxLines - 1) break;
    }
  }
  if (line && lines.length < maxLines) lines.push(line);
  return lines;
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
      return { accent: "#ff2644", glow: "rgba(255, 38, 68, 0.50)", label: "XENO ACTION" };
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

  function drawBoardHighlights(c, board, { width, height, now = performance.now() } = {}) {
    if (!snapshot?.enabled || !snapshot?.config?.boardHighlights?.enabled) return;
    const match = snapshot.match;
    if (!match || !board || match.boardId !== board.id) return;
    const highlights = match.activePlay?.highlights;
    if (!highlights || (!highlights.rooms?.length && !highlights.corridors?.length)) return;

    const rooms = board.rooms ?? [];
    const findRoomByName = (name, preferredId = null) =>
      (preferredId && rooms.find(r => r.id === preferredId))
      || rooms.find(r => r.name === name);

    const t = now * 0.001;
    const pulse = 0.5 + 0.5 * Math.sin(t * 5.2);

    c.save();
    try {
      // A) Draw Corridor movement paths first (under room badges)
      for (const corr of highlights.corridors ?? []) {
        const corrRoom = findRoomByName(corr.corridorName, corr.corridorRoomId);
        const fromRoom = findRoomByName(corr.from);
        const toRoom = findRoomByName(corr.to);
        const pFrom = roomCentroid(fromRoom, width, height);
        const pTo = roomCentroid(toRoom, width, height);

        if (corrRoom && traceRoomPoly(c, corrRoom, width, height)) {
          c.fillStyle = corr.breakDoor
            ? `rgba(255, 65, 35, ${0.28 + 0.22 * pulse})`
            : `rgba(255, 42, 74, ${0.22 + 0.20 * pulse})`;
          c.fill();
          c.strokeStyle = corr.breakDoor ? "#ff9233" : "#ff3b5c";
          c.lineWidth = Math.max(2.5, width * 0.003);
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
            c.strokeStyle = `rgba(255, 70, 95, ${0.65 + 0.3 * pulse})`;
            c.lineWidth = Math.max(3, width * 0.004);
            c.setLineDash([14, 10]);
            c.lineDashOffset = -t * 72;
            c.beginPath();
            c.moveTo(pFrom[0], pFrom[1]);
            c.lineTo(pTo[0], pTo[1]);
            c.stroke();
            c.setLineDash([]);

            // Flowing chevron arrows
            const chevronCount = Math.max(2, Math.min(5, Math.floor(dist / 65)));
            for (let i = 0; i < chevronCount; i++) {
              const frac = ((i / chevronCount) + ((t * 0.55) % 1)) % 1;
              if (frac < 0.14 || frac > 0.88) continue;
              const px = pFrom[0] + dx * frac;
              const py = pFrom[1] + dy * frac;
              const sz = Math.max(9, width * 0.011);
              c.save();
              c.translate(px, py);
              c.rotate(angle);
              c.strokeStyle = "#ffffff";
              c.lineWidth = Math.max(2.5, width * 0.0028);
              c.beginPath();
              c.moveTo(-sz * 0.65, -sz * 0.65);
              c.lineTo(sz * 0.45, 0);
              c.lineTo(-sz * 0.65, sz * 0.65);
              c.stroke();
              c.restore();
            }

            // Midpoint corridor badge (#1..#4 or DOOR BREACH)
            const mx = (pFrom[0] + pTo[0]) / 2;
            const my = (pFrom[1] + pTo[1]) / 2;
            const badgeText = corr.breakDoor ? "BREAK DOOR" : `#${corr.corridorNumber}`;
            const fontSize = Math.max(12, Math.round(width * 0.015));
            c.font = `bold ${fontSize}px monospace`;
            const tw = c.measureText(badgeText).width + 16;
            const th = fontSize + 10;
            c.fillStyle = corr.breakDoor ? "rgba(180, 35, 15, 0.94)" : "rgba(12, 16, 22, 0.92)";
            c.strokeStyle = corr.breakDoor ? "#ffcc33" : "#35f29c";
            c.lineWidth = 2;
            c.fillRect(mx - tw / 2, my - th / 2, tw, th);
            c.strokeRect(mx - tw / 2, my - th / 2, tw, th);
            c.fillStyle = "#ffffff";
            c.textAlign = "center";
            c.textBaseline = "middle";
            c.fillText(badgeText, mx, my + 1);
            c.restore();
          }
        }
      }

      // B) Draw Room highlights (source, destination, attack, pursuit, heal, metamorphosis)
      for (const item of highlights.rooms ?? []) {
        const room = findRoomByName(item.room);
        if (!room) continue;
        const center = roomCentroid(room, width, height);
        const role = item.role;

        let stroke = "#ff3355";
        let fill = `rgba(255, 38, 68, ${0.22 + 0.18 * pulse})`;
        if (role === "source") {
          stroke = "#ffb833";
          fill = `rgba(255, 184, 51, ${0.18 + 0.14 * pulse})`;
        } else if (role === "pursuit") {
          stroke = "#ffb833";
          fill = `rgba(255, 165, 35, ${0.22 + 0.18 * pulse})`;
        } else if (role === "heal") {
          stroke = "#28f094";
          fill = `rgba(40, 240, 148, ${0.22 + 0.16 * pulse})`;
        } else if (role === "metamorphosis") {
          stroke = "#d638ff";
          fill = `rgba(214, 56, 255, ${0.22 + 0.18 * pulse})`;
        }

        if (traceRoomPoly(c, room, width, height)) {
          c.fillStyle = fill;
          c.fill();
          c.strokeStyle = stroke;
          c.lineWidth = Math.max(3, width * 0.004);
          c.shadowColor = stroke;
          c.shadowBlur = 14 + 10 * pulse;
          c.stroke();
          c.shadowBlur = 0;
        }

        if (center) {
          const [cx, cy] = center;
          const rBase = Math.max(22, width * 0.028);

          // Attack reticle + animated crimson claw slashes
          if (role === "attack") {
            const ringR = rBase * (0.85 + 0.35 * ((t * 1.1) % 1));
            c.strokeStyle = `rgba(255, 45, 75, ${1 - ((t * 1.1) % 1)})`;
            c.lineWidth = 3;
            c.beginPath();
            c.arc(cx, cy, ringR, 0, Math.PI * 2);
            c.stroke();

            // Rotating target reticle
            c.save();
            c.translate(cx, cy);
            c.rotate(t * 0.9);
            c.strokeStyle = "#ff4460";
            c.lineWidth = 2.5;
            for (let k = 0; k < 4; k++) {
              c.rotate(Math.PI / 2);
              c.beginPath();
              c.moveTo(rBase * 0.45, 0);
              c.lineTo(rBase * 0.95, 0);
              c.stroke();
            }
            c.restore();

            // Organic triple claw slash
            c.save();
            c.strokeStyle = `rgba(255, 220, 225, ${0.55 + 0.45 * pulse})`;
            c.lineWidth = 3;
            for (const offset of [-10, 0, 10]) {
              c.beginPath();
              c.moveTo(cx - rBase * 0.55 + offset, cy - rBase * 0.55 - offset * 0.35);
              c.lineTo(cx + rBase * 0.55 + offset, cy + rBase * 0.55 - offset * 0.35);
              c.stroke();
            }
            c.restore();
          } else if (role === "pursuit" || role === "destination") {
            const wave = (t * 0.85) % 1;
            c.strokeStyle = role === "pursuit"
              ? `rgba(255, 190, 50, ${1 - wave})`
              : `rgba(255, 50, 80, ${1 - wave})`;
            c.lineWidth = 3;
            c.beginPath();
            c.arc(cx, cy, rBase * (0.4 + 0.95 * wave), 0, Math.PI * 2);
            c.stroke();
          }

          if (item.label) {
            const fontSize = Math.max(11, Math.round(width * 0.0125));
            c.font = `bold ${fontSize}px monospace`;
            const text = String(item.label).slice(0, 28);
            const tw = c.measureText(text).width + 14;
            const th = fontSize + 8;
            const ly = cy + rBase * 0.72;
            c.fillStyle = "rgba(8, 10, 15, 0.88)";
            c.strokeStyle = stroke;
            c.lineWidth = 1.5;
            c.fillRect(cx - tw / 2, ly - th / 2, tw, th);
            c.strokeRect(cx - tw / 2, ly - th / 2, tw, th);
            c.fillStyle = "#ffffff";
            c.textAlign = "center";
            c.textBaseline = "middle";
            c.fillText(text, cx, ly + 0.5);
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

  function drawTriggerPad(c, padX, padY, padW, padH, match, palette, pulse) {
    // CRITICAL FOR CAMERA VISION: Keep interior strictly static matte dark gray so
    // projector animation never perturbs camera occupancy baseline subtraction!
    const borderThick = Math.max(3, Math.min(padW, padH) * 0.035);
    c.fillStyle = "#11151b";
    c.fillRect(padX, padY, padW, padH);

    // Subtle static inner alignment crosshairs
    c.strokeStyle = "rgba(180, 200, 220, 0.14)";
    c.lineWidth = 1;
    c.beginPath();
    c.moveTo(padX + padW * 0.25, padY + padH * 0.5);
    c.lineTo(padX + padW * 0.75, padY + padH * 0.5);
    c.moveTo(padX + padW * 0.5, padY + padH * 0.25);
    c.lineTo(padX + padW * 0.5, padY + padH * 0.75);
    c.stroke();

    // Animated outer bezel & corner brackets ONLY (outside the inner CV sampling ROI!)
    const occupied = match.triggerPad?.state === "occupied";
    const isActivePlay = match.phase === "active_play" || (match.phase === "passed" && match.activePlay);
    const frameColor = isActivePlay
      ? "#ff3355"
      : match.phase === "card_scan"
        ? "#ff9a2e"
        : occupied
          ? "#f5b82e"
          : palette.accent;

    c.strokeStyle = frameColor;
    c.lineWidth = borderThick;
    c.globalAlpha = 0.65 + 0.35 * pulse;
    const corner = Math.min(padW, padH) * 0.22;
    const drawCorner = (x0, y0, sx, sy) => {
      c.beginPath();
      c.moveTo(x0, y0 + sy * corner);
      c.lineTo(x0, y0);
      c.lineTo(x0 + sx * corner, y0);
      c.stroke();
    };
    drawCorner(padX, padY, 1, 1);
    drawCorner(padX + padW, padY, -1, 1);
    drawCorner(padX + padW, padY + padH, -1, -1);
    drawCorner(padX, padY + padH, 1, -1);
    c.globalAlpha = 1;

    // Label strip above the static interior
    const promptText = isActivePlay
      ? "REMOVE MARKER"
      : match.phase === "card_scan"
        ? "PLACE MARKER"
        : (match.phase === "scanning" || match.phase === "thinking")
          ? "ANALYZING..."
          : "DROP MARKER";
    const subText = isActivePlay
      ? "WHEN EXECUTED"
      : match.phase === "card_scan"
        ? "TO SCAN CARDS"
        : match.phase === "passed"
          ? "NEXT ROUND"
          : "XENO TURN";

    const f1 = Math.max(6, Math.min(14, Math.round(padW * 0.088)));
    c.font = `bold ${f1}px monospace`;
    c.fillStyle = frameColor;
    c.textAlign = "center";
    c.textBaseline = "top";
    c.fillText(promptText, padX + padW / 2, padY + Math.max(3, padH * 0.04), Math.max(20, padW - 6));

    c.font = `600 ${Math.max(5.5, f1 - 2)}px monospace`;
    c.fillStyle = "rgba(215, 228, 240, 0.72)";
    c.textBaseline = "bottom";
    c.fillText(subText, padX + padW / 2, padY + padH - Math.max(3, padH * 0.04), Math.max(20, padW - 6));
  }

  function drawPlayedCardStage(c, sx, sy, sw, sh, match, now, palette, pulse) {
    const play = match.activePlay;
    if (!play) return;

    if (play.action === "pass") {
      c.fillStyle = "rgba(20, 32, 42, 0.86)";
      drawChamferedRect(c, sx, sy, sw, sh, 12);
      c.fill();
      c.strokeStyle = palette.accent;
      c.lineWidth = 2;
      c.stroke();

      c.fillStyle = "#a8d8eb";
      c.font = `bold ${Math.max(14, Math.round(sw * 0.075))}px monospace`;
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.fillText("XENO PLAYER PASSES", sx + sw / 2, sy + sh * 0.28);

      c.fillStyle = "rgba(220, 235, 245, 0.85)";
      c.font = `600 ${Math.max(10, Math.round(sw * 0.044))}px monospace`;
      c.fillText(`Kept ${play.keptCount} card · Discarded ${play.discardedCards?.length ?? 0}`, sx + sw / 2, sy + sh * 0.44);

      // Show public cards discarded when passing
      const disc = play.discardedCards ?? [];
      if (disc.length) {
        const cardH = Math.min(sh * 0.36, 110);
        const cardW = cardH * (450 / 628);
        const gap = 8;
        const totalW = disc.length * cardW + (disc.length - 1) * gap;
        let cx = sx + (sw - totalW) / 2;
        for (const card of disc) {
          const img = getCachedImage(card.imageRef);
          if (img) c.drawImage(img, cx, sy + sh * 0.56, cardW, cardH);
          cx += cardW + gap;
        }
      }
      return;
    }

    // Active card play with section highlight, 3D-style flip entrance, and crisp 1080p vector rules box
    const card = play.card;
    const flipProgress = Math.min(1, Math.max(0, (now - lastPlayedTimestamp) / 420));
    const scaleX = Math.max(0.06, Math.abs(Math.cos((1 - flipProgress) * Math.PI * 0.5)));
    const showBack = flipProgress < 0.2;

    const hasScanOverlay = Boolean(play.cardScan?.status === "chosen" && (play.cardScan?.chosenCardImageRef || play.cardScan?.chosenCardName));
    const directiveH = Math.max(40, Math.min(sh * (hasScanOverlay ? 0.34 : 0.29), hasScanOverlay ? 190 : 155));
    const badgeStripH = hasScanOverlay ? Math.max(13, Math.min(24, Math.round(sw * 0.064))) : 0;
    const availH = Math.max(52, sh - directiveH - badgeStripH - 8);
    const cardRatio = 450 / 628;
    const maxCardW = sw * 0.94;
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

    // Bottom high-contrast native-vector card title + rules/directive box (razor-sharp on 1080p!)
    const dy = sy + badgeStripH + availH + 6;
    const dBoxH = Math.max(36, sy + sh - dy);
    c.fillStyle = hasScanOverlay ? "rgba(18, 14, 10, 0.96)" : "rgba(24, 9, 14, 0.95)";
    c.strokeStyle = hasScanOverlay ? "#ff9a2e" : palette.accent;
    c.lineWidth = 1.8;
    c.fillRect(sx, dy, sw, dBoxH);
    c.strokeRect(sx, dy, sw, dBoxH);

    const headerTitle = hasScanOverlay
      ? `${play.cardScan.chosenCardName || "CHOSEN CARD"}${play.cardScan.chosenCardMeta ? ` · ${play.cardScan.chosenCardMeta}` : ""}`
      : play.mode === "move"
        ? `▶ MOVE · CORRIDOR #${card?.moveDirection ?? "?"}`
        : play.mode === "attack"
          ? `▶ ATTACK · DRAW ${card?.attackDrawCount ?? 1}`
          : `▶ EFFECT · ${card?.specialEffectName || "ACTION"}`;
    const bodyText = hasScanOverlay
      ? (play.cardScan.chosenCardText || play.cardScan.reasoningPublic || play.publicDirective || "")
      : (play.publicDirective || card?.specialEffectText || "");

    const titleFont = Math.max(8, Math.min(16, Math.round(sw * 0.048)));
    const bodyFont = Math.max(7, Math.min(14, Math.round(sw * 0.040)));
    c.save();
    c.beginPath();
    c.rect(sx + 3, dy + 3, sw - 6, dBoxH - 6);
    c.clip();
    c.fillStyle = hasScanOverlay ? "#ffbe6b" : "#ff6b86";
    c.font = `700 ${titleFont}px system-ui, -apple-system, sans-serif`;
    c.textAlign = "left";
    c.textBaseline = "top";
    c.fillText(headerTitle, sx + 7, dy + 5, sw - 14);

    const textStartY = dy + 7 + titleFont + 2;
    const lineHeight = Math.max(9, bodyFont + 3.5);
    const maxBodyLines = Math.max(1, Math.floor((dy + dBoxH - 5 - textStartY) / lineHeight));
    c.font = `500 ${bodyFont}px system-ui, -apple-system, sans-serif`;
    c.fillStyle = "#f8fafc";
    const lines = wrapTextLines(c, bodyText, sw - 14, maxBodyLines);
    lines.forEach((line, idx) => {
      c.fillText(line, sx + 7, textStartY + idx * lineHeight);
    });
    c.restore();
  }

  function drawCardScannerStage(c, sx, sy, sw, sh, match, now, pulse) {
    const scan = match.activePlay?.cardScan;
    if (!scan) return;
    const isAttack = scan.kind === "attack";
    const title = isAttack
      ? `DRAW ${scan.slotCount} ATTACK CARDS · PLACE IN SLOTS`
      : "PLANNING · PLACE 3 EVENT CARDS IN SLOTS";

    c.fillStyle = "rgba(25, 14, 8, 0.92)";
    drawChamferedRect(c, sx, sy, sw, sh, 10);
    c.fill();
    c.strokeStyle = "#ff7a29";
    c.lineWidth = 2;
    c.stroke();

    const fTitle = Math.max(10, Math.min(14, Math.round(sw * 0.038)));
    c.font = `bold ${fTitle}px monospace`;
    c.fillStyle = "#ffad5c";
    c.textAlign = "center";
    c.textBaseline = "top";
    c.fillText(title, sx + sw / 2, sy + 8);

    const slotCount = scan.slotCount || 3;
    const gap = Math.max(6, sw * 0.025);
    const topPad = fTitle + 18;
    const slotW = (sw - gap * (slotCount + 1)) / slotCount;
    const slotH = Math.min(sh - topPad - 24, slotW * (628 / 450));
    const slotY = sy + topPad + (sh - topPad - 20 - slotH) / 2;

    for (let i = 0; i < slotCount; i++) {
      const x = sx + gap + i * (slotW + gap);
      c.fillStyle = "#11151b";
      c.fillRect(x, slotY, slotW, slotH);
      c.strokeStyle = scan.status === "scanning"
        ? `rgba(255, 180, 60, ${0.6 + 0.4 * pulse})`
        : "rgba(255, 122, 41, 0.85)";
      c.lineWidth = 2;
      c.strokeRect(x, slotY, slotW, slotH);

      c.fillStyle = "#ff9a42";
      c.font = `bold ${Math.max(9, Math.round(slotW * 0.14))}px monospace`;
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.fillText(`SLOT ${i}`, x + slotW / 2, slotY + slotH / 2);

      // Sweeping scan laser while reading cards
      if (scan.status === "scanning") {
        const beamY = slotY + ((now * 0.16) % slotH);
        c.strokeStyle = "#ff4455";
        c.lineWidth = 3;
        c.beginPath();
        c.moveTo(x + 2, beamY);
        c.lineTo(x + slotW - 2, beamY);
        c.stroke();
      }
    }

    c.fillStyle = "rgba(255, 225, 200, 0.82)";
    c.font = `600 ${Math.max(9, fTitle - 2)}px monospace`;
    c.textAlign = "center";
    c.textBaseline = "bottom";
    c.fillText(
      scan.status === "scanning" ? "IDENTIFYING CARDS VIA TTS CATALOG..." : "LAY FACE-UP · THEN TRIGGER SCAN",
      sx + sw / 2,
      sy + sh - 5,
    );
  }

  function drawStandbyRadarStage(c, sx, sy, sw, sh, match, now, palette) {
    const cx = sx + sw / 2;
    const cy = sy + sh * 0.46;
    const rad = Math.min(sw, sh) * 0.32;

    // Bio-radar circles
    c.strokeStyle = "rgba(255, 255, 255, 0.08)";
    c.lineWidth = 1;
    for (const f of [0.35, 0.68, 1]) {
      c.beginPath();
      c.arc(cx, cy, rad * f, 0, Math.PI * 2);
      c.stroke();
    }

    // Rotating sweep wedge
    const speed = match.phase === "thinking" ? 3.8 : match.phase === "scanning" ? 2.6 : 0.85;
    const angle = (now * 0.001 * speed) % (Math.PI * 2);
    c.save();
    c.translate(cx, cy);
    c.rotate(angle);
    const grad = c.createLinearGradient(0, 0, rad, 0);
    grad.addColorStop(0, "rgba(0,0,0,0)");
    grad.addColorStop(1, palette.glow);
    c.fillStyle = grad;
    c.beginPath();
    c.moveTo(0, 0);
    c.arc(0, 0, rad, -0.45, 0);
    c.closePath();
    c.fill();
    c.strokeStyle = palette.accent;
    c.lineWidth = 2;
    c.beginPath();
    c.moveTo(0, 0);
    c.lineTo(rad, 0);
    c.stroke();
    c.restore();

    // Alien ECG heartbeat line at bottom of stage
    const wy = sy + sh * 0.86;
    c.strokeStyle = palette.accent;
    c.lineWidth = 1.6;
    c.beginPath();
    const steps = 48;
    for (let i = 0; i <= steps; i++) {
      const u = i / steps;
      const x = sx + 8 + u * (sw - 16);
      const phaseShift = (u * 4 - now * 0.0022) % 1;
      const spike = Math.abs(phaseShift - 0.5) < 0.06
        ? Math.sin((phaseShift - 0.44) / 0.12 * Math.PI * 2) * (match.phase === "thinking" ? 16 : 9)
        : 0;
      if (i === 0) c.moveTo(x, wy + spike);
      else c.lineTo(x, wy + spike);
    }
    c.stroke();

    // Error or status caption
    const caption = match.phase === "error"
      ? (match.lastError || "AI error — retry or check provider")
      : match.phase === "thinking"
        ? "HIVE MIND ANALYZING CREW PLANS..."
        : match.phase === "scanning"
          ? "CAPTURING SHIP TELEMETRY..."
          : match.phase === "passed"
            ? "PASSED THIS ROUND · AWAITING NEXT ROUND"
            : "AWAITING XENO TURN";

    c.fillStyle = match.phase === "error" ? "#ff7755" : "rgba(220, 236, 245, 0.86)";
    c.font = `bold ${Math.max(10, Math.min(13, Math.round(sw * 0.042)))}px monospace`;
    c.textAlign = "center";
    c.textBaseline = "bottom";
    c.fillText(caption.slice(0, 44), sx + sw / 2, sy + sh - 4);
  }

  function drawPublicHandAndDiscard(c, x, y, w, h, match) {
    // Panel showing strictly PUBLIC Xeno Player info:
    // Hand count (fanned card backs), Deck count, and face-up Discard Pile!
    c.fillStyle = "rgba(10, 15, 22, 0.78)";
    c.strokeStyle = "rgba(120, 160, 185, 0.24)";
    c.lineWidth = 1;
    c.fillRect(x, y, w, h);
    c.strokeRect(x, y, w, h);

    const pad = Math.max(4, Math.min(8, Math.round(w * 0.04)));
    const fLabel = Math.max(6, Math.min(12, Math.round(w * 0.056)));
    const backImg = getCachedImage(match.cardBackRef || INTRUDER_ACTION_CARD_BACK);

    // Left half: Hand Card Backs + Deck count
    const leftW = w * 0.48;
    c.fillStyle = "#8fd4b8";
    c.font = `bold ${fLabel}px monospace`;
    c.textAlign = "left";
    c.textBaseline = "top";
    c.fillText(`HAND ${match.handCount}/${match.handLimit}`, x + pad, y + 4, Math.max(18, leftW - pad - 4));

    const cardH = Math.max(18, Math.min(h - fLabel - 20, 78));
    const cardW = cardH * (450 / 628);
    const fanStartX = x + pad;
    const fanY = y + fLabel + 8;
    for (let i = 0; i < (match.handCount ?? 0); i++) {
      const ox = fanStartX + i * Math.min(cardW * 0.55, (leftW - cardW - pad) / Math.max(1, match.handLimit));
      if (backImg) {
        c.drawImage(backImg, ox, fanY, cardW, cardH);
      } else {
        c.fillStyle = "#164436";
        c.fillRect(ox, fanY, cardW, cardH);
      }
      c.strokeStyle = "rgba(55, 240, 160, 0.55)";
      c.lineWidth = 1;
      c.strokeRect(ox, fanY, cardW, cardH);
    }

    c.fillStyle = "rgba(180, 210, 225, 0.76)";
    c.font = `600 ${Math.max(5.5, fLabel - 1)}px monospace`;
    c.textBaseline = "bottom";
    c.fillText(`DECK: ${match.deckCount}/10`, x + pad, y + h - 4, Math.max(18, leftW - pad - 2));

    // Right half: Public Face-Up Discard Pile!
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
      const thumbH = Math.min(cardH, h - fLabel - 20);
      const thumbW = thumbH * (450 / 628);
      if (topImg) {
        c.drawImage(topImg, rx, fanY, thumbW, thumbH);
        c.strokeStyle = "rgba(255, 90, 115, 0.65)";
        c.strokeRect(rx, fanY, thumbW, thumbH);
      }
      // Compact public list of all discarded cards clipped cleanly inside Discard box
      const listX = rx + thumbW + 5;
      const listW = Math.max(16, (x + w - 4) - listX);
      if (listW >= 24) {
        c.save();
        c.beginPath();
        c.rect(listX, fanY, listW, thumbH);
        c.clip();
        c.font = `600 ${Math.max(7, fLabel - 2)}px monospace`;
        c.fillStyle = "rgba(235, 220, 225, 0.86)";
        const maxRows = Math.max(2, Math.floor(thumbH / 12));
        disc.slice(-maxRows).reverse().forEach((card, idx) => {
          c.fillText(shortCardTag(card), listX, fanY + idx * 12, listW - 2);
        });
        c.restore();
      }
    } else {
      c.fillStyle = "rgba(160, 175, 190, 0.5)";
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
    if (output) {
      // Output / SSR: map board-normalized HUD corners 1:1 through the active projection warp!
      const boardAspect = getBoardAspect(board, width, height);
      const boardCorners = computeXenoHudBoardCorners(layout, boardAspect);
      const projCorners = projectXenoHudCorners(boardCorners, activeRemap);
      pixelCorners = projCorners.map(([px, py]) => [px * width, py * height]);
    } else {
      // Dashboard: render in exact 1:1 board-relative pixels anchored to #stage!
      const m = getDashboardBoardRect();
      if (!m) return false;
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

      // Outer bio-metallic frame
      drawChamferedRect(c, 0, 0, pw, ph, 16);
      c.fillStyle = "rgba(6, 9, 14, 0.94)";
      c.fill();
      c.strokeStyle = palette.accent;
      c.lineWidth = positionEditMode ? 3 : 2;
      c.shadowColor = palette.glow;
      c.shadowBlur = 14 + 6 * pulse;
      c.stroke();
      c.shadowBlur = 0;

      // Subtle sci-fi scanlines (only outside trigger pad)
      c.fillStyle = "rgba(255, 255, 255, 0.02)";
      for (let sy = 8; sy < ph; sy += 6) {
        c.fillRect(4, sy, pw - 8, 1);
      }

      // Header bar
      const headerH = Math.max(18, Math.min(44, ph * 0.085));
      c.fillStyle = "rgba(18, 24, 34, 0.92)";
      c.fillRect(4, 4, pw - 8, headerH);
      c.fillStyle = palette.accent;
      c.fillRect(4, 4 + headerH - 2, pw - 8, 2);

      const fHead = Math.max(7, Math.min(16, Math.round(pw * 0.044)));
      // Phase badge on right (compact on tiny Dashboard previews)
      const fBadge = Math.max(6, fHead - 2);
      c.font = `bold ${fBadge}px monospace`;
      const badgeW = Math.min(pw * 0.44, c.measureText(palette.label).width + Math.max(6, fBadge));
      const badgeH = headerH * 0.64;
      const bx = pw - badgeW - Math.max(5, pw * 0.025);
      const by = 4 + (headerH - badgeH) / 2;

      c.font = `bold ${fHead}px monospace`;
      c.fillStyle = "#e8f4f8";
      c.textAlign = "left";
      c.textBaseline = "middle";
      const titleMaxW = Math.max(24, bx - 14);
      c.fillText(`XENO HIVE · R${match.round}`, Math.max(6, pw * 0.03), 4 + headerH / 2, titleMaxW);

      c.font = `bold ${fBadge}px monospace`;
      c.fillStyle = palette.glow;
      c.fillRect(bx, by, badgeW, badgeH);
      c.strokeStyle = palette.accent;
      c.lineWidth = 1;
      c.strokeRect(bx, by, badgeW, badgeH);
      c.fillStyle = "#ffffff";
      c.textAlign = "center";
      c.fillText(palette.label, bx + badgeW / 2, by + badgeH / 2 + 0.5, badgeW - 4);

      // Main Stage area (top/middle ~58% below header)
      const pad = Math.max(8, pw * 0.03);
      const stageY = headerH + 10;
      const bottomH = ph * (layout.triggerPad.height + 0.04);
      const stageH = Math.max(80, ph - stageY - bottomH - pad);
      const stageW = pw - pad * 2;

      if (match.phase === "card_scan") {
        drawCardScannerStage(c, pad, stageY, stageW, stageH, match, now, pulse);
      } else if (match.phase === "active_play" || (match.phase === "passed" && match.activePlay)) {
        drawPlayedCardStage(c, pad, stageY, stageW, stageH, match, now, palette, pulse);
      } else {
        drawStandbyRadarStage(c, pad, stageY, stageW, stageH, match, now, palette);
      }

      // Bottom row: Left = Public Hand/Deck/Discard info, Right = Physical Marker Trigger Pad
      const tp = layout.triggerPad;
      const padX = tp.x * pw;
      const padY = tp.y * ph;
      const padW = tp.width * pw;
      const padH = tp.height * ph;

      const infoX = pad;
      const infoY = padY;
      const infoW = Math.max(60, padX - pad * 1.6);
      const infoH = padH;
      drawPublicHandAndDiscard(c, infoX, infoY, infoW, infoH, match);
      drawTriggerPad(c, padX, padY, padW, padH, match, palette, pulse);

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
