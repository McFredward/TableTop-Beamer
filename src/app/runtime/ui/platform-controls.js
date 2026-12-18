// Tabletop Platform Dashboard & Wargame Tools UI.
// Design principles:
//   - Built-in "Wargame" mode in the Board dropdown (non-exportable, non-deletable) — zero setup friction.
//   - Stateless, fast tabletop tools: Measure, Line of Sight, Radius, Blast, Cone, Beam, Objective, Ping,
//     1-click Deployment guides, Square/Hex Grid, and Image/Video Battlemaps.
//   - Optional anonymous Base Detection (no "Unit 1" identity tracking):
//       1) Optional Snap tools to detected miniature bases (rim-to-rim Measure/LoS, centered Radius/Blast/Cone/Beam)
//       2) Optional Blackout on Battlemaps (solid #000000 disk over every detected base = zero projector light on minis!)
//   - Classic printed board games stay completely clean and untouched.

import {
  chooseBestBattlemapRotation,
  formatDistance,
  generateParametricPolygon,
  measureBoardDistance,
  normalizeMeasureUnit,
  normalizePlatformFeatures,
  toUnit,
  unitToBoard,
} from "../../lib/domain/platform-board.js";
import { pointInPolygon } from "../../lib/domain/occlusion-geometry.js";
import { createLiveTableCameraController } from "../vision/live-table-camera.js";
import {
  DEFAULT_BATTLEMAP_CATEGORIES,
  filterAndSortBattlemaps,
  getVersionRootId,
  getVersionsForItem,
} from "../../lib/domain/battlemap-library.js";
import { resolveBoardBrushAnimations } from "../../lib/domain/brush-animations.js";
import { createBattlemapLibraryModal } from "./battlemap-library-modal.js";
import { createBattlemapEditorModal } from "./battlemap-editor-modal.js";
import "./brush-animation-editor.js";
import "./ai-studio-settings.js";

const BUILTIN_WARGAME_ID = "wargame";
const LIVE_FPS_OPTIONS = Object.freeze([2, 5, 10, 15, 20]);

const COLOR_SWATCHES = Object.freeze([
  { id: "cyan", label: "Blue", hex: "#38bdf8" },
  { id: "red", label: "Red", hex: "#f43f5e" },
  { id: "amber", label: "Amber", hex: "#f59e0b" },
  { id: "green", label: "Green", hex: "#22c55e" },
  { id: "violet", label: "Violet", hex: "#a855f7" },
]);

const GRID_COLOR_SWATCHES = Object.freeze([
  { label: "Slate", hex: "#94a3b8" },
  { label: "White", hex: "#f8fafc" },
  { label: "Cyan", hex: "#38bdf8" },
  { label: "Green", hex: "#22c55e" },
  { label: "Amber", hex: "#f59e0b" },
]);

const TOOL_ICON_PATHS = Object.freeze({
  ruler: '<path d="M3 17 17 3l4 4L7 21H3v-4z"/><path d="M14 6l2 2M11 9l2 2M8 12l2 2"/>',
  fog: '<path d="M6.5 16h11a4 4 0 0 0 .5-7.95A5.5 5.5 0 0 0 7.2 6.8 4 4 0 0 0 6.5 16z"/><path d="M4 20h16"/>',
  draw: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  radius: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4.5" stroke-dasharray="2.5 2"/><circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none"/>',
  box: '<rect x="4" y="5" width="16" height="14" rx="1.5" stroke-dasharray="3.5 2.5"/><path d="M3 5h2M19 5h2M3 19h2M19 19h2"/>',
  cone: '<path d="M4 19 11 4.5a14 14 0 0 1 8.5 8.5L4 19z"/>',
  cutout: '<rect x="3" y="3" width="18" height="18" rx="2" stroke-dasharray="3.2 2.4"/><rect x="7.5" y="7.5" width="9" height="9" rx="1.2" fill="currentColor" stroke="none"/>',
  note: '<path d="M20 10c0 5.5-8 11-8 11S4 15.5 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="2.5"/>',
  ping: '<circle cx="12" cy="12" r="2.2" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="5.5"/><circle cx="12" cy="12" r="9.2" stroke-dasharray="3 3"/>',
  move: '<path d="M5 9l-3 3 3 3M9 5l3-3 3 3M15 19l-3 3-3-3M19 9l3 3-3 3M2 12h20M12 2v20"/>',
  expand: '<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>',
  shrink: '<path d="M4 14h6v6M20 10h-6V4M14 10l7-7M10 14l-7 7"/>',
  pen: '<path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  highlighter: '<path d="m9 11-6 6v3h9l3-3"/><path d="m22 12-4.6 4.6a2.4 2.4 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"/>',
  arrow: '<path d="M5 19 19 5"/><path d="M10 5h9v9"/>',
  eraser: '<path d="m7 21-4.3-4.3a2.4 2.4 0 0 1 0-3.4l9.6-9.6a2.4 2.4 0 0 1 3.4 0l5.6 5.6a2.4 2.4 0 0 1 0 3.4L13 21"/><path d="M22 21H7"/><path d="m5 11 9 9"/>',
  erase: '<path d="m7 21-4.3-4.3a2.4 2.4 0 0 1 0-3.4l9.6-9.6a2.4 2.4 0 0 1 3.4 0l5.6 5.6a2.4 2.4 0 0 1 0 3.4L13 21"/><path d="M22 21H7"/><path d="m5 11 9 9"/>',
  fx: '<path d="m12 3 1.7 4.3L18 9l-4.3 1.7L12 15l-1.7-4.3L6 9l4.3-1.7L12 3z"/><path d="M5 19c1.5-2 3.2-2.5 5-2.5 1.8 0 3 .8 4.2 1.7"/><path d="M19 14l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8.8-2z"/>',
});

function createToolIconSvg(iconId, className = "platform-tool-icon") {
  const pathMarkup = TOOL_ICON_PATHS[iconId];
  if (!pathMarkup) return null;
  const wrap = document.createElement("span");
  wrap.className = className;
  wrap.setAttribute("aria-hidden", "true");
  wrap.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">${pathMarkup}</svg>`;
  return wrap;
}

const PRIMARY_TOOL_CARDS = Object.freeze([
  { id: "ruler", label: "Measure", hint: "2 taps / drag" },
  { id: "fog", label: "Fog of War", hint: "Hide / reveal" },
  { id: "fx", label: "FX Brush", hint: "Paint fire, ice…" },
  { id: "draw", label: "Freehand", hint: "Pen & marker" },
  { id: "erase", label: "Erase", hint: "Sweep to delete" },
  { id: "radius", label: "Radius", hint: "Circle / aura" },
  { id: "box", label: "Box / Area", hint: "Drag W × H" },
  { id: "cone", label: "Cone", hint: "Drag to aim" },
  { id: "cutout", label: "Cutout", hint: "Mask buildings" },
  { id: "note", label: "Note / Label", hint: "Map callout" },
  { id: "ping", label: "Ping", hint: "3s spotlight" },
]);

const DRAW_SUBTOOLS = Object.freeze([
  { id: "pen", label: "Pen" },
  { id: "highlighter", label: "Marker" },
  { id: "arrow", label: "Arrow" },
  { id: "eraser", label: "Eraser" },
]);

const FOG_EFFECT_PRESETS = Object.freeze([
  { id: "solid", label: "Solid" },
  { id: "mist", label: "Mist" },
  { id: "clouds", label: "Clouds" },
  { id: "arcane", label: "Arcane" },
  { id: "embers", label: "Embers" },
  { id: "storm", label: "Storm" },
  { id: "blizzard", label: "Blizzard" },
  { id: "toxic", label: "Toxic" },
  { id: "void", label: "Void" },
]);

const FX_BRUSH_SIZE_PRESETS_IN = Object.freeze([1, 2, 3, 5, 8]);
const ERASE_SIZE_PRESETS_IN = Object.freeze([1, 2.5, 5, 8]);
const CUTOUT_BRUSH_SIZE_PRESETS_IN = Object.freeze([1, 2, 3, 5, 8]);

const RADIUS_PRESETS_IN = Object.freeze([3, 6, 9, 12, 18, 24]);
const RADIUS_PRESETS_CM = Object.freeze([5, 10, 15, 20, 30, 50]);
const RADIUS_UNIT_PREF_KEY = "tt-beamer.radius-unit.v1";
const RADIUS_UNIT_OPTIONS = Object.freeze([
  { id: "in", label: 'in (")', title: "Inches (physical table inches)" },
  { id: "cm", label: "cm", title: "Centimeters (physical table cm)" },
]);

const DRAW_WIDTH_PRESETS = Object.freeze([
  { label: "Thin", px: 3 },
  { label: "Medium", px: 6 },
  { label: "Bold", px: 11 },
]);

const NOTE_PRESETS = Object.freeze([
  { id: "note", label: "Note", text: "Note", kind: "note" },
  { id: "trap", label: "Trap", text: "Trap!", kind: "note" },
  { id: "door", label: "Door", text: "Locked", kind: "note" },
  { id: "hazard", label: "Hazard", text: "Hazard", kind: "note" },
  { id: "obj", label: 'OBJ 3"', text: "OBJ", kind: "ring" },
]);

const CONE_LENGTH_PRESETS_IN = Object.freeze([8, 12, 18]);
const CONE_ANGLE_PRESETS_DEG = Object.freeze([30, 45, 60, 90]);

const DEPLOYMENT_PRESETS = Object.freeze([
  { id: "none", label: "Off" },
  { id: "halves-h", label: "Halves H" },
  { id: "halves-v", label: "Halves V" },
  { id: "quarters", label: "Quarters" },
  { id: "zones-12", label: '12"' },
  { id: "zones-9", label: '9"' },
]);

const GRID_SIZE_PRESETS = Object.freeze([
  { label: '1"', spacing: 1, unit: "in" },
  { label: '1.5"', spacing: 1.5, unit: "in" },
  { label: '2"', spacing: 2, unit: "in" },
  { label: "25mm", spacing: 25, unit: "mm" },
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

const MEASURE_UNIT_PREF_KEY = "tt-beamer.measure-unit.v1";
const MEASURE_UNIT_OPTIONS = Object.freeze([
  { id: "in", label: 'in (")', title: "Inches (physical table inches)" },
  { id: "cm", label: "cm", title: "Centimeters (physical table cm)" },
  { id: "mm", label: "mm", title: "Millimeters (physical table mm)" },
  { id: "ft", label: "ft", title: 'RPG Feet (5 ft per 1" square — D&D / Pathfinder)' },
  { id: "m", label: "m", title: 'RPG Meters (1.5 m per 1" square — Metric RPG)' },
  { id: "sq", label: "sq", title: 'Grid Squares (1 sq per 1" square)' },
]);

function loadPreferredMeasureUnit() {
  try {
    const raw = window.localStorage.getItem(MEASURE_UNIT_PREF_KEY);
    return raw ? normalizeMeasureUnit(raw, null) : null;
  } catch {
    return null;
  }
}

let selectedMeasureUnit = loadPreferredMeasureUnit(); // null -> follows board physicalSize.unit

function getSelectedMeasureUnit() {
  if (selectedMeasureUnit) return normalizeMeasureUnit(selectedMeasureUnit, "in");
  return normalizeMeasureUnit(snapshot?.config?.physicalSize?.unit || "in", "in");
}

function setSelectedMeasureUnit(unitId) {
  selectedMeasureUnit = normalizeMeasureUnit(unitId, "in");
  try { window.localStorage.setItem(MEASURE_UNIT_PREF_KEY, selectedMeasureUnit); } catch {}
}

function getMeasureRangeBandsForUnit(unit) {
  if (unit === "cm") return [15, 30, 45, 60];
  if (unit === "mm") return [100, 200, 300, 400];
  if (unit === "ft") return [30, 60, 90, 120];
  if (unit === "m") return [9, 18, 27, 36];
  return [6, 12, 18, 24];
}

function loadPreferredRadiusUnit() {
  try {
    const raw = window.localStorage.getItem(RADIUS_UNIT_PREF_KEY);
    return raw === "cm" || raw === "in" ? raw : null;
  } catch {
    return null;
  }
}

let selectedRadiusUnit = loadPreferredRadiusUnit(); // null -> follows board physicalSize.unit ("cm" | "in")

function getSelectedRadiusUnit() {
  if (selectedRadiusUnit === "cm" || selectedRadiusUnit === "in") return selectedRadiusUnit;
  return snapshot?.config?.physicalSize?.unit === "cm" ? "cm" : "in";
}

function formatRadiusValue(value, unit) {
  const decimals = Math.abs(value - Math.round(value)) < 0.05 ? 0 : 1;
  return formatDistance(value, unit, decimals);
}

function setSelectedRadiusUnit(nextUnit) {
  const clean = nextUnit === "cm" ? "cm" : "in";
  const prev = getSelectedRadiusUnit();
  if (prev !== clean) {
    const converted = toUnit(selectedRadiusValue, prev, clean);
    selectedRadiusValue = clean === "cm"
      ? Math.max(1, Math.min(180, Math.round(converted)))
      : Math.max(0.5, Math.min(72, Math.round(converted * 2) / 2));
  }
  selectedRadiusUnit = clean;
  try { window.localStorage.setItem(RADIUS_UNIT_PREF_KEY, clean); } catch {}
}

let activeBoardId = null;
let snapshot = null;
let snapshotRequestSeq = 0;
let activeTool = "none"; // "none" | "ruler" | "fog" | "fx" | "draw" | "erase" | "radius" | "box" | "cone" | "cutout" | "note" | "ping"
let selectedColor = COLOR_SWATCHES[0].hex;
let selectedRadiusValue = selectedRadiusUnit === "cm" ? 15 : 6;
let selectedRadiusDashed = false;
let selectedBoxDashed = false;
let selectedDrawMode = "pen"; // "pen" | "highlighter" | "arrow" | "eraser"
let selectedDrawWidthPx = 6;
let selectedEraseSizeIn = 2.5;
let selectedEraseHardness = 0.5;
let selectedFxMode = "paint"; // "paint" | "erase"
let selectedFxAnimId = "brush-fire";
let selectedFxBrushSizeIn = 3;
let selectedFxOpacity = 0.94;
let selectedFxHardness = 0.45;
let selectedFxSoftEdge = true;
let selectedFogMode = "reveal"; // "reveal" | "hide"
let selectedFogShape = "rect"; // "rect" | "circle"
let selectedNotePresetId = "note";
let selectedNoteText = "Note";
let selectedConeLengthIn = 8;
let selectedConeAngleDeg = 45;
let selectedCutoutShape = "rect"; // "rect" | "brush"
let selectedCutoutBrushSizeIn = 2.5;

let rulerDragStart = null; // { point: [u,v], base: snapBase|null } | null
let rulerPointerDownClient = null; // { x, y } | null
let pendingMeasureStart = null; // { point: [u,v], base: snapBase|null } | null
let aimingStampStart = null; // { kind: "cone" | "cutout-rect" | "box" | "arrow", point: [u,v] } | null
let freehandPoints = null; // [[u,v], ...] while dragging Freehand pen/highlighter
let fxBrushPoints = null; // [[u,v], ...] while painting or partial-erasing FX Brush animation
let cutoutBrushPoints = null; // [[u,v], ...] while painting a manual physical Cutout brush mask
let fxErasePoints = null; // [[u,v], ...] while partial-erasing FX Brush with main Erase tool
let erasingStroke = false;
let erasedStampsBatch = []; // stamps erased in one continuous drag (single Undo entry!)
let erasedRulersBatch = []; // rulers erased in one continuous drag (single Undo entry!)
let fogDragStart = null; // { point: [u,v], mode, shape } while dragging Fog of War
let activeStagePointerId = null;
let draggingStampId = null;
let draggingStampStartCenter = null;
let draggingStampStartPoints = null;
let draggingStampStartRect = null;
let draggingStampStartTarget = null;
let draggingStampOffset = [0, 0];
let draggingStampPointerDownClient = null;
let inlineNoteEditStampId = null;
let statusMessage = "";

let cameraStreamingFromServer = false;
let cameraAvailabilityProbed = false;
let cameraProbeTimer = null;

let selectedObject = null; // { kind: "ruler" | "stamp" | "room", id: string } | null

// Active range slider drag guard: never tear down DOM while user is dragging a slider!
let activeRangeDrag = null;
let deferredRenderAfterDrag = false;
let lastUploadedBattlemapKey = null;

// Optional anonymous object/base masking state (off by default)
let baseDetectTimer = null;
let baseDetectBusy = false;
let activeBaseScanAbortCtrl = null;
let lastDetectedBases = [];
let baseModelStatus = { available: false, running: false, provider: null, probed: false };

// Collapsible drawer, mobile stage & Battlemap library state
let gridDrawerOpen = false;
let battlemapDrawerOpen = false;
let deploymentDrawerOpen = false;
let mobileStageSize = "normal"; // "normal" | "tall"
let mobileFullscreenStage = false;
let cachedStageRect = null;
let lastStatusPushAt = 0;
let battlemapLibrary = [];
let battlemapCategories = [...DEFAULT_BATTLEMAP_CATEGORIES];
let battlemapCustomCatalogs = [];
let battlemapLibraryLoaded = false;
let battlemapLibraryRefreshing = false;
let battlemapUploading = false;
let battlemapError = "";
let battlemapFileInputEl = null;
let battlemapLibraryModal = null;
let battlemapEditorModal = null;

let lastCalibratedAt = null;
let lastSyncedStreamFps = null;
let lastDashboardRenderKey = "";
let lastDashboardHostId = "";
let lastClassicContentKey = "";
let liveCameraState = { enabled: false, streaming: false, calibrated: false, sequence: 0, targetFps: 10, measuredFps: 0 };

async function probeBaseModelStatusOnce() {
  if (baseModelStatus.probed) return baseModelStatus;
  baseModelStatus.probed = true;
  try {
    const r = await fetch("/api/platform/vision/base-model-status");
    if (r.ok) {
      const b = await r.json();
      baseModelStatus = {
        available: Boolean(b?.available),
        running: Boolean(b?.running),
        provider: b?.provider || null,
        probed: true,
      };
      renderDashboardPanel({ force: true });
    }
  } catch { /* optional */ }
  return baseModelStatus;
}

const CAMERA_REQUIRED_TOOLTIP = "Requires an active camera — connect and activate a camera to use this feature.";

function isOutputOrSsrPage() {
  if (typeof document === "undefined" || typeof window === "undefined") return false;
  if (document.body?.dataset?.outputRole === "final-output" || document.body?.dataset?.ssrTab === "true") return true;
  const p = String(window.location?.pathname || "").replace(/\/+$/, "");
  return p === "/output" || p === "/ssr";
}

function hasConnectedCamera() {
  return Boolean(cameraStreamingFromServer || liveCameraState.streaming);
}

function isLiveCameraDisplayActive() {
  return Boolean(hasConnectedCamera() && liveCamera.isEnabled());
}

async function probeCameraAvailability() {
  if (isOutputOrSsrPage()) return false;
  try {
    const query = activeBoardId ? `?boardId=${encodeURIComponent(activeBoardId)}` : "";
    const r = await fetch(`/api/platform/camera/calibration-map${query}`, { cache: "no-store" });
    if (!r.ok) return hasConnectedCamera();
    const data = await r.json().catch(() => ({}));
    const prev = cameraStreamingFromServer;
    cameraStreamingFromServer = Boolean(data?.cameraStreaming);
    cameraAvailabilityProbed = true;
    if (prev !== cameraStreamingFromServer) {
      renderDashboardPanel({ force: true });
      renderBoardModulesPanel();
    } else {
      patchDashboardDynamicState();
    }
    return cameraStreamingFromServer;
  } catch {
    return hasConnectedCamera();
  }
}

function getEnabledBrushAnimations() {
  const all = resolveBoardBrushAnimations(snapshot?.config);
  const enabled = all.filter(a => a.enabled !== false);
  return enabled.length ? enabled : all;
}

function getSelectedBrushAnimation() {
  const list = getEnabledBrushAnimations();
  return list.find(a => a.id === selectedFxAnimId) || list[0];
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
    const prevStreaming = liveCameraState.streaming;
    liveCameraState = nextState;
    if (nextState.streaming) cameraStreamingFromServer = true;
    if (prevStreaming !== nextState.streaming) {
      renderDashboardPanel({ force: true });
      renderBoardModulesPanel();
    } else {
      patchDashboardDynamicState();
    }
  },
});

// New Board Wizard state (Board Game from image OR Import Package .zip)
let wizard = createDefaultWizardState("boardgame");

