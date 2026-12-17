// Multi-module AI Settings Hub controller for #ai-settings-page.
// Organizes all AI features cleanly under Settings → AI:
//   1. Nemesis AI Player (existing Xeno AI setup hosted inside #ai-module-panel-xeno)
//   2. Battlemap Video Animator (Local Image-to-Video with Seamless Looping — opt-in, on-demand weights)
//   3. Battlemap Map Editor (Local Style-Preserving Mask Inpainting — opt-in, on-demand weights)
//
// Queries GET /api/platform/ai/hardware to detect ANY GPU + VRAM on the server PC (NVIDIA CUDA,
// AMD ROCm/DirectML, Intel Arc, Apple Silicon Metal) and greys out any module or model whose
// hardware/VRAM requirements are not met, with a clear explanation tooltip & notice.

const PREFS_KEY = "tt-beamer.ai-studio.prefs.v1";

const FALLBACK_I2V_MODELS = Object.freeze([
  Object.freeze({
    id: "wan22-ti2v-5b",
    name: "Wan 2.2 TI2V-5B (Recommended · Balanced)",
    minVramGb: 12,
    vramLabel: "12–16 GB VRAM",
    diskLabel: "~10 GB",
    license: "Apache 2.0",
    loopSupport: "Native First-Last-Frame (FLF2V) seamless loops",
    summary: "Fast local open-weight model ideal for consumer GPUs (RTX 3060 12GB / 4070 / 4080 / RX 7800 XT). Keeps static battlemap geometry rock-solid while animating water, torches, foliage & mist.",
  }),
  Object.freeze({
    id: "wan21-flf2v-14b-fp8",
    name: "Wan 2.1 / 2.2 FLF2V 14B (FP8 / GGUF · Max Quality)",
    minVramGb: 22,
    vramLabel: "24 GB VRAM",
    diskLabel: "~16 GB",
    license: "Apache 2.0",
    loopSupport: "Dedicated First-Last-Frame (FLF2V) architecture",
    summary: "Highest visual fidelity and physically continuous seamless loops (Frame 0 → Frame 0) for 24 GB+ GPUs (RTX 3090 / 4090 / 5090 / RX 7900 XTX).",
  }),
  Object.freeze({
    id: "ltx-video-distilled",
    name: "LTX-Video / LTX-2 Distilled (Fast Draft)",
    minVramGb: 10,
    vramLabel: "10–16 GB VRAM",
    diskLabel: "~12 GB",
    license: "Open Weights",
    loopSupport: "8-step distilled generation + FFmpeg seamless loop crossfade",
    summary: "Very fast generation speed (~30–60s) when paired with the built-in FFmpeg seamless crossfade script (scripts/loop_video.sh).",
  }),
]);

const FALLBACK_INPAINT_MODELS = Object.freeze([
  Object.freeze({
    id: "flux1-fill-dev-fp8",
    name: "FLUX.1 Fill [dev] (FP8 · Recommended for Battlemaps)",
    minVramGb: 12,
    vramLabel: "12–16 GB VRAM (8 GB w/ CPU offload)",
    diskLabel: "~12 GB",
    license: "FLUX.1 [dev] Non-Commercial",
    summary: "State-of-the-art mask-based inpainting. Unmasked map pixels stay 100% locked while new objects (campfires, craters, ruins, traps) match the exact art style, lighting, and perspective.",
  }),
  Object.freeze({
    id: "qwen-image-edit-fp8",
    name: "Qwen-Image-Edit (FP8 / GGUF · Apache 2.0)",
    minVramGb: 12,
    vramLabel: "12–16 GB VRAM",
    diskLabel: "~14 GB",
    license: "Apache 2.0",
    summary: "Open-source instruction & mask-assisted editor with strong style consistency and permissive Apache 2.0 license.",
  }),
]);

const LOOP_STRATEGIES = Object.freeze([
  { id: "flf2v-native", label: "Native Seamless Loop (First-Last-Frame AI)" },
  { id: "ffmpeg-crossfade", label: "FFmpeg 50/50 Crossfade (scripts/loop_video.sh)" },
]);

