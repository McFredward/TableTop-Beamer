// Object-Centric Tabletop Domain Model (Terrain, Figures/Miniatures, LoS/Cover, Tactical FX).
// Pure ES module shared by server.mjs, browser runtime, and tests.
// Generic for ANY wargame or RPG (Warhammer, OPR, Kill Team, Necromunda, D&D, BattleTech).

import {
  generateParametricPolygon,
  measureBoardDistance,
  normalizeUnit,
  toUnit,
  unitToBoard,
} from "./platform-board.js";
import {
  check2dLineOfSight,
  pointInPolygon,
} from "./occlusion-geometry.js";

export const TERRAIN_KINDS = Object.freeze(["blocking", "cover", "difficult", "decorative"]);
export const FIGURE_TEAMS = Object.freeze(["blue", "red", "amber", "green", "neutral"]);
export const FACING_SOURCES = Object.freeze(["movement", "shape", "front-pip", "aruco", "target", "user-tracked", "manual"]);
export const TACTICAL_FX_KINDS = Object.freeze(["shot", "laser", "explosion", "flamer"]);

export const TEAM_COLORS = Object.freeze({
  blue: "#38bdf8",
  red: "#f43f5e",
  amber: "#f59e0b",
  green: "#22c55e",
  neutral: "#94a3b8",
});

export const TERRAIN_KIND_DEFAULTS = Object.freeze({
  blocking: Object.freeze({ blocksLoS: true, grantsCover: true, color: "#f59e0b", defaultHeightIn: 5 }),
  cover: Object.freeze({ blocksLoS: false, grantsCover: true, color: "#22c55e", defaultHeightIn: 2 }),
  difficult: Object.freeze({ blocksLoS: false, grantsCover: false, color: "#a855f7", defaultHeightIn: 0.5 }),
  decorative: Object.freeze({ blocksLoS: false, grantsCover: false, color: "#64748b", defaultHeightIn: 0 }),
});

