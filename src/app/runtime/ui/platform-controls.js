// Simplified, user-friendly Tabletop Platform Dashboard & Board Settings UI.
// Design principles:
//   - Zero clutter on classic board games (Tools button stays hidden unless enabled on this board).
//   - Zero confusing "Player Role" dropdown; simple optional color dots when measuring/stamping.
//   - Creating a new board starts with 3 clear categories: Board Game | Tabletop / Wargame | RPG / Grid Map.
//   - Every modular feature is a plain-language On/Off toggle with clearly labeled sub-fields.

import {
  formatDistance,
  generateParametricPolygon,
  measureBoardDistance,
  normalizePlatformFeatures,
  toUnit,
  unitToBoard,
} from "../../lib/domain/platform-board.js";
import { DEFAULT_STAMP_TEMPLATES } from "../../lib/domain/spontaneous-tools.js";
import { pointInPolygon } from "../../lib/domain/occlusion-geometry.js";
import { TEAM_COLORS } from "../../lib/domain/table-objects.js";
import {
  detectAndTrackFiguresFromFrames,
  extractPolarOrientationSignature,
  loadRgbaFrameFromSource,
  scanTerrainFromFrames,
} from "../vision/table-object-scanner.js";
import { createLiveTableCameraController } from "../vision/live-table-camera.js";

const LIVE_FPS_OPTIONS = Object.freeze([2, 5, 10, 15, 20]);

const COLOR_SWATCHES = Object.freeze([
  { id: "cyan", label: "Blue", hex: "#38bdf8" },
  { id: "red", label: "Red", hex: "#f43f5e" },
  { id: "amber", label: "Amber", hex: "#f59e0b" },
  { id: "green", label: "Green", hex: "#22c55e" },
]);

const WARGAME_SIZE_OPTIONS = Object.freeze([
  { id: "skirmish-22x30", label: '22" × 30" — Skirmish (Kill Team / Firefight / Warcry)', width: 30, height: 22, unit: "in" },
  { id: "skirmish-36x36", label: '36" × 36" — Square Skirmish (Necromunda / Mordheim)', width: 36, height: 36, unit: "in" },
  { id: "compact-44x30", label: '44" × 30" — Compact (Combat Patrol / OPR 1000–1500pt)', width: 44, height: 30, unit: "in" },
  { id: "full-60x44", label: '60" × 44" — Full Battlefield (2000pt 40k / AoS / OPR)', width: 60, height: 44, unit: "in" },
  { id: "metric-120x90", label: "120 × 90 cm — Metric Table", width: 120, height: 90, unit: "cm" },
  { id: "custom", label: "Custom dimensions…", width: null, height: null, unit: null },
]);

const RPG_SIZE_OPTIONS = Object.freeze([
  { id: "rpg-36x24", label: '36" × 24" — Standard Battlemap (1" grid)', width: 36, height: 24, unit: "in" },
  { id: "rpg-24x24", label: '24" × 24" — Compact Encounter (1" grid)', width: 24, height: 24, unit: "in" },
  { id: "custom", label: "Custom dimensions…", width: null, height: null, unit: null },
]);

const HUD_LAYOUT_OPTIONS = Object.freeze([
  { id: "wargame-match", label: "Wargame Match (Round, Phase, VP, CP, Timer)" },
  { id: "alternating-skirmish", label: "Skirmish / Alternating (Round, Turn, Score)" },
  { id: "generic-boardgame", label: "Simple Sidebar (Round, Counter, Timer, Event)" },
]);

const TABLE_SHAPE_MODE_OPTIONS = Object.freeze([
  { id: "table-shape", label: "Adapt to table shape" },
  { id: "rectangle", label: "Force rectangular" },
]);

const DETECTED_SHAPE_LABELS = Object.freeze({
  rectangle: "Rectangle",
  "rounded-rectangle": "Rounded rectangle",
  oval: "Oval",
  circle: "Round",
  polygon: "Custom shape",
  unknown: "Not calibrated yet",
});

let activeBoardId = null;
let snapshot = null;
let activeTool = "none"; // "none" | "ruler" | "los" | "fig-ring:*" | "set-front" | "stamp" | "place-figure" | "place-terrain"
let selectedColor = COLOR_SWATCHES[0].hex;
let selectedStampTemplateId = DEFAULT_STAMP_TEMPLATES[0].id; // 3" Blast
let rulerDragStart = null; // { point: [u,v], figure: fig|null } | null
let rulerPointerDownClient = null; // { x, y } | null
let pendingMeasureStart = null; // { point: [u,v], figure: fig|null } | null (click-to-click measure!)
let statusMessage = "";

// Object-centric wargame selection, front calibration & live camera tracking state
let selectedObject = null; // { kind: "figure" | "terrain" | "ruler" | "stamp", id: string } | null
let pendingTargetAction = null; // null | "los" | "fire"
let draggingFigureId = null;
let draggingFigureStartPose = null;
let draggingFrontFigureId = null;
let liveTrackTimer = null;
let liveTrackBusy = false;
let scanBusy = false;
let scanStatusMessage = "";
let pendingNewFigureBuffer = []; // 2-frame stationary confirmation buffer during live tracking
let lastLiveTrackFrame = null; // Previous rectified frame for zero-jitter stillness lock
let cachedEmptyRef = { src: null, frame: null };
let cachedTerrainRef = { src: null, frame: null };
let lastCalibratedAt = null;
let lastSyncedStreamFps = null;
let lastDashboardRenderKey = "";
let lastDashboardHostId = "";
let lastClassicContentKey = "";
let liveCameraState = { enabled: false, streaming: false, calibrated: false, sequence: 0, targetFps: 10, measuredFps: 0 };
let baseModelStatus = { available: false, provider: null, probed: false };

async function probeBaseModelStatusOnce() {
  if (baseModelStatus.probed) return;
  baseModelStatus.probed = true;
  try {
    const r = await fetch("/api/platform/vision/base-model-status");
    if (r.ok) {
      const b = await r.json();
      baseModelStatus = { available: Boolean(b?.available), provider: b?.provider || null, probed: true };
      renderDashboardPanel({ force: true });
    }
  } catch { /* optional */ }
}

const liveCamera = createLiveTableCameraController({
  canvasId: "dashboard-live-camera-canvas",
  getBoardId: () => activeBoardId,
  getBoardDimensions: () => {
    const img = document.getElementById("board-image");
    if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
      return { width: img.naturalWidth, height: img.naturalHeight };
    }
    const ar = snapshot?.config?.surface?.tableShape?.aspectRatio;
    if (ar > 0.25 && ar < 4.5) return { width: Math.round(ar * 1000), height: 1000 };
    const ps = snapshot?.config?.physicalSize;
    if (ps?.width > 0 && ps?.height > 0) return { width: ps.width, height: ps.height };
    return { width: 16, height: 9 };
  },
  onStateChange: (nextState) => {
    liveCameraState = nextState;
    // Patch live badge & FPS readout in-place (NEVER tear down hovered buttons!)
    patchDashboardDynamicState();
  },
});

// 3-step New Board Wizard state
let wizard = createDefaultWizardState();

function createDefaultWizardState(category = "wargame") {
  const isBoardgame = category === "boardgame";
  const isRpg = category === "rpg";
  return {
    step: 1, // 1: Preset / Import, 2: Name/Surface/Size or Zip File, 3: Features (non-package)
    category, // "boardgame" | "wargame" | "rpg" | "package"
    name: "",
    imageFile: null,
    packageFile: null,
    sizePresetId: isRpg ? "rpg-36x24" : "compact-44x30",
    width: isRpg ? 36 : 44,
    height: isRpg ? 24 : 30,
    unit: "in",
    gridKind: "square",
    tableShapeFitMode: "table-shape",
    hudLayoutId: isRpg ? "generic-boardgame" : "wargame-match",
    features: {
      physicalScale: !isBoardgame && category !== "package",
      measuringTools: !isBoardgame && category !== "package",
      layers: !isBoardgame && category !== "package",
      terrainOcclusion3d: false,
      tableHud: false,
    },
    busy: false,
    error: "",
  };
}

async function apiJson(url, { method = "GET", body = null } = {}) {
  const res = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function getStageNormPoint(event) {
  const canvas = document.getElementById("fx-canvas") || document.getElementById("board-image");
  if (!canvas) return null;
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  return [
    Math.min(1.2, Math.max(-0.2, (event.clientX - rect.left) / rect.width)),
    Math.min(1.2, Math.max(-0.2, (event.clientY - rect.top) / rect.height)),
  ];
}

function activeFeatures() {
  const cfg = snapshot?.config;
  if (!cfg) {
    return { physicalScale: false, measuringTools: false, layers: false, terrainOcclusion3d: false, tableHud: false };
  }
  return normalizePlatformFeatures(cfg.features, cfg.gameCategory ?? "boardgame");
}

function hasActiveTransientTools() {
  const hasFigRings = (snapshot?.figureObjects ?? []).some(f =>
    f.showMoveRing || f.showScreenRing || f.showWeaponRing || f.showAuraRing || f.showFacingArc);
  return Boolean(
    (snapshot?.stamps?.length ?? 0) > 0 ||
    (snapshot?.rulers?.length ?? 0) > 0 ||
    (snapshot?.highlights?.length ?? 0) > 0 ||
    snapshot?.activeLosCheck ||
    snapshot?.teamScreenActive ||
    hasFigRings,
  );
}

function clearPendingMeasure() {
  pendingMeasureStart = null;
  rulerDragStart = null;
  rulerPointerDownClient = null;
  window.TT_BEAMER_PLATFORM_OVERLAY?.setSnapTargetFigureId?.(null);
  window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewRuler?.(null);
  sendLiveRulerPreview(null, { immediate: true });
}

function clearPendingFrontPreview() {
  draggingFrontFigureId = null;
  window.TT_BEAMER_PLATFORM_OVERLAY?.setPendingFrontPreview?.(null);
}

function selectObject(next) {
  selectedObject = next ?? null;
  pendingTargetAction = null;
  clearPendingFrontPreview();
  window.TT_BEAMER_PLATFORM_OVERLAY?.setSelectedObject?.(selectedObject);
  renderDashboardPanel();
}

function getSelectedFigure() {
  if (selectedObject?.kind !== "figure") return null;
  return (snapshot?.figureObjects ?? []).find(f => f.id === selectedObject.id) ?? null;
}

function getSelectedTerrain() {
  if (selectedObject?.kind !== "terrain") return null;
  return (snapshot?.terrainObjects ?? []).find(t => t.id === selectedObject.id) ?? null;
}

function getSelectedRuler() {
  if (selectedObject?.kind !== "ruler") return null;
  return (snapshot?.rulers ?? []).find(r => r.id === selectedObject.id) ?? null;
}

function getSelectedStamp() {
  if (selectedObject?.kind !== "stamp") return null;
  return (snapshot?.stamps ?? []).find(s => s.id === selectedObject.id) ?? null;
}

function distPointToSegment(pt, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-9) return Math.hypot(pt[0] - a[0], pt[1] - a[1]);
  const t = Math.max(0, Math.min(1, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / len2));
  return Math.hypot(pt[0] - (a[0] + t * dx), pt[1] - (a[1] + t * dy));
}

function findFigureAtStagePoint(pt, hitScale = 1.65) {
  const size = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };
  const figures = snapshot?.figureObjects ?? [];
  let bestFig = null;
  let bestDist = Infinity;
  for (const fig of figures) {
    const rx = Math.max(0.026, unitToBoard(fig.baseRadius ?? 0.63, "x", size, fig.baseUnit ?? "in") * hitScale);
    const ry = Math.max(0.026, unitToBoard(fig.baseRadius ?? 0.63, "y", size, fig.baseUnit ?? "in") * hitScale);
    const normD = Math.hypot((pt[0] - fig.position[0]) / rx, (pt[1] - fig.position[1]) / ry);
    if (normD <= 1.15 && normD < bestDist) {
      bestDist = normD;
      bestFig = fig;
    }
  }
  return bestFig;
}

function angleDegBetweenBoardPoints(fromPt, toPt) {
  const size = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };
  const dx = (toPt[0] - fromPt[0]) * (Number(size.width) || 44);
  const dy = (toPt[1] - fromPt[1]) * (Number(size.height) || 30);
  return Number((((Math.atan2(dy, dx) * 180) / Math.PI) + 360) % 360);
}

function hitTestSelectedFigureFrontHandle(event, fig) {
  if (!fig) return false;
  const canvas = document.getElementById("fx-canvas") || document.getElementById("board-image");
  if (!canvas) return false;
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return false;
  const width = canvas.width || rect.width;
  const height = canvas.height || rect.height;
  const size = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };
  const cx = fig.position[0] * width;
  const cy = fig.position[1] * height;
  const rx = Math.max(10, unitToBoard(fig.baseRadius ?? 0.63, "x", size, fig.baseUnit ?? "in") * width);
  const ry = Math.max(10, unitToBoard(fig.baseRadius ?? 0.63, "y", size, fig.baseUnit ?? "in") * height);
  const angleRad = ((fig.facingDeg ?? 0) * Math.PI) / 180;
  const tipX = cx + Math.cos(angleRad) * (rx + 16);
  const tipY = cy + Math.sin(angleRad) * (ry + 16);
  const px = ((event.clientX - rect.left) / rect.width) * width;
  const py = ((event.clientY - rect.top) / rect.height) * height;
  return Math.hypot(px - tipX, py - tipY) <= Math.max(18, width * 0.022);
}

function resolveMeasureSegment(startAnchor, endAnchor) {
  const size = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };
  const figA = startAnchor?.figure ?? null;
  const figB = endAnchor?.figure && endAnchor.figure.id !== figA?.id ? endAnchor.figure : null;
  const posA = figA ? figA.position : startAnchor.point;
  const posB = figB ? figB.position : endAnchor.point;
  const physW = Number(size.width) || 44;
  const physH = Number(size.height) || 30;
  const physUnit = size.unit || "in";

  let start = posA;
  let end = posB;
  const dxPhys = (posB[0] - posA[0]) * physW;
  const dyPhys = (posB[1] - posA[1]) * physH;
  const centerDist = Math.hypot(dxPhys, dyPhys);
  if (centerDist > 1e-4 && (figA || figB)) {
    const ux = dxPhys / centerDist;
    const uy = dyPhys / centerDist;
    const rA = figA ? toUnit(figA.baseRadius ?? 0.63, figA.baseUnit ?? "in", physUnit) : 0;
    const rB = figB ? toUnit(figB.baseRadius ?? 0.63, figB.baseUnit ?? "in", physUnit) : 0;
    if (centerDist > rA + rB + 0.05) {
      if (figA && rA > 0) start = [posA[0] + (ux * rA) / physW, posA[1] + (uy * rA) / physH];
      if (figB && rB > 0) end = [posB[0] - (ux * rB) / physW, posB[1] - (uy * rB) / physH];
    }
  }
  const label = figA && figB
    ? `${figA.name} ↔ ${figB.name}`
    : figA
      ? figA.name
      : figB
        ? figB.name
        : "";
  return { start, end, label, figA, figB };
}

function findObjectAtStagePoint(pt) {
  // 1. Figures take top hit-test priority
  const bestFig = findFigureAtStagePoint(pt, 1.45);
  if (bestFig) return { kind: "figure", object: bestFig };

  const size = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };

  // 2. Rulers (line segment hit-test)
  const rulers = snapshot?.rulers ?? [];
  let bestRuler = null;
  let bestRulerDist = 0.020;
  for (let i = rulers.length - 1; i >= 0; i--) {
    const r = rulers[i];
    if (!r?.start || !r?.end) continue;
    const d = distPointToSegment(pt, r.start, r.end);
    if (d < bestRulerDist) {
      bestRulerDist = d;
      bestRuler = r;
    }
  }
  if (bestRuler) return { kind: "ruler", object: bestRuler };

  // 3. Stamps / Templates
  const stamps = snapshot?.stamps ?? [];
  for (let i = stamps.length - 1; i >= 0; i--) {
    const st = stamps[i];
    if (!st?.center) continue;
    if (st.kind === "arrow" && st.target) {
      if (distPointToSegment(pt, st.center, st.target) < 0.024) return { kind: "stamp", object: st };
      continue;
    }
    if (Math.hypot(pt[0] - st.center[0], pt[1] - st.center[1]) < 0.028) {
      return { kind: "stamp", object: st };
    }
    const shapeKind = st.kind === "effect" ? "circle" : st.kind;
    const poly = generateParametricPolygon({ ...st, kind: shapeKind }, st.center, size, st.rotationDeg ?? 0);
    if (poly.length >= 3 && pointInPolygon(pt, poly)) {
      return { kind: "stamp", object: st };
    }
  }

  // 4. Terrain buildings (lowest priority since figures/rulers sit on top)
  const terrains = snapshot?.terrainObjects ?? [];
  for (let i = terrains.length - 1; i >= 0; i--) {
    const t = terrains[i];
    if (Array.isArray(t.polygon) && pointInPolygon(pt, t.polygon)) {
      return { kind: "terrain", object: t };
    }
  }
  return null;
}

function pushUndoEntry(label, undoFn, redoFn) {
  const mgr = window.TT_BEAMER_DASHBOARD_UNDO;
  if (!mgr?.push) return;
  mgr.setActiveBoardId(activeBoardId);
  mgr.push({
    boardId: activeBoardId,
    label,
    undo: async () => {
      await undoFn();
      setStatus(`Undid: ${label}`);
    },
    redo: async () => {
      await redoFn();
      setStatus(`Redid: ${label}`);
    },
  });
}

async function deleteObjectByRef(ref, { recordUndo = true } = {}) {
  if (!ref || !activeBoardId) return false;
  const boardId = activeBoardId;
  if (ref.kind === "ruler") {
    const ruler = (snapshot?.rulers ?? []).find(r => r.id === ref.id);
    if (!ruler) return false;
    const saved = structuredClone(ruler);
    const res = await apiJson("/api/platform/tools/ruler", { method: "DELETE", body: { boardId, id: saved.id } });
    if (res.snapshot) applySnapshot(res.snapshot);
    if (selectedObject?.kind === "ruler" && selectedObject.id === saved.id) selectObject(null);
    if (recordUndo) {
      pushUndoEntry("Delete measurement", async () => {
        const r = await apiJson("/api/platform/tools/ruler", { method: "POST", body: { boardId, ruler: saved } });
        if (r.snapshot) applySnapshot(r.snapshot);
      }, async () => {
        const r = await apiJson("/api/platform/tools/ruler", { method: "DELETE", body: { boardId, id: saved.id } });
        if (r.snapshot) applySnapshot(r.snapshot);
      });
    }
    return true;
  }
  if (ref.kind === "stamp") {
    const stamp = (snapshot?.stamps ?? []).find(s => s.id === ref.id);
    if (!stamp) return false;
    const saved = structuredClone(stamp);
    const res = await apiJson("/api/platform/tools/stamp", { method: "DELETE", body: { boardId, id: saved.id } });
    if (res.snapshot) applySnapshot(res.snapshot);
    if (selectedObject?.kind === "stamp" && selectedObject.id === saved.id) selectObject(null);
    if (recordUndo) {
      pushUndoEntry(`Delete ${saved.label || "template"}`, async () => {
        await apiJson("/api/platform/tools/stamp", { method: "POST", body: { boardId, stamp: saved } });
        await refreshSnapshot(boardId);
      }, async () => {
        const r = await apiJson("/api/platform/tools/stamp", { method: "DELETE", body: { boardId, id: saved.id } });
        if (r.snapshot) applySnapshot(r.snapshot);
      });
    }
    return true;
  }
  if (ref.kind === "figure") {
    const fig = (snapshot?.figureObjects ?? []).find(f => f.id === ref.id);
    if (!fig) return false;
    const saved = structuredClone(fig);
    const res = await apiJson("/api/platform/objects/figures", { method: "DELETE", body: { boardId, id: saved.id } });
    if (res.snapshot) applySnapshot(res.snapshot);
    if (selectedObject?.kind === "figure" && selectedObject.id === saved.id) selectObject(null);
    if (recordUndo) {
      pushUndoEntry(`Delete ${saved.name || "figure"}`, async () => {
        const r = await apiJson("/api/platform/objects/figures", { method: "POST", body: { boardId, figure: saved } });
        if (r.snapshot) applySnapshot(r.snapshot);
      }, async () => {
        const r = await apiJson("/api/platform/objects/figures", { method: "DELETE", body: { boardId, id: saved.id } });
        if (r.snapshot) applySnapshot(r.snapshot);
      });
    }
    return true;
  }
  if (ref.kind === "terrain") {
    const ter = (snapshot?.terrainObjects ?? []).find(t => t.id === ref.id);
    if (!ter) return false;
    const saved = structuredClone(ter);
    const res = await apiJson("/api/platform/objects/terrain", { method: "DELETE", body: { boardId, id: saved.id } });
    if (res.snapshot) applySnapshot(res.snapshot);
    if (selectedObject?.kind === "terrain" && selectedObject.id === saved.id) selectObject(null);
    if (recordUndo) {
      pushUndoEntry(`Delete ${saved.name || "building"}`, async () => {
        const r = await apiJson("/api/platform/objects/terrain", { method: "POST", body: { boardId, terrain: saved } });
        if (r.snapshot) applySnapshot(r.snapshot);
      }, async () => {
        const r = await apiJson("/api/platform/objects/terrain", { method: "DELETE", body: { boardId, id: saved.id } });
        if (r.snapshot) applySnapshot(r.snapshot);
      });
    }
    return true;
  }
  return false;
}

