// Generic Tabletop Platform Overlay & 3D Occlusion Mask Renderer (Steps 1, 2, 4).
// Zero external dependencies; renders cleanly on both Dashboard preview and /ssr -> /output/.
// Draws:
//   - Physical Grid Overlay (square / hex / ruler in real inches/cm/mm)
//   - Board Layers (floor / surface / overlay) & stateful parametric objects
//   - Spontaneous Tools: Live Rulers (with range bands + 2D LoS check), Stamps, Highlights
//   - 3D Projector Occlusion Masking (clips floor layer cleanly so zero floor FX bleed onto 3D roofs/walls!)
//   - Smart Label Clamping (nudges labels out of projector shadows onto nearest lit floor!)
//   - Dashboard-only previews: Camera Blind-Spot Map & Projector Shadow Preview

import {
  formatDistance,
  generateParametricPolygon,
  MAT_CONTRAST_STYLES,
  measureBoardDistance,
  resolveLayerVisibility,
  toUnit,
  unitToBoard,
} from "../../lib/domain/platform-board.js";
import {
  check2dLineOfSight,
  findNearestLitPosition,
  isPointInProjectorShadow,
} from "../../lib/domain/occlusion-geometry.js";
import {
  buildFigureFacingConePolygon,
  TEAM_COLORS,
} from "../../lib/domain/table-objects.js";
import {
  resolveBoardBrushAnimations,
} from "../../lib/domain/brush-animations.js";
import {
  prewarmRealisticShader,
  renderRealisticBrushShader,
  renderRealisticFogShader,
} from "./runtime-fx-shader-engine.js";

let snapshot = null;
let clientRole = "player-a";
let previewRuler = null; // local drag-in-progress ruler before mouseup
let previewStamp = null; // local drag-in-progress cone/beam stamp before mouseup
let scaleCalibrationBox = false; // shows exact 12"x12" (or 30x30cm) calibration square when toggled
let calibrationPreview = null; // live table calibration preview during auto-calibration review
let scalePreview = null; // standalone repeatable global scale measure bar preview on /output/
let selectedObject = null; // { kind: "figure" | "terrain" | "ruler" | "stamp", id: string } for Dashboard highlight
let snapTargetFigureId = null; // glowing snap highlight when hovering a figure during Measure / Radius
let pendingFrontPreview = null; // { figureId, position, facingDeg } live front-direction drag guide
let previewFogOp = null; // live drag-in-progress Fog of War reveal/hide operation
let previewEraserCursor = null; // { point: [u,v], radiusNorm: number } live eraser ring on Dashboard
let lastDrawnBoard = null;
let maskOffscreen = null;
let battlemapCaptureOffscreen = null;
let fogOffscreen = null;
let fogMaskOffscreen = null;
let fogBlurOffscreen = null;
let dmPeekCacheOffscreen = null;
let cachedDmPeekKey = "";
let cachedFogMaskKey = "";
let cachedFogMaskSource = null;
let floorOffscreen = null;
let screenOffscreen = null;
let fxBrushWorkOffscreen = null;
let fxEraseScratchOffscreen = null;
let cutoutMaskOffscreen = null;
let cutoutHatchCanvas = null;
let fxBrushMaskCache = new Map();
let fxBrushVideoCache = new Map();
let battlemapMedia = {
  src: null,
  mediaType: null,
  el: null,
  els: null, // [vidA, vidB] dual-deck seamless pre-rolled looper for zero-pause/zero-flash looping!
  activeIdx: 0,
  ready: false,
  lastFrameCanvas: null,
  hasLastFrame: false,
};

function disposeBattlemapMedia(media) {
  if (!media) return;
  const list = Array.isArray(media.els) ? media.els : (media.el ? [media.el] : []);
  if (media.mediaType === "video") {
    for (const v of list) {
      if (!v) continue;
      try { v.pause(); v.removeAttribute("src"); v.load(); } catch {}
    }
  }
}

function createSeamlessVideoDeck(src, autoplay) {
  const vid = document.createElement("video");
  vid.muted = true;
  vid.loop = false; // Dual-deck seamless handoff replaces native single-video seek stall!
  vid.playsInline = true;
  vid.autoplay = Boolean(autoplay);
  vid.preload = "auto";
  vid.crossOrigin = "anonymous";
  vid.src = src;
  vid.load();
  return vid;
}

function ensureBattlemapMedia(bm) {
  if (!bm?.src || typeof document === "undefined") {
    disposeBattlemapMedia(battlemapMedia);
    battlemapMedia = { src: null, mediaType: null, el: null, els: null, activeIdx: 0, ready: false, lastFrameCanvas: null, hasLastFrame: false };
    return null;
  }
  const wantType = bm.mediaType === "video" || /\.(?:mp4|webm|mov)$/i.test(bm.src) ? "video" : "image";
  if (battlemapMedia.src === bm.src && battlemapMedia.mediaType === wantType && (battlemapMedia.el || battlemapMedia.els)) {
    if (wantType === "video" && Array.isArray(battlemapMedia.els)) {
      const cur = battlemapMedia.els[battlemapMedia.activeIdx];
      const nxt = battlemapMedia.els[1 - battlemapMedia.activeIdx];
      if (bm.playing === false) {
        if (cur && !cur.paused) { try { cur.pause(); } catch {} }
        if (nxt && !nxt.paused) { try { nxt.pause(); } catch {} }
      } else if (cur && cur.paused && cur.readyState >= 2) {
        cur.play().catch(() => {});
      }
      battlemapMedia.el = cur;
    }
    return battlemapMedia;
  }
  disposeBattlemapMedia(battlemapMedia);

  if (wantType === "video") {
    const wantPlay = bm.playing !== false;
    const vidA = createSeamlessVideoDeck(bm.src, wantPlay);
    const vidB = createSeamlessVideoDeck(bm.src, false);
    const entry = {
      src: bm.src,
      mediaType: "video",
      el: vidA,
      els: [vidA, vidB],
      activeIdx: 0,
      ready: false,
      lastFrameCanvas: document.createElement("canvas"),
      hasLastFrame: false,
    };
    const onDeckReady = (deckIdx, vid) => {
      if (battlemapMedia !== entry) return;
      entry.ready = true;
      if (deckIdx === entry.activeIdx && snapshot?.battlemap?.playing !== false && vid.paused) {
        vid.play().catch(() => {});
      }
    };
    vidA.addEventListener("loadeddata", () => onDeckReady(0, vidA));
    vidB.addEventListener("loadeddata", () => onDeckReady(1, vidB));
    // Fallback safety if a very short video fires `ended` before our pre-roll window
    const onDeckEnded = (deckIdx) => {
      if (battlemapMedia !== entry || snapshot?.battlemap?.playing === false) return;
      if (entry.activeIdx !== deckIdx) return;
      const otherIdx = 1 - deckIdx;
      const other = entry.els[otherIdx];
      const endedVid = entry.els[deckIdx];
      if (other && other.readyState >= 2) {
        if (other.paused) {
          try { other.currentTime = 0; } catch {}
          other.play().catch(() => {});
        }
        entry.activeIdx = otherIdx;
        entry.el = other;
        try { endedVid.pause(); endedVid.currentTime = 0; } catch {}
      } else if (endedVid) {
        try { endedVid.currentTime = 0; } catch {}
        endedVid.play().catch(() => {});
      }
    };
    vidA.addEventListener("ended", () => onDeckEnded(0));
    vidB.addEventListener("ended", () => onDeckEnded(1));
    battlemapMedia = entry;
    return entry;
  }

  const img = new Image();
  img.crossOrigin = "anonymous";
  const entry = { src: bm.src, mediaType: "image", el: img, els: null, activeIdx: 0, ready: false, lastFrameCanvas: null, hasLastFrame: false };
  img.onload = () => { entry.ready = true; };
  img.src = bm.src;
  battlemapMedia = entry;
  return entry;
}

// Advance dual-deck seamless pre-roll & return { primary, secondary, secondaryAlpha, srcW, srcH }
// Guarantee: NEVER returns null once at least one frame has ever been decoded (falls back to lastFrameCanvas)!
function resolveBattlemapVideoFrame(media, playing) {
  if (!media || media.mediaType !== "video" || !Array.isArray(media.els)) return null;
  let cur = media.els[media.activeIdx];
  let nxt = media.els[1 - media.activeIdx];
  const dur = Number(cur?.duration);

  let secondary = null;
  let secondaryAlpha = 0;

  if (playing && cur && Number.isFinite(dur) && dur > 0.25) {
    const rem = dur - (Number(cur.currentTime) || 0);
    // Keep pre-roll tightly aligned (~40ms ahead of crossfade) so already-seamless loops stay phase-accurate
    // while non-seamless clips get a brief silky handoff with ZERO seek pause or black flash!
    const fadeSec = Math.min(0.12, dur * 0.16);
    const preRollSec = Math.min(fadeSec + 0.04, dur * 0.24);

    if (rem <= preRollSec && nxt && nxt.readyState >= 2 && nxt.paused) {
      try {
        if (nxt.currentTime > 0.05) nxt.currentTime = 0;
      } catch {}
      nxt.play().catch(() => {});
    }

    if (rem <= fadeSec && nxt && nxt.readyState >= 2 && !nxt.paused) {
      if (rem <= 0.03 || cur.ended) {
        const old = cur;
        media.activeIdx = 1 - media.activeIdx;
        media.el = nxt;
        cur = nxt;
        nxt = old;
        try {
          old.pause();
          old.currentTime = 0;
        } catch {}
      } else {
        secondary = nxt;
        secondaryAlpha = Math.max(0, Math.min(1, 1 - rem / Math.max(0.035, fadeSec)));
      }
    }
  }

  const curReady = Boolean(cur && cur.readyState >= 2 && !cur.seeking && cur.videoWidth > 0 && cur.videoHeight > 0);
  if (curReady) {
    // Keep persistent last-frame buffer warm (every frame near loop boundary, ~10fps mid-clip) so a transient seek/stall can NEVER flash black!
    const lfc = media.lastFrameCanvas;
    const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    const nearLoop = Number.isFinite(dur) && dur > 0 && (dur - (Number(cur.currentTime) || 0)) <= 0.6;
    if (lfc && (!media.hasLastFrame || nearLoop || (nowMs - (media.lastFrameCapturedMs || 0)) >= 100)) {
      if (lfc.width !== cur.videoWidth || lfc.height !== cur.videoHeight) {
        lfc.width = cur.videoWidth;
        lfc.height = cur.videoHeight;
      }
      const lctx = lfc.getContext("2d");
      if (lctx) {
        lctx.drawImage(cur, 0, 0);
        if (secondary && secondaryAlpha > 0.01 && secondary.readyState >= 2 && secondary.videoWidth > 0) {
          lctx.save();
          lctx.globalAlpha = secondaryAlpha;
          lctx.drawImage(secondary, 0, 0, lfc.width, lfc.height);
          lctx.restore();
        }
        media.hasLastFrame = true;
        media.lastFrameCapturedMs = nowMs;
      }
    }
    return {
      primary: cur,
      secondary: secondary && secondary.readyState >= 2 ? secondary : null,
      secondaryAlpha,
      srcW: cur.videoWidth,
      srcH: cur.videoHeight,
    };
  }

  // Fallback to standby deck if ready, or to retained lastFrameCanvas (ZERO black frames ever!)
  if (nxt && nxt.readyState >= 2 && !nxt.seeking && nxt.videoWidth > 0 && nxt.videoHeight > 0) {
    return { primary: nxt, secondary: null, secondaryAlpha: 0, srcW: nxt.videoWidth, srcH: nxt.videoHeight };
  }
  if (media.hasLastFrame && media.lastFrameCanvas?.width > 0 && media.lastFrameCanvas?.height > 0) {
    return {
      primary: media.lastFrameCanvas,
      secondary: null,
      secondaryAlpha: 0,
      srcW: media.lastFrameCanvas.width,
      srcH: media.lastFrameCanvas.height,
    };
  }
  return null;
}

function drawBattlemapRawToContext(c, width, height, { alpha = 1, applyBrightness = true } = {}) {
  const bm = snapshot?.battlemap;
  if (!bm?.src) return false;
  const media = ensureBattlemapMedia(bm);
  if (!media) return false;

  let primary = media.el;
  let secondary = null;
  let secondaryAlpha = 0;
  let srcW = 0;
  let srcH = 0;

  if (media.mediaType === "video") {
    const frame = resolveBattlemapVideoFrame(media, bm.playing !== false);
    if (!frame) return false;
    primary = frame.primary;
    secondary = frame.secondary;
    secondaryAlpha = frame.secondaryAlpha;
    srcW = frame.srcW;
    srcH = frame.srcH;
  } else {
    if (!primary) return false;
    srcW = primary.naturalWidth;
    srcH = primary.naturalHeight;
  }
  if (!(srcW > 0 && srcH > 0)) return false;

  const rotDeg = [0, 90, 180, 270].includes(Number(bm.rotationDeg)) ? Number(bm.rotationDeg) : 0;
  const swapped = rotDeg === 90 || rotDeg === 270;
  const targetW = swapped ? height : width;
  const targetH = swapped ? width : height;
  const fit = bm.fit === "cover" || bm.fit === "contain" ? bm.fit : "stretch";

  let drawW = targetW;
  let drawH = targetH;
  if (fit === "cover") {
    const scale = Math.max(targetW / srcW, targetH / srcH);
    drawW = srcW * scale;
    drawH = srcH * scale;
  } else if (fit === "contain") {
    const scale = Math.min(targetW / srcW, targetH / srcH);
    drawW = srcW * scale;
    drawH = srcH * scale;
  }

  const brightness = Number.isFinite(Number(bm.brightness)) ? Math.max(0.15, Math.min(1.35, Number(bm.brightness))) : 0.78;
  c.save();
  c.globalAlpha = alpha;
  if (applyBrightness && brightness > 1.01) {
    c.filter = `brightness(${brightness.toFixed(2)})`;
  }
  c.translate(width * 0.5, height * 0.5);
  if (rotDeg) c.rotate((rotDeg * Math.PI) / 180);
  c.drawImage(primary, -drawW * 0.5, -drawH * 0.5, drawW, drawH);
  if (secondary && secondaryAlpha > 0.01) {
    c.globalAlpha = alpha * secondaryAlpha;
    c.drawImage(secondary, -drawW * 0.5, -drawH * 0.5, drawW, drawH);
  }
  c.restore();

  if (applyBrightness && brightness < 0.99) {
    c.save();
    c.fillStyle = `rgba(0, 0, 0, ${((1 - brightness) * alpha).toFixed(3)})`;
    c.fillRect(0, 0, width, height);
    c.restore();
  }
  return true;
}

function drawBattlemapBackground(c, width, height, output) {
  const bm = snapshot?.battlemap;
  if (!bm?.src) {
    if (battlemapMedia.el || battlemapMedia.els) ensureBattlemapMedia(null);
    return false;
  }
  const media = ensureBattlemapMedia(bm);
  if (!media) return false;
  if (media.mediaType === "image") {
    if (!media.el || !(media.el.naturalWidth > 0 && media.el.naturalHeight > 0)) return false;
  } else if (!media.hasLastFrame && (!media.el || media.el.readyState < 2 || !(media.el.videoWidth > 0))) {
    return false;
  }

  const liveCamEl = !output && typeof document !== "undefined" ? document.getElementById("dashboard-live-camera-canvas") : null;
  const liveCamVisible = Boolean(liveCamEl && !liveCamEl.hidden && liveCamEl.style.display !== "none");

  const rawDashAlpha = Number(snapshot?.config?.surface?.dashboardBattlemapOpacity);
  const dashAlpha = Number.isFinite(rawDashAlpha) ? Math.max(0, Math.min(1, rawDashAlpha)) : 0;
  const effectiveAlpha = output ? 1 : (liveCamVisible ? dashAlpha : (dashAlpha > 0.005 ? dashAlpha : 0.96));

  // When Dashboard overlay is 0% and live camera is showing, keep the live camera feed completely clean
  // (the physical table already displays the projected battlemap!), while still reporting hasBattlemap=true.
  if (!output && effectiveAlpha <= 0.005) {
    return true;
  }

  return drawBattlemapRawToContext(c, width, height, { alpha: effectiveAlpha, applyBrightness: true });
}

