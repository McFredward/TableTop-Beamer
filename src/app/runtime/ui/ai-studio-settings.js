// Multi-module AI Settings Hub controller for #ai-settings-page.
// Organizes all AI features cleanly under Settings → AI:
//   1. Nemesis AI Player (existing Xeno AI setup hosted inside #ai-module-panel-xeno)
//   2. Battlemap Video Animator (Local Image-to-Video with Seamless Looping — opt-in, on-demand)
//   3. Battlemap Map Editor (Local Style-Preserving Mask Inpainting — opt-in, on-demand)
//
// Designed for AI beginners:
//   - Auto-detects server GPU + VRAM and automatically selects the best zero-account model.
//   - Greys out modules/models when hardware requirements are not met.
//   - Guided 3-step popup (1. Ready -> 2. Installing -> 3. Done) with minimal plain-language copy
//     and collapsed "Advanced options" for model choice or loop strategy.

const PREFS_KEY = "tt-beamer.ai-studio.prefs.v1";
const AI_MODULES = Object.freeze([
  Object.freeze({ id: "xeno", group: "boardgames" }),
  Object.freeze({ id: "vision", group: "boardgames" }),
  Object.freeze({ id: "i2v", group: "wargames" }),
  Object.freeze({ id: "inpaint", group: "wargames" }),
]);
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

const FALLBACK_I2V_MODELS = Object.freeze([
  Object.freeze({
    id: "wan22-ti2v-5b",
    name: "Wan 2.2 TI2V-5B (Balanced)",
    simpleLabel: "Wan 2.2 TI2V-5B",
    minVramGb: 12,
    diskGb: 32,
    vramLabel: "12+ GB VRAM",
    diskLabel: "~32 GB Disk",
    license: "Apache 2.0",
    loopSupport: "Seamless loop",
    summary: "Great quality and speed for 12–16 GB graphics cards. Animates water, fire, and foliage while keeping the map sharp.",
    quantizationProfiles: Object.freeze({
      nf4: Object.freeze({ vramGb: 8, vramOffloadGb: 6 }),
      fp8: Object.freeze({ vramGb: 12, vramOffloadGb: 9 }),
      bf16: Object.freeze({ vramGb: 20, vramOffloadGb: 14 }),
    }),
  }),
  Object.freeze({
    id: "wan21-flf2v-14b-fp8",
    name: "Wan 2.2 I2V-A14B (High Quality · 4-bit)",
    simpleLabel: "Wan 2.2 I2V-A14B",
    minVramGb: 22,
    diskGb: 22,
    vramLabel: "24 GB VRAM",
    diskLabel: "~22 GB Disk",
    license: "Apache 2.0",
    loopSupport: "Seamless loop",
    summary: "Flagship 27B Dual-Expert MoE video model (pre-quantized 4-bit NF4) for 24 GB graphics cards. Compact ~22 GB download with top visual coherence.",
    preferredAutoQuant: "nf4",
    quantizationProfiles: Object.freeze({
      nf4: Object.freeze({ vramGb: 16, vramOffloadGb: 12 }),
      fp8: Object.freeze({ vramGb: 24, vramOffloadGb: 18 }),
      bf16: Object.freeze({ vramGb: 40, vramOffloadGb: 30 }),
    }),
  }),
  Object.freeze({
    id: "ltx-video-distilled",
    name: "LTX-Video 0.9.5 (Fast)",
    simpleLabel: "LTX-Video 0.9.5",
    minVramGb: 10,
    diskGb: 24,
    vramLabel: "10+ GB VRAM",
    diskLabel: "~24 GB Disk",
    license: "Open Weights",
    loopSupport: "Fast + crossfade loop",
    summary: "Fastest clip generation (~30–60s) with automatic seamless loop fade. Smallest video model download (~24 GB disk).",
    quantizationProfiles: Object.freeze({
      nf4: Object.freeze({ vramGb: 8, vramOffloadGb: 6 }),
      fp8: Object.freeze({ vramGb: 10, vramOffloadGb: 8 }),
      bf16: Object.freeze({ vramGb: 16, vramOffloadGb: 12 }),
    }),
  }),
]);

const FALLBACK_INPAINT_MODELS = Object.freeze([
  Object.freeze({
    id: "flux2-klein-4b",
    name: "FLUX.2 Klein 4B (Fast & Zero Account · Recommended)",
    simpleLabel: "FLUX.2 Klein 4B",
    minVramGb: 10,
    diskGb: 15,
    vramLabel: "10+ GB VRAM (8 GB w/ RAM)",
    diskLabel: "~15 GB Disk",
    license: "Apache 2.0",
    summary: "Ultra-fast 2026 4-step unified model by Black Forest Labs. Battlemap inpainting AND prompt-to-battlemap generation (~3–5s warm on RTX 4090, no account needed).",
    quantizationProfiles: Object.freeze({
      nf4: Object.freeze({ vramGb: 9, vramOffloadGb: 6 }),
      fp8: Object.freeze({ vramGb: 12, vramOffloadGb: 8 }),
      bf16: Object.freeze({ vramGb: 16, vramOffloadGb: 11 }),
    }),
  }),
  Object.freeze({
    id: "flux2-klein-9b",
    name: "FLUX.2 Klein 9B (Higher World Context · HF Token)",
    simpleLabel: "FLUX.2 Klein 9B",
    minVramGb: 12,
    diskGb: 33,
    vramLabel: "12+ GB VRAM (20+ GB ideal)",
    diskLabel: "~33 GB Disk",
    license: "FLUX Non-Commercial",
    hfLicenseUrl: "https://huggingface.co/black-forest-labs/FLUX.2-klein-9B",
    summary: "Larger 9B unified 4-step FLUX.2 model with Qwen3-8B encoder for stronger spatial scale & seamless edge integration (~5–8s warm on RTX 4090). Requires free HuggingFace token.",
    preferredAutoQuant: "nf4",
    quantizationProfiles: Object.freeze({
      nf4: Object.freeze({ vramGb: 12, vramOffloadGb: 8 }),
      fp8: Object.freeze({ vramGb: 18, vramOffloadGb: 12 }),
      bf16: Object.freeze({ vramGb: 35, vramOffloadGb: 24 }),
    }),
  }),
  Object.freeze({
    id: "qwen-image-edit-2511",
    name: "Qwen-Image-Edit 2511 (20B Vision-Language Editor)",
    simpleLabel: "Qwen-Image-Edit 2511",
    minVramGb: 12,
    diskGb: 17,
    vramLabel: "12+ GB VRAM (8 GB w/ RAM)",
    diskLabel: "~17 GB Disk",
    license: "CC-BY-NC-SA 4.0 (4-bit)",
    summary: "20B vision-language map editor (pre-quantized 4-bit NF4 + Lightning 4/8-step) for complex prompt instructions. No account needed.",
    preferredAutoQuant: "nf4",
    quantizationProfiles: Object.freeze({
      nf4: Object.freeze({ vramGb: 18, vramOffloadGb: 10 }),
      fp8: Object.freeze({ vramGb: 28, vramOffloadGb: 20 }),
      bf16: Object.freeze({ vramGb: 56, vramOffloadGb: 42 }),
    }),
  }),
]);

const LOOP_STRATEGIES = Object.freeze([
  { id: "flf2v-native", label: "Automatic seamless loop (Recommended)" },
  { id: "ffmpeg-crossfade", label: "Crossfade loop (scripts/loop_video.sh)" },
]);

const INPAINT_SPEED_MODES = Object.freeze([
  { id: "turbo", label: "Draft (Fastest · 896px)", shortLabel: "Draft", desc: "Lower resolution (896px) & minimum steps — fastest for quick live-table previews (~2–6s warm)." },
  { id: "fast", label: "Balanced (Recommended · 1024px)", shortLabel: "Balanced", desc: "Full 1024px resolution with fast steps (4-step FLUX.2 / 8-step Qwen Lightning) — best speed & crispness (~3–12s warm)." },
  { id: "quality", label: "High Detail (Extra Steps · 1024px)", shortLabel: "High Detail", desc: "Full 1024px resolution with extra refinement steps (8-step FLUX.2 / 20-step full CFG Qwen) — maximum fine detail, slower." },
]);

const DEFAULT_AI_PROMPTS = Object.freeze({
  i2vSystemPrompt:
    "Completely empty uninhabited top-down 2D tabletop battlemap with a fixed locked overhead camera. All solid architecture, structures, ground, and immovable props stay completely motionless and rigidly fixed in place. {prompt}. Smooth seamless looping ambient motion strictly on existing lightweight environmental elements while overall lighting stays even.",
  i2vNegativePrompt:
    "worst quality, low quality, blurry, jittery, distorted, warping, morphing geometry, sliding objects, shifting architecture, floating objects, flickering brightness, exposure shift, camera panning, camera zooming, camera tilting, camera rotating, shaky camera, text, watermark, animals, birds, insects, creatures, monsters, people, humans, characters, tiny figures, walking figures, ghosts, blobs, specks, new objects appearing, disappearing objects",
  inpaintSystemPrompt:
    "Replace the entire {tint} tinted area of this top-down 2D tabletop battlemap with {prompt}, completely removing all {tint} tint so only natural map artwork remains. Fill the full tinted space with compact, realistically miniature-scaled top-down features strictly proportioned to neighboring map objects and any square grid (strictly 90-degree flat bird's-eye overhead view looking straight down, never oversized or tilted). Match the surrounding map's exact illustration style, ink linework, texture density, color palette, directional lighting, and cast ground shadows. Where the tinted boundary crosses existing structures or overhanging elements, blend and finish their edges organically with zero straight cuts or hard seams, while leaving everything outside the tinted region unchanged.",
  inpaintNegativePrompt:
    "pink tint, magenta highlight, cyan tint, red border, straight cut edge, hard seam, pasted sticker, oversized object, mismatched style, mismatched scale, mismatched colors, isometric, 3d perspective, side view, blurry, text, watermark",
  generateSystemPrompt:
    "Strictly 90-degree vertical top-down overhead map view looking straight down at {prompt}. Uninhabited empty scene, edge-to-edge full-bleed flat orthographic overhead ground view, highly detailed authentic surfaces, lighting, and atmosphere strictly matching the described setting.",
  generateNegativePrompt:
    "isometric, 3d perspective, tilted angle, side view, characters, people, miniatures, text, watermark, frame, border, blurry",
});

