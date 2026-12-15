// Simplified, user-friendly Tabletop Platform Dashboard & Board Settings UI.
// Design principles:
//   - Zero clutter on classic board games (Tools button stays hidden unless enabled on this board).
//   - Zero confusing "Player Role" dropdown; simple optional color dots when measuring/stamping.
//   - Creating a new board starts with 3 clear categories: Board Game | Tabletop / Wargame | RPG / Grid Map.
//   - Every modular feature is a plain-language On/Off toggle with clearly labeled sub-fields.

import {
  formatDistance,
  measureBoardDistance,
  normalizePlatformFeatures,
  unitToBoard,
} from "../../lib/domain/platform-board.js";
import { DEFAULT_STAMP_TEMPLATES } from "../../lib/domain/spontaneous-tools.js";
import { pointInPolygon } from "../../lib/domain/occlusion-geometry.js";
import { TEAM_COLORS } from "../../lib/domain/table-objects.js";
import {
  detectAndTrackFiguresFromFrames,
  loadRgbaFrameFromSource,
  scanTerrainFromFrames,
} from "../vision/table-object-scanner.js";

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
let activeTool = "none"; // "none" | "ruler" | "los" | "stamp" | "place-figure" | "place-terrain"
let selectedColor = COLOR_SWATCHES[0].hex;
let selectedStampTemplateId = DEFAULT_STAMP_TEMPLATES[2].id; // 9" Screen
let rulerDragStart = null;
let statusMessage = "";

// Object-centric wargame selection & live camera tracking state
let selectedObject = null; // { kind: "figure" | "terrain", id: string } | null
let pendingTargetAction = null; // null | "los" | "fire"
let draggingFigureId = null;
let liveTrackTimer = null;
let liveTrackBusy = false;
let cachedEmptyRef = { src: null, frame: null };
let cachedTerrainRef = { src: null, frame: null };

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
  const hasFigRings = (snapshot?.figureObjects ?? []).some(f => f.showMoveRing || f.showWeaponRing || f.showAuraRing || f.showFacingArc);
  return Boolean(
    (snapshot?.stamps?.length ?? 0) > 0 ||
    (snapshot?.rulers?.length ?? 0) > 0 ||
    (snapshot?.highlights?.length ?? 0) > 0 ||
    snapshot?.activeLosCheck ||
    snapshot?.teamScreenActive ||
    hasFigRings,
  );
}