function deleteSelectedObject() {
  if (!selectedObject) return false;
  void deleteObjectByRef(selectedObject, { recordUndo: true });
  return true;
}

async function clearAllOverlays({ recordUndo = true } = {}) {
  const boardId = activeBoardId;
  if (!boardId) return;
  const prevRulers = structuredClone(snapshot?.rulers ?? []);
  const prevStamps = structuredClone(snapshot?.stamps ?? []);
  const prevRings = (snapshot?.figureObjects ?? [])
    .filter(fg => fg.showMoveRing || fg.showScreenRing || fg.showWeaponRing || fg.showAuraRing || fg.showFacingArc)
    .map(fg => ({
      id: fg.id,
      showMoveRing: Boolean(fg.showMoveRing),
      showScreenRing: Boolean(fg.showScreenRing),
      showWeaponRing: Boolean(fg.showWeaponRing),
      showAuraRing: Boolean(fg.showAuraRing),
      showFacingArc: Boolean(fg.showFacingArc),
    }));

  await apiJson("/api/platform/tools/ruler", { method: "DELETE", body: { boardId, all: true } });
  await apiJson("/api/platform/tools/stamp", { method: "DELETE", body: { boardId, all: true } });
  await apiJson("/api/platform/tools/highlights", { method: "POST", body: { boardId, highlights: [] } });
  await apiJson("/api/platform/objects/los", { method: "POST", body: { boardId, clear: true } });
  await apiJson("/api/platform/objects/screen", { method: "POST", body: { boardId, clear: true } });
  for (const fg of prevRings) {
    await apiJson("/api/platform/objects/figures", {
      method: "PATCH",
      body: {
        boardId,
        figure: {
          id: fg.id,
          showMoveRing: false,
          showScreenRing: false,
          showWeaponRing: false,
          showAuraRing: false,
          showFacingArc: false,
        },
      },
    });
  }
  if (selectedObject?.kind === "ruler" || selectedObject?.kind === "stamp") selectObject(null);
  await refreshSnapshot(boardId);
  setStatus("Cleared all measurements, templates & tactical overlays.");

  if (recordUndo && (prevRulers.length || prevStamps.length || prevRings.length)) {
    pushUndoEntry("Clear all overlays", async () => {
      for (const r of prevRulers) await apiJson("/api/platform/tools/ruler", { method: "POST", body: { boardId, ruler: r } });
      for (const s of prevStamps) await apiJson("/api/platform/tools/stamp", { method: "POST", body: { boardId, stamp: s } });
      for (const fg of prevRings) await apiJson("/api/platform/objects/figures", { method: "PATCH", body: { boardId, figure: fg } });
      await refreshSnapshot(boardId);
    }, async () => {
      await clearAllOverlays({ recordUndo: false });
    });
  }
}

async function getEmptyTableFrame() {
  const src = snapshot?.config?.surface?.snapshotSrc || document.getElementById("board-image")?.getAttribute("src");
  if (!src) throw new Error("Run Auto-calibrate table first to capture the empty table reference.");
  if (cachedEmptyRef.src === src && cachedEmptyRef.frame) return cachedEmptyRef.frame;
  const frame = await loadRgbaFrameFromSource(src, 640);
  cachedEmptyRef = { src, frame };
  return frame;
}

async function getTerrainRefFrame() {
  const src = snapshot?.terrainRefSrc || snapshot?.config?.surface?.snapshotSrc || document.getElementById("board-image")?.getAttribute("src");
  if (!src) throw new Error("Calibrate the table or scan terrain first.");
  if (cachedTerrainRef.src === src && cachedTerrainRef.frame) return cachedTerrainRef.frame;
  const frame = await loadRgbaFrameFromSource(src, 640);
  cachedTerrainRef = { src, frame };
  return frame;
}

function setScanStatus(msg) {
  scanStatusMessage = msg || "";
  const el = document.getElementById("platform-scan-status");
  if (el) {
    el.textContent = scanStatusMessage;
    el.hidden = !scanStatusMessage;
  }
}

// Active projector structured-light test-pattern burst:
//   1. Blank projector ("dark") -> capture pixel-aligned rectified top-down frame (zero overlay contamination!)
//   2. Project calibrated 3D checkerboard ("checker") -> capture rectified pattern frame (detects even light/grey minis via 3D phase shift & cast shadows!)
//   3. Restore normal projector output immediately in finally.
async function runActiveScanBurst(targetWidth, targetHeight, labelPrefix = "Scanning") {
  let darkFrame = null;
  let patternFrame = null;
  let patternSpec = null;
  let usedPattern = false;
  const cols = 16;
  const rows = 10;

  try {
    setScanStatus(`${labelPrefix}: 1/2 capturing clean unlit tabletop…`);
    const darkAck = await apiJson("/api/platform/scan/pattern", {
      method: "POST",
      body: { boardId: activeBoardId, mode: "dark", step: 1 },
    }).catch(() => ({ outputClients: 0, frameSequence: 0 }));

    darkFrame = await liveCamera.captureRectifiedFrame({
      targetWidth,
      targetHeight,
      waitForFreshAfterSeq: darkAck.outputClients > 0 ? (darkAck.frameSequence || liveCamera.getLastSequence()) : 0,
      timeoutMs: 1800,
    });

    if (darkAck.outputClients > 0) {
      setScanStatus(`${labelPrefix}: 2/2 projecting 3D structured-light pattern…`);
      const patAck = await apiJson("/api/platform/scan/pattern", {
        method: "POST",
        body: { boardId: activeBoardId, mode: "checker", cols, rows, step: 2 },
      }).catch(() => ({ outputClients: 0, frameSequence: 0 }));
      if (patAck.outputClients > 0) {
        patternFrame = await liveCamera.captureRectifiedFrame({
          targetWidth,
          targetHeight,
          waitForFreshAfterSeq: patAck.frameSequence || darkFrame.sequence || liveCamera.getLastSequence(),
          timeoutMs: 1800,
        });
        patternSpec = { mode: "checker", cols, rows };
        usedPattern = true;
      }
    }
  } finally {
    await apiJson("/api/platform/scan/pattern", {
      method: "POST",
      body: { boardId: activeBoardId, mode: null },
    }).catch(() => {});
  }

  return { darkFrame, patternFrame, patternSpec, usedPattern };
}

async function runCameraTerrainScan() {
  if (scanBusy) return;
  scanBusy = true;
  setScanStatus("Preparing 3D terrain scan…");
  renderDashboardPanel();
  try {
    const emptyFrame = await getEmptyTableFrame();
    const { darkFrame, patternFrame, patternSpec, usedPattern } = await runActiveScanBurst(
      emptyFrame.width,
      emptyFrame.height,
      "Terrain scan",
    );
    const tableContour = snapshot?.config?.surface?.tableShape?.fitMode === "table-shape"
      ? snapshot.config.surface.tableShape.contour
      : null;
    const detected = scanTerrainFromFrames(emptyFrame, darkFrame, {
      tableContour,
      physicalSize: snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" },
      rigPose: snapshot?.config?.rigPose ?? null,
      patternFrame,
      patternSpec,
    });
    // Store the clean top-down rectified dark frame as terrainRefSrc so subsequent Figure Scans compare pixel-for-pixel!
    const terrainRefDataUrl = liveCamera.frameToJpegDataUrl(darkFrame, 0.88);
    const res = await apiJson("/api/platform/objects/terrain/scan", {
      method: "POST",
      body: {
        boardId: activeBoardId,
        terrainObjects: detected,
        replaceScanned: true,
        ...(terrainRefDataUrl ? { terrainRefDataUrl } : { captureTerrainRef: true }),
      },
    });
    cachedTerrainRef = { src: res.snapshot?.terrainRefSrc ?? null, frame: darkFrame };
    if (res.snapshot) applySnapshot(res.snapshot);
    const tag = usedPattern ? " (3D test pattern)" : "";
    const msg = detected.length
      ? `Scanned ${detected.length} building${detected.length === 1 ? "" : "s"}${tag} — LoS & 3D shadows updated.`
      : `No buildings > 2.2" detected${tag} — place 3D terrain or use + Building.`;
    setScanStatus(msg);
    setStatus(msg);
  } catch (err) {
    const msg = err.message || "Terrain scan failed (check camera connection).";
    setScanStatus(msg);
    setStatus(msg);
  } finally {
    scanBusy = false;
    renderDashboardPanel();
  }
}

function figuresChangedSignificantly(prevList = [], nextList = []) {
  if (prevList.length !== nextList.length) return true;
  const byId = new Map(prevList.map(f => [f.id, f]));
  for (const nxt of nextList) {
    const prv = byId.get(nxt.id);
    if (!prv) return true;
    if (prv.trackingStatus !== nxt.trackingStatus) return true;
    if (Math.hypot((nxt.position?.[0] ?? 0) - (prv.position?.[0] ?? 0), (nxt.position?.[1] ?? 0) - (prv.position?.[1] ?? 0)) > 0.0025) {
      return true;
    }
    const rawDiff = Math.abs(((nxt.facingDeg ?? 0) - (prv.facingDeg ?? 0) + 540) % 360 - 180);
    if (rawDiff > 2.0) return true;
  }
  return false;
}

