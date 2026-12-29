// Board-First Community Add-ons Host, Settings -> Add-ons Manager,
// and board-scoped /ssr Output Host for TableTop Beamer.

import { createAddonClientContext } from "../../lib/addon-sdk.js";

const SSR_POLL_INTERVAL_MS = 1500;
const REMOVE_ARM_TIMEOUT_MS = 4500;

function resolveExtensionForBoard(board, extensionsList) {
  if (!board) return null;
  const addonId = board.addonId || board.platform?.addon?.id || null;
  if (addonId) {
    return extensionsList.find(ext => ext.id === addonId) || null;
  }
  return extensionsList.find(ext => ext?.board?.id === board.id) || null;
}

function initSsrOutputHost() {
  const outputHost = document.createElement("div");
  outputHost.id = "addon-ssr-output-host";
  outputHost.className = "addon-ssr-output-host";
  document.body?.append(outputHost);

  let extensions = [];
  let activeBoardId = window.TT_BEAMER_RUNTIME_BOARD_SWITCH?.getActiveBoardId?.() || "";
  let mounted = null; // { addonId, boardId, moduleUrl, sdk, cleanup }
  let mountSeq = 0;

  async function unmountCurrent() {
    if (!mounted) return;
    const prev = mounted;
    mounted = null;
    try {
      if (typeof prev.cleanup === "function") await prev.cleanup();
    } catch (err) {
      console.warn(`[extensions:ssr] unmount failed for '${prev.addonId}':`, err?.message || err);
    }
    prev.sdk?.dispose?.();
  }

  async function syncMountedOutput() {
    const seq = ++mountSeq;
    const currentBoard = window.TT_BEAMER_RUNTIME_BOARD_SWITCH?.getActiveBoard?.() || null;
    const boardId = activeBoardId || currentBoard?.id || "";
    const targetExt = boardId
      ? (resolveExtensionForBoard(currentBoard || { id: boardId }, extensions)
        || extensions.find(ext => ext?.board?.id === boardId)
        || null)
      : null;

    const moduleUrl = targetExt?.outputModule || targetExt?.outputScript || null;
    if (!targetExt || !moduleUrl || !moduleUrl.startsWith(`/extensions/${targetExt.id}/`)) {
      await unmountCurrent();
      return;
    }
    if (mounted && mounted.addonId === targetExt.id && mounted.moduleUrl === moduleUrl) {
      return;
    }

    await unmountCurrent();
    if (seq !== mountSeq) return;

    const sdk = createAddonClientContext({
      addonId: targetExt.id,
      boardId: targetExt.board?.id || boardId,
      board: targetExt.board || null,
      outputHost,
      localClient: true,
    });

    try {
      const mod = await import(moduleUrl);
      if (seq !== mountSeq) {
        sdk.dispose();
        return;
      }
      let cleanup = null;
      if (typeof mod?.mount === "function") {
        const res = await mod.mount(sdk);
        cleanup = typeof res === "function" ? res : (typeof res?.unmount === "function" ? () => res.unmount() : null);
      } else if (typeof mod?.unmount === "function") {
        cleanup = () => mod.unmount();
      }
      if (seq !== mountSeq) {
        try { await cleanup?.(); } catch {}
        sdk.dispose();
        return;
      }
      mounted = { addonId: targetExt.id, boardId, moduleUrl, sdk, cleanup };
    } catch (err) {
      console.warn(`[extensions:ssr] Failed to mount outputModule '${moduleUrl}':`, err?.message || err);
      sdk.dispose();
    }
  }

  async function pollExtensions() {
    try {
      const response = await fetch("/api/platform/extensions", { cache: "no-store" });
      if (!response.ok) return;
      const data = await response.json();
      extensions = Array.isArray(data?.extensions) ? data.extensions : [];
      if (typeof data?.activeBoardId === "string" && data.activeBoardId) {
        activeBoardId = data.activeBoardId;
      } else {
        const currentId = window.TT_BEAMER_RUNTIME_BOARD_SWITCH?.getActiveBoardId?.() || "";
        if (currentId) activeBoardId = currentId;
      }
      await syncMountedOutput();
    } catch {
      // Transient server restart; next poll retries cleanly.
    }
  }

  window.addEventListener("ttb:board-changed", (event) => {
    const nextId = event?.detail?.boardId || "";
    if (nextId && nextId !== activeBoardId) {
      activeBoardId = nextId;
      void syncMountedOutput();
    }
  });

  void pollExtensions();
  window.setInterval(pollExtensions, SSR_POLL_INTERVAL_MS);
}

