// Generic modular tabletop platform domain model (Step 1).
// Pure ES module shared by server.mjs, browser runtime, and tests.
// Provides physical scale & unit math, board surface modes, layer presets,
// parametric shapes (circle/ring/cone/rect/line), object states, and 2.5D elevation.

import { normalizeBrushAnimationsList } from "./brush-animations.js";

export const PLATFORM_SCHEMA = "tt-beamer.platform.v1";

export const GAME_CATEGORIES = Object.freeze(["boardgame", "wargame", "rpg"]);
export const LENGTH_UNITS = Object.freeze(["in", "cm", "mm"]);
export const MEASURE_DISPLAY_UNITS = Object.freeze(["in", "cm", "mm", "ft", "m", "sq"]);
export const BACKGROUND_MODES = Object.freeze(["image", "blank", "camera-snapshot"]);
export const MAT_CONTRASTS = Object.freeze(["dark", "neutral", "light"]);
export const GRID_KINDS = Object.freeze(["square", "hex", "ruler"]);
export const TABLE_SHAPE_FIT_MODES = Object.freeze(["table-shape", "rectangle"]);
export const DETECTED_TABLE_SHAPES = Object.freeze([
  "rectangle",
  "rounded-rectangle",
  "oval",
  "circle",
  "polygon",
  "unknown",
]);
export const RENDER_PLANES = Object.freeze(["floor", "surface", "overlay"]);
export const PARAMETRIC_SHAPES = Object.freeze(["circle", "ring", "cone", "rect", "line"]);

const MM_PER_UNIT = Object.freeze({
  mm: 1,
  cm: 10,
  in: 25.4,
  // Standard tabletop RPG scales: 1" grid square = 5 ft (D&D/Pathfinder) or 1.5 m (metric RPG)
  ft: 25.4 / 5,
  m: 25.4 / 1.5,
  sq: 25.4,
});

export const PHYSICAL_SIZE_PRESETS = Object.freeze([
  Object.freeze({ id: "skirmish-22x30", label: 'Skirmish 22" × 30" (Kill Team / Warcry / OPR Firefight)', width: 30, height: 22, unit: "in" }),
  Object.freeze({ id: "skirmish-36x36", label: 'Square 36" × 36" (Skirmish / Necromunda / Mordheim)', width: 36, height: 36, unit: "in" }),
  Object.freeze({ id: "compact-44x30", label: 'Compact 44" × 30" (Combat Patrol / OPR 1000-1500pt)', width: 44, height: 30, unit: "in" }),
  Object.freeze({ id: "full-60x44", label: 'Full Battlefield 60" × 44" (Strike Force / AoS / OPR 2000pt)', width: 60, height: 44, unit: "in" }),
  Object.freeze({ id: "rpg-36x24", label: 'RPG Battlemap 36" × 24" (1" Grid)', width: 36, height: 24, unit: "in" }),
  Object.freeze({ id: "metric-120x90", label: "Metric 120 × 90 cm", width: 120, height: 90, unit: "cm" }),
]);

export const MAT_CONTRAST_STYLES = Object.freeze({
  dark: Object.freeze({ strokeWidthScale: 1.15, glowAlpha: 0.45, fillAlphaScale: 0.9, labelBgAlpha: 0.82 }),
  neutral: Object.freeze({ strokeWidthScale: 1.0, glowAlpha: 0.3, fillAlphaScale: 1.0, labelBgAlpha: 0.78 }),
  light: Object.freeze({ strokeWidthScale: 1.3, glowAlpha: 0.18, fillAlphaScale: 1.15, labelBgAlpha: 0.9 }),
});

function clamp(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function safeId(value, fallback) {
  const clean = typeof value === "string" ? value.trim() : "";
  return /^[\w.-]{1,64}$/.test(clean) ? clean : fallback;
}

function safeColor(value, fallback = "#38bdf8") {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(trimmed)) return trimmed;
  if (/^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/i.test(trimmed)) return trimmed;
  return fallback;
}

export function normalizeUnit(unit, fallback = "in") {
  const key = String(unit || "").trim().toLowerCase();
  return LENGTH_UNITS.includes(key) ? key : fallback;
}

export function normalizeMeasureUnit(unit, fallback = "in") {
  const key = String(unit || "").trim().toLowerCase();
  return MEASURE_DISPLAY_UNITS.includes(key) ? key : fallback;
}

export function toUnit(value, fromUnit = "in", targetUnit = "in") {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const src = MM_PER_UNIT[normalizeMeasureUnit(fromUnit)] ?? 25.4;
  const dst = MM_PER_UNIT[normalizeMeasureUnit(targetUnit)] ?? 25.4;
  return (n * src) / dst;
}

