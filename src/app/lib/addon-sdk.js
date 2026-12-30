// TableTop Beamer Client Add-on SDK (v1.3.0)
// Provides Obsidian design-system UI primitives, scoped stylesheet management,
// board-canvas overlay & projector HUD hooks, synchronized boardState & actions,
// board tap hit-testing, audio/TTS, SSE subscriptions, camera, and AI helpers
// for add-ons mounted natively inside Dashboard, Stage, Settings, and /ssr.

import {
  buildBoardToCameraMapper,
  buildRectificationLut,
  warpRgbaWithLut,
} from "../runtime/vision/live-table-camera.js";

export const ADDON_SDK_VERSION = "1.3.0";

/**
 * Shared canvas overlay & /ssr HUD registry consumed by `runtime-draw-loop.js`.
 * Allows printed-board & hybrid add-ons to draw directly onto TableTop Beamer's
 * calibrated, mesh-warped board canvas (and optional unwarped /ssr projector HUD)
 * without replacing the stage.
 */
export function ensureAddonCanvasRegistry() {
  const root = typeof window !== "undefined" ? window : globalThis;
  if (root.TT_BEAMER_ADDON_CANVAS) return root.TT_BEAMER_ADDON_CANVAS;

  const overlays = new Set();
  const huds = new Set();
  let nextSeq = 1;

  const sortEntries = (entries) => entries.sort((a, b) => (a.zIndex - b.zIndex) || (a.seq - b.seq));

  const registry = {
    registerOverlay(boardId, fn, { zIndex = 0 } = {}) {
      if (typeof fn !== "function") return () => {};
      const entry = {
        boardId: String(boardId || "*"),
        fn,
        zIndex: Number.isFinite(Number(zIndex)) ? Number(zIndex) : 0,
        seq: nextSeq++,
        lastWarnAt: 0,
      };
      overlays.add(entry);
      return () => { overlays.delete(entry); };
    },
    registerHud(boardId, fn, { zIndex = 0 } = {}) {
      if (typeof fn !== "function") return () => {};
      const entry = {
        boardId: String(boardId || "*"),
        fn,
        zIndex: Number.isFinite(Number(zIndex)) ? Number(zIndex) : 0,
        seq: nextSeq++,
        lastWarnAt: 0,
      };
      huds.add(entry);
      return () => { huds.delete(entry); };
    },
    drawOverlays(ctx, frame = {}) {
      if (!ctx || overlays.size === 0) return false;
      const targetId = String(frame.boardId || "");
      const active = [];
      for (const entry of overlays) {
        if (entry.boardId === "*" || entry.boardId === targetId) active.push(entry);
      }
      if (active.length === 0) return false;
      sortEntries(active);
      let drewAny = false;
      for (const entry of active) {
        try {
          ctx.save?.();
          const res = entry.fn(ctx, frame);
          if (res !== false) drewAny = true;
        } catch (err) {
          const now = Date.now();
          if (now - entry.lastWarnAt > 5000) {
            entry.lastWarnAt = now;
            console.warn(`[addon-canvas] overlay error on '${entry.boardId}':`, err?.message || err);
          }
        } finally {
          try { ctx.restore?.(); } catch {}
        }
      }
      return drewAny;
    },
    hasActiveHud(boardId) {
      if (huds.size === 0) return false;
      const targetId = String(boardId || "");
      for (const entry of huds) {
        if (entry.boardId === "*" || entry.boardId === targetId) return true;
      }
      return false;
    },
    drawHud(frame = {}) {
      if (!frame?.ctx || huds.size === 0) return false;
      const targetId = String(frame.boardId || "");
      const active = [];
      for (const entry of huds) {
        if (entry.boardId === "*" || entry.boardId === targetId) active.push(entry);
      }
      if (active.length === 0) return false;
      sortEntries(active);
      let drewAny = false;
      for (const entry of active) {
        try {
          frame.ctx.save?.();
          const res = entry.fn(frame.ctx, frame);
          if (res !== false) drewAny = true;
        } catch (err) {
          const now = Date.now();
          if (now - entry.lastWarnAt > 5000) {
            entry.lastWarnAt = now;
            console.warn(`[addon-canvas] HUD error on '${entry.boardId}':`, err?.message || err);
          }
        } finally {
          try { frame.ctx.restore?.(); } catch {}
        }
      }
      return drewAny;
    },
  };

  root.TT_BEAMER_ADDON_CANVAS = registry;
  return registry;
}

ensureAddonCanvasRegistry();

