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
} from "../../lib/domain/platform-board.js";
import { DEFAULT_STAMP_TEMPLATES } from "../../lib/domain/spontaneous-tools.js";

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
let activeTool = "none"; // "none" | "ruler" | "los" | "stamp"
let selectedColor = COLOR_SWATCHES[0].hex;
let selectedStampTemplateId = DEFAULT_STAMP_TEMPLATES[2].id; // 9" Screen
let rulerDragStart = null;
let statusMessage = "";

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
  return Boolean(
    (snapshot?.stamps?.length ?? 0) > 0 ||
    (snapshot?.rulers?.length ?? 0) > 0 ||
    (snapshot?.highlights?.length ?? 0) > 0,
  );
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

  // 1a. Measuring & Template Tool Pills (no "Role" dropdown!)
  if (f.measuringTools) {
    const modeGroup = document.createElement("div");
    modeGroup.className = "platform-pill-group";
    for (const [id, label] of [
      ["none", "Tap Rooms"],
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
    host.append(modeGroup);

    // Optional simple color dots only when Measure / LoS / Templates is active
    if (activeTool !== "none") {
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

  // Always show a clear button whenever any stamps, rulers, or highlights exist on the board
  // (even if measuringTools was turned off later, so nothing can ever get stuck on a board!).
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
    if ((snapshot?.rulers?.length ?? 0) > 0 || (snapshot?.highlights?.length ?? 0) > 0) {
      const clearLinesBtn = document.createElement("button");
      clearLinesBtn.type = "button";
      clearLinesBtn.className = "rd-btn rd-btn-ghost";
      clearLinesBtn.textContent = "Clear lines";
      clearLinesBtn.addEventListener("click", async () => {
        await apiJson("/api/platform/tools/ruler", { method: "DELETE", body: { boardId: activeBoardId, all: true } });
        await apiJson("/api/platform/tools/highlights", { method: "POST", body: { boardId: activeBoardId, highlights: [] } });
      });
      clearRow.append(clearLinesBtn);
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
    const calSummary = currentTableShape.calibratedAt
      ? `Calibrated: ${DETECTED_SHAPE_LABELS[currentTableShape.detectedKind] || "Table"}${currentTableShape.aspectRatio ? ` (${currentTableShape.aspectRatio.toFixed(2)}:1)` : ""} · ${currentTableShape.fitMode === "rectangle" ? "Rectangular" : "Table shape"}`
      : "Controls how Auto calibrate fits your physical table (rectangle, oval, round, or custom polygon).";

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
            tableShape: { ...currentTableShape, fitMode: tableShapeSel.value },
          },
        });
      }
      document.getElementById("auto-calibration-start")?.click();
    });
    actions.append(saveBtn, autoCalTableBtn);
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
        color: selectedColor,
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
            color: selectedColor,
            strokeColor: selectedColor,
          },
        },
      });
    }
  }, true);

  stage.addEventListener("pointermove", (event) => {
    if (!rulerDragStart || (activeTool !== "ruler" && activeTool !== "los")) return;
    const pt = getStageNormPoint(event);
    if (!pt) return;
    window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewRuler({
      id: "preview-ruler",
      start: rulerDragStart,
      end: pt,
      color: selectedColor,
      checkLoS: activeTool === "los",
      rangeBands: [6, 12, 18, 24],
    });
    const dist = measureBoardDistance(rulerDragStart, pt, snapshot?.config?.physicalSize);
    setStatus(`Distance: ${formatDistance(dist.distance, dist.unit)}`);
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
          color: selectedColor,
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
  openNewBoardWizard,
  closeNewBoardWizard,
  setSender() {},
  onBoardChanged(boardId) {
    activeBoardId = boardId;
    activeTool = "none";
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