export function normalizePhysicalSize(raw) {
  if (!raw || typeof raw !== "object") return null;
  const unit = normalizeUnit(raw.unit, "in");
  const width = clamp(raw.width, 1, 5000, null);
  const height = clamp(raw.height, 1, 5000, null);
  if (width === null || height === null) return null;
  return {
    width,
    height,
    unit,
    ...(typeof raw.presetId === "string" && raw.presetId.trim() ? { presetId: raw.presetId.trim().slice(0, 64) } : {}),
  };
}

export function unitToBoard(value, axis, physicalSize, valueUnit) {
  if (!physicalSize) return Number(value) || 0;
  const inBoardUnits = toUnit(value, valueUnit ?? physicalSize.unit, physicalSize.unit);
  const span = axis === "y" ? physicalSize.height : physicalSize.width;
  return span > 0 ? inBoardUnits / span : 0;
}

export function boardToUnit(normDelta, axis, physicalSize, targetUnit) {
  if (!physicalSize) return Number(normDelta) || 0;
  const span = axis === "y" ? physicalSize.height : physicalSize.width;
  const raw = (Number(normDelta) || 0) * span;
  return toUnit(raw, physicalSize.unit, targetUnit ?? physicalSize.unit);
}

export function boardPointToPhysical(point, physicalSize, targetUnit) {
  if (!Array.isArray(point) || point.length < 2) return [0, 0];
  return [
    boardToUnit(point[0], "x", physicalSize, targetUnit),
    boardToUnit(point[1], "y", physicalSize, targetUnit),
  ];
}

export function physicalPointToBoard(point, physicalSize, pointUnit) {
  if (!Array.isArray(point) || point.length < 2) return [0, 0];
  return [
    unitToBoard(point[0], "x", physicalSize, pointUnit),
    unitToBoard(point[1], "y", physicalSize, pointUnit),
  ];
}

export function measureBoardDistance(p1, p2, physicalSize, displayUnit) {
  const dxNorm = (Number(p2?.[0]) || 0) - (Number(p1?.[0]) || 0);
  const dyNorm = (Number(p2?.[1]) || 0) - (Number(p1?.[1]) || 0);
  if (!physicalSize) {
    const normDist = Math.hypot(dxNorm, dyNorm);
    return {
      distance: normDist,
      unit: "norm",
      inches: null,
      cm: null,
      mm: null,
      dx: dxNorm,
      dy: dyNorm,
      angleDeg: Math.atan2(dyNorm, dxNorm) * (180 / Math.PI),
    };
  }
  const unit = normalizeMeasureUnit(displayUnit ?? physicalSize.unit, physicalSize.unit);
  const dx = boardToUnit(dxNorm, "x", physicalSize, unit);
  const dy = boardToUnit(dyNorm, "y", physicalSize, unit);
  const distance = Math.hypot(dx, dy);
  return {
    distance,
    unit,
    inches: toUnit(distance, unit, "in"),
    cm: toUnit(distance, unit, "cm"),
    mm: toUnit(distance, unit, "mm"),
    dx,
    dy,
    angleDeg: Math.atan2(dy, dx) * (180 / Math.PI),
  };
}

export function formatDistance(distance, unit = "in", decimals = 1) {
  if (!Number.isFinite(distance)) return "";
  const formatted = distance.toFixed(decimals);
  if (unit === "in") return `${formatted}"`;
  if (unit === "cm") return `${formatted} cm`;
  if (unit === "mm") return `${Math.round(distance)} mm`;
  if (unit === "ft") return `${Math.abs(distance - Math.round(distance)) < 0.05 ? Math.round(distance) : formatted} ft`;
  if (unit === "m") return `${formatted} m`;
  if (unit === "sq") return `${formatted} sq`;
  return `${distance.toFixed(2)}`;
}