async function runCameraFigureScan({ silent = false, useActivePattern = !silent } = {}) {
  if (liveTrackBusy || (scanBusy && !silent)) return;
  liveTrackBusy = true;
  if (!silent) {
    scanBusy = true;
    setScanStatus("Preparing figure scan…");
    renderDashboardPanel();
  }
  try {
    const refFrame = await getTerrainRefFrame();
    let liveFrame;
    let patternFrame = null;
    let patternSpec = null;
    let usedPattern = false;
    let projectorMask = null;

    if (useActivePattern) {
      pendingNewFigureBuffer = [];
      const burst = await runActiveScanBurst(refFrame.width, refFrame.height, "Figure scan");
      liveFrame = burst.darkFrame;
      patternFrame = burst.patternFrame;
      patternSpec = burst.patternSpec;
      usedPattern = burst.usedPattern;
    } else {
      liveFrame = await liveCamera.captureRectifiedFrame({
        targetWidth: refFrame.width,
        targetHeight: refFrame.height,
        reuseRecentMs: 360,
      });
      // Render exact offscreen projector overlay mask so DLP rings, OBJ circles & rulers are subtracted!
      projectorMask = window.TT_BEAMER_PLATFORM_OVERLAY?.renderProjectorOverlayMask?.(
        Math.min(320, refFrame.width),
        Math.min(200, refFrame.height),
      ) ?? null;
    }

    const tableContour = snapshot?.config?.surface?.tableShape?.fitMode === "table-shape"
      ? snapshot.config.surface.tableShape.contour
      : null;
    const prevFigures = snapshot?.figureObjects ?? [];

    // Stage 2 ONNX Base-Only Detector: query server's fine-tuned miniature-base-seg.onnx when
    // available (runs locally via ONNX Runtime on the rectified/raw camera frame with zero lag
    // fallback to Stage 1 high-res ROI base-rim fitting if unavailable).
    let onnxBaseDetections = null;
    let usedOnnxBases = false;
    try {
      const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      const to = ctrl ? setTimeout(() => ctrl.abort(), 900) : null;
      const r = await fetch(`/api/platform/vision/detect-bases?boardId=${encodeURIComponent(activeBoardId || "")}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ boardId: activeBoardId }),
        ...(ctrl ? { signal: ctrl.signal } : {}),
      });
      if (to) clearTimeout(to);
      if (r.ok) {
        const body = await r.json();
        if (body?.ok && body?.available && Array.isArray(body.detections) && body.detections.length > 0) {
          onnxBaseDetections = body.detections;
          usedOnnxBases = true;
        }
      }
    } catch { /* ONNX detector optional — Stage 1 high-res base-fit handles smoothly */ }

    const tracked = detectAndTrackFiguresFromFrames(refFrame, liveFrame, {
      tableContour,
      physicalSize: snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" },
      rigPose: snapshot?.config?.rigPose ?? null,
      previousFigures: prevFigures,
      previousLiveFrame: silent ? lastLiveTrackFrame : null,
      onnxBaseDetections,
      blindSpotPolygons: snapshot?.occlusion?.cameraBlindSpotPolygons ?? [],
      patternFrame,
      patternSpec,
      projectorMask,
      suppressProjectedOverlays: !useActivePattern,
      freezeOnLargeIntrusion: !useActivePattern,
      lockStationary: silent,
      snapStandardBases: true,
      allowSpawnNew: useActivePattern
        ? true
        : { pendingBuffer: pendingNewFigureBuffer, confirmDistIn: 0.85 },
    });
    lastLiveTrackFrame = liveFrame;

    const shouldSync = !silent || figuresChangedSignificantly(prevFigures, tracked);
    if (shouldSync) {
      const res = await apiJson("/api/platform/objects/figures/sync", {
        method: "POST",
        body: { boardId: activeBoardId, figureObjects: tracked },
      });
      if (res.snapshot) applySnapshot(res.snapshot);
    }
    if (!silent) {
      const occluded = tracked.filter(f => f.trackingStatus === "occluded").length;
      const tag = usedOnnxBases ? " (Base-AI)" : (usedPattern ? " (3D test pattern)" : "");
      const msg = tracked.length
        ? `Tracking ${tracked.length} figure${tracked.length === 1 ? "" : "s"}${tag}${occluded ? ` (${occluded} in blind spot)` : ""}.`
        : `No figures detected${tag} — place miniatures on the table or use + Add figure.`;
      setScanStatus(msg);
      setStatus(msg);
    }
  } catch (err) {
    if (!silent) {
      const msg = err.message || "Figure scan failed (check camera connection).";
      setScanStatus(msg);
      setStatus(msg);
    }
  } finally {
    liveTrackBusy = false;
    if (!silent) {
      scanBusy = false;
      renderDashboardPanel();
    }
  }
}

async function commitFigureFront(fig, rawFacingDeg, { lock = true } = {}) {
  if (!fig || !activeBoardId) return;
  const facingDeg = Number((((Number(rawFacingDeg) || 0) % 360) + 360) % 360);
  let orientationSignature = fig.orientationSignature ?? null;
  if (lock) {
    try {
      const refFrame = cachedTerrainRef.frame || cachedEmptyRef.frame || null;
      let frame = liveCamera.getLastRectifiedFrame?.() ?? null;
      if (refFrame && (!frame || frame.width !== refFrame.width || frame.height !== refFrame.height)) {
        frame = await liveCamera.captureRectifiedFrame({
          targetWidth: refFrame.width,
          targetHeight: refFrame.height,
          reuseRecentMs: 1200,
        }).catch(() => frame);
      }
      if (frame?.rgba && frame.width > 0 && frame.height > 0) {
        const size = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };
        const rx = unitToBoard(fig.baseRadius ?? 0.63, "x", size, fig.baseUnit ?? "in") * frame.width;
        const ry = unitToBoard(fig.baseRadius ?? 0.63, "y", size, fig.baseUnit ?? "in") * frame.height;
        const baseRadiusPx = Math.max(4, (rx + ry) * 0.5);
        const extracted = extractPolarOrientationSignature(frame, fig.position, baseRadiusPx, facingDeg, {
          refFrame: (refFrame && refFrame.width === frame.width && refFrame.height === frame.height) ? refFrame : null,
        });
        if (extracted) orientationSignature = extracted;
      }
    } catch { /* camera optional — facing still locks cleanly! */ }
  }
  const res = await apiJson("/api/platform/objects/figures", {
    method: "PATCH",
    body: {
      boardId: activeBoardId,
      figure: {
        id: fig.id,
        facingDeg: Number(facingDeg.toFixed(1)),
        facingSource: "manual",
        facingLockedByUser: Boolean(lock),
        ...(lock && orientationSignature ? { orientationSignature } : {}),
      },
    },
  });
  if (res.snapshot) applySnapshot(res.snapshot);
  setStatus(lock
    ? `${fig.name} front set to ${Math.round(facingDeg)}° (locked for auto-tracking).`
    : `${fig.name} front unlocked (auto-tracking decides facing).`);
}

async function toggleFigureRing(fig, ringField, label) {
  if (!fig || !activeBoardId) return;
  const boardId = activeBoardId;
  const prevVal = Boolean(fig[ringField]);
  const nextVal = !prevVal;
  const res = await apiJson("/api/platform/objects/figures", {
    method: "PATCH",
    body: { boardId, figure: { id: fig.id, [ringField]: nextVal } },
  });
  if (res.snapshot) applySnapshot(res.snapshot);
  if (ringField === "showFacingArc" && nextVal) {
    await apiJson("/api/platform/objects/fx", {
      method: "POST",
      body: { boardId, kind: "flamer", fromFigureId: fig.id, range: fig.facingArcRange || 8, spreadDeg: fig.facingArcDeg || 50 },
    }).catch(() => {});
  }
  pushUndoEntry(`${nextVal ? "Show" : "Hide"} ${label} on ${fig.name}`, async () => {
    const r = await apiJson("/api/platform/objects/figures", { method: "PATCH", body: { boardId, figure: { id: fig.id, [ringField]: prevVal } } });
    if (r.snapshot) applySnapshot(r.snapshot);
  }, async () => {
    const r = await apiJson("/api/platform/objects/figures", { method: "PATCH", body: { boardId, figure: { id: fig.id, [ringField]: nextVal } } });
    if (r.snapshot) applySnapshot(r.snapshot);
  });
  setStatus(nextVal
    ? `${label} shown on ${fig.name} — follows figure automatically.`
    : `${label} hidden on ${fig.name}.`);
}

function toggleLiveTracking() {
  if (liveTrackTimer) {
    clearInterval(liveTrackTimer);
    liveTrackTimer = null;
    pendingNewFigureBuffer = [];
    setScanStatus("Live figure tracking paused.");
    setStatus("Live figure tracking paused.");
    renderDashboardPanel();
    return;
  }
  pendingNewFigureBuffer = [];
  // Initial scan uses the active 3D test pattern for rock-solid acquisition, then continuous silent live tracking follows movements!
  void runCameraFigureScan({ silent: false, useActivePattern: true });
  liveTrackTimer = setInterval(() => void runCameraFigureScan({ silent: true, useActivePattern: false }), 1400);
  setScanStatus("Live figure tracking active — moves follow automatically.");
  setStatus("Live figure tracking active.");
  renderDashboardPanel();
}

function hasDashboardTools() {
  const f = activeFeatures();
  return Boolean(f.measuringTools || f.layers || f.tableHud || f.terrainOcclusion3d || hasActiveTransientTools());
}

function getPreferredLiveCameraEnabled() {
  const surface = snapshot?.config?.surface;
  if (!surface) return false;
  if (surface.dashboardViewMode === "live-camera") return true;
  if (surface.dashboardViewMode === "snapshot") return false;
  return surface.backgroundMode === "camera-snapshot";
}

function getPreferredLiveCameraFps() {
  const raw = Number(snapshot?.config?.surface?.liveCameraFps);
  if (Number.isFinite(raw) && raw >= 1 && raw <= 30) return Math.round(raw);
  return liveCamera.getTargetFps?.() || 10;
}

async function syncStreamFpsToServer(fps) {
  const clamped = Math.max(1, Math.min(30, Math.round(Number(fps) || 10)));
  if (lastSyncedStreamFps === clamped) return;
  lastSyncedStreamFps = clamped;
  try {
    await apiJson("/api/platform/camera/stream-settings", {
      method: "PUT",
      body: { fps: clamped },
    });
  } catch { /* best-effort */ }
}

async function setDashboardLiveCameraFps(fps) {
  const clamped = Math.max(1, Math.min(30, Math.round(Number(fps) || 10)));
  liveCamera.setTargetFps(clamped);
  if (snapshot?.config?.surface) snapshot.config.surface.liveCameraFps = clamped;
  patchDashboardDynamicState();
  await syncStreamFpsToServer(clamped);
  const surface = snapshot?.config?.surface ?? {};
  try {
    const res = await apiJson("/api/platform/config", {
      method: "PUT",
      body: {
        boardId: activeBoardId,
        config: {
          surface: {
            ...surface,
            liveCameraFps: clamped,
          },
        },
      },
    });
    if (res.snapshot) applySnapshot(res.snapshot);
  } catch { /* local FPS applied immediately */ }
}

async function setDashboardLiveCameraMode(enabled) {
  liveCamera.setEnabled(enabled);
  const surface = snapshot?.config?.surface ?? {};
  const nextMode = enabled ? "live-camera" : "snapshot";
  if (snapshot?.config?.surface) snapshot.config.surface.dashboardViewMode = nextMode;
  patchDashboardDynamicState();
  if (enabled) void syncStreamFpsToServer(getPreferredLiveCameraFps());
  try {
    const res = await apiJson("/api/platform/config", {
      method: "PUT",
      body: {
        boardId: activeBoardId,
        config: {
          surface: {
            ...surface,
            dashboardViewMode: nextMode,
          },
        },
      },
    });
    if (res.snapshot) applySnapshot(res.snapshot);
  } catch { /* live toggle still applied locally */ }
}

function detectClassicDashboardContent() {
  const roomSelect = document.getElementById("room-animation-select");
  const insideHost = document.getElementById("inside-global-buttons");
  const outsideHost = document.getElementById("outside-global-buttons");
  const runningList = document.getElementById("running-animations");
  const hasRoomAnims = Boolean(roomSelect && roomSelect.options.length > 0);
  const hasInsideAnims = Boolean(insideHost && insideHost.querySelector("button"));
  const hasOutsideAnims = Boolean(outsideHost && outsideHost.querySelector("button"));
  // Empty #running-animations contains a static placeholder <li> without action buttons;
  // real active animations always render Stop/Edit buttons inside the list.
  const hasRunningAnims = Boolean(runningList && runningList.querySelector("button"));
  return { hasRoomAnims, hasInsideAnims, hasOutsideAnims, hasRunningAnims };
}

function shouldDockModularTools() {
  if (!hasDashboardTools()) return false;
  const { hasRoomAnims, hasInsideAnims, hasOutsideAnims } = detectClassicDashboardContent();
  return !hasRoomAnims && !hasInsideAnims && !hasOutsideAnims;
}

function setStatus(msg) {
  statusMessage = msg || "";
  const el = document.getElementById("platform-tools-status");
  if (el) el.textContent = statusMessage;
}

function labeledField(caption, control, { className = "platform-field", hint = "" } = {}) {
  const wrap = document.createElement("label");
  wrap.className = className;
  const span = document.createElement("span");
  span.className = "platform-field-label";
  span.textContent = caption;
  wrap.append(span, control);
  if (hint) {
    const small = document.createElement("span");
    small.className = "platform-field-hint";
    small.textContent = hint;
    wrap.append(small);
  }
  return wrap;
}

function checkboxRow(caption, checked, onChange, hint = "") {
  const wrap = document.createElement("label");
  wrap.className = hint ? "platform-check-row" : "platform-check-row is-compact";
  const input = document.createElement("input");
  input.type = "checkbox";
  input.checked = Boolean(checked);
  input.addEventListener("change", () => onChange(input.checked));
  const textWrap = document.createElement("span");
  textWrap.className = "platform-check-copy";
  const title = document.createElement("strong");
  title.textContent = caption;
  textWrap.append(title);
  if (hint) {
    const sub = document.createElement("span");
    sub.className = "platform-field-hint";
    sub.textContent = hint;
    textWrap.append(sub);
  }
  wrap.append(input, textWrap);
  return { wrap, input };
}

function syncDashboardToolButtonVisibility() {
  const btn = document.getElementById("dashboard-platform-tools-button");
  const drawer = document.getElementById("dashboard-platform-tools");
  const dock = document.getElementById("dashboard-modular-tools-dock");
  const inSettings = document.getElementById("control-panel")?.dataset?.activeView === "settings";
  const visible = hasDashboardTools();
  const dockMode = shouldDockModularTools();
  const { hasRoomAnims, hasInsideAnims, hasOutsideAnims, hasRunningAnims } = detectClassicDashboardContent();

  // Generic modular panel visibility: ONLY toggle `.modular-panel-hidden` (never overwrite
  // TT-Beamer's `.hidden` / `.view-hidden` view-exclusivity attributes when switching to Settings!).
  const setModularHidden = (id, shouldHide) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.toggle("modular-panel-hidden", Boolean(shouldHide));
  };
  setModularHidden("quick-mode-panel", dockMode && !hasRoomAnims);
  setModularHidden("room-animation-panel", dockMode && !hasRoomAnims);
  setModularHidden("inside-global-panel", dockMode && !hasInsideAnims);
  setModularHidden("outside-global-panel", dockMode && !hasOutsideAnims);
  setModularHidden("running-overview-panel", dockMode && !hasRunningAnims && !hasRoomAnims && !hasInsideAnims && !hasOutsideAnims);

  if (dock) {
    dock.classList.toggle("modular-panel-hidden", !dockMode);
    if (inSettings) {
      dock.hidden = true;
    } else {
      dock.hidden = !dockMode;
      if (dockMode) {
        dock.classList.remove("view-hidden");
        dock.setAttribute("aria-hidden", "false");
        if ("inert" in dock) dock.inert = false;
      }
    }
  }
  if (btn) {
    btn.hidden = !visible || dockMode;
  }
  if ((!visible || dockMode) && drawer) {
    drawer.hidden = true;
    btn?.setAttribute("aria-expanded", "false");
  }
  if (!visible) {
    activeTool = "none";
  }
}

function applySnapshot(next) {
  if (!next || typeof next !== "object") return;
  snapshot = next;
  activeBoardId = next.boardId || activeBoardId;
  window.TT_BEAMER_DASHBOARD_UNDO?.setActiveBoardId?.(activeBoardId);
  window.TT_BEAMER_PLATFORM_OVERLAY?.setSnapshot(snapshot);
  window.TT_BEAMER_PLATFORM_HUD?.setSnapshot(snapshot);

  const nextCalAt = next.config?.surface?.tableShape?.calibratedAt ?? null;
  if (nextCalAt && nextCalAt !== lastCalibratedAt) {
    lastCalibratedAt = nextCalAt;
    cachedEmptyRef = { src: null, frame: null };
    cachedTerrainRef = { src: null, frame: null };
    lastLiveTrackFrame = null;
    liveCamera.invalidateMap();
  }
  const wantFps = getPreferredLiveCameraFps();
  if (liveCamera.getTargetFps() !== wantFps) {
    liveCamera.setTargetFps(wantFps);
  }
  const wantLive = hasDashboardTools() && getPreferredLiveCameraEnabled();
  if (liveCamera.isEnabled() !== wantLive) {
    liveCamera.setEnabled(wantLive);
  }
  if (wantLive && snapshot?.config?.surface?.liveCameraFps) {
    void syncStreamFpsToServer(wantFps);
  }

  syncDashboardToolButtonVisibility();
  renderDashboardPanel();
  renderBoardModulesPanel();
  liveCamera.updateCanvasVisibility();
}

async function refreshSnapshot(boardId = activeBoardId) {
  try {
    const query = boardId ? `?boardId=${encodeURIComponent(boardId)}` : "";
    const data = await apiJson(`/api/platform/state${query}`);
    if (data?.snapshot) applySnapshot(data.snapshot);
  } catch (err) {
    console.warn("[platform-controls] state load failed:", err?.message || err);
  }
}

// ---------------------------------------------------------------------------
// 1. Modular Dashboard Tabletop Tools (Always-open Dock OR Hybrid Drawer)
// ---------------------------------------------------------------------------

const PRIMARY_TOOL_CARDS = Object.freeze([
  { id: "none", label: "Select / Move", hint: "Tap & drag", trackLabel: "Select", trackHint: "Tap figures" },
  { id: "ruler", label: "Measure", hint: "2 clicks / drag" },
  { id: "los", label: "Line of Sight", hint: "2 figs / drag" },
  { id: "fig-ring:move", label: '6" Move', hint: "On figure", figureRing: "showMoveRing" },
  { id: "fig-ring:screen", label: '9" Screen', hint: "On figure", figureRing: "showScreenRing" },
  { id: "fig-ring:weapon", label: '12" Range', hint: "On figure", figureRing: "showWeaponRing" },
  { id: "fig-ring:cone", label: '8" Cone', hint: "Figure front", figureRing: "showFacingArc" },
  { id: "set-front", label: "Set front →", hint: "Point front" },
  { id: "stamp:blast-3in", label: '3" Blast', hint: "Free template", templateId: "blast-3in" },
]);

function formatLiveCameraStateText(liveOn) {
  if (!liveOn) return "Snapshot";
  if (!liveCameraState.streaming) return liveCameraState.healing ? "Auto-healing…" : "Waiting…";
  return liveCameraState.measuredFps > 0 ? `Live · ${liveCameraState.measuredFps} fps` : "Live";
}

function formatFacingReadout(fig) {
  if (!fig) return "";
  const deg = Math.round(fig.facingDeg ?? 0);
  const src = fig.facingLockedByUser
    ? (fig.facingSource === "user-tracked" ? "tracked front" : "locked front")
    : (fig.facingSource || "auto");
  return `Front: ${deg}° (${src})`;
}

// Structural key for Dashboard Tools panel: excludes fast-changing values (live camera FPS,
// figure coordinates/facing during live tracking, undo/status text) so hovered buttons NEVER blink!
function computeDashboardRenderKey(dockMode) {
  const f = activeFeatures();
  const cfg = snapshot?.config;
  const size = cfg?.physicalSize;
  const sel = selectedObject ? `${selectedObject.kind}:${selectedObject.id}` : "";
  const figs = (snapshot?.figureObjects ?? []).map(fg =>
    `${fg.id}|${fg.name}|${fg.team}|${fg.color}|${fg.showMoveRing ? 1 : 0}${fg.showScreenRing ? 1 : 0}${fg.showWeaponRing ? 1 : 0}${fg.showFacingArc ? 1 : 0}${fg.facingLockedByUser ? 1 : 0}|${fg.trackingStatus}|${fg.moveRange}|${fg.screenRange}|${fg.weaponRange}`,
  ).join(";");
  const ters = (snapshot?.terrainObjects ?? []).map(t => `${t.id}|${t.name}|${t.kind}|${t.height}|${t.color}`).join(";");
  const rulers = (snapshot?.rulers ?? []).map(r => {
    const d = measureBoardDistance(r.start, r.end, size, r.unit);
    return `${r.id}|${r.label || ""}|${r.checkLoS ? 1 : 0}|${r.color}|${d.distance.toFixed(1)}`;
  }).join(";");
  const stamps = (snapshot?.stamps ?? []).map(s => `${s.id}|${s.label || s.kind}|${s.color}`).join(";");
  const layers = (cfg?.layerPresets ?? []).map(p => `${p.id}:${p.name}`).join(",");
  const hasNeutralWithProto = (snapshot?.figureObjects ?? []).some(fg => fg.team === "neutral" && fg.appearance) &&
    (snapshot?.figureObjects ?? []).some(fg => fg.team !== "neutral" && fg.appearance);
  const hasRed = (snapshot?.figureObjects ?? []).some(fg => fg.team === "red");
  const hasBlue = (snapshot?.figureObjects ?? []).some(fg => fg.team === "blue");
  const showLiveSwitch = Boolean(f.physicalScale || f.measuringTools || cfg?.surface?.backgroundMode === "camera-snapshot");
  return [
    dockMode ? 1 : 0,
    hasDashboardTools() ? 1 : 0,
    activeBoardId || "",
    activeTool,
    selectedStampTemplateId,
    selectedColor,
    pendingTargetAction || "",
    liveTrackTimer ? 1 : 0,
    scanBusy ? 1 : 0,
    showLiveSwitch ? 1 : 0,
    `${f.physicalScale ? 1 : 0}${f.measuringTools ? 1 : 0}${f.layers ? 1 : 0}${f.terrainOcclusion3d ? 1 : 0}${f.tableHud ? 1 : 0}`,
    size ? `${size.width}x${size.height}${size.unit}` : "",
    snapshot?.activeLayerPresetId ?? cfg?.activeLayerPresetId ?? "",
    layers,
    cfg?.hud?.enabled ? 1 : 0,
    snapshot?.teamScreenActive?.team || "",
    hasNeutralWithProto ? 1 : 0,
    hasRed ? 1 : 0,
    hasBlue ? 1 : 0,
    sel,
    figs,
    ters,
    rulers,
    stamps,
  ].join("::");
}

function patchDashboardDynamicState() {
  const dockHost = document.getElementById("dashboard-modular-tools-dock");
  const drawerHost = document.getElementById("dashboard-platform-tools");
  const host = (lastDashboardHostId === "dashboard-modular-tools-dock" ? dockHost : drawerHost) || dockHost || drawerHost;
  if (!host || !host.childElementCount) return;

  // 1. Live camera switch & FPS selector
  const liveOn = liveCamera.isEnabled();
  const liveSwitch = host.querySelector("#platform-live-camera-switch");
  if (liveSwitch) {
    liveSwitch.setAttribute("aria-checked", liveOn ? "true" : "false");
    const dot = liveSwitch.querySelector(".platform-live-dot");
    if (dot) dot.classList.toggle("is-live", Boolean(liveOn && liveCameraState.streaming));
    const st = liveSwitch.querySelector(".platform-live-state");
    if (st) st.textContent = formatLiveCameraStateText(liveOn);
  }
  const fpsSel = host.querySelector("#platform-live-fps-select");
  if (fpsSel && document.activeElement !== fpsSel) {
    const curFps = String(liveCamera.getTargetFps?.() || getPreferredLiveCameraFps());
    if (fpsSel.value !== curFps) fpsSel.value = curFps;
  }

  // 2. Quickbar Undo / Redo / Delete / Clear states
  const undoMgr = window.TT_BEAMER_DASHBOARD_UNDO;
  const undoBtn = host.querySelector("#platform-undo-btn");
  if (undoBtn) {
    undoBtn.disabled = !undoMgr?.canUndo?.();
    undoBtn.title = undoMgr?.peekUndo?.()?.label ? `Undo: ${undoMgr.peekUndo().label} (Ctrl+Z)` : "Undo (Ctrl+Z)";
  }
  const redoBtn = host.querySelector("#platform-redo-btn");
  if (redoBtn) {
    redoBtn.disabled = !undoMgr?.canRedo?.();
    redoBtn.title = undoMgr?.peekRedo?.()?.label ? `Redo: ${undoMgr.peekRedo().label} (Ctrl+Y)` : "Redo (Ctrl+Y)";
  }
  const delBtn = host.querySelector("#platform-delete-selected-btn");
  if (delBtn) {
    delBtn.disabled = !selectedObject;
    delBtn.classList.toggle("is-danger", Boolean(selectedObject));
  }
  const clearBtn = host.querySelector("#platform-clear-all-btn");
  if (clearBtn) {
    const hasTransient = hasActiveTransientTools();
    clearBtn.disabled = !hasTransient;
    clearBtn.classList.toggle("is-danger", hasTransient);
  }

  // 3. Selected figure live facing readout (smooth without rebuilding card!)
  const selFig = getSelectedFigure();
  if (selFig) {
    const rotLbl = host.querySelector("#platform-fig-facing-label");
    if (rotLbl) rotLbl.textContent = formatFacingReadout(selFig);
    const rotSlider = host.querySelector("#platform-fig-facing-slider");
    if (rotSlider && document.activeElement !== rotSlider) {
      rotSlider.value = String(Math.round(selFig.facingDeg ?? 0));
    }
  }

  // 4. Scoreboard live counters
  const state = snapshot?.boardState ?? {};
  const roundLbl = host.querySelector("#platform-hud-round-label");
  if (roundLbl) roundLbl.textContent = `Round ${state.round ?? 1}`;
  const vpA = host.querySelector("#platform-hud-vpa");
  if (vpA) vpA.textContent = `Blue: ${state.vpA ?? 0} +1`;
  const vpB = host.querySelector("#platform-hud-vpb");
  if (vpB) vpB.textContent = `Red: ${state.vpB ?? 0} +1`;

  // 5. Status hints
  const scanEl = host.querySelector("#platform-scan-status");
  if (scanEl) {
    scanEl.textContent = scanStatusMessage;
    scanEl.hidden = !scanStatusMessage;
  }
  const statusEl = host.querySelector("#platform-tools-status");
  if (statusEl && statusMessage) {
    statusEl.textContent = statusMessage;
  }
}

function renderDashboardPanel({ force = false } = {}) {
  const dockHost = document.getElementById("dashboard-modular-tools-dock");
  const drawerHost = document.getElementById("dashboard-platform-tools");
  const dockMode = shouldDockModularTools();
  const host = dockMode && dockHost ? dockHost : drawerHost;
  if (!host) return;
  if (!hasDashboardTools()) {
    if (dockHost) dockHost.replaceChildren();
    if (drawerHost) drawerHost.replaceChildren();
    lastDashboardRenderKey = "";
    lastDashboardHostId = "";
    return;
  }

  const nextKey = computeDashboardRenderKey(dockMode);
  if (!force && host.id === lastDashboardHostId && nextKey === lastDashboardRenderKey && host.childElementCount > 0) {
    patchDashboardDynamicState();
    return;
  }
  lastDashboardRenderKey = nextKey;
  lastDashboardHostId = host.id;

  if (dockHost && dockHost !== host) dockHost.replaceChildren();
  if (drawerHost && drawerHost !== host) drawerHost.replaceChildren();
  host.replaceChildren();

  const f = activeFeatures();
  const cfg = snapshot?.config;
  const state = snapshot?.boardState ?? {};
  const size = cfg?.physicalSize;
  const undoMgr = window.TT_BEAMER_DASHBOARD_UNDO;
  const selFig = getSelectedFigure();

  // 1a. Header (when docked as primary panel) + Live Camera toggle & FPS selector
  if (dockMode) {
    const header = document.createElement("div");
    header.className = "dashboard-panel-heading platform-dock-header";
    const h2 = document.createElement("h2");
    h2.textContent = "Tabletop tools";
    header.append(h2);
    if (size) {
      const badge = document.createElement("span");
      badge.className = "platform-scale-chip";
      badge.textContent = `${size.width} × ${size.height} ${size.unit}`;
      header.append(badge);
    }
    host.append(header);
  }

  // Live rectified camera background switch + configurable FPS selector!
  if (f.physicalScale || f.measuringTools || cfg?.surface?.backgroundMode === "camera-snapshot") {
    const liveOn = liveCamera.isEnabled();
    const liveRow = document.createElement("div");
    liveRow.className = "platform-live-row";

    const liveSwitch = document.createElement("button");
    liveSwitch.id = "platform-live-camera-switch";
    liveSwitch.type = "button";
    liveSwitch.className = "dashboard-switch platform-live-switch";
    liveSwitch.setAttribute("role", "switch");
    liveSwitch.setAttribute("aria-checked", liveOn ? "true" : "false");
    const lbl = document.createElement("span");
    lbl.className = "dashboard-switch-label";
    const dot = document.createElement("span");
    dot.className = `platform-live-dot${liveOn && liveCameraState.streaming ? " is-live" : ""}`;
    dot.setAttribute("aria-hidden", "true");
    const txt = document.createElement("span");
    txt.textContent = "Live camera";
    const stateSpan = document.createElement("span");
    stateSpan.className = "platform-live-state";
    stateSpan.textContent = formatLiveCameraStateText(liveOn);
    lbl.append(dot, txt, stateSpan);
    const track = document.createElement("span");
    track.className = "dashboard-switch-track";
    track.setAttribute("aria-hidden", "true");
    liveSwitch.append(lbl, track);
    liveSwitch.addEventListener("click", () => void setDashboardLiveCameraMode(!liveCamera.isEnabled()));

    const fpsSel = document.createElement("select");
    fpsSel.id = "platform-live-fps-select";
    fpsSel.className = "platform-fps-select";
    fpsSel.setAttribute("aria-label", "Live camera FPS");
    fpsSel.title = "Target framerate for live tabletop camera";
    const curFps = liveCamera.getTargetFps?.() || getPreferredLiveCameraFps();
    const fpsChoices = LIVE_FPS_OPTIONS.includes(curFps) ? LIVE_FPS_OPTIONS : [...LIVE_FPS_OPTIONS, curFps].sort((a, b) => a - b);
    for (const val of fpsChoices) {
      fpsSel.add(new Option(`${val} fps`, String(val), val === curFps, val === curFps));
    }
    fpsSel.addEventListener("change", () => void setDashboardLiveCameraFps(Number(fpsSel.value)));

    liveRow.append(liveSwitch, fpsSel);
    host.append(liveRow);
  }

  // 1b. Quick Undo / Redo / Delete / Clear bar (always 1-click accessible!)
  const quickBar = document.createElement("div");
  quickBar.className = "platform-quickbar";

  const undoBtn = document.createElement("button");
  undoBtn.id = "platform-undo-btn";
  undoBtn.type = "button";
  undoBtn.className = "rd-btn rd-btn-ghost platform-quick-btn";
  undoBtn.textContent = "↩ Undo";
  undoBtn.title = undoMgr?.peekUndo?.()?.label ? `Undo: ${undoMgr.peekUndo().label} (Ctrl+Z)` : "Undo (Ctrl+Z)";
  undoBtn.disabled = !undoMgr?.canUndo?.();
  undoBtn.addEventListener("click", () => void undoMgr?.undo?.());

  const redoBtn = document.createElement("button");
  redoBtn.id = "platform-redo-btn";
  redoBtn.type = "button";
  redoBtn.className = "rd-btn rd-btn-ghost platform-quick-btn";
  redoBtn.textContent = "↪ Redo";
  redoBtn.title = undoMgr?.peekRedo?.()?.label ? `Redo: ${undoMgr.peekRedo().label} (Ctrl+Y)` : "Redo (Ctrl+Y)";
  redoBtn.disabled = !undoMgr?.canRedo?.();
  redoBtn.addEventListener("click", () => void undoMgr?.redo?.());

  const delSelBtn = document.createElement("button");
  delSelBtn.id = "platform-delete-selected-btn";
  delSelBtn.type = "button";
  delSelBtn.className = selectedObject ? "rd-btn rd-btn-ghost platform-quick-btn is-danger" : "rd-btn rd-btn-ghost platform-quick-btn";
  delSelBtn.textContent = "Delete";
  delSelBtn.title = "Delete selected item (Del / Entf)";
  delSelBtn.disabled = !selectedObject;
  delSelBtn.addEventListener("click", () => deleteSelectedObject());

  const clearAllBtn = document.createElement("button");
  clearAllBtn.id = "platform-clear-all-btn";
  clearAllBtn.type = "button";
  clearAllBtn.className = hasActiveTransientTools() ? "rd-btn rd-btn-ghost platform-quick-btn is-danger" : "rd-btn rd-btn-ghost platform-quick-btn";
  clearAllBtn.textContent = "Clear all";
  clearAllBtn.title = "Clear all rulers, templates & rings (undoable with Ctrl+Z)";
  clearAllBtn.disabled = !hasActiveTransientTools();
  clearAllBtn.addEventListener("click", () => void clearAllOverlays({ recordUndo: true }));

  quickBar.append(undoBtn, redoBtn, delSelBtn, clearAllBtn);
  host.append(quickBar);

  // 1c. Primary Tool Mode Grid (3x3 Obsidian buttons — radii attach directly to figures!)
  if (f.measuringTools) {
    const toolSection = document.createElement("div");
    toolSection.className = "platform-subblock";
    const toolHeading = document.createElement("span");
    toolHeading.className = "platform-field-label";
    toolHeading.textContent = "Active tool";

    const toolGrid = document.createElement("div");
    toolGrid.id = "platform-primary-tool-grid";
    toolGrid.className = "platform-tool-grid";

    for (const card of PRIMARY_TOOL_CARDS) {
      const isStampCard = Boolean(card.templateId);
      const isFigureRingCard = Boolean(card.figureRing);
      const isActive = isStampCard
        ? (activeTool === "stamp" && selectedStampTemplateId === card.templateId)
        : isFigureRingCard
          ? (activeTool === card.id || Boolean(selFig && selFig[card.figureRing]))
          : activeTool === card.id;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = isActive ? "platform-tool-btn is-active" : "platform-tool-btn";
      btn.dataset.toolId = card.id;
      btn.setAttribute("aria-pressed", isActive ? "true" : "false");
      const titleSpan = document.createElement("span");
      titleSpan.className = "platform-tool-btn-title";
      titleSpan.textContent = (liveTrackTimer && card.trackLabel) ? card.trackLabel : card.label;
      const hintSpan = document.createElement("span");
      hintSpan.className = "platform-tool-btn-hint";
      hintSpan.textContent = (liveTrackTimer && card.trackHint)
        ? card.trackHint
        : (isFigureRingCard && selFig ? selFig.name : card.hint);
      btn.append(titleSpan, hintSpan);
      btn.addEventListener("click", () => {
        pendingTargetAction = null;
        clearPendingMeasure();
        clearPendingFrontPreview();
        if (isFigureRingCard) {
          const curFig = getSelectedFigure();
          if (curFig) {
            activeTool = "none";
            void toggleFigureRing(curFig, card.figureRing, card.label);
          } else if (!(snapshot?.figureObjects?.length)) {
            activeTool = "none";
            setStatus(`No figures on the board yet — scan figures or use + Add figure to show ${card.label}.`);
          } else {
            activeTool = activeTool === card.id ? "none" : card.id;
            setStatus(activeTool === card.id ? `Tap a figure on the board to toggle ${card.label}.` : "");
          }
          renderDashboardPanel();
          return;
        }
        if (isStampCard) {
          if (activeTool === "stamp" && selectedStampTemplateId === card.templateId) {
            activeTool = "none";
            setStatus("");
          } else {
            activeTool = "stamp";
            selectedStampTemplateId = card.templateId;
            setStatus(`Tap on the board to place ${card.label}.`);
          }
        } else {
          activeTool = (card.id !== "none" && activeTool === card.id) ? "none" : card.id;
          const curFig = getSelectedFigure();
          setStatus(
            activeTool === "none" ? ""
              : activeTool === "ruler" ? "Click 2 figures/points (or drag) to measure live distance."
                : activeTool === "los" ? "Click 2 figures (or drag) to check terrain line of sight."
                  : activeTool === "set-front"
                    ? (curFig
                      ? `Click in front of ${curFig.name} on the board to set its front.`
                      : "Tap a figure first, then click in the direction it faces.")
                    : "",
          );
        }
        renderDashboardPanel();
      });
      toolGrid.append(btn);
    }
    toolSection.append(toolHeading, toolGrid);

    // Optional color dots + extra templates picker when Measure / LoS / Templates / +Figure is active
    if (activeTool === "ruler" || activeTool === "los" || activeTool === "stamp" || activeTool === "place-figure") {
      const colorRow = document.createElement("div");
      colorRow.className = "platform-color-row";
      const lbl = document.createElement("span");
      lbl.className = "platform-field-hint";
      lbl.textContent = "Color:";
      colorRow.append(lbl);
      for (const sw of COLOR_SWATCHES) {
        const dot = document.createElement("button");
        dot.type = "button";
        dot.className = "platform-color-swatch";
        if (selectedColor === sw.hex) dot.classList.add("is-active");
        dot.style.backgroundColor = sw.hex;
        dot.title = sw.label;
        dot.setAttribute("aria-label", sw.label);
        dot.addEventListener("click", () => {
          selectedColor = sw.hex;
          renderDashboardPanel();
        });
        colorRow.append(dot);
      }
      toolSection.append(colorRow);
    }

    if (activeTool === "stamp") {
      const tplRow = document.createElement("div");
      tplRow.className = "platform-row";
      const tplSelect = document.createElement("select");
      tplSelect.setAttribute("aria-label", "All templates");
      for (const tpl of DEFAULT_STAMP_TEMPLATES) {
        tplSelect.add(new Option(tpl.label, tpl.id, tpl.id === selectedStampTemplateId, tpl.id === selectedStampTemplateId));
      }
      tplSelect.addEventListener("change", () => {
        selectedStampTemplateId = tplSelect.value;
        renderDashboardPanel();
      });
      tplRow.append(tplSelect);
      toolSection.append(tplRow);
    }

    host.append(toolSection);

    // 1d. Camera Detection & Live Figure Tracking Card (+ manual Add Figure / Building)
    const scanSection = document.createElement("div");
    scanSection.className = "platform-subblock platform-scan-card";

    const figCount = snapshot?.figureObjects?.length ?? 0;
    const terCount = snapshot?.terrainObjects?.length ?? 0;
    void probeBaseModelStatusOnce();
    const scanTitle = document.createElement("span");
    scanTitle.className = "platform-field-label";
    const aiTag = baseModelStatus.available ? " · Base-AI ONNX" : "";
    scanTitle.textContent = `Camera scan & tracking (${figCount} fig · ${terCount} bldg)${aiTag}`;

    const scanGrid = document.createElement("div");
    scanGrid.className = "platform-scan-grid";

    const scanTerrainBtn = document.createElement("button");
    scanTerrainBtn.id = "platform-scan-terrain";
    scanTerrainBtn.type = "button";
    scanTerrainBtn.className = "rd-btn rd-btn-ghost";
    scanTerrainBtn.textContent = scanBusy ? "Scanning…" : "Scan terrain";
    scanTerrainBtn.disabled = scanBusy;
    scanTerrainBtn.title = "Projects a brief 3D test pattern to detect buildings & shadows";
    scanTerrainBtn.addEventListener("click", () => void runCameraTerrainScan());

    const scanFigsBtn = document.createElement("button");
    scanFigsBtn.id = "platform-scan-figures";
    scanFigsBtn.type = "button";
    scanFigsBtn.className = "rd-btn rd-btn-ghost";
    scanFigsBtn.textContent = scanBusy ? "Scanning…" : "Scan figures";
    scanFigsBtn.disabled = scanBusy;
    scanFigsBtn.title = "Projects a brief 3D test pattern to detect all miniatures on the table";
    scanFigsBtn.addEventListener("click", () => void runCameraFigureScan({ silent: false, useActivePattern: true }));

    const liveTrackBtn = document.createElement("button");
    liveTrackBtn.id = "platform-live-track";
    liveTrackBtn.type = "button";
    liveTrackBtn.className = liveTrackTimer ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
    liveTrackBtn.textContent = liveTrackTimer ? "Live track: On" : "Live track: Off";
    liveTrackBtn.title = "Continuously track miniatures as you move them across the table";
    liveTrackBtn.addEventListener("click", toggleLiveTracking);

    scanGrid.append(scanTerrainBtn, scanFigsBtn, liveTrackBtn);

    const hasNeutralWithProto = (snapshot?.figureObjects ?? []).some(fg => fg.team === "neutral" && fg.appearance) &&
      (snapshot?.figureObjects ?? []).some(fg => fg.team !== "neutral" && fg.appearance);
    if (hasNeutralWithProto) {
      const autoTagBtn = document.createElement("button");
      autoTagBtn.id = "platform-auto-tag-teams";
      autoTagBtn.type = "button";
      autoTagBtn.className = "rd-btn rd-btn-ghost";
      autoTagBtn.textContent = "Auto-tag teams";
      autoTagBtn.title = "Assign matching team colors to untagged figures using learned army colors";
      autoTagBtn.addEventListener("click", async () => {
        const res = await apiJson("/api/platform/objects/figures/auto-tag", {
          method: "POST",
          body: { boardId: activeBoardId },
        });
        if (res.snapshot) applySnapshot(res.snapshot);
        setScanStatus(res.taggedCount > 0 ? `Auto-tagged ${res.taggedCount} matching figure(s).` : "Tag 1+ Blue and Red figures first so army colors are learned.");
      });
      scanGrid.append(autoTagBtn);
    }

    const manualPlaceRow = document.createElement("div");
    manualPlaceRow.className = "platform-pill-group";

    const addFigBtn = document.createElement("button");
    addFigBtn.id = "platform-place-figure-btn";
    addFigBtn.type = "button";
    addFigBtn.dataset.toolId = "place-figure";
    addFigBtn.className = activeTool === "place-figure" ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
    addFigBtn.textContent = "+ Add figure";
    addFigBtn.addEventListener("click", () => {
      pendingTargetAction = null;
      clearPendingMeasure();
      clearPendingFrontPreview();
      activeTool = activeTool === "place-figure" ? "none" : "place-figure";
      setStatus(activeTool === "place-figure" ? "Tap on the board to place a figure." : "");
      renderDashboardPanel();
    });

    const addTerBtn = document.createElement("button");
    addTerBtn.id = "platform-place-terrain-btn";
    addTerBtn.type = "button";
    addTerBtn.dataset.toolId = "place-terrain";
    addTerBtn.className = activeTool === "place-terrain" ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
    addTerBtn.textContent = "+ Add building";
    addTerBtn.addEventListener("click", () => {
      pendingTargetAction = null;
      clearPendingMeasure();
      clearPendingFrontPreview();
      activeTool = activeTool === "place-terrain" ? "none" : "place-terrain";
      setStatus(activeTool === "place-terrain" ? "Tap on the board to place a building footprint." : "");
      renderDashboardPanel();
    });
    manualPlaceRow.append(addFigBtn, addTerBtn);

    const scanStatusEl = document.createElement("p");
    scanStatusEl.id = "platform-scan-status";
    scanStatusEl.className = "platform-scan-status";
    scanStatusEl.textContent = scanStatusMessage;
    scanStatusEl.hidden = !scanStatusMessage;

    scanSection.append(scanTitle, scanGrid, manualPlaceRow, scanStatusEl);

    // Quick 1-click 9" Deep-Strike Screening by team whenever team figures exist
    const hasRed = (snapshot?.figureObjects ?? []).some(fg => fg.team === "red");
    const hasBlue = (snapshot?.figureObjects ?? []).some(fg => fg.team === "blue");
    if (hasRed || hasBlue) {
      const screenRow = document.createElement("div");
      screenRow.className = hasRed && hasBlue ? "platform-pill-group" : "platform-action-row";
      for (const team of [...(hasRed ? ["red"] : []), ...(hasBlue ? ["blue"] : [])]) {
        const isScreenOn = snapshot?.teamScreenActive?.team === team;
        const screenBtn = document.createElement("button");
        screenBtn.id = `platform-team-screen-${team}`;
        screenBtn.type = "button";
        screenBtn.className = isScreenOn ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
        screenBtn.textContent = `9" Screen (${team === "red" ? "Red" : "Blue"})`;
        screenBtn.addEventListener("click", async () => {
          await apiJson("/api/platform/objects/screen", {
            method: "POST",
            body: isScreenOn ? { boardId: activeBoardId, clear: true } : { boardId: activeBoardId, team, radius: 9, unit: "in" },
          });
        });
        screenRow.append(screenBtn);
      }
      scanSection.append(screenRow);
    }

    host.append(scanSection);

    // 1e. Active Board Items (Figures, Buildings, Rulers & Templates) with 1-Click Select & Inline Delete (×)
    const rulers = snapshot?.rulers ?? [];
    const stamps = snapshot?.stamps ?? [];
    const totalItems = figCount + terCount + rulers.length + stamps.length;
    if (totalItems > 0) {
      const itemsSection = document.createElement("div");
      itemsSection.className = "platform-subblock";
      const itemsTitle = document.createElement("span");
      itemsTitle.className = "platform-field-label";
      itemsTitle.textContent = `On the board (${totalItems}) — click to select, Del to remove`;

      const chipWrap = document.createElement("div");
      chipWrap.className = "platform-object-chips";

      const makeItemChip = ({ kind, id, label, color, isSquare = false, onSelect }) => {
        const wrap = document.createElement("span");
        wrap.className = "platform-item-chip";
        if (selectedObject?.kind === kind && selectedObject?.id === id) wrap.classList.add("is-active");
        const mainBtn = document.createElement("button");
        mainBtn.type = "button";
        mainBtn.className = "platform-item-chip-main";
        const dot = document.createElement("span");
        dot.className = isSquare ? "platform-chip-dot is-square" : "platform-chip-dot";
        dot.style.backgroundColor = color;
        mainBtn.append(dot, document.createTextNode(label));
        mainBtn.addEventListener("click", onSelect);

        const delX = document.createElement("button");
        delX.type = "button";
        delX.className = "platform-item-chip-del";
        delX.textContent = "×";
        delX.title = `Delete ${label}`;
        delX.setAttribute("aria-label", `Delete ${label}`);
        delX.addEventListener("click", (ev) => {
          ev.stopPropagation();
          void deleteObjectByRef({ kind, id }, { recordUndo: true });
        });
        wrap.append(mainBtn, delX);
        return wrap;
      };

      for (const fig of snapshot.figureObjects ?? []) {
        chipWrap.append(makeItemChip({
          kind: "figure",
          id: fig.id,
          label: fig.name,
          color: fig.color || TEAM_COLORS[fig.team] || "#38bdf8",
          onSelect: () => {
            if (pendingTargetAction && selectedObject?.kind === "figure" && selectedObject.id !== fig.id) {
              void executeFigureTargetAction(selectedObject.id, fig.id);
            } else {
              selectObject({ kind: "figure", id: fig.id });
            }
          },
        }));
      }
      for (const ter of snapshot.terrainObjects ?? []) {
        chipWrap.append(makeItemChip({
          kind: "terrain",
          id: ter.id,
          label: ter.name,
          color: ter.color || "#f59e0b",
          isSquare: true,
          onSelect: () => selectObject({ kind: "terrain", id: ter.id }),
        }));
      }
      for (const r of rulers) {
        const d = measureBoardDistance(r.start, r.end, size, r.unit);
        const tag = `${r.label ? `${r.label} · ` : (r.checkLoS ? "LoS " : "")}${formatDistance(d.distance, d.unit, 1)}`;
        chipWrap.append(makeItemChip({
          kind: "ruler",
          id: r.id,
          label: tag,
          color: r.color || "#38bdf8",
          onSelect: () => selectObject({ kind: "ruler", id: r.id }),
        }));
      }
      for (const st of stamps) {
        chipWrap.append(makeItemChip({
          kind: "stamp",
          id: st.id,
          label: st.label || st.kind,
          color: st.color || "#f59e0b",
          onSelect: () => selectObject({ kind: "stamp", id: st.id }),
        }));
      }
      itemsSection.append(itemsTitle, chipWrap);

      // Selected Figure Tactical Card
      if (selFig) {
        const card = document.createElement("div");
        card.id = "platform-selected-figure-card";
        card.className = "platform-inspector-card";

        const head = document.createElement("div");
        head.className = "platform-inspector-header";
        const nameIn = document.createElement("input");
        nameIn.type = "text";
        nameIn.value = selFig.name;
        nameIn.setAttribute("aria-label", "Figure name");
        nameIn.addEventListener("change", () => apiJson("/api/platform/objects/figures", {
          method: "PATCH",
          body: { boardId: activeBoardId, figure: { id: selFig.id, name: nameIn.value.trim() || selFig.name } },
        }));
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "rd-btn rd-btn-ghost platform-icon-btn";
        delBtn.textContent = "×";
        delBtn.title = "Remove figure (Del)";
        delBtn.addEventListener("click", () => void deleteObjectByRef({ kind: "figure", id: selFig.id }, { recordUndo: true }));
        head.append(nameIn, delBtn);

        const teamRow = document.createElement("div");
        teamRow.className = "platform-color-row";
        const tLbl = document.createElement("span");
        tLbl.className = "platform-field-hint";
        tLbl.textContent = "Team:";
        teamRow.append(tLbl);
        for (const sw of [
          { id: "blue", label: "Blue", hex: TEAM_COLORS.blue },
          { id: "red", label: "Red", hex: TEAM_COLORS.red },
          { id: "amber", label: "Amber", hex: TEAM_COLORS.amber },
          { id: "green", label: "Green", hex: TEAM_COLORS.green },
        ]) {
          const dot = document.createElement("button");
          dot.type = "button";
          dot.className = "platform-color-swatch";
          if (selFig.team === sw.id) dot.classList.add("is-active");
          dot.style.backgroundColor = sw.hex;
          dot.title = `Assign team ${sw.label}`;
          dot.addEventListener("click", () => apiJson("/api/platform/objects/figures", {
            method: "PATCH",
            body: { boardId: activeBoardId, figure: { id: selFig.id, team: sw.id, color: sw.hex } },
          }));
          teamRow.append(dot);
        }

        // Front ("Vorne") Calibration & Locking Controls
        const rotWrap = document.createElement("div");
        rotWrap.className = "platform-field";
        const rotLbl = document.createElement("span");
        rotLbl.id = "platform-fig-facing-label";
        rotLbl.className = "platform-field-hint";
        rotLbl.textContent = formatFacingReadout(selFig);

        const frontRow = document.createElement("div");
        frontRow.className = "platform-front-row";

        const setFrontBtn = document.createElement("button");
        setFrontBtn.id = "platform-fig-set-front";
        setFrontBtn.type = "button";
        setFrontBtn.className = activeTool === "set-front" ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
        setFrontBtn.textContent = activeTool === "set-front" ? "Click front…" : "Set front →";
        setFrontBtn.title = "Click in front of this figure (or drag its green handle) — auto-tracking will respect it";
        setFrontBtn.addEventListener("click", () => {
          pendingTargetAction = null;
          clearPendingMeasure();
          clearPendingFrontPreview();
          activeTool = activeTool === "set-front" ? "none" : "set-front";
          setStatus(activeTool === "set-front" ? `Click on the board in front of ${selFig.name} to set its front.` : "");
          renderDashboardPanel();
        });

        const rotLeftBtn = document.createElement("button");
        rotLeftBtn.type = "button";
        rotLeftBtn.className = "rd-btn rd-btn-ghost";
        rotLeftBtn.textContent = "↺ -45°";
        rotLeftBtn.title = "Rotate front 45° counter-clockwise & lock";
        rotLeftBtn.addEventListener("click", () => void commitFigureFront(selFig, (selFig.facingDeg ?? 0) - 45, { lock: true }));

        const rotRightBtn = document.createElement("button");
        rotRightBtn.type = "button";
        rotRightBtn.className = "rd-btn rd-btn-ghost";
        rotRightBtn.textContent = "↻ +45°";
        rotRightBtn.title = "Rotate front 45° clockwise & lock";
        rotRightBtn.addEventListener("click", () => void commitFigureFront(selFig, (selFig.facingDeg ?? 0) + 45, { lock: true }));

        frontRow.append(setFrontBtn, rotLeftBtn, rotRightBtn);
        if (selFig.facingLockedByUser) {
          const unlockBtn = document.createElement("button");
          unlockBtn.id = "platform-fig-unlock-front";
          unlockBtn.type = "button";
          unlockBtn.className = "rd-btn rd-btn-ghost";
          unlockBtn.textContent = "Auto";
          unlockBtn.title = "Unlock manual front so auto-tracking decides facing";
          unlockBtn.addEventListener("click", () => void commitFigureFront(selFig, selFig.facingDeg ?? 0, { lock: false }));
          frontRow.append(unlockBtn);
        }

        const rotSlider = document.createElement("input");
        rotSlider.id = "platform-fig-facing-slider";
        rotSlider.type = "range";
        rotSlider.min = "0";
        rotSlider.max = "359";
        rotSlider.value = String(Math.round(selFig.facingDeg ?? 0));
        rotSlider.addEventListener("input", () => {
          const deg = Number(rotSlider.value);
          rotLbl.textContent = `Front: ${deg}° (locked front)`;
          selFig.facingDeg = deg;
          window.TT_BEAMER_PLATFORM_OVERLAY?.setPendingFrontPreview?.({ figureId: selFig.id, facingDeg: deg });
        });
        rotSlider.addEventListener("change", () => {
          clearPendingFrontPreview();
          void commitFigureFront(selFig, Number(rotSlider.value), { lock: true });
        });
        rotWrap.append(rotLbl, frontRow, rotSlider);

        // Quick standard tabletop base size selector (locks plastic base diameter during tracking!)
        const baseWrap = document.createElement("div");
        baseWrap.className = "platform-subblock";
        const curDiamMm = Math.round(toUnit(selFig.baseRadius ?? 0.63, selFig.baseUnit ?? "in", "mm") * 2);
        const baseLbl = document.createElement("span");
        baseLbl.className = "platform-field-label";
        baseLbl.textContent = `Base size: ${curDiamMm} mm${selFig.baseRadiusLocked ? " (locked)" : " (auto)"}`;
        const baseRow = document.createElement("div");
        baseRow.className = "platform-pill-group";
        for (const stdMm of [25, 32, 40, 50, 60, 80]) {
          const bBtn = document.createElement("button");
          bBtn.type = "button";
          bBtn.className = (selFig.baseRadiusLocked && Math.abs(curDiamMm - stdMm) <= 2) ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
          bBtn.textContent = `${stdMm}mm`;
          bBtn.title = `Lock ${selFig.name} base diameter to ${stdMm} mm`;
          bBtn.addEventListener("click", async () => {
            const unit = snapshot?.config?.physicalSize?.unit ?? selFig.baseUnit ?? "in";
            const rad = toUnit(stdMm * 0.5, "mm", unit);
            const res = await apiJson("/api/platform/objects/figures", {
              method: "PATCH",
              body: { boardId: activeBoardId, figure: { id: selFig.id, baseRadius: Number(rad.toFixed(3)), baseUnit: unit, baseRadiusLocked: true } },
            });
            if (res.snapshot) applySnapshot(res.snapshot);
          });
          baseRow.append(bBtn);
        }
        if (selFig.baseRadiusLocked) {
          const autoBtn = document.createElement("button");
          autoBtn.type = "button";
          autoBtn.className = "rd-btn rd-btn-ghost";
          autoBtn.textContent = "Auto";
          autoBtn.title = "Unlock base size so scanner can re-measure";
          autoBtn.addEventListener("click", async () => {
            const res = await apiJson("/api/platform/objects/figures", {
              method: "PATCH",
              body: { boardId: activeBoardId, figure: { id: selFig.id, baseRadiusLocked: false } },
            });
            if (res.snapshot) applySnapshot(res.snapshot);
          });
          baseRow.append(autoBtn);
        }
        baseWrap.append(baseLbl, baseRow);
        rotWrap.append(baseWrap);

        const actGrid = document.createElement("div");
        actGrid.className = "platform-pill-group";

        const losBtn = document.createElement("button");
        losBtn.id = "platform-fig-check-los";
        losBtn.type = "button";
        losBtn.className = pendingTargetAction === "los" ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
        losBtn.textContent = pendingTargetAction === "los" ? "Tap 2nd figure…" : "Check LoS →";
        losBtn.addEventListener("click", () => {
          pendingTargetAction = pendingTargetAction === "los" ? null : "los";
          activeTool = "none";
          setStatus(pendingTargetAction === "los" ? `Tap a 2nd figure on the board to check Line of Sight from ${selFig.name}.` : "");
          renderDashboardPanel();
        });

        const fireBtn = document.createElement("button");
        fireBtn.id = "platform-fig-fire-shot";
        fireBtn.type = "button";
        fireBtn.className = pendingTargetAction === "fire" ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
        fireBtn.textContent = pendingTargetAction === "fire" ? "Tap target…" : "Fire shot →";
        fireBtn.addEventListener("click", () => {
          pendingTargetAction = pendingTargetAction === "fire" ? null : "fire";
          activeTool = "none";
          setStatus(pendingTargetAction === "fire" ? `Tap a target figure to fire from ${selFig.name}.` : "");
          renderDashboardPanel();
        });

        const moveBtn = document.createElement("button");
        moveBtn.id = "platform-fig-ring-move";
        moveBtn.type = "button";
        moveBtn.className = selFig.showMoveRing ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
        moveBtn.textContent = `Move (${selFig.moveRange}")`;
        moveBtn.addEventListener("click", () => void toggleFigureRing(selFig, "showMoveRing", `${selFig.moveRange}" Move`));

        const screenBtn = document.createElement("button");
        screenBtn.id = "platform-fig-ring-screen";
        screenBtn.type = "button";
        screenBtn.className = selFig.showScreenRing ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
        screenBtn.textContent = `Screen (${selFig.screenRange ?? 9}")`;
        screenBtn.addEventListener("click", () => void toggleFigureRing(selFig, "showScreenRing", `${selFig.screenRange ?? 9}" Screen`));

        const rangeBtn = document.createElement("button");
        rangeBtn.id = "platform-fig-ring-weapon";
        rangeBtn.type = "button";
        rangeBtn.className = selFig.showWeaponRing ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
        rangeBtn.textContent = `Range (${selFig.weaponRange}")`;
        rangeBtn.addEventListener("click", () => void toggleFigureRing(selFig, "showWeaponRing", `${selFig.weaponRange}" Range`));

        const flamerBtn = document.createElement("button");
        flamerBtn.id = "platform-fig-ring-cone";
        flamerBtn.type = "button";
        flamerBtn.className = selFig.showFacingArc ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
        flamerBtn.textContent = `Cone (${selFig.facingArcRange ?? 8}")`;
        flamerBtn.addEventListener("click", () => void toggleFigureRing(selFig, "showFacingArc", `${selFig.facingArcRange ?? 8}" Cone`));

        const boomBtn = document.createElement("button");
        boomBtn.type = "button";
        boomBtn.className = "rd-btn rd-btn-ghost";
        boomBtn.textContent = "Explosion";
        boomBtn.addEventListener("click", () => apiJson("/api/platform/objects/fx", {
          method: "POST",
          body: { boardId: activeBoardId, kind: "explosion", fromFigureId: selFig.id, range: 3.5 },
        }));

        const clearRingsBtn = document.createElement("button");
        clearRingsBtn.type = "button";
        clearRingsBtn.className = "rd-btn rd-btn-ghost";
        clearRingsBtn.textContent = "Clear rings";
        const figHasRings = Boolean(selFig.showMoveRing || selFig.showScreenRing || selFig.showWeaponRing || selFig.showAuraRing || selFig.showFacingArc);
        clearRingsBtn.disabled = !figHasRings;
        clearRingsBtn.addEventListener("click", () => apiJson("/api/platform/objects/figures", {
          method: "PATCH",
          body: {
            boardId: activeBoardId,
            figure: { id: selFig.id, showMoveRing: false, showScreenRing: false, showWeaponRing: false, showAuraRing: false, showFacingArc: false },
          },
        }));

        actGrid.append(losBtn, fireBtn, moveBtn, screenBtn, rangeBtn, flamerBtn, boomBtn, clearRingsBtn);
        card.append(head, teamRow, rotWrap, actGrid);
        itemsSection.append(card);
      }

      // Selected Building / Terrain Inspector Card
      const selTer = getSelectedTerrain();
      if (selTer) {
        const card = document.createElement("div");
        card.id = "platform-selected-terrain-card";
        card.className = "platform-inspector-card";

        const head = document.createElement("div");
        head.className = "platform-inspector-header";
        const nameIn = document.createElement("input");
        nameIn.type = "text";
        nameIn.value = selTer.name;
        nameIn.setAttribute("aria-label", "Building name");
        nameIn.addEventListener("change", () => apiJson("/api/platform/objects/terrain", {
          method: "PATCH",
          body: { boardId: activeBoardId, terrain: { id: selTer.id, name: nameIn.value.trim() || selTer.name } },
        }));
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "rd-btn rd-btn-ghost platform-icon-btn";
        delBtn.textContent = "×";
        delBtn.title = "Remove building (Del)";
        delBtn.addEventListener("click", () => void deleteObjectByRef({ kind: "terrain", id: selTer.id }, { recordUndo: true }));
        head.append(nameIn, delBtn);

        const kindGrid = document.createElement("div");
        kindGrid.className = "platform-kind-grid";
        for (const [k, lbl, blocks, cover] of [
          ["blocking", "Blocking", true, true],
          ["cover", "Cover", false, true],
          ["difficult", "Difficult", false, false],
        ]) {
          const b = document.createElement("button");
          b.type = "button";
          b.className = selTer.kind === k ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
          b.textContent = lbl;
          b.addEventListener("click", () => apiJson("/api/platform/objects/terrain", {
            method: "PATCH",
            body: { boardId: activeBoardId, terrain: { id: selTer.id, kind: k, blocksLoS: blocks, grantsCover: cover } },
          }));
          kindGrid.append(b);
        }

        const hIn = document.createElement("input");
        Object.assign(hIn, { type: "number", value: selTer.height ?? 4.5, min: 0, max: 50, step: 0.5 });
        hIn.addEventListener("change", () => apiJson("/api/platform/objects/terrain", {
          method: "PATCH",
          body: { boardId: activeBoardId, terrain: { id: selTer.id, height: hIn.valueAsNumber } },
        }));
        card.append(head, kindGrid, labeledField(`Height (${selTer.unit || "in"})`, hIn));
        itemsSection.append(card);
      }

      host.append(itemsSection);
    }
  }

  // 1f. Layer Preset Switch (only if Layers enabled and presets exist)
  if (f.layers && cfg?.layerPresets?.length) {
    const layerSection = document.createElement("div");
    layerSection.className = "platform-subblock";
    const title = document.createElement("span");
    title.className = "platform-field-label";
    title.textContent = "Visible layers";
    const pills = document.createElement("div");
    pills.className = "platform-pill-group";
    for (const preset of cfg.layerPresets) {
      const btn = document.createElement("button");
      btn.type = "button";
      const isActive = preset.id === (snapshot?.activeLayerPresetId ?? cfg?.activeLayerPresetId);
      btn.className = isActive ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
      btn.textContent = preset.name;
      btn.addEventListener("click", async () => {
        await apiJson("/api/platform/layers", {
          method: "POST",
          body: { boardId: activeBoardId, activeLayerPresetId: preset.id },
        });
      });
      pills.append(btn);
    }
    layerSection.append(title, pills);
    host.append(layerSection);
  }

  // 1g. Compact Scoreboard Controls (ONLY when side scoreboard is enabled on this board!)
  if (f.tableHud && cfg?.hud?.enabled) {
    const hudSection = document.createElement("div");
    hudSection.className = "platform-subblock";
    const title = document.createElement("span");
    title.className = "platform-field-label";
    title.textContent = "Side scoreboard";

    const roundMinus = document.createElement("button");
    roundMinus.type = "button";
    roundMinus.className = "rd-btn rd-btn-ghost";
    roundMinus.textContent = "−";
    roundMinus.title = "Previous round";
    roundMinus.addEventListener("click", () => apiJson("/api/platform/state", {
      method: "PATCH",
      body: { boardId: activeBoardId, patch: { round: { $delta: -1, min: 1, max: 99 } } },
    }));

    const roundLabel = document.createElement("span");
    roundLabel.id = "platform-hud-round-label";
    roundLabel.className = "platform-score-badge";
    roundLabel.textContent = `Round ${state.round ?? 1}`;

    const roundPlus = document.createElement("button");
    roundPlus.type = "button";
    roundPlus.className = "rd-btn rd-btn-ghost";
    roundPlus.textContent = "+";
    roundPlus.title = "Next round";
    roundPlus.addEventListener("click", () => apiJson("/api/platform/state", {
      method: "PATCH",
      body: { boardId: activeBoardId, patch: { round: { $delta: 1, min: 1, max: 99 } } },
    }));

    const vpA = document.createElement("button");
    vpA.id = "platform-hud-vpa";
    vpA.type = "button";
    vpA.className = "rd-btn rd-btn-ghost";
    vpA.textContent = `Blue: ${state.vpA ?? 0} +1`;
    vpA.addEventListener("click", () => apiJson("/api/platform/state", {
      method: "PATCH",
      body: { boardId: activeBoardId, patch: { vpA: { $delta: 1, min: 0, max: 999 } } },
    }));

    const vpB = document.createElement("button");
    vpB.id = "platform-hud-vpb";
    vpB.type = "button";
    vpB.className = "rd-btn rd-btn-ghost";
    vpB.textContent = `Red: ${state.vpB ?? 0} +1`;
    vpB.addEventListener("click", () => apiJson("/api/platform/state", {
      method: "PATCH",
      body: { boardId: activeBoardId, patch: { vpB: { $delta: 1, min: 0, max: 999 } } },
    }));

    const roundRow = document.createElement("div");
    roundRow.className = "platform-round-row";
    roundRow.append(roundMinus, roundLabel, roundPlus);

    const scoreRow = document.createElement("div");
    scoreRow.className = "platform-score-grid";
    scoreRow.append(vpA, vpB);

    hudSection.append(title, roundRow, scoreRow);
    host.append(hudSection);
  }

  // 1h. Clean 1-line status hint (live distances, undo confirmations, tips)
  const statusEl = document.createElement("p");
  statusEl.id = "platform-tools-status";
  statusEl.className = "settings-hint";
  statusEl.textContent = statusMessage ||
    (size && !dockMode ? `Table scale: ${size.width} × ${size.height} ${size.unit}` : "Shortcuts: Ctrl+Z undo · Del remove selected");
  if (statusEl.textContent) host.append(statusEl);
}