function clamp(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function safeId(value, prefix) {
  const clean = typeof value === "string" ? value.trim() : "";
  return /^[\w.-]{1,64}$/.test(clean) ? clean : `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function safeColor(value, fallback) {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(trimmed)) return trimmed;
  return fallback;
}

function normalizeAngleDeg(deg) {
  const n = Number(deg);
  if (!Number.isFinite(n)) return 0;
  return ((n % 360) + 360) % 360;
}

function normalizePoint(pt) {
  if (!Array.isArray(pt) || pt.length < 2) return null;
  const x = Number(pt[0]);
  const y = Number(pt[1]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return [
    Number(Math.min(1.1, Math.max(-0.1, x)).toFixed(5)),
    Number(Math.min(1.1, Math.max(-0.1, y)).toFixed(5)),
  ];
}

export function polygonCenter(polygon) {
  if (!Array.isArray(polygon) || !polygon.length) return [0.5, 0.5];
  let sx = 0;
  let sy = 0;
  for (const p of polygon) {
    sx += p[0];
    sy += p[1];
  }
  return [
    Number((sx / polygon.length).toFixed(5)),
    Number((sy / polygon.length).toFixed(5)),
  ];
}

export function normalizeTerrainObject(raw, index = 0) {
  if (!raw || typeof raw !== "object") return null;
  const polygon = Array.isArray(raw.polygon)
    ? raw.polygon.slice(0, 96).map(normalizePoint).filter(Boolean)
    : [];
  if (polygon.length < 3) return null;
  const kind = TERRAIN_KINDS.includes(raw.kind) ? raw.kind : "blocking";
  const defaults = TERRAIN_KIND_DEFAULTS[kind];
  const unit = normalizeUnit(raw.unit, "in");
  const defaultHeight = unit === "cm" ? defaults.defaultHeightIn * 2.54 : unit === "mm" ? defaults.defaultHeightIn * 25.4 : defaults.defaultHeightIn;
  const height = clamp(raw.height, 0, 200, Number(defaultHeight.toFixed(1)));
  return {
    id: safeId(raw.id, `terrain-${index + 1}`),
    name: String(raw.name || `Building ${index + 1}`).trim().slice(0, 64) || `Building ${index + 1}`,
    kind,
    polygon,
    center: polygonCenter(polygon),
    height,
    unit,
    blocksLoS: raw.blocksLoS !== undefined ? raw.blocksLoS === true : defaults.blocksLoS,
    grantsCover: raw.grantsCover !== undefined ? raw.grantsCover === true : defaults.grantsCover,
    color: safeColor(raw.color, defaults.color),
    source: raw.source === "camera-scan" ? "camera-scan" : "manual",
  };
}

function normalizeAppearance(raw) {
  if (!raw || typeof raw !== "object") return null;
  const normRgb = (arr) => Array.isArray(arr) && arr.length >= 3 && arr.slice(0, 3).every(v => Number.isFinite(Number(v)))
    ? arr.slice(0, 3).map(v => Math.round(Math.min(255, Math.max(0, Number(v)))))
    : null;
  const meanRgb = normRgb(raw.meanRgb);
  const rimRgb = normRgb(raw.rimRgb);
  const hist = Array.isArray(raw.hist) && raw.hist.length === 12 && raw.hist.every(v => Number.isFinite(Number(v)))
    ? raw.hist.map(v => Number(Math.max(0, Math.min(1, Number(v))).toFixed(4)))
    : null;
  if (!meanRgb && !rimRgb && !hist) return null;
  return {
    ...(meanRgb ? { meanRgb } : {}),
    ...(rimRgb ? { rimRgb } : {}),
    ...(hist ? { hist } : {}),
  };
}

function rgbSaturation(rgb) {
  if (!rgb) return 0;
  const max = Math.max(rgb[0], rgb[1], rgb[2]);
  const min = Math.min(rgb[0], rgb[1], rgb[2]);
  return max > 0 ? (max - min) / max : 0;
}

export function appearanceDistance(a, b) {
  if (!a || !b) return 0.5;
  // Detect unpainted/neutral-body miniatures with painted team base rims (e.g. grey plastic minis
  // with Blue vs Red base rings) and automatically boost base-rim weighting!
  const aBodyLowSat = a.meanRgb ? rgbSaturation(a.meanRgb) < 0.22 : false;
  const bBodyLowSat = b.meanRgb ? rgbSaturation(b.meanRgb) < 0.22 : false;
  const rimHasChroma = (a.rimRgb && rgbSaturation(a.rimRgb) >= 0.22) || (b.rimRgb && rgbSaturation(b.rimRgb) >= 0.22);
  const rimMode = aBodyLowSat && bBodyLowSat && rimHasChroma;

  const wHist = rimMode ? 0.30 : 0.48;
  const wMean = rimMode ? 0.15 : 0.28;
  const wRim = rimMode ? 0.55 : 0.24;

  let score = 0;
  let weight = 0;
  if (a.hist && b.hist) {
    // Bhattacharyya-like L1 histogram distance in [0..1]
    let l1 = 0;
    for (let i = 0; i < 12; i++) l1 += Math.abs(a.hist[i] - b.hist[i]);
    score += Math.min(1, l1 * 0.5) * wHist;
    weight += wHist;
  }
  if (a.meanRgb && b.meanRgb) {
    const dr = a.meanRgb[0] - b.meanRgb[0];
    const dg = a.meanRgb[1] - b.meanRgb[1];
    const db = a.meanRgb[2] - b.meanRgb[2];
    score += Math.min(1, Math.hypot(dr, dg, db) / 210) * wMean;
    weight += wMean;
  }
  if (a.rimRgb && b.rimRgb) {
    const dr = a.rimRgb[0] - b.rimRgb[0];
    const dg = a.rimRgb[1] - b.rimRgb[1];
    const db = a.rimRgb[2] - b.rimRgb[2];
    // Include hue/chromaticity channel difference so Blue vs Red rims separate strongly even in shadow
    const dRG = (a.rimRgb[0] - a.rimRgb[1]) - (b.rimRgb[0] - b.rimRgb[1]);
    const dBG = (a.rimRgb[2] - a.rimRgb[1]) - (b.rimRgb[2] - b.rimRgb[1]);
    const rimDist = Math.hypot(dr, dg, db, dRG * 0.65, dBG * 0.65) / 235;
    score += Math.min(1, rimDist) * wRim;
    weight += wRim;
  }
  return weight > 0 ? score / weight : 0.5;
}

export function learnTeamPrototypes(figureObjects = []) {
  const buckets = new Map();
  for (const fig of figureObjects ?? []) {
    if (!fig?.team || fig.team === "neutral" || !fig.appearance) continue;
    if (!buckets.has(fig.team)) buckets.set(fig.team, []);
    buckets.get(fig.team).push(fig.appearance);
  }
  const prototypes = {};
  for (const [team, list] of buckets.entries()) {
    const meanRgb = [0, 0, 0];
    let meanCount = 0;
    const rimRgb = [0, 0, 0];
    let rimCount = 0;
    const hist = new Array(12).fill(0);
    let histCount = 0;
    for (const app of list) {
      if (app.meanRgb) {
        meanRgb[0] += app.meanRgb[0]; meanRgb[1] += app.meanRgb[1]; meanRgb[2] += app.meanRgb[2];
        meanCount++;
      }
      if (app.rimRgb) {
        rimRgb[0] += app.rimRgb[0]; rimRgb[1] += app.rimRgb[1]; rimRgb[2] += app.rimRgb[2];
        rimCount++;
      }
      if (app.hist) {
        for (let i = 0; i < 12; i++) hist[i] += app.hist[i];
        histCount++;
      }
    }
    prototypes[team] = {
      sampleCount: list.length,
      ...(meanCount ? { meanRgb: meanRgb.map(v => Math.round(v / meanCount)) } : {}),
      ...(rimCount ? { rimRgb: rimRgb.map(v => Math.round(v / rimCount)) } : {}),
      ...(histCount ? { hist: hist.map(v => Number((v / histCount).toFixed(4))) } : {}),
    };
  }
  return prototypes;
}

export function classifyTeamByAppearance(appearance, teamPrototypes) {
  if (!appearance || !teamPrototypes || typeof teamPrototypes !== "object") return null;
  const entries = Object.entries(teamPrototypes);
  if (!entries.length) return null;
  const scored = entries
    .map(([team, proto]) => ({ team, dist: appearanceDistance(appearance, proto) }))
    .sort((a, b) => a.dist - b.dist);
  const best = scored[0];
  const second = scored[1] ?? null;
  // Require reasonable visual closeness (and margin if >=2 teams exist)
  if (best.dist > 0.42) return null;
  if (second && second.dist - best.dist < 0.06) return null;
  const confidence = Number(Math.max(0.5, Math.min(0.99, 1 - best.dist)).toFixed(2));
  return { team: best.team, color: TEAM_COLORS[best.team] ?? "#38bdf8", confidence, distance: Number(best.dist.toFixed(3)) };
}

function normalizeOrientationSignature(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (!Array.isArray(raw.bins) || raw.bins.length !== 36) return null;
  if (!raw.bins.every(v => Number.isFinite(Number(v)))) return null;
  const refFacingDeg = normalizeAngleDeg(raw.refFacingDeg ?? 0);
  const anisotropy = clamp(raw.anisotropy, 0, 1, 0);
  return {
    refFacingDeg: Number(refFacingDeg.toFixed(1)),
    anisotropy: Number(anisotropy.toFixed(4)),
    bins: raw.bins.map(v => Number(Number(v).toFixed(4))),
  };
}

export function normalizeFigureObject(raw, index = 0, now = Date.now()) {
  if (!raw || typeof raw !== "object") return null;
  const position = normalizePoint(raw.position);
  if (!position) return null;
  const team = FIGURE_TEAMS.includes(raw.team) ? raw.team : "blue";
  const baseUnit = normalizeUnit(raw.baseUnit ?? raw.unit, "in");
  const defaultRadius = baseUnit === "mm" ? 16 : baseUnit === "cm" ? 1.6 : 0.63; // ~32mm base
  const baseRadius = clamp(raw.baseRadius, 0.1, 200, defaultRadius);
  const orientationSignature = normalizeOrientationSignature(raw.orientationSignature);
  return {
    id: safeId(raw.id, `fig-${index + 1}`),
    name: String(raw.name || `Unit ${index + 1}`).trim().slice(0, 64) || `Unit ${index + 1}`,
    team,
    color: safeColor(raw.color, TEAM_COLORS[team] ?? "#38bdf8"),
    position,
    baseRadius: Number(baseRadius.toFixed(3)),
    baseUnit,
    baseRadiusLocked: raw.baseRadiusLocked === true,
    facingDeg: Number(normalizeAngleDeg(raw.facingDeg ?? 0).toFixed(1)),
    facingSource: FACING_SOURCES.includes(raw.facingSource) ? raw.facingSource : "manual",
    facingLockedByUser: raw.facingLockedByUser === true,
    ...(orientationSignature ? { orientationSignature } : {}),
    moveRange: clamp(raw.moveRange, 0, 120, 6),
    screenRange: clamp(raw.screenRange, 0, 120, 9),
    weaponRange: clamp(raw.weaponRange, 0, 240, 12),
    auraRange: clamp(raw.auraRange, 0, 120, 0),
    showMoveRing: raw.showMoveRing === true,
    showScreenRing: raw.showScreenRing === true,
    showWeaponRing: raw.showWeaponRing === true,
    showAuraRing: raw.showAuraRing === true,
    showFacingArc: raw.showFacingArc === true,
    facingArcDeg: clamp(raw.facingArcDeg, 15, 180, 50),
    facingArcRange: clamp(raw.facingArcRange, 1, 120, 8),
    trackingStatus: raw.trackingStatus === "occluded" ? "occluded" : raw.trackingStatus === "visible" ? "visible" : "manual",
    lastSeenAt: Number.isFinite(Number(raw.lastSeenAt)) ? Number(raw.lastSeenAt) : now,
    ...(raw.markerId !== undefined && raw.markerId !== null ? { markerId: Number(raw.markerId) } : {}),
    ...(normalizeAppearance(raw.appearance) ? { appearance: normalizeAppearance(raw.appearance) } : {}),
    source: raw.source === "camera-track" || raw.source === "aruco" ? raw.source : "manual",
  };
}

export function normalizeTacticalFx(raw, now = Date.now()) {
  if (!raw || typeof raw !== "object") return null;
  const kind = TACTICAL_FX_KINDS.includes(raw.kind) ? raw.kind : "shot";
  const from = normalizePoint(raw.from);
  if (!from) return null;
  const to = raw.to ? normalizePoint(raw.to) : null;
  const durationMs = clamp(raw.durationMs, 300, 12000, kind === "flamer" ? 2600 : 1800);
  const createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : now;
  return {
    id: safeId(raw.id, "fx"),
    kind,
    from,
    ...(to ? { to } : {}),
    ...(raw.hitPoint ? { hitPoint: normalizePoint(raw.hitPoint) } : {}),
    blocked: raw.blocked === true,
    facingDeg: Number(normalizeAngleDeg(raw.facingDeg ?? 0).toFixed(1)),
    range: clamp(raw.range, 1, 120, 12),
    spreadDeg: clamp(raw.spreadDeg, 10, 180, 45),
    unit: normalizeUnit(raw.unit, "in"),
    color: safeColor(raw.color, kind === "flamer" ? "#f97316" : kind === "explosion" ? "#ef4444" : "#38bdf8"),
    label: typeof raw.label === "string" ? raw.label.trim().slice(0, 48) : "",
    createdAt,
    expiresAt: createdAt + durationMs,
  };
}

// Convert terrainObjects into synthetic room entries compatible with computeBoardOcclusionMasks()
// so scanning 3D buildings automatically drives projector shadow masking & camera blind spots!
export function terrainObjectsToOcclusionRooms(terrainObjects = []) {
  return (Array.isArray(terrainObjects) ? terrainObjects : [])
    .filter(t => t && Array.isArray(t.polygon) && t.polygon.length >= 3 && t.height > 0)
    .map(t => ({
      id: `terrain:${t.id}`,
      name: t.name,
      polygon: t.polygon,
      meta: {
        elevation: {
          height: t.height,
          unit: t.unit || "in",
          blocksLoS: t.blocksLoS === true,
          blocksProjector: t.height >= 0.5,
          blocksCamera: t.height >= 0.5,
          castShadow: t.height >= 0.5,
        },
      },
    }));
}

// Evaluate true Figure-to-Figure Line of Sight, Cover, and Base-to-Base distance!
// Casts center ray + left/right base-tangent rays against blocking & cover terrain footprints.
export function evaluateFigureLineOfSight(figA, figB, terrainObjects = [], physicalSize = null) {
  if (!figA?.position || !figB?.position) return null;
  const size = physicalSize ?? { width: 44, height: 30, unit: "in" };
  const centerDist = measureBoardDistance(figA.position, figB.position, size, size.unit);
  const radA = toUnit(figA.baseRadius ?? 0.63, figA.baseUnit ?? "in", size.unit);
  const radB = toUnit(figB.baseRadius ?? 0.63, figB.baseUnit ?? "in", size.unit);
  const edgeToEdge = Math.max(0, centerDist.distance - radA - radB);

  const dx = figB.position[0] - figA.position[0];
  const dy = figB.position[1] - figA.position[1];
  const angleRad = Math.atan2(dy, dx);
  const facingDeg = normalizeAngleDeg((angleRad * 180) / Math.PI);

  // Tangent offsets (80% of base radius perpendicular to the connecting line) for multi-ray LoS/Cover
  const rxA = unitToBoard(radA * 0.78, "x", size, size.unit);
  const ryA = unitToBoard(radA * 0.78, "y", size, size.unit);
  const rxB = unitToBoard(radB * 0.78, "x", size, size.unit);
  const ryB = unitToBoard(radB * 0.78, "y", size, size.unit);
  const perpX = -Math.sin(angleRad);
  const perpY = Math.cos(angleRad);

  const rays = [
    { start: figA.position, end: figB.position },
    {
      start: [figA.position[0] + perpX * rxA, figA.position[1] + perpY * ryA],
      end: [figB.position[0] + perpX * rxB, figB.position[1] + perpY * ryB],
    },
    {
      start: [figA.position[0] - perpX * rxA, figA.position[1] - perpY * ryA],
      end: [figB.position[0] - perpX * rxB, figB.position[1] - perpY * ryB],
    },
  ];

  const blockers = (Array.isArray(terrainObjects) ? terrainObjects : [])
    .filter(t => t && t.blocksLoS && Array.isArray(t.polygon) && t.polygon.length >= 3)
    .map(t => ({ id: t.id, name: t.name, polygon: t.polygon }));

  const coverPieces = (Array.isArray(terrainObjects) ? terrainObjects : [])
    .filter(t => t && !t.blocksLoS && t.grantsCover && Array.isArray(t.polygon) && t.polygon.length >= 3)
    .map(t => ({ id: t.id, name: t.name, polygon: t.polygon }));

  function firstSegmentPolygonHit(p1, p2, polyList) {
    const rdx = p2[0] - p1[0];
    const rdy = p2[1] - p1[1];
    let bestT = Infinity;
    let bestPt = null;
    for (const item of polyList) {
      const poly = item.polygon;
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i];
        const b = poly[(i + 1) % poly.length];
        const sdx = b[0] - a[0];
        const sdy = b[1] - a[1];
        const denom = rdx * sdy - rdy * sdx;
        if (Math.abs(denom) < 1e-10) continue;
        const qx = a[0] - p1[0];
        const qy = a[1] - p1[1];
        const t = (qx * sdy - qy * sdx) / denom;
        const u = (qx * rdy - qy * rdx) / denom;
        if (t >= 0 && t <= 1 && u >= 0 && u <= 1 && t < bestT) {
          bestT = t;
          bestPt = [Number((p1[0] + t * rdx).toFixed(5)), Number((p1[1] + t * rdy).toFixed(5))];
        }
      }
    }
    return bestPt;
  }

  let blockedRays = 0;
  let coverRays = 0;
  const blockingIds = new Set();
  const coverIds = new Set();
  let centerHitPoint = null;

  for (let i = 0; i < rays.length; i++) {
    const ray = rays[i];
    const blockCheck = check2dLineOfSight(ray.start, ray.end, blockers);
    if (!blockCheck.clear) {
      blockedRays++;
      for (const hit of blockCheck.blockedBy ?? []) {
        if (hit.blocks && hit.id) blockingIds.add(hit.id);
      }
      if (i === 0) centerHitPoint = firstSegmentPolygonHit(ray.start, ray.end, blockers);
    } else {
      const coverCheck = check2dLineOfSight(ray.start, ray.end, coverPieces);
      if (!coverCheck.clear) {
        coverRays++;
        for (const hit of coverCheck.blockedBy ?? []) {
          if (hit.id) coverIds.add(hit.id);
        }
      }
    }
  }

  // Also check if target figure stands inside a cover terrain footprint!
  for (const t of terrainObjects ?? []) {
    if (t?.grantsCover && Array.isArray(t.polygon) && pointInPolygon(figB.position, t.polygon)) {
      coverIds.add(t.id);
    }
  }

  let status = "clear";
  let color = "#22c55e";
  if (blockedRays === rays.length) {
    status = "blocked";
    color = "#ef4444";
  } else if (blockedRays > 0 || coverRays > 0 || coverIds.size > 0) {
    status = "cover";
    color = "#f59e0b";
    for (const id of blockingIds) coverIds.add(id);
  }

  // Compute exact base-edge start & end points along the center ray for clean visual rendering
  const edgeStart = centerDist.distance > 1e-4
    ? [
      figA.position[0] + Math.cos(angleRad) * unitToBoard(radA, "x", size, size.unit),
      figA.position[1] + Math.sin(angleRad) * unitToBoard(radA, "y", size, size.unit),
    ]
    : figA.position;
  const edgeEnd = centerDist.distance > 1e-4
    ? [
      figB.position[0] - Math.cos(angleRad) * unitToBoard(radB, "x", size, size.unit),
      figB.position[1] - Math.sin(angleRad) * unitToBoard(radB, "y", size, size.unit),
    ]
    : figB.position;

  return {
    fromFigureId: figA.id,
    toFigureId: figB.id,
    fromName: figA.name,
    toName: figB.name,
    start: edgeStart,
    end: edgeEnd,
    centerStart: figA.position,
    centerEnd: figB.position,
    hitPoint: status === "blocked" ? centerHitPoint : null,
    status, // "clear" | "cover" | "blocked"
    color,
    distance: Number(edgeToEdge.toFixed(2)),
    centerDistance: Number(centerDist.distance.toFixed(2)),
    unit: size.unit,
    facingDeg: Number(facingDeg.toFixed(1)),
    blockingTerrainIds: [...blockingIds],
    coverTerrainIds: [...coverIds],
  };
}

// Compute automatic Objective control from live figureObjects around objective markers.
export function evaluateObjectiveControl(objectives = [], figureObjects = [], physicalSize = null) {
  const size = physicalSize ?? { width: 44, height: 30, unit: "in" };
  return (Array.isArray(objectives) ? objectives : []).map(obj => {
    const center = obj.center ?? polygonCenter(obj.polygon);
    const radius = Number(obj.controlRadius ?? obj.radius ?? 3);
    const unit = normalizeUnit(obj.unit, size.unit);
    const counts = {};
    for (const fig of figureObjects ?? []) {
      const dist = measureBoardDistance(center, fig.position, size, unit).distance;
      const figRad = toUnit(fig.baseRadius ?? 0.63, fig.baseUnit ?? "in", unit);
      if (dist - figRad <= radius) {
        const team = fig.team || "neutral";
        counts[team] = (counts[team] ?? 0) + 1;
      }
    }
    const entries = Object.entries(counts).filter(([team]) => team !== "neutral").sort((a, b) => b[1] - a[1]);
    let controller = "neutral";
    if (entries.length === 1) controller = entries[0][0];
    else if (entries.length >= 2) {
      controller = entries[0][1] > entries[1][1] ? entries[0][0] : "contested";
    }
    return {
      id: obj.id,
      name: obj.name || obj.id,
      controller,
      counts,
    };
  });
}

// Build a clean directional cone polygon originating at the front edge of a figure's base.
export function buildFigureFacingConePolygon(figure, physicalSize, {
  range = figure.facingArcRange ?? 12,
  spreadDeg = figure.facingArcDeg ?? 60,
  unit = physicalSize?.unit ?? "in",
} = {}) {
  const size = physicalSize ?? { width: 44, height: 30, unit: "in" };
  const rad = toUnit(figure.baseRadius ?? 0.63, figure.baseUnit ?? "in", size.unit);
  const angleRad = ((figure.facingDeg ?? 0) * Math.PI) / 180;
  const origin = [
    figure.position[0] + Math.cos(angleRad) * unitToBoard(rad, "x", size, size.unit),
    figure.position[1] + Math.sin(angleRad) * unitToBoard(rad, "y", size, size.unit),
  ];
  return generateParametricPolygon(
    { kind: "cone", radius: range, angleDeg: spreadDeg, unit },
    origin,
    size,
    figure.facingDeg ?? 0,
  );
}

if (typeof window !== "undefined") {
  window.TT_BEAMER_TABLE_OBJECTS = {
    TERRAIN_KINDS,
    FIGURE_TEAMS,
    FACING_SOURCES,
    TACTICAL_FX_KINDS,
    TEAM_COLORS,
    TERRAIN_KIND_DEFAULTS,
    normalizeTerrainObject,
    normalizeFigureObject,
    normalizeTacticalFx,
    appearanceDistance,
    learnTeamPrototypes,
    classifyTeamByAppearance,
    terrainObjectsToOcclusionRooms,
    evaluateFigureLineOfSight,
    evaluateObjectiveControl,
    buildFigureFacingConePolygon,
  };
}