// Estimate how much physical table area the projector viewport covers given the
// normalized projector coordinates of the board's 4 corners [TL, TR, BR, BL].
export function computeProjectorCoverage(boardCornersInProjector, physicalSize) {
  if (!physicalSize || !Array.isArray(boardCornersInProjector) || boardCornersInProjector.length !== 4) {
    return null;
  }
  const xs = boardCornersInProjector.map(p => Number(p?.[0]));
  const ys = boardCornersInProjector.map(p => Number(p?.[1]));
  if (xs.some(v => !Number.isFinite(v)) || ys.some(v => !Number.isFinite(v))) return null;
  const spanX = Math.max(0.01, Math.max(...xs) - Math.min(...xs));
  const spanY = Math.max(0.01, Math.max(...ys) - Math.min(...ys));
  const fullBoardInside = xs.every(x => x >= 0 && x <= 1) && ys.every(y => y >= 0 && y <= 1);
  const coveredWidth = physicalSize.width / spanX;
  const coveredHeight = physicalSize.height / spanY;
  const marginLeft = Math.max(0, Math.min(...xs)) * coveredWidth;
  const marginRight = Math.max(0, 1 - Math.max(...xs)) * coveredWidth;
  const marginTop = Math.max(0, Math.min(...ys)) * coveredHeight;
  const marginBottom = Math.max(0, 1 - Math.max(...ys)) * coveredHeight;
  return {
    unit: physicalSize.unit,
    boardWidth: physicalSize.width,
    boardHeight: physicalSize.height,
    projectorWidth: Number(coveredWidth.toFixed(2)),
    projectorHeight: Number(coveredHeight.toFixed(2)),
    fullBoardInside,
    overflows: !fullBoardInside,
    hudMargins: {
      left: Number(marginLeft.toFixed(2)),
      right: Number(marginRight.toFixed(2)),
      top: Number(marginTop.toFixed(2)),
      bottom: Number(marginBottom.toFixed(2)),
    },
  };
}

