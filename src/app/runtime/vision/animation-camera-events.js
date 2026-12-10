import { createGameObserver } from "./game-observer.js";
import { jumpAbortSettings } from "../../lib/domain/effect-sequence.js";

const scopes = ["room", "inside", "outside"];
const tracks = new Set(["round", "self-destruct"]);
const freshMs = 8000;
const identifier = value => typeof value === "string" && /^[\w.-]{1,80}$/.test(value);
const bounded = (value, min, max, fallback) => Number.isInteger(value) ? Math.min(max, Math.max(min, value)) : fallback;

export function isTrackEvent(mode) {
  return mode === "track-entry" || mode === "track-hold";
}

export function isHeldEvent(mode) {
  return mode === "track-hold" || mode === "hold";
}

export const animationEventKey = (scope, animationId) => JSON.stringify([scope, animationId]);

export function animationGateOpen(rule, startedAnimations) {
  if (!rule.animationGate) return true;
  const { scope, animationId, timing } = rule.animationGate;
  return startedAnimations.has(animationEventKey(scope, animationId)) === (timing === "after-start");
}

// Modular fallback track geometry for boards whose saved JSON predates an
// explicit `board.cameraTracks` entry. Boards can override or declare their own
// `cameraTracks.timeTrack` directly in `config/boards/<board>.json`.
const DEFAULT_BOARD_TRACKS = new Map([
  ["nemesis-lockdown-b", {
    label: "Time Track",
    axis: "x",
    crossCenter: 0.044,
    crossBand: 0.098,
    maxAxisDelta: 0.017,
    endMargin: 0.042,
    // Calibrated 15..0 slot centers on nemesis-lockdown-b-hd.png (u-axis).
    slots: [
      [15, 0.449], [14, 0.480], [13, 0.511], [12, 0.542], [11, 0.574], [10, 0.605], [9, 0.636],
      [8, 0.673], [7, 0.704], [6, 0.736], [5, 0.767], [4, 0.799], [3, 0.830], [2, 0.861], [1, 0.892], [0, 0.923],
    ],
  }],
  ["nemesis-lockdown-a", {
    label: "Time Track",
    axis: "y",
    crossCenter: 0.030,
    crossBand: 0.082,
    maxAxisDelta: 0.025,
    endMargin: 0.055,
    // Calibrated 15..0 slot centers on nemesis-lockdown-a-hd.png (v-axis).
    slots: [
      [15, 0.826], [14, 0.780], [13, 0.733], [12, 0.687], [11, 0.640], [10, 0.594], [9, 0.547],
      [8, 0.491], [7, 0.445], [6, 0.398], [5, 0.351], [4, 0.305], [3, 0.258], [2, 0.212], [1, 0.165], [0, 0.119],
    ],
  }],
  ["nemesis-board-a", { label: "Time & Self-Destruct Track", bounds: { minX: 0.02, maxX: 0.99, minY: 0.89, maxY: 1.00 } }],
  ["nemesis-board-b", { label: "Time & Self-Destruct Track", bounds: { minX: 0.02, maxX: 0.99, minY: 0.89, maxY: 1.00 } }],
]);

export function resolveBoardTrack(board, boardId = board?.boardId ?? board?.id ?? null) {
  const configured = board?.cameraTracks?.timeTrack;
  if (configured && typeof configured === "object") return configured;
  return boardId ? (DEFAULT_BOARD_TRACKS.get(boardId) ?? null) : null;
}

export function hasTrackRegionForBoard(board, boardId = typeof board === "string" ? board : (board?.boardId ?? board?.id ?? null)) {
  const b = typeof board === "string" ? null : board;
  return Boolean(resolveBoardTrack(b, boardId));
}

