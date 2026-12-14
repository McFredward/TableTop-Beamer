// Modular Tabletop Platform Dashboard & Settings UI controller (Steps 1-5).
// Pure browser ES module loaded via <script type="module">.
// Integrates cleanly with `.dashboard-tools`, Settings -> Board/Platform,
// interactive stage tools (Measure / Stamp / LoS / State-Cycle), HUD controls,
// Roster Importer, Solo AI Director, 3D Rig Calibration, and Kit Export/Import.

import {
  PHYSICAL_SIZE_PRESETS,
  formatDistance,
  measureBoardDistance,
} from "../../lib/domain/platform-board.js";
import {
  CLIENT_ROLES,
  DEFAULT_STAMP_TEMPLATES,
} from "../../lib/domain/spontaneous-tools.js";
import { HUD_PRESETS } from "../../lib/domain/platform-hud.js";

let activeBoardId = null;
let snapshot = null;
let catalog = null;
let activeTool = "none"; // "none" | "ruler" | "los" | "stamp" | "cycle-state"
let selectedStampTemplateId = DEFAULT_STAMP_TEMPLATES[2].id; // 9" Screen default
let activeRole = CLIENT_ROLES[0];
let rulerDragStart = null;
let sendWs = null;
let statusMessage = "";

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

function setStatus(msg) {
  statusMessage = msg || "";
  const el = document.getElementById("platform-tools-status");
  if (el) el.textContent = statusMessage;
}

