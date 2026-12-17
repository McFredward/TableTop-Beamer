// Freeform Brush Animations Editor for Settings → Animations (Brush tab).
// Lets users configure, preview, customize, and create brush-painted animations
// (Fire, Ice, Water, Poison, Lightning, Lava, Smoke, Arcane, Snow, Blood, or MP4/WebM)
// without any board-game room-polygon binding logic.

import {
  BRUSH_BLEND_MODES,
  BRUSH_EFFECT_KINDS,
  DEFAULT_BRUSH_ANIMATIONS,
  normalizeBrushAnimation,
  resolveBoardBrushAnimations,
} from "../../lib/domain/brush-animations.js";

const EFFECT_LABELS = Object.freeze({
  fire: "Fire / Inferno",
  ice: "Ice / Glacial Frost",
  water: "Water / Caustics",
  poison: "Poison / Corrosive Acid",
  lightning: "Lightning / High-Voltage",
  lava: "Lava / Molten Basalt",
  smoke: "Smoke / Ash Plume",
  arcane: "Arcane / Eldritch Rift",
  snow: "Snow / Blizzard",
  blood: "Blood / Gore",
});

const BLEND_LABELS = Object.freeze({
  screen: "Screen (Luminous glow)",
  lighter: "Additive (Intense light)",
  "source-over": "Normal (Solid / semi-opaque)",
  multiply: "Multiply (Darkening stain)",
});

const boardCache = new Map(); // boardId -> { list, loading }
let previewRafId = 0;
let saveDebounceTimer = null;
let cachedVideoAssets = null;
let videoAssetsRequest = null;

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

async function fetchVideoAssets() {
  if (Array.isArray(cachedVideoAssets)) return cachedVideoAssets;
  if (videoAssetsRequest) return videoAssetsRequest;
  videoAssetsRequest = Promise.all([
    fetch("/api/resources", { cache: "no-store" }).then(r => r.ok ? r.json() : null).catch(() => null),
    fetch("/api/platform/battlemaps", { cache: "no-store" }).then(r => r.ok ? r.json() : null).catch(() => null),
  ]).then(([resData, bmData]) => {
    const out = [];
    const seen = new Set();
    const add = (label, ref) => {
      if (!ref || seen.has(ref)) return;
      seen.add(ref);
      out.push({ label, ref });
    };
    const rawFiles = Array.isArray(resData?.files) ? resData.files : (Array.isArray(resData) ? resData : []);
    for (const f of rawFiles) {
      const p = typeof f === "string" ? f : (f?.path || f?.relPath || f?.name || "");
      if (/\.(?:mp4|webm|mov)$/i.test(p)) {
        add(`Animation: ${p.split("/").pop()}`, p);
      }
    }
    const bmItems = Array.isArray(bmData?.items) ? bmData.items : [];
    for (const item of bmItems) {
      if (item?.mediaType === "video" && item?.src) {
        add(`Battlemap Video: ${item.title || item.name}`, item.src);
      }
    }
    cachedVideoAssets = out;
    return out;
  }).finally(() => {
    videoAssetsRequest = null;
  });
  return videoAssetsRequest;
}

function getLiveSnapshotForBoard(boardId) {
  const snap = window.TT_BEAMER_PLATFORM_OVERLAY?.getSnapshot?.() || null;
  if (snap && snap.boardId === boardId) return snap;
  return null;
}

function getAnimationsForBoard(boardId) {
  if (!boardId) return resolveBoardBrushAnimations(null);
  const snap = getLiveSnapshotForBoard(boardId);
  if (snap?.config) {
    const resolved = resolveBoardBrushAnimations(snap.config);
    boardCache.set(boardId, { list: resolved, fetched: true });
    return resolved;
  }
  const cached = boardCache.get(boardId);
  if (cached?.list) return cached.list;
  return resolveBoardBrushAnimations(null);
}