// ---------------------------------------------------------------------------
// 2. New Board Popup Wizard (<dialog id="new-board-wizard-dialog">)
//    Step 1: Choose category preset (pre-selects features; all toggleable!)
//    Step 2: Name, Surface (image or blank mat) & Size
//    Step 3: Customize features & Create live
// ---------------------------------------------------------------------------

function applyWizardCategoryPreset(category) {
  const prevName = wizard.name;
  const prevFile = wizard.imageFile;
  const prevPkg = wizard.packageFile;
  wizard = {
    ...createDefaultWizardState(category),
    step: wizard.step,
    name: prevName,
    imageFile: prevFile,
    packageFile: prevPkg,
  };
}

function setWizardStatus(msg) {
  wizard.error = msg || "";
  const el = document.getElementById("new-board-wizard-status");
  if (el) el.textContent = wizard.error;
}

function openNewBoardWizard() {
  const dialog = document.getElementById("new-board-wizard-dialog");
  if (!dialog) return;
  wizard = createDefaultWizardState("wargame");
  renderNewBoardWizard();
  if (!dialog.open) {
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
  }
}

function closeNewBoardWizard() {
  const dialog = document.getElementById("new-board-wizard-dialog");
  if (!dialog) return;
  if (typeof dialog.close === "function" && dialog.open) dialog.close();
  else dialog.removeAttribute("open");
}