function applySnapshot(next) {
  if (!next || typeof next !== "object") return;
  snapshot = next;
  activeBoardId = next.boardId || activeBoardId;
  window.TT_BEAMER_PLATFORM_OVERLAY?.setSnapshot(snapshot);
  window.TT_BEAMER_PLATFORM_HUD?.setSnapshot(snapshot);
  renderDashboardPanel();
  renderSettingsPanel();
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

async function loadCatalog() {
  try {
    catalog = await apiJson("/api/platform/catalog");
    renderSettingsPanel();
    renderDashboardPanel();
  } catch { /* fallback to built-in constants */ }
}

function renderDashboardPanel() {
  const host = document.getElementById("dashboard-platform-tools");
  if (!host) return;
  host.replaceChildren();

  const cfg = snapshot?.config;
  const state = snapshot?.boardState ?? {};

  // 1. Role & Tool Selector Row
  const roleRow = document.createElement("div");
  roleRow.className = "platform-row";
  const roleLabel = document.createElement("label");
  roleLabel.textContent = "Role ";
  const roleSelect = document.createElement("select");
  for (const r of CLIENT_ROLES) {
    roleSelect.add(new Option(r.label, r.id, r.id === activeRole.id, r.id === activeRole.id));
  }
  roleSelect.addEventListener("change", () => {
    activeRole = CLIENT_ROLES.find(r => r.id === roleSelect.value) ?? CLIENT_ROLES[0];
    window.TT_BEAMER_PLATFORM_OVERLAY?.setClientRole(activeRole.id);
    sendWs?.({ type: "platform-role", role: activeRole });
  });
  roleLabel.append(roleSelect);
  roleRow.append(roleLabel);

  const toolLabel = document.createElement("label");
  toolLabel.textContent = "Tool ";
  const toolSelect = document.createElement("select");
  for (const [id, label] of [
    ["none", "Normal (Room Tap)"],
    ["ruler", "Measure Ruler (Drag)"],
    ["los", "Check 2D LoS (Drag)"],
    ["stamp", "Place Stamp / Aura (Tap)"],
    ["cycle-state", "Cycle Object State (Tap)"],
  ]) {
    toolSelect.add(new Option(label, id, id === activeTool, id === activeTool));
  }
  toolSelect.addEventListener("change", () => {
    activeTool = toolSelect.value;
    setStatus(activeTool === "none" ? "" : `Active tool: ${toolSelect.selectedOptions[0]?.text}`);
    renderDashboardPanel();
  });
  toolLabel.append(toolSelect);
  roleRow.append(toolLabel);
  host.append(roleRow);

  // 2. Quick Stamp Palette
  if (activeTool === "stamp") {
    const tplRow = document.createElement("div");
    tplRow.className = "platform-row";
    const tplSelect = document.createElement("select");
    for (const tpl of DEFAULT_STAMP_TEMPLATES) {
      tplSelect.add(new Option(tpl.label, tpl.id, tpl.id === selectedStampTemplateId, tpl.id === selectedStampTemplateId));
    }
    tplSelect.addEventListener("change", () => { selectedStampTemplateId = tplSelect.value; });
    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "rd-btn rd-btn-ghost";
    clearBtn.textContent = "Clear Stamps";
    clearBtn.addEventListener("click", async () => {
      await apiJson("/api/platform/tools/stamp", { method: "DELETE", body: { boardId: activeBoardId, all: true } });
    });
    tplRow.append(tplSelect, clearBtn);
    host.append(tplRow);
  }

  // 3. Layer Preset & Quick Clear Row
  if (cfg?.layerPresets?.length) {
    const presetRow = document.createElement("div");
    presetRow.className = "platform-row";
    const pLabel = document.createElement("label");
    pLabel.textContent = "Layer Preset ";
    const pSelect = document.createElement("select");
    pSelect.add(new Option("All Layers", "", !snapshot?.activeLayerPresetId, !snapshot?.activeLayerPresetId));
    for (const p of cfg.layerPresets) {
      pSelect.add(new Option(p.name, p.id, p.id === snapshot?.activeLayerPresetId, p.id === snapshot?.activeLayerPresetId));
    }
    pSelect.addEventListener("change", async () => {
      await apiJson("/api/platform/layers", {
        method: "POST",
        body: { boardId: activeBoardId, activeLayerPresetId: pSelect.value || null },
      });
    });
    pLabel.append(pSelect);
    presetRow.append(pLabel);
    host.append(presetRow);
  }

  // 4. Compact HUD State Controls (Round / Phase / VP / Clear Rulers)
  const hudRow = document.createElement("div");
  hudRow.className = "platform-row";
  const roundBtn = document.createElement("button");
  roundBtn.type = "button";
  roundBtn.className = "rd-btn rd-btn-ghost";
  roundBtn.textContent = `Round ${state.round ?? 1} +1`;
  roundBtn.addEventListener("click", () => apiJson("/api/platform/state", {
    method: "PATCH",
    body: { boardId: activeBoardId, patch: { round: { $delta: 1, min: 1, max: 99 } } },
  }));

  const vpABtn = document.createElement("button");
  vpABtn.type = "button";
  vpABtn.className = "rd-btn rd-btn-ghost";
  vpABtn.textContent = `A: ${state.vpA ?? 0} +1`;
  vpABtn.addEventListener("click", () => apiJson("/api/platform/state", {
    method: "PATCH",
    body: { boardId: activeBoardId, patch: { vpA: { $delta: 1, min: 0, max: 999 } } },
  }));

  const vpBBtn = document.createElement("button");
  vpBBtn.type = "button";
  vpBBtn.className = "rd-btn rd-btn-ghost";
  vpBBtn.textContent = `B: ${state.vpB ?? 0} +1`;
  vpBBtn.addEventListener("click", () => apiJson("/api/platform/state", {
    method: "PATCH",
    body: { boardId: activeBoardId, patch: { vpB: { $delta: 1, min: 0, max: 999 } } },
  }));

  const clearRulersBtn = document.createElement("button");
  clearRulersBtn.type = "button";
  clearRulersBtn.className = "rd-btn rd-btn-ghost";
  clearRulersBtn.textContent = "Clear Rulers/HL";
  clearRulersBtn.addEventListener("click", async () => {
    await apiJson("/api/platform/tools/ruler", { method: "DELETE", body: { boardId: activeBoardId, all: true } });
    await apiJson("/api/platform/tools/highlights", { method: "POST", body: { boardId: activeBoardId, highlights: [] } });
  });
  hudRow.append(roundBtn, vpABtn, vpBBtn, clearRulersBtn);
  host.append(hudRow);

  // 5. Status & Tracked Markers Summary
  const statusEl = document.createElement("p");
  statusEl.id = "platform-tools-status";
  statusEl.className = "settings-hint";
  const tracked = (snapshot?.trackedMarkers ?? []).filter(m => m.status !== "removed");
  const occludedCount = tracked.filter(m => m.status === "occluded").length;
  statusEl.textContent = statusMessage ||
    (cfg?.physicalSize
      ? `Scale: ${cfg.physicalSize.width}×${cfg.physicalSize.height} ${cfg.physicalSize.unit} · Markers: ${tracked.length}${occludedCount ? ` (${occludedCount} occluded)` : ""}`
      : "Configure physical scale or kits under Settings → Platform.");
  host.append(statusEl);
}

function renderSettingsPanel() {
  const host = document.getElementById("platform-settings-body");
  if (!host) return;
  host.replaceChildren();

  const cfg = snapshot?.config ?? {};
  const size = cfg.physicalSize ?? { width: 44, height: 30, unit: "in" };
  const surface = cfg.surface ?? { backgroundMode: "image", matContrast: "dark", gridOverlay: {} };
  const rigPose = cfg.rigPose ?? {};
  const occOpts = cfg.occlusionOptions ?? {
    maskFloorBy3dTerrain: true,
    smartLabelClamping: true,
    showBlindSpotsOnDashboard: true,
    showShadowsOnDashboard: false,
  };

  // Section 1: Create Blank / Physical-Scale Board
  const createFs = document.createElement("fieldset");
  const createLeg = document.createElement("legend");
  createLeg.textContent = "Create Blank / Physical-Scale Board";
  createFs.append(createLeg);

  const nameIn = document.createElement("input");
  nameIn.type = "text";
  nameIn.placeholder = "e.g. Battlefield 44x30";
  const presetSel = document.createElement("select");
  for (const p of PHYSICAL_SIZE_PRESETS) presetSel.add(new Option(p.label, p.id));
  const kitSel = document.createElement("select");
  kitSel.add(new Option("No Starter Kit", ""));
  for (const k of catalog?.builtinKits ?? [
    { id: "tactical-battlefield", name: "Tactical Battlefield Starter Kit" },
    { id: "rpg-encounter", name: "RPG Encounter & Fog-of-War Kit" },
  ]) {
    kitSel.add(new Option(k.name, k.id));
  }
  const hudSel = document.createElement("select");
  hudSel.add(new Option("No HUD Preset", ""));
  for (const h of Object.values(HUD_PRESETS)) hudSel.add(new Option(h.label, h.id));

  const createBtn = document.createElement("button");
  createBtn.type = "button";
  createBtn.className = "rd-btn rd-btn-primary";
  createBtn.textContent = "Create Scale Board";
  createBtn.addEventListener("click", async () => {
    try {
      const res = await apiJson("/api/platform/boards/create", {
        method: "POST",
        body: {
          name: nameIn.value.trim() || presetSel.selectedOptions[0]?.text,
          presetId: presetSel.value,
          kitId: kitSel.value || undefined,
          hudPresetId: hudSel.value || undefined,
        },
      });
      setStatus(`Created board '${res.board?.boardId}'. Reloading catalog…`);
      window.location.reload();
    } catch (err) {
      setStatus(err.message);
    }
  });
  createFs.append(nameIn, presetSel, kitSel, hudSel, createBtn);
  host.append(createFs);

  // Section 2: Active Board Physical Scale & Surface
  const scaleFs = document.createElement("fieldset");
  const scaleLeg = document.createElement("legend");
  scaleLeg.textContent = "Active Board Scale, Surface & Grid";
  scaleFs.append(scaleLeg);

  const wIn = document.createElement("input");
  Object.assign(wIn, { type: "number", value: size.width, min: 1, max: 5000, step: 0.5 });
  const hIn = document.createElement("input");
  Object.assign(hIn, { type: "number", value: size.height, min: 1, max: 5000, step: 0.5 });
  const unitSel = document.createElement("select");
  for (const u of ["in", "cm", "mm"]) unitSel.add(new Option(u, u, u === size.unit, u === size.unit));
  const contrastSel = document.createElement("select");
  for (const m of ["dark", "neutral", "light"]) {
    contrastSel.add(new Option(`Mat: ${m}`, m, m === surface.matContrast, m === surface.matContrast));
  }
  const gridCheck = document.createElement("input");
  gridCheck.type = "checkbox";
  gridCheck.checked = surface.gridOverlay?.enabled === true;
  const gridLbl = document.createElement("label");
  gridLbl.append(gridCheck, " Show physical grid");

  const calCheck = document.createElement("input");
  calCheck.type = "checkbox";
  calCheck.addEventListener("change", () => {
    window.TT_BEAMER_PLATFORM_OVERLAY?.setScaleCalibrationBox(calCheck.checked);
  });
  const calLbl = document.createElement("label");
  calLbl.append(calCheck, " Show scale calibration box on projector");

  const saveScaleBtn = document.createElement("button");
  saveScaleBtn.type = "button";
  saveScaleBtn.className = "rd-btn rd-btn-primary";
  saveScaleBtn.textContent = "Save Scale & Surface";
  saveScaleBtn.addEventListener("click", async () => {
    const res = await apiJson("/api/platform/config", {
      method: "PUT",
      body: {
        boardId: activeBoardId,
        config: {
          physicalSize: { width: wIn.valueAsNumber, height: hIn.valueAsNumber, unit: unitSel.value },
          surface: {
            ...surface,
            matContrast: contrastSel.value,
            gridOverlay: { ...(surface.gridOverlay ?? {}), enabled: gridCheck.checked, unit: unitSel.value },
          },
        },
      },
    });
    if (res.snapshot) applySnapshot(res.snapshot);
  });

  const snapBtn = document.createElement("button");
  snapBtn.type = "button";
  snapBtn.className = "rd-btn rd-btn-ghost";
  snapBtn.textContent = "Scan My Table (Camera Snapshot)";
  snapBtn.addEventListener("click", async () => {
    try {
      const res = await apiJson("/api/platform/surface/snapshot", { method: "POST", body: { boardId: activeBoardId } });
      if (res.snapshot) applySnapshot(res.snapshot);
    } catch (err) {
      setStatus(err.message);
    }
  });
  scaleFs.append(wIn, hIn, unitSel, contrastSel, gridLbl, calLbl, saveScaleBtn, snapBtn);
  host.append(scaleFs);

  // Section 3: 3D Rig Pose & Occlusion Controls
  const occFs = document.createElement("fieldset");
  const occLeg = document.createElement("legend");
  occLeg.textContent = "3D Rig Pose & Terrain Occlusion";
  occFs.append(occLeg);

  const projZIn = document.createElement("input");
  Object.assign(projZIn, { type: "number", value: rigPose.projector?.z ?? 65, min: 5, max: 500, step: 1, title: "Projector height above table" });
  const projYIn = document.createElement("input");
  Object.assign(projYIn, { type: "number", value: rigPose.projector?.y ?? 0, min: -200, max: 300, step: 1, title: "Projector Y offset" });
  const maskCheck = document.createElement("input");
  maskCheck.type = "checkbox";
  maskCheck.checked = occOpts.maskFloorBy3dTerrain !== false;
  const maskLbl = document.createElement("label");
  maskLbl.append(maskCheck, " Mask 3D building shadows on projector");
  const blindCheck = document.createElement("input");
  blindCheck.type = "checkbox";
  blindCheck.checked = occOpts.showBlindSpotsOnDashboard === true;
  const blindLbl = document.createElement("label");
  blindLbl.append(blindCheck, " Show camera blind spots on dashboard");

  const saveOccBtn = document.createElement("button");
  saveOccBtn.type = "button";
  saveOccBtn.className = "rd-btn rd-btn-ghost";
  saveOccBtn.textContent = "Apply 3D Rig & Occlusion";
  saveOccBtn.addEventListener("click", async () => {
    const res = await apiJson("/api/platform/config", {
      method: "PUT",
      body: {
        boardId: activeBoardId,
        config: {
          rigPose: {
            projector: { x: size.width / 2, y: projYIn.valueAsNumber, z: projZIn.valueAsNumber, unit: size.unit },
            camera: rigPose.camera ?? { x: size.width / 2, y: size.height / 2, z: projZIn.valueAsNumber, unit: size.unit },
          },
          occlusionOptions: {
            ...occOpts,
            maskFloorBy3dTerrain: maskCheck.checked,
            showBlindSpotsOnDashboard: blindCheck.checked,
          },
        },
      },
    });
    if (res.snapshot) applySnapshot(res.snapshot);
  });
  occFs.append(projZIn, projYIn, maskLbl, blindLbl, saveOccBtn);
  host.append(occFs);

  // Section 4: Declarative HUD Preset & Reusable Kits
  const kitFs = document.createElement("fieldset");
  const kitLeg = document.createElement("legend");
  kitLeg.textContent = "Declarative HUD & Reusable Kits";
  kitFs.append(kitLeg);

  const applyHudSel = document.createElement("select");
  for (const h of Object.values(HUD_PRESETS)) applyHudSel.add(new Option(h.label, h.id));
  const applyHudBtn = document.createElement("button");
  applyHudBtn.type = "button";
  applyHudBtn.className = "rd-btn rd-btn-ghost";
  applyHudBtn.textContent = "Apply HUD Preset";
  applyHudBtn.addEventListener("click", async () => {
    const res = await apiJson("/api/platform/config", {
      method: "PUT",
      body: { boardId: activeBoardId, hudPresetId: applyHudSel.value, config: {} },
    });
    if (res.snapshot) applySnapshot(res.snapshot);
  });

  const importKitSel = document.createElement("select");
  for (const k of catalog?.builtinKits ?? [
    { id: "tactical-battlefield", name: "Tactical Battlefield Starter Kit" },
    { id: "rpg-encounter", name: "RPG Encounter & Fog-of-War Kit" },
  ]) {
    importKitSel.add(new Option(k.name, k.id));
  }
  const importKitBtn = document.createElement("button");
  importKitBtn.type = "button";
  importKitBtn.className = "rd-btn rd-btn-ghost";
  importKitBtn.textContent = "Merge Kit into Board";
  importKitBtn.addEventListener("click", async () => {
    const res = await apiJson("/api/platform/kits/import", {
      method: "POST",
      body: { boardId: activeBoardId, kitId: importKitSel.value },
    });
    if (res.snapshot) applySnapshot(res.snapshot);
  });

  kitFs.append(applyHudSel, applyHudBtn, importKitSel, importKitBtn);
  host.append(kitFs);
}

function wireStageInteractions() {
  const stage = document.getElementById("stage");
  if (!stage) return;

  stage.addEventListener("pointerdown", (event) => {
    if (activeTool === "none" || event.button !== 0) return;
    const pt = getStageNormPoint(event);
    if (!pt) return;
    event.stopPropagation();

    if (activeTool === "ruler" || activeTool === "los") {
      rulerDragStart = pt;
      window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewRuler({
        id: "preview-ruler",
        start: pt,
        end: pt,
        color: activeRole.color,
        checkLoS: activeTool === "los",
        rangeBands: [6, 12, 18, 24],
      });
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
            ownerRole: activeRole.id,
          },
        },
      });
    }
  }, true);

  stage.addEventListener("pointermove", (event) => {
    if (!rulerDragStart || (activeTool !== "ruler" && activeTool !== "los")) return;
    const pt = getStageNormPoint(event);
    if (!pt) return;
    const preview = {
      id: "preview-ruler",
      start: rulerDragStart,
      end: pt,
      color: activeRole.color,
      checkLoS: activeTool === "los",
      rangeBands: [6, 12, 18, 24],
    };
    window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewRuler(preview);
    const dist = measureBoardDistance(rulerDragStart, pt, snapshot?.config?.physicalSize);
    setStatus(`Measuring: ${formatDistance(dist.distance, dist.unit)}`);
  }, true);

  stage.addEventListener("pointerup", (event) => {
    if (!rulerDragStart || (activeTool !== "ruler" && activeTool !== "los")) return;
    const pt = getStageNormPoint(event);
    const start = rulerDragStart;
    rulerDragStart = null;
    window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewRuler(null);
    if (!pt || Math.hypot(pt[0] - start[0], pt[1] - start[1]) < 0.004) return;
    void apiJson("/api/platform/tools/ruler", {
      method: "POST",
      body: {
        boardId: activeBoardId,
        ruler: {
          start,
          end: pt,
          color: activeRole.color,
          ownerRole: activeRole.id,
          checkLoS: activeTool === "los",
          rangeBands: [6, 12, 18, 24],
          persistent: true,
        },
      },
    });
  }, true);
}

const api = {
  applySnapshot,
  refreshSnapshot,
  setSender(fn) { sendWs = fn; },
  onBoardChanged(boardId) {
    activeBoardId = boardId;
    void refreshSnapshot(boardId);
  },
};

if (typeof window !== "undefined") {
  window.TT_BEAMER_PLATFORM_CONTROLS = api;
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      wireStageInteractions();
      void loadCatalog();
      void refreshSnapshot();
    });
  } else {
    wireStageInteractions();
    void loadCatalog();
    void refreshSnapshot();
  }
}

export default api;
