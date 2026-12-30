// Core Stage Fullscreen & Mobile Stage Size controller.
//
// Owns the floating top-right stage pill ("Larger"/"Compact" + "Fullscreen")
// and Classic Board / Add-on Fullscreen mode (top bar + Quick Mode dock) so
// fullscreen works on EVERY board even with zero add-ons installed.
//
// Modular board add-ons (e.g. Wargame / RPG) can register a custom fullscreen
// renderer via `window.TT_BEAMER_STAGE_FULLSCREEN.registerModularRenderer(...)`.

const EXPAND_SVG = '<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>';
const SHRINK_SVG = '<path d="M4 14h6v6M20 10h-6V4M14 10l7-7M10 14l-7 7"/>';

let fullscreenActive = false;
let stageSize = "normal"; // "normal" | "tall"
let modularRenderer = null;
let isModularActiveFn = null;
const changeListeners = new Set();
const escapeGuards = new Set();

function isOutputOrSsrPage() {
  if (typeof document === "undefined") return true;
  const role = document.body?.dataset?.outputRole;
  return role === "final-output" || document.body?.dataset?.ssrTab === "true";
}

function isEmptyStage() {
  if (typeof document === "undefined") return false;
  const empty = document.getElementById("board-empty-state");
  return Boolean(empty && !empty.hidden);
}

function createIconSpan(pathMarkup, className = "platform-chip-icon") {
  const wrap = document.createElement("span");
  wrap.className = className;
  wrap.setAttribute("aria-hidden", "true");
  wrap.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">${pathMarkup}</svg>`;
  return wrap;
}

function stopStageBubble(el) {
  for (const evt of ["pointerdown", "pointermove", "pointerup", "touchstart", "mousedown", "click"]) {
    el.addEventListener(evt, (e) => e.stopPropagation());
  }
}

function isModularBoardActive() {
  try {
    return Boolean(typeof isModularActiveFn === "function" && isModularActiveFn());
  } catch {
    return false;
  }
}

function hasRunningClassicAnimations() {
  const runningList = document.getElementById("running-animations");
  return Boolean(runningList && runningList.querySelector("button"));
}

function syncBodyClasses() {
  if (typeof document === "undefined" || !document.body) return;
  if (stageSize === "tall") document.body.dataset.platformStageSize = "tall";
  else delete document.body.dataset.platformStageSize;
  const inAlign = document.body.classList.contains("align-mode-active");
  const fsActive = Boolean(fullscreenActive && !isOutputOrSsrPage() && !inAlign && !isEmptyStage());
  const classicFs = Boolean(fsActive && !isModularBoardActive());
  document.body.classList.toggle("platform-mobile-fullscreen-stage", fsActive);
  document.body.classList.toggle("platform-fs-classic-board", classicFs);
  if (!fsActive) {
    document.body.classList.remove("platform-fs-no-dock");
  }
}

function notifyChange() {
  for (const fn of changeListeners) {
    try { fn({ fullscreen: fullscreenActive, stageSize }); } catch { /* ignore */ }
  }
}

export function isFullscreen() {
  return fullscreenActive;
}

export function getStageSize() {
  return stageSize;
}

export function setFullscreen(enabled) {
  const inAlign = typeof document !== "undefined" && document.body?.classList.contains("align-mode-active");
  const next = Boolean(enabled) && !isOutputOrSsrPage() && !inAlign && !isEmptyStage();
  if (fullscreenActive === next) return;
  fullscreenActive = next;
  syncBodyClasses();
  render();
  notifyChange();
  try { window.dispatchEvent(new Event("resize")); } catch {}
}

export function setStageSize(nextSize) {
  const clean = nextSize === "tall" ? "tall" : "normal";
  if (stageSize === clean) return;
  stageSize = clean;
  syncBodyClasses();
  render();
  notifyChange();
  try { window.dispatchEvent(new Event("resize")); } catch {}
}