function formatEtaBadge(etaSec) {
  const s = Math.round(Number(etaSec));
  if (!Number.isFinite(s) || s <= 0 || s > 86400) return "";
  if (s < 60) return `ETA ~${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return rem >= 5 ? `ETA ~${m}m ${rem}s` : `ETA ~${m}m`;
  const h = Math.floor(m / 60);
  return `ETA ~${h}h ${m % 60}m`;
}

function buildFallbackQuantOptions(model, rep) {
  if (Array.isArray(model?.quantizationOptions) && model.quantizationOptions.length) {
    return model.quantizationOptions;
  }
  const vramGb = Number(rep?.vramTotalGb) || 0;
  const gpuDetected = Boolean(rep?.gpuDetected);
  const gpuName = rep?.gpuName || "GPU";
  const profiles = model?.quantizationProfiles || {
    nf4: { vramGb: 14, vramOffloadGb: 10 },
    fp8: { vramGb: 24, vramOffloadGb: 16 },
    bf16: { vramGb: 40, vramOffloadGb: 30 },
  };
  const metas = {
    nf4: { label: "4-bit NF4 (Fastest · Low VRAM)", shortLabel: "4-bit NF4" },
    fp8: { label: "8-bit FP8 (High Precision)", shortLabel: "8-bit FP8" },
    bf16: { label: "Full Precision BF16 (Unquantized)", shortLabel: "BF16 (Full)" },
  };
  let recId = "nf4";
  if (gpuDetected) {
    for (const qid of ["bf16", "fp8", "nf4"]) {
      if (vramGb + 0.6 >= (profiles[qid]?.vramGb || 999)) {
        recId = qid;
        break;
      }
    }
  }
  const concrete = ["nf4", "fp8", "bf16"].map((qid) => {
    const p = profiles[qid];
    const exceedsVram = gpuDetected ? (vramGb + 0.6) < p.vramGb : false;
    const severeOverflow = gpuDetected ? (vramGb + 0.6) < p.vramOffloadGb : false;
    const warning = exceedsVram
      ? (severeOverflow
        ? `Requires ~${p.vramGb} GB VRAM (detected: ${vramGb.toFixed(1)} GB on ${gpuName}). Exceeds GPU memory even with CPU offload — generation will be very slow or fail.`
        : `Needs ~${p.vramGb} GB VRAM for full GPU speed (detected: ${vramGb.toFixed(1)} GB on ${gpuName}). Exceeds VRAM and will offload to system RAM (noticeably slower).`)
      : "";
    return {
      id: qid,
      label: metas[qid].label,
      shortLabel: metas[qid].shortLabel,
      vramGb: p.vramGb,
      vramOffloadGb: p.vramOffloadGb,
      exceedsVram,
      severeOverflow,
      recommended: qid === recId,
      warning,
    };
  });
  const rec = concrete.find(o => o.id === recId) || concrete[0];
  return [
    {
      id: "auto",
      label: `Automatic (${rec.shortLabel} · ~${rec.vramGb} GB)`,
      shortLabel: `Auto (${rec.shortLabel})`,
      resolvedId: rec.id,
      vramGb: rec.vramGb,
      vramOffloadGb: rec.vramOffloadGb,
      exceedsVram: rec.exceedsVram,
      severeOverflow: rec.severeOverflow,
      recommended: true,
      warning: rec.warning,
    },
    ...concrete,
  ];
}

function loadPrefs() {
  const defaults = {
    i2vEnabled: false,
    i2vModel: "wan22-ti2v-5b",
    i2vQuantization: "auto",
    i2vLoopStrategy: "flf2v-native",
    i2vSystemPrompt: "",
    i2vNegativePrompt: "",
    inpaintEnabled: false,
    inpaintModel: "flux2-klein-4b",
    inpaintQuantization: "auto",
    inpaintSpeedMode: "fast",
    inpaintSystemPrompt: "",
    inpaintNegativePrompt: "",
    generateSystemPrompt: "",
    generateNegativePrompt: "",
  };
  try {
    const raw = window.localStorage.getItem(PREFS_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    const merged = { ...defaults, ...(parsed && typeof parsed === "object" ? parsed : {}) };
    if (!["flux2-klein-4b", "flux2-klein-9b", "qwen-image-edit-2511"].includes(merged.inpaintModel)) {
      merged.inpaintModel = "flux2-klein-4b";
    }
    if (!["auto", "nf4", "fp8", "bf16"].includes(merged.inpaintQuantization)) merged.inpaintQuantization = "auto";
    if (!["auto", "nf4", "fp8", "bf16"].includes(merged.i2vQuantization)) merged.i2vQuantization = "auto";
    if (!["fast", "turbo", "quality"].includes(merged.inpaintSpeedMode)) merged.inpaintSpeedMode = "fast";
    return merged;
  } catch {
    return defaults;
  }
}

function savePrefs(p) {
  try {
    window.localStorage.setItem(PREFS_KEY, JSON.stringify(p));
  } catch {}
}

let activeModule = "xeno"; // "xeno" | "vision" | "i2v" | "inpaint" | registered add-on AI module id
const addonAiModules = new Map(); // moduleId -> { id, addonId, boardId, title, subtitle, scopeLabel, scopeKind, usesSharedModelAccess, moduleUrl, tabBtn, panelEl, mountFn, mounted, loading, sdk, cleanup, providerSlotEl }
const prefs = loadPrefs();
let hwState = { loading: false, loaded: false, report: null, error: "" };
let modelsState = { loaded: false, status: null };
let visionState = { loading: false, loaded: false, saving: false, data: null, error: "" };
let installPollTimer = null;
let visionPollTimer = null;
let lastRenderedStatusKey = "";
let lastRenderedVisionKey = "";
let activeDialogModelId = null;
let activeDialogModuleKey = null;

function getModelsForModule(moduleKey) {
  return hwState.report?.modules?.[moduleKey]?.models?.length
    ? hwState.report.modules[moduleKey].models
    : (moduleKey === "i2v" ? FALLBACK_I2V_MODELS : FALLBACK_INPAINT_MODELS);
}

function findModelInfo(modelId) {
  const i2vList = getModelsForModule("i2v");
  const inpList = getModelsForModule("inpaint");
  const m1 = i2vList.find(m => m.id === modelId);
  if (m1) return { model: m1, moduleKey: "i2v" };
  const m2 = inpList.find(m => m.id === modelId);
  if (m2) return { model: m2, moduleKey: "inpaint" };
  return null;
}

function resolveBestModelIdForModule(moduleKey) {
  const modHw = hwState.report?.modules?.[moduleKey];
  const models = getModelsForModule(moduleKey);
  const currentId = moduleKey === "i2v" ? prefs.i2vModel : prefs.inpaintModel;
  const current = models.find(m => m.id === currentId);
  if (current && (!hwState.report || current.compatible !== false)) {
    return current.id;
  }
  return modHw?.recommendedModelId || models[0]?.id || null;
}

function buildStatusStructuralKey(st) {
  if (!st) return "";
  const inst = Object.keys(st.models || {}).filter(k => st.models[k]?.installed).sort().join(",");
  return `${st.installing ? 1 : 0}|${st.targetModelId || ""}|${st.error || ""}|${inst}`;
}

function patchInstallingProgressLabelsInPlace(st) {
  if (!st?.installing || !st.targetModelId) return;
  const pct = Math.max(0, Math.min(100, Number(st.progress) || 0));
  for (const btn of document.querySelectorAll(`button[data-open-model-setup="${st.targetModelId}"]`)) {
    btn.textContent = `Installing (${pct}%) — View progress…`;
  }
  for (const badge of document.querySelectorAll(`[data-ai-status-pill="${st.targetModelId}"]`)) {
    badge.textContent = `Installing ${pct}%…`;
  }
}

async function refreshModelInstallStatus() {
  try {
    const res = await fetch("/api/platform/ai/models/status", { cache: "no-store" });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data?.status) {
      modelsState.status = data.status;
      modelsState.loaded = true;
      updateInstallDialogProgress(data.status);
      const nextKey = buildStatusStructuralKey(data.status);
      if (nextKey !== lastRenderedStatusKey) {
        lastRenderedStatusKey = nextKey;
        renderActiveStudioPanels();
        window.dispatchEvent(new CustomEvent("tt-beamer:ai-models-updated", { detail: { status: data.status, hardware: hwState.report } }));
      } else {
        // Lightweight in-place progress text update -> ZERO DOM rebuild / flicker while installing!
        patchInstallingProgressLabelsInPlace(data.status);
      }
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
    window.dispatchEvent(new CustomEvent("tt-beamer:ai-models-updated", { detail: { status: modelsState.status, hardware: hwState.report } }));
    return hwState.report;
  } catch (err) {
    hwState.error = err?.message || "Could not check graphics card.";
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

function makeChecklistRow({ ok, title, detail }) {
  const li = document.createElement("li");
  li.className = `ai-wizard-check${ok ? " is-ok" : " is-warn"}`;
  const icon = document.createElement("span");
  icon.className = "ai-wizard-check-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = ok ? "✓" : "✕";
  const body = document.createElement("div");
  body.className = "ai-wizard-check-body";
  const strong = document.createElement("strong");
  strong.textContent = title;
  body.append(strong);
  if (detail) {
    const sm = document.createElement("span");
    sm.textContent = detail;
    body.append(sm);
  }
  li.append(icon, body);
  return li;
}

function updateInstallDialogProgress(st) {
  const dlg = document.getElementById("ai-local-model-install-dialog");
  if (!dlg || !dlg.open || !st || !activeDialogModelId) return;
  const isThisTarget = st.targetModelId === activeDialogModelId;
  const checklistEl = document.getElementById("ai-local-install-checklist");
  const modelBoxEl = document.getElementById("ai-local-install-model-box");
  const progressBox = document.getElementById("ai-local-install-progress-box");
  const doneBox = document.getElementById("ai-local-install-done");
  const stageEl = document.getElementById("ai-local-install-stage");
  const etaEl = document.getElementById("ai-local-install-eta");
  const detailEl = document.getElementById("ai-local-install-detail");
  const pctEl = document.getElementById("ai-local-install-pct");
  const fillEl = document.getElementById("ai-local-install-fill");
  const errEl = document.getElementById("ai-local-install-error");
  const confirmBtn = document.getElementById("ai-local-install-confirm");
  const cancelBtn = document.getElementById("ai-local-install-cancel");
  const abortBtn = document.getElementById("ai-local-install-abort");

  if (!isThisTarget) return;

  const pct = Math.max(0, Math.min(100, Number(st.progress) || 0));
  const installedNow = Boolean(st.models?.[activeDialogModelId]?.installed);
  const etaLabel = formatEtaBadge(st.etaSec);

  if (st.installing) {
    setInstallDialogStep(2);
    if (checklistEl) checklistEl.hidden = true;
    if (modelBoxEl) modelBoxEl.hidden = true;
    if (progressBox) progressBox.hidden = false;
    if (doneBox) doneBox.hidden = true;
    if (stageEl) stageEl.textContent = st.stage || "Installing…";
    if (etaEl) {
      etaEl.textContent = etaLabel;
      etaEl.hidden = !etaLabel;
    }
    if (detailEl) detailEl.textContent = st.detail || "";
    if (pctEl) pctEl.textContent = `${pct}%`;
    if (fillEl) fillEl.style.width = `${pct}%`;
    if (confirmBtn) { confirmBtn.hidden = false; confirmBtn.disabled = true; confirmBtn.textContent = "Installing…"; }
    if (cancelBtn) cancelBtn.textContent = "Run in background";
    if (abortBtn) abortBtn.hidden = false;
    if (errEl) errEl.hidden = true;
  } else if (installedNow) {
    setInstallDialogStep(4); // all 3 steps green!
    if (activeDialogModuleKey === "i2v" && !prefs.i2vEnabled) {
      prefs.i2vEnabled = true;
      savePrefs(prefs);
      window.dispatchEvent(new CustomEvent("tt-beamer:ai-prefs-updated", { detail: { prefs: { ...prefs } } }));
    } else if (activeDialogModuleKey === "inpaint" && !prefs.inpaintEnabled) {
      prefs.inpaintEnabled = true;
      savePrefs(prefs);
      window.dispatchEvent(new CustomEvent("tt-beamer:ai-prefs-updated", { detail: { prefs: { ...prefs } } }));
    }
    if (checklistEl) checklistEl.hidden = true;
    if (modelBoxEl) modelBoxEl.hidden = true;
    if (progressBox) progressBox.hidden = true;
    if (etaEl) { etaEl.textContent = ""; etaEl.hidden = true; }
    if (doneBox) doneBox.hidden = false;
    if (confirmBtn) confirmBtn.hidden = true;
    if (abortBtn) abortBtn.hidden = true;
    if (cancelBtn) cancelBtn.textContent = "Done";
    if (errEl) errEl.hidden = true;
  } else if (st.error) {
    setInstallDialogStep(1);
    if (checklistEl) checklistEl.hidden = false;
    if (modelBoxEl) modelBoxEl.hidden = false;
    if (progressBox) progressBox.hidden = true;
    if (etaEl) { etaEl.textContent = ""; etaEl.hidden = true; }
    if (doneBox) doneBox.hidden = true;
    if (errEl) { errEl.hidden = false; errEl.textContent = st.error; }
    if (confirmBtn) { confirmBtn.hidden = false; confirmBtn.disabled = false; confirmBtn.textContent = "Try again"; }
    if (abortBtn) abortBtn.hidden = true;
    if (cancelBtn) cancelBtn.textContent = "Cancel";
  }
}

function populateLocalInstallDialog(modelId) {
  const found = findModelInfo(modelId);
  if (!found) return;
  const { model, moduleKey } = found;
  activeDialogModelId = model.id;
  activeDialogModuleKey = moduleKey;

  const rep = hwState.report;
  const st = modelsState.status;
  const models = getModelsForModule(moduleKey);
  const modelInstallMeta = st?.models?.[model.id] || null;
  const compatible = rep ? model.compatible !== false : true;
  const isGated = Boolean(modelInstallMeta?.gated || model.hfLicenseUrl);
  const installedNow = Boolean(modelInstallMeta?.installed);
  const installingThis = Boolean(st?.installing && st.targetModelId === model.id);

  const titleEl = document.getElementById("ai-local-install-title");
  const descEl = document.getElementById("ai-local-install-desc");
  const checklistEl = document.getElementById("ai-local-install-checklist");
  const modelBoxEl = document.getElementById("ai-local-install-model-box");
  const modelSel = document.getElementById("ai-local-install-model-select");
  const tokWrap = document.getElementById("ai-local-install-token-wrap");
  const tokInput = document.getElementById("ai-local-install-token");
  const progressBox = document.getElementById("ai-local-install-progress-box");
  const doneBox = document.getElementById("ai-local-install-done");
  const fillEl = document.getElementById("ai-local-install-fill");
  const pctEl = document.getElementById("ai-local-install-pct");
  const errEl = document.getElementById("ai-local-install-error");
  const confirmBtn = document.getElementById("ai-local-install-confirm");
  const cancelBtn = document.getElementById("ai-local-install-cancel");
  const abortBtn = document.getElementById("ai-local-install-abort");

  const featureName = moduleKey === "i2v" ? "Battlemap Animator" : "Battlemap AI Editor";
  if (titleEl) {
    titleEl.textContent = `Set Up ${featureName}`;
  }
  if (descEl) {
    descEl.textContent = moduleKey === "i2v"
      ? "Turn static battlemaps into smooth looping videos directly on your PC."
      : "Mark any area on a battlemap and let AI add or change details automatically.";
  }

  const recommendedId = rep?.modules?.[moduleKey]?.recommendedModelId || models[0]?.id || null;
  const isRecommendedChoice = model.id === recommendedId;

  if (checklistEl) {
    checklistEl.replaceChildren();
    checklistEl.hidden = installingThis || installedNow;
    const gpuDetail = rep?.gpuDetected
      ? `${rep.gpuName} · ${rep.vramTotalGb.toFixed(0)} GB`
      : (rep ? `Needs at least ${model.minVramGb} GB graphics card` : "Checking…");
    checklistEl.append(
      makeChecklistRow({
        ok: compatible,
        title: compatible ? "Graphics card ready" : "Graphics card too small",
        detail: compatible ? gpuDetail : (model.reason || gpuDetail),
      }),
      makeChecklistRow({
        ok: true,
        title: `${isRecommendedChoice ? "Recommended model" : "Selected model"}: ${model.simpleLabel || model.name.split(" (")[0]}`,
        detail: `Required disk space: ${model.diskLabel || "~15 GB Disk"} (one-time download · runs offline on this PC)`,
      }),
      makeChecklistRow({
        ok: !isGated,
        title: isGated ? "Account token needed for this model" : "Fully automatic",
        detail: isGated ? "Paste your HuggingFace Read token below" : "No account, login, or manual setup needed",
      }),
    );
  }

  if (modelSel) {
    modelSel.replaceChildren();
    for (const m of models) {
      const ok = !rep || m.compatible !== false;
      const opt = new Option(
        `${m.name} — ${m.diskLabel || "~15 GB Disk"}${ok ? "" : " (GPU too small)"}`,
        m.id,
        m.id === model.id,
        m.id === model.id,
      );
      opt.disabled = !ok;
      modelSel.add(opt);
    }
  }
  if (modelBoxEl) {
    modelBoxEl.hidden = installingThis || installedNow || !compatible;
  }
  if (tokWrap) tokWrap.hidden = !isGated || !compatible;
  const licLink = document.getElementById("ai-local-install-hf-license-link");
  if (licLink) {
    const licUrl = model.hfLicenseUrl || (modelInstallMeta?.hfRepoId ? `https://huggingface.co/${modelInstallMeta.hfRepoId}` : "");
    licLink.hidden = !isGated || !licUrl;
    if (licUrl) {
      licLink.href = licUrl;
      licLink.textContent = `Accept ${model.simpleLabel || "Model"} License ↗`;
    }
  }
  if (tokInput && !isGated) tokInput.value = "";
  if (errEl) { errEl.hidden = true; errEl.textContent = ""; }
  if (progressBox) progressBox.hidden = !installingThis;
  if (doneBox) doneBox.hidden = !installedNow || installingThis;
  if (fillEl && !installingThis) fillEl.style.width = "0%";
  if (pctEl && !installingThis) pctEl.textContent = "0%";
  const etaEl = document.getElementById("ai-local-install-eta");
  if (etaEl && !installingThis) { etaEl.textContent = ""; etaEl.hidden = true; }
  const detailEl = document.getElementById("ai-local-install-detail");
  if (detailEl && !installingThis) detailEl.textContent = "";
  setInstallDialogStep(installingThis ? 2 : (installedNow ? 4 : 1));

  if (confirmBtn) {
    confirmBtn.hidden = !compatible || installedNow;
    confirmBtn.disabled = installingThis;
    confirmBtn.textContent = installingThis ? "Installing…" : "Start automatic setup";
  }
  if (abortBtn) abortBtn.hidden = !installingThis;
  if (cancelBtn) {
    cancelBtn.disabled = false;
    cancelBtn.textContent = installingThis ? "Run in background" : (installedNow ? "Done" : (!compatible ? "Close" : "Cancel"));
  }
}