async function ensureBoardLoaded(boardId, onLoaded) {
  if (!boardId) return;
  if (getLiveSnapshotForBoard(boardId)?.config) return;
  const cached = boardCache.get(boardId);
  if (cached?.fetched || cached?.loading) return;
  boardCache.set(boardId, { list: cached?.list || resolveBoardBrushAnimations(null), loading: true, fetched: false });
  try {
    const data = await apiJson(`/api/platform/state?boardId=${encodeURIComponent(boardId)}`);
    const list = resolveBoardBrushAnimations(data?.snapshot?.config || null);
    boardCache.set(boardId, { list, loading: false, fetched: true });
    if (typeof onLoaded === "function") onLoaded();
  } catch {
    boardCache.set(boardId, { list: resolveBoardBrushAnimations(null), loading: false, fetched: true });
  }
}

async function persistBrushAnimations(boardId, list, { immediate = false } = {}) {
  if (!boardId) return;
  boardCache.set(boardId, { list: list.map(a => ({ ...a })), loading: false, fetched: true });
  // Update live overlay snapshot optimistically so painted strokes on the board respond immediately!
  const liveSnap = getLiveSnapshotForBoard(boardId);
  if (liveSnap?.config) {
    liveSnap.config.brushAnimations = list.map(a => ({ ...a }));
    window.TT_BEAMER_PLATFORM_OVERLAY?.setSnapshot?.(liveSnap);
  }

  const doSave = async () => {
    try {
      const res = await apiJson("/api/platform/config", {
        method: "PUT",
        body: {
          boardId,
          config: { brushAnimations: list },
        },
      });
      if (res?.snapshot) {
        const resolved = resolveBoardBrushAnimations(res.snapshot.config);
        boardCache.set(boardId, { list: resolved, loading: false, fetched: true });
        if (window.TT_BEAMER_PLATFORM_CONTROLS?.applySnapshot && res.snapshot.boardId === getLiveSnapshotForBoard(boardId)?.boardId) {
          window.TT_BEAMER_PLATFORM_CONTROLS.applySnapshot(res.snapshot);
        }
      }
    } catch (err) {
      console.warn("[brush-animation-editor] save failed:", err?.message || err);
    }
  };

  if (saveDebounceTimer) {
    clearTimeout(saveDebounceTimer);
    saveDebounceTimer = null;
  }
  if (immediate) {
    await doSave();
  } else {
    saveDebounceTimer = setTimeout(() => {
      saveDebounceTimer = null;
      void doSave();
    }, 180);
  }
}

function stopPreview() {
  if (previewRafId) {
    cancelAnimationFrame(previewRafId);
    previewRafId = 0;
  }
}

function makeFieldRow(labelText, controlEl, hintText = "") {
  const row = document.createElement("label");
  row.className = "anim-editor-field brush-editor-field";
  const lbl = document.createElement("span");
  lbl.className = "anim-editor-field-label";
  lbl.textContent = labelText;
  row.append(lbl, controlEl);
  if (hintText) {
    const hint = document.createElement("span");
    hint.className = "rd-caption";
    hint.textContent = hintText;
    row.append(hint);
  }
  return row;
}

function makeSliderRow(labelText, { min, max, step, value, format, onInput }) {
  const wrap = document.createElement("div");
  wrap.className = "anim-editor-slider-row brush-editor-slider-row";
  const head = document.createElement("div");
  head.className = "brush-editor-slider-head";
  const lbl = document.createElement("span");
  lbl.className = "anim-editor-field-label";
  lbl.textContent = labelText;
  const valSpan = document.createElement("span");
  valSpan.className = "brush-editor-slider-val";
  valSpan.textContent = format(value);
  head.append(lbl, valSpan);

  const range = document.createElement("input");
  range.type = "range";
  range.min = String(min);
  range.max = String(max);
  range.step = String(step);
  range.value = String(value);
  range.addEventListener("input", () => {
    const v = Number(range.value);
    valSpan.textContent = format(v);
    onInput(v);
  });
  wrap.append(head, range);
  return wrap;
}