function createDefaultWizardState(category = "boardgame") {
  const isPackage = category === "package";
  return {
    step: 1, // 1: Source, 2: Name/Image or .zip File, 3: Optional Features (boardgame only)
    category: isPackage ? "package" : "boardgame",
    name: "",
    imageFile: null,
    packageFile: null,
    width: 36,
    height: 24,
    unit: "in",
    gridKind: "square",
    tableShapeFitMode: "table-shape",
    hudLayoutId: "generic-boardgame",
    features: {
      physicalScale: false,
      measuringTools: false,
      layers: false,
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

function getStageNormPointAtClient(clientX, clientY, { useCachedRect = false } = {}) {
  let rect = useCachedRect ? cachedStageRect : null;
  if (!rect || !rect.width || !rect.height) {
    const canvas = document.getElementById("fx-canvas") || document.getElementById("board-image");
    if (!canvas) return null;
    rect = canvas.getBoundingClientRect();
    if (useCachedRect && rect.width && rect.height) cachedStageRect = rect;
  }
  if (!rect || !rect.width || !rect.height) return null;
  return [
    Math.min(1.2, Math.max(-0.2, (clientX - rect.left) / rect.width)),
    Math.min(1.2, Math.max(-0.2, (clientY - rect.top) / rect.height)),
  ];
}

function getStageNormPoint(event, opts = {}) {
  return getStageNormPointAtClient(event.clientX, event.clientY, opts);
}

function activeFeatures() {
  const cfg = snapshot?.config;
  if (!cfg) {
    return { physicalScale: false, measuringTools: false, layers: false, terrainOcclusion3d: false, tableHud: false };
  }
  return normalizePlatformFeatures(cfg.features, cfg.gameCategory ?? "boardgame");
}

function hasActiveTransientTools() {
  return Boolean(
    (snapshot?.stamps?.length ?? 0) > 0 ||
    (snapshot?.rulers?.length ?? 0) > 0 ||
    (snapshot?.highlights?.length ?? 0) > 0 ||
    (snapshot?.deploymentPreset && snapshot.deploymentPreset !== "none") ||
    snapshot?.activeLosCheck ||
    snapshot?.teamScreenActive,
  );
}

function clearPendingMeasure() {
  pendingMeasureStart = null;
  rulerDragStart = null;
  rulerPointerDownClient = null;
  aimingStampStart = null;
  freehandPoints = null;
  fxBrushPoints = null;
  cutoutBrushPoints = null;
  fxErasePoints = null;
  erasingStroke = false;
  erasedStampsBatch = [];
  erasedRulersBatch = [];
  fogDragStart = null;
  draggingStampPointerDownClient = null;
  cachedStageRect = null;
  if (activeStagePointerId !== null) {
    const stage = document.getElementById("stage");
    try { stage?.releasePointerCapture?.(activeStagePointerId); } catch {}
    activeStagePointerId = null;
  }
  window.TT_BEAMER_PLATFORM_OVERLAY?.setSnapTargetFigureId?.(null);
  window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewRuler?.(null);
  window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewStamp?.(null);
  window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewFogOp?.(null);
  window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewEraserCursor?.(null);
  sendLiveRulerPreview(null, { immediate: true });
  sendLiveStampPreview(null, { immediate: true });
}

function selectObject(next) {
  selectedObject = next ?? null;
  window.TT_BEAMER_PLATFORM_OVERLAY?.setSelectedObject?.(selectedObject);
  renderDashboardPanel();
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

function angleDegBetweenBoardPoints(fromPt, toPt) {
  const size = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };
  const dx = (toPt[0] - fromPt[0]) * (Number(size.width) || 44);
  const dy = (toPt[1] - fromPt[1]) * (Number(size.height) || 30);
  return Number((((Math.atan2(dy, dx) * 180) / Math.PI) + 360) % 360);
}

// Optional Snap-to-Bases helper: snaps tools to anonymous detected bases when enabled
function isSnapToBasesEnabled() {
  return snapshot?.baseDetectionOptions?.snapToBases !== false;
}

function findSnapBaseAtPoint(pt, hitScale = 1.65) {
  if (!isSnapToBasesEnabled()) return null;
  const size = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };
  const candidates = [];
  for (const b of snapshot?.detectedBases ?? []) {
    candidates.push({
      id: b.id,
      position: [b.x, b.y],
      baseRadius: b.radiusIn ?? 0.63,
      baseUnit: "in",
    });
  }
  // Backward-compatible fallback if legacy figureObjects exist via API
  for (const fig of snapshot?.figureObjects ?? []) {
    candidates.push({
      id: fig.id,
      position: fig.position,
      baseRadius: fig.baseRadius ?? 0.63,
      baseUnit: fig.baseUnit ?? "in",
    });
  }
  let best = null;
  let bestDist = Infinity;
  for (const c of candidates) {
    const rx = Math.max(0.026, unitToBoard(c.baseRadius, "x", size, c.baseUnit) * hitScale);
    const ry = Math.max(0.026, unitToBoard(c.baseRadius, "y", size, c.baseUnit) * hitScale);
    const normD = Math.hypot((pt[0] - c.position[0]) / rx, (pt[1] - c.position[1]) / ry);
    if (normD <= 1.2 && normD < bestDist) {
      bestDist = normD;
      best = c;
    }
  }
  return best;
}

function resolveMeasureSegment(startAnchor, endAnchor) {
  const size = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };
  const baseA = startAnchor?.base ?? null;
  const baseB = endAnchor?.base && endAnchor.base.id !== baseA?.id ? endAnchor.base : null;
  const posA = baseA ? baseA.position : startAnchor.point;
  const posB = baseB ? baseB.position : endAnchor.point;
  const physW = Number(size.width) || 44;
  const physH = Number(size.height) || 30;
  const physUnit = size.unit || "in";

  let start = posA;
  let end = posB;
  const dxPhys = (posB[0] - posA[0]) * physW;
  const dyPhys = (posB[1] - posA[1]) * physH;
  const centerDist = Math.hypot(dxPhys, dyPhys);
  if (centerDist > 1e-4 && (baseA || baseB)) {
    const ux = dxPhys / centerDist;
    const uy = dyPhys / centerDist;
    const rA = baseA ? toUnit(baseA.baseRadius ?? 0.63, baseA.baseUnit ?? "in", physUnit) : 0;
    const rB = baseB ? toUnit(baseB.baseRadius ?? 0.63, baseB.baseUnit ?? "in", physUnit) : 0;
    if (centerDist > rA + rB + 0.05) {
      if (baseA && rA > 0) start = [posA[0] + (ux * rA) / physW, posA[1] + (uy * rA) / physH];
      if (baseB && rB > 0) end = [posB[0] - (ux * rB) / physW, posB[1] - (uy * rB) / physH];
    }
  }
  return { start, end, snapped: Boolean(baseA || baseB) };
}

function findObjectAtStagePoint(pt, hitScale = 1.0) {
  const size = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };

  // 1. Rulers (line segment hit-test)
  const rulers = snapshot?.rulers ?? [];
  let bestRuler = null;
  let bestRulerDist = 0.022 * hitScale;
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

  // 2. Stamps / Overlays (Radius, Box, Cone, Beam, Note, Freehand, Arrow, Objective)
  const stamps = snapshot?.stamps ?? [];
  for (let i = stamps.length - 1; i >= 0; i--) {
    const st = stamps[i];
    if (!st?.center) continue;
    if (st.kind === "freehand" && Array.isArray(st.points) && st.points.length >= 2) {
      for (let k = 0; k < st.points.length - 1; k++) {
        if (distPointToSegment(pt, st.points[k], st.points[k + 1]) < 0.024 * hitScale) {
          return { kind: "stamp", object: st };
        }
      }
      continue;
    }
    if (st.kind === "fx-brush") {
      if (st.fxMode === "erase") continue;
      const pts = Array.isArray(st.points) && st.points.length ? st.points : [st.center];
      const rx = Math.max(0.024, unitToBoard((Number(st.brushSizeIn) || 3) * 0.5, "x", size, "in"));
      const ry = Math.max(0.024, unitToBoard((Number(st.brushSizeIn) || 3) * 0.5, "y", size, "in"));
      const thresh = Math.max(rx, ry) * hitScale;
      if (pts.length === 1) {
        if (Math.hypot(pt[0] - pts[0][0], pt[1] - pts[0][1]) <= thresh) {
          return { kind: "stamp", object: st };
        }
      } else {
        for (let k = 0; k < pts.length - 1; k++) {
          if (distPointToSegment(pt, pts[k], pts[k + 1]) <= thresh) {
            return { kind: "stamp", object: st };
          }
        }
      }
      continue;
    }
    if (st.kind === "cutout") {
      if (st.cutoutShape === "brush") {
        const pts = Array.isArray(st.points) && st.points.length ? st.points : [st.center];
        const rx = Math.max(0.022, unitToBoard((Number(st.brushSizeIn) || 2.5) * 0.5, "x", size, "in"));
        const ry = Math.max(0.022, unitToBoard((Number(st.brushSizeIn) || 2.5) * 0.5, "y", size, "in"));
        const thresh = Math.max(rx, ry) * hitScale;
        if (pts.length === 1) {
          if (Math.hypot(pt[0] - pts[0][0], pt[1] - pts[0][1]) <= thresh) {
            return { kind: "stamp", object: st };
          }
        } else {
          for (let k = 0; k < pts.length - 1; k++) {
            if (distPointToSegment(pt, pts[k], pts[k + 1]) <= thresh) {
              return { kind: "stamp", object: st };
            }
          }
        }
      } else if (Array.isArray(st.rect) && st.rect.length === 4) {
        const pad = 0.012 * hitScale;
        if (pt[0] >= st.rect[0] - pad && pt[0] <= st.rect[2] + pad && pt[1] >= st.rect[1] - pad && pt[1] <= st.rect[3] + pad) {
          return { kind: "stamp", object: st };
        }
      }
      continue;
    }
    if (st.kind === "note") {
      if (Math.hypot(pt[0] - st.center[0], pt[1] - st.center[1]) < 0.042 * hitScale ||
          Math.hypot(pt[0] - st.center[0], pt[1] - (st.center[1] - 0.032)) < 0.045 * hitScale) {
        return { kind: "stamp", object: st };
      }
      continue;
    }
    if (st.kind === "arrow" && st.target) {
      if (distPointToSegment(pt, st.center, st.target) < 0.024 * hitScale) return { kind: "stamp", object: st };
      continue;
    }
    if (Math.hypot(pt[0] - st.center[0], pt[1] - st.center[1]) < 0.032 * hitScale) {
      return { kind: "stamp", object: st };
    }
    const shapeKind = st.kind === "effect" ? "circle" : st.kind;
    const poly = generateParametricPolygon({ ...st, kind: shapeKind }, st.center, size, st.rotationDeg ?? 0);
    if (poly.length >= 3 && pointInPolygon(pt, poly)) {
      return { kind: "stamp", object: st };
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
        else await refreshSnapshot(boardId);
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
      pushUndoEntry(`Delete ${saved.label || "overlay"}`, async () => {
        await apiJson("/api/platform/tools/stamp", { method: "POST", body: { boardId, stamp: saved } });
        await refreshSnapshot(boardId);
      }, async () => {
        const r = await apiJson("/api/platform/tools/stamp", { method: "DELETE", body: { boardId, id: saved.id } });
        if (r.snapshot) applySnapshot(r.snapshot);
      });
    }
    return true;
  }
  if (ref.kind === "room") {
    const res = await apiJson("/api/platform/rooms", { method: "DELETE", body: { boardId, id: ref.id } });
    if (res.snapshot) applySnapshot(res.snapshot);
    if (selectedObject?.kind === "room" && selectedObject.id === ref.id) selectObject(null);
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
  const prevDeployment = snapshot?.deploymentPreset || "none";

  await apiJson("/api/platform/tools/ruler", { method: "DELETE", body: { boardId, all: true } });
  await apiJson("/api/platform/tools/stamp", { method: "DELETE", body: { boardId, all: true } });
  await apiJson("/api/platform/tools/highlights", { method: "POST", body: { boardId, highlights: [] } });
  if (prevDeployment !== "none") {
    await apiJson("/api/platform/deployment", { method: "PUT", body: { boardId, preset: "none" } });
  }
  if (snapshot?.activeLosCheck) {
    await apiJson("/api/platform/objects/los", { method: "POST", body: { boardId, clear: true } });
  }
  if (snapshot?.teamScreenActive) {
    await apiJson("/api/platform/objects/screen", { method: "POST", body: { boardId, clear: true } });
  }
  if (selectedObject?.kind === "ruler" || selectedObject?.kind === "stamp") selectObject(null);
  await refreshSnapshot(boardId);
  setStatus("Cleared all measurements, overlays & deployment guides.");

  if (recordUndo && (prevRulers.length || prevStamps.length || prevDeployment !== "none")) {
    pushUndoEntry("Clear all overlays", async () => {
      for (const r of prevRulers) await apiJson("/api/platform/tools/ruler", { method: "POST", body: { boardId, ruler: r } });
      for (const s of prevStamps) await apiJson("/api/platform/tools/stamp", { method: "POST", body: { boardId, stamp: s } });
      if (prevDeployment !== "none") {
        await apiJson("/api/platform/deployment", { method: "PUT", body: { boardId, preset: prevDeployment } });
      }
      await refreshSnapshot(boardId);
    }, async () => {
      await clearAllOverlays({ recordUndo: false });
    });
  }
}

// ---------------------------------------------------------------------------
// Optional Anonymous Base Detection (Snap-to-Bases & Battlemap Blackout)
// Zero persistent identities, zero "Unit 1" labels, zero jitter (0.25" hysteresis)
// ---------------------------------------------------------------------------

function stabilizeAnonymousBases(prevBases = [], rawDetections = [], physicalSize = null) {
  const size = physicalSize ?? { width: 44, height: 30, unit: "in" };
  const wIn = toUnit(Number(size.width) || 44, size.unit || "in", "in");
  const hIn = toUnit(Number(size.height) || 30, size.unit || "in", "in");

  const usedPrev = new Set();
  const next = [];
  for (let i = 0; i < rawDetections.length; i++) {
    const det = rawDetections[i];
    const rx = Number(det?.cx ?? det?.x ?? det?.position?.[0]);
    const ry = Number(det?.cy ?? det?.y ?? det?.position?.[1]);
    if (!Number.isFinite(rx) || !Number.isFinite(ry)) continue;
    const rawRad = Number.isFinite(Number(det?.radiusIn))
      ? Number(det.radiusIn)
      : (Number.isFinite(Number(det?.rxIn)) && Number.isFinite(Number(det?.ryIn))
        ? (Number(det.rxIn) + Number(det.ryIn)) * 0.5
        : 0.63);
    const radiusIn = Math.max(0.28, Math.min(4.5, rawRad));
    const conf = Number.isFinite(Number(det?.conf)) ? Number(det.conf) : 0.8;

    // Match nearest previous anonymous base within 0.85" to prevent jitter while stationary
    let bestIdx = -1;
    let bestDistIn = 0.85;
    for (let j = 0; j < prevBases.length; j++) {
      if (usedPrev.has(j)) continue;
      const p = prevBases[j];
      const dIn = Math.hypot((rx - p.x) * wIn, (ry - p.y) * hIn);
      if (dIn < bestDistIn) {
        bestDistIn = dIn;
        bestIdx = j;
      }
    }

    const polyNorm = Array.isArray(det?.polyNorm) && det.polyNorm.length >= 4
      ? det.polyNorm.slice(0, 220).map(p => [Number(Number(p[0]).toFixed(5)), Number(Number(p[1]).toFixed(5))])
      : null;
    const holesNorm = Array.isArray(det?.holesNorm) && det.holesNorm.length
      ? det.holesNorm
        .slice(0, 8)
        .map(h => Array.isArray(h) ? h.slice(0, 64).map(p => [Number(Number(p[0]).toFixed(5)), Number(Number(p[1]).toFixed(5))]) : null)
        .filter(h => Array.isArray(h) && h.length >= 3)
      : null;

    if (bestIdx >= 0) {
      usedPrev.add(bestIdx);
      const p = prevBases[bestIdx];
      // 0.25" stillness hysteresis + calmer contour updates for small minis (prevents rim jitter!)
      const moved = bestDistIn >= 0.25;
      const radChanged = Math.abs(radiusIn - p.radiusIn) >= 0.12;
      const holesChanged = (holesNorm?.length ?? 0) !== (p.holesNorm?.length ?? 0);
      const isSmall = Math.min(radiusIn, p.radiusIn || radiusIn) < 0.85;
      const polyLenDelta = p.polyNorm && polyNorm ? Math.abs(polyNorm.length - p.polyNorm.length) : 99;
      const polyUpdated = Boolean(polyNorm && (!p.polyNorm || moved || holesChanged || radChanged || polyLenDelta >= (isSmall ? 6 : 4)));
      next.push({
        id: p.id,
        x: moved ? Number(rx.toFixed(4)) : p.x,
        y: moved ? Number(ry.toFixed(4)) : p.y,
        radiusIn: radChanged ? Number(radiusIn.toFixed(3)) : p.radiusIn,
        conf: Number(conf.toFixed(2)),
        _hits: Math.min(10, (p._hits || 1) + 1),
        _missed: 0,
        ...(polyUpdated ? { polyNorm } : (p.polyNorm ? { polyNorm: p.polyNorm } : {})),
        ...(polyUpdated ? (holesNorm?.length ? { holesNorm } : {}) : (p.holesNorm?.length ? { holesNorm: p.holesNorm } : {})),
      });
    } else {
      next.push({
        id: `base-${Date.now().toString(36)}-${i}`,
        x: Number(rx.toFixed(4)),
        y: Number(ry.toFixed(4)),
        radiusIn: Number(radiusIn.toFixed(3)),
        conf: Number(conf.toFixed(2)),
        _hits: 1,
        _missed: 0,
        ...(polyNorm ? { polyNorm } : {}),
        ...(holesNorm?.length ? { holesNorm } : {}),
      });
    }
  }

  // 2-frame miss-grace for previously established figures (especially small 20-32mm minis!)
  // Eliminates single-frame dropout flicker from camera/DLP banding while still unmasking cleanly on removal.
  for (let j = 0; j < prevBases.length; j++) {
    if (usedPrev.has(j)) continue;
    const p = prevBases[j];
    const hits = Number(p._hits) || 1;
    const missed = (Number(p._missed) || 0) + 1;
    if (hits >= 2 && missed <= 2) {
      next.push({ ...p, _missed: missed });
    }
  }
  return next;
}

function basesChangedSignificantly(prevList = [], nextList = []) {
  if (prevList.length !== nextList.length) return true;
  for (let i = 0; i < nextList.length; i++) {
    const a = prevList[i];
    const b = nextList[i];
    if (!a || !b || a.id !== b.id) return true;
    if (Math.abs(a.x - b.x) > 0.0008 || Math.abs(a.y - b.y) > 0.0008 || Math.abs(a.radiusIn - b.radiusIn) > 0.02) {
      return true;
    }
    if ((a.polyNorm?.length ?? 0) !== (b.polyNorm?.length ?? 0)) {
      return true;
    }
  }
  return false;
}

function computeProjectedSceneKey() {
  const bm = snapshot?.battlemap ?? null;
  const grid = snapshot?.config?.surface?.gridOverlay ?? {};
  const fog = snapshot?.fogOfWar ?? {};
  const dep = snapshot?.deploymentPreset || "none";
  const rulersKey = (snapshot?.rulers ?? []).map(r => `${r.id}:${r.start[0].toFixed(3)},${r.start[1].toFixed(3)},${r.end[0].toFixed(3)},${r.end[1].toFixed(3)},${r.color}`).join("|");
  const stampsKey = (snapshot?.stamps ?? []).map(s => `${s.id}:${s.kind}:${s.center[0].toFixed(3)},${s.center[1].toFixed(3)}:${s.radius}:${s.width}:${s.height}:${s.rotationDeg}:${s.color}:${s.label || ""}:${s.points?.length || 0}`).join("|");
  const bmKey = bm?.src ? `${bm.src}|${bm.fit || "stretch"}|${bm.rotationDeg || 0}|${bm.brightness ?? 1}` : "none";
  const gridKey = grid.enabled ? `${grid.kind}|${grid.spacing}|${grid.opacity}|${grid.offsetX}|${grid.offsetY}|${grid.color}` : "off";
  const fogKey = fog.enabled ? `${fog.effect || "solid"}|${fog.softEdge !== false ? 1 : 0}|${(fog.operations ?? []).length}` : "off";
  return `${bmKey}#${gridKey}#${fogKey}#${dep}#${rulersKey}#${stampsKey}`;
}

async function runAnonymousBaseScan({ silent = false } = {}) {
  if (baseDetectBusy || !activeBoardId || !baseDetectTimer) return;
  if (isTouchDrawingActive()) return;
  baseDetectBusy = true;
  if (!silent) patchDashboardDynamicState();
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  activeBaseScanAbortCtrl = ctrl;
  try {
    await probeBaseModelStatusOnce();
    if (!baseDetectTimer || ctrl?.signal?.aborted) return;
    const timeoutMs = baseModelStatus.running ? 2400 : 8000;
    const to = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;

    // Render the COMPLETE projected scene (Battlemap + Grid + Fog of War + Rulers + Stamps + Labels,
    // EXCLUDING ONLY figure blackout masks!) using non-blocking async toBlob so the Dashboard UI never stalls!
    const bm = snapshot?.battlemap ?? null;
    const fog = snapshot?.fogOfWar ?? null;
    const hasFxBrush = (snapshot?.stamps ?? []).some(s => s.kind === "fx-brush");
    const hasDynamicScene = Boolean(
      bm?.src ||
      snapshot?.config?.surface?.gridOverlay?.enabled ||
      fog?.enabled ||
      (snapshot?.stamps?.length ?? 0) > 0 ||
      (snapshot?.rulers?.length ?? 0) > 0 ||
      (snapshot?.deploymentPreset && snapshot.deploymentPreset !== "none"),
    );
    let battlemapKey = null;
    let sceneStaticKey = null;
    let battlemapBase64 = null;
    let isAnimated = false;
    if (hasDynamicScene) {
      isAnimated = Boolean(bm?.mediaType === "video" || hasFxBrush || (fog?.enabled && fog.effect && fog.effect !== "solid"));
      sceneStaticKey = computeProjectedSceneKey();
      battlemapKey = isAnimated ? `${sceneStaticKey}|t=${Date.now()}` : sceneStaticKey;
      if (isAnimated || battlemapKey !== lastUploadedBattlemapKey) {
        const ps = snapshot?.config?.physicalSize;
        const ar = (ps?.width > 0 && ps?.height > 0) ? (ps.width / ps.height) : 16 / 9;
        const capW = 640;
        const capH = Math.max(180, Math.min(640, Math.round(capW / Math.max(0.4, Math.min(3.5, ar)))));
        const asyncCapture = window.TT_BEAMER_PLATFORM_OVERLAY?.renderProjectedBattlemapDataUrlAsync;
        const dataUrl = typeof asyncCapture === "function"
          ? await asyncCapture(capW, capH)
          : window.TT_BEAMER_PLATFORM_OVERLAY?.renderProjectedBattlemapDataUrl?.(capW, capH);
        if (!baseDetectTimer || ctrl?.signal?.aborted) {
          if (to) clearTimeout(to);
          return;
        }
        if (dataUrl) {
          battlemapBase64 = dataUrl;
          if (!isAnimated) lastUploadedBattlemapKey = battlemapKey;
        }
      }
    } else {
      lastUploadedBattlemapKey = null;
    }

    const r = await fetch(`/api/platform/vision/detect-bases?boardId=${encodeURIComponent(activeBoardId)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        boardId: activeBoardId,
        ...(battlemapKey ? { battlemapKey } : {}),
        ...(sceneStaticKey ? { sceneStaticKey } : {}),
        ...(isAnimated ? { isAnimated: true } : {}),
        ...(battlemapBase64 ? { battlemapBase64 } : {}),
      }),
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
    if (to) clearTimeout(to);
    if (!baseDetectTimer || ctrl?.signal?.aborted || !r.ok) return;
    const body = await r.json().catch(() => ({}));
    if (!baseDetectTimer || ctrl?.signal?.aborted) return;
    if (!body?.ok || !body?.available || body?.disabled) {
      if (!silent && !body?.disabled) setStatus("Object masking worker is not installed on this server.");
      return;
    }
    baseModelStatus.available = true;
    if (body.provider) baseModelStatus.provider = body.provider;
    if (body.reason === "no-camera-frame") {
      if (!silent) setStatus("Figure detection waiting for live camera frame…");
      return;
    }
    baseModelStatus.running = true;
    const rawDetections = Array.isArray(body.detections) ? body.detections : [];
    const stabilized = stabilizeAnonymousBases(lastDetectedBases, rawDetections, snapshot?.config?.physicalSize);
    const changed = !silent || basesChangedSignificantly(lastDetectedBases, stabilized);
    lastDetectedBases = stabilized;
    if (changed && baseDetectTimer) {
      const res = await apiJson("/api/platform/bases/sync", {
        method: "POST",
        body: { boardId: activeBoardId, bases: stabilized, fromLiveScan: true },
      });
      if (baseDetectTimer && res.snapshot) applySnapshot(res.snapshot);
    }
    if (!silent && baseDetectTimer) {
      setStatus(stabilized.length
        ? `Detected ${stabilized.length} figure${stabilized.length === 1 ? "" : "s"} on table.`
        : "Figure detection active — no figures detected on table yet.");
    }
  } catch {
    /* ignore transient camera/timeout/abort errors while polling */
  } finally {
    if (activeBaseScanAbortCtrl === ctrl) activeBaseScanAbortCtrl = null;
    baseDetectBusy = false;
    patchDashboardDynamicState();
  }
}

async function toggleBaseDetection() {
  if (baseDetectTimer) {
    clearInterval(baseDetectTimer);
    baseDetectTimer = null;
    try { activeBaseScanAbortCtrl?.abort(); } catch {}
    activeBaseScanAbortCtrl = null;
    lastDetectedBases = [];
    if (snapshot) {
      snapshot.detectedBases = [];
      if (snapshot.baseDetectionOptions) snapshot.baseDetectionOptions.enabled = false;
      window.TT_BEAMER_PLATFORM_OVERLAY?.setSnapshot(snapshot);
    }
    setStatus("Figure detection off.");
    renderDashboardPanel();
    if (activeBoardId) {
      await updateBaseDetectionOptions({ enabled: false }).catch(() => {});
    }
    return;
  }
  if (!hasConnectedCamera()) {
    setStatus("Requires an active camera to enable Figure detection.");
    return;
  }
  // Persist enabled:true on server BEFORE starting scan so server-side gate unlocks immediately!
  if (snapshot?.baseDetectionOptions) snapshot.baseDetectionOptions.enabled = true;
  baseDetectTimer = setInterval(() => void runAnonymousBaseScan({ silent: true }), 1400);
  renderDashboardPanel();
  setStatus("Figure detection active — tracking miniature positions on table.");
  if (activeBoardId) {
    await updateBaseDetectionOptions({ enabled: true }).catch(() => {});
  }
  if (baseDetectTimer) {
    void runAnonymousBaseScan({ silent: false });
  }
}

async function updateBaseDetectionOptions(patch) {
  if (!activeBoardId) return;
  const res = await apiJson("/api/platform/bases/options", {
    method: "PUT",
    body: { boardId: activeBoardId, options: patch },
  });
  if (res.snapshot) applySnapshot(res.snapshot);
}

// ---------------------------------------------------------------------------
// Battlemap Library & Active Battlemap Controls
// ---------------------------------------------------------------------------

function ensureBattlemapEditorModal() {
  if (battlemapEditorModal) return battlemapEditorModal;
  battlemapEditorModal = createBattlemapEditorModal({
    getLibraryData: () => ({
      items: battlemapLibrary,
      categories: battlemapCategories,
      customCatalogs: battlemapCustomCatalogs,
    }),
    getActiveBattlemap: () => snapshot?.battlemap ?? null,
    onActivateMap: (item) => activateBattlemapAutoOriented(item),
    onRefreshLibrary: (opts) => refreshBattlemapLibrary(opts),
    onSetStatus: (msg) => setStatus(msg),
    onOpenLibrary: () => openBattlemapLibrary({ tab: "local" }),
    onOpenAnimate: (item) => ensureBattlemapLibraryModal().openAnimateFor(item),
  });
  return battlemapEditorModal;
}

function openBattlemapEditor(itemOrId = null) {
  ensureBattlemapEditorModal().open(itemOrId);
}

function ensureBattlemapLibraryModal() {
  if (battlemapLibraryModal) return battlemapLibraryModal;
  battlemapLibraryModal = createBattlemapLibraryModal({
    getLibraryData: () => ({
      items: battlemapLibrary,
      categories: battlemapCategories,
      customCatalogs: battlemapCustomCatalogs,
    }),
    getActiveBattlemap: () => snapshot?.battlemap ?? null,
    getBoardId: () => activeBoardId,
    onActivateMap: (item) => activateBattlemapAutoOriented(item),
    onClearMap: () => setActiveBattlemap(null),
    onUploadFiles: (files, opts) => uploadBattlemapFiles(files, opts),
    onRefreshLibrary: (opts) => refreshBattlemapLibrary(opts),
    onSetStatus: (msg) => setStatus(msg),
    onOpenEditor: (item) => openBattlemapEditor(item),
  });
  return battlemapLibraryModal;
}

function openBattlemapLibrary({ tab = "local" } = {}) {
  ensureBattlemapLibraryModal().open({ tab });
}

function ensureBattlemapFileInput() {
  if (battlemapFileInputEl && battlemapFileInputEl.isConnected) {
    return battlemapFileInputEl;
  }
  const existing = document.getElementById("platform-battlemap-file");
  if (existing) existing.remove();
  const input = document.createElement("input");
  input.id = "platform-battlemap-file";
  input.type = "file";
  input.multiple = true;
  input.accept = "image/jpeg,image/png,image/webp,video/mp4,video/webm,video/quicktime,.jpg,.jpeg,.png,.webp,.mp4,.webm,.mov,.zip,.dd2vtt,.uvtt";
  input.hidden = true;
  input.addEventListener("change", () => {
    const files = Array.from(input.files || []);
    if (files.length) void uploadBattlemapFiles(files, { activateFirst: true });
    input.value = "";
  });
  document.body.append(input);
  battlemapFileInputEl = input;
  return input;
}

async function refreshBattlemapLibrary({ silent = true } = {}) {
  if (battlemapLibraryRefreshing) return;
  battlemapLibraryRefreshing = true;
  try {
    const res = await apiJson("/api/platform/battlemaps");
    battlemapLibrary = Array.isArray(res.items) ? res.items : [];
    if (Array.isArray(res.categories) && res.categories.length) {
      battlemapCategories = res.categories;
    }
    if (Array.isArray(res.customCatalogs)) {
      battlemapCustomCatalogs = res.customCatalogs;
    }
    battlemapLibraryLoaded = true;
    battlemapError = "";
    renderDashboardPanel();
    battlemapLibraryModal?.refreshIfOpen();
    battlemapEditorModal?.refreshIfOpen();
  } catch (err) {
    if (!silent) {
      battlemapError = err?.message || "Could not load battlemaps.";
      renderDashboardPanel();
    }
  } finally {
    battlemapLibraryRefreshing = false;
  }
}

function getActiveTableAspectDimensions() {
  const ps = snapshot?.config?.physicalSize;
  if (ps?.width > 0 && ps?.height > 0) return { width: Number(ps.width), height: Number(ps.height) };
  const ar = snapshot?.config?.surface?.tableShape?.aspectRatio;
  if (ar > 0.25 && ar < 4.5) return { width: ar, height: 1 };
  const img = document.getElementById("board-image");
  if (img?.naturalWidth > 0 && img?.naturalHeight > 0) return { width: img.naturalWidth, height: img.naturalHeight };
  return { width: 16, height: 9 };
}

function probeMediaDimensions(srcOrFile, mediaType = "image") {
  return new Promise((resolve) => {
    const isFile = typeof File !== "undefined" && srcOrFile instanceof File;
    const url = isFile ? URL.createObjectURL(srcOrFile) : String(srcOrFile || "");
    if (!url) { resolve(null); return; }
    let settled = false;
    const finish = (dims) => {
      if (settled) return;
      settled = true;
      if (isFile) { try { URL.revokeObjectURL(url); } catch {} }
      resolve(dims);
    };
    const timer = setTimeout(() => finish(null), 1500);
    if (mediaType === "video") {
      const vid = document.createElement("video");
      vid.preload = "metadata";
      vid.muted = true;
      vid.onloadedmetadata = () => {
        clearTimeout(timer);
        finish(vid.videoWidth > 0 && vid.videoHeight > 0 ? { width: vid.videoWidth, height: vid.videoHeight } : null);
      };
      vid.onerror = () => { clearTimeout(timer); finish(null); };
      vid.src = url;
    } else {
      const img = new Image();
      img.onload = () => {
        clearTimeout(timer);
        finish(img.naturalWidth > 0 && img.naturalHeight > 0 ? { width: img.naturalWidth, height: img.naturalHeight } : null);
      };
      img.onerror = () => { clearTimeout(timer); finish(null); };
      img.src = url;
    }
  });
}

async function activateBattlemapAutoOriented(item, fileForProbe = null) {
  if (!item?.src || !activeBoardId) return;
  const saved = item.settings && typeof item.settings === "object" ? item.settings : {};
  let resolvedRot;
  let autoRotated = false;
  if (saved.rotationDeg !== undefined && [0, 90, 180, 270].includes(Number(saved.rotationDeg))) {
    resolvedRot = Number(saved.rotationDeg);
  } else {
    const dims = (item.width && item.height)
      ? { width: item.width, height: item.height }
      : await probeMediaDimensions(fileForProbe || item.src, item.mediaType);
    const table = getActiveTableAspectDimensions();
    resolvedRot = dims ? chooseBestBattlemapRotation(dims.width, dims.height, table.width, table.height) : 0;
    autoRotated = resolvedRot !== 0;
  }
  const resolvedFit = saved.fit || "stretch";
  const resolvedBrightness = saved.brightness ?? snapshot?.battlemap?.brightness ?? 0.78;
  const bmOpts = snapshot?.baseDetectionOptions ?? {};
  lastUploadedBattlemapKey = null;
  const res = await apiJson("/api/platform/battlemap", {
    method: "PUT",
    body: {
      boardId: activeBoardId,
      touchUsed: true,
      battlemap: {
        src: item.src,
        name: item.title || item.name,
        mediaType: item.mediaType,
        playing: true,
        fit: resolvedFit,
        brightness: resolvedBrightness,
        rotationDeg: resolvedRot,
        blackoutBases: bmOpts.blackoutBases !== false,
        blackoutPaddingMm: bmOpts.blackoutPaddingMm ?? 0.8,
      },
    },
  });
  if (res.snapshot) applySnapshot(res.snapshot);
  const label = item.title || item.name;
  setStatus(`Battlemap active: ${label} (${resolvedFit}${autoRotated ? `, auto-rotated ${resolvedRot}°` : ""})`);
  void refreshBattlemapLibrary({ silent: true });
}

async function uploadBattlemapFiles(files, { category = undefined, activateFirst = true } = {}) {
  const fileList = Array.from(files || []).filter(Boolean);
  if (!fileList.length || !activeBoardId) return { items: [] };
  battlemapUploading = true;
  battlemapError = "";
  renderDashboardPanel();
  const allImported = [];
  let firstFileForProbe = null;
  try {
    for (const file of fileList) {
      const qs = new URLSearchParams({ filename: file.name });
      if (category) qs.set("category", category);
      const headers = {
        "Content-Type": file.type || "application/octet-stream",
        "X-Battlemap-Filename": encodeURIComponent(file.name),
      };
      if (category) headers["X-Battlemap-Category"] = encodeURIComponent(category);
      const resp = await fetch(`/api/platform/battlemaps/upload?${qs.toString()}`, {
        method: "POST",
        headers,
        body: file,
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.error || `Upload failed (${resp.status})`);
      const added = Array.isArray(data.items) && data.items.length ? data.items : (data.item ? [data.item] : []);
      if (!allImported.length && added.length && !/\.(?:zip|dd2vtt|uvtt)$/i.test(file.name)) {
        firstFileForProbe = file;
      }
      allImported.push(...added);
    }
    await refreshBattlemapLibrary({ silent: true });
    if (activateFirst && allImported[0]?.src) {
      await activateBattlemapAutoOriented(allImported[0], firstFileForProbe);
    }
    if (allImported.length > 1) {
      setStatus(`Added ${allImported.length} battlemaps to Library.`);
    }
    return { items: allImported, item: allImported[0] || null };
  } catch (err) {
    battlemapError = err?.message || "Battlemap upload failed.";
    setStatus(battlemapError);
    throw err;
  } finally {
    battlemapUploading = false;
    renderDashboardPanel();
  }
}

async function uploadBattlemapFile(file) {
  try {
    await uploadBattlemapFiles([file], { activateFirst: true });
  } catch { /* error already surfaced in battlemapError & status */ }
}

async function setActiveBattlemap(patchOrNull, { persistMapSettings = false } = {}) {
  if (!activeBoardId) return;
  const body = patchOrNull === null
    ? { boardId: activeBoardId, clear: true }
    : {
      boardId: activeBoardId,
      ...(persistMapSettings ? { persistMapSettings: patchOrNull } : {}),
      battlemap: { ...(snapshot?.battlemap ?? {}), ...patchOrNull },
    };
  const res = await apiJson("/api/platform/battlemap", { method: "PUT", body });
  if (res.snapshot) applySnapshot(res.snapshot);
  if (persistMapSettings) void refreshBattlemapLibrary({ silent: true });
}

async function deleteBattlemapFromLibrary(name) {
  if (!name) return;
  const res = await apiJson("/api/platform/battlemaps", {
    method: "DELETE",
    body: { boardId: activeBoardId, name },
  });
  if (res.snapshot) applySnapshot(res.snapshot);
  await refreshBattlemapLibrary();
}

// ---------------------------------------------------------------------------
// Live Camera & Visibility Helpers
// ---------------------------------------------------------------------------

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
        config: { surface: { ...surface, liveCameraFps: clamped } },
      },
    });
    if (res.snapshot) applySnapshot(res.snapshot);
  } catch { /* applied locally */ }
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
        config: { surface: { ...surface, dashboardViewMode: nextMode } },
      },
    });
    if (res.snapshot) applySnapshot(res.snapshot);
  } catch { /* applied locally */ }
}

function detectClassicDashboardContent() {
  const roomSelect = document.getElementById("room-animation-select");
  const insideHost = document.getElementById("inside-global-buttons");
  const outsideHost = document.getElementById("outside-global-buttons");
  const runningList = document.getElementById("running-animations");
  const hasRoomAnims = Boolean(roomSelect && roomSelect.options.length > 0);
  const hasInsideAnims = Boolean(insideHost && insideHost.querySelector("button"));
  const hasOutsideAnims = Boolean(outsideHost && outsideHost.querySelector("button"));
  const hasRunningAnims = Boolean(runningList && runningList.querySelector("button"));
  return { hasRoomAnims, hasInsideAnims, hasOutsideAnims, hasRunningAnims };
}

function shouldDockModularTools() {
  if (!hasDashboardTools()) return false;
  if (activeBoardId === BUILTIN_WARGAME_ID) return true;
  const { hasRoomAnims, hasInsideAnims, hasOutsideAnims } = detectClassicDashboardContent();
  return !hasRoomAnims && !hasInsideAnims && !hasOutsideAnims;
}

function setStatus(msg, { throttle = false } = {}) {
  statusMessage = msg || "";
  if (throttle) {
    const now = performance.now();
    if (now - lastStatusPushAt < 80) return;
    lastStatusPushAt = now;
  }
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

function syncCameraRowLiveTrackSwitch() {
  const liveTrackSwitch = document.getElementById("platform-live-track");
  const liveTrackInd = document.getElementById("platform-live-track-indicator");
  const camEffectsSwitch = document.getElementById("camera-automation-switch");
  const camModelProgress = document.getElementById("camera-model-progress");
  const dockMode = shouldDockModularTools();

  if (dockMode) {
    if (document.body) document.body.dataset.platformCameraMode = "live-track";
    if (camEffectsSwitch) camEffectsSwitch.hidden = true;
    if (camModelProgress) camModelProgress.hidden = true;
    if (liveTrackSwitch) {
      liveTrackSwitch.hidden = false;
      const isOn = Boolean(baseDetectTimer);
      const camReady = hasConnectedCamera();
      const count = snapshot?.detectedBases?.length ?? 0;
      liveTrackSwitch.disabled = !camReady && !isOn;
      liveTrackSwitch.classList.toggle("is-camera-disabled", !camReady && !isOn);
      liveTrackSwitch.setAttribute("aria-checked", isOn ? "true" : "false");
      liveTrackSwitch.title = !camReady && !isOn
        ? CAMERA_REQUIRED_TOOLTIP
        : (isOn
          ? "Figure detection is active (live camera miniature tracking for snapping & optional battlemap cutout) — click to turn off."
          : "Detect miniatures on the table via camera for tool snapping and battlemap figure cutout.");
      if (liveTrackInd) {
        liveTrackInd.textContent = !camReady && !isOn
          ? "No camera"
          : ((baseDetectBusy && !isOn)
            ? "Scanning…"
            : (isOn ? (count > 0 ? `On (${count})` : "On") : "Off"));
      }
    }
  } else {
    if (document.body?.dataset?.platformCameraMode === "live-track") {
      delete document.body.dataset.platformCameraMode;
    }
    if (liveTrackSwitch) liveTrackSwitch.hidden = true;
    if (camEffectsSwitch) camEffectsSwitch.hidden = false;
  }
}

function syncBuiltinWargameBoardGuards() {
  const selBoard = activeBoardId || document.getElementById("board-select")?.value || "";
  const isWargame = selBoard === BUILTIN_WARGAME_ID;
  const delBtn = document.getElementById("board-delete-current");
  if (delBtn) {
    delBtn.hidden = isWargame;
    if (isWargame) delBtn.disabled = true;
  }
  const expBtn = document.getElementById("bundle-export-board");
  if (expBtn) {
    expBtn.disabled = isWargame;
    expBtn.title = isWargame ? "Built-in Wargame / RPG mode cannot be exported." : "";
  }
}

function isTouchDrawingActive() {
  return Boolean(
    freehandPoints ||
    fxBrushPoints ||
    cutoutBrushPoints ||
    fogDragStart ||
    aimingStampStart ||
    rulerDragStart ||
    erasingStroke ||
    draggingStampId,
  );
}

function isStageToolActive() {
  return Boolean(hasDashboardTools() && (activeTool !== "none" || isTouchDrawingActive()));
}

function syncTouchStageLock() {
  if (typeof document === "undefined" || !document.body) return;
  const active = isStageToolActive();
  if (active) document.body.dataset.platformTouchStage = "1";
  else delete document.body.dataset.platformTouchStage;
  const prevDockMode = document.body.dataset.platformWargameMode === "1";
  const dockMode = shouldDockModularTools();
  if (dockMode) document.body.dataset.platformWargameMode = "1";
  else delete document.body.dataset.platformWargameMode;
  if (prevDockMode !== dockMode) {
    try { window.TT_BEAMER_RUNTIME_RUNTIME_CONTROLS?.syncSettingsSubtabVisibility?.(); } catch {}
  }
  if (mobileStageSize === "tall") document.body.dataset.platformStageSize = "tall";
  else delete document.body.dataset.platformStageSize;
  const inAlign = document.body.classList.contains("align-mode");
  const fsActive = Boolean(mobileFullscreenStage && !isOutputOrSsrPage() && !inAlign);
  const classicFs = Boolean(fsActive && !(hasDashboardTools() && shouldDockModularTools()));
  document.body.classList.toggle("platform-mobile-fullscreen-stage", fsActive);
  document.body.classList.toggle("platform-fs-classic-board", classicFs);
  if (!fsActive) {
    document.body.classList.remove("platform-fs-no-dock");
  }
}

function setMobileFullscreenStage(enabled) {
  const inAlign = typeof document !== "undefined" && document.body?.classList.contains("align-mode");
  const next = Boolean(enabled) && !isOutputOrSsrPage() && !inAlign;
  if (mobileFullscreenStage === next) return;
  mobileFullscreenStage = next;
  cachedStageRect = null;
  syncTouchStageLock();
  renderMobileStageChrome();
  // Trigger a resize event so stage canvas / zoom geometry refreshes cleanly
  try { window.dispatchEvent(new Event("resize")); } catch {}
}

function setMobileStageSize(nextSize) {
  const clean = nextSize === "tall" ? "tall" : "normal";
  if (mobileStageSize === clean) return;
  mobileStageSize = clean;
  cachedStageRect = null;
  syncTouchStageLock();
  renderMobileStageChrome();
  try { window.dispatchEvent(new Event("resize")); } catch {}
}

function renderMobileStageChrome() {
  if (typeof document === "undefined") return;
  const area = document.querySelector(".projection-area");
  if (!area) return;

  let chrome = document.getElementById("platform-stage-chrome");
  let fsTop = document.getElementById("platform-fs-top-bar");
  let fsDock = document.getElementById("platform-fs-dock");

  // Never show Dashboard stage chrome / Fullscreen buttons on /output/ or /ssr projector views or during Align Mode!
  const inAlign = document.body?.classList.contains("align-mode");
  if (isOutputOrSsrPage() || inAlign) {
    if (mobileFullscreenStage) {
      mobileFullscreenStage = false;
      syncTouchStageLock();
    }
    chrome?.remove();
    fsTop?.remove();
    fsDock?.remove();
    return;
  }

  const isModularBoard = hasDashboardTools() && shouldDockModularTools();

  const stopStageBubble = (el) => {
    for (const evt of ["pointerdown", "pointermove", "pointerup", "touchstart", "mousedown", "click"]) {
      el.addEventListener(evt, (e) => e.stopPropagation());
    }
  };

  // 1. Compact Floating Stage Size / Fullscreen Pill (top-right of .projection-area on ALL boards!)
  if (!chrome) {
    chrome = document.createElement("div");
    chrome.id = "platform-stage-chrome";
    chrome.className = "platform-stage-chrome";
    stopStageBubble(chrome);
    area.append(chrome);
  }
  chrome.hidden = mobileFullscreenStage;
  if (!mobileFullscreenStage) {
    chrome.replaceChildren();
    const sizeBtn = document.createElement("button");
    sizeBtn.id = "platform-stage-size-btn";
    sizeBtn.type = "button";
    sizeBtn.className = mobileStageSize === "tall" ? "platform-stage-pill is-active" : "platform-stage-pill";
    sizeBtn.textContent = mobileStageSize === "tall" ? "Compact" : "Larger";
    sizeBtn.title = mobileStageSize === "tall" ? "Return board to compact height" : "Make board larger on mobile";
    sizeBtn.addEventListener("click", () => setMobileStageSize(mobileStageSize === "tall" ? "normal" : "tall"));

    const fsBtn = document.createElement("button");
    fsBtn.id = "platform-stage-fullscreen-btn";
    fsBtn.type = "button";
    fsBtn.className = "platform-stage-pill is-primary";
    const ic = createToolIconSvg("expand", "platform-chip-icon");
    if (ic) fsBtn.append(ic);
    fsBtn.append(document.createTextNode("Fullscreen"));
    fsBtn.title = isModularBoard ? "Expand board to fullscreen drawing mode" : "Expand board to fullscreen view (Esc to exit)";
    fsBtn.addEventListener("click", () => setMobileFullscreenStage(true));

    chrome.append(sizeBtn, fsBtn);
  }

  // 2. Fullscreen Mode Bars (ONLY rendered when fullscreen mode is active)
  if (!mobileFullscreenStage) {
    fsTop?.remove();
    fsDock?.remove();
    document.body.classList.remove("platform-fs-no-dock");
    return;
  }

  if (!fsTop) {
    fsTop = document.createElement("div");
    fsTop.id = "platform-fs-top-bar";
    fsTop.className = "platform-fs-top-bar";
    stopStageBubble(fsTop);
    area.append(fsTop);
  }
  fsTop.replaceChildren();

  // 2A. Classic Board Game Fullscreen Mode (Nemesis, Frostpunk, etc. — Desktop & Mobile!)
  if (!isModularBoard) {
    const boardSel = document.getElementById("board-select");
    const boardTitle = boardSel?.selectedOptions?.[0]?.textContent?.trim() || "Board";
    const qToggle = document.getElementById("quick-mode-toggle");
    const qClear = document.getElementById("quick-mode-clear");
    const qOff = document.getElementById("quick-mode-off");
    const qPanel = document.getElementById("quick-mode-panel");
    const qPicker = document.getElementById("quick-mode-animation-picker");
    const stopAllBtn = document.getElementById("stop-all");

    const curQuickMode = qClear?.getAttribute("aria-selected") === "true"
      ? "clear"
      : (qOff?.getAttribute("aria-selected") === "true" ? "off" : "toggle");
    const pickerBtns = qPicker ? Array.from(qPicker.querySelectorAll("button")) : [];
    const selectedAnimBtn = pickerBtns.find(b => b.classList.contains("is-selected") || b.getAttribute("aria-selected") === "true") || null;

    const modePill = document.createElement("span");
    modePill.className = curQuickMode === "off" ? "platform-fs-mode-badge" : "platform-fs-mode-badge is-active";
    if (curQuickMode === "clear") {
      modePill.textContent = `${boardTitle} · Clear room`;
    } else if (curQuickMode === "toggle" && selectedAnimBtn) {
      modePill.textContent = `${boardTitle} · ${selectedAnimBtn.textContent.trim()}`;
    } else {
      modePill.textContent = boardTitle;
    }

    const topActions = document.createElement("div");
    topActions.className = "platform-fs-top-actions";

    const hasRunning = detectClassicDashboardContent().hasRunningAnims;
    if (stopAllBtn && hasRunning) {
      const fsClearAll = document.createElement("button");
      fsClearAll.id = "platform-fs-clear-all-btn";
      fsClearAll.type = "button";
      fsClearAll.className = "platform-stage-pill";
      fsClearAll.textContent = "Clear All";
      fsClearAll.title = "Stop all running animations";
      fsClearAll.addEventListener("click", () => {
        stopAllBtn.click();
        setTimeout(() => renderMobileStageChrome(), 60);
      });
      topActions.append(fsClearAll);
    }

    const fsExit = document.createElement("button");
    fsExit.id = "platform-fs-exit-btn";
    fsExit.type = "button";
    fsExit.className = "platform-stage-pill is-primary";
    const shrinkIc = createToolIconSvg("shrink", "platform-chip-icon");
    if (shrinkIc) fsExit.append(shrinkIc);
    fsExit.append(document.createTextNode("Done"));
    fsExit.title = "Exit fullscreen (Esc)";
    fsExit.addEventListener("click", () => setMobileFullscreenStage(false));

    topActions.append(fsExit);
    fsTop.append(modePill, topActions);

    const hasQuickPanel = Boolean(qPanel && !qPanel.hidden && (qToggle || pickerBtns.length > 0));
    if (!hasQuickPanel) {
      fsDock?.remove();
      if (!document.body.classList.contains("platform-fs-no-dock")) {
        document.body.classList.add("platform-fs-no-dock");
      }
      return;
    }
    if (document.body.classList.contains("platform-fs-no-dock")) {
      document.body.classList.remove("platform-fs-no-dock");
    }

    if (!fsDock) {
      fsDock = document.createElement("div");
      fsDock.id = "platform-fs-dock";
      fsDock.className = "platform-fs-dock is-classic";
      stopStageBubble(fsDock);
      area.append(fsDock);
    } else {
      fsDock.className = "platform-fs-dock is-classic";
    }
    fsDock.replaceChildren();

    const strip = document.createElement("div");
    strip.className = "platform-fs-subrow platform-fs-classic-row";

    for (const [mId, mLbl, srcBtn] of [
      ["toggle", "Toggle", qToggle],
      ["clear", "Clear", qClear],
      ["off", "Select", qOff],
    ]) {
      if (!srcBtn) continue;
      const b = document.createElement("button");
      b.type = "button";
      b.dataset.fsQuickMode = mId;
      b.className = curQuickMode === mId ? "platform-fs-chip is-active" : "platform-fs-chip";
      b.textContent = mLbl;
      b.addEventListener("click", () => {
        srcBtn.click();
        requestAnimationFrame(() => renderMobileStageChrome());
      });
      strip.append(b);
    }

    if (curQuickMode === "toggle" && pickerBtns.length > 0) {
      const div = document.createElement("span");
      div.className = "platform-fs-divider";
      div.setAttribute("aria-hidden", "true");
      strip.append(div);

      for (const srcPill of pickerBtns) {
        const isSel = srcPill.classList.contains("is-selected") || srcPill.getAttribute("aria-selected") === "true";
        const pb = document.createElement("button");
        pb.type = "button";
        pb.dataset.fsQuickAnim = srcPill.dataset.animationId || "";
        pb.className = isSel ? "platform-fs-chip is-active" : "platform-fs-chip";
        pb.textContent = srcPill.textContent.trim();
        pb.title = srcPill.title || pb.textContent;
        pb.addEventListener("click", () => {
          srcPill.click();
          requestAnimationFrame(() => renderMobileStageChrome());
        });
        strip.append(pb);
      }
    }

    fsDock.append(strip);
    return;
  }

  if (document.body.classList.contains("platform-fs-no-dock")) {
    document.body.classList.remove("platform-fs-no-dock");
  }

  const undoMgr = window.TT_BEAMER_DASHBOARD_UNDO;
  const activeCard = PRIMARY_TOOL_CARDS.find(c => c.id === activeTool);
  const modePill = document.createElement("span");
  modePill.className = activeTool === "none" ? "platform-fs-mode-badge" : "platform-fs-mode-badge is-active";
  modePill.textContent = activeCard ? activeCard.label : "Pan & Move";

  const topActions = document.createElement("div");
  topActions.className = "platform-fs-top-actions";

  const fsUndo = document.createElement("button");
  fsUndo.id = "platform-fs-undo-btn";
  fsUndo.type = "button";
  fsUndo.className = "platform-stage-pill";
  fsUndo.textContent = "↩ Undo";
  fsUndo.disabled = !undoMgr?.canUndo?.();
  fsUndo.addEventListener("click", () => void undoMgr?.undo?.());

  const fsRedo = document.createElement("button");
  fsRedo.id = "platform-fs-redo-btn";
  fsRedo.type = "button";
  fsRedo.className = "platform-stage-pill";
  fsRedo.textContent = "↪ Redo";
  fsRedo.disabled = !undoMgr?.canRedo?.();
  fsRedo.addEventListener("click", () => void undoMgr?.redo?.());

  const fsExit = document.createElement("button");
  fsExit.id = "platform-fs-exit-btn";
  fsExit.type = "button";
  fsExit.className = "platform-stage-pill is-primary";
  const shrinkIc = createToolIconSvg("shrink", "platform-chip-icon");
  if (shrinkIc) fsExit.append(shrinkIc);
  fsExit.append(document.createTextNode("Done"));
  fsExit.addEventListener("click", () => setMobileFullscreenStage(false));

  topActions.append(fsUndo, fsRedo, fsExit);
  fsTop.append(modePill, topActions);

  if (!fsDock) {
    fsDock = document.createElement("div");
    fsDock.id = "platform-fs-dock";
    fsDock.className = "platform-fs-dock";
    stopStageBubble(fsDock);
    area.append(fsDock);
  } else {
    fsDock.className = "platform-fs-dock";
  }
  fsDock.replaceChildren();

  // Contextual compact sub-strip in Fullscreen mode (Draw subtools + width + colors OR Fog controls OR Colors)
  if (activeTool !== "none") {
    const subStrip = document.createElement("div");
    subStrip.className = "platform-fs-subrow";

    if (activeTool === "draw") {
      for (const sub of DRAW_SUBTOOLS) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = selectedDrawMode === sub.id ? "platform-fs-chip is-active" : "platform-fs-chip";
        b.textContent = sub.label;
        b.addEventListener("click", () => {
          selectedDrawMode = sub.id;
          window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewEraserCursor?.(null);
          renderDashboardPanel();
        });
        subStrip.append(b);
      }
      for (const dp of DRAW_WIDTH_PRESETS) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = selectedDrawWidthPx === dp.px ? "platform-fs-chip is-active" : "platform-fs-chip";
        b.textContent = dp.label[0];
        b.title = dp.label;
        b.addEventListener("click", () => {
          selectedDrawWidthPx = dp.px;
          renderDashboardPanel();
        });
        subStrip.append(b);
      }
    } else if (activeTool === "fx") {
      for (const [mId, mLbl] of [["paint", "Paint"], ["erase", "Eraser"]]) {
        const mb = document.createElement("button");
        mb.type = "button";
        mb.className = selectedFxMode === mId ? "platform-fs-chip is-active" : "platform-fs-chip";
        mb.textContent = mLbl;
        mb.addEventListener("click", () => {
          selectedFxMode = mId;
          renderDashboardPanel();
        });
        subStrip.append(mb);
      }
      if (selectedFxMode !== "erase") {
        const fxList = getEnabledBrushAnimations();
        const curFx = getSelectedBrushAnimation();
        for (const item of fxList.slice(0, 8)) {
          const b = document.createElement("button");
          b.type = "button";
          b.className = curFx?.id === item.id ? "platform-fs-chip is-active" : "platform-fs-chip";
          const dot = document.createElement("span");
          dot.className = "platform-chip-dot";
          dot.style.backgroundColor = item.color || "#ff6b1a";
          b.append(dot, document.createTextNode(item.name.split(" / ")[0]));
          b.addEventListener("click", () => {
            selectedFxMode = "paint";
            selectedFxAnimId = item.id;
            renderDashboardPanel();
          });
          subStrip.append(b);
        }
      }
      for (const sz of [1, 3, 5, 8]) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = Math.abs(selectedFxBrushSizeIn - sz) < 0.2 ? "platform-fs-chip is-active" : "platform-fs-chip";
        b.textContent = `${sz}"`;
        b.addEventListener("click", () => {
          selectedFxBrushSizeIn = sz;
          renderDashboardPanel();
        });
        subStrip.append(b);
      }
    } else if (activeTool === "erase") {
      for (const sz of ERASE_SIZE_PRESETS_IN) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = Math.abs(selectedEraseSizeIn - sz) < 0.25 ? "platform-fs-chip is-active" : "platform-fs-chip";
        b.textContent = `${sz}"`;
        b.addEventListener("click", () => {
          selectedEraseSizeIn = sz;
          renderDashboardPanel();
        });
        subStrip.append(b);
      }
    } else if (activeTool === "fog") {
      const fog = snapshot?.fogOfWar ?? { enabled: false };
      const patchFog = async (patch) => {
        const res = await apiJson("/api/platform/fog", {
          method: "PUT",
          body: { boardId: activeBoardId, fogOfWar: patch },
        });
        if (res.snapshot) applySnapshot(res.snapshot);
      };
      const tog = document.createElement("button");
      tog.type = "button";
      tog.className = fog.enabled ? "platform-fs-chip is-active" : "platform-fs-chip";
      tog.textContent = fog.enabled ? "Fog: On" : "Fog: Off";
      tog.addEventListener("click", () => void patchFog({ enabled: !fog.enabled }));
      subStrip.append(tog);
      for (const [mId, mLbl] of [["reveal", "Reveal"], ["hide", "Hide"]]) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = selectedFogMode === mId ? "platform-fs-chip is-active" : "platform-fs-chip";
        b.textContent = mLbl;
        b.addEventListener("click", () => { selectedFogMode = mId; renderDashboardPanel(); });
        subStrip.append(b);
      }
      for (const [sId, sLbl] of [["rect", "Rect"], ["circle", "Circle"]]) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = selectedFogShape === sId ? "platform-fs-chip is-active" : "platform-fs-chip";
        b.textContent = sLbl;
        b.addEventListener("click", () => { selectedFogShape = sId; renderDashboardPanel(); });
        subStrip.append(b);
      }
    } else if (activeTool === "radius") {
      const rUnit = getSelectedRadiusUnit();
      for (const uo of RADIUS_UNIT_OPTIONS) {
        const ub = document.createElement("button");
        ub.type = "button";
        ub.className = rUnit === uo.id ? "platform-fs-chip is-active" : "platform-fs-chip";
        ub.textContent = uo.id;
        ub.addEventListener("click", () => {
          setSelectedRadiusUnit(uo.id);
          renderDashboardPanel();
        });
        subStrip.append(ub);
      }
      const presets = rUnit === "cm" ? RADIUS_PRESETS_CM : RADIUS_PRESETS_IN;
      for (const rVal of presets) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = Math.abs(selectedRadiusValue - rVal) < 0.05 ? "platform-fs-chip is-active" : "platform-fs-chip";
        b.textContent = formatRadiusValue(rVal, rUnit);
        b.addEventListener("click", () => {
          selectedRadiusValue = rVal;
          renderDashboardPanel();
        });
        subStrip.append(b);
      }
    } else if (activeTool === "cutout") {
      for (const [sId, sLbl] of [["rect", "Rect"], ["brush", "Brush"]]) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = selectedCutoutShape === sId ? "platform-fs-chip is-active" : "platform-fs-chip";
        b.textContent = sLbl;
        b.addEventListener("click", () => {
          selectedCutoutShape = sId;
          window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewEraserCursor?.(null);
          renderDashboardPanel();
        });
        subStrip.append(b);
      }
      if (selectedCutoutShape === "brush") {
        for (const sz of [1, 2.5, 5, 8]) {
          const b = document.createElement("button");
          b.type = "button";
          b.className = Math.abs(selectedCutoutBrushSizeIn - sz) < 0.25 ? "platform-fs-chip is-active" : "platform-fs-chip";
          b.textContent = `${sz}"`;
          b.addEventListener("click", () => {
            selectedCutoutBrushSizeIn = sz;
            renderDashboardPanel();
          });
          subStrip.append(b);
        }
      }
    }

    if (activeTool !== "fog" && activeTool !== "fx" && activeTool !== "erase" && activeTool !== "cutout" && !(activeTool === "draw" && selectedDrawMode === "eraser")) {
      const colorsWrap = document.createElement("div");
      colorsWrap.className = "platform-fs-colors";
      for (const sw of COLOR_SWATCHES) {
        const dot = document.createElement("button");
        dot.type = "button";
        dot.className = selectedColor?.toLowerCase() === sw.hex.toLowerCase() ? "platform-color-swatch is-active" : "platform-color-swatch";
        dot.style.backgroundColor = sw.hex;
        dot.title = sw.label;
        dot.setAttribute("aria-label", sw.label);
        dot.addEventListener("click", () => {
          selectedColor = sw.hex;
          renderDashboardPanel();
        });
        colorsWrap.append(dot);
      }
      subStrip.append(colorsWrap);
    }

    if (subStrip.childElementCount > 0) fsDock.append(subStrip);
  }

  // Main scrollable 1-tap Tool Strip
  const toolStrip = document.createElement("div");
  toolStrip.className = "platform-fs-tools";

  const moveBtn = document.createElement("button");
  moveBtn.type = "button";
  moveBtn.dataset.fsToolId = "none";
  moveBtn.className = activeTool === "none" ? "platform-fs-tool-btn is-active" : "platform-fs-tool-btn";
  const mIc = createToolIconSvg("move", "platform-chip-icon");
  if (mIc) moveBtn.append(mIc);
  moveBtn.append(document.createTextNode("Pan"));
  moveBtn.addEventListener("click", () => {
    clearPendingMeasure();
    activeTool = "none";
    syncTouchStageLock();
    renderDashboardPanel();
  });
  toolStrip.append(moveBtn);

  for (const card of PRIMARY_TOOL_CARDS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.dataset.fsToolId = card.id;
    btn.className = activeTool === card.id ? "platform-fs-tool-btn is-active" : "platform-fs-tool-btn";
    const ic = createToolIconSvg(card.id, "platform-chip-icon");
    if (ic) btn.append(ic);
    btn.append(document.createTextNode(card.label.split(" / ")[0]));
    btn.addEventListener("click", () => {
      clearPendingMeasure();
      activeTool = activeTool === card.id ? "none" : card.id;
      syncTouchStageLock();
      renderDashboardPanel();
    });
    toolStrip.append(btn);
  }
  fsDock.append(toolStrip);
}