function drawFogAnimationLayer(fc, width, height, effect, now, output) {
  const t = now * 0.001;
  fc.save();
  // Direct zero-double-copy WebGL2 Fog render straight into fogOffscreen at full cadence (~60fps).
  // Eliminates the redundant intermediate 2D canvas readback & copy that previously stalled Dashboard!
  const maxDim = output ? 720 : 512;
  if (effect !== "solid" && renderRealisticFogShader(fc, { effect, width, height, maxDim, timeSec: t })) {
    fc.restore();
    return;
  }
  if (effect === "mist") {
    fc.fillStyle = output ? "#030712" : "#020617";
    fc.fillRect(0, 0, width, height);
    const puffs = 14;
    for (let i = 0; i < puffs; i++) {
      const phase = i * 2.13;
      const speed = 0.018 + (i % 4) * 0.008;
      const px = (((i / puffs) + t * speed) % 1.35 - 0.175) * width;
      const py = (0.12 + ((i * 0.29) % 0.78) + Math.sin(t * 0.4 + phase) * 0.05) * height;
      const rad = Math.max(width, height) * (0.18 + (i % 3) * 0.07);
      const grad = fc.createRadialGradient(px, py, rad * 0.05, px, py, rad);
      const a = output ? 0.20 : 0.26;
      grad.addColorStop(0, `rgba(148, 163, 184, ${a})`);
      grad.addColorStop(0.55, `rgba(100, 116, 139, ${(a * 0.45).toFixed(3)})`);
      grad.addColorStop(1, "rgba(15, 23, 42, 0)");
      fc.fillStyle = grad;
      fc.beginPath();
      fc.arc(px, py, rad, 0, Math.PI * 2);
      fc.fill();
    }
  } else if (effect === "clouds") {
    fc.fillStyle = output ? "#02050c" : "#020617";
    fc.fillRect(0, 0, width, height);
    const clouds = 18;
    for (let i = 0; i < clouds; i++) {
      const speed = 0.012 + (i % 5) * 0.005;
      const dir = i % 2 === 0 ? 1 : -0.7;
      const u = (((i * 0.19) + t * speed * dir) % 1.4 + 1.4) % 1.4 - 0.2;
      const v = (0.1 + ((i * 0.37) % 0.82) + Math.cos(t * 0.32 + i) * 0.04);
      const px = u * width;
      const py = v * height;
      const rad = Math.max(width, height) * (0.15 + (i % 4) * 0.055);
      const grad = fc.createRadialGradient(px, py, 0, px, py, rad);
      const lum = i % 3 === 0 ? "71, 85, 105" : "51, 65, 85";
      grad.addColorStop(0, `rgba(${lum}, ${output ? 0.34 : 0.40})`);
      grad.addColorStop(0.6, `rgba(30, 41, 59, ${output ? 0.16 : 0.20})`);
      grad.addColorStop(1, "rgba(2, 6, 23, 0)");
      fc.fillStyle = grad;
      fc.beginPath();
      fc.arc(px, py, rad, 0, Math.PI * 2);
      fc.fill();
    }
  } else if (effect === "arcane") {
    fc.fillStyle = output ? "#050214" : "#09041e";
    fc.fillRect(0, 0, width, height);
    for (let i = 0; i < 10; i++) {
      const px = (0.5 + 0.42 * Math.sin(t * (0.18 + i * 0.03) + i * 1.7)) * width;
      const py = (0.5 + 0.42 * Math.cos(t * (0.15 + i * 0.025) + i * 2.3)) * height;
      const rad = Math.max(width, height) * (0.16 + (i % 3) * 0.06);
      const grad = fc.createRadialGradient(px, py, 0, px, py, rad);
      const rgb = i % 2 === 0 ? "139, 92, 246" : "56, 189, 248";
      grad.addColorStop(0, `rgba(${rgb}, ${output ? 0.18 : 0.24})`);
      grad.addColorStop(1, "rgba(15, 23, 42, 0)");
      fc.fillStyle = grad;
      fc.beginPath();
      fc.arc(px, py, rad, 0, Math.PI * 2);
      fc.fill();
    }
    // Gentle twinkling arcane dust motes
    for (let m = 0; m < 36; m++) {
      const mx = ((Math.sin(m * 12.9898) * 43758.5453) % 1 + 1) % 1;
      const my = (((Math.cos(m * 78.233) * 23421.631) % 1 + 1) % 1 - t * (0.015 + (m % 3) * 0.006) + 10) % 1;
      const pulse = 0.25 + 0.75 * (0.5 + 0.5 * Math.sin(t * 2.1 + m * 1.9));
      fc.fillStyle = m % 3 === 0 ? `rgba(196, 181, 253, ${(0.55 * pulse).toFixed(3)})` : `rgba(125, 211, 252, ${(0.45 * pulse).toFixed(3)})`;
      fc.beginPath();
      fc.arc(mx * width, my * height, 1.4 + (m % 3) * 0.8, 0, Math.PI * 2);
      fc.fill();
    }
  } else if (effect === "embers") {
    fc.fillStyle = output ? "#110403" : "#160604";
    fc.fillRect(0, 0, width, height);
    // Pulsing volcanic magma glow beds beneath swirling dark ash
    for (let i = 0; i < 12; i++) {
      const pulse = 0.72 + 0.28 * Math.sin(t * (1.2 + (i % 4) * 0.45) + i * 1.9);
      const px = (0.08 + ((i * 0.17 + Math.sin(t * 0.28 + i * 1.3) * 0.05 + 1) % 0.86)) * width;
      const py = (0.1 + ((i * 0.23 + Math.cos(t * 0.24 + i * 1.7) * 0.05 + 1) % 0.82)) * height;
      const rad = Math.max(width, height) * (0.14 + (i % 3) * 0.055);
      const grad = fc.createRadialGradient(px, py, 0, px, py, rad);
      const a0 = (output ? 0.36 : 0.46) * pulse;
      grad.addColorStop(0, `rgba(234, 88, 12, ${a0.toFixed(3)})`);
      grad.addColorStop(0.45, `rgba(185, 28, 28, ${(a0 * 0.55).toFixed(3)})`);
      grad.addColorStop(1, "rgba(17, 4, 3, 0)");
      fc.fillStyle = grad;
      fc.beginPath();
      fc.arc(px, py, rad, 0, Math.PI * 2);
      fc.fill();
    }
    // Warm billowing ash smoke plumes
    for (let s = 0; s < 10; s++) {
      const sx = ((((s * 0.13) + t * (0.015 + (s % 3) * 0.006)) % 1.3) - 0.15) * width;
      const sy = (0.15 + ((s * 0.31) % 0.72) + Math.sin(t * 0.5 + s) * 0.04) * height;
      const sr = Math.max(width, height) * (0.12 + (s % 3) * 0.04);
      const sg = fc.createRadialGradient(sx, sy, 0, sx, sy, sr);
      sg.addColorStop(0, "rgba(68, 34, 24, 0.26)");
      sg.addColorStop(1, "rgba(17, 4, 3, 0)");
      fc.fillStyle = sg;
      fc.beginPath();
      fc.arc(sx, sy, sr, 0, Math.PI * 2);
      fc.fill();
    }
    // 72 vivid rising glowing embers with soft orange halos & motion tails
    for (let e = 0; e < 72; e++) {
      const speed = 0.035 + (e % 5) * 0.014;
      const sway = Math.sin(t * (1.3 + (e % 3) * 0.4) + e * 2.1) * 0.025;
      const ex = ((((Math.sin(e * 17.31) * 9123.4) % 1 + 1) % 1) + sway + t * 0.012 + 2) % 1;
      const ey = ((((Math.cos(e * 41.7) * 5321.1) % 1 + 1) % 1) - t * speed + 20) % 1;
      const px = ex * width;
      const py = ey * height;
      const glow = 0.48 + 0.52 * (0.5 + 0.5 * Math.sin(t * 4.2 + e * 2.3));
      const r = 1.8 + (e % 4) * 1.1;
      // Outer orange halo
      fc.fillStyle = `rgba(249, 115, 22, ${(0.34 * glow).toFixed(3)})`;
      fc.beginPath();
      fc.arc(px, py, r * 2.8, 0, Math.PI * 2);
      fc.fill();
      // Rising spark trail
      fc.strokeStyle = `rgba(251, 146, 60, ${(0.55 * glow).toFixed(3)})`;
      fc.lineWidth = Math.max(1, r * 0.55);
      fc.beginPath();
      fc.moveTo(px, py);
      fc.lineTo(px - 3 - (e % 3) * 2, py + 7 + (e % 4) * 3);
      fc.stroke();
      // Bright incandescent core
      fc.fillStyle = e % 3 === 0
        ? `rgba(254, 240, 138, ${(0.95 * glow).toFixed(3)})`
        : `rgba(251, 146, 60, ${(0.92 * glow).toFixed(3)})`;
      fc.beginPath();
      fc.arc(px, py, r, 0, Math.PI * 2);
      fc.fill();
    }
  } else if (effect === "storm") {
    fc.fillStyle = output ? "#030712" : "#070c1b";
    fc.fillRect(0, 0, width, height);
    // Rolling dark thunderclouds
    for (let i = 0; i < 16; i++) {
      const speed = 0.024 + (i % 4) * 0.009;
      const px = ((((i * 0.17) + t * speed) % 1.4) - 0.2) * width;
      const py = (0.1 + ((i * 0.31) % 0.8) + Math.sin(t * 0.45 + i) * 0.04) * height;
      const rad = Math.max(width, height) * (0.15 + (i % 3) * 0.05);
      const grad = fc.createRadialGradient(px, py, 0, px, py, rad);
      grad.addColorStop(0, "rgba(51, 65, 95, 0.44)");
      grad.addColorStop(0.55, "rgba(30, 41, 68, 0.22)");
      grad.addColorStop(1, "rgba(3, 7, 18, 0)");
      fc.fillStyle = grad;
      fc.beginPath();
      fc.arc(px, py, rad, 0, Math.PI * 2);
      fc.fill();
    }
    // Periodic dramatic lightning flashes + forked arcs
    const flashCycle = (t * 0.65) % 1;
    const flashIdx = Math.floor(t * 0.65);
    const flashIntensity = flashCycle < 0.09
      ? Math.sin((flashCycle / 0.09) * Math.PI)
      : (flashCycle > 0.12 && flashCycle < 0.18 ? 0.65 * Math.sin(((flashCycle - 0.12) / 0.06) * Math.PI) : 0);
    if (flashIntensity > 0.04) {
      const fx = (0.18 + (((Math.sin(flashIdx * 19.7) * 4321) % 1 + 1) % 1) * 0.64) * width;
      const fy = (0.15 + (((Math.cos(flashIdx * 31.3) * 2341) % 1 + 1) % 1) * 0.55) * height;
      const fRad = Math.max(width, height) * 0.32;
      const fGrad = fc.createRadialGradient(fx, fy, 0, fx, fy, fRad);
      fGrad.addColorStop(0, `rgba(191, 219, 254, ${(0.55 * flashIntensity).toFixed(3)})`);
      fGrad.addColorStop(0.4, `rgba(96, 165, 250, ${(0.24 * flashIntensity).toFixed(3)})`);
      fGrad.addColorStop(1, "rgba(3, 7, 18, 0)");
      fc.fillStyle = fGrad;
      fc.beginPath();
      fc.arc(fx, fy, fRad, 0, Math.PI * 2);
      fc.fill();
      // Jagged lightning bolt
      fc.strokeStyle = `rgba(240, 249, 255, ${(0.95 * flashIntensity).toFixed(3)})`;
      fc.lineWidth = 2.4;
      fc.beginPath();
      let bx = fx;
      let by = fy - fRad * 0.35;
      fc.moveTo(bx, by);
      for (let seg = 1; seg <= 7; seg++) {
        bx += Math.sin(flashIdx * 7.3 + seg * 5.1) * 26;
        by += (fRad * 0.72) / 7;
        fc.lineTo(bx, by);
      }
      fc.stroke();
    }
    // Slanted driving rain streaks
    fc.strokeStyle = "rgba(148, 197, 255, 0.32)";
    fc.lineWidth = 1.25;
    fc.beginPath();
    for (let r = 0; r < 68; r++) {
      const rx = ((((Math.sin(r * 13.7) * 7654) % 1 + 1) % 1) + t * 0.14) % 1 * width;
      const ry = ((((Math.cos(r * 29.1) * 3456) % 1 + 1) % 1) + t * 0.52) % 1 * height;
      fc.moveTo(rx, ry);
      fc.lineTo(rx - 9, ry + 20);
    }
    fc.stroke();
  } else if (effect === "blizzard") {
    fc.fillStyle = output ? "#04111f" : "#081b2e";
    fc.fillRect(0, 0, width, height);
    // Sweeping icy frost clouds
    for (let i = 0; i < 14; i++) {
      const speed = 0.055 + (i % 4) * 0.016;
      const px = ((((i * 0.18) + t * speed) % 1.45) - 0.22) * width;
      const py = (0.08 + ((i * 0.29) % 0.84) + Math.sin(t * 0.8 + i) * 0.04) * height;
      const rad = Math.max(width, height) * (0.16 + (i % 3) * 0.05);
      const grad = fc.createRadialGradient(px, py, 0, px, py, rad);
      grad.addColorStop(0, "rgba(224, 242, 254, 0.30)");
      grad.addColorStop(0.55, "rgba(125, 211, 252, 0.16)");
      grad.addColorStop(1, "rgba(4, 17, 31, 0)");
      fc.fillStyle = grad;
      fc.beginPath();
      fc.arc(px, py, rad, 0, Math.PI * 2);
      fc.fill();
    }
    // Swirling snow squall particles
    for (let f = 0; f < 90; f++) {
      const layer = 0.5 + (f % 3) * 0.45;
      const fx = ((((Math.sin(f * 21.3) * 6543) % 1 + 1) % 1) + t * 0.16 * layer) % 1 * width;
      const fy = ((((Math.cos(f * 37.9) * 4321) % 1 + 1) % 1) + t * 0.085 * layer + Math.sin(t * 2.2 + f) * 0.015 + 4) % 1 * height;
      const r = 1.3 + (f % 4) * 0.9;
      fc.fillStyle = `rgba(240, 249, 255, ${(0.45 + (f % 3) * 0.18).toFixed(2)})`;
      fc.beginPath();
      fc.arc(fx, fy, r, 0, Math.PI * 2);
      fc.fill();
    }
  } else if (effect === "toxic") {
    fc.fillStyle = output ? "#031007" : "#06180c";
    fc.fillRect(0, 0, width, height);
    // Churning emerald & acid-green miasma plumes
    for (let i = 0; i < 15; i++) {
      const speed = 0.016 + (i % 4) * 0.007;
      const px = ((((i * 0.19) + t * speed * (i % 2 ? 1 : -0.8)) % 1.4 + 1.4) % 1.4 - 0.2) * width;
      const py = (0.1 + ((i * 0.33) % 0.8) + Math.cos(t * 0.55 + i) * 0.05) * height;
      const rad = Math.max(width, height) * (0.14 + (i % 4) * 0.045);
      const grad = fc.createRadialGradient(px, py, 0, px, py, rad);
      const rgb = i % 3 === 0 ? "163, 230, 53" : "34, 197, 94";
      grad.addColorStop(0, `rgba(${rgb}, ${output ? 0.30 : 0.38})`);
      grad.addColorStop(0.55, "rgba(21, 128, 61, 0.16)");
      grad.addColorStop(1, "rgba(3, 16, 7, 0)");
      fc.fillStyle = grad;
      fc.beginPath();
      fc.arc(px, py, rad, 0, Math.PI * 2);
      fc.fill();
    }
    // Rising toxic spore & acid bubbles
    for (let b = 0; b < 42; b++) {
      const bx = ((((Math.sin(b * 15.7) * 8123) % 1 + 1) % 1) + Math.sin(t * 1.1 + b) * 0.015 + 1) % 1 * width;
      const by = ((((Math.cos(b * 47.3) * 3912) % 1 + 1) % 1) - t * (0.02 + (b % 4) * 0.008) + 10) % 1 * height;
      const pulse = 0.4 + 0.6 * (0.5 + 0.5 * Math.sin(t * 2.8 + b * 1.7));
      const r = 2 + (b % 4) * 1.3;
      fc.strokeStyle = `rgba(190, 242, 100, ${(0.72 * pulse).toFixed(3)})`;
      fc.fillStyle = `rgba(74, 222, 128, ${(0.28 * pulse).toFixed(3)})`;
      fc.lineWidth = 1.4;
      fc.beginPath();
      fc.arc(bx, by, r, 0, Math.PI * 2);
      fc.fill();
      fc.stroke();
    }
  } else if (effect === "void") {
    fc.fillStyle = output ? "#03010a" : "#070316";
    fc.fillRect(0, 0, width, height);
    // Swirling cosmic abyss rifts
    for (let i = 0; i < 10; i++) {
      const ang = t * (0.14 + (i % 3) * 0.05) + i * 1.1;
      const px = (0.5 + Math.cos(ang) * (0.18 + (i % 4) * 0.09)) * width;
      const py = (0.5 + Math.sin(ang * 0.85) * (0.16 + (i % 3) * 0.1)) * height;
      const rad = Math.max(width, height) * (0.14 + (i % 3) * 0.05);
      const grad = fc.createRadialGradient(px, py, 0, px, py, rad);
      const rgb = i % 2 === 0 ? "126, 34, 206" : "217, 70, 239";
      grad.addColorStop(0, `rgba(${rgb}, ${output ? 0.28 : 0.36})`);
      grad.addColorStop(0.55, "rgba(49, 46, 129, 0.18)");
      grad.addColorStop(1, "rgba(3, 1, 10, 0)");
      fc.fillStyle = grad;
      fc.beginPath();
      fc.arc(px, py, rad, 0, Math.PI * 2);
      fc.fill();
    }
    // Twinkling astral void stars & inward-drifting rifts
    for (let s = 0; s < 58; s++) {
      const sx = (((Math.sin(s * 19.31) * 5371) % 1 + 1) % 1) * width;
      const sy = (((Math.cos(s * 61.17) * 8191) % 1 + 1) % 1) * height;
      const twinkle = 0.2 + 0.8 * Math.pow(0.5 + 0.5 * Math.sin(t * (2.2 + (s % 4) * 0.7) + s * 2.7), 2);
      fc.fillStyle = s % 4 === 0
        ? `rgba(240, 171, 252, ${(0.9 * twinkle).toFixed(3)})`
        : `rgba(226, 232, 240, ${(0.75 * twinkle).toFixed(3)})`;
      fc.beginPath();
      fc.arc(sx, sy, 1.1 + (s % 3) * 0.85, 0, Math.PI * 2);
      fc.fill();
    }
  } else {
    fc.fillStyle = output ? "#000000" : "#020617";
    fc.fillRect(0, 0, width, height);
  }
  fc.restore();
}

function buildFogMaskCacheKey(ops, width, height, softEdge, blurPx, maskScale) {
  let key = `${width}x${height}|${softEdge ? 1 : 0}|${blurPx}|${maskScale}|${ops.length}`;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (!op) continue;
    if (op.shape === "circle" && Array.isArray(op.center)) {
      key += `|c:${op.mode === "hide" ? "h" : "r"}:${op.center[0].toFixed(4)},${op.center[1].toFixed(4)},${Number(op.rx || 0.05).toFixed(4)},${Number(op.ry || 0.05).toFixed(4)}`;
    } else if (Array.isArray(op.rect) && op.rect.length === 4) {
      key += `|b:${op.mode === "hide" ? "h" : "r"}:${op.rect[0].toFixed(4)},${op.rect[1].toFixed(4)},${op.rect[2].toFixed(4)},${op.rect[3].toFixed(4)}`;
    }
  }
  return key;
}

function drawFogOfWar(c, width, height, output, now = performance.now()) {
  const fog = snapshot?.fogOfWar;
  if (!fog?.enabled && !previewFogOp) return;
  if (typeof document === "undefined") return;
  // On Dashboard preview, composite Fog at capped <=640px offscreen resolution (matches WebGL2
  // Fog shader resolution -> ~2.25x faster fill-rate than 960px and silky 60fps alongside Live Camera!).
  const fogScale = output ? 1 : Math.min(1, 640 / Math.max(width, height));
  const fw = Math.max(32, Math.round(width * fogScale));
  const fh = Math.max(32, Math.round(height * fogScale));
  if (!fogOffscreen) fogOffscreen = document.createElement("canvas");
  if (fogOffscreen.width !== fw || fogOffscreen.height !== fh) {
    fogOffscreen.width = fw;
    fogOffscreen.height = fh;
  }
  const softEdge = fog?.softEdge !== false;
  const blurPx = softEdge ? Math.max(8, Math.round(Math.min(fw, fh) * 0.022)) : 0;
  // Soft Gaussian blur is low-frequency: computing on a half-res offscreen canvas
  // (or 0.35x during live drag) is 4x-8x faster on mobile GPUs/CPUs and visually identical.
  const maskScale = blurPx > 0 ? (previewFogOp ? 0.35 : 0.5) : 1;
  const scaledW = Math.max(32, Math.round(fw * maskScale));
  const scaledH = Math.max(32, Math.round(fh * maskScale));
  const scaledBlur = blurPx > 0 ? Math.max(2, Math.round(blurPx * maskScale)) : 0;
  const pad = scaledBlur > 0 ? scaledBlur * 2 : 0;
  const maskW = scaledW + pad * 2;
  const maskH = scaledH + pad * 2;

  const ops = [...(fog?.operations ?? []), ...(previewFogOp ? [previewFogOp] : [])];
  const maskKey = buildFogMaskCacheKey(ops, scaledW, scaledH, softEdge, scaledBlur, maskScale);

  const fc = fogOffscreen.getContext("2d");
  if (!fc) return;

  // 1. Build & cache the (optionally feathered) unrevealed alpha mask ONLY when fog ops or size change!
  if (maskKey !== cachedFogMaskKey || !cachedFogMaskSource) {
    if (!fogMaskOffscreen) fogMaskOffscreen = document.createElement("canvas");
    if (fogMaskOffscreen.width !== maskW || fogMaskOffscreen.height !== maskH) {
      fogMaskOffscreen.width = maskW;
      fogMaskOffscreen.height = maskH;
    }
    const mc = fogMaskOffscreen.getContext("2d");
    if (!mc) return;

    mc.save();
    mc.clearRect(0, 0, maskW, maskH);
    mc.fillStyle = "#ffffff";
    mc.fillRect(0, 0, maskW, maskH);

    for (const op of ops) {
      if (!op) continue;
      mc.save();
      mc.globalCompositeOperation = op.mode === "hide" ? "source-over" : "destination-out";
      mc.fillStyle = "#ffffff";
      mc.beginPath();
      if (op.shape === "circle" && Array.isArray(op.center)) {
        const cx = op.center[0] * scaledW + pad;
        const cy = op.center[1] * scaledH + pad;
        const rx = Math.max(2, (Number(op.rx) || 0.05) * scaledW);
        const ry = Math.max(2, (Number(op.ry) || 0.05) * scaledH);
        mc.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      } else if (Array.isArray(op.rect) && op.rect.length === 4) {
        const x0 = op.rect[0] * scaledW + pad;
        const y0 = op.rect[1] * scaledH + pad;
        const rw = Math.max(2, (op.rect[2] - op.rect[0]) * scaledW);
        const rh = Math.max(2, (op.rect[3] - op.rect[1]) * scaledH);
        mc.rect(x0, y0, rw, rh);
      }
      mc.fill();
      mc.restore();
    }
    mc.restore();

    let nextMaskSource = fogMaskOffscreen;
    if (scaledBlur > 0) {
      if (!fogBlurOffscreen) fogBlurOffscreen = document.createElement("canvas");
      if (fogBlurOffscreen.width !== scaledW || fogBlurOffscreen.height !== scaledH) {
        fogBlurOffscreen.width = scaledW;
        fogBlurOffscreen.height = scaledH;
      }
      const bc = fogBlurOffscreen.getContext("2d");
      if (bc) {
        bc.save();
        bc.clearRect(0, 0, scaledW, scaledH);
        bc.filter = `blur(${scaledBlur}px)`;
        bc.drawImage(fogMaskOffscreen, -pad, -pad);
        bc.filter = "none";
        bc.restore();
        nextMaskSource = fogBlurOffscreen;
      }
    }
    cachedFogMaskKey = maskKey;
    cachedFogMaskSource = nextMaskSource;
  }

  // 2. Render full Fog artwork (or DM Peek digital Battlemap + subtle fog tint + FX) with normal source-over
  fc.save();
  fc.clearRect(0, 0, fw, fh);
  fc.globalCompositeOperation = "source-over";
  const effect = fog?.effect || "solid";
  const liveCamEl = !output && typeof document !== "undefined" ? document.getElementById("dashboard-live-camera-canvas") : null;
  const liveCamVisible = Boolean(liveCamEl && !liveCamEl.hidden && liveCamEl.style.display !== "none");
  const dmPeek = !output && fog?.dmPeekBattlemap !== false && snapshot?.battlemap?.src && liveCamVisible;

  if (dmPeek) {
    // DM Peek Mode: show the hidden digital Battlemap ONLY inside the unrevealed Fog region on Dashboard,
    // while revealed areas stay 100% pure live camera! Cache static rotated battlemaps so 8MP-40MP PNGs
    // are NOT re-scaled & rotated on every single animation frame!
    const bm = snapshot?.battlemap;
    const isStaticBm = bm?.src && bm?.mediaType !== "video" && battlemapMedia?.el?.naturalWidth > 0;
    if (isStaticBm) {
      const dmKey = `${bm.src}|${bm.rotationDeg ?? 0}|${bm.fit ?? "stretch"}|${fw}x${fh}`;
      if (!dmPeekCacheOffscreen) dmPeekCacheOffscreen = document.createElement("canvas");
      if (dmKey !== cachedDmPeekKey || dmPeekCacheOffscreen.width !== fw || dmPeekCacheOffscreen.height !== fh) {
        dmPeekCacheOffscreen.width = fw;
        dmPeekCacheOffscreen.height = fh;
        const dc = dmPeekCacheOffscreen.getContext("2d");
        if (dc) {
          dc.fillStyle = "#020617";
          dc.fillRect(0, 0, fw, fh);
          drawBattlemapRawToContext(dc, fw, fh, { alpha: 1.0, applyBrightness: false });
          dc.fillStyle = "rgba(6, 12, 30, 0.36)";
          dc.fillRect(0, 0, fw, fh);
          cachedDmPeekKey = dmKey;
        }
      }
      fc.drawImage(dmPeekCacheOffscreen, 0, 0, fw, fh);
    } else {
      fc.fillStyle = "#020617";
      fc.fillRect(0, 0, fw, fh);
      drawBattlemapRawToContext(fc, fw, fh, { alpha: 1.0, applyBrightness: false });
      fc.fillStyle = "rgba(6, 12, 30, 0.36)";
      fc.fillRect(0, 0, fw, fh);
    }
    if (effect !== "solid") {
      fc.save();
      fc.globalAlpha = 0.62;
      drawFogAnimationLayer(fc, fw, fh, effect, now, false);
      fc.restore();
    }
  } else {
    drawFogAnimationLayer(fc, fw, fh, effect, now, output);
  }

  // 3. Apply the cached (optionally feathered) unrevealed alpha mask ONCE with `destination-in`
  fc.globalCompositeOperation = "destination-in";
  fc.drawImage(cachedFogMaskSource, 0, 0, fw, fh);
  fc.restore();

  c.save();
  const dashFogAlpha = dmPeek
    ? 0.96
    : (fog?.dmPeekBattlemap === false
      ? 0.92
      : Math.max(0.25, Math.min(0.88, Number(fog?.dashboardOpacity) || 0.56)));
  c.globalAlpha = output ? 1.0 : dashFogAlpha;
  c.drawImage(fogOffscreen, 0, 0, fw, fh, 0, 0, width, height);
  c.restore();

  // Dashboard drag guide for live Reveal / Hide Fog of War stroke
  if (!output && previewFogOp) {
    c.save();
    c.strokeStyle = previewFogOp.mode === "hide" ? "#f43f5e" : "#22d3ee";
    c.lineWidth = 2.5;
    c.setLineDash([7, 5]);
    c.beginPath();
    if (previewFogOp.shape === "circle" && Array.isArray(previewFogOp.center)) {
      c.ellipse(
        previewFogOp.center[0] * width,
        previewFogOp.center[1] * height,
        Math.max(4, (Number(previewFogOp.rx) || 0.05) * width),
        Math.max(4, (Number(previewFogOp.ry) || 0.05) * height),
        0, 0, Math.PI * 2,
      );
    } else if (Array.isArray(previewFogOp.rect) && previewFogOp.rect.length === 4) {
      c.rect(
        previewFogOp.rect[0] * width,
        previewFogOp.rect[1] * height,
        Math.max(2, (previewFogOp.rect[2] - previewFogOp.rect[0]) * width),
        Math.max(2, (previewFogOp.rect[3] - previewFogOp.rect[1]) * height),
      );
    }
    c.stroke();
    c.restore();
  }
}

function drawDeploymentOverlay(c, width, height, output, pendingLabels) {
  const preset = snapshot?.deploymentPreset;
  if (!preset || preset === "none") return;
  const physicalSize = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };
  const style = contrastStyle();

  c.save();
  const drawZoneBand = (x, y, w, h, fill, stroke, label, labelPt) => {
    c.fillStyle = fill;
    c.fillRect(x, y, w, h);
    c.strokeStyle = stroke;
    c.lineWidth = 2.4 * style.strokeWidthScale;
    c.setLineDash([12, 8]);
    c.strokeRect(x, y, w, h);
    c.setLineDash([]);
    if (label && labelPt) {
      pendingLabels.push({ text: label, point: labelPt, borderColor: stroke });
    }
  };
  const drawDivider = (x1, y1, x2, y2, stroke = "rgba(226, 232, 240, 0.75)") => {
    c.strokeStyle = stroke;
    c.lineWidth = 2.4 * style.strokeWidthScale;
    c.setLineDash([12, 8]);
    c.beginPath();
    c.moveTo(x1, y1);
    c.lineTo(x2, y2);
    c.stroke();
    c.setLineDash([]);
  };

  if (preset === "halves-h") {
    drawDivider(0, height * 0.5, width, height * 0.5, "#38bdf8");
    c.fillStyle = "rgba(56, 189, 248, 0.06)";
    c.fillRect(0, 0, width, height * 0.5);
    c.fillStyle = "rgba(244, 63, 94, 0.06)";
    c.fillRect(0, height * 0.5, width, height * 0.5);
  } else if (preset === "halves-v") {
    drawDivider(width * 0.5, 0, width * 0.5, height, "#38bdf8");
    c.fillStyle = "rgba(56, 189, 248, 0.06)";
    c.fillRect(0, 0, width * 0.5, height);
    c.fillStyle = "rgba(244, 63, 94, 0.06)";
    c.fillRect(width * 0.5, 0, width * 0.5, height);
  } else if (preset === "quarters") {
    drawDivider(0, height * 0.5, width, height * 0.5, "#38bdf8");
    drawDivider(width * 0.5, 0, width * 0.5, height, "#38bdf8");
    // Center crosshair ring
    c.strokeStyle = "#38bdf8";
    c.lineWidth = 2;
    c.beginPath();
    c.arc(width * 0.5, height * 0.5, Math.max(10, Math.min(width, height) * 0.025), 0, Math.PI * 2);
    c.stroke();
  } else if (preset === "zones-12" || preset === "zones-9") {
    const depthIn = preset === "zones-12" ? 12 : 9;
    const bandFracY = Math.min(0.42, unitToBoard(depthIn, "y", physicalSize, "in"));
    const bandH = bandFracY * height;
    drawZoneBand(0, 0, width, bandH, "rgba(56, 189, 248, 0.09)", "#38bdf8", `${depthIn}" Zone A`, [0.5, bandFracY * 0.5]);
    drawZoneBand(0, height - bandH, width, bandH, "rgba(244, 63, 94, 0.09)", "#f43f5e", `${depthIn}" Zone B`, [0.5, 1 - bandFracY * 0.5]);
    drawDivider(0, height * 0.5, width, height * 0.5, "rgba(148, 163, 184, 0.42)");
  }
  c.restore();
}

