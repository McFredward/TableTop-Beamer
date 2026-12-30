// Board-First Community Add-ons Host, Settings -> Add-ons Manager,
// and board-scoped /ssr Output Host for TableTop Beamer.

import { createAddonClientContext } from "../../lib/addon-sdk.js";
import { createAddonStoreModal } from "./addon-store-modal.js";

const SSR_POLL_INTERVAL_MS = 60_000;
const REMOVE_ARM_TIMEOUT_MS = 4500;
const DISMISSED_ADDON_UPDATE_KEY = "ttb-dismissed-addon-updates";
const loadedAddonBootModules = new Set();
const SSR_SKIP_DASHBOARD_MODULE_RE = /(?:platform-controls|xeno-ai-controls|addon-ai-|battlemap-(?:library|editor)-modal)/i;

async function ensureAddonBootModules(extensionsList, { ssrOnly = false } = {}) {
  if (!Array.isArray(extensionsList) || extensionsList.length === 0) return;
  const loads = [];
  for (const ext of extensionsList) {
    if (!ext?.id) continue;
    const prefix = `/extensions/${ext.id}/`;
    const candidates = ssrOnly
      ? (Array.isArray(ext.outputBootModules)
        ? ext.outputBootModules
        : (Array.isArray(ext.bootModules)
          ? ext.bootModules.filter(u => typeof u === "string" && !SSR_SKIP_DASHBOARD_MODULE_RE.test(u))
          : []))
      : (Array.isArray(ext.bootModules) ? ext.bootModules : []);
    for (const modUrl of candidates) {
      if (typeof modUrl !== "string" || !modUrl.startsWith(prefix) || loadedAddonBootModules.has(modUrl)) continue;
      loadedAddonBootModules.add(modUrl);
      loads.push(
        import(modUrl).catch((err) => {
          loadedAddonBootModules.delete(modUrl);
          console.warn(`[extensions] Failed to load bootModule '${modUrl}':`, err?.message || err);
        }),
      );
    }
  }
  if (loads.length) await Promise.all(loads);
}

function formatAddonVersion(raw) {
  const v = typeof raw === "string" ? raw.trim() : "";
  if (!v) return "";
  if (/^[vV]/.test(v)) return v;
  return /^\d/.test(v) ? `v${v}` : v;
}

function formatAddonUpdateRange(item) {
  const fromVer = formatAddonVersion(item?.installedVersion);
  const toVer = formatAddonVersion(item?.version);
  if (fromVer && toVer && fromVer !== toVer) {
    return `${fromVer} -> ${toVer}`;
  }
  if (toVer) return toVer;
  if (fromVer) return fromVer;
  return "new version";
}

function resolveExtensionForBoard(board, extensionsList) {
  if (!board) return null;
  const addonId = board.addonId || board.platform?.addon?.id || null;
  if (addonId) {
    return extensionsList.find(ext => ext.id === addonId) || null;
  }
  return extensionsList.find(ext => (
    ext?.board?.id === board.id
    || (Array.isArray(ext?.boards) && ext.boards.some(b => b?.id === board.id))
  )) || null;
}