function syncDashboardToolButtonVisibility() {
  const btn = document.getElementById("dashboard-platform-tools-button");
  const drawer = document.getElementById("dashboard-platform-tools");
  const dock = document.getElementById("dashboard-modular-tools-dock");
  const inSettings = document.getElementById("control-panel")?.dataset?.activeView === "settings";
  const visible = hasDashboardTools();
  const dockMode = shouldDockModularTools();
  const { hasRoomAnims, hasInsideAnims, hasOutsideAnims, hasRunningAnims } = detectClassicDashboardContent();
  syncCameraRowLiveTrackSwitch();
  syncBuiltinWargameBoardGuards();

  const setModularHidden = (id, shouldHide) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.toggle("modular-panel-hidden", Boolean(shouldHide));
  };
  const isBuiltinWargame = activeBoardId === BUILTIN_WARGAME_ID;
  setModularHidden("quick-mode-panel", dockMode && (isBuiltinWargame || !hasRoomAnims));
  setModularHidden("room-animation-panel", dockMode && (isBuiltinWargame || !hasRoomAnims));
  setModularHidden("inside-global-panel", dockMode && (isBuiltinWargame || !hasInsideAnims));
  setModularHidden("outside-global-panel", dockMode && (isBuiltinWargame || !hasOutsideAnims));
  setModularHidden("running-overview-panel", dockMode && (isBuiltinWargame || (!hasRunningAnims && !hasRoomAnims && !hasInsideAnims && !hasOutsideAnims)));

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
  const reqSeq = ++snapshotRequestSeq;
  try {
    const query = boardId ? `?boardId=${encodeURIComponent(boardId)}` : "";
    const data = await apiJson(`/api/platform/state${query}`);
    if (reqSeq !== snapshotRequestSeq) return;
    if (boardId && activeBoardId && boardId !== activeBoardId) return;
    if (data?.snapshot) applySnapshot(data.snapshot);
  } catch (err) {
    console.warn("[platform-controls] state load failed:", err?.message || err);
  }
}

// ---------------------------------------------------------------------------
// 1. Modular Dashboard Wargame / Tabletop Tools (Always-open Dock OR Hybrid Drawer)
// ---------------------------------------------------------------------------

function formatLiveCameraStateText(liveOn) {
  if (!hasConnectedCamera()) return "No camera";
  if (!liveOn) return "Off";
  if (!liveCameraState.streaming) return liveCameraState.healing ? "Auto-healing…" : "Waiting…";
  return liveCameraState.measuredFps > 0 ? `Live · ${liveCameraState.measuredFps} fps` : "Live";
}

function bindLiveRangeSlider(rangeEl, valueEl, {
  format = (v) => String(v),
  onOptimistic = null,
  onSync = null,
  throttleMs = 45,
} = {}) {
  let inFlight = false;
  let queuedVal = null;
  let hasQueued = false;
  let throttleTimer = null;
  let lastDispatchedAt = 0;

  const flushSync = async () => {
    if (inFlight || !hasQueued || typeof onSync !== "function") return;
    const val = queuedVal;
    hasQueued = false;
    inFlight = true;
    lastDispatchedAt = performance.now();
    try {
      await onSync(val);
    } catch { /* keep optimistic state */ } finally {
      inFlight = false;
      if (hasQueued) {
        const wait = Math.max(0, throttleMs - (performance.now() - lastDispatchedAt));
        if (wait <= 4) void flushSync();
        else {
          if (throttleTimer) clearTimeout(throttleTimer);
          throttleTimer = setTimeout(() => { throttleTimer = null; void flushSync(); }, wait);
        }
      }
    }
  };

  const scheduleSync = (val, immediate = false) => {
    queuedVal = val;
    hasQueued = true;
    if (throttleTimer) {
      clearTimeout(throttleTimer);
      throttleTimer = null;
    }
    const elapsed = performance.now() - lastDispatchedAt;
    if (immediate || (!inFlight && elapsed >= throttleMs)) {
      void flushSync();
      return;
    }
    if (!inFlight) {
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        void flushSync();
      }, Math.max(8, throttleMs - elapsed));
    }
  };

  const releaseDrag = () => {
    if (activeRangeDrag === rangeEl) {
      activeRangeDrag = null;
      if (deferredRenderAfterDrag) {
        deferredRenderAfterDrag = false;
        renderDashboardPanel();
      }
    }
  };

  rangeEl.addEventListener("pointerdown", (e) => {
    activeRangeDrag = rangeEl;
    try { rangeEl.setPointerCapture(e.pointerId); } catch {}
  });
  rangeEl.addEventListener("pointerup", releaseDrag);
  rangeEl.addEventListener("pointercancel", releaseDrag);
  rangeEl.addEventListener("blur", releaseDrag);

  rangeEl.addEventListener("input", () => {
    const val = Number(rangeEl.value);
    if (!Number.isFinite(val)) return;
    if (valueEl) valueEl.textContent = format(val);
    if (typeof onOptimistic === "function") onOptimistic(val);
    scheduleSync(val, false);
  });

  rangeEl.addEventListener("change", () => {
    const val = Number(rangeEl.value);
    if (!Number.isFinite(val)) return;
    if (valueEl) valueEl.textContent = format(val);
    if (typeof onOptimistic === "function") onOptimistic(val);
    scheduleSync(val, true);
    releaseDrag();
  });
}

function computeDashboardRenderKey(dockMode) {
  const f = activeFeatures();
  const cfg = snapshot?.config;
  const size = cfg?.physicalSize;
  const grid = cfg?.surface?.gridOverlay ?? {};
  const bm = snapshot?.battlemap ?? null;
  const fog = snapshot?.fogOfWar ?? { enabled: false, operations: [] };
  const baseOpts = snapshot?.baseDetectionOptions ?? {};
  const sel = selectedObject ? `${selectedObject.kind}:${selectedObject.id}` : "";
  const rulers = (snapshot?.rulers ?? []).map(r => {
    const d = measureBoardDistance(r.start, r.end, size, r.unit);
    return `${r.id}|${r.label || ""}|${r.color}|${r.unit || ""}|${d.distance.toFixed(1)}`;
  }).join(";");
  const stamps = (snapshot?.stamps ?? []).map(s =>
    `${s.id}|${s.label || s.kind}|${s.color}|${s.radius}|${s.dashed ? 1 : 0}`,
  ).join(";");
  const overlayRooms = (snapshot?.boardOverlayRooms ?? []).map(r => `${r.id}|${r.name}`).join(";");
  const bmLibKey = battlemapLibrary.map(b => `${b.name}|${b.title || ""}|${b.category || ""}|${b.favorite ? 1 : 0}|${b.thumbSrc || ""}|${b.parentId || ""}|${b.versionNumber || 1}|${b.versionLabel || ""}`).join(",");
  const showLiveSwitch = Boolean(f.physicalScale || f.measuringTools || cfg?.surface?.backgroundMode === "camera-snapshot");
  // NOTE: Continuous range-slider numeric values (grid.opacity, grid.offsetX, grid.offsetY,
  // bm.brightness, surface.dashboardBattlemapOpacity, blackoutPaddingMm) are intentionally
  // excluded here and patched in-place by patchDashboardDynamicState() so dragging or
  // arrow-keying ANY slider NEVER tears down the DOM mid-gesture!
  return [
    dockMode ? 1 : 0,
    hasDashboardTools() ? 1 : 0,
    activeBoardId || "",
    activeTool,
    getSelectedMeasureUnit(),
    selectedColor,
    selectedRadiusValue,
    getSelectedRadiusUnit(),
    selectedRadiusDashed ? 1 : 0,
    selectedBoxDashed ? 1 : 0,
    selectedDrawMode,
    selectedDrawWidthPx,
    selectedEraseSizeIn,
    selectedEraseHardness,
    selectedFxMode,
    selectedFxAnimId,
    selectedFxBrushSizeIn,
    selectedFxOpacity,
    selectedFxHardness,
    selectedFxSoftEdge ? 1 : 0,
    (snapshot?.config?.brushAnimations ?? []).map(a => `${a.id}:${a.name}:${a.enabled !== false ? 1 : 0}:${a.color}`).join(","),
    hasConnectedCamera() ? 1 : 0,
    isLiveCameraDisplayActive() ? 1 : 0,
    selectedFogMode,
    selectedFogShape,
    selectedNotePresetId,
    selectedConeLengthIn,
    selectedConeAngleDeg,
    selectedCutoutShape,
    selectedCutoutBrushSizeIn,
    fog.enabled ? 1 : 0,
    fog.softEdge !== false ? 1 : 0,
    fog.dmPeekBattlemap !== false ? 1 : 0,
    fog.effect || "solid",
    fog.operations?.length ?? 0,
    baseDetectTimer ? 1 : 0,
    baseOpts.enabled === true ? 1 : 0,
    snapshot?.detectedBases?.length ?? 0,
    baseModelStatus.available ? 1 : 0,
    baseOpts.snapToBases !== false ? 1 : 0,
    baseOpts.blackoutBases !== false ? 1 : 0,
    snapshot?.deploymentPreset || "none",
    showLiveSwitch ? 1 : 0,
    `${f.physicalScale ? 1 : 0}${f.measuringTools ? 1 : 0}${f.layers ? 1 : 0}${f.terrainOcclusion3d ? 1 : 0}${f.tableHud ? 1 : 0}`,
    size ? `${size.width}x${size.height}${size.unit}` : "",
    `${grid.enabled ? 1 : 0}|${grid.kind || "square"}|${grid.spacing || 1}|${grid.unit || "in"}|${grid.color || ""}`,
    bm ? `${bm.src}|${bm.playing ? 1 : 0}|${bm.fit}|${bm.rotationDeg}|${bm.blackoutBases ? 1 : 0}` : "none",
    bmLibKey,
    battlemapUploading ? 1 : 0,
    battlemapError,
    cfg?.hud?.enabled ? 1 : 0,
    sel,
    rulers,
    stamps,
    overlayRooms,
  ].join("::");
}

function syncRangeValueInPlace(host, rangeId, valId, numericVal, format) {
  const el = host.querySelector(`#${rangeId}`);
  const lbl = host.querySelector(`#${valId}`);
  if (!el || !Number.isFinite(numericVal)) return;
  if (el !== activeRangeDrag && document.activeElement !== el) {
    el.value = String(numericVal);
    if (lbl) lbl.textContent = format(numericVal);
  }
}