export function render() {
  if (typeof document === "undefined") return;
  const area = document.querySelector(".projection-area");
  if (!area) return;

  let chrome = document.getElementById("platform-stage-chrome");
  let fsTop = document.getElementById("platform-fs-top-bar");
  let fsDock = document.getElementById("platform-fs-dock");

  const inAlign = document.body?.classList.contains("align-mode-active");
  if (isOutputOrSsrPage() || inAlign || isEmptyStage()) {
    if (fullscreenActive) {
      fullscreenActive = false;
      notifyChange();
    }
    syncBodyClasses();
    chrome?.remove();
    fsTop?.remove();
    fsDock?.remove();
    return;
  }

  const isModularBoard = isModularBoardActive();
  syncBodyClasses();

  // 1. Compact Floating Stage Size / Fullscreen Pill (top-right of .projection-area on ALL boards)
  if (!chrome) {
    chrome = document.createElement("div");
    chrome.id = "platform-stage-chrome";
    chrome.className = "platform-stage-chrome";
    stopStageBubble(chrome);
    area.append(chrome);
  }
  chrome.hidden = fullscreenActive;
  if (!fullscreenActive) {
    const chromeKey = `${stageSize}|${isModularBoard ? 1 : 0}`;
    if (chrome.dataset.renderKey !== chromeKey || chrome.childElementCount === 0) {
      chrome.dataset.renderKey = chromeKey;
      chrome.replaceChildren();
      const sizeBtn = document.createElement("button");
      sizeBtn.id = "platform-stage-size-btn";
      sizeBtn.type = "button";
      sizeBtn.className = stageSize === "tall" ? "platform-stage-pill is-active" : "platform-stage-pill";
      sizeBtn.textContent = stageSize === "tall" ? "Compact" : "Larger";
      sizeBtn.title = stageSize === "tall" ? "Return board to compact height" : "Make board larger on mobile";
      sizeBtn.addEventListener("click", () => setStageSize(stageSize === "tall" ? "normal" : "tall"));

      const fsBtn = document.createElement("button");
      fsBtn.id = "platform-stage-fullscreen-btn";
      fsBtn.type = "button";
      fsBtn.className = "platform-stage-pill is-primary";
      fsBtn.append(createIconSpan(EXPAND_SVG), document.createTextNode("Fullscreen"));
      fsBtn.title = isModularBoard
        ? "Expand board to fullscreen drawing mode"
        : "Expand board to fullscreen view (Esc to exit)";
      fsBtn.addEventListener("click", () => setFullscreen(true));

      chrome.append(sizeBtn, fsBtn);
    }
  }

  // 2. Fullscreen Mode Bars (ONLY rendered when fullscreen mode is active)
  if (!fullscreenActive) {
    fsTop?.remove();
    fsDock?.remove();
    document.body.classList.remove("platform-fs-no-dock");
    return;
  }

  if (!fsTop) {
    fsTop = document.createElement("div");
    fsTop.id = "platform-fs-top-bar";
    fsTop.className = "platform-fs-top-bar";
    stopStageBubble(fsTop);
    area.append(fsTop);
  }
  fsTop.replaceChildren();

  // 2A. Delegate to registered modular board fullscreen renderer (e.g. Wargame / RPG)
  if (isModularBoard && typeof modularRenderer === "function") {
    document.body.classList.remove("platform-fs-no-dock");
    if (!fsDock) {
      fsDock = document.createElement("div");
      fsDock.id = "platform-fs-dock";
      fsDock.className = "platform-fs-dock";
      stopStageBubble(fsDock);
      area.append(fsDock);
    } else {
      fsDock.className = "platform-fs-dock";
    }
    fsDock.replaceChildren();
    const handled = modularRenderer({
      area,
      fsTop,
      fsDock,
      stopStageBubble,
      createExpandIcon: () => createIconSpan(EXPAND_SVG),
      createShrinkIcon: () => createIconSpan(SHRINK_SVG),
      setFullscreen,
    });
    if (handled !== false) return;
  }

  // 2B. Classic Board Game & Add-on Fullscreen Mode (works with zero add-ons installed)
  const isAddonBoard = document.body?.dataset?.addonActive === "1" && document.body?.dataset?.addonHideClassic !== "0";
  const boardSel = document.getElementById("board-select");
  const boardTitle = boardSel?.selectedOptions?.[0]?.textContent?.trim() || "Board";
  const qToggle = document.getElementById("quick-mode-toggle");
  const qClear = document.getElementById("quick-mode-clear");
  const qOff = document.getElementById("quick-mode-off");
  const qPanel = document.getElementById("quick-mode-panel");
  const qPicker = document.getElementById("quick-mode-animation-picker");
  const stopAllBtn = document.getElementById("stop-all");

  const curQuickMode = qClear?.getAttribute("aria-selected") === "true"
    ? "clear"
    : (qOff?.getAttribute("aria-selected") === "true" ? "off" : "toggle");
  const pickerBtns = qPicker ? Array.from(qPicker.querySelectorAll("button")) : [];
  const selectedAnimBtn = pickerBtns.find(
    (b) => b.classList.contains("is-selected") || b.getAttribute("aria-selected") === "true",
  ) || null;

  const modePill = document.createElement("span");
  modePill.className = (isAddonBoard || curQuickMode === "off")
    ? "platform-fs-mode-badge"
    : "platform-fs-mode-badge is-active";
  if (isAddonBoard) {
    modePill.textContent = boardTitle;
  } else if (curQuickMode === "clear") {
    modePill.textContent = `${boardTitle} · Clear room`;
  } else if (curQuickMode === "toggle" && selectedAnimBtn) {
    modePill.textContent = `${boardTitle} · ${selectedAnimBtn.textContent.trim()}`;
  } else {
    modePill.textContent = boardTitle;
  }

  const topActions = document.createElement("div");
  topActions.className = "platform-fs-top-actions";

  if (stopAllBtn && !isAddonBoard && hasRunningClassicAnimations()) {
    const isArmed = stopAllBtn.classList.contains("is-armed");
    const fsClearAll = document.createElement("button");
    fsClearAll.id = "platform-fs-clear-all-btn";
    fsClearAll.type = "button";
    fsClearAll.className = isArmed ? "platform-stage-pill is-armed is-danger" : "platform-stage-pill";
    fsClearAll.textContent = isArmed ? "Confirm Clear All" : "Clear All";
    fsClearAll.title = isArmed ? "Click again to stop all running animations" : "Stop all running animations";
    fsClearAll.addEventListener("click", () => {
      stopAllBtn.click();
      setTimeout(() => render(), 40);
    });
    topActions.append(fsClearAll);
  }

  const fsExit = document.createElement("button");
  fsExit.id = "platform-fs-exit-btn";
  fsExit.type = "button";
  fsExit.className = "platform-stage-pill is-primary";
  fsExit.append(createIconSpan(SHRINK_SVG), document.createTextNode("Done"));
  fsExit.title = "Exit fullscreen (Esc)";
  fsExit.addEventListener("click", () => setFullscreen(false));

  topActions.append(fsExit);
  fsTop.append(modePill, topActions);

  const hasQuickPanel = !isAddonBoard && Boolean(qPanel && !qPanel.hidden && (qToggle || pickerBtns.length > 0));
  if (!hasQuickPanel) {
    fsDock?.remove();
    document.body.classList.add("platform-fs-no-dock");
    return;
  }
  document.body.classList.remove("platform-fs-no-dock");

  if (!fsDock) {
    fsDock = document.createElement("div");
    fsDock.id = "platform-fs-dock";
    fsDock.className = "platform-fs-dock is-classic";
    stopStageBubble(fsDock);
    area.append(fsDock);
  } else {
    fsDock.className = "platform-fs-dock is-classic";
  }
  fsDock.replaceChildren();

  const strip = document.createElement("div");
  strip.className = "platform-fs-subrow platform-fs-classic-row";

  for (const [mId, mLbl, srcBtn] of [
    ["toggle", "Toggle", qToggle],
    ["clear", "Clear", qClear],
    ["off", "Select", qOff],
  ]) {
    if (!srcBtn) continue;
    const b = document.createElement("button");
    b.type = "button";
    b.dataset.fsQuickMode = mId;
    b.className = curQuickMode === mId ? "platform-fs-chip is-active" : "platform-fs-chip";
    b.textContent = mLbl;
    b.addEventListener("click", () => {
      srcBtn.click();
      requestAnimationFrame(() => render());
    });
    strip.append(b);
  }

  if (curQuickMode === "toggle" && pickerBtns.length > 0) {
    const div = document.createElement("span");
    div.className = "platform-fs-divider";
    div.setAttribute("aria-hidden", "true");
    strip.append(div);

    for (const srcPill of pickerBtns) {
      const isSel = srcPill.classList.contains("is-selected") || srcPill.getAttribute("aria-selected") === "true";
      const pb = document.createElement("button");
      pb.type = "button";
      pb.dataset.fsQuickAnim = srcPill.dataset.animationId || "";
      pb.className = isSel ? "platform-fs-chip is-active" : "platform-fs-chip";
      pb.textContent = srcPill.textContent.trim();
      pb.title = srcPill.title || pb.textContent;
      pb.addEventListener("click", () => {
        srcPill.click();
        requestAnimationFrame(() => render());
      });
      strip.append(pb);
    }
  }

  fsDock.append(strip);
}

