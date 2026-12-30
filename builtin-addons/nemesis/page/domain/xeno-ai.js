// Core domain logic for the optional Nemesis AI Xeno Player module.
// Implements official Awaken Realms Nemesis "Playing as an Intruder" rules (p. 27),
// adapted to be playable from Round 1 with configurable Event Phase & Card Choice modes.
// Pure ES module shared by server.mjs, runtime UI, and automated unit tests.

import { boardPointAtProjection } from "../../../../src/app/lib/domain/projection-objects.js";
import {
  INTRUDER_ACTION_CARDS,
  INTRUDER_ACTION_CARD_BACK,
  getActionCard,
  getAttackCard,
  getEventCard,
} from "./xeno-ai-cards.js";
import {
  getBoardTopology,
  getLegalMovesFromRoom,
  getNeighborRooms,
  findCorridorBetween,
  isXenoAiSupportedBoard,
  normalizeRoomNumber,
} from "./xeno-ai-topology.js";

export const XENO_HAND_LIMIT = 4;
export const XENO_ROUND_DRAW_COUNT = 3;

export const EVENT_PHASE_MODES = Object.freeze([
  "official-p27",
  "bag-until-first-encounter",
  "always-bag-dev",
]);

export const CARD_CHOICE_MODES = Object.freeze([
  "camera-scan",
  "player-priority",
  "virtual-deck",
]);

export const DIFFICULTY_MODES = Object.freeze([
  "tactical",
  "ruthless",
  "cinematic",
]);

export const DEFAULT_XENO_VOICE_PROFILE = "abyss";

export const XENO_VOICE_MODELS = Object.freeze([
  Object.freeze({
    id: "qwen3-0.6b",
    label: "Qwen3-TTS 0.6B Fast (GPU)",
    shortTag: "Fast GPU · ~1.5–2.5s",
    kind: "local-gpu",
    requiresGpu: true,
    downloadSize: "~1.8 GB",
    vramHint: "~2.5 GB VRAM",
    languages: "German & English (native)",
    description: "Fast local GPU neural model (~2.5× faster than 1.7B) with native German & English and emotion/tone control. Great balance of speed and naturalness.",
    installSummary: "Downloads an isolated Python 3.12 CUDA environment (reused across Qwen3 models) and Qwen3-TTS 0.6B CustomVoice (~1.8 GB, ~2.5 GB VRAM). Runs 100% offline on your GPU.",
  }),
  Object.freeze({
    id: "chatterbox",
    label: "Chatterbox Multilingual (GPU)",
    shortTag: "Fast GPU · ~1–2s",
    kind: "local-gpu",
    requiresGpu: true,
    downloadSize: "~2.2 GB",
    vramHint: "~3.5 GB VRAM",
    languages: "German & English (native)",
    description: "Expressive, natural multilingual GPU model (MIT) with fast ~1–2s generation on RTX GPUs and convincing German & English cadence.",
    installSummary: "Creates an isolated Python 3.12 CUDA environment and installs Resemble AI Chatterbox Multilingual (~2.2 GB download, ~3.5 GB VRAM). Runs 100% offline on your GPU.",
  }),
  Object.freeze({
    id: "kokoro",
    label: "Kokoro-82M Ultra-Fast (GPU/CPU)",
    shortTag: "Ultra-Fast · <0.2s",
    kind: "local-gpu",
    requiresGpu: false,
    downloadSize: "~330 MB",
    vramHint: "<1.5 GB VRAM",
    languages: "Best for English (limited German)",
    description: "Near-instant lightweight neural voice (<0.2s per turn) with studio-quality English narration. Best choice if you play in English and want zero wait.",
    installSummary: "Creates an isolated Python 3.12 environment and installs Kokoro-82M (~330 MB download). Generates speech in under 0.2 seconds locally.",
  }),
  Object.freeze({
    id: "qwen3-1.7b",
    label: "Qwen3-TTS 1.7B VoiceDesign (GPU)",
    shortTag: "Peak Acting · ~4–9s",
    kind: "local-gpu",
    requiresGpu: true,
    downloadSize: "~3.5 GB",
    vramHint: "~5 GB VRAM",
    languages: "German & English (native)",
    description: "Highest-detail cinematic voice design from text prompts (true deep horror, whispers, cold female AI). Slower per turn than 0.6B or Chatterbox.",
    installSummary: "Downloads an isolated Python 3.12 CUDA environment and Qwen3-TTS 1.7B VoiceDesign (~3.5 GB download, ~5 GB VRAM). Runs 100% offline on your GPU.",
  }),
  Object.freeze({
    id: "openai-tts",
    label: "OpenAI Cloud Neural (gpt-4o-mini-tts)",
    shortTag: "Cloud · ~0.8s",
    kind: "cloud-api",
    requiresApiKey: "openai-api",
    downloadSize: "0 MB (Cloud)",
    vramHint: "0 GB VRAM",
    languages: "German & English (native)",
    description: "Studio-quality cloud neural voice with natural horror/sci-fi acting in under 1 second and zero local VRAM usage. Requires an OpenAI API key.",
    installSummary: "No local download required — configure and verify an OpenAI API key under AI Model Access above to unlock OpenAI Cloud Neural voice.",
  }),
  Object.freeze({
    id: "gemini-tts",
    label: "Google Gemini Cloud Neural",
    shortTag: "Cloud · ~1.0s",
    kind: "cloud-api",
    requiresApiKey: "google-api",
    downloadSize: "0 MB (Cloud)",
    vramHint: "0 GB VRAM",
    languages: "German & English (native)",
    description: "Studio-quality Google Gemini 2.5 native neural voices in German & English with zero local VRAM usage. Requires a Google Gemini API key.",
    installSummary: "No local download required — configure and verify a Google Gemini API key under AI Model Access above to unlock Gemini Cloud Neural voice.",
  }),
  Object.freeze({
    id: "piper",
    label: "Piper Fast Offline (CPU)",
    shortTag: "CPU Fallback · ~0.3s",
    kind: "local-cpu",
    requiresGpu: false,
    downloadSize: "~60 MB",
    vramHint: "CPU only",
    languages: "German & English (native)",
    description: "Tiny offline CPU fallback for PCs without a GPU. Very fast (~0.3s) and lightweight, but sounds noticeably more compact/synthetic than GPU models.",
    installSummary: "Downloads the standalone Piper CPU binary and neural voice weights (~60 MB total). Works on any PC without a dedicated GPU.",
  }),
]);

export function normalizeXenoVoiceModel(id) {
  const key = String(id || "").trim().toLowerCase();
  if (!key) return "";
  return XENO_VOICE_MODELS.some(m => m.id === key) ? key : "";
}

export const XENO_VOICE_PROFILES = Object.freeze([
  Object.freeze({
    id: "abyss",
    label: "Abyss — Deep Cold Male",
    description: "Low, cold, ominous sci-fi bass voice echoing through steel corridors.",
  }),
  Object.freeze({
    id: "whisper",
    label: "Hive Whisper — Dark Low Whisper",
    description: "Unsettling, predatory low whisper from the ventilation shafts.",
  }),
  Object.freeze({
    id: "apex",
    label: "Apex — Harsh Hunter Male",
    description: "Gritty, intense, authoritative hunter tone with tight bulkhead acoustics.",
  }),
  Object.freeze({
    id: "mother",
    label: "Brood Mother — Cold Female Hive AI",
    description: "Chilling, clinical female hive intelligence.",
  }),
  Object.freeze({
    id: "clinical",
    label: "Ship Log — Clear Neutral Narrator",
    description: "Crisp, minimal-effect ship intercom voice for maximum tabletop clarity.",
  }),
]);

export function normalizeXenoVoiceProfile(id) {
  const key = String(id || "").trim().toLowerCase();
  return XENO_VOICE_PROFILES.some(v => v.id === key) ? key : DEFAULT_XENO_VOICE_PROFILE;
}

export const XENO_AI_HUD_BOUNDS = Object.freeze({
  minWidth: 0.24,
  maxWidth: 0.80,
  minHeight: 0.42,
  maxHeight: 0.92,
  minX: -0.9,
  maxX: 1.9,
  minY: -0.8,
  maxY: 1.8,
});

export const DEFAULT_XENO_AI_HUD_LAYOUT = Object.freeze({
  space: "board",
  x: -0.336,
  y: 0.09,
  width: 0.318,
  height: 0.79,
  rotationDeg: 0,
  triggerPad: Object.freeze({
    x: 0.73,
    y: 0.77,
    width: 0.24,
    height: 0.20,
  }),
});

export function getXenoTriggerWellSubRect(layout) {
  const tp = layout?.triggerPad ?? DEFAULT_XENO_AI_HUD_LAYOUT.triggerPad;
  // Strictly inside the unlit #000000 inner drop well — excludes the top 22% text/cube icon
  // and bottom 18% status text/pulse bar so phase label/color changes NEVER contaminate CV!
  return {
    x: tp.x + tp.width * 0.08,
    y: tp.y + tp.height * 0.23,
    width: tp.width * 0.84,
    height: tp.height * 0.59,
  };
}

export function getXenoScanPadSubRect(layout) {
  const tp = layout?.triggerPad ?? DEFAULT_XENO_AI_HUD_LAYOUT.triggerPad;
  const w = tp.width;
  const h = tp.height;
  const x = Math.max(0.42, tp.x - w - 0.045);
  return { x, y: tp.y, width: w, height: h };
}

const clamp = (value, min, max, fallback) =>
  Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;

const wrapAngle = deg => (((Number(deg) || 0) % 360) + 540) % 360 - 180;
const identityRemap = (u, v) => ({ x: u, y: v });

export function normalizeXenoAiHudLayout(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const width = clamp(Number(src.width), XENO_AI_HUD_BOUNDS.minWidth, XENO_AI_HUD_BOUNDS.maxWidth, DEFAULT_XENO_AI_HUD_LAYOUT.width);
  const height = clamp(Number(src.height), XENO_AI_HUD_BOUNDS.minHeight, XENO_AI_HUD_BOUNDS.maxHeight, DEFAULT_XENO_AI_HUD_LAYOUT.height);
  const x = clamp(Number(src.x), XENO_AI_HUD_BOUNDS.minX, XENO_AI_HUD_BOUNDS.maxX - width, DEFAULT_XENO_AI_HUD_LAYOUT.x);
  const y = clamp(Number(src.y), XENO_AI_HUD_BOUNDS.minY, XENO_AI_HUD_BOUNDS.maxY - height, DEFAULT_XENO_AI_HUD_LAYOUT.y);
  const rotationDeg = Math.round(wrapAngle(src.rotationDeg ?? 0) * 10) / 10;
  const rawPad = src.triggerPad && typeof src.triggerPad === "object" ? src.triggerPad : {};
  // Automatically migrate legacy oversized triggerPad defaults (0.37..0.39 wide) to compact red-cube pad
  const isLegacyPad = (Math.abs(Number(rawPad.x) - 0.58) < 0.03 && Math.abs(Number(rawPad.width) - 0.37) < 0.03)
    || (Math.abs(Number(rawPad.x) - 0.56) < 0.03 && Math.abs(Number(rawPad.width) - 0.39) < 0.03);
  const padSource = isLegacyPad ? DEFAULT_XENO_AI_HUD_LAYOUT.triggerPad : rawPad;
  const padW = clamp(Number(padSource.width), 0.14, 0.55, DEFAULT_XENO_AI_HUD_LAYOUT.triggerPad.width);
  const padH = clamp(Number(padSource.height), 0.13, 0.45, DEFAULT_XENO_AI_HUD_LAYOUT.triggerPad.height);
  const padX = clamp(Number(padSource.x), 0.02, Math.max(0.02, 0.98 - padW), DEFAULT_XENO_AI_HUD_LAYOUT.triggerPad.x);
  const padY = clamp(Number(padSource.y), 0.02, Math.max(0.02, 0.98 - padH), DEFAULT_XENO_AI_HUD_LAYOUT.triggerPad.y);
  return {
    space: "board",
    x,
    y,
    width,
    height,
    rotationDeg,
    triggerPad: { x: padX, y: padY, width: padW, height: padH },
  };
}

