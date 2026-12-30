// Generic Board-Scoped Multi-Module AI Settings Hub for #ai-settings-page.
//
// Mirrors #animation-editor-page: opens scoped to the currently selected board
// on the Dashboard, with a top-right Board dropdown allowing the user to view
// or configure AI features for any other installed board without switching the
// active board on the stage.
//
// Core owns ONLY the shell (#ai-settings-page open/close, board-scoped dynamic
// tab bar, shared AI Model Access slot routing, and board/empty states).
// Every AI tab (e.g. Nemesis Intruder AI, Piece Recognition, Battlemap
// Animator/Editor, or custom add-ons) is registered dynamically by its add-on.

let activeModule = null;
let selectedBoardId = null; // null = inherit active dashboard board
let aiPageOpen = false;
let returnToDashboardOnClose = false;
let explicitModuleOpenPending = false;

const addonAiModules = new Map(); // moduleId -> record
const aiGroups = new Map(); // groupId -> { id, label, el, tabsEl }

function normalizeId(value) {
  return String(value || "").trim().toLowerCase();
}

function getDashboardBoardId() {
  const active = window.TT_BEAMER_RUNTIME_BOARD_SWITCH?.getActiveBoardId?.();
  if (active) return String(active).trim();
  const sel = document.getElementById("board-select");
  if (sel && sel.value && !sel.disabled) return String(sel.value).trim();
  return "";
}

function readInstalledBoards() {
  const boards = [];
  const seen = new Set();
  const boardSel = document.getElementById("board-select");
  if (boardSel) {
    for (const opt of boardSel.options) {
      const id = String(opt.value || "").trim();
      if (!id || opt.disabled || seen.has(normalizeId(id))) continue;
      seen.add(normalizeId(id));
      boards.push({
        id,
        label: String(opt.textContent || id).trim() || id,
      });
    }
  }
  // Include any standalone AI module that is not bound to a board
  for (const rec of addonAiModules.values()) {
    if (rec.boardId || rec.boardIds.length > 0) continue;
    const synthId = `addon:${rec.addonId}`;
    if (seen.has(normalizeId(synthId))) continue;
    seen.add(normalizeId(synthId));
    boards.push({
      id: synthId,
      label: rec.groupLabel || rec.title || rec.addonId,
      standaloneAddonId: rec.addonId,
    });
  }
  return boards;
}

function moduleMatchesBoard(rec, boardId) {
  const clean = normalizeId(boardId);
  if (!rec || !clean) return false;
  if (clean.startsWith("addon:")) {
    return normalizeId(rec.addonId) === clean.slice("addon:".length);
  }
  return (
    normalizeId(rec.boardId) === clean
    || rec.boardIds.some((bid) => normalizeId(bid) === clean)
    || normalizeId(rec.addonId) === clean
  );
}

function getModulesForBoard(boardId) {
  if (!boardId) return [];
  const list = [];
  for (const rec of addonAiModules.values()) {
    if (moduleMatchesBoard(rec, boardId)) list.push(rec);
  }
  return list;
}

function findBoardIdForModule(rec, boards = readInstalledBoards()) {
  if (!rec) return null;
  const dashId = getDashboardBoardId();
  if (dashId && boards.some((b) => normalizeId(b.id) === normalizeId(dashId)) && moduleMatchesBoard(rec, dashId)) {
    return boards.find((b) => normalizeId(b.id) === normalizeId(dashId))?.id || dashId;
  }
  const match = boards.find((b) => moduleMatchesBoard(rec, b.id));
  if (match) return match.id;
  if (rec.boardId) return rec.boardId;
  if (rec.boardIds.length > 0) return rec.boardIds[0];
  return null;
}

function getEffectiveBoardId(boards = readInstalledBoards()) {
  if (boards.length === 0) return null;
  if (selectedBoardId) {
    const found = boards.find((b) => normalizeId(b.id) === normalizeId(selectedBoardId));
    if (found) return found.id;
  }
  const dashId = getDashboardBoardId();
  if (dashId) {
    const found = boards.find((b) => normalizeId(b.id) === normalizeId(dashId));
    if (found) return found.id;
  }
  return boards[0]?.id || null;
}