function openLocalModelInstallDialog(modelIdOrModule) {
  const dlg = document.getElementById("ai-local-model-install-dialog");
  if (!dlg) return;
  const resolvedId = (modelIdOrModule === "i2v" || modelIdOrModule === "inpaint")
    ? resolveBestModelIdForModule(modelIdOrModule)
    : modelIdOrModule;
  if (!findModelInfo(resolvedId)) return;

  populateLocalInstallDialog(resolvedId);

  if (typeof dlg.showModal === "function" && !dlg.open) dlg.showModal();
  else dlg.setAttribute("open", "");

  const st = modelsState.status;
  if (st?.installing && st.targetModelId === resolvedId) {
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
  const modelSel = document.getElementById("ai-local-install-model-select");
  const errEl = document.getElementById("ai-local-install-error");
  const progressBox = document.getElementById("ai-local-install-progress-box");

  modelSel?.addEventListener("change", () => {
    const nextId = modelSel.value;
    if (!nextId) return;
    if (activeDialogModuleKey === "i2v") prefs.i2vModel = nextId;
    else if (activeDialogModuleKey === "inpaint") prefs.inpaintModel = nextId;
    savePrefs(prefs);
    populateLocalInstallDialog(nextId);
    renderActiveStudioPanels();
  });

  cancelBtn?.addEventListener("click", () => {
    if (dlg.open) dlg.close();
  });

  abortBtn?.addEventListener("click", async () => {
    try {
      await fetch("/api/platform/ai/models/cancel", { method: "POST" });
      await refreshModelInstallStatus();
      if (activeDialogModelId) populateLocalInstallDialog(activeDialogModelId);
    } catch {}
  });

  confirmBtn?.addEventListener("click", async () => {
    if (!activeDialogModelId) return;
    const hfToken = document.getElementById("ai-local-install-token")?.value?.trim() || "";
    if (errEl) { errEl.hidden = true; errEl.textContent = ""; }
    if (progressBox) progressBox.hidden = false;
    if (confirmBtn) { confirmBtn.disabled = true; confirmBtn.textContent = "Starting…"; }
    setInstallDialogStep(2);
    try {
      const res = await fetch("/api/platform/ai/models/install", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modelId: activeDialogModelId, ...(hfToken ? { hfToken } : {}) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || `Setup failed (${res.status})`);
      }
      modelsState.status = data.status;
      updateInstallDialogProgress(data.status);
      startInstallPoll();
      renderActiveStudioPanels();
    } catch (err) {
      setInstallDialogStep(1);
      if (progressBox) progressBox.hidden = true;
      if (errEl) { errEl.hidden = false; errEl.textContent = err?.message || "Could not start setup."; }
      if (confirmBtn) { confirmBtn.disabled = false; confirmBtn.textContent = "Try again"; }
    }
  });
}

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
  const downloading = Boolean(visionState.data?.download?.active);
  const shouldPoll = downloading || (pageOpen && activeModule === "vision");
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

