// Declarative Tabletop HUD & Board-State domain (Step 3).
// Pure ES module shared by server.mjs, browser HUD renderer, and tests.
// Generalizes the projected black-background HUD pattern into reusable, no-code
// widgets (counter, stepper, timer, card, status-grid, trigger-pad) driven by a
// synchronized key-value boardState with optional animation/sound/layer triggers.

export const HUD_WIDGET_KINDS = Object.freeze([
  "counter",
  "stepper",
  "timer",
  "card",
  "status-grid",
  "trigger-pad",
]);

export const HUD_SIDES = Object.freeze(["left", "right", "top", "bottom", "free"]);
export const STATE_TRIGGER_OPS = Object.freeze(["eq", "neq", "gte", "lte", "changed"]);

function clamp(v, min, max, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function safeId(v, fallback) {
  const clean = typeof v === "string" ? v.trim() : "";
  return /^[\w.-]{1,64}$/.test(clean) ? clean : fallback;
}

function safeColor(v, fallback = "#38bdf8") {
  if (typeof v !== "string") return fallback;
  const t = v.trim();
  return /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(t) ? t : fallback;
}

export function normalizeHudWidget(raw, index = 0) {
  if (!raw || typeof raw !== "object") return null;
  const kind = HUD_WIDGET_KINDS.includes(raw.kind) ? raw.kind : "counter";
  const id = safeId(raw.id, `widget-${index + 1}`);
  const label = String(raw.label || id).trim().slice(0, 64) || id;
  const stateKey = safeId(raw.stateKey, id);
  const color = safeColor(raw.color, "#38bdf8");
  const base = { id, kind, label, stateKey, color };

  if (kind === "counter") {
    return {
      ...base,
      min: clamp(raw.min, -9999, 9999, 0),
      max: clamp(raw.max, -9999, 9999, 999),
      step: clamp(raw.step, 0.1, 100, 1),
      suffix: typeof raw.suffix === "string" ? raw.suffix.slice(0, 16) : "",
    };
  }
  if (kind === "stepper") {
    const steps = Array.isArray(raw.steps)
      ? raw.steps.map(s => String(s || "").trim().slice(0, 32)).filter(Boolean).slice(0, 12)
      : ["Phase 1", "Phase 2", "Phase 3"];
    return { ...base, steps: steps.length ? steps : ["Phase 1"] };
  }
  if (kind === "timer") {
    const mode = ["countdown", "stopwatch", "chess-clock"].includes(raw.mode) ? raw.mode : "countdown";
    return { ...base, mode, durationSec: clamp(raw.durationSec, 10, 86400, 1800) };
  }
  if (kind === "card") {
    return {
      ...base,
      imageStateKey: typeof raw.imageStateKey === "string" ? safeId(raw.imageStateKey, "") : "",
      scanSlot: raw.scanSlot && typeof raw.scanSlot === "object"
        ? { enabled: raw.scanSlot.enabled === true, slotCount: Math.round(clamp(raw.scanSlot.slotCount, 1, 4, 2)) }
        : { enabled: false, slotCount: 1 },
    };
  }
  if (kind === "status-grid") {
    const items = Array.isArray(raw.items)
      ? raw.items.slice(0, 24).map((item, i) => ({
        id: safeId(item?.id, `item-${i + 1}`),
        label: String(item?.label || `Item ${i + 1}`).trim().slice(0, 32),
        stateKey: typeof item?.stateKey === "string" ? safeId(item.stateKey, "") : "",
        color: safeColor(item?.color, color),
      }))
      : [];
    return { ...base, items };
  }
  // trigger-pad
  return {
    ...base,
    actionId: safeId(raw.actionId, "trigger"),
    markerColor: safeColor(raw.markerColor, "#ef4444"),
    hint: typeof raw.hint === "string" ? raw.hint.trim().slice(0, 80) : "Place token to trigger",
  };
}

export function normalizeHudPanel(raw, index = 0) {
  if (!raw || typeof raw !== "object") return null;
  const id = safeId(raw.id, `hud-${index + 1}`);
  const side = HUD_SIDES.includes(raw.side) ? raw.side : "left";
  const widgets = [];
  const seen = new Set();
  for (let i = 0; i < (Array.isArray(raw.widgets) ? raw.widgets.length : 0); i++) {
    const w = normalizeHudWidget(raw.widgets[i], i);
    if (!w || seen.has(w.id)) continue;
    seen.add(w.id);
    widgets.push(w);
    if (widgets.length >= 24) break;
  }
  return {
    id,
    title: String(raw.title || id).trim().slice(0, 64) || "Tabletop HUD",
    side,
    visible: raw.visible !== false,
    offsetX: clamp(raw.offsetX, -1.5, 2.5, side === "right" ? 1.03 : side === "left" ? -0.31 : 0.05),
    offsetY: clamp(raw.offsetY, -1.5, 2.5, side === "bottom" ? 1.03 : side === "top" ? -0.24 : 0.04),
    width: clamp(raw.width, 0.08, 1.5, side === "top" || side === "bottom" ? 0.9 : 0.28),
    height: clamp(raw.height, 0.08, 1.5, side === "top" || side === "bottom" ? 0.2 : 0.92),
    accentColor: safeColor(raw.accentColor, "#38bdf8"),
    backgroundOpacity: clamp(raw.backgroundOpacity, 0, 1, 0.94),
    widgets,
  };
}

export function normalizeHudConfig(raw) {
  if (!raw || typeof raw !== "object") return { enabled: false, panels: [] };
  const seen = new Set();
  const panels = [];
  for (let i = 0; i < (Array.isArray(raw.panels) ? raw.panels.length : 0); i++) {
    const p = normalizeHudPanel(raw.panels[i], i);
    if (!p || seen.has(p.id)) continue;
    seen.add(p.id);
    panels.push(p);
    if (panels.length >= 8) break;
  }
  return {
    enabled: raw.enabled === true && panels.length > 0,
    panels,
  };
}

export function normalizeStateTrigger(raw, index = 0) {
  if (!raw || typeof raw !== "object") return null;
  const stateKey = safeId(raw.stateKey, "");
  if (!stateKey) return null;
  const op = STATE_TRIGGER_OPS.includes(raw.op) ? raw.op : "eq";
  const actionKind = ["start-animation", "play-sound", "set-layer-preset", "speak", "extension-action"].includes(raw.action?.kind)
    ? raw.action.kind : null;
  if (!actionKind) return null;
  return {
    id: safeId(raw.id, `trigger-${index + 1}`),
    stateKey,
    op,
    value: raw.value ?? null,
    once: raw.once === true,
    action: {
      kind: actionKind,
      ...(typeof raw.action.animationType === "string" ? { animationType: raw.action.animationType.slice(0, 80) } : {}),
      ...(typeof raw.action.roomId === "string" ? { roomId: raw.action.roomId.slice(0, 64) } : {}),
      ...(typeof raw.action.soundAssetRef === "string" ? { soundAssetRef: raw.action.soundAssetRef.slice(0, 200) } : {}),
      ...(typeof raw.action.presetId === "string" ? { presetId: raw.action.presetId.slice(0, 64) } : {}),
      ...(typeof raw.action.text === "string" ? { text: raw.action.text.slice(0, 280) } : {}),
      ...(typeof raw.action.extensionId === "string" ? { extensionId: raw.action.extensionId.slice(0, 64) } : {}),
      ...(typeof raw.action.extensionAction === "string" ? { extensionAction: raw.action.extensionAction.slice(0, 64) } : {}),
    },
  };
}

export function normalizeBoardState(raw) {
  if (!raw || typeof raw !== "object") return {};
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!/^[\w.-]{1,64}$/.test(key)) continue;
    if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      out[key] = typeof value === "string" ? value.slice(0, 2000) : value;
    } else if (typeof value === "object") {
      // Allow structured values like timers, rosters, objective summaries (depth-safe clone via JSON).
      try {
        const serialized = JSON.stringify(value);
        if (serialized.length <= 250_000) out[key] = JSON.parse(serialized);
      } catch { /* ignore unserializable */ }
    }
  }
  return out;
}