function drawDetectedBasesAndBlackout(c, width, height, output, hasBattlemap) {
  const bases = snapshot?.detectedBases;
  if (!Array.isArray(bases) || !bases.length) return;
  const physicalSize = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };
  const opts = snapshot?.baseDetectionOptions ?? {};
  const bm = snapshot?.battlemap ?? null;
  const wantBlackout = Boolean(hasBattlemap && bm?.blackoutBases !== false && opts.blackoutBases !== false);
  const padIn = toUnit(Number(bm?.blackoutPaddingMm ?? opts.blackoutPaddingMm ?? 0.8), "mm", "in");
  const padPxX = unitToBoard(padIn, "x", physicalSize, "in") * width;
  const padPxY = unitToBoard(padIn, "y", physicalSize, "in") * height;
  const padPx = Math.max(0, (padPxX + padPxY) * 0.5);
  const showRings = !output || opts.showBaseRingsOnProjector === true;

  for (const base of bases) {
    const cx = base.x * width;
    const cy = base.y * height;
    const hasPoly = Array.isArray(base.polyNorm) && base.polyNorm.length >= 4;
    const holes = Array.isArray(base.holesNorm) && base.holesNorm.length ? base.holesNorm : null;
    const rx = Math.max(6, unitToBoard(base.radiusIn, "x", physicalSize, "in") * width);
    const ry = Math.max(6, unitToBoard(base.radiusIn, "y", physicalSize, "in") * height);

    // 1. Battlemap Object Blackout: exact limb-accurate silhouette (with inner holes via evenodd!)
    // painted pure #000000 on projector so ZERO light hits figures, arms, weapons, or 3D terrain!
    if (wantBlackout) {
      c.save();
      if (hasPoly) {
        drawPolygonWithHolesPath(c, base.polyNorm, holes, width, height);
        if (output) {
          c.fillStyle = "#000000";
          c.fill("evenodd");
          if (padPx > 0.4) {
            drawPolygonPath(c, base.polyNorm, width, height);
            c.strokeStyle = "#000000";
            c.lineWidth = padPx * 2;
            c.lineJoin = "round";
            c.lineCap = "round";
            c.stroke();
          }
        } else {
          // On Dashboard, show a clean subtle mask contour without hiding the real figure in live camera!
          c.fillStyle = "rgba(2, 6, 23, 0.28)";
          c.fill("evenodd");
          c.strokeStyle = "rgba(56, 189, 248, 0.85)";
          c.lineWidth = 1.75;
          c.setLineDash([5, 3]);
          c.stroke();
        }
      } else {
        const brx = Math.max(8, unitToBoard(base.radiusIn + padIn, "x", physicalSize, "in") * width);
        const bry = Math.max(8, unitToBoard(base.radiusIn + padIn, "y", physicalSize, "in") * height);
        c.fillStyle = output ? "#000000" : "rgba(2, 6, 23, 0.30)";
        c.beginPath();
        c.ellipse(cx, cy, brx, bry, 0, 0, Math.PI * 2);
        c.fill();
        if (!output) {
          c.strokeStyle = "rgba(56, 189, 248, 0.75)";
          c.lineWidth = 1.6;
          c.setLineDash([4, 3]);
          c.stroke();
        }
      }
      c.restore();
    }

    // 2. Anonymous, clean contour / snap indicator (NO numbers, NO "Unit 1" labels!)
    if (showRings) {
      const isSnapTarget = !output && snapTargetFigureId === base.id;
      c.save();
      c.strokeStyle = isSnapTarget ? "#22d3ee" : (output ? "rgba(226, 232, 240, 0.65)" : "rgba(50, 211, 163, 0.88)");
      c.lineWidth = isSnapTarget ? 3.2 : 1.8;
      if (isSnapTarget) {
        c.shadowColor = "#22d3ee";
        c.shadowBlur = 12;
      }
      if (hasPoly) {
        drawPolygonWithHolesPath(c, base.polyNorm, holes, width, height);
        c.stroke();
      } else {
        c.beginPath();
        c.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
        c.stroke();
      }
      if (!output) {
        c.fillStyle = isSnapTarget ? "#ffffff" : "rgba(50, 211, 163, 0.9)";
        c.beginPath();
        c.arc(cx, cy, isSnapTarget ? 4 : 2.5, 0, Math.PI * 2);
        c.fill();
      }
      c.restore();
    }
  }
}

function drawPings(c, width, height, now) {
  const pings = snapshot?.pings;
  if (!Array.isArray(pings) || !pings.length) return;
  const tWall = Date.now();
  for (const ping of pings) {
    const dur = Math.max(500, (ping.expiresAt || tWall) - (ping.createdAt || tWall));
    const age = tWall - (ping.createdAt || tWall);
    if (age < 0 || age > dur) continue;
    const progress = age / dur;
    const fade = Math.max(0, 1 - Math.pow(progress, 1.5));
    const cx = ping.position[0] * width;
    const cy = ping.position[1] * height;
    const maxR = Math.max(36, Math.min(width, height) * 0.085);
    const pulsePhase = ((now % 900) / 900);
    const rOuter = 10 + pulsePhase * maxR;
    const rInner = 10 + ((pulsePhase + 0.5) % 1) * maxR;

    c.save();
    c.strokeStyle = ping.color || "#38bdf8";
    c.lineWidth = 3.5;
    c.globalAlpha = fade * (1 - pulsePhase * 0.7);
    c.beginPath();
    c.arc(cx, cy, rOuter, 0, Math.PI * 2);
    c.stroke();

    c.lineWidth = 2.2;
    c.globalAlpha = fade * (1 - ((pulsePhase + 0.5) % 1) * 0.7);
    c.beginPath();
    c.arc(cx, cy, rInner, 0, Math.PI * 2);
    c.stroke();

    c.fillStyle = "#ffffff";
    c.globalAlpha = fade * 0.95;
    c.beginPath();
    c.arc(cx, cy, 5, 0, Math.PI * 2);
    c.fill();
    c.restore();
  }
}

function contrastStyle() {
  const key = snapshot?.config?.surface?.matContrast ?? "dark";
  return MAT_CONTRAST_STYLES[key] ?? MAT_CONTRAST_STYLES.dark;
}

function getOcclusionMasks() {
  if (!snapshot?.occlusion) return null;
  const occ = snapshot.occlusion;
  return {
    projectorVolumes: (occ.projectorOcclusionPolygons ?? []).map(poly => {
      const xs = poly.map(p => p[0]), ys = poly.map(p => p[1]);
      return {
        allPolygons: [poly],
        bounds: { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) },
      };
    }),
    losBlockers: occ.losBlockers ?? [],
    scannedMask: occ.scannedMask ?? null,
    projectorOcclusionPolygons: occ.projectorOcclusionPolygons ?? [],
    cameraBlindSpotPolygons: occ.cameraBlindSpotPolygons ?? [],
  };
}

function drawPolygonPath(c, polygon, width, height) {
  if (!Array.isArray(polygon) || polygon.length < 3) return;
  c.beginPath();
  c.moveTo(polygon[0][0] * width, polygon[0][1] * height);
  for (let i = 1; i < polygon.length; i++) {
    c.lineTo(polygon[i][0] * width, polygon[i][1] * height);
  }
  c.closePath();
}

function drawPolygonWithHolesPath(c, outerPoly, holesPolys, width, height) {
  if (!Array.isArray(outerPoly) || outerPoly.length < 3) return;
  c.beginPath();
  c.moveTo(outerPoly[0][0] * width, outerPoly[0][1] * height);
  for (let i = 1; i < outerPoly.length; i++) {
    c.lineTo(outerPoly[i][0] * width, outerPoly[i][1] * height);
  }
  c.closePath();
  if (Array.isArray(holesPolys)) {
    for (const hole of holesPolys) {
      if (!Array.isArray(hole) || hole.length < 3) continue;
      c.moveTo(hole[0][0] * width, hole[0][1] * height);
      for (let i = 1; i < hole.length; i++) {
        c.lineTo(hole[i][0] * width, hole[i][1] * height);
      }
      c.closePath();
    }
  }
}

function drawPillLabel(c, text, normPoint, width, height, {
  color = "#e2e8f0",
  borderColor = "#38bdf8",
  masks = null,
  smartClamp = true,
  fontSize = 13,
  placedBoxes = null,
} = {}) {
  if (!text) return;
  const pt = smartClamp && masks ? findNearestLitPosition(normPoint, masks).point : normPoint;
  const x = pt[0] * width;
  const y = pt[1] * height;
  const style = contrastStyle();
  c.save();
  c.font = `700 ${fontSize}px system-ui, -apple-system, sans-serif`;
  const padX = 8;
  const padY = 4;
  const metrics = c.measureText(text);
  const w = metrics.width + padX * 2;
  const h = fontSize + padY * 2;
  const rx = Math.max(4, Math.min(width - w - 4, x - w / 2));
  let ry = Math.max(4, Math.min(height - h - 4, y - h / 2));
  if (Array.isArray(placedBoxes)) {
    const overlaps = (testY) => placedBoxes.some(b =>
      rx < b.x + b.w + 4 && rx + w + 4 > b.x && testY < b.y + b.h + 4 && testY + h + 4 > b.y,
    );
    if (overlaps(ry)) {
      for (const offset of [-h - 6, h + 6, -(h + 6) * 2, (h + 6) * 2]) {
        const cand = Math.max(4, Math.min(height - h - 4, ry + offset));
        if (!overlaps(cand)) {
          ry = cand;
          break;
        }
      }
    }
    placedBoxes.push({ x: rx, y: ry, w, h });
  }
  c.fillStyle = `rgba(3, 7, 18, ${style.labelBgAlpha})`;
  c.strokeStyle = borderColor;
  c.lineWidth = 1.5;
  c.beginPath();
  if (typeof c.roundRect === "function") c.roundRect(rx, ry, w, h, 5);
  else c.rect(rx, ry, w, h);
  c.fill();
  c.stroke();
  c.fillStyle = color;
  c.textAlign = "center";
  c.textBaseline = "middle";
  c.fillText(text, rx + w / 2, ry + h / 2 + 0.5);
  c.restore();
}

function drawGridOverlay(c, width, height, output) {
  const cfg = snapshot?.config;
  const grid = cfg?.surface?.gridOverlay;
  const physicalSize = cfg?.physicalSize;
  if (!grid?.enabled || !physicalSize) return;
  if (output && !grid.showOnProjector) return;
  if (!output && !grid.showOnDashboard) return;

  const stepX = unitToBoard(grid.spacing, "x", physicalSize, grid.unit) * width;
  const stepY = unitToBoard(grid.spacing, "y", physicalSize, grid.unit) * height;
  if (!(stepX >= 6 && stepY >= 6)) return;
  const offX = (Number(grid.offsetX) || 0) * stepX;
  const offY = (Number(grid.offsetY) || 0) * stepY;

  c.save();
  c.strokeStyle = grid.color || "#94a3b8";
  c.globalAlpha = grid.opacity ?? 0.28;
  c.lineWidth = 1.25;

  if (grid.kind === "hex") {
    const rX = stepX / Math.sqrt(3);
    const rY = stepY / Math.sqrt(3);
    const dx = rX * 1.5;
    const dy = rY * Math.sqrt(3);
    for (let col = -2; col * dx < width + rX * 2; col++) {
      for (let row = -2; row * dy < height + rY * 2; row++) {
        const cx = col * dx + offX;
        const cy = row * dy + (col % 2 === 0 ? 0 : dy / 2) + offY;
        c.beginPath();
        for (let i = 0; i < 6; i++) {
          const a = (Math.PI / 3) * i;
          const px = cx + Math.cos(a) * rX;
          const py = cy + Math.sin(a) * rY;
          if (i === 0) c.moveTo(px, py);
          else c.lineTo(px, py);
        }
        c.closePath();
        c.stroke();
      }
    }
  } else {
    // square or ruler ticks
    const startX = ((offX % stepX) + stepX) % stepX;
    const startY = ((offY % stepY) + stepY) % stepY;
    c.beginPath();
    for (let x = startX; x < width; x += stepX) {
      if (grid.kind === "ruler") {
        c.moveTo(x, 0); c.lineTo(x, 14);
        c.moveTo(x, height - 14); c.lineTo(x, height);
      } else {
        c.moveTo(x, 0); c.lineTo(x, height);
      }
    }
    for (let y = startY; y < height; y += stepY) {
      if (grid.kind === "ruler") {
        c.moveTo(0, y); c.lineTo(14, y);
        c.moveTo(width - 14, y); c.lineTo(width, y);
      } else {
        c.moveTo(0, y); c.lineTo(width, y);
      }
    }
    c.stroke();
  }
  c.restore();
}

function drawScaleCalibrationReference(c, width, height) {
  if (!scaleCalibrationBox) return;
  const physicalSize = snapshot?.config?.physicalSize;
  if (!physicalSize) return;
  const refSize = physicalSize.unit === "in" ? 12 : physicalSize.unit === "cm" ? 30 : 300;
  const rw = unitToBoard(refSize, "x", physicalSize, physicalSize.unit) * width;
  const rh = unitToBoard(refSize, "y", physicalSize, physicalSize.unit) * height;
  const x = (width - rw) / 2;
  const y = (height - rh) / 2;
  c.save();
  c.strokeStyle = "#22d3ee";
  c.lineWidth = 3;
  c.setLineDash([10, 6]);
  c.strokeRect(x, y, rw, rh);
  // Center crosshairs
  c.beginPath();
  c.moveTo(x, height / 2); c.lineTo(x + rw, height / 2);
  c.moveTo(width / 2, y); c.lineTo(width / 2, y + rh);
  c.stroke();
  c.setLineDash([]);
  const tag = `${formatDistance(refSize, physicalSize.unit, 0)} × ${formatDistance(refSize, physicalSize.unit, 0)} SCALE CHECK`;
  drawPillLabel(c, tag, [0.5, 0.5], width, height, { color: "#ecfeff", borderColor: "#22d3ee", smartClamp: false, fontSize: 14 });
  c.restore();
}

function drawStatefulLayerRooms(c, board, width, height, plane, output, masks, pendingLabels) {
  const cfg = snapshot?.config;
  if (!board?.rooms?.length || !cfg) return;
  const visibility = resolveLayerVisibility(cfg.layers ?? [], {
    activePresetId: snapshot.activeLayerPresetId ?? cfg.activeLayerPresetId,
    layerPresets: cfg.layerPresets ?? [],
    overrides: snapshot.layerOverrides,
    surface: output ? "projector" : "dashboard",
    clientRole,
  });
  const physicalSize = cfg.physicalSize ?? null;
  const style = contrastStyle();

  const allowedRoomIds = Array.isArray(snapshot?.boardRoomIds) ? new Set(snapshot.boardRoomIds) : null;
  for (const room of board.rooms) {
    if (allowedRoomIds && !allowedRoomIds.has(room.id)) continue;
    const layerId = room.meta?.layerId ?? room.meta?.projectionObject?.layerId;
    const parametric = room.meta?.parametricShape ?? room.meta?.projectionObject?.parametric;
    const states = room.meta?.states ?? room.meta?.projectionObject?.states;
    const hasCustomPlatformVisual = Boolean(layerId || parametric || (Array.isArray(states) && states.length));
    if (!hasCustomPlatformVisual) continue;

    const layerInfo = layerId ? visibility.get(layerId) : null;
    if (layerInfo && !layerInfo.visible) continue;
    const roomPlane = layerInfo?.renderPlane ?? "floor";
    if (roomPlane !== plane) continue;

    const activeStateId = room.meta?.activeStateId ?? room.meta?.projectionObject?.activeStateId ?? states?.[0]?.id;
    const activeState = Array.isArray(states) ? states.find(s => s.id === activeStateId) : null;
    const color = activeState?.color ?? parametric?.color ?? layerInfo?.layer?.color ?? "#38bdf8";
    const strokeColor = activeState?.strokeColor ?? parametric?.strokeColor ?? color;
    const fillOpacity = (activeState?.fillOpacity ?? parametric?.fillOpacity ?? 0.14) * style.fillAlphaScale * (layerInfo?.opacity ?? 1);

    const center = room.polygon?.length
      ? [
        room.polygon.reduce((s, p) => s + p[0], 0) / room.polygon.length,
        room.polygon.reduce((s, p) => s + p[1], 0) / room.polygon.length,
      ]
      : [0.5, 0.5];

    const poly = parametric && physicalSize
      ? generateParametricPolygon(parametric, center, physicalSize, 0)
      : room.polygon;

    c.save();
    drawPolygonPath(c, poly, width, height);
    c.fillStyle = color;
    c.globalAlpha = fillOpacity;
    c.fill();
    c.globalAlpha = (layerInfo?.opacity ?? 1) * 0.92;
    c.strokeStyle = strokeColor;
    c.lineWidth = (parametric?.strokeWidth ?? 2.2) * style.strokeWidthScale;
    if (parametric?.dashed) c.setLineDash([8, 6]);
    c.stroke();

    // If it's a ring (e.g. 40mm objective base + 3" control radius), draw the inner marker circle crisply too.
    if (parametric?.kind === "ring" && parametric.innerRadius > 0 && physicalSize) {
      const innerPoly = generateParametricPolygon({ ...parametric, kind: "circle", radius: parametric.innerRadius }, center, physicalSize, 0);
      drawPolygonPath(c, innerPoly, width, height);
      c.setLineDash([]);
      c.lineWidth = 2.5 * style.strokeWidthScale;
      c.stroke();
    }
    c.restore();

    const label = activeState
      ? `${parametric?.label || room.name} · ${activeState.label}`
      : (parametric?.label || (layerId ? room.name : ""));
    if (label) {
      pendingLabels.push({ text: label, point: center, borderColor: strokeColor });
    }
  }
}

function hexToRgbTriplet(hex, fallback = [255, 107, 26]) {
  if (typeof hex !== "string") return fallback;
  const h = hex.trim().replace(/^#/, "");
  if (h.length === 3) {
    return [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16)];
  }
  if (h.length >= 6) {
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) return [r, g, b];
  }
  return fallback;
}

function toBrushAssetUrl(ref) {
  const s = String(ref || "").trim();
  if (!s) return "";
  if (/^(?:https?:\/\/|\/)/i.test(s)) return s;
  return `/resources/${s.replace(/^\/+/, "")}`;
}

function ensureBrushVideo(assetRef, speed = 1) {
  if (typeof document === "undefined" || !assetRef) return null;
  const url = toBrushAssetUrl(assetRef);
  if (!url) return null;
  let entry = fxBrushVideoCache.get(url);
  if (!entry) {
    if (fxBrushVideoCache.size > 16) {
      const oldestKey = fxBrushVideoCache.keys().next().value;
      const old = fxBrushVideoCache.get(oldestKey);
      try { old?.el?.pause?.(); old?.el?.removeAttribute?.("src"); old?.el?.load?.(); } catch {}
      fxBrushVideoCache.delete(oldestKey);
    }
    const vid = document.createElement("video");
    vid.muted = true;
    vid.loop = true;
    vid.playsInline = true;
    vid.autoplay = true;
    vid.preload = "auto";
    vid.crossOrigin = "anonymous";
    vid.src = url;
    entry = { url, el: vid, ready: false, lastFrameCanvas: document.createElement("canvas"), hasLastFrame: false };
    vid.addEventListener("loadeddata", () => {
      entry.ready = true;
      vid.play().catch(() => {});
    });
    vid.load();
    fxBrushVideoCache.set(url, entry);
  }
  if (entry.ready && entry.el) {
    const rate = Math.max(0.25, Math.min(3, Number(speed) || 1));
    if (Math.abs((entry.el.playbackRate || 1) - rate) > 0.05) {
      try { entry.el.playbackRate = rate; } catch {}
    }
    if (entry.el.paused) entry.el.play().catch(() => {});
  }
  return entry;
}

function resolveStampBrushConfig(stamp) {
  const defs = resolveBoardBrushAnimations(snapshot?.config);
  const matched = stamp.brushAnimId ? defs.find(d => d.id === stamp.brushAnimId) : null;
  const stampOpacity = Number(stamp.opacity);
  const resolvedOpacity = Number.isFinite(stampOpacity) && stampOpacity > 0
    ? Math.max(0.05, Math.min(1, stampOpacity))
    : (Number.isFinite(Number(matched?.opacity)) ? Number(matched.opacity) : 0.92);
  const resolvedHardness = Number.isFinite(Number(stamp.brushHardness))
    ? Math.max(0, Math.min(1, Number(stamp.brushHardness)))
    : ((stamp.softEdge !== undefined ? stamp.softEdge !== false : (matched ? matched.softEdge !== false : true)) ? 0.45 : 0.95);
  return {
    brushAnimId: matched?.id || stamp.brushAnimId || `effect:${stamp.effect || "fire"}`,
    effect: matched?.effect || stamp.effect || "fire",
    assetType: matched?.assetType || stamp.assetType || "coded",
    assetRef: matched?.assetRef || stamp.assetRef || stamp.effect || "fire",
    color: matched?.color || stamp.color || "#ff6b1a",
    secondaryColor: matched?.secondaryColor || stamp.secondaryColor || "#fde047",
    opacity: resolvedOpacity,
    hardness: resolvedHardness,
    intensity: Number.isFinite(Number(matched?.intensity)) ? Number(matched.intensity) : (Number(stamp.intensity) || 1.0),
    speed: Number.isFinite(Number(matched?.speed)) ? Number(matched.speed) : (Number(stamp.speed) || 1.0),
    softEdge: resolvedHardness < 0.92,
    blendMode: matched?.blendMode || stamp.blendMode || "source-over",
    enabled: matched ? matched.enabled !== false : true,
  };
}

// Fast ZERO-BLUR feathered stroke rasterizer into a union luminance mask (white on black with
// globalCompositeOperation="lighten" = exact pixel-wise max(dst, src) union across overlapping strokes!).
// Replaces expensive CPU `ctx.filter = "blur(...)"` (~80ms/frame -> <0.3ms/frame, 250x faster!).
// Recalibrated perceptual hardness curve:
//   hardness 0.10 (10% Soft / Airbrush) -> silky gradient edge inside the cursor ring (no bloated halo!)
//   hardness 0.50 (50% Medium)          -> balanced natural transition
//   hardness 1.00 (100% Sharp)          -> crisp, clean antialiased edge
function resolveHardnessCurve(rawHardness) {
  const clamped = Math.max(0.1, Math.min(1, Number.isFinite(Number(rawHardness)) ? Number(rawHardness) : 0.5));
  const t = (clamped - 0.1) / 0.9; // 0 = softest (10%), 1 = sharpest (100%)
  const outerScale = 1.0 + (1 - t) * 0.14;
  const coreScale = 0.24 + 0.74 * Math.pow(t, 1.15);
  return { h: clamped, t, outerScale, coreScale };
}

