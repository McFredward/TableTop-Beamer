// Freeform brush-painted animations domain model for Wargame / RPG boards.
// Pure ES module shared by server, browser runtime, Settings → Animations editor, and tests.
// Unlike board-game room/outside animations, brush animations are NOT bound to room polygons:
// users paint them directly onto the tabletop with an adjustable brush size.

export const BRUSH_EFFECT_KINDS = Object.freeze([
  "fire",
  "ice",
  "water",
  "poison",
  "lightning",
  "lava",
  "smoke",
  "arcane",
  "snow",
  "blood",
]);

export const BRUSH_BLEND_MODES = Object.freeze([
  "screen",
  "lighter",
  "source-over",
  "multiply",
]);

export const DEFAULT_BRUSH_ANIMATIONS = Object.freeze([
  Object.freeze({
    id: "brush-fire",
    name: "Fire",
    effect: "fire",
    assetType: "coded",
    assetRef: "fire",
    color: "#ff6b1a",
    secondaryColor: "#fde047",
    defaultBrushSizeIn: 3,
    opacity: 0.96,
    intensity: 1.05,
    speed: 1.0,
    softEdge: true,
    blendMode: "source-over",
    enabled: true,
    builtin: true,
  }),
  Object.freeze({
    id: "brush-ice",
    name: "Ice / Frost",
    effect: "ice",
    assetType: "coded",
    assetRef: "ice",
    color: "#38bdf8",
    secondaryColor: "#e0f2fe",
    defaultBrushSizeIn: 3.5,
    opacity: 0.92,
    intensity: 1.0,
    speed: 0.85,
    softEdge: true,
    blendMode: "source-over",
    enabled: true,
    builtin: true,
  }),
  Object.freeze({
    id: "brush-water",
    name: "Water",
    effect: "water",
    assetType: "coded",
    assetRef: "water",
    color: "#0ea5e9",
    secondaryColor: "#7dd3fc",
    defaultBrushSizeIn: 4,
    opacity: 0.85,
    intensity: 0.95,
    speed: 0.9,
    softEdge: true,
    blendMode: "source-over",
    enabled: true,
    builtin: true,
  }),
  Object.freeze({
    id: "brush-poison",
    name: "Poison / Acid",
    effect: "poison",
    assetType: "coded",
    assetRef: "poison",
    color: "#22c55e",
    secondaryColor: "#bef264",
    defaultBrushSizeIn: 3,
    opacity: 0.92,
    intensity: 1.0,
    speed: 0.9,
    softEdge: true,
    blendMode: "source-over",
    enabled: true,
    builtin: true,
  }),
  Object.freeze({
    id: "brush-lightning",
    name: "Lightning",
    effect: "lightning",
    assetType: "coded",
    assetRef: "lightning",
    color: "#60a5fa",
    secondaryColor: "#f8fafc",
    defaultBrushSizeIn: 2.5,
    opacity: 0.98,
    intensity: 1.15,
    speed: 1.25,
    softEdge: true,
    blendMode: "screen",
    enabled: true,
    builtin: true,
  }),
  Object.freeze({
    id: "brush-lava",
    name: "Lava / Magma",
    effect: "lava",
    assetType: "coded",
    assetRef: "lava",
    color: "#ea580c",
    secondaryColor: "#facc15",
    defaultBrushSizeIn: 3.5,
    opacity: 0.95,
    intensity: 1.05,
    speed: 0.7,
    softEdge: true,
    blendMode: "source-over",
    enabled: true,
    builtin: true,
  }),
  Object.freeze({
    id: "brush-smoke",
    name: "Smoke / Mist",
    effect: "smoke",
    assetType: "coded",
    assetRef: "smoke",
    color: "#94a3b8",
    secondaryColor: "#e2e8f0",
    defaultBrushSizeIn: 4.5,
    opacity: 0.78,
    intensity: 0.9,
    speed: 0.75,
    softEdge: true,
    blendMode: "source-over",
    enabled: true,
    builtin: true,
  }),
  Object.freeze({
    id: "brush-arcane",
    name: "Arcane Rift",
    effect: "arcane",
    assetType: "coded",
    assetRef: "arcane",
    color: "#a855f7",
    secondaryColor: "#e879f9",
    defaultBrushSizeIn: 3,
    opacity: 0.92,
    intensity: 1.05,
    speed: 0.95,
    softEdge: true,
    blendMode: "source-over",
    enabled: true,
    builtin: true,
  }),
  Object.freeze({
    id: "brush-snow",
    name: "Snow / Blizzard",
    effect: "snow",
    assetType: "coded",
    assetRef: "snow",
    color: "#e2e8f0",
    secondaryColor: "#ffffff",
    defaultBrushSizeIn: 4,
    opacity: 0.90,
    intensity: 0.95,
    speed: 0.85,
    softEdge: true,
    blendMode: "source-over",
    enabled: true,
    builtin: true,
  }),
  Object.freeze({
    id: "brush-blood",
    name: "Blood / Gore",
    effect: "blood",
    assetType: "coded",
    assetRef: "blood",
    color: "#6b0a0e",
    secondaryColor: "#991b1b",
    defaultBrushSizeIn: 2.5,
    opacity: 0.95,
    intensity: 1.05,
    speed: 0.5,
    softEdge: true,
    blendMode: "source-over",
    enabled: true,
    builtin: true,
  }),
]);