export function applyBoardStatePatch(currentState, patch) {
  const next = { ...(currentState ?? {}) };
  if (!patch || typeof patch !== "object") return next;
  for (const [key, value] of Object.entries(patch)) {
    if (!/^[\w.-]{1,64}$/.test(key)) continue;
    if (value === undefined) {
      delete next[key];
    } else if (value && typeof value === "object" && value.$delta !== undefined && Number.isFinite(Number(value.$delta))) {
      const prev = Number(next[key]) || 0;
      const min = Number.isFinite(Number(value.min)) ? Number(value.min) : -Infinity;
      const max = Number.isFinite(Number(value.max)) ? Number(value.max) : Infinity;
      next[key] = Math.min(max, Math.max(min, prev + Number(value.$delta)));
    } else {
      next[key] = value;
    }
  }
  return next;
}

// Evaluate state triggers when transitioning prevState -> nextState.
export function evaluateStateTriggers(prevState, nextState, triggers = [], firedOnceIds = new Set()) {
  const matched = [];
  for (let i = 0; i < triggers.length; i++) {
    const trig = normalizeStateTrigger(triggers[i], i);
    if (!trig) continue;
    if (trig.once && firedOnceIds.has(trig.id)) continue;
    const prev = prevState?.[trig.stateKey];
    const curr = nextState?.[trig.stateKey];
    if (curr === prev) continue;
    let fires = false;
    if (trig.op === "changed") fires = true;
    else if (trig.op === "eq") fires = curr === trig.value || String(curr) === String(trig.value);
    else if (trig.op === "neq") fires = curr !== trig.value;
    else if (trig.op === "gte") fires = Number.isFinite(Number(curr)) && Number(curr) >= Number(trig.value);
    else if (trig.op === "lte") fires = Number.isFinite(Number(curr)) && Number(curr) <= Number(trig.value);
    if (fires) {
      matched.push(trig);
      if (trig.once) firedOnceIds.add(trig.id);
    }
  }
  return matched;
}