function pointInNormPolygon(x, y, poly) {
  if (!Array.isArray(poly) || poly.length < 3) return false;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = Number(poly[i]?.[0]);
    const yi = Number(poly[i]?.[1]);
    const xj = Number(poly[j]?.[0]);
    const yj = Number(poly[j]?.[1]);
    if (!Number.isFinite(xi) || !Number.isFinite(yi) || !Number.isFinite(xj) || !Number.isFinite(yj)) continue;
    const intersect = ((yi > y) !== (yj > y))
      && (x < ((xj - xi) * (y - yi)) / ((yj - yi) || 1e-12) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Returns the active Obsidian theme ("dark" | "light").
 */
export function getActiveTheme() {
  return document.body?.classList?.contains("dir-obsidian-light") ? "light" : "dark";
}

/**
 * Subscribe to Dark/Light theme switches in the TableTop Beamer topbar.
 * Returns an unsubscribe function.
 */
export function observeTheme(callback) {
  if (typeof callback !== "function" || !document.body) return () => {};
  let last = getActiveTheme();
  const observer = new MutationObserver(() => {
    const next = getActiveTheme();
    if (next !== last) {
      last = next;
      callback(next);
    }
  });
  observer.observe(document.body, { attributes: true, attributeFilter: ["class"] });
  return () => observer.disconnect();
}

/**
 * Create a native Obsidian dashboard card matching Wargame / RPG visual grammar.
 */
export function createCard({ title = "", subtitle = "", badge = "", className = "" } = {}) {
  const card = document.createElement("section");
  card.className = className ? `ttb-addon-card ${className}` : "ttb-addon-card";
  if (title || badge) {
    const head = document.createElement("header");
    head.className = "ttb-addon-card-head";
    const titleWrap = document.createElement("div");
    titleWrap.className = "ttb-addon-card-title-wrap";
    if (title) {
      const h = document.createElement("h3");
      h.className = "ttb-addon-card-title";
      h.textContent = title;
      titleWrap.append(h);
    }
    if (subtitle) {
      const sub = document.createElement("span");
      sub.className = "ttb-addon-card-sub";
      sub.textContent = subtitle;
      titleWrap.append(sub);
    }
    head.append(titleWrap);
    if (badge) {
      const pill = createBadge(badge);
      head.append(pill);
    }
    card.append(head);
  }
  const body = document.createElement("div");
  body.className = "ttb-addon-card-body";
  card.append(body);
  return { card, body };
}

/**
 * Create a collapsible Obsidian drawer card (matches Wargame's `.platform-drawer-card`).
 */
export function createDrawer({ id = "", title, meta = "", open = false, className = "" } = {}) {
  const details = document.createElement("details");
  details.className = className ? `ttb-addon-drawer ${className}` : "ttb-addon-drawer";
  if (id) details.id = id;
  if (open) details.open = true;

  const summary = document.createElement("summary");
  summary.className = "ttb-addon-drawer-summary";
  const label = document.createElement("span");
  label.className = "ttb-addon-drawer-title";
  label.textContent = title || "";
  summary.append(label);
  if (meta) {
    const metaEl = document.createElement("span");
    metaEl.className = "ttb-addon-drawer-meta";
    metaEl.textContent = meta;
    summary.append(metaEl);
  }

  const body = document.createElement("div");
  body.className = "ttb-addon-drawer-body";
  details.append(summary, body);
  return { drawer: details, summary, body };
}

/**
 * Create a native Obsidian button (`primary` | `ghost` | `danger`).
 */
export function createButton(text, {
  variant = "ghost",
  type = "button",
  onClick = null,
  ariaLabel = "",
  title = "",
  className = "",
  disabled = false,
} = {}) {
  const btn = document.createElement("button");
  btn.type = type;
  const variantClass = variant === "primary"
    ? "rd-btn rd-btn-primary"
    : variant === "danger"
      ? "rd-btn rd-btn-ghost is-danger"
      : "rd-btn rd-btn-ghost";
  btn.className = className ? `${variantClass} ${className}` : variantClass;
  btn.textContent = text;
  btn.disabled = Boolean(disabled);
  if (ariaLabel) btn.setAttribute("aria-label", ariaLabel);
  if (title) btn.title = title;
  if (typeof onClick === "function") btn.addEventListener("click", onClick);
  return btn;
}

/**
 * Create a compact Obsidian status badge (`accent` | `ok` | `warn` | `danger` | `muted`).
 */
export function createBadge(text, variant = "muted") {
  const span = document.createElement("span");
  span.className = variant ? `ttb-addon-badge is-${variant}` : "ttb-addon-badge";
  span.textContent = text;
  return span;
}

/**
 * Create a horizontal action / button row.
 */
export function createRow(...children) {
  const row = document.createElement("div");
  row.className = "ttb-addon-row";
  row.append(...children);
  return row;
}

/**
 * Create a labeled form field with optional hint text.
 */
export function createField(labelText, control, { hint = "", className = "" } = {}) {
  const label = document.createElement("label");
  label.className = className ? `ttb-addon-field ${className}` : "ttb-addon-field";
  const span = document.createElement("span");
  span.className = "ttb-addon-field-label";
  span.textContent = labelText;
  label.append(span, control);
  if (hint) {
    const note = document.createElement("span");
    note.className = "ttb-addon-field-hint";
    note.textContent = hint;
    label.append(note);
  }
  return label;
}

/**
 * Create a toggle / state-pill button (`aria-pressed` + optional color accent).
 */
export function createToggleButton(label, {
  pressed = false,
  color = "",
  onClick = null,
  ariaLabel = "",
  title = "",
  className = "",
  disabled = false,
} = {}) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = className ? `rd-btn rd-btn-ghost ttb-addon-toggle-btn ${className}` : "rd-btn rd-btn-ghost ttb-addon-toggle-btn";
  btn.textContent = label;
  btn.disabled = Boolean(disabled);
  btn.setAttribute("aria-pressed", String(Boolean(pressed)));
  if (color) btn.style.setProperty("--ttb-toggle-color", color);
  if (ariaLabel) btn.setAttribute("aria-label", ariaLabel);
  if (title) btn.title = title;
  btn.setPressed = (next) => {
    btn.setAttribute("aria-pressed", String(Boolean(next)));
  };
  if (typeof onClick === "function") btn.addEventListener("click", onClick);
  return btn;
}

/**
 * Create a compact file-upload button wrapping a hidden `<input type="file">`.
 * Ideal for user-provided copyrighted board scans or custom assets.
 */
export function createFileUploadButton(label, {
  accept = "image/*",
  variant = "ghost",
  onFile = null,
  className = "",
  title = "",
  disabled = false,
} = {}) {
  const wrap = document.createElement("span");
  wrap.className = className ? `ttb-addon-file-wrap ${className}` : "ttb-addon-file-wrap";

  const input = document.createElement("input");
  input.type = "file";
  input.className = "ttb-addon-file-input";
  if (accept) input.accept = accept;
  input.disabled = Boolean(disabled);

  const button = createButton(label, {
    variant,
    title,
    disabled,
    onClick: () => {
      if (!input.disabled) input.click();
    },
  });

  input.addEventListener("change", () => {
    const file = input.files?.[0] || null;
    if (file && typeof onFile === "function") {
      try { onFile(file, input); } catch {}
    }
    input.value = "";
  });

  wrap.append(button, input);
  return { wrap, button, input };
}

/**
 * Create a live status line element.
 */
export function createStatus(text = "") {
  const p = document.createElement("p");
  p.className = "ttb-addon-status";
  p.setAttribute("role", "status");
  p.setAttribute("aria-live", "polite");
  p.textContent = text;
  return p;
}

export const ui = Object.freeze({
  createCard,
  createDrawer,
  createButton,
  createToggleButton,
  createFileUploadButton,
  createBadge,
  createRow,
  createField,
  createStatus,
});

/**
 * Normalize TableTop Beamer's `/api/camera/status` response into a concise
 * mode + status summary consistent across This PC (`/output/`) and Pi / Linux.
 */
export function formatOutputCameraStatus(camStatus) {
  const mode = camStatus?.outputMode === "local" || camStatus?.localMode
    ? "local"
    : (camStatus?.outputMode === "manual" ? "manual" : "ssh");
  const modeLabel = mode === "local"
    ? "This PC (/output/)"
    : (mode === "manual"
      ? (camStatus?.address ? `Manual (${camStatus.address})` : "Manual (/output/)")
      : (camStatus?.address ? `Pi / Linux (${camStatus.address})` : "Pi / Linux"));

  if (!camStatus || (!camStatus.address && camStatus.status !== "streaming" && !camStatus.localMode)) {
    return {
      state: "idle",
      mode,
      modeLabel,
      streaming: false,
      text: `${modeLabel} · Not connected`,
      hint: mode === "local"
        ? "Open Projection -> Output & camera and launch /output/ in Chrome or Edge."
        : "Open Projection -> Output & camera to connect your Pi / Linux output device.",
    };
  }

  if (camStatus.status === "streaming") {
    const dims = camStatus.frame?.width && camStatus.frame?.height
      ? ` ${camStatus.frame.width}×${camStatus.frame.height}`
      : "";
    return {
      state: "streaming",
      mode,
      modeLabel,
      streaming: true,
      text: `${modeLabel} · Streaming${dims}`,
      hint: "",
    };
  }

  if (camStatus.healing || camStatus.status === "frozen") {
    return {
      state: "warn",
      mode,
      modeLabel,
      streaming: false,
      text: `${modeLabel} · Recovering camera…`,
      hint: "TableTop Beamer is recovering the /output/ camera automatically.",
    };
  }

  return {
    state: "warn",
    mode,
    modeLabel,
    streaming: false,
    text: mode === "local"
      ? `${modeLabel} · Waiting for /output/`
      : `${modeLabel} · Waiting for camera`,
    hint: mode === "local"
      ? "Open /output/ in Chrome, Edge, or Chromium on this PC and allow camera access there."
      : "Make sure /output/ is running on your Pi / Linux device with the USB camera connected.",
  };
}

export const LIVE_CAMERA_FPS_OPTIONS = Object.freeze([2, 5, 10, 15, 20]);

function computeGridAspectRatio(rawGrid) {
  const rawPts = rawGrid?.points;
  if (!Array.isArray(rawPts) || !rawPts.length) return null;
  let tl, tr, bl, br;
  if (Array.isArray(rawPts[0])) {
    const rows = rawPts.length;
    const cols = rawPts[0]?.length || 0;
    if (rows < 2 || cols < 2) return null;
    tl = rawPts[0][0];
    tr = rawPts[0][cols - 1];
    bl = rawPts[rows - 1][0];
    br = rawPts[rows - 1][cols - 1];
  } else {
    let maxR = 0;
    let maxC = 0;
    for (const p of rawPts) {
      if (Number.isInteger(p?.row) && p.row > maxR) maxR = p.row;
      if (Number.isInteger(p?.col) && p.col > maxC) maxC = p.col;
    }
    if (maxR < 1 || maxC < 1) return null;
    tl = rawPts.find(p => p?.row === 0 && p?.col === 0);
    tr = rawPts.find(p => p?.row === 0 && p?.col === maxC);
    bl = rawPts.find(p => p?.row === maxR && p?.col === 0);
    br = rawPts.find(p => p?.row === maxR && p?.col === maxC);
  }
  if (!tl || !tr || !bl || !br) return null;
  const topW = Math.hypot((Number(tr.x) - Number(tl.x)) * 16, (Number(tr.y) - Number(tl.y)) * 9);
  const botW = Math.hypot((Number(br.x) - Number(bl.x)) * 16, (Number(br.y) - Number(bl.y)) * 9);
  const leftH = Math.hypot((Number(bl.x) - Number(tl.x)) * 16, (Number(bl.y) - Number(tl.y)) * 9);
  const rightH = Math.hypot((Number(br.x) - Number(tr.x)) * 16, (Number(br.y) - Number(tr.y)) * 9);
  const ratio = ((topW + botW) * 0.5) / Math.max(1e-4, (leftH + rightH) * 0.5);
  return Number.isFinite(ratio) && ratio >= 0.4 && ratio <= 3.5 ? ratio : null;
}

/**
 * Create a cross-browser MediaStream fed exclusively from TableTop Beamer's
 * central `/output/` camera endpoint (`/api/camera/latest.jpg`).
 * NEVER calls `navigator.mediaDevices.getUserMedia` in the Dashboard and works
 * in Chrome, Edge, Firefox, and Safari (falls back cleanly when
 * `CanvasCaptureMediaStreamTrack.requestFrame` is unavailable).
 * Adapts polling cadence dynamically to TableTop Beamer's live camera target FPS
 * and, when `rectifyToTable` is enabled and table calibration is available,
 * perspective-crops and rectifies each frame to the calibrated tabletop surface
 * (matching Wargame / RPG's cropped live table view).
 */
export function createOutputCameraStream({
  signal = null,
  pollIntervalMs = null,
  idleIntervalMs = 400,
  targetFps = 10,
  rectifyToTable = false,
  boardId = null,
  maxRectifiedWidth = 1440,
  onFrame = null,
  onRectifyChange = null,
} = {}) {
  const canvas = document.createElement("canvas");
  canvas.width = 1280;
  canvas.height = 720;
  const context = canvas.getContext("2d", { alpha: false });
  if (context) {
    context.fillStyle = "#000";
    context.fillRect(0, 0, canvas.width, canvas.height);
  }

  const probe = typeof canvas.captureStream === "function" ? canvas.captureStream(0) : null;
  const probeTrack = probe?.getVideoTracks?.()[0] || null;
  const hasManualFrame = Boolean(probeTrack && typeof probeTrack.requestFrame === "function");
  let stream;
  if (hasManualFrame) {
    stream = probe;
  } else {
    probeTrack?.stop?.();
    stream = typeof canvas.captureStream === "function" ? canvas.captureStream(20) : new MediaStream();
  }

  const track = stream.getVideoTracks()[0] || null;
  let stopped = false;
  let paused = false;
  let knownId = "";
  let hasFirstFrame = false;
  let rectified = false;
  let activeFps = Math.max(1, Math.min(30, Math.round(Number(targetFps) || 10)));
  let resolveFirst = null;
  const firstFramePromise = new Promise((resolve) => { resolveFirst = resolve; });

  // Perspective rectification state (used when rectifyToTable === true)
  let calMeta = null;
  let calMapper = null;
  let calLut = null;
  let calLutKey = "";
  let calFetchedAt = 0;
  let calLoading = false;
  let scratchCanvas = null;
  let scratchCtx = null;
  let outImageData = null;

  const setRectifiedState = (next) => {
    const val = Boolean(next);
    if (rectified === val) return;
    rectified = val;
    try { onRectifyChange?.(rectified); } catch {}
  };

  async function refreshCalibrationMap(force = false) {
    if (!rectifyToTable || stopped || calLoading) return;
    const now = performance.now();
    if (!force && calMapper && now - calFetchedAt < 30_000) return;
    calLoading = true;
    calFetchedAt = now;
    try {
      const q = boardId ? `?boardId=${encodeURIComponent(boardId)}` : "";
      const res = await fetch(`/api/platform/camera/calibration-map${q}`, {
        cache: "no-store",
        ...(signal ? { signal } : {}),
      });
      if (!res.ok || stopped) return;
      const data = await res.json();
      if (stopped) return;
      const hasSurface = Array.isArray(data?.surface) && data.surface.length > 0;
      const hasGrid = Boolean(data?.grid && Array.isArray(data.grid.points) && data.grid.points.length > 0);
      if (hasSurface && hasGrid) {
        const aspect = (Number(data.aspectRatio) > 0.25 && Number(data.aspectRatio) < 4.5)
          ? Number(data.aspectRatio)
          : (computeGridAspectRatio(data.grid) || (16 / 9));
        const key = [
          data.profileId || "auto",
          aspect.toFixed(4),
          data.surface.length,
          JSON.stringify(data.surface[0]),
          JSON.stringify(data.grid.points[0]),
          JSON.stringify(data.grid.points.at(-1)),
        ].join("|");
        if (calMeta?.key !== key || !calMapper) {
          const nextMapper = buildBoardToCameraMapper({ grid: data.grid, surface: data.surface });
          if (nextMapper) {
            calMapper = nextMapper;
            calMeta = { key, aspectRatio: aspect };
            calLut = null;
            calLutKey = "";
          }
        }
      } else {
        calMapper = null;
        calMeta = null;
        calLut = null;
        calLutKey = "";
        setRectifiedState(false);
      }
    } catch {
      // Best-effort; falls back cleanly to raw stream.
    } finally {
      calLoading = false;
    }
  }

  const effectivePollMs = () => {
    if (Number.isFinite(Number(pollIntervalMs)) && Number(pollIntervalMs) > 0) {
      return Math.max(16, Math.round(Number(pollIntervalMs)));
    }
    return Math.max(20, Math.min(250, Math.floor(800 / Math.max(1, activeFps))));
  };

  const onFpsEvent = (event) => {
    const next = Number(event?.detail?.fps);
    if (Number.isFinite(next) && next >= 1 && next <= 30) {
      activeFps = Math.round(next);
    }
  };
  const onCalEvent = () => {
    if (!rectifyToTable || stopped) return;
    calLut = null;
    calLutKey = "";
    void refreshCalibrationMap(true);
  };
  if (typeof window !== "undefined") {
    window.addEventListener("ttb:live-camera-fps-changed", onFpsEvent);
    if (rectifyToTable) {
      window.addEventListener("ttb:calibration-changed", onCalEvent);
    }
  }

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (typeof window !== "undefined") {
      window.removeEventListener("ttb:live-camera-fps-changed", onFpsEvent);
      window.removeEventListener("ttb:calibration-changed", onCalEvent);
    }
    resolveFirst?.(false);
    try {
      for (const t of stream.getTracks()) t.stop();
    } catch {}
  };

  if (track) {
    const origStop = track.stop.bind(track);
    try {
      Object.defineProperty(track, "label", {
        value: "TableTop Beamer (/output/ camera)",
        configurable: true,
      });
    } catch {}
    track.getSettings = () => ({
      deviceId: "ttb-output-camera",
      width: hasFirstFrame ? canvas.width : 0,
      height: hasFirstFrame ? canvas.height : 0,
      frameRate: activeFps,
    });
    track.getCapabilities = () => ({ frameRate: { min: 2, max: 20 } });
    track.stop = () => {
      stopped = true;
      if (typeof window !== "undefined") {
        window.removeEventListener("ttb:live-camera-fps-changed", onFpsEvent);
        window.removeEventListener("ttb:calibration-changed", onCalEvent);
      }
      origStop();
    };
  }

  if (signal) {
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  }

  async function pullOnce() {
    if (stopped || paused) return false;
    if (rectifyToTable && !calMapper && performance.now() - calFetchedAt > 5000) {
      void refreshCalibrationMap(false);
    }
    const url = knownId
      ? `/api/camera/latest.jpg?after=${encodeURIComponent(knownId)}`
      : "/api/camera/latest.jpg";
    const res = await fetch(url, {
      cache: "no-store",
      ...(signal ? { signal } : {}),
    });
    if (res.status !== 200) return false;
    const id = res.headers.get("X-Camera-Frame-Id") || "";
    const blob = await res.blob();
    if (stopped || paused) return false;
    const bitmap = await createImageBitmap(blob);
    try {
      if (stopped || paused) return false;
      let outW = bitmap.width;
      let outH = bitmap.height;
      let isFrameRectified = false;

      if (rectifyToTable && calMapper && calMeta && context) {
        const sw = bitmap.width > 1920 ? 1920 : bitmap.width;
        const sh = bitmap.width > 1920 ? Math.max(16, Math.round(bitmap.height * (1920 / bitmap.width))) : bitmap.height;
        const maxDim = activeFps >= 15
          ? Math.min(1152, maxRectifiedWidth, sw)
          : Math.min(maxRectifiedWidth, sw);
        const aspect = calMeta.aspectRatio || (16 / 9);
        if (aspect >= 1) {
          outW = Math.max(64, Math.round(maxDim / 2) * 2);
          outH = Math.max(64, Math.round((outW / aspect) / 2) * 2);
        } else {
          outH = Math.max(64, Math.round(maxDim / 2) * 2);
          outW = Math.max(64, Math.round((outH * aspect) / 2) * 2);
        }
        const wantKey = `${calMeta.key}|${outW}x${outH}`;
        if (!calLut || calLutKey !== wantKey) {
          calLut = buildRectificationLut(calMapper, outW, outH);
          calLutKey = wantKey;
        }
        if (!scratchCanvas) {
          scratchCanvas = document.createElement("canvas");
          scratchCtx = scratchCanvas.getContext("2d", { willReadFrequently: true });
        }
        if (scratchCanvas.width !== sw || scratchCanvas.height !== sh) {
          scratchCanvas.width = sw;
          scratchCanvas.height = sh;
        }
        scratchCtx.drawImage(bitmap, 0, 0, sw, sh);
        const rawRgba = scratchCtx.getImageData(0, 0, sw, sh).data;
        if (canvas.width !== outW || canvas.height !== outH) {
          canvas.width = outW;
          canvas.height = outH;
          outImageData = null;
        }
        if (!outImageData || outImageData.width !== outW || outImageData.height !== outH) {
          outImageData = context.createImageData(outW, outH);
        }
        warpRgbaWithLut({ width: sw, height: sh, rgba: rawRgba }, calLut, outImageData.data);
        context.putImageData(outImageData, 0, 0);
        isFrameRectified = true;
      } else {
        if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
        }
        context?.drawImage(bitmap, 0, 0);
        isFrameRectified = false;
      }

      setRectifiedState(isFrameRectified);
      knownId = id;
      hasFirstFrame = true;
      if (hasManualFrame) {
        try { track?.requestFrame?.(); } catch {}
      }
      resolveFirst?.(true);
      onFrame?.({ width: outW, height: outH, frameId: id, rectified: isFrameRectified });
      return true;
    } finally {
      bitmap.close();
    }
  }

  void (async () => {
    try {
      const sRes = await fetch("/api/platform/camera/stream-settings", {
        cache: "no-store",
        ...(signal ? { signal } : {}),
      });
      if (sRes.ok) {
        const sData = await sRes.json();
        const srvFps = Number(sData?.targetFps);
        if (Number.isFinite(srvFps) && srvFps >= 1 && srvFps <= 30) {
          activeFps = Math.round(srvFps);
        }
      }
    } catch {}
    if (rectifyToTable) {
      await refreshCalibrationMap(true);
    }
    while (!stopped) {
      if (paused) {
        await new Promise(r => setTimeout(r, 150));
        continue;
      }
      const t0 = performance.now();
      let got = false;
      try {
        got = await pullOnce();
      } catch {
        got = false;
      }
      if (stopped) break;
      const targetDelay = got ? effectivePollMs() : Math.min(idleIntervalMs, effectivePollMs() * 2);
      const waitMs = Math.max(12, targetDelay - (performance.now() - t0));
      await new Promise(r => setTimeout(r, waitMs));
    }
  })();

  return {
    stream,
    stop,
    setTargetFps: (fps) => {
      const next = Math.max(1, Math.min(30, Math.round(Number(fps) || 10)));
      activeFps = next;
      return activeFps;
    },
    getTargetFps: () => activeFps,
    setPaused: (next) => {
      paused = Boolean(next);
      return paused;
    },
    isPaused: () => paused,
    isRectified: () => rectified,
    invalidateCalibration: () => {
      calLut = null;
      calLutKey = "";
      void refreshCalibrationMap(true);
    },
    hasFrame: () => hasFirstFrame,
    waitForFirstFrame: (timeoutMs = 12_000) => Promise.race([
      firstFramePromise,
      new Promise(r => setTimeout(() => r(false), timeoutMs)),
    ]),
  };
}

