// Unified Dashboard Undo / Redo & Delete Manager.
// Works globally in Dashboard view across ALL board types:
//   - Modular tabletop tools (rulers, templates/stamps, figures, buildings, clear-all)
//   - Classic board-game movable projection objects (e.g. Nemesis Elevator, Escape Pods)
// Never conflicts with Settings polygon Ctrl+Z/Delete, Align Mode Ctrl+Z, dialogs, or text inputs.

const MAX_HISTORY = 40;
const stacksByBoard = new Map();
const listeners = new Set();
let activeBoardId = null;
let deleteHandler = null;
let busy = false;

function getBoardStack(boardId) {
  const key = boardId || activeBoardId || "__default__";
  let st = stacksByBoard.get(key);
  if (!st) {
    st = { undo: [], redo: [] };
    stacksByBoard.set(key, st);
  }
  return st;
}

function notify() {
  const summary = {
    boardId: activeBoardId,
    canUndo: canUndo(),
    canRedo: canRedo(),
    undoLabel: peekUndo()?.label || "",
    redoLabel: peekRedo()?.label || "",
  };
  for (const fn of listeners) {
    try { fn(summary); } catch { /* ignore subscriber errors */ }
  }
}

export function setActiveBoardId(boardId) {
  if (!boardId || boardId === activeBoardId) return;
  activeBoardId = boardId;
  notify();
}

export function setDeleteHandler(fn) {
  deleteHandler = typeof fn === "function" ? fn : null;
}

export function push(entry) {
  if (!entry || typeof entry.undo !== "function" || typeof entry.redo !== "function") return;
  const boardId = entry.boardId || activeBoardId || "__default__";
  const st = getBoardStack(boardId);
  st.undo.push({
    boardId,
    label: String(entry.label || "Action"),
    undo: entry.undo,
    redo: entry.redo,
  });
  if (st.undo.length > MAX_HISTORY) st.undo.shift();
  st.redo.length = 0;
  notify();
}

export function canUndo(boardId = activeBoardId) {
  return getBoardStack(boardId).undo.length > 0;
}

export function canRedo(boardId = activeBoardId) {
  return getBoardStack(boardId).redo.length > 0;
}

export function peekUndo(boardId = activeBoardId) {
  const arr = getBoardStack(boardId).undo;
  return arr.length ? arr[arr.length - 1] : null;
}

export function peekRedo(boardId = activeBoardId) {
  const arr = getBoardStack(boardId).redo;
  return arr.length ? arr[arr.length - 1] : null;
}

export async function undo(boardId = activeBoardId) {
  if (busy) return null;
  const st = getBoardStack(boardId);
  const entry = st.undo.pop();
  if (!entry) return null;
  busy = true;
  try {
    await entry.undo();
    st.redo.push(entry);
    notify();
    return entry;
  } catch (err) {
    st.undo.push(entry);
    notify();
    throw err;
  } finally {
    busy = false;
  }
}

export async function redo(boardId = activeBoardId) {
  if (busy) return null;
  const st = getBoardStack(boardId);
  const entry = st.redo.pop();
  if (!entry) return null;
  busy = true;
  try {
    await entry.redo();
    st.undo.push(entry);
    notify();
    return entry;
  } catch (err) {
    st.redo.push(entry);
    notify();
    throw err;
  } finally {
    busy = false;
  }
}

export function clearBoard(boardId = activeBoardId) {
  const key = boardId || activeBoardId || "__default__";
  stacksByBoard.delete(key);
  notify();
}

export function subscribe(fn) {
  if (typeof fn !== "function") return () => {};
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function isTypingTarget(target) {
  if (!target || typeof target !== "object") return false;
  if (target.isContentEditable) return true;
  const tag = String(target.tagName || "").toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select";
}

function isDashboardShortcutContext() {
  if (typeof document === "undefined") return false;
  if (document.body?.dataset?.outputRole === "final-output") return false;
  if (document.body?.classList?.contains("align-mode-active")) return false;
  if (document.body?.dataset?.animationEditorOpen === "true") return false;
  if (document.body?.dataset?.aiSettingsOpen === "true") return false;
  const panel = document.getElementById("control-panel");
  if (panel?.dataset?.activeView === "settings") return false;
  if (document.querySelector("dialog[open]")) return false;
  return true;
}

function bindGlobalDashboardHotkeys() {
  if (typeof document === "undefined") return;
  document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented) return;
    if (!isDashboardShortcutContext()) return;
    if (isTypingTarget(event.target)) return;

    const key = String(event.key || "").toLowerCase();
    const mod = event.ctrlKey || event.metaKey;

    if (mod && !event.altKey && key === "z") {
      if (event.shiftKey) {
        if (!canRedo()) return;
        event.preventDefault();
        void redo().catch(() => {});
      } else {
        if (!canUndo()) return;
        event.preventDefault();
        void undo().catch(() => {});
      }
      return;
    }

    if (mod && !event.altKey && !event.shiftKey && key === "y") {
      if (!canRedo()) return;
      event.preventDefault();
      void redo().catch(() => {});
      return;
    }

    if (!mod && !event.altKey && (key === "delete" || key === "backspace" || event.code === "Delete")) {
      if (typeof deleteHandler === "function") {
        const handled = deleteHandler();
        if (handled) event.preventDefault();
      }
    }
  });
}

const api = {
  push,
  undo,
  redo,
  canUndo,
  canRedo,
  peekUndo,
  peekRedo,
  clearBoard,
  subscribe,
  setActiveBoardId,
  setDeleteHandler,
};

if (typeof window !== "undefined") {
  window.TT_BEAMER_DASHBOARD_UNDO = api;
  bindGlobalDashboardHotkeys();
}

export default api;