function renderList({ ctx, state, boardId, onSelect }) {
  const listEl = ctx.animEditorList;
  const emptyEl = ctx.animEditorEmpty;
  const countEl = ctx.animEditorCount;
  if (!listEl) return [];

  const all = getAnimationsForBoard(boardId);
  const q = String(state.search || "").trim().toLowerCase();
  const filtered = q
    ? all.filter(d => String(d.name || "").toLowerCase().includes(q)
      || String(d.effect || "").toLowerCase().includes(q)
      || String(d.id || "").toLowerCase().includes(q))
    : all;

  if (countEl) {
    const enabledCount = all.filter(a => a.enabled !== false).length;
    countEl.textContent = `${enabledCount}/${all.length} brush FX`;
  }

  listEl.replaceChildren();
  if (!filtered.length) {
    if (emptyEl) emptyEl.hidden = false;
    return all;
  }
  if (emptyEl) emptyEl.hidden = true;

  if (!state.selectedIds.brush || !all.some(a => a.id === state.selectedIds.brush)) {
    state.selectedIds.brush = filtered[0].id;
  }

  for (const def of filtered) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "anim-editor-row brush-editor-row";
    row.setAttribute("role", "option");
    row.dataset.animationId = def.id;
    const isSel = state.selectedIds.brush === def.id;
    if (isSel) row.classList.add("is-selected");
    row.setAttribute("aria-selected", isSel ? "true" : "false");

    const swatch = document.createElement("span");
    swatch.className = "brush-editor-row-swatch";
    swatch.style.background = `radial-gradient(circle at 35% 35%, ${def.secondaryColor || "#fde047"}, ${def.color || "#ff6b1a"})`;
    swatch.setAttribute("aria-hidden", "true");
    row.append(swatch);

    const body = document.createElement("span");
    body.className = "anim-editor-row-body";
    const nm = document.createElement("span");
    nm.className = "anim-editor-row-name";
    nm.textContent = def.name;
    const sub = document.createElement("span");
    sub.className = "anim-editor-row-sub";
    const kindLabel = def.assetType === "mp4" ? "VIDEO" : String(def.effect || "coded").toUpperCase();
    sub.textContent = `${kindLabel} · ${def.defaultBrushSizeIn}"${def.enabled === false ? " · Disabled" : ""}`;
    body.append(nm, sub);
    row.append(body);

    const statusDot = document.createElement("span");
    statusDot.className = def.enabled === false ? "brush-editor-status-dot is-off" : "brush-editor-status-dot";
    statusDot.title = def.enabled === false ? "Hidden from FX Brush toolbar" : "Active in FX Brush toolbar";
    row.append(statusDot);

    row.addEventListener("click", () => {
      state.selectedIds.brush = def.id;
      if (typeof onSelect === "function") onSelect(def.id);
    });
    listEl.append(row);
  }
  return all;
}

