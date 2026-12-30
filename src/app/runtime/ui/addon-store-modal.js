// Full-Viewport Add-ons Store & Library Modal (#addon-store-modal).
// Matches the visual design & interaction model of the Battlemap Library popup:
//   - "Store": visual 16:10 tile grid of all registered & custom add-ons with
//     preview artwork, favorite star pins, search, category/status filters,
//     multi-option sorting, live install/update/model progress, and 1-click actions.
//   - "Installed": quick view of installed add-ons with switch-to-board, updates,
//     model downloads, and safe 2-step Remove.
//   - "Add Custom": dedicated tab to add add-ons from any GitHub URL or local Git
//     repository folder (with native Browse + Git branch selector).

const PREF_SORT_KEY = "tt-beamer.addons.sort.v1";
const PREF_FAVS_KEY = "tt-beamer.addons.favorites.v1";

export const ADDON_STORE_SORT_OPTIONS = Object.freeze([
  { id: "favorites-first", label: "Favorites first" },
  { id: "installed-first", label: "Installed first" },
  { id: "name-asc", label: "Name (A–Z)" },
  { id: "name-desc", label: "Name (Z–A)" },
  { id: "author-asc", label: "Author (A–Z)" },
]);

export const ADDON_STORE_CATEGORIES = Object.freeze([
  { id: "boardgame", label: "Board Games" },
  { id: "wargame", label: "Wargames & RPG" },
]);

const CATEGORY_LABELS = Object.freeze({
  boardgame: "Board Game",
  wargame: "Wargame & RPG",
  rpg: "Wargame & RPG",
  utility: "Utility",
  other: "Add-on",
});

const ICONS = Object.freeze({
  store: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  installed: '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 12 12 17 22 12"/><polyline points="2 17 12 22 22 17"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  starFilled: '<polygon points="12 2 15.1 8.3 22 9.3 17 14.1 18.2 21 12 17.7 5.8 21 7 14.1 2 9.3 8.9 8.3 12 2" fill="currentColor"/>',
  starOutline: '<polygon points="12 2 15.1 8.3 22 9.3 17 14.1 18.2 21 12 17.7 5.8 21 7 14.1 2 9.3 8.9 8.3 12 2"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-2.64-6.36L21 8"/><path d="M21 3v5h-5"/>',
  external: '<path d="M14 3h7v7M10 14 21 3M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5"/>',
  github: '<path d="M9 19c-5 1.5-5-2.5-7-3m14 6v-3.87a3.37 3.37 0 0 0-.94-2.61c3.14-.35 6.44-1.54 6.44-7A5.44 5.44 0 0 0 20 4.77 5.07 5.07 0 0 0 19.91 1S18.73.65 16 2.48a13.38 13.38 0 0 0-7 0C6.27.65 5.09 1 5.09 1A5.07 5.07 0 0 0 5 4.77a5.44 5.44 0 0 0-1.5 3.78c0 5.42 3.3 6.61 6.44 7A3.37 3.37 0 0 0 9 18.13V22"/>',
  folder: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>',
  download: '<path d="M12 4v12m0 0-4-4m4 4 4-4"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>',
  trash: '<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/>',
  play: '<polygon points="6 4 20 12 6 20 6 4" fill="currentColor" stroke="none"/>',
  cpu: '<rect x="5" y="5" width="14" height="14" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 1v4M15 1v4M9 19v4M15 19v4M1 9h4M1 15h4M19 9h4M19 15h4"/>',
  sparkles: '<path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8L12 3z"/><path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z"/>',
  arrowLeft: '<path d="M19 12H5M12 19l-7-7 7-7"/>',
  check: '<polyline points="20 6 9 17 4 12"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 16v-4M12 8h.01"/>',
});

function createSvgIcon(pathMarkup, size = 15) {
  const span = document.createElement("span");
  span.className = "as-inline-icon";
  span.setAttribute("aria-hidden", "true");
  span.innerHTML = `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${pathMarkup}</svg>`;
  return span;
}

function loadSavedSort() {
  try {
    const val = window.localStorage?.getItem(PREF_SORT_KEY);
    if (val && ADDON_STORE_SORT_OPTIONS.some(o => o.id === val)) return val;
  } catch {}
  return "favorites-first";
}

function saveSort(sortId) {
  try { window.localStorage?.setItem(PREF_SORT_KEY, sortId); } catch {}
}

export function loadAddonFavorites(storage = typeof window !== "undefined" ? window.localStorage : null) {
  try {
    const raw = storage?.getItem(PREF_FAVS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) {
      return new Set(parsed.map(id => String(id || "").trim().toLowerCase()).filter(Boolean));
    }
  } catch {}
  return new Set();
}

export function saveAddonFavorites(favSet, storage = typeof window !== "undefined" ? window.localStorage : null) {
  try {
    storage?.setItem(PREF_FAVS_KEY, JSON.stringify([...favSet]));
  } catch {}
}

function normalizeCategoryBucket(item) {
  const cat = String(item?.category || "").trim().toLowerCase();
  if (cat === "wargame" || cat === "rpg") return "wargame";
  if (cat === "boardgame" || item?.kind === "board-package") return "boardgame";
  return "other";
}

function categoryDisplayLabel(item) {
  const cat = String(item?.category || "").trim().toLowerCase();
  return CATEGORY_LABELS[cat] || (item?.kind === "board-package" ? "Board Game" : "Add-on");
}

/**
 * Pure filter + sort pipeline for the Add-on Store & Library tiles.
 */
