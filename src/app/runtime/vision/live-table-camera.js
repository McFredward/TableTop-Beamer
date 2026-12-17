// Live Rectified Tabletop Camera Rectifier & Controller.
// Pure ES module shared between Browser Dashboard live preview / scanning and Node tests.
//
// Maps every board pixel (u, v) in [0..1]x[0..1] -> active calibrated 9x9 projector grid
// -> calibrated camera surface (barycentric Delaunay mesh + radial lens distortion plane)
// -> bilinear-sampled top-down rectified tabletop RGBA frame in <4ms!

import { fitRadialDistortedPlane, gridPoint } from "../calibration/calibration-math.js";

function normalizeStoredGrid(rawGrid) {
  if (!rawGrid || typeof rawGrid !== "object") return null;
  const srcXs = Array.isArray(rawGrid.srcXs) && rawGrid.srcXs.length >= 2
    ? rawGrid.srcXs.map(Number)
    : null;
  const srcYs = Array.isArray(rawGrid.srcYs) && rawGrid.srcYs.length >= 2
    ? rawGrid.srcYs.map(Number)
    : null;
  const rawPts = rawGrid.points;
  if (!Array.isArray(rawPts) || !rawPts.length) return null;

  // Already a 2D array of {x, y}
  if (Array.isArray(rawPts[0])) {
    const rows = rawPts.length;
    const cols = rawPts[0].length;
    if (rows < 2 || cols < 2) return null;
    return {
      srcXs: srcXs && srcXs.length === cols ? srcXs : Array.from({ length: cols }, (_, i) => i / (cols - 1)),
      srcYs: srcYs && srcYs.length === rows ? srcYs : Array.from({ length: rows }, (_, i) => i / (rows - 1)),
      points: rawPts.map(row => row.map(p => ({ x: Number(p.x) || 0, y: Number(p.y) || 0 }))),
    };
  }

  // Flat array of { row, col, x, y }
  let maxRow = 0;
  let maxCol = 0;
  for (const p of rawPts) {
    if (Number.isInteger(p?.row) && p.row > maxRow) maxRow = p.row;
    if (Number.isInteger(p?.col) && p.col > maxCol) maxCol = p.col;
  }
  const rows = maxRow + 1;
  const cols = maxCol + 1;
  if (rows < 2 || cols < 2) return null;
  const points = Array.from({ length: rows }, () => Array.from({ length: cols }, () => ({ x: 0, y: 0 })));
  for (const p of rawPts) {
    if (Number.isInteger(p?.row) && Number.isInteger(p?.col)) {
      points[p.row][p.col] = { x: Number(p.x) || 0, y: Number(p.y) || 0 };
    }
  }
  return {
    srcXs: srcXs && srcXs.length === cols ? srcXs : Array.from({ length: cols }, (_, i) => i / (cols - 1)),
    srcYs: srcYs && srcYs.length === rows ? srcYs : Array.from({ length: rows }, (_, i) => i / (rows - 1)),
    points,
  };
}

function triangleBarycentric(px, py, ax, ay, bx, by, cx, cy) {
  const v0x = bx - ax;
  const v0y = by - ay;
  const v1x = cx - ax;
  const v1y = cy - ay;
  const v2x = px - ax;
  const v2y = py - ay;
  const denom = v0x * v1y - v1x * v0y;
  if (Math.abs(denom) < 1e-10) return null;
  const inv = 1 / denom;
  const v = (v2x * v1y - v1x * v2y) * inv;
  const w = (v0x * v2y - v2x * v0y) * inv;
  const u = 1 - v - w;
  return { u, v, w };
}