function initSsrOutputHost() {
  if (!document.getElementById("addon-ssr-output-host-style")) {
    const style = document.createElement("style");
    style.id = "addon-ssr-output-host-style";
    style.textContent = [
      "body.ssr-calibration-preview-active #addon-ssr-output-host,",
      "body.ssr-calibration-preview-active #addon-ssr-output-host *,",
      "body.ssr-scale-preview-active #addon-ssr-output-host,",
      "body.ssr-scale-preview-active #addon-ssr-output-host *,",
      "body.auto-calibration-active #addon-ssr-output-host,",
      "body.auto-calibration-active #addon-ssr-output-host *,",
      "body.align-mode-active #addon-ssr-output-host,",
      "body.align-mode-active #addon-ssr-output-host * {",
      "  visibility: hidden !important;",
      "  pointer-events: none !important;",
      "}",
    ].join("\n");
    document.head?.append(style);
  }
  const outputHost = document.createElement("div");
  outputHost.id = "addon-ssr-output-host";
  outputHost.className = "addon-ssr-output-host";
  document.body?.append(outputHost);

  let extensions = [];
  let activeBoardId = window.TT_BEAMER_RUNTIME_BOARD_SWITCH?.getActiveBoardId?.() || "";
  let mounted = null; // { addonId, boardId, moduleUrl, sdk, cleanup }
  let mounting = null; // { seq, addonId, boardId, moduleUrl }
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
    if (document.body) {
      delete document.body.dataset.addonHideRoomLabels;
    }
  }

  async function syncMountedOutput() {
    const currentBoard = window.TT_BEAMER_RUNTIME_BOARD_SWITCH?.getActiveBoard?.() || null;
    const boardId = activeBoardId || currentBoard?.id || "";
    const targetExt = boardId
      ? (resolveExtensionForBoard(currentBoard || { id: boardId }, extensions)
        || extensions.find(ext => ext?.board?.id === boardId || (Array.isArray(ext?.boards) && ext.boards.some(b => b?.id === boardId)))
        || null)
      : null;
    const targetBoardDesc = targetExt
      ? ((Array.isArray(targetExt.boards) ? targetExt.boards.find(b => b?.id === boardId) : null) || targetExt.board || null)
      : null;

    const moduleUrl = targetExt?.outputModule || targetExt?.outputScript || null;
    if (
      targetExt
      && moduleUrl
      && moduleUrl.startsWith(`/extensions/${targetExt.id}/`)
      && (
        (mounted && mounted.addonId === targetExt.id && mounted.moduleUrl === moduleUrl)
        || (mounting && mounting.addonId === targetExt.id && mounting.moduleUrl === moduleUrl)
      )
    ) {
      return;
    }

    const seq = ++mountSeq;
    if (!targetExt || !moduleUrl || !moduleUrl.startsWith(`/extensions/${targetExt.id}/`)) {
      mounting = null;
      await unmountCurrent();
      return;
    }

    mounting = { seq, addonId: targetExt.id, boardId, moduleUrl };
    await unmountCurrent();
    if (seq !== mountSeq) {
      if (mounting?.seq === seq) mounting = null;
      return;
    }

    const sdk = createAddonClientContext({
      addonId: targetExt.id,
      boardId: targetBoardDesc?.id || boardId,
      board: targetBoardDesc,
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
      if (document.body && targetBoardDesc?.hideRoomLabels === true) {
        document.body.dataset.addonHideRoomLabels = "1";
      }
    } catch (err) {
      console.warn(`[extensions:ssr] Failed to mount outputModule '${moduleUrl}':`, err?.message || err);
      sdk.dispose();
    } finally {
      if (mounting?.seq === seq) mounting = null;
    }
  }

  async function pollExtensions() {
    try {
      const response = await fetch("/api/platform/extensions?ssr=1", { cache: "no-store" });
      if (!response.ok) return;
      const data = await response.json();
      extensions = Array.isArray(data?.extensions) ? data.extensions : [];
      await ensureAddonBootModules(extensions, { ssrOnly: true });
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
  window.addEventListener("ttb:extensions-changed", () => {
    void pollExtensions();
  });

  void pollExtensions();
  window.setInterval(pollExtensions, SSR_POLL_INTERVAL_MS);
}

function initDashboardExtensionsHost() {
  const stageHost = document.getElementById("addon-stage-host");
  const dashboardHost = document.getElementById("dashboard-addon-host");
  const settingsHost = document.getElementById("settings-addon-board-host");
  const addonsTabBtn = document.getElementById("settings-subtab-addons");
  const settingsBtn = document.getElementById("open-settings-view");
  const dashboardBtn = document.getElementById("open-dashboard-view");
  const controlPanel = document.getElementById("control-panel");

  if (!addonsTabBtn && !dashboardHost && !stageHost) return;

  const state = {
    extensions: [],
    available: [],
    activeProgress: null,
    localClient: false,
    canRestart: false,
    bootId: null,
    busyIds: new Map(),
    errorsById: new Map(),
    armedRemoveId: null,
    armTimer: null,
    progressPollTimer: null,
    loadedOnce: false,
    activeBoard: null,
    mounted: null, // { addonId, boardId, moduleUrl, sdk, cleanup, settingsCleanup }
    mounting: null, // { seq, addonId, boardId, moduleUrl }
    mountSeq: 0,
    registeredAiTabs: new Map(), // moduleId -> { addonId, moduleUrl }
    updatePromptShownKey: "",
    updatePopupBusy: false,
    updatePopupTargetId: null,
    addingCustom: false,
    addingLocal: false,
    checkingUpdates: false,
    restarting: false,
  };

  function formatProgressDetail(progress) {
    if (!progress) return "";
    const parts = [];
    if (Number.isFinite(progress.percent)) parts.push(`${Math.max(0, Math.min(100, Math.round(progress.percent)))}%`);
    if (progress.detail) parts.push(progress.detail);
    return parts.join(" · ");
  }

  function syncUpdateDialogProgress() {
    if (!state.updatePopupBusy || !state.updatePopupTargetId) return;
    const entry = state.available.find(e => e.id === state.updatePopupTargetId);
    const prog = entry?.progress || (state.activeProgress?.id === state.updatePopupTargetId ? state.activeProgress : null);
    if (!prog) return;
    if (updateStatusEl) {
      const detail = formatProgressDetail(prog);
      updateStatusEl.textContent = detail ? `${prog.label} (${detail})` : prog.label;
    }
    if (updateProgressEl) {
      updateProgressEl.hidden = false;
      if (Number.isFinite(prog.percent)) {
        updateProgressEl.value = Math.max(0, Math.min(100, Math.round(prog.percent)));
      } else {
        updateProgressEl.removeAttribute("value");
      }
    }
  }

  function syncProgressPolling() {
    const needsPoll = Boolean(
      state.addingCustom
      || state.addingLocal
      || state.updatePopupBusy
      || state.busyIds.size > 0
      || state.available.some(e => Boolean(e?.installing || e?.downloadingModels || e?.progress)),
    );
    if (needsPoll && !state.progressPollTimer) {
      state.progressPollTimer = window.setInterval(() => {
        void pollProgressOnce();
      }, 450);
    } else if (!needsPoll && state.progressPollTimer) {
      clearInterval(state.progressPollTimer);
      state.progressPollTimer = null;
    }
  }

  async function pollProgressOnce() {
    try {
      const response = await fetch("/api/platform/extensions", { cache: "no-store" });
      if (!response.ok) return;
      const data = await response.json();
      if (Array.isArray(data?.available)) state.available = data.available;
      state.activeProgress = data?.activeProgress || null;
      syncUpdateDialogProgress();
      renderAddonsList();
      syncProgressPolling();
    } catch {
      // Transient error during restart; ignore
    }
  }

  const updateDialog = document.getElementById("addon-update-dialog");
  const updateTitleEl = document.getElementById("addon-update-title");
  const updateStatusEl = document.getElementById("addon-update-status");
  const updateListEl = document.getElementById("addon-update-list");
  const updateProgressEl = document.getElementById("addon-update-progress");
  const updateLaterBtn = document.getElementById("addon-update-later");
  const updateInstallBtn = document.getElementById("addon-update-install");

  function getUpdatableAddons() {
    return state.available.filter(entry => Boolean(entry?.installed && entry?.managed && entry?.update && !entry?.restartRequired));
  }

  function buildUpdateFingerprint(items) {
    return items.map(e => `${e.id}:${e.commit}`).sort().join(",");
  }

  function syncAddonsTabUpdateBadge() {
    if (!addonsTabBtn) return;
    const updatableCount = getUpdatableAddons().length;
    const restartCount = state.available.filter(e => Boolean(e?.restartRequired)).length;
    const count = updatableCount + restartCount;
    let badge = addonsTabBtn.querySelector(".addon-tab-update-badge");
    if (count > 0) {
      if (!badge) {
        badge = document.createElement("span");
        badge.className = "addon-tab-update-badge";
        addonsTabBtn.append(badge);
      }
      badge.textContent = String(count);
      badge.title = updatableCount > 0
        ? `${updatableCount} add-on ${updatableCount === 1 ? "update" : "updates"} available`
        : "Restart required to activate add-on update";
    } else if (badge) {
      badge.remove();
    }
  }

  async function triggerServerRestartAndReload({ onProgress = null } = {}) {
    if (!state.canRestart || state.restarting) return false;
    state.restarting = true;
    const prevBootId = state.bootId;
    onProgress?.("Restarting TableTop Beamer to activate the updated add-on…", 100);
    try {
      const res = await fetch("/api/platform/extensions/restart", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err?.error || `Restart failed (HTTP ${res.status}).`);
      }
    } catch (err) {
      state.restarting = false;
      throw err;
    }

    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 900));
      try {
        const probe = await fetch("/api/platform/extensions", { cache: "no-store", signal: AbortSignal.timeout(2500) });
        if (probe.ok) {
          const data = await probe.json().catch(() => null);
          if (data?.ok && (!prevBootId || (data.bootId && data.bootId !== prevBootId))) {
            onProgress?.("Add-on update ready. Reloading the dashboard…", 100);
            setTimeout(() => location.reload(), 450);
            return true;
          }
        }
      } catch {
        onProgress?.("Waiting for TableTop Beamer to restart…", null);
      }
    }
    state.restarting = false;
    onProgress?.("Server took too long to restart. Reload the page once TableTop Beamer is back.", null);
    return false;
  }

  function renderUpdateDialogItems(items) {
    if (!updateListEl) return;
    updateListEl.replaceChildren();
    if (!items || items.length <= 1) {
      updateListEl.hidden = true;
      return;
    }
    for (const item of items) {
      const li = document.createElement("li");
      const name = document.createElement("strong");
      name.textContent = item.name || item.id;
      const meta = document.createElement("span");
      meta.textContent = formatAddonUpdateRange(item);
      li.append(name, meta);
      updateListEl.append(li);
    }
    updateListEl.hidden = false;
  }

  function presentAddonUpdateDialog(items) {
    if (!updateDialog || !items.length || state.updatePopupBusy) return;
    const isMulti = items.length > 1;
    if (updateTitleEl) updateTitleEl.textContent = isMulti ? "Add-on updates" : "Add-on update";
    if (updateStatusEl) {
      if (isMulti) {
        updateStatusEl.textContent = state.localClient
          ? `${items.length} installed add-ons have updates available.`
          : `${items.length} installed add-ons have updates available. Open the dashboard on the TableTop Beamer PC to install.`;
      } else {
        const item = items[0];
        const suffix = state.localClient ? "" : " Open the dashboard on the TableTop Beamer PC to install.";
        updateStatusEl.textContent = `${item.name || item.id} has an update available (${formatAddonUpdateRange(item)}).${suffix}`;
      }
    }
    renderUpdateDialogItems(items);
    if (updateProgressEl) {
      updateProgressEl.hidden = true;
      updateProgressEl.removeAttribute("value");
    }
    if (updateLaterBtn) {
      updateLaterBtn.disabled = false;
      updateLaterBtn.textContent = "Later";
    }
    if (updateInstallBtn) {
      const needsRestart = items.some(item => item.kind !== "board-package" && item.requiresRestartOnUpdate !== false);
      updateInstallBtn.hidden = !state.localClient;
      updateInstallBtn.disabled = false;
      updateInstallBtn.textContent = (needsRestart && state.canRestart)
        ? (isMulti ? "Update all and restart" : "Update and restart")
        : (isMulti ? "Update all" : "Update");
    }
    if (!updateDialog.open) {
      updateDialog.showModal();
    }
    if (state.localClient && updateInstallBtn && !updateInstallBtn.hidden) {
      updateInstallBtn.focus();
    } else {
      updateLaterBtn?.focus?.();
    }
  }

  function maybePromptAddonUpdates() {
    if (!updateDialog || state.updatePopupBusy) return;
    if (storeModal?.isOpen?.()) return;
    const isSsr = new URLSearchParams(location.search).get("ssr") === "1";
    if (isSsr) return;
    const updatable = getUpdatableAddons();
    if (!updatable.length) return;
    const key = buildUpdateFingerprint(updatable);
    if (state.updatePromptShownKey === key) return;
    try {
      if (sessionStorage.getItem(DISMISSED_ADDON_UPDATE_KEY) === key) return;
    } catch {}
    const appUpdateDialog = document.getElementById("app-update-dialog");
    if (appUpdateDialog?.open) {
      appUpdateDialog.addEventListener("close", () => maybePromptAddonUpdates(), { once: true });
      return;
    }
    state.updatePromptShownKey = key;
    presentAddonUpdateDialog(updatable);
  }

  function dismissAddonUpdateDialog() {
    if (!updateDialog || state.updatePopupBusy) return;
    const updatable = getUpdatableAddons();
    const key = buildUpdateFingerprint(updatable);
    if (key) {
      try { sessionStorage.setItem(DISMISSED_ADDON_UPDATE_KEY, key); } catch {}
    }
    if (updateDialog.open) updateDialog.close();
  }

  updateLaterBtn?.addEventListener("click", dismissAddonUpdateDialog);
  updateDialog?.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (!state.updatePopupBusy) dismissAddonUpdateDialog();
  });
  updateInstallBtn?.addEventListener("click", async () => {
    if (state.updatePopupBusy) return;
    const targets = getUpdatableAddons();
    if (!targets.length) {
      if (updateDialog?.open) updateDialog.close();
      return;
    }
    state.updatePopupBusy = true;
    if (updateLaterBtn) updateLaterBtn.disabled = true;
    if (updateInstallBtn) updateInstallBtn.hidden = true;
    if (updateProgressEl) {
      updateProgressEl.hidden = false;
      updateProgressEl.removeAttribute("value");
    }

    let anyRestartRequired = false;
    const failures = [];
    for (let i = 0; i < targets.length; i++) {
      const item = targets[i];
      state.updatePopupTargetId = item.id;
      syncProgressPolling();
      if (updateStatusEl) {
        updateStatusEl.textContent = targets.length > 1
          ? `Updating ${item.name || item.id} (${i + 1}/${targets.length})…`
          : `Downloading and installing ${item.name || item.id} update…`;
      }
      if (updateProgressEl && targets.length > 1) {
        updateProgressEl.value = Math.round((i / targets.length) * 90);
      }
      try {
        const res = await triggerInstall(item, true, { quietRestart: true });
        if (res?.restartRequired) anyRestartRequired = true;
      } catch (err) {
        failures.push(`${item.name || item.id}: ${err?.message || err}`);
      }
    }
    state.updatePopupTargetId = null;
    syncProgressPolling();

    if (failures.length) {
      state.updatePopupBusy = false;
      if (updateProgressEl) updateProgressEl.hidden = true;
      if (updateStatusEl) updateStatusEl.textContent = `Update failed: ${failures.join(" · ")}`;
      if (updateLaterBtn) {
        updateLaterBtn.disabled = false;
        updateLaterBtn.textContent = "Close";
      }
      if (updateInstallBtn) {
        updateInstallBtn.hidden = !state.localClient || getUpdatableAddons().length === 0;
        updateInstallBtn.textContent = "Retry";
      }
      return;
    }

    if (anyRestartRequired && state.canRestart) {
      try {
        await triggerServerRestartAndReload({
          onProgress: (msg, pct) => {
            if (updateStatusEl) updateStatusEl.textContent = msg;
            if (updateProgressEl) {
              updateProgressEl.hidden = false;
              if (Number.isFinite(pct)) updateProgressEl.value = pct;
              else updateProgressEl.removeAttribute("value");
            }
          },
        });
        return;
      } catch (err) {
        if (updateStatusEl) {
          updateStatusEl.textContent = `Update installed, but automatic restart failed (${err?.message || err}). Please restart TableTop Beamer manually.`;
        }
      }
    } else if (anyRestartRequired) {
      if (updateStatusEl) {
        const label = targets.length === 1 ? `${targets[0].name || targets[0].id} updated.` : `${targets.length} add-ons updated.`;
        updateStatusEl.textContent = `${label} Restart TableTop Beamer to activate the new version.`;
      }
    } else if (updateStatusEl) {
      updateStatusEl.textContent = "Add-on update complete.";
    }

    state.updatePopupBusy = false;
    if (updateProgressEl) updateProgressEl.hidden = true;
    if (updateListEl) updateListEl.hidden = true;
    if (updateLaterBtn) {
      updateLaterBtn.disabled = false;
      updateLaterBtn.textContent = "Close";
    }
    if (updateInstallBtn) updateInstallBtn.hidden = true;
  });

  function syncAddonSettingsContributions() {
    const aiHub = window.TT_BEAMER_AI_STUDIO_SETTINGS;
    if (!aiHub?.registerAddonAiModule) return;

    const desiredIds = new Set();
    for (const ext of state.extensions) {
      const specs = Array.isArray(ext?.settings?.aiModules) && ext.settings.aiModules.length
        ? ext.settings.aiModules
        : (ext?.settings?.ai ? [ext.settings.ai] : []);
      if (!specs.length) continue;

      const extBoardIds = [
        ...(Array.isArray(ext?.boards) ? ext.boards.map(b => b?.id).filter(Boolean) : []),
        ...(ext?.board?.id ? [ext.board.id] : []),
      ];
      const aiGroup = ext?.settings?.aiGroup || null;
      const groupId = aiGroup?.id || ext.id || "board";
      const groupLabel = aiGroup?.label || ext.name || ext.id;

      for (const aiSpec of specs) {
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
          boardId: ext.board?.id || extBoardIds[0] || ext.id,
          boardIds: Array.isArray(aiSpec.boardIds) && aiSpec.boardIds.length ? aiSpec.boardIds : extBoardIds,
          groupId,
          groupLabel,
          title: aiSpec.title || `${ext.name || ext.id} AI`,
          subtitle: aiSpec.subtitle || "",
          scopeLabel: aiSpec.scopeLabel || "Cloud",
          scopeKind: aiSpec.scopeKind || "cloud",
          usesSharedModelAccess: aiSpec.usesSharedModelAccess !== false,
          moduleUrl: aiSpec.module,
          mount: async (panelEl, { registerProviderSlot } = {}) => {
            const aiSdk = createAddonClientContext({
              addonId: ext.id,
              boardId: ext.board?.id || extBoardIds[0] || ext.id,
              board: ext.board || (Array.isArray(ext.boards) ? ext.boards[0] : null),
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
    }

    for (const modId of [...state.registeredAiTabs.keys()]) {
      if (!desiredIds.has(modId)) {
        aiHub.unregisterAddonAiModule?.(modId);
        state.registeredAiTabs.delete(modId);
      }
    }
  }

  function setStatus(message, isError = false) {
    const text = String(message || "").trim();
    if (storeModal?.isOpen?.() && text) {
      storeModal.setBanner(isError ? "" : text, isError ? text : "");
    }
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
    const hasDashboardContent = Boolean(isAddon && dashboardHost && dashboardHost.childElementCount > 0);
    const inSettings = controlPanel?.dataset?.activeView === "settings";
    if (dashboardHost) {
      dashboardHost.classList.toggle("modular-panel-hidden", !hasDashboardContent);
      if (inSettings) {
        dashboardHost.hidden = true;
      } else {
        dashboardHost.hidden = !hasDashboardContent;
        if (hasDashboardContent) {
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
      delete document.body.dataset.addonHideClassic;
      delete document.body.dataset.addonHideWargame;
      delete document.body.dataset.addonHideXeno;
      delete document.body.dataset.addonHideCameraFx;
      delete document.body.dataset.addonHideRoomLabels;
      delete document.body.dataset.addonDisableRoomClick;
    }
    syncDashboardHostVisibility();
    try { window.TT_BEAMER_RUNTIME_RUNTIME_CONTROLS?.syncSettingsSubtabVisibility?.(); } catch {}
    try { window.TT_BEAMER_PLATFORM_CONTROLS?.syncActiveBoard?.(); } catch {}
    try { window.dispatchEvent(new CustomEvent("ttb:addon-mounted", { detail: { addonId: null, boardId: null, cameraEffects: true } })); } catch {}
  }

  async function syncMountedAddonForBoard(board) {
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
      targetBoard && (
        targetBoard.addonId
        || targetBoard.platform?.gameCategory === "addon"
        || addonMeta?.board?.id === targetBoard.id
        || (Array.isArray(addonMeta?.boards) && addonMeta.boards.some(b => b?.id === targetBoard.id))
      ),
    );
    const moduleUrl = addonMeta?.dashboardModule || null;
    if (
      isAddonBoard
      && addonMeta
      && (
        (state.mounted
          && state.mounted.addonId === addonMeta.id
          && state.mounted.boardId === targetBoard.id
          && state.mounted.moduleUrl === moduleUrl)
        || (state.mounting
          && state.mounting.addonId === addonMeta.id
          && state.mounting.boardId === targetBoard.id
          && state.mounting.moduleUrl === moduleUrl)
      )
    ) {
      syncDashboardHostVisibility();
      return;
    }

    const seq = ++state.mountSeq;
    if (!isAddonBoard || !addonMeta) {
      state.mounting = null;
      await unmountActiveAddon();
      return;
    }

    state.mounting = { seq, addonId: addonMeta.id, boardId: targetBoard.id, moduleUrl };
    await unmountActiveAddon();
    if (seq !== state.mountSeq) {
      if (state.mounting?.seq === seq) state.mounting = null;
      return;
    }

    const boardDesc = (Array.isArray(addonMeta.boards) ? addonMeta.boards.find(b => b?.id === targetBoard.id) : null)
      || targetBoard.platform?.addon?.board
      || addonMeta.board
      || {};
    const hasCameraEffects = boardDesc.cameraEffects === true || boardDesc.hideCameraEffectsSwitch === false;
    if (document.body) {
      document.body.dataset.addonActive = "1";
      document.body.dataset.addonBoardId = targetBoard.id;
      document.body.dataset.addonHideClassic = boardDesc.hideClassicBoardPanels === false ? "0" : "1";
      document.body.dataset.addonHideWargame = (boardDesc.hideWargameDock === false || boardDesc.showPlatformFeatures === true) ? "0" : "1";
      document.body.dataset.addonHideXeno = boardDesc.hideXenoAiPanel === false ? "0" : "1";
      document.body.dataset.addonHideCameraFx = hasCameraEffects ? "0" : "1";
      document.body.dataset.addonHideRoomLabels = boardDesc.hideRoomLabels === true ? "1" : "0";
      const disableRoomClick = typeof boardDesc.disableBuiltinRoomClick === "boolean"
        ? boardDesc.disableBuiltinRoomClick
        : boardDesc.hideClassicBoardPanels !== false;
      document.body.dataset.addonDisableRoomClick = disableRoomClick ? "1" : "0";
    }
    try { window.dispatchEvent(new CustomEvent("ttb:addon-mounted", { detail: { addonId: addonMeta.id, boardId: targetBoard.id, cameraEffects: hasCameraEffects } })); } catch {}

    const sdk = createAddonClientContext({
      addonId: addonMeta.id,
      boardId: targetBoard.id,
      board: boardDesc,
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
      onRefreshBoard: () => refreshBoardCatalog({ updatedBoardId: targetBoard.id }),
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

      if (stageHost && stageHost.childElementCount > 0 && boardDesc.hasCustomStage !== false) {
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
    } finally {
      if (state.mounting?.seq === seq) state.mounting = null;
    }
  }

  async function refreshBoardCatalog({ installedBoardId = null, removedBoardId = null, updatedBoardId = null, forceActivate = false } = {}) {
    const zoneLoader = window.TT_BEAMER_RUNTIME_ZONE_LOADER;
    if (!zoneLoader) return;
    const boardSwitch = window.TT_BEAMER_RUNTIME_BOARD_SWITCH;
    const prevActiveId = boardSwitch?.getActiveBoardId?.() || "";

    await zoneLoader.loadExternalBoardZones?.();
    await (window.TT_BEAMER_RUNTIME_FX_PANELS_INSIDE_OUTSIDE?.loadOutsideResourceAssets
      || window.TT_BEAMER_RUNTIME_FX_PANELS?.loadOutsideResourceAssets)?.();

    // Hydrate every per-board profile map (playAreasByBoard, shipPolygonsByBoard,
    // outsideFxByBoard, insideFxByBoard, roomFxByBoard, defaultAnimationsByBoard,
    // frozenRoomsByBoard, shipAmbienceByBoard, videoCodecByBoard, etc.) BEFORE
    // activating any newly installed or updated add-on board. Without this,
    // hot-installed boards fall back to generic DEFAULT_SHIP_POLYGON & disabled
    // default outsideFx until a full page reload.
    const gd = window.TT_BEAMER_RUNTIME_GLOBAL_DEFAULTS;
    if (gd?.fetchGlobalDefaultsPayload && gd?.applyGlobalDefaultsPayloadToState) {
      try {
        const loaded = await gd.fetchGlobalDefaultsPayload();
        if (loaded?.payload) {
          window.__TT_BEAMER_BOOTSTRAP_CONFIG__ = loaded.payload;
          gd.applyGlobalDefaultsPayloadToState(loaded.payload);
        }
      } catch { /* best-effort */ }
    }

    zoneLoader.syncBoardSelectOptions?.();

    const boardSel = document.getElementById("board-select");
    const availableIds = boardSel
      ? [...boardSel.options].filter(opt => opt.value && !opt.disabled).map(opt => opt.value)
      : [];

    if ((forceActivate || !prevActiveId) && availableIds.length > 0) {
      const targetId = (installedBoardId && availableIds.includes(installedBoardId))
        ? installedBoardId
        : availableIds[0];
      boardSwitch?.switchBoard?.(targetId, {
        emitLiveContext: true,
        reason: "addon-installed",
      });
    } else if (prevActiveId && (!availableIds.includes(prevActiveId) || (removedBoardId && prevActiveId === removedBoardId))) {
      const fallbackId = availableIds[0] || "";
      if (fallbackId) {
        boardSwitch?.switchBoard?.(fallbackId, {
          emitLiveContext: true,
          reason: "addon-removed",
        });
      }
    } else if (updatedBoardId && prevActiveId === updatedBoardId) {
      boardSwitch?.switchBoard?.(updatedBoardId, {
        emitLiveContext: true,
        reason: "addon-updated",
      });
    } else if (prevActiveId && availableIds.includes(prevActiveId)) {
      window.TT_BEAMER_RUNTIME_FX_PANELS_INSIDE_OUTSIDE?.syncOutsideRuntimeMirror?.(prevActiveId);
    }
    window.TT_BEAMER_AI_STUDIO_SETTINGS?.syncBoardContext?.();
  }

  function selectAddonBoard(boardId) {
    if (!boardId) return;
    window.TT_BEAMER_RUNTIME_BOARD_SWITCH?.switchBoard?.(boardId, {
      emitLiveContext: true,
      reason: "addon-selected",
    });
    dashboardBtn?.click();
  }

  function buildAddonCards() {
    const loadedById = new Map(state.extensions.map(ext => [ext.id, ext]));
    const catalogIds = new Set(state.available.map(entry => entry.id));

    const cards = [];
    for (const entry of state.available) {
      const live = loadedById.get(entry.id) || null;
      const liveBoards = Array.isArray(live?.boards) ? live.boards : (live?.board ? [live.board] : []);
      const boardIds = liveBoards.map(b => b?.id).filter(Boolean);
      if (!boardIds.length && entry.boardId) boardIds.push(entry.boardId);
      cards.push({
        id: entry.id,
        kind: entry.kind || "sdk",
        category: entry.category || live?.category || (entry.kind === "board-package" ? "boardgame" : "other"),
        tags: Array.isArray(entry.tags) ? entry.tags : [],
        previewImage: entry.previewImage || live?.previewImage || live?.board?.imageSrc || liveBoards.find(b => b?.imageSrc)?.imageSrc || "",
        longDescription: live?.longDescription || entry.longDescription || "",
        highlights: (Array.isArray(live?.highlights) && live.highlights.length)
          ? live.highlights
          : (Array.isArray(entry.highlights) ? entry.highlights : []),
        includedBoards: liveBoards.length
          ? liveBoards.map(b => ({ id: b.id, name: b.name || b.id, ...(b.subtitle ? { subtitle: b.subtitle } : {}) }))
          : (Array.isArray(entry.includedBoards) ? entry.includedBoards : []),
        aiFeatures: (Array.isArray(live?.aiFeatures) && live.aiFeatures.length)
          ? live.aiFeatures
          : (Array.isArray(entry.aiFeatures) ? entry.aiFeatures : []),
        hasLocalModel: Boolean(entry.hasLocalModel || (Array.isArray(entry.models) && entry.models.length > 0) || (Array.isArray(live?.cameraModels) && live.cameraModels.length > 0)),
        hasLocalGpuAi: Boolean(entry.hasLocalGpuAi),
        hasAiFeatures: Boolean(entry.hasAiFeatures || (Array.isArray(entry.aiFeatures) && entry.aiFeatures.length > 0) || (Array.isArray(live?.aiFeatures) && live.aiFeatures.length > 0) || live?.settings?.ai || (Array.isArray(live?.settings?.aiModules) && live.settings.aiModules.length > 0)),
        builtin: Boolean(entry.builtin),
        version: entry.version || live?.version || "",
        installedVersion: entry.installedVersion || (entry.installed || live ? (live?.version || entry.version || "") : ""),
        name: entry.name || live?.name || entry.id,
        label: entry.label || `${entry.name || entry.id} Add-on`,
        description: entry.description || live?.description || "",
        author: entry.author || "",
        repository: entry.repository || "",
        localPath: entry.localPath || "",
        homepage: entry.homepage || "",
        commit: entry.commit || "",
        ref: entry.ref || "",
        installedCommit: entry.installedCommit || "",
        installed: Boolean(entry.installed || live),
        managed: Boolean(entry.managed),
        developerFolder: Boolean(entry.developerFolder),
        update: Boolean(entry.update),
        requiresRestartOnUpdate: entry.requiresRestartOnUpdate !== false && entry.kind !== "board-package",
        restartRequired: Boolean(entry.restartRequired),
        localOverride: Boolean(entry.localOverride),
        installing: Boolean(entry.installing || state.busyIds.get(entry.id) === "installing"),
        updating: Boolean(state.busyIds.get(entry.id) === "updating"),
        downloadingModels: Boolean(entry.downloadingModels || state.busyIds.get(entry.id) === "downloading-models"),
        refreshing: Boolean(state.busyIds.get(entry.id) === "refreshing"),
        removing: Boolean(entry.removing || state.busyIds.get(entry.id) === "removing"),
        progress: entry.progress || null,
        models: Array.isArray(entry.models) ? entry.models : [],
        missingRequiredModels: Number(entry.missingRequiredModels) || 0,
        boardId: live?.board?.id || liveBoards[0]?.id || entry.boardId || null,
        boardIds,
        boardName: live?.board?.name || liveBoards[0]?.name || entry.boardName || entry.name || entry.id,
        inCatalog: true,
      });
    }

    for (const ext of state.extensions) {
      if (ext?.builtin || catalogIds.has(ext.id)) continue;
      const extBoards = Array.isArray(ext.boards) ? ext.boards : (ext.board ? [ext.board] : []);
      const extBoardIds = extBoards.map(b => b?.id).filter(Boolean);
      cards.push({
        id: ext.id,
        kind: "sdk",
        category: ext.category || "other",
        tags: [],
        previewImage: ext.previewImage || ext.board?.imageSrc || extBoards.find(b => b?.imageSrc)?.imageSrc || "",
        longDescription: ext.longDescription || "",
        highlights: Array.isArray(ext.highlights) ? ext.highlights : [],
        includedBoards: extBoards.map(b => ({ id: b.id, name: b.name || b.id, ...(b.subtitle ? { subtitle: b.subtitle } : {}) })),
        aiFeatures: Array.isArray(ext.aiFeatures) ? ext.aiFeatures : [],
        hasLocalModel: Boolean((Array.isArray(ext.models) && ext.models.length > 0) || (Array.isArray(ext.cameraModels) && ext.cameraModels.length > 0) || (Array.isArray(ext.aiFeatures) && ext.aiFeatures.some(f => f.scope === "local-model"))),
        hasLocalGpuAi: Boolean(Array.isArray(ext.aiFeatures) && ext.aiFeatures.some(f => f.scope === "local-gpu")),
        hasAiFeatures: Boolean((Array.isArray(ext.aiFeatures) && ext.aiFeatures.length > 0) || ext.settings?.ai || (Array.isArray(ext.settings?.aiModules) && ext.settings.aiModules.length > 0)),
        version: ext.version || "",
        installedVersion: ext.version || "",
        name: ext.name || ext.id,
        label: ext.name || ext.id,
        description: ext.description || "",
        author: "",
        repository: "",
        localPath: "",
        homepage: "",
        commit: "",
        installedCommit: "",
        installed: true,
        managed: false,
        developerFolder: true,
        update: false,
        requiresRestartOnUpdate: true,
        restartRequired: false,
        localOverride: false,
        installing: false,
        updating: false,
        downloadingModels: Boolean(state.busyIds.get(ext.id) === "downloading-models"),
        removing: false,
        progress: null,
        models: Array.isArray(ext.models) ? ext.models : [],
        missingRequiredModels: 0,
        boardId: ext.board?.id || extBoards[0]?.id || null,
        boardIds: extBoardIds,
        boardName: ext.board?.name || extBoards[0]?.name || ext.name || ext.id,
        inCatalog: false,
      });
    }
    return cards;
  }

  let storeModal = null;

  function renderAddonsList() {
    storeModal?.render?.();
  }

  let bgCheckFollowupTimer = null;

  async function refresh({ checkUpdates = false, promptUpdates = false } = {}) {
    try {
      const url = checkUpdates ? "/api/platform/extensions?check=1" : "/api/platform/extensions";
      const response = await fetch(url, { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      state.extensions = Array.isArray(data?.extensions) ? data.extensions : [];
      await ensureAddonBootModules(state.extensions);
      state.available = Array.isArray(data?.available) ? data.available : [];
      state.activeProgress = data?.activeProgress || null;
      state.localClient = Boolean(data?.localClient);
      state.canRestart = Boolean(data?.canRestart);
      if (typeof data?.bootId === "string" && data.bootId) state.bootId = data.bootId;
      state.loadedOnce = true;
      syncAddonSettingsContributions();
      syncAddonsTabUpdateBadge();
      renderAddonsList();
      syncProgressPolling();
      if (promptUpdates) {
        maybePromptAddonUpdates();
      }
      await syncMountedAddonForBoard(window.TT_BEAMER_RUNTIME_BOARD_SWITCH?.getActiveBoard?.() || state.activeBoard);
      if (data?.checkingUpdates && !bgCheckFollowupTimer) {
        const shouldPromptOnFollowup = Boolean(promptUpdates);
        bgCheckFollowupTimer = window.setTimeout(() => {
          bgCheckFollowupTimer = null;
          void refresh({ checkUpdates: false, promptUpdates: shouldPromptOnFollowup });
        }, 1800);
      }
    } catch (err) {
      if (state.loadedOnce) {
        setStatus(`Could not load add-ons: ${err?.message || err}`, true);
      }
    }
  }

  async function triggerCheckAllUpdates() {
    if (state.checkingUpdates) return;
    if (bgCheckFollowupTimer) {
      clearTimeout(bgCheckFollowupTimer);
      bgCheckFollowupTimer = null;
    }
    state.checkingUpdates = true;
    setStatus("Checking for add-on updates…");
    renderAddonsList();
    try {
      const response = await fetch("/api/platform/extensions/check-updates", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data?.ok === false) {
        throw new Error(data?.error || `Update check failed (HTTP ${response.status}).`);
      }
      if (Array.isArray(data.extensions)) state.extensions = data.extensions;
      if (Array.isArray(data.available)) state.available = data.available;
      // Updates found via manual "Check updates" inside the Add-on Store are already
      // visible directly on the tiles — never open the startup Add-on Update popup here.
      const updatable = getUpdatableAddons();
      if (updatable.length) {
        state.updatePromptShownKey = buildUpdateFingerprint(updatable);
      }
      syncAddonsTabUpdateBadge();
      const count = Number(data.updatesAvailable) || 0;
      const failed = Number(data.failed) || 0;
      const checked = Number(data.checked) || 0;
      if (count > 0) {
        setStatus(`${count} add-on ${count === 1 ? "update" : "updates"} available.`);
      } else if (failed > 0 && checked === 0) {
        setStatus("Could not reach GitHub right now (offline or unreachable).");
      } else {
        setStatus("All add-ons are up to date.");
      }
    } catch (err) {
      setStatus(err?.message || String(err), true);
    } finally {
      state.checkingUpdates = false;
      renderAddonsList();
    }
  }

  async function triggerInstall(item, isUpdate, { quietRestart = false } = {}) {
    if (state.busyIds.has(item.id)) return null;
    disarmRemove();
    state.errorsById.delete(item.id);
    state.busyIds.set(item.id, isUpdate ? "updating" : "installing");
    setStatus(isUpdate ? `Updating ${item.name}…` : `Downloading and installing ${item.name}…`);
    renderAddonsList();
    syncProgressPolling();

    const hadNoBoardsBefore = !window.TT_BEAMER_RUNTIME_BOARD_SWITCH?.getActiveBoardId?.();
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
      state.activeProgress = null;
      await ensureAddonBootModules(state.extensions);
      syncAddonSettingsContributions();
      syncAddonsTabUpdateBadge();
      const loadedExt = state.extensions.find(e => e.id === item.id);
      const firstBoardId = loadedExt?.board?.id || loadedExt?.boards?.[0]?.id || data.boardId || item.boardId || null;
      await refreshBoardCatalog({
        installedBoardId: !isUpdate ? firstBoardId : null,
        updatedBoardId: isUpdate && data.kind === "board-package" ? (data.boardId || item.boardId || null) : null,
        forceActivate: !isUpdate && hadNoBoardsBefore,
      });
      if (data.restartRequired && isUpdate && state.canRestart && !quietRestart) {
        await triggerServerRestartAndReload({ onProgress: (msg) => setStatus(msg) });
      } else if (data.restartRequired) {
        setStatus(`${item.name} updated. Restart TableTop Beamer to apply.`);
      } else {
        const loaded = state.extensions.find(e => e.id === item.id);
        const hasBoard = Boolean(loaded?.board || data.boardId);
        const modelSuffix = data.modelsDownloaded > 0
          ? ` (${data.modelsDownloaded} ${data.modelsDownloaded === 1 ? "model" : "models"} downloaded)`
          : "";
        setStatus(hasBoard
          ? `${item.name} ${isUpdate ? "updated" : "installed"}${modelSuffix} — now selectable under Boards.`
          : `${item.name} is ready${modelSuffix}.`);
      }
      return data;
    } catch (err) {
      const msg = err?.message || String(err);
      state.errorsById.set(item.id, msg);
      setStatus(msg, true);
      if (quietRestart) throw err;
      return null;
    } finally {
      state.busyIds.delete(item.id);
      syncAddonsTabUpdateBadge();
      renderAddonsList();
      syncProgressPolling();
    }
  }

  async function triggerDownloadModels(item) {
    if (state.busyIds.has(item.id)) return;
    state.errorsById.delete(item.id);
    state.busyIds.set(item.id, "downloading-models");
    setStatus(`Downloading models for ${item.name}…`);
    renderAddonsList();
    syncProgressPolling();
    try {
      const response = await fetch(`/api/platform/extensions/${encodeURIComponent(item.id)}/models/download`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ includeOptional: true }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data?.ok === false) {
        throw new Error(data?.error || `Model download failed (HTTP ${response.status}).`);
      }
      if (Array.isArray(data.extensions)) state.extensions = data.extensions;
      if (Array.isArray(data.available)) state.available = data.available;
      state.activeProgress = null;
      const dl = Number(data.downloaded) || 0;
      setStatus(dl > 0
        ? `Downloaded ${dl} ${dl === 1 ? "model" : "models"} for ${item.name}.`
        : `All models for ${item.name} are already up to date.`);
    } catch (err) {
      const msg = err?.message || String(err);
      state.errorsById.set(item.id, msg);
      setStatus(msg, true);
    } finally {
      state.busyIds.delete(item.id);
      renderAddonsList();
      syncProgressPolling();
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
      syncAddonsTabUpdateBadge();
      await refreshBoardCatalog({ removedBoardId });
      const weightsCount = Number(data?.weightsRemovedCount) || 0;
      setStatus(data.kind === "board-package" || item.kind === "board-package"
        ? `${item.name} removed. Alignment profiles and global settings were kept.`
        : (weightsCount > 0
          ? `${item.name} removed (${weightsCount} model ${weightsCount === 1 ? "weight" : "weights"} deleted; settings and alignment profiles were kept).`
          : `${item.name} removed. Settings and alignment profiles were kept.`));
    } catch (err) {
      const msg = err?.message || String(err);
      state.errorsById.set(item.id, msg);
      setStatus(msg, true);
    } finally {
      state.busyIds.delete(item.id);
      renderAddonsList();
    }
  }

  async function triggerRefreshCustom(item) {
    if (state.busyIds.has(item.id)) return;
    state.errorsById.delete(item.id);
    state.busyIds.set(item.id, "refreshing");
    setStatus(`Checking ${item.repository} on GitHub for newer commits…`);
    renderAddonsList();
    try {
      const response = await fetch(`/api/platform/extensions/${encodeURIComponent(item.id)}/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data?.ok === false) {
        throw new Error(data?.error || `Update check failed (HTTP ${response.status}).`);
      }
      if (Array.isArray(data.extensions)) state.extensions = data.extensions;
      if (Array.isArray(data.available)) state.available = data.available;
      syncAddonsTabUpdateBadge();
      if (data.updateAvailable) {
        const delta = formatAddonUpdateRange({
          installedVersion: data.installedVersion || item.installedVersion,
          version: data.version || item.version,
          installedCommit: data.installedCommit || item.installedCommit,
          commit: data.commit || item.commit,
        });
        setStatus(`Update found for ${item.name} (${delta}). Click Update to install.`);
      } else {
        const ver = formatAddonVersion(data.version || item.installedVersion || item.version);
        setStatus(`${item.name} is already up to date${ver ? ` (${ver})` : ""}.`);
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

  async function triggerForgetCustom(item) {
    if (state.busyIds.has(item.id)) return;
    state.errorsById.delete(item.id);
    state.busyIds.set(item.id, "removing");
    setStatus(`Deleting ${item.name} from local add-on list…`);
    renderAddonsList();
    const removedBoardId = item.boardId || item.id;
    try {
      if (state.mounted?.addonId === item.id) {
        await unmountActiveAddon();
      }
      const response = await fetch(`/api/platform/extensions/${encodeURIComponent(item.id)}/forget`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data?.ok === false) {
        throw new Error(data?.error || `Delete failed (HTTP ${response.status}).`);
      }
      if (Array.isArray(data.extensions)) state.extensions = data.extensions;
      if (Array.isArray(data.available)) state.available = data.available;
      syncAddonSettingsContributions();
      syncAddonsTabUpdateBadge();
      await refreshBoardCatalog({ removedBoardId });
      setStatus(data.localFolderPreserved
        ? `${item.name} removed from TableTop Beamer. Your local add-on folder was kept untouched.`
        : (item.kind === "board-package"
          ? `${item.name} removed from Boards.`
          : `${item.name} removed from TableTop Beamer.`));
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

  storeModal = createAddonStoreModal({
    getState: () => ({
      cards: buildAddonCards(),
      localClient: state.localClient,
      canRestart: state.canRestart,
      restarting: state.restarting,
      checkingUpdates: state.checkingUpdates,
      addingCustom: state.addingCustom,
      addingLocal: state.addingLocal,
      activeProgress: state.activeProgress,
      armedRemoveId: state.armedRemoveId,
      errorsById: state.errorsById,
      activeBoardId: state.activeBoard?.id || window.TT_BEAMER_RUNTIME_BOARD_SWITCH?.getActiveBoardId?.() || "",
    }),
    onInstall: (item, isUpdate) => triggerInstall(item, isUpdate),
    onDownloadModels: (item) => triggerDownloadModels(item),
    onRemove: (item) => triggerRemove(item),
    onForgetCustom: (item) => triggerForgetCustom(item),
    onSelectBoard: (boardId) => selectAddonBoard(boardId),
    onCheckUpdates: () => triggerCheckAllUpdates(),
    onRestart: async () => {
      renderAddonsList();
      try {
        await triggerServerRestartAndReload({ onProgress: (msg) => setStatus(msg) });
      } catch (err) {
        setStatus(err?.message || String(err), true);
        renderAddonsList();
      }
    },
    onOpenUpdateDialog: (items) => presentAddonUpdateDialog(items),
    onSubmitCustomGithub: async ({ url, ref, onError, onSuccess }) => {
      if (state.addingCustom || !state.localClient) return false;
      state.addingCustom = true;
      state.activeProgress = { id: "__custom__", stage: "resolving", label: `Resolving ${url}…`, detail: "", percent: null };
      renderAddonsList();
      syncProgressPolling();
      const hadNoBoardsBefore = !window.TT_BEAMER_RUNTIME_BOARD_SWITCH?.getActiveBoardId?.();
      try {
        const response = await fetch("/api/platform/extensions/custom", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url, ref, install: true }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data?.ok === false) {
          throw new Error(data?.error || `Add-on install failed (HTTP ${response.status}).`);
        }
        if (Array.isArray(data.extensions)) state.extensions = data.extensions;
        if (Array.isArray(data.available)) state.available = data.available;
        state.activeProgress = null;
        await ensureAddonBootModules(state.extensions);
        syncAddonSettingsContributions();
        syncAddonsTabUpdateBadge();
        const loadedExt = state.extensions.find(e => e.id === (data?.id || data?.entry?.id));
        const firstBoardId = loadedExt?.board?.id || loadedExt?.boards?.[0]?.id || data?.boardId || null;
        await refreshBoardCatalog({ installedBoardId: firstBoardId, forceActivate: hadNoBoardsBefore });
        const name = data?.entry?.name || data?.id || "Add-on";
        const modelSuffix = data.modelsDownloaded > 0
          ? ` (${data.modelsDownloaded} ${data.modelsDownloaded === 1 ? "model" : "models"} downloaded)`
          : "";
        if (data.restartRequired && state.canRestart) {
          await triggerServerRestartAndReload({ onProgress: (msg) => setStatus(msg) });
        } else if (data.restartRequired) {
          onSuccess?.(`${name} installed locally${modelSuffix}. Restart TableTop Beamer to apply.`);
        } else {
          onSuccess?.(`${name} added and installed${modelSuffix} — now selectable under Boards.`);
        }
        return true;
      } catch (err) {
        onError?.(err?.message || String(err));
        return false;
      } finally {
        state.addingCustom = false;
        state.activeProgress = null;
        renderAddonsList();
        syncProgressPolling();
      }
    },
    onInspectLocalGit: async (folderPath) => {
      const response = await fetch("/api/platform/extensions/local-git-info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: folderPath }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data?.ok === false) {
        throw new Error(data?.error || "Folder is not a valid Git repository.");
      }
      return data;
    },
    onBrowseLocalFolder: async () => {
      const response = await fetch("/api/platform/extensions/browse-folder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data?.ok === false) {
        throw new Error(data?.error || "Could not open folder picker.");
      }
      return data;
    },
    onSubmitLocalFolder: async ({ path: folderPath, branch, onError, onSuccess }) => {
      if (state.addingLocal || !state.localClient) return false;
      state.addingLocal = true;
      state.activeProgress = { id: "__local__", stage: "loading", label: `Installing from local Git folder (${branch})…`, detail: folderPath, percent: null };
      renderAddonsList();
      syncProgressPolling();
      const hadNoBoardsBefore = !window.TT_BEAMER_RUNTIME_BOARD_SWITCH?.getActiveBoardId?.();
      try {
        const response = await fetch("/api/platform/extensions/local-folder", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: folderPath, branch }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data?.ok === false) {
          throw new Error(data?.error || `Local add-on install failed (HTTP ${response.status}).`);
        }
        if (Array.isArray(data.extensions)) state.extensions = data.extensions;
        if (Array.isArray(data.available)) state.available = data.available;
        state.activeProgress = null;
        await ensureAddonBootModules(state.extensions);
        syncAddonSettingsContributions();
        syncAddonsTabUpdateBadge();
        const loadedExt = state.extensions.find(e => e.id === (data?.id || data?.entry?.id));
        const firstBoardId = loadedExt?.board?.id || loadedExt?.boards?.[0]?.id || data?.boardId || null;
        await refreshBoardCatalog({ installedBoardId: firstBoardId, forceActivate: hadNoBoardsBefore });
        const name = data?.entry?.name || data?.id || "Add-on";
        if (data.restartRequired && state.canRestart) {
          await triggerServerRestartAndReload({ onProgress: (msg) => setStatus(msg) });
        } else if (data.restartRequired) {
          onSuccess?.(`${name} installed from local Git folder. Restart TableTop Beamer to apply.`);
        } else {
          onSuccess?.(`${name} added from local Git folder (${branch}) — now selectable under Boards.`);
        }
        return true;
      } catch (err) {
        onError?.(err?.message || String(err));
        return false;
      } finally {
        state.addingLocal = false;
        state.activeProgress = null;
        renderAddonsList();
        syncProgressPolling();
      }
    },
    onArmRemove: (id) => {
      disarmRemove();
      state.armedRemoveId = id;
      state.armTimer = setTimeout(() => {
        state.armedRemoveId = null;
        renderAddonsList();
      }, REMOVE_ARM_TIMEOUT_MS);
      renderAddonsList();
    },
    onDisarmRemove: () => disarmRemove(),
    onOpen: () => void refresh({ checkUpdates: true, promptUpdates: false }),
  });

  settingsBtn?.addEventListener("click", () => {
    syncDashboardHostVisibility();
  });
  dashboardBtn?.addEventListener("click", () => syncDashboardHostVisibility());

  window.TT_BEAMER_EXTENSIONS_UI = {
    refresh,
    selectAddonBoard,
    openStore: (opts) => storeModal.open(opts),
    closeStore: () => storeModal.close(),
    isStoreOpen: () => storeModal.isOpen(),
    getStoreFavorites: () => [...storeModal.getFavorites()],
    getMountedAddon: () => state.mounted?.addonId || null,
  };
  void refresh({ checkUpdates: true, promptUpdates: true });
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