export function registerModularRenderer({ isModularActive, renderModular } = {}) {
  isModularActiveFn = typeof isModularActive === "function" ? isModularActive : null;
  modularRenderer = typeof renderModular === "function" ? renderModular : null;
  render();
  return () => {
    if (modularRenderer === renderModular) {
      modularRenderer = null;
      isModularActiveFn = null;
      render();
    }
  };
}

export function onChange(listener) {
  if (typeof listener !== "function") return () => {};
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

export function registerEscapeGuard(guardFn) {
  if (typeof guardFn !== "function") return () => {};
  escapeGuards.add(guardFn);
  return () => escapeGuards.delete(guardFn);
}

const api = {
  isFullscreen,
  setFullscreen,
  getStageSize,
  setStageSize,
  render,
  registerModularRenderer,
  onChange,
  registerEscapeGuard,
};

if (typeof window !== "undefined") {
  window.TT_BEAMER_STAGE_FULLSCREEN = api;
  const boot = () => {
    if (document.body) {
      let lastInAlign = document.body.classList.contains("align-mode-active");
      const bodyAlignObs = new MutationObserver(() => {
        const curInAlign = document.body.classList.contains("align-mode-active");
        if (curInAlign !== lastInAlign) {
          lastInAlign = curInAlign;
          render();
        }
      });
      bodyAlignObs.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    }

    const stopAllEl = document.getElementById("stop-all");
    if (stopAllEl) {
      const stopObs = new MutationObserver(() => {
        if (fullscreenActive && !isModularBoardActive()) render();
      });
      stopObs.observe(stopAllEl, { attributes: true, attributeFilter: ["class"], childList: true, characterData: true, subtree: true });
    }

    const quickPanel = document.getElementById("quick-mode-panel");
    if (quickPanel) {
      const qObs = new MutationObserver(() => {
        if (fullscreenActive && !isModularBoardActive()) render();
      });
      qObs.observe(quickPanel, { attributes: true, childList: true, subtree: true, attributeFilter: ["aria-selected", "class", "data-mode"] });
    }

    const emptyEl = document.getElementById("board-empty-state");
    if (emptyEl) {
      const emptyObs = new MutationObserver(() => render());
      emptyObs.observe(emptyEl, { attributes: true, attributeFilter: ["hidden"] });
    }

    window.addEventListener("ttb:board-changed", () => {
      if (fullscreenActive) {
        fullscreenActive = false;
        notifyChange();
      }
      render();
    });

    window.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !fullscreenActive) return;
      if (document.querySelector("dialog[open]")) return;
      for (const guard of escapeGuards) {
        try {
          if (guard(event) === true) return;
        } catch { /* ignore */ }
      }
      setFullscreen(false);
    });

    render();
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
}

export default api;
