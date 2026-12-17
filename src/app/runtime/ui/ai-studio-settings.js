// Multi-module AI Settings Hub controller for #ai-settings-page.
// Organizes all AI features cleanly under Settings → AI:
//   1. Nemesis AI Player (existing Xeno AI setup hosted inside #ai-module-panel-xeno)
//   2. Battlemap Video Animator (Local Image-to-Video with Seamless Looping — opt-in, on-demand weights)
//   3. Battlemap Map Editor (Local Style-Preserving Mask Inpainting — opt-in, on-demand weights)
//
// Queries GET /api/platform/ai/hardware to detect ANY GPU + VRAM on the server PC (NVIDIA CUDA,
// AMD ROCm/DirectML, Intel Arc, Apple Silicon Metal) and greys out any module or model whose
// hardware/VRAM requirements are not met, with a clear explanation tooltip & notice.
//
// Guided Setup & Download Popup (#ai-local-model-install-dialog):
//   Mirrors the Nemesis AI & Voice setup popups with a 3-step wizard stepper + live progress bar
//   backed by /api/platform/ai/models/{status,install,cancel}. Zero bytes downloaded until confirmed!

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
let hwState = { loading: false, loaded: false, report: null, error: "" };
let modelsState = { loaded: false, status: null };
let installPollTimer = null;
let activeDialogModelId = null;

function findModelInfo(modelId) {
  const i2vList = hwState.report?.modules?.i2v?.models || FALLBACK_I2V_MODELS;
  const inpList = hwState.report?.modules?.inpaint?.models || FALLBACK_INPAINT_MODELS;
  const m1 = i2vList.find(m => m.id === modelId);
  if (m1) return { model: m1, moduleKey: "i2v" };
  const m2 = inpList.find(m => m.id === modelId);
  if (m2) return { model: m2, moduleKey: "inpaint" };
  return null;
}

async function refreshModelInstallStatus() {
  try {
    const res = await fetch("/api/platform/ai/models/status", { cache: "no-store" });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data?.status) {
      modelsState.status = data.status;
      modelsState.loaded = true;
      updateInstallDialogProgress(data.status);
      renderActiveStudioPanels();
      if (data.status.installing) startInstallPoll();
      else stopInstallPoll();
      return data.status;
    }
  } catch {}
  return modelsState.status;
}