async function submitNewBoardWizard() {
  const isPackage = wizard.category === "package";
  const isBoardgame = wizard.category === "boardgame";
  const isRpg = wizard.category === "rpg";
  if (isPackage && !wizard.packageFile) {
    wizard.step = 2;
    setWizardStatus("Please choose a .zip board package file first.");
    renderNewBoardWizard();
    return;
  }
  if (isBoardgame && !wizard.imageFile) {
    wizard.step = 2;
    setWizardStatus("Please choose a board image (PNG, JPG, or WEBP) first.");
    renderNewBoardWizard();
    return;
  }
  const boardName = wizard.name.trim() ||
    (wizard.imageFile ? wizard.imageFile.name.replace(/\.[^.]+$/, "").trim() : "") ||
    (isRpg ? "RPG Battlemap" : `Battlefield ${wizard.width}x${wizard.height}`);

  wizard.busy = true;
  setWizardStatus(isPackage ? `Uploading ${wizard.packageFile.name}…` : "Creating board…");
  renderNewBoardWizard();

  try {
    let createdBoardId = "";
    if (isPackage) {
      const renameTo = wizard.name.trim();
      const url = renameTo
        ? `/api/boards/bundle-import?renameTo=${encodeURIComponent(renameTo)}`
        : "/api/boards/bundle-import";
      const resp = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/zip" },
        body: wizard.packageFile,
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data?.error || `Package import failed (${resp.status})`);
      createdBoardId = data.boardId ?? "";
    } else if (wizard.imageFile) {
      // Upload image via existing TT-Beamer image importer, then attach chosen modular features.
      const form = new FormData();
      form.append("image", wizard.imageFile, wizard.imageFile.name);
      form.append("boardName", boardName);
      const uploadResp = await fetch("/api/boards/import", { method: "POST", body: form });
      const uploadData = await uploadResp.json().catch(() => ({}));
      if (!uploadResp.ok) throw new Error(uploadData?.error || `Image upload failed (${uploadResp.status})`);
      createdBoardId = uploadData.boardId ?? uploadData.board?.boardId ?? "";

      const anyPlatformEnabled = Object.values(wizard.features).some(Boolean);
      if (createdBoardId && (anyPlatformEnabled || wizard.category !== "boardgame")) {
        const config = {
          gameCategory: wizard.category,
          features: { ...wizard.features },
          ...(wizard.features.physicalScale ? {
            physicalSize: { width: Number(wizard.width) || 36, height: Number(wizard.height) || 24, unit: wizard.unit },
            surface: {
              backgroundMode: "image",
              matContrast: "dark",
              gridOverlay: { enabled: isRpg, kind: wizard.gridKind, spacing: wizard.unit === "in" ? 1 : 5, unit: wizard.unit, showOnProjector: isRpg, showOnDashboard: true },
              tableShape: { fitMode: wizard.tableShapeFitMode },
            },
          } : {}),
        };
        await apiJson("/api/platform/config", {
          method: "PUT",
          body: {
            boardId: createdBoardId,
            ...(wizard.features.tableHud ? { hudPresetId: wizard.hudLayoutId } : {}),
            config,
          },
        });
        if (wizard.features.layers) {
          await apiJson("/api/platform/kits/import", {
            method: "POST",
            body: { boardId: createdBoardId, kitId: isRpg ? "rpg-encounter" : "tactical-battlefield" },
          });
        }
      }
    } else {
      const res = await apiJson("/api/platform/boards/create", {
        method: "POST",
        body: {
          name: boardName,
          gameCategory: wizard.category,
          features: { ...wizard.features },
          width: Number(wizard.width) || 44,
          height: Number(wizard.height) || 30,
          unit: wizard.unit,
          gridEnabled: isRpg,
          gridKind: wizard.gridKind,
          tableShapeFitMode: wizard.tableShapeFitMode,
          kitId: wizard.features.layers ? (isRpg ? "rpg-encounter" : "tactical-battlefield") : undefined,
          hudPresetId: wizard.features.tableHud ? wizard.hudLayoutId : undefined,
        },
      });
      createdBoardId = res.board?.boardId ?? "";
    }

    // Activate newly created/imported board live (hydrating per-board profile maps first!).
    let activatedLive = false;
    try {
      const zl = window.TT_BEAMER_RUNTIME_ZONE_LOADER;
      const gd = window.TT_BEAMER_RUNTIME_GLOBAL_DEFAULTS;
      if (createdBoardId && zl?.loadExternalBoardZones) {
        await zl.loadExternalBoardZones();
        if (gd?.fetchGlobalDefaultsPayload && gd?.applyGlobalDefaultsPayloadToState) {
          try {
            const loaded = await gd.fetchGlobalDefaultsPayload();
            gd.applyGlobalDefaultsPayloadToState(loaded.payload);
          } catch { /* best-effort hydration */ }
        }
        zl.activateImportedBoard?.(createdBoardId, isPackage ? "bundle-import" : "new-board-wizard");
        zl.syncBoardSelectOptions?.();
        await refreshSnapshot(createdBoardId);
        activatedLive = true;
      }
    } catch { /* fallback to reload */ }

    wizard.busy = false;
    closeNewBoardWizard();
    if (!activatedLive) window.location.reload();
  } catch (err) {
    wizard.busy = false;
    setWizardStatus(err.message || "Could not create board.");
    renderNewBoardWizard();
  }
}

