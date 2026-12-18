// Interactive Battlemap AI Inpaint & Version Editor Modal (#battlemap-editor-modal).
// Lets the DM:
//   1. Choose between Rectangle ("Rechteck") or Freehand Brush ("Brush") + Mask Eraser
//      to mark any area directly on a battlemap image.
//   2. Describe what should be added or changed in that area and run local AI Inpainting
//      (or launch the 1-click beginner AI setup wizard if not installed yet).
//   3. Save, inspect, compare, rename, upload, project, and delete multiple linked
//      Versions of the same Battlemap right inside the editor!

import { getVersionsForItem } from "../../lib/domain/battlemap-library.js";

async function apiJson(url, { method = "GET", body = null } = {}) {
  const res = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

const PROMPT_SUGGESTIONS = Object.freeze([
  "Burning merchant cart with glowing embers",
  "Collapsed stone bridge over the river",
  "Glowing arcane summoning circle on the floor",
  "Fresh explosion crater with scorched rubble",
]);

export function createBattlemapEditorModal({
  getLibraryData,
  getActiveBattlemap,
  onActivateMap,
  onRefreshLibrary,
  onSetStatus,
  onOpenLibrary,
  onOpenAnimate,
}) {
  let isOpen = false;
  let currentItemId = null;
  let currentFamilyRootId = null;
  let maskTool = "rect"; // "pan" | "rect" | "brush" | "eraser"
  let brushSizePx = 54;
  let promptText = "";
  let versionLabelText = "";
  let noticeMsg = "";
  let errorMsg = "";
  let renamingVersionId = null;
  let renameDraft = "";
  let confirmDeleteVersionId = null;

  // Viewport zoom & pan state (matches Dashboard zoom/pan conventions)
  const ZOOM_MIN = 0.5;
  const ZOOM_MAX = 8.0;
  let zoomScale = 1;
  let panX = 0;
  let panY = 0;
  let spacePanHeld = false;
  let panDrag = null; // { pointerId, startX, startY, startPanX, startPanY }
  let stageEl = null;
  const touchPointers = new Map(); // pointerId -> { x, y }
  let pinchState = null; // { startDist, startScale, startPanX, startPanY, midX, midY }

  // Inpaint job state
  let jobRunning = false;
  let jobProgress = 0;
  let jobStage = "";
  let jobEtaSec = null;
  let jobPollTimer = null;

  // Canvas & mask state
  let backdropEl = null;
  let uploadVersionInputEl = null;
  let displayCanvas = null;
  let loadedImg = null;
  let loadedImgSrc = null;
  let maskCanvas = null; // offscreen canvas matching loadedImg natural dims (white alpha = masked)
  let maskHistory = []; // ImageData stack for Undo (up to 18 steps)
  let maskHasPixels = false;
  let usedRectMask = false;
  let usedBrushMask = false;

  // Live pointer state on canvas
  let pointerDown = false;
  let activePointerId = null;
  let rectStartPt = null; // [ix, iy] in image pixel coords
  let rectCurrPt = null;
  let lastBrushPt = null;
  let hoverImgPt = null;

  function resolveCurrentItem() {
    const items = getLibraryData?.()?.items || [];
    if (!items.length) return null;
    if (currentItemId) {
      const exact = items.find(i => i.id === currentItemId || i.name === currentItemId || i.src === currentItemId);
      if (exact) return exact;
    }
    const activeBm = getActiveBattlemap?.();
    if (activeBm?.src) {
      const activeMatch = items.find(i => i.src === activeBm.src);
      if (activeMatch) return activeMatch;
    }
    return items.find(i => i.mediaType !== "video") || items[0] || null;
  }

  function resolveVersions(item) {
    const items = getLibraryData?.()?.items || [];
    if (!item) return [];
    const fam = getVersionsForItem(items, item);
    return fam.length ? fam : [item];
  }

  function describePresetForModel(modelId, speedId) {
    const isFlux2 = modelId === "flux2-klein-4b" || modelId === "flux2-klein-9b";
    const is9b = modelId === "flux2-klein-9b";
    if (speedId === "turbo") {
      return isFlux2
        ? `Draft: 4 steps at 896px — fastest preview (${is9b ? "~4–6s" : "~2–3s"} warm).`
        : "Draft: 4-step Lightning at 896px — fastest preview (~6–9s warm).";
    }
    if (speedId === "quality") {
      return isFlux2
        ? `High Detail: 8 steps at 1024px — extra refinement (${is9b ? "~8–12s" : "~5–7s"} warm).`
        : "High Detail: 20 steps with full CFG at 1024px — maximum detail (~25–40s).";
    }
    return isFlux2
      ? `Balanced: 4 steps at 1024px — sharp & fast (${is9b ? "~5–8s" : "~3–4s"} warm, recommended).`
      : "Balanced: 8-step Lightning at 1024px — best speed & crispness (~10–15s warm).";
  }

  function getAiInpaintState() {
    const studio = window.TT_BEAMER_AI_STUDIO_SETTINGS;
    const cap = studio?.getInpaintCapabilitySummary?.() || null;
    const hw = studio?.getHardwareReport?.() || null;
    const st = studio?.getModelsStatus?.() || null;
    const modHw = hw?.modules?.inpaint || null;
    const hwBlocked = cap ? cap.hwBlocked : Boolean(hw && modHw && !modHw.compatible);
    const prefs = studio?.getPrefs?.() || {};
    const prefModel = prefs.inpaintModel || modHw?.recommendedModelId || "flux2-klein-4b";
    const models = st?.models || {};
    const inpaintIds = ["flux2-klein-9b", "flux2-klein-4b", "qwen-image-edit-2511"];
    const installedModels = cap?.installedModels || inpaintIds
      .filter(id => Boolean(models[id]?.installed))
      .map(id => ({
        id,
        simpleLabel: id === "flux2-klein-9b" ? "FLUX.2 Klein 9B" : (id === "flux2-klein-4b" ? "FLUX.2 Klein 4B" : "Qwen-Image-Edit 2511"),
        name: id,
      }));
    const installedId = models[prefModel]?.installed
      ? prefModel
      : (installedModels[0]?.id || null);
    const resolvedId = installedId || prefModel;
    const quantInfo = studio?.getQuantizationInfo?.("inpaint", resolvedId) || null;
    const installing = cap ? cap.installing : Boolean(st?.installing && inpaintIds.includes(st?.targetModelId));
    const installPct = cap ? cap.installPct : (Number(st?.progress) || 0);
    const disabledReason = cap?.disabledReason || (
      hwBlocked
        ? (modHw?.reason || "Hardware requirements not met.")
        : (installing
          ? `AI model setup is currently running (${installPct}%).`
          : "AI Inpainting is not set up yet — open Settings → AI to install a local model.")
    );
    return {
      hwLoaded: Boolean(hw),
      hwBlocked,
      hwReason: modHw?.reason || "Hardware requirements not met.",
      installed: Boolean(installedId),
      installedModels,
      aiReady: !hwBlocked && Boolean(installedId),
      disabledReason,
      modelId: resolvedId,
      quantization: quantInfo?.quantization || prefs.inpaintQuantization || "auto",
      quantOption: quantInfo?.option || null,
      speedMode: prefs.inpaintSpeedMode || "fast",
      installing,
      installPct,
    };
  }

  function stopJobPoll() {
    if (jobPollTimer) {
      clearInterval(jobPollTimer);
      jobPollTimer = null;
    }
  }

  function startJobPoll() {
    if (jobPollTimer) return;
    jobPollTimer = setInterval(async () => {
      try {
        const res = await apiJson("/api/platform/battlemaps/inpaint/status");
        const job = res?.job;
        if (!job) return;
        jobProgress = Number(job.progress) || 0;
        jobStage = job.stage || "Generating new version…";
        jobEtaSec = Number.isFinite(Number(job.etaSec)) && Number(job.etaSec) > 0 ? Number(job.etaSec) : null;
        if (!job.running) {
          stopJobPoll();
          jobRunning = false;
          jobEtaSec = null;
          if (job.error) {
            errorMsg = job.error;
            noticeMsg = "";
          } else if (job.resultItem) {
            await onRefreshLibrary?.({ silent: true });
            currentItemId = job.resultItem.id;
            clearMaskInternal({ renderAfter: false });
            promptText = "";
            versionLabelText = "";
            noticeMsg = `Saved new version: ${job.resultItem.versionLabel || `v${job.resultItem.versionNumber || 2}`}`;
            errorMsg = "";
            onSetStatus?.(noticeMsg);
          }
          render();
        } else {
          updateProgressDomOnly();
        }
      } catch {}
    }, 800);
  }

  function updateProgressDomOnly() {
    const bar = document.getElementById("bm-inpaint-progress-fill");
    const stage = document.getElementById("bm-inpaint-progress-stage");
    const pct = document.getElementById("bm-inpaint-progress-pct");
    const eta = document.getElementById("bm-inpaint-progress-eta");
    if (bar) bar.style.width = `${Math.max(4, Math.min(100, jobProgress))}%`;
    if (stage) stage.textContent = jobStage || "Generating…";
    if (pct) pct.textContent = `${Math.round(jobProgress)}%`;
    if (eta) {
      const label = window.TT_BEAMER_AI_STUDIO_SETTINGS?.formatEtaBadge?.(jobEtaSec) || "";
      eta.textContent = label;
      eta.hidden = !label;
    }
  }

  function ensureMaskCanvasForImage(w, h) {
    if (!maskCanvas) maskCanvas = document.createElement("canvas");
    if (maskCanvas.width !== w || maskCanvas.height !== h) {
      maskCanvas.width = w;
      maskCanvas.height = h;
      maskHistory = [];
      maskHasPixels = false;
      usedRectMask = false;
      usedBrushMask = false;
    }
  }

  function pushMaskHistory() {
    if (!maskCanvas || !maskCanvas.width || !maskCanvas.height) return;
    const mc = maskCanvas.getContext("2d", { willReadFrequently: true });
    if (!mc) return;
    try {
      maskHistory.push(mc.getImageData(0, 0, maskCanvas.width, maskCanvas.height));
      if (maskHistory.length > 18) maskHistory.shift();
    } catch {}
  }

  function recomputeMaskHasPixels() {
    if (!maskCanvas || !maskCanvas.width || !maskCanvas.height) {
      maskHasPixels = false;
      return false;
    }
    const mc = maskCanvas.getContext("2d", { willReadFrequently: true });
    if (!mc) return false;
    const data = mc.getImageData(0, 0, maskCanvas.width, maskCanvas.height).data;
    // Sample stride for instant performance even on 4K maps
    const stride = Math.max(4, Math.floor((maskCanvas.width * maskCanvas.height) / 18000) * 4);
    for (let i = 3; i < data.length; i += stride) {
      if (data[i] > 20) {
        maskHasPixels = true;
        return true;
      }
    }
    maskHasPixels = false;
    return false;
  }

  function undoMask() {
    if (!maskCanvas || !maskHistory.length) return;
    const mc = maskCanvas.getContext("2d", { willReadFrequently: true });
    if (!mc) return;
    const prev = maskHistory.pop();
    if (prev && prev.width === maskCanvas.width && prev.height === maskCanvas.height) {
      mc.putImageData(prev, 0, 0);
    }
    recomputeMaskHasPixels();
    redrawCanvas();
    updateMaskBadgeDomOnly();
  }

  function clearMaskInternal({ renderAfter = true } = {}) {
    if (maskCanvas && maskCanvas.width && maskCanvas.height) {
      const mc = maskCanvas.getContext("2d");
      mc?.clearRect(0, 0, maskCanvas.width, maskCanvas.height);
    }
    maskHistory = [];
    maskHasPixels = false;
    usedRectMask = false;
    usedBrushMask = false;
    rectStartPt = null;
    rectCurrPt = null;
    if (renderAfter) {
      redrawCanvas();
      updateMaskBadgeDomOnly();
    }
  }

  function exportMaskPngDataUrl() {
    if (!maskCanvas || !maskCanvas.width || !maskCanvas.height || !maskHasPixels) return null;
    const out = document.createElement("canvas");
    out.width = maskCanvas.width;
    out.height = maskCanvas.height;
    const ctx = out.getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.drawImage(maskCanvas, 0, 0);
    return out.toDataURL("image/png");
  }

  function getImageCoordsFromEvent(ev) {
    if (!displayCanvas || !loadedImg || !loadedImg.naturalWidth) return null;
    const rect = displayCanvas.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) return null;
    const nx = (ev.clientX - rect.left) / rect.width;
    const ny = (ev.clientY - rect.top) / rect.height;
    return [
      Math.max(0, Math.min(loadedImg.naturalWidth, nx * loadedImg.naturalWidth)),
      Math.max(0, Math.min(loadedImg.naturalHeight, ny * loadedImg.naturalHeight)),
    ];
  }

  function getScaledBrushRadiusImgPx() {
    if (!displayCanvas || !loadedImg || !loadedImg.naturalWidth) return brushSizePx * 0.5;
    const rect = displayCanvas.getBoundingClientRect();
    const cssScale = rect.width > 0 ? loadedImg.naturalWidth / rect.width : 1;
    return Math.max(4, brushSizePx * 0.5 * cssScale);
  }

  function paintBrushSegment(p0, p1, erase = false) {
    if (!maskCanvas) return;
    const mc = maskCanvas.getContext("2d");
    if (!mc) return;
    const r = getScaledBrushRadiusImgPx();
    mc.save();
    mc.globalCompositeOperation = erase ? "destination-out" : "source-over";
    mc.strokeStyle = "#ffffff";
    mc.fillStyle = "#ffffff";
    mc.lineCap = "round";
    mc.lineJoin = "round";
    mc.lineWidth = r * 2;
    if (Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) < 0.5) {
      mc.beginPath();
      mc.arc(p1[0], p1[1], r, 0, Math.PI * 2);
      mc.fill();
    } else {
      mc.beginPath();
      mc.moveTo(p0[0], p0[1]);
      mc.lineTo(p1[0], p1[1]);
      mc.stroke();
    }
    mc.restore();
    if (!erase) {
      maskHasPixels = true;
      usedBrushMask = true;
    }
  }

  function commitRectToMask(p0, p1) {
    if (!maskCanvas) return;
    const x = Math.min(p0[0], p1[0]);
    const y = Math.min(p0[1], p1[1]);
    const w = Math.abs(p1[0] - p0[0]);
    const h = Math.abs(p1[1] - p0[1]);
    if (w < 1 || h < 1) return;
    const mc = maskCanvas.getContext("2d");
    if (!mc) return;
    mc.save();
    mc.globalCompositeOperation = "source-over";
    mc.fillStyle = "#ffffff";
    mc.fillRect(x, y, w, h);
    mc.restore();
    maskHasPixels = true;
    usedRectMask = true;
  }

  function clampZoom(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return 1;
    return Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, n));
  }

  function clampPan(nextScale, nextPanX, nextPanY) {
    const w = stageEl?.clientWidth || displayCanvas?.offsetWidth || 800;
    const h = stageEl?.clientHeight || displayCanvas?.offsetHeight || 500;
    const baseOvershoot = Math.max(w, h) * 0.4;
    const maxX = Math.max(0, (w * (nextScale - 1)) / 2) + baseOvershoot;
    const maxY = Math.max(0, (h * (nextScale - 1)) / 2) + baseOvershoot;
    return {
      panX: Math.max(-maxX, Math.min(maxX, Number(nextPanX) || 0)),
      panY: Math.max(-maxY, Math.min(maxY, Number(nextPanY) || 0)),
    };
  }

  function applyCanvasTransform() {
    if (displayCanvas) {
      displayCanvas.style.transform = `translate3d(${panX.toFixed(1)}px, ${panY.toFixed(1)}px, 0) scale(${zoomScale.toFixed(4)})`;
      displayCanvas.classList.toggle("is-pan-ready", (spacePanHeld || maskTool === "pan") && !panDrag);
      displayCanvas.classList.toggle("is-panning", Boolean(panDrag));
    }
    if (stageEl) {
      stageEl.classList.toggle("is-pan-ready", (spacePanHeld || maskTool === "pan") && !panDrag);
      stageEl.classList.toggle("is-panning", Boolean(panDrag));
    }
    const resetBtn = document.getElementById("bm-inpaint-zoom-reset");
    if (resetBtn) {
      resetBtn.textContent = `${Math.round(zoomScale * 100)}%`;
      resetBtn.title = "Reset zoom & pan (0)";
    }
  }

  function resetViewportZoom() {
    zoomScale = 1;
    panX = 0;
    panY = 0;
    applyCanvasTransform();
  }

  function zoomAroundClientPoint(nextScale, clientX = null, clientY = null) {
    const clamped = clampZoom(nextScale);
    const curScale = Math.max(0.0001, zoomScale);
    let nextPanX = panX;
    let nextPanY = panY;
    if (displayCanvas && Number.isFinite(clientX) && Number.isFinite(clientY)) {
      const rect = displayCanvas.getBoundingClientRect();
      const layoutW = displayCanvas.offsetWidth || rect.width / curScale;
      const layoutH = displayCanvas.offsetHeight || rect.height / curScale;
      if (rect.width > 0 && rect.height > 0 && layoutW > 0 && layoutH > 0) {
        const fracX = (clientX - rect.left) / rect.width;
        const fracY = (clientY - rect.top) / rect.height;
        const localX = fracX * layoutW;
        const localY = fracY * layoutH;
        const delta = clamped - curScale;
        nextPanX = panX + (layoutW / 2 - localX) * delta;
        nextPanY = panY + (layoutH / 2 - localY) * delta;
      }
    } else if (clamped === 1) {
      nextPanX = 0;
      nextPanY = 0;
    }
    const c = clampPan(clamped, nextPanX, nextPanY);
    zoomScale = clamped;
    panX = c.panX;
    panY = c.panY;
    applyCanvasTransform();
  }

  function updateMaskBadgeDomOnly() {
    const badge = document.getElementById("bm-inpaint-mask-status");
    const undoBtn = document.getElementById("bm-inpaint-mask-undo");
    const clearBtn = document.getElementById("bm-inpaint-mask-clear");
    if (badge) {
      badge.className = maskHasPixels ? "bm-inpaint-mask-badge is-ready" : "bm-inpaint-mask-badge";
      badge.textContent = maskHasPixels
        ? "Area marked"
        : (maskTool === "pan"
          ? "Drag to move · Scroll to zoom"
          : (maskTool === "rect" ? "Drag a rectangle on the map" : "Paint the area you want to edit"));
    }
    if (undoBtn) undoBtn.disabled = maskHistory.length === 0;
    if (clearBtn) clearBtn.disabled = !maskHasPixels;
  }

  function redrawCanvas() {
    if (!displayCanvas || !displayCanvas.isConnected) return;
    const ctx = displayCanvas.getContext("2d");
    if (!ctx) return;

    if (!loadedImg || !loadedImg.complete || !(loadedImg.naturalWidth > 0)) {
      const w = displayCanvas.width || 640;
      const h = displayCanvas.height || 400;
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = "#0b1120";
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "#94a3b8";
      ctx.font = "600 14px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("Loading battlemap…", w * 0.5, h * 0.5);
      return;
    }

    const iw = loadedImg.naturalWidth;
    const ih = loadedImg.naturalHeight;
    // Keep display canvas resolution crisp even when zoomed in up to 400%+
    const scale = Math.min(1, 2048 / Math.max(iw, ih));
    const cw = Math.max(64, Math.round(iw * scale));
    const ch = Math.max(64, Math.round(ih * scale));
    if (displayCanvas.width !== cw || displayCanvas.height !== ch) {
      displayCanvas.width = cw;
      displayCanvas.height = ch;
    }

    ctx.save();
    ctx.clearRect(0, 0, cw, ch);
    ctx.drawImage(loadedImg, 0, 0, cw, ch);

    // Draw translucent crimson selection mask overlay
    if (maskCanvas && maskHasPixels) {
      const tint = document.createElement("canvas");
      tint.width = cw;
      tint.height = ch;
      const tc = tint.getContext("2d");
      if (tc) {
        tc.drawImage(maskCanvas, 0, 0, cw, ch);
        tc.globalCompositeOperation = "source-in";
        tc.fillStyle = "rgba(244, 63, 94, 0.52)";
        tc.fillRect(0, 0, cw, ch);
        ctx.drawImage(tint, 0, 0);
      }
    }

    // Live drag rectangle preview
    if (maskTool === "rect" && rectStartPt && rectCurrPt) {
      const sx = cw / iw;
      const sy = ch / ih;
      const x = Math.min(rectStartPt[0], rectCurrPt[0]) * sx;
      const y = Math.min(rectStartPt[1], rectCurrPt[1]) * sy;
      const rw = Math.abs(rectCurrPt[0] - rectStartPt[0]) * sx;
      const rh = Math.abs(rectCurrPt[1] - rectStartPt[1]) * sy;
      ctx.fillStyle = "rgba(244, 63, 94, 0.36)";
      ctx.fillRect(x, y, rw, rh);
      ctx.strokeStyle = "#fda4af";
      ctx.lineWidth = Math.max(2, cw * 0.0025);
      ctx.setLineDash([8, 5]);
      ctx.strokeRect(x, y, rw, rh);
      ctx.setLineDash([]);
    }

    // Live brush / mask-eraser cursor ring
    if ((maskTool === "brush" || maskTool === "eraser") && hoverImgPt) {
      const sx = cw / iw;
      const sy = ch / ih;
      const rImg = getScaledBrushRadiusImgPx();
      const rx = rImg * sx;
      const ry = rImg * sy;
      ctx.strokeStyle = maskTool === "eraser" ? "#38bdf8" : "#fda4af";
      ctx.fillStyle = maskTool === "eraser" ? "rgba(56, 189, 248, 0.14)" : "rgba(244, 63, 94, 0.18)";
      ctx.lineWidth = Math.max(2, cw * 0.0022);
      ctx.setLineDash(maskTool === "eraser" ? [5, 4] : []);
      ctx.beginPath();
      ctx.ellipse(hoverImgPt[0] * sx, hoverImgPt[1] * sy, rx, ry, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.restore();
  }

  function loadImageForItem(item) {
    if (!item || item.mediaType === "video") {
      loadedImg = null;
      loadedImgSrc = null;
      return;
    }
    if (loadedImgSrc === item.src && loadedImg?.complete && loadedImg.naturalWidth > 0) {
      ensureMaskCanvasForImage(loadedImg.naturalWidth, loadedImg.naturalHeight);
      redrawCanvas();
      return;
    }
    loadedImgSrc = item.src;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      if (loadedImgSrc !== item.src) return;
      loadedImg = img;
      ensureMaskCanvasForImage(img.naturalWidth, img.naturalHeight);
      redrawCanvas();
      updateMaskBadgeDomOnly();
    };
    img.src = item.src;
    loadedImg = img;
  }

  function wireStageAndCanvasEvents(stage, canvas) {
    // Cursor-anchored scroll wheel zoom anywhere on the editor stage (matches Dashboard!)
    stage.addEventListener("wheel", (ev) => {
      if (!loadedImg || !loadedImg.naturalWidth) return;
      ev.preventDefault();
      const rawDelta = ev.deltaMode === 1 ? ev.deltaY * 18 : ev.deltaY;
      const clampedStep = Math.max(-160, Math.min(160, rawDelta));
      const factor = Math.exp(-clampedStep * 0.0022);
      zoomAroundClientPoint(zoomScale * factor, ev.clientX, ev.clientY);
    }, { passive: false });

    // Prevent browser context menu when right-dragging to pan the battlemap
    stage.addEventListener("contextmenu", (ev) => ev.preventDefault());

    const shouldStartPan = (ev) => {
      if (ev.pointerType === "mouse") {
        if (ev.button === 1 || ev.button === 2) return true;
        if (ev.button === 0 && (spacePanHeld || maskTool === "pan")) return true;
        return false;
      }
      return maskTool === "pan";
    };

    stage.addEventListener("pointerdown", (ev) => {
      if (!loadedImg || !loadedImg.naturalWidth) return;

      // Track multi-touch pointers for 2-finger pinch-to-zoom & pan on tablets/phones
      if (ev.pointerType === "touch") {
        touchPointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
        if (touchPointers.size === 2) {
          // Cancel any in-progress single-finger draw before entering pinch zoom
          if (pointerDown) {
            pointerDown = false;
            activePointerId = null;
            rectStartPt = null;
            rectCurrPt = null;
            lastBrushPt = null;
            redrawCanvas();
          }
          panDrag = null;
          const [a, b] = Array.from(touchPointers.values());
          pinchState = {
            startDist: Math.max(10, Math.hypot(b.x - a.x, b.y - a.y)),
            startScale: zoomScale,
            lastMidX: (a.x + b.x) * 0.5,
            lastMidY: (a.y + b.y) * 0.5,
          };
          ev.preventDefault();
          return;
        }
      }

      if (shouldStartPan(ev)) {
        ev.preventDefault();
        panDrag = {
          pointerId: ev.pointerId,
          startX: ev.clientX,
          startY: ev.clientY,
          startPanX: panX,
          startPanY: panY,
        };
        try { stage.setPointerCapture(ev.pointerId); } catch {}
        applyCanvasTransform();
        return;
      }

      // Drawing on the canvas requires left-button (mouse) or touch when not in Move mode
      if (ev.button !== 0 && ev.pointerType === "mouse") return;
      const pt = getImageCoordsFromEvent(ev);
      if (!pt) return;
      ev.preventDefault();
      pointerDown = true;
      activePointerId = ev.pointerId;
      try { stage.setPointerCapture(ev.pointerId); } catch {}
      pushMaskHistory();
      hoverImgPt = pt;
      if (maskTool === "rect") {
        rectStartPt = pt;
        rectCurrPt = pt;
      } else {
        lastBrushPt = pt;
        paintBrushSegment(pt, pt, maskTool === "eraser");
        if (maskTool === "eraser") recomputeMaskHasPixels();
      }
      redrawCanvas();
      updateMaskBadgeDomOnly();
    });

    stage.addEventListener("pointermove", (ev) => {
      if (ev.pointerType === "touch" && touchPointers.has(ev.pointerId)) {
        touchPointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
        if (pinchState && touchPointers.size >= 2) {
          ev.preventDefault();
          const [a, b] = Array.from(touchPointers.values());
          const dist = Math.max(10, Math.hypot(b.x - a.x, b.y - a.y));
          const midX = (a.x + b.x) * 0.5;
          const midY = (a.y + b.y) * 0.5;
          const c = clampPan(zoomScale, panX + (midX - pinchState.lastMidX), panY + (midY - pinchState.lastMidY));
          panX = c.panX;
          panY = c.panY;
          pinchState.lastMidX = midX;
          pinchState.lastMidY = midY;
          zoomAroundClientPoint(pinchState.startScale * (dist / pinchState.startDist), midX, midY);
          return;
        }
      }

      if (panDrag && ev.pointerId === panDrag.pointerId) {
        ev.preventDefault();
        const nextX = panDrag.startPanX + (ev.clientX - panDrag.startX);
        const nextY = panDrag.startPanY + (ev.clientY - panDrag.startY);
        const c = clampPan(zoomScale, nextX, nextY);
        panX = c.panX;
        panY = c.panY;
        applyCanvasTransform();
        return;
      }

      const pt = getImageCoordsFromEvent(ev);
      hoverImgPt = pt;
      if (!pointerDown || (activePointerId !== null && ev.pointerId !== activePointerId)) {
        if ((maskTool === "brush" || maskTool === "eraser") && !spacePanHeld) redrawCanvas();
        return;
      }
      if (!pt) return;
      ev.preventDefault();
      if (maskTool === "rect") {
        rectCurrPt = pt;
      } else {
        paintBrushSegment(lastBrushPt || pt, pt, maskTool === "eraser");
        lastBrushPt = pt;
      }
      redrawCanvas();
      updateMaskBadgeDomOnly();
    });

    const finishPointer = (ev, cancelled = false) => {
      if (ev?.pointerType === "touch") {
        touchPointers.delete(ev.pointerId);
        if (touchPointers.size < 2) pinchState = null;
      }
      if (panDrag && (ev?.pointerId === undefined || ev.pointerId === panDrag.pointerId)) {
        try { stage.releasePointerCapture(panDrag.pointerId); } catch {}
        panDrag = null;
        applyCanvasTransform();
        return;
      }
      if (!pointerDown) return;
      if (activePointerId !== null && ev?.pointerId !== undefined && ev.pointerId !== activePointerId) return;
      pointerDown = false;
      if (activePointerId !== null) {
        try { stage.releasePointerCapture(activePointerId); } catch {}
        activePointerId = null;
      }
      if (!cancelled && maskTool === "rect" && rectStartPt && rectCurrPt) {
        commitRectToMask(rectStartPt, rectCurrPt);
      }
      if (maskTool === "eraser") recomputeMaskHasPixels();
      rectStartPt = null;
      rectCurrPt = null;
      lastBrushPt = null;
      redrawCanvas();
      updateMaskBadgeDomOnly();
    };

    stage.addEventListener("pointerup", (ev) => finishPointer(ev, false));
    stage.addEventListener("pointercancel", (ev) => finishPointer(ev, true));
    stage.addEventListener("pointerleave", () => {
      if (!pointerDown && !panDrag) {
        hoverImgPt = null;
        redrawCanvas();
      }
    });
  }

  async function submitInpaintEdit(item) {
    if (!item || jobRunning) return;
    errorMsg = "";
    noticeMsg = "";
    const prompt = promptText.trim();
    if (!prompt) {
      errorMsg = "Describe what you want to add or change first.";
      render();
      return;
    }
    const maskDataUrl = exportMaskPngDataUrl();
    if (!maskDataUrl) {
      errorMsg = "Mark an area on the battlemap first (Rectangle or Brush).";
      render();
      return;
    }
    const aiState = getAiInpaintState();
    const editTool = usedRectMask && usedBrushMask ? "mixed" : (usedRectMask ? "rect" : "brush");

    jobRunning = true;
    jobProgress = 5;
    jobStage = "Starting local AI editor…";
    render();

    try {
      const promptTpls = window.TT_BEAMER_AI_STUDIO_SETTINGS?.getPromptTemplates?.()?.custom || {};
      const res = await apiJson("/api/platform/battlemaps/inpaint", {
        method: "POST",
        body: {
          mapId: item.id,
          maskDataUrl,
          prompt,
          systemPrompt: promptTpls.inpaintSystemPrompt || undefined,
          negativePrompt: promptTpls.inpaintNegativePrompt || undefined,
          versionLabel: versionLabelText.trim() || undefined,
          editTool,
          modelId: aiState.modelId,
          quantization: aiState.quantization,
          speedMode: aiState.speedMode,
        },
      });
      if (res?.job) {
        jobProgress = Number(res.job.progress) || 5;
        jobStage = res.job.stage || "Running local AI…";
      }
      startJobPoll();
      render();
    } catch (err) {
      jobRunning = false;
      if (err?.data?.needsSetup) {
        errorMsg = "";
        window.TT_BEAMER_AI_STUDIO_SETTINGS?.openLocalModelInstallDialog?.("inpaint");
      } else {
        errorMsg = err?.message || "Could not start AI edit.";
      }
      render();
    }
  }

  function ensureUploadVersionInput() {
    if (uploadVersionInputEl && uploadVersionInputEl.isConnected) return uploadVersionInputEl;
    const inp = document.createElement("input");
    inp.id = "bm-editor-upload-version-input";
    inp.type = "file";
    inp.accept = "image/png,image/jpeg,image/webp,video/mp4,video/webm,.png,.jpg,.jpeg,.webp,.mp4,.webm";
    inp.hidden = true;
    inp.addEventListener("change", () => {
      const file = inp.files?.[0];
      inp.value = "";
      if (file) void handleUploadManualVersion(file);
    });
    document.body.append(inp);
    uploadVersionInputEl = inp;
    return inp;
  }

  async function handleUploadManualVersion(file) {
    const item = resolveCurrentItem();
    if (!item || !file) return;
    errorMsg = "";
    noticeMsg = `Saving "${file.name}" as new version…`;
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
          parentId: item.id,
          imageDataUrl: dataUrl,
          versionLabel: versionLabelText.trim() || defaultLabel,
          editTool: "manual",
        },
      });
      await onRefreshLibrary?.({ silent: true });
      if (res?.item) {
        currentItemId = res.item.id;
        clearMaskInternal({ renderAfter: false });
      }
      versionLabelText = "";
      noticeMsg = `Added version "${res?.item?.versionLabel || defaultLabel}".`;
      onSetStatus?.(noticeMsg);
    } catch (err) {
      errorMsg = err?.message || "Could not save version.";
      noticeMsg = "";
    }
    render();
  }

  async function saveVersionRename(verItem, nextLabel) {
    const clean = String(nextLabel || "").trim();
    if (!clean) return;
    try {
      await apiJson("/api/platform/battlemaps/versions", {
        method: "PATCH",
        body: { id: verItem.id, versionLabel: clean },
      });
      renamingVersionId = null;
      renameDraft = "";
      await onRefreshLibrary?.({ silent: true });
      noticeMsg = `Renamed version to "${clean}".`;
    } catch (err) {
      errorMsg = err?.message || "Rename failed.";
    }
    render();
  }

  async function deleteVersion(verItem, allVersions) {
    try {
      await apiJson("/api/platform/battlemaps", {
        method: "DELETE",
        body: { name: verItem.name, id: verItem.id },
      });
      confirmDeleteVersionId = null;
      await onRefreshLibrary?.({ silent: true });
      if (currentItemId === verItem.id || currentItemId === verItem.name) {
        const remaining = allVersions.filter(v => v.id !== verItem.id);
        if (remaining.length) {
          currentItemId = remaining[0].id;
          clearMaskInternal({ renderAfter: false });
        } else {
          close();
          return;
        }
      }
      noticeMsg = `Deleted version "${verItem.versionLabel || `v${verItem.versionNumber || 1}`}".`;
    } catch (err) {
      errorMsg = err?.message || "Could not delete version.";
    }
    render();
  }

  function ensureBackdrop() {
    if (backdropEl && backdropEl.isConnected) return backdropEl;
    const existing = document.getElementById("battlemap-editor-modal");
    if (existing) existing.remove();
    const el = document.createElement("div");
    el.id = "battlemap-editor-modal";
    el.className = "bm-modal-backdrop bm-editor-backdrop";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-modal", "true");
    el.setAttribute("aria-label", "Battlemap Editor & Versions");
    el.hidden = true;
    el.addEventListener("click", (ev) => {
      if (ev.target === el) close();
    });
    document.body.append(el);
    backdropEl = el;
    return el;
  }

  function isTypingTarget(el) {
    const tag = el?.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el?.isContentEditable;
  }

  function onGlobalKeyDown(ev) {
    if (!isOpen) return;
    if (ev.key === "Escape") {
      ev.preventDefault();
      close();
      return;
    }
    if (isTypingTarget(document.activeElement)) return;
    if (ev.code === "Space" || ev.key === " ") {
      ev.preventDefault();
      if (!spacePanHeld) {
        spacePanHeld = true;
        applyCanvasTransform();
      }
    } else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "z") {
      ev.preventDefault();
      undoMask();
    } else if (ev.key === "+" || ev.key === "=") {
      ev.preventDefault();
      zoomAroundClientPoint(zoomScale * 1.25);
    } else if (ev.key === "-") {
      ev.preventDefault();
      zoomAroundClientPoint(zoomScale / 1.25);
    } else if (ev.key === "0") {
      ev.preventDefault();
      resetViewportZoom();
    }
  }

  function onGlobalKeyUp(ev) {
    if (!isOpen) return;
    if ((ev.code === "Space" || ev.key === " ") && spacePanHeld) {
      spacePanHeld = false;
      applyCanvasTransform();
    }
  }

  function onAiModelsUpdated() {
    if (isOpen) render();
  }

  function render() {
    if (!isOpen) return;
    const backdrop = ensureBackdrop();
    const item = resolveCurrentItem();
    const activeBm = getActiveBattlemap?.() || null;
    const versions = resolveVersions(item);
    const aiState = getAiInpaintState();

    const activeElId = document.activeElement?.id || "";
    const selStart = document.activeElement?.selectionStart ?? null;
    const prevSideScroll = backdrop.querySelector(".bm-editor-side-col")?.scrollTop || 0;
    const prevVerScroll = backdrop.querySelector("#bm-editor-versions-list")?.scrollTop || 0;

    const modal = document.createElement("div");
    modal.className = "bm-editor-modal";

    // Header
    const header = document.createElement("div");
    header.className = "bm-editor-header";

    const titleWrap = document.createElement("div");
    titleWrap.className = "bm-editor-title-wrap";
    const h2 = document.createElement("h2");
    h2.textContent = "Battlemap Editor";
    titleWrap.append(h2);
    if (item) {
      const verBadge = document.createElement("span");
      verBadge.className = "bm-count-chip";
      verBadge.textContent = `v${item.versionNumber || 1} · ${item.versionLabel || (item.parentId ? `Version ${item.versionNumber || 2}` : "Original")}`;
      titleWrap.append(verBadge);
    }

    const headerActions = document.createElement("div");
    headerActions.className = "bm-modal-header-actions";
    if (item) {
      const isLive = activeBm?.src === item.src;
      const useBtn = document.createElement("button");
      useBtn.id = "bm-editor-use-map-btn";
      useBtn.type = "button";
      useBtn.className = isLive ? "rd-btn rd-btn-ghost" : "rd-btn rd-btn-primary";
      useBtn.textContent = isLive ? "Active on table" : "Use this version";
      useBtn.disabled = isLive;
      useBtn.addEventListener("click", async () => {
        await onActivateMap?.(item);
        noticeMsg = `Projected "${item.versionLabel || item.title}" onto tabletop.`;
        render();
      });
      headerActions.append(useBtn);
    }

    const closeBtn = document.createElement("button");
    closeBtn.id = "bm-editor-close-btn";
    closeBtn.type = "button";
    closeBtn.className = "rd-btn rd-btn-ghost bm-close-btn";
    closeBtn.textContent = "×";
    closeBtn.setAttribute("aria-label", "Close Battlemap Editor");
    closeBtn.addEventListener("click", () => close());
    headerActions.append(closeBtn);
    header.append(titleWrap, headerActions);

    // Banners
    const banners = document.createElement("div");
    banners.className = "bm-banners";
    if (errorMsg || noticeMsg) {
      const isErr = Boolean(errorMsg);
      const b = document.createElement("div");
      b.className = isErr ? "bm-banner is-error" : "bm-banner is-notice";
      const txt = document.createElement("span");
      txt.className = "bm-banner-text";
      txt.textContent = isErr ? errorMsg : noticeMsg;
      const dismissBtn = document.createElement("button");
      dismissBtn.type = "button";
      dismissBtn.className = "bm-banner-close";
      dismissBtn.textContent = "×";
      dismissBtn.title = "Dismiss message";
      dismissBtn.setAttribute("aria-label", "Dismiss message");
      dismissBtn.addEventListener("click", () => {
        if (isErr) errorMsg = "";
        else noticeMsg = "";
        render();
      });
      b.append(txt, dismissBtn);
      banners.append(b);
    }

    if (!item) {
      const empty = document.createElement("div");
      empty.className = "bm-empty-state";
      empty.innerHTML = "<h3>No battlemap selected</h3><p>Upload or pick a battlemap from your Library first, then open it here to edit areas and manage versions.</p>";
      const pickBtn = document.createElement("button");
      pickBtn.type = "button";
      pickBtn.className = "rd-btn rd-btn-primary";
      pickBtn.textContent = "Open Battlemap Library";
      pickBtn.addEventListener("click", () => {
        close();
        onOpenLibrary?.();
      });
      empty.append(pickBtn);
      modal.append(header, banners, empty);
      backdrop.replaceChildren(modal);
      return;
    }

    // Main 2-column Workspace
    const body = document.createElement("div");
    body.className = "bm-editor-workspace";

    // LEFT: Mask Toolbar + Interactive Canvas
    const stageCol = document.createElement("div");
    stageCol.className = "bm-editor-stage-col";

    const toolbar = document.createElement("div");
    toolbar.className = "bm-inpaint-toolbar";

    // Mask Tool Switcher (Move | Rectangle | Brush | Erase Mask) — clean plain text, no emojis
    const toolGroup = document.createElement("div");
    toolGroup.className = "bm-seg-group";
    toolGroup.setAttribute("role", "group");
    toolGroup.setAttribute("aria-label", "Editor tool");
    const tools = [
      { id: "pan", elId: "bm-inpaint-tool-pan", label: "Move", title: "Drag to pan the battlemap (or hold Space / middle-drag anytime)" },
      { id: "rect", elId: "bm-inpaint-tool-rect", label: "Rectangle", title: "Drag a rectangular mask area" },
      { id: "brush", elId: "bm-inpaint-tool-brush", label: "Brush", title: "Paint a freehand mask area" },
      { id: "eraser", elId: "bm-inpaint-tool-eraser", label: "Erase mask", title: "Erase parts of the selection mask" },
    ];
    for (const t of tools) {
      const b = document.createElement("button");
      b.id = t.elId;
      b.type = "button";
      b.dataset.maskTool = t.id;
      b.className = maskTool === t.id ? "bm-seg-btn is-active" : "bm-seg-btn";
      b.textContent = t.label;
      b.title = t.title;
      b.disabled = item.mediaType === "video";
      b.addEventListener("click", () => {
        maskTool = t.id;
        render();
      });
      toolGroup.append(b);
    }
    toolbar.append(toolGroup);

    // Dashboard-style Zoom controls (- | 100% | +)
    const zoomGroup = document.createElement("div");
    zoomGroup.className = "bm-zoom-group";
    zoomGroup.setAttribute("role", "group");
    zoomGroup.setAttribute("aria-label", "Battlemap zoom");
    const zoomOutBtn = document.createElement("button");
    zoomOutBtn.id = "bm-inpaint-zoom-out";
    zoomOutBtn.type = "button";
    zoomOutBtn.className = "rd-btn rd-btn-ghost bm-mini-btn";
    zoomOutBtn.textContent = "-";
    zoomOutBtn.title = "Zoom out (-)";
    zoomOutBtn.disabled = item.mediaType === "video";
    zoomOutBtn.addEventListener("click", () => zoomAroundClientPoint(zoomScale / 1.25));

    const zoomResetBtn = document.createElement("button");
    zoomResetBtn.id = "bm-inpaint-zoom-reset";
    zoomResetBtn.type = "button";
    zoomResetBtn.className = "rd-btn rd-btn-ghost bm-mini-btn bm-zoom-pct-btn";
    zoomResetBtn.textContent = `${Math.round(zoomScale * 100)}%`;
    zoomResetBtn.title = "Reset zoom & pan (0)";
    zoomResetBtn.disabled = item.mediaType === "video";
    zoomResetBtn.addEventListener("click", () => resetViewportZoom());

    const zoomInBtn = document.createElement("button");
    zoomInBtn.id = "bm-inpaint-zoom-in";
    zoomInBtn.type = "button";
    zoomInBtn.className = "rd-btn rd-btn-ghost bm-mini-btn";
    zoomInBtn.textContent = "+";
    zoomInBtn.title = "Zoom in (+)";
    zoomInBtn.disabled = item.mediaType === "video";
    zoomInBtn.addEventListener("click", () => zoomAroundClientPoint(zoomScale * 1.25));

    zoomGroup.append(zoomOutBtn, zoomResetBtn, zoomInBtn);
    toolbar.append(zoomGroup);

    if (maskTool === "brush" || maskTool === "eraser") {
      const szWrap = document.createElement("label");
      szWrap.className = "bm-inpaint-size-wrap";
      const szLbl = document.createElement("span");
      szLbl.textContent = "Size";
      const szRange = document.createElement("input");
      szRange.id = "bm-inpaint-brush-size";
      Object.assign(szRange, { type: "range", min: "14", max: "160", step: "4", value: String(brushSizePx) });
      const szVal = document.createElement("strong");
      szVal.id = "bm-inpaint-brush-size-val";
      szVal.textContent = `${brushSizePx}px`;
      szRange.addEventListener("input", () => {
        brushSizePx = Number(szRange.value) || 54;
        szVal.textContent = `${brushSizePx}px`;
        redrawCanvas();
      });
      szWrap.append(szLbl, szRange, szVal);
      toolbar.append(szWrap);
    }

    const maskActions = document.createElement("div");
    maskActions.className = "bm-inpaint-mask-actions";

    const undoBtn = document.createElement("button");
    undoBtn.id = "bm-inpaint-mask-undo";
    undoBtn.type = "button";
    undoBtn.className = "rd-btn rd-btn-ghost bm-mini-btn";
    undoBtn.textContent = "Undo";
    undoBtn.disabled = maskHistory.length === 0;
    undoBtn.addEventListener("click", () => undoMask());

    const clearBtn = document.createElement("button");
    clearBtn.id = "bm-inpaint-mask-clear";
    clearBtn.type = "button";
    clearBtn.className = "rd-btn rd-btn-ghost bm-mini-btn";
    clearBtn.textContent = "Clear mask";
    clearBtn.disabled = !maskHasPixels;
    clearBtn.addEventListener("click", () => clearMaskInternal({ renderAfter: true }));

    const maskBadge = document.createElement("span");
    maskBadge.id = "bm-inpaint-mask-status";
    maskBadge.className = item.mediaType === "video"
      ? "bm-inpaint-mask-badge is-video-locked"
      : (maskHasPixels ? "bm-inpaint-mask-badge is-ready" : "bm-inpaint-mask-badge");
    maskBadge.textContent = item.mediaType === "video"
      ? "Animated video · View only"
      : (maskHasPixels
        ? "Area marked"
        : (maskTool === "pan"
          ? "Drag to move · Scroll to zoom"
          : (maskTool === "rect" ? "Drag a rectangle on the map" : "Paint the area you want to edit")));

    maskActions.append(maskBadge, undoBtn, clearBtn);
    toolbar.append(maskActions);

    const canvasStage = document.createElement("div");
    canvasStage.id = "bm-editor-canvas-stage";
    canvasStage.className = "bm-editor-canvas-stage";
    stageEl = canvasStage;
    if (item.mediaType === "video") {
      const vid = document.createElement("video");
      vid.className = "bm-editor-video-preview";
      vid.src = item.src;
      vid.muted = true;
      vid.loop = true;
      vid.autoplay = true;
      vid.controls = true;
      vid.playsInline = true;
      canvasStage.append(vid);
      const vidHint = document.createElement("span");
      vidHint.className = "bm-editor-video-note";
      vidHint.textContent = "AI Inpaint works on image battlemaps. You can still manage and switch versions on the right.";
      canvasStage.append(vidHint);
      displayCanvas = null;
    } else {
      const canvas = document.createElement("canvas");
      canvas.id = "bm-inpaint-canvas";
      canvas.className = `bm-inpaint-canvas is-tool-${maskTool}`;
      wireStageAndCanvasEvents(canvasStage, canvas);
      displayCanvas = canvas;
      canvasStage.append(canvas);
      applyCanvasTransform();
    }

    stageCol.append(toolbar, canvasStage);

    // RIGHT SIDEBAR: Inpaint Prompt + Saved Versions Manager
    const sideCol = document.createElement("aside");
    sideCol.className = "bm-editor-side-col";

    // Card 1: AI Inpaint Edit Controls
    const isVideoItem = item.mediaType === "video";
    const aiDisabled = !aiState.aiReady || isVideoItem;
    const aiDisabledTip = isVideoItem
      ? "Animated video versions cannot be edited with AI. Switch to a static image version below."
      : aiState.disabledReason;

    const editCard = document.createElement("section");
    editCard.className = `bm-editor-card${aiDisabled ? " is-ai-unconfigured" : ""}${isVideoItem ? " is-video-locked" : ""}`;

    const editHead = document.createElement("div");
    editHead.className = "bm-editor-card-head";
    const eh3 = document.createElement("h3");
    eh3.textContent = "AI Inpaint";
    const aiPill = document.createElement("span");
    aiPill.className = `ai-model-badge${isVideoItem ? " is-warn" : (aiState.hwBlocked ? " is-warn" : (aiState.installed ? " is-ok" : ""))}`;
    if (isVideoItem) aiPill.dataset.aiVideoLocked = "true";
    aiPill.textContent = isVideoItem
      ? "Animated · No AI Edit"
      : (aiState.hwBlocked
        ? "GPU too small"
        : (aiState.installing ? `Setting up ${aiState.installPct}%…` : (aiState.installed ? "AI Ready" : "Not set up")));
    if (aiDisabled) aiPill.title = aiDisabledTip;
    editHead.append(eh3, aiPill);

    let videoLockBanner = null;
    if (isVideoItem) {
      videoLockBanner = document.createElement("div");
      videoLockBanner.id = "bm-editor-video-locked-banner";
      videoLockBanner.className = "bm-editor-video-lock-banner";
      const copyWrap = document.createElement("div");
      copyWrap.className = "bm-editor-video-lock-copy";
      const strong = document.createElement("strong");
      strong.textContent = "Animated version — AI editing disabled";
      const span = document.createElement("span");
      span.textContent = "Video versions cannot be modified with AI Inpaint. Select a static image version to edit with AI.";
      copyWrap.append(strong, span);
      videoLockBanner.append(copyWrap);
      const staticVer = versions.find(v => v.mediaType !== "video");
      if (staticVer) {
        const switchBtn = document.createElement("button");
        switchBtn.id = "bm-editor-switch-static-btn";
        switchBtn.type = "button";
        switchBtn.className = "rd-btn rd-btn-ghost bm-mini-btn";
        switchBtn.textContent = `Switch to v${staticVer.versionNumber || 1}`;
        switchBtn.title = `Switch to static image version (${staticVer.versionLabel || "Original"})`;
        switchBtn.addEventListener("click", () => {
          currentItemId = staticVer.id;
          clearMaskInternal({ renderAfter: false });
          render();
        });
        videoLockBanner.append(switchBtn);
      }
    }

    // Step 1: Prompt & optional version name (primary user input right at the top!)
    const promptLbl = document.createElement("label");
    promptLbl.className = "bm-field";
    const pSpan = document.createElement("span");
    pSpan.textContent = "What should be added or changed?";
    const promptIn = document.createElement("textarea");
    promptIn.id = "bm-inpaint-prompt";
    promptIn.rows = 2;
    promptIn.placeholder = "e.g. graveyard, burning cart, collapsed bridge, glowing rune circle…";
    promptIn.value = promptText;
    promptIn.disabled = aiDisabled || jobRunning;
    if (aiDisabled) promptIn.title = aiDisabledTip;
    promptIn.addEventListener("input", () => { promptText = promptIn.value; });
    promptLbl.append(pSpan, promptIn);

    const chipsRow = document.createElement("div");
    chipsRow.className = "bm-inpaint-suggestions";
    for (const s of PROMPT_SUGGESTIONS) {
      const c = document.createElement("button");
      c.type = "button";
      c.className = "bm-suggestion-chip";
      c.textContent = s.split(" ").slice(0, 3).join(" ");
      c.title = aiDisabled ? aiDisabledTip : s;
      c.disabled = aiDisabled || jobRunning;
      c.addEventListener("click", () => {
        promptText = s;
        promptIn.value = s;
      });
      chipsRow.append(c);
    }

    const verLblField = document.createElement("label");
    verLblField.className = "bm-field";
    const vlSpan = document.createElement("span");
    vlSpan.textContent = "Version name (optional)";
    const verLblIn = document.createElement("input");
    verLblIn.id = "bm-inpaint-version-label";
    verLblIn.type = "text";
    verLblIn.maxLength = 80;
    verLblIn.placeholder = "Auto-named from prompt";
    verLblIn.value = versionLabelText;
    verLblIn.disabled = aiDisabled || jobRunning;
    if (aiDisabled) verLblIn.title = aiDisabledTip;
    verLblIn.addEventListener("input", () => { versionLabelText = verLblIn.value; });
    verLblField.append(vlSpan, verLblIn);

    // Step 2: Compact, balanced AI Engine box (Model + Quantization + Quality preset + aligned AI Settings link)
    const engineBox = document.createElement("div");
    engineBox.className = "bm-ai-engine-box";

    const modelHead = document.createElement("div");
    modelHead.className = "bm-ai-model-head";
    const mSpan = document.createElement("label");
    mSpan.htmlFor = "bm-inpaint-model-select";
    mSpan.className = "bm-ai-model-label";
    mSpan.textContent = "AI Model";
    const aiSettingsBtn = document.createElement("button");
    aiSettingsBtn.id = "bm-inpaint-ai-settings-link";
    aiSettingsBtn.type = "button";
    aiSettingsBtn.className = "bm-ai-settings-inline-link";
    aiSettingsBtn.textContent = "AI Settings →";
    aiSettingsBtn.title = "Install or configure AI models under Settings → AI";
    aiSettingsBtn.addEventListener("click", () => {
      window.TT_BEAMER_AI_STUDIO_SETTINGS?.openAiSettingsPage?.("inpaint");
    });
    modelHead.append(mSpan, aiSettingsBtn);

    const modelControlRow = document.createElement("div");
    modelControlRow.className = "bm-ai-model-control";
    const modelSel = document.createElement("select");
    modelSel.id = "bm-inpaint-model-select";
    modelSel.className = "bm-ai-model-select";
    if (aiState.installedModels.length > 0) {
      for (const m of aiState.installedModels) {
        modelSel.add(new Option(m.simpleLabel || m.name.split(" (")[0], m.id, m.id === aiState.modelId, m.id === aiState.modelId));
      }
      modelSel.disabled = jobRunning || item.mediaType === "video";
      modelSel.title = "Switch between your installed local AI models";
      modelSel.addEventListener("change", () => {
        window.TT_BEAMER_AI_STUDIO_SETTINGS?.setPref?.("inpaintModel", modelSel.value);
        render();
      });
    } else {
      modelSel.add(new Option("No model installed", "", true, true));
      modelSel.disabled = true;
      modelSel.title = aiState.disabledReason;
    }
    modelControlRow.append(modelSel);

    if (aiState.quantOption) {
      const qPill = document.createElement("span");
      qPill.id = "bm-inpaint-quant-pill";
      qPill.className = `ai-model-badge bm-quant-inline-badge${aiState.quantOption.exceedsVram ? " is-warn" : ""}`;
      qPill.textContent = aiState.quantOption.exceedsVram
        ? `${aiState.quantOption.shortLabel} > VRAM`
        : `${aiState.quantOption.shortLabel}`;
      qPill.title = aiState.quantOption.exceedsVram
        ? (aiState.quantOption.warning || "Selected quantization exceeds measured VRAM. Adjust under Settings → AI.")
        : `Active quantization: ${aiState.quantOption.label}. Change under Settings → AI.`;
      modelControlRow.append(qPill);
    }

    const speedWrap = document.createElement("div");
    speedWrap.className = "bm-inpaint-speed-wrap";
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
      sb.dataset.inpaintSpeed = id;
      sb.className = `bm-seg-btn${aiState.speedMode === id ? " is-active" : ""}`;
      sb.textContent = lbl;
      sb.title = aiDisabled ? aiDisabledTip : describePresetForModel(aiState.modelId, id);
      sb.disabled = aiDisabled || jobRunning;
      sb.addEventListener("click", () => {
        window.TT_BEAMER_AI_STUDIO_SETTINGS?.setPref?.("inpaintSpeedMode", id);
        render();
      });
      speedSeg.append(sb);
    }
    const speedHint = document.createElement("span");
    speedHint.className = "ai-speed-hint";
    speedHint.textContent = describePresetForModel(aiState.modelId, aiState.speedMode);
    speedWrap.append(speedSeg, speedHint);

    engineBox.append(modelHead, modelControlRow, speedWrap);

    // Optional collapsible System & Negative Prompt override inside Battlemap Editor
    const studioApi = window.TT_BEAMER_AI_STUDIO_SETTINGS;
    const inpTpls = studioApi?.getPromptTemplates?.() || { defaults: {}, active: {}, custom: {} };
    const inpPromptDrawer = document.createElement("details");
    inpPromptDrawer.id = "bm-inpaint-prompt-settings-drawer";
    inpPromptDrawer.className = "bm-prompt-override-drawer";
    inpPromptDrawer.open = Boolean(document.getElementById("bm-inpaint-prompt-settings-drawer")?.open);
    const inpSum = document.createElement("summary");
    inpSum.className = "ai-prompt-drawer-summary";
    inpSum.append(Object.assign(document.createElement("span"), { textContent: "System & Negative Prompt" }));
    const inpCustomBadge = Object.assign(document.createElement("span"), {
      className: "ai-model-badge is-selected-pill",
      textContent: "Custom",
      hidden: !Boolean(inpTpls.custom?.inpaintSystemPrompt || inpTpls.custom?.inpaintNegativePrompt),
    });
    inpSum.append(inpCustomBadge);
    const inpDrawerBody = document.createElement("div");
    inpDrawerBody.className = "ai-prompt-drawer-body";
    const inpSysFld = document.createElement("label");
    inpSysFld.className = "bm-field";
    inpSysFld.innerHTML = "<span>System prompt ({prompt}, {tint})</span>";
    const inpSysTa = document.createElement("textarea");
    inpSysTa.id = "bm-inpaint-system-prompt";
    inpSysTa.rows = 4;
    inpSysTa.disabled = aiDisabled || jobRunning;
    inpSysTa.value = inpTpls.active?.inpaintSystemPrompt || "";
    const inpNegFld = document.createElement("label");
    inpNegFld.className = "bm-field";
    inpNegFld.innerHTML = "<span>Negative prompt</span>";
    const inpNegTa = document.createElement("textarea");
    inpNegTa.id = "bm-inpaint-negative-prompt";
    inpNegTa.rows = 2;
    inpNegTa.disabled = aiDisabled || jobRunning;
    inpNegTa.value = inpTpls.active?.inpaintNegativePrompt || "";
    const syncInpaintPromptPrefs = () => {
      const sv = inpSysTa.value.trim();
      const nv = inpNegTa.value.trim();
      const sCustom = (sv && sv !== inpTpls.defaults?.inpaintSystemPrompt) ? sv : "";
      const nCustom = (nv && nv !== inpTpls.defaults?.inpaintNegativePrompt) ? nv : "";
      studioApi?.setPref?.("inpaintSystemPrompt", sCustom, { silent: true });
      studioApi?.setPref?.("inpaintNegativePrompt", nCustom, { silent: true });
      inpCustomBadge.hidden = !Boolean(sCustom || nCustom);
    };
    inpSysTa.addEventListener("input", syncInpaintPromptPrefs);
    inpSysTa.addEventListener("change", syncInpaintPromptPrefs);
    inpNegTa.addEventListener("input", syncInpaintPromptPrefs);
    inpNegTa.addEventListener("change", syncInpaintPromptPrefs);
    inpSysFld.append(inpSysTa);
    inpNegFld.append(inpNegTa);

    const inpResetBtn = document.createElement("button");
    inpResetBtn.id = "bm-inpaint-prompts-reset";
    inpResetBtn.type = "button";
    inpResetBtn.className = "rd-btn rd-btn-ghost bm-mini-btn";
    inpResetBtn.textContent = "Reset to defaults";
    inpResetBtn.disabled = aiDisabled || jobRunning;
    inpResetBtn.addEventListener("click", () => {
      studioApi?.setPref?.("inpaintSystemPrompt", "", { silent: true });
      studioApi?.setPref?.("inpaintNegativePrompt", "", { silent: true });
      inpSysTa.value = inpTpls.defaults?.inpaintSystemPrompt || "";
      inpNegTa.value = inpTpls.defaults?.inpaintNegativePrompt || "";
      inpCustomBadge.hidden = true;
    });
    inpDrawerBody.append(inpSysFld, inpNegFld, inpResetBtn);
    inpPromptDrawer.append(inpSum, inpDrawerBody);
    engineBox.append(inpPromptDrawer);

    const actionRow = document.createElement("div");
    actionRow.className = "bm-inpaint-actions";

    if (jobRunning) {
      const progBox = document.createElement("div");
      progBox.className = "xeno-voice-install-progress-box";
      const etaLabel = window.TT_BEAMER_AI_STUDIO_SETTINGS?.formatEtaBadge?.(jobEtaSec) || "";
      progBox.innerHTML = `<div class="xeno-install-progress-head"><span id="bm-inpaint-progress-stage">${jobStage || "Generating…"}</span><span class="ai-progress-head-right"><span id="bm-inpaint-progress-eta" class="ai-eta-badge"${etaLabel ? "" : " hidden"}>${etaLabel}</span><strong id="bm-inpaint-progress-pct">${Math.round(jobProgress)}%</strong></span></div><div class="xeno-voice-progress"><div id="bm-inpaint-progress-fill" class="xeno-voice-progress-fill" style="width:${Math.max(4, Math.min(100, jobProgress))}%"></div></div>`;
      const stopBtn = document.createElement("button");
      stopBtn.type = "button";
      stopBtn.className = "rd-btn rd-btn-ghost is-danger bm-mini-btn";
      stopBtn.textContent = "Cancel edit";
      stopBtn.addEventListener("click", async () => {
        await apiJson("/api/platform/battlemaps/inpaint/cancel", { method: "POST" }).catch(() => {});
        stopJobPoll();
        jobRunning = false;
        jobEtaSec = null;
        noticeMsg = "AI edit cancelled.";
        render();
      });
      actionRow.append(progBox, stopBtn);
    } else if (!aiState.aiReady) {
      const genBtn = document.createElement("button");
      genBtn.id = "bm-inpaint-generate-btn";
      genBtn.type = "button";
      genBtn.className = "rd-btn rd-btn-primary is-ai-unavailable bm-editor-primary-cta";
      genBtn.textContent = "Generate & save as version";
      genBtn.disabled = true;
      genBtn.title = aiState.disabledReason;
      const hint = document.createElement("span");
      hint.className = aiState.hwBlocked ? "ai-hw-warn-text" : "bm-panel-hint";
      hint.textContent = aiState.disabledReason;
      actionRow.append(genBtn, hint);
    } else {
      const genBtn = document.createElement("button");
      genBtn.id = "bm-inpaint-generate-btn";
      genBtn.type = "button";
      genBtn.className = "rd-btn rd-btn-primary bm-editor-primary-cta";
      genBtn.textContent = "Generate & save as version";
      genBtn.disabled = item.mediaType === "video";
      if (item.mediaType === "video") genBtn.title = aiDisabledTip;
      genBtn.addEventListener("click", () => void submitInpaintEdit(item));
      actionRow.append(genBtn);
    }

    if (videoLockBanner) {
      editCard.append(editHead, videoLockBanner, promptLbl, chipsRow, verLblField, engineBox, actionRow);
    } else {
      editCard.append(editHead, promptLbl, chipsRow, verLblField, engineBox, actionRow);
    }

    // Card 2: Saved Versions Manager
    const verCard = document.createElement("section");
    verCard.className = "bm-editor-card bm-versions-card";

    const verHead = document.createElement("div");
    verHead.className = "bm-editor-card-head";
    const vh3 = document.createElement("h3");
    vh3.textContent = `Versions (${versions.length})`;
    const addVerBtn = document.createElement("button");
    addVerBtn.id = "bm-inpaint-upload-version-btn";
    addVerBtn.type = "button";
    addVerBtn.className = "rd-btn rd-btn-ghost bm-mini-btn";
    addVerBtn.textContent = "+ Add variant";
    addVerBtn.title = "Upload a modified image or video file as another version of this battlemap";
    addVerBtn.addEventListener("click", () => ensureUploadVersionInput().click());
    verHead.append(vh3, addVerBtn);

    const verList = document.createElement("div");
    verList.id = "bm-editor-versions-list";
    verList.className = "bm-versions-list";
    const i2vCap = window.TT_BEAMER_AI_STUDIO_SETTINGS?.getI2vCapabilitySummary?.() || { enabled: false, aiReady: false, disabledReason: "" };

    for (const v of versions) {
      const isSelected = v.id === item.id;
      const isLive = activeBm?.src === v.src;
      const row = document.createElement("div");
      row.className = `bm-version-row${isSelected ? " is-selected" : ""}${isLive ? " is-live" : ""}`;
      row.dataset.versionId = v.id;
      row.title = "Click tile to view & compare this version";
      const selectThisVersion = () => {
        if (currentItemId === v.id) return;
        currentItemId = v.id;
        clearMaskInternal({ renderAfter: false });
        render();
      };
      // Whole version tile is clickable (except action buttons / rename input!)
      row.addEventListener("click", (ev) => {
        if (ev.target?.closest?.(".bm-version-actions, .bm-version-rename-form")) return;
        selectThisVersion();
      });

      const thumb = document.createElement("button");
      thumb.type = "button";
      thumb.className = "bm-version-thumb";
      thumb.title = "Open this version in the editor";
      if (v.thumbSrc) {
        const img = document.createElement("img");
        img.src = v.thumbSrc;
        img.alt = v.versionLabel || v.title;
        thumb.append(img);
      } else {
        thumb.textContent = v.mediaType === "video" ? "VID" : "MAP";
      }
      thumb.addEventListener("click", (ev) => {
        ev.stopPropagation();
        selectThisVersion();
      });

      const info = document.createElement("div");
      info.className = "bm-version-info";
      if (renamingVersionId === v.id) {
        const renForm = document.createElement("form");
        renForm.className = "bm-version-rename-form";
        const renIn = document.createElement("input");
        renIn.id = "bm-version-rename-input";
        renIn.type = "text";
        renIn.maxLength = 80;
        renIn.value = renameDraft;
        renIn.addEventListener("input", () => { renameDraft = renIn.value; });
        const okBtn = document.createElement("button");
        okBtn.type = "submit";
        okBtn.className = "rd-btn rd-btn-primary bm-mini-btn";
        okBtn.textContent = "Save";
        renForm.addEventListener("submit", (ev) => {
          ev.preventDefault();
          void saveVersionRename(v, renameDraft);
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
        const lblBtn = document.createElement("button");
        lblBtn.type = "button";
        lblBtn.className = "bm-version-label-btn";
        lblBtn.textContent = v.versionLabel || (!v.parentId ? "Original" : `Version ${v.versionNumber || 2}`);
        lblBtn.title = lblBtn.textContent;
        lblBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          selectThisVersion();
        });
        topLine.append(numBadge, lblBtn);
        if (isLive) {
          const liveTag = document.createElement("span");
          liveTag.className = "bm-badge is-live";
          liveTag.textContent = "LIVE";
          topLine.append(liveTag);
        }
        info.append(topLine);
        if (v.mediaType === "video") {
          const tagRow = document.createElement("div");
          tagRow.className = "bm-version-tag-row";
          const vidTag = document.createElement("span");
          vidTag.className = "bm-badge is-video";
          vidTag.textContent = "VIDEO";
          const noAiTag = document.createElement("span");
          noAiTag.className = "bm-version-no-ai-tag";
          noAiTag.textContent = "No AI Edit";
          noAiTag.title = "Animated versions cannot be edited with AI";
          tagRow.append(vidTag, noAiTag);
          info.append(tagRow);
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

      const useVerBtn = document.createElement("button");
      useVerBtn.type = "button";
      useVerBtn.className = isLive ? "rd-btn rd-btn-ghost bm-mini-btn" : "rd-btn rd-btn-primary bm-mini-btn";
      useVerBtn.textContent = isLive ? "Live" : "Use";
      useVerBtn.disabled = isLive;
      useVerBtn.title = "Project this version onto the table";
      useVerBtn.addEventListener("click", async () => {
        await onActivateMap?.(v);
        render();
      });

      const renBtn = document.createElement("button");
      renBtn.type = "button";
      renBtn.className = "rd-btn rd-btn-ghost bm-mini-btn";
      renBtn.textContent = "Rename";
      renBtn.title = "Rename version";
      renBtn.addEventListener("click", () => {
        if (renamingVersionId === v.id) {
          renamingVersionId = null;
        } else {
          renamingVersionId = v.id;
          renameDraft = v.versionLabel || (!v.parentId ? "Original" : `Version ${v.versionNumber || 2}`);
        }
        render();
      });

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      const isConfirming = confirmDeleteVersionId === v.id;
      delBtn.className = isConfirming ? "rd-btn rd-btn-ghost bm-tile-del-confirm bm-mini-btn" : "rd-btn rd-btn-ghost bm-mini-btn is-danger";
      delBtn.textContent = isConfirming ? "Delete?" : "×";
      delBtn.title = isConfirming ? "Click again to delete this version" : "Delete version";
      delBtn.addEventListener("click", () => {
        if (confirmDeleteVersionId === v.id) {
          void deleteVersion(v, versions);
        } else {
          confirmDeleteVersionId = v.id;
          render();
        }
      });

      vActs.append(useVerBtn);

      if (i2vCap.enabled && v.mediaType !== "video") {
        const animVerBtn = document.createElement("button");
        animVerBtn.type = "button";
        animVerBtn.dataset.editorAnimateVersion = v.id;
        animVerBtn.className = `rd-btn rd-btn-ghost bm-mini-btn${!i2vCap.aiReady ? " is-ai-unavailable" : ""}`;
        animVerBtn.textContent = "Animate";
        animVerBtn.disabled = !i2vCap.aiReady;
        animVerBtn.title = i2vCap.aiReady
          ? `Create an animated looping video version from v${v.versionNumber || 1}`
          : i2vCap.disabledReason;
        animVerBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          if (!i2vCap.aiReady) return;
          close();
          onOpenAnimate?.(v);
        });
        vActs.append(animVerBtn);
      }

      const rowMain = document.createElement("div");
      rowMain.className = "bm-version-main";
      rowMain.append(thumb, info);

      vActs.append(renBtn, delBtn);
      row.append(rowMain, vActs);
      verList.append(row);
    }

    verCard.append(verHead, verList);
    sideCol.append(editCard, verCard);
    body.append(stageCol, sideCol);

    modal.append(header, banners, body);
    backdrop.replaceChildren(modal);
    if (prevSideScroll > 0) {
      sideCol.scrollTop = prevSideScroll;
      requestAnimationFrame(() => { if (sideCol.isConnected) sideCol.scrollTop = prevSideScroll; });
    }
    if (prevVerScroll > 0) {
      verList.scrollTop = prevVerScroll;
      requestAnimationFrame(() => { if (verList.isConnected) verList.scrollTop = prevVerScroll; });
    }
    if (item && item.mediaType !== "video" && displayCanvas) {
      loadImageForItem(item);
    }

    if (
      activeElId === "bm-inpaint-prompt"
      || activeElId === "bm-inpaint-version-label"
      || activeElId === "bm-inpaint-system-prompt"
      || activeElId === "bm-inpaint-negative-prompt"
    ) {
      const restored = document.getElementById(activeElId);
      if (restored) {
        restored.focus();
        if (typeof selStart === "number" && restored.setSelectionRange) {
          try { restored.setSelectionRange(selStart, selStart); } catch {}
        }
      }
    }
  }

  function open(itemOrId = null) {
    isOpen = true;
    errorMsg = "";
    noticeMsg = "";
    renamingVersionId = null;
    confirmDeleteVersionId = null;
    const requestedId = typeof itemOrId === "string" ? itemOrId : (itemOrId?.id || itemOrId?.name || null);
    if (requestedId && requestedId !== currentItemId) {
      currentItemId = requestedId;
      clearMaskInternal({ renderAfter: false });
    } else if (!currentItemId) {
      const resolved = resolveCurrentItem();
      currentItemId = resolved?.id || null;
    }
    const resolvedItem = resolveCurrentItem();
    const nextFamilyRoot = resolvedItem ? (resolvedItem.parentId || resolvedItem.id) : null;
    if (nextFamilyRoot !== currentFamilyRootId) {
      currentFamilyRootId = nextFamilyRoot;
      zoomScale = 1;
      panX = 0;
      panY = 0;
    }
    spacePanHeld = false;
    panDrag = null;
    touchPointers.clear();
    pinchState = null;
    const backdrop = ensureBackdrop();
    backdrop.hidden = false;
    document.addEventListener("keydown", onGlobalKeyDown);
    document.addEventListener("keyup", onGlobalKeyUp);
    window.addEventListener("tt-beamer:ai-models-updated", onAiModelsUpdated);
    window.addEventListener("tt-beamer:ai-prefs-updated", onAiModelsUpdated);
    void onRefreshLibrary?.({ silent: true });
    void window.TT_BEAMER_AI_STUDIO_SETTINGS?.refreshAiHardware?.({ forceRefresh: false });
    render();
  }

  function close() {
    if (!isOpen) return;
    isOpen = false;
    spacePanHeld = false;
    panDrag = null;
    touchPointers.clear();
    pinchState = null;
    stopJobPoll();
    document.removeEventListener("keydown", onGlobalKeyDown);
    document.removeEventListener("keyup", onGlobalKeyUp);
    window.removeEventListener("tt-beamer:ai-models-updated", onAiModelsUpdated);
    window.removeEventListener("tt-beamer:ai-prefs-updated", onAiModelsUpdated);
    if (backdropEl) backdropEl.hidden = true;
  }

  function openActiveOrLibrary() {
    const activeBm = getActiveBattlemap?.();
    const items = getLibraryData?.()?.items || [];
    const match = activeBm?.src ? items.find(i => i.src === activeBm.src) : null;
    const target = match || items.find(i => i.mediaType !== "video") || items[0] || null;
    if (target) {
      // Close Settings page if user clicked "Open Battlemap Editor" from Settings -> AI!
      const closeSettingsBtn = document.getElementById("ai-settings-close");
      if (document.body?.getAttribute("data-ai-settings-open") === "true" && closeSettingsBtn) {
        closeSettingsBtn.click();
      }
      open(target);
    } else {
      const closeSettingsBtn = document.getElementById("ai-settings-close");
      if (document.body?.getAttribute("data-ai-settings-open") === "true" && closeSettingsBtn) {
        closeSettingsBtn.click();
      }
      onOpenLibrary?.();
    }
  }

  const api = {
    open,
    close,
    openActiveOrLibrary,
    isOpen: () => isOpen,
    refreshIfOpen: () => { if (isOpen) render(); },
  };
  if (typeof window !== "undefined") {
    window.TT_BEAMER_BATTLEMAP_EDITOR = api;
  }
  return api;
}