function ensureAiGroup(groupId, groupLabel) {
  const tabBar = document.getElementById("ai-module-tabs");
  if (!tabBar) return null;
  const cleanId = normalizeId(groupId) || "board";
  const cleanLabel = String(groupLabel || "Board AI").trim() || "Board AI";
  const existing = aiGroups.get(cleanId);
  if (existing && existing.el.isConnected) {
    const lblEl = existing.el.querySelector(".ai-game-group-label");
    if (lblEl && groupLabel) lblEl.textContent = cleanLabel;
    return existing;
  }
  const group = document.createElement("div");
  group.id = `ai-group-${cleanId}`;
  group.className = "ai-game-group";
  group.dataset.aiGameGroup = cleanId;
  const head = document.createElement("div");
  head.className = "ai-game-group-head";
  const label = document.createElement("span");
  label.className = "ai-game-group-label";
  label.textContent = cleanLabel;
  head.append(label);
  const tabs = document.createElement("div");
  tabs.className = "ai-game-group-tabs";
  group.append(head, tabs);
  tabBar.append(group);
  const rec = { id: cleanId, label: cleanLabel, el: group, tabsEl: tabs };
  aiGroups.set(cleanId, rec);
  return rec;
}

function pruneEmptyAiGroups() {
  for (const [gid, rec] of [...aiGroups.entries()]) {
    if (!rec.tabsEl || rec.tabsEl.childElementCount === 0) {
      rec.el?.remove();
      aiGroups.delete(gid);
    }
  }
}

function syncBoardPickerOptions(boards, effectiveBoardId) {
  const picker = document.getElementById("ai-page-board-picker");
  const select = document.getElementById("ai-page-board-select");
  if (!select) return;
  if (picker) picker.hidden = boards.length === 0;
  select.disabled = boards.length === 0;

  const sig = boards.map((b) => `${b.id}\u0000${b.label}`).join("\u0001");
  if (select.dataset.optionsSig !== sig) {
    select.replaceChildren();
    if (boards.length === 0) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "No boards installed";
      opt.disabled = true;
      opt.selected = true;
      select.append(opt);
    } else {
      for (const b of boards) {
        const opt = document.createElement("option");
        opt.value = b.id;
        opt.textContent = b.label;
        select.append(opt);
      }
    }
    select.dataset.optionsSig = sig;
  }
  if (effectiveBoardId && select.value !== effectiveBoardId) {
    select.value = effectiveBoardId;
  }
}

function renderEmptyState({ boards, effectiveBoardId }) {
  const emptyEl = document.getElementById("ai-settings-empty-state");
  const titleEl = document.getElementById("ai-settings-empty-title");
  const bodyEl = document.getElementById("ai-settings-empty-body");
  if (!emptyEl) return;

  if (boards.length === 0 || !effectiveBoardId) {
    if (titleEl) titleEl.textContent = "No boards installed";
    if (bodyEl) {
      bodyEl.textContent =
        "Install boards with AI features (such as piece recognition, an AI opponent, or local map tools) from the Add-on Library to configure them here.";
    }
  } else {
    const boardEntry = boards.find((b) => normalizeId(b.id) === normalizeId(effectiveBoardId));
    const boardLabel = boardEntry?.label || effectiveBoardId;
    const otherBoardsHaveAi = addonAiModules.size > 0;
    if (titleEl) titleEl.textContent = `No AI features for ${boardLabel}`;
    if (bodyEl) {
      bodyEl.textContent = otherBoardsHaveAi
        ? `${boardLabel} does not include AI features. Switch to another board using the dropdown above, or install more boards from the Add-on Library.`
        : `${boardLabel} does not include AI features. Install a board with AI features from the Add-on Library to configure it here.`;
    }
  }
  emptyEl.hidden = false;
}

async function ensureAddonAiModuleMounted(rec) {
  if (!rec || rec.mounted || rec.loading) return;
  rec.loading = true;
  try {
    let cleanup = null;
    if (typeof rec.mountFn === "function") {
      const res = await rec.mountFn(rec.panelEl, {
        registerProviderSlot: (slotEl, opts = {}) => {
          rec.providerSlotEl = slotEl || null;
          rec.providerSlotOpts = opts || null;
          if (activeModule === rec.id && slotEl) {
            window.TT_BEAMER_AI_ACCESS?.mountProviderSetup?.(slotEl, opts);
          }
        },
      });
      cleanup = typeof res === "function" ? res : (typeof res?.unmount === "function" ? () => res.unmount() : null);
    }
    if (!addonAiModules.has(rec.id)) {
      try { await cleanup?.(); } catch {}
      return;
    }
    rec.cleanup = cleanup;
    rec.mounted = true;
    if (activeModule === rec.id && rec.providerSlotEl) {
      window.TT_BEAMER_AI_ACCESS?.mountProviderSetup?.(rec.providerSlotEl, rec.providerSlotOpts || {});
    }
  } catch (err) {
    console.error(`[ai-studio-settings] Failed to mount AI tab '${rec.id}':`, err);
    if (rec.panelEl) {
      const p = document.createElement("p");
      p.className = "settings-hint";
      p.textContent = `Could not load ${rec.title}: ${err?.message || err}`;
      rec.panelEl.replaceChildren(p);
    }
  } finally {
    rec.loading = false;
  }
}