function patchDashboardDynamicState() {
  syncCameraRowLiveTrackSwitch();
  syncBuiltinWargameBoardGuards();
  const dockHost = document.getElementById("dashboard-modular-tools-dock");
  const drawerHost = document.getElementById("dashboard-platform-tools");
  const host = (lastDashboardHostId === "dashboard-modular-tools-dock" ? dockHost : drawerHost) || dockHost || drawerHost;
  if (!host || !host.childElementCount) return;

  // 1. Live camera switch, FPS selector & camera-gated controls
  const camConnected = hasConnectedCamera();
  const liveCamActive = isLiveCameraDisplayActive();
  const liveOn = liveCamera.isEnabled();
  const liveSwitch = host.querySelector("#platform-live-camera-switch");
  if (liveSwitch) {
    liveSwitch.setAttribute("aria-checked", (liveOn && camConnected) ? "true" : "false");
    liveSwitch.disabled = !camConnected;
    liveSwitch.classList.toggle("is-camera-disabled", !camConnected);
    liveSwitch.title = !camConnected ? CAMERA_REQUIRED_TOOLTIP : "Stream live tabletop camera behind overlays";
    const dot = liveSwitch.querySelector(".platform-live-dot");
    if (dot) dot.classList.toggle("is-live", Boolean(liveCamActive));
    const st = liveSwitch.querySelector(".platform-live-state");
    if (st) st.textContent = formatLiveCameraStateText(liveOn);
  }
  const fpsSel = host.querySelector("#platform-live-fps-select");
  if (fpsSel) {
    fpsSel.disabled = !liveCamActive;
    fpsSel.classList.toggle("is-camera-disabled", !liveCamActive);
    fpsSel.title = !liveCamActive ? CAMERA_REQUIRED_TOOLTIP : "Target framerate for live tabletop camera";
    if (document.activeElement !== fpsSel) {
      const curFps = String(liveCamera.getTargetFps?.() || getPreferredLiveCameraFps());
      if (fpsSel.value !== curFps) fpsSel.value = curFps;
    }
  }
  const dashOpRange = host.querySelector("#platform-bm-dash-opacity-range");
  if (dashOpRange) {
    dashOpRange.disabled = !liveCamActive;
    const row = dashOpRange.closest(".platform-slider-row");
    row?.classList.toggle("is-camera-disabled", !liveCamActive);
    const tip = liveCamActive
      ? "Blend digital battlemap over Dashboard live camera (0% = live camera only; projector always stays at 100%)"
      : "Requires an active live camera — without a camera the battlemap is always shown directly on the dashboard.";
    dashOpRange.title = tip;
    if (row) row.title = tip;
  }
  const dmPeekBtn = host.querySelector("#platform-fog-dm-peek");
  if (dmPeekBtn) {
    dmPeekBtn.disabled = !liveCamActive;
    dmPeekBtn.classList.toggle("is-camera-disabled", !liveCamActive);
    dmPeekBtn.title = liveCamActive
      ? "Show the digital Battlemap inside unrevealed Fog on Dashboard while revealed areas keep showing live camera"
      : "Requires an active live camera — lets the DM peek at the battlemap under Fog while revealed areas show live camera.";
  }

  // 2. Quickbar Undo / Redo / Delete / Clear states (Dock + Fullscreen top bar)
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
  const fsUndoBtn = document.getElementById("platform-fs-undo-btn");
  if (fsUndoBtn) fsUndoBtn.disabled = !undoMgr?.canUndo?.();
  const fsRedoBtn = document.getElementById("platform-fs-redo-btn");
  if (fsRedoBtn) fsRedoBtn.disabled = !undoMgr?.canRedo?.();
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

  // 3. In-place live slider sync (keeps dragged slider DOM intact while echoing remote updates)
  const grid = snapshot?.config?.surface?.gridOverlay ?? {};
  const bm = snapshot?.battlemap ?? null;
  const dashMapOp = Number(snapshot?.config?.surface?.dashboardBattlemapOpacity ?? 0);
  syncRangeValueInPlace(host, "platform-grid-opacity-range", "platform-grid-opacity-val", Number(grid.opacity ?? 0.28), v => `${Math.round(v * 100)}%`);
  syncRangeValueInPlace(host, "platform-grid-offx-range", "platform-grid-offx-val", Number(grid.offsetX ?? 0), v => `${Math.round(v * 100)}%`);
  syncRangeValueInPlace(host, "platform-grid-offy-range", "platform-grid-offy-val", Number(grid.offsetY ?? 0), v => `${Math.round(v * 100)}%`);
  if (bm?.src) {
    syncRangeValueInPlace(host, "platform-bm-brightness-range", "platform-bm-brightness-val", Number(bm.brightness ?? 0.78), v => `${Math.round(v * 100)}%`);
    syncRangeValueInPlace(host, "platform-bm-dash-opacity-range", "platform-bm-dash-opacity-val", dashMapOp, v => `${Math.round(v * 100)}%`);
  }

  // 4. Scoreboard live counters
  const state = snapshot?.boardState ?? {};
  const roundLbl = host.querySelector("#platform-hud-round-label");
  if (roundLbl) roundLbl.textContent = `Round ${state.round ?? 1}`;
  const vpA = host.querySelector("#platform-hud-vpa");
  if (vpA) vpA.textContent = `Blue: ${state.vpA ?? 0} +1`;
  const vpB = host.querySelector("#platform-hud-vpb");
  if (vpB) vpB.textContent = `Red: ${state.vpB ?? 0} +1`;

  // 5. Status hint
  const statusEl = host.querySelector("#platform-tools-status");
  if (statusEl && statusMessage) {
    statusEl.textContent = statusMessage;
  }
}

function makeColorRow(currentHex, onPick, swatches = COLOR_SWATCHES, labelText = "Color:") {
  const row = document.createElement("div");
  row.className = "platform-color-row";
  if (labelText) {
    const lbl = document.createElement("span");
    lbl.className = "platform-field-hint";
    lbl.textContent = labelText;
    row.append(lbl);
  }
  for (const sw of swatches) {
    const dot = document.createElement("button");
    dot.type = "button";
    dot.className = "platform-color-swatch";
    if (currentHex?.toLowerCase() === sw.hex.toLowerCase()) dot.classList.add("is-active");
    dot.style.backgroundColor = sw.hex;
    dot.title = sw.label;
    dot.setAttribute("aria-label", sw.label);
    dot.addEventListener("click", () => onPick(sw.hex));
    row.append(dot);
  }
  return row;
}