function renderNewBoardWizard() {
  const stepsEl = document.getElementById("new-board-wizard-steps");
  const body = document.getElementById("new-board-wizard-body");
  const statusEl = document.getElementById("new-board-wizard-status");
  const footer = document.getElementById("new-board-wizard-footer");
  if (!body || !footer) return;

  const isPackage = wizard.category === "package";
  const isBoardgame = wizard.category === "boardgame";
  const isRpg = wizard.category === "rpg";
  const totalSteps = isPackage ? 2 : 3;
  const stepNames = isPackage
    ? ["1. Source", "2. Import .zip Package"]
    : ["1. Starting Preset", "2. Name & Surface", "3. Optional Features"];

  if (stepsEl) {
    stepsEl.textContent = stepNames.map((s, i) => (i + 1 === wizard.step ? `[ ${s} ]` : s)).join("   ·   ");
  }
  if (statusEl) statusEl.textContent = wizard.error;
  body.replaceChildren();
  footer.replaceChildren();

  // ── Step 1: Choose Category Preset or Package Import ──
  if (wizard.step === 1) {
    const intro = document.createElement("p");
    intro.className = "settings-hint";
    intro.textContent = "A category simply pre-selects sensible starting features — every board uses the same modular system and can be customized anytime.";
    body.append(intro);

    const cards = document.createElement("div");
    cards.className = "platform-category-grid";
    for (const cat of [
      { id: "boardgame", title: "Board Game", desc: "Printed board photo with rooms & animations (e.g. Nemesis, Frostpunk)." },
      { id: "wargame", title: "Tabletop / Wargame", desc: "Open battle mat in inches or cm (Warhammer, OPR, Kill Team) with measuring tape & templates." },
      { id: "rpg", title: "RPG / Grid Map", desc: "Battle map with square or hex grid (D&D, Pathfinder, BattleTech) & spell templates." },
      { id: "package", title: "Import Package (.zip)", desc: "Import a complete board package with artwork, rooms, animations, sounds & calibrations." },
    ]) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "platform-category-card";
      if (wizard.category === cat.id) btn.classList.add("is-active");
      const t = document.createElement("strong");
      t.textContent = cat.title;
      const d = document.createElement("span");
      d.textContent = cat.desc;
      btn.append(t, d);
      btn.addEventListener("click", () => {
        applyWizardCategoryPreset(cat.id);
        wizard.error = "";
        renderNewBoardWizard();
      });
      cards.append(btn);
    }
    body.append(cards);
  }

  // ── Step 2: Import .zip Package OR Name/Surface/Size ──
  if (wizard.step === 2 && isPackage) {
    const pickerWrap = document.createElement("div");
    pickerWrap.className = "platform-field";
    const pickerTitle = document.createElement("span");
    pickerTitle.className = "platform-field-label";
    pickerTitle.textContent = "Package file (.zip)";
    const pickerLbl = document.createElement("label");
    pickerLbl.className = "bundle-file-picker platform-file-picker";
    const pkgIn = document.createElement("input");
    pkgIn.id = "wizard-package-file";
    pkgIn.type = "file";
    pkgIn.accept = ".zip,application/zip";
    pkgIn.addEventListener("change", () => {
      const f = pkgIn.files?.[0] ?? null;
      wizard.packageFile = f;
      if (f && !wizard.name.trim()) {
        wizard.name = f.name.replace(/\.zip$/i, "").trim();
      }
      wizard.error = "";
      renderNewBoardWizard();
    });
    const pickerCta = document.createElement("span");
    pickerCta.className = "bundle-file-picker-cta";
    pickerCta.textContent = wizard.packageFile ? "Change .zip file" : "Choose .zip file";
    pickerLbl.append(pkgIn, pickerCta);
    const pkgHint = document.createElement("span");
    pkgHint.className = "platform-field-hint";
    pkgHint.textContent = wizard.packageFile
      ? `Selected: ${wizard.packageFile.name} (${(wizard.packageFile.size / (1024 * 1024)).toFixed(1)} MB)`
      : "Choose an exported TT-Beamer .zip board package.";
    pickerWrap.append(pickerTitle, pickerLbl, pkgHint);
    body.append(pickerWrap);

    const renameIn = document.createElement("input");
    renameIn.id = "wizard-board-name";
    renameIn.type = "text";
    renameIn.value = wizard.name;
    renameIn.placeholder = "Optional — leave empty to keep the package's board name";
    renameIn.addEventListener("input", () => { wizard.name = renameIn.value; });
    body.append(labeledField("Board name (optional)", renameIn));
  } else if (wizard.step === 2) {
    const nameIn = document.createElement("input");
    nameIn.id = "wizard-board-name";
    nameIn.type = "text";
    nameIn.value = wizard.name;
    nameIn.placeholder = isBoardgame ? "e.g. Zombicide Main Board" : isRpg ? "e.g. Dungeon Encounter" : "e.g. OPR 1500pt Battlefield";
    nameIn.addEventListener("input", () => { wizard.name = nameIn.value; });
    body.append(labeledField("Board name", nameIn));

    const imgWrap = document.createElement("div");
    imgWrap.className = "platform-field";
    const imgTitle = document.createElement("span");
    imgTitle.className = "platform-field-label";
    imgTitle.textContent = isBoardgame ? "Board image" : "Background map image (optional)";
    const imgLbl = document.createElement("label");
    imgLbl.className = "bundle-file-picker platform-file-picker";
    const fileIn = document.createElement("input");
    fileIn.id = "wizard-board-image";
    fileIn.type = "file";
    fileIn.accept = "image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp";
    fileIn.addEventListener("change", () => {
      const f = fileIn.files?.[0] ?? null;
      wizard.imageFile = f;
      if (f && !wizard.name.trim()) {
        wizard.name = f.name.replace(/\.[^.]+$/, "").trim();
        nameIn.value = wizard.name;
      }
      wizard.error = "";
      renderNewBoardWizard();
    });
    const imgCta = document.createElement("span");
    imgCta.className = "bundle-file-picker-cta";
    imgCta.textContent = wizard.imageFile ? "Change image" : "Choose image";
    imgLbl.append(fileIn, imgCta);
    const imgHint = document.createElement("span");
    imgHint.className = "platform-field-hint";
    imgHint.textContent = wizard.imageFile
      ? `Selected: ${wizard.imageFile.name}`
      : (isBoardgame
        ? "Required for printed board games (PNG, JPG, or WEBP)."
        : "Optional — leave empty for a clean dark battle mat on your projector.");
    imgWrap.append(imgTitle, imgLbl, imgHint);
    body.append(imgWrap);

    if (!isBoardgame) {
      const sizeOptions = isRpg ? RPG_SIZE_OPTIONS : WARGAME_SIZE_OPTIONS;
      const sizeSel = document.createElement("select");
      for (const opt of sizeOptions) {
        sizeSel.add(new Option(opt.label, opt.id, opt.id === wizard.sizePresetId, opt.id === wizard.sizePresetId));
      }
      sizeSel.addEventListener("change", () => {
        wizard.sizePresetId = sizeSel.value;
        const chosen = sizeOptions.find(o => o.id === sizeSel.value);
        if (chosen?.width && chosen?.height) {
          wizard.width = chosen.width;
          wizard.height = chosen.height;
          wizard.unit = chosen.unit;
        }
        renderNewBoardWizard();
      });
      body.append(labeledField(isRpg ? "Map size" : "Table size", sizeSel));

      const dims = document.createElement("div");
      dims.className = "platform-dims-grid";
      const wIn = document.createElement("input");
      Object.assign(wIn, { type: "number", value: wizard.width, min: 4, max: 5000, step: 0.5 });
      wIn.addEventListener("change", () => { wizard.width = wIn.valueAsNumber || wizard.width; wizard.sizePresetId = "custom"; });
      const hIn = document.createElement("input");
      Object.assign(hIn, { type: "number", value: wizard.height, min: 4, max: 5000, step: 0.5 });
      hIn.addEventListener("change", () => { wizard.height = hIn.valueAsNumber || wizard.height; wizard.sizePresetId = "custom"; });
      const uSel = document.createElement("select");
      uSel.add(new Option('Inches (")', "in", wizard.unit === "in", wizard.unit === "in"));
      uSel.add(new Option("Centimeters (cm)", "cm", wizard.unit === "cm", wizard.unit === "cm"));
      uSel.addEventListener("change", () => { wizard.unit = uSel.value; });
      dims.append(labeledField("Width", wIn), labeledField("Height", hIn), labeledField("Unit", uSel));
      body.append(dims);

      const shapeSel = document.createElement("select");
      shapeSel.id = "wizard-table-shape-mode";
      for (const opt of TABLE_SHAPE_MODE_OPTIONS) {
        shapeSel.add(new Option(opt.label, opt.id, opt.id === wizard.tableShapeFitMode, opt.id === wizard.tableShapeFitMode));
      }
      shapeSel.addEventListener("change", () => { wizard.tableShapeFitMode = shapeSel.value; });
      body.append(labeledField("Table calibration shape", shapeSel, {
        hint: "When running Auto calibrate with the camera, adapt to your real table outline (oval, round, custom) or force a rectangle.",
      }));

      if (isRpg) {
        const gSel = document.createElement("select");
        gSel.add(new Option('Square grid (1")', "square", wizard.gridKind === "square", wizard.gridKind === "square"));
        gSel.add(new Option('Hex grid (1")', "hex", wizard.gridKind === "hex", wizard.gridKind === "hex"));
        gSel.addEventListener("change", () => { wizard.gridKind = gSel.value; });
        body.append(labeledField("Grid style", gSel));
      }
    }
  }

  // ── Step 3: Customize Pre-Selected Features (non-package) ──
  if (wizard.step === 3 && !isPackage) {
    const intro = document.createElement("p");
    intro.className = "settings-hint";
    intro.textContent = "Pre-selected from your category preset. Toggle anything on or off now — or change it later under Settings → Board.";
    body.append(intro);

    const list = document.createElement("div");
    list.className = "platform-check-list";
    list.append(
      checkboxRow(
        "Real-world size & grid",
        wizard.features.physicalScale,
        v => { wizard.features.physicalScale = v; },
        "Use real inches or cm for accurate distances and optional square/hex grids.",
      ).wrap,
      checkboxRow(
        "Measuring tape & templates",
        wizard.features.measuringTools,
        v => { wizard.features.measuringTools = v; },
        'Adds Measure, Line of Sight, and circle/cone templates to the Dashboard Tools menu.',
      ).wrap,
      checkboxRow(
        isRpg ? "Fog of war & map layers" : "Toggleable layers (Deployment & Terrain)",
        wizard.features.layers,
        v => { wizard.features.layers = v; },
        isRpg ? "Reveal map areas step by step during the session." : "Hide deployment zones with one tap once the game starts.",
      ).wrap,
      checkboxRow(
        "3D terrain shadow masking",
        wizard.features.terrainOcclusion3d,
        v => { wizard.features.terrainOcclusion3d = v; },
        "Cut out tall 3D buildings so floor effects never project onto walls or roofs.",
      ).wrap,
      checkboxRow(
        "Side scoreboard (Table HUD)",
        wizard.features.tableHud,
        v => { wizard.features.tableHud = v; renderNewBoardWizard(); },
        "Projects round, phase, score, or timer beside the table.",
      ).wrap,
    );
    body.append(list);

    if (wizard.features.tableHud) {
      const hudSel = document.createElement("select");
      for (const opt of HUD_LAYOUT_OPTIONS) {
        hudSel.add(new Option(opt.label, opt.id, opt.id === wizard.hudLayoutId, opt.id === wizard.hudLayoutId));
      }
      hudSel.addEventListener("change", () => { wizard.hudLayoutId = hudSel.value; });
      body.append(labeledField("Scoreboard layout", hudSel));
    }
  }

  // ── Wizard Footer Navigation ──
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "rd-btn rd-btn-ghost";
  cancelBtn.textContent = "Cancel";
  cancelBtn.disabled = wizard.busy;
  cancelBtn.addEventListener("click", closeNewBoardWizard);

  const right = document.createElement("div");
  right.className = "new-board-wizard-footer-right";

  if (wizard.step > 1) {
    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "rd-btn rd-btn-ghost";
    backBtn.textContent = "← Back";
    backBtn.disabled = wizard.busy;
    backBtn.addEventListener("click", () => {
      wizard.step -= 1;
      wizard.error = "";
      renderNewBoardWizard();
    });
    right.append(backBtn);
  }

  if (wizard.step < totalSteps) {
    const nextBtn = document.createElement("button");
    nextBtn.id = "new-board-wizard-next";
    nextBtn.type = "button";
    nextBtn.className = "rd-btn rd-btn-primary";
    nextBtn.textContent = "Next →";
    nextBtn.disabled = wizard.busy;
    nextBtn.addEventListener("click", () => {
      if (wizard.step === 2 && isBoardgame && !wizard.imageFile) {
        setWizardStatus("Please choose a board image (PNG, JPG, or WEBP) before continuing.");
        return;
      }
      wizard.step += 1;
      wizard.error = "";
      renderNewBoardWizard();
    });
    right.append(nextBtn);
  } else {
    const createBtn = document.createElement("button");
    createBtn.id = "new-board-wizard-create";
    createBtn.type = "button";
    createBtn.className = "rd-btn rd-btn-primary";
    createBtn.textContent = wizard.busy
      ? (isPackage ? "Importing…" : "Creating…")
      : (isPackage ? "Import package" : "Create board");
    createBtn.disabled = wizard.busy;
    createBtn.addEventListener("click", () => void submitNewBoardWizard());
    right.append(createBtn);
  }

  footer.append(cancelBtn, right);
}

function wireNewBoardWizard() {
  document.getElementById("new-board-wizard-open")?.addEventListener("click", openNewBoardWizard);
  document.getElementById("new-board-wizard-close")?.addEventListener("click", closeNewBoardWizard);
  const dialog = document.getElementById("new-board-wizard-dialog");
  dialog?.addEventListener("click", (event) => {
    if (event.target === dialog && !wizard.busy) closeNewBoardWizard();
  });
}

// ---------------------------------------------------------------------------
// 3. Settings → Board: "Optional features (this board)" — 5 Clean Modules
// ---------------------------------------------------------------------------