function initDashboardExtensionsHost() {
  const stageHost = document.getElementById("addon-stage-host");
  const dashboardHost = document.getElementById("dashboard-addon-host");
  const settingsHost = document.getElementById("settings-addon-board-host");
  const listEl = document.getElementById("addons-list");
  const statusEl = document.getElementById("addons-status");
  const remoteNoticeEl = document.getElementById("addons-remote-notice");
  const addonsTabBtn = document.getElementById("settings-subtab-addons");
  const settingsBtn = document.getElementById("open-settings-view");
  const dashboardBtn = document.getElementById("open-dashboard-view");
  const controlPanel = document.getElementById("control-panel");

  if (!listEl && !dashboardHost && !stageHost) return;

  const state = {
    extensions: [],
    available: [],
    localClient: false,
    busyIds: new Map(),
    errorsById: new Map(),
    armedRemoveId: null,
    armTimer: null,
    loadedOnce: false,
    activeBoard: null,
    mounted: null, // { addonId, boardId, moduleUrl, sdk, cleanup, settingsCleanup }
    mountSeq: 0,
    registeredAiTabs: new Map(), // moduleId -> { addonId, moduleUrl }
  };

  function syncAddonSettingsContributions() {
    const aiHub = window.TT_BEAMER_AI_STUDIO_SETTINGS;
    if (!aiHub?.registerAddonAiModule) return;

    const desiredIds = new Set();
    for (const ext of state.extensions) {
      const aiSpec = ext?.settings?.ai;
      if (!aiSpec?.id || !aiSpec?.module) continue;
      desiredIds.add(aiSpec.id);
      const prev = state.registeredAiTabs.get(aiSpec.id);
      if (prev && prev.addonId === ext.id && prev.moduleUrl === aiSpec.module) continue;
      if (prev) {
        aiHub.unregisterAddonAiModule?.(aiSpec.id);
      }
      const ok = aiHub.registerAddonAiModule({
        id: aiSpec.id,
        addonId: ext.id,
        boardId: ext.board?.id || ext.id,
        title: aiSpec.title || `${ext.name || ext.id} AI`,
        subtitle: aiSpec.subtitle || "",
        scopeLabel: aiSpec.scopeLabel || "Cloud",
        scopeKind: aiSpec.scopeKind || "cloud",
        usesSharedModelAccess: aiSpec.usesSharedModelAccess !== false,
        moduleUrl: aiSpec.module,
        mount: async (panelEl, { registerProviderSlot } = {}) => {
          const aiSdk = createAddonClientContext({
            addonId: ext.id,
            boardId: ext.board?.id || ext.id,
            board: ext.board || null,
            aiPanelHost: panelEl,
            aiModuleId: aiSpec.id,
            registerAiProviderSlot: registerProviderSlot,
            localClient: state.localClient,
            onSwitchBoard: (nextBoardId) => {
              window.TT_BEAMER_RUNTIME_BOARD_SWITCH?.switchBoard?.(nextBoardId, {
                emitLiveContext: true,
                reason: "addon-ai-switch-board",
              });
            },
          });
          const mod = await import(aiSpec.module);
          let cleanup = null;
          if (typeof mod?.mount === "function") {
            const res = await mod.mount(aiSdk);
            cleanup = typeof res === "function" ? res : (typeof res?.unmount === "function" ? () => res.unmount() : null);
          }
          return async () => {
            try { await cleanup?.(); } catch {}
            aiSdk.dispose();
          };
        },
      });
      if (ok) {
        state.registeredAiTabs.set(aiSpec.id, { addonId: ext.id, moduleUrl: aiSpec.module });
      }
    }

    for (const modId of [...state.registeredAiTabs.keys()]) {
      if (!desiredIds.has(modId)) {
        aiHub.unregisterAddonAiModule?.(modId);
        state.registeredAiTabs.delete(modId);
      }
    }
  }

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

  function syncDashboardHostVisibility() {
    const isAddon = Boolean(state.mounted);
    const inSettings = controlPanel?.dataset?.activeView === "settings";
    if (dashboardHost) {
      dashboardHost.classList.toggle("modular-panel-hidden", !isAddon);
      if (inSettings) {
        dashboardHost.hidden = true;
      } else {
        dashboardHost.hidden = !isAddon;
        if (isAddon) {
          dashboardHost.classList.remove("view-hidden");
          dashboardHost.setAttribute("aria-hidden", "false");
          if ("inert" in dashboardHost) dashboardHost.inert = false;
        }
      }
    }
    if (settingsHost) {
      const showSettings = isAddon && settingsHost.childElementCount > 0;
      settingsHost.classList.toggle("modular-panel-hidden", !showSettings);
    }
  }

  async function unmountActiveAddon() {
    const prev = state.mounted;
    const hadAddonAttrs = Boolean(
      document.body?.dataset?.addonActive
      || document.body?.dataset?.addonBoardId
      || document.body?.dataset?.addonCustomStage,
    );
    if (!prev && !hadAddonAttrs) {
      syncDashboardHostVisibility();
      return;
    }
    state.mounted = null;
    if (prev) {
      try {
        if (typeof prev.cleanup === "function") await prev.cleanup();
      } catch (err) {
        console.warn(`[extensions] unmount failed for '${prev.addonId}':`, err?.message || err);
      }
      try {
        if (typeof prev.settingsCleanup === "function") await prev.settingsCleanup();
      } catch (err) {
        console.warn(`[extensions] settings unmount failed for '${prev.addonId}':`, err?.message || err);
      }
      prev.sdk?.dispose?.();
    }
    if (document.body) {
      delete document.body.dataset.addonActive;
      delete document.body.dataset.addonBoardId;
      delete document.body.dataset.addonCustomStage;
    }
    syncDashboardHostVisibility();
    try { window.TT_BEAMER_RUNTIME_RUNTIME_CONTROLS?.syncSettingsSubtabVisibility?.(); } catch {}
    try { window.TT_BEAMER_PLATFORM_CONTROLS?.syncActiveBoard?.(); } catch {}
  }

  async function syncMountedAddonForBoard(board) {
    const seq = ++state.mountSeq;
    const targetBoard = board || window.TT_BEAMER_RUNTIME_BOARD_SWITCH?.getActiveBoard?.() || null;
    state.activeBoard = targetBoard;
    const addonMeta = resolveExtensionForBoard(targetBoard, state.extensions)
      || (targetBoard?.platform?.addon?.id ? {
        id: targetBoard.platform.addon.id,
        name: targetBoard.platform.addon.name || targetBoard.label,
        board: targetBoard.platform.addon.board || null,
        dashboardModule: targetBoard.platform.addon.dashboardModule || null,
        settingsModule: targetBoard.platform.addon.settingsModule || null,
      } : null);

    const isAddonBoard = Boolean(
      targetBoard && (targetBoard.addonId || targetBoard.platform?.gameCategory === "addon" || addonMeta?.board?.id === targetBoard.id),
    );
    if (!isAddonBoard || !addonMeta) {
      await unmountActiveAddon();
      return;
    }

    const moduleUrl = addonMeta.dashboardModule || null;
    if (
      state.mounted
      && state.mounted.addonId === addonMeta.id
      && state.mounted.boardId === targetBoard.id
      && state.mounted.moduleUrl === moduleUrl
    ) {
      syncDashboardHostVisibility();
      return;
    }

    await unmountActiveAddon();
    if (seq !== state.mountSeq) return;

    if (document.body) {
      document.body.dataset.addonActive = "1";
      document.body.dataset.addonBoardId = targetBoard.id;
    }

    const sdk = createAddonClientContext({
      addonId: addonMeta.id,
      boardId: targetBoard.id,
      board: addonMeta.board || targetBoard.platform?.addon?.board || null,
      stageHost,
      dashboardHost,
      settingsHost,
      aiModuleId: addonMeta.settings?.ai?.id || targetBoard.platform?.addon?.settings?.ai?.id || null,
      localClient: state.localClient,
      onSwitchBoard: (nextBoardId) => {
        window.TT_BEAMER_RUNTIME_BOARD_SWITCH?.switchBoard?.(nextBoardId, {
          emitLiveContext: true,
          reason: "addon-switch-board",
        });
      },
    });

    if (dashboardHost) {
      dashboardHost.replaceChildren();
      dashboardHost.hidden = controlPanel?.dataset?.activeView === "settings";
    }
    if (stageHost) stageHost.replaceChildren();
    if (settingsHost) settingsHost.replaceChildren();

    let cleanup = null;
    let settingsCleanup = null;

    try {
      if (moduleUrl) {
        const mod = await import(moduleUrl);
        if (seq !== state.mountSeq) {
          sdk.dispose();
          return;
        }
        if (typeof mod?.mount === "function") {
          const res = await mod.mount(sdk);
          cleanup = typeof res === "function" ? res : (typeof res?.unmount === "function" ? () => res.unmount() : null);
        }
      } else if (dashboardHost) {
        const { card, body } = sdk.ui.createCard({ title: addonMeta.name || addonMeta.id });
        body.append(sdk.ui.createStatus("This add-on does not provide an integrated dashboard module yet."));
        dashboardHost.append(card);
      }

      if (addonMeta.settingsModule && settingsHost) {
        const smod = await import(addonMeta.settingsModule);
        if (seq !== state.mountSeq) {
          try { await cleanup?.(); } catch {}
          sdk.dispose();
          return;
        }
        if (typeof smod?.mount === "function") {
          const sres = await smod.mount(sdk);
          settingsCleanup = typeof sres === "function" ? sres : (typeof sres?.unmount === "function" ? () => sres.unmount() : null);
        }
      }

      if (seq !== state.mountSeq) {
        try { await cleanup?.(); } catch {}
        try { await settingsCleanup?.(); } catch {}
        sdk.dispose();
        return;
      }

      if (stageHost && stageHost.childElementCount > 0) {
        sdk.setCustomStageActive(true);
      }

      state.mounted = {
        addonId: addonMeta.id,
        boardId: targetBoard.id,
        moduleUrl,
        sdk,
        cleanup,
        settingsCleanup,
      };
      syncDashboardHostVisibility();
      try { window.TT_BEAMER_RUNTIME_RUNTIME_CONTROLS?.syncSettingsSubtabVisibility?.(); } catch {}
      try { window.TT_BEAMER_PLATFORM_CONTROLS?.syncActiveBoard?.(targetBoard.id); } catch {}
    } catch (err) {
      console.error(`[extensions] Failed to mount add-on '${addonMeta.id}':`, err);
      sdk.dispose();
      if (dashboardHost) {
        const { card, body } = sdk.ui.createCard({ title: addonMeta.name || addonMeta.id, badge: "Error" });
        const msg = sdk.ui.createStatus(`Failed to load add-on: ${err?.message || err}`);
        msg.classList.add("is-error");
        body.append(msg);
        dashboardHost.append(card);
      }
      state.mounted = { addonId: addonMeta.id, boardId: targetBoard.id, moduleUrl, sdk, cleanup: null, settingsCleanup: null };
      syncDashboardHostVisibility();
    }
  }

  async function refreshBoardCatalog({ removedBoardId = null } = {}) {
    const zoneLoader = window.TT_BEAMER_RUNTIME_ZONE_LOADER;
    if (!zoneLoader) return;
    await zoneLoader.loadExternalBoardZones?.();
    zoneLoader.syncBoardSelectOptions?.();
    if (removedBoardId && window.TT_BEAMER_RUNTIME_BOARD_SWITCH?.getActiveBoardId?.() === removedBoardId) {
      const boardSel = document.getElementById("board-select");
      const fallbackId = boardSel?.options?.[0]?.value || "";
      if (fallbackId) {
        window.TT_BEAMER_RUNTIME_BOARD_SWITCH?.switchBoard?.(fallbackId, {
          emitLiveContext: true,
          reason: "addon-removed",
        });
      }
    }
  }

  function selectAddonBoard(boardId) {
    if (!boardId) return;
    window.TT_BEAMER_RUNTIME_BOARD_SWITCH?.switchBoard?.(boardId, {
      emitLiveContext: true,
      reason: "addon-selected",
    });
    dashboardBtn?.click();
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
        boardId: live?.board?.id || null,
        boardName: live?.board?.name || entry.name || entry.id,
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
        boardId: ext.board?.id || null,
        boardName: ext.board?.name || ext.name || ext.id,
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
      copy.textContent = "Installed add-ons appear directly in the Boards dropdown under Settings -> Board. Developers can follow docs/addon-sdk.md to build custom board add-ons.";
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

      if (item.installed && item.boardId) {
        const selectBtn = document.createElement("button");
        selectBtn.type = "button";
        selectBtn.className = "rd-btn rd-btn-primary";
        selectBtn.dataset.addonAction = "select-board";
        selectBtn.dataset.boardId = item.boardId;
        selectBtn.disabled = isBusy;
        const isCurrent = state.activeBoard?.id === item.boardId;
        selectBtn.textContent = isCurrent ? "Active board" : `Switch to ${item.boardName}`;
        selectBtn.addEventListener("click", () => selectAddonBoard(item.boardId));
        actions.append(selectBtn);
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
      } else if (item.installed && item.boardId) {
        const note = document.createElement("p");
        note.className = "addon-card-note";
        note.textContent = `Selectable in Settings -> Board as "${item.boardName}".`;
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

  async function refresh() {
    try {
      const response = await fetch("/api/platform/extensions", { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      state.extensions = Array.isArray(data?.extensions) ? data.extensions : [];
      state.available = Array.isArray(data?.available) ? data.available : [];
      state.localClient = Boolean(data?.localClient);
      state.loadedOnce = true;
      syncAddonSettingsContributions();
      renderAddonsList();
      await syncMountedAddonForBoard(window.TT_BEAMER_RUNTIME_BOARD_SWITCH?.getActiveBoard?.() || state.activeBoard);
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
    renderAddonsList();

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
      syncAddonSettingsContributions();
      await refreshBoardCatalog();
      if (data.restartRequired) {
        setStatus(`${item.name} updated. Restart TableTop Beamer to apply.`);
      } else {
        const loaded = state.extensions.find(e => e.id === item.id);
        setStatus(loaded?.board
          ? `${item.name} installed — now selectable under Boards.`
          : `${item.name} is ready.`);
      }
    } catch (err) {
      const msg = err?.message || String(err);
      state.errorsById.set(item.id, msg);
      setStatus(msg, true);
    } finally {
      state.busyIds.delete(item.id);
      renderAddonsList();
    }
  }

  async function triggerRemove(item) {
    if (state.busyIds.has(item.id)) return;
    state.errorsById.delete(item.id);
    state.busyIds.set(item.id, "removing");
    setStatus(`Removing ${item.name}…`);
    renderAddonsList();

    const removedBoardId = item.boardId || item.id;
    try {
      if (state.mounted?.addonId === item.id) {
        await unmountActiveAddon();
      }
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
      syncAddonSettingsContributions();
      await refreshBoardCatalog({ removedBoardId });
      setStatus(`${item.name} removed. Saved data in extensions/${item.id}-data/ was kept.`);
    } catch (err) {
      const msg = err?.message || String(err);
      state.errorsById.set(item.id, msg);
      setStatus(msg, true);
    } finally {
      state.busyIds.delete(item.id);
      renderAddonsList();
    }
  }

  window.addEventListener("ttb:board-changed", (event) => {
    const board = event?.detail?.board || null;
    void syncMountedAddonForBoard(board);
    renderAddonsList();
  });

  if (controlPanel) {
    new MutationObserver(() => syncDashboardHostVisibility()).observe(controlPanel, {
      attributes: true,
      attributeFilter: ["data-active-view"],
    });
  }

  addonsTabBtn?.addEventListener("click", () => void refresh());
  settingsBtn?.addEventListener("click", () => {
    syncDashboardHostVisibility();
    if (document.body.dataset.settingsSection === "addons") void refresh();
  });
  dashboardBtn?.addEventListener("click", () => syncDashboardHostVisibility());

  window.TT_BEAMER_EXTENSIONS_UI = {
    refresh,
    selectAddonBoard,
    getMountedAddon: () => state.mounted?.addonId || null,
  };
  void refresh();
}

const normalizedPath = window.location.pathname.replace(/\/$/, "") || "/";
if (normalizedPath === "/ssr") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initSsrOutputHost, { once: true });
  } else {
    initSsrOutputHost();
  }
} else if (
  document.body?.dataset?.outputRole !== "final-output"
  && !normalizedPath.startsWith("/output")
) {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initDashboardExtensionsHost, { once: true });
  } else {
    initDashboardExtensionsHost();
  }
}