function renderDashboardPanel({ force = false } = {}) {
  syncCameraRowLiveTrackSwitch();
  syncBuiltinWargameBoardGuards();
  syncTouchStageLock();
  renderMobileStageChrome();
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

  if (!battlemapLibraryLoaded) {
    battlemapLibraryLoaded = true;
    void refreshBattlemapLibrary({ silent: true });
  }

  if (!force && activeRangeDrag && host.contains(activeRangeDrag)) {
    deferredRenderAfterDrag = true;
    patchDashboardDynamicState();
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
  const unit = size?.unit || "in";
  const undoMgr = window.TT_BEAMER_DASHBOARD_UNDO;

  // 1. Clean Header Bar (Mode Title + Physical Scale Chip)
  if (dockMode) {
    const header = document.createElement("div");
    header.className = "dashboard-panel-heading platform-dock-header";
    const h2 = document.createElement("h2");
    h2.textContent = activeBoardId === BUILTIN_WARGAME_ID ? "Wargame / RPG" : "Tabletop tools";
    header.append(h2);
    if (size) {
      const badge = document.createElement("span");
      badge.className = "platform-scale-chip";
      badge.textContent = `${size.width} × ${size.height} ${size.unit}`;
      header.append(badge);
    }
    host.append(header);
  }

  // 2. Section 1 — Scene & Battlemap Card (Primary entry point right at top!)
  if (f.physicalScale) {
    ensureBattlemapFileInput();
    const bm = snapshot?.battlemap ?? null;
    const activeLibItem = bm?.src ? (battlemapLibrary.find(it => it.src === bm.src) || null) : null;

    const bmCard = document.createElement("div");
    bmCard.id = "platform-battlemap-card";
    bmCard.className = bm?.src ? "platform-battlemap-card is-active" : "platform-battlemap-card";

    // Direct Drag & Drop onto Battlemap Card
    bmCard.addEventListener("dragover", (ev) => {
      if (!ev.dataTransfer?.types?.includes("Files")) return;
      ev.preventDefault();
      ev.dataTransfer.dropEffect = "copy";
      bmCard.classList.add("is-drag-over");
    });
    bmCard.addEventListener("dragleave", () => bmCard.classList.remove("is-drag-over"));
    bmCard.addEventListener("drop", (ev) => {
      bmCard.classList.remove("is-drag-over");
      const files = Array.from(ev.dataTransfer?.files || []);
      if (!files.length) return;
      ev.preventDefault();
      void uploadBattlemapFiles(files, { activateFirst: true });
    });

    const bmHeader = document.createElement("div");
    bmHeader.className = "platform-bm-card-head";
    const bmTitleWrap = document.createElement("div");
    bmTitleWrap.className = "platform-bm-card-title-wrap";
    const bmTitle = document.createElement("span");
    bmTitle.className = "platform-section-title";
    bmTitle.textContent = "Battlemap";
    const bmCountBadge = document.createElement("span");
    bmCountBadge.className = "platform-drawer-badge";
    const uniqueMapCount = new Set(battlemapLibrary.map(getVersionRootId)).size;
    bmCountBadge.textContent = uniqueMapCount === 1 ? "1 map" : `${uniqueMapCount} maps`;
    bmTitleWrap.append(bmTitle, bmCountBadge);

    const bmStateBadge = document.createElement("span");
    bmStateBadge.className = bm?.src ? "platform-drawer-badge is-on" : "platform-drawer-badge";
    bmStateBadge.textContent = bm?.src
      ? (bm.mediaType === "video" ? (bm.playing === false ? "Video · Paused" : "Video · Live") : "Projected")
      : "No map";
    bmHeader.append(bmTitleWrap, bmStateBadge);
    bmCard.append(bmHeader);

    // Active Battlemap Mini-Preview Banner
    if (bm?.src) {
      const activeStrip = document.createElement("div");
      activeStrip.className = "platform-bm-active-strip";

      const thumbEl = document.createElement("div");
      thumbEl.className = "platform-bm-active-thumb";
      const thumbUrl = activeLibItem?.thumbSrc || (bm.mediaType !== "video" ? bm.src : null);
      if (thumbUrl) {
        const img = document.createElement("img");
        img.src = thumbUrl;
        img.alt = activeLibItem?.title || bm.name || "Active battlemap";
        thumbEl.append(img);
      } else {
        thumbEl.textContent = "▶";
      }

      const infoEl = document.createElement("div");
      infoEl.className = "platform-bm-active-info";
      const nameEl = document.createElement("strong");
      nameEl.textContent = activeLibItem?.title || bm.name || "Active Battlemap";
      nameEl.title = nameEl.textContent;
      const metaEl = document.createElement("span");
      const catLabel = activeLibItem?.category
        ? (battlemapCategories.find(c => c.id === activeLibItem.category)?.label || activeLibItem.category)
        : (bm.mediaType === "video" ? "Video" : "Image");
      metaEl.textContent = `${catLabel} · ${bm.fit || "stretch"}${bm.rotationDeg ? ` · ${bm.rotationDeg}°` : ""}`;
      infoEl.append(nameEl, metaEl);

      const quickCtrl = document.createElement("div");
      quickCtrl.className = "platform-bm-active-actions";
      if (bm.mediaType === "video") {
        const playBtn = document.createElement("button");
        playBtn.id = "platform-battlemap-play-btn";
        playBtn.type = "button";
        playBtn.className = "rd-btn rd-btn-ghost platform-bm-mini-icon";
        playBtn.textContent = bm.playing === false ? "▶" : "⏸";
        playBtn.title = bm.playing === false ? "Play video battlemap" : "Pause video battlemap";
        playBtn.addEventListener("click", () => void setActiveBattlemap({ playing: bm.playing === false }));
        quickCtrl.append(playBtn);
      }
      const clearMapBtn = document.createElement("button");
      clearMapBtn.id = "platform-battlemap-clear-btn";
      clearMapBtn.type = "button";
      clearMapBtn.className = "rd-btn rd-btn-ghost platform-bm-mini-icon";
      clearMapBtn.textContent = "×";
      clearMapBtn.title = "Clear active battlemap";
      clearMapBtn.setAttribute("aria-label", "Clear active battlemap");
      clearMapBtn.addEventListener("click", () => void setActiveBattlemap(null));
      quickCtrl.append(clearMapBtn);

      activeStrip.append(thumbEl, infoEl, quickCtrl);
      bmCard.append(activeStrip);

      // Live 1-click Version Switcher if this battlemap has multiple saved versions!
      const activeVersions = activeLibItem ? getVersionsForItem(battlemapLibrary, activeLibItem) : [];
      if (activeVersions.length > 1) {
        const verBar = document.createElement("div");
        verBar.id = "platform-battlemap-versions";
        verBar.className = "platform-bm-version-strip";
        for (const v of activeVersions) {
          const isCurVer = v.src === bm.src;
          const vb = document.createElement("button");
          vb.type = "button";
          vb.className = isCurVer ? "bm-ver-pill is-active" : "bm-ver-pill";
          const vLbl = v.versionLabel || (!v.parentId ? "Original" : `v${v.versionNumber || 2}`);
          vb.textContent = `v${v.versionNumber || 1} ${vLbl}`;
          vb.title = `Switch live table to "${vLbl}"`;
          vb.addEventListener("click", () => {
            if (!isCurVer) void activateBattlemapAutoOriented(v);
          });
          verBar.append(vb);
        }
        bmCard.append(verBar);
      }
    }

    // Primary Action Row: Single prominent Battlemap Library CTA
    const bmCtaRow = document.createElement("div");
    bmCtaRow.className = "platform-bm-cta-row";

    const openLibBtn = document.createElement("button");
    openLibBtn.id = "platform-battlemap-library-btn";
    openLibBtn.type = "button";
    openLibBtn.className = "rd-btn rd-btn-primary platform-bm-lib-btn";
    openLibBtn.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg><span>Battlemap Library</span>';
    openLibBtn.title = "Open Battlemap Library to upload, browse categories, sort & download free maps";
    openLibBtn.disabled = battlemapUploading;
    openLibBtn.addEventListener("click", () => openBattlemapLibrary({ tab: "local" }));

    bmCtaRow.append(openLibBtn);
    bmCard.append(bmCtaRow);

    if (battlemapError) {
      const errEl = document.createElement("span");
      errEl.className = "platform-field-hint";
      errEl.style.color = "#fca5a5";
      errEl.textContent = battlemapError;
      bmCard.append(errEl);
    }

    // Quick-access visual mini-tiles (up to 4 recently used / favorites, deduplicated per version family!)
    if (battlemapLibrary.length > 0) {
      const sortedAll = filterAndSortBattlemaps(battlemapLibrary, { sortBy: "recent-used" });
      const seenQuickRoots = new Set();
      const recentTiles = [];
      for (const candidate of sortedAll) {
        const rid = getVersionRootId(candidate);
        if (seenQuickRoots.has(rid)) continue;
        seenQuickRoots.add(rid);
        const fam = getVersionsForItem(battlemapLibrary, candidate);
        const activeInFam = bm?.src ? fam.find(v => v.src === bm.src) : null;
        recentTiles.push(activeInFam || fam[0] || candidate);
        if (recentTiles.length >= 4) break;
      }
      const quickStrip = document.createElement("div");
      quickStrip.id = "platform-battlemap-library";
      quickStrip.className = "platform-bm-quick-grid";

      for (const item of recentTiles) {
        const isCurrent = bm?.src === item.src;
        const pickBtn = document.createElement("button");
        pickBtn.type = "button";
        pickBtn.className = isCurrent ? "platform-bm-quick-tile platform-bm-pick is-active" : "platform-bm-quick-tile platform-bm-pick";
        pickBtn.title = `${item.title || item.name}${item.favorite ? " ★" : ""}`;

        const imgBox = document.createElement("span");
        imgBox.className = "platform-bm-quick-thumb";
        if (item.thumbSrc) {
          const img = document.createElement("img");
          img.src = item.thumbSrc;
          img.alt = item.title || item.name;
          img.loading = "lazy";
          imgBox.append(img);
        } else {
          imgBox.textContent = item.mediaType === "video" ? "VID" : "MAP";
        }
        const cap = document.createElement("span");
        cap.className = "platform-bm-quick-label";
        cap.textContent = item.title || item.name;
        pickBtn.append(imgBox, cap);
        pickBtn.addEventListener("click", () => {
          void activateBattlemapAutoOriented(item);
        });
        quickStrip.append(pickBtn);
      }
      bmCard.append(quickStrip);
    } else {
      const dropHint = document.createElement("span");
      dropHint.className = "platform-field-hint platform-bm-drop-hint";
      dropHint.textContent = "Drop images, videos, .zip or .dd2vtt here — or browse free Online Libraries.";
      bmCard.append(dropHint);
    }

    // Attached Collapsible Display & Masking Controls Drawer
    const bmDet = document.createElement("details");
    bmDet.id = "platform-battlemap-drawer";
    bmDet.className = "platform-drawer-card platform-bm-settings-drawer";
    if (battlemapDrawerOpen) bmDet.open = true;
    bmDet.addEventListener("toggle", () => {
      if (bmDet.open === battlemapDrawerOpen) return;
      battlemapDrawerOpen = bmDet.open;
      if (bmDet.open) void refreshBattlemapLibrary({ silent: true });
    });

    const bmSum = document.createElement("summary");
    const bmSumTitle = document.createElement("span");
    bmSumTitle.textContent = "Map display";
    const bmSumBadge = document.createElement("span");
    bmSumBadge.className = bm?.src ? "platform-drawer-badge is-on" : "platform-drawer-badge";
    bmSumBadge.textContent = bm?.src ? `${Math.round((bm.brightness ?? 0.78) * 100)}% · ${bm.fit || "stretch"}` : "Options";
    bmSum.append(bmSumTitle, bmSumBadge);

    const bmBody = document.createElement("div");
    bmBody.className = "platform-drawer-body";

    if (bm?.src) {
      const fitRow = document.createElement("div");
      fitRow.className = "platform-compact-chips";
      for (const [fId, fLbl] of [["stretch", "Stretch"], ["cover", "Cover"], ["contain", "Contain"]]) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = (bm.fit || "stretch") === fId ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
        b.textContent = fLbl;
        b.addEventListener("click", () => {
          lastUploadedBattlemapKey = null;
          void setActiveBattlemap({ fit: fId }, { persistMapSettings: true });
        });
        fitRow.append(b);
      }
      const rotBtn = document.createElement("button");
      rotBtn.type = "button";
      rotBtn.className = "rd-btn rd-btn-ghost";
      rotBtn.textContent = `↻ ${bm.rotationDeg || 0}°`;
      rotBtn.title = "Rotate battlemap 90° (remembered per map)";
      rotBtn.addEventListener("click", () => {
        lastUploadedBattlemapKey = null;
        void setActiveBattlemap({ rotationDeg: ((Number(bm.rotationDeg) || 0) + 90) % 360 }, { persistMapSettings: true });
      });
      fitRow.append(rotBtn);
      bmBody.append(fitRow);

      if (activeLibItem?.settings?.gridCols && size?.width > 0) {
        const matchRow = document.createElement("div");
        matchRow.className = "platform-compact-chips";
        const cols = activeLibItem.settings.gridCols;
        const rows = activeLibItem.settings.gridRows || "";
        const matchBtn = document.createElement("button");
        matchBtn.type = "button";
        matchBtn.className = "rd-btn rd-btn-ghost";
        matchBtn.textContent = `Match UVTT grid (${cols}${rows ? `×${rows}` : ""})`;
        matchBtn.title = "Align table grid cell spacing to the embedded Universal VTT grid dimensions";
        matchBtn.addEventListener("click", async () => {
          const rot90 = bm.rotationDeg === 90 || bm.rotationDeg === 270;
          const denom = rot90 && rows ? rows : cols;
          const spacing = Number((size.width / denom).toFixed(2));
          if (!(spacing >= 0.25)) return;
          const latestSurface = snapshot?.config?.surface ?? {};
          const latestGrid = latestSurface.gridOverlay ?? {};
          const res = await apiJson("/api/platform/config", {
            method: "PUT",
            body: {
              boardId: activeBoardId,
              config: {
                surface: {
                  ...latestSurface,
                  gridOverlay: {
                    ...latestGrid,
                    enabled: true,
                    kind: "square",
                    spacing,
                    unit: size.unit || "in",
                    showOnProjector: true,
                    showOnDashboard: true,
                  },
                },
              },
            },
          });
          if (res.snapshot) applySnapshot(res.snapshot);
          setStatus(`Matched grid to UVTT map (${spacing} ${size.unit || "in"} per square).`);
        });
        matchRow.append(matchBtn);
        bmBody.append(matchRow);
      }

      const brRow = document.createElement("div");
      brRow.className = "platform-slider-row";
      const brVal = document.createElement("span");
      brVal.id = "platform-bm-brightness-val";
      brVal.textContent = `${Math.round((bm.brightness ?? 0.78) * 100)}%`;
      const brRange = document.createElement("input");
      brRange.id = "platform-bm-brightness-range";
      Object.assign(brRange, { type: "range", min: "0.15", max: "1.25", step: "0.02", value: String(bm.brightness ?? 0.78) });
      bindLiveRangeSlider(brRange, brVal, {
        format: v => `${Math.round(v * 100)}%`,
        onOptimistic: v => {
          if (snapshot?.battlemap) {
            snapshot.battlemap.brightness = v;
            window.TT_BEAMER_PLATFORM_OVERLAY?.setSnapshot(snapshot);
          }
        },
        onSync: v => setActiveBattlemap({ brightness: v }, { persistMapSettings: true }),
      });
      brRow.append(document.createTextNode("Brightness"), brRange, brVal);
      bmBody.append(brRow);

      const dashMapOp = Number(snapshot?.config?.surface?.dashboardBattlemapOpacity ?? 0);
      const liveCamActive = isLiveCameraDisplayActive();
      const dashOpTip = liveCamActive
        ? "Blend digital battlemap over Dashboard live camera (0% = live camera only; projector always stays at 100%)"
        : "Requires an active live camera — without a camera the battlemap is always shown directly on the dashboard.";
      const dashOpRow = document.createElement("div");
      dashOpRow.className = liveCamActive ? "platform-slider-row" : "platform-slider-row is-camera-disabled";
      dashOpRow.title = dashOpTip;
      const dashOpVal = document.createElement("span");
      dashOpVal.id = "platform-bm-dash-opacity-val";
      dashOpVal.textContent = `${Math.round(dashMapOp * 100)}%`;
      const dashOpRange = document.createElement("input");
      dashOpRange.id = "platform-bm-dash-opacity-range";
      dashOpRange.title = dashOpTip;
      dashOpRange.disabled = !liveCamActive;
      Object.assign(dashOpRange, { type: "range", min: "0", max: "1", step: "0.02", value: String(dashMapOp) });
      bindLiveRangeSlider(dashOpRange, dashOpVal, {
        format: v => `${Math.round(v * 100)}%`,
        onOptimistic: v => {
          if (snapshot?.config?.surface) {
            snapshot.config.surface.dashboardBattlemapOpacity = v;
            window.TT_BEAMER_PLATFORM_OVERLAY?.setSnapshot(snapshot);
          }
        },
        onSync: async v => {
          const latestSurface = snapshot?.config?.surface ?? {};
          const res = await apiJson("/api/platform/config", {
            method: "PUT",
            body: { boardId: activeBoardId, config: { surface: { ...latestSurface, dashboardBattlemapOpacity: v } } },
          });
          if (res.snapshot) applySnapshot(res.snapshot);
        },
      });
      dashOpRow.append(document.createTextNode("Dashboard map"), dashOpRange, dashOpVal);
      bmBody.append(dashOpRow);

      // Dedicated Map Display toggle: whether detected figures should be cut out (masked black) from the projected battlemap (Default: On)
      // Greyed out & disabled whenever Figure detection above is OFF!
      const bmBaseOpts = snapshot?.baseDetectionOptions ?? { enabled: false, blackoutBases: true };
      const figDetectOn = Boolean(baseDetectTimer || bmBaseOpts.enabled === true);
      const maskFigsOn = bm.blackoutBases !== false && bmBaseOpts.blackoutBases !== false;
      const maskRow = document.createElement("div");
      maskRow.className = "platform-compact-chips";
      const maskWrap = document.createElement("span");
      maskWrap.className = "platform-tooltip-wrap";
      const maskTip = figDetectOn
        ? "Cut out detected physical figures (black silhouette mask) from the projected Battlemap so projector light never hits minis (default: On)"
        : "Requires Figure detection to be enabled above (disabled while Figure detection is Off).";
      maskWrap.title = maskTip;
      const maskSwitch = document.createElement("button");
      maskSwitch.id = "platform-bm-mask-figures-toggle";
      maskSwitch.type = "button";
      maskSwitch.setAttribute("role", "switch");
      maskSwitch.setAttribute("aria-checked", maskFigsOn ? "true" : "false");
      maskSwitch.disabled = !figDetectOn;
      maskSwitch.className = `${maskFigsOn ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost"}${figDetectOn ? "" : " is-camera-disabled"}`;
      maskSwitch.textContent = maskFigsOn ? "Cut out figures: On" : "Cut out figures: Off";
      maskSwitch.title = maskTip;
      maskSwitch.addEventListener("click", async () => {
        if (!figDetectOn) return;
        const nextVal = !maskFigsOn;
        await updateBaseDetectionOptions({ blackoutBases: nextVal });
        await setActiveBattlemap({ blackoutBases: nextVal });
        setStatus(nextVal
          ? "Battlemap figure cutout enabled (detected figures are masked out)."
          : "Battlemap figure cutout disabled (map projects continuously across figures).");
      });
      maskWrap.append(maskSwitch);
      maskRow.append(maskWrap);
      bmBody.append(maskRow);
    } else {
      const noMapHint = document.createElement("span");
      noMapHint.className = "platform-field-hint";
      noMapHint.textContent = "Select or upload a Battlemap to adjust fit, rotation, and brightness.";
      bmBody.append(noMapHint);
    }

    bmDet.append(bmSum, bmBody);
    bmCard.append(bmDet);
    host.append(bmCard);
  }

  // 3. Section 2 — Tabletop Tools Card (Active Mode Banner + 3×3 Grid + Contextual Options + Quick Actions + On the Table)
  if (f.measuringTools) {
    const toolsCard = document.createElement("section");
    toolsCard.id = "platform-tools-card";
    toolsCard.className = "platform-section-card platform-tools-card";

    const toolsHead = document.createElement("div");
    toolsHead.className = "platform-section-head";
    const toolHeading = document.createElement("span");
    toolHeading.className = "platform-section-title";
    toolHeading.textContent = "Tabletop Tools";

    const activeCardInfo = PRIMARY_TOOL_CARDS.find(c => c.id === activeTool);
    if (activeCardInfo) {
      const exitToolBtn = document.createElement("button");
      exitToolBtn.id = "platform-active-tool-pill";
      exitToolBtn.type = "button";
      exitToolBtn.className = "platform-mode-pill is-active";
      exitToolBtn.textContent = `${activeCardInfo.label} · Done ×`;
      exitToolBtn.title = "Exit active tool and return to dragging overlays (Esc)";
      exitToolBtn.addEventListener("click", () => {
        clearPendingMeasure();
        activeTool = "none";
        syncTouchStageLock();
        setStatus("Drag any placed overlay to move it, or pick a tool.");
        renderDashboardPanel();
      });
      toolsHead.append(toolHeading, exitToolBtn);
    } else {
      const idleBadge = document.createElement("span");
      idleBadge.className = "platform-mode-pill";
      idleBadge.textContent = "Drag overlays";
      toolsHead.append(toolHeading, idleBadge);
    }

    const toolGrid = document.createElement("div");
    toolGrid.id = "platform-primary-tool-grid";
    toolGrid.className = "platform-tool-grid";

    const toolStatusTips = {
      none: "Drag any placed overlay to move it, tap a Note to edit its text, or pick a tool.",
      ruler: "Tap 2 points (or drag) to measure live distance on the table.",
      fog: `Drag ${selectedFogShape === "circle" ? "a circle" : "a box"} on the table to ${selectedFogMode === "hide" ? "hide" : "reveal"} Fog of War.`,
      fx: `Paint animated ${getSelectedBrushAnimation()?.name || "FX"} directly onto the map (drag or tap).`,
      draw: selectedDrawMode === "eraser"
        ? "Sweep or click any overlay, drawing, FX brush, or ruler to erase it."
        : selectedDrawMode === "arrow"
          ? "Drag from start to target to draw a tactical arrow."
          : `Drag on the table to draw with ${selectedDrawMode === "highlighter" ? "Highlighter" : "Pen"}.`,
      erase: "Sweep or click over drawings, circles, boxes, cones, cutouts, notes, FX brushes, or rulers to delete them.",
      radius: `Tap on the table${isSnapToBasesEnabled() && (snapshot?.detectedBases?.length ?? 0) > 0 ? " or an object" : ""} to place a ${formatRadiusValue(selectedRadiusValue, getSelectedRadiusUnit())} radius.`,
      box: "Drag corner-to-corner on the table to draw a rectangular zone / cube.",
      cone: `Drag from origin to aim a ${selectedConeLengthIn}" (${selectedConeAngleDeg}°) cone.`,
      cutout: selectedCutoutShape === "brush"
        ? `Paint over physical buildings or terrain (${selectedCutoutBrushSizeIn}" brush) to mask them completely black on the projector.`
        : "Drag corner-to-corner over a physical building or terrain piece to mask it completely black on the projector.",
      note: "Tap on the table to place a Label and type its text right away (tap any existing label to edit).",
      ping: "Tap anywhere on the table to flash a 3-second pulsing spotlight.",
    };

    for (const card of PRIMARY_TOOL_CARDS) {
      const isActive = activeTool === card.id;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = isActive ? "platform-tool-btn is-active" : "platform-tool-btn";
      btn.dataset.toolId = card.id;
      btn.title = `${card.label} — ${card.hint}`;
      btn.setAttribute("aria-pressed", isActive ? "true" : "false");
      const iconEl = createToolIconSvg(card.id);
      const titleSpan = document.createElement("span");
      titleSpan.className = "platform-tool-btn-title";
      titleSpan.textContent = card.label;
      if (iconEl) btn.append(iconEl);
      btn.append(titleSpan);
      btn.addEventListener("click", () => {
        clearPendingMeasure();
        activeTool = (activeTool === card.id) ? "none" : card.id;
        if (activeTool === "fx") {
          // Immediately warm up the selected WebGL2 FX shader before the user puts brush to board!
          window.TT_BEAMER_PLATFORM_OVERLAY?.prewarmFxShader?.(getSelectedBrushAnimation()?.effect || "fire");
        }
        syncTouchStageLock();
        setStatus(toolStatusTips[activeTool] || "");
        renderDashboardPanel();
      });
      toolGrid.append(btn);
    }
    toolsCard.append(toolsHead, toolGrid);

    // Contextual tool options strip directly under the 3×3 VTT grid
    if (activeTool !== "none") {
      const optBox = document.createElement("div");
      optBox.id = "platform-tool-options";
      optBox.className = "platform-tool-options";

      if (activeTool === "ruler") {
        const unitRow = document.createElement("div");
        unitRow.id = "platform-measure-unit-chips";
        unitRow.className = "platform-compact-chips";
        const uLbl = document.createElement("span");
        uLbl.className = "platform-field-hint";
        uLbl.textContent = "Unit:";
        unitRow.append(uLbl);
        const curMeasureUnit = getSelectedMeasureUnit();
        for (const uo of MEASURE_UNIT_OPTIONS) {
          const b = document.createElement("button");
          b.type = "button";
          b.dataset.measureUnit = uo.id;
          b.className = curMeasureUnit === uo.id ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
          b.textContent = uo.label;
          b.title = uo.title;
          b.setAttribute("aria-pressed", curMeasureUnit === uo.id ? "true" : "false");
          b.addEventListener("click", async () => {
            setSelectedMeasureUnit(uo.id);
            // If a ruler is currently selected on the table, immediately update its display unit too!
            if (selectedObject?.kind === "ruler" && activeBoardId) {
              const selRuler = (snapshot?.rulers ?? []).find(r => r.id === selectedObject.id);
              if (selRuler) {
                const updatedRuler = { ...selRuler, unit: uo.id, rangeBands: getMeasureRangeBandsForUnit(uo.id) };
                const res = await apiJson("/api/platform/tools/ruler", {
                  method: "POST",
                  body: { boardId: activeBoardId, ruler: updatedRuler },
                }).catch(() => null);
                if (res?.snapshot) applySnapshot(res.snapshot);
              }
            }
            setStatus(`Measure display unit: ${uo.label}`);
            renderDashboardPanel();
          });
          unitRow.append(b);
        }
        optBox.append(unitRow);
      } else if (activeTool === "fog") {
        const fog = snapshot?.fogOfWar ?? { enabled: false, softEdge: true, dmPeekBattlemap: true, effect: "solid", operations: [] };
        const patchFog = async (patch) => {
          const res = await apiJson("/api/platform/fog", {
            method: "PUT",
            body: { boardId: activeBoardId, fogOfWar: patch },
          });
          if (res.snapshot) applySnapshot(res.snapshot);
        };

        const fogRow1 = document.createElement("div");
        fogRow1.className = "platform-compact-chips";

        const fogToggle = document.createElement("button");
        fogToggle.id = "platform-fog-toggle";
        fogToggle.type = "button";
        fogToggle.className = fog.enabled ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
        fogToggle.textContent = fog.enabled ? "Fog: On" : "Fog: Off";
        fogToggle.addEventListener("click", () => void patchFog({ enabled: !fog.enabled }));
        fogRow1.append(fogToggle);

        for (const [mId, mLbl] of [["reveal", "Reveal"], ["hide", "Hide"]]) {
          const b = document.createElement("button");
          b.type = "button";
          b.dataset.fogMode = mId;
          b.className = selectedFogMode === mId ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
          b.textContent = mLbl;
          b.addEventListener("click", () => {
            selectedFogMode = mId;
            setStatus(`Drag ${selectedFogShape} on table to ${mId} Fog of War.`);
            renderDashboardPanel();
          });
          fogRow1.append(b);
        }
        for (const [sId, sLbl] of [["rect", "Rect"], ["circle", "Circle"]]) {
          const b = document.createElement("button");
          b.type = "button";
          b.dataset.fogShape = sId;
          b.className = selectedFogShape === sId ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
          b.textContent = sLbl;
          b.addEventListener("click", () => {
            selectedFogShape = sId;
            renderDashboardPanel();
          });
          fogRow1.append(b);
        }

        const fogRow2 = document.createElement("div");
        fogRow2.className = "platform-compact-chips";
        const softOn = fog.softEdge !== false;
        const softBtn = document.createElement("button");
        softBtn.id = "platform-fog-soft-edge";
        softBtn.type = "button";
        softBtn.className = softOn ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
        softBtn.textContent = softOn ? "Soft edge: On" : "Soft edge: Off";
        softBtn.title = "Toggle smooth feathered edge vs sharp edge on Fog of War cutouts";
        softBtn.addEventListener("click", () => void patchFog({ softEdge: !softOn }));

        const peekOn = fog.dmPeekBattlemap !== false;
        const liveCamActive = isLiveCameraDisplayActive();
        const peekWrap = document.createElement("span");
        peekWrap.className = "platform-tooltip-wrap";
        const peekTip = liveCamActive
          ? "Show the digital Battlemap inside unrevealed Fog on Dashboard while revealed areas keep showing live camera"
          : "Requires an active live camera — lets the DM peek at the battlemap under Fog while revealed areas show live camera.";
        peekWrap.title = peekTip;
        const peekBtn = document.createElement("button");
        peekBtn.id = "platform-fog-dm-peek";
        peekBtn.type = "button";
        peekBtn.className = `${peekOn ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost"}${liveCamActive ? "" : " is-camera-disabled"}`;
        peekBtn.textContent = peekOn ? "DM peek: On" : "DM peek: Off";
        peekBtn.disabled = !liveCamActive;
        peekBtn.title = peekTip;
        peekBtn.addEventListener("click", () => void patchFog({ dmPeekBattlemap: !peekOn }));
        peekWrap.append(peekBtn);

        const hideAllBtn = document.createElement("button");
        hideAllBtn.id = "platform-fog-hide-all";
        hideAllBtn.type = "button";
        hideAllBtn.className = "rd-btn rd-btn-ghost";
        hideAllBtn.textContent = "Hide all";
        hideAllBtn.title = "Cover entire table with Fog of War on projector";
        hideAllBtn.addEventListener("click", async () => {
          const prevFog = structuredClone(snapshot?.fogOfWar ?? { enabled: false, operations: [] });
          await patchFog({ reset: true, enabled: true });
          setStatus("Fog of War active — drag to reveal areas as players explore.");
          pushUndoEntry("Hide all fog", async () => {
            await patchFog(prevFog);
          }, async () => {
            await patchFog({ reset: true, enabled: true });
          });
        });

        const revealAllBtn = document.createElement("button");
        revealAllBtn.id = "platform-fog-reveal-all";
        revealAllBtn.type = "button";
        revealAllBtn.className = "rd-btn rd-btn-ghost";
        revealAllBtn.textContent = "Reveal all";
        revealAllBtn.title = "Reveal the entire table while keeping Fog of War enabled";
        revealAllBtn.addEventListener("click", async () => {
          const prevFog = structuredClone(snapshot?.fogOfWar ?? { enabled: false, operations: [] });
          await patchFog({ revealAll: true, enabled: true });
          setStatus("Entire map revealed — Fog of War stays active (use Hide to shroud areas).");
          pushUndoEntry("Reveal all fog", async () => {
            await patchFog(prevFog);
          }, async () => {
            await patchFog({ revealAll: true, enabled: true });
          });
        });

        const fogRow3 = document.createElement("div");
        fogRow3.className = "platform-compact-chips";
        fogRow2.append(softBtn, peekWrap);
        fogRow3.append(hideAllBtn, revealAllBtn);

        const fogFxWrap = document.createElement("div");
        fogFxWrap.className = "platform-fog-fx-wrap";
        const fxLbl = document.createElement("span");
        fxLbl.className = "platform-field-hint";
        fxLbl.textContent = "Fog animation:";
        const fogFxRow = document.createElement("div");
        fogFxRow.className = "platform-compact-chips platform-fog-fx-grid";
        const curFx = fog.effect || "solid";
        for (const fx of FOG_EFFECT_PRESETS) {
          const b = document.createElement("button");
          b.type = "button";
          b.dataset.fogEffect = fx.id;
          b.className = curFx === fx.id ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
          b.textContent = fx.label;
          b.addEventListener("click", () => void patchFog({ effect: fx.id, enabled: true }));
          fogFxRow.append(b);
        }
        fogFxWrap.append(fxLbl, fogFxRow);

        optBox.append(fogRow1, fogRow2, fogRow3, fogFxWrap);
      } else if (activeTool === "fx") {
        const fxList = getEnabledBrushAnimations();
        const curFx = getSelectedBrushAnimation();
        if (curFx && selectedFxAnimId !== curFx.id) selectedFxAnimId = curFx.id;
        const isFxEraseMode = selectedFxMode === "erase";

        // Paint / Eraser mode switch (so FX Brush has its own built-in partial eraser sharing Size & Hardness!)
        const fxModeRow = document.createElement("div");
        fxModeRow.id = "platform-fx-mode-row";
        fxModeRow.className = "platform-compact-chips";
        const paintModeBtn = document.createElement("button");
        paintModeBtn.id = "platform-fx-mode-paint";
        paintModeBtn.type = "button";
        paintModeBtn.className = !isFxEraseMode ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
        paintModeBtn.textContent = "Paint FX";
        paintModeBtn.addEventListener("click", () => {
          selectedFxMode = "paint";
          setStatus(`FX Brush: ${curFx?.name || "Fire"} (${selectedFxBrushSizeIn}") — paint directly on the board.`);
          renderDashboardPanel();
        });
        const eraseModeBtn = document.createElement("button");
        eraseModeBtn.id = "platform-fx-mode-erase";
        eraseModeBtn.type = "button";
        eraseModeBtn.className = isFxEraseMode ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
        eraseModeBtn.textContent = "FX Eraser";
        eraseModeBtn.title = "Partially erase painted FX Brush areas with adjustable size and edge hardness";
        eraseModeBtn.addEventListener("click", () => {
          selectedFxMode = "erase";
          setStatus(`FX Eraser (${selectedFxBrushSizeIn}" · ${Math.round(selectedFxHardness * 100)}% hardness) — swipe to erase part of an FX area.`);
          renderDashboardPanel();
        });
        fxModeRow.append(paintModeBtn, eraseModeBtn);

        const fxGrid = document.createElement("div");
        fxGrid.id = "platform-fx-brush-presets";
        fxGrid.className = "platform-fx-brush-grid";
        for (const item of fxList) {
          const b = document.createElement("button");
          b.type = "button";
          b.dataset.fxAnimId = item.id;
          b.className = !isFxEraseMode && curFx?.id === item.id ? "rd-btn rd-btn-primary platform-fx-chip" : "rd-btn rd-btn-ghost platform-fx-chip";
          const dot = document.createElement("span");
          dot.className = "platform-chip-dot";
          dot.style.background = `radial-gradient(circle at 35% 35%, ${item.secondaryColor || "#fde047"}, ${item.color || "#ff6b1a"})`;
          b.append(dot, document.createTextNode(item.name));
          b.addEventListener("click", () => {
            selectedFxMode = "paint";
            selectedFxAnimId = item.id;
            window.TT_BEAMER_PLATFORM_OVERLAY?.prewarmFxShader?.(item.effect || "fire");
            setStatus(`FX Brush: ${item.name} (${selectedFxBrushSizeIn}") — paint directly on the board.`);
            renderDashboardPanel();
          });
          fxGrid.append(b);
        }

        const sizeRow = document.createElement("div");
        sizeRow.className = "platform-slider-row";
        const sizeVal = document.createElement("span");
        sizeVal.id = "platform-fx-size-val";
        sizeVal.textContent = `${selectedFxBrushSizeIn}"`;
        const sizeRange = document.createElement("input");
        sizeRange.id = "platform-fx-size-range";
        Object.assign(sizeRange, { type: "range", min: "0.5", max: "12", step: "0.5", value: String(selectedFxBrushSizeIn) });
        sizeRange.addEventListener("input", () => {
          selectedFxBrushSizeIn = Number(sizeRange.value) || 3;
          sizeVal.textContent = `${selectedFxBrushSizeIn}"`;
        });
        sizeRange.addEventListener("change", () => {
          selectedFxBrushSizeIn = Number(sizeRange.value) || 3;
          renderDashboardPanel();
        });
        sizeRow.append(document.createTextNode("Size"), sizeRange, sizeVal);

        // Opacity (Deckkraft) slider (shown in Paint mode)
        const opRow = document.createElement("div");
        opRow.className = "platform-slider-row";
        const opVal = document.createElement("span");
        opVal.id = "platform-fx-opacity-val";
        opVal.textContent = `${Math.round(selectedFxOpacity * 100)}%`;
        const opRange = document.createElement("input");
        opRange.id = "platform-fx-opacity-range";
        Object.assign(opRange, { type: "range", min: "0.10", max: "1.00", step: "0.05", value: String(selectedFxOpacity) });
        opRange.addEventListener("input", () => {
          selectedFxOpacity = Number(opRange.value) || 0.9;
          opVal.textContent = `${Math.round(selectedFxOpacity * 100)}%`;
        });
        opRow.append(document.createTextNode("Opacity"), opRange, opVal);

        // Hardness (Härte der Übergänge) slider: 10% (Soft / Airbrush) .. 100% (Sharp / Crisp)
        const formatHardnessLabel = (v) => {
          const pct = Math.round(Math.max(0.1, Math.min(1, Number(v) || 0.5)) * 100);
          return pct <= 25 ? `${pct}% Soft` : (pct >= 90 ? `${pct}% Sharp` : `${pct}%`);
        };
        const hardRow = document.createElement("div");
        hardRow.className = "platform-slider-row";
        const hardVal = document.createElement("span");
        hardVal.id = "platform-fx-hardness-val";
        hardVal.textContent = formatHardnessLabel(selectedFxHardness);
        const hardRange = document.createElement("input");
        hardRange.id = "platform-fx-hardness-range";
        Object.assign(hardRange, { type: "range", min: "0.10", max: "1.00", step: "0.05", value: String(Math.max(0.1, selectedFxHardness)) });
        hardRange.addEventListener("input", () => {
          selectedFxHardness = Math.max(0.1, Number(hardRange.value) || 0.5);
          selectedFxSoftEdge = selectedFxHardness < 0.92;
          hardVal.textContent = formatHardnessLabel(selectedFxHardness);
        });
        hardRow.append(document.createTextNode("Hardness"), hardRange, hardVal);

        const quickSizeRow = document.createElement("div");
        quickSizeRow.className = "platform-compact-chips";
        for (const sz of FX_BRUSH_SIZE_PRESETS_IN) {
          const b = document.createElement("button");
          b.type = "button";
          b.className = Math.abs(selectedFxBrushSizeIn - sz) < 0.2 ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
          b.textContent = `${sz}"`;
          b.addEventListener("click", () => {
            selectedFxBrushSizeIn = sz;
            renderDashboardPanel();
          });
          quickSizeRow.append(b);
        }

        const fxActionRow = document.createElement("div");
        fxActionRow.className = "platform-compact-chips";
        const hasFxStrokes = (snapshot?.stamps ?? []).some(s => s.kind === "fx-brush" && s.fxMode !== "erase");
        const clearFxBtn = document.createElement("button");
        clearFxBtn.id = "platform-fx-clear-btn";
        clearFxBtn.type = "button";
        clearFxBtn.className = hasFxStrokes ? "rd-btn rd-btn-ghost is-danger" : "rd-btn rd-btn-ghost";
        clearFxBtn.textContent = "Clear FX";
        clearFxBtn.disabled = !hasFxStrokes;
        clearFxBtn.addEventListener("click", async () => {
          const boardId = activeBoardId;
          const toRemove = structuredClone((snapshot?.stamps ?? []).filter(s => s.kind === "fx-brush"));
          if (!toRemove.length) return;
          for (const st of toRemove) {
            await apiJson("/api/platform/tools/stamp", { method: "DELETE", body: { boardId, id: st.id } });
          }
          await refreshSnapshot(boardId);
          setStatus("Cleared all FX brush effects.");
          pushUndoEntry("Clear FX brush effects", async () => {
            for (const st of toRemove) await apiJson("/api/platform/tools/stamp", { method: "POST", body: { boardId, stamp: st } });
            await refreshSnapshot(boardId);
          }, async () => {
            for (const st of toRemove) await apiJson("/api/platform/tools/stamp", { method: "DELETE", body: { boardId, id: st.id } });
            await refreshSnapshot(boardId);
          });
        });

        const editAnimsBtn = document.createElement("button");
        editAnimsBtn.id = "platform-fx-open-editor-btn";
        editAnimsBtn.type = "button";
        editAnimsBtn.className = "rd-btn rd-btn-ghost";
        editAnimsBtn.textContent = "Animations settings ↗";
        editAnimsBtn.title = "Customize colors, speed, opacity, or add custom MP4/WebM brush animations in Settings → Animations";
        editAnimsBtn.addEventListener("click", () => {
          window.TT_BEAMER_ANIMATION_EDITOR_VIEW?.open?.("brush");
        });
        fxActionRow.append(clearFxBtn, editAnimsBtn);

        if (isFxEraseMode) {
          const eraseHint = document.createElement("span");
          eraseHint.className = "platform-field-hint";
          eraseHint.textContent = "Swipe over painted FX areas to erase only where you draw.";
          optBox.append(fxModeRow, eraseHint, sizeRow, hardRow, quickSizeRow, fxActionRow);
        } else {
          optBox.append(fxModeRow, fxGrid, sizeRow, opRow, hardRow, quickSizeRow, fxActionRow);
        }
      } else if (activeTool === "erase") {
        // Eraser Size slider (controls BOTH partial FX-brush erasing AND overlay hit radius!)
        const eSizeRow = document.createElement("div");
        eSizeRow.className = "platform-slider-row";
        const eSizeVal = document.createElement("span");
        eSizeVal.id = "platform-erase-size-val";
        eSizeVal.textContent = `${selectedEraseSizeIn}"`;
        const eSizeRange = document.createElement("input");
        eSizeRange.id = "platform-erase-size-range";
        Object.assign(eSizeRange, { type: "range", min: "0.5", max: "12", step: "0.5", value: String(selectedEraseSizeIn) });
        eSizeRange.addEventListener("input", () => {
          selectedEraseSizeIn = Number(eSizeRange.value) || 2.5;
          eSizeVal.textContent = `${selectedEraseSizeIn}"`;
        });
        eSizeRange.addEventListener("change", () => {
          selectedEraseSizeIn = Number(eSizeRange.value) || 2.5;
          renderDashboardPanel();
        });
        eSizeRow.append(document.createTextNode("Size"), eSizeRange, eSizeVal);

        // Eraser Hardness slider: 10% (Soft feathered fade) .. 100% (Sharp crisp cut)
        const formatEraseHardness = (v) => {
          const pct = Math.round(Math.max(0.1, Math.min(1, Number(v) || 0.5)) * 100);
          return pct <= 25 ? `${pct}% Soft` : (pct >= 90 ? `${pct}% Sharp` : `${pct}%`);
        };
        const eHardRow = document.createElement("div");
        eHardRow.className = "platform-slider-row";
        const eHardVal = document.createElement("span");
        eHardVal.id = "platform-erase-hardness-val";
        eHardVal.textContent = formatEraseHardness(selectedEraseHardness);
        const eHardRange = document.createElement("input");
        eHardRange.id = "platform-erase-hardness-range";
        Object.assign(eHardRange, { type: "range", min: "0.10", max: "1.00", step: "0.05", value: String(Math.max(0.1, selectedEraseHardness)) });
        eHardRange.addEventListener("input", () => {
          selectedEraseHardness = Math.max(0.1, Number(eHardRange.value) || 0.5);
          eHardVal.textContent = formatEraseHardness(selectedEraseHardness);
        });
        eHardRow.append(document.createTextNode("Hardness"), eHardRange, eHardVal);

        const eraseRow = document.createElement("div");
        eraseRow.className = "platform-compact-chips";
        for (const sz of ERASE_SIZE_PRESETS_IN) {
          const b = document.createElement("button");
          b.type = "button";
          b.dataset.eraseSizeIn = String(sz);
          b.className = Math.abs(selectedEraseSizeIn - sz) < 0.25 ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
          b.textContent = `${sz}"`;
          b.addEventListener("click", () => {
            selectedEraseSizeIn = sz;
            renderDashboardPanel();
          });
          eraseRow.append(b);
        }
        const tip = document.createElement("span");
        tip.className = "platform-field-hint";
        tip.textContent = "Swipe over FX effects to erase partially (soft or hard edge), or over shapes/drawings/rulers to delete them.";
        optBox.append(eSizeRow, eHardRow, eraseRow, tip);
      } else if (activeTool === "draw") {
        const modeRow = document.createElement("div");
        modeRow.className = "platform-compact-chips platform-draw-subtools";
        for (const sub of DRAW_SUBTOOLS) {
          const b = document.createElement("button");
          b.type = "button";
          b.dataset.drawMode = sub.id;
          b.className = selectedDrawMode === sub.id ? "rd-btn rd-btn-primary platform-chip-icon-btn" : "rd-btn rd-btn-ghost platform-chip-icon-btn";
          const ic = createToolIconSvg(sub.id, "platform-chip-icon");
          if (ic) b.append(ic);
          b.append(document.createTextNode(sub.label));
          b.addEventListener("click", () => {
            selectedDrawMode = sub.id;
            window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewEraserCursor?.(null);
            setStatus(toolStatusTips.draw);
            renderDashboardPanel();
          });
          modeRow.append(b);
        }

        const widthRow = document.createElement("div");
        widthRow.className = "platform-compact-chips";
        const wLbl = document.createElement("span");
        wLbl.className = "platform-field-hint";
        wLbl.textContent = selectedDrawMode === "eraser" ? "Size:" : "Width:";
        widthRow.append(wLbl);
        for (const dp of DRAW_WIDTH_PRESETS) {
          const b = document.createElement("button");
          b.type = "button";
          b.className = selectedDrawWidthPx === dp.px ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
          b.textContent = dp.label;
          b.addEventListener("click", () => {
            selectedDrawWidthPx = dp.px;
            renderDashboardPanel();
          });
          widthRow.append(b);
        }

        const hasDrawings = (snapshot?.stamps ?? []).some(s => s.kind === "freehand" || s.kind === "arrow");
        const clearDrawBtn = document.createElement("button");
        clearDrawBtn.id = "platform-draw-clear-btn";
        clearDrawBtn.type = "button";
        clearDrawBtn.className = hasDrawings ? "rd-btn rd-btn-ghost is-danger" : "rd-btn rd-btn-ghost";
        clearDrawBtn.textContent = "Clear drawings";
        clearDrawBtn.disabled = !hasDrawings;
        clearDrawBtn.addEventListener("click", async () => {
          const boardId = activeBoardId;
          const toRemove = structuredClone((snapshot?.stamps ?? []).filter(s => s.kind === "freehand" || s.kind === "arrow"));
          if (!toRemove.length) return;
          for (const st of toRemove) {
            await apiJson("/api/platform/tools/stamp", { method: "DELETE", body: { boardId, id: st.id } });
          }
          await refreshSnapshot(boardId);
          setStatus(`Cleared ${toRemove.length} drawing${toRemove.length === 1 ? "" : "s"}.`);
          pushUndoEntry("Clear drawings", async () => {
            for (const st of toRemove) await apiJson("/api/platform/tools/stamp", { method: "POST", body: { boardId, stamp: st } });
            await refreshSnapshot(boardId);
          }, async () => {
            for (const st of toRemove) await apiJson("/api/platform/tools/stamp", { method: "DELETE", body: { boardId, id: st.id } });
            await refreshSnapshot(boardId);
          });
        });
        widthRow.append(clearDrawBtn);
        optBox.append(modeRow, widthRow);
      } else if (activeTool === "radius") {
        const rUnit = getSelectedRadiusUnit();
        const presets = rUnit === "cm" ? RADIUS_PRESETS_CM : RADIUS_PRESETS_IN;

        const unitRow = document.createElement("div");
        unitRow.id = "platform-radius-unit-chips";
        unitRow.className = "platform-compact-chips";
        const uLbl = document.createElement("span");
        uLbl.className = "platform-field-hint";
        uLbl.textContent = "Unit:";
        unitRow.append(uLbl);
        for (const uo of RADIUS_UNIT_OPTIONS) {
          const ub = document.createElement("button");
          ub.type = "button";
          ub.dataset.radiusUnit = uo.id;
          ub.className = rUnit === uo.id ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
          ub.textContent = uo.label;
          ub.title = uo.title;
          ub.setAttribute("aria-pressed", rUnit === uo.id ? "true" : "false");
          ub.addEventListener("click", () => {
            setSelectedRadiusUnit(uo.id);
            setStatus(`Radius unit set to ${uo.label} (${formatRadiusValue(selectedRadiusValue, uo.id)}).`);
            renderDashboardPanel();
          });
          unitRow.append(ub);
        }

        const chips = document.createElement("div");
        chips.className = "platform-compact-chips";
        for (const rVal of presets) {
          const b = document.createElement("button");
          b.type = "button";
          b.className = Math.abs(selectedRadiusValue - rVal) < 0.05 ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
          b.textContent = formatRadiusValue(rVal, rUnit);
          b.addEventListener("click", () => {
            selectedRadiusValue = rVal;
            setStatus(`Radius set to ${formatRadiusValue(rVal, rUnit)} — click on the table to place.`);
            renderDashboardPanel();
          });
          chips.append(b);
        }
        const maxVal = rUnit === "cm" ? 180 : 72;
        const customIn = document.createElement("input");
        customIn.id = "platform-radius-custom";
        customIn.type = "number";
        customIn.className = "platform-inline-num";
        customIn.min = rUnit === "cm" ? "1" : "0.5";
        customIn.max = String(maxVal);
        customIn.step = rUnit === "cm" ? "1" : "0.5";
        customIn.value = String(selectedRadiusValue);
        customIn.title = `Custom radius (${rUnit})`;
        customIn.setAttribute("aria-label", `Custom radius (${rUnit})`);
        customIn.addEventListener("change", () => {
          const v = Number(customIn.value);
          if (Number.isFinite(v) && v >= 0.5 && v <= maxVal) {
            selectedRadiusValue = v;
            renderDashboardPanel();
          }
        });
        const unitSuffix = document.createElement("span");
        unitSuffix.className = "platform-field-hint";
        unitSuffix.textContent = rUnit === "cm" ? "cm" : '"';
        const dashedBtn = document.createElement("button");
        dashedBtn.type = "button";
        dashedBtn.className = selectedRadiusDashed ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
        dashedBtn.textContent = "Dashed";
        dashedBtn.addEventListener("click", () => {
          selectedRadiusDashed = !selectedRadiusDashed;
          renderDashboardPanel();
        });
        chips.append(customIn, unitSuffix, dashedBtn);
        optBox.append(unitRow, chips);
      } else if (activeTool === "box") {
        const chips = document.createElement("div");
        chips.className = "platform-compact-chips";
        const hint = document.createElement("span");
        hint.className = "platform-field-hint";
        hint.textContent = "Drag corner to corner:";
        const dashedBtn = document.createElement("button");
        dashedBtn.type = "button";
        dashedBtn.className = selectedBoxDashed ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
        dashedBtn.textContent = "Dashed";
        dashedBtn.addEventListener("click", () => {
          selectedBoxDashed = !selectedBoxDashed;
          renderDashboardPanel();
        });
        chips.append(hint, dashedBtn);
        optBox.append(chips);
      } else if (activeTool === "cone") {
        const chips = document.createElement("div");
        chips.className = "platform-compact-chips";
        for (const len of CONE_LENGTH_PRESETS_IN) {
          const b = document.createElement("button");
          b.type = "button";
          b.className = selectedConeLengthIn === len ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
          b.textContent = `${len}"`;
          b.addEventListener("click", () => {
            selectedConeLengthIn = len;
            renderDashboardPanel();
          });
          chips.append(b);
        }
        for (const ang of CONE_ANGLE_PRESETS_DEG) {
          const b = document.createElement("button");
          b.type = "button";
          b.className = selectedConeAngleDeg === ang ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
          b.textContent = `${ang}°`;
          b.addEventListener("click", () => {
            selectedConeAngleDeg = ang;
            renderDashboardPanel();
          });
          chips.append(b);
        }
        optBox.append(chips);
      } else if (activeTool === "cutout") {
        const shapeRow = document.createElement("div");
        shapeRow.id = "platform-cutout-shape-chips";
        shapeRow.className = "platform-compact-chips";
        const sLbl = document.createElement("span");
        sLbl.className = "platform-field-hint";
        sLbl.textContent = "Mask shape:";
        shapeRow.append(sLbl);
        for (const [sId, sLblText] of [["rect", "Rectangle"], ["brush", "Brush"]]) {
          const b = document.createElement("button");
          b.type = "button";
          b.dataset.cutoutShape = sId;
          b.className = selectedCutoutShape === sId ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
          b.textContent = sLblText;
          b.setAttribute("aria-pressed", selectedCutoutShape === sId ? "true" : "false");
          b.addEventListener("click", () => {
            selectedCutoutShape = sId;
            window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewEraserCursor?.(null);
            setStatus(sId === "brush"
              ? `Cutout Brush (${selectedCutoutBrushSizeIn}") — paint over physical terrain to mask black.`
              : "Cutout Rectangle — drag over a physical building to mask it completely black.");
            renderDashboardPanel();
          });
          shapeRow.append(b);
        }
        const clearCutoutBtn = document.createElement("button");
        clearCutoutBtn.id = "platform-cutout-clear-btn";
        clearCutoutBtn.type = "button";
        clearCutoutBtn.className = "rd-btn rd-btn-ghost";
        clearCutoutBtn.textContent = "Clear cutouts";
        const hasCutouts = (snapshot?.stamps ?? []).some(s => s.kind === "cutout");
        clearCutoutBtn.disabled = !hasCutouts;
        clearCutoutBtn.title = "Remove all manual physical cutouts (Ctrl+Z to undo)";
        clearCutoutBtn.addEventListener("click", async () => {
          const toRemove = structuredClone((snapshot?.stamps ?? []).filter(s => s.kind === "cutout"));
          if (!toRemove.length || !activeBoardId) return;
          const boardId = activeBoardId;
          for (const st of toRemove) {
            await apiJson("/api/platform/tools/stamp", { method: "DELETE", body: { boardId, id: st.id } });
          }
          await refreshSnapshot(boardId);
          setStatus(`Cleared ${toRemove.length} cutout${toRemove.length === 1 ? "" : "s"}.`);
          pushUndoEntry("Clear cutouts", async () => {
            for (const st of toRemove) await apiJson("/api/platform/tools/stamp", { method: "POST", body: { boardId, stamp: st } });
            await refreshSnapshot(boardId);
          }, async () => {
            for (const st of toRemove) await apiJson("/api/platform/tools/stamp", { method: "DELETE", body: { boardId, id: st.id } });
            await refreshSnapshot(boardId);
          });
        });
        shapeRow.append(clearCutoutBtn);
        optBox.append(shapeRow);

        if (selectedCutoutShape === "brush") {
          const sizeRow = document.createElement("div");
          sizeRow.className = "platform-slider-row";
          const sizeVal = document.createElement("span");
          sizeVal.id = "platform-cutout-size-val";
          sizeVal.textContent = `${selectedCutoutBrushSizeIn}"`;
          const sizeRange = document.createElement("input");
          sizeRange.id = "platform-cutout-size-range";
          Object.assign(sizeRange, { type: "range", min: "0.5", max: "12", step: "0.5", value: String(selectedCutoutBrushSizeIn) });
          sizeRange.addEventListener("input", () => {
            selectedCutoutBrushSizeIn = Number(sizeRange.value) || 2.5;
            sizeVal.textContent = `${selectedCutoutBrushSizeIn}"`;
          });
          sizeRange.addEventListener("change", () => {
            selectedCutoutBrushSizeIn = Number(sizeRange.value) || 2.5;
            renderDashboardPanel();
          });
          sizeRow.append(document.createTextNode("Size"), sizeRange, sizeVal);

          const quickRow = document.createElement("div");
          quickRow.className = "platform-compact-chips";
          for (const sz of CUTOUT_BRUSH_SIZE_PRESETS_IN) {
            const b = document.createElement("button");
            b.type = "button";
            b.className = Math.abs(selectedCutoutBrushSizeIn - sz) < 0.2 ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
            b.textContent = `${sz}"`;
            b.addEventListener("click", () => {
              selectedCutoutBrushSizeIn = sz;
              renderDashboardPanel();
            });
            quickRow.append(b);
          }
          optBox.append(sizeRow, quickRow);
        } else {
          const hint = document.createElement("span");
          hint.className = "platform-field-hint";
          hint.textContent = "Drag corner-to-corner over physical buildings — projected completely black on /output/.";
          optBox.append(hint);
        }
      } else if (activeTool === "note") {
        const chips = document.createElement("div");
        chips.className = "platform-compact-chips";
        for (const np of NOTE_PRESETS) {
          const b = document.createElement("button");
          b.type = "button";
          b.className = selectedNotePresetId === np.id ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
          b.textContent = np.label;
          b.addEventListener("click", () => {
            selectedNotePresetId = np.id;
            selectedNoteText = np.text;
            renderDashboardPanel();
          });
          chips.append(b);
        }
        const txtIn = document.createElement("input");
        txtIn.id = "platform-note-text";
        txtIn.type = "text";
        txtIn.value = selectedNoteText;
        txtIn.placeholder = "Custom callout label…";
        txtIn.setAttribute("aria-label", "Callout text");
        txtIn.addEventListener("input", () => {
          selectedNoteText = txtIn.value;
        });
        optBox.append(chips, txtIn);
      }

      if (activeTool !== "fog" && activeTool !== "fx" && activeTool !== "erase" && activeTool !== "cutout" && !(activeTool === "draw" && selectedDrawMode === "eraser")) {
        optBox.append(makeColorRow(selectedColor, (hex) => {
          selectedColor = hex;
          renderDashboardPanel();
        }));
      }
      toolsCard.append(optBox);
    }

    // Quick Action Bar directly beneath Tools (Undo / Redo / Delete / Clear all)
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
    clearAllBtn.title = "Clear all measurements, overlays & deployment guides (Ctrl+Z to undo)";
    clearAllBtn.disabled = !hasActiveTransientTools();
    clearAllBtn.addEventListener("click", () => void clearAllOverlays({ recordUndo: true }));

    quickBar.append(undoBtn, redoBtn, delSelBtn, clearAllBtn);
    toolsCard.append(quickBar);

    // Placed Overlays ("On the table") right inside Tools Card when items exist
    const rulers = snapshot?.rulers ?? [];
    const stamps = (snapshot?.stamps ?? []).filter(st => !(st.kind === "fx-brush" && st.fxMode === "erase"));
    const overlayRooms = snapshot?.boardOverlayRooms ?? [];
    const totalItems = rulers.length + stamps.length + overlayRooms.length;
    if (totalItems > 0) {
      const itemsSection = document.createElement("div");
      itemsSection.className = "platform-on-table-wrap";
      const itemsHead = document.createElement("div");
      itemsHead.className = "platform-on-table-head";
      const itemsTitle = document.createElement("span");
      itemsTitle.className = "platform-field-hint";
      itemsTitle.textContent = `On the table (${totalItems})`;
      const onTableClearBtn = document.createElement("button");
      onTableClearBtn.id = "platform-on-table-clear-btn";
      onTableClearBtn.type = "button";
      onTableClearBtn.className = "rd-btn rd-btn-ghost platform-on-table-clear";
      onTableClearBtn.textContent = "Clear all";
      onTableClearBtn.title = "Clear all items on the table (Ctrl+Z to undo)";
      onTableClearBtn.addEventListener("click", () => void clearAllOverlays({ recordUndo: true }));
      itemsHead.append(itemsTitle, onTableClearBtn);

      const chipWrap = document.createElement("div");
      chipWrap.className = "platform-object-chips";

      const makeItemChip = ({ kind, id, label, color, onSelect }) => {
        const wrap = document.createElement("span");
        wrap.className = "platform-item-chip";
        if (selectedObject?.kind === kind && selectedObject?.id === id) wrap.classList.add("is-active");
        const mainBtn = document.createElement("button");
        mainBtn.type = "button";
        mainBtn.className = "platform-item-chip-main";
        const dot = document.createElement("span");
        dot.className = "platform-chip-dot";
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

      for (const r of rulers) {
        const d = measureBoardDistance(r.start, r.end, size, r.unit);
        const tag = formatDistance(d.distance, d.unit, 1);
        chipWrap.append(makeItemChip({
          kind: "ruler",
          id: r.id,
          label: tag,
          color: r.color || "#38bdf8",
          onSelect: () => { activeTool = "none"; selectObject({ kind: "ruler", id: r.id }); },
        }));
      }
      for (const st of stamps) {
        const defaultName = st.kind === "freehand"
          ? "Sketch"
          : (st.kind === "fx-brush"
            ? (resolveBoardBrushAnimations(snapshot?.config).find(a => a.id === st.brushAnimId)?.name || "FX Brush")
            : (st.kind === "cutout" ? (st.cutoutShape === "brush" ? "Cutout (Brush)" : "Cutout (Rect)") : st.kind));
        chipWrap.append(makeItemChip({
          kind: "stamp",
          id: st.id,
          label: st.label || defaultName,
          color: st.kind === "cutout" ? "#1e293b" : (st.color || "#f59e0b"),
          onSelect: () => {
            activeTool = "none";
            selectObject({ kind: "stamp", id: st.id });
            if (st.kind === "note") openInlineNoteEditor(st.id);
          },
        }));
      }
      for (const rm of overlayRooms) {
        chipWrap.append(makeItemChip({
          kind: "room",
          id: rm.id,
          label: rm.name || rm.id,
          color: rm.color || "#94a3b8",
          onSelect: () => { activeTool = "none"; selectObject({ kind: "room", id: rm.id }); },
        }));
      }
      itemsSection.append(itemsHead, chipWrap);

      // Selected Stamp Inspector (compact resize / dashed / color / delete)
      const selStamp = getSelectedStamp();
      if (selStamp) {
        const card = document.createElement("div");
        card.id = "platform-selected-stamp-card";
        card.className = "platform-inspector-card";

        const head = document.createElement("div");
        head.className = "platform-inspector-header";
        const nameIn = document.createElement("input");
        nameIn.type = "text";
        nameIn.value = selStamp.label || selStamp.kind;
        nameIn.setAttribute("aria-label", "Overlay label");
        nameIn.addEventListener("change", async () => {
          await apiJson("/api/platform/tools/stamp", {
            method: "POST",
            body: { boardId: activeBoardId, stamp: { ...selStamp, label: nameIn.value.trim() } },
          });
          await refreshSnapshot(activeBoardId);
        });
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "rd-btn rd-btn-ghost platform-icon-btn";
        delBtn.textContent = "×";
        delBtn.title = "Delete overlay (Del)";
        delBtn.addEventListener("click", () => void deleteObjectByRef({ kind: "stamp", id: selStamp.id }, { recordUndo: true }));
        head.append(nameIn, delBtn);
        card.append(head);

        if (selStamp.kind === "circle") {
          const stampUnit = selStamp.unit === "cm" ? "cm" : "in";
          const presets = stampUnit === "cm" ? RADIUS_PRESETS_CM : RADIUS_PRESETS_IN;
          const unitChips = document.createElement("div");
          unitChips.className = "platform-compact-chips";
          for (const uo of RADIUS_UNIT_OPTIONS) {
            const ub = document.createElement("button");
            ub.type = "button";
            ub.className = stampUnit === uo.id ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
            ub.textContent = uo.label;
            ub.addEventListener("click", async () => {
              if (stampUnit === uo.id) return;
              const converted = toUnit(selStamp.radius ?? 6, stampUnit, uo.id);
              const nextR = uo.id === "cm"
                ? Math.max(1, Math.round(converted))
                : Math.max(0.5, Math.round(converted * 2) / 2);
              await apiJson("/api/platform/tools/stamp", {
                method: "POST",
                body: { boardId: activeBoardId, stamp: { ...selStamp, unit: uo.id, radius: nextR, outerRadius: nextR, label: formatRadiusValue(nextR, uo.id) } },
              });
              await refreshSnapshot(activeBoardId);
            });
            unitChips.append(ub);
          }
          const radChips = document.createElement("div");
          radChips.className = "platform-compact-chips";
          for (const rv of presets) {
            const b = document.createElement("button");
            b.type = "button";
            b.className = Math.abs((selStamp.radius ?? 0) - rv) < 0.05 ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
            b.textContent = formatRadiusValue(rv, stampUnit);
            b.addEventListener("click", async () => {
              await apiJson("/api/platform/tools/stamp", {
                method: "POST",
                body: { boardId: activeBoardId, stamp: { ...selStamp, unit: stampUnit, radius: rv, outerRadius: rv, label: formatRadiusValue(rv, stampUnit) } },
              });
              await refreshSnapshot(activeBoardId);
            });
            radChips.append(b);
          }
          const dashBtn = document.createElement("button");
          dashBtn.type = "button";
          dashBtn.className = selStamp.dashed ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
          dashBtn.textContent = "Dashed";
          dashBtn.addEventListener("click", async () => {
            await apiJson("/api/platform/tools/stamp", {
              method: "POST",
              body: { boardId: activeBoardId, stamp: { ...selStamp, dashed: !selStamp.dashed } },
            });
            await refreshSnapshot(activeBoardId);
          });
          radChips.append(dashBtn);
          card.append(unitChips, radChips);
        }

        if (selStamp.kind !== "cutout") {
          card.append(makeColorRow(selStamp.color, async (hex) => {
            await apiJson("/api/platform/tools/stamp", {
              method: "POST",
              body: { boardId: activeBoardId, stamp: { ...selStamp, color: hex, strokeColor: hex } },
            });
            await refreshSnapshot(activeBoardId);
          }));
        }

        const hint = document.createElement("span");
        hint.className = "platform-field-hint";
        hint.textContent = "Drag on the table to reposition · Del to remove.";
        card.append(hint);
        itemsSection.append(card);
      }

      toolsCard.append(itemsSection);
    }

    host.append(toolsCard);
  }

  // 4. Section 3 — Table Overlays & Camera Card (Grid + Deployment Guides + Live Camera + Optional Masking)
  const setupCard = document.createElement("section");
  setupCard.id = "platform-setup-card";
  setupCard.className = "platform-section-card platform-setup-card";
  const setupHead = document.createElement("div");
  setupHead.className = "platform-section-head";
  const setupTitle = document.createElement("span");
  setupTitle.className = "platform-section-title";
  setupTitle.textContent = "Table & Camera";
  setupHead.append(setupTitle);
  setupCard.append(setupHead);

  // 4a. Collapsible Grid Drawer
  if (f.physicalScale) {
    const surface = cfg?.surface ?? {};
    const grid = surface.gridOverlay ?? { enabled: false, kind: "square", spacing: 1, unit: "in", opacity: 0.28, color: "#94a3b8", offsetX: 0, offsetY: 0 };
    const saveGrid = async (patch) => {
      const latestSurface = snapshot?.config?.surface ?? surface;
      const latestGrid = latestSurface.gridOverlay ?? grid;
      const res = await apiJson("/api/platform/config", {
        method: "PUT",
        body: {
          boardId: activeBoardId,
          config: {
            surface: {
              ...latestSurface,
              gridOverlay: { ...latestGrid, ...patch },
            },
          },
        },
      });
      if (res.snapshot) applySnapshot(res.snapshot);
    };
    const applyGridOptimistic = (patch) => {
      if (snapshot?.config?.surface) {
        snapshot.config.surface.gridOverlay = { ...(snapshot.config.surface.gridOverlay ?? grid), ...patch };
        window.TT_BEAMER_PLATFORM_OVERLAY?.setSnapshot(snapshot);
      }
    };

    const gridDet = document.createElement("details");
    gridDet.id = "platform-grid-drawer";
    gridDet.className = "platform-drawer-card";
    if (gridDrawerOpen) gridDet.open = true;
    gridDet.addEventListener("toggle", () => {
      if (gridDet.open === gridDrawerOpen) return;
      gridDrawerOpen = gridDet.open;
    });

    const gridSum = document.createElement("summary");
    const gridSumTitle = document.createElement("span");
    gridSumTitle.textContent = "Grid";
    const gridSumBadge = document.createElement("span");
    gridSumBadge.className = grid.enabled ? "platform-drawer-badge is-on" : "platform-drawer-badge";
    const kindWord = grid.kind === "hex" ? "Hex" : grid.kind === "ruler" ? "Ticks" : "Square";
    gridSumBadge.textContent = grid.enabled ? `On · ${grid.spacing}${grid.unit === "in" ? '"' : grid.unit} ${kindWord}` : "Off";
    gridSum.append(gridSumTitle, gridSumBadge);

    const gridBody = document.createElement("div");
    gridBody.className = "platform-drawer-body";

    const gridTopRow = document.createElement("div");
    gridTopRow.className = "platform-compact-chips";
    const gridToggleBtn = document.createElement("button");
    gridToggleBtn.id = "platform-grid-toggle";
    gridToggleBtn.type = "button";
    gridToggleBtn.className = grid.enabled ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
    gridToggleBtn.textContent = grid.enabled ? "Grid: On" : "Grid: Off";
    gridToggleBtn.addEventListener("click", () => void saveGrid({
      enabled: !grid.enabled,
      showOnProjector: !grid.enabled,
      showOnDashboard: true,
    }));
    gridTopRow.append(gridToggleBtn);
    for (const [k, lbl] of [["square", "Square"], ["hex", "Hex"], ["ruler", "Ticks"]]) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = (grid.kind || "square") === k ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
      b.textContent = lbl;
      b.addEventListener("click", () => void saveGrid({ kind: k, enabled: true, showOnProjector: true, showOnDashboard: true }));
      gridTopRow.append(b);
    }
    gridBody.append(gridTopRow);

    const sizeRow = document.createElement("div");
    sizeRow.className = "platform-compact-chips";
    for (const gp of GRID_SIZE_PRESETS) {
      const b = document.createElement("button");
      b.type = "button";
      const match = Math.abs((grid.spacing ?? 1) - gp.spacing) < 0.05 && (grid.unit ?? "in") === gp.unit;
      b.className = match ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
      b.textContent = gp.label;
      b.addEventListener("click", () => void saveGrid({ spacing: gp.spacing, unit: gp.unit, enabled: true, showOnProjector: true, showOnDashboard: true }));
      sizeRow.append(b);
    }
    const customSpacing = document.createElement("input");
    customSpacing.type = "number";
    customSpacing.className = "platform-inline-num";
    customSpacing.min = "0.25";
    customSpacing.max = "50";
    customSpacing.step = "0.25";
    customSpacing.value = String(grid.spacing ?? 1);
    customSpacing.title = `Custom cell size (${grid.unit || "in"})`;
    customSpacing.addEventListener("change", () => {
      const v = Number(customSpacing.value);
      if (Number.isFinite(v) && v >= 0.25) void saveGrid({ spacing: v });
    });
    sizeRow.append(customSpacing);
    gridBody.append(sizeRow);

    const opRow = document.createElement("div");
    opRow.className = "platform-slider-row";
    const opVal = document.createElement("span");
    opVal.id = "platform-grid-opacity-val";
    opVal.textContent = `${Math.round((grid.opacity ?? 0.28) * 100)}%`;
    const opRange = document.createElement("input");
    opRange.id = "platform-grid-opacity-range";
    Object.assign(opRange, { type: "range", min: "0.08", max: "0.95", step: "0.02", value: String(grid.opacity ?? 0.28) });
    bindLiveRangeSlider(opRange, opVal, {
      format: v => `${Math.round(v * 100)}%`,
      onOptimistic: v => applyGridOptimistic({ opacity: v }),
      onSync: v => saveGrid({ opacity: v }),
    });
    opRow.append(document.createTextNode("Opacity"), opRange, opVal);
    gridBody.append(opRow);

    gridBody.append(makeColorRow(grid.color || "#94a3b8", (hex) => void saveGrid({ color: hex }), GRID_COLOR_SWATCHES, "Line:"));

    const offXRow = document.createElement("div");
    offXRow.className = "platform-slider-row";
    const offXVal = document.createElement("span");
    offXVal.id = "platform-grid-offx-val";
    offXVal.textContent = `${Math.round((grid.offsetX ?? 0) * 100)}%`;
    const offXRange = document.createElement("input");
    offXRange.id = "platform-grid-offx-range";
    Object.assign(offXRange, { type: "range", min: "-0.5", max: "0.5", step: "0.02", value: String(grid.offsetX ?? 0) });
    bindLiveRangeSlider(offXRange, offXVal, {
      format: v => `${Math.round(v * 100)}%`,
      onOptimistic: v => applyGridOptimistic({ offsetX: v }),
      onSync: v => saveGrid({ offsetX: v }),
    });
    offXRow.append(document.createTextNode("Offset X"), offXRange, offXVal);

    const offYRow = document.createElement("div");
    offYRow.className = "platform-slider-row";
    const offYVal = document.createElement("span");
    offYVal.id = "platform-grid-offy-val";
    offYVal.textContent = `${Math.round((grid.offsetY ?? 0) * 100)}%`;
    const offYRange = document.createElement("input");
    offYRange.id = "platform-grid-offy-range";
    Object.assign(offYRange, { type: "range", min: "-0.5", max: "0.5", step: "0.02", value: String(grid.offsetY ?? 0) });
    bindLiveRangeSlider(offYRange, offYVal, {
      format: v => `${Math.round(v * 100)}%`,
      onOptimistic: v => applyGridOptimistic({ offsetY: v }),
      onSync: v => saveGrid({ offsetY: v }),
    });
    offYRow.append(document.createTextNode("Offset Y"), offYRange, offYVal);

    gridBody.append(offXRow, offYRow);
    gridDet.append(gridSum, gridBody);
    setupCard.append(gridDet);
  }

  // 4b. Collapsible Deployment Guides Drawer (stays tidy during RPG play; expands when active)
  if (f.measuringTools) {
    const curDep = snapshot?.deploymentPreset || "none";
    const curDepLabel = DEPLOYMENT_PRESETS.find(d => d.id === curDep)?.label || "Off";
    const depDet = document.createElement("details");
    depDet.id = "platform-deployment-drawer";
    depDet.className = "platform-drawer-card";
    if (deploymentDrawerOpen || curDep !== "none") depDet.open = true;
    depDet.addEventListener("toggle", () => {
      if (depDet.open === deploymentDrawerOpen) return;
      deploymentDrawerOpen = depDet.open;
    });

    const depSum = document.createElement("summary");
    const depSumTitle = document.createElement("span");
    depSumTitle.textContent = "Deployment zones";
    const depSumBadge = document.createElement("span");
    depSumBadge.className = curDep !== "none" ? "platform-drawer-badge is-on" : "platform-drawer-badge";
    depSumBadge.textContent = curDep !== "none" ? curDepLabel : "Off";
    depSum.append(depSumTitle, depSumBadge);

    const depBody = document.createElement("div");
    depBody.className = "platform-drawer-body";
    const depChips = document.createElement("div");
    depChips.id = "platform-deployment-chips";
    depChips.className = "platform-compact-chips";
    for (const dp of DEPLOYMENT_PRESETS) {
      const b = document.createElement("button");
      b.type = "button";
      b.dataset.deploymentId = dp.id;
      b.className = curDep === dp.id ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
      b.textContent = dp.label;
      b.addEventListener("click", async () => {
        const res = await apiJson("/api/platform/deployment", {
          method: "PUT",
          body: { boardId: activeBoardId, preset: dp.id },
        });
        if (res.snapshot) applySnapshot(res.snapshot);
      });
      depChips.append(b);
    }
    depBody.append(depChips);
    depDet.append(depSum, depBody);
    setupCard.append(depDet);
  }

  // 4c. Live rectified camera toggle + FPS selector (grayed out with tooltip when no camera is active)
  if (f.physicalScale || f.measuringTools || cfg?.surface?.backgroundMode === "camera-snapshot") {
    const camConnected = hasConnectedCamera();
    const liveOn = liveCamera.isEnabled();
    const liveCamActive = isLiveCameraDisplayActive();
    const liveRow = document.createElement("div");
    liveRow.className = "platform-live-row";

    const liveSwitchWrap = document.createElement("span");
    liveSwitchWrap.className = "platform-tooltip-wrap platform-live-switch-wrap";
    liveSwitchWrap.title = camConnected ? "Stream live tabletop camera behind overlays" : CAMERA_REQUIRED_TOOLTIP;

    const liveSwitch = document.createElement("button");
    liveSwitch.id = "platform-live-camera-switch";
    liveSwitch.type = "button";
    liveSwitch.className = `dashboard-switch platform-live-switch${!camConnected ? " is-camera-disabled" : ""}`;
    liveSwitch.setAttribute("role", "switch");
    liveSwitch.setAttribute("aria-checked", (liveOn && camConnected) ? "true" : "false");
    liveSwitch.disabled = !camConnected;
    liveSwitch.title = camConnected ? "Stream live tabletop camera behind overlays" : CAMERA_REQUIRED_TOOLTIP;
    const lbl = document.createElement("span");
    lbl.className = "dashboard-switch-label";
    const dot = document.createElement("span");
    dot.className = `platform-live-dot${liveCamActive ? " is-live" : ""}`;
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
    liveSwitch.addEventListener("click", () => {
      if (!hasConnectedCamera() && !liveCamera.isEnabled()) return;
      void setDashboardLiveCameraMode(!liveCamera.isEnabled());
    });
    liveSwitchWrap.append(liveSwitch);

    const fpsWrap = document.createElement("span");
    fpsWrap.className = "platform-tooltip-wrap";
    fpsWrap.title = liveCamActive ? "Target framerate for live tabletop camera" : CAMERA_REQUIRED_TOOLTIP;
    const fpsSel = document.createElement("select");
    fpsSel.id = "platform-live-fps-select";
    fpsSel.className = `platform-fps-select${liveCamActive ? "" : " is-camera-disabled"}`;
    fpsSel.setAttribute("aria-label", "Live camera FPS");
    fpsSel.title = liveCamActive ? "Target framerate for live tabletop camera" : CAMERA_REQUIRED_TOOLTIP;
    fpsSel.disabled = !liveCamActive;
    const curFps = liveCamera.getTargetFps?.() || getPreferredLiveCameraFps();
    const fpsChoices = LIVE_FPS_OPTIONS.includes(curFps) ? LIVE_FPS_OPTIONS : [...LIVE_FPS_OPTIONS, curFps].sort((a, b) => a - b);
    for (const val of fpsChoices) {
      fpsSel.add(new Option(`${val} fps`, String(val), val === curFps, val === curFps));
    }
    fpsSel.addEventListener("change", () => void setDashboardLiveCameraFps(Number(fpsSel.value)));
    fpsWrap.append(fpsSel);

    liveRow.append(liveSwitchWrap, fpsWrap);
    setupCard.append(liveRow);
  }

  // 4d. Optional Object Masking Options (only when base detection is ON or bases exist)
  const baseCount = snapshot?.detectedBases?.length ?? 0;
  const baseOpts = snapshot?.baseDetectionOptions ?? { snapToBases: true, blackoutBases: true, blackoutPaddingMm: 3 };
  if (f.measuringTools && (baseDetectTimer || baseCount > 0)) {
    void probeBaseModelStatusOnce();
    const baseCard = document.createElement("div");
    baseCard.id = "platform-base-detection-card";
    baseCard.className = "platform-subblock platform-tool-options";

    const baseTitle = document.createElement("span");
    baseTitle.className = "platform-field-label";
    const aiTag = snapshot?.battlemap?.src ? " · Pixel-Mask" : (baseModelStatus.available ? " · Auto-Mask" : "");
    baseTitle.textContent = `Object masking (${baseCount} ${baseCount === 1 ? "object" : "objects"})${aiTag}`;

    const toggleRow = document.createElement("div");
    toggleRow.className = "platform-compact-chips";

    const snapBtn = document.createElement("button");
    snapBtn.id = "platform-snap-bases-btn";
    snapBtn.type = "button";
    const snapOn = baseOpts.snapToBases !== false;
    snapBtn.className = snapOn ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
    snapBtn.textContent = snapOn ? "Snap to objects: On" : "Snap to objects: Off";
    snapBtn.title = "Snap Measure, Radius & Cone directly to detected tabletop objects";
    snapBtn.addEventListener("click", () => void updateBaseDetectionOptions({ snapToBases: !snapOn }));

    const blackoutBtn = document.createElement("button");
    blackoutBtn.id = "platform-blackout-bases-btn";
    blackoutBtn.type = "button";
    const blkOn = baseOpts.blackoutBases !== false;
    blackoutBtn.className = blkOn ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
    blackoutBtn.textContent = blkOn ? "Blackout on map: On" : "Blackout on map: Off";
    blackoutBtn.title = "Cut out exact physical figure silhouettes on battlemaps so projector light never hits minis";
    blackoutBtn.addEventListener("click", async () => {
      await updateBaseDetectionOptions({ blackoutBases: !blkOn });
      if (snapshot?.battlemap?.src) {
        await setActiveBattlemap({ blackoutBases: !blkOn });
      }
    });

    toggleRow.append(snapBtn, blackoutBtn);
    baseCard.append(baseTitle, toggleRow);
    setupCard.append(baseCard);
  }

  if (setupCard.childElementCount > 1) {
    host.append(setupCard);
  }

  // 1i. Compact Scoreboard Controls (ONLY when side scoreboard is enabled on this board!)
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

  // 1j. Clean 1-line status hint
  const statusEl = document.createElement("p");
  statusEl.id = "platform-tools-status";
  statusEl.className = "settings-hint";
  statusEl.textContent = statusMessage ||
    (size && !dockMode ? `Table scale: ${size.width} × ${size.height} ${size.unit}` : "Shortcuts: Ctrl+Z undo · Del remove selected");
  if (statusEl.textContent) host.append(statusEl);
}