function renderPreview({ ctx, state, boardId, onMutate }) {
  stopPreview();
  const root = ctx.animEditorPreview;
  if (!root) return;
  root.replaceChildren();

  const eyebrow = document.createElement("p");
  eyebrow.className = "rd-eyebrow";
  eyebrow.textContent = "Live brush preview";
  root.append(eyebrow);

  const all = getAnimationsForBoard(boardId);
  const def = all.find(a => a.id === state.selectedIds.brush) || all[0] || null;
  if (!def) {
    const empty = document.createElement("div");
    empty.className = "anim-editor-preview-placeholder";
    empty.textContent = "Select a brush animation to preview.";
    root.append(empty);
    return;
  }

  const swatchWrap = document.createElement("div");
  swatchWrap.className = "anim-editor-preview-swatch brush-editor-preview-swatch";
  const canvas = document.createElement("canvas");
  canvas.id = "brush-editor-preview-canvas";
  canvas.className = "anim-editor-preview-media anim-editor-preview-canvas";
  canvas.width = 360;
  canvas.height = 200;
  swatchWrap.append(canvas);
  root.append(swatchWrap);

  const meta = document.createElement("dl");
  meta.className = "anim-editor-preview-meta";
  const addMeta = (k, v) => {
    const dt = document.createElement("dt");
    dt.textContent = k;
    const dd = document.createElement("dd");
    dd.textContent = v;
    meta.append(dt, dd);
  };
  addMeta("Mode", "Freeform Brush (No room bounds)");
  addMeta("Source", def.assetType === "mp4" ? `Video (${def.assetRef || "none"})` : `Coded (${EFFECT_LABELS[def.effect] || def.effect})`);
  addMeta("Default size", `${def.defaultBrushSizeIn}" brush`);
  addMeta("Edge / Blend", `${def.softEdge !== false ? "Soft feather" : "Sharp"} · ${def.blendMode}`);
  root.append(meta);

  const footer = document.createElement("div");
  footer.className = "anim-editor-preview-footer";

  const isBuiltin = DEFAULT_BRUSH_ANIMATIONS.some(b => b.id === def.id);
  const actionBtn = document.createElement("button");
  actionBtn.type = "button";
  actionBtn.id = isBuiltin ? "brush-editor-reset-btn" : "brush-editor-delete-btn";
  actionBtn.className = isBuiltin ? "rd-btn rd-btn-ghost" : "rd-btn rd-btn-danger anim-editor-delete";
  actionBtn.textContent = isBuiltin ? "Reset preset defaults" : "Delete brush animation";
  actionBtn.addEventListener("click", async () => {
    const list = getAnimationsForBoard(boardId);
    let next;
    if (isBuiltin) {
      const orig = DEFAULT_BRUSH_ANIMATIONS.find(b => b.id === def.id);
      next = list.map(a => a.id === def.id ? { ...orig } : a);
    } else {
      next = list.filter(a => a.id !== def.id);
      state.selectedIds.brush = next[0]?.id || null;
    }
    await persistBrushAnimations(boardId, next, { immediate: true });
    if (typeof onMutate === "function") onMutate();
  });
  footer.append(actionBtn);
  root.append(footer);

  // Live 60 FPS brush-stroke preview loop using the exact tabletop FX Brush renderer!
  const tick = (now) => {
    if (!canvas.isConnected) {
      stopPreview();
      return;
    }
    const latest = getAnimationsForBoard(boardId).find(a => a.id === state.selectedIds.brush) || def;
    window.TT_BEAMER_PLATFORM_OVERLAY?.renderBrushEffectPreview?.(canvas, latest, now);
    previewRafId = requestAnimationFrame(tick);
  };
  previewRafId = requestAnimationFrame(tick);
}