async function refreshVisionSettings({ quiet = false } = {}) {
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

async function saveVisionConfig(patch) {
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
  const host = document.getElementById("ai-module-panel-vision");
  if (!host) return;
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

  // Primary selector controls (always visible — never collapsed)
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

  const autoOpt = new Option(
    `Most recent installed (Auto — ${s.autoName})`,
    "auto",
    s.selectedMode === "auto",
    s.selectedMode === "auto",
  );
  modelSel.add(autoOpt);

  for (const cp of s.checkpoints) {
    if (!cp.installed && cp.id !== s.configuredCheckpoint) continue;
    const suffix = cp.classCount ? ` · ${cp.classCount} classes` : "";
    const statusSuffix = cp.installed ? "" : " (not installed)";
    const selected = s.selectedMode === "manual" && s.configuredCheckpoint === cp.id;
    modelSel.add(new Option(`${cp.name}${suffix}${statusSuffix}`, cp.id, selected, selected));
  }
  modelSel.addEventListener("change", () => {
    void saveVisionConfig({ checkpoint: modelSel.value });
  });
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
  devSel.addEventListener("change", () => {
    void saveVisionConfig({ device: devSel.value });
  });
  const devHint = document.createElement("small");
  devHint.className = "ai-speed-hint";
  devHint.textContent = `Currently running with: ${String(s.device || "auto").toUpperCase()}. Automatic picks CUDA, DirectML, or MIGraphX when available and falls back to CPU.`;
  devRow.append(devLbl, devSel, devHint);

  controlsBox.append(modelRow, devRow);
  card.append(controlsBox);

  // Available Models section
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

function renderActiveStudioPanels() {
  renderVisionModulePanel();
  renderStudioModulePanel("i2v");
  renderStudioModulePanel("inpaint");
}

function ensureAddonsAiGroup() {
  const tabBar = document.getElementById("ai-module-tabs");
  if (!tabBar) return null;
  let group = document.getElementById("ai-addons-group");
  if (!group) {
    group = document.createElement("div");
    group.id = "ai-addons-group";
    group.className = "ai-game-group";
    group.dataset.aiGameGroup = "addons";
    const head = document.createElement("div");
    head.className = "ai-game-group-head";
    const label = document.createElement("span");
    label.className = "ai-game-group-label";
    label.textContent = "Add-ons";
    head.append(label);
    const tabs = document.createElement("div");
    tabs.id = "ai-addons-group-tabs";
    tabs.className = "ai-game-group-tabs";
    group.append(head, tabs);
    tabBar.append(group);
  }
  return group;
}

function removeAddonsAiGroupIfEmpty() {
  if (addonAiModules.size > 0) return;
  document.getElementById("ai-addons-group")?.remove();
}

function registerAddonAiModule({
  id,
  addonId,
  boardId = null,
  title,
  subtitle = "",
  scopeLabel = "Cloud",
  scopeKind = "cloud",
  usesSharedModelAccess = true,
  moduleUrl = null,
  mount = null,
} = {}) {
  if (!id || AI_MODULES.some(m => m.id === id)) return false;
  if (addonAiModules.has(id)) {
    const existing = addonAiModules.get(id);
    if (existing.moduleUrl === moduleUrl && existing.addonId === addonId) {
      return true;
    }
    unregisterAddonAiModule(id);
  }

  const group = ensureAddonsAiGroup();
  const tabsWrap = group?.querySelector("#ai-addons-group-tabs");
  const pageBody = document.querySelector("#ai-settings-page .ai-page-body");
  if (!tabsWrap || !pageBody) return false;

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "ai-module-tab-btn";
  btn.dataset.aiModule = id;
  btn.dataset.aiAddonId = addonId || id;
  btn.setAttribute("role", "tab");
  btn.setAttribute("aria-selected", "false");

  const titleSpan = document.createElement("span");
  titleSpan.className = "ai-module-tab-title";
  titleSpan.textContent = title || addonId || id;
  const subSpan = document.createElement("span");
  subSpan.className = "ai-module-tab-sub";
  subSpan.textContent = subtitle || "";
  const pill = document.createElement("span");
  const pillClass = scopeKind === "gpu" ? "is-gpu" : (scopeKind === "local" ? "is-local" : "is-cloud");
  pill.className = `ai-scope-pill ${pillClass}`;
  pill.textContent = scopeLabel || (scopeKind === "gpu" ? "Runs on your GPU" : (scopeKind === "local" ? "Local · GPU / CPU" : "Cloud"));
  btn.append(titleSpan, subSpan, pill);
  btn.addEventListener("click", () => setActiveAiModule(id));
  tabsWrap.append(btn);

  const panel = document.createElement("section");
  panel.id = `ai-module-panel-${id}`;
  panel.className = "ai-module-panel addon-ai-module-panel";
  panel.dataset.aiModulePanel = id;
  panel.dataset.aiAddonId = addonId || id;
  panel.hidden = true;
  pageBody.append(panel);

  addonAiModules.set(id, {
    id,
    addonId: addonId || id,
    boardId: boardId ? String(boardId).trim().toLowerCase() : null,
    title: title || addonId || id,
    subtitle,
    scopeLabel,
    scopeKind,
    usesSharedModelAccess: usesSharedModelAccess !== false,
    moduleUrl,
    mountFn: typeof mount === "function" ? mount : null,
    tabBtn: btn,
    panelEl: panel,
    mounted: false,
    loading: false,
    cleanup: null,
    providerSlotEl: null,
  });
  return true;
}

function unregisterAddonAiModule(id) {
  const rec = addonAiModules.get(id);
  if (!rec) return false;
  addonAiModules.delete(id);
  if (rec.providerSlotEl) {
    window.TT_BEAMER_AI_ACCESS?.restoreDefaultSlot?.();
    rec.providerSlotEl = null;
  }
  try {
    if (typeof rec.cleanup === "function") void rec.cleanup();
  } catch (err) {
    console.warn(`[ai-studio-settings] cleanup failed for add-on AI tab '${id}':`, err?.message || err);
  }
  rec.tabBtn?.remove();
  rec.panelEl?.remove();
  removeAddonsAiGroupIfEmpty();
  if (activeModule === id) {
    setActiveAiModule("xeno");
  }
  return true;
}

async function ensureAddonAiModuleMounted(rec) {
  if (!rec || rec.mounted || rec.loading) return;
  rec.loading = true;
  try {
    let cleanup = null;
    if (typeof rec.mountFn === "function") {
      const res = await rec.mountFn(rec.panelEl, {
        registerProviderSlot: (slotEl) => {
          rec.providerSlotEl = slotEl || null;
          if (activeModule === rec.id && slotEl) {
            window.TT_BEAMER_AI_ACCESS?.mountProviderSetup?.(slotEl);
          }
        },
      });
      cleanup = typeof res === "function" ? res : (typeof res?.unmount === "function" ? () => res.unmount() : null);
    }
    if (!addonAiModules.has(rec.id)) {
      try { await cleanup?.(); } catch {}
      return;
    }
    rec.cleanup = cleanup;
    rec.mounted = true;
    if (activeModule === rec.id && rec.providerSlotEl) {
      window.TT_BEAMER_AI_ACCESS?.mountProviderSetup?.(rec.providerSlotEl);
    }
  } catch (err) {
    console.error(`[ai-studio-settings] Failed to mount add-on AI tab '${rec.id}':`, err);
    if (rec.panelEl) {
      const p = document.createElement("p");
      p.className = "settings-hint";
      p.textContent = `Could not load ${rec.title}: ${err?.message || err}`;
      rec.panelEl.replaceChildren(p);
    }
  } finally {
    rec.loading = false;
  }
}

function setActiveAiModule(modId) {
  const isBuiltin = modId === "xeno" || modId === "vision" || modId === "i2v" || modId === "inpaint";
  const addonRec = !isBuiltin ? addonAiModules.get(modId) || null : null;
  const valid = isBuiltin ? modId : (addonRec ? addonRec.id : "xeno");
  activeModule = valid;
  const tabBar = document.getElementById("ai-module-tabs");
  if (tabBar) {
    for (const btn of tabBar.querySelectorAll("button[data-ai-module]")) {
      const isOn = btn.dataset.aiModule === valid;
      btn.classList.toggle("active", isOn);
      btn.classList.toggle("is-active", isOn);
      btn.setAttribute("aria-selected", isOn ? "true" : "false");
    }
    const activeGroup = addonRec
      ? "addons"
      : ((valid === "xeno" || valid === "vision") ? "boardgames" : "wargames");
    for (const grp of tabBar.querySelectorAll(".ai-game-group[data-ai-game-group]")) {
      grp.classList.toggle("is-active-group", grp.dataset.aiGameGroup === activeGroup);
    }
  }
  const panels = [
    ["xeno", document.getElementById("ai-module-panel-xeno")],
    ["vision", document.getElementById("ai-module-panel-vision")],
    ["i2v", document.getElementById("ai-module-panel-i2v")],
    ["inpaint", document.getElementById("ai-module-panel-inpaint")],
    ...[...addonAiModules.values()].map(rec => [rec.id, rec.panelEl]),
  ];
  for (const [id, el] of panels) {
    if (!el) continue;
    el.hidden = id !== valid;
  }
  // Shared AI Model Access slot management: move seamlessly between Nemesis and Add-on AI tabs
  if (addonRec) {
    if (addonRec.mounted && addonRec.providerSlotEl) {
      window.TT_BEAMER_AI_ACCESS?.mountProviderSetup?.(addonRec.providerSlotEl);
    } else if (!addonRec.mounted) {
      void ensureAddonAiModuleMounted(addonRec);
    }
  } else {
    window.TT_BEAMER_AI_ACCESS?.restoreDefaultSlot?.();
  }
  // Provider connection pill ("Connected · ...") appears on Nemesis AI Player and cloud add-on AI tabs!
  const topbarStatus = document.getElementById("ai-page-topbar-status");
  if (topbarStatus) {
    topbarStatus.hidden = !(valid === "xeno" || Boolean(addonRec?.usesSharedModelAccess));
  }
  if (valid === "vision") {
    if (!visionState.loaded && !visionState.loading) {
      void refreshVisionSettings({ quiet: false });
    } else {
      renderVisionModulePanel();
    }
  } else if (valid === "i2v" || valid === "inpaint") {
    if (!hwState.loaded && !hwState.loading) {
      void refreshAiHardware({ forceRefresh: false });
    }
    renderActiveStudioPanels();
  }
  syncVisionPoll();
}

function formatModelDiskBadge(model) {
  const raw = String(model?.diskLabel || "").trim();
  if (raw) return /disk/i.test(raw) ? raw : `${raw} Disk`;
  if (Number.isFinite(Number(model?.diskGb)) && Number(model.diskGb) > 0) {
    return `~${Math.round(Number(model.diskGb))} GB Disk`;
  }
  return "";
}

function makeModelCard(model, { selectedId, onSelect, onInstall, onRemove }) {
  const hwKnown = Boolean(hwState.report);
  const compatible = hwKnown ? model.compatible !== false : true;
  const st = modelsState.status;
  const instMeta = st?.models?.[model.id] || null;
  const installed = Boolean(instMeta?.installed);
  const installingThis = Boolean(st?.installing && st?.targetModelId === model.id);
  const installingOther = Boolean(st?.installing && st?.targetModelId && st.targetModelId !== model.id);
  const isGated = Boolean(instMeta?.gated || model.hfLicenseUrl);
  const isSel = compatible && selectedId === model.id;

  const card = document.createElement("div");
  card.setAttribute("role", "group");
  card.dataset.aiModelId = model.id;
  card.dataset.aiInstalled = installed ? "true" : "false";
  card.className = `ai-model-card${isSel ? " is-selected" : ""}${installed ? " is-installed" : ""}${!compatible ? " is-hw-incompatible" : ""}`;
  if (compatible) card.tabIndex = 0;
  if (!compatible && model.reason) card.title = model.reason;

  // Row 1: Title + Selected tag (left) | Explicit Installation Status Pill (right)
  const head = document.createElement("div");
  head.className = "ai-model-head";

  const titleWrap = document.createElement("div");
  titleWrap.className = "ai-model-title-wrap";
  const title = document.createElement("strong");
  title.textContent = model.name;
  titleWrap.append(title);
  if (isSel) {
    const selTag = document.createElement("span");
    selTag.className = "ai-model-badge is-selected-pill";
    selTag.textContent = "Selected";
    titleWrap.append(selTag);
  }

  const statusPill = document.createElement("span");
  statusPill.dataset.aiStatusPill = model.id;
  if (!compatible) {
    statusPill.className = "ai-model-badge is-warn";
    statusPill.textContent = "GPU too small";
  } else if (installingThis) {
    statusPill.className = "ai-model-badge is-installing";
    statusPill.textContent = `Installing ${st?.progress || 0}%…`;
  } else if (installed) {
    statusPill.className = "ai-model-badge is-ok";
    statusPill.textContent = "Installed";
  } else {
    statusPill.className = "ai-model-badge is-not-installed";
    statusPill.textContent = "Not installed";
  }
  head.append(titleWrap, statusPill);

  // Row 2: Prominent storage, VRAM, account & loop specs
  const specs = document.createElement("div");
  specs.className = "ai-model-specs";
  const diskText = formatModelDiskBadge(model);
  if (diskText) {
    const diskBadge = document.createElement("span");
    diskBadge.className = "ai-model-badge is-disk";
    diskBadge.dataset.aiDiskSpec = model.id;
    diskBadge.textContent = diskText;
    diskBadge.title = "Required free disk space for model weights";
    specs.append(diskBadge);
  }
  if (model.vramLabel) {
    const vramBadge = document.createElement("span");
    vramBadge.className = "ai-model-badge";
    vramBadge.textContent = model.vramLabel;
    specs.append(vramBadge);
  }
  const acctBadge = document.createElement("span");
  acctBadge.className = "ai-model-badge";
  acctBadge.textContent = isGated ? "Free HF Token" : "No account needed";
  specs.append(acctBadge);
  if (model.loopSupport) {
    const loopBadge = document.createElement("span");
    loopBadge.className = "ai-model-badge";
    loopBadge.textContent = model.loopSupport;
    specs.append(loopBadge);
  }

  // Row 3: Concise description (+ hardware reason if incompatible)
  const desc = document.createElement("p");
  desc.className = "ai-model-desc";
  desc.textContent = model.summary;

  // Row 4: Direct per-card actions (Install / Progress / Use / Remove)
  const actionsRow = document.createElement("div");
  actionsRow.className = "ai-model-card-actions";

  if (!compatible) {
    const blockedBtn = document.createElement("button");
    blockedBtn.type = "button";
    blockedBtn.className = "rd-btn rd-btn-ghost ai-card-action-btn";
    blockedBtn.disabled = true;
    blockedBtn.textContent = "GPU too small";
    if (model.reason) blockedBtn.title = model.reason;
    actionsRow.append(blockedBtn);
  } else if (installingThis) {
    const progBtn = document.createElement("button");
    progBtn.type = "button";
    progBtn.className = "rd-btn rd-btn-primary ai-card-action-btn";
    progBtn.dataset.openModelSetup = model.id;
    progBtn.textContent = `Installing (${st?.progress || 0}%) — View progress…`;
    progBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      onInstall(model.id);
    });
    actionsRow.append(progBtn);
  } else if (!installed) {
    const installBtn = document.createElement("button");
    installBtn.type = "button";
    installBtn.className = "rd-btn rd-btn-primary ai-card-action-btn";
    installBtn.dataset.openModelSetup = model.id;
    installBtn.dataset.installModelId = model.id;
    installBtn.disabled = installingOther;
    installBtn.textContent = "Install model…";
    if (installingOther) {
      installBtn.title = "Another AI model installation is currently running.";
    } else {
      installBtn.title = `Open guided setup wizard for ${model.simpleLabel || model.name} (${diskText || "local download"})`;
    }
    installBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (installingOther) return;
      onSelect(model.id);
      onInstall(model.id);
    });
    actionsRow.append(installBtn);
  } else {
    if (!isSel) {
      const useBtn = document.createElement("button");
      useBtn.type = "button";
      useBtn.className = "rd-btn rd-btn-primary ai-card-action-btn";
      useBtn.dataset.useModelId = model.id;
      useBtn.textContent = "Use model";
      useBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        onSelect(model.id);
      });
      actionsRow.append(useBtn);
    } else {
      const activeNote = document.createElement("span");
      activeNote.className = "ai-card-active-note";
      activeNote.textContent = "Active model";
      actionsRow.append(activeNote);
    }

    const rmBtn = document.createElement("button");
    rmBtn.type = "button";
    rmBtn.className = "rd-btn rd-btn-ghost is-danger ai-card-action-btn";
    rmBtn.dataset.removeModelId = model.id;
    rmBtn.textContent = "Remove";
    rmBtn.title = `Delete downloaded files for ${model.simpleLabel || model.name}`;
    rmBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      rmBtn.disabled = true;
      rmBtn.textContent = "Removing…";
      await onRemove(model.id);
    });
    actionsRow.append(rmBtn);
  }

  card.append(head, specs, desc);
  if (!compatible && model.reason) {
    const hwNote = document.createElement("p");
    hwNote.className = "ai-model-hw-note";
    hwNote.textContent = model.reason;
    card.append(hwNote);
  }
  card.append(actionsRow);

  card.addEventListener("click", () => {
    if (!compatible) return;
    onSelect(model.id);
  });
  card.addEventListener("keydown", (e) => {
    if (!compatible) return;
    if (e.target !== card) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onSelect(model.id);
    }
  });
  return card;
}