function renderBoardModulesPanel() {
  const host = document.getElementById("platform-settings-body");
  if (!host) return;
  host.replaceChildren();

  const cfg = snapshot?.config ?? {};
  const f = activeFeatures();
  const size = cfg.physicalSize ?? { width: 44, height: 30, unit: "in" };
  const surface = cfg.surface ?? { backgroundMode: "image", matContrast: "dark", gridOverlay: {} };
  const rigPose = cfg.rigPose ?? {};
  const occOpts = cfg.occlusionOptions ?? {
    maskFloorBy3dTerrain: true,
    smartLabelClamping: true,
    showBlindSpotsOnDashboard: false,
    showShadowsOnDashboard: false,
  };

  async function savePatch(patch) {
    const res = await apiJson("/api/platform/config", {
      method: "PUT",
      body: { boardId: activeBoardId, config: patch },
    });
    if (res.snapshot) applySnapshot(res.snapshot);
  }

  // Module 1: Real-world size & grid
  const modScale = document.createElement("div");
  modScale.className = "platform-module-card";
  modScale.append(checkboxRow(
    "Real-world size & grid",
    f.physicalScale,
    (enabled) => savePatch({
      features: { physicalScale: enabled },
      ...(enabled && !cfg.physicalSize ? { physicalSize: size } : {}),
    }),
    "Use real inches or cm for accurate distances and optional square/hex grids.",
  ).wrap);

  if (f.physicalScale) {
    const body = document.createElement("div");
    body.className = "platform-module-body";

    const dims = document.createElement("div");
    dims.className = "platform-dims-2";
    const wIn = document.createElement("input");
    Object.assign(wIn, { type: "number", value: size.width, min: 1, max: 5000, step: 0.5 });
    const hIn = document.createElement("input");
    Object.assign(hIn, { type: "number", value: size.height, min: 1, max: 5000, step: 0.5 });
    const unitSel = document.createElement("select");
    unitSel.add(new Option('Inches (")', "in", size.unit === "in", size.unit === "in"));
    unitSel.add(new Option("Centimeters (cm)", "cm", size.unit === "cm", size.unit === "cm"));
    dims.append(labeledField("Width", wIn), labeledField("Height", hIn));

    const contrastSel = document.createElement("select");
    contrastSel.add(new Option("Dark mat (bright crisp lines)", "dark", surface.matContrast === "dark", surface.matContrast === "dark"));
    contrastSel.add(new Option("Neutral / grey mat", "neutral", surface.matContrast === "neutral", surface.matContrast === "neutral"));
    contrastSel.add(new Option("Light mat (bolder lines)", "light", surface.matContrast === "light", surface.matContrast === "light"));

    const currentTableShape = surface.tableShape ?? { fitMode: "table-shape", detectedKind: "unknown" };
    const tableShapeSel = document.createElement("select");
    tableShapeSel.id = "platform-table-shape-mode";
    for (const opt of TABLE_SHAPE_MODE_OPTIONS) {
      tableShapeSel.add(new Option(opt.label, opt.id, opt.id === currentTableShape.fitMode, opt.id === currentTableShape.fitMode));
    }
    const globalScale = snapshot?.globalRigScale;
    const rigNote = globalScale && Number(globalScale.projectorWidthIn) > 0
      ? ` · Global rig scale saved (${globalScale.projectorWidthIn.toFixed(1)}" × ${globalScale.projectorHeightIn.toFixed(1)}" throw)`
      : "";
    const calSummary = currentTableShape.calibratedAt
      ? `Calibrated: ${DETECTED_SHAPE_LABELS[currentTableShape.detectedKind] || "Table"}${currentTableShape.aspectRatio ? ` (${currentTableShape.aspectRatio.toFixed(2)}:1)` : ""} · ${currentTableShape.fitMode === "rectangle" ? "Rectangular" : "Table shape"}${rigNote}`
      : `Controls how Auto calibrate fits your physical table (rectangle, oval, round, or custom polygon).${rigNote}`;

    let gridEnabled = surface.gridOverlay?.enabled === true;
    const gridKindSel = document.createElement("select");
    gridKindSel.add(new Option("Square grid", "square", (surface.gridOverlay?.kind ?? "square") === "square", (surface.gridOverlay?.kind ?? "square") === "square"));
    gridKindSel.add(new Option("Hex grid", "hex", surface.gridOverlay?.kind === "hex", surface.gridOverlay?.kind === "hex"));
    gridKindSel.add(new Option("Border ruler ticks", "ruler", surface.gridOverlay?.kind === "ruler", surface.gridOverlay?.kind === "ruler"));

    const gridCheck = checkboxRow("Show grid overlay", gridEnabled, v => { gridEnabled = v; });
    const calCheck = checkboxRow("Show scale calibration square on projector", false, v => {
      window.TT_BEAMER_PLATFORM_OVERLAY?.setScaleCalibrationBox(v);
    }, 'Projects a 12" × 12" (or 30 × 30 cm) check box to align with your tape measure.');

    const actions = document.createElement("div");
    actions.className = "platform-stack-actions";
    const dashViewSel = document.createElement("select");
    dashViewSel.id = "platform-dashboard-view-mode";
    const curDashView = surface.dashboardViewMode === "live-camera" || surface.dashboardViewMode === "snapshot"
      ? surface.dashboardViewMode
      : (surface.backgroundMode === "camera-snapshot" ? "live-camera" : "snapshot");
    for (const [val, lbl] of [
      ["live-camera", "Live rectified camera feed"],
      ["snapshot", "Static table snapshot"],
    ]) {
      dashViewSel.add(new Option(lbl, val, curDashView === val, curDashView === val));
    }

    const liveFpsSel = document.createElement("select");
    liveFpsSel.id = "platform-settings-live-fps";
    const curFps = getPreferredLiveCameraFps();
    const fpsChoices = LIVE_FPS_OPTIONS.includes(curFps) ? LIVE_FPS_OPTIONS : [...LIVE_FPS_OPTIONS, curFps].sort((a, b) => a - b);
    for (const val of fpsChoices) {
      liveFpsSel.add(new Option(`${val} fps${val === 10 ? " (Recommended)" : ""}`, String(val), val === curFps, val === curFps));
    }

    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "rd-btn rd-btn-primary";
    saveBtn.textContent = "Save size & grid";
    saveBtn.addEventListener("click", async () => {
      const nextFps = Number(liveFpsSel.value) || 10;
      liveCamera.setTargetFps(nextFps);
      void syncStreamFpsToServer(nextFps);
      await savePatch({
        features: { physicalScale: true },
        physicalSize: { width: wIn.valueAsNumber, height: hIn.valueAsNumber, unit: unitSel.value },
        surface: {
          ...surface,
          dashboardViewMode: dashViewSel.value,
          liveCameraFps: nextFps,
          matContrast: contrastSel.value,
          tableShape: {
            ...currentTableShape,
            fitMode: tableShapeSel.value,
            ...(tableShapeSel.value === "rectangle" ? { contour: null } : {}),
          },
          gridOverlay: {
            ...(surface.gridOverlay ?? {}),
            enabled: gridEnabled,
            kind: gridKindSel.value,
            unit: unitSel.value,
            showOnProjector: gridEnabled,
          },
        },
      });
    });

    const autoCalTableBtn = document.createElement("button");
    autoCalTableBtn.id = "platform-auto-calibrate-table";
    autoCalTableBtn.type = "button";
    autoCalTableBtn.className = "rd-btn rd-btn-ghost";
    autoCalTableBtn.textContent = "Auto-calibrate table (Camera)";
    autoCalTableBtn.addEventListener("click", async () => {
      // Persist selected shape fit mode first so auto-calibration immediately uses it!
      if (tableShapeSel.value !== currentTableShape.fitMode) {
        await savePatch({
          surface: {
            ...surface,
            tableShape: {
              ...currentTableShape,
              fitMode: tableShapeSel.value,
              ...(tableShapeSel.value === "rectangle" ? { contour: null } : {}),
            },
          },
        });
      }
      document.getElementById("auto-calibration-start")?.click();
    });

    const manualAlignBtn = document.createElement("button");
    manualAlignBtn.id = "platform-manual-align-table";
    manualAlignBtn.type = "button";
    manualAlignBtn.className = "rd-btn rd-btn-ghost";
    manualAlignBtn.textContent = "Manual align corners";
    manualAlignBtn.title = "Drag the 4 projected table corners & mesh handles manually on Output.";
    manualAlignBtn.addEventListener("click", () => {
      document.getElementById("align-mode-button")?.click();
    });

    const scaleWizardBtn = document.createElement("button");
    scaleWizardBtn.id = "platform-calibrate-scale-bar";
    scaleWizardBtn.type = "button";
    scaleWizardBtn.className = "rd-btn rd-btn-ghost";
    scaleWizardBtn.textContent = "Calibrate global scale (Measure bar)";
    scaleWizardBtn.title = "Project the cyan measure bar onto your table anytime to set or re-calibrate exact inches / cm globally.";
    scaleWizardBtn.addEventListener("click", () => {
      window.TT_BEAMER_AUTO_CALIBRATION?.openStandaloneScaleWizard?.({ boardId: activeBoardId });
    });

    actions.append(saveBtn, autoCalTableBtn, scaleWizardBtn, manualAlignBtn);
    if (Array.isArray(currentTableShape.contour) && currentTableShape.contour.length >= 3) {
      const resetMaskBtn = document.createElement("button");
      resetMaskBtn.id = "platform-reset-table-mask";
      resetMaskBtn.type = "button";
      resetMaskBtn.className = "rd-btn rd-btn-ghost";
      resetMaskBtn.textContent = "Reset shape mask (Full rectangle)";
      resetMaskBtn.addEventListener("click", () => savePatch({
        surface: {
          ...surface,
          tableShape: {
            ...currentTableShape,
            fitMode: "rectangle",
            detectedKind: "rectangle",
            contour: null,
          },
        },
      }));
      actions.append(resetMaskBtn);
    }
    body.append(
      dims,
      labeledField("Unit", unitSel),
      labeledField("Dashboard background", dashViewSel),
      labeledField("Live camera framerate", liveFpsSel, {
        hint: "Higher FPS streams smoother live video (calibration automatically switches back to full 4K).",
      }),
      labeledField("Table calibration shape", tableShapeSel, { hint: calSummary }),
      labeledField("Mat surface", contrastSel),
      gridCheck.wrap,
      labeledField("Grid style", gridKindSel),
      calCheck.wrap,
      actions,
    );
    modScale.append(body);
  }
  host.append(modScale);

  // Module 2: Measuring tape & templates
  const modMeasure = document.createElement("div");
  modMeasure.className = "platform-module-card";
  modMeasure.append(checkboxRow(
    "Measuring tape & templates",
    f.measuringTools,
    (enabled) => savePatch({ features: { measuringTools: enabled } }),
    "Adds the Tools menu in the Dashboard for measuring distances, line of sight, and placing circle/cone templates.",
  ).wrap);
  host.append(modMeasure);

  // Module 3: Layers
  const modLayers = document.createElement("div");
  modLayers.className = "platform-module-card";
  modLayers.append(checkboxRow(
    "Toggleable layers (Setup, Terrain, Fog of War)",
    f.layers,
    (enabled) => savePatch({ features: { layers: enabled } }),
    "Group zones or markings into layers you can switch on and off during play.",
  ).wrap);
  if (f.layers) {
    const body = document.createElement("div");
    body.className = "platform-module-body";
    if (cfg.layers?.length) {
      const info = document.createElement("p");
      info.className = "settings-hint";
      info.textContent = `Active layers: ${cfg.layers.map(l => l.name).join(" · ")}`;
      body.append(info);
    } else {
      const row = document.createElement("div");
      row.className = "platform-stack-actions";
      const addWg = document.createElement("button");
      addWg.type = "button";
      addWg.className = "rd-btn rd-btn-ghost";
      addWg.textContent = "Add Wargame layers (Setup / Terrain / Objectives)";
      addWg.addEventListener("click", async () => {
        const res = await apiJson("/api/platform/kits/import", {
          method: "POST",
          body: { boardId: activeBoardId, kitId: "tactical-battlefield" },
        });
        if (res.snapshot) applySnapshot(res.snapshot);
      });
      const addRpg = document.createElement("button");
      addRpg.type = "button";
      addRpg.className = "rd-btn rd-btn-ghost";
      addRpg.textContent = "Add RPG Fog-of-War layers";
      addRpg.addEventListener("click", async () => {
        const res = await apiJson("/api/platform/kits/import", {
          method: "POST",
          body: { boardId: activeBoardId, kitId: "rpg-encounter" },
        });
        if (res.snapshot) applySnapshot(res.snapshot);
      });
      row.append(addWg, addRpg);
      body.append(row);
    }
    modLayers.append(body);
  }
  host.append(modLayers);

  // Module 4: 3D terrain shadow masking
  const modOcc = document.createElement("div");
  modOcc.className = "platform-module-card";
  modOcc.append(checkboxRow(
    "3D terrain shadow masking",
    f.terrainOcclusion3d,
    (enabled) => savePatch({
      features: { terrainOcclusion3d: enabled },
      occlusionOptions: { ...occOpts, maskFloorBy3dTerrain: enabled },
    }),
    "Prevents floor animations from spilling onto tall 3D buildings and tracks camera blind spots.",
  ).wrap);
  if (f.terrainOcclusion3d) {
    const body = document.createElement("div");
    body.className = "platform-module-body";
    const unitLabel = size.unit === "cm" ? "cm" : "in";
    const projHeightIn = document.createElement("input");
    Object.assign(projHeightIn, { type: "number", value: rigPose.projector?.z ?? (unitLabel === "cm" ? 165 : 65), min: 10, max: 500, step: 1 });
    const projOffsetIn = document.createElement("input");
    Object.assign(projOffsetIn, { type: "number", value: rigPose.projector?.y ?? 0, min: -200, max: 300, step: 1 });
    let maskFloor = occOpts.maskFloorBy3dTerrain !== false;
    let showBlind = occOpts.showBlindSpotsOnDashboard === true;
    const maskRow = checkboxRow("Cut out 3D buildings from floor projection", maskFloor, v => { maskFloor = v; });
    const blindRow = checkboxRow("Highlight camera blind spots in dashboard", showBlind, v => { showBlind = v; });
    const saveOccBtn = document.createElement("button");
    saveOccBtn.type = "button";
    saveOccBtn.className = "rd-btn rd-btn-primary";
    saveOccBtn.textContent = "Save 3D occlusion settings";
    saveOccBtn.addEventListener("click", () => savePatch({
      features: { terrainOcclusion3d: true },
      rigPose: {
        projector: { x: size.width / 2, y: projOffsetIn.valueAsNumber, z: projHeightIn.valueAsNumber, unit: size.unit },
        camera: rigPose.camera ?? { x: size.width / 2, y: size.height / 2, z: projHeightIn.valueAsNumber, unit: size.unit },
      },
      occlusionOptions: { ...occOpts, maskFloorBy3dTerrain: maskFloor, showBlindSpotsOnDashboard: showBlind },
    }));
    body.append(
      labeledField(`Projector height (${unitLabel})`, projHeightIn, { hint: "Distance from table surface to projector lens." }),
      labeledField(`Projector offset from top edge (${unitLabel})`, projOffsetIn, { hint: "0 = above top edge, negative = behind top edge." }),
      maskRow.wrap,
      blindRow.wrap,
      saveOccBtn,
    );
    modOcc.append(body);
  }
  host.append(modOcc);

  // Module 5: Side scoreboard / table HUD
  const modHud = document.createElement("div");
  modHud.className = "platform-module-card";
  modHud.append(checkboxRow(
    "Side scoreboard (Table HUD)",
    f.tableHud,
    async (enabled) => {
      if (enabled && !cfg.hud?.enabled) {
        const res = await apiJson("/api/platform/config", {
          method: "PUT",
          body: { boardId: activeBoardId, hudPresetId: "wargame-match", config: { features: { tableHud: true } } },
        });
        if (res.snapshot) applySnapshot(res.snapshot);
      } else {
        await savePatch({
          features: { tableHud: enabled },
          hud: { ...(cfg.hud ?? { panels: [] }), enabled },
        });
      }
    },
    "Projects round, phase, score, or timer on a pure-black panel next to the table.",
  ).wrap);
  if (f.tableHud) {
    const body = document.createElement("div");
    body.className = "platform-module-body";
    const layoutSel = document.createElement("select");
    for (const opt of HUD_LAYOUT_OPTIONS) layoutSel.add(new Option(opt.label, opt.id));
    const applyBtn = document.createElement("button");
    applyBtn.type = "button";
    applyBtn.className = "rd-btn rd-btn-primary";
    applyBtn.textContent = "Apply scoreboard layout";
    applyBtn.addEventListener("click", async () => {
      const res = await apiJson("/api/platform/config", {
        method: "PUT",
        body: { boardId: activeBoardId, hudPresetId: layoutSel.value, config: { features: { tableHud: true } } },
      });
      if (res.snapshot) applySnapshot(res.snapshot);
    });
    body.append(labeledField("Scoreboard layout", layoutSel), applyBtn);
    modHud.append(body);
  }
  host.append(modHud);
}

// ---------------------------------------------------------------------------
// 4. Interactive Stage Gestures (Measure / LoS / Place Template)
// ---------------------------------------------------------------------------

async function executeFigureTargetAction(fromId, toId) {
  const action = pendingTargetAction;
  pendingTargetAction = null;
  if (action === "los") {
    const res = await apiJson("/api/platform/objects/los", {
      method: "POST",
      body: { boardId: activeBoardId, fromFigureId: fromId, toFigureId: toId },
    });
    if (res.snapshot) applySnapshot(res.snapshot);
    if (res.los) {
      const tag = res.los.status === "blocked" ? "BLOCKED" : res.los.status === "cover" ? "COVER" : "CLEAR";
      setStatus(`${res.los.fromName} → ${res.los.toName}: ${formatDistance(res.los.distance, res.los.unit, 1)} (${tag})`);
    }
  } else if (action === "fire") {
    const res = await apiJson("/api/platform/objects/fx", {
      method: "POST",
      body: { boardId: activeBoardId, kind: "laser", fromFigureId: fromId, toFigureId: toId },
    });
    if (res.snapshot) applySnapshot(res.snapshot);
    setStatus(res.fx?.blocked ? "Shot blocked by terrain!" : "Firing laser shot!");
  }
}

let liveSocketSender = null;
let lastRulerPreviewSentAt = 0;
let pendingRulerPreviewTimer = null;
let pendingRulerPreviewPayload = null;

function dispatchRulerPreviewNow(ruler) {
  lastRulerPreviewSentAt = performance.now();
  const payload = {
    type: "platform-ruler-preview",
    boardId: activeBoardId,
    ruler: ruler ?? null,
  };
  if (typeof liveSocketSender === "function") {
    try {
      liveSocketSender(payload);
      return;
    } catch { /* fall through to HTTP relay */ }
  }
  void fetch("/api/platform/tools/ruler/preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ boardId: activeBoardId, ruler: ruler ?? null }),
  }).catch(() => {});
}

function sendLiveRulerPreview(ruler, { immediate = false } = {}) {
  if (pendingRulerPreviewTimer) {
    clearTimeout(pendingRulerPreviewTimer);
    pendingRulerPreviewTimer = null;
  }
  const now = performance.now();
  if (immediate || now - lastRulerPreviewSentAt >= 33) {
    pendingRulerPreviewPayload = null;
    dispatchRulerPreviewNow(ruler);
    return;
  }
  // Trailing flush ensures the final cursor hover/drag position ALWAYS projects cleanly!
  pendingRulerPreviewPayload = ruler ?? null;
  pendingRulerPreviewTimer = setTimeout(() => {
    pendingRulerPreviewTimer = null;
    const next = pendingRulerPreviewPayload;
    pendingRulerPreviewPayload = null;
    dispatchRulerPreviewNow(next);
  }, Math.max(8, 34 - (now - lastRulerPreviewSentAt)));
}