function renderPane({ ctx, state, boardId, onMutate }) {
  const root = ctx.animEditorPane;
  if (!root) return;
  root.replaceChildren();

  const all = getAnimationsForBoard(boardId);
  const def = all.find(a => a.id === state.selectedIds.brush) || all[0] || null;
  if (!def) {
    const empty = document.createElement("p");
    empty.className = "rd-caption";
    empty.textContent = "Select a brush animation on the left or click + to create one.";
    root.append(empty);
    return;
  }

  const updateCurrent = (patch, { immediate = false, rebuildPane = false } = {}) => {
    const list = getAnimationsForBoard(boardId);
    const next = list.map(a => {
      if (a.id !== def.id) return a;
      return normalizeBrushAnimation({ ...a, ...patch }, a);
    });
    void persistBrushAnimations(boardId, next, { immediate });
    if (rebuildPane) {
      if (typeof onMutate === "function") onMutate();
    } else {
      // Update list metadata without tearing down focused inputs/sliders
      renderList({ ctx, state, boardId, onSelect: onMutate });
    }
  };

  // Card 1: Identity & Visibility
  const idCard = document.createElement("section");
  idCard.className = "anim-editor-card";
  const idTitle = document.createElement("h3");
  idTitle.className = "anim-editor-card-title";
  idTitle.textContent = "Brush Animation";
  const idHint = document.createElement("p");
  idHint.className = "rd-caption";
  idHint.textContent = "Freeform tabletop brush effect — painted directly on the map with adjustable brush size (independent of board-game rooms).";

  const nameIn = document.createElement("input");
  nameIn.id = "brush-editor-name-input";
  nameIn.type = "text";
  nameIn.value = def.name;
  nameIn.maxLength = 64;
  nameIn.addEventListener("input", () => updateCurrent({ name: nameIn.value || def.name }));

  const enabledWrap = document.createElement("label");
  enabledWrap.className = "inline-checkbox brush-editor-checkbox";
  const enabledChk = document.createElement("input");
  enabledChk.id = "brush-editor-enabled-toggle";
  enabledChk.type = "checkbox";
  enabledChk.checked = def.enabled !== false;
  enabledChk.addEventListener("change", () => updateCurrent({ enabled: enabledChk.checked }, { immediate: true }));
  enabledWrap.append(enabledChk, document.createTextNode("Show in Dashboard FX Brush toolbar"));

  idCard.append(idTitle, idHint, makeFieldRow("Name", nameIn), enabledWrap);
  root.append(idCard);

  // Card 2: Visual Source (Coded procedural OR MP4/WebM video brush!)
  const srcCard = document.createElement("section");
  srcCard.className = "anim-editor-card";
  const srcTitle = document.createElement("h3");
  srcTitle.className = "anim-editor-card-title";
  srcTitle.textContent = "Effect & Visual Source";

  const srcTypeSel = document.createElement("select");
  srcTypeSel.id = "brush-editor-source-type";
  srcTypeSel.add(new Option("Coded Procedural Effect", "coded", def.assetType !== "mp4", def.assetType !== "mp4"));
  srcTypeSel.add(new Option("Video Loop (MP4 / WebM)", "mp4", def.assetType === "mp4", def.assetType === "mp4"));
  srcTypeSel.addEventListener("change", () => {
    const nextType = srcTypeSel.value === "mp4" ? "mp4" : "coded";
    updateCurrent({
      assetType: nextType,
      assetRef: nextType === "coded" ? def.effect : (def.assetType === "mp4" ? def.assetRef : ""),
    }, { immediate: true, rebuildPane: true });
  });
  srcCard.append(srcTitle, makeFieldRow("Source type", srcTypeSel));

  if (def.assetType === "mp4") {
    const refInput = document.createElement("input");
    refInput.id = "brush-editor-video-ref";
    refInput.type = "text";
    refInput.value = def.assetRef || "";
    refInput.placeholder = "/resources/... or /config/battlemaps/video.mp4";
    refInput.addEventListener("change", () => updateCurrent({ assetRef: refInput.value.trim() }, { immediate: true }));
    srcCard.append(makeFieldRow("Video path / URL", refInput, "Loops seamlessly inside every painted brush stroke."));

    const pickerSel = document.createElement("select");
    pickerSel.add(new Option("Pick from server videos…", ""));
    pickerSel.addEventListener("change", () => {
      if (!pickerSel.value) return;
      refInput.value = pickerSel.value;
      updateCurrent({ assetRef: pickerSel.value }, { immediate: true });
    });
    srcCard.append(makeFieldRow("Available video assets", pickerSel));
    void fetchVideoAssets().then(items => {
      if (!pickerSel.isConnected) return;
      for (const it of items) {
        pickerSel.add(new Option(it.label, it.ref, it.ref === def.assetRef, it.ref === def.assetRef));
      }
    });
  } else {
    const fxSel = document.createElement("select");
    fxSel.id = "brush-editor-effect-select";
    for (const kind of BRUSH_EFFECT_KINDS) {
      fxSel.add(new Option(EFFECT_LABELS[kind] || kind, kind, def.effect === kind, def.effect === kind));
    }
    fxSel.addEventListener("change", () => {
      const nextFx = fxSel.value;
      updateCurrent({ effect: nextFx, assetRef: nextFx }, { immediate: true, rebuildPane: false });
    });
    srcCard.append(makeFieldRow("Effect preset", fxSel));

    const colorGrid = document.createElement("div");
    colorGrid.className = "brush-editor-color-grid";
    const c1 = document.createElement("input");
    c1.id = "brush-editor-color-primary";
    c1.type = "color";
    c1.value = def.color || "#ff6b1a";
    c1.addEventListener("input", () => updateCurrent({ color: c1.value }));

    const c2 = document.createElement("input");
    c2.id = "brush-editor-color-secondary";
    c2.type = "color";
    c2.value = def.secondaryColor || "#fde047";
    c2.addEventListener("input", () => updateCurrent({ secondaryColor: c2.value }));

    colorGrid.append(makeFieldRow("Primary color", c1), makeFieldRow("Highlight / glow", c2));
    srcCard.append(colorGrid);
  }
  root.append(srcCard);

  // Card 3: Brush Size, Playback & Compositing Defaults
  const defCard = document.createElement("section");
  defCard.className = "anim-editor-card";
  const defTitle = document.createElement("h3");
  defTitle.className = "anim-editor-card-title";
  defTitle.textContent = "Brush & Playback Defaults";
  defCard.append(defTitle);

  defCard.append(
    makeSliderRow("Default brush size", {
      min: 0.5,
      max: 12,
      step: 0.5,
      value: def.defaultBrushSizeIn ?? 3,
      format: v => `${Number(v).toFixed(1).replace(/\.0$/, "")}"`,
      onInput: v => updateCurrent({ defaultBrushSizeIn: v }),
    }),
    makeSliderRow("Opacity", {
      min: 0.1,
      max: 1,
      step: 0.05,
      value: def.opacity ?? 0.9,
      format: v => `${Math.round(v * 100)}%`,
      onInput: v => updateCurrent({ opacity: v }),
    }),
    makeSliderRow("Intensity", {
      min: 0.2,
      max: 1.8,
      step: 0.05,
      value: def.intensity ?? 1,
      format: v => `${Math.round(v * 100)}%`,
      onInput: v => updateCurrent({ intensity: v }),
    }),
    makeSliderRow("Animation speed", {
      min: 0.2,
      max: 2.5,
      step: 0.05,
      value: def.speed ?? 1,
      format: v => `${Number(v).toFixed(2)}×`,
      onInput: v => updateCurrent({ speed: v }),
    }),
  );

  const blendSel = document.createElement("select");
  blendSel.id = "brush-editor-blend-select";
  for (const mode of BRUSH_BLEND_MODES) {
    blendSel.add(new Option(BLEND_LABELS[mode] || mode, mode, def.blendMode === mode, def.blendMode === mode));
  }
  blendSel.addEventListener("change", () => updateCurrent({ blendMode: blendSel.value }, { immediate: true }));
  defCard.append(makeFieldRow("Blend mode", blendSel));

  const softWrap = document.createElement("label");
  softWrap.className = "inline-checkbox brush-editor-checkbox";
  const softChk = document.createElement("input");
  softChk.id = "brush-editor-soft-edge";
  softChk.type = "checkbox";
  softChk.checked = def.softEdge !== false;
  softChk.addEventListener("change", () => updateCurrent({ softEdge: softChk.checked }, { immediate: true }));
  softWrap.append(softChk, document.createTextNode("Soft feathered brush edges"));
  defCard.append(softWrap);

  root.append(defCard);
}