export function filterAndSortAddons(items, {
  tab = "store",
  search = "",
  filter = "all",
  sort = "favorites-first",
  favorites = new Set(),
} = {}) {
  const q = String(search || "").trim().toLowerCase();
  const favSet = favorites instanceof Set ? favorites : new Set(favorites || []);

  const filtered = (Array.isArray(items) ? items : []).filter((item) => {
    if (!item) return false;
    if (tab === "installed" && !item.installed) return false;

    const isFav = favSet.has(String(item.id || "").toLowerCase());
    if (filter === "favorites" && !isFav) return false;
    if (filter === "ai" && !(item.hasLocalModel || item.hasLocalGpuAi || item.hasAiFeatures || (Array.isArray(item.aiFeatures) && item.aiFeatures.length > 0))) return false;
    if (filter === "updates" && !(item.installed && item.managed && item.update && !item.restartRequired)) return false;
    if (filter === "custom" && !(item.localOverride || item.developerFolder)) return false;
    if (filter === "boardgame" && normalizeCategoryBucket(item) !== "boardgame") return false;
    if (filter === "wargame" && normalizeCategoryBucket(item) !== "wargame") return false;

    if (q) {
      const hay = [
        item.name,
        item.id,
        item.description,
        item.longDescription,
        item.author,
        item.repository,
        categoryDisplayLabel(item),
        ...(Array.isArray(item.tags) ? item.tags : []),
        ...(Array.isArray(item.highlights) ? item.highlights : []),
        ...(Array.isArray(item.includedBoards) ? item.includedBoards.map(b => `${b.name || ""} ${b.subtitle || ""}`) : []),
        ...(Array.isArray(item.aiFeatures) ? item.aiFeatures.map(f => `${f.title || ""} ${f.scopeLabel || ""} ${f.description || ""}`) : []),
      ].filter(Boolean).join(" ").toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const cmpName = (a, b) => String(a.name || a.id || "").localeCompare(String(b.name || b.id || ""), undefined, { sensitivity: "base" });
  const cmpAuthor = (a, b) => String(a.author || "~").localeCompare(String(b.author || "~"), undefined, { sensitivity: "base" }) || cmpName(a, b);

  return filtered.sort((a, b) => {
    const favA = favSet.has(String(a.id || "").toLowerCase()) ? 1 : 0;
    const favB = favSet.has(String(b.id || "").toLowerCase()) ? 1 : 0;
    const instA = a.installed ? 1 : 0;
    const instB = b.installed ? 1 : 0;
    if (sort === "name-asc") return cmpName(a, b);
    if (sort === "name-desc") return cmpName(b, a);
    if (sort === "author-asc") return cmpAuthor(a, b);
    if (sort === "installed-first") {
      if (instB !== instA) return instB - instA;
      if (favB !== favA) return favB - favA;
      return cmpName(a, b);
    }
    // Default: "favorites-first"
    if (favB !== favA) return favB - favA;
    if (instB !== instA) return instB - instA;
    return cmpName(a, b);
  });
}

function formatVersionPill(raw) {
  const v = typeof raw === "string" ? raw.trim() : "";
  if (!v) return "";
  if (/^[vV]/.test(v)) return v;
  return /^\d/.test(v) ? `v${v}` : v;
}

function formatUpdateDelta(item) {
  const fromVer = formatVersionPill(item?.installedVersion);
  const toVer = formatVersionPill(item?.version);
  if (fromVer && toVer && fromVer !== toVer) return `${fromVer} -> ${toVer}`;
  return toVer || fromVer || "new version";
}

function formatProgressDetail(progress) {
  if (!progress) return "";
  const parts = [];
  if (Number.isFinite(progress.percent)) parts.push(`${Math.max(0, Math.min(100, Math.round(progress.percent)))}%`);
  if (progress.detail) parts.push(progress.detail);
  return parts.join(" · ");
}

function buildFallbackThumbPlaceholder(item) {
  const wrap = document.createElement("div");
  wrap.className = `as-tile-placeholder is-${normalizeCategoryBucket(item)}`;
  const monogram = document.createElement("span");
  monogram.className = "as-tile-monogram";
  const words = String(item.name || item.id || "A").trim().split(/\s+/).filter(Boolean);
  monogram.textContent = words.length >= 2
    ? `${words[0][0]}${words[1][0]}`.toUpperCase()
    : String(item.name || item.id || "A").slice(0, 2).toUpperCase();
  const sub = document.createElement("span");
  sub.className = "as-tile-placeholder-cat";
  sub.textContent = categoryDisplayLabel(item);
  wrap.append(monogram, sub);
  return wrap;
}

export function createAddonStoreModal({
  getState,
  onInstall,
  onDownloadModels,
  onRemove,
  onForgetCustom,
  onSelectBoard,
  onCheckUpdates,
  onRestart,
  onOpenUpdateDialog,
  onSubmitCustomGithub,
  onInspectLocalGit,
  onBrowseLocalFolder,
  onSubmitLocalFolder,
  onArmRemove,
  onDisarmRemove,
  onOpen,
  onClose,
}) {
  let isOpen = false;
  let activeTab = "store"; // "store" | "installed" | "custom"
  let selectedDetailId = null;
  let searchQuery = "";
  let activeFilter = "all"; // "all" | "favorites" | "boardgame" | "wargame" | "ai" | "updates" | "custom"
  let activeSort = loadSavedSort();
  const favorites = loadAddonFavorites();
  let bannerNotice = "";
  let bannerError = "";

  // Persistent DOM refs so polling never steals focus from active inputs
  let backdropEl = null;
  let countChipEl = null;
  let tabBtns = {};
  let checkBtnEl = null;
  let bannersEl = null;
  let browsePaneEl = null;
  let detailPaneEl = null;
  let searchInputEl = null;
  let searchClearBtnEl = null;
  let sortSelectEl = null;
  let filterStripEl = null;
  let gridHostEl = null;

  // Custom tab persistent refs
  let customPaneEl = null;
  let customRemoteNoticeEl = null;
  let customGithubUrlEl = null;
  let customGithubRefEl = null;
  let customGithubSubmitEl = null;
  let customGithubProgressEl = null;
  let customGithubStatusEl = null;
  let customLocalPathEl = null;
  let customLocalBrowseEl = null;
  let customLocalBranchEl = null;
  let customLocalSubmitEl = null;
  let customLocalProgressEl = null;
  let customLocalStatusEl = null;
  let customListHostEl = null;

  let localGitDebounceTimer = null;
  let localGitProbeSeq = 0;
  let localBranches = [];
  let localValidPath = "";
  let inspectingLocal = false;
  let browsingLocal = false;
  let lastBrowseRenderSig = "";

  function setBanner(notice = "", error = "") {
    bannerNotice = String(notice || "").trim();
    bannerError = String(error || "").trim();
    renderBanners();
  }

  function toggleFavorite(addonId) {
    const key = String(addonId || "").toLowerCase();
    if (!key) return;
    if (favorites.has(key)) favorites.delete(key);
    else favorites.add(key);
    saveAddonFavorites(favorites);
    render();
  }

  function setGithubStatus(msg, isError = false) {
    if (!customGithubStatusEl) return;
    const text = String(msg || "").trim();
    customGithubStatusEl.textContent = text;
    customGithubStatusEl.hidden = !text;
    customGithubStatusEl.classList.toggle("is-error", Boolean(isError && text));
  }

  function setLocalStatus(msg, isError = false) {
    if (!customLocalStatusEl) return;
    const text = String(msg || "").trim();
    customLocalStatusEl.textContent = text;
    customLocalStatusEl.hidden = !text;
    customLocalStatusEl.classList.toggle("is-error", Boolean(isError && text));
  }

  function resetLocalBranches(placeholder = "Select a Git folder first…") {
    localBranches = [];
    localValidPath = "";
    if (!customLocalBranchEl) return;
    customLocalBranchEl.replaceChildren();
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = placeholder;
    customLocalBranchEl.append(opt);
    customLocalBranchEl.value = "";
  }

  async function inspectLocalPath(rawPath) {
    const folderPath = String(rawPath || "").trim();
    if (!folderPath) {
      resetLocalBranches();
      setLocalStatus("");
      syncCustomFormStates();
      return;
    }
    const seq = ++localGitProbeSeq;
    inspectingLocal = true;
    resetLocalBranches("Reading Git branches…");
    setLocalStatus("");
    syncCustomFormStates();
    try {
      const data = await onInspectLocalGit(folderPath);
      if (seq !== localGitProbeSeq) return;
      if (!data?.ok || !Array.isArray(data?.branches) || data.branches.length === 0) {
        throw new Error(data?.error || "Folder is not a valid Git repository.");
      }
      localBranches = data.branches;
      localValidPath = data.path || folderPath;
      if (customLocalBranchEl) {
        customLocalBranchEl.replaceChildren();
        for (const b of data.branches) {
          const opt = document.createElement("option");
          opt.value = b;
          opt.textContent = b === data.currentBranch ? `${b} (checked out)` : b;
          customLocalBranchEl.append(opt);
        }
        customLocalBranchEl.value = data.defaultBranch || data.branches[0];
      }
      setLocalStatus("");
    } catch (err) {
      if (seq !== localGitProbeSeq) return;
      resetLocalBranches("Not a Git repository");
      setLocalStatus(err?.message || String(err), true);
    } finally {
      if (seq === localGitProbeSeq) {
        inspectingLocal = false;
        syncCustomFormStates();
      }
    }
  }

  function buildProgressBox(progress) {
    const box = document.createElement("div");
    box.className = "as-progress-box";
    const head = document.createElement("div");
    head.className = "as-progress-head";
    const lbl = document.createElement("span");
    lbl.className = "as-progress-label";
    lbl.textContent = progress?.label || "Working…";
    const det = document.createElement("span");
    det.className = "as-progress-detail";
    det.textContent = formatProgressDetail(progress);
    head.append(lbl, det);
    const bar = document.createElement("progress");
    bar.max = 100;
    if (Number.isFinite(progress?.percent)) {
      bar.value = Math.max(0, Math.min(100, Math.round(progress.percent)));
    }
    box.append(head, bar);
    return box;
  }

  function openDetail(addonId) {
    selectedDetailId = addonId || null;
    render();
    if (detailPaneEl?.parentElement) {
      detailPaneEl.parentElement.scrollTop = 0;
    }
  }

  function closeDetail() {
    if (!selectedDetailId) return;
    selectedDetailId = null;
    render();
  }

  function buildCapabilityChips(item) {
    const aiFeatures = Array.isArray(item.aiFeatures) ? item.aiFeatures : [];
    const hasLocalModel = Boolean(item.hasLocalModel || aiFeatures.some(f => f.scope === "local-model") || (Array.isArray(item.models) && item.models.length > 0));
    const hasLocalGpu = Boolean(item.hasLocalGpuAi || aiFeatures.some(f => f.scope === "local-gpu"));
    const hasCloudOrAi = Boolean(item.hasAiFeatures || aiFeatures.length > 0);
    if (!hasLocalModel && !hasLocalGpu && !hasCloudOrAi) return null;

    const row = document.createElement("div");
    row.className = "as-cap-row";
    if (hasLocalModel) {
      const chip = document.createElement("span");
      chip.className = "as-cap-chip is-local-model";
      chip.dataset.addonCap = "local-model";
      chip.title = "Includes a local machine-learning model running on your PC";
      chip.append(createSvgIcon(ICONS.cpu, 12), document.createTextNode("Local model"));
      row.append(chip);
    } else if (hasLocalGpu) {
      const chip = document.createElement("span");
      chip.className = "as-cap-chip is-local-gpu";
      chip.dataset.addonCap = "local-gpu";
      chip.title = "Includes optional local GPU AI models";
      chip.append(createSvgIcon(ICONS.cpu, 12), document.createTextNode("Local GPU model"));
      row.append(chip);
    }
    if (hasCloudOrAi) {
      const chip = document.createElement("span");
      chip.className = "as-cap-chip is-ai";
      chip.dataset.addonCap = "ai";
      chip.title = "Includes AI-powered features";
      chip.append(createSvgIcon(ICONS.sparkles, 12), document.createTextNode("AI features"));
      row.append(chip);
    }
    return row;
  }

  function buildTileActionControls(item, st, { isCurrentBoard, isBusy, inDetail = false } = {}) {
    const footer = document.createElement("div");
    footer.className = inDetail ? "as-detail-actions" : "as-tile-footer";
    const primaryRow = document.createElement("div");
    primaryRow.className = "as-tile-actions";

    if (item.restartRequired && st.canRestart && st.localClient) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "rd-btn rd-btn-primary as-tile-primary-btn";
      btn.dataset.addonAction = "restart";
      btn.disabled = isBusy;
      btn.textContent = st.restarting ? "Restarting…" : "Restart now";
      btn.addEventListener("click", (ev) => { ev.stopPropagation(); void onRestart(); });
      primaryRow.append(btn);
    } else if (item.update && item.managed && !item.restartRequired) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "rd-btn rd-btn-primary as-tile-primary-btn";
      btn.dataset.addonAction = "update";
      btn.disabled = isBusy || !st.localClient;
      btn.textContent = item.updating
        ? "Updating…"
        : (item.requiresRestartOnUpdate && st.canRestart ? "Update and restart" : "Update");
      btn.addEventListener("click", (ev) => { ev.stopPropagation(); void onInstall(item, true); });
      primaryRow.append(btn);
    } else if (!item.installed && item.inCatalog && !item.developerFolder) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "rd-btn rd-btn-primary as-tile-primary-btn";
      btn.dataset.addonAction = "install";
      btn.disabled = isBusy || !st.localClient;
      btn.append(createSvgIcon(ICONS.download, 14), document.createTextNode(item.installing ? "Installing…" : "Install"));
      btn.addEventListener("click", (ev) => { ev.stopPropagation(); void onInstall(item, false); });
      primaryRow.append(btn);
    } else if (item.installed && item.boardId) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = isCurrentBoard ? "rd-btn rd-btn-ghost as-tile-primary-btn" : "rd-btn rd-btn-primary as-tile-primary-btn";
      btn.dataset.addonAction = "select-board";
      btn.dataset.boardId = item.boardId;
      btn.disabled = isBusy;
      if (!isCurrentBoard) btn.append(createSvgIcon(ICONS.play, 13));
      btn.append(document.createTextNode(isCurrentBoard ? "Active board" : "Open board"));
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        onSelectBoard(item.boardId);
        close();
      });
      primaryRow.append(btn);
    } else if (item.installed) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "rd-btn rd-btn-ghost as-tile-primary-btn";
      btn.disabled = true;
      btn.textContent = item.restartRequired ? "Restart to activate" : "Installed";
      primaryRow.append(btn);
    }

    if (primaryRow.childElementCount > 0) {
      footer.append(primaryRow);
    }

    const utilRow = document.createElement("div");
    utilRow.className = "as-tile-util-row";

    if (item.installed && item.boardId && ((item.update && item.managed && !item.restartRequired) || (item.restartRequired && st.canRestart && st.localClient))) {
      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "rd-btn rd-btn-ghost as-tile-util-btn";
      openBtn.disabled = isBusy;
      openBtn.textContent = isCurrentBoard ? "Active board" : "Open board";
      openBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        onSelectBoard(item.boardId);
        close();
      });
      utilRow.append(openBtn);
    }

    if (item.installed && item.models.length > 0 && item.models.some(m => !m.installed) && st.localClient) {
      const dlBtn = document.createElement("button");
      dlBtn.type = "button";
      dlBtn.className = "rd-btn rd-btn-ghost as-tile-util-btn";
      dlBtn.dataset.addonAction = "download-models";
      dlBtn.disabled = isBusy;
      dlBtn.append(createSvgIcon(ICONS.download, 13), document.createTextNode(item.downloadingModels ? "Downloading…" : "Models"));
      dlBtn.addEventListener("click", (ev) => { ev.stopPropagation(); void onDownloadModels(item); });
      utilRow.append(dlBtn);
    }

    const canRemoveLocal = Boolean(!item.builtin && (item.localOverride || item.developerFolder) && st.localClient);
    const canRemoveCatalog = Boolean(!item.builtin && !item.localOverride && item.installed && item.managed);
    if (canRemoveLocal || canRemoveCatalog) {
      const isArmed = st.armedRemoveId === item.id;
      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = isArmed
        ? "rd-btn rd-btn-ghost as-tile-util-btn is-danger is-armed"
        : "rd-btn rd-btn-ghost as-tile-util-btn is-danger";
      rmBtn.dataset.addonAction = "remove";
      rmBtn.disabled = isBusy || !st.localClient;
      rmBtn.append(createSvgIcon(ICONS.trash, 13), document.createTextNode(item.removing ? "Removing…" : (isArmed ? "Confirm remove" : "Remove")));
      rmBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (st.armedRemoveId !== item.id) {
          onArmRemove(item.id);
          return;
        }
        onDisarmRemove();
        if (canRemoveLocal) void onForgetCustom(item);
        else void onRemove(item);
      });
      utilRow.append(rmBtn);
    }

    if (utilRow.childElementCount > 0) {
      footer.append(utilRow);
    }
    return footer;
  }

  function buildTile(item, st) {
    const isFav = favorites.has(String(item.id || "").toLowerCase());
    const allBoardIds = Array.isArray(item.boardIds) && item.boardIds.length
      ? item.boardIds
      : (item.boardId ? [item.boardId] : []);
    const isCurrentBoard = Boolean(item.installed && st.activeBoardId && allBoardIds.includes(st.activeBoardId));
    const isBusy = Boolean(item.installing || item.updating || item.downloadingModels || item.refreshing || item.removing || st.restarting);

    const tile = document.createElement("article");
    tile.className = isCurrentBoard ? "as-tile is-active is-clickable" : "as-tile is-clickable";
    tile.dataset.addonId = item.id;
    tile.addEventListener("click", (ev) => {
      if (ev.target.closest("button, a")) return;
      openDetail(item.id);
    });

    // 1. 16:10 Thumbnail area (clicking opens full add-on details)
    const thumbWrap = document.createElement("div");
    thumbWrap.className = "as-tile-thumb-wrap";

    const thumbEl = document.createElement("button");
    thumbEl.type = "button";
    thumbEl.className = "as-tile-thumb";
    thumbEl.dataset.addonOpenDetail = item.id;
    thumbEl.title = `View details for ${item.name}`;
    thumbEl.setAttribute("aria-label", `View details for ${item.name}`);
    thumbEl.addEventListener("click", (ev) => {
      ev.stopPropagation();
      openDetail(item.id);
    });

    if (item.previewImage) {
      const img = document.createElement("img");
      img.src = item.previewImage;
      img.alt = `${item.name} preview`;
      img.loading = "lazy";
      img.decoding = "async";
      img.addEventListener("error", () => {
        img.replaceWith(buildFallbackThumbPlaceholder(item));
      }, { once: true });
      thumbEl.append(img);
    } else {
      thumbEl.append(buildFallbackThumbPlaceholder(item));
    }

    // Top-left status badges
    const badges = document.createElement("div");
    badges.className = "as-tile-badges";
    if (isCurrentBoard) {
      const b = document.createElement("span");
      b.className = "as-badge is-live";
      b.textContent = "Active";
      badges.append(b);
    } else if (item.restartRequired) {
      const b = document.createElement("span");
      b.className = "as-badge is-warn";
      b.textContent = "Restart required";
      badges.append(b);
    } else if (item.update && item.managed) {
      const b = document.createElement("span");
      b.className = "as-badge is-warn";
      b.textContent = `Update ${formatUpdateDelta(item)}`;
      badges.append(b);
    } else if (item.installed) {
      const b = document.createElement("span");
      b.className = "as-badge is-installed";
      b.textContent = "Installed";
      badges.append(b);
    }
    if (item.localOverride) {
      const b = document.createElement("span");
      b.className = "as-badge is-custom";
      b.textContent = "Custom";
      badges.append(b);
    }
    if (item.ref && item.ref !== "main") {
      const b = document.createElement("span");
      b.className = "as-badge";
      b.textContent = item.ref;
      b.title = `Branch: ${item.ref}`;
      badges.append(b);
    }

    // Top-right Favorite Star button
    const favBtn = document.createElement("button");
    favBtn.type = "button";
    favBtn.className = isFav ? "as-tile-fav is-fav" : "as-tile-fav";
    favBtn.dataset.addonFav = item.id;
    favBtn.setAttribute("aria-pressed", String(isFav));
    favBtn.setAttribute("aria-label", isFav ? `Remove ${item.name} from favorites` : `Favorite ${item.name}`);
    favBtn.title = isFav ? "Remove from favorites" : "Add to favorites";
    favBtn.append(createSvgIcon(isFav ? ICONS.starFilled : ICONS.starOutline, 15));
    favBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      toggleFavorite(item.id);
    });

    thumbWrap.append(thumbEl, badges, favBtn);
    tile.append(thumbWrap);

    // 2. Tile body
    const body = document.createElement("div");
    body.className = "as-tile-body";

    const titleRow = document.createElement("div");
    titleRow.className = "as-tile-title-row";
    const titleEl = document.createElement("div");
    titleEl.className = "as-tile-title";
    titleEl.textContent = item.name;
    titleEl.title = item.name;
    titleRow.append(titleEl);

    const verStr = formatVersionPill(item.installed ? (item.installedVersion || item.version) : item.version);
    if (verStr) {
      const ver = document.createElement("span");
      ver.className = "as-version-chip";
      ver.textContent = verStr;
      titleRow.append(ver);
    }
    body.append(titleRow);

    const meta = document.createElement("div");
    meta.className = "as-tile-meta";
    const catPill = document.createElement("span");
    catPill.className = "as-meta-cat";
    catPill.textContent = categoryDisplayLabel(item);
    meta.append(catPill);

    if (item.author) {
      const auth = document.createElement("span");
      auth.className = "as-meta-author";
      auth.textContent = `by ${item.author}`;
      meta.append(auth);
    } else if (item.localPath) {
      const lp = document.createElement("span");
      lp.className = "as-meta-author";
      lp.textContent = item.localPath;
      lp.title = item.localPath;
      meta.append(lp);
    }

    if (item.homepage) {
      const link = document.createElement("a");
      link.className = "as-meta-link";
      link.href = item.homepage;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.title = `Open ${item.repository || item.name} on GitHub`;
      link.setAttribute("aria-label", `Open ${item.name} repository on GitHub`);
      link.addEventListener("click", (ev) => ev.stopPropagation());
      link.append(createSvgIcon(ICONS.external, 13));
      meta.append(link);
    }
    body.append(meta);

    // Local Model & AI Feature badges (when declared by the add-on)
    const capRow = buildCapabilityChips(item);
    if (capRow) {
      body.append(capRow);
    }

    if (item.description) {
      const desc = document.createElement("p");
      desc.className = "as-tile-desc";
      desc.textContent = item.description;
      desc.title = item.description;
      body.append(desc);
    }

    const activeProgress = item.progress
      || (item.installing || item.updating || item.downloadingModels
        ? {
          label: item.downloadingModels
            ? `Downloading models for ${item.name}…`
            : (item.updating ? `Updating ${item.name}…` : `Installing ${item.name}…`),
          detail: "",
          percent: null,
        }
        : null);
    if (activeProgress) {
      body.append(buildProgressBox(activeProgress));
    }

    if (item.models.length > 0 && item.installed) {
      const readyCount = item.models.filter(m => m.installed).length;
      const mNote = document.createElement("div");
      mNote.className = item.missingRequiredModels > 0 ? "as-models-note is-missing" : "as-models-note";
      mNote.textContent = item.missingRequiredModels > 0
        ? `Models: ${readyCount}/${item.models.length} (${item.missingRequiredModels} required missing)`
        : `Models ready (${readyCount}/${item.models.length})`;
      body.append(mNote);
    }

    const cardErr = st.errorsById?.get(item.id);
    if (cardErr) {
      const errEl = document.createElement("div");
      errEl.className = "as-tile-error";
      errEl.setAttribute("role", "alert");
      errEl.textContent = cardErr;
      body.append(errEl);
    }

    body.append(buildTileActionControls(item, st, { isCurrentBoard, isBusy, inDetail: false }));
    tile.append(body);
    return tile;
  }

  function renderDetailView(item, st) {
    if (!detailPaneEl) return;
    detailPaneEl.replaceChildren();
    const isFav = favorites.has(String(item.id || "").toLowerCase());
    const allBoardIds = Array.isArray(item.boardIds) && item.boardIds.length
      ? item.boardIds
      : (item.boardId ? [item.boardId] : []);
    const isCurrentBoard = Boolean(item.installed && st.activeBoardId && allBoardIds.includes(st.activeBoardId));
    const isBusy = Boolean(item.installing || item.updating || item.downloadingModels || item.refreshing || item.removing || st.restarting);

    // Top bar: Back + Favorite + GitHub
    const topBar = document.createElement("div");
    topBar.className = "as-detail-topbar";

    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.id = "as-detail-back-btn";
    backBtn.className = "rd-btn rd-btn-ghost";
    backBtn.append(createSvgIcon(ICONS.arrowLeft, 15), document.createTextNode(activeTab === "installed" ? "Back to Installed" : "Back to Library"));
    backBtn.addEventListener("click", () => closeDetail());

    const topRight = document.createElement("div");
    topRight.className = "as-detail-topbar-right";

    const favBtn = document.createElement("button");
    favBtn.type = "button";
    favBtn.className = isFav ? "rd-btn rd-btn-ghost as-detail-fav-btn is-fav" : "rd-btn rd-btn-ghost as-detail-fav-btn";
    favBtn.dataset.addonDetailFav = item.id;
    favBtn.setAttribute("aria-pressed", String(isFav));
    favBtn.append(
      createSvgIcon(isFav ? ICONS.starFilled : ICONS.starOutline, 14),
      document.createTextNode(isFav ? "Favorited" : "Favorite"),
    );
    favBtn.addEventListener("click", () => toggleFavorite(item.id));
    topRight.append(favBtn);

    if (item.homepage) {
      const ghLink = document.createElement("a");
      ghLink.className = "rd-btn rd-btn-ghost";
      ghLink.href = item.homepage;
      ghLink.target = "_blank";
      ghLink.rel = "noopener noreferrer";
      ghLink.append(createSvgIcon(ICONS.github, 14), document.createTextNode("GitHub"), createSvgIcon(ICONS.external, 12));
      topRight.append(ghLink);
    }

    topBar.append(backBtn, topRight);
    detailPaneEl.append(topBar);

    // Hero card: 16:10 artwork left + summary & actions right
    const hero = document.createElement("section");
    hero.className = "as-detail-hero";
    hero.dataset.addonDetailId = item.id;

    const media = document.createElement("div");
    media.className = "as-detail-media";
    if (item.previewImage) {
      const img = document.createElement("img");
      img.src = item.previewImage;
      img.alt = `${item.name} preview`;
      img.addEventListener("error", () => {
        img.replaceWith(buildFallbackThumbPlaceholder(item));
      }, { once: true });
      media.append(img);
    } else {
      media.append(buildFallbackThumbPlaceholder(item));
    }

    const badges = document.createElement("div");
    badges.className = "as-tile-badges";
    if (isCurrentBoard) {
      const b = document.createElement("span");
      b.className = "as-badge is-live";
      b.textContent = "Active";
      badges.append(b);
    } else if (item.restartRequired) {
      const b = document.createElement("span");
      b.className = "as-badge is-warn";
      b.textContent = "Restart required";
      badges.append(b);
    } else if (item.update && item.managed) {
      const b = document.createElement("span");
      b.className = "as-badge is-warn";
      b.textContent = `Update ${formatUpdateDelta(item)}`;
      badges.append(b);
    } else if (item.installed) {
      const b = document.createElement("span");
      b.className = "as-badge is-installed";
      b.textContent = "Installed";
      badges.append(b);
    }
    if (item.localOverride) {
      const b = document.createElement("span");
      b.className = "as-badge is-custom";
      b.textContent = "Custom";
      badges.append(b);
    }
    if (item.ref && item.ref !== "main") {
      const b = document.createElement("span");
      b.className = "as-badge";
      b.textContent = item.ref;
      badges.append(b);
    }
    media.append(badges);

    const summary = document.createElement("div");
    summary.className = "as-detail-summary";

    const headRow = document.createElement("div");
    headRow.className = "as-detail-title-row";
    const h3 = document.createElement("h3");
    h3.className = "as-detail-title";
    h3.textContent = item.name;
    headRow.append(h3);
    const verStr = formatVersionPill(item.installed ? (item.installedVersion || item.version) : item.version);
    if (verStr) {
      const ver = document.createElement("span");
      ver.className = "as-version-chip";
      ver.textContent = verStr;
      headRow.append(ver);
    }
    summary.append(headRow);

    const metaRow = document.createElement("div");
    metaRow.className = "as-tile-meta";
    const catPill = document.createElement("span");
    catPill.className = "as-meta-cat";
    catPill.textContent = categoryDisplayLabel(item);
    metaRow.append(catPill);
    if (item.author) {
      const auth = document.createElement("span");
      auth.className = "as-meta-author";
      auth.textContent = `by ${item.author}`;
      metaRow.append(auth);
    }
    if (item.repository) {
      const repoSpan = document.createElement("span");
      repoSpan.className = "as-detail-repo";
      repoSpan.textContent = item.author ? `· ${item.repository}` : item.repository;
      metaRow.append(repoSpan);
    } else if (item.localPath) {
      const lp = document.createElement("span");
      lp.className = "as-detail-repo";
      lp.textContent = item.author ? `· ${item.localPath}` : item.localPath;
      metaRow.append(lp);
    }
    summary.append(metaRow);

    const capRow = buildCapabilityChips(item);
    if (capRow) summary.append(capRow);

    const fullDesc = document.createElement("p");
    fullDesc.className = "as-detail-desc";
    fullDesc.textContent = item.longDescription || item.description || "No description provided.";
    summary.append(fullDesc);

    const activeProgress = item.progress
      || (item.installing || item.updating || item.downloadingModels
        ? {
          label: item.downloadingModels
            ? `Downloading models for ${item.name}…`
            : (item.updating ? `Updating ${item.name}…` : `Installing ${item.name}…`),
          detail: "",
          percent: null,
        }
        : null);
    if (activeProgress) {
      summary.append(buildProgressBox(activeProgress));
    }

    const cardErr = st.errorsById?.get(item.id);
    if (cardErr) {
      const errEl = document.createElement("div");
      errEl.className = "as-tile-error";
      errEl.setAttribute("role", "alert");
      errEl.textContent = cardErr;
      summary.append(errEl);
    }

    summary.append(buildTileActionControls(item, st, { isCurrentBoard, isBusy, inDetail: true }));

    hero.append(media, summary);
    detailPaneEl.append(hero);

    // Structured info sections grid
    const sectionsGrid = document.createElement("div");
    sectionsGrid.className = "as-detail-sections";

    // Section A: AI & Local Models
    const aiFeatures = Array.isArray(item.aiFeatures) ? item.aiFeatures : [];
    const declaredModels = Array.isArray(item.models) ? item.models : [];
    if (aiFeatures.length > 0 || declaredModels.length > 0) {
      const sec = document.createElement("section");
      sec.className = "as-detail-section";
      sec.dataset.detailSection = "ai";
      const sh = document.createElement("h4");
      sh.append(createSvgIcon(ICONS.sparkles, 15), document.createTextNode("AI & Local Models"));
      sec.append(sh);

      const list = document.createElement("div");
      list.className = "as-detail-ai-list";
      for (const feat of aiFeatures) {
        const card = document.createElement("div");
        card.className = "as-detail-ai-item";
        const fHead = document.createElement("div");
        fHead.className = "as-detail-ai-head";
        const fTitle = document.createElement("strong");
        fTitle.textContent = feat.title;
        fHead.append(fTitle);

        const scopeChip = document.createElement("span");
        scopeChip.className = `as-cap-chip is-${feat.scope === "local-model" ? "local-model" : (feat.scope === "local-gpu" ? "local-gpu" : "ai")}`;
        scopeChip.append(
          createSvgIcon(feat.scope === "cloud" ? ICONS.sparkles : ICONS.cpu, 11),
          document.createTextNode(feat.scopeLabel || (feat.scope === "local-model" ? "Local model" : (feat.scope === "local-gpu" ? "Local GPU model" : "Cloud / CLI AI"))),
        );
        fHead.append(scopeChip);

        if (feat.optional) {
          const optChip = document.createElement("span");
          optChip.className = "as-detail-opt-chip";
          optChip.textContent = "Optional";
          fHead.append(optChip);
        }
        card.append(fHead);

        if (feat.description) {
          const fp = document.createElement("p");
          fp.textContent = feat.description;
          card.append(fp);
        }
        list.append(card);
      }

      if (declaredModels.length > 0) {
        const modelsBox = document.createElement("div");
        modelsBox.className = "as-detail-models-box";
        for (const m of declaredModels) {
          const mRow = document.createElement("div");
          mRow.className = "as-detail-model-row";
          const mName = document.createElement("span");
          mName.textContent = m.name || m.fileName || m.id;
          const mStatus = document.createElement("span");
          mStatus.className = m.installed ? "as-detail-model-status is-ready" : "as-detail-model-status";
          mStatus.textContent = m.installed ? "Downloaded" : (m.required ? "Download required" : "Optional download");
          mRow.append(mName, mStatus);
          modelsBox.append(mRow);
        }
        list.append(modelsBox);
      }

      sec.append(list);
      sectionsGrid.append(sec);
    }

    // Section B: Highlights / Features
    const highlights = Array.isArray(item.highlights) ? item.highlights : [];
    if (highlights.length > 0) {
      const sec = document.createElement("section");
      sec.className = "as-detail-section";
      sec.dataset.detailSection = "highlights";
      const sh = document.createElement("h4");
      sh.append(createSvgIcon(ICONS.info, 15), document.createTextNode("Features & Highlights"));
      sec.append(sh);

      const ul = document.createElement("ul");
      ul.className = "as-detail-highlights";
      for (const h of highlights) {
        const li = document.createElement("li");
        li.append(createSvgIcon(ICONS.check, 14), document.createTextNode(h));
        ul.append(li);
      }
      sec.append(ul);
      sectionsGrid.append(sec);
    }

    // Section C: Included Boards
    const includedBoards = Array.isArray(item.includedBoards) ? item.includedBoards : [];
    if (includedBoards.length > 0) {
      const sec = document.createElement("section");
      sec.className = "as-detail-section";
      sec.dataset.detailSection = "boards";
      const sh = document.createElement("h4");
      sh.append(createSvgIcon(ICONS.installed, 15), document.createTextNode(`Included Boards (${includedBoards.length})`));
      sec.append(sh);

      const list = document.createElement("div");
      list.className = "as-detail-boards-list";
      for (const b of includedBoards) {
        const row = document.createElement("div");
        row.className = "as-detail-board-row";
        const info = document.createElement("div");
        info.className = "as-detail-board-info";
        const bn = document.createElement("strong");
        bn.textContent = b.name || b.id;
        info.append(bn);
        if (b.subtitle) {
          const bs = document.createElement("span");
          bs.textContent = b.subtitle;
          info.append(bs);
        }
        row.append(info);
        if (item.installed && b.id) {
          const isThisActive = st.activeBoardId === b.id;
          const openB = document.createElement("button");
          openB.type = "button";
          openB.className = isThisActive ? "rd-btn rd-btn-ghost as-mini-btn" : "rd-btn rd-btn-primary as-mini-btn";
          openB.disabled = isBusy;
          openB.textContent = isThisActive ? "Active" : "Open";
          openB.addEventListener("click", () => {
            onSelectBoard(b.id);
            close();
          });
          row.append(openB);
        }
        list.append(row);
      }
      sec.append(list);
      sectionsGrid.append(sec);
    }

    if (sectionsGrid.childElementCount > 0) {
      detailPaneEl.append(sectionsGrid);
    }

    // Tags footer
    const tags = Array.isArray(item.tags) ? item.tags : [];
    if (tags.length > 0) {
      const tagsRow = document.createElement("div");
      tagsRow.className = "as-detail-tags";
      for (const t of tags) {
        const tBtn = document.createElement("button");
        tBtn.type = "button";
        tBtn.className = "as-detail-tag";
        tBtn.textContent = `#${t}`;
        tBtn.addEventListener("click", () => {
          searchQuery = t;
          if (searchInputEl) searchInputEl.value = t;
          activeFilter = "all";
          selectedDetailId = null;
          if (activeTab === "custom") activeTab = "store";
          render();
        });
        tagsRow.append(tBtn);
      }
      detailPaneEl.append(tagsRow);
    }
  }

  function renderBanners() {
    if (!bannersEl) return;
    bannersEl.replaceChildren();
    const st = getState();
    const updatable = (st.cards || []).filter(e => e.installed && e.managed && e.update && !e.restartRequired);
    if (updatable.length > 0 && st.localClient) {
      const b = document.createElement("div");
      b.className = "as-banner is-update";
      const txt = document.createElement("span");
      txt.className = "as-banner-text";
      txt.textContent = `${updatable.length} add-on ${updatable.length === 1 ? "update is" : "updates are"} available.`;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "rd-btn rd-btn-primary as-mini-btn";
      btn.textContent = updatable.length === 1 ? "Update now" : "Update all";
      btn.addEventListener("click", () => onOpenUpdateDialog?.(updatable));
      b.append(txt, btn);
      bannersEl.append(b);
    }
    if (bannerNotice) {
      const b = document.createElement("div");
      b.className = "as-banner is-notice";
      const txt = document.createElement("span");
      txt.className = "as-banner-text";
      txt.textContent = bannerNotice;
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "as-banner-close";
      closeBtn.setAttribute("aria-label", "Dismiss notice");
      closeBtn.textContent = "×";
      closeBtn.addEventListener("click", () => { bannerNotice = ""; renderBanners(); });
      b.append(txt, closeBtn);
      bannersEl.append(b);
    }
    if (bannerError) {
      const b = document.createElement("div");
      b.className = "as-banner is-error";
      const txt = document.createElement("span");
      txt.className = "as-banner-text";
      txt.textContent = bannerError;
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "as-banner-close";
      closeBtn.setAttribute("aria-label", "Dismiss error");
      closeBtn.textContent = "×";
      closeBtn.addEventListener("click", () => { bannerError = ""; renderBanners(); });
      b.append(txt, closeBtn);
      bannersEl.append(b);
    }
    if (!st.localClient) {
      const b = document.createElement("div");
      b.className = "as-banner is-notice";
      const txt = document.createElement("span");
      txt.className = "as-banner-text";
      txt.textContent = "Open TableTop Beamer on the host PC to install, update, add custom, or remove add-ons.";
      b.append(txt);
      bannersEl.append(b);
    }
  }

  function syncCustomFormStates() {
    const st = getState();
    const disabledAll = !st.localClient || st.restarting;
    if (customRemoteNoticeEl) customRemoteNoticeEl.hidden = st.localClient;

    if (customGithubUrlEl) customGithubUrlEl.disabled = disabledAll || st.addingCustom;
    if (customGithubRefEl) customGithubRefEl.disabled = disabledAll || st.addingCustom;
    if (customGithubSubmitEl) {
      customGithubSubmitEl.disabled = disabledAll || st.addingCustom || st.addingLocal;
      customGithubSubmitEl.textContent = st.addingCustom ? "Adding & installing…" : "Add & install";
    }
    if (customGithubProgressEl) {
      customGithubProgressEl.replaceChildren();
      if (st.addingCustom) {
        customGithubProgressEl.hidden = false;
        customGithubProgressEl.append(buildProgressBox(st.activeProgress || { label: "Resolving and installing from GitHub…", percent: null }));
      } else {
        customGithubProgressEl.hidden = true;
      }
    }

    if (customLocalPathEl) customLocalPathEl.disabled = disabledAll || st.addingLocal || browsingLocal;
    if (customLocalBrowseEl) {
      customLocalBrowseEl.disabled = disabledAll || st.addingLocal || browsingLocal;
      customLocalBrowseEl.textContent = browsingLocal ? "Opening…" : "Browse…";
    }
    if (customLocalBranchEl) {
      customLocalBranchEl.disabled = disabledAll || st.addingLocal || browsingLocal || inspectingLocal || localBranches.length === 0;
    }
    if (customLocalSubmitEl) {
      const hasBranch = localBranches.length > 0 && Boolean(customLocalBranchEl?.value);
      customLocalSubmitEl.disabled = disabledAll || st.addingLocal || st.addingCustom || browsingLocal || inspectingLocal || !hasBranch;
      customLocalSubmitEl.textContent = st.addingLocal ? "Adding & installing…" : "Add & install";
    }
    if (customLocalProgressEl) {
      customLocalProgressEl.replaceChildren();
      if (st.addingLocal) {
        customLocalProgressEl.hidden = false;
        customLocalProgressEl.append(buildProgressBox(st.activeProgress || { label: "Installing from local Git folder…", percent: null }));
      } else {
        customLocalProgressEl.hidden = true;
      }
    }
  }

  function renderFilterStrip(cards) {
    if (!filterStripEl) return;
    filterStripEl.replaceChildren();
    const baseCards = activeTab === "installed" ? cards.filter(c => c.installed) : cards;
    const favCount = baseCards.filter(c => favorites.has(String(c.id || "").toLowerCase())).length;
    const aiCount = baseCards.filter(c => Boolean(c.hasLocalModel || c.hasLocalGpuAi || c.hasAiFeatures || (Array.isArray(c.aiFeatures) && c.aiFeatures.length > 0))).length;
    const updateCount = baseCards.filter(c => c.installed && c.managed && c.update && !c.restartRequired).length;
    const customCount = baseCards.filter(c => c.localOverride || c.developerFolder).length;

    const chips = [
      { id: "all", label: `All (${baseCards.length})` },
      { id: "favorites", label: `Favorites${favCount ? ` (${favCount})` : ""}`, icon: ICONS.starFilled },
      ...ADDON_STORE_CATEGORIES.map(cat => ({
        id: cat.id,
        label: `${cat.label} (${baseCards.filter(c => normalizeCategoryBucket(c) === cat.id).length})`,
      })),
    ];
    if (aiCount > 0) {
      chips.push({ id: "ai", label: `AI & Models (${aiCount})`, icon: ICONS.sparkles });
    }
    if (updateCount > 0) {
      chips.push({ id: "updates", label: `Updates (${updateCount})` });
    }
    if (customCount > 0) {
      chips.push({ id: "custom", label: `Custom (${customCount})` });
    }

    // Reset filter to "all" if the selected chip disappeared (e.g. updates cleared)
    if (!chips.some(c => c.id === activeFilter)) {
      activeFilter = "all";
    }

    for (const chip of chips) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = activeFilter === chip.id ? "as-filter-chip is-active" : "as-filter-chip";
      btn.dataset.addonFilter = chip.id;
      btn.setAttribute("aria-pressed", String(activeFilter === chip.id));
      if (chip.icon) btn.append(createSvgIcon(chip.icon, 12));
      btn.append(document.createTextNode(chip.label));
      btn.addEventListener("click", () => {
        activeFilter = chip.id;
        render();
      });
      filterStripEl.append(btn);
    }
  }

  function renderBrowseGrid(st) {
    if (!gridHostEl) return;
    const cards = st.cards || [];
    const visible = filterAndSortAddons(cards, {
      tab: activeTab,
      search: searchQuery,
      filter: activeFilter,
      sort: activeSort,
      favorites,
    });

    if (searchClearBtnEl) {
      searchClearBtnEl.hidden = !searchQuery;
    }

    const renderSig = JSON.stringify({
      tab: activeTab,
      search: searchQuery,
      filter: activeFilter,
      sort: activeSort,
      favs: [...favorites].sort(),
      localClient: st.localClient,
      canRestart: st.canRestart,
      restarting: st.restarting,
      armed: st.armedRemoveId,
      activeBoardId: st.activeBoardId,
      totalCards: cards.length,
      installedCount: cards.filter(c => c.installed).length,
      items: visible.map(i => [
        i.id, i.name, i.version, i.installedVersion, i.previewImage,
        i.installed, i.update, i.restartRequired, i.installing, i.updating,
        i.downloadingModels, i.removing, i.missingRequiredModels, i.ref,
        i.progress?.label || "", i.progress?.percent ?? "", i.progress?.detail || "",
        st.errorsById?.get(i.id) || "",
      ]),
    });
    if (renderSig === lastBrowseRenderSig && gridHostEl.childElementCount > 0) {
      return;
    }
    lastBrowseRenderSig = renderSig;

    renderFilterStrip(cards);
    gridHostEl.replaceChildren();

    if (visible.length === 0) {
      const empty = document.createElement("div");
      empty.className = "as-empty-state";
      const h = document.createElement("h3");
      const p = document.createElement("p");
      const actions = document.createElement("div");
      actions.className = "as-empty-actions";

      if (activeTab === "installed" && !cards.some(c => c.installed)) {
        h.textContent = "No add-ons installed yet";
        p.textContent = "Browse the Library tab to install boards and game modes with one click, or add your own GitHub repository.";
        const goStore = document.createElement("button");
        goStore.type = "button";
        goStore.className = "rd-btn rd-btn-primary";
        goStore.textContent = "Browse Library";
        goStore.addEventListener("click", () => { activeTab = "store"; activeFilter = "all"; render(); });
        actions.append(goStore);
      } else if (activeFilter === "favorites") {
        h.textContent = "No favorite add-ons yet";
        p.textContent = "Click the star icon on any add-on tile to pin it to your favorites.";
        const resetBtn = document.createElement("button");
        resetBtn.type = "button";
        resetBtn.className = "rd-btn rd-btn-ghost";
        resetBtn.textContent = "Show all add-ons";
        resetBtn.addEventListener("click", () => { activeFilter = "all"; render(); });
        actions.append(resetBtn);
      } else {
        h.textContent = "No matching add-ons";
        p.textContent = searchQuery
          ? `No add-ons match "${searchQuery}". Try another keyword or add a custom add-on from GitHub.`
          : "No add-ons match the selected filter.";
        const resetBtn = document.createElement("button");
        resetBtn.type = "button";
        resetBtn.className = "rd-btn rd-btn-ghost";
        resetBtn.textContent = "Reset filters";
        resetBtn.addEventListener("click", () => {
          searchQuery = "";
          if (searchInputEl) searchInputEl.value = "";
          activeFilter = "all";
          render();
        });
        actions.append(resetBtn);
        if (st.localClient) {
          const addBtn = document.createElement("button");
          addBtn.type = "button";
          addBtn.className = "rd-btn rd-btn-primary";
          addBtn.textContent = "+ Add custom add-on";
          addBtn.addEventListener("click", () => { activeTab = "custom"; render(); });
          actions.append(addBtn);
        }
      }
      empty.append(h, p, actions);
      gridHostEl.append(empty);
      return;
    }

    const grid = document.createElement("div");
    grid.className = "as-tile-grid";
    for (const item of visible) {
      grid.append(buildTile(item, st));
    }
    gridHostEl.append(grid);
  }

  function renderCustomList(st) {
    if (!customListHostEl) return;
    customListHostEl.replaceChildren();
    const customItems = (st.cards || []).filter(c => c.localOverride || c.developerFolder);
    if (customItems.length === 0) return;

    const head = document.createElement("div");
    head.className = "as-custom-list-head";
    const h = document.createElement("h3");
    h.textContent = `Your Custom Add-ons (${customItems.length})`;
    head.append(h);
    customListHostEl.append(head);

    const grid = document.createElement("div");
    grid.className = "as-tile-grid";
    for (const item of customItems) {
      grid.append(buildTile(item, st));
    }
    customListHostEl.append(grid);
  }

  function ensureModal() {
    if (backdropEl && backdropEl.isConnected) return backdropEl;
    document.getElementById("addon-store-modal")?.remove();

    const backdrop = document.createElement("div");
    backdrop.id = "addon-store-modal";
    backdrop.className = "as-modal-backdrop";
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    backdrop.setAttribute("aria-label", "Add-on Library");
    backdrop.hidden = true;
    backdrop.addEventListener("click", (ev) => {
      if (ev.target === backdrop) close();
    });

    const modal = document.createElement("div");
    modal.className = "as-modal";

    // Header
    const header = document.createElement("header");
    header.className = "as-modal-header";

    const titleGroup = document.createElement("div");
    titleGroup.className = "as-modal-title-group";
    const h2 = document.createElement("h2");
    h2.textContent = "Add-ons";
    countChipEl = document.createElement("span");
    countChipEl.className = "as-count-chip";
    titleGroup.append(h2, countChipEl);

    const tabsWrap = document.createElement("div");
    tabsWrap.className = "as-modal-tabs";
    tabsWrap.setAttribute("role", "tablist");

    const tabSpecs = [
      { id: "store", label: "Library", icon: ICONS.store },
      { id: "installed", label: "Installed", icon: ICONS.installed },
      { id: "custom", label: "Add Custom", icon: ICONS.plus },
    ];
    tabBtns = {};
    for (const spec of tabSpecs) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "as-tab-btn";
      btn.dataset.addonStoreTab = spec.id;
      btn.setAttribute("role", "tab");
      btn.append(createSvgIcon(spec.icon, 15));
      const lbl = document.createElement("span");
      lbl.className = "as-tab-label";
      lbl.textContent = spec.label;
      btn.append(lbl);
      btn.addEventListener("click", () => {
        activeTab = spec.id;
        selectedDetailId = null;
        render();
      });
      tabBtns[spec.id] = btn;
      tabsWrap.append(btn);
    }

    const headerActions = document.createElement("div");
    headerActions.className = "as-modal-header-actions";
    checkBtnEl = document.createElement("button");
    checkBtnEl.type = "button";
    checkBtnEl.className = "rd-btn rd-btn-ghost";
    checkBtnEl.id = "as-check-updates-btn";
    checkBtnEl.append(createSvgIcon(ICONS.refresh, 14), document.createTextNode("Check updates"));
    checkBtnEl.addEventListener("click", () => void onCheckUpdates());

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "rd-btn rd-btn-ghost as-close-btn";
    closeBtn.id = "as-close-btn";
    closeBtn.setAttribute("aria-label", "Close Add-on Library");
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", () => close());

    headerActions.append(checkBtnEl, closeBtn);
    header.append(titleGroup, tabsWrap, headerActions);

    // Banners strip
    bannersEl = document.createElement("div");
    bannersEl.className = "as-banners";

    // Body
    const body = document.createElement("div");
    body.className = "as-modal-body";

    // Browse pane (Store + Installed)
    browsePaneEl = document.createElement("div");
    browsePaneEl.className = "as-browse-pane";

    const toolbar = document.createElement("div");
    toolbar.className = "as-toolbar";

    const searchWrap = document.createElement("div");
    searchWrap.className = "as-search-wrap";
    searchWrap.append(createSvgIcon(ICONS.search, 15));
    searchInputEl = document.createElement("input");
    searchInputEl.id = "as-search-input";
    searchInputEl.type = "search";
    searchInputEl.className = "as-search-input";
    searchInputEl.placeholder = "Search add-ons by name, author, or tag…";
    searchInputEl.setAttribute("aria-label", "Search add-ons");
    searchInputEl.addEventListener("input", () => {
      searchQuery = searchInputEl.value || "";
      renderBrowseGrid(getState());
    });
    searchClearBtnEl = document.createElement("button");
    searchClearBtnEl.type = "button";
    searchClearBtnEl.className = "as-search-clear-btn";
    searchClearBtnEl.setAttribute("aria-label", "Clear search");
    searchClearBtnEl.textContent = "×";
    searchClearBtnEl.hidden = true;
    searchClearBtnEl.addEventListener("click", () => {
      searchQuery = "";
      searchInputEl.value = "";
      renderBrowseGrid(getState());
      searchInputEl.focus();
    });
    searchWrap.append(searchInputEl, searchClearBtnEl);

    const sortWrap = document.createElement("label");
    sortWrap.className = "as-sort-wrap";
    const sortLbl = document.createElement("span");
    sortLbl.textContent = "Sort:";
    sortSelectEl = document.createElement("select");
    sortSelectEl.id = "as-sort-select";
    sortSelectEl.className = "as-select";
    for (const opt of ADDON_STORE_SORT_OPTIONS) {
      const o = document.createElement("option");
      o.value = opt.id;
      o.textContent = opt.label;
      sortSelectEl.append(o);
    }
    sortSelectEl.value = activeSort;
    sortSelectEl.addEventListener("change", () => {
      activeSort = sortSelectEl.value;
      saveSort(activeSort);
      renderBrowseGrid(getState());
    });
    sortWrap.append(sortLbl, sortSelectEl);
    toolbar.append(searchWrap, sortWrap);

    filterStripEl = document.createElement("div");
    filterStripEl.className = "as-filter-strip";

    gridHostEl = document.createElement("div");
    gridHostEl.className = "as-grid-host";

    browsePaneEl.append(toolbar, filterStripEl, gridHostEl);

    // Custom tab pane
    customPaneEl = document.createElement("div");
    customPaneEl.className = "as-custom-pane";
    customPaneEl.hidden = true;

    customRemoteNoticeEl = document.createElement("p");
    customRemoteNoticeEl.className = "as-custom-hint";
    customRemoteNoticeEl.textContent = "Open TableTop Beamer on the host PC to add custom GitHub or local Git add-ons.";
    customRemoteNoticeEl.hidden = true;

    const customGrid = document.createElement("div");
    customGrid.className = "as-custom-forms-grid";

    // Card 1: Add from GitHub URL
    const ghCard = document.createElement("section");
    ghCard.className = "as-custom-card";
    const ghHead = document.createElement("div");
    ghHead.className = "as-custom-card-head";
    ghHead.append(createSvgIcon(ICONS.github, 18));
    const ghTitle = document.createElement("h3");
    ghTitle.textContent = "Add from GitHub URL";
    ghHead.append(ghTitle);

    const ghHint = document.createElement("p");
    ghHint.className = "as-custom-hint";
    ghHint.textContent = "Install any Board Package or add-on directly from a GitHub repository. Saved locally only.";

    const ghForm = document.createElement("form");
    ghForm.className = "as-custom-form";
    ghForm.id = "as-custom-github-form";

    const ghUrlField = document.createElement("label");
    ghUrlField.className = "as-field";
    const ghUrlSpan = document.createElement("span");
    ghUrlSpan.textContent = "GitHub repository URL";
    customGithubUrlEl = document.createElement("input");
    customGithubUrlEl.id = "as-custom-github-url";
    customGithubUrlEl.type = "text";
    customGithubUrlEl.required = true;
    customGithubUrlEl.autocomplete = "off";
    customGithubUrlEl.spellcheck = false;
    customGithubUrlEl.placeholder = "https://github.com/owner/repo";
    ghUrlField.append(ghUrlSpan, customGithubUrlEl);

    const ghRefField = document.createElement("label");
    ghRefField.className = "as-field";
    const ghRefSpan = document.createElement("span");
    ghRefSpan.textContent = "Branch, tag, or commit (optional)";
    customGithubRefEl = document.createElement("input");
    customGithubRefEl.id = "as-custom-github-ref";
    customGithubRefEl.type = "text";
    customGithubRefEl.autocomplete = "off";
    customGithubRefEl.spellcheck = false;
    customGithubRefEl.placeholder = "main";
    ghRefField.append(ghRefSpan, customGithubRefEl);

    customGithubProgressEl = document.createElement("div");
    customGithubProgressEl.hidden = true;

    customGithubStatusEl = document.createElement("p");
    customGithubStatusEl.className = "as-custom-status";
    customGithubStatusEl.hidden = true;

    const ghFoot = document.createElement("div");
    ghFoot.className = "as-custom-form-foot";
    customGithubSubmitEl = document.createElement("button");
    customGithubSubmitEl.type = "submit";
    customGithubSubmitEl.className = "rd-btn rd-btn-primary";
    customGithubSubmitEl.id = "as-custom-github-submit";
    customGithubSubmitEl.textContent = "Add & install";
    ghFoot.append(customGithubSubmitEl);

    ghForm.append(ghUrlField, ghRefField, customGithubProgressEl, customGithubStatusEl, ghFoot);
    ghForm.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const url = (customGithubUrlEl.value || "").trim();
      const ref = (customGithubRefEl.value || "").trim();
      if (!url) return;
      setGithubStatus("");
      const ok = await onSubmitCustomGithub({
        url,
        ref,
        onError: (msg) => setGithubStatus(msg, true),
        onSuccess: (msg) => {
          customGithubUrlEl.value = "";
          customGithubRefEl.value = "";
          setGithubStatus("");
          setBanner(msg, "");
          activeTab = "installed";
        },
      });
      if (ok) render();
    });
    ghCard.append(ghHead, ghHint, ghForm);

    // Card 2: Add from Local Git Folder
    const locCard = document.createElement("section");
    locCard.className = "as-custom-card";
    const locHead = document.createElement("div");
    locHead.className = "as-custom-card-head";
    locHead.append(createSvgIcon(ICONS.folder, 18));
    const locTitle = document.createElement("h3");
    locTitle.textContent = "Add from local Git folder";
    locHead.append(locTitle);

    const locHint = document.createElement("p");
    locHint.className = "as-custom-hint";
    locHint.textContent = "Choose a local Git repository folder and branch. Removing the add-on later never deletes your folder.";

    const locForm = document.createElement("form");
    locForm.className = "as-custom-form";
    locForm.id = "as-custom-local-form";

    const locPathField = document.createElement("label");
    locPathField.className = "as-field";
    const locPathSpan = document.createElement("span");
    locPathSpan.textContent = "Git repository folder";
    const locPathRow = document.createElement("div");
    locPathRow.className = "as-local-path-row";
    customLocalPathEl = document.createElement("input");
    customLocalPathEl.id = "as-custom-local-path";
    customLocalPathEl.type = "text";
    customLocalPathEl.required = true;
    customLocalPathEl.autocomplete = "off";
    customLocalPathEl.spellcheck = false;
    customLocalPathEl.placeholder = "C:\\path\\to\\my-addon or /home/user/my-addon";
    customLocalPathEl.addEventListener("input", () => {
      if (localGitDebounceTimer) clearTimeout(localGitDebounceTimer);
      const val = (customLocalPathEl.value || "").trim();
      if (!val) {
        resetLocalBranches();
        setLocalStatus("");
        syncCustomFormStates();
        return;
      }
      localGitDebounceTimer = setTimeout(() => void inspectLocalPath(customLocalPathEl.value), 350);
    });
    customLocalPathEl.addEventListener("change", () => {
      if (localGitDebounceTimer) clearTimeout(localGitDebounceTimer);
      void inspectLocalPath(customLocalPathEl.value);
    });

    customLocalBrowseEl = document.createElement("button");
    customLocalBrowseEl.type = "button";
    customLocalBrowseEl.className = "rd-btn rd-btn-ghost";
    customLocalBrowseEl.id = "as-custom-local-browse";
    customLocalBrowseEl.textContent = "Browse…";
    customLocalBrowseEl.addEventListener("click", async () => {
      if (browsingLocal) return;
      browsingLocal = true;
      setLocalStatus("");
      syncCustomFormStates();
      try {
        const data = await onBrowseLocalFolder();
        if (data?.path) {
          customLocalPathEl.value = data.path;
          browsingLocal = false;
          await inspectLocalPath(data.path);
          customLocalBranchEl?.focus();
          return;
        }
        if (data?.supported === false) {
          setLocalStatus("Native folder picker unavailable here; paste the Git folder path directly above.");
        }
      } catch (err) {
        setLocalStatus(err?.message || String(err), true);
      } finally {
        browsingLocal = false;
        syncCustomFormStates();
      }
    });
    locPathRow.append(customLocalPathEl, customLocalBrowseEl);
    locPathField.append(locPathSpan, locPathRow);

    const locBranchField = document.createElement("label");
    locBranchField.className = "as-field";
    const locBranchSpan = document.createElement("span");
    locBranchSpan.textContent = "Branch";
    customLocalBranchEl = document.createElement("select");
    customLocalBranchEl.id = "as-custom-local-branch";
    customLocalBranchEl.className = "as-select";
    customLocalBranchEl.required = true;
    resetLocalBranches();
    locBranchField.append(locBranchSpan, customLocalBranchEl);

    customLocalProgressEl = document.createElement("div");
    customLocalProgressEl.hidden = true;

    customLocalStatusEl = document.createElement("p");
    customLocalStatusEl.className = "as-custom-status";
    customLocalStatusEl.hidden = true;

    const locFoot = document.createElement("div");
    locFoot.className = "as-custom-form-foot";
    customLocalSubmitEl = document.createElement("button");
    customLocalSubmitEl.type = "submit";
    customLocalSubmitEl.className = "rd-btn rd-btn-primary";
    customLocalSubmitEl.id = "as-custom-local-submit";
    customLocalSubmitEl.textContent = "Add & install";
    locFoot.append(customLocalSubmitEl);

    locForm.append(locPathField, locBranchField, customLocalProgressEl, customLocalStatusEl, locFoot);
    locForm.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const folderPath = (customLocalPathEl.value || "").trim();
      const branch = (customLocalBranchEl.value || "").trim();
      if (!folderPath || !branch) return;
      setLocalStatus("");
      const ok = await onSubmitLocalFolder({
        path: folderPath,
        branch,
        onError: (msg) => setLocalStatus(msg, true),
        onSuccess: (msg) => {
          customLocalPathEl.value = "";
          resetLocalBranches();
          setLocalStatus("");
          setBanner(msg, "");
          activeTab = "installed";
        },
      });
      if (ok) render();
    });
    locCard.append(locHead, locHint, locForm);

    customGrid.append(ghCard, locCard);
    customListHostEl = document.createElement("div");
    customListHostEl.className = "as-custom-list-host";
    customPaneEl.append(customRemoteNoticeEl, customGrid, customListHostEl);

    detailPaneEl = document.createElement("div");
    detailPaneEl.className = "as-detail-pane";
    detailPaneEl.id = "as-detail-pane";
    detailPaneEl.hidden = true;

    body.append(browsePaneEl, detailPaneEl, customPaneEl);
    modal.append(header, bannersEl, body);
    backdrop.append(modal);
    document.body.append(backdrop);
    backdropEl = backdrop;
    return backdrop;
  }

  function render() {
    if (!isOpen || !backdropEl) return;
    const st = getState();
    const cards = st.cards || [];
    const installedCount = cards.filter(c => c.installed).length;

    if (countChipEl) {
      countChipEl.textContent = `${cards.length} available · ${installedCount} installed`;
    }

    for (const [id, btn] of Object.entries(tabBtns)) {
      const isAct = activeTab === id;
      btn.classList.toggle("is-active", isAct);
      btn.setAttribute("aria-selected", String(isAct));
      const lbl = btn.querySelector(".as-tab-label");
      if (lbl) {
        if (id === "installed") lbl.textContent = `Installed (${installedCount})`;
        else if (id === "store") lbl.textContent = "Library";
        else lbl.textContent = "Add Custom";
      }
    }

    if (checkBtnEl) {
      const hasTrackable = cards.some(c => Boolean(c.repository || c.localPath));
      checkBtnEl.hidden = !hasTrackable;
      checkBtnEl.disabled = Boolean(st.checkingUpdates || st.addingCustom || st.addingLocal || st.restarting);
      checkBtnEl.replaceChildren(
        createSvgIcon(ICONS.refresh, 14),
        document.createTextNode(st.checkingUpdates ? "Checking…" : "Check updates"),
      );
    }

    renderBanners();

    const detailItem = selectedDetailId ? cards.find(c => c.id === selectedDetailId) || null : null;
    if (selectedDetailId && !detailItem) {
      selectedDetailId = null;
    }

    const isCustomTab = !detailItem && activeTab === "custom";
    const isDetailView = Boolean(detailItem);
    if (browsePaneEl) browsePaneEl.hidden = isCustomTab || isDetailView;
    if (detailPaneEl) detailPaneEl.hidden = !isDetailView;
    if (customPaneEl) customPaneEl.hidden = !isCustomTab;

    if (isDetailView) {
      renderDetailView(detailItem, st);
    } else if (isCustomTab) {
      syncCustomFormStates();
      renderCustomList(st);
    } else {
      renderBrowseGrid(st);
    }
  }

  function onGlobalKeyDown(ev) {
    if (!isOpen || ev.key !== "Escape") return;
    // Let top-level native <dialog> (like update dialog) handle Escape first
    if (document.querySelector("dialog[open]")) return;
    ev.preventDefault();
    if (selectedDetailId) {
      closeDetail();
      return;
    }
    close();
  }

  function open({ tab = "store", detailId = null } = {}) {
    ensureModal();
    if (tab === "store" || tab === "installed" || tab === "custom") {
      activeTab = tab;
    }
    selectedDetailId = detailId || null;
    if (!isOpen) {
      isOpen = true;
      backdropEl.hidden = false;
      window.addEventListener("keydown", onGlobalKeyDown);
      onOpen?.();
    }
    render();
    if (selectedDetailId) {
      document.getElementById("as-detail-back-btn")?.focus();
    } else if (activeTab === "custom") {
      customGithubUrlEl?.focus();
    } else {
      searchInputEl?.focus();
    }
  }

  function close() {
    if (!isOpen) return;
    const st = getState();
    if (st.addingCustom || st.addingLocal || st.restarting) return;
    isOpen = false;
    selectedDetailId = null;
    if (backdropEl) backdropEl.hidden = true;
    window.removeEventListener("keydown", onGlobalKeyDown);
    onClose?.();
  }

  return {
    open,
    close,
    isOpen: () => isOpen,
    render,
    setBanner,
    getFavorites: () => new Set(favorites),
    toggleFavorite,
  };
}