/**
 * Construct the scoped runtime SDK context passed into an add-on's `mount(sdk)` function.
 */
export function createAddonClientContext({
  addonId,
  boardId,
  board = null,
  stageHost = null,
  dashboardHost = null,
  settingsHost = null,
  aiPanelHost = null,
  outputHost = null,
  aiModuleId = null,
  registerAiProviderSlot = null,
  localClient = false,
  onSwitchBoard = null,
  onRefreshBoard = null,
} = {}) {
  const abortController = new AbortController();
  const cleanups = [];
  const loadedLinks = [];
  const baseUrl = `/extensions/${addonId}/`;
  let disposed = false;

  function onCleanup(fn) {
    if (typeof fn !== "function") return;
    if (disposed) {
      try { fn(); } catch {}
      return;
    }
    cleanups.push(fn);
  }

  function loadStylesheet(href) {
    const url = String(href || "").startsWith("/") ? href : `${baseUrl}${String(href || "").replace(/^\/+/, "")}`;
    if (!url.startsWith(baseUrl)) {
      throw new Error(`Add-on stylesheet must live under '${baseUrl}': got '${url}'`);
    }
    const existing = document.head.querySelector(`link[data-ttb-addon-css="${CSS.escape(addonId)}"][href="${CSS.escape(url)}"]`);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = url;
      link.dataset.ttbAddonCss = addonId;
      link.onload = () => resolve(link);
      link.onerror = () => reject(new Error(`Failed to load add-on stylesheet: ${url}`));
      document.head.append(link);
      loadedLinks.push(link);
    });
  }

  function setCustomStageActive(enabled) {
    if (!document.body) return;
    if (enabled) {
      document.body.dataset.addonCustomStage = "1";
      if (stageHost) stageHost.hidden = false;
    } else {
      delete document.body.dataset.addonCustomStage;
      if (stageHost) stageHost.hidden = true;
    }
  }

  function setTopbarSubtitle(text) {
    const el = document.getElementById("topbar-board-label");
    if (el && typeof text === "string" && text.trim()) {
      el.textContent = text.trim();
    }
  }

  /**
   * Register a top-row toggle switch (slider) right beside the Camera button,
   * matching Nemesis's "Camera effects" and Wargame / RPG's "Live camera" switch.
   * Automatically hidden and unbound when the add-on unmounts.
   */
  function setTopSwitch({
    label = "AI features",
    checked = false,
    onLabel = "On",
    offLabel = "Off",
    title = "",
    disabled = false,
    disabledTitle = "",
    disabledIndicator = "",
    onToggle = null,
  } = {}) {
    const btn = document.getElementById("addon-top-switch");
    const titleEl = document.getElementById("addon-top-switch-title");
    const indEl = document.getElementById("addon-top-switch-indicator");
    if (!btn) {
      return { setChecked() {}, setDisabled() {}, setLabel() {}, remove() {} };
    }
    let isChecked = Boolean(checked);
    let isDisabled = Boolean(disabled);
    let normalTitle = title || "";
    let curDisabledTitle = disabledTitle || "";
    let curDisabledIndicator = disabledIndicator || "";
    let active = true;

    const applyUi = () => {
      if (!active) return;
      btn.disabled = isDisabled;
      btn.setAttribute("aria-disabled", String(isDisabled));
      btn.setAttribute("aria-checked", String(isDisabled ? false : isChecked));
      btn.title = (isDisabled && curDisabledTitle) ? curDisabledTitle : normalTitle;
      if (indEl) {
        indEl.textContent = (isDisabled && curDisabledIndicator)
          ? curDisabledIndicator
          : (isChecked ? onLabel : offLabel);
      }
    };

    if (titleEl) titleEl.textContent = label;
    btn.hidden = false;
    applyUi();

    const handleClick = () => {
      if (!active || isDisabled || btn.disabled) return;
      const next = !isChecked;
      isChecked = next;
      applyUi();
      if (typeof onToggle === "function") {
        try {
          const result = onToggle(next);
          if (typeof result === "boolean") {
            isChecked = result;
            applyUi();
          }
        } catch {}
      }
    };
    btn.addEventListener("click", handleClick);

    const remove = () => {
      if (!active) return;
      active = false;
      btn.removeEventListener("click", handleClick);
      btn.hidden = true;
      btn.disabled = false;
      btn.removeAttribute("aria-disabled");
      btn.setAttribute("aria-checked", "false");
      btn.title = "";
      if (indEl) indEl.textContent = "Off";
    };
    onCleanup(remove);

    return {
      setChecked(val) {
        isChecked = Boolean(val);
        applyUi();
      },
      setDisabled(val, opts = null) {
        if (!active) return;
        isDisabled = Boolean(val);
        if (opts && typeof opts === "object") {
          if (typeof opts.title === "string") curDisabledTitle = opts.title;
          if (typeof opts.indicator === "string") curDisabledIndicator = opts.indicator;
        } else if (typeof opts === "string") {
          curDisabledTitle = opts;
        }
        applyUi();
      },
      setLabel(nextLabel, nextTitle) {
        if (!active) return;
        if (titleEl && typeof nextLabel === "string") titleEl.textContent = nextLabel;
        if (typeof nextTitle === "string") normalTitle = nextTitle;
        applyUi();
      },
      remove,
    };
  }

  async function apiFetch(relPath, init = {}) {
    const clean = String(relPath || "").replace(/^\/+/, "");
    return fetch(`${baseUrl}${clean}`, {
      signal: abortController.signal,
      ...init,
    });
  }

  async function getCameraStatus() {
    try {
      const res = await fetch("/api/camera/status", {
        cache: "no-store",
        signal: abortController.signal,
      });
      return res.ok ? await res.json() : null;
    } catch {
      return null;
    }
  }

  function onCameraStatusChange(callback, { pollMs = 3000 } = {}) {
    if (typeof callback !== "function") return () => {};
    let active = true;
    let lastJson = "";
    const emit = (status) => {
      if (!active || disposed) return;
      const key = JSON.stringify(status ?? null);
      if (key === lastJson) return;
      lastJson = key;
      try {
        callback(status, formatOutputCameraStatus(status));
      } catch {}
    };
    const onEvent = (event) => emit(event?.detail ?? null);
    window.addEventListener("ttb:output-camera-changed", onEvent);
    const poll = () => { void getCameraStatus().then(emit); };
    poll();
    const timer = window.setInterval(poll, pollMs);
    const stop = () => {
      if (!active) return;
      active = false;
      window.removeEventListener("ttb:output-camera-changed", onEvent);
      clearInterval(timer);
    };
    onCleanup(stop);
    return stop;
  }

  function openOutputCameraSettings() {
    if (typeof window.TT_BEAMER_OUTPUT_CAMERA?.openDialog === "function") {
      window.TT_BEAMER_OUTPUT_CAMERA.openDialog();
      return true;
    }
    const btn = document.getElementById("pi-output-open");
    if (btn) {
      btn.click();
      return true;
    }
    return false;
  }

  async function getLiveCameraFps() {
    try {
      const res = await fetch("/api/platform/camera/stream-settings", {
        cache: "no-store",
        signal: abortController.signal,
      });
      if (res.ok) {
        const data = await res.json();
        const fps = Number(data?.targetFps);
        if (Number.isFinite(fps) && fps >= 1 && fps <= 30) return Math.round(fps);
      }
    } catch {}
    const fallback = Number(board?.camera?.fps);
    return Number.isFinite(fallback) && fallback >= 1 ? Math.round(fallback) : 10;
  }

  async function setLiveCameraFps(fps) {
    const clamped = Math.max(1, Math.min(30, Math.round(Number(fps) || 10)));
    try {
      window.dispatchEvent(new CustomEvent("ttb:live-camera-fps-changed", {
        detail: { boardId, fps: clamped },
      }));
    } catch {}
    try {
      await fetch("/api/platform/camera/stream-settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fps: clamped }),
        signal: abortController.signal,
      });
    } catch {}
    if (boardId) {
      try {
        await fetch("/api/platform/config", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            boardId,
            config: { surface: { liveCameraFps: clamped } },
          }),
          signal: abortController.signal,
        });
      } catch {}
    }
    try { window.TT_BEAMER_PLATFORM_CONTROLS?.syncActiveBoard?.(boardId); } catch {}
    return clamped;
  }

  function onLiveCameraFpsChange(callback) {
    if (typeof callback !== "function") return () => {};
    const handler = (event) => {
      const fps = Number(event?.detail?.fps);
      if (Number.isFinite(fps) && fps >= 1 && fps <= 30) {
        try { callback(Math.round(fps)); } catch {}
      }
    };
    window.addEventListener("ttb:live-camera-fps-changed", handler);
    const stop = () => window.removeEventListener("ttb:live-camera-fps-changed", handler);
    onCleanup(stop);
    return stop;
  }

  /**
   * Build the exact same "Live camera FPS" row used by Wargame / RPG so
   * add-ons expose camera framerate identically in the Dashboard sidebar.
   */
  function createLiveFpsRow({ id = "addon-live-fps-select", label = "Live camera FPS" } = {}) {
    const row = document.createElement("div");
    row.className = "platform-live-row platform-live-fps-row";

    const lbl = document.createElement("span");
    lbl.className = "platform-field-label";
    lbl.textContent = label;

    const sel = document.createElement("select");
    sel.id = id;
    sel.className = "platform-fps-select";
    sel.setAttribute("aria-label", label);
    sel.title = "Target framerate for live tabletop camera (2 fps uses full 4K)";

    const defaultFps = Number(board?.camera?.fps) || 10;
    const populate = (curFps) => {
      const choices = LIVE_CAMERA_FPS_OPTIONS.includes(curFps)
        ? LIVE_CAMERA_FPS_OPTIONS
        : [...LIVE_CAMERA_FPS_OPTIONS, curFps].sort((a, b) => a - b);
      sel.replaceChildren();
      for (const val of choices) {
        sel.add(new Option(`${val} fps`, String(val), val === curFps, val === curFps));
      }
    };
    populate(defaultFps);
    sel.addEventListener("change", () => {
      const next = Number(sel.value) || 10;
      void setLiveCameraFps(next);
    });
    onLiveCameraFpsChange((nextFps) => {
      if (document.activeElement !== sel) {
        if (![...sel.options].some(o => Number(o.value) === nextFps)) populate(nextFps);
        sel.value = String(nextFps);
      }
    });
    void getLiveCameraFps().then((srvFps) => {
      if (!disposed && document.activeElement !== sel) {
        if (![...sel.options].some(o => Number(o.value) === srvFps)) populate(srvFps);
        sel.value = String(srvFps);
      }
    });

    row.append(lbl, sel);
    return { row, select: sel };
  }

  async function getCalibrationMap() {
    try {
      const q = boardId ? `?boardId=${encodeURIComponent(boardId)}` : "";
      const res = await fetch(`/api/platform/camera/calibration-map${q}`, {
        cache: "no-store",
        signal: abortController.signal,
      });
      return res.ok ? await res.json() : null;
    } catch {
      return null;
    }
  }

  function isCalibrationOrAlignActive() {
    if (typeof document === "undefined" || !document.body) return false;
    return (
      document.body.classList.contains("align-mode-active")
      || document.body.classList.contains("auto-calibration-active")
    );
  }

  function onCalibrationActivity(callback) {
    if (typeof callback !== "function" || typeof document === "undefined" || !document.body) return () => {};
    let active = true;
    let last = isCalibrationOrAlignActive();
    const emit = () => {
      if (!active || disposed) return;
      const next = isCalibrationOrAlignActive();
      if (next === last) return;
      last = next;
      try { callback(next); } catch {}
    };
    const obs = new MutationObserver(emit);
    obs.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    window.addEventListener("ttb:calibration-active", emit);
    try { callback(last); } catch {}
    const stop = () => {
      if (!active) return;
      active = false;
      obs.disconnect();
      window.removeEventListener("ttb:calibration-active", emit);
    };
    onCleanup(stop);
    return stop;
  }

  const camera = Object.freeze({
    getStatus: getCameraStatus,
    formatStatus: formatOutputCameraStatus,
    onStatusChange: onCameraStatusChange,
    openStream: (opts = {}) => {
      const handle = createOutputCameraStream({
        signal: abortController.signal,
        targetFps: Number(board?.camera?.fps) || 10,
        rectifyToTable: board?.calibrationMode === "table",
        boardId,
        ...opts,
      });
      onCleanup(() => handle.stop());
      return handle;
    },
    openSettings: openOutputCameraSettings,
    getLiveFps: getLiveCameraFps,
    setLiveFps: setLiveCameraFps,
    onLiveFpsChange: onLiveCameraFpsChange,
    createLiveFpsRow,
    getCalibrationMap,
    isCalibrationActive: isCalibrationOrAlignActive,
    onCalibrationActivity,
  });

  async function getAiStatus() {
    try {
      const res = await fetch("/api/platform/ai/provider-status", {
        cache: "no-store",
        signal: abortController.signal,
      });
      if (!res.ok) return null;
      const data = await res.json();
      return data?.status ?? null;
    } catch {
      return null;
    }
  }

  function onAiStatusChange(callback) {
    if (typeof callback !== "function") return () => {};
    let active = true;
    const emit = (status) => {
      if (!active || disposed) return;
      try { callback(status); } catch {}
    };
    const onEvent = (event) => {
      if (event?.detail) emit(event.detail);
      else void getAiStatus().then(emit);
    };
    window.addEventListener("ttb:ai-provider-changed", onEvent);
    void getAiStatus().then(emit);
    const stop = () => {
      if (!active) return;
      active = false;
      window.removeEventListener("ttb:ai-provider-changed", onEvent);
    };
    onCleanup(stop);
    return stop;
  }

  function openAiSettings(targetModuleId = null) {
    const modId = targetModuleId || aiModuleId || `${addonId}-ai`;
    if (typeof window.TT_BEAMER_AI_STUDIO_SETTINGS?.openAiSettingsPage === "function") {
      window.TT_BEAMER_AI_STUDIO_SETTINGS.openAiSettingsPage(modId);
      return true;
    }
    document.getElementById("open-settings-view")?.click?.();
    document.getElementById("settings-subtab-ai")?.click?.();
    return false;
  }

  function mountAiProviderSetup(containerEl) {
    if (!containerEl) return () => {};
    if (typeof registerAiProviderSlot === "function") {
      registerAiProviderSlot(containerEl);
    }
    const unmount = window.TT_BEAMER_AI_ACCESS?.mountProviderSetup?.(containerEl);
    const stop = () => {
      if (typeof registerAiProviderSlot === "function") registerAiProviderSlot(null);
      if (typeof unmount === "function") unmount();
    };
    onCleanup(stop);
    return stop;
  }

  async function testAiConnection() {
    const res = await fetch("/api/platform/ai/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal: abortController.signal,
    });
    return await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  }

  const ai = Object.freeze({
    getStatus: getAiStatus,
    onStatusChange: onAiStatusChange,
    openSettings: openAiSettings,
    mountProviderSetup: mountAiProviderSetup,
    testConnection: testAiConnection,
  });

  // ── Synchronized Board State & Action Dispatch (SDK v1.1.0) ────────────────
  let cachedSnapshot = null;

  function pushSnapshotToRuntime(nextSnapshot) {
    if (!nextSnapshot || typeof nextSnapshot !== "object") return;
    if (!boardId || !nextSnapshot.boardId || nextSnapshot.boardId === boardId) {
      cachedSnapshot = nextSnapshot;
    }
    if (typeof window !== "undefined") {
      try { window.TT_BEAMER_PLATFORM_OVERLAY?.setSnapshot?.(nextSnapshot); } catch {}
      try { window.TT_BEAMER_PLATFORM_HUD?.setSnapshot?.(nextSnapshot); } catch {}
    }
  }

  function getSnapshot() {
    if (typeof window !== "undefined") {
      const live = window.TT_BEAMER_PLATFORM_OVERLAY?.getSnapshot?.() || null;
      if (live && (!boardId || !live.boardId || live.boardId === boardId)) {
        cachedSnapshot = live;
        return live;
      }
    }
    return cachedSnapshot;
  }

  async function refreshState() {
    try {
      const q = boardId ? `?boardId=${encodeURIComponent(boardId)}` : "";
      const res = await fetch(`/api/platform/state${q}`, {
        cache: "no-store",
        signal: abortController.signal,
      });
      if (!res.ok) return getSnapshot();
      const data = await res.json().catch(() => null);
      const snap = data?.snapshot || null;
      if (snap) pushSnapshotToRuntime(snap);
      return snap || getSnapshot();
    } catch {
      return getSnapshot();
    }
  }

  async function patchBoardState(patch, { reset = false } = {}) {
    const res = await fetch("/api/platform/state", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ boardId, patch: patch && typeof patch === "object" ? patch : {}, reset: Boolean(reset) }),
      signal: abortController.signal,
    });
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (data?.snapshot) pushSnapshotToRuntime(data.snapshot);
    return {
      ok: Boolean(res.ok && data?.ok !== false),
      boardState: data?.boardState || data?.snapshot?.boardState || {},
      snapshot: data?.snapshot || getSnapshot(),
      ...(data?.error ? { error: data.error } : {}),
    };
  }

  async function invokeAction(action, payload = {}) {
    const res = await fetch(`/api/platform/extensions/${encodeURIComponent(addonId)}/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ boardId, action, payload }),
      signal: abortController.signal,
    });
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (data?.snapshot) pushSnapshotToRuntime(data.snapshot);
    return {
      ok: Boolean(res.ok && data?.ok !== false),
      result: data?.result ?? null,
      snapshot: data?.snapshot || getSnapshot(),
      ...(data?.error ? { error: data.error } : {}),
    };
  }

  function onStateChange(callback) {
    if (typeof callback !== "function") return () => {};
    let active = true;
    const emit = (snap) => {
      if (!active || disposed || !snap) return;
      if (boardId && snap.boardId && snap.boardId !== boardId) return;
      cachedSnapshot = snap;
      try { callback(snap, snap.boardState || {}); } catch {}
    };
    const handler = (event) => emit(event?.detail ?? null);
    if (typeof window !== "undefined") {
      window.addEventListener("ttb:platform-snapshot", handler);
    }
    const existing = getSnapshot();
    if (existing) emit(existing);
    else void refreshState().then((snap) => { if (snap) emit(snap); });

    const stop = () => {
      if (!active) return;
      active = false;
      if (typeof window !== "undefined") {
        window.removeEventListener("ttb:platform-snapshot", handler);
      }
    };
    onCleanup(stop);
    return stop;
  }

  const stateApi = Object.freeze({
    get: getSnapshot,
    getBoardState: () => getSnapshot()?.boardState || {},
    refresh: refreshState,
    patch: patchBoardState,
    onChange: onStateChange,
  });

  // ── Calibrated Board Canvas Overlay & /ssr Projector HUD (SDK v1.1.0) ─────
  const canvasRegistry = ensureAddonCanvasRegistry();
  const canvas = Object.freeze({
    registerOverlay(drawFn, opts = {}) {
      const targetBoardId = boardId || "*";
      const unreg = canvasRegistry.registerOverlay(targetBoardId, drawFn, opts);
      onCleanup(unreg);
      return unreg;
    },
    registerHud(drawHudFn, opts = {}) {
      const targetBoardId = boardId || "*";
      const unreg = canvasRegistry.registerHud(targetBoardId, drawHudFn, opts);
      onCleanup(unreg);
      return unreg;
    },
  });

  // ── Printed-Board Surface, Tap Hit-Testing & Artwork Refresh (SDK v1.1.0) ─
  function getBoardDefinition() {
    if (typeof window !== "undefined") {
      const active = window.TT_BEAMER_RUNTIME_BOARD_SWITCH?.getActiveBoard?.() || null;
      if (active && (!boardId || active.id === boardId)) return active;
    }
    return board;
  }

  function hitTestRoom(x, y) {
    const def = getBoardDefinition();
    const rooms = Array.isArray(def?.rooms) ? def.rooms : [];
    const matches = [];
    for (const room of rooms) {
      const poly = Array.isArray(room?.polygon) && room.polygon.length >= 3
        ? room.polygon
        : (Array.isArray(room?.points) && room.points.length >= 3 ? room.points : null);
      if (poly && pointInNormPolygon(x, y, poly)) {
        matches.push(room);
      }
    }
    return { room: matches[0] || null, rooms: matches };
  }

  let imageReloadSeq = 0;

  async function refreshBoardSurface({ reloadImage = false } = {}) {
    // Run catalog/board refresh FIRST so any same-board switchBoard() call
    // settles before we assign the cache-busted image URL (prevents Firefox
    // from reverting `#board-image.src` back to the unparameterized URL and
    // displaying its in-memory cached image).
    if (typeof onRefreshBoard === "function") {
      await onRefreshBoard();
    }
    if (reloadImage && typeof document !== "undefined") {
      const img = document.getElementById("board-image");
      if (img) {
        const rawSrc = img.getAttribute("src") || "";
        if (rawSrc.startsWith(baseUrl) || rawSrc.startsWith("/")) {
          const base = rawSrc
            .replace(/([?&])_ttb_r=[^&]+(&?)/g, (_, p1, p2) => (p2 ? p1 : ""))
            .replace(/[?&]$/, "");
          const sep = base.includes("?") ? "&" : "?";
          imageReloadSeq += 1;
          const freshUrl = `${base}${sep}_ttb_r=${Date.now()}-${imageReloadSeq}`;
          await new Promise((resolve) => {
            let settled = false;
            const done = () => {
              if (settled) return;
              settled = true;
              img.removeEventListener("load", done);
              img.removeEventListener("error", done);
              resolve();
            };
            img.addEventListener("load", done, { once: true });
            img.addEventListener("error", done, { once: true });
            img.src = freshUrl;
            setTimeout(done, 4000);
          });
        }
      }
    }
  }

  function onSurfaceTap(handler, { slopPx = 8, dashboardOnly = true, suppressRoomClick = false } = {}) {
    if (typeof handler !== "function" || typeof document === "undefined") return () => {};
    if (dashboardOnly && document.body?.dataset?.outputRole === "final-output") return () => {};
    const stageEl = document.getElementById("stage");
    if (!stageEl) return () => {};

    const prevDisableRoomClick = suppressRoomClick && document.body
      ? document.body.dataset.addonDisableRoomClick
      : undefined;
    if (suppressRoomClick && document.body) {
      document.body.dataset.addonDisableRoomClick = "1";
    }

    let down = null;
    const onPointerDown = (event) => {
      if (disposed || event.button !== 0) return;
      if (isCalibrationOrAlignActive()) return;
      if (event.target?.closest?.("button, input, select, textarea, a, [data-addon-no-tap]")) return;
      down = { x: event.clientX, y: event.clientY, pointerId: event.pointerId };
    };
    const onPointerUp = (event) => {
      if (!down || disposed || event.pointerId !== down.pointerId) return;
      const dx = event.clientX - down.x;
      const dy = event.clientY - down.y;
      down = null;
      if (Math.hypot(dx, dy) > slopPx) return;
      if (isCalibrationOrAlignActive()) return;
      const refEl = document.getElementById("fx-canvas") || document.getElementById("board-image") || stageEl;
      const rect = refEl.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      const x = (event.clientX - rect.left) / rect.width;
      const y = (event.clientY - rect.top) / rect.height;
      if (x < 0 || x > 1 || y < 0 || y > 1) return;
      const hit = hitTestRoom(x, y);
      try {
        handler({
          x,
          y,
          room: hit.room,
          roomId: hit.room?.id || null,
          rooms: hit.rooms,
          event,
        });
      } catch (err) {
        console.warn(`[addon-sdk:${addonId}] onTap handler error:`, err?.message || err);
      }
    };
    const onPointerCancel = () => { down = null; };

    stageEl.addEventListener("pointerdown", onPointerDown);
    stageEl.addEventListener("pointerup", onPointerUp);
    stageEl.addEventListener("pointercancel", onPointerCancel);
    const stop = () => {
      stageEl.removeEventListener("pointerdown", onPointerDown);
      stageEl.removeEventListener("pointerup", onPointerUp);
      stageEl.removeEventListener("pointercancel", onPointerCancel);
      if (suppressRoomClick && document.body) {
        if (prevDisableRoomClick === undefined) delete document.body.dataset.addonDisableRoomClick;
        else document.body.dataset.addonDisableRoomClick = prevDisableRoomClick;
      }
    };
    onCleanup(stop);
    return stop;
  }

  const surface = Object.freeze({
    getDefinition: getBoardDefinition,
    hitTestRoom,
    refresh: refreshBoardSurface,
    onTap: onSurfaceTap,
  });

  // ── Audio & Speech / Narrator Helper (SDK v1.1.0) ─────────────────────────
  const activeAudioNodes = new Set();

  function stopAllAudio() {
    for (const el of activeAudioNodes) {
      try {
        el.pause();
        el.currentTime = 0;
      } catch {}
    }
    activeAudioNodes.clear();
  }
  onCleanup(stopAllAudio);

  function playAudio(urlOrRel, { volume = 1, loop = false } = {}) {
    if (typeof Audio === "undefined") {
      return { audio: null, stop() {} };
    }
    const raw = String(urlOrRel || "").trim();
    const resolved = raw.startsWith("/") || raw.startsWith("data:") || raw.startsWith("blob:")
      ? raw
      : `${baseUrl}${raw.replace(/^\/+/, "")}`;
    const el = new Audio(resolved);
    el.volume = Math.max(0, Math.min(1, Number(volume) || 1));
    el.loop = Boolean(loop);
    activeAudioNodes.add(el);
    const stop = () => {
      activeAudioNodes.delete(el);
      try { el.pause(); el.currentTime = 0; } catch {}
    };
    el.addEventListener("ended", () => {
      if (!el.loop) activeAudioNodes.delete(el);
    });
    void el.play().catch(() => {});
    return { audio: el, stop };
  }

  async function speakText(text, {
    language = null,
    voiceModel = null,
    voiceProfile = null,
    fallbackBrowser = true,
  } = {}) {
    const clean = String(text || "").trim().slice(0, 600);
    if (!clean) return { ok: false, synthesized: false };
    try {
      const res = await fetch("/api/platform/tts/speak", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: clean, language, voiceModel, voiceProfile }),
        signal: abortController.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data?.synthesized) {
        if (typeof data.audioUrl === "string" && data.audioUrl) {
          playAudio(data.audioUrl);
        } else if (typeof data.audioBase64 === "string" && data.audioBase64) {
          playAudio(`data:${data.mimeType || "audio/wav"};base64,${data.audioBase64}`);
        }
        return data;
      }
    } catch {
      // Fall through to browser speechSynthesis if allowed
    }
    if (fallbackBrowser && typeof window !== "undefined" && window.speechSynthesis && typeof SpeechSynthesisUtterance !== "undefined") {
      try {
        const utter = new SpeechSynthesisUtterance(clean);
        if (language) utter.lang = language;
        window.speechSynthesis.speak(utter);
        return { ok: true, text: clean, synthesized: true, backend: "browser" };
      } catch {}
    }
    return { ok: false, text: clean, synthesized: false };
  }

  const audio = Object.freeze({
    play: playAudio,
    stopAll: stopAllAudio,
    speak: speakText,
  });

  // ── Built-in Animations, Spotlight Pings & Highlights (SDK v1.1.0) ────────
  const animations = Object.freeze({
    async ping({ x = 0.5, y = 0.5, color = "#38bdf8", label = "" } = {}) {
      const res = await fetch("/api/platform/tools/ping", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ boardId, position: [Number(x) || 0.5, Number(y) || 0.5], color, label }),
        signal: abortController.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (data?.snapshot) pushSnapshotToRuntime(data.snapshot);
      return data;
    },
    async setHighlights(highlights = [], { append = false } = {}) {
      const res = await fetch("/api/platform/tools/highlights", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ boardId, highlights: Array.isArray(highlights) ? highlights : [], append: Boolean(append) }),
        signal: abortController.signal,
      });
      return await res.json().catch(() => ({ ok: false }));
    },
    async clearHighlights() {
      return this.setHighlights([], { append: false });
    },
    clearAll() {
      if (typeof window !== "undefined" && typeof window.TT_BEAMER_RUNTIME_RUNTIME_CONTROLS?.executeClearAll === "function") {
        window.TT_BEAMER_RUNTIME_RUNTIME_CONTROLS.executeClearAll();
        return true;
      }
      return false;
    },
  });

  // ── Scoped Server-Sent Events (SSE) Helper (SDK v1.1.0) ───────────────────
  const events = Object.freeze({
    subscribe(relPath, handlers = {}) {
      const clean = String(relPath || "").replace(/^\/+/, "");
      const url = clean.startsWith(baseUrl) ? clean : `${baseUrl}${clean}`;
      if (!url.startsWith(baseUrl) || url.includes("..")) {
        throw new Error(`Add-on SSE path must live under '${baseUrl}': got '${url}'`);
      }
      if (typeof EventSource === "undefined") {
        return { close() {}, eventSource: null };
      }
      const es = new EventSource(url);
      const parseData = (raw) => {
        if (typeof raw !== "string") return raw;
        try { return JSON.parse(raw); } catch { return raw; }
      };
      const wrap = (fn) => (ev) => {
        if (disposed) return;
        try { fn(parseData(ev?.data), ev); } catch {}
      };
      if (typeof handlers === "function") {
        es.onmessage = wrap(handlers);
      } else if (handlers && typeof handlers === "object") {
        for (const [evName, fn] of Object.entries(handlers)) {
          if (typeof fn !== "function") continue;
          if (evName === "open") es.onopen = (ev) => { if (!disposed) try { fn(ev); } catch {} };
          else if (evName === "error") es.onerror = (ev) => { if (!disposed) try { fn(ev); } catch {} };
          else if (evName === "message") es.onmessage = wrap(fn);
          else es.addEventListener(evName, wrap(fn));
        }
      }
      const close = () => {
        try { es.close(); } catch {}
      };
      onCleanup(close);
      return { close, eventSource: es };
    },
  });

  function dispose() {
    if (disposed) return;
    disposed = true;
    abortController.abort();
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      try { fn(); } catch (err) {
        console.warn(`[addon-sdk:${addonId}] cleanup error:`, err?.message || err);
      }
    }
    for (const link of loadedLinks) {
      try { link.remove(); } catch {}
    }
    loadedLinks.length = 0;
    if (stageHost) {
      stageHost.replaceChildren();
      stageHost.hidden = true;
    }
    if (dashboardHost) {
      dashboardHost.replaceChildren();
    }
    if (settingsHost) {
      settingsHost.replaceChildren();
      settingsHost.hidden = true;
    }
    if (aiPanelHost) {
      aiPanelHost.replaceChildren();
    }
    if (outputHost) {
      outputHost.replaceChildren();
    }
    if (document.body?.dataset?.addonCustomStage === "1") {
      delete document.body.dataset.addonCustomStage;
    }
  }

  return {
    sdkVersion: ADDON_SDK_VERSION,
    addonId,
    boardId,
    board,
    baseUrl,
    stageHost,
    dashboardHost,
    settingsHost,
    aiPanelHost,
    outputHost,
    signal: abortController.signal,
    isLocalClient: () => Boolean(localClient),
    getTheme: getActiveTheme,
    onThemeChange: (cb) => {
      const stop = observeTheme(cb);
      onCleanup(stop);
      return stop;
    },
    loadStylesheet,
    setCustomStageActive,
    setTopbarSubtitle,
    setTopSwitch,
    apiFetch,
    invokeAction,
    state: stateApi,
    canvas,
    surface,
    audio,
    animations,
    events,
    camera,
    ai,
    onCleanup,
    switchBoard: (nextBoardId) => onSwitchBoard?.(nextBoardId),
    ui,
    dispose,
  };
}
