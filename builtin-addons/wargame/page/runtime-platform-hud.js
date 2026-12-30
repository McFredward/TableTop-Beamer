// Declarative Tabletop HUD Renderer (Step 3).
// Renders modular black-background HUD panels (counter, stepper, timer, card,
// status-grid, trigger-pad) beside the projected board on both /ssr output and Dashboard.

import { computeProjectorBoardBounds } from "../../../src/app/lib/domain/projector-bounds.js";
import { normalizeHudConfig } from "../../../src/app/lib/domain/platform-hud.js";

let snapshot = null;
let dashboardCanvas = null;

function drawChamferedRect(c, x, y, w, h, cut = 10) {
  const k = Math.min(cut, w * 0.25, h * 0.25);
  c.beginPath();
  c.moveTo(x + k, y);
  c.lineTo(x + w - k, y);
  c.lineTo(x + w, y + k);
  c.lineTo(x + w, y + h - k);
  c.lineTo(x + w - k, y + h);
  c.lineTo(x + k, y + h);
  c.lineTo(x, y + h - k);
  c.lineTo(x, y + k);
  c.closePath();
}

function formatTimerValue(raw, fallbackSec = 0, now = Date.now()) {
  if (raw && typeof raw === "object") {
    let sec = Number(raw.remainingSec ?? raw.elapsedSec ?? fallbackSec) || 0;
    if (raw.running && Number.isFinite(Number(raw.startedAt))) {
      const dt = Math.max(0, (now - Number(raw.startedAt)) / 1000);
      sec = raw.mode === "stopwatch" ? sec + dt : Math.max(0, sec - dt);
    }
    const mins = Math.floor(sec / 60);
    const rem = Math.floor(sec % 60);
    return `${String(mins).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
  }
  const sec = Number.isFinite(Number(raw)) ? Math.max(0, Number(raw)) : fallbackSec;
  const mins = Math.floor(sec / 60);
  const rem = Math.floor(sec % 60);
  return `${String(mins).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

function wrapText(c, text, maxWidth) {
  const words = String(text || "").split(/\s+/).filter(Boolean);
  const lines = [];
  let current = "";
  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (c.measureText(next).width <= maxWidth) current = next;
    else {
      if (current) lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function drawPanel(c, panel, rect, boardState, now) {
  const { x, y, w, h } = rect;
  if (w < 40 || h < 40) return;

  c.save();
  // Pure black projection-friendly backdrop so projected HUD stays razor sharp on any table!
  drawChamferedRect(c, x, y, w, h, 12);
  c.fillStyle = `rgba(0, 0, 0, ${panel.backgroundOpacity ?? 0.94})`;
  c.fill();
  c.strokeStyle = panel.accentColor || "#38bdf8";
  c.lineWidth = 2;
  c.stroke();

  const pad = Math.max(8, Math.min(16, w * 0.05));
  const innerW = Math.max(24, w - pad * 2);
  let cursorY = y + pad;

  // Panel Header
  const headerH = Math.max(20, Math.min(30, h * 0.065));
  c.fillStyle = panel.accentColor || "#38bdf8";
  c.font = `700 ${Math.round(Math.max(10, Math.min(16, w * 0.055)))}px system-ui, -apple-system, sans-serif`;
  c.textAlign = "left";
  c.textBaseline = "middle";
  c.fillText(panel.title.toUpperCase(), x + pad, cursorY + headerH / 2);
  cursorY += headerH + 6;
  c.strokeStyle = "rgba(148, 163, 184, 0.35)";
  c.lineWidth = 1;
  c.beginPath();
  c.moveTo(x + pad, cursorY);
  c.lineTo(x + w - pad, cursorY);
  c.stroke();
  cursorY += 8;

  const widgets = panel.widgets ?? [];
  if (!widgets.length) { c.restore(); return; }
  const availH = Math.max(24, y + h - pad - cursorY);
  const gap = 6;
  const totalWeight = widgets.reduce((s, wg) => s + (wg.kind === "card" || wg.kind === "trigger-pad" ? 1.8 : 1), 0);

  for (const wg of widgets) {
    const weight = wg.kind === "card" || wg.kind === "trigger-pad" ? 1.8 : 1;
    const boxH = Math.max(24, (availH - gap * (widgets.length - 1)) * (weight / totalWeight));
    const val = boardState?.[wg.stateKey];

    // Widget card backdrop
    c.fillStyle = "rgba(15, 23, 42, 0.72)";
    c.strokeStyle = wg.color || panel.accentColor || "#38bdf8";
    c.lineWidth = 1.2;
    drawChamferedRect(c, x + pad, cursorY, innerW, boxH, 6);
    c.fill();
    c.stroke();

    const labelFs = Math.round(Math.max(9, Math.min(12, boxH * 0.24)));
    c.font = `600 ${labelFs}px system-ui, -apple-system, sans-serif`;
    c.fillStyle = "#94a3b8";
    c.textAlign = "left";
    c.textBaseline = "top";
    c.fillText(wg.label.toUpperCase(), x + pad + 8, cursorY + 5);

    if (wg.kind === "counter") {
      const display = `${val ?? wg.min ?? 0}${wg.suffix || ""}`;
      const valFs = Math.round(Math.max(13, Math.min(26, boxH * 0.52)));
      c.font = `800 ${valFs}px system-ui, -apple-system, sans-serif`;
      c.fillStyle = wg.color || "#f8fafc";
      c.textAlign = "right";
      c.textBaseline = "middle";
      c.fillText(display, x + pad + innerW - 10, cursorY + boxH * 0.56);
    } else if (wg.kind === "stepper") {
      const steps = wg.steps ?? ["Phase 1"];
      const activeIdx = Math.max(0, Math.min(steps.length - 1, Number(val) || 0));
      const pillW = (innerW - 16 - (steps.length - 1) * 4) / steps.length;
      const pillY = cursorY + labelFs + 10;
      const pillH = Math.max(14, boxH - labelFs - 16);
      for (let i = 0; i < steps.length; i++) {
        const px = x + pad + 8 + i * (pillW + 4);
        const active = i === activeIdx;
        c.fillStyle = active ? (wg.color || "#38bdf8") : "rgba(30, 41, 59, 0.8)";
        c.fillRect(px, pillY, pillW, pillH);
        c.fillStyle = active ? "#020617" : "#94a3b8";
        c.font = `700 ${Math.round(Math.max(8, Math.min(11, pillH * 0.56)))}px system-ui, -apple-system, sans-serif`;
        c.textAlign = "center";
        c.textBaseline = "middle";
        c.fillText(steps[i].slice(0, 6), px + pillW / 2, pillY + pillH / 2);
      }
    } else if (wg.kind === "timer") {
      const txt = formatTimerValue(val, wg.durationSec, now);
      const valFs = Math.round(Math.max(13, Math.min(24, boxH * 0.48)));
      c.font = `700 ${valFs}px ui-monospace, SFMono-Regular, monospace`;
      c.fillStyle = wg.color || "#22c55e";
      c.textAlign = "right";
      c.textBaseline = "middle";
      c.fillText(txt, x + pad + innerW - 10, cursorY + boxH * 0.58);
    } else if (wg.kind === "card") {
      const text = typeof val === "string" && val.trim() ? val : "—";
      const bodyFs = Math.round(Math.max(10, Math.min(14, boxH * 0.16)));
      c.font = `500 ${bodyFs}px system-ui, -apple-system, sans-serif`;
      c.fillStyle = "#f1f5f9";
      c.textAlign = "left";
      c.textBaseline = "top";
      const lines = wrapText(c, text, innerW - 16).slice(0, Math.max(1, Math.floor((boxH - labelFs - 16) / (bodyFs * 1.25))));
      lines.forEach((line, idx) => {
        c.fillText(line, x + pad + 8, cursorY + labelFs + 10 + idx * (bodyFs * 1.25));
      });
    } else if (wg.kind === "status-grid") {
      const items = wg.items ?? [];
      const cols = Math.max(1, Math.min(4, items.length));
      const cw = (innerW - 16 - (cols - 1) * 4) / cols;
      const py = cursorY + labelFs + 9;
      const ph = Math.max(14, boxH - labelFs - 14);
      items.slice(0, 8).forEach((item, i) => {
        const px = x + pad + 8 + (i % cols) * (cw + 4);
        const stateVal = boardState?.[item.stateKey] ?? "—";
        c.fillStyle = "rgba(30, 41, 59, 0.85)";
        c.fillRect(px, py, cw, ph);
        c.fillStyle = "#e2e8f0";
        c.font = `600 ${Math.round(Math.max(8, Math.min(11, ph * 0.48)))}px system-ui, -apple-system, sans-serif`;
        c.textAlign = "center";
        c.textBaseline = "middle";
        c.fillText(`${item.label}:${stateVal}`.slice(0, 12), px + cw / 2, py + ph / 2);
      });
    } else if (wg.kind === "trigger-pad") {
      const padH = Math.max(24, boxH - labelFs - 16);
      const padY = cursorY + labelFs + 10;
      c.strokeStyle = wg.markerColor || "#ef4444";
      c.setLineDash([6, 4]);
      c.strokeRect(x + pad + 10, padY, innerW - 20, padH);
      c.setLineDash([]);
      c.fillStyle = "#cbd5e1";
      c.font = `600 ${Math.round(Math.max(9, Math.min(12, padH * 0.28)))}px system-ui, -apple-system, sans-serif`;
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.fillText(wg.hint || "Place token to trigger", x + pad + innerW / 2, padY + padH / 2);
    }

    cursorY += boxH + gap;
  }
  c.restore();
}

function getHudConfig() {
  if (!snapshot?.config?.hud) return { enabled: false, panels: [] };
  return normalizeHudConfig(snapshot.config.hud);
}

function isHudActive() {
  const hud = getHudConfig();
  return hud.enabled && hud.panels.some(p => p.visible);
}

function computePanelRect(panel, width, height, output) {
  let bx = 0, by = 0, bw = width, bh = height;
  if (output && typeof window !== "undefined") {
    const remap = window.TT_BEAMER_RUNTIME_PROJECTION_MAPPING?.remapNormalizedPoint;
    if (typeof remap === "function") {
      const bounds = computeProjectorBoardBounds(remap);
      if (bounds) {
        bx = bounds.minX * width;
        by = bounds.minY * height;
        bw = Math.max(60, (bounds.maxX - bounds.minX) * width);
        bh = Math.max(60, (bounds.maxY - bounds.minY) * height);
      }
    }
  }
  const w = Math.max(110, Math.min(width * 0.45, panel.width * bw));
  const h = Math.max(110, Math.min(height * 0.96, panel.height * bh));
  const rawX = bx + panel.offsetX * bw;
  const rawY = by + panel.offsetY * bh;
  const x = Math.max(4, Math.min(width - w - 4, rawX));
  const y = Math.max(4, Math.min(height - h - 4, rawY));
  return { x, y, w, h };
}

function drawProjectorHud({
  now = Date.now(),
  output = false,
  targetContext = null,
  targetWidth = 0,
  targetHeight = 0,
  board = null,
} = {}) {
  const hud = getHudConfig();
  if (!hud.enabled || !snapshot || (board && snapshot.boardId !== board.id)) {
    if (!output && dashboardCanvas) {
      dashboardCanvas.getContext("2d")?.clearRect(0, 0, dashboardCanvas.width, dashboardCanvas.height);
    }
    return false;
  }

  let c = targetContext;
  let w = targetWidth;
  let h = targetHeight;

  if (!output && !c && typeof document !== "undefined") {
    const stage = document.getElementById("stage");
    if (!stage) return false;
    if (!dashboardCanvas) {
      dashboardCanvas = document.createElement("canvas");
      dashboardCanvas.id = "platform-hud-preview-canvas";
      Object.assign(dashboardCanvas.style, {
        position: "absolute",
        inset: "0",
        width: "100%",
        height: "100%",
        pointerEvents: "none",
        zIndex: "14",
      });
      stage.append(dashboardCanvas);
    }
    const rect = stage.getBoundingClientRect();
    w = Math.max(1, Math.round(rect.width));
    h = Math.max(1, Math.round(rect.height));
    if (dashboardCanvas.width !== w) dashboardCanvas.width = w;
    if (dashboardCanvas.height !== h) dashboardCanvas.height = h;
    c = dashboardCanvas.getContext("2d");
    c?.clearRect(0, 0, w, h);
  }
  if (!c || !w || !h) return false;

  let drawn = false;
  for (const panel of hud.panels) {
    if (!panel.visible) continue;
    const rect = computePanelRect(panel, w, h, output);
    drawPanel(c, panel, rect, snapshot.boardState ?? {}, now);
    drawn = true;
  }
  return drawn;
}

const api = {
  setSnapshot(next) {
    snapshot = next ?? null;
  },
  isHudActive,
  drawProjectorHud,
};

if (typeof window !== "undefined") {
  window.TT_BEAMER_PLATFORM_HUD = api;
}

export default api;
export { isHudActive, drawProjectorHud };