function drawStrokeIntoUnionMask(mc, pts, bx, by, width, height, brushPx, hardness, weight = 1.0, alphaMode = false) {
  if (!pts.length) return;
  const { t, outerScale, coreScale } = resolveHardnessCurve(hardness);
  const wMul = Math.max(0.1, Math.min(1, Number.isFinite(Number(weight)) ? Number(weight) : 1.0));
  const last = pts[pts.length - 1];

  mc.save();
  if (!alphaMode) {
    // Union compositing on black canvas: lighten takes max(dst, src) per RGB channel -> overlapping
    // strokes fuse cleanly into ONE set and NEVER double-stack or overpaint each other!
    mc.globalCompositeOperation = "lighten";
  }

  if (pts.length === 1) {
    const cx = pts[0][0] * width - bx;
    const cy = pts[0][1] * height - by;
    const outerR = Math.max(6, brushPx * 0.5 * outerScale);
    const innerR = outerR * Math.min(0.96, coreScale);
    const hi = Math.round(255 * wMul);
    const mid = Math.round(160 * wMul);
    const grad = mc.createRadialGradient(cx, cy, innerR, cx, cy, outerR);
    if (alphaMode) {
      grad.addColorStop(0, `rgba(255,255,255,${wMul.toFixed(3)})`);
      grad.addColorStop(0.55, `rgba(255,255,255,${(wMul * 0.58).toFixed(3)})`);
      grad.addColorStop(1, "rgba(255,255,255,0)");
    } else {
      grad.addColorStop(0, `rgb(${hi},${hi},${hi})`);
      grad.addColorStop(0.55, `rgb(${mid},${mid},${mid})`);
      grad.addColorStop(1, "rgb(0,0,0)");
    }
    mc.fillStyle = grad;
    mc.beginPath();
    mc.arc(cx, cy, outerR, 0, Math.PI * 2);
    mc.fill();
    mc.restore();
    return;
  }

  const traceLocal = () => {
    mc.beginPath();
    mc.moveTo(pts[0][0] * width - bx, pts[0][1] * height - by);
    for (let i = 1; i < pts.length - 1; i++) {
      const mx = ((pts[i][0] + pts[i + 1][0]) * 0.5) * width - bx;
      const my = ((pts[i][1] + pts[i + 1][1]) * 0.5) * height - by;
      mc.quadraticCurveTo(pts[i][0] * width - bx, pts[i][1] * height - by, mx, my);
    }
    mc.lineTo(last[0] * width - bx, last[1] * height - by);
  };

  mc.lineCap = "round";
  mc.lineJoin = "round";
  if (t >= 0.96) {
    traceLocal();
    const v = Math.round(255 * wMul);
    mc.strokeStyle = alphaMode ? `rgba(255,255,255,${wMul.toFixed(3)})` : `rgb(${v},${v},${v})`;
    mc.lineWidth = Math.max(4, brushPx);
    mc.stroke();
  } else {
    // 8 smooth concentric hardness-scaled bands (outermost soft airbrush edge -> solid core).
    const steps = 8;
    for (let s = 0; s < steps; s++) {
      const frac = s / (steps - 1); // 0 = outer edge, 1 = solid core
      const widthScale = outerScale - frac * (outerScale - coreScale);
      const val = Math.pow(0.12 + 0.88 * frac, 1.15) * wMul;
      traceLocal();
      if (alphaMode) {
        mc.strokeStyle = `rgba(255,255,255,${Math.min(1, val * 0.42).toFixed(3)})`;
      } else {
        const c8 = Math.max(8, Math.min(255, Math.round(val * 255)));
        mc.strokeStyle = `rgb(${c8},${c8},${c8})`;
      }
      mc.lineWidth = Math.max(3, brushPx * widthScale);
      mc.stroke();
    }
  }
  mc.restore();
}

// Partial feathered eraser for FX Brush union masks!
// Uses a scratch canvas with `darken` concentric hardness bands (exact dual of `lighten`!)
// composited via `multiply` onto the luminance union mask (or `destination-out` for MP4 alpha masks):
//   - Outside eraser (white = 1.0): mask * 1.0 = untouched
//   - Feathered rim (grey = 0.2..0.85): silky hardness-controlled fade
//   - Eraser core (black = 0.0): mask * 0.0 = 100% cleanly erased!
function drawEraseStrokeIntoUnionMask(mc, pts, bx, by, mw, mh, mScale, width, height, brushPx, hardness, alphaMode = false) {
  if (!pts.length || typeof document === "undefined") return;
  const { h, t, outerScale, coreScale } = resolveHardnessCurve(hardness);
  if (!fxEraseScratchOffscreen) fxEraseScratchOffscreen = document.createElement("canvas");
  if (fxEraseScratchOffscreen.width !== mw || fxEraseScratchOffscreen.height !== mh) {
    fxEraseScratchOffscreen.width = mw;
    fxEraseScratchOffscreen.height = mh;
  }
  const sc = fxEraseScratchOffscreen.getContext("2d");
  if (!sc) return;

  const last = pts[pts.length - 1];
  sc.save();
  if (alphaMode) {
    sc.clearRect(0, 0, mw, mh);
    sc.scale(mScale, mScale);
    drawStrokeIntoUnionMask(sc, pts, bx, by, width, height, brushPx, h, 1.0, true);
    sc.restore();
    mc.save();
    mc.setTransform(1, 0, 0, 1, 0, 0);
    mc.globalCompositeOperation = "destination-out";
    mc.drawImage(fxEraseScratchOffscreen, 0, 0);
    mc.restore();
    return;
  }

  // White background (multiplier = 1.0 everywhere outside the eraser stroke)
  sc.fillStyle = "#ffffff";
  sc.fillRect(0, 0, mw, mh);
  sc.scale(mScale, mScale);
  sc.globalCompositeOperation = "darken";

  if (pts.length === 1) {
    const cx = pts[0][0] * width - bx;
    const cy = pts[0][1] * height - by;
    const outerR = Math.max(6, brushPx * 0.5 * outerScale);
    const innerR = outerR * Math.min(0.96, coreScale);
    const grad = sc.createRadialGradient(cx, cy, innerR, cx, cy, outerR);
    grad.addColorStop(0, "rgb(0,0,0)");
    grad.addColorStop(0.55, "rgb(95,95,95)");
    grad.addColorStop(1, "rgb(255,255,255)");
    sc.fillStyle = grad;
    sc.beginPath();
    sc.arc(cx, cy, outerR, 0, Math.PI * 2);
    sc.fill();
  } else {
    const traceLocal = () => {
      sc.beginPath();
      sc.moveTo(pts[0][0] * width - bx, pts[0][1] * height - by);
      for (let i = 1; i < pts.length - 1; i++) {
        const mx = ((pts[i][0] + pts[i + 1][0]) * 0.5) * width - bx;
        const my = ((pts[i][1] + pts[i + 1][1]) * 0.5) * height - by;
        sc.quadraticCurveTo(pts[i][0] * width - bx, pts[i][1] * height - by, mx, my);
      }
      sc.lineTo(last[0] * width - bx, last[1] * height - by);
    };
    sc.lineCap = "round";
    sc.lineJoin = "round";
    if (t >= 0.96) {
      traceLocal();
      sc.strokeStyle = "rgb(0,0,0)";
      sc.lineWidth = Math.max(4, brushPx);
      sc.stroke();
    } else {
      const steps = 8;
      for (let s = 0; s < steps; s++) {
        const frac = s / (steps - 1); // 0 = outer edge (light grey), 1 = solid core (pure black 0)
        const widthScale = outerScale - frac * (outerScale - coreScale);
        const keepFactor = 1.0 - Math.pow(0.12 + 0.88 * frac, 1.15);
        const c8 = Math.max(0, Math.min(248, Math.round(keepFactor * 255)));
        traceLocal();
        sc.strokeStyle = `rgb(${c8},${c8},${c8})`;
        sc.lineWidth = Math.max(3, brushPx * widthScale);
        sc.stroke();
      }
    }
  }
  sc.restore();

  mc.save();
  mc.setTransform(1, 0, 0, 1, 0, 0);
  mc.globalCompositeOperation = "multiply";
  mc.drawImage(fxEraseScratchOffscreen, 0, 0);
  mc.restore();
}

// Fast (<0.5ms) coverage detector: finds any painted fx-brush strokes that have been 100% erased
// by subsequent fxMode="erase" strokes, plus any orphaned erase masks that no longer affect any
// remaining paint stroke -> keeps "On the table" completely accurate and free of ghost entries!
let fxPruneCheckCanvas = null;
function findFullyErasedFxBrushIds(stamps = [], physicalSize = null) {
  const erasedPaintIds = [];
  const pruneEraseIds = [];
  if (typeof document === "undefined" || !Array.isArray(stamps) || !stamps.length) {
    return { erasedPaintIds, pruneEraseIds };
  }
  const phys = physicalSize || snapshot?.config?.physicalSize || { width: 44, height: 30, unit: "in" };
  const W = 1000;
  const H = Math.max(300, Math.min(1200, Math.round(W * ((Number(phys.height) || 30) / Math.max(4, Number(phys.width) || 44)))));

  const fxList = [];
  for (let i = 0; i < stamps.length; i++) {
    const st = stamps[i];
    if (!st || st.kind !== "fx-brush") continue;
    const pts = Array.isArray(st.points) && st.points.length ? st.points : (st.center ? [st.center] : []);
    if (!pts.length) continue;
    const sizeIn = Number(st.brushSizeIn) || Number(st.radius) || 3;
    const diamX = unitToBoard(sizeIn, "x", phys, "in") * W;
    const diamY = unitToBoard(sizeIn, "y", phys, "in") * H;
    const brushPx = Math.max(10, (diamX + diamY) * 0.5);
    const hardness = Number.isFinite(Number(st.brushHardness)) ? Number(st.brushHardness) : (st.softEdge === false ? 0.95 : 0.5);
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const pt of pts) {
      const px = pt[0] * W;
      const py = pt[1] * H;
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
    const pad = Math.ceil(brushPx * 0.7 + 12);
    fxList.push({
      stamp: st,
      plane: st.renderPlane === "surface" || st.renderPlane === "overlay" ? "surface" : "floor",
      isErase: st.fxMode === "erase",
      pts,
      brushPx,
      hardness,
      bx: Math.max(0, Math.floor(minX - pad)),
      by: Math.max(0, Math.floor(minY - pad)),
      bx2: Math.min(W, Math.ceil(maxX + pad)),
      by2: Math.min(H, Math.ceil(maxY + pad)),
    });
  }

  if (!fxPruneCheckCanvas) fxPruneCheckCanvas = document.createElement("canvas");
  const erasedSet = new Set();

  for (let i = 0; i < fxList.length; i++) {
    const p = fxList[i];
    if (p.isErase) continue;
    const erasersAfter = [];
    for (let j = i + 1; j < fxList.length; j++) {
      const e = fxList[j];
      if (!e.isErase || e.plane !== p.plane) continue;
      const targetAnim = e.stamp.brushAnimId || "all";
      if (targetAnim !== "all" && targetAnim !== (p.stamp.brushAnimId || "brush-fire")) continue;
      if (e.bx2 < p.bx || e.bx > p.bx2 || e.by2 < p.by || e.by > p.by2) continue;
      erasersAfter.push(e);
    }
    if (!erasersAfter.length) continue;

    const bw = Math.max(16, p.bx2 - p.bx);
    const bh = Math.max(16, p.by2 - p.by);
    const mScale = Math.min(1, 96 / Math.max(bw, bh));
    const mw = Math.max(12, Math.round(bw * mScale));
    const mh = Math.max(12, Math.round(bh * mScale));
    if (fxPruneCheckCanvas.width !== mw || fxPruneCheckCanvas.height !== mh) {
      fxPruneCheckCanvas.width = mw;
      fxPruneCheckCanvas.height = mh;
    }
    const mc = fxPruneCheckCanvas.getContext("2d", { willReadFrequently: true });
    if (!mc) continue;

    mc.save();
    mc.fillStyle = "#000000";
    mc.fillRect(0, 0, mw, mh);
    mc.scale(mScale, mScale);
    drawStrokeIntoUnionMask(mc, p.pts, p.bx, p.by, W, H, p.brushPx, p.hardness, 1.0, false);
    mc.restore();

    const beforeData = mc.getImageData(0, 0, mw, mh).data;
    let paintedPixels = 0;
    for (let k = 0; k < beforeData.length; k += 4) {
      if (beforeData[k] >= 28) paintedPixels++;
    }
    if (paintedPixels === 0) continue;

    for (const e of erasersAfter) {
      drawEraseStrokeIntoUnionMask(mc, e.pts, p.bx, p.by, mw, mh, mScale, W, H, e.brushPx, e.hardness, false);
    }

    const afterData = mc.getImageData(0, 0, mw, mh).data;
    let remainingPixels = 0;
    let maxVal = 0;
    for (let k = 0; k < afterData.length; k += 4) {
      const v = afterData[k];
      if (v > maxVal) maxVal = v;
      if (v >= 28) remainingPixels++;
    }
    if (maxVal < 26 || (remainingPixels / paintedPixels) < 0.015) {
      erasedPaintIds.push(p.stamp.id);
      erasedSet.add(p.stamp.id);
    }
  }

  // Prune any erase strokes that have zero remaining paint strokes before them on the same plane
  for (let i = 0; i < fxList.length; i++) {
    const e = fxList[i];
    if (!e.isErase) continue;
    const targetAnim = e.stamp.brushAnimId || "all";
    let affectsAnyRemainingPaint = false;
    for (let j = 0; j < i; j++) {
      const p = fxList[j];
      if (p.isErase || p.plane !== e.plane || erasedSet.has(p.stamp.id)) continue;
      if (targetAnim === "all" || targetAnim === (p.stamp.brushAnimId || "brush-fire")) {
        affectsAnyRemainingPaint = true;
        break;
      }
    }
    if (!affectsAnyRemainingPaint) {
      pruneEraseIds.push(e.stamp.id);
    }
  }

  return { erasedPaintIds, pruneEraseIds };
}

function getOrBuildBrushMask(stamp, pts, bx, by, bw, bh, width, height, brushPx, softEdge, hardness = null, alphaMode = false) {
  const h = Number.isFinite(Number(hardness)) ? Number(hardness) : (softEdge ? 0.45 : 0.95);
  const last = pts[pts.length - 1];
  const key = `${stamp.id || "prev"}|${pts.length}|${last[0].toFixed(4)},${last[1].toFixed(4)}|${bx},${by},${bw},${bh}|${Math.round(brushPx)}|${h.toFixed(2)}|${alphaMode ? 1 : 0}`;
  const cached = fxBrushMaskCache.get(key);
  if (cached) return cached;
  if (fxBrushMaskCache.size >= 48) {
    const firstKey = fxBrushMaskCache.keys().next().value;
    fxBrushMaskCache.delete(firstKey);
  }
  const maskCanvas = document.createElement("canvas");
  maskCanvas.width = bw;
  maskCanvas.height = bh;
  const mc = maskCanvas.getContext("2d");
  if (!mc) return maskCanvas;
  if (!alphaMode) {
    mc.fillStyle = "#000000";
    mc.fillRect(0, 0, bw, bh);
  }
  drawStrokeIntoUnionMask(mc, pts, bx, by, width, height, brushPx, h, 1.0, alphaMode);
  fxBrushMaskCache.set(key, maskCanvas);
  return maskCanvas;
}