export function normalizeTableShape(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const fitMode = TABLE_SHAPE_FIT_MODES.includes(src.fitMode) ? src.fitMode : "table-shape";
  const detectedKind = DETECTED_TABLE_SHAPES.includes(src.detectedKind) ? src.detectedKind : "unknown";
  let contour = null;
  if (Array.isArray(src.contour) && src.contour.length >= 3) {
    const clean = [];
    for (const pt of src.contour.slice(0, 128)) {
      if (!Array.isArray(pt) || pt.length < 2) continue;
      const x = Number(pt[0]);
      const y = Number(pt[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      clean.push([
        Number(Math.min(1, Math.max(0, x)).toFixed(5)),
        Number(Math.min(1, Math.max(0, y)).toFixed(5)),
      ]);
    }
    if (clean.length >= 3) contour = clean;
  }
  const aspectRatio = clamp(src.aspectRatio, 0.2, 5, null);
  const calibratedAt = typeof src.calibratedAt === "string" && src.calibratedAt.trim()
    ? src.calibratedAt.trim().slice(0, 48)
    : null;
  return {
    fitMode,
    detectedKind,
    contour: fitMode === "rectangle" ? null : contour,
    ...(aspectRatio !== null ? { aspectRatio: Number(aspectRatio.toFixed(4)) } : {}),
    ...(calibratedAt ? { calibratedAt } : {}),
  };
}

export function chooseBestBattlemapRotation(mediaWidth, mediaHeight, tableWidth, tableHeight) {
  const mw = Number(mediaWidth);
  const mh = Number(mediaHeight);
  const tw = Number(tableWidth);
  const th = Number(tableHeight);
  if (!(mw > 0 && mh > 0 && tw > 0 && th > 0)) return 0;
  const tableAr = tw / th;
  const ar0 = mw / mh;
  const ar90 = mh / mw;
  const stretch0 = Math.max(tableAr / ar0, ar0 / tableAr);
  const stretch90 = Math.max(tableAr / ar90, ar90 / tableAr);
  return stretch90 + 1e-4 < stretch0 ? 90 : 0;
}

export function normalizeBoardSurface(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const backgroundMode = BACKGROUND_MODES.includes(src.backgroundMode) ? src.backgroundMode : "image";
  const matContrast = MAT_CONTRASTS.includes(src.matContrast) ? src.matContrast : "dark";
  const rawGrid = src.gridOverlay && typeof src.gridOverlay === "object" ? src.gridOverlay : {};
  const gridOverlay = {
    enabled: rawGrid.enabled === true,
    kind: GRID_KINDS.includes(rawGrid.kind) ? rawGrid.kind : "square",
    spacing: clamp(rawGrid.spacing, 0.25, 200, 1),
    unit: normalizeUnit(rawGrid.unit, "in"),
    opacity: clamp(rawGrid.opacity, 0.02, 1, 0.28),
    color: safeColor(rawGrid.color, "#94a3b8"),
    offsetX: clamp(rawGrid.offsetX, -1, 1, 0),
    offsetY: clamp(rawGrid.offsetY, -1, 1, 0),
    showOnProjector: rawGrid.showOnProjector === true,
    showOnDashboard: rawGrid.showOnDashboard !== false,
  };
  const snapshotSrc = typeof src.snapshotSrc === "string" &&
    (/^\/config\/boards\/assets\/[\w.-]+\.(?:png|jpe?g|webp)$/i.test(src.snapshotSrc) ||
     /^data:image\/(?:png|jpeg|webp);base64,[a-zA-Z0-9+/]+={0,2}$/.test(src.snapshotSrc))
    ? src.snapshotSrc : null;
  const tableShape = src.tableShape && typeof src.tableShape === "object"
    ? normalizeTableShape(src.tableShape)
    : null;
  const dashboardViewMode = src.dashboardViewMode === "live-camera" || src.dashboardViewMode === "snapshot"
    ? src.dashboardViewMode
    : (backgroundMode === "camera-snapshot" ? "live-camera" : undefined);
  const liveCameraFps = src.liveCameraFps !== undefined && src.liveCameraFps !== null
    ? Math.round(clamp(src.liveCameraFps, 1, 30, 10))
    : undefined;
  const dashboardBattlemapOpacity = src.dashboardBattlemapOpacity !== undefined && src.dashboardBattlemapOpacity !== null
    ? Number(clamp(src.dashboardBattlemapOpacity, 0, 1, 0).toFixed(2))
    : 0;
  return {
    backgroundMode,
    matContrast,
    gridOverlay,
    dashboardBattlemapOpacity,
    ...(dashboardViewMode ? { dashboardViewMode } : {}),
    ...(liveCameraFps ? { liveCameraFps } : {}),
    ...(snapshotSrc ? { snapshotSrc } : {}),
    ...(tableShape ? { tableShape } : {}),
  };
}

export function normalizeLayer(raw, index = 0) {
  if (!raw || typeof raw !== "object") return null;
  const id = safeId(raw.id, `layer-${index + 1}`);
  const name = String(raw.name || id).trim().slice(0, 64) || `Layer ${index + 1}`;
  const renderPlane = RENDER_PLANES.includes(raw.renderPlane) ? raw.renderPlane : "floor";
  const roles = Array.isArray(raw.roles)
    ? [...new Set(raw.roles.map(r => safeId(r, "")).filter(Boolean))].slice(0, 8)
    : [];
  return {
    id,
    name,
    visibleOnProjector: raw.visibleOnProjector !== false,
    visibleOnDashboard: raw.visibleOnDashboard !== false,
    opacity: clamp(raw.opacity, 0, 1, 1),
    renderPlane,
    locked: raw.locked === true,
    color: safeColor(raw.color, "#38bdf8"),
    ...(roles.length ? { roles } : {}),
  };
}

export function normalizeLayerPreset(raw, validLayerIds, index = 0) {
  if (!raw || typeof raw !== "object") return null;
  const id = safeId(raw.id, `preset-${index + 1}`);
  const name = String(raw.name || id).trim().slice(0, 64) || `Preset ${index + 1}`;
  const visibleLayerIds = [...new Set(
    (Array.isArray(raw.visibleLayerIds) ? raw.visibleLayerIds : [])
      .map(v => String(v || "").trim())
      .filter(v => !validLayerIds || validLayerIds.has(v)),
  )];
  return { id, name, visibleLayerIds };
}

export function normalizeBoardLayers(rawLayers, rawPresets) {
  const seen = new Set();
  const layers = [];
  for (let i = 0; i < (Array.isArray(rawLayers) ? rawLayers.length : 0); i++) {
    const layer = normalizeLayer(rawLayers[i], i);
    if (!layer || seen.has(layer.id)) continue;
    seen.add(layer.id);
    layers.push(layer);
    if (layers.length >= 48) break;
  }
  const presetSeen = new Set();
  const layerPresets = [];
  for (let i = 0; i < (Array.isArray(rawPresets) ? rawPresets.length : 0); i++) {
    const preset = normalizeLayerPreset(rawPresets[i], seen, i);
    if (!preset || presetSeen.has(preset.id)) continue;
    presetSeen.add(preset.id);
    layerPresets.push(preset);
    if (layerPresets.length >= 32) break;
  }
  return { layers, layerPresets };
}

export function resolveLayerVisibility(layers, {
  activePresetId = null,
  layerPresets = [],
  overrides = null,
  surface = "projector",
  clientRole = null,
} = {}) {
  const preset = activePresetId ? layerPresets.find(p => p.id === activePresetId) : null;
  const presetSet = preset ? new Set(preset.visibleLayerIds) : null;
  const result = new Map();
  for (const layer of layers ?? []) {
    let visible = surface === "dashboard" ? layer.visibleOnDashboard : layer.visibleOnProjector;
    if (presetSet) {
      visible = presetSet.has(layer.id) && (surface === "dashboard" ? true : layer.visibleOnProjector !== false || presetSet.has(layer.id));
      if (surface === "projector") visible = presetSet.has(layer.id);
    }
    if (overrides && Object.hasOwn(overrides, layer.id)) {
      const ov = overrides[layer.id];
      if (typeof ov === "boolean") visible = ov;
      else if (ov && typeof ov === "object") {
        const key = surface === "dashboard" ? "visibleOnDashboard" : "visibleOnProjector";
        if (typeof ov[key] === "boolean") visible = ov[key];
      }
    }
    // Role-scoped layers (e.g. GM-only Fog of War) stay hidden from non-matching roles on dashboard.
    if (surface === "dashboard" && Array.isArray(layer.roles) && layer.roles.length > 0 && clientRole) {
      if (!layer.roles.includes(clientRole)) visible = false;
    }
    result.set(layer.id, {
      visible,
      opacity: layer.opacity ?? 1,
      renderPlane: layer.renderPlane ?? "floor",
      layer,
    });
  }
  return result;
}

export function normalizeObjectStates(rawStates) {
  if (!Array.isArray(rawStates)) return [];
  const seen = new Set();
  const out = [];
  for (let i = 0; i < rawStates.length && out.length < 16; i++) {
    const s = rawStates[i];
    if (!s || typeof s !== "object") continue;
    const id = safeId(s.id, `state-${i + 1}`);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      label: String(s.label || id).trim().slice(0, 48) || id,
      color: safeColor(s.color, "#38bdf8"),
      strokeColor: safeColor(s.strokeColor ?? s.color, "#38bdf8"),
      fillOpacity: clamp(s.fillOpacity, 0, 1, 0.22),
      ...(typeof s.animationType === "string" && s.animationType.trim() ? { animationType: s.animationType.trim().slice(0, 80) } : {}),
      ...(typeof s.soundAssetRef === "string" && s.soundAssetRef.trim() ? { soundAssetRef: s.soundAssetRef.trim().slice(0, 200) } : {}),
      ...(Number.isFinite(Number(s.scoreDelta)) ? { scoreDelta: Number(s.scoreDelta) } : {}),
    });
  }
  return out;
}