function renderStudioModulePanel(modKey) {
  const host = document.getElementById(`ai-module-panel-${modKey}`);
  if (!host) return;
  const isI2v = modKey === "i2v";
  const existingDrawer = document.getElementById(isI2v ? "ai-i2v-prompt-drawer" : "ai-inpaint-prompt-drawer");
  const keepPromptDrawerOpen = Boolean(existingDrawer?.open);

  host.replaceChildren();

  const rep = hwState.report;
  const modHw = rep?.modules?.[modKey] || null;
  const models = getModelsForModule(modKey);
  const hwBlocked = Boolean(rep && modHw && !modHw.compatible);

  const selectedId = isI2v ? prefs.i2vModel : prefs.inpaintModel;
  const selModel = models.find(m => m.id === selectedId) || models[0];
  const st = modelsState.status;
  const installedCount = models.filter(m => Boolean(st?.models?.[m.id]?.installed)).length;
  const selInstalled = Boolean(st?.models?.[selModel.id]?.installed);
  const installingMod = Boolean(st?.installing && models.some(m => m.id === st.targetModelId));

  // Clean 1-sentence plain-language intro
  const intro = document.createElement("p");
  intro.className = "ai-page-intro";
  intro.textContent = isI2v
    ? "Turn static battlemaps into smooth looping videos directly on your PC. Nothing is downloaded until you install a model below."
    : "Mark any area on a battlemap with a rectangle or brush and describe what to add or change. Everything runs locally on your PC.";

  // Compact GPU status banner
  const banner = document.createElement("div");
  banner.id = `ai-hw-banner-${modKey}`;
  banner.className = "ai-hw-banner";
  const infoCol = document.createElement("div");
  infoCol.className = "ai-hw-info";
  if (hwState.loading && !rep) {
    banner.classList.add("is-checking");
    infoCol.innerHTML = "<strong>Checking your graphics card…</strong>";
  } else if (rep) {
    banner.classList.add(hwBlocked ? "is-insufficient" : "is-ready");
    const t = document.createElement("strong");
    t.textContent = hwBlocked
      ? "Graphics card too small for this feature"
      : `Ready on ${rep.gpuName} (${rep.vramTotalGb.toFixed(0)} GB VRAM)`;
    const s = document.createElement("span");
    const isRecSel = selModel.id === (modHw?.recommendedModelId || models[0]?.id);
    s.textContent = hwBlocked
      ? (modHw?.reason || "Hardware requirements not met.")
      : `${isRecSel ? "Recommended model" : "Selected model"}: ${selModel.simpleLabel || selModel.name.split(" (")[0]} (${formatModelDiskBadge(selModel) || "~15 GB Disk"})`;
    infoCol.append(t, s);
  } else {
    banner.classList.add("is-insufficient");
    infoCol.innerHTML = `<strong>Could not check graphics card</strong><span>${hwState.error || ""}</span>`;
  }
  const recheckBtn = document.createElement("button");
  recheckBtn.type = "button";
  recheckBtn.className = "rd-btn rd-btn-ghost ai-hw-recheck-btn";
  recheckBtn.textContent = hwState.loading ? "Checking…" : "Re-check";
  recheckBtn.disabled = hwState.loading;
  recheckBtn.addEventListener("click", () => void refreshAiHardware({ forceRefresh: true }));
  banner.append(infoCol, recheckBtn);

  // Single beginner-friendly Hero Card
  const card = document.createElement("section");
  card.className = "ai-studio-card ai-simple-hero";

  const headRow = document.createElement("div");
  headRow.className = "ai-simple-hero-head";
  const h2 = document.createElement("h2");
  h2.textContent = isI2v ? "Battlemap Video Animator" : "Battlemap AI Editor";

  const headRight = document.createElement("div");
  headRight.className = "ai-simple-hero-head-actions";
  const statusPill = document.createElement("span");
  statusPill.className = `ai-model-badge${hwBlocked ? " is-warn" : (installingMod ? " is-installing" : (installedCount > 0 ? " is-ok" : " is-not-installed"))}`;
  if (hwBlocked) {
    statusPill.textContent = "Unavailable";
  } else if (installingMod) {
    statusPill.dataset.aiStatusPill = st.targetModelId;
    statusPill.textContent = `Installing ${st.progress || 0}%…`;
  } else if (installedCount > 0) {
    statusPill.textContent = `${installedCount} of ${models.length} installed`;
  } else {
    statusPill.textContent = "No model installed";
  }
  headRight.append(statusPill);

  if (!isI2v) {
    const openEditorBtn = document.createElement("button");
    openEditorBtn.id = "ai-open-battlemap-editor-btn";
    openEditorBtn.type = "button";
    openEditorBtn.className = "rd-btn rd-btn-ghost ai-card-action-btn";
    openEditorBtn.textContent = "Open Battlemap Editor →";
    openEditorBtn.addEventListener("click", () => {
      window.TT_BEAMER_BATTLEMAP_EDITOR?.openActiveOrLibrary?.();
    });
    headRight.append(openEditorBtn);
  }
  headRow.append(h2, headRight);

  const optInRow = document.createElement("label");
  optInRow.className = `ai-optin-row${hwBlocked ? " is-hw-incompatible" : ""}`;
  if (hwBlocked) optInRow.title = modHw?.reason || "Hardware requirements not met.";
  const chk = document.createElement("input");
  chk.id = isI2v ? "ai-i2v-enable-toggle" : "ai-inpaint-enable-toggle";
  chk.type = "checkbox";
  chk.disabled = hwBlocked;
  chk.checked = !hwBlocked && Boolean(isI2v ? prefs.i2vEnabled : prefs.inpaintEnabled);
  chk.addEventListener("change", () => {
    if (hwBlocked) return;
    if (isI2v) prefs.i2vEnabled = chk.checked;
    else prefs.inpaintEnabled = chk.checked;
    savePrefs(prefs);
    renderStudioModulePanel(modKey);
    window.dispatchEvent(new CustomEvent("tt-beamer:ai-prefs-updated", { detail: { prefs: { ...prefs } } }));
    if (chk.checked && !selInstalled && installedCount === 0) {
      openLocalModelInstallDialog(selModel.id);
    }
  });
  const optText = document.createElement("span");
  optText.innerHTML = hwBlocked
    ? `<strong>Enable ${isI2v ? "Video Animator" : "AI Map Editor"}</strong><small class="ai-hw-warn-text">${modHw?.reason || "Graphics card too small."}</small>`
    : (installedCount > 0
      ? `<strong>Enable ${isI2v ? "Video Animator" : "AI Map Editor"}</strong><small>${installedCount} local model${installedCount === 1 ? "" : "s"} installed and ready on this PC</small>`
      : `<strong>Enable ${isI2v ? "Video Animator" : "AI Map Editor"}</strong><small>Install any model below to start using this feature locally</small>`);
  optInRow.append(chk, optText);

  // Model selection is a primary setting — every card shows Installed/Not installed, disk size & direct Install button!
  const modelSection = document.createElement("div");
  modelSection.id = `ai-${modKey}-models-section`;
  modelSection.className = "ai-models-section";
  const modelHead = document.createElement("div");
  modelHead.className = "ai-models-section-head";
  const modelTitle = document.createElement("span");
  modelTitle.className = "ai-models-section-label";
  modelTitle.textContent = "AI Models";
  const modelHint = document.createElement("span");
  modelHint.className = "ai-models-section-hint";
  modelHint.textContent = "Required disk space & install status per model";
  modelHead.append(modelTitle, modelHint);

  const modelList = document.createElement("div");
  modelList.className = "ai-model-list";
  const selectModel = (id) => {
    if (isI2v) prefs.i2vModel = id;
    else prefs.inpaintModel = id;
    savePrefs(prefs);
    renderStudioModulePanel(modKey);
    window.dispatchEvent(new CustomEvent("tt-beamer:ai-prefs-updated", { detail: { prefs: { ...prefs } } }));
  };
  const removeModel = async (id) => {
    await fetch("/api/platform/ai/models", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ modelId: id }),
    });
    await refreshModelInstallStatus();
  };
  for (const m of models) {
    modelList.append(makeModelCard(m, {
      selectedId,
      onSelect: selectModel,
      onInstall: (id) => openLocalModelInstallDialog(id),
      onRemove: removeModel,
    }));
  }
  modelSection.append(modelHead, modelList);

  // Performance & Quantization settings (clearly tied to the currently selected model!)
  const quantOpts = buildFallbackQuantOptions(selModel, rep);
  const currentQuantId = isI2v ? (prefs.i2vQuantization || "auto") : (prefs.inpaintQuantization || "auto");
  const activeQuant = quantOpts.find(o => o.id === currentQuantId) || quantOpts[0];
  const recQuantId = selModel?.recommendedQuantization || activeQuant?.resolvedId || "nf4";
  const recQuantObj = quantOpts.find(o => o.id === recQuantId) || quantOpts[1] || quantOpts[0];

  const perfBox = document.createElement("div");
  perfBox.className = "ai-perf-settings-box";

  const perfTitle = document.createElement("div");
  perfTitle.className = "ai-perf-settings-head";
  perfTitle.textContent = `Runtime settings · ${selModel.simpleLabel || selModel.name.split(" (")[0]}`;
  perfBox.append(perfTitle);

  const quantField = document.createElement("label");
  quantField.className = `ai-studio-field${hwBlocked ? " is-hw-incompatible" : ""}`;
  const quantLbl = document.createElement("span");
  quantLbl.textContent = "Quantization (VRAM & Speed)";
  const quantSel = document.createElement("select");
  quantSel.id = isI2v ? "ai-i2v-quantization" : "ai-inpaint-quantization";
  quantSel.disabled = hwBlocked;
  const vramShort = rep?.gpuDetected ? `${rep.vramTotalGb.toFixed(0)} GB` : "";
  for (const opt of quantOpts) {
    let text = opt.id === "auto"
      ? `${opt.label} — Recommended`
      : `${opt.label} · ~${opt.vramGb} GB VRAM`;
    if (opt.id !== "auto" && opt.exceedsVram && vramShort) {
      text += ` (Exceeds ${vramShort} VRAM)`;
    } else if (opt.id !== "auto" && opt.recommended) {
      text += " (Best fit)";
    }
    const oEl = new Option(text, opt.id, opt.id === currentQuantId, opt.id === currentQuantId);
    if (opt.exceedsVram) oEl.dataset.exceedsVram = "true";
    quantSel.add(oEl);
  }
  quantSel.addEventListener("change", () => {
    const val = quantSel.value;
    if (isI2v) prefs.i2vQuantization = val;
    else prefs.inpaintQuantization = val;
    savePrefs(prefs);
    renderStudioModulePanel(modKey);
    window.dispatchEvent(new CustomEvent("tt-beamer:ai-prefs-updated", { detail: { prefs: { ...prefs } } }));
  });
  quantField.append(quantLbl, quantSel);
  perfBox.append(quantField);

  // Live VRAM fit confirmation OR explicit warning when selected quantization exceeds measured VRAM!
  const vramNotice = document.createElement("div");
  vramNotice.id = isI2v ? "ai-i2v-quant-vram-notice" : "ai-inpaint-quant-vram-notice";
  if (rep?.gpuDetected && activeQuant) {
    if (activeQuant.exceedsVram) {
      vramNotice.className = `ai-vram-warning-box${activeQuant.severeOverflow ? " is-severe" : ""}`;
      vramNotice.dataset.vramWarning = "true";
      const wBody = document.createElement("div");
      wBody.className = "ai-vram-warning-copy";
      const wTitle = document.createElement("strong");
      wTitle.textContent = `Warning: Exceeds measured VRAM (${rep.vramTotalGb.toFixed(1)} GB on ${rep.gpuName})`;
      const wText = document.createElement("span");
      wText.textContent = activeQuant.warning || `Needs ~${activeQuant.vramGb} GB VRAM.`;
      wBody.append(wTitle, wText);
      vramNotice.append(wBody);
      if (activeQuant.id !== "auto" && recQuantObj && !recQuantObj.exceedsVram) {
        const fixBtn = document.createElement("button");
        fixBtn.type = "button";
        fixBtn.className = "rd-btn rd-btn-ghost bm-mini-btn ai-vram-fix-btn";
        fixBtn.textContent = `Use ${recQuantObj.shortLabel}`;
        fixBtn.addEventListener("click", () => {
          if (isI2v) prefs.i2vQuantization = "auto";
          else prefs.inpaintQuantization = "auto";
          savePrefs(prefs);
          renderStudioModulePanel(modKey);
          window.dispatchEvent(new CustomEvent("tt-beamer:ai-prefs-updated", { detail: { prefs: { ...prefs } } }));
        });
        vramNotice.append(fixBtn);
      }
    } else {
      vramNotice.className = "ai-vram-fit-note";
      vramNotice.dataset.vramWarning = "false";
      vramNotice.textContent = `Fits inside your ${rep.vramTotalGb.toFixed(0)} GB GPU (~${activeQuant.vramGb} GB VRAM) — full GPU speed without RAM swap.`;
    }
  } else {
    vramNotice.hidden = true;
  }
  perfBox.append(vramNotice);

  // Speed / Quality preset selector for Battlemap AI (Draft / Balanced / High Detail)
  if (!isI2v) {
    const speedField = document.createElement("label");
    speedField.className = `ai-studio-field${hwBlocked ? " is-hw-incompatible" : ""}`;
    const speedLbl = document.createElement("span");
    speedLbl.textContent = "Detail & Speed Preset";
    const speedSel = document.createElement("select");
    speedSel.id = "ai-inpaint-speed-mode";
    speedSel.disabled = hwBlocked;
    for (const sm of INPAINT_SPEED_MODES) {
      speedSel.add(new Option(sm.label, sm.id, sm.id === prefs.inpaintSpeedMode, sm.id === prefs.inpaintSpeedMode));
    }
    speedSel.addEventListener("change", () => {
      prefs.inpaintSpeedMode = speedSel.value;
      savePrefs(prefs);
      renderStudioModulePanel(modKey);
      window.dispatchEvent(new CustomEvent("tt-beamer:ai-prefs-updated", { detail: { prefs: { ...prefs } } }));
    });
    speedField.append(speedLbl, speedSel);
    perfBox.append(speedField);

    const activeSpeed = INPAINT_SPEED_MODES.find(s => s.id === prefs.inpaintSpeedMode) || INPAINT_SPEED_MODES[0];
    const speedHint = document.createElement("div");
    speedHint.className = "ai-speed-hint";
    speedHint.textContent = activeSpeed.desc;
    perfBox.append(speedHint);
  }

  if (isI2v) {
    const stratField = document.createElement("label");
    stratField.className = `ai-studio-field${hwBlocked ? " is-hw-incompatible" : ""}`;
    const stratLbl = document.createElement("span");
    stratLbl.textContent = "Loop mode";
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
    perfBox.append(stratField);
  }

  // Collapsible System & Negative Prompt customization drawer (optional power-user controls, 1-click Reset!)
  const promptDrawer = document.createElement("details");
  promptDrawer.id = isI2v ? "ai-i2v-prompt-drawer" : "ai-inpaint-prompt-drawer";
  promptDrawer.className = "ai-prompt-settings-drawer";
  promptDrawer.open = keepPromptDrawerOpen;
  const drawerFields = isI2v
    ? [
      { key: "i2vSystemPrompt", id: "ai-i2v-system-prompt", label: "System prompt template", hint: "Use {prompt} where your motion description is inserted.", rows: 3 },
      { key: "i2vNegativePrompt", id: "ai-i2v-negative-prompt", label: "Negative prompt", hint: "Elements the video model should avoid generating.", rows: 3 },
    ]
    : [
      { key: "inpaintSystemPrompt", id: "ai-inpaint-system-prompt", label: "Inpaint system prompt", hint: "Use {prompt} for your edit text and {tint} for the mask guide color.", rows: 4 },
      { key: "inpaintNegativePrompt", id: "ai-inpaint-negative-prompt", label: "Inpaint negative prompt", hint: "Applied by models with negative CFG (e.g. Qwen High Detail).", rows: 2 },
      { key: "generateSystemPrompt", id: "ai-generate-system-prompt", label: "Create-from-prompt system prompt", hint: "Use {prompt} where your battlemap description is inserted.", rows: 3 },
      { key: "generateNegativePrompt", id: "ai-generate-negative-prompt", label: "Create-from-prompt negative prompt", hint: "Applied by models with negative CFG.", rows: 2 },
    ];
  const hasAnyCustomPrompt = () => drawerFields.some(f => Boolean(String(prefs[f.key] || "").trim()));

  const summary = document.createElement("summary");
  summary.className = "ai-prompt-drawer-summary";
  const sumTitle = document.createElement("span");
  sumTitle.textContent = "System & Negative Prompts (Optional)";
  const customBadge = document.createElement("span");
  customBadge.className = "ai-model-badge is-selected-pill";
  customBadge.textContent = "Customized";
  customBadge.hidden = !hasAnyCustomPrompt();
  summary.append(sumTitle, customBadge);

  const drawerBody = document.createElement("div");
  drawerBody.className = "ai-prompt-drawer-body";
  const fieldInputs = [];
  for (const f of drawerFields) {
    const fld = document.createElement("label");
    fld.className = "ai-studio-field";
    const lbl = document.createElement("span");
    lbl.textContent = f.label;
    const ta = document.createElement("textarea");
    ta.id = f.id;
    ta.className = "ai-prompt-textarea";
    ta.rows = f.rows;
    ta.value = String(prefs[f.key] || "").trim() || DEFAULT_AI_PROMPTS[f.key] || "";
    ta.placeholder = DEFAULT_AI_PROMPTS[f.key] || "";
    const commitField = () => {
      const val = ta.value.trim();
      prefs[f.key] = (val && val !== DEFAULT_AI_PROMPTS[f.key]) ? val : "";
      savePrefs(prefs);
      customBadge.hidden = !hasAnyCustomPrompt();
    };
    ta.addEventListener("input", commitField);
    ta.addEventListener("change", () => {
      commitField();
      window.dispatchEvent(new CustomEvent("tt-beamer:ai-prefs-updated", { detail: { prefs: { ...prefs } } }));
    });
    const hint = document.createElement("small");
    hint.className = "ai-speed-hint";
    hint.textContent = f.hint;
    fld.append(lbl, ta, hint);
    drawerBody.append(fld);
    fieldInputs.push({ f, ta });
  }

  const resetRow = document.createElement("div");
  resetRow.className = "ai-prompt-drawer-actions";
  const resetBtn = document.createElement("button");
  resetBtn.id = isI2v ? "ai-i2v-prompts-reset" : "ai-inpaint-prompts-reset";
  resetBtn.type = "button";
  resetBtn.className = "rd-btn rd-btn-ghost ai-card-action-btn";
  resetBtn.textContent = "Reset to defaults";
  resetBtn.addEventListener("click", () => {
    for (const { f, ta } of fieldInputs) {
      prefs[f.key] = "";
      ta.value = DEFAULT_AI_PROMPTS[f.key] || "";
    }
    savePrefs(prefs);
    customBadge.hidden = true;
    window.dispatchEvent(new CustomEvent("tt-beamer:ai-prefs-updated", { detail: { prefs: { ...prefs } } }));
  });
  resetRow.append(resetBtn);
  drawerBody.append(resetRow);

  promptDrawer.append(summary, drawerBody);
  perfBox.append(promptDrawer);

  card.append(headRow, optInRow, modelSection, perfBox);
  host.append(intro, banner, card);
}