// ---------------------------------------------------------------------------
// 2. New Board Popup Wizard (<dialog id="new-board-wizard-dialog">)
//    Only for Board Games (from image) and Package Imports (.zip).
//    Wargame mode is built-in directly in the Board dropdown!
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
  wizard = createDefaultWizardState("boardgame");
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
  if (isPackage && !wizard.packageFile) {
    wizard.step = 2;
    setWizardStatus("Please choose a .zip board package file first.");
    renderNewBoardWizard();
    return;
  }
  if (!isPackage && !wizard.imageFile) {
    wizard.step = 2;
    setWizardStatus("Please choose a board image (PNG, JPG, or WEBP) first.");
    renderNewBoardWizard();
    return;
  }
  const boardName = wizard.name.trim() ||
    (wizard.imageFile ? wizard.imageFile.name.replace(/\.[^.]+$/, "").trim() : "New Board");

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
    } else {
      const form = new FormData();
      form.append("image", wizard.imageFile, wizard.imageFile.name);
      form.append("boardName", boardName);
      const uploadResp = await fetch("/api/boards/import", { method: "POST", body: form });
      const uploadData = await uploadResp.json().catch(() => ({}));
      if (!uploadResp.ok) throw new Error(uploadData?.error || `Image upload failed (${uploadResp.status})`);
      createdBoardId = uploadData.boardId ?? uploadData.board?.boardId ?? "";

      const anyPlatformEnabled = Object.values(wizard.features).some(Boolean);
      if (createdBoardId && anyPlatformEnabled) {
        const config = {
          gameCategory: "boardgame",
          features: { ...wizard.features },
          ...(wizard.features.physicalScale ? {
            physicalSize: { width: Number(wizard.width) || 36, height: Number(wizard.height) || 24, unit: wizard.unit },
            surface: {
              backgroundMode: "image",
              matContrast: "dark",
              gridOverlay: { enabled: false, kind: wizard.gridKind, spacing: wizard.unit === "in" ? 1 : 5, unit: wizard.unit, showOnProjector: false, showOnDashboard: true },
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
      }
    }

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
          } catch { /* best-effort */ }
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
  const totalSteps = isPackage ? 2 : 3;
  const stepNames = isPackage
    ? ["1. Source", "2. Import .zip Package"]
    : ["1. Source", "2. Name & Board Image", "3. Optional Features"];

  if (stepsEl) {
    stepsEl.textContent = stepNames.map((s, i) => (i + 1 === wizard.step ? `[ ${s} ]` : s)).join("   ·   ");
  }
  if (statusEl) statusEl.textContent = wizard.error;
  body.replaceChildren();
  footer.replaceChildren();

  // Step 1: Board Game (from image) OR Import Package (.zip)
  if (wizard.step === 1) {
    const intro = document.createElement("p");
    intro.className = "settings-hint";
    intro.textContent = "Create a custom board from an image or import a shared .zip board package.";
    body.append(intro);

    const cards = document.createElement("div");
    cards.className = "platform-category-grid";
    for (const cat of [
      { id: "boardgame", title: "Board Game", desc: "Printed board photo with rooms & animations (e.g. Nemesis, Frostpunk)." },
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

    const wargameNote = document.createElement("p");
    wargameNote.className = "settings-hint";
    wargameNote.textContent = "Tip: For Warhammer, OPR, RPG battlemaps, Fog of War, grids & measuring tools, select the built-in \"Wargame / RPG\" mode directly in the Board dropdown.";
    body.append(wargameNote);
  }

  // Step 2: Import .zip OR Name & Board Image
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
    nameIn.placeholder = "e.g. Zombicide Main Board";
    nameIn.addEventListener("input", () => { wizard.name = nameIn.value; });
    body.append(labeledField("Board name", nameIn));

    const imgWrap = document.createElement("div");
    imgWrap.className = "platform-field";
    const imgTitle = document.createElement("span");
    imgTitle.className = "platform-field-label";
    imgTitle.textContent = "Board image";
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
      : "Required for printed board games (PNG, JPG, or WEBP).";
    imgWrap.append(imgTitle, imgLbl, imgHint);
    body.append(imgWrap);
  }

  // Step 3: Optional Features (boardgame)
  if (wizard.step === 3 && !isPackage) {
    const intro = document.createElement("p");
    intro.className = "settings-hint";
    intro.textContent = "Optional tabletop add-ons for this board — you can toggle any of these later under Settings → Board.";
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
        "Measuring tape & overlays",
        wizard.features.measuringTools,
        v => { wizard.features.measuringTools = v; },
        "Adds Measure, Line of Sight, Radius, Blast, Cone & Cutout tools to the Dashboard.",
      ).wrap,
      checkboxRow(
        "Toggleable layers",
        wizard.features.layers,
        v => { wizard.features.layers = v; },
        "Group zones or markings into layers you can switch on and off during play.",
      ).wrap,
      checkboxRow(
        "3D terrain shadow masking",
        wizard.features.terrainOcclusion3d,
        v => { wizard.features.terrainOcclusion3d = v; },
        "Cut out tall 3D pieces so floor effects never project onto walls or roofs.",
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

  // Footer Navigation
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
      if (wizard.step === 2 && !isPackage && !wizard.imageFile) {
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

  // Module 1: Real-world size, table calibration & grid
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

    const camReadyForCal = hasConnectedCamera();
    const autoCalTableBtn = document.createElement("button");
    autoCalTableBtn.id = "platform-auto-calibrate-table";
    autoCalTableBtn.type = "button";
    autoCalTableBtn.className = camReadyForCal ? "rd-btn rd-btn-ghost" : "rd-btn rd-btn-ghost is-camera-disabled";
    autoCalTableBtn.textContent = "Auto-calibrate table (Camera)";
    autoCalTableBtn.disabled = !camReadyForCal;
    autoCalTableBtn.title = camReadyForCal ? "Automatically detect physical table corners & shape via camera" : CAMERA_REQUIRED_TOOLTIP;
    autoCalTableBtn.addEventListener("click", async () => {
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
    manualAlignBtn.addEventListener("click", () => {
      document.getElementById("align-mode-button")?.click();
    });

    const scaleWizardBtn = document.createElement("button");
    scaleWizardBtn.id = "platform-calibrate-scale-bar";
    scaleWizardBtn.type = "button";
    scaleWizardBtn.className = "rd-btn rd-btn-ghost";
    scaleWizardBtn.textContent = "Calibrate global scale (Measure bar)";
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

  // Module 2: Measuring tape & overlays
  const modMeasure = document.createElement("div");
  modMeasure.className = "platform-module-card";
  modMeasure.append(checkboxRow(
    "Measuring tape & DM tools",
    f.measuringTools,
    (enabled) => savePatch({ features: { measuringTools: enabled } }),
    "Adds Measure, Fog of War, Freehand, Radius, Box, Cone, Cutout, Note & Ping tools to the Dashboard.",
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
    const maskRow = checkboxRow("Cut out 3D buildings from floor projection", maskFloor, v => { maskFloor = v; });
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
      occlusionOptions: { ...occOpts, maskFloorBy3dTerrain: maskFloor },
    }));
    body.append(
      labeledField(`Projector height (${unitLabel})`, projHeightIn),
      labeledField(`Projector offset from top edge (${unitLabel})`, projOffsetIn),
      maskRow.wrap,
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
// 4. Interactive Stage Gestures (Measure, LoS, Radius, Blast, Cone, Beam, Objective, Ping, Drag-to-Move)
// ---------------------------------------------------------------------------

let liveSocketSender = null;
let lastRulerPreviewSentAt = 0;
let pendingRulerPreviewTimer = null;
let pendingRulerPreviewPayload = null;
let rulerPreviewInFlight = false;
let lastStampPreviewSentAt = 0;
let pendingStampPreviewTimer = null;
let pendingStampPreviewPayload = null;
let stampPreviewInFlight = false;

function dispatchRulerPreviewNow(ruler, { forceHttp = false } = {}) {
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
  if (rulerPreviewInFlight && !forceHttp) {
    pendingRulerPreviewPayload = ruler ?? null;
    return;
  }
  rulerPreviewInFlight = true;
  void fetch("/api/platform/tools/ruler/preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ boardId: activeBoardId, ruler: ruler ?? null }),
  }).catch(() => {}).finally(() => {
    rulerPreviewInFlight = false;
    if (pendingRulerPreviewPayload !== null) {
      const next = pendingRulerPreviewPayload;
      pendingRulerPreviewPayload = null;
      dispatchRulerPreviewNow(next);
    }
  });
}

function sendLiveRulerPreview(ruler, { immediate = false } = {}) {
  if (pendingRulerPreviewTimer) {
    clearTimeout(pendingRulerPreviewTimer);
    pendingRulerPreviewTimer = null;
  }
  const hasWs = typeof liveSocketSender === "function";
  const minGapMs = hasWs ? 55 : 120;
  const now = performance.now();
  if (immediate || now - lastRulerPreviewSentAt >= minGapMs) {
    pendingRulerPreviewPayload = null;
    dispatchRulerPreviewNow(ruler, { forceHttp: immediate && ruler === null });
    return;
  }
  pendingRulerPreviewPayload = ruler ?? null;
  pendingRulerPreviewTimer = setTimeout(() => {
    pendingRulerPreviewTimer = null;
    const next = pendingRulerPreviewPayload;
    pendingRulerPreviewPayload = null;
    dispatchRulerPreviewNow(next);
  }, Math.max(12, minGapMs - (now - lastRulerPreviewSentAt)));
}

function dispatchStampPreviewNow(stamp, { forceHttp = false } = {}) {
  lastStampPreviewSentAt = performance.now();
  const payload = {
    type: "platform-stamp-preview",
    boardId: activeBoardId,
    stamp: stamp ?? null,
  };
  if (typeof liveSocketSender === "function") {
    try {
      liveSocketSender(payload);
      return;
    } catch { /* fall through to HTTP relay */ }
  }
  if (stampPreviewInFlight && !forceHttp) {
    pendingStampPreviewPayload = stamp ?? null;
    return;
  }
  stampPreviewInFlight = true;
  void fetch("/api/platform/tools/stamp/preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ boardId: activeBoardId, stamp: stamp ?? null }),
  }).catch(() => {}).finally(() => {
    stampPreviewInFlight = false;
    if (pendingStampPreviewPayload !== null) {
      const next = pendingStampPreviewPayload;
      pendingStampPreviewPayload = null;
      dispatchStampPreviewNow(next);
    }
  });
}

function sendLiveStampPreview(stamp, { immediate = false } = {}) {
  if (pendingStampPreviewTimer) {
    clearTimeout(pendingStampPreviewTimer);
    pendingStampPreviewTimer = null;
  }
  const hasWs = typeof liveSocketSender === "function";
  const minGapMs = hasWs ? 55 : 120;
  const now = performance.now();
  if (immediate || now - lastStampPreviewSentAt >= minGapMs) {
    pendingStampPreviewPayload = null;
    dispatchStampPreviewNow(stamp, { forceHttp: immediate && stamp === null });
    return;
  }
  pendingStampPreviewPayload = stamp ?? null;
  pendingStampPreviewTimer = setTimeout(() => {
    pendingStampPreviewTimer = null;
    const next = pendingStampPreviewPayload;
    pendingStampPreviewPayload = null;
    dispatchStampPreviewNow(next);
  }, Math.max(12, minGapMs - (now - lastStampPreviewSentAt)));
}

function commitMeasurement(startAnchor, endAnchor, isLos) {
  const boardId = activeBoardId;
  if (!boardId || !startAnchor || !endAnchor) return;
  const seg = resolveMeasureSegment(startAnchor, endAnchor);
  clearPendingMeasure();

  if (Math.hypot(seg.end[0] - seg.start[0], seg.end[1] - seg.start[1]) < 0.002) {
    setStatus('Bases touching (0.0").');
    return;
  }
  const measureUnit = getSelectedMeasureUnit();
  const newRuler = {
    id: `ruler-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    start: seg.start,
    end: seg.end,
    unit: measureUnit,
    color: selectedColor,
    checkLoS: isLos,
    rangeBands: getMeasureRangeBandsForUnit(measureUnit),
    persistent: true,
  };
  void apiJson("/api/platform/tools/ruler", {
    method: "POST",
    body: { boardId, ruler: newRuler },
  }).then(async res => {
    const created = structuredClone(res?.ruler ?? newRuler);
    if (res?.snapshot) applySnapshot(res.snapshot);
    else await refreshSnapshot(boardId);
    selectObject({ kind: "ruler", id: created.id });
    const dist = measureBoardDistance(created.start, created.end, snapshot?.config?.physicalSize, created.unit);
    setStatus(`${isLos ? "LoS: " : ""}${formatDistance(dist.distance, dist.unit, 1)}${seg.snapped ? " (rim-to-rim)" : ""}`);
    pushUndoEntry(isLos ? "Line of Sight" : "Measure", async () => {
      const r = await apiJson("/api/platform/tools/ruler", { method: "DELETE", body: { boardId, id: created.id } });
      if (r.snapshot) applySnapshot(r.snapshot);
      if (selectedObject?.id === created.id) selectObject(null);
    }, async () => {
      const r = await apiJson("/api/platform/tools/ruler", { method: "POST", body: { boardId, ruler: created } });
      if (r.snapshot) applySnapshot(r.snapshot);
      else await refreshSnapshot(boardId);
      selectObject({ kind: "ruler", id: created.id });
    });
  });
}

function commitNewStamp(stampObj, undoLabel, { openInlineEditor = false } = {}) {
  const boardId = activeBoardId;
  if (!boardId || !stampObj) return;
  void apiJson("/api/platform/tools/stamp", {
    method: "POST",
    body: { boardId, stamp: stampObj },
  }).then(async res => {
    const created = structuredClone(res?.stamp ?? stampObj);
    await refreshSnapshot(boardId);
    selectObject({ kind: "stamp", id: created.id });
    if (openInlineEditor && (created.kind === "note" || created.kind === "ring")) {
      openInlineNoteEditor(created.id, { selectAll: true });
    }
    setStatus(`Placed ${created.label || undoLabel} — drag to move or Del to remove.`);
    pushUndoEntry(`Place ${undoLabel}`, async () => {
      const r = await apiJson("/api/platform/tools/stamp", { method: "DELETE", body: { boardId, id: created.id } });
      if (r.snapshot) applySnapshot(r.snapshot);
      if (selectedObject?.id === created.id) selectObject(null);
      if (inlineNoteEditStampId === created.id) closeInlineNoteEditor();
    }, async () => {
      await apiJson("/api/platform/tools/stamp", { method: "POST", body: { boardId, stamp: created } });
      await refreshSnapshot(boardId);
      selectObject({ kind: "stamp", id: created.id });
    });
  });
}

function closeInlineNoteEditor() {
  inlineNoteEditStampId = null;
  document.getElementById("platform-note-inline-editor")?.remove();
}

function openInlineNoteEditor(stampId, { selectAll = false } = {}) {
  if (typeof document === "undefined" || isOutputOrSsrPage()) return;
  const st = (snapshot?.stamps ?? []).find(s => s.id === stampId);
  if (!st || !st.center) {
    closeInlineNoteEditor();
    return;
  }
  const area = document.querySelector(".projection-area");
  const canvas = document.getElementById("fx-canvas") || document.getElementById("board-image");
  if (!area || !canvas) return;

  closeInlineNoteEditor();
  inlineNoteEditStampId = stampId;

  const areaRect = area.getBoundingClientRect();
  const canvasRect = canvas.getBoundingClientRect();
  const anchorX = (canvasRect.left - areaRect.left) + st.center[0] * canvasRect.width;
  const anchorY = (canvasRect.top - areaRect.top) + st.center[1] * canvasRect.height;

  const pop = document.createElement("div");
  pop.id = "platform-note-inline-editor";
  pop.className = "platform-note-inline-editor";
  pop.dataset.stampId = stampId;
  for (const evt of ["pointerdown", "pointermove", "pointerup", "touchstart", "mousedown", "click"]) {
    pop.addEventListener(evt, e => e.stopPropagation());
  }

  const input = document.createElement("input");
  input.id = "platform-note-inline-input";
  input.type = "text";
  input.value = st.label || "";
  input.maxLength = 64;
  input.placeholder = "Type label text…";
  input.setAttribute("aria-label", "Edit label text");

  let activeColor = st.color || selectedColor;
  let committed = false;
  const saveChanges = async ({ closeAfter = true } = {}) => {
    if (committed) return;
    committed = true;
    const latest = (snapshot?.stamps ?? []).find(s => s.id === stampId) || st;
    const nextLabel = input.value.trim() || "Note";
    const changed = nextLabel !== (latest.label || "") || activeColor !== (latest.color || "");
    if (closeAfter) closeInlineNoteEditor();
    if (!changed) return;
    selectedNoteText = nextLabel;
    const prevSaved = structuredClone(latest);
    const nextSaved = { ...structuredClone(latest), label: nextLabel, color: activeColor, strokeColor: activeColor };
    latest.label = nextLabel;
    latest.color = activeColor;
    latest.strokeColor = activeColor;
    window.TT_BEAMER_PLATFORM_OVERLAY?.setSnapshot?.(snapshot);
    const boardId = activeBoardId;
    await apiJson("/api/platform/tools/stamp", {
      method: "POST",
      body: { boardId, stamp: nextSaved },
    });
    await refreshSnapshot(boardId);
    setStatus(`Updated label: "${nextLabel}".`);
    pushUndoEntry("Edit label", async () => {
      await apiJson("/api/platform/tools/stamp", { method: "POST", body: { boardId, stamp: prevSaved } });
      await refreshSnapshot(boardId);
    }, async () => {
      await apiJson("/api/platform/tools/stamp", { method: "POST", body: { boardId, stamp: nextSaved } });
      await refreshSnapshot(boardId);
    });
  };

  // Live optimistic update on the canvas as the user types!
  input.addEventListener("input", () => {
    const live = (snapshot?.stamps ?? []).find(s => s.id === stampId);
    if (live) {
      live.label = input.value;
      window.TT_BEAMER_PLATFORM_OVERLAY?.setSnapshot?.(snapshot);
    }
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void saveChanges({ closeAfter: true });
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      const live = (snapshot?.stamps ?? []).find(s => s.id === stampId);
      if (live) {
        live.label = st.label || "";
        live.color = st.color;
        live.strokeColor = st.strokeColor;
        window.TT_BEAMER_PLATFORM_OVERLAY?.setSnapshot?.(snapshot);
      }
      closeInlineNoteEditor();
    }
  });

  const saveBtn = document.createElement("button");
  saveBtn.id = "platform-note-inline-save";
  saveBtn.type = "button";
  saveBtn.className = "rd-btn rd-btn-primary platform-note-inline-btn";
  saveBtn.textContent = "OK";
  saveBtn.title = "Save label (Enter)";
  saveBtn.addEventListener("click", () => void saveChanges({ closeAfter: true }));

  const delBtn = document.createElement("button");
  delBtn.id = "platform-note-inline-delete";
  delBtn.type = "button";
  delBtn.className = "rd-btn rd-btn-ghost platform-note-inline-btn";
  delBtn.textContent = "×";
  delBtn.title = "Delete label";
  delBtn.addEventListener("click", () => {
    committed = true;
    closeInlineNoteEditor();
    void deleteObjectByRef({ kind: "stamp", id: stampId }, { recordUndo: true });
  });

  const topRow = document.createElement("div");
  topRow.className = "platform-note-inline-row";
  topRow.append(input, saveBtn, delBtn);

  const colorRow = document.createElement("div");
  colorRow.className = "platform-note-inline-colors";
  for (const sw of COLOR_SWATCHES) {
    const dot = document.createElement("button");
    dot.type = "button";
    dot.className = activeColor?.toLowerCase() === sw.hex.toLowerCase() ? "platform-color-swatch is-active" : "platform-color-swatch";
    dot.style.backgroundColor = sw.hex;
    dot.title = sw.label;
    dot.addEventListener("click", () => {
      activeColor = sw.hex;
      for (const b of colorRow.querySelectorAll(".platform-color-swatch")) {
        b.classList.toggle("is-active", b === dot);
      }
      const live = (snapshot?.stamps ?? []).find(s => s.id === stampId);
      if (live) {
        live.color = sw.hex;
        live.strokeColor = sw.hex;
        window.TT_BEAMER_PLATFORM_OVERLAY?.setSnapshot?.(snapshot);
      }
    });
    colorRow.append(dot);
  }

  pop.append(topRow, colorRow);
  area.append(pop);

  const popW = Math.max(220, pop.offsetWidth || 240);
  const popH = Math.max(76, pop.offsetHeight || 82);
  const left = Math.max(8, Math.min(Math.max(8, areaRect.width - popW - 8), anchorX - popW * 0.5));
  const topAbove = anchorY - popH - 28;
  const top = topAbove >= 8 ? topAbove : Math.min(Math.max(8, areaRect.height - popH - 8), anchorY + 18);
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;

  requestAnimationFrame(() => {
    try {
      input.focus();
      if (selectAll) input.select();
      else input.setSelectionRange(input.value.length, input.value.length);
    } catch {}
  });
}

function buildConeStamp(origin, aimPt, id = null) {
  const rot = angleDegBetweenBoardPoints(origin, aimPt);
  return {
    id: id || `cone-${Date.now().toString(36)}`,
    kind: "cone",
    center: origin,
    length: selectedConeLengthIn,
    angleDeg: selectedConeAngleDeg,
    rotationDeg: Number(rot.toFixed(1)),
    unit: "in",
    color: selectedColor,
    strokeColor: selectedColor,
    fillOpacity: 0.24,
    label: `${selectedConeLengthIn}" Cone`,
  };
}

function buildCutoutRectStamp(p1, p2, id = null) {
  const x0 = Math.max(-0.05, Math.min(1.05, Math.min(p1[0], p2[0])));
  const y0 = Math.max(-0.05, Math.min(1.05, Math.min(p1[1], p2[1])));
  const x1 = Math.max(x0 + 0.006, Math.min(1.05, Math.max(p1[0], p2[0])));
  const y1 = Math.max(y0 + 0.006, Math.min(1.05, Math.max(p1[1], p2[1])));
  return {
    id: id || `cutout-rect-${Date.now().toString(36)}`,
    kind: "cutout",
    cutoutShape: "rect",
    rect: [Number(x0.toFixed(5)), Number(y0.toFixed(5)), Number(x1.toFixed(5)), Number(y1.toFixed(5))],
    center: [Number(((x0 + x1) * 0.5).toFixed(5)), Number(((y0 + y1) * 0.5).toFixed(5))],
    color: "#000000",
    strokeColor: "#000000",
    label: "Cutout (Rect)",
  };
}

function buildCutoutBrushStamp(points, id = null) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return {
    id: id || `cutout-brush-${Date.now().toString(36)}`,
    kind: "cutout",
    cutoutShape: "brush",
    center: [Number(((minX + maxX) * 0.5).toFixed(5)), Number(((minY + maxY) * 0.5).toFixed(5))],
    points: points.map(([x, y]) => [Number(x.toFixed(5)), Number(y.toFixed(5))]),
    brushSizeIn: selectedCutoutBrushSizeIn,
    color: "#000000",
    strokeColor: "#000000",
    label: "Cutout (Brush)",
  };
}

function getCutoutBrushCursorPreview(pt) {
  const size = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };
  const rxNorm = Math.max(0.008, unitToBoard(selectedCutoutBrushSizeIn * 0.5, "x", size, "in"));
  const ryNorm = Math.max(0.008, unitToBoard(selectedCutoutBrushSizeIn * 0.5, "y", size, "in"));
  return {
    point: pt,
    rxNorm,
    ryNorm,
    color: "#e2e8f0",
    fillColor: "rgba(8, 12, 22, 0.45)",
    solid: true,
  };
}

function buildBoxStamp(p1, p2, id = null) {
  const size = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };
  const unit = size.unit || "in";
  const wVal = Math.max(0.5, Math.abs(p2[0] - p1[0]) * (Number(size.width) || 44));
  const hVal = Math.max(0.5, Math.abs(p2[1] - p1[1]) * (Number(size.height) || 30));
  const mid = [(p1[0] + p2[0]) * 0.5, (p1[1] + p2[1]) * 0.5];
  return {
    id: id || `box-${Date.now().toString(36)}`,
    kind: "rect",
    center: mid,
    width: Number(wVal.toFixed(2)),
    height: Number(hVal.toFixed(2)),
    rotationDeg: 0,
    unit,
    color: selectedColor,
    strokeColor: selectedColor,
    fillOpacity: 0.16,
    dashed: selectedBoxDashed,
    label: `${formatDistance(wVal, unit, 1)} × ${formatDistance(hVal, unit, 1)}`,
  };
}

function buildFreehandStamp(points, id = null, drawMode = selectedDrawMode) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const isHighlighter = drawMode === "highlighter";
  return {
    id: id || `draw-${Date.now().toString(36)}`,
    kind: "freehand",
    center: [(minX + maxX) * 0.5, (minY + maxY) * 0.5],
    points: points.map(([x, y]) => [Number(x.toFixed(5)), Number(y.toFixed(5))]),
    color: selectedColor,
    strokeColor: selectedColor,
    strokeWidth: isHighlighter ? Math.min(30, selectedDrawWidthPx * 2.6) : selectedDrawWidthPx,
    strokeOpacity: isHighlighter ? 0.36 : 0.95,
    label: isHighlighter ? "Highlight" : "Sketch",
  };
}

function buildArrowStamp(start, end, id = null) {
  return {
    id: id || `arrow-${Date.now().toString(36)}`,
    kind: "arrow",
    center: start,
    target: end,
    color: selectedColor,
    strokeColor: selectedColor,
    strokeWidth: selectedDrawWidthPx,
    label: "Arrow",
  };
}

function buildFxBrushStamp(points, id = null) {
  const anim = getSelectedBrushAnimation();
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return {
    id: id || `fx-${Date.now().toString(36)}`,
    kind: "fx-brush",
    fxMode: "paint",
    center: [Number(((minX + maxX) * 0.5).toFixed(5)), Number(((minY + maxY) * 0.5).toFixed(5))],
    points: points.map(([x, y]) => [Number(x.toFixed(5)), Number(y.toFixed(5))]),
    brushAnimId: anim?.id || "brush-fire",
    effect: anim?.effect || "fire",
    assetType: anim?.assetType || "coded",
    assetRef: anim?.assetRef || anim?.effect || "fire",
    color: anim?.color || "#ff6b1a",
    strokeColor: anim?.color || "#ff6b1a",
    secondaryColor: anim?.secondaryColor || "#fde047",
    brushSizeIn: selectedFxBrushSizeIn,
    opacity: selectedFxOpacity,
    brushHardness: selectedFxHardness,
    intensity: anim?.intensity ?? 1.0,
    speed: anim?.speed ?? 1.0,
    softEdge: selectedFxHardness < 0.92,
    blendMode: anim?.blendMode || "source-over",
    label: anim?.name || "FX Brush",
  };
}

function buildFxEraseStamp(points, { sizeIn = selectedEraseSizeIn, hardness = selectedEraseHardness, id = null } = {}) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return {
    id: id || `fx-erase-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
    kind: "fx-brush",
    fxMode: "erase",
    center: [Number(((minX + maxX) * 0.5).toFixed(5)), Number(((minY + maxY) * 0.5).toFixed(5))],
    points: points.map(([x, y]) => [Number(x.toFixed(5)), Number(y.toFixed(5))]),
    brushAnimId: "all",
    effect: "fire",
    assetType: "coded",
    assetRef: "fire",
    brushSizeIn: sizeIn,
    opacity: 1,
    brushHardness: hardness,
    softEdge: hardness < 0.92,
    label: "FX Eraser",
  };
}

function hasAnyPaintedFxBrush() {
  return (snapshot?.stamps ?? []).some(s => s?.kind === "fx-brush" && s.fxMode !== "erase");
}

function getEraseCursorPreview(pt, { sizeIn = selectedEraseSizeIn, hardness = selectedEraseHardness, isTouch = false } = {}) {
  const size = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };
  const mul = isTouch ? 1.15 : 1.0;
  const rxNorm = Math.max(0.008, unitToBoard(sizeIn * 0.5 * mul, "x", size, "in"));
  const ryNorm = Math.max(0.008, unitToBoard(sizeIn * 0.5 * mul, "y", size, "in"));
  return {
    point: pt,
    rxNorm,
    ryNorm,
    color: "#f43f5e",
    fillColor: "rgba(244, 63, 94, 0.16)",
    solid: hardness >= 0.92,
  };
}

function getFxBrushCursorPreview(pt) {
  if (selectedFxMode === "erase") {
    return getEraseCursorPreview(pt, { sizeIn: selectedFxBrushSizeIn, hardness: selectedFxHardness });
  }
  const anim = getSelectedBrushAnimation();
  const size = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };
  const rxNorm = Math.max(0.01, unitToBoard(selectedFxBrushSizeIn * 0.5, "x", size, "in"));
  const ryNorm = Math.max(0.01, unitToBoard(selectedFxBrushSizeIn * 0.5, "y", size, "in"));
  return {
    point: pt,
    rxNorm,
    ryNorm,
    color: anim?.color || "#ff6b1a",
    fillColor: "rgba(255, 255, 255, 0.12)",
    solid: selectedFxHardness >= 0.92,
  };
}

function getEraserRadiusNorm(isTouch = false) {
  if (activeTool === "erase") {
    const size = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };
    const rx = unitToBoard(selectedEraseSizeIn * 0.5, "x", size, "in");
    const ry = unitToBoard(selectedEraseSizeIn * 0.5, "y", size, "in");
    const base = Math.max(0.012, (rx + ry) * 0.5);
    return isTouch ? base * 1.2 : base;
  }
  const base = selectedDrawWidthPx <= 3 ? 0.022 : (selectedDrawWidthPx >= 10 ? 0.044 : 0.032);
  return isTouch ? base * 1.35 : base;
}

function stampIntersectsEraser(st, pt, radiusNorm, physicalSize) {
  if (!st?.center) return false;
  // FX Brush effects are erased PARTIALLY via feathered mask strokes (never whole-deleted on touch!)
  if (st.kind === "fx-brush") return false;
  if (st.kind === "cutout") {
    if (st.cutoutShape === "brush") {
      const pts = Array.isArray(st.points) && st.points.length ? st.points : [st.center];
      const rx = unitToBoard((Number(st.brushSizeIn) || 2.5) * 0.5, "x", physicalSize, "in");
      const ry = unitToBoard((Number(st.brushSizeIn) || 2.5) * 0.5, "y", physicalSize, "in");
      const thresh = Math.max(radiusNorm, (rx + ry) * 0.5);
      if (pts.length === 1) return Math.hypot(pt[0] - pts[0][0], pt[1] - pts[0][1]) <= thresh;
      for (let k = 0; k < pts.length - 1; k++) {
        if (distPointToSegment(pt, pts[k], pts[k + 1]) <= thresh) return true;
      }
      return false;
    }
    if (Array.isArray(st.rect) && st.rect.length === 4) {
      return pt[0] >= st.rect[0] - radiusNorm && pt[0] <= st.rect[2] + radiusNorm
        && pt[1] >= st.rect[1] - radiusNorm && pt[1] <= st.rect[3] + radiusNorm;
    }
    return false;
  }
  if (st.kind === "freehand" && Array.isArray(st.points) && st.points.length >= 2) {
    for (let k = 0; k < st.points.length - 1; k++) {
      if (distPointToSegment(pt, st.points[k], st.points[k + 1]) <= radiusNorm) return true;
    }
    return false;
  }
  if (st.kind === "arrow" && st.target) {
    return distPointToSegment(pt, st.center, st.target) <= radiusNorm;
  }
  if (st.kind === "note") {
    const noteHit = Math.max(radiusNorm, 0.042);
    return Math.hypot(pt[0] - st.center[0], pt[1] - st.center[1]) <= noteHit
      || Math.hypot(pt[0] - st.center[0], pt[1] - (st.center[1] - 0.032)) <= noteHit;
  }
  if (Math.hypot(pt[0] - st.center[0], pt[1] - st.center[1]) <= Math.max(radiusNorm, 0.032)) {
    return true;
  }
  const shapeKind = st.kind === "effect" ? "circle" : st.kind;
  const poly = generateParametricPolygon({ ...st, kind: shapeKind }, st.center, physicalSize, st.rotationDeg ?? 0);
  if (poly.length >= 3) {
    if (pointInPolygon(pt, poly)) return true;
    for (let k = 0; k < poly.length; k++) {
      const nextPt = poly[(k + 1) % poly.length];
      if (distPointToSegment(pt, poly[k], nextPt) <= radiusNorm) return true;
    }
  }
  return false;
}

function eraseAnythingAtPoint(pt, radiusNorm) {
  const size = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };
  const stamps = snapshot?.stamps ?? [];
  const rulers = snapshot?.rulers ?? [];
  const hitStamps = [];
  const hitRulers = [];

  for (const st of stamps) {
    if (stampIntersectsEraser(st, pt, radiusNorm, size)) {
      hitStamps.push(st);
    }
  }
  for (const r of rulers) {
    if (r?.start && r?.end && distPointToSegment(pt, r.start, r.end) <= radiusNorm) {
      hitRulers.push(r);
    }
  }
  if (!hitStamps.length && !hitRulers.length) return;

  const boardId = activeBoardId;
  if (hitStamps.length) {
    const hitIds = new Set(hitStamps.map(h => h.id));
    for (const st of hitStamps) {
      if (!erasedStampsBatch.some(x => x.id === st.id)) {
        erasedStampsBatch.push(structuredClone(st));
      }
      if (selectedObject?.kind === "stamp" && selectedObject.id === st.id) selectObject(null);
      if (inlineNoteEditStampId === st.id) closeInlineNoteEditor();
    }
    snapshot.stamps = stamps.filter(s => !hitIds.has(s.id));
    for (const st of hitStamps) {
      void apiJson("/api/platform/tools/stamp", { method: "DELETE", body: { boardId, id: st.id } }).catch(() => {});
    }
  }
  if (hitRulers.length) {
    const hitIds = new Set(hitRulers.map(h => h.id));
    for (const r of hitRulers) {
      if (!erasedRulersBatch.some(x => x.id === r.id)) {
        erasedRulersBatch.push(structuredClone(r));
      }
      if (selectedObject?.kind === "ruler" && selectedObject.id === r.id) selectObject(null);
    }
    snapshot.rulers = rulers.filter(r => !hitIds.has(r.id));
    for (const r of hitRulers) {
      void apiJson("/api/platform/tools/ruler", { method: "DELETE", body: { boardId, id: r.id } }).catch(() => {});
    }
  }
  window.TT_BEAMER_PLATFORM_OVERLAY?.setSnapshot(snapshot);
  const totalErased = erasedStampsBatch.length + erasedRulersBatch.length;
  setStatus(`Erased ${totalErased} item${totalErased === 1 ? "" : "s"}…`);
}

function buildFogOperationFromDrag(start, end, mode, shape, id = null) {
  const opId = id || `fog-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
  if (shape === "circle") {
    const size = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };
    const dist = measureBoardDistance(start, end, size, size.unit || "in");
    const rUnits = Math.max(0.5, dist.distance);
    const rx = Math.max(0.015, unitToBoard(rUnits, "x", size, size.unit || "in"));
    const ry = Math.max(0.015, unitToBoard(rUnits, "y", size, size.unit || "in"));
    return { id: opId, mode, shape: "circle", center: start, rx, ry };
  }
  return {
    id: opId,
    mode,
    shape: "rect",
    rect: [
      Math.min(start[0], end[0]),
      Math.min(start[1], end[1]),
      Math.max(start[0], end[0]),
      Math.max(start[1], end[1]),
    ],
  };
}

function wireStageInteractions() {
  const stage = document.getElementById("stage");
  if (!stage) return;

  window.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (inlineNoteEditStampId) {
      closeInlineNoteEditor();
      return;
    }
    if (pendingMeasureStart || rulerDragStart || aimingStampStart || freehandPoints || fxBrushPoints || cutoutBrushPoints || fogDragStart) {
      clearPendingMeasure();
      setStatus("Cancelled.");
    } else if (activeTool !== "none") {
      activeTool = "none";
      syncTouchStageLock();
      setStatus("");
      renderDashboardPanel();
    } else if (mobileFullscreenStage) {
      setMobileFullscreenStage(false);
    }
  });

  window.addEventListener("resize", () => { cachedStageRect = null; }, { passive: true });
  window.addEventListener("scroll", () => { cachedStageRect = null; }, { passive: true });

  stage.addEventListener("contextmenu", (event) => {
    if (pendingMeasureStart || rulerDragStart || aimingStampStart || freehandPoints || fxBrushPoints || cutoutBrushPoints || fogDragStart) {
      event.preventDefault();
      clearPendingMeasure();
      setStatus("Cancelled.");
    }
  });

  stage.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 && event.pointerType === "mouse") return;
    if (!hasDashboardTools()) return;
    if (event.target.closest?.(".platform-stage-chrome, .platform-fs-dock, .platform-fs-top-bar, .platform-note-inline-editor")) return;
    if (inlineNoteEditStampId) {
      const saveBtn = document.getElementById("platform-note-inline-save");
      if (saveBtn) saveBtn.click();
      else closeInlineNoteEditor();
    }
    if (activeStagePointerId !== null && event.pointerId !== activeStagePointerId) return;
    cachedStageRect = null;
    const pt = getStageNormPoint(event, { useCachedRect: true });
    if (!pt) return;
    const isTouch = event.pointerType === "touch" || event.pointerType === "pen";
    const captureStage = () => {
      activeStagePointerId = event.pointerId;
      try { stage.setPointerCapture(event.pointerId); } catch {}
    };

    // 1. Direct pointer manipulation when no drawing tool is active: select, click Note to edit, or drag-to-move placed overlays!
    if (activeTool === "none") {
      const hit = findObjectAtStagePoint(pt, isTouch ? 1.45 : 1.0);
      if (!hit) {
        if (selectedObject) selectObject(null);
        return;
      }
      event.stopPropagation();
      if (isTouch) event.preventDefault();
      if (hit.kind === "ruler") {
        selectObject({ kind: "ruler", id: hit.object.id });
        setStatus("Measurement selected — tap Delete or press Del to remove.");
      } else if (hit.kind === "stamp") {
        selectObject({ kind: "stamp", id: hit.object.id });
        draggingStampId = hit.object.id;
        draggingStampStartCenter = [...hit.object.center];
        draggingStampStartPoints = Array.isArray(hit.object.points)
          ? hit.object.points.map(p => [p[0], p[1]])
          : null;
        draggingStampStartRect = Array.isArray(hit.object.rect) ? [...hit.object.rect] : null;
        draggingStampStartTarget = Array.isArray(hit.object.target) ? [...hit.object.target] : null;
        draggingStampOffset = [hit.object.center[0] - pt[0], hit.object.center[1] - pt[1]];
        draggingStampPointerDownClient = { x: event.clientX, y: event.clientY };
        syncTouchStageLock();
        captureStage();
        setStatus(`Moving ${hit.object.label || "overlay"}…`);
      }
      return;
    }

    event.stopPropagation();
    if (isTouch) event.preventDefault();
    const snapBase = findSnapBaseAtPoint(pt, isTouch ? 2.1 : 1.65);
    const snappedPt = snapBase ? [...snapBase.position] : pt;

    // 2. Measure (tap-to-tap OR drag, with optional Object Snap!)
    if (activeTool === "ruler") {
      const anchor = { point: snappedPt, base: snapBase };
      if (pendingMeasureStart) {
        if (pendingMeasureStart.base && anchor.base && pendingMeasureStart.base.id === anchor.base.id) {
          clearPendingMeasure();
          setStatus("Measurement cancelled.");
          return;
        }
        commitMeasurement(pendingMeasureStart, anchor, false);
        return;
      }
      rulerDragStart = anchor;
      rulerPointerDownClient = { x: event.clientX, y: event.clientY };
      captureStage();
      window.TT_BEAMER_PLATFORM_OVERLAY?.setSnapTargetFigureId?.(snapBase?.id ?? null);
      const preview = {
        id: "preview-ruler",
        start: anchor.point,
        end: anchor.point,
        color: selectedColor,
        checkLoS: false,
        rangeBands: [6, 12, 18, 24],
      };
      window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewRuler(preview);
      sendLiveRulerPreview(preview, { immediate: true });
      return;
    }

    // 3. Fog of War (drag rect or circle to Reveal or Hide!)
    if (activeTool === "fog") {
      fogDragStart = { point: pt, mode: selectedFogMode, shape: selectedFogShape };
      captureStage();
      const preview = buildFogOperationFromDrag(pt, pt, selectedFogMode, selectedFogShape, "preview-fog");
      window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewFogOp?.(preview);
      setStatus(`Drag ${selectedFogShape} to ${selectedFogMode} Fog of War…`);
      return;
    }

    // 3b. Universal Erase tool:
    //   - Partial feathered erasing over FX Brush effects (Size + Hardness!)
    //   - Instant swipe-delete for drawings, circles, boxes, cones, beams, notes & rulers
    if (activeTool === "erase") {
      captureStage();
      erasingStroke = true;
      erasedStampsBatch = [];
      erasedRulersBatch = [];
      const rNorm = getEraserRadiusNorm(isTouch);
      window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewEraserCursor?.(getEraseCursorPreview(pt, { isTouch }));
      eraseAnythingAtPoint(pt, rNorm);
      if (hasAnyPaintedFxBrush()) {
        fxErasePoints = [pt];
        const preview = buildFxEraseStamp(fxErasePoints, { sizeIn: selectedEraseSizeIn, hardness: selectedEraseHardness, id: "preview-stamp" });
        window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewStamp?.(preview);
        sendLiveStampPreview(preview, { immediate: true });
      }
      return;
    }

    // 3c. FX Brush (Paint animated Fire/Ice/Water/Blood/etc. OR partial FX Eraser with Size & Hardness!)
    if (activeTool === "fx") {
      captureStage();
      fxBrushPoints = [pt];
      const preview = selectedFxMode === "erase"
        ? buildFxEraseStamp(fxBrushPoints, { sizeIn: selectedFxBrushSizeIn, hardness: selectedFxHardness, id: "preview-stamp" })
        : buildFxBrushStamp(fxBrushPoints, "preview-stamp");
      window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewStamp?.(preview);
      sendLiveStampPreview(preview, { immediate: true });
      setStatus(selectedFxMode === "erase" ? "Erasing FX area…" : `Painting ${preview.label}…`);
      return;
    }

    // 4. Freehand Suite: Pen / Highlighter / Arrow / Eraser
    if (activeTool === "draw") {
      captureStage();
      if (selectedDrawMode === "eraser") {
        erasingStroke = true;
        erasedStampsBatch = [];
        erasedRulersBatch = [];
        const rNorm = getEraserRadiusNorm(isTouch);
        window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewEraserCursor?.({ point: pt, radiusNorm: rNorm });
        eraseAnythingAtPoint(pt, rNorm);
        return;
      }
      if (selectedDrawMode === "arrow") {
        aimingStampStart = { kind: "arrow", point: pt };
        const preview = buildArrowStamp(pt, [pt[0] + 0.04, pt[1]], "preview-stamp");
        window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewStamp?.(preview);
        sendLiveStampPreview(preview, { immediate: true });
        setStatus("Drag to aim tactical arrow…");
        return;
      }
      freehandPoints = [pt, pt];
      const preview = buildFreehandStamp(freehandPoints, "preview-stamp", selectedDrawMode);
      window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewStamp?.(preview);
      sendLiveStampPreview(preview, { immediate: true });
      setStatus(selectedDrawMode === "highlighter" ? "Highlighting…" : "Drawing freehand sketch…");
      return;
    }

    // 5. Radius (1-tap drop, snaps to object center if enabled!)
    if (activeTool === "radius") {
      const rUnit = getSelectedRadiusUnit();
      const stamp = {
        id: `radius-${Date.now().toString(36)}`,
        kind: "circle",
        center: snappedPt,
        radius: selectedRadiusValue,
        outerRadius: selectedRadiusValue,
        unit: rUnit,
        color: selectedColor,
        strokeColor: selectedColor,
        fillOpacity: 0.14,
        dashed: selectedRadiusDashed,
        label: formatRadiusValue(selectedRadiusValue, rUnit),
      };
      commitNewStamp(stamp, `${stamp.label} radius`);
      return;
    }

    // 5b. Manual Physical Cutout Mask (Rectangle or Brush — projects pure #000000 over physical buildings!)
    if (activeTool === "cutout") {
      captureStage();
      if (selectedCutoutShape === "brush") {
        cutoutBrushPoints = [pt];
        const preview = buildCutoutBrushStamp(cutoutBrushPoints, "preview-stamp");
        window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewStamp?.(preview);
        sendLiveStampPreview(preview, { immediate: true });
        setStatus("Painting physical cutout mask…");
        return;
      }
      aimingStampStart = { kind: "cutout-rect", point: pt };
      const preview = buildCutoutRectStamp(pt, [pt[0] + 0.015, pt[1] + 0.015], "preview-stamp");
      window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewStamp?.(preview);
      sendLiveStampPreview(preview, { immediate: true });
      setStatus("Drag corner to size physical cutout…");
      return;
    }

    // 6. Box / Area & Cone (drag live preview streamed to projector!)
    if (activeTool === "box" || activeTool === "cone") {
      aimingStampStart = { kind: activeTool, point: activeTool === "box" ? pt : snappedPt };
      captureStage();
      const preview = activeTool === "box"
        ? buildBoxStamp(pt, [pt[0] + 0.04, pt[1] + 0.04], "preview-stamp")
        : buildConeStamp(snappedPt, [snappedPt[0] + 0.08, snappedPt[1]], "preview-stamp");
      window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewStamp?.(preview);
      sendLiveStampPreview(preview, { immediate: true });
      setStatus(activeTool === "box" ? "Drag corner to size Box / Area…" : "Drag to aim cone…");
      return;
    }

    // 7. Note / Label / Objective Callout (1-click movable DM map callout)
    if (activeTool === "note") {
      const preset = NOTE_PRESETS.find(p => p.id === selectedNotePresetId) ?? NOTE_PRESETS[0];
      const labelText = (selectedNoteText || preset.text || "Note").trim();
      const stamp = preset.kind === "ring"
        ? {
          id: `obj-${Date.now().toString(36)}`,
          kind: "ring",
          center: snappedPt,
          innerRadius: 0.79,
          outerRadius: 3.79,
          radius: 3.79,
          unit: "in",
          color: selectedColor,
          strokeColor: selectedColor,
          fillOpacity: 0.16,
          label: labelText || "OBJ",
        }
        : {
          id: `note-${Date.now().toString(36)}`,
          kind: "note",
          center: pt,
          color: selectedColor,
          strokeColor: selectedColor,
          label: labelText || "Note",
        };
      commitNewStamp(stamp, stamp.label, { openInlineEditor: true });
      return;
    }

    // 8. Ping (3-second pulsing spotlight on projector & dashboard!)
    if (activeTool === "ping") {
      void apiJson("/api/platform/tools/ping", {
        method: "POST",
        body: { boardId: activeBoardId, position: snappedPt, color: selectedColor },
      }).then(res => {
        if (res.snapshot) applySnapshot(res.snapshot);
        setStatus("Spotlight ping sent to table.");
      });
    }
  }, true);

  stage.addEventListener("pointermove", (event) => {
    if (activeStagePointerId !== null && event.pointerId !== activeStagePointerId) return;
    const isTouch = event.pointerType === "touch" || event.pointerType === "pen";
    const pt = getStageNormPoint(event, { useCachedRect: activeStagePointerId !== null });
    if (!pt) return;

    // 1. Live drag-to-move for selected stamp (including freehand strokes!)
    if (draggingStampId) {
      if (isTouch) event.preventDefault();
      const st = (snapshot?.stamps ?? []).find(s => s.id === draggingStampId);
      if (st) {
        const rawCenter = [pt[0] + draggingStampOffset[0], pt[1] + draggingStampOffset[1]];
        const snapBase = st.kind === "freehand" || st.kind === "fx-brush" || st.kind === "cutout" || st.kind === "note" || st.kind === "arrow" ? null : findSnapBaseAtPoint(rawCenter, 1.35);
        const nextCenter = snapBase ? [...snapBase.position] : rawCenter;
        if ((st.kind === "freehand" || st.kind === "fx-brush" || (st.kind === "cutout" && st.cutoutShape === "brush")) && Array.isArray(draggingStampStartPoints) && draggingStampStartCenter) {
          const dx = nextCenter[0] - draggingStampStartCenter[0];
          const dy = nextCenter[1] - draggingStampStartCenter[1];
          st.points = draggingStampStartPoints.map(([px, py]) => [px + dx, py + dy]);
        }
        if (st.kind === "cutout" && Array.isArray(draggingStampStartRect) && draggingStampStartCenter) {
          const dx = nextCenter[0] - draggingStampStartCenter[0];
          const dy = nextCenter[1] - draggingStampStartCenter[1];
          st.rect = [
            draggingStampStartRect[0] + dx,
            draggingStampStartRect[1] + dy,
            draggingStampStartRect[2] + dx,
            draggingStampStartRect[3] + dy,
          ];
        }
        if (st.kind === "arrow" && Array.isArray(draggingStampStartTarget) && draggingStampStartCenter) {
          const dx = nextCenter[0] - draggingStampStartCenter[0];
          const dy = nextCenter[1] - draggingStampStartCenter[1];
          st.target = [draggingStampStartTarget[0] + dx, draggingStampStartTarget[1] + dy];
        }
        st.center = nextCenter;
        window.TT_BEAMER_PLATFORM_OVERLAY?.setSnapTargetFigureId?.(snapBase?.id ?? null);
      }
      return;
    }

    // 2. Live Fog of War drag preview
    if (fogDragStart) {
      if (isTouch) event.preventDefault();
      const preview = buildFogOperationFromDrag(fogDragStart.point, pt, fogDragStart.mode, fogDragStart.shape, "preview-fog");
      window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewFogOp?.(preview);
      return;
    }

    // 3. Live Universal Eraser or FX Brush sweep / hover cursor
    if (activeTool === "erase" || (activeTool === "draw" && selectedDrawMode === "eraser")) {
      const rNorm = getEraserRadiusNorm(isTouch);
      if (activeTool === "erase") {
        window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewEraserCursor?.(getEraseCursorPreview(pt, { isTouch }));
      } else {
        window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewEraserCursor?.({ point: pt, radiusNorm: rNorm });
      }
      if (erasingStroke) {
        if (isTouch) event.preventDefault();
        eraseAnythingAtPoint(pt, rNorm);
        if (activeTool === "erase" && fxErasePoints) {
          const last = fxErasePoints[fxErasePoints.length - 1];
          const minStep = isTouch ? 0.008 : 0.005;
          if (Math.hypot(pt[0] - last[0], pt[1] - last[1]) >= minStep && fxErasePoints.length < 320) {
            fxErasePoints.push(pt);
            const preview = buildFxEraseStamp(fxErasePoints, { sizeIn: selectedEraseSizeIn, hardness: selectedEraseHardness, id: "preview-stamp" });
            window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewStamp?.(preview);
            sendLiveStampPreview(preview);
          }
        }
      }
      return;
    } else if (activeTool === "fx") {
      if (!isTouch || fxBrushPoints) {
        window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewEraserCursor?.(getFxBrushCursorPreview(pt));
      }
      if (fxBrushPoints) {
        if (isTouch) event.preventDefault();
        const last = fxBrushPoints[fxBrushPoints.length - 1];
        const minStep = isTouch ? 0.008 : 0.005;
        if (Math.hypot(pt[0] - last[0], pt[1] - last[1]) >= minStep && fxBrushPoints.length < 320) {
          fxBrushPoints.push(pt);
          const preview = selectedFxMode === "erase"
            ? buildFxEraseStamp(fxBrushPoints, { sizeIn: selectedFxBrushSizeIn, hardness: selectedFxHardness, id: "preview-stamp" })
            : buildFxBrushStamp(fxBrushPoints, "preview-stamp");
          window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewStamp?.(preview);
          sendLiveStampPreview(preview);
        }
      }
      return;
    } else if (activeTool === "cutout" && selectedCutoutShape === "brush") {
      if (!isTouch || cutoutBrushPoints) {
        window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewEraserCursor?.(getCutoutBrushCursorPreview(pt));
      }
      if (cutoutBrushPoints) {
        if (isTouch) event.preventDefault();
        const last = cutoutBrushPoints[cutoutBrushPoints.length - 1];
        const minStep = isTouch ? 0.008 : 0.005;
        if (Math.hypot(pt[0] - last[0], pt[1] - last[1]) >= minStep && cutoutBrushPoints.length < 320) {
          cutoutBrushPoints.push(pt);
          const preview = buildCutoutBrushStamp(cutoutBrushPoints, "preview-stamp");
          window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewStamp?.(preview);
          sendLiveStampPreview(preview);
        }
      }
      return;
    } else {
      window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewEraserCursor?.(null);
    }

    // 3b. Live Freehand sketch stroke (Pen or Highlighter)
    if (freehandPoints) {
      if (isTouch) event.preventDefault();
      const last = freehandPoints[freehandPoints.length - 1];
      const minStep = isTouch ? 0.006 : 0.004;
      if (Math.hypot(pt[0] - last[0], pt[1] - last[1]) >= minStep && freehandPoints.length < 320) {
        freehandPoints.push(pt);
        const preview = buildFreehandStamp(freehandPoints, "preview-stamp", selectedDrawMode);
        window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewStamp?.(preview);
        sendLiveStampPreview(preview);
      }
      return;
    }

    // 4. Live drag preview for Box / Cone / Cutout Rect / Arrow
    if (aimingStampStart) {
      if (isTouch) event.preventDefault();
      const preview = aimingStampStart.kind === "arrow"
        ? buildArrowStamp(aimingStampStart.point, pt, "preview-stamp")
        : aimingStampStart.kind === "box"
          ? buildBoxStamp(aimingStampStart.point, pt, "preview-stamp")
          : aimingStampStart.kind === "cutout-rect"
            ? buildCutoutRectStamp(aimingStampStart.point, pt, "preview-stamp")
            : buildConeStamp(aimingStampStart.point, pt, "preview-stamp");
      window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewStamp?.(preview);
      sendLiveStampPreview(preview);
      setStatus(aimingStampStart.kind === "arrow"
        ? "Aiming tactical arrow…"
        : aimingStampStart.kind === "box"
          ? `Box: ${preview.label}`
          : aimingStampStart.kind === "cutout-rect"
            ? "Sizing physical cutout mask…"
            : `${selectedConeLengthIn}" Cone · ${Math.round(preview.rotationDeg)}°`, { throttle: true });
      return;
    }

    // 5. Snap highlight while hovering with placement tools
    if (activeTool === "radius" || activeTool === "cone") {
      if (isTouch) return;
      const hoverBase = findSnapBaseAtPoint(pt, 1.65);
      window.TT_BEAMER_PLATFORM_OVERLAY?.setSnapTargetFigureId?.(hoverBase?.id ?? null);
      return;
    }

    // 6. Live Measure preview
    if (activeTool === "ruler") {
      const activeStart = rulerDragStart || pendingMeasureStart;
      const hoverBase = findSnapBaseAtPoint(pt, 1.65);
      const snapBase = hoverBase && hoverBase.id !== activeStart?.base?.id ? hoverBase : null;
      window.TT_BEAMER_PLATFORM_OVERLAY?.setSnapTargetFigureId?.(snapBase?.id ?? null);
      if (!activeStart) return;
      if (isTouch) event.preventDefault();

      const endAnchor = { point: snapBase ? [...snapBase.position] : pt, base: snapBase };
      const seg = resolveMeasureSegment(activeStart, endAnchor);
      const measureUnit = getSelectedMeasureUnit();
      const preview = {
        id: "preview-ruler",
        start: seg.start,
        end: seg.end,
        unit: measureUnit,
        color: selectedColor,
        checkLoS: false,
        rangeBands: getMeasureRangeBandsForUnit(measureUnit),
      };
      window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewRuler(preview);
      sendLiveRulerPreview(preview);
      const dist = measureBoardDistance(seg.start, seg.end, snapshot?.config?.physicalSize, measureUnit);
      setStatus(`Distance: ${formatDistance(dist.distance, dist.unit, 1)}${seg.snapped ? " (rim)" : ""}`, { throttle: true });
    }
  }, true);

  function finishStagePointer(event, cancelled = false) {
    if (activeStagePointerId !== null && event?.pointerId !== undefined && event.pointerId !== activeStagePointerId) {
      return;
    }
    const pt = cancelled ? null : getStageNormPoint(event, { useCachedRect: true });
    cachedStageRect = null;
    if (activeStagePointerId !== null) {
      try { stage.releasePointerCapture(activeStagePointerId); } catch {}
      activeStagePointerId = null;
    }

    function commitFxEraseWithAutoPrune({ fxEraseStamp, removedStamps = [], removedRulers = [], boardId }) {
      if (!boardId) return;
      const existingStamps = snapshot?.stamps ?? [];
      let prunedExistingStamps = [];
      let keepNewEraseStamp = Boolean(fxEraseStamp);

      if (fxEraseStamp) {
        const pruneInfo = window.TT_BEAMER_PLATFORM_OVERLAY?.findFullyErasedFxBrushIds?.(
          [...existingStamps, fxEraseStamp],
          snapshot?.config?.physicalSize,
        );
        const dropIds = new Set([
          ...(pruneInfo?.erasedPaintIds ?? []),
          ...(pruneInfo?.pruneEraseIds ?? []),
        ]);
        if (dropIds.has(fxEraseStamp.id)) {
          keepNewEraseStamp = false;
        }
        prunedExistingStamps = existingStamps.filter(st => dropIds.has(st.id)).map(st => structuredClone(st));
        if (prunedExistingStamps.length) {
          for (const st of prunedExistingStamps) {
            if (selectedObject?.kind === "stamp" && selectedObject.id === st.id) selectObject(null);
          }
        }
        snapshot.stamps = [
          ...existingStamps.filter(st => !dropIds.has(st.id)),
          ...(keepNewEraseStamp ? [fxEraseStamp] : []),
        ];
        window.TT_BEAMER_PLATFORM_OVERLAY?.setSnapshot(snapshot);
        renderDashboardPanel();
      }

      const allDeletedStamps = [...removedStamps, ...prunedExistingStamps];
      const keptErase = keepNewEraseStamp ? fxEraseStamp : null;
      const visiblePrunedCount = prunedExistingStamps.filter(s => !(s.kind === "fx-brush" && s.fxMode === "erase")).length;
      const totalDeletedVisible = removedStamps.length + removedRulers.length + visiblePrunedCount;

      if (!keptErase && allDeletedStamps.length === 0 && removedRulers.length === 0) return;

      void (async () => {
        for (const st of prunedExistingStamps) {
          await apiJson("/api/platform/tools/stamp", { method: "DELETE", body: { boardId, id: st.id } }).catch(() => {});
        }
        if (keptErase) {
          await apiJson("/api/platform/tools/stamp", { method: "POST", body: { boardId, stamp: keptErase } }).catch(() => {});
        }
        await refreshSnapshot(boardId);
      })();

      const label = keptErase && totalDeletedVisible === 0
        ? "Erase FX area"
        : (keptErase
          ? `Erase FX & ${totalDeletedVisible} item${totalDeletedVisible === 1 ? "" : "s"}`
          : `Erase ${totalDeletedVisible} item${totalDeletedVisible === 1 ? "" : "s"}`);
      setStatus(`${label} — Ctrl+Z to undo.`);
      pushUndoEntry(label, async () => {
        if (keptErase) {
          await apiJson("/api/platform/tools/stamp", { method: "DELETE", body: { boardId, id: keptErase.id } });
        }
        for (const st of allDeletedStamps) {
          await apiJson("/api/platform/tools/stamp", { method: "POST", body: { boardId, stamp: st } });
        }
        for (const r of removedRulers) {
          await apiJson("/api/platform/tools/ruler", { method: "POST", body: { boardId, ruler: r } });
        }
        await refreshSnapshot(boardId);
      }, async () => {
        if (keptErase) {
          await apiJson("/api/platform/tools/stamp", { method: "POST", body: { boardId, stamp: keptErase } });
        }
        for (const st of allDeletedStamps) {
          await apiJson("/api/platform/tools/stamp", { method: "DELETE", body: { boardId, id: st.id } });
        }
        for (const r of removedRulers) {
          await apiJson("/api/platform/tools/ruler", { method: "DELETE", body: { boardId, id: r.id } });
        }
        await refreshSnapshot(boardId);
      });
    }

    // Finish Eraser drag -> record single grouped Undo entry for erased overlays, rulers & partial FX mask!
    if (erasingStroke) {
      erasingStroke = false;
      const fxPts = fxErasePoints;
      fxErasePoints = null;
      window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewEraserCursor?.(null);
      window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewStamp?.(null);
      sendLiveStampPreview(null, { immediate: true });
      const removedStamps = erasedStampsBatch;
      const removedRulers = erasedRulersBatch;
      erasedStampsBatch = [];
      erasedRulersBatch = [];
      const boardId = activeBoardId;
      const fxEraseStamp = (!cancelled && fxPts && fxPts.length >= 1 && hasAnyPaintedFxBrush())
        ? buildFxEraseStamp(fxPts, { sizeIn: selectedEraseSizeIn, hardness: selectedEraseHardness })
        : null;
      commitFxEraseWithAutoPrune({ fxEraseStamp, removedStamps, removedRulers, boardId });
      return;
    }

    // Finish FX Brush animated stroke (Paint OR partial FX Eraser with automatic prune when 100% erased!)
    if (fxBrushPoints) {
      const pts = fxBrushPoints;
      fxBrushPoints = null;
      window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewStamp?.(null);
      sendLiveStampPreview(null, { immediate: true });
      if (cancelled || pts.length < 1) return;
      if (selectedFxMode === "erase") {
        if (!hasAnyPaintedFxBrush()) return;
        const stamp = buildFxEraseStamp(pts, { sizeIn: selectedFxBrushSizeIn, hardness: selectedFxHardness });
        commitFxEraseWithAutoPrune({ fxEraseStamp: stamp, boardId: activeBoardId });
        return;
      }
      const stamp = buildFxBrushStamp(pts);
      commitNewStamp(stamp, stamp.label || "FX Brush");
      return;
    }

    // Finish manual physical Cutout Brush stroke
    if (cutoutBrushPoints) {
      const pts = cutoutBrushPoints;
      cutoutBrushPoints = null;
      window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewStamp?.(null);
      sendLiveStampPreview(null, { immediate: true });
      if (cancelled || pts.length < 1) return;
      const stamp = buildCutoutBrushStamp(pts);
      commitNewStamp(stamp, "Cutout mask");
      return;
    }

    // Finish drag-to-move stamp (or click Note to open inline label editor!)
    if (draggingStampId) {
      const boardId = activeBoardId;
      const stampId = draggingStampId;
      const startCenter = draggingStampStartCenter;
      const startPoints = draggingStampStartPoints;
      const startRect = draggingStampStartRect;
      const startTarget = draggingStampStartTarget;
      const downClient = draggingStampPointerDownClient;
      draggingStampId = null;
      draggingStampStartCenter = null;
      draggingStampStartPoints = null;
      draggingStampStartRect = null;
      draggingStampStartTarget = null;
      draggingStampPointerDownClient = null;
      syncTouchStageLock();
      window.TT_BEAMER_PLATFORM_OVERLAY?.setSnapTargetFigureId?.(null);
      const st = (snapshot?.stamps ?? []).find(s => s.id === stampId);
      if (st && !cancelled && startCenter) {
        const endCenter = [...st.center];
        const dragPx = downClient && event ? Math.hypot(event.clientX - downClient.x, event.clientY - downClient.y) : 999;
        const moved = Math.hypot(endCenter[0] - startCenter[0], endCenter[1] - startCenter[1]) > 0.003 && dragPx >= 7;
        if (moved) {
          const savedEnd = structuredClone(st);
          const savedStart = {
            ...structuredClone(st),
            center: startCenter,
            ...(startPoints ? { points: startPoints } : {}),
            ...(startRect ? { rect: startRect } : {}),
            ...(startTarget ? { target: startTarget } : {}),
          };
          void apiJson("/api/platform/tools/stamp", {
            method: "POST",
            body: { boardId, stamp: savedEnd },
          }).then(async () => {
            await refreshSnapshot(boardId);
            setStatus(`Moved ${savedEnd.label || "overlay"}.`);
            pushUndoEntry(`Move ${savedEnd.label || "overlay"}`, async () => {
              await apiJson("/api/platform/tools/stamp", { method: "POST", body: { boardId, stamp: savedStart } });
              await refreshSnapshot(boardId);
            }, async () => {
              await apiJson("/api/platform/tools/stamp", { method: "POST", body: { boardId, stamp: savedEnd } });
              await refreshSnapshot(boardId);
            });
          });
        } else {
          // Restore micro-jitter and open inline text editor directly on click for Notes / Labels!
          st.center = startCenter;
          if (startPoints) st.points = startPoints;
          if (startRect) st.rect = startRect;
          if (startTarget) st.target = startTarget;
          if (st.kind === "note") {
            openInlineNoteEditor(st.id, { selectAll: false });
          }
        }
      } else if (st && startCenter) {
        st.center = startCenter;
        if (startPoints) st.points = startPoints;
        if (startRect) st.rect = startRect;
        if (startTarget) st.target = startTarget;
      }
      return;
    }

    // Finish Fog of War drag
    if (fogDragStart) {
      const start = fogDragStart;
      fogDragStart = null;
      window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewFogOp?.(null);
      if (cancelled || !pt) return;
      if (Math.hypot(pt[0] - start.point[0], pt[1] - start.point[1]) < 0.008) return;
      const op = buildFogOperationFromDrag(start.point, pt, start.mode, start.shape);
      const boardId = activeBoardId;
      void apiJson("/api/platform/fog", {
        method: "PUT",
        body: { boardId, fogOfWar: { enabled: true, appendOperation: op } },
      }).then(res => {
        if (res.snapshot) applySnapshot(res.snapshot);
        setStatus(`Fog ${start.mode === "hide" ? "hidden" : "revealed"} — Ctrl+Z to undo.`);
        pushUndoEntry(`Fog ${start.mode}`, async () => {
          const r = await apiJson("/api/platform/fog", { method: "PUT", body: { boardId, fogOfWar: { removeOperationId: op.id } } });
          if (r.snapshot) applySnapshot(r.snapshot);
        }, async () => {
          const r = await apiJson("/api/platform/fog", { method: "PUT", body: { boardId, fogOfWar: { enabled: true, appendOperation: op } } });
          if (r.snapshot) applySnapshot(r.snapshot);
        });
      });
      return;
    }

    // Finish Freehand pen/highlighter stroke
    if (freehandPoints) {
      const pts = freehandPoints;
      freehandPoints = null;
      window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewStamp?.(null);
      sendLiveStampPreview(null, { immediate: true });
      if (cancelled || pts.length < 2) return;
      const span = pts.reduce((acc, p, i) => i === 0 ? 0 : acc + Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]), 0);
      if (span < 0.006) return;
      const stamp = buildFreehandStamp(pts, null, selectedDrawMode);
      commitNewStamp(stamp, selectedDrawMode === "highlighter" ? "Highlighter" : "Freehand sketch");
      return;
    }

    // Finish Arrow / Box / Cutout Rect / Cone drag
    if (aimingStampStart) {
      const start = aimingStampStart;
      aimingStampStart = null;
      window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewStamp?.(null);
      sendLiveStampPreview(null, { immediate: true });
      if (cancelled || !pt) return;
      if (start.kind === "arrow") {
        if (Math.hypot(pt[0] - start.point[0], pt[1] - start.point[1]) < 0.01) return;
        const stamp = buildArrowStamp(start.point, pt);
        commitNewStamp(stamp, "Arrow");
        return;
      }
      if (start.kind === "box") {
        if (Math.hypot(pt[0] - start.point[0], pt[1] - start.point[1]) < 0.008) return;
        const stamp = buildBoxStamp(start.point, pt);
        commitNewStamp(stamp, `Box ${stamp.label}`);
        return;
      }
      if (start.kind === "cutout-rect") {
        if (Math.hypot(pt[0] - start.point[0], pt[1] - start.point[1]) < 0.008) return;
        const stamp = buildCutoutRectStamp(start.point, pt);
        commitNewStamp(stamp, "Cutout mask");
        return;
      }
      const aimPt = Math.hypot(pt[0] - start.point[0], pt[1] - start.point[1]) < 0.008
        ? [start.point[0] + 0.12, start.point[1]]
        : pt;
      const stamp = buildConeStamp(start.point, aimPt);
      commitNewStamp(stamp, stamp.label, { openInlineEditor: true });
      return;
    }

    // Finish Measure
    if (!rulerDragStart || activeTool !== "ruler") return;
    const startAnchor = rulerDragStart;
    const downClient = rulerPointerDownClient;
    rulerDragStart = null;
    rulerPointerDownClient = null;
    if (cancelled || !pt) {
      clearPendingMeasure();
      return;
    }
    const dragPx = downClient ? Math.hypot(event.clientX - downClient.x, event.clientY - downClient.y) : 999;
    if (dragPx < 8) {
      pendingMeasureStart = startAnchor;
      setStatus("Point 1 set — click a 2nd point or object (Esc to cancel).");
      return;
    }
    const endBase = findSnapBaseAtPoint(pt, 1.65);
    const endAnchor = {
      point: (endBase && endBase.id !== startAnchor.base?.id) ? [...endBase.position] : pt,
      base: (endBase && endBase.id !== startAnchor.base?.id) ? endBase : null,
    };
    commitMeasurement(startAnchor, endAnchor, false);
  }

  stage.addEventListener("pointerup", (event) => finishStagePointer(event, false), true);
  stage.addEventListener("pointercancel", (event) => finishStagePointer(event, true), true);
}