function applyBoardScopedView({ preferredModuleId = null } = {}) {
  const boards = readInstalledBoards();
  const effectiveBoardId = getEffectiveBoardId(boards);
  syncBoardPickerOptions(boards, effectiveBoardId);

  const visibleModules = effectiveBoardId ? getModulesForBoard(effectiveBoardId) : [];
  const visibleIds = new Set(visibleModules.map((m) => m.id));

  const tabBar = document.getElementById("ai-module-tabs");
  const emptyEl = document.getElementById("ai-settings-empty-state");
  const topbarStatus = document.getElementById("ai-page-topbar-status");

  for (const rec of addonAiModules.values()) {
    if (rec.tabBtn) rec.tabBtn.hidden = !visibleIds.has(rec.id);
  }
  for (const grp of aiGroups.values()) {
    const hasVisible = [...grp.tabsEl.children].some((child) => !child.hidden);
    grp.el.hidden = !hasVisible;
  }

  if (visibleModules.length === 0) {
    activeModule = null;
    if (tabBar) tabBar.hidden = true;
    for (const rec of addonAiModules.values()) {
      if (rec.panelEl) rec.panelEl.hidden = true;
      if (rec.tabBtn) {
        rec.tabBtn.classList.remove("active", "is-active");
        rec.tabBtn.setAttribute("aria-selected", "false");
      }
    }
    window.TT_BEAMER_AI_ACCESS?.restoreDefaultSlot?.();
    if (topbarStatus) topbarStatus.hidden = true;
    renderEmptyState({ boards, effectiveBoardId });
    try {
      window.dispatchEvent(new CustomEvent("ttb:ai-module-changed", { detail: { moduleId: null, boardId: effectiveBoardId } }));
    } catch {}
    return;
  }

  if (emptyEl) emptyEl.hidden = true;
  if (tabBar) tabBar.hidden = false;

  const target = (preferredModuleId && visibleIds.has(preferredModuleId) && addonAiModules.get(preferredModuleId))
    || (activeModule && visibleIds.has(activeModule) && addonAiModules.get(activeModule))
    || visibleModules[0];
  activeModule = target.id;

  if (tabBar) {
    for (const btn of tabBar.querySelectorAll("button[data-ai-module]")) {
      const isOn = btn.dataset.aiModule === target.id;
      btn.classList.toggle("active", isOn);
      btn.classList.toggle("is-active", isOn);
      btn.setAttribute("aria-selected", isOn ? "true" : "false");
    }
    for (const grp of tabBar.querySelectorAll(".ai-game-group[data-ai-game-group]")) {
      grp.classList.toggle("is-active-group", grp.dataset.aiGameGroup === target.groupId);
    }
  }

  for (const rec of addonAiModules.values()) {
    if (rec.panelEl) rec.panelEl.hidden = rec.id !== target.id;
  }

  if (target.mounted && target.providerSlotEl) {
    window.TT_BEAMER_AI_ACCESS?.mountProviderSetup?.(target.providerSlotEl, target.providerSlotOpts || {});
  } else if (!target.mounted) {
    void ensureAddonAiModuleMounted(target);
  }
  if (!target.usesSharedModelAccess && !target.providerSlotEl) {
    window.TT_BEAMER_AI_ACCESS?.restoreDefaultSlot?.();
  }

  if (topbarStatus) {
    topbarStatus.hidden = !Boolean(target.usesSharedModelAccess);
  }

  try {
    window.dispatchEvent(new CustomEvent("ttb:ai-module-changed", { detail: { moduleId: activeModule, boardId: effectiveBoardId } }));
  } catch {}
}

