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
 * Construct the scoped runtime SDK context passed into an add-on's `mount(sdk)` function.
 */
export function createAddonClientContext({
  addonId,
  boardId,
  board = null,
  stageHost = null,
  dashboardHost = null,
  settingsHost = null,
  outputHost = null,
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
    onCleanup,
    switchBoard: (nextBoardId) => onSwitchBoard?.(nextBoardId),
    ui,
    dispose,
  };
}