export function isOnTrackRegion(trackOrBoard, point, boardId = null) {
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;
  const track = typeof trackOrBoard === "string"
    ? resolveBoardTrack(null, trackOrBoard)
    : (trackOrBoard && (Array.isArray(trackOrBoard.slots) || trackOrBoard.bounds)
        ? trackOrBoard
        : resolveBoardTrack(trackOrBoard, boardId));
  if (!track) return false;
  if (track.bounds && typeof track.bounds === "object") {
    const { minX = 0, maxX = 1, minY = 0, maxY = 1 } = track.bounds;
    return point.x >= minX && point.x <= maxX && point.y >= minY && point.y <= maxY;
  }
  if (!Array.isArray(track.slots) || !track.slots.length) return false;
  const along = track.axis === "x" ? point.x : point.y;
  const cross = track.axis === "x" ? point.y : point.x;
  if (cross < -0.02 || Math.abs(cross - track.crossCenter) > track.crossBand) return false;
  let minAlong = Infinity;
  let maxAlong = -Infinity;
  for (const [, center] of track.slots) {
    if (center < minAlong) minAlong = center;
    if (center > maxAlong) maxAlong = center;
  }
  const margin = track.endMargin ?? 0.04;
  return along >= minAlong - margin && along <= maxAlong + margin;
}

