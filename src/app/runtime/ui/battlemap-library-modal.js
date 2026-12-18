// Full-featured Tile Battlemap Library & Online Discovery Modal.
// Supports:
//   - "My Library": visual tile grid, categories (+ custom categories), favorites,
//     search, media type filter, multi-option sorting, drag & drop upload, inline
//     metadata editing, safe 2-step delete, and 1-click projection.
//   - "Discover Online": live browsing & 1-click download from Dyson Logos,
//     Dice Grimorium, custom JSON/GitHub catalogs, direct URL import, and portals.

import {
  BATTLEMAP_SORT_OPTIONS,
  DEFAULT_BATTLEMAP_CATEGORIES,
  EXTERNAL_PORTAL_LINKS,
  filterAndSortBattlemaps,
  formatFileSize,
  getVersionRootId,
  getVersionsForItem,
} from "../../lib/domain/battlemap-library.js";

const PREF_SORT_KEY = "tt-beamer.battlemap.sort.v1";

function loadSavedSort() {
  try {
    const val = window.localStorage?.getItem(PREF_SORT_KEY);
    if (val && BATTLEMAP_SORT_OPTIONS.some(o => o.id === val)) return val;
  } catch { /* ignore */ }
  return "recent-used";
}

function saveSort(sortId) {
  try { window.localStorage?.setItem(PREF_SORT_KEY, sortId); } catch { /* ignore */ }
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

function createSvgIcon(pathMarkup, size = 16) {
  const span = document.createElement("span");
  span.className = "bm-inline-icon";
  span.setAttribute("aria-hidden", "true");
  span.innerHTML = `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${pathMarkup}</svg>`;
  return span;
}

const ICONS = Object.freeze({
  grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  upload: '<path d="M12 16V4m0 0-4 4m4-4 4 4"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>',
  download: '<path d="M12 4v12m0 0-4-4m4 4 4-4"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  starFilled: '<polygon points="12 2 15.1 8.3 22 9.3 17 14.1 18.2 21 12 17.7 5.8 21 7 14.1 2 9.3 8.9 8.3 12 2" fill="currentColor"/>',
  starOutline: '<polygon points="12 2 15.1 8.3 22 9.3 17 14.1 18.2 21 12 17.7 5.8 21 7 14.1 2 9.3 8.9 8.3 12 2"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  trash: '<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/>',
  video: '<rect x="2" y="6" width="14" height="12" rx="2"/><path d="m16 10 6-3v10l-6-3z"/>',
  external: '<path d="M14 3h7v7M10 14 21 3M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  imagePlus: '<rect x="3" y="5" width="14" height="14" rx="2"/><circle cx="7.5" cy="9.5" r="1.25"/><path d="m3 16 3.5-3.5 3 3 2.2-2.2L17 18"/><path d="M20 3v6M17 6h6"/>',
  brushEdit: '<path d="M18.37 2.63a2.12 2.12 0 0 1 3 3L14 13l-4 1 1-4Z"/><path d="M9 14.5A3.5 3.5 0 0 0 5.5 18c0 1.2-.5 2-1.5 2.5 1.5.8 3.5.8 5 0a3.5 3.5 0 0 0 2-3.2"/><path d="M4 4h4M6 2v4"/>',
  filmAnimate: '<rect x="2" y="4" width="20" height="16" rx="2.5"/><path d="M7 4v16M17 4v16M2 9h5M2 15h5M17 9h5M17 15h5"/><polygon points="10.5 9.2 15 12 10.5 14.8" fill="currentColor" stroke="none"/>',
  layers: '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 12 12 17 22 12"/><polyline points="2 17 12 22 22 17"/>',
});

function createLocalAiBadge(text = "Local", { header = false } = {}) {
  const badge = document.createElement("span");
  badge.className = header ? "bm-local-badge is-header" : "bm-local-badge";
  badge.textContent = text;
  badge.title = "Runs 100% locally on your own computer (free & offline — no paid cloud service)";
  return badge;
}

const ANIMATE_PROMPT_SUGGESTIONS = Object.freeze([
  { label: "Wind in Trees", prompt: "Gentle steady breeze softly sways the existing tree canopies and rustles leaves back and forth while ambient lighting stays completely even" },
  { label: "Torchlight & Mist", prompt: "Warm torchlight gently flickers near existing braziers while soft translucent mist curls slowly across the floor" },
  { label: "Rippling Water", prompt: "Smooth natural ripples and shimmering light reflections flow steadily across existing water surfaces while nearby grass sways softly" },
  { label: "Drifting Snow & Fog", prompt: "Fine snowflakes and subtle cold mist drift lazily across the scene on a gentle winter breeze" },
]);

const ANIMATE_DURATION_OPTIONS = Object.freeze([
  { sec: 3, label: "~3s (Fast)" },
  { sec: 4, label: "~4s (Standard)" },
  { sec: 5, label: "~5s (Longer)" },
]);

const GENERATE_PROMPT_SUGGESTIONS = Object.freeze([
  "Sunlit forest clearing with mossy ancient stone ruins and a winding dirt path",
  "Torchlit stone dungeon crossroads with iron floor grates and cracked flagstones",
  "Cozy medieval wooden tavern interior with oak tables, bar counter, and stone hearth",
  "Weathered arched stone bridge crossing a rocky river gorge with pine trees",
  "Frozen alpine pass with deep snowdrifts, jagged ice fissures, and a collapsed sled",
  "Desert canyon oasis with palm trees, clear turquoise pool, and canvas camp tents",
]);

const GENERATE_ASPECT_OPTIONS = Object.freeze([
  { id: "16:9", label: "16:9 Widescreen (1280×720)" },
  { id: "4:3", label: "4:3 Tabletop (1152×864)" },
  { id: "1:1", label: "1:1 Square (1024×1024)" },
  { id: "3:4", label: "3:4 Portrait (864×1152)" },
  { id: "9:16", label: "9:16 Tall (720×1280)" },
]);

function formatAiModelDisplayName(modelId) {
  if (modelId === "flux2-klein-4b") return "FLUX.2 Klein 4B";
  if (modelId === "flux2-klein-9b") return "FLUX.2 Klein 9B";
  if (modelId === "qwen-image-edit-2511") return "Qwen-Image-Edit 2511";
  if (modelId === "ltx-video-distilled") return "LTX-Video 0.9.5";
  if (modelId === "wan22-ti2v-5b") return "Wan 2.2 TI2V-5B";
  if (modelId === "wan21-flf2v-14b-fp8") return "Wan 2.2 I2V-A14B";
  return typeof modelId === "string" && modelId.trim() ? modelId.trim() : "";
}

function describePresetForModel(modelId, speedId) {
  const isFlux2 = modelId === "flux2-klein-4b" || modelId === "flux2-klein-9b";
  const is9b = modelId === "flux2-klein-9b";
  if (speedId === "turbo") {
    return isFlux2
      ? `Draft: 4 steps at smaller resolution (896px) — fastest preview (${is9b ? "~4–6s" : "~2–3s"} warm).`
      : "Draft: 4-step Lightning at 896px — fastest preview (~6–9s warm).";
  }
  if (speedId === "quality") {
    return isFlux2
      ? `High Detail: 8 steps at full resolution — extra refinement (${is9b ? "~8–12s" : "~5–7s"} warm).`
      : "High Detail: 20 steps with full CFG — sharpest fine detail (~25–40s).";
  }
  return isFlux2
    ? `Balanced: 4 steps at full resolution — crisp & fast (${is9b ? "~5–8s" : "~3–4s"} warm, recommended).`
    : "Balanced: 8-step Lightning at full resolution — best speed & quality (~10–15s warm).";
}

export function createBattlemapLibraryModal({
  getLibraryData,
  getActiveBattlemap,
  getBoardId,
  onActivateMap,
  onClearMap,
  onUploadFiles,
  onRefreshLibrary,
  onSetStatus,
  onOpenEditor,
}) {
  let isOpen = false;
  let activeTab = "local"; // "local" | "online"
  let lastRenderedTab = "local";
  let activeHoverVideos = new Set();

  // Local tab state
  let localCategory = "all";
  let localQuery = "";
  let localMediaType = "all"; // "all" | "image" | "video"
  let localSortBy = loadSavedSort();
  let editingItemName = null;
  let confirmDeleteName = null;
  let addingCategory = false;
  let newCategoryDraft = "";
  const selectedVersionByRoot = new Map(); // rootId -> chosen version item.id for tile preview/projection

  // Online tab state
  let onlineSources = [];
  let onlinePortals = EXTERNAL_PORTAL_LINKS;
  let onlineSourcesLoaded = false;
  let onlineSourceId = "dysonlogos";
  let onlineSubFilter = "commercial";
  let onlineMediaType = "all"; // "all" | "image" | "video"
  let onlineQuery = "";
  let onlinePage = 1;
  let onlineResults = [];
  let onlineTotal = 0;
  let onlineHasMore = false;
  let onlineLoading = false;
  let onlineError = "";
  let onlineBrowseSeq = 0;
  let onlineTargetCategory = "auto";
  const downloadingKeys = new Set();

  // Direct URL & custom catalog drawers inside online tab
  let showUrlImport = false;
  let urlImportValue = "";
  let urlImportTitle = "";
  let urlImporting = false;
  let showAddCatalog = false;
  let customCatalogName = "";
  let customCatalogUrl = "";
  let addingCatalog = false;

  let modalNotice = "";
  let modalError = "";
  let dragDepth = 0;

  // Generate Battlemap from Prompt popup state
  let showGeneratePopup = false;
  let genPrompt = "";
  let genTitle = "";
  let genCategory = "auto";
  let genAspect = "16:9";
  let genIncludeGrid = false;
  let genRunning = false;
  let genProgress = 0;
  let genStage = "";
  let genEtaSec = null;
  let genError = "";
  let genResultItem = null;
  let genPollTimer = null;

  // Animate Battlemap (Local AI Image-to-Video) popup state
  let animateTargetItemId = null;
  let animPrompt = "";
  let animVersionLabel = "";
  let animDurationSec = 4;
  let animLoopStrategy = "ffmpeg-crossfade";
  let animRunning = false;
  let animProgress = 0;
  let animStage = "";
  let animEtaSec = null;
  let animError = "";
  let animResultItem = null;
  let animPollTimer = null;

  // Standalone Versions Manager popup state (separated from AI Edit!)
  let versionsModalRootId = null;
  let versionsRenameId = null;
  let versionsRenameDraft = "";
  let versionsConfirmDeleteId = null;
  let versionsError = "";
  let versionsNotice = "";
  let versionsUploadInputEl = null;

  let backdropEl = null;
  let fileInputEl = null;

  function getI2vCapability() {
    const studio = window.TT_BEAMER_AI_STUDIO_SETTINGS;
    if (typeof studio?.getI2vCapabilitySummary === "function") {
      return studio.getI2vCapabilitySummary();
    }
    return {
      enabled: false,
      hwLoaded: false,
      hwBlocked: false,
      hwReason: "",
      installedModels: [],
      allModels: [],
      aiReady: false,
      installing: false,
      installPct: 0,
      disabledReason: "Battlemap Video Animator is disabled — enable it under Settings → AI.",
    };
  }

  function stopAnimatePoll() {
    if (animPollTimer) {
      clearInterval(animPollTimer);
      animPollTimer = null;
    }
  }

  function updateAnimateProgressDomOnly() {
    const fill = document.getElementById("bm-anim-progress-fill");
    const stage = document.getElementById("bm-anim-progress-stage");
    const pct = document.getElementById("bm-anim-progress-pct");
    const eta = document.getElementById("bm-anim-progress-eta");
    if (fill) fill.style.width = `${Math.max(4, Math.min(100, animProgress))}%`;
    if (stage) stage.textContent = animStage || "Animating battlemap…";
    if (pct) pct.textContent = `${Math.round(animProgress)}%`;
    if (eta) {
      const label = window.TT_BEAMER_AI_STUDIO_SETTINGS?.formatEtaBadge?.(animEtaSec) || "";
      eta.textContent = label;
      eta.hidden = !label;
    }
  }

  function startAnimatePoll(targetRootId) {
    if (animPollTimer) return;
    animPollTimer = setInterval(async () => {
      try {
        const res = await apiJson("/api/platform/battlemaps/animate/status");
        const job = res?.job;
        if (!job) return;
        animProgress = Number(job.progress) || 0;
        animStage = job.stage || "Animating battlemap…";
        animEtaSec = Number.isFinite(Number(job.etaSec)) && Number(job.etaSec) > 0 ? Number(job.etaSec) : null;
        if (!job.running) {
          stopAnimatePoll();
          animRunning = false;
          animEtaSec = null;
          if (job.error) {
            animError = job.error;
          } else if (job.resultItem) {
            animResultItem = job.resultItem;
            animError = "";
            if (targetRootId && job.resultItem.id) {
              selectedVersionByRoot.set(targetRootId, job.resultItem.id);
            }
            modalNotice = `Created animated loop "${job.resultItem.versionLabel || job.resultItem.title}" and saved it to your Library.`;
            onSetStatus?.(modalNotice);
            await onRefreshLibrary?.({ silent: true });
          }
          render();
        } else {
          updateAnimateProgressDomOnly();
        }
      } catch {}
    }, 800);
  }

  async function submitAnimateBattlemap(targetItem) {
    if (!targetItem) return;
    const i2vCap = getI2vCapability();
    if (!i2vCap.aiReady) {
      animError = i2vCap.disabledReason || "Please install a local Video AI model under Settings → AI first.";
      render();
      return;
    }
    const studio = window.TT_BEAMER_AI_STUDIO_SETTINGS;
    const prefs = studio?.getPrefs?.() || {};
    const installedIds = i2vCap.installedModels.map(m => m.id);
    const chosenModelId = installedIds.includes(prefs.i2vModel) ? prefs.i2vModel : installedIds[0];
    const quantInfo = studio?.getQuantizationInfo?.("i2v", chosenModelId) || null;

    animError = "";
    animResultItem = null;
    animRunning = true;
    animProgress = 5;
    animStage = "Starting local video animator…";
    animEtaSec = null;
    render();
    try {
      const promptTpls = studio?.getPromptTemplates?.()?.custom || {};
      const res = await apiJson("/api/platform/battlemaps/animate", {
        method: "POST",
        body: {
          mapId: targetItem.id,
          prompt: animPrompt.trim(),
          systemPrompt: promptTpls.i2vSystemPrompt || undefined,
          negativePrompt: promptTpls.i2vNegativePrompt || undefined,
          versionLabel: animVersionLabel.trim() || undefined,
          modelId: chosenModelId,
          quantization: quantInfo?.quantization || prefs.i2vQuantization || "auto",
          loopStrategy: animLoopStrategy || prefs.i2vLoopStrategy || "flf2v-native",
          durationSec: animDurationSec || 4,
        },
      });
      if (!res?.ok) throw new Error(res?.error || "Could not start battlemap animation.");
      startAnimatePoll(getVersionRootId(targetItem));
    } catch (err) {
      animRunning = false;
      animEtaSec = null;
      animError = err?.message || "Battlemap animation failed.";
      render();
    }
  }

  function getAiCapability() {
    const studio = window.TT_BEAMER_AI_STUDIO_SETTINGS;
    if (typeof studio?.getInpaintCapabilitySummary === "function") {
      return studio.getInpaintCapabilitySummary();
    }
    return {
      hwLoaded: false,
      hwBlocked: false,
      hwReason: "",
      installedModels: [],
      allModels: [],
      aiReady: false,
      installing: false,
      installPct: 0,
      disabledReason: "AI Battlemap features are not set up yet — open Settings → AI to install a local model.",
    };
  }

  function stopGeneratePoll() {
    if (genPollTimer) {
      clearInterval(genPollTimer);
      genPollTimer = null;
    }
  }

  function updateGenerateProgressDomOnly() {
    const fill = document.getElementById("bm-gen-progress-fill");
    const stage = document.getElementById("bm-gen-progress-stage");
    const pct = document.getElementById("bm-gen-progress-pct");
    const eta = document.getElementById("bm-gen-progress-eta");
    if (fill) fill.style.width = `${Math.max(4, Math.min(100, genProgress))}%`;
    if (stage) stage.textContent = genStage || "Generating battlemap…";
    if (pct) pct.textContent = `${Math.round(genProgress)}%`;
    if (eta) {
      const label = window.TT_BEAMER_AI_STUDIO_SETTINGS?.formatEtaBadge?.(genEtaSec) || "";
      eta.textContent = label;
      eta.hidden = !label;
    }
  }

  function startGeneratePoll() {
    if (genPollTimer) return;
    genPollTimer = setInterval(async () => {
      try {
        const res = await apiJson("/api/platform/battlemaps/generate/status");
        const job = res?.job;
        if (!job) return;
        genProgress = Number(job.progress) || 0;
        genStage = job.stage || "Generating battlemap…";
        genEtaSec = Number.isFinite(Number(job.etaSec)) && Number(job.etaSec) > 0 ? Number(job.etaSec) : null;
        if (!job.running) {
          stopGeneratePoll();
          genRunning = false;
          genEtaSec = null;
          if (job.error) {
            genError = job.error;
          } else if (job.resultItem) {
            genResultItem = job.resultItem;
            genError = "";
            modalNotice = `Generated battlemap "${job.resultItem.title}" and added it to your Library.`;
            onSetStatus?.(modalNotice);
            await onRefreshLibrary?.({ silent: true });
          }
          render();
        } else {
          updateGenerateProgressDomOnly();
        }
      } catch {}
    }, 700);
  }

  async function submitGenerateBattlemap() {
    const cleanPrompt = genPrompt.trim();
    if (!cleanPrompt) {
      genError = "Please describe the battlemap you want to generate.";
      render();
      return;
    }
    const aiCap = getAiCapability();
    if (!aiCap.aiReady) {
      genError = aiCap.disabledReason || "Please install a local AI model under Settings → AI first.";
      render();
      return;
    }
    const studio = window.TT_BEAMER_AI_STUDIO_SETTINGS;
    const prefs = studio?.getPrefs?.() || {};
    const installedIds = aiCap.installedModels.map(m => m.id);
    const chosenModelId = installedIds.includes(prefs.inpaintModel) ? prefs.inpaintModel : installedIds[0];
    const quantInfo = studio?.getQuantizationInfo?.("inpaint", chosenModelId) || null;

    genError = "";
    genResultItem = null;
    genRunning = true;
    genProgress = 6;
    genStage = "Starting local AI generator…";
    genEtaSec = null;
    render();
    try {
      const promptTpls = studio?.getPromptTemplates?.()?.custom || {};
      const res = await apiJson("/api/platform/battlemaps/generate", {
        method: "POST",
        body: {
          prompt: cleanPrompt,
          systemPrompt: promptTpls.generateSystemPrompt || undefined,
          negativePrompt: promptTpls.generateNegativePrompt || undefined,
          title: genTitle.trim() || undefined,
          category: genCategory || "auto",
          aspectRatio: genAspect || "16:9",
          includeGrid: Boolean(genIncludeGrid),
          modelId: chosenModelId,
          quantization: quantInfo?.quantization || prefs.inpaintQuantization || "auto",
          speedMode: prefs.inpaintSpeedMode || "fast",
        },
      });
      if (!res?.ok) throw new Error(res?.error || "Could not start battlemap generation.");
      startGeneratePoll();
    } catch (err) {
      genRunning = false;
      genEtaSec = null;
      genError = err?.message || "Battlemap generation failed.";
      render();
    }
  }

  function onAiStatusChanged() {
    if (isOpen) render();
  }

  function stopAllHoverVideos() {
    for (const cleanup of activeHoverVideos) {
      try { cleanup(); } catch {}
    }
    activeHoverVideos.clear();
  }

  function attachVideoHoverPreview(thumbEl, videoSrc, { isOnline = false } = {}) {
    if (!thumbEl || !videoSrc) return;
    const resolvedSrc = isOnline && /^https?:\/\//i.test(videoSrc)
      ? `/api/platform/battlemaps/sources/preview-video?url=${encodeURIComponent(videoSrc)}`
      : videoSrc;
    let hoverTimer = null;
    let videoEl = null;

    const stop = () => {
      if (hoverTimer) {
        clearTimeout(hoverTimer);
        hoverTimer = null;
      }
      thumbEl.classList.remove("is-video-previewing");
      if (videoEl) {
        try {
          videoEl.pause();
          videoEl.removeAttribute("src");
          videoEl.load();
        } catch {}
        videoEl.remove();
        videoEl = null;
      }
      activeHoverVideos.delete(stop);
    };

    const start = () => {
      if (videoEl || hoverTimer) return;
      hoverTimer = setTimeout(() => {
        hoverTimer = null;
        if (!thumbEl.isConnected) return;
        const vid = document.createElement("video");
        vid.className = "bm-tile-hover-video";
        vid.muted = true;
        vid.loop = true;
        vid.playsInline = true;
        vid.autoplay = true;
        vid.preload = "auto";
        vid.src = resolvedSrc;
        vid.addEventListener("loadeddata", () => {
          if (videoEl !== vid) return;
          vid.classList.add("is-ready");
          vid.play().catch(() => {});
        });
        vid.addEventListener("error", () => {
          if (videoEl === vid) stop();
        });
        videoEl = vid;
        activeHoverVideos.add(stop);
        thumbEl.classList.add("is-video-previewing");
        thumbEl.append(vid);
        vid.play().catch(() => {});
      }, 90);
    };

    thumbEl.addEventListener("mouseenter", start);
    thumbEl.addEventListener("mouseleave", stop);
    thumbEl.addEventListener("focus", start);
    thumbEl.addEventListener("blur", stop);
  }

  function ensureHiddenFileInput() {
    if (fileInputEl && fileInputEl.isConnected) return fileInputEl;
    const input = document.createElement("input");
    input.id = "bm-modal-file-input";
    input.type = "file";
    input.multiple = true;
    input.accept = "image/jpeg,image/png,image/webp,video/mp4,video/webm,video/quicktime,.jpg,.jpeg,.png,.webp,.mp4,.webm,.mov,.zip,.dd2vtt,.uvtt";
    input.hidden = true;
    input.addEventListener("change", () => {
      const files = Array.from(input.files || []);
      input.value = "";
      if (files.length) void handleFileDropOrPick(files);
    });
    document.body.append(input);
    fileInputEl = input;
    return input;
  }

  async function handleFileDropOrPick(files) {
    if (!files?.length) return;
    modalError = "";
    const targetCat = (localCategory && localCategory !== "all" && localCategory !== "favorites")
      ? localCategory
      : undefined;
    modalNotice = `Uploading ${files.length} file${files.length === 1 ? "" : "s"}…`;
    render();
    try {
      const res = await onUploadFiles(files, {
        category: targetCat,
        activateFirst: false,
      });
      const count = res?.items?.length || files.length;
      modalNotice = `Added ${count} battlemap${count === 1 ? "" : "s"} to your Library.`;
      activeTab = "local";
      await onRefreshLibrary({ silent: false });
    } catch (err) {
      modalError = err?.message || "Upload failed.";
      modalNotice = "";
    }
    render();
  }

  function ensureBackdrop() {
    if (backdropEl && backdropEl.isConnected) return backdropEl;
    const existing = document.getElementById("battlemap-library-modal");
    if (existing) existing.remove();

    const backdrop = document.createElement("div");
    backdrop.id = "battlemap-library-modal";
    backdrop.className = "bm-modal-backdrop";
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    backdrop.setAttribute("aria-label", "Battlemap Library");
    backdrop.hidden = true;

    backdrop.addEventListener("click", (ev) => {
      if (ev.target === backdrop) close();
    });

    // Full-modal Drag & Drop upload
    backdrop.addEventListener("dragenter", (ev) => {
      if (!ev.dataTransfer?.types?.includes("Files")) return;
      ev.preventDefault();
      dragDepth++;
      backdrop.classList.add("is-drag-over");
    });
    backdrop.addEventListener("dragover", (ev) => {
      if (!ev.dataTransfer?.types?.includes("Files")) return;
      ev.preventDefault();
      ev.dataTransfer.dropEffect = "copy";
    });
    backdrop.addEventListener("dragleave", () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) backdrop.classList.remove("is-drag-over");
    });
    backdrop.addEventListener("drop", (ev) => {
      dragDepth = 0;
      backdrop.classList.remove("is-drag-over");
      const files = Array.from(ev.dataTransfer?.files || []);
      if (!files.length) return;
      ev.preventDefault();
      void handleFileDropOrPick(files);
    });

    document.body.append(backdrop);
    backdropEl = backdrop;
    return backdrop;
  }

  function onGlobalKeyDown(ev) {
    if (!isOpen) return;
    if (ev.key === "Escape") {
      ev.preventDefault();
      if (animateTargetItemId && !animRunning) {
        animateTargetItemId = null;
        animError = "";
        render();
      } else if (showGeneratePopup && !genRunning) {
        showGeneratePopup = false;
        genError = "";
        render();
      } else if (versionsModalRootId) {
        versionsModalRootId = null;
        versionsRenameId = null;
        versionsConfirmDeleteId = null;
        versionsError = "";
        versionsNotice = "";
        render();
      } else if (editingItemName) {
        editingItemName = null;
        render();
      } else {
        close();
      }
    }
  }

  async function loadOnlineSourcesOnce({ force = false } = {}) {
    if (onlineSourcesLoaded && !force) return;
    try {
      const data = await apiJson("/api/platform/battlemaps/sources");
      onlineSources = Array.isArray(data.sources) ? data.sources : [];
      if (Array.isArray(data.portals) && data.portals.length) {
        onlinePortals = data.portals;
      }
      onlineSourcesLoaded = true;
      if (!onlineSources.some(s => s.id === onlineSourceId) && onlineSources.length) {
        onlineSourceId = onlineSources[0].id;
        onlineSubFilter = onlineSources[0].subFilters?.[0]?.id || "";
      }
    } catch (err) {
      onlineError = err?.message || "Could not load online sources.";
    }
  }

  async function fetchOnlineBrowse({ resetPage = false } = {}) {
    const reqSeq = ++onlineBrowseSeq;
    if (resetPage) onlinePage = 1;
    onlineLoading = true;
    onlineError = "";
    if (activeTab === "online") render();
    try {
      await loadOnlineSourcesOnce();
      if (reqSeq !== onlineBrowseSeq) return;
      if (activeTab === "online") render();
      const params = new URLSearchParams({
        source: onlineSourceId,
        page: String(onlinePage),
        perPage: "24",
      });
      if (onlineQuery.trim()) params.set("q", onlineQuery.trim());
      if (onlineSubFilter) params.set("subFilter", onlineSubFilter);
      if (onlineMediaType && onlineMediaType !== "all") params.set("mediaType", onlineMediaType);
      const data = await apiJson(`/api/platform/battlemaps/sources/browse?${params.toString()}`);
      if (reqSeq !== onlineBrowseSeq) return;
      onlineResults = Array.isArray(data.items) ? data.items : [];
      onlineTotal = Number(data.total) || onlineResults.length;
      onlineHasMore = Boolean(data.hasMore);
    } catch (err) {
      if (reqSeq !== onlineBrowseSeq) return;
      onlineError = err?.message || "Failed to browse online source.";
      onlineResults = [];
      onlineHasMore = false;
    } finally {
      if (reqSeq === onlineBrowseSeq) {
        onlineLoading = false;
        if (activeTab === "online") render();
      }
    }
  }

  async function downloadOnlineItem(item, { activate = false } = {}) {
    const key = item.externalKey || item.downloadUrl || item.title;
    if (downloadingKeys.has(key)) return;
    downloadingKeys.add(key);
    modalError = "";
    modalNotice = `Downloading "${item.title}" to local Library…`;
    render();
    try {
      const targetCat = onlineTargetCategory !== "auto" ? onlineTargetCategory : item.category;
      const res = await apiJson("/api/platform/battlemaps/sources/download", {
        method: "POST",
        body: {
          source: item.source,
          sourceAssetId: item.sourceAssetId,
          downloadUrl: item.downloadUrl,
          title: item.title,
          category: targetCat,
          tags: item.tags,
          author: item.author,
          license: item.license,
          sourceUrl: item.sourceUrl,
          externalKey: item.externalKey,
          extractColorOnly: item.extractColorOnly,
        },
      });
      item.installed = true;
      await onRefreshLibrary({ silent: true });
      const count = res.items?.length || 1;
      modalNotice = res.alreadyExisted
        ? `"${item.title}" is already in your Library.`
        : `Saved ${count > 1 ? `${count} maps from ` : ""}"${item.title}" to your Library.`;
      onSetStatus?.(modalNotice);
      if (activate && res.item) {
        await onActivateMap(res.item);
        close();
        return;
      }
    } catch (err) {
      modalError = err?.message || "Download failed.";
      modalNotice = "";
    } finally {
      downloadingKeys.delete(key);
      render();
    }
  }

  async function submitDirectUrlImport() {
    const url = urlImportValue.trim();
    if (!url || urlImporting) return;
    urlImporting = true;
    modalError = "";
    modalNotice = "Importing battlemap from URL…";
    render();
    try {
      const targetCat = onlineTargetCategory !== "auto" ? onlineTargetCategory : undefined;
      const res = await apiJson("/api/platform/battlemaps/sources/download", {
        method: "POST",
        body: {
          source: "url",
          url,
          title: urlImportTitle.trim() || undefined,
          category: targetCat,
        },
      });
      urlImportValue = "";
      urlImportTitle = "";
      showUrlImport = false;
      await onRefreshLibrary({ silent: true });
      const count = res.items?.length || 1;
      modalNotice = `Imported ${count} battlemap${count === 1 ? "" : "s"} into your Library.`;
      activeTab = "local";
    } catch (err) {
      modalError = err?.message || "URL import failed.";
      modalNotice = "";
    } finally {
      urlImporting = false;
      render();
    }
  }

  async function submitAddCustomCatalog() {
    const url = customCatalogUrl.trim();
    if (!url || addingCatalog) return;
    addingCatalog = true;
    modalError = "";
    render();
    try {
      const res = await apiJson("/api/platform/battlemaps/sources/catalogs", {
        method: "POST",
        body: { name: customCatalogName.trim() || undefined, url },
      });
      customCatalogName = "";
      customCatalogUrl = "";
      showAddCatalog = false;
      await loadOnlineSourcesOnce({ force: true });
      if (res.catalog?.id) {
        onlineSourceId = res.catalog.id;
        onlineSubFilter = "";
        onlineQuery = "";
        await fetchOnlineBrowse({ resetPage: true });
      }
      modalNotice = `Added catalog "${res.catalog?.name || "Custom Catalog"}".`;
    } catch (err) {
      modalError = err?.message || "Could not add catalog.";
    } finally {
      addingCatalog = false;
      render();
    }
  }

  async function removeCustomCatalog(catalogId) {
    modalError = "";
    try {
      await apiJson("/api/platform/battlemaps/sources/catalogs", {
        method: "DELETE",
        body: { id: catalogId },
      });
      await loadOnlineSourcesOnce({ force: true });
      if (onlineSourceId === catalogId) {
        onlineSourceId = onlineSources[0]?.id || "dysonlogos";
        onlineSubFilter = onlineSources[0]?.subFilters?.[0]?.id || "";
        await fetchOnlineBrowse({ resetPage: true });
      }
      modalNotice = "Removed custom catalog.";
    } catch (err) {
      modalError = err?.message || "Could not remove catalog.";
    }
    render();
  }

  async function toggleFavorite(item) {
    try {
      await apiJson("/api/platform/battlemaps", {
        method: "PATCH",
        body: { name: item.name, favorite: !item.favorite },
      });
      await onRefreshLibrary({ silent: true });
    } catch (err) {
      modalError = err?.message || "Could not update favorite.";
    }
    render();
  }

  async function saveItemEdits(item, patch) {
    modalError = "";
    try {
      await apiJson("/api/platform/battlemaps", {
        method: "PATCH",
        body: { name: item.name, ...patch },
      });
      editingItemName = null;
      modalNotice = `Updated "${patch.title || item.title}".`;
      await onRefreshLibrary({ silent: true });
    } catch (err) {
      modalError = err?.message || "Could not save changes.";
    }
    render();
  }

  async function deleteItem(item) {
    modalError = "";
    try {
      await apiJson("/api/platform/battlemaps", {
        method: "DELETE",
        body: { boardId: getBoardId?.(), name: item.name },
      });
      confirmDeleteName = null;
      if (editingItemName === item.name) editingItemName = null;
      modalNotice = `Deleted "${item.title || item.name}".`;
      await onRefreshLibrary({ silent: true });
    } catch (err) {
      modalError = err?.message || "Could not delete battlemap.";
    }
    render();
  }

  async function createCustomCategory() {
    const label = newCategoryDraft.trim();
    if (!label) return;
    modalError = "";
    try {
      const res = await apiJson("/api/platform/battlemaps/categories", {
        method: "POST",
        body: { label },
      });
      newCategoryDraft = "";
      addingCategory = false;
      if (res.category?.id) localCategory = res.category.id;
      modalNotice = `Created category "${res.category?.label || label}".`;
      await onRefreshLibrary({ silent: true });
    } catch (err) {
      modalError = err?.message || "Could not create category.";
    }
    render();
  }

  async function deleteCustomCategory(catId) {
    modalError = "";
    try {
      await apiJson("/api/platform/battlemaps/categories", {
        method: "DELETE",
        body: { id: catId },
      });
      if (localCategory === catId) localCategory = "all";
      await onRefreshLibrary({ silent: true });
    } catch (err) {
      modalError = err?.message || "Could not remove category.";
    }
    render();
  }

  function categoryLabelFor(catId, categories) {
    return categories.find(c => c.id === catId)?.label || catId || "Uncategorized";
  }

  function renderLocalTab(container, libData, activeBm) {
    const items = libData.items || [];
    const categories = libData.categories?.length ? libData.categories : DEFAULT_BATTLEMAP_CATEGORIES;

    // Count items per category
    const counts = new Map();
    let favCount = 0;
    for (const it of items) {
      if (it.favorite) favCount++;
      counts.set(it.category || "uncategorized", (counts.get(it.category || "uncategorized") || 0) + 1);
      if (it.mediaType === "video" && it.category !== "animated") {
        counts.set("animated", (counts.get("animated") || 0) + 1);
      }
    }

    // 1. Filter & Sort Toolbar
    const toolbar = document.createElement("div");
    toolbar.className = "bm-toolbar";

    const searchWrap = document.createElement("div");
    searchWrap.className = "bm-search-wrap";
    searchWrap.append(createSvgIcon(ICONS.search, 15));
    const searchIn = document.createElement("input");
    searchIn.id = "bm-local-search";
    searchIn.type = "search";
    searchIn.className = "bm-search-input";
    searchIn.placeholder = "Search title, tags, author…";
    searchIn.value = localQuery;
    searchIn.addEventListener("input", () => {
      localQuery = searchIn.value;
      if (localClearBtn) localClearBtn.hidden = !localQuery.trim();
      renderGridOnly();
    });
    const localClearBtn = document.createElement("button");
    localClearBtn.id = "bm-local-search-clear";
    localClearBtn.type = "button";
    localClearBtn.className = "bm-search-clear-btn";
    localClearBtn.textContent = "×";
    localClearBtn.title = "Clear search";
    localClearBtn.setAttribute("aria-label", "Clear search");
    localClearBtn.hidden = !localQuery.trim();
    localClearBtn.addEventListener("click", () => {
      localQuery = "";
      searchIn.value = "";
      localClearBtn.hidden = true;
      renderGridOnly();
      searchIn.focus();
    });
    searchWrap.append(searchIn, localClearBtn);

    const mediaGroup = document.createElement("div");
    mediaGroup.className = "bm-seg-group";
    for (const [mId, mLabel] of [["all", "All"], ["image", "Images"], ["video", "Video"]]) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = localMediaType === mId ? "bm-seg-btn is-active" : "bm-seg-btn";
      btn.textContent = mLabel;
      btn.addEventListener("click", () => {
        localMediaType = mId;
        render();
      });
      mediaGroup.append(btn);
    }

    const sortWrap = document.createElement("label");
    sortWrap.className = "bm-sort-wrap";
    const sortLbl = document.createElement("span");
    sortLbl.textContent = "Sort:";
    const sortSel = document.createElement("select");
    sortSel.id = "bm-local-sort";
    sortSel.className = "bm-select";
    for (const opt of BATTLEMAP_SORT_OPTIONS) {
      sortSel.add(new Option(opt.label, opt.id, opt.id === localSortBy, opt.id === localSortBy));
    }
    sortSel.addEventListener("change", () => {
      localSortBy = sortSel.value;
      saveSort(localSortBy);
      renderGridOnly();
    });
    sortWrap.append(sortLbl, sortSel);

    toolbar.append(searchWrap, mediaGroup, sortWrap);
    container.append(toolbar);

    // 2. Category Filter Strip (+ custom category creator)
    const catBar = document.createElement("div");
    catBar.className = "bm-cat-strip";
    catBar.setAttribute("role", "tablist");
    catBar.setAttribute("aria-label", "Battlemap categories");

    const addCatChip = (id, label, count, { removable = false } = {}) => {
      const wrap = document.createElement("span");
      wrap.className = localCategory === id ? "bm-cat-chip is-active" : "bm-cat-chip";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "bm-cat-chip-btn";
      btn.dataset.categoryId = id;
      btn.textContent = `${label} (${count})`;
      btn.addEventListener("click", () => {
        localCategory = id;
        render();
      });
      wrap.append(btn);
      if (removable) {
        const xBtn = document.createElement("button");
        xBtn.type = "button";
        xBtn.className = "bm-cat-chip-del";
        xBtn.textContent = "×";
        xBtn.title = `Remove category "${label}"`;
        xBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          void deleteCustomCategory(id);
        });
        wrap.append(xBtn);
      }
      catBar.append(wrap);
    };

    addCatChip("all", "All", items.length);
    addCatChip("favorites", "★ Favorites", favCount);
    for (const cat of categories) {
      const cnt = counts.get(cat.id) || 0;
      // Show built-in categories if non-empty or active or primary defaults; always show custom categories
      const alwaysShow = !cat.builtin || ["dungeon", "forest", "town", "ruins", "scifi", "wargame-mat"].includes(cat.id);
      if (cnt > 0 || alwaysShow || localCategory === cat.id) {
        addCatChip(cat.id, cat.label, cnt, { removable: !cat.builtin });
      }
    }

    if (addingCategory) {
      const form = document.createElement("form");
      form.className = "bm-new-cat-form";
      const inp = document.createElement("input");
      inp.type = "text";
      inp.className = "bm-inline-input";
      inp.placeholder = "Category name…";
      inp.maxLength = 40;
      inp.value = newCategoryDraft;
      inp.addEventListener("input", () => { newCategoryDraft = inp.value; });
      const okBtn = document.createElement("button");
      okBtn.type = "submit";
      okBtn.className = "rd-btn rd-btn-primary bm-mini-btn";
      okBtn.textContent = "Add";
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "rd-btn rd-btn-ghost bm-mini-btn";
      cancelBtn.textContent = "×";
      cancelBtn.addEventListener("click", () => { addingCategory = false; newCategoryDraft = ""; render(); });
      form.addEventListener("submit", (ev) => { ev.preventDefault(); void createCustomCategory(); });
      form.append(inp, okBtn, cancelBtn);
      catBar.append(form);
      setTimeout(() => inp.focus(), 10);
    } else {
      const addBtn = document.createElement("button");
      addBtn.id = "bm-add-category-btn";
      addBtn.type = "button";
      addBtn.className = "bm-cat-add-btn";
      addBtn.append(createSvgIcon(ICONS.plus, 13), document.createTextNode("Category"));
      addBtn.addEventListener("click", () => { addingCategory = true; render(); });
      catBar.append(addBtn);
    }
    container.append(catBar);

    // 3. Tile Grid Host (metadata editing now opens in a dedicated centered popup modal)
    const gridHost = document.createElement("div");
    gridHost.id = "bm-local-grid-host";
    container.append(gridHost);

    function renderGridOnly() {
      gridHost.replaceChildren();
      const filtered = filterAndSortBattlemaps(items, {
        category: localCategory,
        query: localQuery,
        mediaType: localMediaType,
        sortBy: localSortBy,
      });

      if (!filtered.length) {
        const empty = document.createElement("div");
        empty.className = "bm-empty-state";
        const heading = document.createElement("h3");
        heading.textContent = items.length ? "No battlemaps match your filter" : "Your Battlemap Library is empty";
        const copy = document.createElement("p");
        copy.textContent = items.length
          ? "Try clearing your search or switching category."
          : "Upload images, looping videos, .zip packs, or .dd2vtt files — or download free maps from Online Libraries.";
        const actions = document.createElement("div");
        actions.className = "bm-empty-actions";

        if (items.length) {
          const resetBtn = document.createElement("button");
          resetBtn.type = "button";
          resetBtn.className = "rd-btn rd-btn-ghost";
          resetBtn.textContent = "Reset filters";
          resetBtn.addEventListener("click", () => {
            localCategory = "all";
            localQuery = "";
            localMediaType = "all";
            render();
          });
          actions.append(resetBtn);
        }

        const upBtn = document.createElement("button");
        upBtn.type = "button";
        upBtn.className = "rd-btn rd-btn-primary";
        upBtn.append(createSvgIcon(ICONS.upload, 15), document.createTextNode("Upload battlemaps"));
        upBtn.addEventListener("click", () => ensureHiddenFileInput().click());

        const discBtn = document.createElement("button");
        discBtn.type = "button";
        discBtn.className = "rd-btn rd-btn-ghost";
        discBtn.append(createSvgIcon(ICONS.globe, 15), document.createTextNode("Discover free online maps"));
        discBtn.addEventListener("click", () => {
          activeTab = "online";
          void fetchOnlineBrowse({ resetPage: true });
        });

        actions.append(upBtn, discBtn);
        empty.append(heading, copy, actions);
        gridHost.append(empty);
        return;
      }

      const grid = document.createElement("div");
      grid.className = "bm-tile-grid";

      // Deduplicate version families into one clean card per battlemap (with 1-click version pills on the card!)
      const seenRoots = new Set();
      const groupedEntries = [];
      for (const candidate of filtered) {
        const rootId = getVersionRootId(candidate);
        if (seenRoots.has(rootId)) continue;
        seenRoots.add(rootId);
        const versions = getVersionsForItem(items, candidate);
        const fam = versions.length ? versions : [candidate];
        const chosenId = selectedVersionByRoot.get(rootId);
        const displayItem = (chosenId && fam.find(v => v.id === chosenId))
          || (activeBm?.src && fam.find(v => v.src === activeBm.src))
          || fam[0];
        groupedEntries.push({ rootId, item: displayItem, versions: fam });
      }

      for (const { rootId, item, versions } of groupedEntries) {
        const isActive = activeBm?.src === item.src;
        const tile = document.createElement("article");
        tile.className = isActive ? "bm-tile is-active" : "bm-tile";
        tile.dataset.battlemapName = item.name;
        tile.dataset.versionRootId = rootId;

        // Thumbnail preview (clickable to project immediately!)
        const thumbBtn = document.createElement("button");
        thumbBtn.type = "button";
        thumbBtn.className = "bm-tile-thumb";
        thumbBtn.title = `Project "${item.title}" onto table`;
        thumbBtn.addEventListener("click", async () => {
          await onActivateMap(item);
          close();
        });

        if (item.thumbSrc) {
          const img = document.createElement("img");
          img.src = item.thumbSrc;
          img.alt = item.title;
          img.loading = "lazy";
          img.decoding = "async";
          thumbBtn.append(img);
        } else {
          const placeholder = document.createElement("div");
          placeholder.className = "bm-tile-video-placeholder";
          placeholder.append(createSvgIcon(ICONS.video, 28));
          const lbl = document.createElement("span");
          lbl.textContent = "Looping Video";
          placeholder.append(lbl);
          thumbBtn.append(placeholder);
        }

        if (item.mediaType === "video" && item.src) {
          attachVideoHoverPreview(thumbBtn, item.src, { isOnline: false });
        }

        // Top badges (clean & minimal — keep thumbnail uncluttered!)
        const badgeRow = document.createElement("div");
        badgeRow.className = "bm-tile-badges";
        if (isActive) {
          const act = document.createElement("span");
          act.className = "bm-badge is-live";
          act.textContent = "ACTIVE";
          badgeRow.append(act);
        }
        if (item.mediaType === "video") {
          const typeBadge = document.createElement("span");
          typeBadge.className = "bm-badge is-video";
          typeBadge.textContent = "VIDEO";
          badgeRow.append(typeBadge);
        }
        if (versions.length > 1) {
          const vBadge = document.createElement("span");
          vBadge.className = "bm-badge is-versions";
          vBadge.textContent = `${versions.length} VERSIONS`;
          badgeRow.append(vBadge);
        }
        if (item.settings?.gridCols && item.settings?.gridRows) {
          const gBadge = document.createElement("span");
          gBadge.className = "bm-badge";
          gBadge.textContent = `${item.settings.gridCols}×${item.settings.gridRows}`;
          badgeRow.append(gBadge);
        }
        thumbBtn.append(badgeRow);

        // Favorite star button overlaid top-right
        const favBtn = document.createElement("button");
        favBtn.type = "button";
        favBtn.className = item.favorite ? "bm-tile-fav is-fav" : "bm-tile-fav";
        favBtn.title = item.favorite ? "Remove from favorites" : "Add to favorites";
        favBtn.setAttribute("aria-label", favBtn.title);
        favBtn.append(createSvgIcon(item.favorite ? ICONS.starFilled : ICONS.starOutline, 15));
        favBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          void toggleFavorite(item);
        });

        const thumbWrap = document.createElement("div");
        thumbWrap.className = "bm-tile-thumb-wrap";
        thumbWrap.append(thumbBtn, favBtn);

        // Card Body
        const body = document.createElement("div");
        body.className = "bm-tile-body";

        const titleEl = document.createElement("div");
        titleEl.className = "bm-tile-title";
        titleEl.textContent = item.title || item.name;
        titleEl.title = item.title || item.name;

        const metaEl = document.createElement("div");
        metaEl.className = "bm-tile-meta";
        const catPill = document.createElement("span");
        catPill.className = "bm-meta-cat";
        catPill.textContent = categoryLabelFor(item.category, categories);
        metaEl.append(catPill);
        if (item.width && item.height) {
          const dimSpan = document.createElement("span");
          dimSpan.textContent = `${item.width}×${item.height}`;
          metaEl.append(dimSpan);
        }
        const sizeSpan = document.createElement("span");
        sizeSpan.textContent = formatFileSize(item.sizeBytes);
        metaEl.append(sizeSpan);
        const aiGenModelName = (item.source === "ai-generate" && !item.parentId)
          ? (item.author || formatAiModelDisplayName(item.editModelId) || "AI Generated")
          : "";
        const sourceLabel = aiGenModelName || item.author || "";
        if (sourceLabel) {
          const authSpan = document.createElement("span");
          authSpan.className = "bm-meta-author";
          authSpan.textContent = sourceLabel;
          authSpan.title = sourceLabel;
          metaEl.append(authSpan);
        }

        // Compact single-line Version switcher when a map has multiple versions (keeps every tile tidy!)
        let verRow = null;
        if (versions.length > 1) {
          verRow = document.createElement("div");
          verRow.className = "bm-tile-version-row";
          const verSel = document.createElement("select");
          verSel.className = "bm-tile-version-select";
          verSel.setAttribute("aria-label", `Select version for ${versions[0]?.title || item.title || item.name}`);
          for (const v of versions) {
            const vTag = v.versionLabel || (!v.parentId ? "Original" : `v${v.versionNumber || 2}`);
            const optText = `v${v.versionNumber || 1} · ${vTag}${v.mediaType === "video" ? " (Video)" : ""}`;
            verSel.add(new Option(optText, v.id, v.id === item.id, v.id === item.id));
          }
          verSel.addEventListener("change", () => {
            selectedVersionByRoot.set(rootId, verSel.value);
            renderGridOnly();
          });
          verRow.append(verSel);
        }

        // Clean 2-row Footer Actions: Primary CTA row + Secondary utility row (zero squishing or clipping!)
        const footer = document.createElement("div");
        footer.className = "bm-tile-footer";

        const primaryRow = document.createElement("div");
        primaryRow.className = "bm-tile-actions";

        const projBtn = document.createElement("button");
        projBtn.type = "button";
        projBtn.className = isActive ? "rd-btn rd-btn-ghost bm-tile-proj-btn" : "rd-btn rd-btn-primary bm-tile-proj-btn";
        projBtn.textContent = isActive ? "Clear map" : "Use map";
        projBtn.title = isActive ? "Remove this battlemap from the table" : "Load this battlemap onto the tabletop";
        projBtn.addEventListener("click", async () => {
          if (isActive) {
            await onClearMap();
            render();
          } else {
            await onActivateMap(item);
            close();
          }
        });

        const aiCap = getAiCapability();
        const i2vCap = getI2vCapability();
        const isVideoItem = item.mediaType === "video";
        const canAiEditThis = Boolean(aiCap.aiReady && !isVideoItem);
        const canAiAnimThis = Boolean(i2vCap.aiReady && !isVideoItem);

        // Uniform 3-row footer for BOTH image and video tiles (identical layout & alignment!)
        primaryRow.classList.add("is-single");
        primaryRow.append(projBtn);

        const aiRow = document.createElement("div");
        aiRow.className = `bm-tile-ai-row${i2vCap.enabled ? "" : " is-single"}`;

        const aiEditBtn = document.createElement("button");
        aiEditBtn.type = "button";
        aiEditBtn.className = `rd-btn rd-btn-ghost bm-tile-ai-edit-btn${!canAiEditThis ? " is-ai-unavailable" : ""}`;
        aiEditBtn.dataset.openBmEditor = item.id;
        if (isVideoItem) aiEditBtn.dataset.aiEditVideoOnly = "true";
        aiEditBtn.disabled = !canAiEditThis;
        aiEditBtn.title = isVideoItem
          ? "Animated video versions cannot be edited with AI — open Versions to edit a static image version."
          : (aiCap.aiReady
            ? "Local AI Inpaint — paint areas of this battlemap to modify locally on your GPU (free & offline)"
            : aiCap.disabledReason);
        aiEditBtn.setAttribute("aria-label", `AI Edit (Local) for ${item.title}`);
        const editTop = document.createElement("span");
        editTop.className = "bm-tile-ai-btn-top";
        editTop.append(createSvgIcon(ICONS.brushEdit, 13), document.createTextNode("AI Edit"));
        aiEditBtn.append(editTop, createLocalAiBadge("Local"));
        aiEditBtn.addEventListener("click", () => {
          if (!canAiEditThis) return;
          onOpenEditor?.(item);
        });
        aiRow.append(aiEditBtn);

        if (i2vCap.enabled) {
          const aiAnimBtn = document.createElement("button");
          aiAnimBtn.type = "button";
          aiAnimBtn.className = `rd-btn rd-btn-ghost bm-tile-ai-animate-btn${!canAiAnimThis ? " is-ai-unavailable" : ""}`;
          aiAnimBtn.dataset.animateBmId = item.id;
          if (isVideoItem) aiAnimBtn.dataset.aiAnimVideoOnly = "true";
          aiAnimBtn.disabled = !canAiAnimThis;
          aiAnimBtn.title = isVideoItem
            ? "Already an animated video — open Versions to animate a static image version."
            : (i2vCap.aiReady
              ? "Animate this battlemap into a seamless looping video locally on your GPU (free & offline)"
              : i2vCap.disabledReason);
          aiAnimBtn.setAttribute("aria-label", `AI Animate (Local) for ${item.title}`);
          const animTop = document.createElement("span");
          animTop.className = "bm-tile-ai-btn-top";
          animTop.append(createSvgIcon(ICONS.filmAnimate, 13), document.createTextNode("AI Animate"));
          aiAnimBtn.append(animTop, createLocalAiBadge("Local"));
          aiAnimBtn.addEventListener("click", () => {
            if (!canAiAnimThis) return;
            const studioPrefs = window.TT_BEAMER_AI_STUDIO_SETTINGS?.getPrefs?.() || {};
            animateTargetItemId = item.id;
            animVersionLabel = "";
            animError = "";
            animResultItem = null;
            animLoopStrategy = studioPrefs.i2vLoopStrategy || "flf2v-native";
            render();
          });
          aiRow.append(aiAnimBtn);
        }

        const utilRow = document.createElement("div");
        utilRow.className = "bm-tile-util-row is-triple";

        const versionsBtn = document.createElement("button");
        versionsBtn.type = "button";
        versionsBtn.className = "rd-btn rd-btn-ghost bm-tile-util-btn";
        versionsBtn.dataset.openBmVersions = rootId;
        versionsBtn.title = `Manage, switch, rename, upload, or delete versions (${versions.length})`;
        versionsBtn.setAttribute("aria-label", `Versions for ${item.title}`);
        versionsBtn.append(
          createSvgIcon(ICONS.layers, 13),
          document.createTextNode(versions.length > 1 ? `Versions (${versions.length})` : "Versions"),
        );
        versionsBtn.addEventListener("click", () => {
          versionsModalRootId = rootId;
          versionsRenameId = null;
          versionsConfirmDeleteId = null;
          versionsError = "";
          versionsNotice = "";
          confirmDeleteName = null;
          render();
        });

        const editBtn = document.createElement("button");
        editBtn.type = "button";
        editBtn.className = "rd-btn rd-btn-ghost bm-tile-util-btn";
        editBtn.title = "Edit title, category & tags";
        editBtn.setAttribute("aria-label", `Edit ${item.title}`);
        editBtn.append(createSvgIcon(ICONS.edit, 13), document.createTextNode("Details"));
        editBtn.addEventListener("click", () => {
          editingItemName = editingItemName === item.name ? null : item.name;
          confirmDeleteName = null;
          render();
        });

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        const isConfirming = confirmDeleteName === item.name;
        delBtn.className = isConfirming ? "rd-btn rd-btn-ghost bm-tile-util-btn bm-tile-del-confirm" : "rd-btn rd-btn-ghost bm-tile-util-btn is-danger";
        delBtn.title = isConfirming ? "Click again to permanently delete" : `Delete ${item.title}`;
        delBtn.setAttribute("aria-label", isConfirming ? `Confirm delete ${item.title}` : `Delete ${item.title}`);
        if (isConfirming) {
          delBtn.textContent = "Confirm delete?";
        } else {
          delBtn.append(createSvgIcon(ICONS.trash, 13), document.createTextNode("Delete"));
        }
        delBtn.addEventListener("click", () => {
          if (confirmDeleteName === item.name) {
            void deleteItem(item);
          } else {
            confirmDeleteName = item.name;
            render();
          }
        });

        utilRow.append(versionsBtn, editBtn, delBtn);
        footer.append(primaryRow, aiRow, utilRow);

        if (verRow) {
          body.append(titleEl, metaEl, verRow, footer);
        } else {
          body.append(titleEl, metaEl, footer);
        }
        tile.append(thumbWrap, body);
        grid.append(tile);
      }

      gridHost.append(grid);
    }

    renderGridOnly();
  }

  function renderOnlineTab(container, libData) {
    const categories = libData.categories?.length ? libData.categories : DEFAULT_BATTLEMAP_CATEGORIES;
    const activeSource = onlineSources.find(s => s.id === onlineSourceId) || onlineSources[0] || null;

    // 1. Source cards strip
    const srcStrip = document.createElement("div");
    srcStrip.className = "bm-source-strip";
    for (const src of onlineSources) {
      const card = document.createElement("div");
      card.className = src.id === onlineSourceId ? "bm-source-card is-active" : "bm-source-card";
      const mainBtn = document.createElement("button");
      mainBtn.type = "button";
      mainBtn.className = "bm-source-card-btn";
      mainBtn.dataset.sourceId = src.id;

      const nameRow = document.createElement("div");
      nameRow.className = "bm-source-name-row";
      const nameEl = document.createElement("strong");
      nameEl.textContent = src.name;
      const licEl = document.createElement("span");
      licEl.className = "bm-source-lic";
      licEl.textContent = src.licenseSummary;
      nameRow.append(nameEl, licEl);

      const subEl = document.createElement("span");
      subEl.className = "bm-source-sub";
      subEl.textContent = src.subtitle;
      mainBtn.append(nameRow, subEl);

      mainBtn.addEventListener("click", () => {
        if (onlineSourceId === src.id && onlineResults.length) return;
        onlineSourceId = src.id;
        onlineSubFilter = src.subFilters?.[0]?.id || "";
        onlineQuery = "";
        void fetchOnlineBrowse({ resetPage: true });
      });
      card.append(mainBtn);

      if (src.custom) {
        const rmBtn = document.createElement("button");
        rmBtn.type = "button";
        rmBtn.className = "bm-source-remove";
        rmBtn.textContent = "×";
        rmBtn.title = `Remove "${src.name}"`;
        rmBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          void removeCustomCatalog(src.id);
        });
        card.append(rmBtn);
      }
      srcStrip.append(card);
    }

    // "+ Add Catalog / GitHub" & "Import URL" action chips
    const extraBtns = document.createElement("div");
    extraBtns.className = "bm-online-extra-btns";

    const urlToggle = document.createElement("button");
    urlToggle.id = "bm-toggle-url-import";
    urlToggle.type = "button";
    urlToggle.className = showUrlImport ? "rd-btn rd-btn-primary bm-mini-btn" : "rd-btn rd-btn-ghost bm-mini-btn";
    urlToggle.textContent = "Import from URL";
    urlToggle.addEventListener("click", () => {
      showUrlImport = !showUrlImport;
      if (showUrlImport) showAddCatalog = false;
      render();
    });

    const catToggle = document.createElement("button");
    catToggle.id = "bm-toggle-add-catalog";
    catToggle.type = "button";
    catToggle.className = showAddCatalog ? "rd-btn rd-btn-primary bm-mini-btn" : "rd-btn rd-btn-ghost bm-mini-btn";
    catToggle.textContent = "+ Custom Catalog / GitHub";
    catToggle.addEventListener("click", () => {
      showAddCatalog = !showAddCatalog;
      if (showAddCatalog) showUrlImport = false;
      render();
    });

    extraBtns.append(urlToggle, catToggle);
    container.append(srcStrip);

    // Optional Direct URL import box
    if (showUrlImport) {
      const form = document.createElement("form");
      form.id = "bm-url-import-form";
      form.className = "bm-inline-panel";
      const hint = document.createElement("span");
      hint.className = "bm-panel-hint";
      hint.textContent = "Paste any direct image, video, .zip pack, or .dd2vtt URL to download directly into your Library:";
      const row = document.createElement("div");
      row.className = "bm-inline-form-row";
      const urlIn = document.createElement("input");
      urlIn.type = "url";
      urlIn.required = true;
      urlIn.placeholder = "https://example.com/battlemap.png";
      urlIn.value = urlImportValue;
      urlIn.addEventListener("input", () => { urlImportValue = urlIn.value; });
      const titleIn = document.createElement("input");
      titleIn.type = "text";
      titleIn.placeholder = "Optional title…";
      titleIn.value = urlImportTitle;
      titleIn.addEventListener("input", () => { urlImportTitle = titleIn.value; });
      const goBtn = document.createElement("button");
      goBtn.type = "submit";
      goBtn.className = "rd-btn rd-btn-primary";
      goBtn.disabled = urlImporting;
      goBtn.textContent = urlImporting ? "Importing…" : "Import";
      row.append(urlIn, titleIn, goBtn);
      form.addEventListener("submit", (ev) => { ev.preventDefault(); void submitDirectUrlImport(); });
      form.append(hint, row);
      container.append(form);
    }

    // Optional Custom Catalog / GitHub Repo form
    if (showAddCatalog) {
      const form = document.createElement("form");
      form.id = "bm-custom-catalog-form";
      form.className = "bm-inline-panel";
      const hint = document.createElement("span");
      hint.className = "bm-panel-hint";
      hint.textContent = "Subscribe to a TT-Beamer JSON catalog URL (tt-beamer.map-catalog.v1) or a public GitHub map repository (e.g. owner/repo):";
      const row = document.createElement("div");
      row.className = "bm-inline-form-row";
      const urlIn = document.createElement("input");
      urlIn.type = "text";
      urlIn.required = true;
      urlIn.placeholder = "https://.../catalog.json or owner/repo";
      urlIn.value = customCatalogUrl;
      urlIn.addEventListener("input", () => { customCatalogUrl = urlIn.value; });
      const nameIn = document.createElement("input");
      nameIn.type = "text";
      nameIn.placeholder = "Display name (optional)";
      nameIn.value = customCatalogName;
      nameIn.addEventListener("input", () => { customCatalogName = nameIn.value; });
      const goBtn = document.createElement("button");
      goBtn.type = "submit";
      goBtn.className = "rd-btn rd-btn-primary";
      goBtn.disabled = addingCatalog;
      goBtn.textContent = addingCatalog ? "Adding…" : "Add Source";
      row.append(urlIn, nameIn, goBtn);
      form.addEventListener("submit", (ev) => { ev.preventDefault(); void submitAddCustomCatalog(); });
      form.append(hint, row);
      container.append(form);
    }

    // 2. Search + Sub-filter + Save-into-Category toolbar
    const toolbar = document.createElement("form");
    toolbar.className = "bm-toolbar";
    toolbar.addEventListener("submit", (ev) => {
      ev.preventDefault();
      void fetchOnlineBrowse({ resetPage: true });
    });

    const searchWrap = document.createElement("div");
    searchWrap.className = "bm-search-wrap";
    searchWrap.append(createSvgIcon(ICONS.search, 15));
    const searchIn = document.createElement("input");
    searchIn.id = "bm-online-search";
    searchIn.type = "search";
    searchIn.className = "bm-search-input";
    searchIn.placeholder = `Search ${activeSource?.name || "online library"}…`;
    searchIn.value = onlineQuery;
    searchIn.addEventListener("input", () => {
      onlineQuery = searchIn.value;
      if (onlineClearBtn) onlineClearBtn.hidden = !onlineQuery.trim();
    });
    const onlineClearBtn = document.createElement("button");
    onlineClearBtn.id = "bm-online-search-clear";
    onlineClearBtn.type = "button";
    onlineClearBtn.className = "bm-search-clear-btn";
    onlineClearBtn.textContent = "×";
    onlineClearBtn.title = "Remove search filter";
    onlineClearBtn.setAttribute("aria-label", "Remove search filter");
    onlineClearBtn.hidden = !onlineQuery.trim();
    onlineClearBtn.addEventListener("click", () => {
      onlineQuery = "";
      searchIn.value = "";
      onlineClearBtn.hidden = true;
      void fetchOnlineBrowse({ resetPage: true });
    });
    searchWrap.append(searchIn, onlineClearBtn);

    const searchBtn = document.createElement("button");
    searchBtn.type = "submit";
    searchBtn.className = "rd-btn rd-btn-primary bm-mini-btn";
    searchBtn.textContent = "Search";

    // Media type filter (All | Images | Video) for fast animated battlemap discovery
    const mediaGroup = document.createElement("div");
    mediaGroup.id = "bm-online-media-filter";
    mediaGroup.className = "bm-seg-group";
    mediaGroup.setAttribute("role", "group");
    mediaGroup.setAttribute("aria-label", "Filter online maps by media type");
    for (const [mId, mLabel] of [["all", "All"], ["image", "Images"], ["video", "Video"]]) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.dataset.onlineMediaType = mId;
      btn.className = onlineMediaType === mId ? "bm-seg-btn is-active" : "bm-seg-btn";
      btn.textContent = mLabel;
      btn.addEventListener("click", () => {
        if (onlineMediaType === mId) return;
        onlineMediaType = mId;
        // If user clicks Video on Reddit, jump straight to Animated / Video if currently on default r/battlemaps
        if (mId === "video" && onlineSourceId === "reddit" && onlineSubFilter === "battlemaps") {
          onlineSubFilter = "animated";
        } else if (mId === "image" && onlineSourceId === "reddit" && onlineSubFilter === "animated") {
          onlineSubFilter = "battlemaps";
        }
        void fetchOnlineBrowse({ resetPage: true });
      });
      mediaGroup.append(btn);
    }

    const saveCatWrap = document.createElement("label");
    saveCatWrap.className = "bm-sort-wrap";
    const saveCatLbl = document.createElement("span");
    saveCatLbl.textContent = "Save to:";
    const saveCatSel = document.createElement("select");
    saveCatSel.className = "bm-select";
    saveCatSel.add(new Option("Auto category", "auto", onlineTargetCategory === "auto", onlineTargetCategory === "auto"));
    for (const c of categories) {
      saveCatSel.add(new Option(c.label, c.id, c.id === onlineTargetCategory, c.id === onlineTargetCategory));
    }
    saveCatSel.addEventListener("change", () => { onlineTargetCategory = saveCatSel.value; });
    saveCatWrap.append(saveCatLbl, saveCatSel);

    toolbar.append(searchWrap, searchBtn, mediaGroup, saveCatWrap, extraBtns);
    container.append(toolbar);

    // Sub-filter chips for current source (clicking an already-active specific filter toggles it off back to "all"!)
    const defaultUnfilteredId = activeSource?.subFilters?.some(s => s.id === "all") ? "all" : "";
    if (activeSource?.subFilters?.length) {
      const subBar = document.createElement("div");
      subBar.className = "bm-cat-strip";
      for (const sf of activeSource.subFilters) {
        const isSelected = onlineSubFilter === sf.id || (!onlineSubFilter && sf.id === "all");
        const chip = document.createElement("button");
        chip.type = "button";
        chip.dataset.subFilterId = sf.id;
        chip.className = isSelected ? "bm-sub-chip is-active" : "bm-sub-chip";
        chip.textContent = sf.label;
        chip.title = isSelected && sf.id !== "all" ? `Click to remove "${sf.label}" filter` : `Filter by ${sf.label}`;
        chip.addEventListener("click", () => {
          if (isSelected && sf.id !== "all" && defaultUnfilteredId) {
            onlineSubFilter = defaultUnfilteredId;
          } else {
            onlineSubFilter = sf.id;
          }
          void fetchOnlineBrowse({ resetPage: true });
        });
        subBar.append(chip);
      }
      container.append(subBar);
    }

    // Active removable filter pills bar (so ANY search, subreddit/category filter, or media filter can be removed with 1 click!)
    const activeFilterPills = [];
    if (onlineQuery.trim()) {
      activeFilterPills.push({
        id: "query",
        label: `Search: "${onlineQuery.trim()}"`,
        onRemove: () => {
          onlineQuery = "";
          void fetchOnlineBrowse({ resetPage: true });
        },
      });
    }
    if (onlineSubFilter && onlineSubFilter !== "all" && defaultUnfilteredId) {
      const sfLabel = activeSource?.subFilters?.find(s => s.id === onlineSubFilter)?.label || onlineSubFilter;
      activeFilterPills.push({
        id: "subFilter",
        label: `Filter: ${sfLabel}`,
        onRemove: () => {
          onlineSubFilter = defaultUnfilteredId;
          void fetchOnlineBrowse({ resetPage: true });
        },
      });
    }
    if (onlineMediaType && onlineMediaType !== "all") {
      activeFilterPills.push({
        id: "mediaType",
        label: `Media: ${onlineMediaType === "video" ? "Video" : "Images"}`,
        onRemove: () => {
          onlineMediaType = "all";
          void fetchOnlineBrowse({ resetPage: true });
        },
      });
    }
    if (activeFilterPills.length > 0) {
      const activeBar = document.createElement("div");
      activeBar.id = "bm-online-active-filters";
      activeBar.className = "bm-active-filters";
      for (const pill of activeFilterPills) {
        const el = document.createElement("button");
        el.type = "button";
        el.className = "bm-active-filter-pill";
        el.dataset.removeFilter = pill.id;
        el.title = `Remove ${pill.label}`;
        el.append(document.createTextNode(pill.label), Object.assign(document.createElement("span"), { className: "bm-active-filter-x", textContent: "×" }));
        el.addEventListener("click", pill.onRemove);
        activeBar.append(el);
      }
      if (activeFilterPills.length > 1) {
        const clearAllFiltersBtn = document.createElement("button");
        clearAllFiltersBtn.id = "bm-online-clear-all-filters";
        clearAllFiltersBtn.type = "button";
        clearAllFiltersBtn.className = "bm-active-filter-reset";
        clearAllFiltersBtn.textContent = "Clear all filters";
        clearAllFiltersBtn.addEventListener("click", () => {
          onlineQuery = "";
          onlineMediaType = "all";
          if (defaultUnfilteredId) onlineSubFilter = defaultUnfilteredId;
          void fetchOnlineBrowse({ resetPage: true });
        });
        activeBar.append(clearAllFiltersBtn);
      }
      container.append(activeBar);
    }

    // 3. Online Results Grid
    if (onlineError) {
      const errBox = document.createElement("div");
      errBox.className = "bm-empty-state";
      const p = document.createElement("p");
      p.textContent = onlineError;
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "rd-btn rd-btn-ghost";
      retry.textContent = "Retry";
      retry.addEventListener("click", () => void fetchOnlineBrowse({ resetPage: false }));
      errBox.append(p, retry);
      container.append(errBox);
    } else if (onlineLoading) {
      const loading = document.createElement("div");
      loading.className = "bm-empty-state";
      loading.textContent = `Loading maps from ${activeSource?.name || "online source"}…`;
      container.append(loading);
    } else if (!onlineResults.length) {
      const empty = document.createElement("div");
      empty.className = "bm-empty-state";
      const emptyMsg = document.createElement("p");
      if (onlineMediaType === "video" && activeSource && Array.isArray(activeSource.mediaTypes) && !activeSource.mediaTypes.includes("video")) {
        emptyMsg.textContent = `${activeSource.name} only hosts static image maps. Switch to Reddit Battlemaps (Animated / Video) or add a custom GitHub/JSON video catalog to browse animated battlemaps.`;
      } else if (onlineMediaType === "video") {
        emptyMsg.textContent = "No animated video battlemaps matched this filter. Try clearing the search or importing a direct MP4/WEBM URL.";
      } else {
        emptyMsg.textContent = "No maps found for this query. Try another search term or sub-filter.";
      }
      empty.append(emptyMsg);
      const emptyActions = document.createElement("div");
      emptyActions.className = "bm-empty-actions";
      if (onlineMediaType === "video" && onlineSourceId !== "reddit" && onlineSources.some(s => s.id === "reddit")) {
        const switchRedditBtn = document.createElement("button");
        switchRedditBtn.type = "button";
        switchRedditBtn.className = "rd-btn rd-btn-primary";
        switchRedditBtn.textContent = "Browse Reddit Animated Videos";
        switchRedditBtn.addEventListener("click", () => {
          onlineSourceId = "reddit";
          onlineSubFilter = "animated";
          onlineQuery = "";
          void fetchOnlineBrowse({ resetPage: true });
        });
        emptyActions.append(switchRedditBtn);
      }
      if (onlineMediaType !== "all") {
        const showAllBtn = document.createElement("button");
        showAllBtn.type = "button";
        showAllBtn.className = "rd-btn rd-btn-ghost";
        showAllBtn.textContent = "Show All Media";
        showAllBtn.addEventListener("click", () => {
          onlineMediaType = "all";
          void fetchOnlineBrowse({ resetPage: true });
        });
        emptyActions.append(showAllBtn);
      }
      if (emptyActions.childElementCount) empty.append(emptyActions);
      container.append(empty);
    } else {
      const grid = document.createElement("div");
      grid.className = "bm-tile-grid";

      for (const item of onlineResults) {
        const key = item.externalKey || item.downloadUrl || item.title;
        const busy = downloadingKeys.has(key);
        const tile = document.createElement("article");
        tile.className = item.installed ? "bm-tile is-installed" : "bm-tile";

        const thumbWrap = document.createElement("div");
        thumbWrap.className = "bm-tile-thumb-wrap";
        const thumbBox = document.createElement("div");
        thumbBox.className = "bm-tile-thumb bm-tile-thumb-static";
        if (item.thumbUrl) {
          const img = document.createElement("img");
          img.src = item.thumbUrl;
          img.alt = item.title;
          img.loading = "lazy";
          img.decoding = "async";
          img.referrerPolicy = "no-referrer";
          thumbBox.append(img);
        } else {
          const ph = document.createElement("div");
          ph.className = "bm-tile-video-placeholder";
          ph.append(createSvgIcon(ICONS.video, 26));
          const lbl = document.createElement("span");
          lbl.textContent = item.mediaType === "video" ? "Video Map" : "Battlemap";
          ph.append(lbl);
          thumbBox.append(ph);
        }

        if (item.mediaType === "video" && item.downloadUrl) {
          attachVideoHoverPreview(thumbBox, item.downloadUrl, { isOnline: true });
        }

        const badgeRow = document.createElement("div");
        badgeRow.className = "bm-tile-badges";
        if (item.installed) {
          const b = document.createElement("span");
          b.className = "bm-badge is-installed";
          b.textContent = "IN LIBRARY";
          badgeRow.append(b);
        }
        if (item.isZipPack) {
          const b = document.createElement("span");
          b.className = "bm-badge";
          b.textContent = "PACK";
          badgeRow.append(b);
        } else if (item.mediaType === "video") {
          const b = document.createElement("span");
          b.className = "bm-badge is-video";
          b.textContent = "VIDEO";
          badgeRow.append(b);
        }
        thumbBox.append(badgeRow);
        thumbWrap.append(thumbBox);

        const body = document.createElement("div");
        body.className = "bm-tile-body";

        const titleEl = document.createElement("div");
        titleEl.className = "bm-tile-title";
        titleEl.textContent = item.title;
        titleEl.title = item.title;

        const metaEl = document.createElement("div");
        metaEl.className = "bm-tile-meta";
        const lic = document.createElement("span");
        lic.className = "bm-meta-lic";
        lic.textContent = item.license || item.author || activeSource?.name || "";
        lic.title = lic.textContent;
        metaEl.append(lic);
        if (item.sourceUrl) {
          const link = document.createElement("a");
          link.href = item.sourceUrl;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.className = "bm-meta-link";
          link.title = "Open original page";
          link.append(createSvgIcon(ICONS.external, 12));
          metaEl.append(link);
        }

        const actions = document.createElement("div");
        actions.className = "bm-tile-actions";

        const dlBtn = document.createElement("button");
        dlBtn.type = "button";
        dlBtn.className = item.installed ? "rd-btn rd-btn-ghost bm-tile-proj-btn" : "rd-btn rd-btn-primary bm-tile-proj-btn";
        dlBtn.disabled = busy;
        if (busy) {
          dlBtn.textContent = "Downloading…";
        } else if (item.installed) {
          dlBtn.append(createSvgIcon(ICONS.check, 14), document.createTextNode("Saved"));
        } else {
          dlBtn.append(createSvgIcon(ICONS.download, 14), document.createTextNode("Download"));
        }
        dlBtn.addEventListener("click", () => void downloadOnlineItem(item, { activate: false }));

        const projBtn = document.createElement("button");
        projBtn.type = "button";
        projBtn.className = "rd-btn rd-btn-ghost bm-mini-btn";
        projBtn.disabled = busy;
        projBtn.textContent = item.installed ? "Use map" : "Use now";
        projBtn.title = item.installed
          ? "Load this saved battlemap onto the tabletop immediately"
          : "Download into local Library and load directly onto the tabletop";
        projBtn.addEventListener("click", () => void downloadOnlineItem(item, { activate: true }));

        actions.append(dlBtn, projBtn);
        body.append(titleEl, metaEl, actions);
        tile.append(thumbWrap, body);
        grid.append(tile);
      }
      container.append(grid);

      // Pagination
      if (onlinePage > 1 || onlineHasMore) {
        const pager = document.createElement("div");
        pager.className = "bm-pager";
        const prevBtn = document.createElement("button");
        prevBtn.type = "button";
        prevBtn.className = "rd-btn rd-btn-ghost";
        prevBtn.textContent = "← Previous";
        prevBtn.disabled = onlinePage <= 1 || onlineLoading;
        prevBtn.addEventListener("click", () => {
          onlinePage = Math.max(1, onlinePage - 1);
          void fetchOnlineBrowse({ resetPage: false });
        });
        const pageInfo = document.createElement("span");
        pageInfo.className = "bm-pager-info";
        pageInfo.textContent = `Page ${onlinePage}${onlineTotal ? ` · ${onlineTotal} total` : ""}`;
        const nextBtn = document.createElement("button");
        nextBtn.type = "button";
        nextBtn.className = "rd-btn rd-btn-ghost";
        nextBtn.textContent = "Next →";
        nextBtn.disabled = !onlineHasMore || onlineLoading;
        nextBtn.addEventListener("click", () => {
          onlinePage++;
          void fetchOnlineBrowse({ resetPage: false });
        });
        pager.append(prevBtn, pageInfo, nextBtn);
        container.append(pager);
      }
    }

    // 4. External Portals Strip (Lost Atlas, 2-Minute Tabletop, Reddit)
    if (onlinePortals?.length) {
      const portalsSection = document.createElement("div");
      portalsSection.className = "bm-portals-section";
      const pHead = document.createElement("div");
      pHead.className = "bm-portals-head";
      pHead.innerHTML = "<strong>More free battlemap portals</strong><span>Download any image, video, .zip or .dd2vtt and drop it straight onto this window</span>";

      const pGrid = document.createElement("div");
      pGrid.className = "bm-portals-grid";
      for (const portal of onlinePortals) {
        const a = document.createElement("a");
        a.className = "bm-portal-card";
        a.href = portal.url;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        const top = document.createElement("div");
        top.className = "bm-portal-top";
        const nm = document.createElement("strong");
        nm.textContent = portal.name;
        const bg = document.createElement("span");
        bg.className = "bm-source-lic";
        bg.textContent = portal.badge || "Portal";
        top.append(nm, bg);
        const desc = document.createElement("span");
        desc.className = "bm-portal-desc";
        desc.textContent = portal.description;
        a.append(top, desc);
        pGrid.append(a);
      }
      portalsSection.append(pHead, pGrid);
      container.append(portalsSection);
    }
  }

  function buildEditPopupModal(editItem, categories) {
    const overlay = document.createElement("div");
    overlay.id = "bm-edit-modal-backdrop";
    overlay.className = "bm-edit-modal-backdrop";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-label", `Edit ${editItem.title || editItem.name}`);
    overlay.addEventListener("click", (ev) => {
      if (ev.target === overlay) {
        editingItemName = null;
        render();
      }
    });

    const form = document.createElement("form");
    form.id = "bm-edit-modal";
    form.className = "bm-edit-modal";
    form.addEventListener("click", (ev) => ev.stopPropagation());

    const head = document.createElement("div");
    head.className = "bm-edit-modal-head";
    const h3 = document.createElement("h3");
    h3.textContent = "Edit Battlemap";
    const xBtn = document.createElement("button");
    xBtn.id = "bm-edit-close-btn";
    xBtn.type = "button";
    xBtn.className = "rd-btn rd-btn-ghost bm-close-btn";
    xBtn.textContent = "×";
    xBtn.setAttribute("aria-label", "Close edit popup");
    xBtn.addEventListener("click", () => {
      editingItemName = null;
      render();
    });
    head.append(h3, xBtn);

    // Top preview + file details card
    const previewRow = document.createElement("div");
    previewRow.className = "bm-edit-preview-row";

    const thumbBox = document.createElement("div");
    thumbBox.className = "bm-edit-preview-thumb";
    if (editItem.thumbSrc) {
      const img = document.createElement("img");
      img.src = editItem.thumbSrc;
      img.alt = editItem.title || editItem.name;
      thumbBox.append(img);
    } else {
      const ph = document.createElement("div");
      ph.className = "bm-tile-video-placeholder";
      ph.append(createSvgIcon(ICONS.video, 22));
      thumbBox.append(ph);
    }

    const metaCol = document.createElement("div");
    metaCol.className = "bm-edit-preview-meta";
    const fileStrong = document.createElement("strong");
    fileStrong.textContent = editItem.name;
    fileStrong.title = editItem.name;
    const detailLine = document.createElement("span");
    const detailParts = [
      editItem.mediaType === "video" ? "Video" : "Image",
      formatFileSize(editItem.sizeBytes),
    ];
    if (editItem.width && editItem.height) detailParts.push(`${editItem.width}×${editItem.height}`);
    if (editItem.settings?.gridCols && editItem.settings?.gridRows) {
      detailParts.push(`Grid ${editItem.settings.gridCols}×${editItem.settings.gridRows}`);
    }
    detailLine.textContent = detailParts.join(" · ");

    const creditLine = document.createElement("span");
    const creditParts = [];
    if (editItem.author) creditParts.push(`By ${editItem.author}`);
    if (editItem.license) creditParts.push(editItem.license);
    creditLine.textContent = creditParts.join(" · ");
    metaCol.append(fileStrong, detailLine);
    if (creditLine.textContent) metaCol.append(creditLine);
    if (editItem.sourceUrl) {
      const srcLink = document.createElement("a");
      srcLink.href = editItem.sourceUrl;
      srcLink.target = "_blank";
      srcLink.rel = "noopener noreferrer";
      srcLink.className = "bm-edit-source-link";
      srcLink.append(document.createTextNode("Open original source "), createSvgIcon(ICONS.external, 12));
      metaCol.append(srcLink);
    }

    previewRow.append(thumbBox, metaCol);

    // Form Fields
    const body = document.createElement("div");
    body.className = "bm-edit-modal-body";

    const titleField = document.createElement("label");
    titleField.className = "bm-field";
    titleField.innerHTML = "<span>Title</span>";
    const titleIn = document.createElement("input");
    titleIn.id = "bm-edit-title";
    titleIn.type = "text";
    titleIn.maxLength = 120;
    titleIn.value = editItem.title || "";
    titleIn.required = true;
    titleField.append(titleIn);

    const catField = document.createElement("label");
    catField.className = "bm-field";
    catField.innerHTML = "<span>Category</span>";
    const catSel = document.createElement("select");
    catSel.id = "bm-edit-category";
    for (const c of categories) {
      catSel.add(new Option(c.label, c.id, c.id === editItem.category, c.id === editItem.category));
    }
    catField.append(catSel);

    const tagsField = document.createElement("label");
    tagsField.className = "bm-field";
    tagsField.innerHTML = "<span>Tags (comma separated)</span>";
    const tagsIn = document.createElement("input");
    tagsIn.id = "bm-edit-tags";
    tagsIn.type = "text";
    tagsIn.placeholder = "e.g. dungeon, boss, night, river";
    tagsIn.value = (editItem.tags || []).join(", ");
    tagsField.append(tagsIn);

    const favLabel = document.createElement("label");
    favLabel.className = "bm-edit-check-row";
    const favCheck = document.createElement("input");
    favCheck.id = "bm-edit-favorite";
    favCheck.type = "checkbox";
    favCheck.checked = Boolean(editItem.favorite);
    const favText = document.createElement("span");
    favText.textContent = "Pin as ★ Favorite";
    favLabel.append(favCheck, favText);

    body.append(previewRow, titleField, catField, tagsField, favLabel);

    // Footer Actions
    const foot = document.createElement("div");
    foot.className = "bm-edit-modal-foot";

    const leftFoot = document.createElement("div");
    leftFoot.className = "bm-edit-btns";
    const openVersBtn = document.createElement("button");
    openVersBtn.id = "bm-edit-open-versions";
    openVersBtn.type = "button";
    openVersBtn.className = "rd-btn rd-btn-ghost bm-mini-btn";
    const editVersions = getVersionsForItem(getLibraryData?.()?.items || [], editItem);
    openVersBtn.textContent = `Manage Versions (${editVersions.length}) →`;
    openVersBtn.title = "Switch, rename, upload, or delete versions of this battlemap";
    openVersBtn.addEventListener("click", () => {
      editingItemName = null;
      versionsModalRootId = getVersionRootId(editItem);
      versionsRenameId = null;
      versionsConfirmDeleteId = null;
      versionsError = "";
      versionsNotice = "";
      render();
    });
    leftFoot.append(openVersBtn);
    if (editItem.settings && Object.keys(editItem.settings).length > 0) {
      const resetSettingsBtn = document.createElement("button");
      resetSettingsBtn.id = "bm-edit-reset-settings";
      resetSettingsBtn.type = "button";
      resetSettingsBtn.className = "rd-btn rd-btn-ghost bm-mini-btn";
      resetSettingsBtn.textContent = "Reset fit/rotation";
      resetSettingsBtn.title = "Clear remembered fit, rotation and brightness for this map";
      resetSettingsBtn.addEventListener("click", () => {
        void saveItemEdits(editItem, { settings: null });
      });
      leftFoot.append(resetSettingsBtn);
    }

    const rightFoot = document.createElement("div");
    rightFoot.className = "bm-edit-btns";
    const cancelBtn = document.createElement("button");
    cancelBtn.id = "bm-edit-cancel-btn";
    cancelBtn.type = "button";
    cancelBtn.className = "rd-btn rd-btn-ghost";
    cancelBtn.textContent = "Cancel";
    cancelBtn.addEventListener("click", () => {
      editingItemName = null;
      render();
    });
    const saveBtn = document.createElement("button");
    saveBtn.id = "bm-edit-save-btn";
    saveBtn.type = "submit";
    saveBtn.className = "rd-btn rd-btn-primary";
    saveBtn.textContent = "Save changes";
    rightFoot.append(cancelBtn, saveBtn);
    foot.append(leftFoot, rightFoot);

    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      void saveItemEdits(editItem, {
        title: titleIn.value.trim(),
        category: catSel.value,
        tags: tagsIn.value,
        favorite: favCheck.checked,
      });
    });

    form.append(head, body, foot);
    overlay.append(form);
    setTimeout(() => titleIn.focus(), 15);
    return overlay;
  }

  function buildGeneratePopupModal(categories) {
    const studio = window.TT_BEAMER_AI_STUDIO_SETTINGS;
    const aiCap = getAiCapability();
    const prefs = studio?.getPrefs?.() || {};
    const installedModels = aiCap.installedModels || [];
    const activeModelId = installedModels.some(m => m.id === prefs.inpaintModel)
      ? prefs.inpaintModel
      : (installedModels[0]?.id || "");
    const activeSpeed = prefs.inpaintSpeedMode || "fast";

    const overlay = document.createElement("div");
    overlay.id = "bm-generate-modal-overlay";
    overlay.className = "bm-edit-modal-backdrop";
    overlay.addEventListener("click", (ev) => {
      if (ev.target === overlay && !genRunning) {
        showGeneratePopup = false;
        genError = "";
        render();
      }
    });

    const form = document.createElement("form");
    form.id = "bm-generate-modal";
    form.className = "bm-edit-modal bm-generate-modal";
    form.setAttribute("role", "dialog");
    form.setAttribute("aria-modal", "true");
    form.setAttribute("aria-label", "Generate Battlemap with AI");

    const head = document.createElement("div");
    head.className = "bm-edit-modal-head";
    const h3 = document.createElement("h3");
    h3.className = "bm-modal-head-title-row";
    h3.append(document.createTextNode("Create Battlemap with AI"), createLocalAiBadge("Local · Free", { header: true }));
    const xBtn = document.createElement("button");
    xBtn.id = "bm-gen-close-btn";
    xBtn.type = "button";
    xBtn.className = "rd-btn rd-btn-ghost bm-close-btn";
    xBtn.textContent = "×";
    xBtn.disabled = genRunning;
    xBtn.setAttribute("aria-label", "Close AI Battlemap Generator");
    xBtn.addEventListener("click", () => {
      if (genRunning) return;
      showGeneratePopup = false;
      genError = "";
      render();
    });
    head.append(h3, xBtn);

    const body = document.createElement("div");
    body.className = "bm-edit-modal-body";

    if (genError) {
      const errBanner = document.createElement("div");
      errBanner.className = "bm-banner is-error";
      errBanner.textContent = genError;
      body.append(errBanner);
    }

    if (genResultItem && !genRunning) {
      const resultCard = document.createElement("div");
      resultCard.className = "bm-gen-result-card";
      const thumb = document.createElement("img");
      thumb.className = "bm-gen-result-thumb";
      thumb.src = genResultItem.thumbSrc || genResultItem.src;
      thumb.alt = genResultItem.title || "Generated battlemap";
      const info = document.createElement("div");
      info.className = "bm-gen-result-info";
      const rTitle = document.createElement("strong");
      rTitle.textContent = genResultItem.title || "Generated Battlemap";
      const rMeta = document.createElement("span");
      rMeta.textContent = `${genResultItem.width || "?"}×${genResultItem.height || "?"} · Saved to your Library`;
      const rBtns = document.createElement("div");
      rBtns.className = "bm-edit-btns";
      const useNowBtn = document.createElement("button");
      useNowBtn.id = "bm-gen-use-now-btn";
      useNowBtn.type = "button";
      useNowBtn.className = "rd-btn rd-btn-primary bm-mini-btn";
      useNowBtn.textContent = "Use on table";
      useNowBtn.addEventListener("click", async () => {
        const chosen = genResultItem;
        showGeneratePopup = false;
        await onActivateMap(chosen);
        close();
      });
      const openEdBtn = document.createElement("button");
      openEdBtn.type = "button";
      openEdBtn.className = "rd-btn rd-btn-ghost bm-mini-btn";
      openEdBtn.textContent = "Open in AI Editor →";
      openEdBtn.addEventListener("click", () => {
        const chosen = genResultItem;
        showGeneratePopup = false;
        render();
        onOpenEditor?.(chosen);
      });
      rBtns.append(useNowBtn, openEdBtn);
      info.append(rTitle, rMeta, rBtns);
      resultCard.append(thumb, info);
      body.append(resultCard);
    }

    // Prompt field
    const promptField = document.createElement("label");
    promptField.className = "bm-field";
    const pLbl = document.createElement("span");
    pLbl.textContent = "Describe your battlemap (top-down 2D view is added automatically)";
    const promptIn = document.createElement("textarea");
    promptIn.id = "bm-gen-prompt";
    promptIn.rows = 3;
    promptIn.placeholder = "e.g. Ancient sunken temple courtyard in a misty swamp with broken stone bridges and glowing runes…";
    promptIn.value = genPrompt;
    promptIn.disabled = genRunning;
    promptIn.required = true;
    promptIn.addEventListener("input", () => { genPrompt = promptIn.value; });
    promptField.append(pLbl, promptIn);

    const chips = document.createElement("div");
    chips.className = "bm-inpaint-suggestions";
    for (const s of GENERATE_PROMPT_SUGGESTIONS) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "bm-suggestion-chip";
      chip.textContent = s.split(" ").slice(0, 3).join(" ");
      chip.title = s;
      chip.disabled = genRunning;
      chip.addEventListener("click", () => {
        genPrompt = s;
        promptIn.value = s;
      });
      chips.append(chip);
    }

    // Two-column compact metadata row: Title + Category
    const metaGrid = document.createElement("div");
    metaGrid.className = "bm-gen-grid-2";

    const titleField = document.createElement("label");
    titleField.className = "bm-field";
    titleField.innerHTML = "<span>Title (optional)</span>";
    const titleIn = document.createElement("input");
    titleIn.id = "bm-gen-title";
    titleIn.type = "text";
    titleIn.maxLength = 100;
    titleIn.placeholder = "Auto-named from prompt";
    titleIn.value = genTitle;
    titleIn.disabled = genRunning;
    titleIn.addEventListener("input", () => { genTitle = titleIn.value; });
    titleField.append(titleIn);

    const catField = document.createElement("label");
    catField.className = "bm-field";
    catField.innerHTML = "<span>Category</span>";
    const catSel = document.createElement("select");
    catSel.id = "bm-gen-category";
    catSel.disabled = genRunning;
    catSel.add(new Option("Auto-detect", "auto", genCategory === "auto", genCategory === "auto"));
    for (const c of categories) {
      catSel.add(new Option(c.label, c.id, c.id === genCategory, c.id === genCategory));
    }
    catSel.addEventListener("change", () => { genCategory = catSel.value; });
    catField.append(catSel);
    metaGrid.append(titleField, catField);

    // Format + Grid row
    const fmtGrid = document.createElement("div");
    fmtGrid.className = "bm-gen-grid-2";

    const aspectField = document.createElement("label");
    aspectField.className = "bm-field";
    aspectField.innerHTML = "<span>Aspect ratio</span>";
    const aspectSel = document.createElement("select");
    aspectSel.id = "bm-gen-aspect";
    aspectSel.disabled = genRunning;
    for (const a of GENERATE_ASPECT_OPTIONS) {
      aspectSel.add(new Option(a.label, a.id, a.id === genAspect, a.id === genAspect));
    }
    aspectSel.addEventListener("change", () => { genAspect = aspectSel.value; });
    aspectField.append(aspectSel);

    const gridCheckWrap = document.createElement("label");
    gridCheckWrap.className = "bm-edit-check-row bm-gen-grid-check";
    const gridChk = document.createElement("input");
    gridChk.id = "bm-gen-grid";
    gridChk.type = "checkbox";
    gridChk.checked = genIncludeGrid;
    gridChk.disabled = genRunning;
    gridChk.addEventListener("change", () => { genIncludeGrid = gridChk.checked; });
    const gridTxt = document.createElement("span");
    gridTxt.textContent = "Draw subtle square grid in image";
    gridCheckWrap.append(gridChk, gridTxt);
    fmtGrid.append(aspectField, gridCheckWrap);

    // Installed-only AI Model block + aligned AI Settings link
    const modelBlock = document.createElement("div");
    modelBlock.className = "bm-ai-engine-box";
    const modelHead = document.createElement("div");
    modelHead.className = "bm-ai-model-head";
    const mSpan = document.createElement("label");
    mSpan.htmlFor = "bm-gen-model-select";
    mSpan.className = "bm-ai-model-label";
    mSpan.textContent = "AI Model";
    const aiSettingsLink = document.createElement("button");
    aiSettingsLink.id = "bm-gen-ai-settings-link";
    aiSettingsLink.type = "button";
    aiSettingsLink.className = "bm-ai-settings-inline-link";
    aiSettingsLink.textContent = "AI Settings →";
    aiSettingsLink.title = "Install or configure AI models under Settings → AI";
    aiSettingsLink.addEventListener("click", () => {
      showGeneratePopup = false;
      studio?.openAiSettingsPage?.("inpaint");
    });
    modelHead.append(mSpan, aiSettingsLink);

    const modelSel = document.createElement("select");
    modelSel.id = "bm-gen-model-select";
    modelSel.className = "bm-ai-model-select";
    modelSel.disabled = genRunning || installedModels.length === 0;
    for (const m of installedModels) {
      modelSel.add(new Option(m.simpleLabel || m.name.split(" (")[0], m.id, m.id === activeModelId, m.id === activeModelId));
    }
    modelSel.addEventListener("change", () => {
      studio?.setPref?.("inpaintModel", modelSel.value);
      render();
    });
    modelBlock.append(modelHead, modelSel);

    // Detail & Speed Preset (Draft / Balanced / High Detail)
    const speedWrap = document.createElement("div");
    speedWrap.className = "bm-gen-speed-wrap";
    const speedRow = document.createElement("div");
    speedRow.className = "bm-inpaint-speed-row";
    const speedSeg = document.createElement("div");
    speedSeg.className = "bm-inpaint-speed-seg is-full";
    speedSeg.setAttribute("role", "group");
    speedSeg.setAttribute("aria-label", "Detail and speed preset");
    for (const [id, lbl] of [
      ["turbo", "Draft"],
      ["fast", "Balanced"],
      ["quality", "High Detail"],
    ]) {
      const sb = document.createElement("button");
      sb.type = "button";
      sb.dataset.genSpeed = id;
      sb.className = `bm-seg-btn${activeSpeed === id ? " is-active" : ""}`;
      sb.textContent = lbl;
      sb.title = describePresetForModel(activeModelId, id);
      sb.disabled = genRunning;
      sb.addEventListener("click", () => {
        studio?.setPref?.("inpaintSpeedMode", id);
        render();
      });
      speedSeg.append(sb);
    }
    speedRow.append(speedSeg);
    const speedDesc = document.createElement("span");
    speedDesc.className = "ai-speed-hint";
    speedDesc.textContent = describePresetForModel(activeModelId, activeSpeed);
    speedWrap.append(speedRow, speedDesc);
    modelBlock.append(speedWrap);

    body.append(promptField, chips, metaGrid, fmtGrid, modelBlock);

    // Optional inline System & Negative Prompt customization drawer for Create with AI
    const genTpls = studio?.getPromptTemplates?.() || { defaults: {}, active: {}, custom: {} };
    const genPromptDrawer = document.createElement("details");
    genPromptDrawer.id = "bm-gen-prompt-settings-drawer";
    genPromptDrawer.className = "bm-prompt-override-drawer";
    genPromptDrawer.open = Boolean(document.getElementById("bm-gen-prompt-settings-drawer")?.open);
    const genSum = document.createElement("summary");
    genSum.className = "ai-prompt-drawer-summary";
    genSum.append(Object.assign(document.createElement("span"), { textContent: "System & Negative Prompt (Optional)" }));
    const genCustomBadge = Object.assign(document.createElement("span"), {
      className: "ai-model-badge is-selected-pill",
      textContent: "Custom",
      hidden: !Boolean(genTpls.custom?.generateSystemPrompt || genTpls.custom?.generateNegativePrompt),
    });
    genSum.append(genCustomBadge);
    const genDrawerBody = document.createElement("div");
    genDrawerBody.className = "ai-prompt-drawer-body";
    const genSysFld = document.createElement("label");
    genSysFld.className = "bm-field";
    genSysFld.innerHTML = "<span>System prompt ({prompt} inserts your description)</span>";
    const genSysTa = document.createElement("textarea");
    genSysTa.id = "bm-gen-system-prompt";
    genSysTa.rows = 3;
    genSysTa.disabled = genRunning;
    genSysTa.value = genTpls.active?.generateSystemPrompt || "";
    const genNegFld = document.createElement("label");
    genNegFld.className = "bm-field";
    genNegFld.innerHTML = "<span>Negative prompt</span>";
    const genNegTa = document.createElement("textarea");
    genNegTa.id = "bm-gen-negative-prompt";
    genNegTa.rows = 2;
    genNegTa.disabled = genRunning;
    genNegTa.value = genTpls.active?.generateNegativePrompt || "";
    const syncGenPromptPrefs = () => {
      const sv = genSysTa.value.trim();
      const nv = genNegTa.value.trim();
      const sCustom = (sv && sv !== genTpls.defaults?.generateSystemPrompt) ? sv : "";
      const nCustom = (nv && nv !== genTpls.defaults?.generateNegativePrompt) ? nv : "";
      studio?.setPref?.("generateSystemPrompt", sCustom, { silent: true });
      studio?.setPref?.("generateNegativePrompt", nCustom, { silent: true });
      genCustomBadge.hidden = !Boolean(sCustom || nCustom);
    };
    genSysTa.addEventListener("input", syncGenPromptPrefs);
    genSysTa.addEventListener("change", syncGenPromptPrefs);
    genNegTa.addEventListener("input", syncGenPromptPrefs);
    genNegTa.addEventListener("change", syncGenPromptPrefs);
    genSysFld.append(genSysTa);
    genNegFld.append(genNegTa);

    const genResetBtn = document.createElement("button");
    genResetBtn.id = "bm-gen-prompts-reset";
    genResetBtn.type = "button";
    genResetBtn.className = "rd-btn rd-btn-ghost bm-mini-btn";
    genResetBtn.textContent = "Reset to defaults";
    genResetBtn.disabled = genRunning;
    genResetBtn.addEventListener("click", () => {
      studio?.setPref?.("generateSystemPrompt", "", { silent: true });
      studio?.setPref?.("generateNegativePrompt", "", { silent: true });
      genSysTa.value = genTpls.defaults?.generateSystemPrompt || "";
      genNegTa.value = genTpls.defaults?.generateNegativePrompt || "";
      genCustomBadge.hidden = true;
    });
    genDrawerBody.append(genSysFld, genNegFld, genResetBtn);
    genPromptDrawer.append(genSum, genDrawerBody);
    body.append(genPromptDrawer);

    if (genRunning) {
      const progBox = document.createElement("div");
      progBox.className = "xeno-voice-install-progress-box";
      const etaLabel = studio?.formatEtaBadge?.(genEtaSec) || "";
      progBox.innerHTML = `<div class="xeno-install-progress-head"><span id="bm-gen-progress-stage">${genStage || "Generating battlemap…"}</span><span class="ai-progress-head-right"><span id="bm-gen-progress-eta" class="ai-eta-badge"${etaLabel ? "" : " hidden"}>${etaLabel}</span><strong id="bm-gen-progress-pct">${Math.round(genProgress)}%</strong></span></div><div class="xeno-voice-progress"><div id="bm-gen-progress-fill" class="xeno-voice-progress-fill" style="width:${Math.max(4, Math.min(100, genProgress))}%"></div></div>`;
      body.append(progBox);
    }

    const foot = document.createElement("div");
    foot.className = "bm-edit-modal-foot";
    const leftFoot = document.createElement("div");
    leftFoot.className = "bm-edit-btns";
    if (genRunning) {
      const abortBtn = document.createElement("button");
      abortBtn.type = "button";
      abortBtn.className = "rd-btn rd-btn-ghost is-danger bm-mini-btn";
      abortBtn.textContent = "Cancel generation";
      abortBtn.addEventListener("click", async () => {
        await apiJson("/api/platform/battlemaps/generate/cancel", { method: "POST" }).catch(() => {});
        stopGeneratePoll();
        genRunning = false;
        genEtaSec = null;
        genError = "";
        render();
      });
      leftFoot.append(abortBtn);
    }
    const rightFoot = document.createElement("div");
    rightFoot.className = "bm-edit-btns";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "rd-btn rd-btn-ghost";
    cancelBtn.textContent = "Close";
    cancelBtn.disabled = genRunning;
    cancelBtn.addEventListener("click", () => {
      if (genRunning) return;
      showGeneratePopup = false;
      genError = "";
      render();
    });
    const submitBtn = document.createElement("button");
    submitBtn.id = "bm-gen-submit-btn";
    submitBtn.type = "submit";
    submitBtn.className = "rd-btn rd-btn-primary";
    submitBtn.textContent = genRunning ? "Generating…" : "Generate Battlemap";
    submitBtn.disabled = genRunning || !aiCap.aiReady;
    rightFoot.append(cancelBtn, submitBtn);
    foot.append(leftFoot, rightFoot);

    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      if (!genRunning) void submitGenerateBattlemap();
    });

    form.append(head, body, foot);
    overlay.append(form);
    if (!genRunning && !genResultItem) setTimeout(() => promptIn.focus(), 15);
    return overlay;
  }

  function buildAnimatePopupModal(targetItem, allLibItems = []) {
    const i2vCap = getI2vCapability();
    const studio = window.TT_BEAMER_AI_STUDIO_SETTINGS;
    const prefs = studio?.getPrefs?.() || {};
    const installedModels = i2vCap.installedModels || [];
    const activeModelId = installedModels.some(m => m.id === prefs.i2vModel)
      ? prefs.i2vModel
      : (installedModels[0]?.id || prefs.i2vModel || "ltx-video-distilled");
    const familyVersions = getVersionsForItem(allLibItems, targetItem);
    const versionsList = familyVersions.length ? familyVersions : [targetItem];
    const staticVersions = versionsList.filter(v => v.mediaType !== "video");
    const effectiveTarget = targetItem.mediaType === "video" && staticVersions.length
      ? staticVersions[0]
      : targetItem;
    if (effectiveTarget.id !== animateTargetItemId) {
      animateTargetItemId = effectiveTarget.id;
    }

    const overlay = document.createElement("div");
    overlay.id = "bm-animate-popup-overlay";
    overlay.className = "bm-edit-modal-backdrop";
    overlay.addEventListener("click", (ev) => {
      if (ev.target === overlay && !animRunning) {
        animateTargetItemId = null;
        animError = "";
        render();
      }
    });

    const form = document.createElement("form");
    form.id = "bm-animate-popup-form";
    form.className = "bm-edit-modal bm-generate-modal";
    form.setAttribute("role", "dialog");
    form.setAttribute("aria-modal", "true");
    form.setAttribute("aria-label", "Animate Battlemap with AI");

    const head = document.createElement("div");
    head.className = "bm-edit-modal-head";
    const h3 = document.createElement("h3");
    h3.className = "bm-modal-head-title-row";
    h3.append(document.createTextNode("Animate Battlemap with AI"), createLocalAiBadge("Local · Free", { header: true }));
    const xBtn = document.createElement("button");
    xBtn.id = "bm-anim-close-btn";
    xBtn.type = "button";
    xBtn.className = "rd-btn rd-btn-ghost bm-close-btn";
    xBtn.textContent = "×";
    xBtn.disabled = animRunning;
    xBtn.setAttribute("aria-label", "Close AI Animate popup");
    xBtn.addEventListener("click", () => {
      if (animRunning) return;
      animateTargetItemId = null;
      animError = "";
      render();
    });
    head.append(h3, xBtn);

    const body = document.createElement("div");
    body.className = "bm-edit-modal-body";

    if (animError) {
      const errBanner = document.createElement("div");
      errBanner.className = "bm-banner is-error";
      errBanner.textContent = animError;
      body.append(errBanner);
    }

    // Source battlemap preview strip
    const srcStrip = document.createElement("div");
    srcStrip.className = "bm-anim-source-strip";
    if (effectiveTarget.thumbSrc || effectiveTarget.src) {
      const th = document.createElement("img");
      th.className = "bm-gen-result-thumb";
      th.src = effectiveTarget.thumbSrc || effectiveTarget.src;
      th.alt = effectiveTarget.title || effectiveTarget.name;
      srcStrip.append(th);
    }
    const srcInfo = document.createElement("div");
    srcInfo.className = "bm-gen-result-info";
    const srcTitle = document.createElement("strong");
    srcTitle.textContent = effectiveTarget.title || effectiveTarget.name;
    const srcMeta = document.createElement("span");
    srcMeta.textContent = `${effectiveTarget.width && effectiveTarget.height ? `${effectiveTarget.width}×${effectiveTarget.height} · ` : ""}Creates a new seamless looping MP4 version (HD sharpness preserved)`;
    srcInfo.append(srcTitle, srcMeta);
    srcStrip.append(srcInfo);
    body.append(srcStrip);

    // Explicit Source Version dropdown + optional new Version Name!
    const verMetaGrid = document.createElement("div");
    verMetaGrid.className = "bm-gen-grid-2";

    const srcVerField = document.createElement("label");
    srcVerField.className = "bm-field";
    srcVerField.innerHTML = "<span>Source version to animate</span>";
    const srcVerSel = document.createElement("select");
    srcVerSel.id = "bm-anim-source-version";
    srcVerSel.disabled = animRunning || staticVersions.length === 0;
    for (const v of versionsList) {
      const vTag = v.versionLabel || (!v.parentId ? "Original" : `Version ${v.versionNumber || 2}`);
      const isVid = v.mediaType === "video";
      const opt = new Option(
        `v${v.versionNumber || 1} · ${vTag}${isVid ? " (Video — already animated)" : ""}`,
        v.id,
        v.id === effectiveTarget.id,
        v.id === effectiveTarget.id,
      );
      opt.disabled = isVid;
      srcVerSel.add(opt);
    }
    srcVerSel.addEventListener("change", () => {
      if (!srcVerSel.value) return;
      animateTargetItemId = srcVerSel.value;
      selectedVersionByRoot.set(getVersionRootId(effectiveTarget), srcVerSel.value);
      animResultItem = null;
      animError = "";
      render();
    });
    srcVerField.append(srcVerSel);

    const newVerField = document.createElement("label");
    newVerField.className = "bm-field";
    newVerField.innerHTML = "<span>New version name (optional)</span>";
    const newVerIn = document.createElement("input");
    newVerIn.id = "bm-anim-version-label";
    newVerIn.type = "text";
    newVerIn.maxLength = 80;
    newVerIn.placeholder = "e.g. Animated · Wind & Sunlight";
    newVerIn.value = animVersionLabel;
    newVerIn.disabled = animRunning;
    newVerIn.addEventListener("input", () => { animVersionLabel = newVerIn.value; });
    newVerField.append(newVerIn);
    verMetaGrid.append(srcVerField, newVerField);
    body.append(verMetaGrid);

    // Result preview card when animation completes
    if (animResultItem && !animRunning) {
      const resultCard = document.createElement("div");
      resultCard.className = "bm-gen-result-card";
      const vid = document.createElement("video");
      vid.className = "bm-gen-result-thumb";
      vid.src = animResultItem.src;
      vid.autoplay = true;
      vid.muted = true;
      vid.loop = true;
      vid.playsInline = true;
      const info = document.createElement("div");
      info.className = "bm-gen-result-info";
      const rTitle = document.createElement("strong");
      rTitle.textContent = animResultItem.versionLabel || "Animated Loop Ready";
      const rMeta = document.createElement("span");
      rMeta.textContent = `Seamless looping video · ${formatFileSize(animResultItem.sizeBytes)}`;
      const rBtns = document.createElement("div");
      rBtns.className = "bm-edit-btns";
      const useNowBtn = document.createElement("button");
      useNowBtn.id = "bm-anim-use-now-btn";
      useNowBtn.type = "button";
      useNowBtn.className = "rd-btn rd-btn-primary bm-mini-btn";
      useNowBtn.textContent = "Use on table";
      useNowBtn.addEventListener("click", async () => {
        const chosen = animResultItem;
        animateTargetItemId = null;
        await onActivateMap(chosen);
        close();
      });
      rBtns.append(useNowBtn);
      info.append(rTitle, rMeta, rBtns);
      resultCard.append(vid, info);
      body.append(resultCard);
    }

    // Motion prompt
    const promptField = document.createElement("label");
    promptField.className = "bm-field";
    const pLbl = document.createElement("span");
    pLbl.textContent = "What should move? (describe environmental details like swaying trees, drifting mist, water ripples)";
    const promptIn = document.createElement("textarea");
    promptIn.id = "bm-anim-prompt";
    promptIn.rows = 3;
    promptIn.placeholder = "e.g. Gentle wind swaying tree canopies, drifting mist, soft dappled sunlight…";
    promptIn.value = animPrompt;
    promptIn.disabled = animRunning;
    promptIn.addEventListener("input", () => { animPrompt = promptIn.value; });
    promptField.append(pLbl, promptIn);

    const chips = document.createElement("div");
    chips.className = "bm-inpaint-suggestions";
    for (const s of ANIMATE_PROMPT_SUGGESTIONS) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "bm-suggestion-chip";
      chip.textContent = s.label;
      chip.title = s.prompt;
      chip.disabled = animRunning;
      chip.addEventListener("click", () => {
        animPrompt = s.prompt;
        promptIn.value = s.prompt;
      });
      chips.append(chip);
    }

    // Duration + Loop Mode
    const optGrid = document.createElement("div");
    optGrid.className = "bm-gen-grid-2";

    const durField = document.createElement("label");
    durField.className = "bm-field";
    durField.innerHTML = "<span>Loop length</span>";
    const durSel = document.createElement("select");
    durSel.id = "bm-anim-duration";
    durSel.disabled = animRunning;
    for (const d of ANIMATE_DURATION_OPTIONS) {
      durSel.add(new Option(d.label, String(d.sec), d.sec === animDurationSec, d.sec === animDurationSec));
    }
    durSel.addEventListener("change", () => { animDurationSec = Number(durSel.value) || 4; });
    durField.append(durSel);

    const loopField = document.createElement("label");
    loopField.className = "bm-field";
    loopField.innerHTML = "<span>Seamless loop method</span>";
    const loopSel = document.createElement("select");
    loopSel.id = "bm-anim-loop-strategy";
    loopSel.disabled = animRunning;
    for (const [lid, llbl] of [
      ["flf2v-native", "Automatic seamless loop"],
      ["ffmpeg-crossfade", "Crossfade loop (loop_video.sh)"],
    ]) {
      loopSel.add(new Option(llbl, lid, lid === animLoopStrategy, lid === animLoopStrategy));
    }
    loopSel.addEventListener("change", () => {
      animLoopStrategy = loopSel.value;
      studio?.setPref?.("i2vLoopStrategy", animLoopStrategy);
    });
    loopField.append(loopSel);
    optGrid.append(durField, loopField);

    // Installed-only Video AI Model block + AI Settings link
    const modelBlock = document.createElement("div");
    modelBlock.className = "bm-ai-engine-box";
    const modelHead = document.createElement("div");
    modelHead.className = "bm-ai-model-head";
    const mSpan = document.createElement("label");
    mSpan.htmlFor = "bm-anim-model-select";
    mSpan.className = "bm-ai-model-label";
    mSpan.textContent = "Video AI Model";
    const aiSettingsLink = document.createElement("button");
    aiSettingsLink.id = "bm-anim-ai-settings-link";
    aiSettingsLink.type = "button";
    aiSettingsLink.className = "bm-ai-settings-inline-link";
    aiSettingsLink.textContent = "AI Settings →";
    aiSettingsLink.title = "Install or configure Video AI models under Settings → AI";
    aiSettingsLink.addEventListener("click", () => {
      animateTargetItemId = null;
      studio?.openAiSettingsPage?.("i2v");
    });
    modelHead.append(mSpan, aiSettingsLink);

    const modelSel = document.createElement("select");
    modelSel.id = "bm-anim-model-select";
    modelSel.className = "bm-ai-model-select";
    modelSel.disabled = animRunning || installedModels.length === 0;
    for (const m of installedModels) {
      modelSel.add(new Option(m.simpleLabel || m.name.split(" (")[0], m.id, m.id === activeModelId, m.id === activeModelId));
    }
    modelSel.addEventListener("change", () => {
      studio?.setPref?.("i2vModel", modelSel.value);
      render();
    });
    modelBlock.append(modelHead, modelSel);

    body.append(promptField, chips, optGrid, modelBlock);

    // Optional inline System & Negative Prompt customization drawer for AI Animate
    const animTpls = studio?.getPromptTemplates?.() || { defaults: {}, active: {}, custom: {} };
    const animPromptDrawer = document.createElement("details");
    animPromptDrawer.id = "bm-anim-prompt-settings-drawer";
    animPromptDrawer.className = "bm-prompt-override-drawer";
    animPromptDrawer.open = Boolean(document.getElementById("bm-anim-prompt-settings-drawer")?.open);
    const animSum = document.createElement("summary");
    animSum.className = "ai-prompt-drawer-summary";
    animSum.append(Object.assign(document.createElement("span"), { textContent: "System & Negative Prompt (Optional)" }));
    const animCustomBadge = Object.assign(document.createElement("span"), {
      className: "ai-model-badge is-selected-pill",
      textContent: "Custom",
      hidden: !Boolean(animTpls.custom?.i2vSystemPrompt || animTpls.custom?.i2vNegativePrompt),
    });
    animSum.append(animCustomBadge);
    const animDrawerBody = document.createElement("div");
    animDrawerBody.className = "ai-prompt-drawer-body";

    const animSysFld = document.createElement("label");
    animSysFld.className = "bm-field";
    animSysFld.innerHTML = "<span>System prompt ({prompt} inserts your motion text)</span>";
    const animSysTa = document.createElement("textarea");
    animSysTa.id = "bm-anim-system-prompt";
    animSysTa.rows = 3;
    animSysTa.disabled = animRunning;
    animSysTa.value = animTpls.active?.i2vSystemPrompt || "";
    const animNegFld = document.createElement("label");
    animNegFld.className = "bm-field";
    animNegFld.innerHTML = "<span>Negative prompt (things to avoid)</span>";
    const animNegTa = document.createElement("textarea");
    animNegTa.id = "bm-anim-negative-prompt";
    animNegTa.rows = 3;
    animNegTa.disabled = animRunning;
    animNegTa.value = animTpls.active?.i2vNegativePrompt || "";
    const syncAnimPromptPrefs = () => {
      const sv = animSysTa.value.trim();
      const nv = animNegTa.value.trim();
      const sCustom = (sv && sv !== animTpls.defaults?.i2vSystemPrompt) ? sv : "";
      const nCustom = (nv && nv !== animTpls.defaults?.i2vNegativePrompt) ? nv : "";
      studio?.setPref?.("i2vSystemPrompt", sCustom, { silent: true });
      studio?.setPref?.("i2vNegativePrompt", nCustom, { silent: true });
      animCustomBadge.hidden = !Boolean(sCustom || nCustom);
    };
    animSysTa.addEventListener("input", syncAnimPromptPrefs);
    animSysTa.addEventListener("change", syncAnimPromptPrefs);
    animNegTa.addEventListener("input", syncAnimPromptPrefs);
    animNegTa.addEventListener("change", syncAnimPromptPrefs);
    animSysFld.append(animSysTa);
    animNegFld.append(animNegTa);

    const animResetBtn = document.createElement("button");
    animResetBtn.id = "bm-anim-prompts-reset";
    animResetBtn.type = "button";
    animResetBtn.className = "rd-btn rd-btn-ghost bm-mini-btn";
    animResetBtn.textContent = "Reset to defaults";
    animResetBtn.disabled = animRunning;
    animResetBtn.addEventListener("click", () => {
      studio?.setPref?.("i2vSystemPrompt", "", { silent: true });
      studio?.setPref?.("i2vNegativePrompt", "", { silent: true });
      animSysTa.value = animTpls.defaults?.i2vSystemPrompt || "";
      animNegTa.value = animTpls.defaults?.i2vNegativePrompt || "";
      animCustomBadge.hidden = true;
    });
    animDrawerBody.append(animSysFld, animNegFld, animResetBtn);
    animPromptDrawer.append(animSum, animDrawerBody);
    body.append(animPromptDrawer);

    if (animRunning) {
      const progBox = document.createElement("div");
      progBox.className = "xeno-voice-install-progress-box";
      const etaLabel = studio?.formatEtaBadge?.(animEtaSec) || "";
      progBox.innerHTML = `<div class="xeno-install-progress-head"><span id="bm-anim-progress-stage">${animStage || "Animating battlemap…"}</span><span class="ai-progress-head-right"><span id="bm-anim-progress-eta" class="ai-eta-badge"${etaLabel ? "" : " hidden"}>${etaLabel}</span><strong id="bm-anim-progress-pct">${Math.round(animProgress)}%</strong></span></div><div class="xeno-voice-progress"><div id="bm-anim-progress-fill" class="xeno-voice-progress-fill" style="width:${Math.max(4, Math.min(100, animProgress))}%"></div></div>`;
      body.append(progBox);
    }

    const foot = document.createElement("div");
    foot.className = "bm-edit-modal-foot";
    const leftFoot = document.createElement("div");
    leftFoot.className = "bm-edit-btns";
    if (animRunning) {
      const abortBtn = document.createElement("button");
      abortBtn.type = "button";
      abortBtn.className = "rd-btn rd-btn-ghost is-danger bm-mini-btn";
      abortBtn.textContent = "Cancel animation";
      abortBtn.addEventListener("click", async () => {
        await apiJson("/api/platform/battlemaps/animate/cancel", { method: "POST" }).catch(() => {});
        stopAnimatePoll();
        animRunning = false;
        animEtaSec = null;
        animError = "";
        render();
      });
      leftFoot.append(abortBtn);
    }
    const rightFoot = document.createElement("div");
    rightFoot.className = "bm-edit-btns";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "rd-btn rd-btn-ghost";
    cancelBtn.textContent = "Close";
    cancelBtn.disabled = animRunning;
    cancelBtn.addEventListener("click", () => {
      if (animRunning) return;
      animateTargetItemId = null;
      animError = "";
      render();
    });
    const submitBtn = document.createElement("button");
    submitBtn.id = "bm-anim-submit-btn";
    submitBtn.type = "submit";
    submitBtn.className = "rd-btn rd-btn-primary";
    submitBtn.textContent = animRunning ? "Animating…" : "Animate Battlemap";
    submitBtn.disabled = animRunning || !i2vCap.aiReady;
    rightFoot.append(cancelBtn, submitBtn);
    foot.append(leftFoot, rightFoot);

    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      if (!animRunning) void submitAnimateBattlemap(effectiveTarget);
    });

    form.append(head, body, foot);
    overlay.append(form);
    if (!animRunning && !animResultItem) setTimeout(() => promptIn.focus(), 15);
    return overlay;
  }

  function ensureVersionsUploadInput() {
    if (versionsUploadInputEl && versionsUploadInputEl.isConnected) return versionsUploadInputEl;
    const inp = document.createElement("input");
    inp.id = "bm-versions-upload-input";
    inp.type = "file";
    inp.accept = "image/png,image/jpeg,image/webp,video/mp4,video/webm,.png,.jpg,.jpeg,.webp,.mp4,.webm";
    inp.hidden = true;
    inp.addEventListener("change", () => {
      const file = inp.files?.[0];
      inp.value = "";
      if (file) void handleVersionsUpload(file);
    });
    document.body.append(inp);
    versionsUploadInputEl = inp;
    return inp;
  }

  async function handleVersionsUpload(file) {
    const allItems = getLibraryData?.()?.items || [];
    const rootItem = allItems.find(i => getVersionRootId(i) === versionsModalRootId);
    if (!rootItem || !file) return;
    versionsError = "";
    versionsNotice = `Saving "${file.name}" as new version…`;
    render();
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error("Could not read selected file."));
        reader.readAsDataURL(file);
      });
      const defaultLabel = file.name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim().slice(0, 48) || "Variant";
      const res = await apiJson("/api/platform/battlemaps/versions", {
        method: "POST",
        body: {
          parentId: rootItem.id,
          imageDataUrl: dataUrl,
          versionLabel: defaultLabel,
          editTool: "manual",
        },
      });
      await onRefreshLibrary?.({ silent: true });
      if (res?.item) {
        selectedVersionByRoot.set(versionsModalRootId, res.item.id);
      }
      versionsNotice = `Added version "${res?.item?.versionLabel || defaultLabel}".`;
    } catch (err) {
      versionsError = err?.message || "Could not upload variant.";
      versionsNotice = "";
    }
    render();
  }

  async function saveVersionsRename(verItem, nextLabel) {
    const clean = String(nextLabel || "").trim();
    if (!clean) return;
    versionsError = "";
    try {
      await apiJson("/api/platform/battlemaps/versions", {
        method: "PATCH",
        body: { id: verItem.id, versionLabel: clean },
      });
      versionsRenameId = null;
      versionsRenameDraft = "";
      await onRefreshLibrary?.({ silent: true });
      versionsNotice = `Renamed version to "${clean}".`;
    } catch (err) {
      versionsError = err?.message || "Rename failed.";
    }
    render();
  }

  async function deleteManagedVersion(verItem, familyVersions) {
    versionsError = "";
    try {
      await apiJson("/api/platform/battlemaps", {
        method: "DELETE",
        body: { id: verItem.id },
      });
      versionsConfirmDeleteId = null;
      await onRefreshLibrary?.({ silent: true });
      const remaining = familyVersions.filter(v => v.id !== verItem.id);
      if (!remaining.length) {
        versionsModalRootId = null;
        modalNotice = `Deleted "${verItem.title || verItem.name}".`;
      } else {
        const nextRootId = getVersionRootId(remaining[0]);
        versionsModalRootId = nextRootId;
        selectedVersionByRoot.set(nextRootId, remaining[0].id);
        versionsNotice = `Deleted version "${verItem.versionLabel || verItem.name}".`;
      }
    } catch (err) {
      versionsError = err?.message || "Could not delete version.";
    }
    render();
  }

  function buildVersionsPopupModal(rootItem, allLibItems, activeBm) {
    const familyVersions = getVersionsForItem(allLibItems, rootItem);
    const versions = familyVersions.length ? familyVersions : [rootItem];
    const rootId = getVersionRootId(rootItem);
    const aiCap = getAiCapability();
    const i2vCap = getI2vCapability();

    const overlay = document.createElement("div");
    overlay.id = "bm-versions-popup-overlay";
    overlay.className = "bm-edit-modal-backdrop";
    overlay.addEventListener("click", (ev) => {
      if (ev.target === overlay) {
        versionsModalRootId = null;
        versionsRenameId = null;
        versionsConfirmDeleteId = null;
        versionsError = "";
        versionsNotice = "";
        render();
      }
    });

    const modal = document.createElement("div");
    modal.id = "bm-versions-popup-modal";
    modal.className = "bm-edit-modal bm-versions-modal";
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-label", `Manage versions for ${rootItem.title || rootItem.name}`);

    const head = document.createElement("div");
    head.className = "bm-edit-modal-head";
    const headTitle = document.createElement("div");
    headTitle.className = "bm-versions-head-copy";
    const h3 = document.createElement("h3");
    h3.textContent = `Versions · ${versions[0]?.title || rootItem.title || rootItem.name}`;
    const sub = document.createElement("span");
    sub.className = "bm-versions-head-sub";
    sub.textContent = `${versions.length} ${versions.length === 1 ? "version" : "versions"} — switch, rename, upload variants, or delete versions here.`;
    headTitle.append(h3, sub);

    const headRight = document.createElement("div");
    headRight.className = "bm-edit-btns";
    const addVerBtn = document.createElement("button");
    addVerBtn.id = "bm-versions-upload-btn";
    addVerBtn.type = "button";
    addVerBtn.className = "rd-btn rd-btn-ghost bm-mini-btn";
    addVerBtn.textContent = "+ Upload Variant";
    addVerBtn.title = "Upload a modified image or video file as another version of this battlemap";
    addVerBtn.addEventListener("click", () => ensureVersionsUploadInput().click());

    const xBtn = document.createElement("button");
    xBtn.id = "bm-versions-close-btn";
    xBtn.type = "button";
    xBtn.className = "rd-btn rd-btn-ghost bm-close-btn";
    xBtn.textContent = "×";
    xBtn.setAttribute("aria-label", "Close Versions Manager");
    xBtn.addEventListener("click", () => {
      versionsModalRootId = null;
      versionsRenameId = null;
      versionsConfirmDeleteId = null;
      versionsError = "";
      versionsNotice = "";
      render();
    });
    headRight.append(addVerBtn, xBtn);
    head.append(headTitle, headRight);

    const body = document.createElement("div");
    body.id = "bm-versions-manager-body";
    body.className = "bm-edit-modal-body bm-versions-modal-body";

    if (versionsError || versionsNotice) {
      const b = document.createElement("div");
      b.className = versionsError ? "bm-banner is-error" : "bm-banner is-notice";
      b.textContent = versionsError || versionsNotice;
      body.append(b);
    }

    const list = document.createElement("div");
    list.id = "bm-versions-manager-list";
    list.className = "bm-versions-list";

    for (const v of versions) {
      const isLive = activeBm?.src === v.src;
      const isSelected = selectedVersionByRoot.get(rootId) === v.id;
      const isVid = v.mediaType === "video";
      const row = document.createElement("div");
      row.className = `bm-version-row${isSelected ? " is-selected" : ""}${isLive ? " is-live" : ""}`;
      row.dataset.managedVersionId = v.id;

      const thumb = document.createElement("button");
      thumb.type = "button";
      thumb.className = "bm-version-thumb";
      thumb.title = "Select this version on the Library tile";
      if (v.thumbSrc) {
        const img = document.createElement("img");
        img.src = v.thumbSrc;
        img.alt = v.versionLabel || v.title || v.name;
        thumb.append(img);
      } else {
        thumb.textContent = isVid ? "VID" : "MAP";
      }
      if (isVid && v.src) {
        attachVideoHoverPreview(thumb, v.src, { isOnline: false });
      }
      thumb.addEventListener("click", () => {
        selectedVersionByRoot.set(rootId, v.id);
        render();
      });

      const info = document.createElement("div");
      info.className = "bm-version-info";
      if (versionsRenameId === v.id) {
        const renForm = document.createElement("form");
        renForm.className = "bm-version-rename-form";
        const renIn = document.createElement("input");
        renIn.id = "bm-versions-rename-input";
        renIn.type = "text";
        renIn.maxLength = 80;
        renIn.value = versionsRenameDraft;
        renIn.addEventListener("input", () => { versionsRenameDraft = renIn.value; });
        const okBtn = document.createElement("button");
        okBtn.type = "submit";
        okBtn.className = "rd-btn rd-btn-primary bm-mini-btn";
        okBtn.textContent = "Save";
        renForm.addEventListener("submit", (ev) => {
          ev.preventDefault();
          void saveVersionsRename(v, versionsRenameDraft);
        });
        renForm.append(renIn, okBtn);
        info.append(renForm);
        setTimeout(() => renIn.focus(), 10);
      } else {
        const topLine = document.createElement("div");
        topLine.className = "bm-version-top";
        const numBadge = document.createElement("span");
        numBadge.className = "bm-version-num";
        numBadge.textContent = `v${v.versionNumber || 1}`;
        const lbl = document.createElement("strong");
        lbl.className = "bm-version-title-text";
        lbl.textContent = v.versionLabel || (!v.parentId ? "Original" : `Version ${v.versionNumber || 2}`);
        topLine.append(numBadge, lbl);
        if (isLive) {
          topLine.append(Object.assign(document.createElement("span"), { className: "bm-badge is-live", textContent: "LIVE" }));
        }
        if (isVid) {
          topLine.append(Object.assign(document.createElement("span"), { className: "bm-badge is-video", textContent: "VIDEO" }));
        }
        info.append(topLine);
        const metaBits = [];
        if (v.width && v.height) metaBits.push(`${v.width}×${v.height}`);
        if (v.sizeBytes) metaBits.push(formatFileSize(v.sizeBytes));
        if (v.editModelId) metaBits.push(formatAiModelDisplayName(v.editModelId));
        if (metaBits.length) {
          const metaLine = document.createElement("span");
          metaLine.className = "bm-version-meta-line";
          metaLine.textContent = metaBits.join(" · ");
          info.append(metaLine);
        }
        if (v.editPrompt) {
          const pr = document.createElement("span");
          pr.className = "bm-version-prompt";
          pr.textContent = v.editPrompt;
          pr.title = v.editPrompt;
          info.append(pr);
        }
      }

      const vActs = document.createElement("div");
      vActs.className = "bm-version-actions";

      const useBtn = document.createElement("button");
      useBtn.type = "button";
      useBtn.className = isLive ? "rd-btn rd-btn-ghost bm-mini-btn" : "rd-btn rd-btn-primary bm-mini-btn";
      useBtn.textContent = isLive ? "Live" : "Use on table";
      useBtn.disabled = isLive;
      useBtn.addEventListener("click", async () => {
        selectedVersionByRoot.set(rootId, v.id);
        await onActivateMap(v);
        render();
      });
      vActs.append(useBtn);

      if (onOpenEditor) {
        const canEditVer = Boolean(aiCap.aiReady && !isVid);
        const aiEdBtn = document.createElement("button");
        aiEdBtn.type = "button";
        aiEdBtn.dataset.versionAiEdit = v.id;
        aiEdBtn.className = `rd-btn rd-btn-ghost bm-mini-btn${!canEditVer ? " is-ai-unavailable" : ""}`;
        aiEdBtn.disabled = !canEditVer;
        aiEdBtn.title = isVid
          ? "Animated video versions cannot be edited with AI."
          : (aiCap.aiReady ? "Open this version in the Local AI Editor" : aiCap.disabledReason);
        aiEdBtn.append(document.createTextNode("AI Edit"), createLocalAiBadge("Local"));
        aiEdBtn.addEventListener("click", () => {
          if (!canEditVer) return;
          versionsModalRootId = null;
          render();
          onOpenEditor(v);
        });
        vActs.append(aiEdBtn);
      }

      if (i2vCap.enabled) {
        const canAnimVer = Boolean(i2vCap.aiReady && !isVid);
        const animVerBtn = document.createElement("button");
        animVerBtn.type = "button";
        animVerBtn.dataset.versionAnimate = v.id;
        animVerBtn.className = `rd-btn rd-btn-ghost bm-mini-btn${!canAnimVer ? " is-ai-unavailable" : ""}`;
        animVerBtn.disabled = !canAnimVer;
        animVerBtn.title = isVid
          ? "This version is already an animated video."
          : (i2vCap.aiReady ? "Create a seamless looping video from this version locally on your GPU" : i2vCap.disabledReason);
        animVerBtn.append(document.createTextNode("Animate"), createLocalAiBadge("Local"));
        animVerBtn.addEventListener("click", () => {
          if (!canAnimVer) return;
          versionsModalRootId = null;
          openAnimateFor(v);
        });
        vActs.append(animVerBtn);
      }

      const renBtn = document.createElement("button");
      renBtn.type = "button";
      renBtn.className = "rd-btn rd-btn-ghost bm-mini-btn";
      renBtn.textContent = "Rename";
      renBtn.addEventListener("click", () => {
        if (versionsRenameId === v.id) {
          versionsRenameId = null;
        } else {
          versionsRenameId = v.id;
          versionsRenameDraft = v.versionLabel || (!v.parentId ? "Original" : `Version ${v.versionNumber || 2}`);
        }
        render();
      });

      const isConfirming = versionsConfirmDeleteId === v.id;
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = isConfirming ? "rd-btn rd-btn-ghost bm-tile-del-confirm bm-mini-btn" : "rd-btn rd-btn-ghost bm-mini-btn is-danger";
      delBtn.textContent = isConfirming ? "Delete?" : "×";
      delBtn.title = isConfirming ? "Click again to permanently delete this version" : "Delete version";
      delBtn.addEventListener("click", () => {
        if (versionsConfirmDeleteId === v.id) {
          void deleteManagedVersion(v, versions);
        } else {
          versionsConfirmDeleteId = v.id;
          render();
        }
      });

      vActs.append(renBtn, delBtn);

      const rowMain = document.createElement("div");
      rowMain.className = "bm-version-main";
      rowMain.append(thumb, info);
      row.append(rowMain, vActs);
      list.append(row);
    }

    body.append(list);

    const foot = document.createElement("div");
    foot.className = "bm-edit-modal-foot";
    const closeFootBtn = document.createElement("button");
    closeFootBtn.type = "button";
    closeFootBtn.className = "rd-btn rd-btn-ghost";
    closeFootBtn.textContent = "Close";
    closeFootBtn.addEventListener("click", () => {
      versionsModalRootId = null;
      versionsRenameId = null;
      versionsConfirmDeleteId = null;
      versionsError = "";
      versionsNotice = "";
      render();
    });
    foot.append(document.createElement("span"), closeFootBtn);

    modal.append(head, body, foot);
    overlay.append(modal);
    return overlay;
  }

  function render() {
    if (!isOpen) return;
    stopAllHoverVideos();
    const backdrop = ensureBackdrop();
    const libData = getLibraryData?.() || { items: [], categories: DEFAULT_BATTLEMAP_CATEGORIES };
    const activeBm = getActiveBattlemap?.() || null;
    const categories = libData.categories?.length ? libData.categories : DEFAULT_BATTLEMAP_CATEGORIES;
    const editItem = editingItemName ? (libData.items || []).find(i => i.name === editingItemName) : null;
    const animateItem = animateTargetItemId ? (libData.items || []).find(i => i.id === animateTargetItemId || i.name === animateTargetItemId) : null;
    const versionsItem = versionsModalRootId ? (libData.items || []).find(i => getVersionRootId(i) === versionsModalRootId || i.id === versionsModalRootId) : null;

    // Preserve scrollbar position when re-rendering the SAME tab or inside Versions Manager (e.g. Delete? confirm!)
    const prevScrollEl = backdrop.querySelector(".bm-modal-body");
    const preservedScrollTop = (activeTab === lastRenderedTab && prevScrollEl) ? prevScrollEl.scrollTop : 0;
    const prevVersionsScrollEl = backdrop.querySelector("#bm-versions-manager-body");
    const preservedVersionsScrollTop = (versionsItem && prevVersionsScrollEl) ? prevVersionsScrollEl.scrollTop : 0;
    lastRenderedTab = activeTab;

    // Preserve focus & selection if user is typing in a search box
    const activeElId = document.activeElement?.id || "";
    const selStart = document.activeElement?.selectionStart ?? null;

    const dialog = document.createElement("div");
    dialog.className = "bm-modal";

    // Header
    const header = document.createElement("div");
    header.className = "bm-modal-header";

    const titleGroup = document.createElement("div");
    titleGroup.className = "bm-modal-title-group";
    const h2 = document.createElement("h2");
    h2.textContent = "Battlemap Library";
    const countChip = document.createElement("span");
    countChip.className = "bm-count-chip";
    const allLibItems = libData.items || [];
    const nFamilies = new Set(allLibItems.map(getVersionRootId)).size;
    countChip.textContent = allLibItems.length > nFamilies
      ? `${nFamilies} ${nFamilies === 1 ? "map" : "maps"} · ${allLibItems.length} versions`
      : `${nFamilies} ${nFamilies === 1 ? "map" : "maps"}`;
    titleGroup.append(h2, countChip);

    const tabs = document.createElement("div");
    tabs.className = "bm-modal-tabs";
    tabs.setAttribute("role", "tablist");

    const localTabBtn = document.createElement("button");
    localTabBtn.id = "bm-tab-local";
    localTabBtn.type = "button";
    localTabBtn.className = activeTab === "local" ? "bm-tab-btn is-active" : "bm-tab-btn";
    localTabBtn.setAttribute("role", "tab");
    localTabBtn.setAttribute("aria-selected", activeTab === "local" ? "true" : "false");
    localTabBtn.append(createSvgIcon(ICONS.grid, 15), document.createTextNode("My Library"));
    localTabBtn.addEventListener("click", () => {
      activeTab = "local";
      render();
    });

    const onlineTabBtn = document.createElement("button");
    onlineTabBtn.id = "bm-tab-online";
    onlineTabBtn.type = "button";
    onlineTabBtn.className = activeTab === "online" ? "bm-tab-btn is-active" : "bm-tab-btn";
    onlineTabBtn.setAttribute("role", "tab");
    onlineTabBtn.setAttribute("aria-selected", activeTab === "online" ? "true" : "false");
    onlineTabBtn.append(createSvgIcon(ICONS.globe, 15), document.createTextNode("Discover Online"));
    onlineTabBtn.addEventListener("click", () => {
      activeTab = "online";
      if (!onlineResults.length && !onlineLoading) {
        void fetchOnlineBrowse({ resetPage: true });
      } else {
        render();
      }
    });
    tabs.append(localTabBtn, onlineTabBtn);

    const headerActions = document.createElement("div");
    headerActions.className = "bm-modal-header-actions";
    const aiCap = getAiCapability();
    const genAiBtn = document.createElement("button");
    genAiBtn.id = "bm-modal-generate-ai-btn";
    genAiBtn.type = "button";
    genAiBtn.className = `rd-btn rd-btn-ghost bm-gen-ai-header-btn${!aiCap.aiReady ? " is-ai-unavailable" : ""}`;
    genAiBtn.disabled = !aiCap.aiReady;
    genAiBtn.append(createSvgIcon(ICONS.imagePlus, 15), document.createTextNode("Create with AI"), createLocalAiBadge("Local"));
    genAiBtn.title = aiCap.aiReady
      ? "Generate a brand-new top-down battlemap locally on your GPU (free & offline)"
      : aiCap.disabledReason;
    genAiBtn.addEventListener("click", () => {
      if (!aiCap.aiReady) return;
      showGeneratePopup = true;
      genError = "";
      render();
    });

    const uploadBtn = document.createElement("button");
    uploadBtn.id = "bm-modal-upload-btn";
    uploadBtn.type = "button";
    uploadBtn.className = "rd-btn rd-btn-primary";
    uploadBtn.append(createSvgIcon(ICONS.upload, 15), document.createTextNode("Upload"));
    uploadBtn.title = "Upload images, videos, .zip packs, or .dd2vtt / .uvtt files";
    uploadBtn.addEventListener("click", () => ensureHiddenFileInput().click());

    const closeBtn = document.createElement("button");
    closeBtn.id = "bm-modal-close-btn";
    closeBtn.type = "button";
    closeBtn.className = "rd-btn rd-btn-ghost bm-close-btn";
    closeBtn.textContent = "×";
    closeBtn.setAttribute("aria-label", "Close Battlemap Library");
    closeBtn.addEventListener("click", () => close());

    headerActions.append(genAiBtn, uploadBtn, closeBtn);
    header.append(titleGroup, tabs, headerActions);

    // Status / Error Banner (dismissible with right-aligned × button; cleared on modal reopen)
    const banners = document.createElement("div");
    banners.className = "bm-banners";
    if (modalError || modalNotice) {
      const isErr = Boolean(modalError);
      const b = document.createElement("div");
      b.id = isErr ? "bm-library-error-banner" : "bm-library-notice-banner";
      b.className = isErr ? "bm-banner is-error" : "bm-banner is-notice";
      const txt = document.createElement("span");
      txt.className = "bm-banner-text";
      txt.textContent = isErr ? modalError : modalNotice;
      const dismissBtn = document.createElement("button");
      dismissBtn.id = "bm-banner-dismiss-btn";
      dismissBtn.type = "button";
      dismissBtn.className = "bm-banner-close";
      dismissBtn.textContent = "×";
      dismissBtn.title = "Dismiss message";
      dismissBtn.setAttribute("aria-label", "Dismiss message");
      dismissBtn.addEventListener("click", () => {
        if (isErr) modalError = "";
        else modalNotice = "";
        render();
      });
      b.append(txt, dismissBtn);
      banners.append(b);
    }

    // Scrollable Body
    const body = document.createElement("div");
    body.className = "bm-modal-body";
    if (activeTab === "local") {
      renderLocalTab(body, libData, activeBm);
    } else {
      renderOnlineTab(body, libData);
    }

    // Drag overlay
    const dropOverlay = document.createElement("div");
    dropOverlay.className = "bm-drop-overlay";
    dropOverlay.innerHTML = "<span>Drop images, videos, .zip packs, or .dd2vtt files to add to your Battlemap Library</span>";

    dialog.append(header, banners, body, dropOverlay);
    if (animateItem) {
      backdrop.replaceChildren(dialog, buildAnimatePopupModal(animateItem, allLibItems));
    } else if (showGeneratePopup) {
      backdrop.replaceChildren(dialog, buildGeneratePopupModal(categories));
    } else if (versionsItem) {
      backdrop.replaceChildren(dialog, buildVersionsPopupModal(versionsItem, allLibItems, activeBm));
      if (preservedVersionsScrollTop > 0) {
        const nextVBody = backdrop.querySelector("#bm-versions-manager-body");
        if (nextVBody) {
          nextVBody.scrollTop = preservedVersionsScrollTop;
          requestAnimationFrame(() => { if (nextVBody.isConnected) nextVBody.scrollTop = preservedVersionsScrollTop; });
        }
      }
    } else if (editItem) {
      backdrop.replaceChildren(dialog, buildEditPopupModal(editItem, categories));
    } else {
      backdrop.replaceChildren(dialog);
    }

    if (preservedScrollTop > 0) {
      body.scrollTop = preservedScrollTop;
      requestAnimationFrame(() => {
        if (body.isConnected) body.scrollTop = preservedScrollTop;
      });
    }

    if (activeElId && (activeElId === "bm-local-search" || activeElId === "bm-online-search")) {
      const restored = document.getElementById(activeElId);
      if (restored) {
        restored.focus();
        if (typeof selStart === "number" && restored.setSelectionRange) {
          try { restored.setSelectionRange(selStart, selStart); } catch { /* ignore */ }
        }
      }
    }
  }

  function open({ tab = "local" } = {}) {
    isOpen = true;
    activeTab = tab === "online" ? "online" : "local";
    confirmDeleteName = null;
    modalError = "";
    modalNotice = "";
    const backdrop = ensureBackdrop();
    backdrop.hidden = false;
    document.addEventListener("keydown", onGlobalKeyDown);
    window.addEventListener("tt-beamer:ai-models-updated", onAiStatusChanged);
    window.addEventListener("tt-beamer:ai-prefs-updated", onAiStatusChanged);
    void onRefreshLibrary?.({ silent: true });
    if (activeTab === "online") {
      void fetchOnlineBrowse({ resetPage: !onlineResults.length });
    } else {
      render();
    }
  }

  function close() {
    if (!isOpen) return;
    stopAllHoverVideos();
    stopGeneratePoll();
    stopAnimatePoll();
    isOpen = false;
    showGeneratePopup = false;
    animateTargetItemId = null;
    versionsModalRootId = null;
    versionsRenameId = null;
    versionsConfirmDeleteId = null;
    versionsError = "";
    versionsNotice = "";
    editingItemName = null;
    confirmDeleteName = null;
    modalError = "";
    modalNotice = "";
    dragDepth = 0;
    document.removeEventListener("keydown", onGlobalKeyDown);
    window.removeEventListener("tt-beamer:ai-models-updated", onAiStatusChanged);
    window.removeEventListener("tt-beamer:ai-prefs-updated", onAiStatusChanged);
    if (backdropEl) {
      backdropEl.hidden = true;
      backdropEl.classList.remove("is-drag-over");
    }
  }

  function openAnimateFor(itemOrId) {
    const id = typeof itemOrId === "string" ? itemOrId : (itemOrId?.id || itemOrId?.name || null);
    if (!id) return;
    if (!isOpen) open({ tab: "local" });
    else activeTab = "local";
    const studioPrefs = window.TT_BEAMER_AI_STUDIO_SETTINGS?.getPrefs?.() || {};
    animateTargetItemId = id;
    animVersionLabel = "";
    animError = "";
    animResultItem = null;
    animLoopStrategy = studioPrefs.i2vLoopStrategy || "flf2v-native";
    render();
  }

  function openVersionsFor(itemOrId) {
    const allItems = getLibraryData?.()?.items || [];
    const target = typeof itemOrId === "string"
      ? allItems.find(i => i.id === itemOrId || i.name === itemOrId || getVersionRootId(i) === itemOrId)
      : itemOrId;
    const rootId = target ? getVersionRootId(target) : (typeof itemOrId === "string" ? itemOrId : null);
    if (!rootId) return;
    if (!isOpen) open({ tab: "local" });
    else activeTab = "local";
    versionsModalRootId = rootId;
    versionsRenameId = null;
    versionsConfirmDeleteId = null;
    versionsError = "";
    versionsNotice = "";
    render();
  }

  const modalApi = {
    open,
    openAnimateFor,
    openVersionsFor,
    close,
    isOpen: () => isOpen,
    refreshIfOpen: () => { if (isOpen) render(); },
  };
  if (typeof window !== "undefined") {
    window.TT_BEAMER_BATTLEMAP_LIBRARY_MODAL = modalApi;
  }
  return modalApi;
}