// Rich procedural living element renderer shared by BOTH live board strokes AND Settings -> Animations live preview!
function renderBrushEffectPattern(ec, bw, bh, cfg, now, offsetX = 0, offsetY = 0) {
  const t = (now * 0.001) * Math.max(0.1, Number(cfg.speed) || 1);
  const intensity = Math.max(0.15, Math.min(2.0, Number(cfg.intensity) || 1.0));
  const [r1, g1, b1] = hexToRgbTriplet(cfg.color, [255, 107, 26]);
  const [r2, g2, b2] = hexToRgbTriplet(cfg.secondaryColor, [253, 224, 71]);
  const effect = cfg.effect || "fire";

  ec.save();
  ec.clearRect(0, 0, bw, bh);

  if (cfg.assetType === "mp4" && cfg.assetRef) {
    const vid = ensureBrushVideo(cfg.assetRef, cfg.speed);
    const liveOk = Boolean(vid?.ready && vid.el && vid.el.readyState >= 2 && !vid.el.seeking && vid.el.videoWidth > 0 && vid.el.videoHeight > 0);
    if (liveOk) {
      const vw = vid.el.videoWidth;
      const vh = vid.el.videoHeight;
      if (vid.lastFrameCanvas) {
        if (vid.lastFrameCanvas.width !== vw || vid.lastFrameCanvas.height !== vh) {
          vid.lastFrameCanvas.width = vw;
          vid.lastFrameCanvas.height = vh;
        }
        vid.lastFrameCanvas.getContext("2d")?.drawImage(vid.el, 0, 0);
        vid.hasLastFrame = true;
      }
      const scale = Math.max(bw / vw, bh / vh);
      const dw = vw * scale;
      const dh = vh * scale;
      ec.drawImage(vid.el, (bw - dw) * 0.5, (bh - dh) * 0.5, dw, dh);
      ec.restore();
      return;
    }
    if (vid?.hasLastFrame && vid.lastFrameCanvas?.width > 0) {
      const vw = vid.lastFrameCanvas.width;
      const vh = vid.lastFrameCanvas.height;
      const scale = Math.max(bw / vw, bh / vh);
      const dw = vw * scale;
      const dh = vh * scale;
      ec.drawImage(vid.lastFrameCanvas, (bw - dw) * 0.5, (bh - dh) * 0.5, dw, dh);
      ec.restore();
      return;
    }
  }

  // Tile spacing anchored in world-space so adjacent/overlapping strokes blend seamlessly!
  const cell = Math.max(42, Math.min(96, Math.round(Math.min(bw, bh) * 0.45 + 32)));
  const gx0 = Math.floor(offsetX / cell) - 1;
  const gx1 = Math.ceil((offsetX + bw) / cell) + 1;
  const gy0 = Math.floor(offsetY / cell) - 1;
  const gy1 = Math.ceil((offsetY + bh) / cell) + 1;
  const hash2 = (x, y) => {
    const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
    return s - Math.floor(s);
  };

  if (effect === "fire") {
    // Warm flickering inferno base
    ec.fillStyle = `rgba(${Math.round(r1 * 0.55)}, ${Math.round(g1 * 0.2)}, ${Math.round(b1 * 0.08)}, 0.85)`;
    ec.fillRect(0, 0, bw, bh);
    // Convective dancing flame plumes
    for (let gy = gy0; gy <= gy1; gy++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const h1 = hash2(gx, gy);
        const h2 = hash2(gx + 19, gy - 7);
        const driftY = ((t * (26 + h1 * 28) + h2 * cell) % (cell * 1.6)) - cell * 0.3;
        const swayX = Math.sin(t * (3.6 + h2 * 2.5) + h1 * 12.5) * (cell * 0.22);
        const px = gx * cell + h1 * cell + swayX - offsetX;
        const py = gy * cell + h2 * cell - driftY - offsetY;
        const flick = 0.72 + 0.28 * Math.sin(t * (7.5 + h1 * 5) + h2 * 9.3);
        const rad = cell * (0.48 + h2 * 0.38) * flick * Math.min(1.3, 0.75 + intensity * 0.3);
        const grad = ec.createRadialGradient(px, py, rad * 0.05, px, py, rad);
        grad.addColorStop(0, `rgba(${r2}, ${g2}, ${b2}, ${Math.min(1, 0.92 * intensity).toFixed(3)})`);
        grad.addColorStop(0.38, `rgba(${r1}, ${g1}, ${b1}, ${Math.min(1, 0.76 * intensity).toFixed(3)})`);
        grad.addColorStop(0.75, `rgba(${Math.round(r1 * 0.75)}, ${Math.round(g1 * 0.25)}, 8, 0.35)`);
        grad.addColorStop(1, "rgba(0,0,0,0)");
        ec.fillStyle = grad;
        ec.beginPath();
        ec.arc(px, py, rad, 0, Math.PI * 2);
        ec.fill();
      }
    }
    // Incandescent rising sparks
    for (let gy = gy0; gy <= gy1; gy++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const h = hash2(gx * 3 + 5, gy * 3 + 11);
        const px = gx * cell + ((h * 1.7 + Math.sin(t * 2.8 + h * 15) * 0.22) * cell) - offsetX;
        const py = gy * cell + (((h * 2.3 - t * (0.65 + h * 0.5)) % 1 + 1) % 1) * cell - offsetY;
        const glow = 0.45 + 0.55 * Math.sin(t * 9 + h * 21);
        ec.fillStyle = `rgba(255, 251, 210, ${(0.9 * glow).toFixed(3)})`;
        ec.beginPath();
        ec.arc(px, py, 1.4 + h * 2.1, 0, Math.PI * 2);
        ec.fill();
      }
    }
  } else if (effect === "ice") {
    // Deep crystalline frost bed
    ec.fillStyle = `rgba(${Math.round(r1 * 0.25)}, ${Math.round(g1 * 0.55)}, ${Math.round(b1 * 0.8)}, 0.85)`;
    ec.fillRect(0, 0, bw, bh);
    // Shimmering crystalline facets & frost patches
    for (let gy = gy0; gy <= gy1; gy++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const h1 = hash2(gx, gy);
        const h2 = hash2(gx - 11, gy + 17);
        const px = gx * cell + h1 * cell - offsetX;
        const py = gy * cell + h2 * cell - offsetY;
        const shimmer = 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(t * (1.8 + h1 * 2.4) + h2 * 11));
        const rad = cell * (0.45 + h1 * 0.35);
        const grad = ec.createRadialGradient(px, py, 0, px, py, rad);
        grad.addColorStop(0, `rgba(${r2}, ${g2}, ${b2}, ${(0.62 * shimmer * intensity).toFixed(3)})`);
        grad.addColorStop(0.55, `rgba(${r1}, ${g1}, ${b1}, ${(0.38 * intensity).toFixed(3)})`);
        grad.addColorStop(1, "rgba(14, 116, 144, 0)");
        ec.fillStyle = grad;
        ec.beginPath();
        ec.arc(px, py, rad, 0, Math.PI * 2);
        ec.fill();

        // Crisp crystalline star / ice crack lines
        ec.strokeStyle = `rgba(${r2}, ${g2}, ${b2}, ${(0.72 * shimmer).toFixed(3)})`;
        ec.lineWidth = 1.4;
        const arm = 7 + h2 * 12;
        const baseAng = h1 * Math.PI + Math.sin(t * 0.6 + h2 * 6) * 0.08;
        ec.beginPath();
        for (let k = 0; k < 3; k++) {
          const a = baseAng + (k * Math.PI) / 3;
          ec.moveTo(px - Math.cos(a) * arm, py - Math.sin(a) * arm);
          ec.lineTo(px + Math.cos(a) * arm, py + Math.sin(a) * arm);
        }
        ec.stroke();
      }
    }
  } else if (effect === "water") {
    // Rich flowing water depth
    const baseGrad = ec.createLinearGradient(0, 0, bw, bh);
    baseGrad.addColorStop(0, `rgba(${Math.round(r1 * 0.42)}, ${Math.round(g1 * 0.56)}, ${Math.round(b1 * 0.72)}, 0.92)`);
    baseGrad.addColorStop(1, `rgba(${Math.round(r1 * 0.26)}, ${Math.round(g1 * 0.44)}, ${Math.round(b1 * 0.64)}, 0.92)`);
    ec.fillStyle = baseGrad;
    ec.fillRect(0, 0, bw, bh);
    // Animated caustic ripple rings & current waves
    for (let gy = gy0; gy <= gy1; gy++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const h1 = hash2(gx, gy);
        const h2 = hash2(gx + 7, gy + 23);
        const px = gx * cell + ((h1 + Math.sin(t * 0.7 + h2 * 6) * 0.12) * cell) - offsetX;
        const py = gy * cell + ((h2 + Math.cos(t * 0.6 + h1 * 6) * 0.12) * cell) - offsetY;
        const phase = (t * (0.42 + h1 * 0.25) + h2) % 1;
        const rad = 6 + phase * cell * 0.72;
        const fade = Math.sin(phase * Math.PI);
        ec.strokeStyle = `rgba(${r2}, ${g2}, ${b2}, ${(0.58 * fade * intensity).toFixed(3)})`;
        ec.lineWidth = 1.8;
        ec.beginPath();
        ec.ellipse(px, py, rad, rad * 0.72, h1 * 0.8, 0, Math.PI * 2);
        ec.stroke();
      }
    }
    // Gentle sunlit water crests
    ec.strokeStyle = `rgba(${r2}, ${g2}, ${b2}, ${(0.34 * intensity).toFixed(3)})`;
    ec.lineWidth = 2;
    const stepY = 18;
    const startWY = Math.floor(offsetY / stepY) * stepY;
    for (let wy = startWY; wy <= offsetY + bh + stepY; wy += stepY) {
      ec.beginPath();
      for (let lx = 0; lx <= bw + 14; lx += 14) {
        const wx = offsetX + lx;
        const dy = Math.sin(wx * 0.045 + t * 2.4 + wy * 0.06) * 4.5;
        if (lx === 0) ec.moveTo(lx, wy - offsetY + dy);
        else ec.lineTo(lx, wy - offsetY + dy);
      }
      ec.stroke();
    }
  } else if (effect === "poison") {
    ec.fillStyle = `rgba(${Math.round(r1 * 0.25)}, ${Math.round(g1 * 0.42)}, ${Math.round(b1 * 0.18)}, 0.88)`;
    ec.fillRect(0, 0, bw, bh);
    // Churning noxious acid clouds
    for (let gy = gy0; gy <= gy1; gy++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const h1 = hash2(gx, gy);
        const h2 = hash2(gx + 13, gy - 9);
        const px = gx * cell + (h1 + Math.sin(t * 1.1 + h2 * 8) * 0.18) * cell - offsetX;
        const py = gy * cell + (h2 + Math.cos(t * 0.9 + h1 * 8) * 0.18) * cell - offsetY;
        const rad = cell * (0.45 + h1 * 0.35);
        const grad = ec.createRadialGradient(px, py, 0, px, py, rad);
        grad.addColorStop(0, `rgba(${r1}, ${g1}, ${b1}, ${(0.68 * intensity).toFixed(3)})`);
        grad.addColorStop(0.6, `rgba(${Math.round(r1 * 0.6)}, ${Math.round(g1 * 0.7)}, 16, 0.28)`);
        grad.addColorStop(1, "rgba(0,0,0,0)");
        ec.fillStyle = grad;
        ec.beginPath();
        ec.arc(px, py, rad, 0, Math.PI * 2);
        ec.fill();
        // Expanding & popping toxic bubbles
        const bPhase = (t * (0.55 + h2 * 0.4) + h1) % 1;
        const br = 2 + bPhase * 11;
        const ba = Math.sin(bPhase * Math.PI);
        ec.strokeStyle = `rgba(${r2}, ${g2}, ${b2}, ${(0.88 * ba * intensity).toFixed(3)})`;
        ec.fillStyle = `rgba(${r2}, ${g2}, ${b2}, ${(0.25 * ba).toFixed(3)})`;
        ec.lineWidth = 1.6;
        ec.beginPath();
        ec.arc(px, py, br, 0, Math.PI * 2);
        ec.fill();
        ec.stroke();
      }
    }
  } else if (effect === "lightning") {
    ec.fillStyle = `rgba(${Math.round(r1 * 0.2)}, ${Math.round(g1 * 0.28)}, ${Math.round(b1 * 0.55)}, 0.72)`;
    ec.fillRect(0, 0, bw, bh);
    // Electric plasma nodes & rapidly snapping jagged lightning arcs
    const stepTick = Math.floor(t * 11);
    for (let gy = gy0; gy <= gy1; gy++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const h1 = hash2(gx + stepTick * 0.17, gy - stepTick * 0.11);
        const h2 = hash2(gx * 2 - 5, gy * 2 + 13);
        const px = gx * cell + h2 * cell - offsetX;
        const py = gy * cell + hash2(gy, gx) * cell - offsetY;
        const glowR = cell * (0.35 + h1 * 0.3);
        const grad = ec.createRadialGradient(px, py, 0, px, py, glowR);
        grad.addColorStop(0, `rgba(${r2}, ${g2}, ${b2}, ${(0.55 * intensity).toFixed(3)})`);
        grad.addColorStop(0.5, `rgba(${r1}, ${g1}, ${b1}, ${(0.35 * intensity).toFixed(3)})`);
        grad.addColorStop(1, "rgba(0,0,0,0)");
        ec.fillStyle = grad;
        ec.beginPath();
        ec.arc(px, py, glowR, 0, Math.PI * 2);
        ec.fill();

        // Jagged arc bolt across the cell
        const ang = h1 * Math.PI * 2;
        const len = cell * (0.75 + h2 * 0.55);
        const xEnd = px + Math.cos(ang) * len;
        const yEnd = py + Math.sin(ang) * len;
        const drawBolt = (strokeStyle, lw) => {
          ec.strokeStyle = strokeStyle;
          ec.lineWidth = lw;
          ec.beginPath();
          ec.moveTo(px, py);
          const segs = 5;
          for (let s = 1; s < segs; s++) {
            const frac = s / segs;
            const jitter = (hash2(gx * 13 + s + stepTick, gy * 17 - s) - 0.5) * 20;
            const nx = -Math.sin(ang);
            const ny = Math.cos(ang);
            ec.lineTo(px + (xEnd - px) * frac + nx * jitter, py + (yEnd - py) * frac + ny * jitter);
          }
          ec.lineTo(xEnd, yEnd);
          ec.stroke();
        };
        drawBolt(`rgba(${r1}, ${g1}, ${b1}, ${(0.65 * intensity).toFixed(3)})`, 4.5);
        drawBolt(`rgba(${r2}, ${g2}, ${b2}, ${Math.min(1, 0.96 * intensity).toFixed(3)})`, 1.7);
      }
    }
  } else if (effect === "lava") {
    // Glowing molten magma core with drifting dark obsidian crust islands
    ec.fillStyle = `rgba(${r1}, ${g1}, ${b1}, 0.96)`;
    ec.fillRect(0, 0, bw, bh);
    for (let gy = gy0; gy <= gy1; gy++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const h1 = hash2(gx, gy);
        const h2 = hash2(gx + 31, gy - 17);
        const px = gx * cell + (h1 + Math.sin(t * 0.45 + h2 * 7) * 0.14) * cell - offsetX;
        const py = gy * cell + (h2 + Math.cos(t * 0.38 + h1 * 7) * 0.14) * cell - offsetY;
        const pulse = 0.72 + 0.28 * Math.sin(t * 2.1 + h1 * 12);
        const rad = cell * (0.55 + h2 * 0.25);
        const grad = ec.createRadialGradient(px, py, 0, px, py, rad);
        grad.addColorStop(0, `rgba(${r2}, ${g2}, ${b2}, ${(0.92 * pulse * intensity).toFixed(3)})`);
        grad.addColorStop(0.55, `rgba(${r1}, ${g1}, ${b1}, 0.75)`);
        grad.addColorStop(1, "rgba(124, 45, 18, 0)");
        ec.fillStyle = grad;
        ec.beginPath();
        ec.arc(px, py, rad, 0, Math.PI * 2);
        ec.fill();
      }
    }
    // Floating cooled dark basalt plates leaving bright magma cracks between them
    for (let gy = gy0; gy <= gy1; gy++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const h1 = hash2(gx + 5, gy + 5);
        const h2 = hash2(gx - 3, gy + 19);
        const px = gx * cell + (0.5 + Math.sin(t * 0.32 + h1 * 9) * 0.12) * cell - offsetX;
        const py = gy * cell + (0.5 + Math.cos(t * 0.28 + h2 * 9) * 0.12) * cell - offsetY;
        const rPlate = cell * (0.26 + h1 * 0.14);
        ec.fillStyle = "rgba(24, 12, 10, 0.76)";
        ec.beginPath();
        for (let k = 0; k < 6; k++) {
          const a = (k * Math.PI * 2) / 6 + h2 * 3;
          const rr = rPlate * (0.78 + 0.28 * hash2(gx * 7 + k, gy * 11 - k));
          const vx = px + Math.cos(a) * rr;
          const vy = py + Math.sin(a) * rr;
          if (k === 0) ec.moveTo(vx, vy);
          else ec.lineTo(vx, vy);
        }
        ec.closePath();
        ec.fill();
      }
    }
  } else if (effect === "smoke") {
    ec.fillStyle = `rgba(${Math.round(r1 * 0.24)}, ${Math.round(g1 * 0.26)}, ${Math.round(b1 * 0.30)}, 0.55)`;
    ec.fillRect(0, 0, bw, bh);
    for (let gy = gy0; gy <= gy1; gy++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const h1 = hash2(gx, gy);
        const h2 = hash2(gx + 11, gy - 13);
        const driftX = ((t * (14 + h1 * 12) + h2 * cell) % (cell * 1.8)) - cell * 0.4;
        const driftY = Math.sin(t * 0.7 + h1 * 9) * cell * 0.22;
        const px = gx * cell + driftX - offsetX;
        const py = gy * cell + h2 * cell + driftY - offsetY;
        const rad = cell * (0.62 + h1 * 0.38);
        const grad = ec.createRadialGradient(px, py, 0, px, py, rad);
        grad.addColorStop(0, `rgba(${r2}, ${g2}, ${b2}, ${(0.46 * intensity).toFixed(3)})`);
        grad.addColorStop(0.55, `rgba(${r1}, ${g1}, ${b1}, ${(0.32 * intensity).toFixed(3)})`);
        grad.addColorStop(1, "rgba(15, 23, 42, 0)");
        ec.fillStyle = grad;
        ec.beginPath();
        ec.arc(px, py, rad, 0, Math.PI * 2);
        ec.fill();
      }
    }
  } else if (effect === "arcane") {
    ec.fillStyle = `rgba(${Math.round(r1 * 0.26)}, ${Math.round(g1 * 0.14)}, ${Math.round(b1 * 0.42)}, 0.85)`;
    ec.fillRect(0, 0, bw, bh);
    for (let gy = gy0; gy <= gy1; gy++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const h1 = hash2(gx, gy);
        const h2 = hash2(gx + 29, gy - 19);
        const px = gx * cell + h1 * cell - offsetX;
        const py = gy * cell + h2 * cell - offsetY;
        const pulse = 0.55 + 0.45 * Math.sin(t * (2.4 + h1 * 2) + h2 * 10);
        const rad = cell * (0.48 + h2 * 0.28);
        const grad = ec.createRadialGradient(px, py, 0, px, py, rad);
        grad.addColorStop(0, `rgba(${r2}, ${g2}, ${b2}, ${(0.72 * pulse * intensity).toFixed(3)})`);
        grad.addColorStop(0.5, `rgba(${r1}, ${g1}, ${b1}, ${(0.45 * intensity).toFixed(3)})`);
        grad.addColorStop(1, "rgba(0,0,0,0)");
        ec.fillStyle = grad;
        ec.beginPath();
        ec.arc(px, py, rad, 0, Math.PI * 2);
        ec.fill();
        // Slowly spinning mystic glyph rings
        const ringR = cell * (0.22 + h1 * 0.16);
        const spin = t * (h1 > 0.5 ? 1.1 : -0.9) + h2 * 6;
        ec.strokeStyle = `rgba(${r2}, ${g2}, ${b2}, ${(0.65 * pulse).toFixed(3)})`;
        ec.lineWidth = 1.4;
        ec.beginPath();
        ec.arc(px, py, ringR, spin, spin + Math.PI * 1.45);
        ec.stroke();
      }
    }
  } else if (effect === "snow") {
    ec.fillStyle = `rgba(${Math.round(r1 * 0.72)}, ${Math.round(g1 * 0.78)}, ${Math.round(b1 * 0.88)}, 0.72)`;
    ec.fillRect(0, 0, bw, bh);
    for (let gy = gy0; gy <= gy1; gy++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const h1 = hash2(gx, gy);
        const h2 = hash2(gx + 17, gy + 3);
        const px = gx * cell + (((h1 + t * (0.38 + h2 * 0.25)) % 1 + 1) % 1) * cell - offsetX;
        const py = gy * cell + (((h2 + t * (0.22 + h1 * 0.18)) % 1 + 1) % 1) * cell - offsetY;
        const r = 1.6 + h1 * 2.8;
        ec.fillStyle = `rgba(${r2}, ${g2}, ${b2}, ${(0.82 * intensity).toFixed(3)})`;
        ec.beginPath();
        ec.arc(px, py, r, 0, Math.PI * 2);
        ec.fill();
      }
    }
  } else if (effect === "blood") {
    ec.fillStyle = `rgba(${Math.round(r1 * 0.75)}, ${Math.round(g1 * 0.25)}, ${Math.round(b1 * 0.25)}, 0.92)`;
    ec.fillRect(0, 0, bw, bh);
    for (let gy = gy0; gy <= gy1; gy++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const h1 = hash2(gx, gy);
        const h2 = hash2(gx + 23, gy - 11);
        const px = gx * cell + (h1 + Math.sin(t * 0.5 + h2 * 7) * 0.08) * cell - offsetX;
        const py = gy * cell + (h2 + Math.cos(t * 0.45 + h1 * 7) * 0.08) * cell - offsetY;
        const rad = cell * (0.48 + h1 * 0.34);
        const grad = ec.createRadialGradient(px, py, 0, px, py, rad);
        grad.addColorStop(0, `rgba(${r2}, ${g2}, ${b2}, ${(0.42 * intensity).toFixed(3)})`);
        grad.addColorStop(0.6, `rgba(${r1}, ${g1}, ${b1}, 0.55)`);
        grad.addColorStop(1, "rgba(40, 4, 8, 0)");
        ec.fillStyle = grad;
        ec.beginPath();
        ec.arc(px, py, rad, 0, Math.PI * 2);
        ec.fill();
      }
    }
  } else {
    ec.fillStyle = `rgba(${r1}, ${g1}, ${b1}, 0.85)`;
    ec.fillRect(0, 0, bw, bh);
  }
  ec.restore();
}

const fxGroupUnionCache = new Map(); // groupKey -> { maskSig, maskCanvas, maskAlphaCanvas, renderCanvas, renderedAt, bx, by, bw, bh }

// Renders an entire group of same-effect FX Brush strokes as ONE unified set (union mask!) in
// ONE WebGL2 shader pass with smart frame-rate caching:
//   - Overlapping strokes seamlessly fuse into ONE continuous fire/blood/ice/lava field (never overpaint!)
//   - 10x faster when many strokes are on the table (1 shader call per effect type, not per stroke!)
//   - Frame-cached at ~22fps on Dashboard (45ms) / ~33fps on /output/ (30ms) / 240ms for static blood!
function drawFxBrushGroup(c, groupKey, stamps, width, height, now, output) {
  if (typeof document === "undefined" || !stamps?.length) return;
  const firstPaint = stamps.find(s => s?.fxMode !== "erase");
  if (!firstPaint) return;
  const firstCfg = resolveStampBrushConfig(firstPaint);
  if (!firstCfg.enabled && output) return;

  const physicalSize = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  let maxBrushPx = 14;
  let maxOpacity = 0.05;
  let avgHardness = 0;
  let paintCount = 0;
  const strokeMeta = [];
  const sigParts = [`${width}x${height}`, firstCfg.effect, firstCfg.assetType, firstCfg.assetRef, firstCfg.color, firstCfg.secondaryColor, firstCfg.intensity, firstCfg.blendMode];

  for (const st of stamps) {
    const pts = Array.isArray(st.points) && st.points.length ? st.points : (st.center ? [st.center] : []);
    if (!pts.length) continue;
    const isErase = st.fxMode === "erase";
    const scfg = isErase
      ? { opacity: 1, hardness: Number.isFinite(Number(st.brushHardness)) ? Number(st.brushHardness) : (st.softEdge === false ? 0.95 : 0.5) }
      : resolveStampBrushConfig(st);
    const sizeIn = Number(st.brushSizeIn) || Number(st.radius) || 3;
    const diamX = unitToBoard(sizeIn, "x", physicalSize, "in") * width;
    const diamY = unitToBoard(sizeIn, "y", physicalSize, "in") * height;
    const brushPx = Math.max(10, (diamX + diamY) * 0.5);
    if (!isErase) {
      if (brushPx > maxBrushPx) maxBrushPx = brushPx;
      if (scfg.opacity > maxOpacity) maxOpacity = scfg.opacity;
      avgHardness += scfg.hardness;
      paintCount++;
      for (const pt of pts) {
        const px = pt[0] * width;
        const py = pt[1] * height;
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
      }
    }
    const last = pts[pts.length - 1];
    sigParts.push(`${isErase ? "E" : "P"}:${st.id || "p"}:${pts.length}:${pts[0][0].toFixed(3)},${pts[0][1].toFixed(3)}:${last[0].toFixed(3)},${last[1].toFixed(3)}:${Math.round(brushPx)}:${scfg.opacity.toFixed(2)}:${scfg.hardness.toFixed(2)}`);
    strokeMeta.push({ stamp: st, isErase, pts, brushPx, cfg: scfg });
  }
  if (!paintCount) return;

  const groupHardness = avgHardness / paintCount;
  const pad = Math.ceil(maxBrushPx * 1.15 + 24);
  const bx = Math.max(0, Math.floor(minX - pad));
  const by = Math.max(0, Math.floor(minY - pad));
  const bx2 = Math.min(width, Math.ceil(maxX + pad));
  const by2 = Math.min(height, Math.ceil(maxY + pad));
  const bw = Math.max(16, bx2 - bx);
  const bh = Math.max(16, by2 - by);

  const maskSig = `${bx},${by},${bw},${bh}|${sigParts.join(";")}`;
  const fullKey = `${output ? "out" : "dash"}|${groupKey}`;
  let entry = fxGroupUnionCache.get(fullKey);
  if (!entry) {
    if (fxGroupUnionCache.size >= 32) {
      const fk = fxGroupUnionCache.keys().next().value;
      fxGroupUnionCache.delete(fk);
    }
    entry = {
      maskSig: "",
      alphaMaskSig: "",
      maskCanvas: document.createElement("canvas"),
      maskAlphaCanvas: null,
      renderCanvas: document.createElement("canvas"),
      renderedAt: -1e9,
      usedShader: false,
      rw: 0,
      rh: 0,
    };
    fxGroupUnionCache.set(fullKey, entry);
  }

  const useAlphaMask = firstCfg.assetType === "mp4";
  const maskChanged = entry.maskSig !== maskSig;
  if (maskChanged) {
    // Downscale mask slightly for very large multi-stroke unions to keep texImage2D instant (<0.4ms!)
    const maxMaskDim = output ? 640 : 480;
    const mScale = Math.min(1, maxMaskDim / Math.max(bw, bh));
    const mw = Math.max(16, Math.round(bw * mScale));
    const mh = Math.max(16, Math.round(bh * mScale));
    if (entry.maskCanvas.width !== mw || entry.maskCanvas.height !== mh) {
      entry.maskCanvas.width = mw;
      entry.maskCanvas.height = mh;
    }
    const mc = entry.maskCanvas.getContext("2d");
    if (mc) {
      mc.save();
      if (useAlphaMask) {
        mc.clearRect(0, 0, mw, mh);
      } else {
        mc.fillStyle = "#000000";
        mc.fillRect(0, 0, mw, mh);
      }
      mc.scale(mScale, mScale);
      for (const sm of strokeMeta) {
        if (sm.isErase) {
          drawEraseStrokeIntoUnionMask(mc, sm.pts, bx, by, mw, mh, mScale, width, height, sm.brushPx, sm.cfg.hardness, useAlphaMask);
        } else {
          const relWeight = Math.max(0.15, Math.min(1, sm.cfg.opacity / Math.max(0.1, maxOpacity)));
          drawStrokeIntoUnionMask(mc, sm.pts, bx, by, width, height, sm.brushPx, sm.cfg.hardness, relWeight, useAlphaMask);
        }
      }
      mc.restore();
    }
    entry.maskSig = maskSig;
  }

  // Smart FPS cache: blood stains are nearly static (240ms), live fire/lightning/etc. run smoothly at ~60fps (15ms) with zero beat-aliasing!
  const isStaticFx = firstCfg.effect === "blood" && firstCfg.assetType !== "mp4";
  const minIntervalMs = (isStaticFx && entry.usedShader) ? 240 : 15;
  const maxRenderDim = output ? 640 : 448;
  const rScale = Math.min(1, maxRenderDim / Math.max(bw, bh));
  const rw = Math.max(16, Math.round(bw * rScale));
  const rh = Math.max(16, Math.round(bh * rScale));

  if (maskChanged || !entry.usedShader || entry.rw !== rw || entry.rh !== rh || (now - entry.renderedAt) >= minIntervalMs) {
    if (entry.renderCanvas.width !== rw || entry.renderCanvas.height !== rh) {
      entry.renderCanvas.width = rw;
      entry.renderCanvas.height = rh;
    }
    const ec = entry.renderCanvas.getContext("2d");
    if (ec) {
      const t = (now * 0.001) * Math.max(0.1, Number(firstCfg.speed) || 1);
      const intensity = Math.max(0.15, Math.min(2.0, Number(firstCfg.intensity) || 1.0));
      const rgb1 = hexToRgbTriplet(firstCfg.color, [255, 107, 26]);
      const rgb2 = hexToRgbTriplet(firstCfg.secondaryColor, [253, 224, 71]);

      ec.save();
      ec.clearRect(0, 0, rw, rh);
      const usedShader = firstCfg.assetType !== "mp4" && renderRealisticBrushShader(ec, {
        effect: firstCfg.effect || "fire",
        width: rw,
        height: rh,
        maxDim: maxRenderDim,
        offsetX: bx * rScale,
        offsetY: by * rScale,
        timeSec: t,
        intensity,
        brushPx: maxBrushPx * rScale,
        hardness: groupHardness,
        rgb1,
        rgb2,
        maskCanvas: entry.maskCanvas,
      });

      if (!usedShader) {
        // IMPORTANT: 2D `destination-in` compositing uses the ALPHA channel, whereas WebGL2 union
        // masks use white-on-opaque-black RGB (`alpha=255` across the entire bounding rect!).
        // Never pass an opaque luminance mask to `destination-in` (that causes the entire padded
        // rectangle to flash for ~1s while KHR_parallel_shader_compile finishes!).
        let alphaMask = entry.maskCanvas;
        if (!useAlphaMask) {
          if (!entry.maskAlphaCanvas) entry.maskAlphaCanvas = document.createElement("canvas");
          const amw = entry.maskCanvas.width;
          const amh = entry.maskCanvas.height;
          if (entry.alphaMaskSig !== entry.maskSig || entry.maskAlphaCanvas.width !== amw || entry.maskAlphaCanvas.height !== amh) {
            if (entry.maskAlphaCanvas.width !== amw || entry.maskAlphaCanvas.height !== amh) {
              entry.maskAlphaCanvas.width = amw;
              entry.maskAlphaCanvas.height = amh;
            }
            const amc = entry.maskAlphaCanvas.getContext("2d");
            if (amc) {
              const amScale = amw / Math.max(1, bw);
              amc.save();
              amc.clearRect(0, 0, amw, amh);
              amc.scale(amScale, amScale);
              for (const sm of strokeMeta) {
                if (sm.isErase) {
                  drawEraseStrokeIntoUnionMask(amc, sm.pts, bx, by, amw, amh, amScale, width, height, sm.brushPx, sm.cfg.hardness, true);
                } else {
                  const relWeight = Math.max(0.15, Math.min(1, sm.cfg.opacity / Math.max(0.1, maxOpacity)));
                  drawStrokeIntoUnionMask(amc, sm.pts, bx, by, width, height, sm.brushPx, sm.cfg.hardness, relWeight, true);
                }
              }
              amc.restore();
            }
            entry.alphaMaskSig = entry.maskSig;
          }
          alphaMask = entry.maskAlphaCanvas;
        }
        renderBrushEffectPattern(ec, rw, rh, firstCfg, now, bx * rScale, by * rScale);
        ec.globalCompositeOperation = "destination-in";
        ec.drawImage(alphaMask, 0, 0, alphaMask.width, alphaMask.height, 0, 0, rw, rh);
      }
      ec.restore();
      entry.usedShader = Boolean(usedShader || firstCfg.assetType === "mp4");
      entry.rw = rw;
      entry.rh = rh;
      entry.renderedAt = now;
    }
  }

  c.save();
  c.globalAlpha = Math.max(0.05, Math.min(1, maxOpacity * (firstCfg.enabled ? 1 : 0.35)));
  const validBlends = new Set(["screen", "lighter", "source-over", "multiply"]);
  c.globalCompositeOperation = validBlends.has(firstCfg.blendMode) ? firstCfg.blendMode : "source-over";
  c.drawImage(entry.renderCanvas, 0, 0, entry.rw, entry.rh, bx, by, bw, bh);
  c.restore();

  // Selection outline on Dashboard for whichever individual stroke is selected (so Erase/Move still show feedback!)
  if (!output && selectedObject?.kind === "stamp") {
    for (const sm of strokeMeta) {
      if (sm.isErase || sm.stamp.id !== selectedObject.id) continue;
      let sx0 = Infinity, sx1 = -Infinity, sy0 = Infinity, sy1 = -Infinity;
      for (const pt of sm.pts) {
        sx0 = Math.min(sx0, pt[0] * width);
        sx1 = Math.max(sx1, pt[0] * width);
        sy0 = Math.min(sy0, pt[1] * height);
        sy1 = Math.max(sy1, pt[1] * height);
      }
      const sp = sm.brushPx * 0.55;
      c.save();
      c.strokeStyle = "rgba(255, 255, 255, 0.9)";
      c.lineWidth = 2;
      c.setLineDash([6, 4]);
      c.strokeRect(sx0 - sp, sy0 - sp, (sx1 - sx0) + sp * 2, (sy1 - sy0) + sp * 2);
      c.restore();
    }
  }
}

