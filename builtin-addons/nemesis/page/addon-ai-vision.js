// Nemesis Piece Recognition (`vision`) Settings -> AI module.

const VISION_DEVICE_OPTIONS = Object.freeze([
  { id: "auto", label: "Automatic (GPU if available, else CPU)" },
  { id: "cuda", label: "NVIDIA CUDA (GPU)" },
  { id: "directml", label: "Windows DirectML (GPU)" },
  { id: "migraphx", label: "AMD MIGraphX (Linux GPU)" },
  { id: "coreml", label: "Apple CoreML" },
  { id: "cpu", label: "CPU only" },
]);

const VISION_PHASE_LABELS = Object.freeze({
  ready: "Ready · Receiving detections",
  starting: "Starting Python worker…",
  loading: "Loading model weights…",
  preparing: "Preparing detector…",
  "waiting-camera": "Model loaded · Waiting for board camera",
  inference: "Analyzing first camera frame…",
  reconnecting: "Reconnecting to server…",
  stalled: "Waiting for fresh detection…",
  "not-connected": "Standby",
  disconnected: "Disconnected",
  error: "Detector error",
  stopped: "Stopped",
});

const visionState = { loading: false, loaded: false, saving: false, data: null, error: "" };
let visionPollTimer = null;
let lastRenderedVisionKey = "";
let mountedHost = null;

function formatFileSizeMb(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function stopVisionPoll() {
  if (visionPollTimer) {
    clearInterval(visionPollTimer);
    visionPollTimer = null;
  }
}

function syncVisionPoll() {
  const pageOpen = document.body?.getAttribute("data-ai-settings-open") === "true";
  const isVisionActive = window.TT_BEAMER_AI_STUDIO_SETTINGS?.getActiveAiModule?.() === "vision";
  const downloading = Boolean(visionState.data?.download?.active);
  const shouldPoll = downloading || (pageOpen && isVisionActive);
  if (shouldPoll && !visionPollTimer) {
    visionPollTimer = setInterval(() => {
      void refreshVisionSettings({ quiet: true });
    }, downloading ? 900 : 2500);
  } else if (!shouldPoll && visionPollTimer) {
    stopVisionPoll();
  }
}

function buildVisionStructuralKey(payload) {
  if (!payload) return "";
  const s = payload.settings || {};
  const st = payload.status || {};
  const auto = payload.automation || {};
  const dl = payload.download || {};
  const inst = (s.checkpoints || []).map(c => `${c.id}:${c.installed ? 1 : 0}`).join(",");
  return [
    s.selectedMode, s.configuredCheckpoint, s.resolvedCheckpoint, s.configuredDevice, s.device,
    s.pythonReady ? 1 : 0, st.phase, st.error || "", auto.enabled ? 1 : 0, auto.phase || "",
    payload.cameraConnected ? 1 : 0, dl.active ? 1 : 0, dl.checkpoint || "", dl.error || "", inst,
  ].join("|");
}

function patchVisionDownloadProgressInPlace(dl) {
  if (!dl?.active || !dl.checkpoint) return;
  const pct = Math.max(0, Math.min(100, Number(dl.percent) || 0));
  const sizePart = dl.totalBytes > 0
    ? `${formatFileSizeMb(dl.receivedBytes)} / ${formatFileSizeMb(dl.totalBytes)}`
    : (dl.receivedBytes > 0 ? formatFileSizeMb(dl.receivedBytes) : "");
  for (const pill of document.querySelectorAll(`[data-vision-status-pill="${CSS.escape(dl.checkpoint)}"]`)) {
    pill.textContent = `Downloading ${pct}%…`;
  }
  for (const btn of document.querySelectorAll(`[data-vision-download-btn="${CSS.escape(dl.checkpoint)}"]`)) {
    btn.textContent = sizePart ? `Downloading ${pct}% (${sizePart})…` : `Downloading ${pct}%…`;
  }
}

export async function refreshVisionSettings({ quiet = false } = {}) {
  if (visionState.loading && quiet) return visionState.data;
  if (!quiet) {
    visionState.loading = true;
    visionState.error = "";
    renderVisionModulePanel();
  }
  try {
    const res = await fetch("/api/camera/vision/settings", { cache: "no-store" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.settings) {
      throw new Error(data?.error || `Could not load vision settings (${res.status})`);
    }
    visionState.data = data;
    visionState.loaded = true;
    visionState.error = "";
    const nextKey = buildVisionStructuralKey(data);
    if (!quiet || nextKey !== lastRenderedVisionKey) {
      lastRenderedVisionKey = nextKey;
      renderVisionModulePanel();
    } else if (data.download?.active) {
      patchVisionDownloadProgressInPlace(data.download);
    }
    syncVisionPoll();
    return data;
  } catch (err) {
    if (!quiet) {
      visionState.error = err?.message || "Could not load piece recognition settings.";
      renderVisionModulePanel();
    }
    return visionState.data;
  } finally {
    if (!quiet) {
      visionState.loading = false;
      renderVisionModulePanel();
    }
  }
}

export async function saveVisionConfig(patch) {
  visionState.saving = true;
  visionState.error = "";
  renderVisionModulePanel();
  try {
    const res = await fetch("/api/camera/vision/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.settings) {
      throw new Error(data?.error || `Could not save vision settings (${res.status})`);
    }
    visionState.data = data;
    visionState.loaded = true;
    lastRenderedVisionKey = buildVisionStructuralKey(data);
    syncVisionPoll();
    return data;
  } catch (err) {
    visionState.error = err?.message || "Could not update piece recognition model.";
    return null;
  } finally {
    visionState.saving = false;
    renderVisionModulePanel();
  }
}

async function startVisionCheckpointDownload(checkpointId, { select = false } = {}) {
  visionState.error = "";
  try {
    const res = await fetch("/api/camera/vision/download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ checkpoint: checkpointId, select }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.settings) {
      throw new Error(data?.error || `Download could not be started (${res.status})`);
    }
    visionState.data = data;
    visionState.loaded = true;
    lastRenderedVisionKey = buildVisionStructuralKey(data);
    renderVisionModulePanel();
    syncVisionPoll();
    return data;
  } catch (err) {
    visionState.error = err?.message || "Could not start model download.";
    renderVisionModulePanel();
    return null;
  }
}

async function toggleCameraEffectsFromVision(nextEnabled) {
  visionState.saving = true;
  visionState.error = "";
  renderVisionModulePanel();
  try {
    const res = await fetch("/api/camera/automation", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: Boolean(nextEnabled) }),
    });
    if (!res.ok) throw new Error(`Camera effects returned ${res.status}`);
    await refreshVisionSettings({ quiet: false });
  } catch (err) {
    visionState.error = err?.message || "Could not toggle camera effects.";
  } finally {
    visionState.saving = false;
    renderVisionModulePanel();
  }
}