export function normalizeElevation(raw) {
  if (!raw || typeof raw !== "object") return null;
  const height = clamp(raw.height, 0, 5000, null);
  if (height === null) return null;
  const unit = normalizeUnit(raw.unit, "in");
  const segments = Array.isArray(raw.segments)
    ? raw.segments.slice(0, 16).flatMap(seg => {
      const segH = clamp(seg?.height, 0, 5000, null);
      if (segH === null || !Array.isArray(seg?.polygon) || seg.polygon.length < 3) return [];
      return [{
        polygon: seg.polygon.map(([x, y]) => [Number(x) || 0, Number(y) || 0]),
        height: segH,
        unit: normalizeUnit(seg.unit, unit),
      }];
    })
    : [];
  return {
    height,
    unit,
    occludesFloor: raw.occludesFloor !== false,
    roofRenderable: raw.roofRenderable === true,
    blocksLoS: raw.blocksLoS !== false,
    ...(segments.length ? { segments } : {}),
  };
}

export function normalizeParametricShape(raw) {
  if (!raw || typeof raw !== "object") return null;
  const kind = PARAMETRIC_SHAPES.includes(raw.kind) ? raw.kind : null;
  if (!kind) return null;
  const unit = raw.unit === "norm" ? "norm" : normalizeUnit(raw.unit, "in");
  const segments = Math.round(clamp(raw.segments, 8, 96, 36));
  const base = {
    kind,
    unit,
    ...(typeof raw.label === "string" && raw.label.trim() ? { label: raw.label.trim().slice(0, 64) } : {}),
    color: safeColor(raw.color, "#38bdf8"),
    strokeColor: safeColor(raw.strokeColor ?? raw.color, "#38bdf8"),
    fillOpacity: clamp(raw.fillOpacity, 0, 1, 0.16),
    strokeWidth: clamp(raw.strokeWidth, 1, 16, 2.5),
    dashed: raw.dashed === true,
  };
  if (kind === "circle") {
    return { ...base, radius: clamp(raw.radius, 0.01, 500, 3), segments };
  }
  if (kind === "ring") {
    const innerRadius = clamp(raw.innerRadius, 0, 500, 0.79); // ~20mm radius = 40mm objective base
    const outerRadius = clamp(raw.outerRadius, innerRadius + 0.01, 500, innerRadius + 3);
    return { ...base, innerRadius, outerRadius, segments };
  }
  if (kind === "cone") {
    return {
      ...base,
      length: clamp(raw.length, 0.01, 500, 8),
      angleDeg: clamp(raw.angleDeg, 5, 355, 45),
      segments: Math.round(clamp(raw.segments, 6, 48, 16)),
    };
  }
  if (kind === "rect") {
    return {
      ...base,
      width: clamp(raw.width, 0.01, 500, 6),
      height: clamp(raw.height, 0.01, 500, 4),
    };
  }
  // line
  const end = Array.isArray(raw.end) && raw.end.length === 2
    ? [Number(raw.end[0]) || 0.5, Number(raw.end[1]) || 0.5]
    : null;
  return {
    ...base,
    length: clamp(raw.length, 0.01, 500, 12),
    ...(end ? { end } : {}),
  };
}