async function refreshAiHardware({ forceRefresh = false } = {}) {
  if (hwState.loading) return hwState.report;
  hwState.loading = true;
  hwState.error = "";
  renderActiveStudioPanels();
  try {
    const qs = forceRefresh ? "?refresh=1" : "";
    const [hwRes, stRes] = await Promise.all([
      fetch(`/api/platform/ai/hardware${qs}`, { cache: "no-store" }).then(r => r.json().catch(() => ({}))),
      fetch("/api/platform/ai/models/status", { cache: "no-store" }).then(r => r.json().catch(() => ({}))).catch(() => null),
    ]);
    if (!hwRes?.hardware) {
      throw new Error(hwRes?.error || "Hardware probe failed");
    }
    hwState.report = hwRes.hardware;
    hwState.loaded = true;
    if (stRes?.status) {
      modelsState.status = stRes.status;
      modelsState.loaded = true;
      if (stRes.status.installing) startInstallPoll();
    }

    const i2vMod = hwRes.hardware.modules?.i2v;
    if (i2vMod?.compatible) {
      const curOk = i2vMod.models?.some(m => m.id === prefs.i2vModel && m.compatible);
      if (!curOk && i2vMod.recommendedModelId) {
        prefs.i2vModel = i2vMod.recommendedModelId;
        savePrefs(prefs);
      }
    }
    const inpMod = hwRes.hardware.modules?.inpaint;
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

function setInstallDialogStep(stepNum) {
  const stepsEl = document.getElementById("ai-local-install-steps");
  if (!stepsEl) return;
  for (const li of stepsEl.querySelectorAll("li[data-install-step]")) {
    const n = Number(li.dataset.installStep) || 1;
    li.classList.toggle("is-current", n === stepNum);
    li.classList.toggle("is-done", n < stepNum);
  }
}

function stopInstallPoll() {
  if (installPollTimer) {
    clearInterval(installPollTimer);
    installPollTimer = null;
  }
}

function startInstallPoll() {
  if (installPollTimer) return;
  installPollTimer = setInterval(() => {
    void refreshModelInstallStatus();
  }, 900);
}

function updateInstallDialogProgress(st) {
  const dlg = document.getElementById("ai-local-model-install-dialog");
  if (!dlg || !dlg.open || !st || !activeDialogModelId) return;
  const isThisTarget = st.targetModelId === activeDialogModelId;
  const progressBox = document.getElementById("ai-local-install-progress-box");
  const stageEl = document.getElementById("ai-local-install-stage");
  const pctEl = document.getElementById("ai-local-install-pct");
  const fillEl = document.getElementById("ai-local-install-fill");
  const errEl = document.getElementById("ai-local-install-error");
  const confirmBtn = document.getElementById("ai-local-install-confirm");
  const cancelBtn = document.getElementById("ai-local-install-cancel");
  const abortBtn = document.getElementById("ai-local-install-abort");

  if (!isThisTarget) return;

  const pct = Math.max(0, Math.min(100, Number(st.progress) || 0));
  if (st.installing || pct > 0) {
    if (progressBox) progressBox.hidden = false;
    if (stageEl) stageEl.textContent = st.stage || "Installing local AI model…";
    if (pctEl) pctEl.textContent = `${pct}%`;
    if (fillEl) fillEl.style.width = `${pct}%`;
    setInstallDialogStep(Number(st.step) || (pct >= 48 ? 3 : (pct >= 20 ? 2 : 1)));
  }

  const installedNow = Boolean(st.models?.[activeDialogModelId]?.installed);
  if (st.installing) {
    if (confirmBtn) { confirmBtn.disabled = true; confirmBtn.textContent = "Downloading…"; }
    if (cancelBtn) cancelBtn.textContent = "Close (Keep Downloading)";
    if (abortBtn) abortBtn.hidden = false;
    if (errEl) errEl.hidden = true;
  } else if (installedNow) {
    setInstallDialogStep(4); // all 3 steps marked done!
    if (confirmBtn) { confirmBtn.hidden = true; }
    if (abortBtn) abortBtn.hidden = true;
    if (cancelBtn) cancelBtn.textContent = "Done";
    if (errEl) errEl.hidden = true;
  } else if (st.error) {
    if (errEl) { errEl.hidden = false; errEl.textContent = st.error; }
    if (confirmBtn) { confirmBtn.hidden = false; confirmBtn.disabled = false; confirmBtn.textContent = "Retry Download"; }
    if (abortBtn) abortBtn.hidden = true;
    if (cancelBtn) cancelBtn.textContent = "Cancel";
  }
}

function openLocalModelInstallDialog(modelId) {
  const dlg = document.getElementById("ai-local-model-install-dialog");
  const found = findModelInfo(modelId);
  if (!dlg || !found) return;

  const { model, moduleKey } = found;
  activeDialogModelId = model.id;
  const rep = hwState.report;
  const st = modelsState.status;
  const modelInstallMeta = st?.models?.[model.id] || null;
  const compatible = rep ? model.compatible !== false : true;
  const isGated = Boolean(modelInstallMeta?.gated || model.id === "flux1-fill-dev-fp8");
  const installingThis = Boolean(st?.installing && st.targetModelId === model.id);

  const titleEl = document.getElementById("ai-local-install-title");
  const descEl = document.getElementById("ai-local-install-desc");
  const sumEl = document.getElementById("ai-local-install-summary");
  const specsEl = document.getElementById("ai-local-install-specs");
  const tokWrap = document.getElementById("ai-local-install-token-wrap");
  const tokInput = document.getElementById("ai-local-install-token");
  const progressBox = document.getElementById("ai-local-install-progress-box");
  const fillEl = document.getElementById("ai-local-install-fill");
  const pctEl = document.getElementById("ai-local-install-pct");
  const errEl = document.getElementById("ai-local-install-error");
  const confirmBtn = document.getElementById("ai-local-install-confirm");
  const cancelBtn = document.getElementById("ai-local-install-cancel");
  const abortBtn = document.getElementById("ai-local-install-abort");

  if (titleEl) {
    titleEl.textContent = !compatible
      ? `${model.name} — Hardware Insufficient`
      : `Setup ${model.name}`;
  }
  if (descEl) descEl.textContent = model.summary;
  if (sumEl) {
    sumEl.textContent = !compatible
      ? (model.reason || "Hardware requirements not met for this local AI model.")
      : `TT-Beamer will create an isolated local Python environment under config/ai-models/venv, install PyTorch (${String(rep?.backend || "cuda").toUpperCase()}) + Diffusers, and download the weights (${model.diskLabel || "~12 GB"}) on demand. Runs 100% locally on your server PC.`;
  }
  if (specsEl) {
    specsEl.replaceChildren();
    const chips = [
      moduleKey === "i2v" ? "Battlemap Video Animator" : "Battlemap Map Editor",
      `Download: ${model.diskLabel || model.disk || "~12 GB"}`,
      model.vramLabel || model.vram,
      model.license,
      rep?.gpuDetected ? `${rep.gpuName} · ${rep.vramTotalGb.toFixed(1)} GB VRAM` : "No compatible GPU",
    ].filter(Boolean);
    for (const c of chips) {
      const sp = document.createElement("span");
      sp.className = "xeno-voice-install-chip";
      sp.textContent = c;
      specsEl.append(sp);
    }
  }
  if (tokWrap) tokWrap.hidden = !isGated || !compatible;
  if (tokInput) tokInput.value = "";
  if (errEl) { errEl.hidden = true; errEl.textContent = ""; }
  if (progressBox) progressBox.hidden = !installingThis;
  if (fillEl && !installingThis) fillEl.style.width = "0%";
  if (pctEl && !installingThis) pctEl.textContent = "0%";
  setInstallDialogStep(1);

  if (confirmBtn) {
    confirmBtn.hidden = !compatible;
    confirmBtn.disabled = installingThis;
    confirmBtn.textContent = installingThis ? "Downloading…" : "Download & Install";
  }
  if (abortBtn) abortBtn.hidden = !installingThis;
  if (cancelBtn) {
    cancelBtn.disabled = false;
    cancelBtn.textContent = installingThis ? "Close (Keep Downloading)" : (!compatible ? "Close" : "Cancel");
  }

  if (typeof dlg.showModal === "function" && !dlg.open) dlg.showModal();
  else dlg.setAttribute("open", "");

  if (installingThis) {
    updateInstallDialogProgress(st);
    startInstallPoll();
  }
}

function bindInstallDialogOnce() {
  const dlg = document.getElementById("ai-local-model-install-dialog");
  if (!dlg || dlg.dataset.boundLocalInstall) return;
  dlg.dataset.boundLocalInstall = "1";

  const cancelBtn = document.getElementById("ai-local-install-cancel");
  const abortBtn = document.getElementById("ai-local-install-abort");
  const confirmBtn = document.getElementById("ai-local-install-confirm");
  const errEl = document.getElementById("ai-local-install-error");
  const progressBox = document.getElementById("ai-local-install-progress-box");

  cancelBtn?.addEventListener("click", () => {
    if (dlg.open) dlg.close();
  });

  abortBtn?.addEventListener("click", async () => {
    try {
      await fetch("/api/platform/ai/models/cancel", { method: "POST" });
      await refreshModelInstallStatus();
    } catch {}
  });

  confirmBtn?.addEventListener("click", async () => {
    if (!activeDialogModelId) return;
    const hfToken = document.getElementById("ai-local-install-token")?.value?.trim() || "";
    if (errEl) { errEl.hidden = true; errEl.textContent = ""; }
    if (progressBox) progressBox.hidden = false;
    if (confirmBtn) { confirmBtn.disabled = true; confirmBtn.textContent = "Starting…"; }
    try {
      const res = await fetch("/api/platform/ai/models/install", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modelId: activeDialogModelId, ...(hfToken ? { hfToken } : {}) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || `Install failed (${res.status})`);
      }
      modelsState.status = data.status;
      updateInstallDialogProgress(data.status);
      startInstallPoll();
      renderActiveStudioPanels();
    } catch (err) {
      if (errEl) { errEl.hidden = false; errEl.textContent = err?.message || "Could not start installation."; }
      if (confirmBtn) { confirmBtn.disabled = false; confirmBtn.textContent = "Retry Download"; }
    }
  });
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
  const instMeta = modelsState.status?.models?.[model.id] || null;
  const installed = Boolean(instMeta?.installed);
  const installingThis = Boolean(modelsState.status?.installing && modelsState.status?.targetModelId === model.id);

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
  } else if (installed) {
    const instBadge = document.createElement("span");
    instBadge.className = "ai-model-badge is-ok";
    instBadge.textContent = "Installed ✓";
    badges.append(instBadge);
  } else if (installingThis) {
    const dlBadge = document.createElement("span");
    dlBadge.className = "ai-model-badge is-ok";
    dlBadge.textContent = `Downloading ${modelsState.status?.progress || 0}%…`;
    badges.append(dlBadge);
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

function buildModelSetupActionRow(selModel, hwBlocked) {
  const row = document.createElement("div");
  row.className = "ai-setup-action-row";

  const st = modelsState.status;
  const installed = Boolean(st?.models?.[selModel.id]?.installed);
  const installingThis = Boolean(st?.installing && st.targetModelId === selModel.id);

  const setupBtn = document.createElement("button");
  setupBtn.type = "button";
  setupBtn.className = installed ? "rd-btn rd-btn-ghost" : "rd-btn rd-btn-primary";
  setupBtn.disabled = hwBlocked;
  setupBtn.dataset.openModelSetup = selModel.id;
  setupBtn.textContent = installingThis
    ? `Downloading (${st.progress || 0}%) — View Progress…`
    : (installed ? "Model Installed ✓" : `Setup & Download ${selModel.name.split(" (")[0]}…`);
  if (hwBlocked) {
    setupBtn.title = "Hardware requirements not met on this server GPU.";
  }
  setupBtn.addEventListener("click", () => {
    if (hwBlocked) return;
    openLocalModelInstallDialog(selModel.id);
  });
  row.append(setupBtn);

  if (installed && !installingThis) {
    const rmBtn = document.createElement("button");
    rmBtn.type = "button";
    rmBtn.className = "rd-btn rd-btn-ghost is-danger";
    rmBtn.textContent = "Remove weights";
    rmBtn.addEventListener("click", async () => {
      await fetch("/api/platform/ai/models", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modelId: selModel.id }),
      });
      await refreshModelInstallStatus();
    });
    row.append(rmBtn);
  }
  return row;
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
  intro.innerHTML = "Animate static Battlemap images into <strong>seamlessly looping videos</strong> locally on your server PC GPU. <strong>No model weights are downloaded automatically</strong> — weights are only fetched when you confirm inside the Setup Popup.";

  const hwBanner = buildHardwareBanner("i2v");

  const grid = document.createElement("div");
  grid.className = "ai-studio-grid";

  const ctrlCard = document.createElement("section");
  ctrlCard.className = "ai-studio-card";
  const h3 = document.createElement("h2");
  h3.textContent = "Battlemap Video Animator (Local I2V)";

  const selModel = models.find(m => m.id === prefs.i2vModel) || models[0];
  const selInstalled = Boolean(modelsState.status?.models?.[selModel.id]?.installed);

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
    if (chk.checked && !selInstalled) {
      openLocalModelInstallDialog(selModel.id);
    }
  });
  const optText = document.createElement("span");
  optText.innerHTML = hwBlocked
    ? `<strong>Enable local Battlemap Video Animator</strong><small class="ai-hw-warn-text">${modHw.reason}</small>`
    : "<strong>Enable local Battlemap Video Animator</strong><small>Off by default · opens guided download popup when enabled</small>";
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

  const statusBox = document.createElement("div");
  statusBox.className = `ai-weights-status${hwBlocked ? " is-warn" : ""}`;
  if (hwBlocked) {
    statusBox.innerHTML = `<strong>Unavailable on current GPU:</strong> ${modHw.reason}`;
  } else if (selInstalled) {
    statusBox.innerHTML = `<strong>Weights ready:</strong> <em>${selModel.name}</em> is installed locally and ready to animate battlemaps.`;
  } else {
    statusBox.innerHTML = `<strong>Weights status:</strong> Not downloaded (0 MB). Click below to open the guided download &amp; setup popup.`;
  }

  ctrlCard.append(h3, optInRow, stratField, statusBox, buildModelSetupActionRow(selModel, hwBlocked));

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

  const selModel = models.find(m => m.id === prefs.inpaintModel) || models[0];
  const selInstalled = Boolean(modelsState.status?.models?.[selModel.id]?.installed);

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
    if (chk.checked && !selInstalled) {
      openLocalModelInstallDialog(selModel.id);
    }
  });
  const optText = document.createElement("span");
  optText.innerHTML = hwBlocked
    ? `<strong>Enable local Battlemap AI Inpainting</strong><small class="ai-hw-warn-text">${modHw.reason}</small>`
    : "<strong>Enable local Battlemap AI Inpainting</strong><small>Off by default · opens guided download popup when enabled</small>";
  optInRow.append(chk, optText);

  const statusBox = document.createElement("div");
  statusBox.className = `ai-weights-status${hwBlocked ? " is-warn" : ""}`;
  if (hwBlocked) {
    statusBox.innerHTML = `<strong>Unavailable on current GPU:</strong> ${modHw.reason}`;
  } else if (selInstalled) {
    statusBox.innerHTML = `<strong>Weights ready:</strong> <em>${selModel.name}</em> is installed locally and ready to edit battlemaps.`;
  } else {
    statusBox.innerHTML = `<strong>Weights status:</strong> Not downloaded (0 MB). Click below to open the guided download &amp; setup popup.`;
  }

  const archNote = document.createElement("p");
  archNote.className = "ai-model-meta";
  archNote.textContent = "Runs 100% locally on the server PC GPU; the Raspberry Pi projector output only receives the rendered stream.";

  ctrlCard.append(h3, optInRow, statusBox, buildModelSetupActionRow(selModel, hwBlocked), archNote);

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
  bindInstallDialogOnce();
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
    refreshModelInstallStatus,
    openLocalModelInstallDialog,
    getHardwareReport: () => hwState.report,
    getModelsStatus: () => modelsState.status,
    getPrefs: () => ({ ...prefs }),
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", bootAiStudioSettings);
  else bootAiStudioSettings();
}

export { setActiveAiModule, refreshAiHardware, openLocalModelInstallDialog };
