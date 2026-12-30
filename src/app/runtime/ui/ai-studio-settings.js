// Generic Multi-Module AI Settings Hub for #ai-settings-page.
//
// Core owns ONLY the shell (#ai-settings-page open/close, grouped dynamic tab bar,
// shared AI Model Access slot routing, and empty-state when zero AI add-ons are installed).
// Every AI tab (e.g. Nemesis Intruder AI, Piece Recognition, Battlemap Animator/Editor,
// or third-party add-ons) is registered dynamically by its installed add-on.

let activeModule = null;
let aiPageOpen = false;
let returnToDashboardOnClose = false;
let explicitModuleOpenPending = false;

const addonAiModules = new Map(); // moduleId -> record
const aiGroups = new Map(); // groupId -> { id, label, el, tabsEl }

function ensureAiGroup(groupId, groupLabel) {
  const tabBar = document.getElementById("ai-module-tabs");
  if (!tabBar) return null;
  const cleanId = String(groupId || "addons").trim().toLowerCase() || "addons";
  const cleanLabel = String(groupLabel || "Add-ons").trim() || "Add-ons";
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

function syncEmptyState() {
  const emptyEl = document.getElementById("ai-settings-empty-state");
  const tabBar = document.getElementById("ai-module-tabs");
  const hasAny = addonAiModules.size > 0;
  if (emptyEl) emptyEl.hidden = hasAny;
  if (tabBar) tabBar.hidden = !hasAny;
}

export function registerAddonAiModule({
  id,
  addonId,
  boardId = null,
  boardIds = null,
  groupId = "addons",
  groupLabel = "Add-ons",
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

  const group = ensureAiGroup(groupId, groupLabel);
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
  if (boardId) normalizedBoardIds.add(String(boardId).trim().toLowerCase());
  if (Array.isArray(boardIds)) {
    for (const bid of boardIds) {
      if (bid) normalizedBoardIds.add(String(bid).trim().toLowerCase());
    }
  }

  addonAiModules.set(id, {
    id,
    addonId: addonId || id,
    boardId: boardId ? String(boardId).trim().toLowerCase() : null,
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

  syncEmptyState();
  if (!activeModule) {
    setActiveAiModule(id);
  } else if (activeModule === id) {
    setActiveAiModule(id);
  }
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
    console.warn(`[ai-studio-settings] cleanup failed for add-on AI tab '${id}':`, err?.message || err);
  }
  rec.tabBtn?.remove();
  rec.panelEl?.remove();
  pruneEmptyAiGroups();
  syncEmptyState();
  if (activeModule === id) {
    const firstNext = addonAiModules.keys().next().value || null;
    activeModule = null;
    if (firstNext) setActiveAiModule(firstNext);
  }
  return true;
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
    console.error(`[ai-studio-settings] Failed to mount add-on AI tab '${rec.id}':`, err);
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

export function setActiveAiModule(modId) {
  const target = (modId && addonAiModules.get(modId))
    || (activeModule && addonAiModules.get(activeModule))
    || addonAiModules.values().next().value
    || null;
  activeModule = target?.id || null;

  const tabBar = document.getElementById("ai-module-tabs");
  if (tabBar) {
    for (const btn of tabBar.querySelectorAll("button[data-ai-module]")) {
      const isOn = Boolean(target && btn.dataset.aiModule === target.id);
      btn.classList.toggle("active", isOn);
      btn.classList.toggle("is-active", isOn);
      btn.setAttribute("aria-selected", isOn ? "true" : "false");
    }
    for (const grp of tabBar.querySelectorAll(".ai-game-group[data-ai-game-group]")) {
      grp.classList.toggle("is-active-group", Boolean(target && grp.dataset.aiGameGroup === target.groupId));
    }
  }

  for (const rec of addonAiModules.values()) {
    if (rec.panelEl) rec.panelEl.hidden = !target || rec.id !== target.id;
  }

  if (target) {
    if (target.mounted && target.providerSlotEl) {
      window.TT_BEAMER_AI_ACCESS?.mountProviderSetup?.(target.providerSlotEl, target.providerSlotOpts || {});
    } else if (!target.mounted) {
      void ensureAddonAiModuleMounted(target);
    }
    if (!target.usesSharedModelAccess && !target.providerSlotEl) {
      window.TT_BEAMER_AI_ACCESS?.restoreDefaultSlot?.();
    }
  } else {
    window.TT_BEAMER_AI_ACCESS?.restoreDefaultSlot?.();
  }

  const topbarStatus = document.getElementById("ai-page-topbar-status");
  if (topbarStatus) {
    topbarStatus.hidden = !Boolean(target?.usesSharedModelAccess);
  }
  syncEmptyState();
  try {
    window.dispatchEvent(new CustomEvent("ttb:ai-module-changed", { detail: { moduleId: activeModule } }));
  } catch {}
}

export function openAiPage({ fromDashboard = false, moduleId = null, startStep = null } = {}) {
  aiPageOpen = true;
  if (fromDashboard) returnToDashboardOnClose = true;
  if (startStep !== null) {
    window.TT_BEAMER_AI_ACCESS?.resetWizardStep?.(startStep);
  }
  const page = document.getElementById("ai-settings-page");
  if (page) page.hidden = false;
  document.body?.setAttribute("data-ai-settings-open", "true");
  if (moduleId) {
    explicitModuleOpenPending = true;
    setActiveAiModule(moduleId);
  }
  window.TT_BEAMER_AI_ACCESS?.refresh?.();
  try {
    window.dispatchEvent(new CustomEvent("ttb:ai-settings-opened", { detail: { fromDashboard, moduleId, startStep } }));
  } catch {}
}

export function closeAiPage({ skipReturn = false } = {}) {
  if (!aiPageOpen && !document.body?.hasAttribute("data-ai-settings-open")) return;
  aiPageOpen = false;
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

function findMatchingModuleForBoard(boardId) {
  const clean = String(boardId || "").trim().toLowerCase();
  if (!clean) return null;
  for (const rec of addonAiModules.values()) {
    if (rec.boardId === clean || rec.boardIds.includes(clean) || rec.addonId === clean) {
      return rec;
    }
  }
  return null;
}

const hubApi = {
  setActiveAiModule,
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

  const mo = new MutationObserver(() => {
    if (document.body?.getAttribute("data-ai-settings-open") === "true") {
      const wasExplicit = explicitModuleOpenPending;
      explicitModuleOpenPending = false;
      const boardVal = String(document.getElementById("board-select")?.value || "").trim().toLowerCase();
      const matching = !wasExplicit ? findMatchingModuleForBoard(boardVal) : null;
      if (matching) {
        setActiveAiModule(matching.id);
      } else {
        setActiveAiModule(activeModule);
      }
    }
  });
  if (document.body) {
    mo.observe(document.body, { attributes: true, attributeFilter: ["data-ai-settings-open"] });
  }
  syncEmptyState();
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