export function lockdownTrackSlotFor(boardOrId, point) {
  const track = typeof boardOrId === "string"
    ? resolveBoardTrack(null, boardOrId)
    : (boardOrId && Array.isArray(boardOrId.slots) ? boardOrId : resolveBoardTrack(boardOrId));
  if (!track || !Array.isArray(track.slots) || !point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
  const along = track.axis === "x" ? point.x : point.y;
  const cross = track.axis === "x" ? point.y : point.x;
  if (Math.abs(cross - track.crossCenter) > track.crossBand) return null;
  let bestSlot = null;
  let bestDist = Infinity;
  for (const [value, center] of track.slots) {
    const dist = Math.abs(along - center);
    if (dist < bestDist) {
      bestDist = dist;
      bestSlot = value;
    }
  }
  return bestDist <= track.maxAxisDelta ? bestSlot : null;
}

export function normalizeCameraEvent(input, scope) {
  if (!input || input.enabled === false || !Array.isArray(input.conditions) ||
      input.conditions.length < 1 || input.conditions.length > 8) return null;
  const conditions = input.conditions.map(entry => {
    if (entry?.kind === "track") {
      const limit = entry.track === "round" ? 15 : 6;
      if (!tracks.has(entry.track) || !(entry.value === null && entry.track === "self-destruct" ||
          Number.isInteger(entry.value) && entry.value >= 0 && entry.value <= limit)) return null;
      return { kind: "track", track: entry.track, value: entry.value,
        ...(entry.comparison === "not-equal" && { comparison: "not-equal" }) };
    }
    if (!identifier(entry?.modelId)) return null;
    const minConfidence = Number.isFinite(entry.minConfidence) ? Math.min(1, Math.max(0.25, entry.minConfidence)) : 0.8;
    const model = { modelId: entry.modelId, minConfidence };
    if (entry.kind === "replacement") {
      return identifier(entry.addedClass) && identifier(entry.removedClass) && entry.addedClass !== entry.removedClass
        ? { kind: entry.kind, ...model, addedClass: entry.addedClass, removedClass: entry.removedClass }
        : null;
    }
    if (entry.kind === "track-meet") {
      const targetClasses = Array.isArray(entry.targetClasses)
        ? [...new Set(entry.targetClasses.filter(identifier))]
        : (identifier(entry.targetClass) ? [entry.targetClass] : []);
      if (!identifier(entry.className) || !targetClasses.length || targetClasses.includes(entry.className)) return null;
      return { kind: "track-meet", ...model, className: entry.className, targetClasses };
    }
    if (!identifier(entry.className)) return null;
    if (entry.kind === "count") {
      const region = entry.region === "track" || entry.region === "rooms" ? entry.region : null;
      const roomIds = region === "rooms" && Array.isArray(entry.roomIds)
        ? [...new Set(entry.roomIds.filter(identifier))].slice(0, 64)
        : [];
      return {
        kind: entry.kind,
        ...model,
        className: entry.className,
        minCount: bounded(entry.minCount, 1, 200, 1),
        ...(region && { region }),
        ...(region === "rooms" && { roomIds }),
      };
    }
    return entry.kind === "presence" ? { kind: entry.kind, ...model, className: entry.className } : null;
  });
  if (conditions.some(entry => !entry)) return null;
  const mode = ["while", "entry", "track-entry", "track-hold", "hold"].includes(input.mode) ? input.mode : "once";
  const trackEvent = isTrackEvent(mode);
  const oneShot = mode === "once" || mode === "entry" || mode === "track-entry";
  const roomIds = scope === "room" && Array.isArray(input.roomIds)
    ? [...new Set(input.roomIds.filter(identifier))].slice(0, 64) : [];
  if (mode === "while" && (conditions.some(entry => entry.kind !== "presence") || scope !== "room")) return null;
  if (mode !== "while" && scope === "room" && !roomIds.length) return null;
  if ((mode === "once" || mode === "entry") && conditions.some(entry => entry.kind === "presence")) return null;
  if (trackEvent && conditions.some(entry => entry.kind !== "track")) return null;
  if (mode === "hold" && conditions.some(entry => entry.kind !== "count" && entry.kind !== "track-meet")) return null;
  const supportsPriority = oneShot || isHeldEvent(mode);
  const gate = mode === "while" ? input.animationGate : null;
  if (gate != null && (!scopes.includes(gate.scope) || !identifier(gate.animationId) ||
    !["before-start", "after-start"].includes(gate.timing))) return null;
  return {
    conditions, mode, roomIds,
    ...(gate && { animationGate: { scope: gate.scope, animationId: gate.animationId, timing: gate.timing } }),
    logic: (mode === "once" || mode === "entry" || mode === "hold" || mode === "while") && input.logic === "any" ? "any" : "all",
    frames: bounded(input.frames, 2, 20, 4),
    stableMs: bounded(input.stableMs, 0, 10000, 1400),
    windowMs: bounded(input.windowMs, 1000, 30000, 7000),
    durationMs: mode === "track-entry" || mode === "entry" || (mode === "once" && Number.isInteger(input.durationMs))
      ? bounded(input.durationMs, 1000, 60000, 6000) : null,
    delayMs: mode !== "while" && scope === "room" ? bounded(input.delayMs, 0, 60000, 0) : 0,
    ...(scope === "room" && identifier(input.replacesAnimationId) && { replacesAnimationId: input.replacesAnimationId }),
    ...(supportsPriority && identifier(input.exclusiveGroup) && { exclusiveGroup: input.exclusiveGroup }),
    ...(supportsPriority && { priority: bounded(input.priority, 0, 99, 0),
      suppressOthers: scope !== "room" && input.suppressOthers === true }),
  };
}

export function cameraAnimationEvents(board) {
  return scopes.flatMap(scope => (board[scope + "Fx"]?.animations ?? []).flatMap(definition => {
    const rule = normalizeCameraEvent(definition.cameraEvent, scope);
    const gate = rule?.animationGate;
    if (gate && ((gate.scope === scope && gate.animationId === definition.id) ||
      !board[gate.scope + "Fx"]?.animations?.some(item => item.id === gate.animationId))) return [];
    return rule ? [{ definition, rule, scope }] : [];
  }));
}

export function eventConditionClasses(condition) {
  if (condition.kind === "track") return [];
  if (condition.kind === "track-meet") return [condition.className, ...condition.targetClasses];
  return condition.kind === "replacement" ? [condition.addedClass, condition.removedClass] : [condition.className];
}

function overlap([x, y, w, h], [a, b, c, d]) {
  return Math.max(0, Math.min(x + w, a + c) - Math.max(x, a)) *
    Math.max(0, Math.min(y + h, b + d) - Math.max(y, b));
}

function covers([x, y, w, h], [a, b, c, d]) {
  const edgeTolerance = 0.003;
  return a >= x - edgeTolerance && b >= y - edgeTolerance
    && a + c <= x + w + edgeTolerance && b + d <= y + h + edgeTolerance;
}

function samePosition(a, b) {
  return overlap(a, b) >= 0.58 * Math.max(a[2] * a[3], b[2] * b[3]);
}

function pickObjects(frame, kind, threshold) {
  const picked = [];
  for (const item of frame.objects.filter(item => item.kind === kind && item.confidence >= threshold)
    .sort((a, b) => b.confidence - a.confidence)) {
    if (!picked.some(other => samePosition(item.box, other.box))) picked.push(item);
  }
  return picked;
}

function contains(polygon, [x, y]) {
  let inside = false;
  for (const [i, a] of polygon.entries()) {
    const b = polygon[(i + 1) % polygon.length];
    if ((a.y > y) !== (b.y > y) && x < (b.x - a.x) * (y - a.y) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

function zoneFor(zones, item) {
  const matches = zones.filter(zone => !zone.corridor && contains(zone.polygon, item.anchor));
  return matches.length === 1 ? matches[0].id : null;
}

function byZone(items, zones) {
  const counts = new Map();
  for (const item of items) {
    const zone = zoneFor(zones, item);
    if (zone) counts.set(zone, (counts.get(zone) ?? 0) + 1);
  }
  return counts;
}

function confirm(rule) {
  let lastKey, startedAt, frames;
  return (key, time) => {
    if (key !== lastKey) {
      lastKey = key;
      startedAt = time;
      frames = 0;
    }
    return ++frames >= rule.frames && time - startedAt >= rule.stableMs;
  };
}

function followReplacement(condition, rule, zones) {
  const { removedClass, addedClass, minConfidence } = condition;
  const confirmCounts = confirm(rule);
  const occluders = new Set(["hand", "alien", "larva", "character", "door", "dice", "damage-cube", removedClass]);
  let accepted, loss, gain, candidateAdditions = [];
  return (frame, time) => {
    const coverage = frame.coverage ?? [0, 0, 1, 1];
    const current = {
      crew: pickObjects(frame, removedClass, minConfidence),
      additions: pickObjects(frame, addedClass, minConfidence),
    };
    if (accepted && current.crew.length < accepted.crew.length) {
      const missing = accepted.crew.filter(piece => !current.crew.some(item => samePosition(item.box, piece.box)));
      const obscured = missing.some(({ box }) => !covers(coverage, box) || frame.objects.some(item =>
        item.kind !== addedClass && occluders.has(item.kind) && item.confidence >= 0.24 &&
        (item.kind !== removedClass || item.confidence < minConfidence) &&
        overlap(item.box, box) >= 0.26 * box[2] * box[3]));
      if (obscured) {
        confirmCounts("obscured", time);
        return false;
      }
    }
    const newPositions = accepted && current.additions.length > accepted.additions.length
      ? current.additions.filter(item => !accepted.additions.some(known => samePosition(item.box, known.box))) : [];
    if (newPositions.length && !newPositions.some(item => candidateAdditions.some(previous => samePosition(item.box, previous.box)))) {
      confirmCounts("new-position", time);
    }
    candidateAdditions = newPositions;
    if (!confirmCounts(`${current.crew.length}/${current.additions.length}`, time)) return false;
    if (accepted) {
      if (current.crew.length < accepted.crew.length) {
        const previous = byZone(accepted.crew, zones);
        const remaining = byZone(current.crew, zones);
        loss = { time, count: accepted.crew.length,
          zones: [...previous].filter(([id, count]) => (remaining.get(id) ?? 0) < count).map(([id]) => id) };
      }
      if (current.additions.length > accepted.additions.length) {
        const previous = byZone(accepted.additions, zones);
        const placed = byZone(current.additions, zones);
        gain = { time, count: accepted.additions.length,
          zones: [...placed].filter(([id, count]) => count > (previous.get(id) ?? 0)).map(([id]) => id) };
      }
    }
    accepted = current;
    if (loss && (time - loss.time > rule.windowMs || current.crew.length >= loss.count)) loss = null;
    if (gain && (time - gain.time > rule.windowMs || current.additions.length <= gain.count)) gain = null;
    return Boolean(loss && gain && loss.zones.some(id => gain.zones.includes(id)));
  };
}

function followTrackMeet(condition, rule, board, boardId, boardAt) {
  const stable = confirm(rule);
  const targetSeenCount = new Map();
  const targetMissCount = new Map();
  const confirmedTargets = new Set();
  const coveredSlots = new Set();
  const trackDef = resolveBoardTrack(board, boardId);

  const slotOf = item => {
    if (!boardAt || !Array.isArray(trackDef?.slots)) return null;
    const pt = boardAt(item.anchor);
    return lockdownTrackSlotFor(trackDef, pt);
  };

  const boxesClose = (a, b) => {
    if (overlap(a, b) > 0) return true;
    const ax = a[0] + a[2] / 2, ay = a[1] + a[3] / 2;
    const bx = b[0] + b[2] / 2, by = b[1] + b[3] / 2;
    const size = Math.max(a[2], a[3], b[2], b[3], 0.01);
    return Math.hypot(ax - bx, ay - by) <= size * 1.45;
  };

  return (frame, time) => {
    const runners = pickObjects(frame, condition.className, condition.minConfidence);
    const targets = condition.targetClasses.flatMap(kind => pickObjects(frame, kind, condition.minConfidence));

    const hasTrackLayout = Boolean(boardAt && Array.isArray(trackDef?.slots));
    let met = false;

    if (hasTrackLayout) {
      const runnerSlots = new Set(runners.map(slotOf).filter(Number.isInteger));
      const weakRunnerSlots = new Set(
        pickObjects(frame, condition.className, Math.min(condition.minConfidence, 0.25))
          .map(slotOf)
          .filter(Number.isInteger),
      );
      const targetSlots = new Set(targets.map(slotOf).filter(Number.isInteger));
      const directSlots = new Set();

      // 1. Direct co-location on the same Time Track slot (e.g. placed underneath, beside, or partially stacked!).
      for (const slot of runnerSlots) {
        if (targetSlots.has(slot)) {
          met = true;
          directSlots.add(slot);
        }
      }

      // If runner and target are both directly visible on the same slot, runner is NOT hiding target there.
      // Clear vertical-cover memory on that slot so removing the target while leaving runner stops the event!
      for (const slot of directSlots) {
        confirmedTargets.delete(slot);
        coveredSlots.delete(slot);
        targetSeenCount.delete(slot);
        targetMissCount.delete(slot);
      }

      // 2. Track stably confirmed target slots so a full vertical cover (runner placed squarely atop target) still triggers!
      for (const slot of targetSlots) {
        if (directSlots.has(slot)) continue;
        targetMissCount.set(slot, 0);
        coveredSlots.delete(slot);
        const seen = (targetSeenCount.get(slot) ?? 0) + 1;
        targetSeenCount.set(slot, seen);
        if (seen >= 3) confirmedTargets.add(slot);
      }
      for (const slot of [...confirmedTargets]) {
        if (targetSlots.has(slot)) continue;
        if (runnerSlots.has(slot)) {
          // Runner is sitting directly on a previously confirmed target slot (and target isn't seen elsewhere).
          if (targetSlots.size === 0) {
            coveredSlots.add(slot);
            targetMissCount.set(slot, 0);
            met = true;
          } else {
            confirmedTargets.delete(slot);
            coveredSlots.delete(slot);
            targetSeenCount.delete(slot);
            targetMissCount.delete(slot);
          }
        } else if (coveredSlots.has(slot)) {
          // Once vertical cover engaged, lifting the runner off this slot (no runner even at weak confidence,
          // e.g. hand removing the hidden token underneath) clears the cover so empty-slot re-placement stops cleanly.
          if (!weakRunnerSlots.has(slot)) {
            confirmedTargets.delete(slot);
            coveredSlots.delete(slot);
            targetSeenCount.delete(slot);
            targetMissCount.delete(slot);
          }
        } else {
          // Target is absent AND runner is not covering it -> forget after 2 clear frames so removals never false-trigger!
          const miss = (targetMissCount.get(slot) ?? 0) + 1;
          targetMissCount.set(slot, miss);
          if (miss >= 2) {
            confirmedTargets.delete(slot);
            targetSeenCount.delete(slot);
            targetMissCount.delete(slot);
          }
        }
      }
    } else {
      met = runners.some(runner => targets.some(target => boxesClose(runner.box, target.box)));
    }

    return stable(met, time) ? met : null;
  };
}

function followCondition(condition, rule, zones, { board = null, boardId = null, boardAt = null } = {}) {
  if (condition.kind === "replacement") return followReplacement(condition, rule, zones);
  if (condition.kind === "track-meet") return followTrackMeet(condition, rule, board, boardId, boardAt);
  if (condition.kind === "count") {
    const stable = confirm(rule);
    const trackDef = condition.region === "track" ? resolveBoardTrack(board, boardId) : null;
    const allowedRoomIds = condition.region === "rooms" ? new Set(condition.roomIds ?? []) : null;
    const regionZones = allowedRoomIds
      ? (zones ?? []).filter(zone => allowedRoomIds.has(zone.id) && Array.isArray(zone.polygon) && zone.polygon.length >= 3)
      : null;
    return (frame, time) => {
      let items = pickObjects(frame, condition.className, condition.minConfidence);
      if (condition.region === "track" && boardAt && trackDef) {
        items = items.filter(item => isOnTrackRegion(trackDef, boardAt(item.anchor)));
      } else if (condition.region === "rooms") {
        items = regionZones?.length
          ? items.filter(item => regionZones.some(zone => contains(zone.polygon, item.anchor)))
          : [];
      }
      const reached = items.length >= condition.minCount;
      return stable(reached, time) ? reached : null;
    };
  }
  if (condition.kind === "presence") {
    const observer = createGameObserver({ zones, effects: { [condition.className]: {} }, slots: [] }, {
      kinds: [condition.className], minConfidence: condition.minConfidence,
      clearConfirmation: { frames: rule.frames, duration: rule.stableMs },
    });
    const visibility = new Map();
    const active = new Set();
    return (frame, time) => {
      const { effects, confirmedRemovals } = observer.observe(frame);
      for (const effect of effects) {
        const id = effect.roomId;
        if (!visibility.has(id)) visibility.set(id, confirm(rule));
        if (effect.status === "visible" && visibility.get(id)(true, time)) active.add(id);
        if (effect.status !== "visible") visibility.get(id)(false, time);
        if (effect.status === "removed") active.delete(id);
      }
      const seen = new Set(frame.objects.filter(item => item.kind === condition.className && item.confidence >= .25)
        .map(item => zoneFor(zones, item)));
      return { visible: new Set(active), removed: new Set(confirmedRemovals.map(removal => removal.zoneId)),
        seen, coverage: frame.coverage ?? [0, 0, 1, 1] };
    };
  }
  return null;
}

export function createCameraEventBindings(board, zones, existingTargets = [], options = {}) {
  const context = { board: board ?? null, boardId: board?.boardId ?? board?.id ?? null, boardAt: options?.boardAt ?? null };
  let startedAnimations = new Set();
  const entries = cameraAnimationEvents(board).map(entry => ({
    ...entry, fired: false, pending: new Set(), misses: new Map(),
    jumpAbort: jumpAbortSettings(entry.definition.sequence),
    abortedJump: existingTargets.some(target => target.animationId === entry.definition.id && target.scope === entry.scope &&
      target.abortedJump === true),
    active: new Set(existingTargets.filter(target => target.animationId === entry.definition.id && target.scope === entry.scope)
      .map(target => target.roomId)),
    states: entry.rule.conditions.map(condition => ({
      condition, observe: followCondition(condition, entry.rule, zones, context), value: null, time: -Infinity,
    })),
  }));
  function actionsFor(entry, time) {
    if (entry.fired || entry.pending.has(null)) return [];
    const output = (action, roomId) => {
      entry.pending.add(roomId);
      return { scope: entry.scope, animationId: entry.definition.id, roomId, action, event: true };
    };
    if (entry.rule.mode === "while") {
      const observations = entry.states.map(state => time - state.time <= freshMs ? state.value : null);
      const any = entry.rule.logic === "any";
      const gateOpen = animationGateOpen(entry.rule, startedAnimations);
      const allowsRoom = id => gateOpen && (!entry.rule.roomIds.length || entry.rule.roomIds.includes(id));
      const rooms = [...new Set(observations.flatMap(value => value ? [...value.visible] : []))];
      const next = new Set(rooms.filter(id => allowsRoom(id) && (any || observations.every(value => value?.visible.has(id)))));
      return [
        ...[...next].filter(id => id && !entry.active.has(id) && !entry.pending.has(id)).map(id => output("start", id)),
        ...[...entry.active].flatMap(id => {
          if (entry.pending.has(id)) return [];
          if (!allowsRoom(id)) return [output("stop", id)];
          const zone = zones.find(item => item.id === id);
          const absent = value => {
            if (!value || value.visible.has(id) || value.seen.has(id)) return false;
            const [x, y, w, h] = value.coverage;
            return zone?.polygon.some(point => point.x >= x && point.y >= y && point.x <= x + w && point.y <= y + h);
          };
          const removed = value => value?.removed.has(id);
          if (any ? observations.every(removed) : observations.some(removed)) return [output("stop", id)];
          if (next.has(id) || !(any ? observations.every(absent) : observations.some(absent))) {
            entry.misses.delete(id);
            return [];
          }
          if (!entry.misses.has(id)) entry.misses.set(id, confirm(entry.rule));
          return entry.misses.get(id)(true, time) ? [output("stop", id)] : [];
        }),
      ];
    }
    const matches = state => state.value === true && time - state.time <= freshMs;
    if ((isHeldEvent(entry.rule.mode) || entry.rule.mode === "entry") && entry.active.has(null)) {
      const misses = state => state.value === false && time - state.time <= freshMs;
      const off = entry.rule.logic === "all" ? entry.states.some(misses) : entry.states.every(misses);
      return off ? [output("stop", null)] : [];
    }
    if (isTrackEvent(entry.rule.mode)) {
      const [primary] = entry.states;
      if (entry.active.has(null)) {
        return primary.value === false && time === primary.time ? [output("stop", null)] : [];
      }
      if (primary.time !== time || primary.value !== true) return [];
    }
    const ready = entry.rule.logic === "all" ? entry.states.every(matches) : entry.states.some(matches);
    return ready ? [output("start", null)] : [];
  }

  return {
    syncStartedAnimations(keys) {
      startedAnimations = new Set(keys);
    },
    syncTrackTargets(targets) {
      for (const entry of entries) {
        if ((!isTrackEvent(entry.rule.mode) && entry.rule.mode !== "entry") || entry.pending.has(null)) continue;
        const active = targets.find(target => target.scope === entry.scope &&
          target.animationId === entry.definition.id && target.roomId === null);
        if (active) entry.active.add(null);
        else entry.active.delete(null);
        entry.abortedJump = active?.abortedJump === true;
      }
    },
    observeModel(modelId, frame, { suppressingPresentationOnly = false } = {}) {
      const time = Number(frame.frameId.split("-")[0]);
      return entries.flatMap(entry => {
        if (suppressingPresentationOnly && entry.rule.suppressOthers !== true) return [];
        let updated = false;
        for (const state of entry.states) {
          if (state.condition.modelId !== modelId || !eventConditionClasses(state.condition).every(kind => frame.classes.includes(kind))) continue;
          if (time - state.time > freshMs) state.observe = followCondition(state.condition, entry.rule, zones, context);
          state.value = state.observe(frame, time);
          state.time = time;
          updated = true;
        }
        return updated ? actionsFor(entry, time) : [];
      });
    },
    observeTracks(readings, frameId) {
      const time = Number(frameId.split("-")[0]);
      const round = readings.find(item => item.kind === "round" && item.status === "confirmed")?.value;
      return entries.flatMap(entry => {
        let updated = false;
        for (const state of entry.states) {
          if (state.condition.kind !== "track") continue;
          const reading = readings.find(item => item.kind === state.condition.track);
          if (["confirmed", "inactive"].includes(reading?.status)) {
            const equal = reading.value === state.condition.value;
            state.value = state.condition.comparison === "not-equal" ? !equal : equal;
          } else {
            state.value = null;
          }
          state.time = time;
          updated = true;
        }
        if (!updated) return [];
        const actions = actionsFor(entry, time);
        if (!entry.jumpAbort || !Number.isInteger(round) || round !== entry.jumpAbort.roundValue) return actions;
        if (!actions.length && entry.rule.mode === "track-hold" && entry.active.has(null) &&
            !entry.abortedJump && !entry.pending.has(null) && entry.states.every(state => state.value === true)) {
          entry.pending.add(null);
          actions.push({ scope: entry.scope, animationId: entry.definition.id, roomId: null, action: "start", event: true });
        }
        return actions.map(action => action.action === "start" ? { ...action, abortRound: round } : action);
      });
    },
    acknowledge(action, applied) {
      const entry = entries.find(candidate => candidate.scope === action.scope && candidate.definition.id === action.animationId);
      if (!entry) return;
      entry.pending.delete(action.roomId);
      if (!applied) return;
      if (entry.rule.mode === "once") entry.fired = true;
      else if (action.action === "start") {
        entry.active.add(action.roomId);
        if (Number.isInteger(action.abortRound)) entry.abortedJump = true;
      }
      else {
        entry.active.delete(action.roomId);
        entry.misses.delete(action.roomId);
        entry.abortedJump = false;
      }
    },
  };
}