let explicitModuleOpenPending = false;

function openAiSettingsPage(moduleKey = "inpaint") {
  explicitModuleOpenPending = Boolean(
    moduleKey && (AI_MODULES.some((m) => m.id === moduleKey) || addonAiModules.has(moduleKey)),
  );
  window.TT_BEAMER_BATTLEMAP_EDITOR?.close?.();
  document.getElementById("bm-modal-close-btn")?.click?.();
  const openSettingsBtn = document.getElementById("open-settings-view");
  const aiSubtabBtn = document.getElementById("settings-subtab-ai");
  openSettingsBtn?.click();
  aiSubtabBtn?.click();
  setActiveAiModule(moduleKey || "inpaint");
}

function getI2vCapabilitySummary() {
  const hw = hwState.report || null;
  const st = modelsState.status || null;
  const modHw = hw?.modules?.i2v || null;
  const hwBlocked = Boolean(hw && modHw && !modHw.compatible);
  const hwReason = modHw?.reason || "Hardware requirements not met.";
  const allModels = getModelsForModule("i2v");
  const installedMap = st?.models || {};
  const installedModels = allModels.filter(m => Boolean(installedMap[m.id]?.installed));
  const enabled = Boolean(prefs.i2vEnabled);
  const aiReady = enabled && !hwBlocked && installedModels.length > 0;
  const i2vIds = allModels.map(m => m.id);
  const installing = Boolean(st?.installing && i2vIds.includes(st?.targetModelId));
  const installPct = Number(st?.progress) || 0;
  let disabledReason = "";
  if (!enabled) {
    disabledReason = "Battlemap Video Animator is disabled — enable it under Settings → AI.";
  } else if (hwBlocked) {
    disabledReason = hwReason;
  } else if (installing) {
    disabledReason = `Video AI model setup is currently running (${installPct}%).`;
  } else if (!installedModels.length) {
    disabledReason = "No local Video AI model installed yet — open Settings → AI → Battlemap Animator (Video) to install one.";
  }
  return {
    enabled,
    hwLoaded: Boolean(hw),
    hwBlocked,
    hwReason,
    installedModels,
    allModels,
    aiReady,
    installing,
    installPct,
    disabledReason,
  };
}