function drawFxBrushStamp(c, stamp, width, height, now, output, isSelected) {
  drawFxBrushGroup(c, stamp.brushAnimId || stamp.id || "single", [stamp], width, height, now, output);
}

// Live preview helper for Settings -> Animations -> Brush tab (renders a smooth S-curve brush stroke)
function renderBrushEffectPreview(canvas, animDef, now = performance.now()) {
  if (!canvas || !animDef) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const w = canvas.width || 320;
  const h = canvas.height || 180;
  ctx.save();
  // Subtle dark slate grid backdrop so glow/opacity/blend modes read cleanly
  ctx.fillStyle = "#0b1120";
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = "rgba(148, 163, 184, 0.10)";
  ctx.lineWidth = 1;
  for (let x = 0; x < w; x += 24) {
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
  }
  for (let y = 0; y < h; y += 24) {
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
  }

  const demoPts = [
    [0.14, 0.64],
    [0.32, 0.32],
    [0.54, 0.62],
    [0.74, 0.36],
    [0.86, 0.50],
  ];
  const brushPx = Math.max(18, Math.min(h * 0.56, (Number(animDef.defaultBrushSizeIn) || 3) * 14));
  if (!fxBrushWorkOffscreen) fxBrushWorkOffscreen = document.createElement("canvas");
  if (fxBrushWorkOffscreen.width < w || fxBrushWorkOffscreen.height < h) {
    fxBrushWorkOffscreen.width = Math.max(fxBrushWorkOffscreen.width, w);
    fxBrushWorkOffscreen.height = Math.max(fxBrushWorkOffscreen.height, h);
  }
  const ec = fxBrushWorkOffscreen.getContext("2d");
  if (ec) {
    const fakeStamp = { id: `preview-${animDef.id || "fx"}-${Math.round(brushPx)}-${animDef.softEdge !== false ? 1 : 0}` };
    const maskCanvas = getOrBuildBrushMask(fakeStamp, demoPts, 0, 0, w, h, w, h, brushPx, animDef.softEdge !== false);
    const t = (now * 0.001) * Math.max(0.1, Number(animDef.speed) || 1);
    const intensity = Math.max(0.15, Math.min(2.0, Number(animDef.intensity) || 1.0));
    const rgb1 = hexToRgbTriplet(animDef.color, [255, 107, 26]);
    const rgb2 = hexToRgbTriplet(animDef.secondaryColor, [253, 224, 71]);

    ec.save();
    ec.clearRect(0, 0, w, h);
    ec.beginPath();
    ec.rect(0, 0, w, h);
    ec.clip();
    const usedShader = animDef.assetType !== "mp4" && renderRealisticBrushShader(ec, {
      effect: animDef.effect || "fire",
      width: w,
      height: h,
      offsetX: 0,
      offsetY: 0,
      timeSec: t,
      intensity,
      brushPx,
      rgb1,
      rgb2,
      maskCanvas,
    });
    if (!usedShader) {
      const alphaPreviewMask = getOrBuildBrushMask(fakeStamp, demoPts, 0, 0, w, h, w, h, brushPx, animDef.softEdge !== false, null, true);
      renderBrushEffectPattern(ec, w, h, animDef, now, 0, 0);
      ec.globalCompositeOperation = "destination-in";
      ec.drawImage(alphaPreviewMask, 0, 0);
    }
    ec.restore();

    ctx.globalAlpha = Math.max(0.05, Math.min(1, Number(animDef.opacity) || 0.9));
    const validBlends = new Set(["screen", "lighter", "source-over", "multiply"]);
    ctx.globalCompositeOperation = validBlends.has(animDef.blendMode) ? animDef.blendMode : "source-over";
    ctx.drawImage(fxBrushWorkOffscreen, 0, 0, w, h, 0, 0, w, h);
  }
  ctx.restore();
}

function drawStamp(c, stamp, width, height, masks, pendingLabels, output = false, now = performance.now()) {
  if (stamp.kind === "cutout") return;
  if (stamp.kind === "fx-brush") {
    const isSelected = !output && selectedObject?.kind === "stamp" && selectedObject.id === stamp.id;
    drawFxBrushStamp(c, stamp, width, height, now, output, isSelected);
    return;
  }
  const physicalSize = snapshot?.config?.physicalSize ?? null;
  const style = contrastStyle();
  const color = stamp.color || "#38bdf8";
  const strokeColor = stamp.strokeColor || color;
  const isSelected = !output && selectedObject?.kind === "stamp" && selectedObject.id === stamp.id;

  c.save();
  if (stamp.kind === "freehand" && Array.isArray(stamp.points) && stamp.points.length >= 2) {
    const pts = stamp.points;
    const strokeW = (stamp.strokeWidth ?? 4) * style.strokeWidthScale;
    const tracePath = () => {
      c.beginPath();
      c.moveTo(pts[0][0] * width, pts[0][1] * height);
      for (let i = 1; i < pts.length - 1; i++) {
        const mx = ((pts[i][0] + pts[i + 1][0]) * 0.5) * width;
        const my = ((pts[i][1] + pts[i + 1][1]) * 0.5) * height;
        c.quadraticCurveTo(pts[i][0] * width, pts[i][1] * height, mx, my);
      }
      const last = pts[pts.length - 1];
      c.lineTo(last[0] * width, last[1] * height);
    };
    c.lineCap = "round";
    c.lineJoin = "round";
    if (isSelected) {
      tracePath();
      c.strokeStyle = "rgba(255, 255, 255, 0.9)";
      c.lineWidth = strokeW + 5;
      c.stroke();
    }
    tracePath();
    c.strokeStyle = strokeColor;
    c.lineWidth = strokeW;
    c.globalAlpha = Number.isFinite(Number(stamp.strokeOpacity)) ? Math.max(0.1, Math.min(1, Number(stamp.strokeOpacity))) : 0.95;
    c.stroke();
  } else if (stamp.kind === "note") {
    const [cx, cy] = [stamp.center[0] * width, stamp.center[1] * height];
    if (isSelected) {
      c.strokeStyle = "rgba(255, 255, 255, 0.92)";
      c.lineWidth = 3;
      c.beginPath();
      c.arc(cx, cy, 12, 0, Math.PI * 2);
      c.stroke();
    }
    c.fillStyle = color;
    c.strokeStyle = "#ffffff";
    c.lineWidth = 2;
    c.beginPath();
    c.arc(cx, cy, 6.5, 0, Math.PI * 2);
    c.fill();
    c.stroke();
  } else if (stamp.kind === "arrow" && stamp.target) {
    const [x1, y1] = [stamp.center[0] * width, stamp.center[1] * height];
    const [x2, y2] = [stamp.target[0] * width, stamp.target[1] * height];
    const angle = Math.atan2(y2 - y1, x2 - x1);
    if (isSelected) {
      c.strokeStyle = "rgba(255, 255, 255, 0.85)";
      c.lineWidth = 7.5 * style.strokeWidthScale;
      c.beginPath();
      c.moveTo(x1, y1);
      c.lineTo(x2, y2);
      c.stroke();
    }
    c.strokeStyle = strokeColor;
    c.fillStyle = strokeColor;
    c.lineWidth = 3.5 * style.strokeWidthScale;
    c.beginPath();
    c.moveTo(x1, y1);
    c.lineTo(x2, y2);
    c.stroke();
    const head = 16;
    c.beginPath();
    c.moveTo(x2, y2);
    c.lineTo(x2 - head * Math.cos(angle - 0.45), y2 - head * Math.sin(angle - 0.45));
    c.lineTo(x2 - head * Math.cos(angle + 0.45), y2 - head * Math.sin(angle + 0.45));
    c.closePath();
    c.fill();
  } else {
    const shapeKind = stamp.kind === "effect" ? "circle" : stamp.kind;
    const poly = generateParametricPolygon({ ...stamp, kind: shapeKind }, stamp.center, physicalSize, stamp.rotationDeg ?? 0);
    if (poly.length >= 3) {
      if (isSelected) {
        drawPolygonPath(c, poly, width, height);
        c.strokeStyle = "rgba(255, 255, 255, 0.92)";
        c.lineWidth = (stamp.strokeWidth ?? 2.5) * style.strokeWidthScale + 4.5;
        c.setLineDash([7, 5]);
        c.stroke();
        c.setLineDash([]);
      }
      drawPolygonPath(c, poly, width, height);
      c.fillStyle = color;
      c.globalAlpha = (stamp.fillOpacity ?? 0.18) * style.fillAlphaScale * (isSelected ? 1.35 : 1);
      c.fill();
      c.globalAlpha = 0.94;
      c.strokeStyle = strokeColor;
      c.lineWidth = (stamp.strokeWidth ?? 2.5) * style.strokeWidthScale;
      if (stamp.dashed) c.setLineDash([9, 6]);
      c.stroke();

      if (stamp.kind === "ring" && stamp.innerRadius > 0 && physicalSize) {
        const innerPoly = generateParametricPolygon({ ...stamp, kind: "circle", radius: stamp.innerRadius }, stamp.center, physicalSize, 0);
        drawPolygonPath(c, innerPoly, width, height);
        c.setLineDash([]);
        c.stroke();
      }
      if (isSelected && stamp.center) {
        c.setLineDash([]);
        c.fillStyle = "#ffffff";
        c.strokeStyle = strokeColor;
        c.lineWidth = 2;
        c.beginPath();
        c.arc(stamp.center[0] * width, stamp.center[1] * height, 5.5, 0, Math.PI * 2);
        c.fill();
        c.stroke();
      }
    }
  }
  c.restore();

  const label = stamp.trackingStatus === "occluded"
    ? `${stamp.label || "Marker"} (Occluded)`
    : stamp.label;
  if (label && stamp.center && stamp.kind !== "freehand" && stamp.kind !== "fx-brush") {
    let labelPt = stamp.center;
    if (stamp.kind === "note") {
      labelPt = [stamp.center[0], Math.max(0.035, stamp.center[1] - 24 / Math.max(200, height))];
    } else if ((stamp.kind === "circle" || stamp.kind === "ring") && physicalSize) {
      const rVal = stamp.kind === "ring" ? (stamp.outerRadius ?? stamp.radius ?? 0) : (stamp.radius ?? 0);
      const rIn = toUnit(rVal, stamp.unit ?? "in", "in");
      if (rIn >= 1.5) {
        const rY = unitToBoard(rVal, "y", physicalSize, stamp.unit ?? "in");
        labelPt = [stamp.center[0], Math.max(0.035, stamp.center[1] - rY)];
      }
    } else if (stamp.kind === "cone" && physicalSize) {
      const rotRad = ((stamp.rotationDeg ?? 0) * Math.PI) / 180;
      const distVal = (stamp.length ?? 8) * 0.62;
      const dx = Math.cos(rotRad) * unitToBoard(distVal, "x", physicalSize, stamp.unit ?? "in");
      const dy = Math.sin(rotRad) * unitToBoard(distVal, "y", physicalSize, stamp.unit ?? "in");
      labelPt = [
        Math.max(0.04, Math.min(0.96, stamp.center[0] + dx)),
        Math.max(0.04, Math.min(0.96, stamp.center[1] + dy)),
      ];
    }
    pendingLabels.push({ text: label, point: labelPt, borderColor: isSelected ? "#ffffff" : strokeColor });
  }
}

function drawRuler(c, ruler, width, height, masks, pendingLabels, output = false) {
  const physicalSize = snapshot?.config?.physicalSize ?? null;
  const style = contrastStyle();
  const [x1, y1] = [ruler.start[0] * width, ruler.start[1] * height];
  const [x2, y2] = [ruler.end[0] * width, ruler.end[1] * height];
  const dist = measureBoardDistance(ruler.start, ruler.end, physicalSize, ruler.unit);
  const los = ruler.checkLoS && masks?.losBlockers?.length
    ? check2dLineOfSight(ruler.start, ruler.end, masks.losBlockers)
    : null;
  const isSelected = !output && selectedObject?.kind === "ruler" && selectedObject.id === ruler.id;

  let lineColor = ruler.color || "#38bdf8";
  if (los && !los.clear) lineColor = "#ef4444";

  c.save();
  if (isSelected) {
    c.strokeStyle = "rgba(255, 255, 255, 0.9)";
    c.lineWidth = 7.5 * style.strokeWidthScale;
    c.lineCap = "round";
    c.beginPath();
    c.moveTo(x1, y1);
    c.lineTo(x2, y2);
    c.stroke();
  }
  c.strokeStyle = lineColor;
  c.lineWidth = 3 * style.strokeWidthScale;
  c.beginPath();
  c.moveTo(x1, y1);
  c.lineTo(x2, y2);
  c.stroke();

  // Endpoints
  c.fillStyle = isSelected ? "#ffffff" : lineColor;
  c.strokeStyle = lineColor;
  c.lineWidth = 2;
  for (const [px, py] of [[x1, y1], [x2, y2]]) {
    c.beginPath();
    c.arc(px, py, isSelected ? 6.5 : 5, 0, Math.PI * 2);
    c.fill();
    if (isSelected) c.stroke();
  }

  // Optional range band tick marks along the line (e.g. 6", 12", 18", 24")
  if (physicalSize && dist.distance > 0.01 && Array.isArray(ruler.rangeBands)) {
    const angle = Math.atan2(y2 - y1, x2 - x1);
    const nx = -Math.sin(angle) * 7;
    const ny = Math.cos(angle) * 7;
    c.lineWidth = 2;
    for (const band of ruler.rangeBands) {
      if (band >= dist.distance) break;
      const t = band / dist.distance;
      const bx = x1 + (x2 - x1) * t;
      const by = y1 + (y2 - y1) * t;
      c.beginPath();
      c.moveTo(bx - nx, by - ny);
      c.lineTo(bx + nx, by + ny);
      c.stroke();
    }
  }
  c.restore();

  const mid = [(ruler.start[0] + ruler.end[0]) / 2, (ruler.start[1] + ruler.end[1]) / 2];
  const distText = formatDistance(dist.distance, dist.unit, 1);
  const losTag = los ? (los.clear ? " · LoS CLEAR" : " · LoS BLOCKED") : "";
  const fullLabel = `${ruler.label ? `${ruler.label} · ` : ""}${distText}${losTag}`;
  pendingLabels.push({ text: fullLabel, point: mid, borderColor: lineColor });
}

function drawHighlight(c, hl, width, height, now, pendingLabels) {
  const physicalSize = snapshot?.config?.physicalSize ?? null;
  const pulse = hl.pulse !== false ? (0.65 + 0.35 * Math.sin(now / 260)) : 1;
  c.save();
  c.strokeStyle = hl.color || "#f59e0b";
  c.fillStyle = hl.color || "#f59e0b";
  c.lineWidth = 3.5;

  if (hl.kind === "polygon" && hl.polygon?.length >= 3) {
    drawPolygonPath(c, hl.polygon, width, height);
    c.globalAlpha = 0.2 * pulse;
    c.fill();
    c.globalAlpha = 0.95 * pulse;
    c.stroke();
    if (hl.label) {
      const cx = hl.polygon.reduce((s, p) => s + p[0], 0) / hl.polygon.length;
      const cy = hl.polygon.reduce((s, p) => s + p[1], 0) / hl.polygon.length;
      pendingLabels.push({ text: hl.label, point: [cx, cy], borderColor: hl.color });
    }
  } else if (hl.kind === "arrow" && hl.from && hl.to) {
    const [x1, y1] = [hl.from[0] * width, hl.from[1] * height];
    const [x2, y2] = [hl.to[0] * width, hl.to[1] * height];
    const angle = Math.atan2(y2 - y1, x2 - x1);
    c.globalAlpha = 0.95 * pulse;
    c.lineWidth = 4;
    c.beginPath();
    c.moveTo(x1, y1);
    c.lineTo(x2, y2);
    c.stroke();
    const head = 18;
    c.beginPath();
    c.moveTo(x2, y2);
    c.lineTo(x2 - head * Math.cos(angle - 0.45), y2 - head * Math.sin(angle - 0.45));
    c.lineTo(x2 - head * Math.cos(angle + 0.45), y2 - head * Math.sin(angle + 0.45));
    c.closePath();
    c.fill();
    if (hl.label) {
      pendingLabels.push({ text: hl.label, point: [(hl.from[0] + hl.to[0]) / 2, (hl.from[1] + hl.to[1]) / 2], borderColor: hl.color });
    }
  } else if (hl.center) {
    const poly = generateParametricPolygon({ kind: "circle", radius: hl.radius ?? 2, unit: hl.unit ?? "in" }, hl.center, physicalSize, 0);
    drawPolygonPath(c, poly, width, height);
    c.globalAlpha = (hl.kind === "ring" ? 0.08 : 0.2) * pulse;
    c.fill();
    c.globalAlpha = 0.95 * pulse;
    c.stroke();
    if (hl.label) pendingLabels.push({ text: hl.label, point: hl.center, borderColor: hl.color });
  }
  c.restore();
}

// Punch out 3D projector-occluded regions (from 2.5D terrain shadows AND/OR Structured-Light scan)
// so floor-plane animations/grids/auras NEVER bleed onto 3D building walls or roofs!
function applyProjectorOcclusionMask(targetCtx, width, height, masks, output) {
  const opts = snapshot?.config?.occlusionOptions;
  if (opts && opts.maskFloorBy3dTerrain === false) return;
  const polys = masks?.projectorOcclusionPolygons ?? [];
  const scannedGrid = masks?.scannedMask?.projectorGrid;
  if (!polys.length && !scannedGrid?.cells?.length) return;

  targetCtx.save();
  // On projector output, punch out occluded pixels to pure black (#000000); on dashboard preview,
  // darken gently only if shadow preview is turned on so the operator still sees the full table.
  if (output) {
    targetCtx.globalCompositeOperation = "destination-out";
    targetCtx.fillStyle = "#000000";
  } else if (opts?.showShadowsOnDashboard) {
    targetCtx.fillStyle = "rgba(15, 23, 42, 0.45)";
  } else {
    targetCtx.restore();
    return;
  }

  for (const poly of polys) {
    drawPolygonPath(targetCtx, poly, width, height);
    targetCtx.fill();
  }
  if (scannedGrid?.cells?.length && scannedGrid.cols > 0 && scannedGrid.rows > 0) {
    const cw = width / scannedGrid.cols;
    const ch = height / scannedGrid.rows;
    for (let i = 0; i < scannedGrid.cells.length; i++) {
      if (!scannedGrid.cells[i]) continue;
      const col = i % scannedGrid.cols;
      const row = Math.floor(i / scannedGrid.cols);
      targetCtx.fillRect(col * cw, row * ch, cw + 0.5, ch + 0.5);
    }
  }
  targetCtx.restore();
}

function drawCameraBlindSpotsPreview(c, width, height, masks) {
  if (!snapshot?.config?.occlusionOptions?.showBlindSpotsOnDashboard) return;
  const polys = masks?.cameraBlindSpotPolygons ?? [];
  const scanned = masks?.scannedMask?.cameraBlindSpotGrid;
  if (!polys.length && !scanned?.cells?.length) return;
  c.save();
  c.fillStyle = "rgba(245, 158, 11, 0.16)";
  c.strokeStyle = "rgba(245, 158, 11, 0.55)";
  c.setLineDash([5, 5]);
  c.lineWidth = 1.4;
  for (const poly of polys) {
    drawPolygonPath(c, poly, width, height);
    c.fill();
    c.stroke();
  }
  if (scanned?.cells?.length && scanned.cols > 0 && scanned.rows > 0) {
    const cw = width / scanned.cols;
    const ch = height / scanned.rows;
    for (let i = 0; i < scanned.cells.length; i++) {
      if (!scanned.cells[i]) continue;
      const col = i % scanned.cols;
      const row = Math.floor(i / scanned.cols);
      c.fillRect(col * cw, row * ch, cw, ch);
    }
  }
  c.restore();
}

// ---------------------------------------------------------------------------
// Object-Centric Wargame Overlays: Terrain, Figures, Facing Arrows, LoS, 9" Screen & Tactical FX
// ---------------------------------------------------------------------------