export function registerAddonAiModule({
  id,
  addonId,
  boardId = null,
  boardIds = null,
  groupId = "board",
  groupLabel = "Board AI",
  title,
  subtitle = "",
  scopeLabel = "Cloud",
  scopeKind = "cloud",
  usesSharedModelAccess = true,
  moduleUrl = null,
  mount = null,
} = {}) {
  if (!id) return false;
  if (addonAiModules.has(id)) {
    const existing = addonAiModules.get(id);
    if (existing.moduleUrl === moduleUrl && existing.addonId === addonId) {
      return true;
    }
    unregisterAddonAiModule(id);
  }

  const group = ensureAiGroup(groupId || addonId || id, groupLabel || title || addonId || id);
  const pageBody = document.querySelector("#ai-settings-page .ai-page-body");
  if (!group?.tabsEl || !pageBody) return false;

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "ai-module-tab-btn";
  btn.dataset.aiModule = id;
  btn.dataset.aiAddonId = addonId || id;
  btn.setAttribute("role", "tab");
  btn.setAttribute("aria-selected", "false");

  const titleSpan = document.createElement("span");
  titleSpan.className = "ai-module-tab-title";
  titleSpan.textContent = title || addonId || id;
  const subSpan = document.createElement("span");
  subSpan.className = "ai-module-tab-sub";
  subSpan.textContent = subtitle || "";
  const pill = document.createElement("span");
  const pillClass = scopeKind === "gpu" ? "is-gpu" : (scopeKind === "local" ? "is-local" : "is-cloud");
  pill.className = `ai-scope-pill ${pillClass}`;
  pill.textContent = scopeLabel || (scopeKind === "gpu" ? "Runs on your GPU" : (scopeKind === "local" ? "Local · GPU / CPU" : "Cloud"));
  btn.append(titleSpan, subSpan, pill);
  btn.addEventListener("click", () => setActiveAiModule(id));
  group.tabsEl.append(btn);

  const panel = document.createElement("section");
  panel.id = `ai-module-panel-${id}`;
  panel.className = "ai-module-panel addon-ai-module-panel";
  panel.dataset.aiModulePanel = id;
  panel.dataset.aiAddonId = addonId || id;
  panel.hidden = true;
  pageBody.append(panel);

  const normalizedBoardIds = new Set();
  if (boardId) normalizedBoardIds.add(normalizeId(boardId));
  if (Array.isArray(boardIds)) {
    for (const bid of boardIds) {
      if (bid) normalizedBoardIds.add(normalizeId(bid));
    }
  }

  addonAiModules.set(id, {
    id,
    addonId: addonId || id,
    boardId: boardId ? normalizeId(boardId) : null,
    boardIds: [...normalizedBoardIds],
    groupId: group.id,
    groupLabel: group.label,
    title: title || addonId || id,
    subtitle,
    scopeLabel,
    scopeKind,
    usesSharedModelAccess: usesSharedModelAccess !== false,
    moduleUrl,
    mountFn: typeof mount === "function" ? mount : null,
    tabBtn: btn,
    panelEl: panel,
    mounted: false,
    loading: false,
    cleanup: null,
    providerSlotEl: null,
    providerSlotOpts: null,
  });

  applyBoardScopedView();
  return true;
}

export function unregisterAddonAiModule(id) {
  const rec = addonAiModules.get(id);
  if (!rec) return false;
  addonAiModules.delete(id);
  if (rec.providerSlotEl) {
    window.TT_BEAMER_AI_ACCESS?.restoreDefaultSlot?.();
    rec.providerSlotEl = null;
  }
  try {
    if (typeof rec.cleanup === "function") void rec.cleanup();
  } catch (err) {
    console.warn(`[ai-studio-settings] cleanup failed for AI tab '${id}':`, err?.message || err);
  }
  rec.tabBtn?.remove();
  rec.panelEl?.remove();
  pruneEmptyAiGroups();
  if (activeModule === id) activeModule = null;
  applyBoardScopedView();
  return true;
}

export function setSelectedAiBoard(boardId, { preferredModuleId = null } = {}) {
  selectedBoardId = boardId ? String(boardId).trim() : null;
  applyBoardScopedView({ preferredModuleId });
}

export function setActiveAiModule(modId) {
  if (modId && addonAiModules.has(modId)) {
    const rec = addonAiModules.get(modId);
    const boards = readInstalledBoards();
    const currentEffective = getEffectiveBoardId(boards);
    if (!currentEffective || !moduleMatchesBoard(rec, currentEffective)) {
      const targetBoard = findBoardIdForModule(rec, boards);
      if (targetBoard) selectedBoardId = targetBoard;
    }
    applyBoardScopedView({ preferredModuleId: modId });
    return;
  }
  applyBoardScopedView();
}

export function syncBoardContext() {
  applyBoardScopedView();
}

export function openAiPage({ fromDashboard = false, moduleId = null, boardId = null, startStep = null } = {}) {
  aiPageOpen = true;
  if (fromDashboard) returnToDashboardOnClose = true;
  if (startStep !== null) {
    window.TT_BEAMER_AI_ACCESS?.resetWizardStep?.(startStep);
  }
  if (boardId) {
    selectedBoardId = String(boardId).trim();
    explicitModuleOpenPending = true;
  } else if (!moduleId) {
    // Re-inherit active dashboard board every time AI Settings opens (mirrors Animation Editor).
    selectedBoardId = null;
  }
  const page = document.getElementById("ai-settings-page");
  if (page) page.hidden = false;
  document.body?.setAttribute("data-ai-settings-open", "true");
  if (moduleId) {
    explicitModuleOpenPending = true;
    setActiveAiModule(moduleId);
  } else {
    applyBoardScopedView();
  }
  window.TT_BEAMER_AI_ACCESS?.refresh?.();
  try {
    window.dispatchEvent(new CustomEvent("ttb:ai-settings-opened", { detail: { fromDashboard, moduleId, boardId: getEffectiveBoardId(), startStep } }));
  } catch {}
}