function clamp(v, min, max, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function safeColor(v, fallback = "#ff6b1a") {
  if (typeof v !== "string") return fallback;
  const t = v.trim();
  return /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(t) ? t : fallback;
}

function safeId(v, fallback) {
  const clean = typeof v === "string" ? v.trim() : "";
  return /^[\w.-]{1,64}$/.test(clean) ? clean : fallback;
}

function safeAssetRef(v, fallback = "fire") {
  if (typeof v !== "string") return fallback;
  const trimmed = v.trim().slice(0, 512);
  if (!trimmed) return fallback;
  return trimmed;
}

export function normalizeBrushAnimation(raw, fallback = null) {
  if (!raw || typeof raw !== "object") return fallback ? { ...fallback } : null;
  const base = fallback || DEFAULT_BRUSH_ANIMATIONS[0];
  const id = safeId(raw.id, base.id || `brush-${Date.now().toString(36)}`);
  const assetType = raw.assetType === "mp4" ? "mp4" : "coded";
  const rawEffect = String(raw.effect || (assetType === "coded" ? raw.assetRef : "") || base.effect || "fire").toLowerCase().trim();
  const effect = BRUSH_EFFECT_KINDS.includes(rawEffect) ? rawEffect : (base.effect || "fire");
  const assetRef = assetType === "mp4"
    ? safeAssetRef(raw.assetRef, "")
    : effect;
  const blendMode = BRUSH_BLEND_MODES.includes(raw.blendMode) ? raw.blendMode : (base.blendMode || "screen");
  return {
    id,
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 64) : (base.name || "Brush FX"),
    effect,
    assetType,
    assetRef,
    color: safeColor(raw.color, base.color || "#ff6b1a"),
    secondaryColor: safeColor(raw.secondaryColor, base.secondaryColor || "#fde047"),
    defaultBrushSizeIn: Number(clamp(raw.defaultBrushSizeIn, 0.5, 18, base.defaultBrushSizeIn ?? 3).toFixed(2)),
    opacity: Number(clamp(raw.opacity, 0.05, 1, base.opacity ?? 0.9).toFixed(2)),
    intensity: Number(clamp(raw.intensity, 0.1, 2, base.intensity ?? 1).toFixed(2)),
    speed: Number(clamp(raw.speed, 0.1, 3, base.speed ?? 1).toFixed(2)),
    softEdge: raw.softEdge !== undefined ? raw.softEdge !== false : (base.softEdge !== false),
    blendMode,
    enabled: raw.enabled !== undefined ? raw.enabled !== false : (base.enabled !== false),
    builtin: Boolean(base.builtin && id === base.id) || raw.builtin === true,
  };
}

export function normalizeBrushAnimationsList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set();
  const out = [];
  const builtinById = new Map(DEFAULT_BRUSH_ANIMATIONS.map(b => [b.id, b]));
  for (const item of rawList.slice(0, 64)) {
    if (!item || typeof item !== "object") continue;
    const base = builtinById.get(item.id) || null;
    const norm = normalizeBrushAnimation(item, base);
    if (!norm || seen.has(norm.id)) continue;
    seen.add(norm.id);
    out.push(norm);
  }
  return out;
}

export function resolveBoardBrushAnimations(platformConfig = null) {
  const savedList = normalizeBrushAnimationsList(platformConfig?.brushAnimations);
  const savedById = new Map(savedList.map(a => [a.id, a]));
  const result = [];
  for (const builtin of DEFAULT_BRUSH_ANIMATIONS) {
    if (savedById.has(builtin.id)) {
      result.push({ ...savedById.get(builtin.id), builtin: true });
    } else {
      result.push({ ...builtin });
    }
  }
  const builtinIds = new Set(DEFAULT_BRUSH_ANIMATIONS.map(b => b.id));
  for (const item of savedList) {
    if (!builtinIds.has(item.id)) {
      result.push({ ...item, builtin: false });
    }
  }
  return result;
}

if (typeof window !== "undefined") {
  window.TT_BEAMER_BRUSH_ANIMATIONS = {
    BRUSH_EFFECT_KINDS,
    BRUSH_BLEND_MODES,
    DEFAULT_BRUSH_ANIMATIONS,
    normalizeBrushAnimation,
    normalizeBrushAnimationsList,
    resolveBoardBrushAnimations,
  };
}