function drawTerrainObjects(c, width, height, output, pendingLabels) {
  const terrains = snapshot?.terrainObjects ?? [];
  if (!terrains.length) return;
  const los = snapshot?.activeLosCheck;
  const blockingSet = new Set(los?.blockingTerrainIds ?? []);
  const coverSet = new Set(los?.coverTerrainIds ?? []);

  for (const t of terrains) {
    if (!Array.isArray(t.polygon) || t.polygon.length < 3) continue;
    const isBlocking = blockingSet.has(t.id);
    const isCover = coverSet.has(t.id);
    const isSelected = !output && selectedObject?.kind === "terrain" && selectedObject?.id === t.id;

    // On projector output, only highlight terrain when it actively blocks or grants cover in a LoS check!
    if (output && !isBlocking && !isCover) continue;

    const stroke = isBlocking ? "#ef4444" : isCover ? "#f59e0b" : isSelected ? "#32d3a3" : (t.color || "#f59e0b");
    c.save();
    drawPolygonPath(c, t.polygon, width, height);
    c.fillStyle = stroke;
    c.globalAlpha = output ? 0.16 : (isSelected ? 0.28 : 0.17);
    c.fill();
    c.globalAlpha = output ? 0.92 : 0.9;
    c.strokeStyle = stroke;
    c.lineWidth = isSelected || isBlocking || isCover ? 3 : 2;
    if (t.kind === "difficult") c.setLineDash([7, 5]);
    c.stroke();
    c.restore();

    if (!output || isBlocking || isCover) {
      const hTag = t.height > 0 ? ` · ${formatDistance(t.height, t.unit || "in", 0)}` : "";
      const roleTag = isBlocking ? " · BLOCKS LoS" : isCover ? " · COVER" : ` · ${t.kind}`;
      pendingLabels.push({ text: `${t.name}${hTag}${roleTag}`, point: t.center, borderColor: stroke });
    }
  }
}

// Unified 9" Deep-Strike / Reserve Screening around ALL figures of a team (seamless union via offscreen alpha!)
function drawTeamScreenOverlay(c, width, height) {
  const screen = snapshot?.teamScreenActive;
  if (!screen?.team) return;
  const figures = (snapshot?.figureObjects ?? []).filter(f => f.team === screen.team);
  if (!figures.length) return;
  const size = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };
  const color = TEAM_COLORS[screen.team] ?? "#f43f5e";

  if (!screenOffscreen || screenOffscreen.width !== width || screenOffscreen.height !== height) {
    screenOffscreen = document.createElement("canvas");
    screenOffscreen.width = width;
    screenOffscreen.height = height;
  }
  const sc = screenOffscreen.getContext("2d");
  if (!sc) return;
  sc.clearRect(0, 0, width, height);
  sc.fillStyle = color;

  const polys = figures.map(fig => {
    const baseInUnit = toUnit(fig.baseRadius ?? 0.63, fig.baseUnit ?? "in", screen.unit || size.unit);
    return generateParametricPolygon(
      { kind: "circle", radius: baseInUnit + (screen.radius ?? 9), unit: screen.unit || size.unit },
      fig.position,
      size,
      0,
    );
  });

  // Paint solid union fill on offscreen canvas, then composite ONCE at clean uniform opacity!
  for (const poly of polys) {
    drawPolygonPath(sc, poly, width, height);
    sc.fill();
  }
  c.save();
  c.globalAlpha = 0.20;
  c.drawImage(screenOffscreen, 0, 0);
  c.globalAlpha = 0.85;
  c.strokeStyle = color;
  c.lineWidth = 2.2;
  c.setLineDash([10, 6]);
  for (const poly of polys) {
    drawPolygonPath(c, poly, width, height);
    c.stroke();
  }
  c.restore();
}

function drawFigureFloorZones(c, width, height) {
  const figures = snapshot?.figureObjects ?? [];
  if (!figures.length) return;
  const size = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };
  const style = contrastStyle();

  for (const fig of figures) {
    const baseInBoard = toUnit(fig.baseRadius ?? 0.63, fig.baseUnit ?? "in", size.unit);
    const rings = [];
    if (fig.showMoveRing && fig.moveRange > 0) {
      rings.push({ r: baseInBoard + fig.moveRange, color: "#32d3a3", dash: [8, 5], alpha: 0.14 });
    }
    if (fig.showScreenRing && (fig.screenRange ?? 9) > 0) {
      rings.push({ r: baseInBoard + (fig.screenRange ?? 9), color: "#f59e0b", dash: [10, 6], alpha: 0.13 });
    }
    if (fig.showWeaponRing && fig.weaponRange > 0) {
      rings.push({ r: baseInBoard + fig.weaponRange, color: fig.color || "#38bdf8", dash: [12, 6], alpha: 0.08 });
    }
    if (fig.showAuraRing && fig.auraRange > 0) {
      rings.push({ r: baseInBoard + fig.auraRange, color: "#a855f7", dash: [5, 5], alpha: 0.12 });
    }
    for (const ring of rings) {
      const poly = generateParametricPolygon({ kind: "circle", radius: ring.r, unit: size.unit }, fig.position, size, 0);
      c.save();
      drawPolygonPath(c, poly, width, height);
      c.fillStyle = ring.color;
      c.globalAlpha = ring.alpha * style.fillAlphaScale;
      c.fill();
      c.globalAlpha = 0.9;
      c.strokeStyle = ring.color;
      c.lineWidth = 2.4 * style.strokeWidthScale;
      c.setLineDash(ring.dash);
      c.stroke();
      c.restore();
    }
    if (fig.showFacingArc) {
      const cone = buildFigureFacingConePolygon(fig, size);
      if (cone.length >= 3) {
        c.save();
        drawPolygonPath(c, cone, width, height);
        c.fillStyle = "#f97316";
        c.globalAlpha = 0.22 * style.fillAlphaScale;
        c.fill();
        c.globalAlpha = 0.92;
        c.strokeStyle = "#fb923c";
        c.lineWidth = 2.5 * style.strokeWidthScale;
        c.stroke();
        c.restore();
      }
    }
  }
}

function drawFigureMarkersAndFacing(c, width, height, output, pendingLabels) {
  const figures = snapshot?.figureObjects ?? [];
  if (!figures.length) return;
  const size = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };
  const los = snapshot?.activeLosCheck;

  for (const fig of figures) {
    const isSelected = selectedObject?.kind === "figure" && selectedObject?.id === fig.id;
    const isSnapTarget = !output && snapTargetFigureId === fig.id;
    const isLosParticipant = los && (los.fromFigureId === fig.id || los.toFigureId === fig.id);
    if (output && !isSelected && !isLosParticipant && !fig.showMoveRing && !fig.showScreenRing && !fig.showWeaponRing && !fig.showAuraRing && !fig.showFacingArc) {
      continue;
    }

    const cx = fig.position[0] * width;
    const cy = fig.position[1] * height;
    const rx = Math.max(10, unitToBoard(fig.baseRadius ?? 0.63, "x", size, fig.baseUnit ?? "in") * width);
    const ry = Math.max(10, unitToBoard(fig.baseRadius ?? 0.63, "y", size, fig.baseUnit ?? "in") * height);
    const baseColor = fig.color || TEAM_COLORS[fig.team] || "#38bdf8";
    const liveFacing = (pendingFrontPreview && pendingFrontPreview.figureId === fig.id)
      ? pendingFrontPreview.facingDeg
      : (fig.facingDeg ?? 0);
    const angleRad = (liveFacing * Math.PI) / 180;

    c.save();
    // Base ring
    c.beginPath();
    c.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    if (!output) {
      c.fillStyle = baseColor;
      c.globalAlpha = fig.trackingStatus === "occluded" ? 0.14 : 0.26;
      c.fill();
    }
    c.globalAlpha = 0.96;
    c.strokeStyle = isSnapTarget ? "#22d3ee" : (isSelected ? "#32d3a3" : baseColor);
    c.lineWidth = (isSelected || isSnapTarget) ? 3.5 : 2.4;
    if (fig.trackingStatus === "occluded") c.setLineDash([5, 4]);
    c.stroke();
    c.setLineDash([]);

    // Selection or Measure-Snap halo
    if (isSelected || isSnapTarget) {
      c.beginPath();
      c.ellipse(cx, cy, rx + 5, ry + 5, 0, 0, Math.PI * 2);
      c.strokeStyle = isSnapTarget ? "rgba(34, 211, 238, 0.85)" : "rgba(50, 211, 163, 0.55)";
      c.lineWidth = isSnapTarget ? 2.5 : 2;
      c.stroke();
    }

    // Crisp directional facing chevron (plus interactive draggable Front handle when selected on Dashboard!)
    const tipDistX = rx + (isSelected && !output ? 16 : 9);
    const tipDistY = ry + (isSelected && !output ? 16 : 9);
    const tipX = cx + Math.cos(angleRad) * tipDistX;
    const tipY = cy + Math.sin(angleRad) * tipDistY;
    const backLen = isSelected && !output ? 12 : 9;
    c.fillStyle = isSelected ? "#32d3a3" : baseColor;
    c.beginPath();
    c.moveTo(tipX, tipY);
    c.lineTo(tipX - backLen * Math.cos(angleRad - 0.55), tipY - backLen * Math.sin(angleRad - 0.55));
    c.lineTo(tipX - backLen * Math.cos(angleRad + 0.55), tipY - backLen * Math.sin(angleRad + 0.55));
    c.closePath();
    c.fill();

    if (isSelected && !output) {
      // Subtle stem + bright draggable Front handle ring so users can drag "Vorne" right on the board!
      c.strokeStyle = "#ecfdf5";
      c.lineWidth = 2;
      c.beginPath();
      c.moveTo(cx + Math.cos(angleRad) * rx, cy + Math.sin(angleRad) * ry);
      c.lineTo(tipX, tipY);
      c.stroke();
      c.beginPath();
      c.arc(tipX, tipY, 5.5, 0, Math.PI * 2);
      c.fillStyle = fig.facingLockedByUser ? "#32d3a3" : "#ffffff";
      c.fill();
      c.strokeStyle = "#064e3b";
      c.lineWidth = 1.6;
      c.stroke();
    }

    if (pendingFrontPreview && pendingFrontPreview.figureId === fig.id && !output) {
      const guideLen = Math.max(rx, ry) + 46;
      c.strokeStyle = "#32d3a3";
      c.lineWidth = 2.5;
      c.setLineDash([6, 4]);
      c.beginPath();
      c.moveTo(cx, cy);
      c.lineTo(cx + Math.cos(angleRad) * guideLen, cy + Math.sin(angleRad) * guideLen);
      c.stroke();
      c.setLineDash([]);
    }
    c.restore();

    if (!output) {
      const occTag = fig.trackingStatus === "occluded" ? " (Occluded)" : "";
      pendingLabels.push({
        text: `${fig.name}${occTag}`,
        point: [fig.position[0], Math.max(0.03, fig.position[1] - (ry + 14) / height)],
        borderColor: isSelected ? "#32d3a3" : baseColor,
      });
    }
  }
}

function drawActiveLosCheck(c, width, height, pendingLabels) {
  const los = snapshot?.activeLosCheck;
  if (!los?.start || !los?.end) return;
  const [x1, y1] = [los.start[0] * width, los.start[1] * height];
  const [x2, y2] = [los.end[0] * width, los.end[1] * height];
  const hit = los.status === "blocked" && los.hitPoint
    ? [los.hitPoint[0] * width, los.hitPoint[1] * height]
    : null;
  const color = los.color || (los.status === "blocked" ? "#ef4444" : los.status === "cover" ? "#f59e0b" : "#22c55e");

  c.save();
  if (hit) {
    // Solid beam to blocking wall, faint dashed remainder beyond wall
    c.strokeStyle = color;
    c.lineWidth = 4;
    c.beginPath();
    c.moveTo(x1, y1);
    c.lineTo(hit[0], hit[1]);
    c.stroke();

    c.globalAlpha = 0.35;
    c.lineWidth = 2;
    c.setLineDash([6, 6]);
    c.beginPath();
    c.moveTo(hit[0], hit[1]);
    c.lineTo(x2, y2);
    c.stroke();
    c.setLineDash([]);
    c.globalAlpha = 1;

    // Bold impact X at blocking wall
    const r = 9;
    c.lineWidth = 3.5;
    c.beginPath();
    c.moveTo(hit[0] - r, hit[1] - r); c.lineTo(hit[0] + r, hit[1] + r);
    c.moveTo(hit[0] + r, hit[1] - r); c.lineTo(hit[0] - r, hit[1] + r);
    c.stroke();
  } else {
    c.strokeStyle = color;
    c.lineWidth = 4;
    if (los.status === "cover") c.setLineDash([12, 6]);
    c.beginPath();
    c.moveTo(x1, y1);
    c.lineTo(x2, y2);
    c.stroke();
  }
  c.restore();

  const statusTag = los.status === "blocked" ? "BLOCKED" : los.status === "cover" ? "COVER" : "LoS CLEAR";
  const mid = [(los.start[0] + los.end[0]) / 2, (los.start[1] + los.end[1]) / 2];
  pendingLabels.push({
    text: `${formatDistance(los.distance, los.unit, 1)} · ${statusTag}`,
    point: mid,
    borderColor: color,
  });
}

function drawTacticalFx(c, width, height) {
  const list = snapshot?.tacticalFx ?? [];
  if (!list.length) return;
  const wallNow = Date.now();
  const size = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };

  for (const fx of list) {
    const duration = Math.max(200, (fx.expiresAt ?? wallNow) - (fx.createdAt ?? wallNow));
    const t = (wallNow - (fx.createdAt ?? wallNow)) / duration;
    if (t < 0 || t > 1) continue;

    c.save();
    if (fx.kind === "flamer") {
      const cone = generateParametricPolygon(
        { kind: "cone", radius: fx.range ?? 10, angleDeg: fx.spreadDeg ?? 45, unit: fx.unit || size.unit },
        fx.from,
        size,
        fx.facingDeg ?? 0,
      );
      if (cone.length >= 3) {
        const flicker = 0.78 + 0.22 * Math.sin(wallNow / 55);
        const fade = t < 0.8 ? 1 : (1 - t) / 0.2;
        drawPolygonPath(c, cone, width, height);
        c.fillStyle = "#f97316";
        c.globalAlpha = 0.45 * flicker * fade;
        c.fill();
        c.strokeStyle = "#fde047";
        c.lineWidth = 3;
        c.globalAlpha = 0.9 * flicker * fade;
        c.stroke();
      }
    } else if (fx.kind === "explosion") {
      const center = fx.to ?? fx.from;
      const cx = center[0] * width;
      const cy = center[1] * height;
      const maxR = Math.max(28, unitToBoard(fx.range ?? 3, "x", size, fx.unit || size.unit) * width);
      const r = maxR * Math.min(1, t * 1.4);
      const fade = Math.max(0, 1 - t);
      c.beginPath();
      c.arc(cx, cy, r, 0, Math.PI * 2);
      c.fillStyle = "#f97316";
      c.globalAlpha = 0.42 * fade;
      c.fill();
      c.strokeStyle = "#fde047";
      c.lineWidth = 4;
      c.globalAlpha = 0.95 * fade;
      c.stroke();
    } else {
      // Animated "shot" / "laser" from attacker to target (or wall impact point if blocked!)
      const dest = fx.blocked && fx.hitPoint ? fx.hitPoint : (fx.to ?? fx.from);
      const [x1, y1] = [fx.from[0] * width, fx.from[1] * height];
      const [x2, y2] = [dest[0] * width, dest[1] * height];
      const beamColor = fx.color || "#38bdf8";
      const fade = t < 0.65 ? 1 : Math.max(0, (1 - t) / 0.35);

      // Outer laser glow + white core
      const headT = Math.min(1, t * 2.4);
      const bx = x1 + (x2 - x1) * headT;
      const by = y1 + (y2 - y1) * headT;

      c.lineCap = "round";
      c.strokeStyle = beamColor;
      c.lineWidth = 8;
      c.globalAlpha = 0.42 * fade;
      c.beginPath();
      c.moveTo(x1, y1);
      c.lineTo(bx, by);
      c.stroke();

      c.strokeStyle = "#ffffff";
      c.lineWidth = 2.6;
      c.globalAlpha = 0.95 * fade;
      c.beginPath();
      c.moveTo(x1, y1);
      c.lineTo(bx, by);
      c.stroke();

      // Muzzle flash at attacker
      if (t < 0.35) {
        c.fillStyle = "#fef08a";
        c.globalAlpha = (1 - t / 0.35) * 0.9;
        c.beginPath();
        c.arc(x1, y1, 14 * (1 - t / 0.35) + 4, 0, Math.PI * 2);
        c.fill();
      }
      // Impact burst once bolt hits target/wall
      if (headT >= 0.95) {
        const impT = Math.min(1, (t - 0.38) / 0.62);
        const burstR = 8 + impT * 30;
        c.strokeStyle = fx.blocked ? "#ef4444" : "#fde047";
        c.lineWidth = 3.5;
        c.globalAlpha = Math.max(0, 1 - impT);
        c.beginPath();
        c.arc(x2, y2, burstR, 0, Math.PI * 2);
        c.stroke();
      }
    }
    c.restore();
  }
}

// Clip all rendered floor/surface/overlay content strictly to the calibrated non-rectangular table contour
// on projector output so zero light spills off round, oval, or polygonal tables onto the floor.
function applyTableShapeMaskAndGuide(c, width, height, output) {
  const tableShape = snapshot?.config?.surface?.tableShape;
  if (!tableShape || tableShape.fitMode !== "table-shape") return;
  const contour = tableShape.contour;
  if (!Array.isArray(contour) || contour.length < 3) return;

  if (output) {
    c.save();
    c.globalCompositeOperation = "destination-in";
    c.fillStyle = "#ffffff";
    drawPolygonPath(c, contour, width, height);
    c.fill();
    c.restore();
    return;
  }

  // Dashboard guide: crisp subtle dashed rim showing the exact calibrated table edge.
  c.save();
  drawPolygonPath(c, contour, width, height);
  c.strokeStyle = "rgba(50, 211, 163, 0.72)";
  c.lineWidth = 2;
  c.setLineDash([8, 6]);
  c.stroke();
  c.restore();
}

function drawProjectedScaleMeasureBar(c, width, height, sc, fallbackAspect = 1.5) {
  const barSpan = Number.isFinite(Number(sc?.barSpan)) ? Math.max(0.10, Math.min(0.80, Number(sc.barSpan))) : 0.30;
  const unit = sc?.unit || snapshot?.config?.physicalSize?.unit || "in";
  const physW = Number(sc?.width) > 0 ? Number(sc.width) : (Number(snapshot?.config?.physicalSize?.width) || 44);
  const physH = Number(sc?.height) > 0
    ? Number(sc.height)
    : (fallbackAspect > 0.2 ? physW / fallbackAspect : (Number(snapshot?.config?.physicalSize?.height) || 30));
  const spotlight = sc?.spotlight === true;
  const barLen = physW * barSpan;
  const barY = height * (spotlight ? 0.56 : 0.64);
  const barX0 = width * (0.5 - barSpan * 0.5);
  const barX1 = width * (0.5 + barSpan * 0.5);
  const capH = Math.max(14, Math.min(34, height * (spotlight ? 0.042 : 0.028)));
  const tickH = capH * 0.55;

  c.save();
  // Dark high-contrast halo behind the cyan bar so it stays razor-sharp even on bright white tables
  c.strokeStyle = "rgba(8, 12, 20, 0.80)";
  c.lineWidth = Math.max(6, Math.min(width, height) * (spotlight ? 0.0095 : 0.007));
  c.lineCap = "round";
  c.beginPath();
  c.moveTo(barX0, barY);
  c.lineTo(barX1, barY);
  c.moveTo(barX0, barY - capH);
  c.lineTo(barX0, barY + capH);
  c.moveTo(barX1, barY - capH);
  c.lineTo(barX1, barY + capH);
  c.stroke();

  // Bright cyan calibration ruler bar
  c.strokeStyle = "#22d3ee";
  c.lineWidth = Math.max(3, Math.min(width, height) * (spotlight ? 0.005 : 0.0036));
  c.beginPath();
  c.moveTo(barX0, barY);
  c.lineTo(barX1, barY);
  c.moveTo(barX0, barY - capH);
  c.lineTo(barX0, barY + capH);
  c.moveTo(barX1, barY - capH);
  c.lineTo(barX1, barY + capH);
  for (const frac of [0.25, 0.5, 0.75]) {
    const tx = barX0 + (barX1 - barX0) * frac;
    const th = frac === 0.5 ? tickH * 1.25 : tickH * 0.85;
    c.moveTo(tx, barY - th);
    c.lineTo(tx, barY + th);
  }
  c.stroke();
  c.restore();

  const barText = spotlight
    ? `MEASURE THIS BAR: ${formatDistance(barLen, unit, 1)}  (tape measure end-to-end)`
    : `SCALE CHECK BAR: ${formatDistance(barLen, unit, 1)}`;
  drawPillLabel(c, barText, [0.5, spotlight ? 0.47 : 0.57], width, height, {
    color: "#ecfeff",
    borderColor: "#22d3ee",
    smartClamp: false,
    fontSize: spotlight ? 16 : 14,
  });
  const tableDimText = `TABLE: ${formatDistance(physW, unit, 1)} × ${formatDistance(physH, unit, 1)}`;
  drawPillLabel(c, tableDimText, [0.5, spotlight ? 0.65 : 0.71], width, height, {
    color: "#cbd5e1",
    borderColor: "rgba(148, 163, 184, 0.55)",
    smartClamp: false,
    fontSize: 13,
  });
}

function drawTableCalibrationPreview(c, board, width, height, output) {
  if (!calibrationPreview || !board || calibrationPreview.boardId !== board.id) return;
  const ts = calibrationPreview.tableShape;
  if (!ts) return;
  const isCustomContour = ts.fitMode === "table-shape" && Array.isArray(ts.contour) && ts.contour.length >= 3;
  const contour = isCustomContour
    ? ts.contour
    : [[0.004, 0.004], [0.996, 0.004], [0.996, 0.996], [0.004, 0.996]];

  c.save();
  // Subtle interior alignment crosshairs & quarter grid clipped to the candidate table boundary
  drawPolygonPath(c, contour, width, height);
  c.clip();
  c.strokeStyle = "rgba(50, 211, 163, 0.28)";
  c.lineWidth = 1.5;
  c.beginPath();
  for (const t of [0.25, 0.5, 0.75]) {
    c.moveTo(width * t, 0);
    c.lineTo(width * t, height);
    c.moveTo(0, height * t);
    c.lineTo(width, height * t);
  }
  c.stroke();
  c.restore();

  // Bright crisp projected table rim
  c.save();
  drawPolygonPath(c, contour, width, height);
  c.strokeStyle = "#32d3a3";
  c.lineWidth = Math.max(3, Math.min(width, height) * 0.0045);
  c.lineJoin = "round";
  c.stroke();
  c.restore();

  const kindLabel = (ts.detectedKind || "table").replace(/-/g, " ").toUpperCase();
  const modeTag = ts.fitMode === "rectangle" ? "RECTANGULAR FIT" : `${kindLabel} · TABLE SHAPE`;
  drawPillLabel(c, modeTag, [0.5, 0.36], width, height, {
    color: "#ecfdf5",
    borderColor: "#32d3a3",
    smartClamp: false,
    fontSize: 15,
  });

  drawProjectedScaleMeasureBar(c, width, height, calibrationPreview.scaleCheck, ts.aspectRatio || 1.5);

  if (output && isCustomContour) {
    c.save();
    c.globalCompositeOperation = "destination-in";
    c.fillStyle = "#ffffff";
    drawPolygonPath(c, contour, width, height);
    c.fill();
    c.restore();
  }
}

