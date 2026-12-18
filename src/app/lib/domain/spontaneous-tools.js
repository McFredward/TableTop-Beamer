// Spontaneous tabletop tools domain (Step 2).
// Pure ES module for ephemeral/live rulers, freehand stamps/templates, and geometry highlights
// synchronized across all clients and usable by both users and Game Extensions.

import {
  BRUSH_BLEND_MODES,
  BRUSH_EFFECT_KINDS,
} from "./brush-animations.js";
import {
  normalizeMeasureUnit,
  normalizeObjectStates,
  normalizeUnit,
  RENDER_PLANES,
} from "./platform-board.js";

export const STAMP_KINDS = Object.freeze(["circle", "ring", "cone", "rect", "arrow", "effect", "freehand", "note", "fx-brush", "cutout"]);
export const FOG_EFFECTS = Object.freeze(["solid", "mist", "clouds", "arcane", "embers", "storm", "blizzard", "toxic", "void"]);
export const CLIENT_ROLES = Object.freeze([
  Object.freeze({ id: "player-a", label: "Player A", color: "#38bdf8" }),
  Object.freeze({ id: "player-b", label: "Player B", color: "#f43f5e" }),
  Object.freeze({ id: "player-c", label: "Player C", color: "#22c55e" }),
  Object.freeze({ id: "player-d", label: "Player D", color: "#f59e0b" }),
  Object.freeze({ id: "gm", label: "Game Master", color: "#a855f7" }),
  Object.freeze({ id: "observer", label: "Observer", color: "#94a3b8" }),
]);

// Generic starter palette of parametric stamps (editable/extensible per board or kit pack).
export const DEFAULT_STAMP_TEMPLATES = Object.freeze([
  Object.freeze({ id: "obj-3in", label: '3" Control Ring', kind: "ring", innerRadius: 0.79, outerRadius: 3.79, unit: "in", color: "#22c55e", fillOpacity: 0.16, renderPlane: "floor" }),
  Object.freeze({ id: "aura-6in", label: '6" Aura / Move', kind: "circle", radius: 6, unit: "in", color: "#38bdf8", fillOpacity: 0.14, renderPlane: "floor" }),
  Object.freeze({ id: "screen-9in", label: '9" Screen / Reserve', kind: "circle", radius: 9, unit: "in", color: "#f59e0b", fillOpacity: 0.12, dashed: true, renderPlane: "floor" }),
  Object.freeze({ id: "range-12in", label: '12" Range / Charge', kind: "circle", radius: 12, unit: "in", color: "#a855f7", fillOpacity: 0.1, dashed: true, renderPlane: "floor" }),
  Object.freeze({ id: "blast-3in", label: '3" Blast Template', kind: "circle", radius: 1.5, unit: "in", color: "#ef4444", fillOpacity: 0.28, renderPlane: "floor" }),
  Object.freeze({ id: "cone-8in", label: '8" Cone Template', kind: "cone", length: 8, angleDeg: 45, unit: "in", color: "#fb923c", fillOpacity: 0.24, renderPlane: "floor" }),
  Object.freeze({ id: "smoke-cloud", label: '3" Smoke / Cloud', kind: "circle", radius: 3, unit: "in", color: "#94a3b8", fillOpacity: 0.35, renderPlane: "surface" }),
  Object.freeze({ id: "crater-fx", label: "Crater / Burn Mark", kind: "effect", radius: 2, unit: "in", color: "#f97316", fillOpacity: 0.4, animationType: "fire", playbackMode: "play-then-freeze", renderPlane: "floor" }),
]);