function selectObject(next) {
  selectedObject = next ?? null;
  pendingTargetAction = null;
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

function findObjectAtStagePoint(pt) {
  const size = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };
  // Figures take hit-test priority over terrain footprints underneath them
  const figures = snapshot?.figureObjects ?? [];
  let bestFig = null;
  let bestDist = Infinity;
  for (const fig of figures) {
    const rx = Math.max(0.025, unitToBoard(fig.baseRadius ?? 0.63, "x", size, fig.baseUnit ?? "in") * 1.45);
    const ry = Math.max(0.025, unitToBoard(fig.baseRadius ?? 0.63, "y", size, fig.baseUnit ?? "in") * 1.45);
    const normD = Math.hypot((pt[0] - fig.position[0]) / rx, (pt[1] - fig.position[1]) / ry);
    if (normD <= 1.15 && normD < bestDist) {
      bestDist = normD;
      bestFig = fig;
    }
  }
  if (bestFig) return { kind: "figure", object: bestFig };

  const terrains = snapshot?.terrainObjects ?? [];
  for (let i = terrains.length - 1; i >= 0; i--) {
    const t = terrains[i];
    if (Array.isArray(t.polygon) && pointInPolygon(pt, t.polygon)) {
      return { kind: "terrain", object: t };
    }
  }
  return null;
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

async function runCameraTerrainScan() {
  setStatus("Scanning 3D buildings from camera…");
  try {
    const [emptyFrame, liveFrame] = await Promise.all([
      getEmptyTableFrame(),
      loadRgbaFrameFromSource("/api/platform/camera/latest-frame", 640),
    ]);
    const tableContour = snapshot?.config?.surface?.tableShape?.fitMode === "table-shape"
      ? snapshot.config.surface.tableShape.contour
      : null;
    const detected = scanTerrainFromFrames(emptyFrame, liveFrame, {
      tableContour,
      physicalSize: snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" },
      rigPose: snapshot?.config?.rigPose ?? null,
    });
    const res = await apiJson("/api/platform/objects/terrain/scan", {
      method: "POST",
      body: { boardId: activeBoardId, terrainObjects: detected, replaceScanned: true, captureTerrainRef: true },
    });
    cachedTerrainRef = { src: null, frame: null };
    if (res.snapshot) applySnapshot(res.snapshot);
    setStatus(detected.length
      ? `Scanned ${detected.length} building${detected.length === 1 ? "" : "s"} — LoS & 3D shadow masks updated.`
      : "No buildings detected above 2.2\" — place terrain on the table or use + Building.");
  } catch (err) {
    setStatus(err.message || "Terrain scan failed.");
  }
}

async function runCameraFigureScan({ silent = false } = {}) {
  if (liveTrackBusy) return;
  liveTrackBusy = true;
  if (!silent) setStatus("Detecting & tracking figures from camera…");
  try {
    const [refFrame, liveFrame] = await Promise.all([
      getTerrainRefFrame(),
      loadRgbaFrameFromSource("/api/platform/camera/latest-frame", 640),
    ]);
    const tableContour = snapshot?.config?.surface?.tableShape?.fitMode === "table-shape"
      ? snapshot.config.surface.tableShape.contour
      : null;
    const tracked = detectAndTrackFiguresFromFrames(refFrame, liveFrame, {
      tableContour,
      physicalSize: snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" },
      rigPose: snapshot?.config?.rigPose ?? null,
      previousFigures: snapshot?.figureObjects ?? [],
      blindSpotPolygons: snapshot?.occlusion?.cameraBlindSpotPolygons ?? [],
    });
    const res = await apiJson("/api/platform/objects/figures/sync", {
      method: "POST",
      body: { boardId: activeBoardId, figureObjects: tracked },
    });
    if (res.snapshot) applySnapshot(res.snapshot);
    if (!silent) {
      const occluded = tracked.filter(f => f.trackingStatus === "occluded").length;
      setStatus(`Tracking ${tracked.length} figure${tracked.length === 1 ? "" : "s"}${occluded ? ` (${occluded} in blind spot)` : ""}.`);
    }
  } catch (err) {
    if (!silent) setStatus(err.message || "Figure scan failed.");
  } finally {
    liveTrackBusy = false;
  }
}

function toggleLiveTracking() {
  if (liveTrackTimer) {
    clearInterval(liveTrackTimer);
    liveTrackTimer = null;
    setStatus("Live figure tracking paused.");
    renderDashboardPanel();
    return;
  }
  void runCameraFigureScan();
  liveTrackTimer = setInterval(() => void runCameraFigureScan({ silent: true }), 1600);
  setStatus("Live camera figure tracking active.");
  renderDashboardPanel();
}

function hasDashboardTools() {
  const f = activeFeatures();
  return Boolean(f.measuringTools || f.layers || f.tableHud || hasActiveTransientTools());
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
  const panel = document.getElementById("dashboard-platform-tools");
  const visible = hasDashboardTools();
  if (btn) btn.hidden = !visible;
  if (!visible && panel) {
    panel.hidden = true;
    btn?.setAttribute("aria-expanded", "false");
    activeTool = "none";
  }
}

function applySnapshot(next) {
  if (!next || typeof next !== "object") return;
  snapshot = next;
  activeBoardId = next.boardId || activeBoardId;
  window.TT_BEAMER_PLATFORM_OVERLAY?.setSnapshot(snapshot);
  window.TT_BEAMER_PLATFORM_HUD?.setSnapshot(snapshot);
  syncDashboardToolButtonVisibility();
  renderDashboardPanel();
  renderBoardModulesPanel();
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
// 1. Dashboard Tools Panel (shown ONLY when enabled for the active board!)
// ---------------------------------------------------------------------------

function renderDashboardPanel() {
  const host = document.getElementById("dashboard-platform-tools");
  if (!host) return;
  host.replaceChildren();

  const f = activeFeatures();
  const cfg = snapshot?.config;
  const state = snapshot?.boardState ?? {};

  // 1a. Object-Centric Tabletop Controls (Buildings & Figures — Scan, Track, Click for LoS/Ranges/FX)
  if (f.measuringTools) {
    const objSection = document.createElement("div");
    objSection.className = "platform-objects-section";

    const objTitle = document.createElement("span");
    objTitle.className = "platform-field-label";
    const figCount = snapshot?.figureObjects?.length ?? 0;
    const terCount = snapshot?.terrainObjects?.length ?? 0;
    objTitle.textContent = `Table objects (${figCount} figures · ${terCount} buildings)`;

    const scanGrid = document.createElement("div");
    scanGrid.className = "platform-pill-group";

    const scanTerrainBtn = document.createElement("button");
    scanTerrainBtn.id = "platform-scan-terrain";
    scanTerrainBtn.type = "button";
    scanTerrainBtn.className = "rd-btn rd-btn-ghost";
    scanTerrainBtn.textContent = "Scan terrain";
    scanTerrainBtn.addEventListener("click", () => void runCameraTerrainScan());

    const scanFigsBtn = document.createElement("button");
    scanFigsBtn.id = "platform-scan-figures";
    scanFigsBtn.type = "button";
    scanFigsBtn.className = "rd-btn rd-btn-ghost";
    scanFigsBtn.textContent = "Scan figures";
    scanFigsBtn.addEventListener("click", () => void runCameraFigureScan());

    const liveTrackBtn = document.createElement("button");
    liveTrackBtn.id = "platform-live-track";
    liveTrackBtn.type = "button";
    liveTrackBtn.className = liveTrackTimer ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
    liveTrackBtn.textContent = liveTrackTimer ? "Live track: On" : "Live track: Off";
    liveTrackBtn.addEventListener("click", toggleLiveTracking);

    const addFigBtn = document.createElement("button");
    addFigBtn.id = "platform-add-figure";
    addFigBtn.type = "button";
    addFigBtn.className = activeTool === "place-figure" ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
    addFigBtn.textContent = "+ Figure";
    addFigBtn.addEventListener("click", () => {
      activeTool = activeTool === "place-figure" ? "none" : "place-figure";
      pendingTargetAction = null;
      setStatus(activeTool === "place-figure" ? "Tap on the board to place a figure." : "");
      renderDashboardPanel();
    });

    const addTerBtn = document.createElement("button");
    addTerBtn.id = "platform-add-terrain";
    addTerBtn.type = "button";
    addTerBtn.className = activeTool === "place-terrain" ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
    addTerBtn.textContent = "+ Building";
    addTerBtn.addEventListener("click", () => {
      activeTool = activeTool === "place-terrain" ? "none" : "place-terrain";
      pendingTargetAction = null;
      setStatus(activeTool === "place-terrain" ? "Tap on the board to place a building footprint." : "");
      renderDashboardPanel();
    });

    const hasNeutralWithProto = (snapshot?.figureObjects ?? []).some(fg => fg.team === "neutral" && fg.appearance) &&
      (snapshot?.figureObjects ?? []).some(fg => fg.team !== "neutral" && fg.appearance);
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
      setStatus(res.taggedCount > 0 ? `Auto-tagged ${res.taggedCount} matching figure(s).` : "Tag 1+ Blue and Red figures first so army colors are learned.");
    });

    scanGrid.append(scanTerrainBtn, scanFigsBtn, liveTrackBtn, hasNeutralWithProto ? autoTagBtn : addFigBtn);
    objSection.append(objTitle, scanGrid);

    const addGrid = document.createElement("div");
    addGrid.className = "platform-pill-group";
    if (hasNeutralWithProto) addGrid.append(addFigBtn);
    addGrid.append(addTerBtn);
    if (addGrid.children.length === 1) addGrid.className = "platform-action-row";
    objSection.append(addGrid);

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
      objSection.append(screenRow);
    }

    // Clickable Object Chips (quick selection even on small screens)
    if (figCount > 0 || terCount > 0) {
      const chipWrap = document.createElement("div");
      chipWrap.className = "platform-object-chips";
      for (const fig of snapshot.figureObjects ?? []) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "platform-object-chip";
        if (selectedObject?.kind === "figure" && selectedObject?.id === fig.id) chip.classList.add("is-active");
        const dot = document.createElement("span");
        dot.className = "platform-chip-dot";
        dot.style.backgroundColor = fig.color || TEAM_COLORS[fig.team] || "#38bdf8";
        chip.append(dot, document.createTextNode(fig.name));
        chip.addEventListener("click", () => {
          if (pendingTargetAction && selectedObject?.kind === "figure" && selectedObject.id !== fig.id) {
            void executeFigureTargetAction(selectedObject.id, fig.id);
          } else {
            selectObject({ kind: "figure", id: fig.id });
          }
        });
        chipWrap.append(chip);
      }
      for (const ter of snapshot.terrainObjects ?? []) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "platform-object-chip";
        if (selectedObject?.kind === "terrain" && selectedObject?.id === ter.id) chip.classList.add("is-active");
        const dot = document.createElement("span");
        dot.className = "platform-chip-dot is-square";
        dot.style.backgroundColor = ter.color || "#f59e0b";
        chip.append(dot, document.createTextNode(ter.name));
        chip.addEventListener("click", () => selectObject({ kind: "terrain", id: ter.id }));
        chipWrap.append(chip);
      }
      objSection.append(chipWrap);
    }

    // Selected Figure Tactical Card
    const selFig = getSelectedFigure();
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
      delBtn.title = "Remove figure";
      delBtn.addEventListener("click", async () => {
        await apiJson("/api/platform/objects/figures", { method: "DELETE", body: { boardId: activeBoardId, id: selFig.id } });
        selectObject(null);
      });
      head.append(nameIn, delBtn);

      // Team assignment dots (learns persistent army appearance!)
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

      // Rotation / Facing control
      const rotWrap = document.createElement("div");
      rotWrap.className = "platform-field";
      const rotLbl = document.createElement("span");
      rotLbl.className = "platform-field-hint";
      rotLbl.textContent = `Facing: ${Math.round(selFig.facingDeg ?? 0)}° (${selFig.facingSource || "manual"})`;
      const rotSlider = document.createElement("input");
      rotSlider.type = "range";
      rotSlider.min = "0";
      rotSlider.max = "359";
      rotSlider.value = String(Math.round(selFig.facingDeg ?? 0));
      rotSlider.addEventListener("input", () => {
        rotLbl.textContent = `Facing: ${rotSlider.value}° (manual)`;
        selFig.facingDeg = Number(rotSlider.value);
      });
      rotSlider.addEventListener("change", () => apiJson("/api/platform/objects/figures", {
        method: "PATCH",
        body: { boardId: activeBoardId, figure: { id: selFig.id, facingDeg: Number(rotSlider.value), facingSource: "manual" } },
      }));
      rotWrap.append(rotLbl, rotSlider);

      // 1-Click Tactical Actions directly for this figure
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
      moveBtn.type = "button";
      moveBtn.className = selFig.showMoveRing ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
      moveBtn.textContent = `Move (${selFig.moveRange}")`;
      moveBtn.addEventListener("click", () => apiJson("/api/platform/objects/figures", {
        method: "PATCH",
        body: { boardId: activeBoardId, figure: { id: selFig.id, showMoveRing: !selFig.showMoveRing } },
      }));

      const rangeBtn = document.createElement("button");
      rangeBtn.type = "button";
      rangeBtn.className = selFig.showWeaponRing ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
      rangeBtn.textContent = `Range (${selFig.weaponRange}")`;
      rangeBtn.addEventListener("click", () => apiJson("/api/platform/objects/figures", {
        method: "PATCH",
        body: { boardId: activeBoardId, figure: { id: selFig.id, showWeaponRing: !selFig.showWeaponRing } },
      }));

      const flamerBtn = document.createElement("button");
      flamerBtn.type = "button";
      flamerBtn.className = selFig.showFacingArc ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
      flamerBtn.textContent = "Flamer arc";
      flamerBtn.addEventListener("click", async () => {
        await apiJson("/api/platform/objects/figures", {
          method: "PATCH",
          body: { boardId: activeBoardId, figure: { id: selFig.id, showFacingArc: !selFig.showFacingArc } },
        });
        if (!selFig.showFacingArc) {
          await apiJson("/api/platform/objects/fx", {
            method: "POST",
            body: { boardId: activeBoardId, kind: "flamer", fromFigureId: selFig.id, range: selFig.facingArcRange || 10, spreadDeg: 50 },
          });
        }
      });

      const boomBtn = document.createElement("button");
      boomBtn.type = "button";
      boomBtn.className = "rd-btn rd-btn-ghost";
      boomBtn.textContent = "Explosion";
      boomBtn.addEventListener("click", () => apiJson("/api/platform/objects/fx", {
        method: "POST",
        body: { boardId: activeBoardId, kind: "explosion", fromFigureId: selFig.id, range: 3.5 },
      }));

      actGrid.append(losBtn, fireBtn, moveBtn, rangeBtn, flamerBtn, boomBtn);
      card.append(head, teamRow, rotWrap, actGrid);
      objSection.append(card);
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
      delBtn.title = "Remove building";
      delBtn.addEventListener("click", async () => {
        await apiJson("/api/platform/objects/terrain", { method: "DELETE", body: { boardId: activeBoardId, id: selTer.id } });
        selectObject(null);
      });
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
      objSection.append(card);
    }

    host.append(objSection);

    // 1b. Manual Measuring & Template Tool Pills (secondary fallback anytime)
    const manualBlock = document.createElement("div");
    manualBlock.className = "platform-subblock";
    const manualTitle = document.createElement("span");
    manualTitle.className = "platform-field-label";
    manualTitle.textContent = "Manual tools";
    const modeGroup = document.createElement("div");
    modeGroup.className = "platform-pill-group";
    for (const [id, label] of [
      ["none", "Select / Tap"],
      ["ruler", "Measure"],
      ["los", "Line of Sight"],
      ["stamp", "Templates"],
    ]) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = id === activeTool ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
      btn.textContent = label;
      btn.addEventListener("click", () => {
        activeTool = id;
        pendingTargetAction = null;
        setStatus(
          id === "none" ? ""
            : id === "ruler" ? "Drag on the board to measure distance."
              : id === "los" ? "Drag between two points to check terrain line of sight."
                : "Tap on the board to place the selected template.",
        );
        renderDashboardPanel();
      });
      modeGroup.append(btn);
    }
    manualBlock.append(manualTitle, modeGroup);
    host.append(manualBlock);

    // Optional simple color dots only when Measure / LoS / Templates is active
    if (activeTool === "ruler" || activeTool === "los" || activeTool === "stamp") {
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
      host.append(colorRow);
    }

    // Template chooser (only shown in Templates mode)
    if (activeTool === "stamp") {
      const tplRow = document.createElement("div");
      tplRow.className = "platform-row";
      const tplSelect = document.createElement("select");
      tplSelect.setAttribute("aria-label", "Template");
      for (const tpl of DEFAULT_STAMP_TEMPLATES) {
        tplSelect.add(new Option(tpl.label, tpl.id, tpl.id === selectedStampTemplateId, tpl.id === selectedStampTemplateId));
      }
      tplSelect.addEventListener("change", () => { selectedStampTemplateId = tplSelect.value; });
      tplRow.append(tplSelect);
      host.append(tplRow);
    }
  }

  // Always show a clear button whenever any stamps, rulers, LoS checks, or overlays exist on the board
  if (hasActiveTransientTools()) {
    const clearRow = document.createElement("div");
    clearRow.className = "platform-action-row";
    if ((snapshot?.stamps?.length ?? 0) > 0) {
      const clearStampsBtn = document.createElement("button");
      clearStampsBtn.type = "button";
      clearStampsBtn.className = "rd-btn rd-btn-ghost";
      clearStampsBtn.textContent = `Clear templates (${snapshot.stamps.length})`;
      clearStampsBtn.addEventListener("click", async () => {
        await apiJson("/api/platform/tools/stamp", { method: "DELETE", body: { boardId: activeBoardId, all: true } });
      });
      clearRow.append(clearStampsBtn);
    }
    if ((snapshot?.rulers?.length ?? 0) > 0 || (snapshot?.highlights?.length ?? 0) > 0 || snapshot?.activeLosCheck || snapshot?.teamScreenActive || (snapshot?.figureObjects ?? []).some(fg => fg.showMoveRing || fg.showWeaponRing || fg.showAuraRing || fg.showFacingArc)) {
      const clearAllBtn = document.createElement("button");
      clearAllBtn.type = "button";
      clearAllBtn.className = "rd-btn rd-btn-ghost";
      clearAllBtn.textContent = "Clear overlays";
      clearAllBtn.addEventListener("click", async () => {
        await apiJson("/api/platform/tools/ruler", { method: "DELETE", body: { boardId: activeBoardId, all: true } });
        await apiJson("/api/platform/tools/highlights", { method: "POST", body: { boardId: activeBoardId, highlights: [] } });
        await apiJson("/api/platform/objects/los", { method: "POST", body: { boardId: activeBoardId, clear: true } });
        await apiJson("/api/platform/objects/screen", { method: "POST", body: { boardId: activeBoardId, clear: true } });
        for (const fg of snapshot?.figureObjects ?? []) {
          if (fg.showMoveRing || fg.showWeaponRing || fg.showAuraRing || fg.showFacingArc) {
            await apiJson("/api/platform/objects/figures", {
              method: "PATCH",
              body: { boardId: activeBoardId, figure: { id: fg.id, showMoveRing: false, showWeaponRing: false, showAuraRing: false, showFacingArc: false } },
            });
          }
        }
      });
      clearRow.append(clearAllBtn);
    }
    host.append(clearRow);
  }

  // 1b. Layer Preset Switch (only if Layers enabled and presets exist)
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

  // 1c. Compact Scoreboard Controls (ONLY when side scoreboard is enabled on this board!)
  if (f.tableHud && cfg?.hud?.enabled) {
    const hudSection = document.createElement("div");
    hudSection.className = "platform-subblock";
    const title = document.createElement("span");
    title.className = "platform-field-label";
    title.textContent = "Side scoreboard";
    const row = document.createElement("div");
    row.className = "platform-row";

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
    vpA.type = "button";
    vpA.className = "rd-btn rd-btn-ghost";
    vpA.textContent = `Blue: ${state.vpA ?? 0} +1`;
    vpA.addEventListener("click", () => apiJson("/api/platform/state", {
      method: "PATCH",
      body: { boardId: activeBoardId, patch: { vpA: { $delta: 1, min: 0, max: 999 } } },
    }));

    const vpB = document.createElement("button");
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

  // 1d. Clean 1-line status hint
  const statusEl = document.createElement("p");
  statusEl.id = "platform-tools-status";
  statusEl.className = "settings-hint";
  const size = cfg?.physicalSize;
  statusEl.textContent = statusMessage ||
    (size ? `Table scale: ${size.width} × ${size.height} ${size.unit}` : "");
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
    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "rd-btn rd-btn-primary";
    saveBtn.textContent = "Save size & grid";
    saveBtn.addEventListener("click", () => savePatch({
      features: { physicalScale: true },
      physicalSize: { width: wIn.valueAsNumber, height: hIn.valueAsNumber, unit: unitSel.value },
      surface: {
        ...surface,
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
    }));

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

function sendLiveRulerPreview(ruler, { immediate = false } = {}) {
  const now = performance.now();
  if (!immediate && now - lastRulerPreviewSentAt < 33) return;
  lastRulerPreviewSentAt = now;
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

function wireStageInteractions() {
  const stage = document.getElementById("stage");
  if (!stage) return;

  stage.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    const pt = getStageNormPoint(event);
    if (!pt) return;

    // 1. Place new Figure or Building when armed
    if (activeTool === "place-figure") {
      event.stopPropagation();
      const idx = (snapshot?.figureObjects?.length ?? 0) + 1;
      const team = selectedColor === TEAM_COLORS.red ? "red" : selectedColor === TEAM_COLORS.amber ? "amber" : selectedColor === TEAM_COLORS.green ? "green" : "blue";
      void apiJson("/api/platform/objects/figures", {
        method: "POST",
        body: {
          boardId: activeBoardId,
          figure: { name: `Unit ${idx}`, team, color: TEAM_COLORS[team], position: pt, source: "manual" },
        },
      }).then(res => {
        if (res.snapshot) applySnapshot(res.snapshot);
        if (res.figure) selectObject({ kind: "figure", id: res.figure.id });
      });
      activeTool = "none";
      setStatus("");
      return;
    }

    if (activeTool === "place-terrain") {
      event.stopPropagation();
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
          boardId: activeBoardId,
          terrain: { name: `Building ${idx}`, kind: "blocking", height: 4.5, unit: size.unit, polygon: poly, source: "manual" },
        },
      }).then(res => {
        if (res.snapshot) applySnapshot(res.snapshot);
        if (res.terrain) selectObject({ kind: "terrain", id: res.terrain.id });
      });
      activeTool = "none";
      setStatus("");
      return;
    }

    // 2. Direct click/drag on detected Figures & Buildings in Select/Tap mode!
    if (activeTool === "none") {
      const hit = findObjectAtStagePoint(pt);
      if (!hit) return;
      event.stopPropagation();
      if (hit.kind === "figure") {
        if (pendingTargetAction && selectedObject?.kind === "figure" && selectedObject.id !== hit.object.id) {
          void executeFigureTargetAction(selectedObject.id, hit.object.id);
          return;
        }
        selectObject({ kind: "figure", id: hit.object.id });
        draggingFigureId = hit.object.id;
      } else if (hit.kind === "terrain") {
        selectObject({ kind: "terrain", id: hit.object.id });
      }
      return;
    }

    event.stopPropagation();

    if (activeTool === "ruler" || activeTool === "los") {
      rulerDragStart = pt;
      const preview = {
        id: "preview-ruler",
        start: pt,
        end: pt,
        color: selectedColor,
        checkLoS: activeTool === "los",
        rangeBands: [6, 12, 18, 24],
      };
      window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewRuler(preview);
      sendLiveRulerPreview(preview, { immediate: true });
    } else if (activeTool === "stamp") {
      const tpl = DEFAULT_STAMP_TEMPLATES.find(t => t.id === selectedStampTemplateId) ?? DEFAULT_STAMP_TEMPLATES[0];
      void apiJson("/api/platform/tools/stamp", {
        method: "POST",
        body: {
          boardId: activeBoardId,
          stamp: {
            ...tpl,
            id: `${tpl.id}-${Date.now().toString(36)}`,
            center: pt,
            color: selectedColor,
            strokeColor: selectedColor,
          },
        },
      });
    }
  }, true);

  stage.addEventListener("pointermove", (event) => {
    const pt = getStageNormPoint(event);
    if (!pt) return;
    if (draggingFigureId) {
      const fig = (snapshot?.figureObjects ?? []).find(f => f.id === draggingFigureId);
      if (fig) {
        const dx = pt[0] - fig.position[0];
        const dy = pt[1] - fig.position[1];
        if (Math.hypot(dx, dy) > 0.004) {
          fig.facingDeg = Number((((Math.atan2(dy, dx) * 180) / Math.PI) + 360) % 360);
          fig.facingSource = "movement";
        }
        fig.position = pt;
      }
      return;
    }
    if (!rulerDragStart || (activeTool !== "ruler" && activeTool !== "los")) return;
    const preview = {
      id: "preview-ruler",
      start: rulerDragStart,
      end: pt,
      color: selectedColor,
      checkLoS: activeTool === "los",
      rangeBands: [6, 12, 18, 24],
    };
    window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewRuler(preview);
    sendLiveRulerPreview(preview);
    const dist = measureBoardDistance(rulerDragStart, pt, snapshot?.config?.physicalSize);
    setStatus(`Distance: ${formatDistance(dist.distance, dist.unit)}`);
  }, true);

  function finishRulerDrag(event, cancelled = false) {
    const pt = cancelled ? null : getStageNormPoint(event);
    if (draggingFigureId) {
      const figId = draggingFigureId;
      draggingFigureId = null;
      const fig = (snapshot?.figureObjects ?? []).find(f => f.id === figId);
      if (fig && pt) {
        void apiJson("/api/platform/objects/figures", {
          method: "PATCH",
          body: { boardId: activeBoardId, figure: { id: fig.id, position: pt, facingDeg: fig.facingDeg, facingSource: fig.facingSource } },
        });
      }
      return;
    }
    if (!rulerDragStart || (activeTool !== "ruler" && activeTool !== "los")) return;
    const start = rulerDragStart;
    rulerDragStart = null;
    if (cancelled || !pt || Math.hypot(pt[0] - start[0], pt[1] - start[1]) < 0.004) {
      window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewRuler(null);
      sendLiveRulerPreview(null, { immediate: true });
      return;
    }
    void apiJson("/api/platform/tools/ruler", {
      method: "POST",
      body: {
        boardId: activeBoardId,
        ruler: {
          start,
          end: pt,
          color: selectedColor,
          checkLoS: activeTool === "los",
          rangeBands: [6, 12, 18, 24],
          persistent: true,
        },
      },
    }).finally(() => {
      window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewRuler(null);
      sendLiveRulerPreview(null, { immediate: true });
    });
  }

  stage.addEventListener("pointerup", (event) => finishRulerDrag(event, false), true);
  stage.addEventListener("pointercancel", (event) => finishRulerDrag(event, true), true);
}

const api = {
  applySnapshot,
  refreshSnapshot,
  selectObject,
  openNewBoardWizard,
  closeNewBoardWizard,
  setSender(fn) {
    liveSocketSender = typeof fn === "function" ? fn : null;
  },
  onBoardChanged(boardId) {
    activeBoardId = boardId;
    activeTool = "none";
    selectObject(null);
    if (liveTrackTimer) {
      clearInterval(liveTrackTimer);
      liveTrackTimer = null;
    }
    cachedEmptyRef = { src: null, frame: null };
    cachedTerrainRef = { src: null, frame: null };
    void refreshSnapshot(boardId);
  },
};

if (typeof window !== "undefined") {
  window.TT_BEAMER_PLATFORM_CONTROLS = api;
  const boot = () => {
    syncDashboardToolButtonVisibility();
    wireNewBoardWizard();
    wireStageInteractions();
    void refreshSnapshot();
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
}

export default api;