// Generate an exact aspect-corrected board-space polygon for any parametric shape.
export function generateParametricPolygon(shape, center = [0.5, 0.5], physicalSize = null, rotationDeg = 0) {
  const norm = normalizeParametricShape(shape);
  if (!norm) return [];
  const cx = Number(center?.[0]) || 0.5;
  const cy = Number(center?.[1]) || 0.5;
  const radRot = (Number(rotationDeg) || 0) * (Math.PI / 180);
  // If a real-unit shape (in/cm/mm) is placed on a board without physicalSize configured,
  // fall back to a standard tabletop reference size instead of treating e.g. 9" as 900% board width!
  const effectiveSize = norm.unit === "norm" ? null : (physicalSize ?? { width: 30, height: 22, unit: "in" });
  const toRx = (v) => (norm.unit === "norm" || !effectiveSize) ? v : unitToBoard(v, "x", effectiveSize, norm.unit);
  const toRy = (v) => (norm.unit === "norm" || !effectiveSize) ? v : unitToBoard(v, "y", effectiveSize, norm.unit);

  const rotatePhysical = (dxPhys, dyPhys) => {
    const c = Math.cos(radRot), s = Math.sin(radRot);
    const rx = dxPhys * c - dyPhys * s;
    const ry = dxPhys * s + dyPhys * c;
    return [cx + toRx(rx), cy + toRy(ry)];
  };

  if (norm.kind === "circle" || norm.kind === "ring") {
    const r = norm.kind === "ring" ? norm.outerRadius : norm.radius;
    const n = norm.segments || 36;
    const pts = [];
    for (let i = 0; i < n; i++) {
      const a = (Math.PI * 2 * i) / n + radRot;
      pts.push([cx + Math.cos(a) * toRx(r), cy + Math.sin(a) * toRy(r)]);
    }
    return pts;
  }

  if (norm.kind === "cone") {
    const half = (norm.angleDeg * Math.PI) / 360;
    const n = Math.max(6, norm.segments || 16);
    const pts = [[cx, cy]];
    for (let i = 0; i <= n; i++) {
      const a = -half + (2 * half * i) / n;
      pts.push(rotatePhysical(Math.cos(a) * norm.length, Math.sin(a) * norm.length));
    }
    return pts;
  }

  if (norm.kind === "rect") {
    const hw = norm.width / 2;
    const hh = norm.height / 2;
    return [
      rotatePhysical(-hw, -hh),
      rotatePhysical(hw, -hh),
      rotatePhysical(hw, hh),
      rotatePhysical(-hw, hh),
    ];
  }

  // line → thin quad around the segment so it fits polygon pipelines cleanly
  const halfLen = (norm.length || 12) / 2;
  const halfThick = norm.unit === "norm" ? 0.005 : toUnit(4, "mm", norm.unit);
  return [
    rotatePhysical(-halfLen, -halfThick),
    rotatePhysical(halfLen, -halfThick),
    rotatePhysical(halfLen, halfThick),
    rotatePhysical(-halfLen, halfThick),
  ];
}

export function normalizeRigPose(raw, fallbackUnit = "in") {
  if (!raw || typeof raw !== "object") return null;
  const normalizePoint3 = (p, defZ) => {
    if (!p || typeof p !== "object") return null;
    const unit = normalizeUnit(p.unit, fallbackUnit);
    const x = Number(p.x);
    const y = Number(p.y);
    const z = Number(p.z);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) || z <= 0.1) return null;
    return { x, y, z: Math.max(0.5, z), unit };
  };
  const projector = normalizePoint3(raw.projector, 65);
  const camera = normalizePoint3(raw.camera, 65);
  if (!projector && !camera) return null;
  return {
    ...(projector ? { projector } : {}),
    ...(camera ? { camera } : {}),
  };
}

