// TableTop Beamer Client Add-on SDK (v1.0.0)
// Provides Obsidian design-system UI primitives, scoped stylesheet management,
// theme synchronization, and lifecycle helpers for add-ons mounted natively
// inside TableTop Beamer's Dashboard, Stage, Settings, and /ssr Output.

import {
  buildBoardToCameraMapper,
  buildRectificationLut,
  warpRgbaWithLut,
} from "../runtime/vision/live-table-camera.js";

export const ADDON_SDK_VERSION = "1.0.0";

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
    camera,
    ai,
    onCleanup,
    switchBoard: (nextBoardId) => onSwitchBoard?.(nextBoardId),
    ui,
    dispose,
  };
}