function renderVisionModulePanel() {
  const host = mountedHost || document.getElementById("ai-module-panel-vision");
  if (!host || !host.isConnected) return;
  host.replaceChildren();

  const intro = document.createElement("p");
  intro.className = "ai-page-intro";
  intro.textContent = "Local computer vision AI for Nemesis and Nemesis: Lockdown. Recognizes physical miniatures, fire, noise, corpses, eggs, and tokens through the overhead camera to trigger board animations automatically.";

  const payload = visionState.data;
  const s = payload?.settings || null;
  const st = payload?.status || null;
  const auto = payload?.automation || null;
  const dl = payload?.download || null;

  const banner = document.createElement("div");
  banner.id = "ai-vision-status-banner";
  banner.className = "ai-hw-banner";
  const infoCol = document.createElement("div");
  infoCol.className = "ai-hw-info";

  if (visionState.loading && !s) {
    banner.classList.add("is-checking");
    const t = document.createElement("strong");
    t.textContent = "Checking piece recognition models…";
    infoCol.append(t);
  } else if (s) {
    const phase = st?.phase || "not-connected";
    const isError = phase === "error" || !s.resolvedInstalled;
    const isActive = phase === "ready" || Boolean(auto?.enabled);
    banner.classList.add(isError ? "is-insufficient" : (isActive ? "is-ready" : "is-checking"));

    const title = document.createElement("strong");
    if (!s.resolvedInstalled) {
      title.textContent = "Piece recognition model not installed yet";
    } else if (auto?.enabled) {
      title.textContent = `Camera Effects On · ${VISION_PHASE_LABELS[phase] || phase}`;
    } else {
      title.textContent = "Ready on standby · Starts automatically when Camera Effects are turned on";
    }

    const sub = document.createElement("span");
    const modeNote = s.selectedMode === "auto" ? "Most recent (Auto)" : "Pinned version";
    const camNote = payload?.cameraConnected ? "Board camera connected" : "Waiting for board camera";
    sub.textContent = `${modeNote}: ${s.resolvedName} · Device: ${String(s.device || "auto").toUpperCase()} · ${camNote}`;
    infoCol.append(title, sub);
  } else {
    banner.classList.add("is-insufficient");
    const t = document.createElement("strong");
    t.textContent = "Could not load piece recognition status";
    const sub = document.createElement("span");
    sub.textContent = visionState.error || "";
    infoCol.append(t, sub);
  }

  const bannerActions = document.createElement("div");
  bannerActions.className = "ai-simple-hero-head-actions";
  if (auto) {
    const toggleBtn = document.createElement("button");
    toggleBtn.id = "ai-vision-camera-effects-toggle";
    toggleBtn.type = "button";
    toggleBtn.className = auto.enabled ? "rd-btn rd-btn-ghost ai-hw-recheck-btn" : "rd-btn rd-btn-primary ai-hw-recheck-btn";
    toggleBtn.disabled = visionState.saving || Boolean(s && !s.resolvedInstalled);
    toggleBtn.textContent = auto.enabled ? "Turn Camera Effects Off" : "Turn Camera Effects On";
    toggleBtn.addEventListener("click", () => void toggleCameraEffectsFromVision(!auto.enabled));
    bannerActions.append(toggleBtn);
  }
  const refreshBtn = document.createElement("button");
  refreshBtn.type = "button";
  refreshBtn.className = "rd-btn rd-btn-ghost ai-hw-recheck-btn";
  refreshBtn.textContent = visionState.loading ? "Checking…" : "Refresh";
  refreshBtn.disabled = visionState.loading;
  refreshBtn.addEventListener("click", () => void refreshVisionSettings({ quiet: false }));
  bannerActions.append(refreshBtn);
  banner.append(infoCol, bannerActions);

  host.append(intro, banner);
  if (!s) return;

  const card = document.createElement("section");
  card.className = "ai-studio-card ai-simple-hero";

  const headRow = document.createElement("div");
  headRow.className = "ai-simple-hero-head";
  const h2 = document.createElement("h2");
  h2.textContent = "Nemesis Piece Recognition Model";
  const headRight = document.createElement("div");
  headRight.className = "ai-simple-hero-head-actions";
  const modePill = document.createElement("span");
  modePill.id = "ai-vision-mode-pill";
  modePill.className = `ai-model-badge ${s.resolvedInstalled ? "is-ok" : "is-not-installed"}`;
  modePill.textContent = s.selectedMode === "auto" ? "Most recent (Auto)" : "Pinned model";
  headRight.append(modePill);
  if (s.selectedMode === "manual" && !s.envCheckpointOverride) {
    const autoBtn = document.createElement("button");
    autoBtn.id = "ai-vision-reset-auto-btn";
    autoBtn.type = "button";
    autoBtn.className = "rd-btn rd-btn-ghost ai-card-action-btn";
    autoBtn.disabled = visionState.saving;
    autoBtn.textContent = "Use Most Recent (Auto)";
    autoBtn.addEventListener("click", () => void saveVisionConfig({ checkpoint: "auto" }));
    headRight.append(autoBtn);
  }
  headRow.append(h2, headRight);
  card.append(headRow);

  if (visionState.error || dl?.error) {
    const errNote = document.createElement("p");
    errNote.className = "ai-model-hw-note";
    errNote.textContent = visionState.error || dl.error;
    card.append(errNote);
  }
  if (s.envCheckpointOverride || s.envDeviceOverride) {
    const envNote = document.createElement("p");
    envNote.className = "ai-speed-hint";
    envNote.textContent = "Note: One or more vision settings are currently locked by environment variables (TT_BEAMER_VISION_CHECKPOINT / TT_BEAMER_VISION_DEVICE).";
    card.append(envNote);
  }

  const controlsBox = document.createElement("div");
  controlsBox.className = "ai-perf-box";

  const modelRow = document.createElement("div");
  modelRow.className = "ai-speed-row";
  const modelLbl = document.createElement("label");
  modelLbl.htmlFor = "ai-vision-model-select";
  modelLbl.textContent = "Active model";
  const modelSel = document.createElement("select");
  modelSel.id = "ai-vision-model-select";
  modelSel.className = "rd-input";
  modelSel.disabled = visionState.saving || s.envCheckpointOverride;

  modelSel.add(new Option(
    `Most recent installed (Auto — ${s.autoName})`,
    "auto",
    s.selectedMode === "auto",
    s.selectedMode === "auto",
  ));
  for (const cp of s.checkpoints) {
    if (!cp.installed && cp.id !== s.configuredCheckpoint) continue;
    const suffix = cp.classCount ? ` · ${cp.classCount} classes` : "";
    const statusSuffix = cp.installed ? "" : " (not installed)";
    const selected = s.selectedMode === "manual" && s.configuredCheckpoint === cp.id;
    modelSel.add(new Option(`${cp.name}${suffix}${statusSuffix}`, cp.id, selected, selected));
  }
  modelSel.addEventListener("change", () => void saveVisionConfig({ checkpoint: modelSel.value }));
  const modelHint = document.createElement("small");
  modelHint.className = "ai-speed-hint";
  modelHint.textContent = "By default, TT-Beamer automatically uses the most recent installed Nemesis detector model. Switching restarts the active detector immediately.";
  modelRow.append(modelLbl, modelSel, modelHint);

  const devRow = document.createElement("div");
  devRow.className = "ai-speed-row";
  const devLbl = document.createElement("label");
  devLbl.htmlFor = "ai-vision-device-select";
  devLbl.textContent = "Hardware accelerator";
  const devSel = document.createElement("select");
  devSel.id = "ai-vision-device-select";
  devSel.className = "rd-input";
  devSel.disabled = visionState.saving || s.envDeviceOverride;
  for (const opt of VISION_DEVICE_OPTIONS) {
    const selected = (s.configuredDevice || "auto") === opt.id;
    devSel.add(new Option(opt.label, opt.id, selected, selected));
  }
  devSel.addEventListener("change", () => void saveVisionConfig({ device: devSel.value }));
  const devHint = document.createElement("small");
  devHint.className = "ai-speed-hint";
  devHint.textContent = `Currently running with: ${String(s.device || "auto").toUpperCase()}. Automatic picks CUDA, DirectML, or MIGraphX when available and falls back to CPU.`;
  devRow.append(devLbl, devSel, devHint);

  controlsBox.append(modelRow, devRow);
  card.append(controlsBox);

  const modelSection = document.createElement("div");
  modelSection.className = "ai-models-section";
  const secHead = document.createElement("div");
  secHead.className = "ai-models-section-head";
  const secTitle = document.createElement("h3");
  secTitle.textContent = "Available Nemesis Models";
  const secHint = document.createElement("span");
  secHint.className = "ai-models-section-hint";
  secHint.textContent = "Newest release is listed first. Download any version or place custom .onnx / .pth files in .vision/.";
  secHead.append(secTitle, secHint);

  const list = document.createElement("div");
  list.className = "ai-model-list";
  list.id = "ai-vision-model-list";

  for (const cp of s.checkpoints) {
    const isResolved = cp.id === s.resolvedCheckpoint;
    const isPinned = s.selectedMode === "manual" && s.configuredCheckpoint === cp.id;
    const isDownloadingThis = Boolean(dl?.active && dl.checkpoint === cp.id);
    const isDownloadingOther = Boolean(dl?.active && dl.checkpoint && dl.checkpoint !== cp.id);

    const mCard = document.createElement("div");
    mCard.className = `ai-model-card${isResolved ? " is-selected" : ""}${cp.installed ? " is-installed" : ""}`;
    mCard.dataset.visionCheckpointId = cp.id;

    const mHead = document.createElement("div");
    mHead.className = "ai-model-head";
    const titleWrap = document.createElement("div");
    titleWrap.className = "ai-model-title-wrap";
    const titleStrong = document.createElement("strong");
    titleStrong.textContent = cp.name;
    titleWrap.append(titleStrong);
    if (isResolved) {
      const selTag = document.createElement("span");
      selTag.className = "ai-model-badge is-selected-pill";
      selTag.textContent = isPinned ? "Active (Pinned)" : "Active (Auto)";
      titleWrap.append(selTag);
    }
    if (cp.isLatestRelease) {
      const latestTag = document.createElement("span");
      latestTag.className = "ai-model-badge";
      latestTag.textContent = "Latest";
      titleWrap.append(latestTag);
    }

    const pill = document.createElement("span");
    pill.dataset.visionStatusPill = cp.id;
    if (isDownloadingThis) {
      pill.className = "ai-model-badge is-installing";
      pill.textContent = `Downloading ${dl.percent || 0}%…`;
    } else if (cp.installed) {
      pill.className = "ai-model-badge is-ok";
      pill.textContent = "Installed";
    } else {
      pill.className = "ai-model-badge is-not-installed";
      pill.textContent = "Not installed";
    }
    mHead.append(titleWrap, pill);

    const specs = document.createElement("div");
    specs.className = "ai-model-specs";
    if (cp.classCount) {
      const clsBadge = document.createElement("span");
      clsBadge.className = "ai-model-badge";
      clsBadge.textContent = `${cp.classCount} piece classes`;
      specs.append(clsBadge);
    }
    const backendBadge = document.createElement("span");
    backendBadge.className = "ai-model-badge";
    backendBadge.textContent = cp.backend === "onnx" ? "ONNX Runtime" : "RF-DETR (PyTorch)";
    specs.append(backendBadge);
    if (cp.releaseTag) {
      const tagBadge = document.createElement("span");
      tagBadge.className = "ai-model-badge";
      tagBadge.textContent = cp.releaseTag;
      specs.append(tagBadge);
    }
    const sizeLabel = formatFileSizeMb(cp.sizeBytes);
    if (sizeLabel) {
      const sizeBadge = document.createElement("span");
      sizeBadge.className = "ai-model-badge is-disk";
      sizeBadge.textContent = sizeLabel;
      specs.append(sizeBadge);
    }

    const fileNote = document.createElement("p");
    fileNote.className = "ai-model-desc";
    fileNote.textContent = cp.id;

    const actions = document.createElement("div");
    actions.className = "ai-model-card-actions";
    if (isDownloadingThis) {
      const progBtn = document.createElement("button");
      progBtn.type = "button";
      progBtn.className = "rd-btn rd-btn-primary ai-card-action-btn";
      progBtn.dataset.visionDownloadBtn = cp.id;
      progBtn.disabled = true;
      progBtn.textContent = `Downloading ${dl.percent || 0}%…`;
      actions.append(progBtn);
    } else if (cp.installed) {
      if (isResolved) {
        const activeNote = document.createElement("span");
        activeNote.className = "ai-card-active-note";
        activeNote.textContent = isPinned ? "Active pinned model" : "Active via Most recent (Auto)";
        actions.append(activeNote);
      } else {
        const useBtn = document.createElement("button");
        useBtn.type = "button";
        useBtn.className = "rd-btn rd-btn-primary ai-card-action-btn";
        useBtn.dataset.useVisionCheckpoint = cp.id;
        useBtn.disabled = visionState.saving || s.envCheckpointOverride;
        useBtn.textContent = "Use model";
        useBtn.addEventListener("click", () => void saveVisionConfig({ checkpoint: cp.id }));
        actions.append(useBtn);
      }
    } else if (cp.downloadable) {
      const dlBtn = document.createElement("button");
      dlBtn.type = "button";
      dlBtn.className = "rd-btn rd-btn-primary ai-card-action-btn";
      dlBtn.dataset.visionDownloadBtn = cp.id;
      dlBtn.disabled = isDownloadingOther || visionState.saving;
      dlBtn.textContent = cp.isLatestRelease ? "Download latest" : "Download";
      dlBtn.addEventListener("click", () => void startVisionCheckpointDownload(cp.id, { select: false }));
      actions.append(dlBtn);
    } else {
      const manualNote = document.createElement("span");
      manualNote.className = "ai-speed-hint";
      manualNote.textContent = `Place ${cp.fileName} in .vision/ to use`;
      actions.append(manualNote);
    }

    mCard.append(mHead, specs, fileNote, actions);
    list.append(mCard);
  }

  modelSection.append(secHead, list);
  card.append(modelSection);
  host.append(card);
}

export function mount(sdk) {
  mountedHost = sdk.aiPanelHost;
  const onModChange = () => syncVisionPoll();
  window.addEventListener("ttb:ai-module-changed", onModChange);
  window.addEventListener("ttb:ai-settings-closed", onModChange);
  if (!visionState.loaded && !visionState.loading) {
    void refreshVisionSettings({ quiet: false });
  } else {
    renderVisionModulePanel();
  }
  syncVisionPoll();
  return () => {
    window.removeEventListener("ttb:ai-module-changed", onModChange);
    window.removeEventListener("ttb:ai-settings-closed", onModChange);
    stopVisionPoll();
    if (mountedHost === sdk.aiPanelHost) mountedHost = null;
  };
}

if (typeof window !== "undefined") {
  const boot = () => {
    window.TT_BEAMER_AI_STUDIO_SETTINGS?.extendApi?.({
      refreshVisionSettings,
      saveVisionConfig,
      getVisionSettings: () => visionState.data,
    });
    window.addEventListener("ttb:ai-settings-opened", () => {
      if (!visionState.loaded && !visionState.loading) void refreshVisionSettings({ quiet: true });
      syncVisionPoll();
    });
    void refreshVisionSettings({ quiet: true });
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
}