export function normalizePlatformFeatures(raw, fallbackCategory = "boardgame") {
  const src = raw && typeof raw === "object" ? raw : {};
  const isWargame = fallbackCategory === "wargame";
  const isRpg = fallbackCategory === "rpg";
  return {
    physicalScale: src.physicalScale !== undefined ? Boolean(src.physicalScale) : (isWargame || isRpg),
    measuringTools: src.measuringTools !== undefined ? Boolean(src.measuringTools) : (isWargame || isRpg),
    layers: src.layers !== undefined ? Boolean(src.layers) : (isWargame || isRpg),
    terrainOcclusion3d: src.terrainOcclusion3d === true,
    tableHud: src.tableHud === true,
  };
}

export function normalizePlatformConfig(raw) {
  if (!raw || typeof raw !== "object") return null;
  const gameCategory = GAME_CATEGORIES.includes(raw.gameCategory) ? raw.gameCategory : "boardgame";
  const physicalSize = normalizePhysicalSize(raw.physicalSize);
  const surface = normalizeBoardSurface(raw.surface);
  const { layers, layerPresets } = normalizeBoardLayers(raw.layers, raw.layerPresets);
  const rigPose = normalizeRigPose(raw.rigPose, physicalSize?.unit ?? "in");
  const inferredFeatures = {
    ...(physicalSize ? { physicalScale: true } : {}),
    ...(layers.length ? { layers: true } : {}),
    ...(rigPose ? { terrainOcclusion3d: true } : {}),
    ...(raw.hud?.enabled ? { tableHud: true } : {}),
    ...(raw.features && typeof raw.features === "object" ? raw.features : {}),
  };
  const features = normalizePlatformFeatures(inferredFeatures, gameCategory);
  const activeLayerPresetId = typeof raw.activeLayerPresetId === "string" &&
    layerPresets.some(p => p.id === raw.activeLayerPresetId)
    ? raw.activeLayerPresetId : null;
  const enabledExtensions = Array.isArray(raw.enabledExtensions)
    ? [...new Set(raw.enabledExtensions.map(v => safeId(v, "")).filter(Boolean))].slice(0, 32)
    : [];
  return {
    schema: PLATFORM_SCHEMA,
    gameCategory,
    features,
    ...(physicalSize ? { physicalSize } : {}),
    surface,
    layers,
    layerPresets,
    ...(activeLayerPresetId ? { activeLayerPresetId } : {}),
    ...(rigPose ? { rigPose } : {}),
    ...(raw.hud && typeof raw.hud === "object" ? { hud: raw.hud } : {}),
    ...(Array.isArray(raw.markerBindings) ? { markerBindings: raw.markerBindings.slice(0, 128) } : {}),
    ...(Array.isArray(raw.stateTriggers) ? { stateTriggers: raw.stateTriggers.slice(0, 64) } : {}),
    ...(raw.initialBoardState && typeof raw.initialBoardState === "object" ? { initialBoardState: raw.initialBoardState } : {}),
    ...(enabledExtensions.length ? { enabledExtensions } : {}),
    ...(raw.occlusionOptions && typeof raw.occlusionOptions === "object" ? {
      occlusionOptions: {
        maskFloorBy3dTerrain: raw.occlusionOptions.maskFloorBy3dTerrain !== false,
        smartLabelClamping: raw.occlusionOptions.smartLabelClamping !== false,
        showBlindSpotsOnDashboard: raw.occlusionOptions.showBlindSpotsOnDashboard === true,
        showShadowsOnDashboard: raw.occlusionOptions.showShadowsOnDashboard === true,
      },
    } : {}),
    ...(Array.isArray(raw.brushAnimations) ? { brushAnimations: normalizeBrushAnimationsList(raw.brushAnimations) } : {}),
  };
}