// Build an exact normalized board (u, v) -> normalized camera (cu, cv) mapper from
// saved projection profile `{ grid, surface }` (surface = array of [[camX, camY, projX, projY], ...]).
export function buildBoardToCameraMapper({ grid: rawGrid, surface, cameraWidth = 1920, cameraHeight = 1080 } = {}) {
  const grid = normalizeStoredGrid(rawGrid);
  if (!grid || !Array.isArray(surface) || !surface.length) return null;

  // Build parsed Delaunay triangle list (projector-space -> camera-space) + unique vertex pairs for radial plane fallback.
  const triangles = [];
  const uniq = new Map();
  let pairId = 0;
  for (const tri of surface) {
    if (!Array.isArray(tri) || tri.length < 3) continue;
    const [a, b, c] = tri;
    if (!a || !b || !c) continue;
    const ax = Number(a[2]), ay = Number(a[3]);
    const bx = Number(b[2]), by = Number(b[3]);
    const cx = Number(c[2]), cy = Number(c[3]);
    const acx = Number(a[0]), acy = Number(a[1]);
    const bcx = Number(b[0]), bcy = Number(b[1]);
    const ccx = Number(c[0]), ccy = Number(c[1]);
    if (![ax, ay, bx, by, cx, cy, acx, acy, bcx, bcy, ccx, ccy].every(Number.isFinite)) continue;
    triangles.push({
      ax, ay, bx, by, cx, cy,
      acx, acy, bcx, bcy, ccx, ccy,
      minX: Math.min(ax, bx, cx) - 1e-4,
      maxX: Math.max(ax, bx, cx) + 1e-4,
      minY: Math.min(ay, by, cy) - 1e-4,
      maxY: Math.max(ay, by, cy) + 1e-4,
    });
    for (const v of [a, b, c]) {
      const k = `${Number(v[2]).toFixed(5)},${Number(v[3]).toFixed(5)}`;
      if (!uniq.has(k)) {
        uniq.set(k, {
          id: pairId++,
          src: { x: Number(v[2]) * 1920, y: Number(v[3]) * 1080 },
          dst: { x: Number(v[0]) * cameraWidth, y: Number(v[1]) * cameraHeight },
        });
      }
    }
  }
  if (!triangles.length || uniq.size < 4) return null;

  const pairs = [...uniq.values()];
  const radialPlane = fitRadialDistortedPlane(
    pairs,
    { inliers: pairs },
    cameraWidth,
    cameraHeight,
    { width: 1920, height: 1080 },
    15,
    25,
  );
  const hasRadial = Boolean(radialPlane && typeof radialPlane.at === "function");

  let lastTriIdx = 0;

  function projectorNormToCameraNorm(px, py) {
    // 1. Exact piecewise-linear interpolation inside the calibrated Delaunay surface mesh
    //    Check last hit triangle first (huge speedup during sequential scanline LUT builds!)
    const checkTri = (idx) => {
      const t = triangles[idx];
      if (px < t.minX || px > t.maxX || py < t.minY || py > t.maxY) return null;
      const bary = triangleBarycentric(px, py, t.ax, t.ay, t.bx, t.by, t.cx, t.cy);
      if (bary && bary.u >= -1e-4 && bary.v >= -1e-4 && bary.w >= -1e-4) {
        return {
          x: bary.u * t.acx + bary.v * t.bcx + bary.w * t.ccx,
          y: bary.u * t.acy + bary.v * t.bcy + bary.w * t.ccy,
        };
      }
      return null;
    };
    const fast = checkTri(lastTriIdx);
    if (fast) return fast;
    for (let i = 0; i < triangles.length; i++) {
      if (i === lastTriIdx) continue;
      const hit = checkTri(i);
      if (hit) {
        lastTriIdx = i;
        return hit;
      }
    }
    // 2. Smooth radial-distorted homography fallback outside the dot convex hull (near corners/edges)
    if (hasRadial) {
      const camPx = radialPlane.at({ x: px * 1920, y: py * 1080 });
      if (camPx && Number.isFinite(camPx.x) && Number.isFinite(camPx.y)) {
        return { x: camPx.x / cameraWidth, y: camPx.y / cameraHeight };
      }
    }
    // 3. Nearest triangle affine extrapolation last resort
    let bestTri = triangles[0];
    let bestD2 = Infinity;
    for (let i = 0; i < triangles.length; i++) {
      const t = triangles[i];
      const mx = (t.ax + t.bx + t.cx) / 3;
      const my = (t.ay + t.by + t.cy) / 3;
      const d2 = (px - mx) ** 2 + (py - my) ** 2;
      if (d2 < bestD2) { bestD2 = d2; bestTri = t; }
    }
    const bary = triangleBarycentric(px, py, bestTri.ax, bestTri.ay, bestTri.bx, bestTri.by, bestTri.cx, bestTri.cy);
    if (bary) {
      return {
        x: bary.u * bestTri.acx + bary.v * bestTri.bcx + bary.w * bestTri.ccx,
        y: bary.u * bestTri.acy + bary.v * bestTri.bcy + bary.w * bestTri.ccy,
      };
    }
    return { x: px, y: py };
  }

  return {
    grid,
    boardToProjector(u, v) {
      return gridPoint(grid, u, v);
    },
    projectorToCamera: projectorNormToCameraNorm,
    boardToCamera(u, v) {
      const p = gridPoint(grid, u, v);
      return projectorNormToCameraNorm(p.x, p.y);
    },
  };
}