function hasAnyPlatformVisual(snap, matchedBoard, activeId, output) {
  if (!snap) return false;
  if (snap.battlemap?.src) return true;
  if (snap.fogOfWar?.enabled || previewFogOp) return true;
  if (snap.config?.surface?.gridOverlay?.enabled) return true;
  if (snap.deploymentPreset) return true;
  if (snap.teamScreenActive) return true;
  if (snap.stamps?.length || previewStamp) return true;
  if (snap.highlights?.length) return true;
  if (snap.rulers?.length || previewRuler) return true;
  if (snap.activeLosCheck) return true;
  if (snap.tacticalFx?.length) return true;
  if (snap.detectedBases?.length) return true;
  if (snap.pings?.length) return true;
  if (snap.terrainObjects?.length || snap.figureObjects?.length) return true;
  if (snap.occlusion?.projectorShadowPolygons?.length || snap.occlusion?.roofPolygons?.length || snap.occlusion?.cameraBlindSpotPolygons?.length) return true;
  if (snap.config?.surface?.tableShape?.fitMode === "table-shape" && snap.config.surface.tableShape.contour?.length >= 3) return true;
  if (scaleCalibrationBox || (scalePreview && (!scalePreview.boardId || scalePreview.boardId === activeId))) return true;
  if (!output && previewEraserCursor?.point) return true;
  if (matchedBoard?.rooms?.length) {
    for (let i = 0; i < matchedBoard.rooms.length; i++) {
      const m = matchedBoard.rooms[i]?.meta;
      if (m && (m.layerId || m.parametricShape || m.states?.length || m.projectionObject?.layerId || m.projectionObject?.parametric || m.projectionObject?.states?.length)) {
        return true;
      }
    }
  }
  return false;
}

// Main draw hook invoked by runtime-draw-loop.js after room/inside animations have been painted.
// Note: When projectorOcclusionMask is active on projector output, we ALSO punch out occluded
// regions from the main floor canvas (`c`) so even MP4/coded room & inside animations never bleed
// onto 3D building walls or roofs!
function getCutoutHatchCanvas() {
  if (cutoutHatchCanvas || typeof document === "undefined") return cutoutHatchCanvas;
  const tile = document.createElement("canvas");
  tile.width = 16;
  tile.height = 16;
  const g = tile.getContext("2d");
  if (g) {
    g.fillStyle = "rgba(8, 12, 22, 0.78)";
    g.fillRect(0, 0, 16, 16);
    g.strokeStyle = "rgba(148, 163, 184, 0.24)";
    g.lineWidth = 1.5;
    g.beginPath();
    g.moveTo(-4, 16);
    g.lineTo(16, -4);
    g.moveTo(4, 20);
    g.lineTo(20, 4);
    g.stroke();
  }
  cutoutHatchCanvas = tile;
  return cutoutHatchCanvas;
}

function drawSingleCutoutShape(ctx, stamp, width, height, phys, { fillStyle = "#000000", strokeStyle = null, strokeOnly = false } = {}) {
  if (stamp.cutoutShape === "brush") {
    const pts = Array.isArray(stamp.points) && stamp.points.length ? stamp.points : (stamp.center ? [stamp.center] : []);
    if (!pts.length) return;
    const sizeIn = Number(stamp.brushSizeIn) || 2.5;
    const diamX = unitToBoard(sizeIn, "x", phys, "in") * width;
    const diamY = unitToBoard(sizeIn, "y", phys, "in") * height;
    const brushPx = Math.max(8, (diamX + diamY) * 0.5);
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    if (!strokeOnly) {
      if (pts.length === 1) {
        ctx.fillStyle = fillStyle;
        ctx.beginPath();
        ctx.arc(pts[0][0] * width, pts[0][1] * height, brushPx * 0.5, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.strokeStyle = fillStyle;
        ctx.lineWidth = brushPx;
        ctx.beginPath();
        ctx.moveTo(pts[0][0] * width, pts[0][1] * height);
        for (let i = 1; i < pts.length - 1; i++) {
          const mx = ((pts[i][0] + pts[i + 1][0]) * 0.5) * width;
          const my = ((pts[i][1] + pts[i + 1][1]) * 0.5) * height;
          ctx.quadraticCurveTo(pts[i][0] * width, pts[i][1] * height, mx, my);
        }
        const last = pts[pts.length - 1];
        ctx.lineTo(last[0] * width, last[1] * height);
        ctx.stroke();
      }
    } else if (strokeStyle) {
      ctx.strokeStyle = strokeStyle;
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 4]);
      if (pts.length === 1) {
        ctx.beginPath();
        ctx.arc(pts[0][0] * width, pts[0][1] * height, brushPx * 0.5, 0, Math.PI * 2);
        ctx.stroke();
      } else {
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (const [u, v] of pts) {
          const px = u * width;
          const py = v * height;
          if (px < minX) minX = px;
          if (px > maxX) maxX = px;
          if (py < minY) minY = py;
          if (py > maxY) maxY = py;
        }
        const r = brushPx * 0.5;
        ctx.strokeRect(minX - r, minY - r, (maxX - minX) + brushPx, (maxY - minY) + brushPx);
      }
    }
    ctx.restore();
    return;
  }

  // Rectangular physical cutout (buildings / walls / boxes)
  const rect = Array.isArray(stamp.rect) && stamp.rect.length === 4 ? stamp.rect : null;
  if (!rect) return;
  const x = rect[0] * width;
  const y = rect[1] * height;
  const w = Math.max(2, (rect[2] - rect[0]) * width);
  const h = Math.max(2, (rect[3] - rect[1]) * height);
  ctx.save();
  if (!strokeOnly) {
    ctx.fillStyle = fillStyle;
    ctx.fillRect(x, y, w, h);
  }
  if (strokeStyle) {
    ctx.strokeStyle = strokeStyle;
    ctx.lineWidth = strokeOnly ? 2.4 : 1.8;
    ctx.setLineDash([7, 5]);
    ctx.strokeRect(x + 0.5, y + 0.5, Math.max(1, w - 1), Math.max(1, h - 1));
  }
  ctx.restore();
}

function drawManualCutouts(c, width, height, output = false) {
  const cutouts = [
    ...(snapshot?.stamps ?? []).filter(st => st?.kind === "cutout"),
    ...(previewStamp?.kind === "cutout" ? [previewStamp] : []),
  ];
  if (!cutouts.length) return;
  const phys = snapshot?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };

  if (output) {
    // On /output/ projector: solid pure #000000 blackout so ZERO light falls onto physical buildings!
    c.save();
    c.globalCompositeOperation = "source-over";
    c.globalAlpha = 1;
    for (const st of cutouts) {
      drawSingleCutoutShape(c, st, width, height, phys, { fillStyle: "#000000" });
    }
    c.restore();
    return;
  }

  // On Dashboard: composite overlapping cutouts cleanly via offscreen mask so overlapping shapes
  // form ONE smooth dark-hatched blackout layer while keeping individual outlines crisp & editable.
  if (typeof document !== "undefined") {
    if (!cutoutMaskOffscreen) cutoutMaskOffscreen = document.createElement("canvas");
    if (cutoutMaskOffscreen.width !== width || cutoutMaskOffscreen.height !== height) {
      cutoutMaskOffscreen.width = width;
      cutoutMaskOffscreen.height = height;
    }
    const mc = cutoutMaskOffscreen.getContext("2d");
    if (mc) {
      mc.clearRect(0, 0, width, height);
      mc.globalCompositeOperation = "source-over";
      for (const st of cutouts) {
        drawSingleCutoutShape(mc, st, width, height, phys, { fillStyle: "#ffffff" });
      }
      mc.globalCompositeOperation = "source-in";
      const hatch = getCutoutHatchCanvas();
      mc.fillStyle = (hatch && mc.createPattern(hatch, "repeat")) || "rgba(8, 12, 22, 0.78)";
      mc.fillRect(0, 0, width, height);
      mc.globalCompositeOperation = "source-over";
      c.save();
      c.drawImage(cutoutMaskOffscreen, 0, 0, width, height);
      c.restore();
    }
  } else {
    for (const st of cutouts) {
      drawSingleCutoutShape(c, st, width, height, phys, { fillStyle: "rgba(8, 12, 22, 0.78)" });
    }
  }

  // Crisp dashed outlines on Dashboard (bright cyan when selected or actively previewing)
  for (const st of cutouts) {
    const isSel = selectedObject?.kind === "stamp" && selectedObject.id === st.id;
    const isPrev = st.id === "preview-stamp";
    const outline = (isSel || isPrev) ? "#38bdf8" : "rgba(226, 232, 240, 0.85)";
    if (st.cutoutShape !== "brush" || isSel || isPrev) {
      drawSingleCutoutShape(c, st, width, height, phys, { strokeStyle: outline, strokeOnly: true });
    }
  }
}

function drawBoardPlatformOverlays(c, board, { boardId = null, width, height, now = performance.now(), output = false, excludeBlackout = false } = {}) {
  if (!width || !height) return;
  const activeId = boardId || board?.id || null;
  if (!activeId) return;
  const matchedBoard = board && board.id === activeId ? board : null;
  lastDrawnBoard = matchedBoard || { id: activeId, rooms: [] };
  if (calibrationPreview && calibrationPreview.boardId === activeId && calibrationPreview.tableShape) {
    drawTableCalibrationPreview(c, lastDrawnBoard, width, height, output);
    return;
  }
  if (!snapshot || snapshot.boardId !== activeId) return;
  if (!hasAnyPlatformVisual(snapshot, matchedBoard, activeId, output)) {
    if (battlemapMedia.el) ensureBattlemapMedia(null);
    return;
  }

  const masks = getOcclusionMasks();
  const smartClamp = snapshot.config?.occlusionOptions?.smartLabelClamping !== false;
  const pendingLabels = [];

  // 1. Floor-plane platform content: Battlemap -> Grid -> Deployment -> Fog of War -> Tools -> Object Blackout
  const hasBattlemap = drawBattlemapBackground(c, width, height, output);
  drawGridOverlay(c, width, height, output);
  drawDeploymentOverlay(c, width, height, output, pendingLabels);
  drawFogOfWar(c, width, height, output, now);
  drawTeamScreenOverlay(c, width, height);
  drawFigureFloorZones(c, width, height);
  drawStatefulLayerRooms(c, matchedBoard, width, height, "floor", output, masks, pendingLabels);

  // Group same-effect FX Brush strokes into unified sets chronologically so:
  //   - Overlapping paint strokes merge seamlessly into ONE continuous volume (zero overpainting)
  //   - Partial FX erase strokes carve out ONLY what was painted BEFORE them (painting again afterwards restores cleanly!)
  const allFloorStamps = [...(snapshot.stamps ?? []), ...(previewStamp ? [previewStamp] : [])]
    .filter(st => (st.renderPlane ?? "floor") === "floor");
  const floorFxGroups = new Map();
  const floorFxOrder = [];
  for (const stamp of allFloorStamps) {
    if (stamp.kind === "fx-brush") {
      if (stamp.fxMode === "erase") {
        const targetAnim = stamp.brushAnimId || "all";
        for (const gk of floorFxOrder) {
          if (targetAnim === "all" || gk === `floor:${targetAnim}`) {
            floorFxGroups.get(gk).push(stamp);
          }
        }
      } else {
        const gk = `floor:${stamp.brushAnimId || stamp.effect || "fire"}`;
        if (!floorFxGroups.has(gk)) {
          floorFxGroups.set(gk, []);
          floorFxOrder.push(gk);
        }
        floorFxGroups.get(gk).push(stamp);
      }
    }
  }
  for (const gk of floorFxOrder) {
    drawFxBrushGroup(c, gk, floorFxGroups.get(gk), width, height, now, output);
  }
  for (const stamp of allFloorStamps) {
    if (stamp.kind !== "fx-brush" && stamp.kind !== "cutout") {
      drawStamp(c, stamp, width, height, masks, pendingLabels, output, now);
    }
  }
  for (const hl of snapshot.highlights ?? []) {
    if ((hl.renderPlane ?? "floor") === "floor") {
      drawHighlight(c, hl, width, height, now, pendingLabels);
    }
  }
  for (const ruler of [...(snapshot.rulers ?? []), ...(previewRuler ? [previewRuler] : [])]) {
    drawRuler(c, ruler, width, height, masks, pendingLabels, output);
  }
  drawActiveLosCheck(c, width, height, pendingLabels);
  drawTacticalFx(c, width, height);
  // Draw Object Blackout (#000000) AFTER battlemap/grid/floor stamps so ZERO light hits painted minis!
  if (!excludeBlackout) {
    drawDetectedBasesAndBlackout(c, width, height, output, hasBattlemap);
  }
  drawPings(c, width, height, now);

  // Live Eraser or FX Brush cursor guide on Dashboard only
  if (!output && previewEraserCursor?.point) {
    c.save();
    const cursorColor = previewEraserCursor.color || "#f43f5e";
    c.strokeStyle = cursorColor;
    c.fillStyle = previewEraserCursor.fillColor || "rgba(244, 63, 94, 0.16)";
    c.lineWidth = 2;
    c.setLineDash(previewEraserCursor.solid ? [] : [5, 4]);
    const rx = previewEraserCursor.rxNorm
      ? Math.max(8, previewEraserCursor.rxNorm * width)
      : Math.max(12, (previewEraserCursor.radiusNorm || 0.028) * Math.min(width, height));
    const ry = previewEraserCursor.ryNorm
      ? Math.max(8, previewEraserCursor.ryNorm * height)
      : rx;
    c.beginPath();
    c.ellipse(previewEraserCursor.point[0] * width, previewEraserCursor.point[1] * height, rx, ry, 0, 0, Math.PI * 2);
    c.fill();
    c.stroke();
    c.restore();
  }

  // 2. Apply 3D Projector Occlusion Mask to ALL floor content (animations + tactical overlays!)
  applyProjectorOcclusionMask(c, width, height, masks, output);

  // 3. Surface-plane content (intentionally rendered ON TOP of 3D roofs/elevated terrain, unmasked!)
  drawTerrainObjects(c, width, height, output, pendingLabels);
  drawFigureMarkersAndFacing(c, width, height, output, pendingLabels);
  drawStatefulLayerRooms(c, matchedBoard, width, height, "surface", output, masks, pendingLabels);
  const surfaceStamps = [...(snapshot.stamps ?? []), ...(previewStamp && (previewStamp.renderPlane === "surface" || previewStamp.renderPlane === "overlay") ? [previewStamp] : [])]
    .filter(st => st.renderPlane === "surface" || st.renderPlane === "overlay");
  const surfaceFxGroups = new Map();
  const surfaceFxOrder = [];
  for (const stamp of surfaceStamps) {
    if (stamp.kind === "fx-brush") {
      if (stamp.fxMode === "erase") {
        const targetAnim = stamp.brushAnimId || "all";
        for (const gk of surfaceFxOrder) {
          if (targetAnim === "all" || gk === `surface:${targetAnim}`) {
            surfaceFxGroups.get(gk).push(stamp);
          }
        }
      } else {
        const gk = `surface:${stamp.brushAnimId || stamp.effect || "fire"}`;
        if (!surfaceFxGroups.has(gk)) {
          surfaceFxGroups.set(gk, []);
          surfaceFxOrder.push(gk);
        }
        surfaceFxGroups.get(gk).push(stamp);
      }
    }
  }
  for (const gk of surfaceFxOrder) {
    drawFxBrushGroup(c, gk, surfaceFxGroups.get(gk), width, height, now, output);
  }
  for (const stamp of surfaceStamps) {
    if (stamp.kind !== "fx-brush" && stamp.kind !== "cutout") {
      drawStamp(c, stamp, width, height, masks, pendingLabels, output, now);
    }
  }
  for (const hl of snapshot.highlights ?? []) {
    if (hl.renderPlane === "surface" || hl.renderPlane === "overlay") {
      drawHighlight(c, hl, width, height, now, pendingLabels);
    }
  }

  // 4. Smart-clamped Labels with collision avoidance (never overlap & shift out of projector shadows!)
  const placedLabelBoxes = [];
  for (const lbl of pendingLabels) {
    drawPillLabel(c, lbl.text, lbl.point, width, height, {
      borderColor: lbl.borderColor,
      masks: output ? masks : null,
      smartClamp: output && smartClamp,
      placedBoxes: placedLabelBoxes,
    });
  }

  // 4b. Manual Physical Cutouts (pure #000000 blackout on /output/ over physical buildings/terrain!)
  drawManualCutouts(c, width, height, output);

  // 5. Scale Calibration reference box, standalone repeatable Measure Bar, & Dashboard Blind-Spot preview
  drawScaleCalibrationReference(c, width, height);
  if (scalePreview && (!scalePreview.boardId || scalePreview.boardId === activeId)) {
    const fallbackAspect = snapshot?.config?.surface?.tableShape?.aspectRatio
      || (snapshot?.config?.physicalSize ? snapshot.config.physicalSize.width / Math.max(1, snapshot.config.physicalSize.height) : 1.5);
    drawProjectedScaleMeasureBar(c, width, height, scalePreview, fallbackAspect);
  }
  if (!output) {
    drawCameraBlindSpotsPreview(c, width, height, masks);
  }

  // 6. Calibrated Table Shape Mask (clips /output/ cleanly to round/oval/polygonal table edge!)
  applyTableShapeMaskAndGuide(c, width, height, output);
}

// Render the EXACT currently projected tabletop overlays (objectives, rulers, stamps, rings, labels)
// onto a compact offscreen RGBA mask so live camera tracking can subtract projector self-illumination!
function renderProjectorOverlayMask(width = 320, height = 180) {
  if (typeof document === "undefined" || !lastDrawnBoard || !snapshot) return null;
  const w = Math.max(32, Math.round(width));
  const h = Math.max(32, Math.round(height));
  if (!maskOffscreen) maskOffscreen = document.createElement("canvas");
  if (maskOffscreen.width !== w || maskOffscreen.height !== h) {
    maskOffscreen.width = w;
    maskOffscreen.height = h;
  }
  const mc = maskOffscreen.getContext("2d", { willReadFrequently: true });
  if (!mc) return null;
  mc.clearRect(0, 0, w, h);
  drawBoardPlatformOverlays(mc, lastDrawnBoard, { width: w, height: h, now: performance.now(), output: true });
  const { data } = mc.getImageData(0, 0, w, h);
  return { width: w, height: h, rgba: data };
}

// Render the COMPLETE exact projected tabletop scene (Battlemap + Grid + Deployment + Fog of War +
// ALL Rulers + ALL Stamps/Circles/Boxes/Cones/Beams/Freehand/Notes + Labels, EXCLUDING ONLY the
// figure blackout masks!) so the server's Photometric Figure Masker accounts for EVERYTHING the
// projector shines onto the table!
function renderProjectedBattlemapDataUrl(width = 960, height = 540) {
  if (typeof document === "undefined" || !snapshot) return null;
  const w = Math.max(64, Math.round(width));
  const h = Math.max(64, Math.round(height));
  if (!battlemapCaptureOffscreen) battlemapCaptureOffscreen = document.createElement("canvas");
  if (battlemapCaptureOffscreen.width !== w || battlemapCaptureOffscreen.height !== h) {
    battlemapCaptureOffscreen.width = w;
    battlemapCaptureOffscreen.height = h;
  }
  const bc = battlemapCaptureOffscreen.getContext("2d");
  if (!bc) return null;
  bc.fillStyle = "#000000";
  bc.fillRect(0, 0, w, h);
  const boardRef = lastDrawnBoard || { id: snapshot.boardId, rooms: [] };
  drawBoardPlatformOverlays(bc, boardRef, {
    boardId: snapshot.boardId,
    width: w,
    height: h,
    now: performance.now(),
    output: true,
    excludeBlackout: true,
  });
  try {
    return battlemapCaptureOffscreen.toDataURL("image/jpeg", 0.86);
  } catch {
    return null;
  }
}

// Non-blocking async capture using canvas.toBlob so periodic background vision scans NEVER stall the Dashboard UI!
function renderProjectedBattlemapDataUrlAsync(width = 640, height = 360) {
  if (typeof document === "undefined" || !snapshot) return Promise.resolve(null);
  const w = Math.max(64, Math.round(width));
  const h = Math.max(64, Math.round(height));
  if (!battlemapCaptureOffscreen) battlemapCaptureOffscreen = document.createElement("canvas");
  if (battlemapCaptureOffscreen.width !== w || battlemapCaptureOffscreen.height !== h) {
    battlemapCaptureOffscreen.width = w;
    battlemapCaptureOffscreen.height = h;
  }
  const bc = battlemapCaptureOffscreen.getContext("2d");
  if (!bc) return Promise.resolve(null);
  bc.fillStyle = "#000000";
  bc.fillRect(0, 0, w, h);
  const boardRef = lastDrawnBoard || { id: snapshot.boardId, rooms: [] };
  drawBoardPlatformOverlays(bc, boardRef, {
    boardId: snapshot.boardId,
    width: w,
    height: h,
    now: performance.now(),
    output: true,
    excludeBlackout: true,
  });
  return new Promise((resolve) => {
    try {
      if (typeof battlemapCaptureOffscreen.toBlob === "function") {
        battlemapCaptureOffscreen.toBlob((blob) => {
          if (!blob) { resolve(null); return; }
          const reader = new FileReader();
          reader.onloadend = () => resolve(typeof reader.result === "string" ? reader.result : null);
          reader.onerror = () => resolve(null);
          reader.readAsDataURL(blob);
        }, "image/jpeg", 0.80);
      } else {
        resolve(battlemapCaptureOffscreen.toDataURL("image/jpeg", 0.80));
      }
    } catch {
      resolve(null);
    }
  });
}

const api = {
  setSnapshot(next) {
    snapshot = next ?? null;
    if (snapshot?.config?.enabled) {
      // Pre-warm WebGL2 FX Brush shaders quietly in idle slices so the first stroke NEVER stutters!
      prewarmRealisticShader();
    }
  },
  prewarmFxShader(effect = null) {
    prewarmRealisticShader(effect ? `brush:${effect}` : null);
  },
  renderProjectedBattlemapDataUrlAsync,
  getSnapshot() {
    return snapshot;
  },
  setClientRole(roleId) {
    if (typeof roleId === "string" && roleId.trim()) clientRole = roleId.trim();
  },
  setPreviewRuler(ruler) {
    previewRuler = ruler ?? null;
  },
  setPreviewStamp(stamp) {
    previewStamp = stamp ?? null;
  },
  setPreviewFogOp(op) {
    previewFogOp = op ?? null;
  },
  setPreviewEraserCursor(cursor) {
    previewEraserCursor = cursor ?? null;
  },
  renderProjectedBattlemapDataUrl,
  setScaleCalibrationBox(enabled) {
    scaleCalibrationBox = Boolean(enabled);
  },
  setCalibrationPreview(next) {
    calibrationPreview = next && typeof next === "object" ? next : null;
  },
  setScalePreview(next) {
    scalePreview = next && typeof next === "object" ? next : null;
  },
  setSelectedObject(next) {
    selectedObject = next && typeof next === "object" ? next : null;
  },
  setSnapTargetFigureId(id) {
    snapTargetFigureId = id || null;
  },
  setPendingFrontPreview(next) {
    pendingFrontPreview = next && typeof next === "object" ? next : null;
  },
  renderProjectorOverlayMask,
  renderBrushEffectPreview,
  findFullyErasedFxBrushIds,
  isPointShadowed(point) {
    return isPointInProjectorShadow(point, getOcclusionMasks());
  },
  drawBoardPlatformOverlays,
};

if (typeof window !== "undefined") {
  window.TT_BEAMER_PLATFORM_OVERLAY = api;
}

export default api;
export { drawBoardPlatformOverlays };