function getInpaintCapabilitySummary() {
  const hw = hwState.report || null;
  const st = modelsState.status || null;
  const modHw = hw?.modules?.inpaint || null;
  const hwBlocked = Boolean(hw && modHw && !modHw.compatible);
  const hwReason = modHw?.reason || "Hardware requirements not met.";
  const allModels = getModelsForModule("inpaint");
  const installedMap = st?.models || {};
  const installedModels = allModels.filter(m => Boolean(installedMap[m.id]?.installed));
  const aiReady = !hwBlocked && installedModels.length > 0;
  const inpaintIds = allModels.map(m => m.id);
  const installing = Boolean(st?.installing && inpaintIds.includes(st?.targetModelId));
  const installPct = Number(st?.progress) || 0;
  let disabledReason = "";
  if (hwBlocked) {
    disabledReason = hwReason;
  } else if (installing) {
    disabledReason = `AI model setup is currently running (${installPct}%).`;
  } else if (!aiReady) {
    disabledReason = "AI Battlemap features are not set up yet — open Settings → AI to install a local model.";
  }
  return {
    hwLoaded: Boolean(hw),
    hwBlocked,
    hwReason,
    installedModels,
    allModels,
    aiReady,
    installing,
    installPct,
    disabledReason,
  };
}

function getQuantizationInfo(modKey = "inpaint", modelId = null) {
  const isI2v = modKey === "i2v";
  const models = getModelsForModule(modKey);
  const id = modelId || (isI2v ? prefs.i2vModel : prefs.inpaintModel);
  const model = models.find(m => m.id === id) || models[0];
  const opts = buildFallbackQuantOptions(model, hwState.report);
  const selectedId = isI2v ? (prefs.i2vQuantization || "auto") : (prefs.inpaintQuantization || "auto");
  const selected = opts.find(o => o.id === selectedId) || opts[0];
  return {
    modelId: model?.id || id,
    quantization: selectedId,
    resolvedQuantization: selected?.resolvedId || selectedId,
    option: selected,
    options: opts,
    speedMode: prefs.inpaintSpeedMode || "fast",
  };
}