// Precompute a compact Float32 lookup table mapping every output (ox, oy) pixel
// to normalized camera coordinates (cu, cv) in [0..1]x[0..1].
export function buildRectificationLut(mapper, width, height) {
  const w = Math.max(16, Math.round(width));
  const h = Math.max(16, Math.round(height));
  const coords = new Float32Array(w * h * 2);
  let ptr = 0;
  for (let y = 0; y < h; y++) {
    const v = (y + 0.5) / h;
    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / w;
      const cam = mapper.boardToCamera(u, v);
      coords[ptr++] = Number.isFinite(cam?.x) ? cam.x : u;
      coords[ptr++] = Number.isFinite(cam?.y) ? cam.y : v;
    }
  }
  return { width: w, height: h, coords };
}

// Warp a raw camera RGBA frame into a top-down rectified tabletop RGBA frame using a precomputed LUT.
// Edge pixels slightly outside camera FOV clamp cleanly to the nearest valid pixel (zero black wedges!).
export function warpRgbaWithLut(rawFrame, lut, outRgba = null) {
  const sw = rawFrame.width;
  const sh = rawFrame.height;
  const src = rawFrame.rgba;
  const dw = lut.width;
  const dh = lut.height;
  const coords = lut.coords;
  const out = (outRgba && outRgba.length === dw * dh * 4)
    ? outRgba
    : new Uint8ClampedArray(dw * dh * 4);
  const maxSx = sw - 1;
  const maxSy = sh - 1;
  const sw4 = sw * 4;

  let cPtr = 0;
  let oPtr = 0;
  const total = dw * dh;
  for (let i = 0; i < total; i++) {
    let sx = coords[cPtr++] * maxSx;
    let sy = coords[cPtr++] * maxSy;
    if (sx < 0) sx = 0;
    else if (sx > maxSx) sx = maxSx;
    if (sy < 0) sy = 0;
    else if (sy > maxSy) sy = maxSy;

    const x0 = sx | 0;
    const y0 = sy | 0;
    const x1 = x0 < maxSx ? x0 + 1 : x0;
    const y1 = y0 < maxSy ? y0 + 1 : y0;
    const fx = sx - x0;
    const fy = sy - y0;
    const w00 = (1 - fx) * (1 - fy);
    const w10 = fx * (1 - fy);
    const w01 = (1 - fx) * fy;
    const w11 = fx * fy;

    const row0 = y0 * sw4;
    const row1 = y1 * sw4;
    const i00 = row0 + (x0 << 2);
    const i10 = row0 + (x1 << 2);
    const i01 = row1 + (x0 << 2);
    const i11 = row1 + (x1 << 2);

    out[oPtr++] = src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11;
    out[oPtr++] = src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11;
    out[oPtr++] = src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11;
    out[oPtr++] = 255;
  }

  return { width: dw, height: dh, rgba: out };
}

