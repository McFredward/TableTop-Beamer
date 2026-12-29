// TableTop Beamer Client Add-on SDK (v1.0.0)
// Provides Obsidian design-system UI primitives, scoped stylesheet management,
// theme synchronization, and lifecycle helpers for add-ons mounted natively
// inside TableTop Beamer's Dashboard, Stage, Settings, and /ssr Output.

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

/**
 * Create a cross-browser MediaStream fed exclusively from TableTop Beamer's
 * central `/output/` camera endpoint (`/api/camera/latest.jpg`).
 * NEVER calls `navigator.mediaDevices.getUserMedia` in the Dashboard and works
 * in Chrome, Edge, Firefox, and Safari (falls back cleanly when
 * `CanvasCaptureMediaStreamTrack.requestFrame` is unavailable).
 */
export function createOutputCameraStream({
  signal = null,
  pollIntervalMs = 80,
  idleIntervalMs = 450,
  onFrame = null,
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
    stream = typeof canvas.captureStream === "function" ? canvas.captureStream(15) : new MediaStream();
  }

  const track = stream.getVideoTracks()[0] || null;
  let stopped = false;
  let knownId = "";
  let hasFirstFrame = false;
  let resolveFirst = null;
  const firstFramePromise = new Promise((resolve) => { resolveFirst = resolve; });

  const stop = () => {
    if (stopped) return;
    stopped = true;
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
    });
    track.getCapabilities = () => ({});
    track.stop = () => {
      stopped = true;
      origStop();
    };
  }

  if (signal) {
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  }

  async function pullOnce() {
    if (stopped) return false;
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
    if (stopped) return false;
    const bitmap = await createImageBitmap(blob);
    try {
      if (stopped) return false;
      if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
      }
      context?.drawImage(bitmap, 0, 0);
      knownId = id;
      hasFirstFrame = true;
      if (hasManualFrame) {
        try { track?.requestFrame?.(); } catch {}
      }
      resolveFirst?.(true);
      onFrame?.({ width: bitmap.width, height: bitmap.height, frameId: id });
      return true;
    } finally {
      bitmap.close();
    }
  }

  void (async () => {
    while (!stopped) {
      let got = false;
      try {
        got = await pullOnce();
      } catch {
        got = false;
      }
      if (stopped) break;
      await new Promise(r => setTimeout(r, got ? pollIntervalMs : idleIntervalMs));
    }
  })();

  return {
    stream,
    stop,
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

  const camera = Object.freeze({
    getStatus: getCameraStatus,
    formatStatus: formatOutputCameraStatus,
    onStatusChange: onCameraStatusChange,
    openStream: (opts = {}) => {
      const handle = createOutputCameraStream({ signal: abortController.signal, ...opts });
      onCleanup(() => handle.stop());
      return handle;
    },
    openSettings: openOutputCameraSettings,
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
    apiFetch,
    camera,
    ai,
    onCleanup,
    switchBoard: (nextBoardId) => onSwitchBoard?.(nextBoardId),
    ui,
    dispose,
  };
}
