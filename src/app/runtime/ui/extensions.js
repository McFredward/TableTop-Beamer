// Community Add-ons UI (Settings -> Add-ons + Dashboard installed launcher)
// and /ssr outputScript bridge for TableTop Beamer.

const SSR_POLL_INTERVAL_MS = 4000;
const REMOVE_ARM_TIMEOUT_MS = 4500;

export function buildLocalAddonUrl(openPath, loc = window.location) {
  const pathStr = String(openPath || "");
  if (!pathStr.startsWith("/extensions/")) return "";
  const proto = loc?.protocol === "https:" ? "https:" : "http:";
  const port = loc?.port ? `:${loc.port}` : "";
  return `${proto}//127.0.0.1${port}${pathStr}`;
}

function resolveAddonHref(openPath, localClient) {
  if (!openPath || typeof openPath !== "string" || !openPath.startsWith("/extensions/")) return "";
  return localClient ? buildLocalAddonUrl(openPath) : openPath;
}

function createExternalLinkIcon() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "dashboard-tool-icon");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", "M14 5h5v5M10 14 19 5M19 14v5H5V5h5");
  svg.append(path);
  return svg;
}

function createPuzzleIcon() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "dashboard-tool-icon");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", "M4 8a2 2 0 0 1 2-2h3.2a1.8 1.8 0 1 1 3.6 0H16a2 2 0 0 1 2 2v3.2a1.8 1.8 0 1 1 0 3.6V18a2 2 0 0 1-2 2h-3.2a1.8 1.8 0 1 0-3.6 0H6a2 2 0 0 1-2-2v-3.2a1.8 1.8 0 1 0 0-3.6Z");
  svg.append(path);
  return svg;
}

function initSsrOutputBridge() {
  const loadedScripts = new Set();

  async function syncOutputScripts() {
    try {
      const response = await fetch("/api/platform/extensions", { cache: "no-store" });
      if (!response.ok) return;
      const data = await response.json();
      const list = Array.isArray(data?.extensions) ? data.extensions : [];
      for (const ext of list) {
        const scriptUrl = typeof ext?.outputScript === "string" ? ext.outputScript : "";
        if (!scriptUrl.startsWith("/extensions/") || loadedScripts.has(scriptUrl)) continue;
        loadedScripts.add(scriptUrl);
        import(scriptUrl).catch((err) => {
          loadedScripts.delete(scriptUrl);
          console.warn(`[extensions] Failed to load outputScript '${scriptUrl}':`, err?.message || err);
        });
      }
    } catch {
      // Transient server restart or network hiccup; next poll retries cleanly.
    }
  }

  void syncOutputScripts();
  window.setInterval(syncOutputScripts, SSR_POLL_INTERVAL_MS);
}