function loadPrefs() {
  const defaults = {
    i2vEnabled: false,
    i2vModel: "wan22-ti2v-5b",
    i2vLoopStrategy: "flf2v-native",
    inpaintEnabled: false,
    inpaintModel: "flux1-fill-dev-fp8",
  };
  try {
    const raw = window.localStorage.getItem(PREFS_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    return { ...defaults, ...(parsed && typeof parsed === "object" ? parsed : {}) };
  } catch {
    return defaults;
  }
}

function savePrefs(prefs) {
  try {
    window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {}
}

let activeModule = "xeno"; // "xeno" | "i2v" | "inpaint"
const prefs = loadPrefs();
let hwState = {
  loading: false,
  loaded: false,
  report: null,
  error: "",
};

async function refreshAiHardware({ forceRefresh = false } = {}) {
  if (hwState.loading) return hwState.report;
  hwState.loading = true;
  hwState.error = "";
  renderActiveStudioPanels();
  try {
    const qs = forceRefresh ? "?refresh=1" : "";
    const res = await fetch(`/api/platform/ai/hardware${qs}`, { cache: "no-store" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.hardware) {
      throw new Error(data?.error || `Hardware probe failed (${res.status})`);
    }
    hwState.report = data.hardware;
    hwState.loaded = true;

    // Auto-select a compatible model if the currently saved preference exceeds detected VRAM
    const i2vMod = data.hardware.modules?.i2v;
    if (i2vMod?.compatible) {
      const curOk = i2vMod.models?.some(m => m.id === prefs.i2vModel && m.compatible);
      if (!curOk && i2vMod.recommendedModelId) {
        prefs.i2vModel = i2vMod.recommendedModelId;
        savePrefs(prefs);
      }
    }
    const inpMod = data.hardware.modules?.inpaint;
    if (inpMod?.compatible) {
      const curOk = inpMod.models?.some(m => m.id === prefs.inpaintModel && m.compatible);
      if (!curOk && inpMod.recommendedModelId) {
        prefs.inpaintModel = inpMod.recommendedModelId;
        savePrefs(prefs);
      }
    }
    return hwState.report;
  } catch (err) {
    hwState.error = err?.message || "Could not probe GPU hardware.";
    return null;
  } finally {
    hwState.loading = false;
    renderActiveStudioPanels();
  }
}

function renderActiveStudioPanels() {
  renderI2vPanel();
  renderInpaintPanel();
}

function setActiveAiModule(modId) {
  const valid = modId === "i2v" || modId === "inpaint" ? modId : "xeno";
  activeModule = valid;
  const tabBar = document.getElementById("ai-module-tabs");
  if (tabBar) {
    for (const btn of tabBar.querySelectorAll("button[data-ai-module]")) {
      const isOn = btn.dataset.aiModule === valid;
      btn.classList.toggle("active", isOn);
      btn.classList.toggle("is-active", isOn);
      btn.setAttribute("aria-selected", isOn ? "true" : "false");
    }
  }
  const panels = [
    ["xeno", document.getElementById("ai-module-panel-xeno")],
    ["i2v", document.getElementById("ai-module-panel-i2v")],
    ["inpaint", document.getElementById("ai-module-panel-inpaint")],
  ];
  for (const [id, el] of panels) {
    if (!el) continue;
    el.hidden = id !== valid;
  }
  if (valid === "i2v" || valid === "inpaint") {
    if (!hwState.loaded && !hwState.loading) {
      void refreshAiHardware({ forceRefresh: false });
    }
    renderActiveStudioPanels();
  }
}

function buildHardwareBanner(modKey) {
  const banner = document.createElement("div");
  banner.id = `ai-hw-banner-${modKey}`;
  banner.className = "ai-hw-banner";

  const infoCol = document.createElement("div");
  infoCol.className = "ai-hw-info";

  const rep = hwState.report;
  const mod = rep?.modules?.[modKey] || null;

  if (hwState.loading && !rep) {
    banner.classList.add("is-checking");
    infoCol.innerHTML = "<strong>Checking server GPU &amp; VRAM…</strong><span>Detecting compatible NVIDIA, AMD, Intel, or Apple Silicon hardware</span>";
  } else if (rep) {
    const isOk = Boolean(mod?.compatible);
    banner.classList.add(isOk ? "is-ready" : "is-insufficient");
    const backendTag = rep.backend && rep.backend !== "cpu" ? ` · ${String(rep.backend).toUpperCase()}` : "";
    const gpuLine = rep.gpuDetected
      ? `${rep.gpuName} · ${rep.vramTotalGb.toFixed(1)} GB VRAM${backendTag} · ${rep.systemRamGb.toFixed(0)} GB RAM`
      : `No dedicated GPU detected · ${rep.systemRamGb.toFixed(0)} GB RAM`;

    const title = document.createElement("strong");
    title.textContent = isOk
      ? `GPU Ready: ${gpuLine}`
      : `Hardware requirements not met (${gpuLine})`;
    const sub = document.createElement("span");
    sub.textContent = isOk
      ? `${mod.compatibleCount} of ${mod.models.length} local model${mod.models.length === 1 ? "" : "s"} supported on this server PC GPU.`
      : (mod?.reason || "Insufficient GPU VRAM for local AI inference on this server.");
    infoCol.append(title, sub);
  } else {
    banner.classList.add("is-insufficient");
    infoCol.innerHTML = `<strong>Hardware check unavailable</strong><span>${hwState.error || "Could not inspect server GPU."}</span>`;
  }

  const recheckBtn = document.createElement("button");
  recheckBtn.type = "button";
  recheckBtn.className = "rd-btn rd-btn-ghost ai-hw-recheck-btn";
  recheckBtn.textContent = hwState.loading ? "Checking…" : "Re-check GPU";
  recheckBtn.disabled = hwState.loading;
  recheckBtn.addEventListener("click", () => void refreshAiHardware({ forceRefresh: true }));

  banner.append(infoCol, recheckBtn);
  return banner;
}

function makeModelCard(model, selectedId, onSelect) {
  const hwKnown = Boolean(hwState.report);
  const compatible = hwKnown ? model.compatible !== false : true;
  const card = document.createElement("button");
  card.type = "button";
  card.dataset.aiModelId = model.id;
  card.disabled = !compatible;
  const isSel = compatible && selectedId === model.id;
  card.className = `ai-model-card${isSel ? " is-selected" : ""}${!compatible ? " is-hw-incompatible" : ""}`;
  if (!compatible && model.reason) {
    card.title = model.reason;
  }

  const head = document.createElement("div");
  head.className = "ai-model-head";
  const title = document.createElement("strong");
  title.textContent = model.name;
  const badges = document.createElement("div");
  badges.className = "ai-model-badges";
  const badgeItems = [model.vramLabel || model.vram, model.diskLabel || model.disk, model.license];
  for (const txt of badgeItems) {
    if (!txt) continue;
    const b = document.createElement("span");
    b.className = "ai-model-badge";
    b.textContent = txt;
    badges.append(b);
  }
  if (!compatible) {
    const warnBadge = document.createElement("span");
    warnBadge.className = "ai-model-badge is-warn";
    warnBadge.textContent = "Insufficient hardware";
    badges.append(warnBadge);
  } else if (model.viaCpuOffload) {
    const offBadge = document.createElement("span");
    offBadge.className = "ai-model-badge is-ok";
    offBadge.textContent = "CPU Offload";
    badges.append(offBadge);
  }
  head.append(title, badges);

  const desc = document.createElement("p");
  desc.className = "ai-model-desc";
  desc.textContent = model.summary;

  card.append(head, desc);
  if (model.loopSupport) {
    const loopLine = document.createElement("span");
    loopLine.className = "ai-model-meta";
    loopLine.textContent = `Loop mode: ${model.loopSupport}`;
    card.append(loopLine);
  }
  if (!compatible && model.reason) {
    const hwNote = document.createElement("span");
    hwNote.className = "ai-model-hw-note";
    hwNote.textContent = model.reason;
    card.append(hwNote);
  }
  card.addEventListener("click", () => {
    if (!compatible) return;
    onSelect(model.id);
  });
  return card;
}

function renderI2vPanel() {
  const host = document.getElementById("ai-module-panel-i2v");
  if (!host) return;
  host.replaceChildren();

  const modHw = hwState.report?.modules?.i2v || null;
  const models = modHw?.models?.length ? modHw.models : FALLBACK_I2V_MODELS;
  const hwBlocked = Boolean(hwState.report && modHw && !modHw.compatible);

  const intro = document.createElement("p");
  intro.className = "ai-page-intro";
  intro.innerHTML = "Animate static Battlemap images into <strong>seamlessly looping videos</strong> locally on your server PC GPU. <strong>No model weights are downloaded automatically</strong> — weights are only fetched when you explicitly enable this module.";

  const hwBanner = buildHardwareBanner("i2v");

  const grid = document.createElement("div");
  grid.className = "ai-studio-grid";

  // Left Card: Opt-in Switch & Loop Strategy
  const ctrlCard = document.createElement("section");
  ctrlCard.className = "ai-studio-card";
  const h3 = document.createElement("h2");
  h3.textContent = "Battlemap Video Animator (Local I2V)";

  const optInRow = document.createElement("label");
  optInRow.className = `ai-optin-row${hwBlocked ? " is-hw-incompatible" : ""}`;
  if (hwBlocked) optInRow.title = modHw.reason;

  const chk = document.createElement("input");
  chk.id = "ai-i2v-enable-toggle";
  chk.type = "checkbox";
  chk.disabled = hwBlocked;
  chk.checked = !hwBlocked && Boolean(prefs.i2vEnabled);
  chk.addEventListener("change", () => {
    if (hwBlocked) return;
    prefs.i2vEnabled = chk.checked;
    savePrefs(prefs);
    renderI2vPanel();
  });
  const optText = document.createElement("span");
  optText.innerHTML = hwBlocked
    ? `<strong>Enable local Battlemap Video Animator</strong><small class="ai-hw-warn-text">${modHw.reason}</small>`
    : "<strong>Enable local Battlemap Video Animator</strong><small>Off by default · zero automatic downloads</small>";
  optInRow.append(chk, optText);

  const stratField = document.createElement("label");
  stratField.className = `ai-studio-field${hwBlocked ? " is-hw-incompatible" : ""}`;
  const stratLbl = document.createElement("span");
  stratLbl.textContent = "Seamless loop method";
  const stratSel = document.createElement("select");
  stratSel.id = "ai-i2v-loop-strategy";
  stratSel.disabled = hwBlocked;
  for (const s of LOOP_STRATEGIES) {
    stratSel.add(new Option(s.label, s.id, s.id === prefs.i2vLoopStrategy, s.id === prefs.i2vLoopStrategy));
  }
  stratSel.addEventListener("change", () => {
    prefs.i2vLoopStrategy = stratSel.value;
    savePrefs(prefs);
  });
  stratField.append(stratLbl, stratSel);

  const selModel = models.find(m => m.id === prefs.i2vModel) || models[0];
  const statusBox = document.createElement("div");
  statusBox.className = `ai-weights-status${hwBlocked ? " is-warn" : ""}`;
  if (hwBlocked) {
    statusBox.innerHTML = `<strong>Unavailable on current GPU:</strong> ${modHw.reason}`;
  } else if (prefs.i2vEnabled) {
    statusBox.innerHTML = `<strong>On-demand weights (${selModel.diskLabel || selModel.disk}):</strong> Not yet downloaded. Local worker setup will download <em>${selModel.name}</em> only when you confirm installation.`;
  } else {
    statusBox.innerHTML = `<strong>Weights status:</strong> Disabled — 0 MB downloaded. Enable above to configure on-demand installation.`;
  }

  ctrlCard.append(h3, optInRow, stratField, statusBox);

  // Right Card: Recommended Open-Weight Models
  const modelsCard = document.createElement("section");
  modelsCard.className = "ai-studio-card";
  const mh3 = document.createElement("h2");
  mh3.textContent = "Recommended Local I2V Models";
  const modelList = document.createElement("div");
  modelList.className = "ai-model-list";
  for (const m of models) {
    modelList.append(makeModelCard(m, prefs.i2vModel, (id) => {
      prefs.i2vModel = id;
      savePrefs(prefs);
      renderI2vPanel();
    }));
  }
  modelsCard.append(mh3, modelList);

  grid.append(ctrlCard, modelsCard);
  host.append(intro, hwBanner, grid);
}

function renderInpaintPanel() {
  const host = document.getElementById("ai-module-panel-inpaint");
  if (!host) return;
  host.replaceChildren();

  const modHw = hwState.report?.modules?.inpaint || null;
  const models = modHw?.models?.length ? modHw.models : FALLBACK_INPAINT_MODELS;
  const hwBlocked = Boolean(hwState.report && modHw && !modHw.compatible);

  const intro = document.createElement("p");
  intro.className = "ai-page-intro";
  intro.innerHTML = "Mark any area directly on a Battlemap and describe what to add (e.g. <em>&ldquo;burning tavern cart&rdquo;</em>, <em>&ldquo;collapsed bridge&rdquo;</em>, <em>&ldquo;magic summoning circle&rdquo;</em>). A local inpainting model inserts the detail seamlessly in your map&rsquo;s exact art style while keeping unmasked pixels 100% untouched.";

  const hwBanner = buildHardwareBanner("inpaint");

  const grid = document.createElement("div");
  grid.className = "ai-studio-grid";

  const ctrlCard = document.createElement("section");
  ctrlCard.className = "ai-studio-card";
  const h3 = document.createElement("h2");
  h3.textContent = "Battlemap Map Editor (Local Inpainting)";

  const optInRow = document.createElement("label");
  optInRow.className = `ai-optin-row${hwBlocked ? " is-hw-incompatible" : ""}`;
  if (hwBlocked) optInRow.title = modHw.reason;

  const chk = document.createElement("input");
  chk.id = "ai-inpaint-enable-toggle";
  chk.type = "checkbox";
  chk.disabled = hwBlocked;
  chk.checked = !hwBlocked && Boolean(prefs.inpaintEnabled);
  chk.addEventListener("change", () => {
    if (hwBlocked) return;
    prefs.inpaintEnabled = chk.checked;
    savePrefs(prefs);
    renderInpaintPanel();
  });
  const optText = document.createElement("span");
  optText.innerHTML = hwBlocked
    ? `<strong>Enable local Battlemap AI Inpainting</strong><small class="ai-hw-warn-text">${modHw.reason}</small>`
    : "<strong>Enable local Battlemap AI Inpainting</strong><small>Off by default · weights only downloaded when activated</small>";
  optInRow.append(chk, optText);

  const selModel = models.find(m => m.id === prefs.inpaintModel) || models[0];
  const statusBox = document.createElement("div");
  statusBox.className = `ai-weights-status${hwBlocked ? " is-warn" : ""}`;
  if (hwBlocked) {
    statusBox.innerHTML = `<strong>Unavailable on current GPU:</strong> ${modHw.reason}`;
  } else if (prefs.inpaintEnabled) {
    statusBox.innerHTML = `<strong>On-demand weights (${selModel.diskLabel || selModel.disk}):</strong> Not yet downloaded. Local worker setup will download <em>${selModel.name}</em> only when you confirm installation.`;
  } else {
    statusBox.innerHTML = `<strong>Weights status:</strong> Disabled — 0 MB downloaded. Enable above to configure on-demand installation.`;
  }

  const archNote = document.createElement("p");
  archNote.className = "ai-model-meta";
  archNote.textContent = "Runs 100% locally on the server PC GPU; the Raspberry Pi projector output only receives the rendered stream.";

  ctrlCard.append(h3, optInRow, statusBox, archNote);

  const modelsCard = document.createElement("section");
  modelsCard.className = "ai-studio-card";
  const mh3 = document.createElement("h2");
  mh3.textContent = "Recommended Local Inpainting Models";
  const modelList = document.createElement("div");
  modelList.className = "ai-model-list";
  for (const m of models) {
    modelList.append(makeModelCard(m, prefs.inpaintModel, (id) => {
      prefs.inpaintModel = id;
      savePrefs(prefs);
      renderInpaintPanel();
    }));
  }
  modelsCard.append(mh3, modelList);

  grid.append(ctrlCard, modelsCard);
  host.append(intro, hwBanner, grid);
}

function bootAiStudioSettings() {
  if (typeof document === "undefined") return;
  const tabBar = document.getElementById("ai-module-tabs");
  if (!tabBar || tabBar.dataset.boundAiStudio) return;
  tabBar.dataset.boundAiStudio = "1";

  for (const btn of tabBar.querySelectorAll("button[data-ai-module]")) {
    btn.addEventListener("click", () => {
      setActiveAiModule(btn.dataset.aiModule);
    });
  }

  const mo = new MutationObserver(() => {
    if (document.body?.getAttribute("data-ai-settings-open") === "true") {
      const boardVal = document.getElementById("board-select")?.value || "";
      if (boardVal === "wargame" && activeModule === "xeno") {
        setActiveAiModule("i2v");
      } else {
        setActiveAiModule(activeModule);
      }
      if (!hwState.loaded && !hwState.loading) {
        void refreshAiHardware({ forceRefresh: false });
      }
    }
  });
  if (document.body) {
    mo.observe(document.body, { attributes: true, attributeFilter: ["data-ai-settings-open"] });
  }
  renderActiveStudioPanels();
  void refreshAiHardware({ forceRefresh: false });
}

if (typeof window !== "undefined") {
  window.TT_BEAMER_AI_STUDIO_SETTINGS = {
    setActiveAiModule,
    refreshAiHardware,
    getHardwareReport: () => hwState.report,
    getPrefs: () => ({ ...prefs }),
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", bootAiStudioSettings);
  else bootAiStudioSettings();
}

export { setActiveAiModule, refreshAiHardware };