export function closeAiPage({ skipReturn = false } = {}) {
  if (!aiPageOpen && !document.body?.hasAttribute("data-ai-settings-open")) return;
  aiPageOpen = false;
  selectedBoardId = null;
  const page = document.getElementById("ai-settings-page");
  if (page) page.hidden = true;
  document.body?.removeAttribute("data-ai-settings-open");
  if (!skipReturn) {
    document.getElementById("settings-subtab-board")?.click();
    if (returnToDashboardOnClose) {
      returnToDashboardOnClose = false;
      document.getElementById("open-dashboard-view")?.click();
    }
  } else {
    returnToDashboardOnClose = false;
  }
  try {
    window.dispatchEvent(new CustomEvent("ttb:ai-settings-closed"));
  } catch {}
}

export function openAiSettingsPage(moduleKey = null) {
  explicitModuleOpenPending = Boolean(moduleKey && addonAiModules.has(moduleKey));
  window.TT_BEAMER_BATTLEMAP_EDITOR?.close?.();
  document.getElementById("bm-modal-close-btn")?.click?.();
  document.getElementById("open-settings-view")?.click();
  document.getElementById("settings-subtab-ai")?.click();
  if (moduleKey) setActiveAiModule(moduleKey);
}

const hubApi = {
  setActiveAiModule,
  setSelectedAiBoard,
  syncBoardContext,
  getSelectedBoardId: () => getEffectiveBoardId(),
  getActiveAiModule: () => activeModule,
  registerAddonAiModule,
  unregisterAddonAiModule,
  getRegisteredAddonAiModules: () => [...addonAiModules.keys()],
  openAiSettingsPage,
  extendApi(extra = {}) {
    if (extra && typeof extra === "object") {
      Object.assign(hubApi, extra);
    }
  },
};

function bootAiStudioSettings() {
  if (typeof document === "undefined") return;
  const tabBar = document.getElementById("ai-module-tabs");
  if (!tabBar || tabBar.dataset.boundAiStudio) return;
  tabBar.dataset.boundAiStudio = "1";

  document.getElementById("ai-page-back")?.addEventListener("click", () => closeAiPage());
  document.getElementById("ai-page-board-select")?.addEventListener("change", (event) => {
    const nextBoard = String(event.target?.value || "").trim();
    if (!nextBoard) return;
    setSelectedAiBoard(nextBoard);
  });
  document.getElementById("ai-empty-browse-addons")?.addEventListener("click", () => {
    closeAiPage({ skipReturn: true });
    if (typeof window.TT_BEAMER_EXTENSIONS_UI?.openStore === "function") {
      window.TT_BEAMER_EXTENSIONS_UI.openStore({ tab: "store" });
      return;
    }
    document.getElementById("open-settings-view")?.click();
    document.getElementById("settings-subtab-addons")?.click();
  });

  window.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !aiPageOpen) return;
    if (document.querySelector("dialog[open]")) return;
    closeAiPage();
  });

  window.addEventListener("ttb:board-changed", () => {
    if (!aiPageOpen) {
      selectedBoardId = null;
    }
    applyBoardScopedView();
  });

  const mo = new MutationObserver(() => {
    if (document.body?.getAttribute("data-ai-settings-open") === "true") {
      const wasExplicit = explicitModuleOpenPending;
      explicitModuleOpenPending = false;
      if (!wasExplicit) {
        selectedBoardId = null;
        applyBoardScopedView();
      }
    }
  });
  if (document.body) {
    mo.observe(document.body, { attributes: true, attributeFilter: ["data-ai-settings-open"] });
  }
  applyBoardScopedView();
}

if (typeof window !== "undefined") {
  window.TT_BEAMER_AI_SETTINGS_VIEW = {
    isOpen: () => aiPageOpen,
    open: (opts) => openAiPage(opts),
    close: (opts) => closeAiPage(opts),
  };
  window.TT_BEAMER_AI_STUDIO_SETTINGS = hubApi;
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", bootAiStudioSettings);
  else bootAiStudioSettings();
}

export default hubApi;