function renderAll({ ctx, state, boardId }) {
  const rerender = () => {
    renderList({ ctx, state, boardId, onSelect: rerender });
    renderPane({ ctx, state, boardId, onMutate: rerender });
    renderPreview({ ctx, state, boardId, onMutate: rerender });
  };
  rerender();
  void ensureBoardLoaded(boardId, () => {
    if (state.open && state.scope === "brush") rerender();
  });
}

async function createAnimation({ ctx, state, boardId }) {
  if (!boardId) return;
  const list = getAnimationsForBoard(boardId);
  const newAnim = normalizeBrushAnimation({
    id: `brush-custom-${Date.now().toString(36)}`,
    name: `Custom FX ${list.filter(a => !a.builtin).length + 1}`,
    effect: "fire",
    assetType: "coded",
    assetRef: "fire",
    color: "#38bdf8",
    secondaryColor: "#f8fafc",
    defaultBrushSizeIn: 3,
    opacity: 0.9,
    intensity: 1.0,
    speed: 1.0,
    softEdge: true,
    blendMode: "screen",
    enabled: true,
    builtin: false,
  });
  const next = [...list, newAnim];
  state.selectedIds.brush = newAnim.id;
  await persistBrushAnimations(boardId, next, { immediate: true });
  renderAll({ ctx, state, boardId });
}

const api = {
  getAnimationsForBoard,
  renderAll,
  renderList,
  renderPane,
  renderPreview,
  createAnimation,
  stopPreview,
};

if (typeof window !== "undefined") {
  window.TT_BEAMER_BRUSH_ANIMATION_EDITOR = api;
}

export default api;