function getPromptTemplates() {
  const keys = Object.keys(DEFAULT_AI_PROMPTS);
  const active = {};
  const custom = {};
  for (const k of keys) {
    const val = String(prefs[k] || "").trim();
    custom[k] = val;
    active[k] = val || DEFAULT_AI_PROMPTS[k];
  }
  return {
    defaults: { ...DEFAULT_AI_PROMPTS },
    custom,
    active,
  };
}

function setPref(key, value, { silent = false } = {}) {
  if (!(key in prefs)) return;
  prefs[key] = value;
  savePrefs(prefs);
  renderActiveStudioPanels();
  if (!silent) {
    window.dispatchEvent(new CustomEvent("tt-beamer:ai-prefs-updated", { detail: { prefs: { ...prefs } } }));
  }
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
      const wasExplicit = explicitModuleOpenPending;
      explicitModuleOpenPending = false;
      const boardVal = String(document.getElementById("board-select")?.value || "").trim().toLowerCase();
      const isNemesisBoard = boardVal.startsWith("nemesis") || boardVal.includes("lockdown");
      const matchingAddonAi = !wasExplicit && boardVal
        ? [...addonAiModules.values()].find(m => m.boardId === boardVal || m.addonId === boardVal) || null
        : null;
      if (matchingAddonAi) {
        setActiveAiModule(matchingAddonAi.id);
      } else if (!wasExplicit && boardVal === "wargame" && (activeModule === "xeno" || activeModule === "vision" || addonAiModules.has(activeModule))) {
        setActiveAiModule("i2v");
      } else if (!wasExplicit && isNemesisBoard && activeModule !== "xeno" && activeModule !== "vision") {
        setActiveAiModule("xeno");
      } else {
        setActiveAiModule(activeModule);
      }
      if (!hwState.loaded && !hwState.loading) {
        void refreshAiHardware({ forceRefresh: false });
      }
      if (!visionState.loaded && !visionState.loading) {
        void refreshVisionSettings({ quiet: true });
      }
    }
    syncVisionPoll();
  });
  if (document.body) {
    mo.observe(document.body, { attributes: true, attributeFilter: ["data-ai-settings-open"] });
  }
  renderActiveStudioPanels();
  void refreshAiHardware({ forceRefresh: false });
  void refreshVisionSettings({ quiet: true });
}

if (typeof window !== "undefined") {
  window.TT_BEAMER_AI_STUDIO_SETTINGS = {
    setActiveAiModule,
    getActiveAiModule: () => activeModule,
    registerAddonAiModule,
    unregisterAddonAiModule,
    getRegisteredAddonAiModules: () => [...addonAiModules.keys()],
    refreshAiHardware,
    refreshModelInstallStatus,
    refreshVisionSettings,
    saveVisionConfig,
    openLocalModelInstallDialog,
    openAiSettingsPage,
    getI2vCapabilitySummary,
    getInpaintCapabilitySummary,
    formatEtaBadge,
    getHardwareReport: () => hwState.report,
    getModelsStatus: () => modelsState.status,
    getVisionSettings: () => visionState.data,
    getPrefs: () => ({ ...prefs }),
    getPromptTemplates,
    setPref,
    getQuantizationInfo,
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", bootAiStudioSettings);
  else bootAiStudioSettings();
}

export { setActiveAiModule, refreshAiHardware, openLocalModelInstallDialog };