// Browser-only live rectified tabletop camera controller + scanner frame provider.
export function createLiveTableCameraController({
  canvasId = "dashboard-live-camera-canvas",
  getBoardId,
  getBoardDimensions,
  onStateChange,
  defaultFps = 10,
} = {}) {
  let enabled = false;
  let streaming = false;
  let healing = false;
  let targetFps = Math.max(1, Math.min(30, Math.round(Number(defaultFps) || 10)));
  let measuredFps = 0;
  let fpsWindowStart = 0;
  let fpsWindowFrames = 0;
  let mapBoardId = null;
  let mapCache = null;
  let mapper = null;
  let previewLut = null;
  let scanLutCache = new Map();
  let lastSequence = 0;
  let lastRectifiedPreview = null;
  let lastRawCaptureAt = 0;
  let pollTimer = null;
  let inFlight = false;
  let scratchCanvas = null;
  let scratchCtx = null;
  let previewImageData = null;

  function emitState() {
    onStateChange?.({
      enabled,
      streaming,
      healing,
      calibrated: Boolean(mapper),
      sequence: lastSequence,
      targetFps,
      measuredFps,
    });
  }

  function resolveOutputSize(maxDim = 768) {
    const dims = typeof getBoardDimensions === "function" ? getBoardDimensions() : null;
    const aspect = dims && dims.width > 0 && dims.height > 0
      ? dims.width / dims.height
      : 16 / 9;
    if (aspect >= 1) {
      const w = Math.max(64, Math.round(maxDim));
      const h = Math.max(64, Math.round(maxDim / aspect));
      return { width: w, height: h };
    }
    const h = Math.max(64, Math.round(maxDim));
    const w = Math.max(64, Math.round(maxDim * aspect));
    return { width: w, height: h };
  }

  async function ensureCalibrationMap(force = false) {
    const boardId = typeof getBoardId === "function" ? getBoardId() : null;
    if (!boardId) return null;
    if (!force && mapBoardId === boardId && mapCache) return mapCache;
    try {
      const res = await fetch(`/api/platform/camera/calibration-map?boardId=${encodeURIComponent(boardId)}`, {
        cache: "no-store",
      });
      if (!res.ok) return null;
      const data = await res.json();
      mapBoardId = boardId;
      mapCache = data;
      mapper = data?.available ? buildBoardToCameraMapper({ grid: data.grid, surface: data.surface }) : null;
      previewLut = null;
      scanLutCache.clear();
      streaming = Boolean(data?.cameraStreaming);
      emitState();
      return mapCache;
    } catch {
      return null;
    }
  }

  function getOrBuildLut(width, height) {
    if (!mapper) return null;
    const key = `${width}x${height}`;
    let lut = scanLutCache.get(key);
    if (!lut) {
      lut = buildRectificationLut(mapper, width, height);
      scanLutCache.set(key, lut);
    }
    return lut;
  }

  async function fetchRawCameraRgba({ afterSeq = 0, timeoutMs = 0, decodeMaxWidth = 1280, poll = false } = {}) {
    const params = new URLSearchParams();
    if (poll) params.set("poll", "1");
    if (afterSeq > 0) params.set("after", String(afterSeq));
    if (timeoutMs > 0) params.set("timeout", String(timeoutMs));
    const qs = params.toString();
    const url = qs ? `/api/platform/camera/latest-frame?${qs}` : "/api/platform/camera/latest-frame";
    const resp = await fetch(url, { cache: "no-store" });
    if (resp.status === 204) {
      const nextHealing = resp.headers.get("X-Camera-Healing") === "1";
      if (streaming || healing !== nextHealing) {
        streaming = false;
        healing = nextHealing;
        emitState();
      }
      return { unavailable: true, unchanged: true, sequence: 0 };
    }
    if (resp.status === 304) return { unchanged: true, sequence: lastSequence };
    if (!resp.ok) {
      streaming = false;
      emitState();
      throw new Error(`Camera unavailable (${resp.status})`);
    }
    const seq = Number(resp.headers.get("X-Camera-Sequence")) || 0;
    if (afterSeq <= 0 && seq > 0 && seq === lastSequence && lastRectifiedPreview && (Date.now() - lastRawCaptureAt < 2500)) {
      return { unchanged: true, sequence: seq };
    }
    const blob = await resp.blob();
    const bitmap = await createImageBitmap(blob);
    try {
      const scale = Math.min(1, decodeMaxWidth / Math.max(bitmap.width, bitmap.height));
      const w = Math.max(64, Math.round(bitmap.width * scale));
      const h = Math.max(64, Math.round(bitmap.height * scale));
      if (!scratchCanvas) {
        scratchCanvas = document.createElement("canvas");
        scratchCtx = scratchCanvas.getContext("2d", { willReadFrequently: true });
      }
      if (scratchCanvas.width !== w || scratchCanvas.height !== h) {
        scratchCanvas.width = w;
        scratchCanvas.height = h;
      }
      scratchCtx.drawImage(bitmap, 0, 0, w, h);
      const { data } = scratchCtx.getImageData(0, 0, w, h);
      if (seq > 0) lastSequence = seq;
      streaming = true;
      healing = false;
      lastRawCaptureAt = Date.now();
      return { width: w, height: h, rgba: data, sequence: seq };
    } finally {
      bitmap.close();
    }
  }

  function isDashboardVisible() {
    if (typeof document === "undefined") return false;
    if (document.visibilityState !== "visible") return false;
    if (document.body?.dataset?.outputRole === "final-output") return false;
    const panel = document.getElementById("control-panel");
    if (panel?.dataset?.activeView === "settings") return false;
    return true;
  }

  function updateCanvasVisibility() {
    const canvas = typeof document !== "undefined" ? document.getElementById(canvasId) : null;
    if (!canvas) return;
    const show = Boolean(enabled && streaming && isDashboardVisible());
    canvas.hidden = !show;
    canvas.style.display = show ? "block" : "none";
  }

  function scheduleNextTick(delayMs = null) {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (!enabled) return;
    const period = Math.max(33, Math.round(1000 / Math.max(1, targetFps)));
    const wait = delayMs !== null ? Math.max(16, delayMs) : period;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void renderLivePreviewTick();
    }, wait);
  }

  async function renderLivePreviewTick() {
    if (!enabled) {
      updateCanvasVisibility();
      return;
    }
    if (inFlight) return;
    if (typeof window !== "undefined" && window.TT_BEAMER_PLATFORM_CONTROLS?.isTouchDrawingActive?.()) {
      scheduleNextTick(140);
      return;
    }
    if (!isDashboardVisible()) {
      updateCanvasVisibility();
      scheduleNextTick(500);
      return;
    }
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;
    inFlight = true;
    const tickStart = performance.now();
    try {
      await ensureCalibrationMap();
      const wasStreaming = streaming;
      // Pipelined long-poll (?after=lastSequence&timeout=240&poll=1): returns the instant a fresh
      // Pi frame lands instead of waiting out a blind timer, enabling smooth 10-20+ FPS live view!
      const raw = await fetchRawCameraRgba({
        afterSeq: streaming ? lastSequence : 0,
        timeoutMs: streaming ? Math.min(350, Math.max(120, Math.round(1000 / Math.max(1, targetFps)))) : 0,
        decodeMaxWidth: targetFps >= 12 ? 960 : 1200,
        poll: true,
      });
      if (raw.unchanged) {
        updateCanvasVisibility();
        scheduleNextTick(raw.unavailable ? 550 : 60);
        return;
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      if (mapper) {
        const previewRes = targetFps >= 15 ? 640 : 768;
        const target = resolveOutputSize(previewRes);
        if (!previewLut || previewLut.width !== target.width || previewLut.height !== target.height) {
          previewLut = buildRectificationLut(mapper, target.width, target.height);
          previewImageData = ctx.createImageData(target.width, target.height);
        }
        if (canvas.width !== target.width || canvas.height !== target.height) {
          canvas.width = target.width;
          canvas.height = target.height;
        }
        const warped = warpRgbaWithLut(raw, previewLut, previewImageData.data);
        ctx.putImageData(previewImageData, 0, 0);
        lastRectifiedPreview = warped;
      } else {
        if (canvas.width !== raw.width || canvas.height !== raw.height) {
          canvas.width = raw.width;
          canvas.height = raw.height;
        }
        const imgData = new ImageData(raw.rgba, raw.width, raw.height);
        ctx.putImageData(imgData, 0, 0);
        lastRectifiedPreview = raw;
      }
      // Track rolling measured display FPS (~1s window) & emit immediately on first frame!
      const now = performance.now();
      if (!fpsWindowStart) fpsWindowStart = now;
      fpsWindowFrames++;
      if (now - fpsWindowStart >= 1000) {
        measuredFps = Math.round((fpsWindowFrames * 1000) / (now - fpsWindowStart));
        fpsWindowStart = now;
        fpsWindowFrames = 0;
        emitState();
      } else if (!wasStreaming) {
        streaming = true;
        emitState();
      }
      updateCanvasVisibility();
      const targetPeriod = Math.max(33, Math.round(1000 / Math.max(1, targetFps)));
      const elapsed = performance.now() - tickStart;
      scheduleNextTick(Math.max(8, targetPeriod - elapsed));
    } catch {
      updateCanvasVisibility();
      scheduleNextTick(600);
    } finally {
      inFlight = false;
    }
  }

  function setTargetFps(nextFps) {
    const clamped = Math.max(1, Math.min(30, Math.round(Number(nextFps) || 10)));
    if (clamped === targetFps) return targetFps;
    targetFps = clamped;
    previewLut = null; // allow adaptive preview resolution for >=15 FPS
    emitState();
    if (enabled && !inFlight) scheduleNextTick(20);
    return targetFps;
  }

  function setEnabled(nextEnabled) {
    const want = Boolean(nextEnabled);
    enabled = want;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (want) {
      fpsWindowStart = 0;
      fpsWindowFrames = 0;
      void renderLivePreviewTick();
    } else {
      measuredFps = 0;
      updateCanvasVisibility();
    }
    emitState();
  }

  async function captureRectifiedFrame({
    targetWidth = null,
    targetHeight = null,
    maxDim = 640,
    waitForFreshAfterSeq = 0,
    timeoutMs = 1800,
    reuseRecentMs = 0,
  } = {}) {
    await ensureCalibrationMap();
    const outW = targetWidth && targetHeight ? Math.round(targetWidth) : resolveOutputSize(maxDim).width;
    const outH = targetWidth && targetHeight ? Math.round(targetHeight) : resolveOutputSize(maxDim).height;

    if (
      reuseRecentMs > 0 &&
      waitForFreshAfterSeq <= 0 &&
      lastRectifiedPreview &&
      lastRectifiedPreview.width === outW &&
      lastRectifiedPreview.height === outH &&
      (Date.now() - lastRawCaptureAt) <= reuseRecentMs
    ) {
      return { ...lastRectifiedPreview, sequence: lastSequence, rectified: Boolean(mapper) };
    }

    const raw = await fetchRawCameraRgba({
      afterSeq: waitForFreshAfterSeq,
      timeoutMs: waitForFreshAfterSeq > 0 ? timeoutMs : 0,
      decodeMaxWidth: 1280,
    });
    if (raw.unchanged && lastRectifiedPreview) {
      if (lastRectifiedPreview.width === outW && lastRectifiedPreview.height === outH) {
        return { ...lastRectifiedPreview, sequence: lastSequence, rectified: Boolean(mapper) };
      }
    }
    const frameRaw = raw.unchanged
      ? await fetchRawCameraRgba({ afterSeq: 0, timeoutMs: 0, decodeMaxWidth: 1280 })
      : raw;
    if (!frameRaw?.rgba) throw new Error("No live camera frame available right now.");

    if (mapper) {
      const lut = getOrBuildLut(outW, outH);
      const warped = warpRgbaWithLut(frameRaw, lut);
      return { ...warped, sequence: frameRaw.sequence ?? lastSequence, rectified: true };
    }

    // Fallback when board has no camera calibration map yet: resize raw frame cleanly to exact target dimensions
    const c = document.createElement("canvas");
    c.width = outW;
    c.height = outH;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    const srcC = document.createElement("canvas");
    srcC.width = frameRaw.width;
    srcC.height = frameRaw.height;
    srcC.getContext("2d").putImageData(new ImageData(frameRaw.rgba, frameRaw.width, frameRaw.height), 0, 0);
    ctx.drawImage(srcC, 0, 0, outW, outH);
    const { data } = ctx.getImageData(0, 0, outW, outH);
    return { width: outW, height: outH, rgba: data, sequence: frameRaw.sequence ?? lastSequence, rectified: false };
  }

  function frameToJpegDataUrl(frame, quality = 0.88) {
    if (!frame?.rgba || !frame.width || !frame.height || typeof document === "undefined") return null;
    const c = document.createElement("canvas");
    c.width = frame.width;
    c.height = frame.height;
    const ctx = c.getContext("2d");
    ctx.putImageData(new ImageData(new Uint8ClampedArray(frame.rgba), frame.width, frame.height), 0, 0);
    return c.toDataURL("image/jpeg", quality);
  }

  return {
    setEnabled,
    setTargetFps,
    getTargetFps: () => targetFps,
    getMeasuredFps: () => measuredFps,
    isEnabled: () => enabled,
    isStreaming: () => streaming,
    isCalibrated: () => Boolean(mapper),
    getLastSequence: () => lastSequence,
    getLastRectifiedFrame: () => lastRectifiedPreview,
    invalidateMap() {
      mapBoardId = null;
      mapCache = null;
      mapper = null;
      previewLut = null;
      scanLutCache.clear();
      lastRectifiedPreview = null;
      if (enabled && !inFlight) scheduleNextTick(20);
    },
    ensureCalibrationMap,
    captureRectifiedFrame,
    frameToJpegDataUrl,
    updateCanvasVisibility,
  };
}