function clamp(v, min, max, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function safeId(v, prefix) {
  const clean = typeof v === "string" ? v.trim() : "";
  return /^[\w.-]{1,64}$/.test(clean) ? clean : `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function validPoint(pt) {
  return Array.isArray(pt) && pt.length === 2 &&
    Number.isFinite(Number(pt[0])) && Number.isFinite(Number(pt[1])) &&
    Number(pt[0]) >= -0.5 && Number(pt[0]) <= 1.5 &&
    Number(pt[1]) >= -0.5 && Number(pt[1]) <= 1.5;
}

function safeColor(v, fallback = "#38bdf8") {
  if (typeof v !== "string") return fallback;
  const t = v.trim();
  return /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(t) ? t : fallback;
}

export function normalizeClientRole(raw) {
  const id = typeof raw?.id === "string" ? raw.id.trim() : (typeof raw === "string" ? raw.trim() : "player-a");
  const preset = CLIENT_ROLES.find(r => r.id === id) ?? CLIENT_ROLES[0];
  return {
    id: preset.id,
    label: typeof raw?.label === "string" && raw.label.trim() ? raw.label.trim().slice(0, 32) : preset.label,
    color: safeColor(raw?.color, preset.color),
  };
}

export function normalizeRuler(raw, now = Date.now()) {
  if (!raw || typeof raw !== "object" || !validPoint(raw.start) || !validPoint(raw.end)) return null;
  const rangeBands = Array.isArray(raw.rangeBands)
    ? raw.rangeBands.map(Number).filter(v => Number.isFinite(v) && v > 0 && v <= 500).sort((a, b) => a - b).slice(0, 8)
    : [];
  return {
    id: safeId(raw.id, "ruler"),
    ownerClientId: typeof raw.ownerClientId === "string" ? raw.ownerClientId.slice(0, 64) : null,
    ownerRole: typeof raw.ownerRole === "string" ? raw.ownerRole.slice(0, 32) : "player-a",
    color: safeColor(raw.color, "#38bdf8"),
    start: [Number(raw.start[0]), Number(raw.start[1])],
    end: [Number(raw.end[0]), Number(raw.end[1])],
    unit: raw.unit === "norm" ? "norm" : normalizeMeasureUnit(raw.unit, "in"),
    rangeBands,
    checkLoS: raw.checkLoS === true,
    persistent: raw.persistent === true,
    label: typeof raw.label === "string" ? raw.label.trim().slice(0, 48) : "",
    createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : now,
    expiresAt: Number.isFinite(Number(raw.expiresAt)) ? Number(raw.expiresAt) : null,
  };
}

export function normalizeStamp(raw, now = Date.now()) {
  if (!raw || typeof raw !== "object") return null;
  const kind = STAMP_KINDS.includes(raw.kind) ? raw.kind : "circle";
  let points = null;
  let rect = null;
  const cutoutShape = kind === "cutout" ? (raw.cutoutShape === "brush" ? "brush" : "rect") : null;
  if (kind === "freehand" || kind === "fx-brush" || (kind === "cutout" && cutoutShape === "brush")) {
    const minPts = (kind === "fx-brush" || kind === "cutout") ? 1 : 2;
    if (!Array.isArray(raw.points) || raw.points.length < minPts) return null;
    points = raw.points
      .filter(validPoint)
      .slice(0, 400)
      .map(p => [Number(Number(p[0]).toFixed(5)), Number(Number(p[1]).toFixed(5))]);
    if (points.length < minPts) return null;
  }
  if (kind === "cutout" && cutoutShape === "rect") {
    const rArr = Array.isArray(raw.rect) && raw.rect.length === 4 ? raw.rect.map(Number) : null;
    if (!rArr || !rArr.every(Number.isFinite)) return null;
    const x0 = Math.max(-0.1, Math.min(1.1, Math.min(rArr[0], rArr[2])));
    const y0 = Math.max(-0.1, Math.min(1.1, Math.min(rArr[1], rArr[3])));
    const x1 = Math.max(-0.1, Math.min(1.1, Math.max(rArr[0], rArr[2])));
    const y1 = Math.max(-0.1, Math.min(1.1, Math.max(rArr[1], rArr[3])));
    if (x1 - x0 < 0.004 || y1 - y0 < 0.004) return null;
    rect = [Number(x0.toFixed(5)), Number(y0.toFixed(5)), Number(x1.toFixed(5)), Number(y1.toFixed(5))];
  }
  let center = validPoint(raw.center) ? [Number(raw.center[0]), Number(raw.center[1])] : null;
  if (!center && rect) {
    center = [Number(((rect[0] + rect[2]) * 0.5).toFixed(5)), Number(((rect[1] + rect[3]) * 0.5).toFixed(5))];
  }
  if (!center && points?.length) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const [x, y] of points) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    center = [Number(((minX + maxX) * 0.5).toFixed(5)), Number(((minY + maxY) * 0.5).toFixed(5))];
  }
  if (!center) return null;
  const unit = raw.unit === "norm" ? "norm" : normalizeUnit(raw.unit, "in");
  const states = normalizeObjectStates(raw.states);
  const activeStateId = typeof raw.activeStateId === "string" && states.some(s => s.id === raw.activeStateId)
    ? raw.activeStateId : (states[0]?.id ?? null);
  const target = validPoint(raw.target) ? [Number(raw.target[0]), Number(raw.target[1])] : null;
  return {
    id: safeId(raw.id, "stamp"),
    kind,
    center,
    ...(points ? { points } : {}),
    ...(rect ? { rect } : {}),
    ...(target ? { target } : {}),
    unit,
    radius: clamp(raw.radius, 0.01, 500, 3),
    innerRadius: clamp(raw.innerRadius, 0, 500, 0),
    outerRadius: clamp(raw.outerRadius, 0.01, 500, clamp(raw.radius, 0.01, 500, 3)),
    width: clamp(raw.width, 0.01, 500, 6),
    height: clamp(raw.height, 0.01, 500, 4),
    length: clamp(raw.length, 0.01, 500, 8),
    angleDeg: clamp(raw.angleDeg, 5, 355, 45),
    rotationDeg: clamp(raw.rotationDeg, -360, 360, 0),
    label: typeof raw.label === "string" ? raw.label.trim().slice(0, 64) : "",
    color: safeColor(raw.color, "#38bdf8"),
    strokeColor: safeColor(raw.strokeColor ?? raw.color, "#38bdf8"),
    fillOpacity: clamp(raw.fillOpacity, 0, 1, 0.18),
    strokeOpacity: clamp(raw.strokeOpacity, 0.1, 1, 0.95),
    strokeWidth: clamp(raw.strokeWidth, 1, 32, 2.5),
    dashed: raw.dashed === true,
    renderPlane: RENDER_PLANES.includes(raw.renderPlane) ? raw.renderPlane : "floor",
    layerId: typeof raw.layerId === "string" && raw.layerId.trim() ? raw.layerId.trim().slice(0, 64) : null,
    ownerRole: typeof raw.ownerRole === "string" ? raw.ownerRole.slice(0, 32) : "player-a",
    sourceTag: typeof raw.sourceTag === "string" ? raw.sourceTag.slice(0, 64) : null,
    ...(typeof raw.animationType === "string" && raw.animationType.trim() ? { animationType: raw.animationType.trim().slice(0, 80) } : {}),
    ...(typeof raw.playbackMode === "string" && raw.playbackMode.trim() ? { playbackMode: raw.playbackMode.trim().slice(0, 32) } : {}),
    ...(kind === "fx-brush" ? {
      fxMode: raw.fxMode === "erase" ? "erase" : "paint",
      brushAnimId: typeof raw.brushAnimId === "string" && raw.brushAnimId.trim() ? raw.brushAnimId.trim().slice(0, 64) : (raw.fxMode === "erase" ? "all" : "brush-fire"),
      effect: BRUSH_EFFECT_KINDS.includes(String(raw.effect || "").toLowerCase()) ? String(raw.effect).toLowerCase() : "fire",
      assetType: raw.assetType === "mp4" ? "mp4" : "coded",
      assetRef: typeof raw.assetRef === "string" && raw.assetRef.trim() ? raw.assetRef.trim().slice(0, 512) : (BRUSH_EFFECT_KINDS.includes(String(raw.effect || "").toLowerCase()) ? String(raw.effect).toLowerCase() : "fire"),
      secondaryColor: safeColor(raw.secondaryColor, "#fde047"),
      brushSizeIn: Number(clamp(raw.brushSizeIn ?? raw.radius, 0.35, 24, 3).toFixed(2)),
      opacity: Number(clamp(raw.opacity ?? raw.fillOpacity, 0.05, 1, 0.9).toFixed(2)),
      brushHardness: Number(clamp(raw.brushHardness, 0.1, 1, raw.softEdge === false ? 0.95 : 0.5).toFixed(2)),
      intensity: Number(clamp(raw.intensity, 0.1, 2, 1).toFixed(2)),
      speed: Number(clamp(raw.speed, 0.1, 3, 1).toFixed(2)),
      softEdge: raw.softEdge !== false,
      blendMode: BRUSH_BLEND_MODES.includes(raw.blendMode) ? raw.blendMode : "source-over",
    } : {}),
    ...(kind === "cutout" ? {
      cutoutShape,
      ...(cutoutShape === "brush" ? {
        brushSizeIn: Number(clamp(raw.brushSizeIn ?? raw.radius, 0.35, 24, 2.5).toFixed(2)),
      } : {}),
    } : {}),
    ...(states.length ? { states, activeStateId } : {}),
    createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : now,
    expiresAt: Number.isFinite(Number(raw.expiresAt)) ? Number(raw.expiresAt) : null,
  };
}

export function normalizeFogOperation(raw, idx = 0) {
  if (!raw || typeof raw !== "object") return null;
  const mode = raw.mode === "hide" ? "hide" : "reveal";
  const shape = raw.shape === "circle" ? "circle" : "rect";
  const id = safeId(raw.id, `fog-${idx + 1}`);
  if (shape === "circle") {
    const center = validPoint(raw.center) ? [Number(Number(raw.center[0]).toFixed(5)), Number(Number(raw.center[1]).toFixed(5))] : null;
    const rx = clamp(raw.rx ?? raw.radiusNorm?.[0], 0.004, 1.5, null);
    const ry = clamp(raw.ry ?? raw.radiusNorm?.[1] ?? rx, 0.004, 1.5, null);
    if (!center || rx === null || ry === null) return null;
    return { id, mode, shape, center, rx: Number(rx.toFixed(5)), ry: Number(ry.toFixed(5)) };
  }
  const rect = Array.isArray(raw.rect) && raw.rect.length === 4 ? raw.rect.map(Number) : null;
  if (!rect || !rect.every(Number.isFinite)) return null;
  const x0 = Math.max(-0.1, Math.min(1.1, Math.min(rect[0], rect[2])));
  const y0 = Math.max(-0.1, Math.min(1.1, Math.min(rect[1], rect[3])));
  const x1 = Math.max(-0.1, Math.min(1.1, Math.max(rect[0], rect[2])));
  const y1 = Math.max(-0.1, Math.min(1.1, Math.max(rect[1], rect[3])));
  if (x1 - x0 < 0.004 || y1 - y0 < 0.004) return null;
  return {
    id,
    mode,
    shape: "rect",
    rect: [Number(x0.toFixed(5)), Number(y0.toFixed(5)), Number(x1.toFixed(5)), Number(y1.toFixed(5))],
  };
}

export function normalizeFogOfWar(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const enabled = src.enabled === true;
  const dashboardOpacity = Number(clamp(src.dashboardOpacity, 0.15, 0.95, 0.62).toFixed(2));
  const softEdge = src.softEdge !== false;
  const dmPeekBattlemap = src.dmPeekBattlemap !== false;
  const effect = FOG_EFFECTS.includes(src.effect) ? src.effect : "solid";
  const operations = (Array.isArray(src.operations) ? src.operations : [])
    .map((op, idx) => normalizeFogOperation(op, idx))
    .filter(Boolean)
    .slice(-160);
  return { enabled, dashboardOpacity, softEdge, dmPeekBattlemap, effect, operations };
}

export function normalizeHighlight(raw, now = Date.now()) {
  if (!raw || typeof raw !== "object") return null;
  const kind = ["polygon", "circle", "arrow", "ring"].includes(raw.kind) ? raw.kind : "circle";
  const out = {
    id: safeId(raw.id, "hl"),
    kind,
    color: safeColor(raw.color, "#f59e0b"),
    label: typeof raw.label === "string" ? raw.label.trim().slice(0, 64) : "",
    pulse: raw.pulse !== false,
    renderPlane: RENDER_PLANES.includes(raw.renderPlane) ? raw.renderPlane : "floor",
    source: typeof raw.source === "string" ? raw.source.slice(0, 64) : "manual",
    createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : now,
    expiresAt: Number.isFinite(Number(raw.expiresAt)) ? Number(raw.expiresAt) : null,
  };
  if (kind === "polygon") {
    if (!Array.isArray(raw.polygon) || raw.polygon.length < 3 || !raw.polygon.every(validPoint)) return null;
    out.polygon = raw.polygon.map(([x, y]) => [Number(x), Number(y)]);
  } else if (kind === "arrow") {
    if (!validPoint(raw.from) || !validPoint(raw.to)) return null;
    out.from = [Number(raw.from[0]), Number(raw.from[1])];
    out.to = [Number(raw.to[0]), Number(raw.to[1])];
  } else {
    if (!validPoint(raw.center)) return null;
    out.center = [Number(raw.center[0]), Number(raw.center[1])];
    out.radius = clamp(raw.radius, 0.01, 500, 2);
    out.unit = raw.unit === "norm" ? "norm" : normalizeUnit(raw.unit, "in");
  }
  return out;
}

export function cycleStateId(states, currentId) {
  if (!Array.isArray(states) || states.length === 0) return null;
  const idx = states.findIndex(s => s.id === currentId);
  return states[(idx + 1) % states.length].id;
}

export function pruneExpiredTools(tools, now = Date.now()) {
  const keep = item => !item.expiresAt || item.expiresAt > now;
  return {
    rulers: (tools?.rulers ?? []).filter(keep),
    stamps: (tools?.stamps ?? []).filter(keep),
    highlights: (tools?.highlights ?? []).filter(keep),
  };
}

if (typeof window !== "undefined") {
  window.TT_BEAMER_SPONTANEOUS_TOOLS = {
    STAMP_KINDS,
    FOG_EFFECTS,
    CLIENT_ROLES,
    DEFAULT_STAMP_TEMPLATES,
    normalizeClientRole,
    normalizeRuler,
    normalizeStamp,
    normalizeFogOperation,
    normalizeFogOfWar,
    normalizeHighlight,
    cycleStateId,
    pruneExpiredTools,
  };
}