function initDashboardExtensionsUi() {
  const launcherEl = document.getElementById("dashboard-addons-launcher");
  const listEl = document.getElementById("addons-list");
  const statusEl = document.getElementById("addons-status");
  const remoteNoticeEl = document.getElementById("addons-remote-notice");
  const addonsTabBtn = document.getElementById("settings-subtab-addons");
  const settingsBtn = document.getElementById("open-settings-view");

  if (!launcherEl && !listEl) return;

  const state = {
    extensions: [],
    available: [],
    localClient: false,
    busyIds: new Map(), // id -> "installing" | "updating" | "removing"
    errorsById: new Map(), // id -> error message
    armedRemoveId: null,
    armTimer: null,
    loadedOnce: false,
  };

  function setStatus(message, isError = false) {
    if (!statusEl) return;
    const text = String(message || "").trim();
    statusEl.textContent = text;
    statusEl.hidden = !text;
    statusEl.classList.toggle("is-error", Boolean(isError && text));
  }

  function disarmRemove() {
    state.armedRemoveId = null;
    if (state.armTimer) {
      clearTimeout(state.armTimer);
      state.armTimer = null;
    }
  }

  function renderDashboardLauncher() {
    if (!launcherEl) return;
    const launchable = state.extensions.filter(
      ext => !ext?.builtin && typeof ext?.openPath === "string" && ext.openPath.startsWith("/extensions/"),
    );
    launcherEl.replaceChildren();
    if (launchable.length === 0) {
      launcherEl.hidden = true;
      return;
    }
    for (const ext of launchable) {
      const link = document.createElement("a");
      link.className = "dashboard-tool-button dashboard-addon-open-btn";
      link.href = resolveAddonHref(ext.openPath, state.localClient);
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.dataset.addonOpen = ext.id;

      const labelSpan = document.createElement("span");
      labelSpan.textContent = `Open ${ext.name || ext.id}`;

      const extIcon = createExternalLinkIcon();
      extIcon.classList.add("dashboard-addon-open-chevron");

      link.append(createPuzzleIcon(), labelSpan, extIcon);
      launcherEl.append(link);
    }
    launcherEl.hidden = false;
  }

  function buildBadge(text, variant = "") {
    const span = document.createElement("span");
    span.className = variant ? `addon-badge is-${variant}` : "addon-badge";
    span.textContent = text;
    return span;
  }

  function renderAddonsList() {
    if (!listEl) return;
    const loadedById = new Map(state.extensions.map(ext => [ext.id, ext]));
    const catalogIds = new Set(state.available.map(entry => entry.id));

    const cards = [];
    for (const entry of state.available) {
      const live = loadedById.get(entry.id) || null;
      cards.push({
        id: entry.id,
        name: entry.name || live?.name || entry.id,
        label: entry.label || `${entry.name || entry.id} Addon`,
        description: entry.description || live?.description || "",
        author: entry.author || "",
        repository: entry.repository || "",
        homepage: entry.homepage || "",
        commit: entry.commit || "",
        installedCommit: entry.installedCommit || "",
        installed: Boolean(entry.installed || live),
        managed: Boolean(entry.managed),
        developerFolder: Boolean(entry.developerFolder),
        update: Boolean(entry.update),
        restartRequired: Boolean(entry.restartRequired),
        localOverride: Boolean(entry.localOverride),
        installing: Boolean(entry.installing || state.busyIds.get(entry.id) === "installing"),
        updating: Boolean(state.busyIds.get(entry.id) === "updating"),
        removing: Boolean(entry.removing || state.busyIds.get(entry.id) === "removing"),
        openPath: live?.openPath || null,
        inCatalog: true,
      });
    }

    for (const ext of state.extensions) {
      if (ext?.builtin || catalogIds.has(ext.id)) continue;
      cards.push({
        id: ext.id,
        name: ext.name || ext.id,
        label: ext.name || ext.id,
        description: ext.description || "",
        author: "",
        repository: "",
        homepage: "",
        commit: "",
        installedCommit: "",
        installed: true,
        managed: false,
        developerFolder: true,
        update: false,
        restartRequired: false,
        localOverride: false,
        installing: false,
        updating: false,
        removing: false,
        openPath: ext.openPath || null,
        inCatalog: false,
      });
    }

    if (remoteNoticeEl) {
      remoteNoticeEl.hidden = state.localClient || cards.length === 0;
    }

    listEl.replaceChildren();
    if (cards.length === 0) {
      const empty = document.createElement("div");
      empty.className = "addon-empty-state";
      const title = document.createElement("strong");
      title.textContent = "No add-ons available yet";
      const copy = document.createElement("p");
      copy.className = "settings-hint";
      copy.textContent = "Reviewed community add-ons will appear here once published. Developers can also place an extension folder under extensions/<id>/ and restart TableTop Beamer.";
      empty.append(title, copy);
      listEl.append(empty);
      return;
    }

    for (const item of cards) {
      const card = document.createElement("article");
      card.className = "addon-card";
      card.dataset.addonId = item.id;

      const head = document.createElement("div");
      head.className = "addon-card-head";

      const titleWrap = document.createElement("div");
      titleWrap.className = "addon-card-title-wrap";

      const title = document.createElement("h3");
      title.className = "addon-card-title";
      title.textContent = item.name;
      titleWrap.append(title);

      if (item.author || item.repository) {
        const meta = document.createElement("div");
        meta.className = "addon-card-meta";
        if (item.author) {
          const authorSpan = document.createElement("span");
          authorSpan.textContent = `by ${item.author}`;
          meta.append(authorSpan);
        }
        if (item.repository && item.homepage) {
          const repoLink = document.createElement("a");
          repoLink.className = "addon-repo-link";
          repoLink.href = item.homepage;
          repoLink.target = "_blank";
          repoLink.rel = "noopener noreferrer";
          repoLink.textContent = item.repository;
          meta.append(repoLink);
        }
        if (item.commit) {
          const sha = document.createElement("code");
          sha.className = "addon-commit-pill";
          sha.title = `Pinned commit ${item.commit}`;
          sha.textContent = item.commit.slice(0, 7);
          meta.append(sha);
        }
        titleWrap.append(meta);
      }

      const badges = document.createElement("div");
      badges.className = "addon-card-badges";
      if (item.restartRequired) {
        badges.append(buildBadge("Restart required", "warn"));
      } else if (item.update) {
        badges.append(buildBadge("Update available", "warn"));
      } else if (item.installed) {
        badges.append(buildBadge("Installed", "ok"));
      }
      if (item.developerFolder) {
        badges.append(buildBadge("Developer folder", "muted"));
      }
      if (item.localOverride) {
        badges.append(buildBadge("Local catalog", "accent"));
      }

      head.append(titleWrap, badges);
      card.append(head);

      if (item.description) {
        const desc = document.createElement("p");
        desc.className = "addon-card-desc";
        desc.textContent = item.description;
        card.append(desc);
      }

      const actions = document.createElement("div");
      actions.className = "addon-card-actions";

      const isBusy = item.installing || item.updating || item.removing;

      if (item.installed && item.openPath) {
        const openLink = document.createElement("a");
        openLink.className = "rd-btn rd-btn-primary addon-open-link";
        openLink.href = resolveAddonHref(item.openPath, state.localClient);
        openLink.target = "_blank";
        openLink.rel = "noopener noreferrer";
        openLink.dataset.addonAction = "open";
        openLink.textContent = `Open ${item.name}`;
        actions.append(openLink);
      }

      if (!item.installed && item.inCatalog && !item.developerFolder) {
        const installBtn = document.createElement("button");
        installBtn.type = "button";
        installBtn.className = "rd-btn rd-btn-primary";
        installBtn.dataset.addonAction = "install";
        installBtn.disabled = isBusy || !state.localClient;
        installBtn.textContent = item.installing ? "Installing…" : "Install";
        installBtn.addEventListener("click", () => void triggerInstall(item, false));
        actions.append(installBtn);
      }

      if (item.update && item.managed && !item.restartRequired) {
        const updateBtn = document.createElement("button");
        updateBtn.type = "button";
        updateBtn.className = "rd-btn rd-btn-ghost";
        updateBtn.dataset.addonAction = "update";
        updateBtn.disabled = isBusy || !state.localClient;
        updateBtn.textContent = item.updating ? "Updating…" : "Update";
        updateBtn.addEventListener("click", () => void triggerInstall(item, true));
        actions.append(updateBtn);
      }

      if (item.installed && item.managed) {
        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        const isArmed = state.armedRemoveId === item.id;
        removeBtn.className = isArmed ? "rd-btn rd-btn-ghost is-danger is-armed" : "rd-btn rd-btn-ghost is-danger";
        removeBtn.dataset.addonAction = "remove";
        removeBtn.disabled = isBusy || !state.localClient;
        removeBtn.textContent = item.removing ? "Removing…" : (isArmed ? "Confirm remove" : "Remove");
        removeBtn.addEventListener("click", () => {
          if (state.armedRemoveId !== item.id) {
            disarmRemove();
            state.armedRemoveId = item.id;
            state.armTimer = setTimeout(() => {
              state.armedRemoveId = null;
              renderAddonsList();
            }, REMOVE_ARM_TIMEOUT_MS);
            renderAddonsList();
            return;
          }
          disarmRemove();
          void triggerRemove(item);
        });
        actions.append(removeBtn);
      }

      if (actions.childElementCount > 0) {
        card.append(actions);
      }

      if (item.restartRequired) {
        const note = document.createElement("p");
        note.className = "addon-card-note";
        note.textContent = "Update installed. Restart TableTop Beamer to activate the new version.";
        card.append(note);
      } else if (item.developerFolder) {
        const note = document.createElement("p");
        note.className = "addon-card-note";
        note.textContent = `Loaded from local folder extensions/${item.id}/. Managed manually.`;
        card.append(note);
      }

      const cardErr = state.errorsById.get(item.id);
      if (cardErr) {
        const errEl = document.createElement("p");
        errEl.className = "addon-card-error";
        errEl.setAttribute("role", "alert");
        errEl.textContent = cardErr;
        card.append(errEl);
      }

      listEl.append(card);
    }
  }

  function renderAll() {
    renderDashboardLauncher();
    renderAddonsList();
  }

  async function refresh() {
    try {
      const response = await fetch("/api/platform/extensions", { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      state.extensions = Array.isArray(data?.extensions) ? data.extensions : [];
      state.available = Array.isArray(data?.available) ? data.available : [];
      state.localClient = Boolean(data?.localClient);
      state.loadedOnce = true;
      renderAll();
    } catch (err) {
      if (state.loadedOnce) {
        setStatus(`Could not load add-ons: ${err?.message || err}`, true);
      }
    }
  }

  async function triggerInstall(item, isUpdate) {
    if (state.busyIds.has(item.id)) return;
    disarmRemove();
    state.errorsById.delete(item.id);
    state.busyIds.set(item.id, isUpdate ? "updating" : "installing");
    setStatus(isUpdate ? `Updating ${item.name}…` : `Downloading and installing ${item.name}…`);
    renderAll();

    try {
      const response = await fetch(`/api/platform/extensions/${encodeURIComponent(item.id)}/install`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data?.ok === false) {
        throw new Error(data?.error || `Install failed (HTTP ${response.status}).`);
      }
      if (Array.isArray(data.extensions)) state.extensions = data.extensions;
      if (Array.isArray(data.available)) state.available = data.available;
      if (data.restartRequired) {
        setStatus(`${item.name} updated. Restart TableTop Beamer to apply.`);
      } else {
        setStatus(`${item.name} is ready.`);
      }
    } catch (err) {
      const msg = err?.message || String(err);
      state.errorsById.set(item.id, msg);
      setStatus(msg, true);
    } finally {
      state.busyIds.delete(item.id);
      renderAll();
    }
  }

  async function triggerRemove(item) {
    if (state.busyIds.has(item.id)) return;
    state.errorsById.delete(item.id);
    state.busyIds.set(item.id, "removing");
    setStatus(`Removing ${item.name}…`);
    renderAll();

    try {
      const response = await fetch(`/api/platform/extensions/${encodeURIComponent(item.id)}/uninstall`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data?.ok === false) {
        throw new Error(data?.error || `Remove failed (HTTP ${response.status}).`);
      }
      if (Array.isArray(data.extensions)) state.extensions = data.extensions;
      if (Array.isArray(data.available)) state.available = data.available;
      setStatus(`${item.name} removed. Saved data in extensions/${item.id}-data/ was kept.`);
    } catch (err) {
      const msg = err?.message || String(err);
      state.errorsById.set(item.id, msg);
      setStatus(msg, true);
    } finally {
      state.busyIds.delete(item.id);
      renderAll();
    }
  }

  addonsTabBtn?.addEventListener("click", () => void refresh());
  settingsBtn?.addEventListener("click", () => {
    if (document.body.dataset.settingsSection === "addons") void refresh();
  });

  window.TT_BEAMER_EXTENSIONS_UI = { refresh, buildLocalAddonUrl };
  void refresh();
}

const normalizedPath = window.location.pathname.replace(/\/$/, "") || "/";
if (normalizedPath === "/ssr") {
  initSsrOutputBridge();
} else if (
  document.body?.dataset?.outputRole !== "final-output"
  && !normalizedPath.startsWith("/output")
) {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initDashboardExtensionsUi, { once: true });
  } else {
    initDashboardExtensionsUi();
  }
}