// Generic starter HUD templates that any user can drop onto any board and customize.
export const HUD_PRESETS = Object.freeze({
  "wargame-match": Object.freeze({
    id: "wargame-match",
    label: "Wargame Match HUD (Round / Phases / VP / CP / Mission)",
    config: {
      enabled: true,
      panels: [
        {
          id: "command-hud",
          title: "BATTLE COMMAND",
          side: "left",
          offsetX: -0.29,
          offsetY: 0.04,
          width: 0.26,
          height: 0.92,
          accentColor: "#38bdf8",
          widgets: [
            { id: "round", kind: "counter", label: "Battle Round", stateKey: "round", min: 1, max: 10, step: 1, color: "#f59e0b" },
            { id: "phase", kind: "stepper", label: "Phase", stateKey: "phaseIndex", steps: ["Command", "Movement", "Shooting", "Charge", "Fight"], color: "#38bdf8" },
            { id: "vp-a", kind: "counter", label: "Player A · VP", stateKey: "vpA", min: 0, max: 200, step: 1, color: "#38bdf8" },
            { id: "vp-b", kind: "counter", label: "Player B · VP", stateKey: "vpB", min: 0, max: 200, step: 1, color: "#f43f5e" },
            { id: "cp-a", kind: "counter", label: "Player A · CP", stateKey: "cpA", min: 0, max: 50, step: 1, color: "#0ea5e9" },
            { id: "cp-b", kind: "counter", label: "Player B · CP", stateKey: "cpB", min: 0, max: 50, step: 1, color: "#fb7185" },
            { id: "timer", kind: "timer", label: "Turn Clock", stateKey: "turnTimer", mode: "countdown", durationSec: 1200, color: "#22c55e" },
            { id: "mission", kind: "card", label: "Active Mission / Orders", stateKey: "missionText", color: "#f59e0b" },
          ],
        },
      ],
    },
    initialBoardState: {
      round: 1,
      phaseIndex: 0,
      vpA: 0,
      vpB: 0,
      cpA: 1,
      cpB: 1,
      missionText: "Hold Objectives · Round 1",
    },
  }),
  "alternating-skirmish": Object.freeze({
    id: "alternating-skirmish",
    label: "Alternating Activation HUD (OPR / Kill Team / Skirmish)",
    config: {
      enabled: true,
      panels: [
        {
          id: "skirmish-hud",
          title: "SKIRMISH TRACKER",
          side: "left",
          offsetX: -0.28,
          offsetY: 0.05,
          width: 0.25,
          height: 0.9,
          accentColor: "#22c55e",
          widgets: [
            { id: "round", kind: "counter", label: "Round", stateKey: "round", min: 1, max: 6, step: 1, color: "#f59e0b" },
            { id: "activation", kind: "stepper", label: "Activation", stateKey: "activeSideIndex", steps: ["Player A", "Player B"], color: "#22c55e" },
            { id: "vp-a", kind: "counter", label: "Score A", stateKey: "vpA", min: 0, max: 99, step: 1, color: "#38bdf8" },
            { id: "vp-b", kind: "counter", label: "Score B", stateKey: "vpB", min: 0, max: 99, step: 1, color: "#f43f5e" },
            { id: "mission", kind: "card", label: "Orders / Event", stateKey: "missionText", color: "#22c55e" },
            { id: "trigger", kind: "trigger-pad", label: "AI / Event Pad", stateKey: "triggerPad", actionId: "next-turn", markerColor: "#ef4444", hint: "Drop token for next AI activation" },
          ],
        },
      ],
    },
    initialBoardState: {
      round: 1,
      activeSideIndex: 0,
      vpA: 0,
      vpB: 0,
      missionText: "Alternating Activations · 4 Rounds",
    },
  }),
  "generic-boardgame": Object.freeze({
    id: "generic-boardgame",
    label: "Generic Boardgame / RPG HUD (Round / Trackers / Event Card)",
    config: {
      enabled: true,
      panels: [
        {
          id: "table-hud",
          title: "TABLE STATUS",
          side: "right",
          offsetX: 1.03,
          offsetY: 0.05,
          width: 0.25,
          height: 0.9,
          accentColor: "#a855f7",
          widgets: [
            { id: "round", kind: "counter", label: "Round / Turn", stateKey: "round", min: 1, max: 99, step: 1, color: "#a855f7" },
            { id: "threat", kind: "counter", label: "Threat / Tension", stateKey: "threat", min: 0, max: 20, step: 1, color: "#ef4444" },
            { id: "timer", kind: "timer", label: "Timer", stateKey: "timer", mode: "stopwatch", durationSec: 3600, color: "#38bdf8" },
            { id: "event", kind: "card", label: "Active Event", stateKey: "eventText", scanSlot: { enabled: true, slotCount: 1 }, color: "#f59e0b" },
          ],
        },
      ],
    },
    initialBoardState: {
      round: 1,
      threat: 0,
      eventText: "Ready",
    },
  }),
});

if (typeof window !== "undefined") {
  window.TT_BEAMER_PLATFORM_HUD_DOMAIN = {
    HUD_WIDGET_KINDS,
    HUD_SIDES,
    STATE_TRIGGER_OPS,
    HUD_PRESETS,
    normalizeHudWidget,
    normalizeHudPanel,
    normalizeHudConfig,
    normalizeStateTrigger,
    normalizeBoardState,
    applyBoardStatePatch,
    evaluateStateTriggers,
  };
}