const api = {
  applySnapshot,
  refreshSnapshot,
  refreshBattlemapLibrary,
  selectObject,
  deleteSelectedObject,
  setDashboardLiveCameraMode,
  setDashboardLiveCameraFps,
  isLocallyMeasuring: () => Boolean(rulerDragStart || pendingMeasureStart || aimingStampStart || freehandPoints || fxBrushPoints || cutoutBrushPoints || erasingStroke || fogDragStart),
  isStageToolActive,
  isTouchDrawingActive,
  isWargameDockMode: shouldDockModularTools,
  hasConnectedCamera,
  refreshCameraAvailability: probeCameraAvailability,
  openInlineNoteEditor,
  closeInlineNoteEditor,
  hasOverlayHitAtClientPoint(clientX, clientY) {
    if (!hasDashboardTools() || activeTool !== "none") return false;
    const pt = getStageNormPointAtClient(clientX, clientY);
    if (!pt) return false;
    return Boolean(findObjectAtStagePoint(pt, 1.45));
  },
  cancelActiveStroke() {
    clearPendingMeasure();
    if (draggingStampId) {
      const st = (snapshot?.stamps ?? []).find(s => s.id === draggingStampId);
      if (st && draggingStampStartCenter) {
        st.center = draggingStampStartCenter;
        if (draggingStampStartPoints) st.points = draggingStampStartPoints;
        if (draggingStampStartRect) st.rect = draggingStampStartRect;
        if (draggingStampStartTarget) st.target = draggingStampStartTarget;
      }
      draggingStampId = null;
      draggingStampStartCenter = null;
      draggingStampStartPoints = null;
      draggingStampStartRect = null;
      draggingStampStartTarget = null;
      syncTouchStageLock();
    }
  },
  setMobileFullscreenStage,
  setMobileStageSize,
  openNewBoardWizard,
  closeNewBoardWizard,
  openBattlemapLibrary,
  setSender(fn) {
    liveSocketSender = typeof fn === "function" ? fn : null;
  },
  onBoardChanged(boardId) {
    const changed = boardId !== activeBoardId;
    activeBoardId = boardId;
    if (changed && snapshot && snapshot.boardId !== boardId) {
      snapshot = null;
    }
    activeTool = "none";
    mobileFullscreenStage = false;
    lastCalibratedAt = null;
    lastDashboardRenderKey = "";
    lastClassicContentKey = "";
    lastDetectedBases = [];
    clearPendingMeasure();
    selectObject(null);
    window.TT_BEAMER_DASHBOARD_UNDO?.setActiveBoardId?.(boardId);
    if (baseDetectTimer) {
      clearInterval(baseDetectTimer);
      baseDetectTimer = null;
    }
    liveCamera.invalidateMap();
    syncBuiltinWargameBoardGuards();
    syncDashboardToolButtonVisibility();
    renderDashboardPanel({ force: true });
    void refreshSnapshot(boardId);
  },
  openBattlemapEditor(itemOrId) {
    openBattlemapEditor(itemOrId);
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
    if (document.body) {
      let lastInAlign = document.body.classList.contains("align-mode");
      const bodyAlignObs = new MutationObserver(() => {
        const curInAlign = document.body.classList.contains("align-mode");
        if (curInAlign !== lastInAlign) {
          lastInAlign = curInAlign;
          renderMobileStageChrome();
        }
      });
      bodyAlignObs.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    }
    const quickPanel = document.getElementById("quick-mode-panel");
    if (quickPanel) {
      const qObs = new MutationObserver(() => {
        if (mobileFullscreenStage && !shouldDockModularTools()) {
          renderMobileStageChrome();
        }
      });
      qObs.observe(quickPanel, { attributes: true, childList: true, subtree: true, attributeFilter: ["aria-selected", "class", "data-mode"] });
    }

    syncDashboardToolButtonVisibility();
    const liveTrackSwitch = document.getElementById("platform-live-track");
    if (liveTrackSwitch && !liveTrackSwitch.dataset.boundLiveTrack) {
      liveTrackSwitch.dataset.boundLiveTrack = "1";
      liveTrackSwitch.addEventListener("click", toggleBaseDetection);
    }
    wireNewBoardWizard();
    wireStageInteractions();
    if (!isOutputOrSsrPage()) {
      ensureBattlemapEditorModal();
      void probeCameraAvailability();
      if (!cameraProbeTimer) {
        cameraProbeTimer = setInterval(() => void probeCameraAvailability(), 4500);
      }
    }
    const initialBoard = document.getElementById("board-select")?.value || undefined;
    void refreshSnapshot(initialBoard);
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
}

export default api;