// Compute the 4 corners [TL, TR, BR, BL] of a board-normalized HUD rectangle (or sub-rectangle)
// in board-normalized coordinates (u, v), applying aspect-correct rotation around the HUD center.
export function computeXenoHudBoardCorners(layout, boardAspect = 1, subRect = null) {
  const aspect = Number.isFinite(boardAspect) && boardAspect > 0.1 ? boardAspect : 1;
  const cx = layout.x + layout.width / 2;
  const cy = layout.y + layout.height / 2;
  const rad = ((layout.rotationDeg || 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const sx = subRect ? subRect.x : 0;
  const sy = subRect ? subRect.y : 0;
  const sw = subRect ? subRect.width : 1;
  const sh = subRect ? subRect.height : 1;

  const locals = [
    [sx, sy],
    [sx + sw, sy],
    [sx + sw, sy + sh],
    [sx, sy + sh],
  ];
  return locals.map(([lx, ly]) => {
    const dx = (layout.x + lx * layout.width - cx) * aspect;
    const dy = layout.y + ly * layout.height - cy;
    const rx = dx * cos - dy * sin;
    const ry = dx * sin + dy * cos;
    return [cx + rx / aspect, cy + ry];
  });
}

export function projectXenoHudCorners(boardCorners, remapPoint = identityRemap) {
  const fn = typeof remapPoint === "function" ? remapPoint : identityRemap;
  return boardCorners.map(([u, v]) => {
    const p = fn(u, v);
    return [p?.x ?? u, p?.y ?? v];
  });
}

export function computeXenoHudProjectorOverflow(layout, remapPoint = identityRemap, boardAspect = 1) {
  const proj = projectXenoHudCorners(computeXenoHudBoardCorners(layout, boardAspect), remapPoint);
  let maxOver = 0;
  for (const [px, py] of proj) {
    if (!Number.isFinite(px) || !Number.isFinite(py)) return Infinity;
    if (px < 0) maxOver = Math.max(maxOver, -px);
    if (px > 1) maxOver = Math.max(maxOver, px - 1);
    if (py < 0) maxOver = Math.max(maxOver, -py);
    if (py > 1) maxOver = Math.max(maxOver, py - 1);
  }
  return maxOver;
}

// Compute the projector screen's physical throw area expressed in board-normalized coordinates
// by inverting the active projection mapping at the 4 projector corners + edge midpoints.
export function computeProjectorBoardBounds(remapPoint) {
  if (typeof remapPoint !== "function") {
    return {
      polygon: [[0, 0], [1, 0], [1, 1], [0, 1]],
      margins: { left: 0, right: 0, top: 0, bottom: 0 },
    };
  }
  const corners = [[0, 0], [1, 0], [1, 1], [0, 1]].map(pt => boardPointAtProjection(remapPoint, pt));
  const samples = [
    ...corners,
    boardPointAtProjection(remapPoint, [0.5, 0]),
    boardPointAtProjection(remapPoint, [1, 0.5]),
    boardPointAtProjection(remapPoint, [0.5, 1]),
    boardPointAtProjection(remapPoint, [0, 0.5]),
  ].filter(pt => Array.isArray(pt) && Number.isFinite(pt[0]) && Number.isFinite(pt[1]));
  if (samples.length < 4) {
    return {
      polygon: [[0, 0], [1, 0], [1, 1], [0, 1]],
      margins: { left: 0, right: 0, top: 0, bottom: 0 },
    };
  }
  const xs = samples.map(p => p[0]);
  const ys = samples.map(p => p[1]);
  return {
    polygon: corners,
    margins: {
      left: clamp(-Math.min(...xs), 0, 0.75, 0),
      right: clamp(Math.max(...xs) - 1, 0, 0.75, 0),
      top: clamp(-Math.min(...ys), 0, 0.65, 0),
      bottom: clamp(Math.max(...ys) - 1, 0, 0.65, 0),
    },
  };
}

// Choose a clean reset placement: beside the left or right edge of the board if the active
// projection mapping gives table margin there, otherwise neatly inside the board.
export function computeDefaultXenoHudLayoutForMapping(remapPoint = identityRemap, boardAspect = 1) {
  const base = normalizeXenoAiHudLayout(DEFAULT_XENO_AI_HUD_LAYOUT);
  if (typeof remapPoint !== "function") return base;
  const { margins } = computeProjectorBoardBounds(remapPoint);
  const candidates = [];
  if (margins.left >= 0.26) {
    const w = clamp(margins.left - 0.022, XENO_AI_HUD_BOUNDS.minWidth, 0.34, base.width);
    candidates.push({ ...base, x: -w - 0.018, y: 0.09, width: w, height: 0.79 });
  }
  if (margins.right >= 0.26) {
    const w = clamp(margins.right - 0.022, XENO_AI_HUD_BOUNDS.minWidth, 0.34, base.width);
    candidates.push({ ...base, x: 1.018, y: 0.09, width: w, height: 0.79 });
  }
  for (const cand of candidates) {
    if (computeXenoHudProjectorOverflow(cand, remapPoint, boardAspect) <= 0.005) {
      return normalizeXenoAiHudLayout(cand);
    }
  }
  return base;
}

// Compute a bounded drag translation of the Xeno HUD in board-normalized space, staying
// strictly within the active projector throw area (mapped via remapPoint; defaults to [0..1]).
export function computeMovedXenoHudLayout(baseLayout, dxNorm, dyNorm, {
  remapPoint = identityRemap,
  boardAspect = 1,
} = {}) {
  const base = normalizeXenoAiHudLayout(baseLayout);
  const fn = typeof remapPoint === "function" ? remapPoint : identityRemap;
  const dx = Number(dxNorm) || 0;
  const dy = Number(dyNorm) || 0;
  const baseOver = computeXenoHudProjectorOverflow(base, fn, boardAspect);
  const tolerance = 1e-9;

  const tryPos = (rx, ry) => {
    const clampedX = clamp(rx, XENO_AI_HUD_BOUNDS.minX, XENO_AI_HUD_BOUNDS.maxX - base.width, base.x);
    const clampedY = clamp(ry, XENO_AI_HUD_BOUNDS.minY, XENO_AI_HUD_BOUNDS.maxY - base.height, base.y);
    const cand = { ...base, x: clampedX, y: clampedY };
    const over = computeXenoHudProjectorOverflow(cand, fn, boardAspect);
    const hitHard = clampedX !== rx || clampedY !== ry;
    const ok = over <= tolerance || (baseOver > tolerance && over < baseOver);
    return { cand, ok, hitHard, over };
  };

  const full = tryPos(base.x + dx, base.y + dy);
  if (full.ok) {
    return { layout: full.cand, clamped: full.hitHard };
  }

  // Binary-search along (dx, dy) and allow sliding cleanly along slanted projector edges!
  const searchRay = (sx, sy, rayDx, rayDy) => {
    let lo = 0;
    let hi = 1;
    let best = { ...base, x: sx, y: sy };
    for (let i = 0; i < 26; i++) {
      const mid = (lo + hi) / 2;
      const probe = tryPos(sx + rayDx * mid, sy + rayDy * mid);
      if (probe.ok) {
        best = probe.cand;
        lo = mid;
      } else {
        hi = mid;
      }
    }
    return best;
  };

  const afterX = searchRay(base.x, base.y, dx, 0);
  const slideXY = searchRay(afterX.x, afterX.y, 0, dy);
  const afterY = searchRay(base.x, base.y, 0, dy);
  const slideYX = searchRay(afterY.x, afterY.y, dx, 0);
  const distXY = Math.hypot(slideXY.x - base.x, slideXY.y - base.y);
  const distYX = Math.hypot(slideYX.x - base.x, slideYX.y - base.y);
  const best = distXY >= distYX ? slideXY : slideYX;
  const snapZero = v => Math.abs(v) < 1e-6 ? 0 : v;
  return { layout: { ...best, x: snapZero(best.x), y: snapZero(best.y) }, clamped: true };
}

// Compute a bounded 8-direction resize ("nw","n","ne","e","se","s","sw","w") in board pixel space,
// anchoring the opposite edge/corner cleanly even when rotated, and clamping to the active projector throw area.
export function computeResizedXenoHudLayout(baseLayout, handle, dxPx, dyPx, boardWidthPx, boardHeightPx, {
  remapPoint = identityRemap,
  boardAspect = null,
} = {}) {
  const base = normalizeXenoAiHudLayout(baseLayout);
  const fn = typeof remapPoint === "function" ? remapPoint : identityRemap;
  const aw = Math.max(1, Number(boardWidthPx) || 1);
  const ah = Math.max(1, Number(boardHeightPx) || 1);
  const aspect = Number.isFinite(boardAspect) && boardAspect > 0.1 ? boardAspect : aw / ah;
  const dir = String(handle || "se").toLowerCase();
  const hasE = dir.includes("e");
  const hasW = dir.includes("w");
  const hasS = dir.includes("s");
  const hasN = dir.includes("n");

  const rad = ((base.rotationDeg || 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = Number(dxPx) || 0;
  const dy = Number(dyPx) || 0;
  const baseOver = computeXenoHudProjectorOverflow(base, fn, aspect);
  const tolerance = 1e-9;

  const evalCandidate = (scaleDx, scaleDy) => {
    const localDx = scaleDx * cos + scaleDy * sin;
    const localDy = -scaleDx * sin + scaleDy * cos;
    const origWpx = base.width * aw;
    const origHpx = base.height * ah;
    const rawWpx = origWpx + (hasE ? localDx : hasW ? -localDx : 0);
    const rawHpx = origHpx + (hasS ? localDy : hasN ? -localDy : 0);
    const rawW = rawWpx / aw;
    const rawH = rawHpx / ah;
    const width = clamp(rawW, XENO_AI_HUD_BOUNDS.minWidth, XENO_AI_HUD_BOUNDS.maxWidth, base.width);
    const height = clamp(rawH, XENO_AI_HUD_BOUNDS.minHeight, XENO_AI_HUD_BOUNDS.maxHeight, base.height);

    const appliedDwPx = width * aw - origWpx;
    const appliedDhPx = height * ah - origHpx;
    const shiftLocalX = hasE ? appliedDwPx / 2 : hasW ? -appliedDwPx / 2 : 0;
    const shiftLocalY = hasS ? appliedDhPx / 2 : hasN ? -appliedDhPx / 2 : 0;
    const shiftWorldX = shiftLocalX * cos - shiftLocalY * sin;
    const shiftWorldY = shiftLocalX * sin + shiftLocalY * cos;

    const origCx = base.x + base.width / 2;
    const origCy = base.y + base.height / 2;
    const rawX = origCx + shiftWorldX / aw - width / 2;
    const rawY = origCy + shiftWorldY / ah - height / 2;

    const maxX = XENO_AI_HUD_BOUNDS.maxX - width;
    const maxY = XENO_AI_HUD_BOUNDS.maxY - height;
    const x = clamp(rawX, XENO_AI_HUD_BOUNDS.minX, maxX, base.x);
    const y = clamp(rawY, XENO_AI_HUD_BOUNDS.minY, maxY, base.y);
    const cand = { ...base, x, y, width, height };
    const over = computeXenoHudProjectorOverflow(cand, fn, aspect);
    const hitHard =
      rawW < XENO_AI_HUD_BOUNDS.minWidth ||
      rawW > XENO_AI_HUD_BOUNDS.maxWidth ||
      rawH < XENO_AI_HUD_BOUNDS.minHeight ||
      rawH > XENO_AI_HUD_BOUNDS.maxHeight ||
      x !== rawX ||
      y !== rawY;
    const ok = over <= tolerance || (baseOver > tolerance && over < baseOver);
    return { cand, ok, hitHard, over };
  };

  const full = evalCandidate(dx, dy);
  if (full.ok) {
    return { layout: full.cand, hitLimit: full.hitHard };
  }

  // Clamp along X and Y independently so dragging a corner past one edge still lets the other axis grow cleanly!
  const findMax = (targetX, targetY) => {
    let lo = 0;
    let hi = 1;
    let bestT = 0;
    for (let i = 0; i < 26; i++) {
      const mid = (lo + hi) / 2;
      if (evalCandidate(targetX * mid, targetY * mid).ok) {
        bestT = mid;
        lo = mid;
      } else {
        hi = mid;
      }
    }
    return bestT;
  };

  // Search X component first, then Y component with X fixed, and compare against Y-first
  const tx1 = findMax(dx, 0);
  let loY = 0, hiY = 1, ty1 = 0;
  for (let i = 0; i < 26; i++) {
    const mid = (loY + hiY) / 2;
    if (evalCandidate(dx * tx1, dy * mid).ok) { ty1 = mid; loY = mid; } else { hiY = mid; }
  }
  const res1 = evalCandidate(dx * tx1, dy * ty1);

  const ty2 = findMax(0, dy);
  let loX = 0, hiX = 1, tx2 = 0;
  for (let i = 0; i < 26; i++) {
    const mid = (loX + hiX) / 2;
    if (evalCandidate(dx * mid, dy * ty2).ok) { tx2 = mid; loX = mid; } else { hiX = mid; }
  }
  const res2 = evalCandidate(dx * tx2, dy * ty2);

  const score1 = Math.abs(res1.cand.width - base.width) + Math.abs(res1.cand.height - base.height);
  const score2 = Math.abs(res2.cand.width - base.width) + Math.abs(res2.cand.height - base.height);
  const best = (res1.ok && (!res2.ok || score1 >= score2)) ? res1.cand : (res2.ok ? res2.cand : base);
  const snapZero = v => Math.abs(v) < 1e-6 ? 0 : v;
  return { layout: { ...best, x: snapZero(best.x), y: snapZero(best.y) }, hitLimit: true };
}

export function normalizeXenoAiConfig(raw, boardId = null) {
  const src = raw && typeof raw === "object" ? raw : {};
  const supported = boardId ? isXenoAiSupportedBoard(boardId) : src.supported === true;
  if (!supported) return null;
  const language = ["auto", "en", "de"].includes(src.language) ? src.language : "en";
  const eventPhaseMode = EVENT_PHASE_MODES.includes(src.eventPhaseMode)
    ? src.eventPhaseMode
    : "official-p27";
  const cardChoiceMode = CARD_CHOICE_MODES.includes(src.cardChoiceMode)
    ? src.cardChoiceMode
    : "camera-scan";
  const difficulty = DIFFICULTY_MODES.includes(src.difficulty) ? src.difficulty : "tactical";
  const excludeMetamorphosis = src.excludeMetamorphosis === true;
  const highlights = src.boardHighlights && typeof src.boardHighlights === "object" ? src.boardHighlights : {};
  const rawAudio = src.audio && typeof src.audio === "object" ? src.audio : {};
  const soundEffects = rawAudio.soundEffects !== undefined
    ? rawAudio.soundEffects !== false
    : highlights.soundEffects !== false;
  // Voice narration is disabled by default until an installed voice model is selected and turned on.
  const voiceModel = normalizeXenoVoiceModel(rawAudio.voiceModel);
  const voiceEnabled = rawAudio.voiceEnabled === true;
  const voiceProfile = normalizeXenoVoiceProfile(rawAudio.voiceProfile);
  const audioVolume = clamp(Number(rawAudio.volume), 0.1, 1.0, 0.9);
  return {
    supported: true,
    enabled: src.enabled === true,
    language,
    eventPhaseMode,
    cardChoiceMode,
    difficulty,
    excludeMetamorphosis,
    hudLayout: normalizeXenoAiHudLayout(src.hudLayout),
    boardHighlights: {
      enabled: highlights.enabled !== false,
      soundEffects,
      liveScoutHighlights: highlights.liveScoutHighlights === true,
    },
    audio: {
      soundEffects,
      voiceEnabled,
      voiceModel,
      voiceProfile,
      volume: audioVolume,
    },
    triggerZone: {
      cameraEnabled: src.triggerZone?.cameraEnabled !== false,
      occupyStableMs: Math.round(clamp(Number(src.triggerZone?.occupyStableMs), 400, 5000, 1200)),
      clearStableMs: Math.round(clamp(Number(src.triggerZone?.clearStableMs), 400, 5000, 1000)),
      sensitivity: clamp(Number(src.triggerZone?.sensitivity), 0.15, 0.95, 0.45),
    },
  };
}

export function shuffleCards(cardIds, random = Math.random) {
  const list = [...cardIds];
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

export function drawUpToHandLimit(deck, discard, hand, {
  drawCount = XENO_ROUND_DRAW_COUNT,
  handLimit = XENO_HAND_LIMIT,
  random = Math.random,
} = {}) {
  let nextDeck = [...deck];
  let nextDiscard = [...discard];
  const nextHand = [...hand];
  let reshuffled = false;
  const toDraw = Math.max(0, Math.min(drawCount, handLimit - nextHand.length));
  for (let i = 0; i < toDraw; i++) {
    if (!nextDeck.length) {
      if (!nextDiscard.length) break;
      nextDeck = shuffleCards(nextDiscard, random);
      nextDiscard = [];
      reshuffled = true;
    }
    nextHand.push(nextDeck.shift());
  }
  return { deck: nextDeck, discard: nextDiscard, hand: nextHand, drawn: nextHand.length - hand.length, reshuffled };
}

export const METAMORPHOSIS_CARD_ID = INTRUDER_ACTION_CARDS.find(c => c.specialEffectId === "metamorphosis")?.id ?? "action-09";

export function createInitialXenoMatch({
  boardId,
  config = null,
  random = Math.random,
  now = Date.now(),
  matchId = `xeno-${now.toString(36)}`,
} = {}) {
  if (!isXenoAiSupportedBoard(boardId)) {
    throw new Error(`Board "${boardId}" does not support the Nemesis AI Intruder Player module.`);
  }
  const normalized = normalizeXenoAiConfig(config, boardId);
  const excludeMetamorphosis = Boolean(normalized.excludeMetamorphosis);
  const allIds = INTRUDER_ACTION_CARDS
    .filter(c => !excludeMetamorphosis || c.id !== METAMORPHOSIS_CARD_ID)
    .map(c => c.id);
  const initialDeck = shuffleCards(allIds, random);
  const drawn = drawUpToHandLimit(initialDeck, [], [], { random });
  return {
    schema: "tt-beamer.xeno-ai-match.v1",
    matchId,
    boardId,
    createdAt: now,
    updatedAt: now,
    round: 1,
    timeTrackValue: 15,
    firstEncounterOccurred: false,
    phase: "standby", // standby | scanning | thinking | active_play | card_scan | passed | error
    passedThisRound: false,
    deck: drawn.deck,
    hand: drawn.hand,
    discard: drawn.discard,
    reshuffleCount: 0,
    activePlay: null, // { cardId, mode, decision, highlights, cardScan, playedAt }
    lastPassSummary: null, // { round, keptCount, discardedCardIds }
    lastRoundDraw: null, // { round, drawn, handCount, handLimit, reshuffled, timeTrackValue, at }
    scanFocus: null, // transient anonymous scanning/thinking attention targets (rooms + off-board tabletop spots)
    knownTableSpots: [], // private AI-learned normalized camera coordinates of off-board player boards
    lastError: null,
    providerSessionId: null,
    turnNumber: 0,
    history: [], // chronological list of turn summaries + board observations
    tacticalMemory: {
      revealedRooms: {},
      characterRoster: [],
      corpseRooms: [],
      suspectedPlayerPlans: [],
      intruderTracking: [],
      strategyNotes: "",
    },
    rules: {
      eventPhaseMode: normalized.eventPhaseMode,
      cardChoiceMode: normalized.cardChoiceMode,
      difficulty: normalized.difficulty,
      excludeMetamorphosis,
    },
  };
}

export function syncMatchMetamorphosisRule(state, excludeMetamorphosis, { random = Math.random } = {}) {
  if (!state) return state;
  const exclude = Boolean(excludeMetamorphosis);
  const prevDeck = Array.isArray(state.deck) ? state.deck : [];
  const prevHand = Array.isArray(state.hand) ? state.hand : [];
  const prevDiscard = Array.isArray(state.discard) ? state.discard : [];
  const activeCardId = state.activePlay?.action === "play" ? state.activePlay.cardId : null;
  const nextRules = {
    ...(state.rules && typeof state.rules === "object" ? state.rules : {}),
    excludeMetamorphosis: exclude,
  };

  if (exclude) {
    const hadInHand = prevHand.includes(METAMORPHOSIS_CARD_ID);
    const hadInDeck = prevDeck.includes(METAMORPHOSIS_CARD_ID);
    const hadInDiscard = prevDiscard.includes(METAMORPHOSIS_CARD_ID);
    if (!hadInHand && !hadInDeck && !hadInDiscard) {
      return state.rules?.excludeMetamorphosis === true ? state : { ...state, rules: nextRules };
    }
    let nextDeck = prevDeck.filter(id => id !== METAMORPHOSIS_CARD_ID);
    let nextDiscard = prevDiscard.filter(id => id !== METAMORPHOSIS_CARD_ID);
    let nextHand = prevHand.filter(id => id !== METAMORPHOSIS_CARD_ID);
    let reshuffleAdd = 0;
    if (hadInHand && !state.passedThisRound && state.phase !== "passed") {
      const drawn = drawUpToHandLimit(nextDeck, nextDiscard, nextHand, { drawCount: 1, random });
      nextDeck = drawn.deck;
      nextDiscard = drawn.discard;
      nextHand = drawn.hand;
      if (drawn.reshuffled) reshuffleAdd = 1;
    }
    return {
      ...state,
      deck: nextDeck,
      hand: nextHand,
      discard: nextDiscard,
      reshuffleCount: (state.reshuffleCount ?? 0) + reshuffleAdd,
      rules: nextRules,
    };
  }

  const alreadyPresent = prevDeck.includes(METAMORPHOSIS_CARD_ID)
    || prevHand.includes(METAMORPHOSIS_CARD_ID)
    || prevDiscard.includes(METAMORPHOSIS_CARD_ID)
    || activeCardId === METAMORPHOSIS_CARD_ID;
  if (alreadyPresent) {
    return state.rules?.excludeMetamorphosis === false ? state : { ...state, rules: nextRules };
  }
  return {
    ...state,
    deck: shuffleCards([...prevDeck, METAMORPHOSIS_CARD_ID], random),
    rules: nextRules,
  };
}

export function advanceXenoRound(state, { random = Math.random, now = Date.now(), timeTrackValue = null } = {}) {
  // If an action was still active on screen, finalize it to discard first.
  const base = state.activePlay ? completeActivePlay(state, { now }) : state;
  const drawn = drawUpToHandLimit(base.deck, base.discard, base.hand, { random });
  return {
    ...base,
    updatedAt: now,
    round: base.round + 1,
    ...(Number.isInteger(timeTrackValue) && { timeTrackValue }),
    phase: "standby",
    passedThisRound: false,
    deck: drawn.deck,
    hand: drawn.hand,
    discard: drawn.discard,
    reshuffleCount: base.reshuffleCount + (drawn.reshuffled ? 1 : 0),
    activePlay: null,
    lastPassSummary: null,
    lastRoundDraw: {
      round: base.round + 1,
      drawn: drawn.drawn,
      handCount: drawn.hand.length,
      handLimit: XENO_HAND_LIMIT,
      reshuffled: Boolean(drawn.reshuffled),
      timeTrackValue: Number.isInteger(timeTrackValue) ? timeTrackValue : (base.timeTrackValue ?? null),
      at: now,
    },
    scanFocus: null,
    lastError: null,
  };
}

export function isLarvaIntruderType(intruderType) {
  return /^\s*larv(a|e)\b/i.test(String(intruderType || ""));
}

export function buildBoardHighlightsForDecision(boardId, card, decision) {
  const highlights = {
    rooms: [],     // [{ room: "006", role: "source"|"destination"|"attack"|"pursuit"|"heal"|"metamorphosis", label }]
    corridors: [], // [{ corridorName, corridorRoomId, from, to, corridorNumber, isTechnicalCorridor, breakDoor }]
  };
  if (!decision || decision.action !== "play" || !card) return highlights;
  const mode = decision.mode;

  if (mode === "move") {
    const from = normalizeRoomNumber(decision.move?.fromRoom);
    const to = normalizeRoomNumber(decision.move?.toRoom);
    const corridorNum = decision.move?.corridorNumber ?? (card.moveDirection === "ANY" ? null : card.moveDirection);
    const exit = from && to ? findCorridorBetween(boardId, from, to, corridorNum) : null;
    if (from) {
      highlights.rooms.push({ room: from, role: "source", label: decision.move?.intruderType || "Intruder" });
    }
    if (exit) {
      highlights.corridors.push({
        corridorName: exit.corridorName,
        corridorRoomId: exit.corridorRoomId,
        from,
        to,
        corridorNumber: Number(corridorNum) || exit.numbers[0] || null,
        isTechnicalCorridor: exit.isTechnicalCorridor,
        isSurfacePath: Boolean(exit.isSurfacePath),
        breakDoor: decision.move?.breakDoor === true,
      });
    }
    if (to && !exit?.isTechnicalCorridor) {
      highlights.rooms.push({ room: to, role: "destination", label: decision.move?.breakDoor ? "DOOR BREACH" : "TARGET" });
    } else if (exit?.isTechnicalCorridor) {
      const surfaceArea = exit.tcNetwork?.startsWith("surface-area-");
      highlights.rooms.push({
        room: exit.to,
        role: "destination",
        label: surfaceArea ? "MARS SURFACE -> BAG" : "RETURN TO BAG",
      });
    }
  } else if (mode === "attack") {
    const room = normalizeRoomNumber(decision.attack?.room);
    if (room) {
      highlights.rooms.push({
        room,
        role: "attack",
        label: `${decision.attack?.intruderType || "Intruder"} -> ${decision.attack?.targetCharacter || "Crew"}`,
        attackDrawCount: card.attackDrawCount,
      });
    }
  } else if (mode === "effect") {
    const eff = card.specialEffectId;
    if (eff === "pursuit") {
      const room = normalizeRoomNumber(decision.effect?.targetRoom);
      if (room) {
        highlights.rooms.push({
          room,
          role: "pursuit",
          label: `NOISE ROLL · ${decision.effect?.targetCharacter || "Crew"}`,
        });
      }
    } else if (eff === "coordinated_hunt") {
      for (const mv of decision.effect?.coordinatedMoves ?? []) {
        const from = normalizeRoomNumber(mv.fromRoom);
        const to = normalizeRoomNumber(mv.toRoom);
        const exit = from && to ? findCorridorBetween(boardId, from, to) : null;
        if (from) highlights.rooms.push({ room: from, role: "source", label: "Adult" });
        if (exit) {
          highlights.corridors.push({
            corridorName: exit.corridorName,
            corridorRoomId: exit.corridorRoomId,
            from,
            to,
            corridorNumber: exit.numbers[0] || null,
            isTechnicalCorridor: false,
            isSurfacePath: Boolean(exit.isSurfacePath),
            breakDoor: false,
          });
        }
        if (to) highlights.rooms.push({ room: to, role: "destination", label: "HUNT" });
      }
    } else if (eff === "self_healing") {
      const room = normalizeRoomNumber(decision.effect?.targetRoom);
      if (room) {
        highlights.rooms.push({
          room,
          role: "heal",
          label: `HEAL 2 · ${decision.effect?.intruderType || "Intruder"}`,
        });
      }
    } else if (eff === "metamorphosis") {
      for (const rawRoom of decision.effect?.affectedRooms ?? []) {
        const room = normalizeRoomNumber(rawRoom);
        if (room) highlights.rooms.push({ room, role: "metamorphosis", label: "CONTAMINATION SCAN" });
      }
    }
  }
  return highlights;
}

const CHARACTER_DISAMBIGUATOR_RE = /\b(red|blue|green|yellow|pink|purple|violet|orange|white|black|grey|gray|cyan|brown|teal|magenta|gold|silver|rot\w*|blau\w*|gr(?:ü|ue)n\w*|gelb\w*|rosa|lila|violett\w*|wei(?:ß|ss)\w*|schwarz\w*|grau\w*|captain|soldier|scout|pilot\w*|mechanic|scientist|medic|android\w*|survivor|janitor|hacker|lab\s*rat|sentry|guard|ceo|vorstand|gesch(?:ä|ae)ftsf(?:ü|ue)hrer\w*|convict|str(?:ä|ae)fling\w*|xenobiolog\w*|bounty(?:\s*hunter)?|kopfgeldj(?:ä|ae)ger\w*|psycholog\w*|soldat\w*|sp(?:ä|ae)her\w*|aufkl(?:ä|ae)rer\w*|mechaniker\w*|wissenschaftler\w*|sanit(?:ä|ae)ter\w*|(?:ä|ae)rztin|kapit(?:ä|ae)n\w*|hausmeister\w*|wachmann|wachposten|laborratte|(?:ü|ue)berlebend\w*|ring|base|north|south|east|west|top|bottom|left|right|upper|lower|center|near|beside|next\s+to|wound\w*|injur\w*|slime\w*|larv\w*|door|corridor|oben|unten|links|rechts|verletzt\w*|schleim\w*)\b/i;

function isGenericCharacterTarget(text) {
  const cleaned = String(text || "")
    .replace(/\b(?:in\s+)?room\s+\d{1,3}\b/gi, " ")
    .replace(/\bin\s+(?:raum\s+)?\d{1,3}\b/gi, " ")
    .replace(/\b(?:the|a|an|one|der|die|das|den|dem|ein|eine|einen|einem)\b/gi, " ")
    .replace(/[^a-zA-ZäöüÄÖÜß0-9\s-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return true;
  return /^(?:living\s+|active\s+|lebend\w*\s+)?(?:character|player|crew(?:\s*member)?|human|target|person|miniature|mini|figure|spieler|charakter|figur|ziel|beute)$/i.test(cleaned);
}

function isDirectiveAmbiguousForCharacterTarget(publicDirective) {
  const text = String(publicDirective || "").trim();
  if (!text) return false;
  if (CHARACTER_DISAMBIGUATOR_RE.test(text)) return false;
  return /\b(?:the\s+|a\s+|den\s+|dem\s+|der\s+)?(?:character|player|crew\s*member|spieler|charakter)\b/i.test(text);
}

function roomLivingCharacterCount(boardObservation, room) {
  if (!boardObservation?.byRoom || !room) return 0;
  const entry = boardObservation.byRoom[room]
    ?? boardObservation.byRoom[String(Number(room))]
    ?? null;
  return Math.max(0, Number(entry?.character) || 0);
}

export function validateXenoDecision(state, decision, { boardObservation = null } = {}) {
  const errors = [];
  if (!decision || typeof decision !== "object") {
    return { valid: false, errors: ["Decision payload must be an object."] };
  }
  if (!["play", "pass"].includes(decision.action)) {
    return { valid: false, errors: [`Invalid action "${decision.action}". Must be "play" or "pass".`] };
  }

  if (decision.action === "pass") {
    const keep = decision.keepCardId ?? null;
    if (keep !== null && !state.hand.includes(keep)) {
      errors.push(`Cannot keep card "${keep}" because it is not in hand [${state.hand.join(", ")}].`);
    }
    return { valid: errors.length === 0, errors };
  }

  // action === "play"
  const cardId = decision.cardId;
  if (!state.hand.includes(cardId)) {
    errors.push(`Card "${cardId}" is not in current hand [${state.hand.join(", ")}].`);
    return { valid: false, errors };
  }
  const card = getActionCard(cardId);
  if (!card) {
    return { valid: false, errors: [`Unknown Intruder Action card "${cardId}".`] };
  }
  if (!["move", "attack", "effect"].includes(decision.mode)) {
    errors.push(`Invalid play mode "${decision.mode}". Must be "move", "attack", or "effect".`);
    return { valid: false, errors };
  }

  const topology = getBoardTopology(state.boardId);
  const maxRoomLabel = `001..${String(topology?.roomCount ?? 21).padStart(3, "0")}`;
  if (decision.mode === "move") {
    const from = normalizeRoomNumber(decision.move?.fromRoom);
    const to = normalizeRoomNumber(decision.move?.toRoom);
    if (!from || !topology?.rooms[from]) {
      errors.push(`Move requires a valid fromRoom (${maxRoomLabel}), got "${decision.move?.fromRoom}".`);
    } else {
      const legal = getLegalMovesFromRoom(state.boardId, from, card.moveDirection);
      const match = legal.find(m => m.to === to);
      if (!match) {
        const opts = legal.map(m => `${m.to} (corridor #${m.corridorNumbers.join("/")})`).join(", ");
        errors.push(
          `Illegal move from Room ${from} to "${to}" using card ${card.id} (moveDirection=${card.moveDirection}). Legal targets from ${from}: ${opts}.`,
        );
      }
    }
  } else if (decision.mode === "attack") {
    const room = normalizeRoomNumber(decision.attack?.room);
    if (!room || !topology?.rooms[room]) {
      errors.push(`Attack requires a valid room (${maxRoomLabel}), got "${decision.attack?.room}".`);
    } else {
      const charCount = roomLivingCharacterCount(boardObservation, room);
      const target = String(decision.attack?.targetCharacter || "").trim();
      // ALWAYS require a specific Character name / base ring color (never generic "the Character" / "dem Charakter"),
      // even if EdgeCrafter under-counted 2+ minis in the room as 1!
      if (isGenericCharacterTarget(target)) {
        errors.push(
          `Room ${room} attack.targetCharacter ("${target || "empty"}") is too generic/ambiguous${charCount >= 2 ? ` (${charCount} living Characters detected)` : ""}. Name ONE specific Character by base ring color AND Character Name (e.g. "Blue ring — CEO", "Red ring — Sträfling", "Purple ring — Kopfgeldjäger").`,
        );
      } else if (isDirectiveAmbiguousForCharacterTarget(decision.publicDirective)) {
        errors.push(
          `Room ${room} publicDirective must explicitly name which specific Character is attacked (ring color + Character Name), never generic "the Character" / "dem Charakter".`,
        );
      }
    }
  } else if (decision.mode === "effect") {
    if (card.specialEffectId === "pursuit") {
      const room = normalizeRoomNumber(decision.effect?.targetRoom);
      if (!room || !topology?.rooms[room]) {
        errors.push(`PURSUIT requires a valid targetRoom (${maxRoomLabel}) with a Character, got "${decision.effect?.targetRoom}".`);
      } else {
        const charCount = roomLivingCharacterCount(boardObservation, room);
        const target = String(decision.effect?.targetCharacter || "").trim();
        if (isGenericCharacterTarget(target)) {
          errors.push(
            `Room ${room} effect.targetCharacter ("${target || "empty"}") is too generic/ambiguous for PURSUIT${charCount >= 2 ? ` (${charCount} living Characters detected)` : ""}. Name ONE specific Character by base ring color AND Character Name.`,
          );
        } else if (isDirectiveAmbiguousForCharacterTarget(decision.publicDirective)) {
          errors.push(
            `Room ${room} publicDirective must explicitly identify which specific Character performs the PURSUIT Noise roll (ring color + Character Name), never generic "the Character" / "dem Charakter".`,
          );
        }
      }
    } else if (card.specialEffectId === "self_healing") {
      const room = normalizeRoomNumber(decision.effect?.targetRoom);
      if (!room || !topology?.rooms[room]) {
        errors.push(`SELF-HEALING requires a valid targetRoom (${maxRoomLabel}) with a wounded Intruder, got "${decision.effect?.targetRoom}".`);
      }
    } else if (card.specialEffectId === "coordinated_hunt") {
      const moves = decision.effect?.coordinatedMoves;
      if (!Array.isArray(moves) || !moves.length) {
        errors.push("COORDINATED HUNT requires at least 1 Adult move in effect.coordinatedMoves.");
      } else {
        for (const mv of moves) {
          const from = normalizeRoomNumber(mv.fromRoom);
          const to = normalizeRoomNumber(mv.toRoom);
          const neighbors = from ? getNeighborRooms(state.boardId, from) : [];
          if (!from || !to || !neighbors.includes(to)) {
            errors.push(`COORDINATED HUNT move ${from} -> ${to} is not an adjacent room corridor.`);
          }
        }
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

const RING_COLOR_ALIASES = Object.freeze({
  blue: "Blue",
  blau: "Blue",
  blauer: "Blue",
  red: "Red",
  rot: "Red",
  roter: "Red",
  green: "Green",
  grun: "Green",
  "grün": "Green",
  "grüner": "Green",
  orange: "Orange",
  oranger: "Orange",
  purple: "Purple",
  violet: "Purple",
  violett: "Purple",
  lila: "Purple",
  grey: "Grey",
  gray: "Grey",
  grau: "Grey",
  grauer: "Grey",
  white: "Grey",
  weiss: "Grey",
  "weiß": "Grey",
  "weißer": "Grey",
  silver: "Grey",
  silber: "Grey",
  pink: "Pink",
  rosa: "Pink",
  rose: "Pink",
  magenta: "Pink",
});

export function normalizeRingColor(raw) {
  const cleaned = String(raw || "")
    .trim()
    .replace(/\b(ring|base|base-ring|basisring|farbring|color|farbe)\b/gi, "")
    .replace(/[^a-zA-ZäöüÄÖÜß\s/-]/g, "")
    .trim();
  if (!cleaned) return "";
  const lower = cleaned.toLowerCase();
  if (RING_COLOR_ALIASES[lower]) return RING_COLOR_ALIASES[lower];
  for (const token of lower.split(/[\s/-]+/)) {
    if (RING_COLOR_ALIASES[token]) return RING_COLOR_ALIASES[token];
  }
  return cleaned.slice(0, 24);
}

function normalizeRevealedRoomsMap(raw) {
  if (!raw || typeof raw !== "object") return {};
  if (Array.isArray(raw)) {
    const out = {};
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const room = normalizeRoomNumber(item.room) || String(item.room || "").trim();
      const tileName = String(item.tileName || item.name || "").trim();
      if (room && tileName) out[room] = tileName.slice(0, 80);
    }
    return out;
  }
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || "").trim();
    if (!key || v == null) continue;
    if (typeof v === "string" && v.trim()) {
      out[key] = v.trim().slice(0, 80);
    } else if (typeof v === "object" && typeof v.tileName === "string" && v.tileName.trim()) {
      const rKey = normalizeRoomNumber(v.room) || key;
      out[rKey] = v.tileName.trim().slice(0, 80);
    }
  }
  return out;
}

function isPlaceholderName(name) {
  const s = String(name || "").trim().toLowerCase();
  return !s || s === "unknown" || s === "unbekannt" || s === "?" || s === "character" || s === "charakter" || s === "player";
}

export function mergeTacticalMemory(prevMemory, incomingMemory) {
  const prev = prevMemory && typeof prevMemory === "object" ? prevMemory : {};
  const normalizeCorpseRooms = list => {
    const out = new Set();
    for (const r of Array.isArray(list) ? list : []) {
      const norm = normalizeRoomNumber(r);
      if (norm) out.add(norm);
    }
    return [...out].sort();
  };
  const base = {
    revealedRooms: normalizeRevealedRoomsMap(prev.revealedRooms),
    characterRoster: Array.isArray(prev.characterRoster) ? prev.characterRoster.map(e => ({ ...e })) : [],
    corpseRooms: normalizeCorpseRooms(prev.corpseRooms),
    suspectedPlayerPlans: Array.isArray(prev.suspectedPlayerPlans) ? [...prev.suspectedPlayerPlans] : [],
    intruderTracking: Array.isArray(prev.intruderTracking) ? [...prev.intruderTracking] : [],
    strategyNotes: typeof prev.strategyNotes === "string" ? prev.strategyNotes : "",
  };
  if (!incomingMemory || typeof incomingMemory !== "object") return base;

  // Merge characterRoster by canonical ringColor so locked Color -> Character Board mappings
  // persist cleanly even if a player's board banner is briefly occluded in a later frame.
  const rosterByColor = new Map();
  for (const entry of base.characterRoster) {
    if (!entry || typeof entry !== "object") continue;
    const color = normalizeRingColor(entry.ringColor);
    if (!color) continue;
    rosterByColor.set(color.toLowerCase(), {
      ringColor: color,
      characterName: String(entry.characterName || "").trim().slice(0, 48),
      boardPosition: String(entry.boardPosition || "").trim().slice(0, 32),
      room: entry.room ? (normalizeRoomNumber(entry.room) || String(entry.room).trim().slice(0, 24)) : null,
      status: String(entry.status || "").trim().slice(0, 120),
    });
  }
  if (Array.isArray(incomingMemory.characterRoster)) {
    for (const rawEntry of incomingMemory.characterRoster) {
      if (!rawEntry || typeof rawEntry !== "object") continue;
      const color = normalizeRingColor(rawEntry.ringColor);
      if (!color) continue;
      const key = color.toLowerCase();
      const existing = rosterByColor.get(key);
      const rawName = String(rawEntry.characterName || "").trim().slice(0, 48);
      const characterName = (!isPlaceholderName(rawName) || !existing?.characterName)
        ? (rawName || existing?.characterName || "")
        : existing.characterName;
      const rawPos = String(rawEntry.boardPosition || "").trim().slice(0, 32);
      const boardPosition = (!isPlaceholderName(rawPos) && rawPos) ? rawPos : (existing?.boardPosition || "");
      const hasRoom = rawEntry.room !== undefined;
      const nextRoom = hasRoom
        ? (rawEntry.room === null || String(rawEntry.room).trim() === ""
            ? null
            : (normalizeRoomNumber(rawEntry.room) || String(rawEntry.room).trim().slice(0, 24)))
        : (existing?.room ?? null);
      const rawStatus = String(rawEntry.status || "").trim().slice(0, 120);
      rosterByColor.set(key, {
        ringColor: color,
        characterName,
        boardPosition,
        room: nextRoom,
        status: rawStatus || existing?.status || "active",
      });
    }
  }

  // Corpses are movable Heavy Objects in Nemesis (players can pick them up and carry them
  // to another room such as the Laboratory). When incomingMemory provides a corpseRooms array,
  // treat it as the current snapshot so moved/picked-up corpses are removed from their old room;
  // only fall back to base.corpseRooms when the field is omitted.
  const nextCorpseRooms = Array.isArray(incomingMemory.corpseRooms)
    ? normalizeCorpseRooms(incomingMemory.corpseRooms)
    : base.corpseRooms;

  return {
    revealedRooms: {
      ...base.revealedRooms,
      ...normalizeRevealedRoomsMap(incomingMemory.revealedRooms),
    },
    characterRoster: [...rosterByColor.values()].slice(0, 8),
    corpseRooms: nextCorpseRooms.slice(0, 20),
    suspectedPlayerPlans: Array.isArray(incomingMemory.suspectedPlayerPlans)
      ? incomingMemory.suspectedPlayerPlans.slice(0, 12)
      : base.suspectedPlayerPlans,
    intruderTracking: Array.isArray(incomingMemory.intruderTracking)
      ? incomingMemory.intruderTracking.slice(0, 24)
      : base.intruderTracking,
    strategyNotes: typeof incomingMemory.strategyNotes === "string"
      ? incomingMemory.strategyNotes.slice(0, 1200)
      : base.strategyNotes,
  };
}

export function applyXenoDecision(state, decision, { now = Date.now(), boardSummary = "" } = {}) {
  const check = validateXenoDecision(state, decision);
  if (!check.valid) {
    throw new Error(`Invalid Intruder decision: ${check.errors.join(" ")}`);
  }

  const nextMemory = mergeTacticalMemory(state.tacticalMemory, decision.tacticalMemory);

  const nextKnownTableSpots = mergeKnownTableSpots(
    state.knownTableSpots,
    Array.isArray(decision.observedTableSpots) ? decision.observedTableSpots : [],
    { turn: state.turnNumber + 1 },
  );

  if (decision.action === "pass") {
    const keepId = decision.keepCardId ?? null;
    const kept = keepId && state.hand.includes(keepId) ? [keepId] : [];
    const discardedNow = state.hand.filter(id => id !== keepId);
    const entry = {
      turn: state.turnNumber + 1,
      round: state.round,
      at: now,
      action: "pass",
      keptCount: kept.length,
      discardedCardIds: discardedNow,
      publicSummary: decision.publicDirective || "Intruder Player passes for this round.",
      boardSummary,
    };
    return {
      ...state,
      updatedAt: now,
      turnNumber: state.turnNumber + 1,
      phase: "passed",
      passedThisRound: true,
      hand: kept,
      discard: [...state.discard, ...discardedNow],
      activePlay: {
        action: "pass",
        keptCount: kept.length,
        discardedCardIds: discardedNow,
        publicDirective: entry.publicSummary,
        highlights: { rooms: [], corridors: [] },
        playedAt: now,
      },
      scanFocus: null,
      lastRoundDraw: null,
      knownTableSpots: nextKnownTableSpots,
      tacticalMemory: nextMemory,
      history: [...state.history.slice(-39), entry],
      lastError: null,
    };
  }

  // Play 1 card from hand
  const card = getActionCard(decision.cardId);
  const nextHand = state.hand.filter(id => id !== card.id);
  const highlights = buildBoardHighlightsForDecision(state.boardId, card, decision);
  // Official Nemesis rules: Larva attacks immediately infest the character (place Larva on character
  // board + 1 Contamination, remove Larva mini) and NEVER draw Intruder Attack cards!
  const isLarvaAttack = decision.mode === "attack" && isLarvaIntruderType(decision.attack?.intruderType);
  const needsAttackScan = decision.mode === "attack" && !isLarvaAttack && card.attackDrawCount >= 2;
  const needsEventScan = decision.mode === "effect" && card.specialEffectId === "planning";
  const usesScanner = state.rules?.cardChoiceMode === "camera-scan" && (needsAttackScan || needsEventScan);
  const cardScan = usesScanner
    ? {
        kind: needsAttackScan ? "attack" : "event",
        slotCount: needsAttackScan ? card.attackDrawCount : 3,
        status: "awaiting_cards", // awaiting_cards | scanning | chosen
        candidatesBySlot: [],
        chosenSlotIndex: null,
        chosenCardId: null,
        chosenCardName: null,
        chosenCardText: null,
        chosenCardImageRef: null,
        reasoningPublic: null,
      }
    : null;

  const entry = {
    turn: state.turnNumber + 1,
    round: state.round,
    at: now,
    action: "play",
    cardId: card.id,
    mode: decision.mode,
    publicSummary: decision.publicDirective || buildDefaultDirective(card, decision),
    boardSummary,
  };

  return {
    ...state,
    updatedAt: now,
    turnNumber: state.turnNumber + 1,
    phase: usesScanner ? "card_scan" : "active_play",
    hand: nextHand,
    activePlay: {
      action: "play",
      cardId: card.id,
      card,
      mode: decision.mode,
      decision,
      publicDirective: entry.publicSummary,
      highlights,
      cardScan,
      playedAt: now,
    },
    tacticalMemory: nextMemory,
    scanFocus: null,
    lastRoundDraw: null,
    knownTableSpots: nextKnownTableSpots,
    history: [...state.history.slice(-39), entry],
    lastError: null,
  };
}

export function applyCardScanChoice(state, {
  chosenSlotIndex,
  chosenCardId = null,
  candidatesBySlot = [],
  detectedCardTitle = "",
  detectedCardText = "",
  reasoningPublic = "",
} = {}, { now = Date.now() } = {}) {
  if (!state.activePlay?.cardScan) {
    throw new Error("No active card scan session to resolve.");
  }
  const scan = state.activePlay.cardScan;
  const slotIdx = Number(chosenSlotIndex);
  if (!Number.isInteger(slotIdx) || slotIdx < 0 || slotIdx >= scan.slotCount) {
    throw new Error(`Invalid chosenSlotIndex ${chosenSlotIndex} for ${scan.slotCount} slots.`);
  }
  const catalogCard = scan.kind === "attack" ? getAttackCard(chosenCardId) : getEventCard(chosenCardId);
  const chosenCardMeta = catalogCard
    ? (scan.kind === "attack"
        ? `HP ${catalogCard.hp ?? "?"} · ${(catalogCard.symbols ?? []).map(s => s.toUpperCase()).join("/")}`
        : `MOVE #${catalogCard.moveCorridor ?? "?"}${catalogCard.moveSymbols?.length ? ` · ${catalogCard.moveSymbols.map(s => s.toUpperCase()).join("/")}` : ""}`)
    : null;
  const cleanTitle = String(detectedCardTitle || "").trim();
  const cleanText = String(detectedCardText || "").trim();
  const updatedScan = {
    ...scan,
    status: "chosen",
    candidatesBySlot,
    chosenSlotIndex: slotIdx,
    chosenCardId: catalogCard?.id ?? chosenCardId,
    chosenCardName: catalogCard?.name ?? (cleanTitle || null),
    chosenCardPrintedTitle: cleanTitle || null,
    chosenCardText: catalogCard?.text || cleanText || null,
    chosenCardMeta,
    chosenCardImageRef: catalogCard?.imageRef ?? null,
    reasoningPublic: reasoningPublic || null,
    chosenAt: now,
  };
  return {
    ...state,
    updatedAt: now,
    phase: "active_play",
    activePlay: {
      ...state.activePlay,
      cardScan: updatedScan,
    },
  };
}

export function completeActivePlay(state, { now = Date.now() } = {}) {
  if (!state.activePlay) {
    return { ...state, phase: state.passedThisRound ? "passed" : "standby", updatedAt: now };
  }
  const playedCardId = state.activePlay.action === "play" ? state.activePlay.cardId : null;
  const excludePlayedCard = Boolean(state.rules?.excludeMetamorphosis && playedCardId === METAMORPHOSIS_CARD_ID);
  const nextDiscard = playedCardId && !excludePlayedCard && !state.discard.includes(playedCardId)
    ? [...state.discard, playedCardId]
    : state.discard;
  // When the Xeno Player has 0 cards remaining after resolving its last played card, PASS is the ONLY
  // legal option per Page 27 rules — auto-pass immediately instead of forcing an extra cube drop!
  const autoPassEmptyHand = state.activePlay.action === "play"
    && !state.passedThisRound
    && Array.isArray(state.hand)
    && state.hand.length === 0;
  const nextPassedThisRound = state.passedThisRound || autoPassEmptyHand;
  const passSummary = state.activePlay.action === "pass"
    ? {
        round: state.round,
        keptCount: state.activePlay.keptCount ?? state.hand.length,
        discardedCardIds: [...(state.activePlay.discardedCardIds ?? [])],
        autoPassedEmptyHand: false,
      }
    : autoPassEmptyHand
      ? {
          round: state.round,
          keptCount: 0,
          discardedCardIds: [],
          autoPassedEmptyHand: true,
        }
      : (state.passedThisRound ? (state.lastPassSummary ?? null) : null);
  const nextHistory = autoPassEmptyHand
    ? [
        ...(state.history ?? []).slice(-39),
        {
          turn: state.turnNumber,
          round: state.round,
          at: now,
          action: "pass",
          keptCount: 0,
          discardedCardIds: [],
          publicSummary: `Auto-passed Round ${state.round} (0 cards remaining in hand).`,
          boardSummary: "",
        },
      ]
    : state.history;
  return {
    ...state,
    updatedAt: now,
    phase: nextPassedThisRound ? "passed" : "standby",
    passedThisRound: nextPassedThisRound,
    discard: nextDiscard,
    activePlay: null,
    lastPassSummary: passSummary,
    history: nextHistory,
  };
}

export function buildDefaultDirective(card, decision) {
  if (!card || !decision) return "";
  if (decision.mode === "move") {
    const from = normalizeRoomNumber(decision.move?.fromRoom) ?? "?";
    const to = normalizeRoomNumber(decision.move?.toRoom) ?? "?";
    const num = decision.move?.corridorNumber ?? card.moveDirection;
    const alien = decision.move?.intruderType || "Intruder";
    if (to.startsWith("TC")) return `MOVE · ${alien} in Room ${from} enters Technical Corridor (#${num}) -> Return to Bag`;
    if (decision.move?.breakDoor) return `MOVE · ${alien} in Room ${from} breaks Closed Door in Corridor #${num} (stays in ${from})`;
    return `MOVE · ${alien}: Room ${from} -> Corridor #${num} -> Room ${to}`;
  }
  if (decision.mode === "attack") {
    const room = normalizeRoomNumber(decision.attack?.room) ?? "?";
    const alien = decision.attack?.intruderType || "Intruder";
    const target = decision.attack?.targetCharacter || "Character";
    if (isLarvaIntruderType(alien)) {
      return `INFESTATION · Larva attacks ${target} in Room ${room} — remove Larva mini, place on Character board + 1 Contamination (no Attack cards)`;
    }
    return `ATTACK · ${alien} attacks ${target} in Room ${room} (Draw ${card.attackDrawCount}, use 1)`;
  }
  if (decision.mode === "effect") {
    if (card.specialEffectId === "pursuit") {
      return `PURSUIT · ${decision.effect?.targetCharacter || "Character"} in Room ${normalizeRoomNumber(decision.effect?.targetRoom) ?? "?"} performs Noise roll`;
    }
    if (card.specialEffectId === "coordinated_hunt") {
      const legs = (decision.effect?.coordinatedMoves ?? []).map(m => `${m.fromRoom}->${m.toRoom}`).join(", ");
      return `COORDINATED HUNT · Adults move: ${legs}`;
    }
    if (card.specialEffectId === "planning") {
      return "PLANNING · Draw 3 Event cards, resolve 1 chosen by Hive Mind";
    }
    if (card.specialEffectId === "metamorphosis") {
      return "METAMORPHOSIS · Larva kills! All Crew draw 4 & Scan Contamination";
    }
    if (card.specialEffectId === "self_healing") {
      return `SELF-HEALING · Heal 2 Injuries on ${decision.effect?.intruderType || "Intruder"} in Room ${normalizeRoomNumber(decision.effect?.targetRoom) ?? "?"}`;
    }
  }
  return card.specialEffectName;
}

// Strictly strips all hidden information (hand card IDs, draw pile order, private tacticalMemory)
// so projected HUDs and player-visible WebSocket snapshots never leak secrets.
export function getPublicXenoState(state, {
  triggerPad = null,
  providerStatus = null,
  canUndoLastTurn = false,
  canUndo = false,
  canRedo = false,
} = {}) {
  if (!state) return null;
  const discardCards = state.discard.map(id => {
    const c = getActionCard(id);
    return c ? {
      id: c.id,
      moveDirection: c.moveDirection,
      attackDrawCount: c.attackDrawCount,
      specialEffectId: c.specialEffectId,
      specialEffectName: c.specialEffectName,
      imageRef: c.imageRef,
    } : { id };
  });
  const activePlay = state.activePlay
    ? {
        action: state.activePlay.action,
        ...(state.activePlay.action === "play" && {
          cardId: state.activePlay.cardId,
          mode: state.activePlay.mode,
          isLarvaAttack: Boolean(
            state.activePlay.mode === "attack" && isLarvaIntruderType(state.activePlay.decision?.attack?.intruderType),
          ),
          targetCharacter: state.activePlay.decision?.attack?.targetCharacter
            ?? state.activePlay.decision?.effect?.targetCharacter
            ?? null,
          intruderType: state.activePlay.decision?.attack?.intruderType
            ?? state.activePlay.decision?.move?.intruderType
            ?? state.activePlay.decision?.effect?.intruderType
            ?? null,
          card: getActionCard(state.activePlay.cardId),
          cardScan: state.activePlay.cardScan ?? null,
        }),
        ...(state.activePlay.action === "pass" && {
          keptCount: state.activePlay.keptCount,
          discardedCards: (state.activePlay.discardedCardIds ?? []).map(id => getActionCard(id)).filter(Boolean),
        }),
        publicDirective: state.activePlay.publicDirective,
        highlights: state.activePlay.highlights ?? { rooms: [], corridors: [] },
        playedAt: state.activePlay.playedAt,
      }
    : null;

  return {
    matchId: state.matchId,
    boardId: state.boardId,
    round: state.round,
    timeTrackValue: state.timeTrackValue,
    turnNumber: state.turnNumber,
    phase: state.phase,
    passedThisRound: state.passedThisRound,
    firstEncounterOccurred: state.firstEncounterOccurred,
    handCount: state.hand.length,
    handLimit: XENO_HAND_LIMIT,
    deckCount: state.deck.length,
    deckTotalCount: state.rules?.excludeMetamorphosis ? INTRUDER_ACTION_CARDS.length - 1 : INTRUDER_ACTION_CARDS.length,
    discardCount: state.discard.length,
    discardCards,
    cardBackRef: INTRUDER_ACTION_CARD_BACK,
    reshuffleCount: state.reshuffleCount,
    activePlay,
    lastPassSummary: state.lastPassSummary
      ? {
          round: state.lastPassSummary.round,
          keptCount: state.lastPassSummary.keptCount,
          autoPassedEmptyHand: Boolean(state.lastPassSummary.autoPassedEmptyHand),
          discardedCards: (state.lastPassSummary.discardedCardIds ?? []).map(id => getActionCard(id)).filter(Boolean),
        }
      : null,
    lastRoundDraw: state.lastRoundDraw ? { ...state.lastRoundDraw } : null,
    scanFocus: (state.phase === "scanning" || state.phase === "thinking")
      ? sanitizePublicScanFocus(state.scanFocus)
      : null,
    rules: state.rules,
    lastError: state.lastError,
    recentPublicLog: state.history.slice(-8).map(h => ({
      turn: h.turn,
      round: h.round,
      action: h.action,
      cardId: h.cardId ?? null,
      mode: h.mode ?? null,
      publicSummary: h.publicSummary,
    })),
    chatMessages: Array.isArray(state.chatMessages) ? state.chatMessages.slice(-24) : [],
    hasUnreadQuestion: Boolean(state.hasUnreadQuestion),
    canUndoLastTurn: Boolean(canUndoLastTurn),
    canUndo: Boolean(canUndo),
    canRedo: Boolean(canRedo),
    audioCue: state.audioCue ?? null,
    ...(triggerPad && { triggerPad }),
    ...(providerStatus && { providerStatus }),
    updatedAt: state.updatedAt,
  };
}

// ── Dynamic Full-Table Scan Attention Highlights (On-Board + Off-Board) ──

export function applyHomography2D(H, x, y) {
  if (!Array.isArray(H) || H.length !== 9) return null;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const w = H[6] * x + H[7] * y + H[8];
  if (!Number.isFinite(w) || Math.abs(w) < 1e-8) return null;
  const ox = (H[0] * x + H[1] * y + H[2]) / w;
  const oy = (H[3] * x + H[4] * y + H[5]) / w;
  if (!Number.isFinite(ox) || !Number.isFinite(oy)) return null;
  return [ox, oy];
}

const VALID_SPOT_CATEGORIES = new Set([
  "slime",
  "wound",
  "larva",
  "contamination",
  "ammo",
  "player",
  "hazard",
]);

function normalizeSpotCategory(raw) {
  const key = String(raw || "").trim().toLowerCase();
  if (!key) return null;
  if (key.includes("dead") || key.includes("escap") || key.includes("eliminat") || key.includes("tot") || key.includes("entkomm")) {
    return "inactive";
  }
  if (VALID_SPOT_CATEGORIES.has(key)) return key;
  if (key.includes("slime") || key.includes("schleim")) return "slime";
  if (key.includes("wound") || key.includes("wund") || key.includes("injur") || key.includes("bleed")) return "wound";
  if (key.includes("larv") || key.includes("infest")) return "larva";
  if (key.includes("contam") || key.includes("kontam")) return "contamination";
  if (key.includes("ammo") || key.includes("muni")) return "ammo";
  if (key.includes("fire") || key.includes("hazard") || key.includes("noise")) return "hazard";
  return "player";
}

const GENERIC_NON_EXPLICIT_SPOT_LABELS = new Set([
  "TABLETOP ACTIVITY",
  "TABLE ACTIVITY",
  "CREW BOARD",
  "PLAYER BOARD",
  "AREA OF INTEREST",
  "ACTIVITY",
  "MOVEMENT",
  "UNKNOWN",
  "GENERIC",
]);

function normalizeSpotLabel(raw, category = null) {
  const cleaned = String(raw || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 30)
    .toUpperCase();
  if (cleaned && !GENERIC_NON_EXPLICIT_SPOT_LABELS.has(cleaned)) {
    // Guard against generic "CREW SIGNAL" / bare "SIGNAL" accidentally stamped onto Slime or generic boards
    if (category === "slime" && /\bSIGNAL\b/.test(cleaned) && !/\b(SLIME|SCHLEIM)\b/.test(cleaned)) {
      return "SLIME DETECTED";
    }
    return cleaned;
  }
  switch (category) {
    case "slime": return "SLIME DETECTED";
    case "wound": return "SERIOUS WOUND";
    case "larva": return "LARVA HOST";
    case "contamination": return "CONTAMINATED";
    case "ammo": return "LOW AMMO";
    case "hazard": return "HAZARD ZONE";
    default: return null;
  }
}

export function normalizeCameraSpot(raw) {
  if (!raw || typeof raw !== "object") return null;
  const cx = Number(raw.cx);
  const cy = Number(raw.cy);
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) return null;
  if (cx < 0.005 || cx > 0.995 || cy < 0.005 || cy > 0.995) return null;
  const cw = clamp(Number(raw.cw), 0.04, 0.45, 0.15);
  const ch = clamp(Number(raw.ch), 0.04, 0.45, 0.16);
  const weight = clamp(Number(raw.weight), 0.15, 1.0, 0.75);
  const category = normalizeSpotCategory(raw.category ?? raw.label);
  // Dead or escaped characters resting on their off-board player sheet are no longer active prey.
  if (category === "inactive") return null;
  const label = normalizeSpotLabel(raw.label, category);
  const repeatStreak = Number.isInteger(raw.repeatStreak) && raw.repeatStreak >= 0 ? raw.repeatStreak : 0;
  return {
    cx: Math.round(cx * 10000) / 10000,
    cy: Math.round(cy * 10000) / 10000,
    cw: Math.round(cw * 10000) / 10000,
    ch: Math.round(ch * 10000) / 10000,
    weight: Math.round(weight * 1000) / 1000,
    ...(category && { category }),
    ...(label && { label }),
    ...(repeatStreak > 0 && { repeatStreak }),
    ...(typeof raw.changed === "boolean" && { changed: raw.changed }),
  };
}

export function mergeKnownTableSpots(existing = [], incoming = [], { turn = 0, maxSpots = 4 } = {}) {
  const currentTurn = Number.isFinite(turn) ? turn : 0;
  const incomingList = (Array.isArray(incoming) ? incoming : []).map(normalizeCameraSpot).filter(Boolean);
  const maxAge = incomingList.length > 0 ? 2 : 3;
  const merged = (Array.isArray(existing) ? existing : [])
    .map(s => {
      const n = normalizeCameraSpot(s);
      if (!n) return null;
      const updatedTurn = Number.isFinite(s?.updatedTurn) ? s.updatedTurn : 0;
      const age = currentTurn > 0 ? Math.max(0, currentTurn - updatedTurn) : 0;
      if (currentTurn > 0 && age > maxAge) return null;
      const decayedWeight = age > 0 ? Math.max(0.32, Math.round((n.weight - age * 0.18) * 1000) / 1000) : n.weight;
      return { ...n, weight: decayedWeight, updatedTurn };
    })
    .filter(Boolean);

  for (const spot of incomingList) {
    const matchIdx = merged.findIndex(item => Math.hypot(item.cx - spot.cx, item.cy - spot.cy) < 0.085);
    if (matchIdx >= 0) {
      const prev = merged[matchIdx];
      const sameFinding = (prev.category || "") === (spot.category || "") && (prev.label || "") === (spot.label || "");
      const nextStreak = sameFinding ? Math.min(12, (prev.repeatStreak || 0) + 1) : 0;
      // Gently de-prioritize unchanged spots repeated turn after turn so new findings take spotlight!
      const streakPenalty = nextStreak >= 2 ? Math.min(0.35, (nextStreak - 1) * 0.08) : 0;
      merged[matchIdx] = {
        cx: Math.round((prev.cx * 0.35 + spot.cx * 0.65) * 10000) / 10000,
        cy: Math.round((prev.cy * 0.35 + spot.cy * 0.65) * 10000) / 10000,
        cw: Math.round((prev.cw * 0.35 + spot.cw * 0.65) * 10000) / 10000,
        ch: Math.round((prev.ch * 0.35 + spot.ch * 0.65) * 10000) / 10000,
        ...(spot.category || prev.category ? { category: spot.category || prev.category } : {}),
        ...(spot.label || prev.label ? { label: spot.label || prev.label } : {}),
        repeatStreak: nextStreak,
        weight: Math.round(Math.max(0.45, Math.max(0.78, spot.weight) - streakPenalty) * 1000) / 1000,
        updatedTurn: currentTurn,
      };
    } else {
      merged.push({ ...spot, repeatStreak: 0, weight: Math.max(0.84, spot.weight), updatedTurn: currentTurn });
    }
  }

  return merged
    .sort((a, b) => (b.weight - a.weight) || (b.updatedTurn - a.updatedTurn))
    .slice(0, maxSpots);
}

function pointInsideQuad(px, py, quad) {
  if (!Array.isArray(quad) || quad.length < 3) return false;
  let inside = false;
  for (let i = 0, j = quad.length - 1; i < quad.length; j = i++) {
    const [xi, yi] = quad[i];
    const [xj, yj] = quad[j];
    if ((yi > py) !== (yj > py) && px < xi + ((py - yi) * (xj - xi)) / (yj - yi)) {
      inside = !inside;
    }
  }
  return inside;
}

function expandQuad(quad, padFactor = 0.06) {
  if (!Array.isArray(quad) || quad.length < 3) return quad;
  const cx = quad.reduce((s, p) => s + p[0], 0) / quad.length;
  const cy = quad.reduce((s, p) => s + p[1], 0) / quad.length;
  const scale = 1 + padFactor * 2;
  return quad.map(([x, y]) => [cx + (x - cx) * scale, cy + (y - cy) * scale]);
}

function projectBoxViaHomography(H, cx, cy, cw, ch) {
  const center = applyHomography2D(H, cx, cy);
  if (!center) return null;
  const hx = cw / 2;
  const hy = ch / 2;
  const corners = [
    applyHomography2D(H, cx - hx, cy - hy),
    applyHomography2D(H, cx + hx, cy - hy),
    applyHomography2D(H, cx + hx, cy + hy),
    applyHomography2D(H, cx - hx, cy + hy),
  ].filter(Boolean);
  if (corners.length < 3) return null;
  const xs = corners.map(p => p[0]);
  const ys = corners.map(p => p[1]);
  const width = clamp(Math.max(...xs) - Math.min(...xs), 0.045, 0.42, 0.14);
  const height = clamp(Math.max(...ys) - Math.min(...ys), 0.05, 0.42, 0.16);
  return {
    x: center[0],
    y: center[1],
    w: width,
    h: height,
  };
}

export function projectCameraSpotToTableSpot(rawSpot, {
  camToProjH = null,
  camToBoardH = null,
  hudLayout = null,
  boardAspect = 16 / 9,
  id = "spot-0",
} = {}) {
  const spot = normalizeCameraSpot(rawSpot);
  if (!spot) return null;
  const hasProj = Array.isArray(camToProjH) && camToProjH.length === 9;
  const hasBoard = Array.isArray(camToBoardH) && camToBoardH.length === 9;
  if (!hasProj && !hasBoard) return null;

  const projBox = hasProj ? projectBoxViaHomography(camToProjH, spot.cx, spot.cy, spot.cw, spot.ch) : null;
  const boardBox = hasBoard ? projectBoxViaHomography(camToBoardH, spot.cx, spot.cy, spot.cw, spot.ch) : null;
  if (!projBox && !boardBox) return null;

  // Reject spots whose center lies clearly inside the printed game board (board rooms handle those cleanly).
  if (boardBox && boardBox.x > 0.03 && boardBox.x < 0.97 && boardBox.y > 0.03 && boardBox.y < 0.97) {
    return null;
  }

  // Reject spots that overlap the Xeno Hive HUD / Trigger Pad so highlights NEVER disturb the pad.
  if (boardBox && hudLayout) {
    const hudQuad = expandQuad(computeXenoHudBoardCorners(normalizeXenoAiHudLayout(hudLayout), boardAspect), 0.08);
    if (pointInsideQuad(boardBox.x, boardBox.y, hudQuad)) {
      return null;
    }
  }

  const px = projBox ? clamp(projBox.x, -1.6, 2.6, null) : null;
  const py = projBox ? clamp(projBox.y, -1.6, 2.6, null) : null;
  if (projBox && (px === null || py === null)) return null;

  // Drop wild homography blowups far outside the table
  if (projBox && (Math.abs(projBox.x - 0.5) > 2.2 || Math.abs(projBox.y - 0.5) > 2.2)) {
    return null;
  }

  const offProjector = projBox
    ? (px < 0.02 || px > 0.98 || py < 0.02 || py > 0.98)
    : false;

  return {
    id,
    px: projBox ? Math.round(px * 10000) / 10000 : null,
    py: projBox ? Math.round(py * 10000) / 10000 : null,
    pw: projBox ? Math.round(projBox.w * 10000) / 10000 : null,
    ph: projBox ? Math.round(projBox.h * 10000) / 10000 : null,
    bx: boardBox ? Math.round(clamp(boardBox.x, -1.6, 2.6, 0.5) * 10000) / 10000 : null,
    by: boardBox ? Math.round(clamp(boardBox.y, -1.6, 2.6, 0.5) * 10000) / 10000 : null,
    bw: boardBox ? Math.round(boardBox.w * 10000) / 10000 : null,
    bh: boardBox ? Math.round(boardBox.h * 10000) / 10000 : null,
    offProjector,
    weight: spot.weight,
    ...(spot.category && { category: spot.category }),
    ...(spot.label && { label: spot.label }),
  };
}

export const BOARD_SCAN_CHOREOGRAPHIES = Object.freeze([
  "sweep_lr",
  "sweep_rl",
  "sweep_tb",
  "dual_pincer",
]);

export function sanitizePublicScanFocus(raw) {
  if (!raw || typeof raw !== "object") return null;
  const rooms = (Array.isArray(raw.rooms) ? raw.rooms : [])
    .map(r => {
      const room = typeof r === "string" ? normalizeRoomNumber(r) : normalizeRoomNumber(r?.room);
      if (!room) return null;
      const cue = typeof r === "object" && typeof r?.cue === "string" ? r.cue.trim().slice(0, 24).toUpperCase() : null;
      return {
        room,
        weight: clamp(Number(typeof r === "object" ? r?.weight : 0.8), 0.2, 1.0, 0.8),
        ...(cue && { cue }),
      };
    })
    .filter(Boolean)
    .slice(0, 6);

  const tableSpots = (Array.isArray(raw.tableSpots) ? raw.tableSpots : [])
    .map((s, idx) => {
      if (!s || typeof s !== "object") return null;
      const hasProj = Number.isFinite(Number(s.px)) && Number.isFinite(Number(s.py));
      const hasBoard = Number.isFinite(Number(s.bx)) && Number.isFinite(Number(s.by));
      if (!hasProj && !hasBoard) return null;
      const category = normalizeSpotCategory(s.category);
      const label = normalizeSpotLabel(s.label, category);
      return {
        id: String(s.id || `spot-${idx}`),
        px: hasProj ? Number(s.px) : null,
        py: hasProj ? Number(s.py) : null,
        pw: hasProj ? clamp(Number(s.pw), 0.045, 0.42, 0.14) : null,
        ph: hasProj ? clamp(Number(s.ph), 0.05, 0.42, 0.16) : null,
        bx: hasBoard ? Number(s.bx) : null,
        by: hasBoard ? Number(s.by) : null,
        bw: hasBoard ? clamp(Number(s.bw), 0.05, 0.55, 0.18) : null,
        bh: hasBoard ? clamp(Number(s.bh), 0.05, 0.55, 0.20) : null,
        offProjector: Boolean(s.offProjector),
        weight: clamp(Number(s.weight), 0.2, 1.0, 0.75),
        ...(category && { category }),
        ...(label && { label }),
      };
    })
    .filter(Boolean)
    .slice(0, 5);

  const source = ["local", "hybrid_memory", "ai_scout"].includes(raw.source) ? raw.source : "local";
  const scanSeed = Number.isFinite(Number(raw.scanSeed)) ? (Math.abs(Math.trunc(Number(raw.scanSeed))) >>> 0) : null;
  const choreography = BOARD_SCAN_CHOREOGRAPHIES.includes(raw.choreography) ? raw.choreography : null;
  if (!rooms.length && !tableSpots.length && scanSeed === null && !choreography) return null;
  return {
    source,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : Date.now(),
    ...(scanSeed !== null && { scanSeed }),
    ...(choreography && { choreography }),
    rooms,
    tableSpots,
  };
}

export function buildLocalScanFocus({
  boardId = null,
  boardObservation = null,
  previousObservation = null,
  knownTableSpots = [],
  localTableSpots = [],
  cameraProjection = null,
  hudLayout = null,
  boardAspect = 16 / 9,
  turn = 0,
  scanSeed = null,
  choreography = null,
  now = Date.now(),
} = {}) {
  const topology = boardId ? getBoardTopology(boardId) : null;
  const validRoomSet = topology ? new Set(Object.keys(topology.rooms ?? {})) : null;

  // 1. Score interesting ON-BOARD rooms from live EdgeCrafter telemetry + turn-over-turn changes
  const roomScores = new Map();
  const roomCues = new Map();
  const byRoom = boardObservation?.byRoom ?? {};
  const prevByRoom = previousObservation?.byRoom ?? {};
  const allRooms = new Set([...Object.keys(byRoom), ...Object.keys(prevByRoom)]);

  for (const rawRoom of allRooms) {
    const room = normalizeRoomNumber(rawRoom);
    if (!room) continue;
    if (validRoomSet && !validRoomSet.has(room)) continue;
    const cur = byRoom[rawRoom] ?? {};
    const prev = prevByRoom[rawRoom] ?? {};
    const aliens = (cur.alien ?? 0) + (cur.larva ?? 0);
    const chars = cur.character ?? 0;
    const hazards = (cur.fire ?? 0) + (cur.malfunction ?? 0) + (cur["damage-cube"] ?? 0) + (cur.corpse ?? 0) + (cur.noise ?? 0);

    let changed = false;
    for (const k of new Set([...Object.keys(cur), ...Object.keys(prev)])) {
      if ((cur[k] ?? 0) !== (prev[k] ?? 0)) {
        changed = true;
        break;
      }
    }

    let score = 0;
    let cue = null;
    if ((cur.larva ?? 0) > 0 && chars > 0) { score += 13; cue = "LARVA + CREW"; }
    else if (aliens > 0 && chars > 0) { score += 10.5; cue = "COMBAT CONTACT"; }
    else if ((cur.larva ?? 0) > 0) { score += 8.0; cue = "LARVA SPOTTED"; }
    if (chars > 0) { score += 4.5 + Math.min(2, chars); cue ??= "PREY CONTACT"; }
    if (aliens > 0) { score += 4.0 + Math.min(2, aliens); cue ??= "INTRUDER"; }
    if (changed) { score += 5.5; cue ??= "MOVEMENT"; }
    if (hazards > 0) {
      score += 1.8 + Math.min(2, hazards * 0.6);
      cue ??= (cur.fire ?? 0) > 0 ? "FIRE HAZARD" : (cur.malfunction ?? 0) > 0 ? "MALFUNCTION" : "HAZARD";
    }

    if (score > 0.5) {
      if (score >= (roomScores.get(room) ?? 0)) {
        roomScores.set(room, score);
        if (cue) roomCues.set(room, cue);
      }
    }
  }

  const maxRoomScore = Math.max(1, ...roomScores.values());
  const rooms = [...roomScores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([room, sc]) => ({
      room,
      weight: Math.round(clamp(0.45 + 0.55 * (sc / maxRoomScore), 0.45, 1.0, 0.75) * 1000) / 1000,
      ...(roomCues.get(room) ? { cue: roomCues.get(room) } : {}),
    }));

  // 2. Combine AI-flagged tactical off-board spots (e.g. player boards with Larva / Wounds / Slime)
  //    with freshly changed local off-board regions. Avoid letting unchanged static table clutter
  //    (decks, boxes, calm boards) permanently occupy highlight slots once tactical or changed cues exist.
  const camCandidates = [];
  const cleanLocal = (Array.isArray(localTableSpots) ? localTableSpots : [])
    .map(normalizeCameraSpot)
    .filter(Boolean);
  const currentTurn = Number.isFinite(turn) ? turn : 0;
  const cleanKnown = (Array.isArray(knownTableSpots) ? knownTableSpots : [])
    .map(raw => {
      const n = normalizeCameraSpot(raw);
      if (!n) return null;
      const updatedTurn = Number.isFinite(raw?.updatedTurn) ? raw.updatedTurn : currentTurn;
      const age = currentTurn > 0 ? Math.max(0, currentTurn - updatedTurn) : 0;
      if (currentTurn > 0 && age > 3) return null;
      const effectiveWeight = age > 0 ? Math.max(0.42, n.weight - age * 0.14) : n.weight;
      return { ...n, weight: effectiveWeight, updatedTurn };
    })
    .filter(Boolean);

  for (const known of cleanKnown) {
    const overlappingLocal = cleanLocal.find(loc => Math.hypot(loc.cx - known.cx, loc.cy - known.cy) < 0.11);
    const repeatedTooLong = (known.repeatStreak || 0) >= 3 && !overlappingLocal?.changed;
    // Skip stale unchanged spots that have already been stared at 3+ consecutive turns when no change happened
    if (repeatedTooLong && (cleanKnown.length > 1 || rooms.length >= 2)) continue;
    camCandidates.push({
      ...known,
      weight: overlappingLocal?.changed
        ? 1.0
        : Math.min(0.95, Math.max(known.weight, 0.62)),
    });
  }

  const changedLocal = cleanLocal.filter(loc => loc.changed === true);
  for (const loc of changedLocal) {
    const dup = camCandidates.some(c => Math.hypot(c.cx - loc.cx, c.cy - loc.cy) < 0.09);
    if (!dup) camCandidates.push({ ...loc, weight: Math.max(0.94, loc.weight) });
  }

  // On Turn 1 only (before AI memory has seen any player board findings), allow at most 1 strong
  // non-empty printed player-board region; on Turn 2+, only show AI findings or fresh changes!
  if (camCandidates.length === 0 && currentTurn <= 1) {
    for (const loc of cleanLocal.filter(l => l.weight >= 0.78).slice(0, 1)) {
      camCandidates.push(loc);
    }
  }

  camCandidates.sort((a, b) => b.weight - a.weight);
  // Rotate multi-spot order gently across turns so Sauron's Eye visits different findings first each turn
  if (camCandidates.length > 1 && currentTurn > 0) {
    const shift = currentTurn % camCandidates.length;
    if (shift > 0) {
      camCandidates.push(...camCandidates.splice(0, shift));
    }
  }

  const camToProjH = cameraProjection?.camToProjH ?? null;
  const camToBoardH = cameraProjection?.camToBoardH ?? null;
  const effectiveAspect = Number.isFinite(Number(cameraProjection?.boardAspect))
    ? Number(cameraProjection.boardAspect)
    : boardAspect;

  const tableSpots = [];
  for (const cand of camCandidates) {
    if (tableSpots.length >= 4) break;
    const projected = projectCameraSpotToTableSpot(cand, {
      camToProjH,
      camToBoardH,
      hudLayout,
      boardAspect: effectiveAspect,
      id: `local-${tableSpots.length}`,
    });
    if (!projected) continue;
    const dupProj = tableSpots.some(t =>
      (projected.px !== null && t.px !== null && Math.hypot(projected.px - t.px, projected.py - t.py) < 0.08)
      || (projected.bx !== null && t.bx !== null && Math.hypot(projected.bx - t.bx, projected.by - t.by) < 0.09),
    );
    if (!dupProj) tableSpots.push(projected);
  }

  return sanitizePublicScanFocus({
    source: cleanKnown.length ? "hybrid_memory" : "local",
    updatedAt: now,
    ...(scanSeed !== null && { scanSeed }),
    ...(choreography && { choreography }),
    rooms,
    tableSpots,
  });
}

export function mergeAiScoutScanFocus(baseFocus, scoutResult, {
  boardId = null,
  cameraProjection = null,
  hudLayout = null,
  boardAspect = 16 / 9,
  scanSeed = null,
  choreography = null,
  now = Date.now(),
} = {}) {
  const topology = boardId ? getBoardTopology(boardId) : null;
  const validRoomSet = topology ? new Set(Object.keys(topology.rooms ?? {})) : null;

  const rawRooms = Array.isArray(scoutResult?.rooms) ? scoutResult.rooms : [];
  const seenRooms = new Set();
  const scoutRooms = [];
  for (let i = 0; i < rawRooms.length && scoutRooms.length < 4; i++) {
    const room = normalizeRoomNumber(rawRooms[i]);
    if (!room || seenRooms.has(room)) continue;
    if (validRoomSet && !validRoomSet.has(room)) continue;
    seenRooms.add(room);
    scoutRooms.push({
      room,
      weight: Math.round(Math.max(0.65, 1.0 - i * 0.1) * 1000) / 1000,
    });
  }

  const camToProjH = cameraProjection?.camToProjH ?? null;
  const camToBoardH = cameraProjection?.camToBoardH ?? null;
  const effectiveAspect = Number.isFinite(Number(cameraProjection?.boardAspect))
    ? Number(cameraProjection.boardAspect)
    : boardAspect;

  const rawSpots = Array.isArray(scoutResult?.tableSpots) ? scoutResult.tableSpots : [];
  const scoutSpots = [];
  for (let i = 0; i < rawSpots.length && scoutSpots.length < 4; i++) {
    const projected = projectCameraSpotToTableSpot(
      { ...rawSpots[i], weight: Math.max(0.7, 1.0 - i * 0.08) },
      {
        camToProjH,
        camToBoardH,
        hudLayout,
        boardAspect: effectiveAspect,
        id: `scout-${i}`,
      },
    );
    if (!projected) continue;
    const dupProj = scoutSpots.some(t =>
      (projected.px !== null && t.px !== null && Math.hypot(projected.px - t.px, projected.py - t.py) < 0.08),
    );
    if (!dupProj) scoutSpots.push(projected);
  }

  return sanitizePublicScanFocus({
    source: "ai_scout",
    updatedAt: now,
    scanSeed: scanSeed ?? baseFocus?.scanSeed ?? null,
    choreography: choreography ?? baseFocus?.choreography ?? null,
    rooms: scoutRooms.length ? scoutRooms : (baseFocus?.rooms ?? []),
    tableSpots: scoutSpots.length ? scoutSpots : (baseFocus?.tableSpots ?? []),
  });
}

export function getFindingSubCaption(category) {
  switch (String(category || "").toLowerCase()) {
    case "slime": return "SLIMED · EXTREME DANGER";
    case "wound": return "CRITICAL TRAUMA";
    case "larva": return "PARASITE HOST · LETHAL";
    case "contamination": return "INFECTION RISK";
    case "ammo": return "EXPOSED · LOW AMMO";
    case "hazard": return "ACTIVE HAZARD";
    default: return null;
  }
}

export const OFF_BOARD_SCAN_TIMING = Object.freeze({
  sweepSec: 1.05,
  acquireSec: 0.45,
  inspectSec: 2.25,
  stepDur: 3.75,
});

function createTimelinePrng(seed) {
  let s = (Math.abs(Math.trunc(Number(seed) || 0)) ^ 0x9e3779b9) >>> 0;
  if (!s) s = 0x51a7c3d1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

// Shared deterministic off-board scan show timeline used by BOTH runtime-xeno-hud.js (visuals)
// and output-xeno-audio.js (audio) so every searchlight sweep, lock-on thud, alien cue, and
// persistent Hive marking stays tightly synchronized without extra network messages.
export function computeOffBoardScanTimeline(spots, { scanSeed = 0, elapsedSec = 0 } = {}) {
  const validSpots = Array.isArray(spots) ? spots.filter(Boolean) : [];
  const { sweepSec, acquireSec, inspectSec, stepDur } = OFF_BOARD_SCAN_TIMING;
  if (!validSpots.length) {
    return {
      mode: "perimeter_sweep",
      orderedSpots: [],
      activeIndex: -1,
      prevIndex: -1,
      phase: "sweep",
      phaseProgress: 0,
      visitedIndices: [],
      cycleNumber: 0,
      stepIndex: 0,
      sweepSec,
      acquireSec,
      inspectSec,
      stepDur,
    };
  }

  const orderedSpots = [...validSpots];
  if (orderedSpots.length > 1) {
    const rand = createTimelinePrng(scanSeed);
    const shift = Math.floor(rand() * orderedSpots.length);
    if (shift > 0) orderedSpots.push(...orderedSpots.splice(0, shift));
    if (rand() > 0.5) orderedSpots.reverse();
  }

  const elapsed = Math.max(0, Number(elapsedSec) || 0);
  const stepIndex = Math.floor(elapsed / stepDur);
  const cycleNumber = Math.floor(stepIndex / orderedSpots.length);
  const activeIndex = stepIndex % orderedSpots.length;
  const prevIndex = stepIndex === 0 ? -1 : ((stepIndex - 1) % orderedSpots.length);
  const stepT = elapsed - stepIndex * stepDur;

  let phase = "inspect";
  let phaseProgress = 0;
  if (stepT < sweepSec) {
    phase = "sweep";
    phaseProgress = Math.max(0, Math.min(1, stepT / sweepSec));
  } else if (stepT < sweepSec + acquireSec) {
    phase = "acquire";
    phaseProgress = Math.max(0, Math.min(1, (stepT - sweepSec) / acquireSec));
  } else {
    phase = "inspect";
    phaseProgress = Math.max(0, Math.min(1, (stepT - sweepSec - acquireSec) / inspectSec));
  }

  // Every finding whose first lock-on moment has passed stays persistently marked for the rest of the scan!
  const visitedIndices = [];
  for (let i = 0; i < orderedSpots.length; i++) {
    const firstLockSec = i * stepDur + sweepSec;
    if (elapsed >= firstLockSec) {
      visitedIndices.push(i);
    }
  }

  return {
    mode: "finding_hunt",
    orderedSpots,
    activeIndex,
    prevIndex,
    phase,
    phaseProgress,
    visitedIndices,
    cycleNumber,
    stepIndex,
    sweepSec,
    acquireSec,
    inspectSec,
    stepDur,
  };
}

// Deterministic on-board scanning sweep state used by runtime-xeno-hud.js.
// Every choreography sweeps continuously across 100% of the board (0..1) and only wraps
// once every beam AND its entire trailing glow + shadow blur have fully exited the board —
// never cutting off or disappearing mid-board!
export function computeBoardScanSweepState(choreography = "sweep_lr", elapsedSec = 0, {
  trailFracX = 0.20,
  trailFracY = 0.22,
  glowFracX = 0.02,
  glowFracY = 0.025,
} = {}) {
  const choreo = BOARD_SCAN_CHOREOGRAPHIES.includes(choreography) ? choreography : "sweep_lr";
  const elapsed = Math.max(0, Number(elapsedSec) || 0);
  const tX = Math.max(0.12, Math.min(0.45, Number(trailFracX) || 0.20));
  const tY = Math.max(0.12, Math.min(0.45, Number(trailFracY) || 0.22));
  const gX = Math.max(0.01, Math.min(0.15, Number(glowFracX) || 0.02));
  const gY = Math.max(0.01, Math.min(0.15, Number(glowFracY) || 0.025));

  const entryX = Math.max(tX * 0.16, gX) + 0.02;
  const exitX = Math.max(tX, gX) + 0.03;
  const spanX = 1 + entryX + exitX;

  const entryY = Math.max(tY * 0.16, gY) + 0.02;
  const exitY = Math.max(tY, gY) + 0.03;
  const spanY = 1 + entryY + exitY;

  if (choreo === "sweep_rl") {
    const speed = 0.40;
    const dist = elapsed * speed;
    const cyclePos = dist % spanX;
    const pos = (1 + entryX) - cyclePos;
    return {
      choreography: choreo,
      completedFirstPass: dist >= spanX,
      span: spanX,
      entryMargin: entryX,
      exitMargin: exitX,
      beams: [{ axis: "x", pos, dirSign: -1 }],
    };
  }

  if (choreo === "sweep_tb") {
    const speed = 0.44;
    const dist = elapsed * speed;
    const cyclePos = dist % spanY;
    const pos = -entryY + cyclePos;
    return {
      choreography: choreo,
      completedFirstPass: dist >= spanY,
      span: spanY,
      entryMargin: entryY,
      exitMargin: exitY,
      beams: [{ axis: "y", pos, dirSign: 1 }],
    };
  }

  if (choreo === "dual_pincer") {
    // Two opposing vertical beams entering from opposite bulkheads, crossing through the center,
    // and sweeping ALL the way across to the opposite bulkheads until fully offscreen before looping!
    const speed = 0.36;
    const dist = elapsed * speed;
    const cyclePos = dist % spanX;
    const posL = -entryX + cyclePos;
    const posR = (1 + entryX) - cyclePos;
    return {
      choreography: choreo,
      completedFirstPass: dist >= spanX,
      span: spanX,
      entryMargin: entryX,
      exitMargin: exitX,
      beams: [
        { axis: "x", pos: posL, dirSign: 1 },
        { axis: "x", pos: posR, dirSign: -1 },
      ],
    };
  }

  const speed = 0.42;
  const dist = elapsed * speed;
  const cyclePos = dist % spanX;
  const pos = -entryX + cyclePos;
  return {
    choreography: "sweep_lr",
    completedFirstPass: dist >= spanX,
    span: spanX,
    entryMargin: entryX,
    exitMargin: exitX,
    beams: [{ axis: "x", pos, dirSign: 1 }],
  };
}

export const CARD_SCAN_STAGE_TIMING = Object.freeze({
  perSlotSec: 0.85,
  verifyFlashSec: 0.45,
  evalStepSec: 0.75,
});

// Deterministic optical Card Scanner stage timeline used by runtime-xeno-hud.js.
// Starts cleanly at Slot 0, scans every slot sequentially, and once all slots finish scanning,
// keeps EVERY slot (e.g. 2/2 or 3/3) permanently checked (`done`) while pulsing evaluation until chosen!
export function computeCardScanStageState(slotCount, elapsedSec = 0, {
  perSlotSec = CARD_SCAN_STAGE_TIMING.perSlotSec,
  verifyFlashSec = CARD_SCAN_STAGE_TIMING.verifyFlashSec,
  evalStepSec = CARD_SCAN_STAGE_TIMING.evalStepSec,
} = {}) {
  const count = Math.max(1, Math.min(6, Math.trunc(Number(slotCount) || 3)));
  const slotDur = Math.max(0.2, Number(perSlotSec) || CARD_SCAN_STAGE_TIMING.perSlotSec);
  const elapsed = Math.max(0, Number(elapsedSec) || 0);
  const totalScanSec = count * slotDur;

  if (elapsed < totalScanSec) {
    const activeIndex = Math.min(count - 1, Math.floor(elapsed / slotDur));
    const slotProgress = Math.max(0, Math.min(1, (elapsed - activeIndex * slotDur) / slotDur));
    const slots = [];
    for (let i = 0; i < count; i++) {
      slots.push({
        index: i,
        state: i < activeIndex ? "done" : i === activeIndex ? "scanning" : "queued",
        progress: i < activeIndex ? 1 : i === activeIndex ? slotProgress : 0,
        evaluating: false,
      });
    }
    return {
      phase: "scanning",
      slotCount: count,
      activeIndex,
      slotProgress,
      allScanned: false,
      verifyFlash: 0,
      evaluatingIndex: -1,
      slots,
    };
  }

  const evalElapsed = elapsed - totalScanSec;
  const flashDur = Math.max(0.05, Number(verifyFlashSec) || CARD_SCAN_STAGE_TIMING.verifyFlashSec);
  const stepDur = Math.max(0.2, Number(evalStepSec) || CARD_SCAN_STAGE_TIMING.evalStepSec);
  const verifyFlash = evalElapsed < flashDur ? Math.sin((evalElapsed / flashDur) * Math.PI) : 0;
  const evaluatingIndex = Math.floor(evalElapsed / stepDur) % count;
  const slots = [];
  for (let i = 0; i < count; i++) {
    slots.push({
      index: i,
      state: "done",
      progress: 1,
      evaluating: i === evaluatingIndex,
    });
  }
  return {
    phase: "evaluating",
    slotCount: count,
    activeIndex: -1,
    slotProgress: 1,
    allScanned: true,
    verifyFlash,
    evaluatingIndex,
    slots,
  };
}

// Compute the viewer-facing orientation for an off-board tabletop label at (x, y) around `boardPoly`
// so players sitting on ANY side of the table (top, bottom, left, right) read the text right-side-up
// rather than upside-down — even if the ceiling projector is rotated 90°/180° or tilted!
export function computeOffBoardBadgeOrientation({
  x,
  y,
  boardPoly = null,
  canvasW = 1920,
  canvasH = 1080,
} = {}) {
  let bcx = canvasW * 0.5;
  let bcy = canvasH * 0.5;
  let boardW = Math.max(1, canvasW * 0.55);
  let boardH = Math.max(1, canvasH * 0.55);
  let eRight = [1, 0];
  let eDown = [0, 1];

  if (Array.isArray(boardPoly) && boardPoly.length >= 4) {
    const [pTL, pTR, pBR, pBL] = boardPoly;
    bcx = (pTL[0] + pTR[0] + pBR[0] + pBL[0]) * 0.25;
    bcy = (pTL[1] + pTR[1] + pBR[1] + pBL[1]) * 0.25;
    const rx = ((pTR[0] - pTL[0]) + (pBR[0] - pBL[0])) * 0.5;
    const ry = ((pTR[1] - pTL[1]) + (pBR[1] - pBL[1])) * 0.5;
    const dx = ((pBL[0] - pTL[0]) + (pBR[0] - pTR[0])) * 0.5;
    const dy = ((pBL[1] - pTL[1]) + (pBR[1] - pTR[1])) * 0.5;
    const rLen = Math.hypot(rx, ry);
    const dLen = Math.hypot(dx, dy);
    if (rLen > 1 && dLen > 1) {
      boardW = rLen;
      boardH = dLen;
      eRight = [rx / rLen, ry / rLen];
      eDown = [dx / dLen, dy / dLen];
    }
  }

  const relX = (Number(x) || 0) - bcx;
  const relY = (Number(y) || 0) - bcy;
  const localX = relX * eRight[0] + relY * eRight[1];
  const localY = relX * eDown[0] + relY * eDown[1];

  const halfW = boardW * 0.5;
  const halfH = boardH * 0.5;
  const outTop = Math.max(0, -localY - halfH);
  const outBottom = Math.max(0, localY - halfH);
  const outLeft = Math.max(0, -localX - halfW);
  const outRight = Math.max(0, localX - halfW);

  let side;
  const maxOut = Math.max(outTop, outBottom, outLeft, outRight);
  if (maxOut > 0.5) {
    if (outBottom >= outTop && outBottom >= outLeft && outBottom >= outRight) side = "bottom";
    else if (outTop >= outLeft && outTop >= outRight) side = "top";
    else if (outLeft >= outRight) side = "left";
    else side = "right";
  } else {
    const normX = localX / Math.max(1, halfW);
    const normY = localY / Math.max(1, halfH);
    if (Math.abs(normY) >= Math.abs(normX)) {
      side = normY < 0 ? "top" : "bottom";
    } else {
      side = normX < 0 ? "left" : "right";
    }
  }

  // `inward` points from the player sitting at `side` toward the game board, matching
  // the canvas text's local "up" vector (sin(angle), -cos(angle)) so the text reads upright for them.
  let inward;
  if (side === "top") inward = [eDown[0], eDown[1]];
  else if (side === "bottom") inward = [-eDown[0], -eDown[1]];
  else if (side === "left") inward = [eRight[0], eRight[1]];
  else inward = [-eRight[0], -eRight[1]];

  const rawAngle = Math.atan2(inward[0], -inward[1]);
  const angle = Math.abs(rawAngle) < 1e-6 ? 0 : rawAngle;
  const along = [Math.cos(angle), Math.sin(angle)];
  return { side, angle, inward, along };
}