function commitMeasurement(startAnchor, endAnchor, isLos) {
  const boardId = activeBoardId;
  if (!boardId || !startAnchor || !endAnchor) return;
  const seg = resolveMeasureSegment(startAnchor, endAnchor);
  clearPendingMeasure();

  // If LoS tool between two snapped figures -> run exact figure-to-figure 3D/2D LoS check!
  if (isLos && seg.figA && seg.figB && seg.figA.id !== seg.figB.id) {
    void apiJson("/api/platform/objects/los", {
      method: "POST",
      body: { boardId, fromFigureId: seg.figA.id, toFigureId: seg.figB.id },
    }).then(res => {
      if (res.snapshot) applySnapshot(res.snapshot);
      if (res.los) {
        const tag = res.los.status === "blocked" ? "BLOCKED" : res.los.status === "cover" ? "COVER" : "CLEAR";
        setStatus(`${res.los.fromName} → ${res.los.toName}: ${formatDistance(res.los.distance, res.los.unit, 1)} (${tag})`);
      }
    });
    return;
  }

  if (Math.hypot(seg.end[0] - seg.start[0], seg.end[1] - seg.start[1]) < 0.002) {
    setStatus("Bases touching (0.0\").");
    return;
  }
  const newRuler = {
    id: `ruler-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    start: seg.start,
    end: seg.end,
    color: selectedColor,
    checkLoS: isLos,
    rangeBands: [6, 12, 18, 24],
    persistent: true,
    ...(seg.label ? { label: seg.label } : {}),
  };
  void apiJson("/api/platform/tools/ruler", {
    method: "POST",
    body: { boardId, ruler: newRuler },
  }).then(res => {
    const created = structuredClone(res?.ruler ?? newRuler);
    if (res?.snapshot) applySnapshot(res.snapshot);
    selectObject({ kind: "ruler", id: created.id });
    const dist = measureBoardDistance(created.start, created.end, snapshot?.config?.physicalSize, created.unit);
    setStatus(`${created.label ? `${created.label}: ` : ""}${formatDistance(dist.distance, dist.unit, 1)}`);
    pushUndoEntry(isLos ? "Line of Sight check" : "Draw measurement", async () => {
      const r = await apiJson("/api/platform/tools/ruler", { method: "DELETE", body: { boardId, id: created.id } });
      if (r.snapshot) applySnapshot(r.snapshot);
      if (selectedObject?.id === created.id) selectObject(null);
    }, async () => {
      const r = await apiJson("/api/platform/tools/ruler", { method: "POST", body: { boardId, ruler: created } });
      if (r.snapshot) applySnapshot(r.snapshot);
      selectObject({ kind: "ruler", id: created.id });
    });
  });
}

function wireStageInteractions() {
  const stage = document.getElementById("stage");
  if (!stage) return;

  // Escape / right-click cancels pending click-to-click measure or Set front mode
  window.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (pendingMeasureStart || rulerDragStart) {
      clearPendingMeasure();
      setStatus("Measurement cancelled.");
    } else if (activeTool === "set-front" || draggingFrontFigureId) {
      clearPendingFrontPreview();
      activeTool = "none";
      setStatus("");
      renderDashboardPanel();
    } else if (pendingTargetAction) {
      pendingTargetAction = null;
      setStatus("");
      renderDashboardPanel();
    }
  });

  stage.addEventListener("contextmenu", (event) => {
    if (pendingMeasureStart || rulerDragStart || activeTool === "set-front") {
      event.preventDefault();
      clearPendingMeasure();
      clearPendingFrontPreview();
      if (activeTool === "set-front") {
        activeTool = "none";
        renderDashboardPanel();
      }
      setStatus("Cancelled.");
    }
  });

  stage.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    const pt = getStageNormPoint(event);
    if (!pt) return;

    // 1. Place new Figure or Building when armed
    if (activeTool === "place-figure") {
      event.stopPropagation();
      const boardId = activeBoardId;
      const idx = (snapshot?.figureObjects?.length ?? 0) + 1;
      const team = selectedColor === TEAM_COLORS.red ? "red" : selectedColor === TEAM_COLORS.amber ? "amber" : selectedColor === TEAM_COLORS.green ? "green" : "blue";
      void apiJson("/api/platform/objects/figures", {
        method: "POST",
        body: {
          boardId,
          figure: { name: `Unit ${idx}`, team, color: TEAM_COLORS[team], position: pt, source: "manual" },
        },
      }).then(res => {
        if (res.snapshot) applySnapshot(res.snapshot);
        if (res.figure) {
          const created = structuredClone(res.figure);
          selectObject({ kind: "figure", id: created.id });
          pushUndoEntry(`Add ${created.name}`, async () => {
            const r = await apiJson("/api/platform/objects/figures", { method: "DELETE", body: { boardId, id: created.id } });
            if (r.snapshot) applySnapshot(r.snapshot);
            if (selectedObject?.id === created.id) selectObject(null);
          }, async () => {
            const r = await apiJson("/api/platform/objects/figures", { method: "POST", body: { boardId, figure: created } });
            if (r.snapshot) applySnapshot(r.snapshot);
            selectObject({ kind: "figure", id: created.id });
          });
        }
      });
      activeTool = "none";
      setStatus("");
      return;
    }

    if (activeTool === "place-terrain") {
      event.stopPropagation();
      const boardId = activeBoardId;
      const size = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };
      const hw = unitToBoard(2.5, "x", size, "in");
      const hh = unitToBoard(1.8, "y", size, "in");
      const idx = (snapshot?.terrainObjects?.length ?? 0) + 1;
      const poly = [
        [pt[0] - hw, pt[1] - hh],
        [pt[0] + hw, pt[1] - hh],
        [pt[0] + hw, pt[1] + hh],
        [pt[0] - hw, pt[1] + hh],
      ];
      void apiJson("/api/platform/objects/terrain", {
        method: "POST",
        body: {
          boardId,
          terrain: { name: `Building ${idx}`, kind: "blocking", height: 4.5, unit: size.unit, polygon: poly, source: "manual" },
        },
      }).then(res => {
        if (res.snapshot) applySnapshot(res.snapshot);
        if (res.terrain) {
          const created = structuredClone(res.terrain);
          selectObject({ kind: "terrain", id: created.id });
          pushUndoEntry(`Add ${created.name}`, async () => {
            const r = await apiJson("/api/platform/objects/terrain", { method: "DELETE", body: { boardId, id: created.id } });
            if (r.snapshot) applySnapshot(r.snapshot);
            if (selectedObject?.id === created.id) selectObject(null);
          }, async () => {
            const r = await apiJson("/api/platform/objects/terrain", { method: "POST", body: { boardId, terrain: created } });
            if (r.snapshot) applySnapshot(r.snapshot);
            selectObject({ kind: "terrain", id: created.id });
          });
        }
      });
      activeTool = "none";
      setStatus("");
      return;
    }

    // 1b. Figure-attached ring tool armed -> tap any figure to toggle that ring directly on it!
    if (activeTool.startsWith("fig-ring:")) {
      event.stopPropagation();
      const card = PRIMARY_TOOL_CARDS.find(c => c.id === activeTool);
      const hitFig = findFigureAtStagePoint(pt, 1.75);
      if (!hitFig) {
        setStatus(`Tap directly on a figure to toggle ${card?.label || "ring"}.`);
        return;
      }
      selectObject({ kind: "figure", id: hitFig.id });
      activeTool = "none";
      if (card?.figureRing) void toggleFigureRing(hitFig, card.figureRing, card.label);
      renderDashboardPanel();
      return;
    }

    // 1c. Set Front ("Vorne") tool armed -> select figure if none, else click in direction it faces!
    if (activeTool === "set-front") {
      event.stopPropagation();
      const selFig = getSelectedFigure();
      if (!selFig) {
        const hitFig = findFigureAtStagePoint(pt, 1.75);
        if (hitFig) {
          selectObject({ kind: "figure", id: hitFig.id });
          setStatus(`Now click on the board in front of ${hitFig.name} to set its front.`);
        } else {
          setStatus("Tap a figure first, then click in the direction it faces.");
        }
        return;
      }
      const deg = angleDegBetweenBoardPoints(selFig.position, pt);
      clearPendingFrontPreview();
      activeTool = "none";
      void commitFigureFront(selFig, deg, { lock: true });
      renderDashboardPanel();
      return;
    }

    // 2. Direct click/drag on Selected Figure's Front Handle, Figures, Rulers, Templates & Buildings in Select mode!
    if (activeTool === "none") {
      const selFig = getSelectedFigure();
      if (selFig && hitTestSelectedFigureFrontHandle(event, selFig)) {
        event.stopPropagation();
        draggingFrontFigureId = selFig.id;
        window.TT_BEAMER_PLATFORM_OVERLAY?.setPendingFrontPreview?.({ figureId: selFig.id, facingDeg: selFig.facingDeg ?? 0 });
        setStatus(`Drag to aim ${selFig.name}'s front…`);
        return;
      }
      const hit = findObjectAtStagePoint(pt);
      if (!hit) {
        if (selectedObject) selectObject(null);
        return;
      }
      event.stopPropagation();
      if (hit.kind === "figure") {
        if (pendingTargetAction && selectedObject?.kind === "figure" && selectedObject.id !== hit.object.id) {
          void executeFigureTargetAction(selectedObject.id, hit.object.id);
          return;
        }
        selectObject({ kind: "figure", id: hit.object.id });
        // Suppress dragging camera-tracked figures while Live Tracking is active (Point 5!)
        const allowManualDrag = !(liveTrackTimer && hit.object.source === "camera-track");
        if (allowManualDrag) {
          draggingFigureId = hit.object.id;
          draggingFigureStartPose = {
            position: [...hit.object.position],
            facingDeg: hit.object.facingDeg ?? 0,
            facingSource: hit.object.facingSource ?? "manual",
          };
        } else {
          setStatus(`${hit.object.name} selected (position follows live camera tracking).`);
        }
      } else if (hit.kind === "ruler") {
        selectObject({ kind: "ruler", id: hit.object.id });
        setStatus("Measurement selected — press Del to remove.");
      } else if (hit.kind === "stamp") {
        selectObject({ kind: "stamp", id: hit.object.id });
        setStatus(`${hit.object.label || "Template"} selected — press Del to remove.`);
      } else if (hit.kind === "terrain") {
        selectObject({ kind: "terrain", id: hit.object.id });
      }
      return;
    }

    event.stopPropagation();

    // 3. Measure / Line-of-Sight: supports BOTH click-1 -> click-2 (with Figure Snap!) AND drag!
    if (activeTool === "ruler" || activeTool === "los") {
      const hitFig = findFigureAtStagePoint(pt, 1.65);
      const anchor = { point: hitFig ? [...hitFig.position] : pt, figure: hitFig };
      if (pendingMeasureStart) {
        if (pendingMeasureStart.figure && anchor.figure && pendingMeasureStart.figure.id === anchor.figure.id) {
          clearPendingMeasure();
          setStatus("Measurement cancelled.");
          return;
        }
        commitMeasurement(pendingMeasureStart, anchor, activeTool === "los");
        return;
      }
      rulerDragStart = anchor;
      rulerPointerDownClient = { x: event.clientX, y: event.clientY };
      window.TT_BEAMER_PLATFORM_OVERLAY?.setSnapTargetFigureId?.(hitFig?.id ?? null);
      const preview = {
        id: "preview-ruler",
        start: anchor.point,
        end: anchor.point,
        color: selectedColor,
        checkLoS: activeTool === "los",
        rangeBands: [6, 12, 18, 24],
        ...(hitFig ? { label: hitFig.name } : {}),
      };
      window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewRuler(preview);
      sendLiveRulerPreview(preview, { immediate: true });
    } else if (activeTool === "stamp") {
      const boardId = activeBoardId;
      const tpl = DEFAULT_STAMP_TEMPLATES.find(t => t.id === selectedStampTemplateId) ?? DEFAULT_STAMP_TEMPLATES[0];
      const newStamp = {
        ...tpl,
        id: `${tpl.id}-${Date.now().toString(36)}`,
        center: pt,
        color: selectedColor,
        strokeColor: selectedColor,
      };
      void apiJson("/api/platform/tools/stamp", {
        method: "POST",
        body: { boardId, stamp: newStamp },
      }).then(res => {
        const created = structuredClone(res?.stamp ?? newStamp);
        selectObject({ kind: "stamp", id: created.id });
        pushUndoEntry(`Place ${created.label || "template"}`, async () => {
          const r = await apiJson("/api/platform/tools/stamp", { method: "DELETE", body: { boardId, id: created.id } });
          if (r.snapshot) applySnapshot(r.snapshot);
          if (selectedObject?.id === created.id) selectObject(null);
        }, async () => {
          await apiJson("/api/platform/tools/stamp", { method: "POST", body: { boardId, stamp: created } });
          await refreshSnapshot(boardId);
          selectObject({ kind: "stamp", id: created.id });
        });
      });
    }
  }, true);

  stage.addEventListener("pointermove", (event) => {
    const pt = getStageNormPoint(event);
    if (!pt) return;

    // Dragging selected figure's Front handle OR hovering in Set-Front mode
    if (draggingFrontFigureId || activeTool === "set-front") {
      const figId = draggingFrontFigureId || (selectedObject?.kind === "figure" ? selectedObject.id : null);
      const fig = figId ? (snapshot?.figureObjects ?? []).find(f => f.id === figId) : null;
      if (fig) {
        const deg = angleDegBetweenBoardPoints(fig.position, pt);
        window.TT_BEAMER_PLATFORM_OVERLAY?.setPendingFrontPreview?.({ figureId: fig.id, facingDeg: deg });
        setStatus(`${fig.name} front: ${Math.round(deg)}°`);
      }
      return;
    }

    if (draggingFigureId) {
      const fig = (snapshot?.figureObjects ?? []).find(f => f.id === draggingFigureId);
      if (fig) {
        const dx = pt[0] - fig.position[0];
        const dy = pt[1] - fig.position[1];
        if (!fig.facingLockedByUser && Math.hypot(dx, dy) > 0.004) {
          fig.facingDeg = angleDegBetweenBoardPoints(fig.position, pt);
          fig.facingSource = "movement";
        }
        fig.position = pt;
      }
      return;
    }

    if (activeTool === "ruler" || activeTool === "los") {
      const activeStart = rulerDragStart || pendingMeasureStart;
      const hoverFig = findFigureAtStagePoint(pt, 1.65);
      const snapFig = hoverFig && hoverFig.id !== activeStart?.figure?.id ? hoverFig : null;
      window.TT_BEAMER_PLATFORM_OVERLAY?.setSnapTargetFigureId?.(snapFig?.id ?? null);
      if (!activeStart) return;

      const endAnchor = { point: snapFig ? [...snapFig.position] : pt, figure: snapFig };
      const seg = resolveMeasureSegment(activeStart, endAnchor);
      const preview = {
        id: "preview-ruler",
        start: seg.start,
        end: seg.end,
        color: selectedColor,
        checkLoS: activeTool === "los",
        rangeBands: [6, 12, 18, 24],
        ...(seg.label ? { label: seg.label } : {}),
      };
      window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewRuler(preview);
      sendLiveRulerPreview(preview);
      const dist = measureBoardDistance(seg.start, seg.end, snapshot?.config?.physicalSize);
      setStatus(`${seg.label ? `${seg.label}: ` : "Distance: "}${formatDistance(dist.distance, dist.unit, 1)}`);
    }
  }, true);

  function finishStagePointer(event, cancelled = false) {
    const pt = cancelled ? null : getStageNormPoint(event);
    if (draggingFrontFigureId) {
      const figId = draggingFrontFigureId;
      clearPendingFrontPreview();
      const fig = (snapshot?.figureObjects ?? []).find(f => f.id === figId);
      if (fig && pt && !cancelled) {
        const deg = angleDegBetweenBoardPoints(fig.position, pt);
        void commitFigureFront(fig, deg, { lock: true });
      }
      return;
    }
    if (draggingFigureId) {
      const boardId = activeBoardId;
      const figId = draggingFigureId;
      const startPose = draggingFigureStartPose;
      draggingFigureId = null;
      draggingFigureStartPose = null;
      const fig = (snapshot?.figureObjects ?? []).find(f => f.id === figId);
      if (fig && pt) {
        const endPose = { position: [...pt], facingDeg: fig.facingDeg, facingSource: fig.facingSource };
        const moved = startPose && Math.hypot(endPose.position[0] - startPose.position[0], endPose.position[1] - startPose.position[1]) > 0.004;
        void apiJson("/api/platform/objects/figures", {
          method: "PATCH",
          body: { boardId, figure: { id: fig.id, ...endPose } },
        }).then(res => {
          if (res.snapshot) applySnapshot(res.snapshot);
          if (moved) {
            pushUndoEntry(`Move ${fig.name}`, async () => {
              const r = await apiJson("/api/platform/objects/figures", { method: "PATCH", body: { boardId, figure: { id: fig.id, ...startPose } } });
              if (r.snapshot) applySnapshot(r.snapshot);
            }, async () => {
              const r = await apiJson("/api/platform/objects/figures", { method: "PATCH", body: { boardId, figure: { id: fig.id, ...endPose } } });
              if (r.snapshot) applySnapshot(r.snapshot);
            });
          }
        });
      }
      return;
    }
    if (!rulerDragStart || (activeTool !== "ruler" && activeTool !== "los")) return;
    const startAnchor = rulerDragStart;
    const downClient = rulerPointerDownClient;
    const isLos = activeTool === "los";
    rulerDragStart = null;
    rulerPointerDownClient = null;
    if (cancelled || !pt) {
      clearPendingMeasure();
      return;
    }
    const dragPx = downClient ? Math.hypot(event.clientX - downClient.x, event.clientY - downClient.y) : 999;
    // Short click (< 8px move): pin Point A and wait for Click 2 (click-to-click measure!)
    if (dragPx < 8) {
      pendingMeasureStart = startAnchor;
      setStatus(startAnchor.figure
        ? `Start: ${startAnchor.figure.name} — click a 2nd figure or point (Esc to cancel).`
        : "Point 1 set — click a 2nd point or figure (Esc to cancel).");
      return;
    }
    // Drag (>= 8px): commit immediately to end point (or snapped end figure!)
    const endFig = findFigureAtStagePoint(pt, 1.65);
    const endAnchor = {
      point: (endFig && endFig.id !== startAnchor.figure?.id) ? [...endFig.position] : pt,
      figure: (endFig && endFig.id !== startAnchor.figure?.id) ? endFig : null,
    };
    commitMeasurement(startAnchor, endAnchor, isLos);
  }

  stage.addEventListener("pointerup", (event) => finishStagePointer(event, false), true);
  stage.addEventListener("pointercancel", (event) => finishStagePointer(event, true), true);
}

const api = {
  applySnapshot,
  refreshSnapshot,
  selectObject,
  deleteSelectedObject,
  setDashboardLiveCameraMode,
  setDashboardLiveCameraFps,
  commitFigureFront,
  isLocallyMeasuring: () => Boolean(rulerDragStart || pendingMeasureStart),
  openNewBoardWizard,
  closeNewBoardWizard,
  setSender(fn) {
    liveSocketSender = typeof fn === "function" ? fn : null;
  },
  onBoardChanged(boardId) {
    activeBoardId = boardId;
    activeTool = "none";
    scanStatusMessage = "";
    lastCalibratedAt = null;
    lastDashboardRenderKey = "";
    pendingNewFigureBuffer = [];
    clearPendingMeasure();
    clearPendingFrontPreview();
    selectObject(null);
    window.TT_BEAMER_DASHBOARD_UNDO?.setActiveBoardId?.(boardId);
    if (liveTrackTimer) {
      clearInterval(liveTrackTimer);
      liveTrackTimer = null;
    }
    cachedEmptyRef = { src: null, frame: null };
    cachedTerrainRef = { src: null, frame: null };
    lastLiveTrackFrame = null;
    liveCamera.invalidateMap();
    void refreshSnapshot(boardId);
  },
  syncActiveBoard(boardId) {
    const target = boardId || document.getElementById("board-select")?.value || null;
    if (target && target !== activeBoardId) {
      api.onBoardChanged(target);
      return;
    }
    lastClassicContentKey = "";
    syncDashboardToolButtonVisibility();
    renderDashboardPanel({ force: true });
    liveCamera.updateCanvasVisibility();
  },
};

if (typeof window !== "undefined") {
  window.TT_BEAMER_PLATFORM_CONTROLS = api;
  const boot = () => {
    window.TT_BEAMER_DASHBOARD_UNDO?.setDeleteHandler?.(deleteSelectedObject);
    window.TT_BEAMER_DASHBOARD_UNDO?.subscribe?.(() => patchDashboardDynamicState());

    // Keep modular panel visibility & live camera preview in sync when classic panels, view, or board-select change!
    let lastObservedBoardSelectValue = document.getElementById("board-select")?.value || "";
    const mo = new MutationObserver(() => {
      const selBoard = document.getElementById("board-select")?.value || "";
      if (selBoard && selBoard !== lastObservedBoardSelectValue) {
        lastObservedBoardSelectValue = selBoard;
        if (selBoard !== activeBoardId) {
          api.onBoardChanged(selBoard);
          return;
        }
      }
      const c = detectClassicDashboardContent();
      const view = document.getElementById("control-panel")?.dataset?.activeView || "";
      const nextClassicKey = `${c.hasRoomAnims ? 1 : 0}${c.hasInsideAnims ? 1 : 0}${c.hasOutsideAnims ? 1 : 0}${c.hasRunningAnims ? 1 : 0}|${view}|${selBoard}`;
      if (nextClassicKey === lastClassicContentKey) return;
      lastClassicContentKey = nextClassicKey;
      syncDashboardToolButtonVisibility();
      renderDashboardPanel();
      liveCamera.updateCanvasVisibility();
    });
    for (const id of ["inside-global-buttons", "outside-global-buttons", "room-animation-select", "running-animations", "board-select"]) {
      const el = document.getElementById(id);
      if (el) mo.observe(el, { childList: true });
    }
    const controlPanel = document.getElementById("control-panel");
    if (controlPanel) {
      mo.observe(controlPanel, { attributes: true, attributeFilter: ["data-active-view"] });
    }

    syncDashboardToolButtonVisibility();
    wireNewBoardWizard();
    wireStageInteractions();
    const initialBoard = document.getElementById("board-select")?.value || undefined;
    void refreshSnapshot(initialBoard);
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
}

export default api;