// Build a clean starter generic battlefield / blank-surface board package without hardcoding any game.
export function createBlankPlatformBoard({
  boardId,
  name,
  gameCategory = "wargame",
  features = null,
  width = 44,
  height = 30,
  unit = "in",
  presetId = null,
  matContrast = "dark",
  gridKind = "square",
  gridEnabled = false,
  tableShapeFitMode = "table-shape",
  layers = null,
  hud = null,
} = {}) {
  const id = safeId(boardId, `board-${Date.now().toString(36)}`);
  const cat = GAME_CATEGORIES.includes(gameCategory) ? gameCategory : "wargame";
  const physicalSize = normalizePhysicalSize({ width, height, unit, ...(presetId ? { presetId } : {}) });
  const resolvedFeatures = normalizePlatformFeatures({
    ...(features && typeof features === "object" ? features : {}),
    ...(hud?.enabled ? { tableHud: true } : {}),
  }, cat);
  const defaultLayers = resolvedFeatures.layers
    ? (Array.isArray(layers) && layers.length ? layers : (
      cat === "rpg"
        ? [
          { id: "map", name: "Map Features", visibleOnProjector: true, visibleOnDashboard: true, renderPlane: "floor", color: "#38bdf8" },
          { id: "fog-of-war", name: "Fog of War", visibleOnProjector: true, visibleOnDashboard: true, renderPlane: "overlay", color: "#020617" },
        ]
        : [
          { id: "setup", name: "Deployment & Setup", visibleOnProjector: true, visibleOnDashboard: true, renderPlane: "floor", color: "#38bdf8" },
          { id: "terrain", name: "Terrain Footprints", visibleOnProjector: true, visibleOnDashboard: true, renderPlane: "floor", color: "#f59e0b" },
          { id: "objectives", name: "Objectives & Markers", visibleOnProjector: true, visibleOnDashboard: true, renderPlane: "floor", color: "#22c55e" },
          { id: "effects", name: "Surface & Roof Effects", visibleOnProjector: true, visibleOnDashboard: true, renderPlane: "surface", color: "#ef4444" },
        ]
    ))
    : [];
  const defaultPresets = resolvedFeatures.layers
    ? (cat === "rpg"
      ? [
        { id: "fog-active", name: "Fog Active", visibleLayerIds: ["map", "fog-of-war"] },
        { id: "revealed", name: "Full Reveal", visibleLayerIds: ["map"] },
      ]
      : [
        { id: "pre-game", name: "Setup", visibleLayerIds: ["setup", "terrain", "objectives"] },
        { id: "active-play", name: "Active Play", visibleLayerIds: ["terrain", "objectives", "effects"] },
        { id: "clean-table", name: "Clean Table", visibleLayerIds: ["objectives", "effects"] },
      ])
    : [];
  const platform = normalizePlatformConfig({
    gameCategory: cat,
    features: resolvedFeatures,
    physicalSize,
    surface: {
      backgroundMode: "blank",
      matContrast,
      gridOverlay: { enabled: gridEnabled, kind: gridKind, spacing: unit === "in" ? 1 : 5, unit, opacity: 0.22, showOnProjector: gridEnabled, showOnDashboard: true },
      tableShape: normalizeTableShape({ fitMode: tableShapeFitMode, detectedKind: "unknown", contour: null }),
    },
    layers: defaultLayers,
    layerPresets: defaultPresets,
    activeLayerPresetId: defaultPresets[0]?.id ?? null,
    occlusionOptions: {
      maskFloorBy3dTerrain: true,
      smartLabelClamping: true,
      showBlindSpotsOnDashboard: resolvedFeatures.terrainOcclusion3d,
      showShadowsOnDashboard: false,
    },
    ...(hud ? { hud } : {}),
  });
  return {
    schema: "tt-beamer.board.v2",
    boardId: id,
    metadata: {
      name: String(name || id).trim().slice(0, 80),
      imageSrc: "",
      source: "platform-blank",
      imageWidth: Math.round(physicalSize.width * 40),
      imageHeight: Math.round(physicalSize.height * 40),
    },
    roomCatalog: [],
    roomClusters: [],
    platform,
  };
}

if (typeof window !== "undefined") {
  window.TT_BEAMER_PLATFORM_BOARD = {
    PLATFORM_SCHEMA,
    GAME_CATEGORIES,
    LENGTH_UNITS,
    BACKGROUND_MODES,
    MAT_CONTRASTS,
    GRID_KINDS,
    TABLE_SHAPE_FIT_MODES,
    DETECTED_TABLE_SHAPES,
    RENDER_PLANES,
    PARAMETRIC_SHAPES,
    PHYSICAL_SIZE_PRESETS,
    MAT_CONTRAST_STYLES,
    normalizeUnit,
    toUnit,
    normalizePhysicalSize,
    unitToBoard,
    boardToUnit,
    boardPointToPhysical,
    physicalPointToBoard,
    measureBoardDistance,
    formatDistance,
    computeProjectorCoverage,
    normalizeTableShape,
    chooseBestBattlemapRotation,
    normalizeBoardSurface,
    normalizeLayer,
    normalizeBoardLayers,
    resolveLayerVisibility,
    normalizeObjectStates,
    normalizeElevation,
    normalizeParametricShape,
    generateParametricPolygon,
    normalizeRigPose,
    normalizePlatformFeatures,
    normalizePlatformConfig,
    createBlankPlatformBoard,
  };
}
