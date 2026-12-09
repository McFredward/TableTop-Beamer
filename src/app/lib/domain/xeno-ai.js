// Core domain logic for the optional Nemesis AI Xeno Player module.
// Implements official Awaken Realms Nemesis "Playing as an Intruder" rules (p. 27),
// adapted to be playable from Round 1 with configurable Event Phase & Card Choice modes.
// Pure ES module shared by server.mjs, runtime UI, and automated unit tests.

import {
  INTRUDER_ACTION_CARDS,
  INTRUDER_ACTION_CARD_BACK,
  getActionCard,
  getAttackCard,
  getEventCard,
} from "./xeno-ai-cards.js";
import {
  getBoardTopology,
  getLegalMovesFromRoom,
  getNeighborRooms,
  findCorridorBetween,
  isXenoAiSupportedBoard,
  normalizeRoomNumber,
} from "./xeno-ai-topology.js";

export const XENO_HAND_LIMIT = 4;
export const XENO_ROUND_DRAW_COUNT = 3;

export const EVENT_PHASE_MODES = Object.freeze([
  "official-p27",
  "bag-until-first-encounter",
  "always-bag-dev",
]);

export const CARD_CHOICE_MODES = Object.freeze([
  "camera-scan",
  "player-priority",
  "virtual-deck",
]);

export const DIFFICULTY_MODES = Object.freeze([
  "ruthless",
  "tactical",
  "cinematic",
]);

export const XENO_AI_HUD_BOUNDS = Object.freeze({
  minWidth: 0.14,
  maxWidth: 0.72,
  minHeight: 0.18,
  maxHeight: 0.90,
  minX: 0,
  maxX: 1,
  minY: 0,
  maxY: 1,
});

export const DEFAULT_XENO_AI_HUD_LAYOUT = Object.freeze({
  x: 0.018,
  y: 0.12,
  width: 0.25,
  height: 0.74,
  rotationDeg: 0,
  triggerPad: Object.freeze({
    x: 0.58,
    y: 0.73,
    width: 0.37,
    height: 0.23,
  }),
});

const clamp = (value, min, max, fallback) =>
  Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;

const wrapAngle = deg => (((Number(deg) || 0) % 360) + 540) % 360 - 180;

export function normalizeXenoAiHudLayout(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const width = clamp(Number(src.width), XENO_AI_HUD_BOUNDS.minWidth, XENO_AI_HUD_BOUNDS.maxWidth, DEFAULT_XENO_AI_HUD_LAYOUT.width);
  const height = clamp(Number(src.height), XENO_AI_HUD_BOUNDS.minHeight, XENO_AI_HUD_BOUNDS.maxHeight, DEFAULT_XENO_AI_HUD_LAYOUT.height);
  const x = clamp(Number(src.x), XENO_AI_HUD_BOUNDS.minX, Math.max(0, XENO_AI_HUD_BOUNDS.maxX - width), DEFAULT_XENO_AI_HUD_LAYOUT.x);
  const y = clamp(Number(src.y), XENO_AI_HUD_BOUNDS.minY, Math.max(0, XENO_AI_HUD_BOUNDS.maxY - height), DEFAULT_XENO_AI_HUD_LAYOUT.y);
  const rotationDeg = Math.round(wrapAngle(src.rotationDeg ?? 0) * 10) / 10;
  const rawPad = src.triggerPad && typeof src.triggerPad === "object" ? src.triggerPad : {};
  const padW = clamp(Number(rawPad.width), 0.15, 0.65, DEFAULT_XENO_AI_HUD_LAYOUT.triggerPad.width);
  const padH = clamp(Number(rawPad.height), 0.14, 0.55, DEFAULT_XENO_AI_HUD_LAYOUT.triggerPad.height);
  const padX = clamp(Number(rawPad.x), 0.02, Math.max(0.02, 0.98 - padW), DEFAULT_XENO_AI_HUD_LAYOUT.triggerPad.x);
  const padY = clamp(Number(rawPad.y), 0.02, Math.max(0.02, 0.98 - padH), DEFAULT_XENO_AI_HUD_LAYOUT.triggerPad.y);
  return {
    x,
    y,
    width,
    height,
    rotationDeg,
    triggerPad: { x: padX, y: padY, width: padW, height: padH },
  };
}

// Compute a bounded drag translation of the Xeno HUD inside normalized [0..1] projector space.
export function computeMovedXenoHudLayout(baseLayout, dxNorm, dyNorm) {
  const base = normalizeXenoAiHudLayout(baseLayout);
  const rawX = base.x + (Number(dxNorm) || 0);
  const rawY = base.y + (Number(dyNorm) || 0);
  const maxX = Math.max(0, XENO_AI_HUD_BOUNDS.maxX - base.width);
  const maxY = Math.max(0, XENO_AI_HUD_BOUNDS.maxY - base.height);
  const x = clamp(rawX, XENO_AI_HUD_BOUNDS.minX, maxX, base.x);
  const y = clamp(rawY, XENO_AI_HUD_BOUNDS.minY, maxY, base.y);
  return {
    layout: { ...base, x, y },
    clamped: rawX < XENO_AI_HUD_BOUNDS.minX || rawX > maxX || rawY < XENO_AI_HUD_BOUNDS.minY || rawY > maxY,
  };
}

// Compute a bounded 8-direction resize ("nw","n","ne","e","se","s","sw","w") in viewport pixel space,
// anchoring the opposite edge/corner cleanly even when the HUD is rotated (0/90/180/270 deg).
export function computeResizedXenoHudLayout(baseLayout, handle, dxPx, dyPx, areaWidth, areaHeight) {
  const base = normalizeXenoAiHudLayout(baseLayout);
  const aw = Math.max(1, Number(areaWidth) || 1);
  const ah = Math.max(1, Number(areaHeight) || 1);
  const dir = String(handle || "se").toLowerCase();
  const hasE = dir.includes("e");
  const hasW = dir.includes("w");
  const hasS = dir.includes("s");
  const hasN = dir.includes("n");

  const rad = ((base.rotationDeg || 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = Number(dxPx) || 0;
  const dy = Number(dyPx) || 0;

  // Project pointer delta onto box-local axes (rotate by -rad)
  const localDx = dx * cos + dy * sin;
  const localDy = -dx * sin + dy * cos;

  const origWpx = base.width * aw;
  const origHpx = base.height * ah;
  const rawWpx = origWpx + (hasE ? localDx : hasW ? -localDx : 0);
  const rawHpx = origHpx + (hasS ? localDy : hasN ? -localDy : 0);

  const rawW = rawWpx / aw;
  const rawH = rawHpx / ah;
  let width = clamp(rawW, XENO_AI_HUD_BOUNDS.minWidth, XENO_AI_HUD_BOUNDS.maxWidth, base.width);
  let height = clamp(rawH, XENO_AI_HUD_BOUNDS.minHeight, XENO_AI_HUD_BOUNDS.maxHeight, base.height);

  // When axis-aligned (0/180 deg), prevent growing past the screen edge so the anchored opposite edge never slides.
  let hitEdge = false;
  if (Math.abs(sin) < 0.001) {
    const flipped = cos < 0;
    const growLeft = flipped ? hasE : hasW;
    const growRight = flipped ? hasW : hasE;
    const growTop = flipped ? hasS : hasN;
    const growBottom = flipped ? hasN : hasS;
    const origLeft = base.x;
    const origRight = base.x + base.width;
    const origTop = base.y;
    const origBottom = base.y + base.height;

    if (growLeft && origRight - width < XENO_AI_HUD_BOUNDS.minX) {
      width = clamp(origRight - XENO_AI_HUD_BOUNDS.minX, XENO_AI_HUD_BOUNDS.minWidth, XENO_AI_HUD_BOUNDS.maxWidth, base.width);
      hitEdge = true;
    }
    if (growRight && origLeft + width > XENO_AI_HUD_BOUNDS.maxX) {
      width = clamp(XENO_AI_HUD_BOUNDS.maxX - origLeft, XENO_AI_HUD_BOUNDS.minWidth, XENO_AI_HUD_BOUNDS.maxWidth, base.width);
      hitEdge = true;
    }
    if (growTop && origBottom - height < XENO_AI_HUD_BOUNDS.minY) {
      height = clamp(origBottom - XENO_AI_HUD_BOUNDS.minY, XENO_AI_HUD_BOUNDS.minHeight, XENO_AI_HUD_BOUNDS.maxHeight, base.height);
      hitEdge = true;
    }
    if (growBottom && origTop + height > XENO_AI_HUD_BOUNDS.maxY) {
      height = clamp(XENO_AI_HUD_BOUNDS.maxY - origTop, XENO_AI_HUD_BOUNDS.minHeight, XENO_AI_HUD_BOUNDS.maxHeight, base.height);
      hitEdge = true;
    }
  }

  const appliedDwPx = width * aw - origWpx;
  const appliedDhPx = height * ah - origHpx;
  const shiftLocalX = hasE ? appliedDwPx / 2 : hasW ? -appliedDwPx / 2 : 0;
  const shiftLocalY = hasS ? appliedDhPx / 2 : hasN ? -appliedDhPx / 2 : 0;
  const shiftWorldX = shiftLocalX * cos - shiftLocalY * sin;
  const shiftWorldY = shiftLocalX * sin + shiftLocalY * cos;

  const origCx = base.x + base.width / 2;
  const origCy = base.y + base.height / 2;
  const rawX = origCx + shiftWorldX / aw - width / 2;
  const rawY = origCy + shiftWorldY / ah - height / 2;

  const maxX = Math.max(0, XENO_AI_HUD_BOUNDS.maxX - width);
  const maxY = Math.max(0, XENO_AI_HUD_BOUNDS.maxY - height);
  const x = clamp(rawX, XENO_AI_HUD_BOUNDS.minX, maxX, base.x);
  const y = clamp(rawY, XENO_AI_HUD_BOUNDS.minY, maxY, base.y);

  const hitLimit =
    hitEdge ||
    rawW < XENO_AI_HUD_BOUNDS.minWidth ||
    rawW > XENO_AI_HUD_BOUNDS.maxWidth ||
    rawH < XENO_AI_HUD_BOUNDS.minHeight ||
    rawH > XENO_AI_HUD_BOUNDS.maxHeight ||
    rawX < XENO_AI_HUD_BOUNDS.minX ||
    rawX > maxX ||
    rawY < XENO_AI_HUD_BOUNDS.minY ||
    rawY > maxY;

  return {
    layout: { ...base, x, y, width, height },
    hitLimit,
  };
}

export function normalizeXenoAiConfig(raw, boardId = null) {
  const src = raw && typeof raw === "object" ? raw : {};
  const supported = boardId ? isXenoAiSupportedBoard(boardId) : src.supported === true;
  if (!supported) return null;
  const language = ["auto", "en", "de"].includes(src.language) ? src.language : "en";
  const eventPhaseMode = EVENT_PHASE_MODES.includes(src.eventPhaseMode)
    ? src.eventPhaseMode
    : "official-p27";
  const cardChoiceMode = CARD_CHOICE_MODES.includes(src.cardChoiceMode)
    ? src.cardChoiceMode
    : "camera-scan";
  const difficulty = DIFFICULTY_MODES.includes(src.difficulty) ? src.difficulty : "ruthless";
  const highlights = src.boardHighlights && typeof src.boardHighlights === "object" ? src.boardHighlights : {};
  return {
    supported: true,
    enabled: src.enabled === true,
    language,
    eventPhaseMode,
    cardChoiceMode,
    difficulty,
    hudLayout: normalizeXenoAiHudLayout(src.hudLayout),
    boardHighlights: {
      enabled: highlights.enabled !== false,
      soundEffects: highlights.soundEffects !== false,
    },
    triggerZone: {
      cameraEnabled: src.triggerZone?.cameraEnabled !== false,
      occupyStableMs: Math.round(clamp(Number(src.triggerZone?.occupyStableMs), 400, 5000, 1200)),
      clearStableMs: Math.round(clamp(Number(src.triggerZone?.clearStableMs), 400, 5000, 1000)),
      sensitivity: clamp(Number(src.triggerZone?.sensitivity), 0.15, 0.95, 0.45),
    },
  };
}

export function shuffleCards(cardIds, random = Math.random) {
  const list = [...cardIds];
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

export function drawUpToHandLimit(deck, discard, hand, {
  drawCount = XENO_ROUND_DRAW_COUNT,
  handLimit = XENO_HAND_LIMIT,
  random = Math.random,
} = {}) {
  let nextDeck = [...deck];
  let nextDiscard = [...discard];
  const nextHand = [...hand];
  let reshuffled = false;
  const toDraw = Math.max(0, Math.min(drawCount, handLimit - nextHand.length));
  for (let i = 0; i < toDraw; i++) {
    if (!nextDeck.length) {
      if (!nextDiscard.length) break;
      nextDeck = shuffleCards(nextDiscard, random);
      nextDiscard = [];
      reshuffled = true;
    }
    nextHand.push(nextDeck.shift());
  }
  return { deck: nextDeck, discard: nextDiscard, hand: nextHand, drawn: nextHand.length - hand.length, reshuffled };
}

export function createInitialXenoMatch({
  boardId,
  config = null,
  random = Math.random,
  now = Date.now(),
  matchId = `xeno-${now.toString(36)}`,
} = {}) {
  if (!isXenoAiSupportedBoard(boardId)) {
    throw new Error(`Board "${boardId}" does not support the Nemesis AI Xeno Player module.`);
  }
  const normalized = normalizeXenoAiConfig(config, boardId);
  const allIds = INTRUDER_ACTION_CARDS.map(c => c.id);
  const initialDeck = shuffleCards(allIds, random);
  const drawn = drawUpToHandLimit(initialDeck, [], [], { random });
  return {
    schema: "tt-beamer.xeno-ai-match.v1",
    matchId,
    boardId,
    createdAt: now,
    updatedAt: now,
    round: 1,
    timeTrackValue: 15,
    firstEncounterOccurred: false,
    phase: "standby", // standby | scanning | thinking | active_play | card_scan | passed | error
    passedThisRound: false,
    deck: drawn.deck,
    hand: drawn.hand,
    discard: drawn.discard,
    reshuffleCount: 0,
    activePlay: null, // { cardId, mode, decision, highlights, cardScan, playedAt }
    lastError: null,
    providerSessionId: null,
    turnNumber: 0,
    history: [], // chronological list of turn summaries + board observations
    tacticalMemory: {
      revealedRooms: {},
      suspectedPlayerPlans: [],
      intruderTracking: [],
      strategyNotes: "",
    },
    rules: {
      eventPhaseMode: normalized.eventPhaseMode,
      cardChoiceMode: normalized.cardChoiceMode,
      difficulty: normalized.difficulty,
    },
  };
}

export function advanceXenoRound(state, { random = Math.random, now = Date.now(), timeTrackValue = null } = {}) {
  // If an action was still active on screen, finalize it to discard first.
  const base = state.activePlay ? completeActivePlay(state, { now }) : state;
  const drawn = drawUpToHandLimit(base.deck, base.discard, base.hand, { random });
  return {
    ...base,
    updatedAt: now,
    round: base.round + 1,
    ...(Number.isInteger(timeTrackValue) && { timeTrackValue }),
    phase: "standby",
    passedThisRound: false,
    deck: drawn.deck,
    hand: drawn.hand,
    discard: drawn.discard,
    reshuffleCount: base.reshuffleCount + (drawn.reshuffled ? 1 : 0),
    activePlay: null,
    lastError: null,
  };
}

export function buildBoardHighlightsForDecision(boardId, card, decision) {
  const highlights = {
    rooms: [],     // [{ room: "006", role: "source"|"destination"|"attack"|"pursuit"|"heal"|"metamorphosis", label }]
    corridors: [], // [{ corridorName, corridorRoomId, from, to, corridorNumber, isTechnicalCorridor, breakDoor }]
  };
  if (!decision || decision.action !== "play" || !card) return highlights;
  const mode = decision.mode;

  if (mode === "move") {
    const from = normalizeRoomNumber(decision.move?.fromRoom);
    const to = normalizeRoomNumber(decision.move?.toRoom);
    const corridorNum = decision.move?.corridorNumber ?? (card.moveDirection === "ANY" ? null : card.moveDirection);
    const exit = from && to ? findCorridorBetween(boardId, from, to, corridorNum) : null;
    if (from) {
      highlights.rooms.push({ room: from, role: "source", label: decision.move?.intruderType || "Xeno" });
    }
    if (exit) {
      highlights.corridors.push({
        corridorName: exit.corridorName,
        corridorRoomId: exit.corridorRoomId,
        from,
        to,
        corridorNumber: Number(corridorNum) || exit.numbers[0],
        isTechnicalCorridor: exit.isTechnicalCorridor,
        breakDoor: decision.move?.breakDoor === true,
      });
    }
    if (to && !exit?.isTechnicalCorridor) {
      highlights.rooms.push({ room: to, role: "destination", label: decision.move?.breakDoor ? "DOOR BREACH" : "TARGET" });
    } else if (exit?.isTechnicalCorridor) {
      const surfaceArea = exit.tcNetwork?.startsWith("surface-area-");
      highlights.rooms.push({
        room: exit.to,
        role: "destination",
        label: surfaceArea ? "MARS SURFACE -> BAG" : "RETURN TO BAG",
      });
    }
  } else if (mode === "attack") {
    const room = normalizeRoomNumber(decision.attack?.room);
    if (room) {
      highlights.rooms.push({
        room,
        role: "attack",
        label: `${decision.attack?.intruderType || "Xeno"} -> ${decision.attack?.targetCharacter || "Crew"}`,
        attackDrawCount: card.attackDrawCount,
      });
    }
  } else if (mode === "effect") {
    const eff = card.specialEffectId;
    if (eff === "pursuit") {
      const room = normalizeRoomNumber(decision.effect?.targetRoom);
      if (room) {
        highlights.rooms.push({
          room,
          role: "pursuit",
          label: `NOISE ROLL · ${decision.effect?.targetCharacter || "Crew"}`,
        });
      }
    } else if (eff === "coordinated_hunt") {
      for (const mv of decision.effect?.coordinatedMoves ?? []) {
        const from = normalizeRoomNumber(mv.fromRoom);
        const to = normalizeRoomNumber(mv.toRoom);
        const exit = from && to ? findCorridorBetween(boardId, from, to) : null;
        if (from) highlights.rooms.push({ room: from, role: "source", label: "Adult" });
        if (exit) {
          highlights.corridors.push({
            corridorName: exit.corridorName,
            corridorRoomId: exit.corridorRoomId,
            from,
            to,
            corridorNumber: exit.numbers[0],
            isTechnicalCorridor: false,
            breakDoor: false,
          });
        }
        if (to) highlights.rooms.push({ room: to, role: "destination", label: "HUNT" });
      }
    } else if (eff === "self_healing") {
      const room = normalizeRoomNumber(decision.effect?.targetRoom);
      if (room) {
        highlights.rooms.push({
          room,
          role: "heal",
          label: `HEAL 2 · ${decision.effect?.intruderType || "Xeno"}`,
        });
      }
    } else if (eff === "metamorphosis") {
      for (const rawRoom of decision.effect?.affectedRooms ?? []) {
        const room = normalizeRoomNumber(rawRoom);
        if (room) highlights.rooms.push({ room, role: "metamorphosis", label: "CONTAMINATION SCAN" });
      }
    }
  }
  return highlights;
}

export function validateXenoDecision(state, decision) {
  const errors = [];
  if (!decision || typeof decision !== "object") {
    return { valid: false, errors: ["Decision payload must be an object."] };
  }
  if (!["play", "pass"].includes(decision.action)) {
    return { valid: false, errors: [`Invalid action "${decision.action}". Must be "play" or "pass".`] };
  }

  if (decision.action === "pass") {
    const keep = decision.keepCardId ?? null;
    if (keep !== null && !state.hand.includes(keep)) {
      errors.push(`Cannot keep card "${keep}" because it is not in hand [${state.hand.join(", ")}].`);
    }
    return { valid: errors.length === 0, errors };
  }

  // action === "play"
  const cardId = decision.cardId;
  if (!state.hand.includes(cardId)) {
    errors.push(`Card "${cardId}" is not in current hand [${state.hand.join(", ")}].`);
    return { valid: false, errors };
  }
  const card = getActionCard(cardId);
  if (!card) {
    return { valid: false, errors: [`Unknown Intruder Action card "${cardId}".`] };
  }
  if (!["move", "attack", "effect"].includes(decision.mode)) {
    errors.push(`Invalid play mode "${decision.mode}". Must be "move", "attack", or "effect".`);
    return { valid: false, errors };
  }

  const topology = getBoardTopology(state.boardId);
  const maxRoomLabel = `001..${String(topology?.roomCount ?? 21).padStart(3, "0")}`;
  if (decision.mode === "move") {
    const from = normalizeRoomNumber(decision.move?.fromRoom);
    const to = normalizeRoomNumber(decision.move?.toRoom);
    if (!from || !topology?.rooms[from]) {
      errors.push(`Move requires a valid fromRoom (${maxRoomLabel}), got "${decision.move?.fromRoom}".`);
    } else {
      const legal = getLegalMovesFromRoom(state.boardId, from, card.moveDirection);
      const match = legal.find(m => m.to === to);
      if (!match) {
        const opts = legal.map(m => `${m.to} (corridor #${m.corridorNumbers.join("/")})`).join(", ");
        errors.push(
          `Illegal move from Room ${from} to "${to}" using card ${card.id} (moveDirection=${card.moveDirection}). Legal targets from ${from}: ${opts}.`,
        );
      }
    }
  } else if (decision.mode === "attack") {
    const room = normalizeRoomNumber(decision.attack?.room);
    if (!room || !topology?.rooms[room]) {
      errors.push(`Attack requires a valid room (${maxRoomLabel}), got "${decision.attack?.room}".`);
    }
  } else if (decision.mode === "effect") {
    if (card.specialEffectId === "pursuit") {
      const room = normalizeRoomNumber(decision.effect?.targetRoom);
      if (!room || !topology?.rooms[room]) {
        errors.push(`PURSUIT requires a valid targetRoom (${maxRoomLabel}) with a Character, got "${decision.effect?.targetRoom}".`);
      }
    } else if (card.specialEffectId === "self_healing") {
      const room = normalizeRoomNumber(decision.effect?.targetRoom);
      if (!room || !topology?.rooms[room]) {
        errors.push(`SELF-HEALING requires a valid targetRoom (${maxRoomLabel}) with a wounded Intruder, got "${decision.effect?.targetRoom}".`);
      }
    } else if (card.specialEffectId === "coordinated_hunt") {
      const moves = decision.effect?.coordinatedMoves;
      if (!Array.isArray(moves) || !moves.length) {
        errors.push("COORDINATED HUNT requires at least 1 Adult move in effect.coordinatedMoves.");
      } else {
        for (const mv of moves) {
          const from = normalizeRoomNumber(mv.fromRoom);
          const to = normalizeRoomNumber(mv.toRoom);
          const neighbors = from ? getNeighborRooms(state.boardId, from) : [];
          if (!from || !to || !neighbors.includes(to)) {
            errors.push(`COORDINATED HUNT move ${from} -> ${to} is not an adjacent room corridor.`);
          }
        }
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

export function applyXenoDecision(state, decision, { now = Date.now(), boardSummary = "" } = {}) {
  const check = validateXenoDecision(state, decision);
  if (!check.valid) {
    throw new Error(`Invalid Xeno decision: ${check.errors.join(" ")}`);
  }

  const nextMemory = decision.tacticalMemory && typeof decision.tacticalMemory === "object"
    ? {
        revealedRooms: {
          ...(state.tacticalMemory?.revealedRooms ?? {}),
          ...(decision.tacticalMemory.revealedRooms ?? {}),
        },
        suspectedPlayerPlans: Array.isArray(decision.tacticalMemory.suspectedPlayerPlans)
          ? decision.tacticalMemory.suspectedPlayerPlans.slice(0, 12)
          : (state.tacticalMemory?.suspectedPlayerPlans ?? []),
        intruderTracking: Array.isArray(decision.tacticalMemory.intruderTracking)
          ? decision.tacticalMemory.intruderTracking.slice(0, 24)
          : (state.tacticalMemory?.intruderTracking ?? []),
        strategyNotes: typeof decision.tacticalMemory.strategyNotes === "string"
          ? decision.tacticalMemory.strategyNotes.slice(0, 1200)
          : (state.tacticalMemory?.strategyNotes ?? ""),
      }
    : state.tacticalMemory;

  if (decision.action === "pass") {
    const keepId = decision.keepCardId ?? null;
    const kept = keepId && state.hand.includes(keepId) ? [keepId] : [];
    const discardedNow = state.hand.filter(id => id !== keepId);
    const entry = {
      turn: state.turnNumber + 1,
      round: state.round,
      at: now,
      action: "pass",
      keptCount: kept.length,
      discardedCardIds: discardedNow,
      publicSummary: decision.publicDirective || "Xeno Player passes for this round.",
      boardSummary,
    };
    return {
      ...state,
      updatedAt: now,
      turnNumber: state.turnNumber + 1,
      phase: "passed",
      passedThisRound: true,
      hand: kept,
      discard: [...state.discard, ...discardedNow],
      activePlay: {
        action: "pass",
        keptCount: kept.length,
        discardedCardIds: discardedNow,
        publicDirective: entry.publicSummary,
        highlights: { rooms: [], corridors: [] },
        playedAt: now,
      },
      tacticalMemory: nextMemory,
      history: [...state.history.slice(-39), entry],
      lastError: null,
    };
  }

  // Play 1 card from hand
  const card = getActionCard(decision.cardId);
  const nextHand = state.hand.filter(id => id !== card.id);
  const highlights = buildBoardHighlightsForDecision(state.boardId, card, decision);
  const needsAttackScan = decision.mode === "attack" && card.attackDrawCount >= 2;
  const needsEventScan = decision.mode === "effect" && card.specialEffectId === "planning";
  const usesScanner = state.rules?.cardChoiceMode === "camera-scan" && (needsAttackScan || needsEventScan);
  const cardScan = usesScanner
    ? {
        kind: needsAttackScan ? "attack" : "event",
        slotCount: needsAttackScan ? card.attackDrawCount : 3,
        status: "awaiting_cards", // awaiting_cards | scanning | chosen
        candidatesBySlot: [],
        chosenSlotIndex: null,
        chosenCardId: null,
        chosenCardName: null,
        chosenCardText: null,
        chosenCardImageRef: null,
        reasoningPublic: null,
      }
    : null;

  const entry = {
    turn: state.turnNumber + 1,
    round: state.round,
    at: now,
    action: "play",
    cardId: card.id,
    mode: decision.mode,
    publicSummary: decision.publicDirective || buildDefaultDirective(card, decision),
    boardSummary,
  };

  return {
    ...state,
    updatedAt: now,
    turnNumber: state.turnNumber + 1,
    phase: usesScanner ? "card_scan" : "active_play",
    hand: nextHand,
    activePlay: {
      action: "play",
      cardId: card.id,
      card,
      mode: decision.mode,
      decision,
      publicDirective: entry.publicSummary,
      highlights,
      cardScan,
      playedAt: now,
    },
    tacticalMemory: nextMemory,
    history: [...state.history.slice(-39), entry],
    lastError: null,
  };
}

export function applyCardScanChoice(state, {
  chosenSlotIndex,
  chosenCardId = null,
  candidatesBySlot = [],
  reasoningPublic = "",
} = {}, { now = Date.now() } = {}) {
  if (!state.activePlay?.cardScan) {
    throw new Error("No active card scan session to resolve.");
  }
  const scan = state.activePlay.cardScan;
  const slotIdx = Number(chosenSlotIndex);
  if (!Number.isInteger(slotIdx) || slotIdx < 0 || slotIdx >= scan.slotCount) {
    throw new Error(`Invalid chosenSlotIndex ${chosenSlotIndex} for ${scan.slotCount} slots.`);
  }
  const catalogCard = scan.kind === "attack" ? getAttackCard(chosenCardId) : getEventCard(chosenCardId);
  const updatedScan = {
    ...scan,
    status: "chosen",
    candidatesBySlot,
    chosenSlotIndex: slotIdx,
    chosenCardId: catalogCard?.id ?? chosenCardId,
    chosenCardName: catalogCard?.name ?? null,
    chosenCardText: catalogCard?.text ?? null,
    chosenCardImageRef: catalogCard?.imageRef ?? null,
    reasoningPublic: reasoningPublic || null,
  };
  return {
    ...state,
    updatedAt: now,
    phase: "active_play",
    activePlay: {
      ...state.activePlay,
      cardScan: updatedScan,
    },
  };
}

export function completeActivePlay(state, { now = Date.now() } = {}) {
  if (!state.activePlay) {
    return { ...state, phase: state.passedThisRound ? "passed" : "standby", updatedAt: now };
  }
  const playedCardId = state.activePlay.action === "play" ? state.activePlay.cardId : null;
  const nextDiscard = playedCardId && !state.discard.includes(playedCardId)
    ? [...state.discard, playedCardId]
    : state.discard;
  return {
    ...state,
    updatedAt: now,
    phase: state.passedThisRound ? "passed" : "standby",
    discard: nextDiscard,
    activePlay: null,
  };
}

export function buildDefaultDirective(card, decision) {
  if (!card || !decision) return "";
  if (decision.mode === "move") {
    const from = normalizeRoomNumber(decision.move?.fromRoom) ?? "?";
    const to = normalizeRoomNumber(decision.move?.toRoom) ?? "?";
    const num = decision.move?.corridorNumber ?? card.moveDirection;
    const alien = decision.move?.intruderType || "Intruder";
    if (to.startsWith("TC")) return `MOVE · ${alien} in Room ${from} enters Technical Corridor (#${num}) -> Return to Bag`;
    if (decision.move?.breakDoor) return `MOVE · ${alien} in Room ${from} breaks Closed Door in Corridor #${num} (stays in ${from})`;
    return `MOVE · ${alien}: Room ${from} -> Corridor #${num} -> Room ${to}`;
  }
  if (decision.mode === "attack") {
    const room = normalizeRoomNumber(decision.attack?.room) ?? "?";
    const alien = decision.attack?.intruderType || "Intruder";
    const target = decision.attack?.targetCharacter || "Character";
    return `ATTACK · ${alien} attacks ${target} in Room ${room} (Draw ${card.attackDrawCount}, use 1)`;
  }
  if (decision.mode === "effect") {
    if (card.specialEffectId === "pursuit") {
      return `PURSUIT · ${decision.effect?.targetCharacter || "Character"} in Room ${normalizeRoomNumber(decision.effect?.targetRoom) ?? "?"} performs Noise roll`;
    }
    if (card.specialEffectId === "coordinated_hunt") {
      const legs = (decision.effect?.coordinatedMoves ?? []).map(m => `${m.fromRoom}->${m.toRoom}`).join(", ");
      return `COORDINATED HUNT · Adults move: ${legs}`;
    }
    if (card.specialEffectId === "planning") {
      return "PLANNING · Draw 3 Event cards, resolve 1 chosen by Hive Mind";
    }
    if (card.specialEffectId === "metamorphosis") {
      return "METAMORPHOSIS · Larva kills! All Crew draw 4 & Scan Contamination";
    }
    if (card.specialEffectId === "self_healing") {
      return `SELF-HEALING · Heal 2 Injuries on ${decision.effect?.intruderType || "Intruder"} in Room ${normalizeRoomNumber(decision.effect?.targetRoom) ?? "?"}`;
    }
  }
  return card.specialEffectName;
}

// Strictly strips all hidden information (hand card IDs, draw pile order, private tacticalMemory)
// so projected HUDs and player-visible WebSocket snapshots never leak secrets.
export function getPublicXenoState(state, { triggerPad = null, providerStatus = null } = {}) {
  if (!state) return null;
  const discardCards = state.discard.map(id => {
    const c = getActionCard(id);
    return c ? {
      id: c.id,
      moveDirection: c.moveDirection,
      attackDrawCount: c.attackDrawCount,
      specialEffectId: c.specialEffectId,
      specialEffectName: c.specialEffectName,
      imageRef: c.imageRef,
    } : { id };
  });
  const activePlay = state.activePlay
    ? {
        action: state.activePlay.action,
        ...(state.activePlay.action === "play" && {
          cardId: state.activePlay.cardId,
          mode: state.activePlay.mode,
          card: getActionCard(state.activePlay.cardId),
          cardScan: state.activePlay.cardScan ?? null,
        }),
        ...(state.activePlay.action === "pass" && {
          keptCount: state.activePlay.keptCount,
          discardedCards: (state.activePlay.discardedCardIds ?? []).map(id => getActionCard(id)).filter(Boolean),
        }),
        publicDirective: state.activePlay.publicDirective,
        highlights: state.activePlay.highlights ?? { rooms: [], corridors: [] },
        playedAt: state.activePlay.playedAt,
      }
    : null;

  return {
    matchId: state.matchId,
    boardId: state.boardId,
    round: state.round,
    timeTrackValue: state.timeTrackValue,
    turnNumber: state.turnNumber,
    phase: state.phase,
    passedThisRound: state.passedThisRound,
    firstEncounterOccurred: state.firstEncounterOccurred,
    handCount: state.hand.length,
    handLimit: XENO_HAND_LIMIT,
    deckCount: state.deck.length,
    discardCount: state.discard.length,
    discardCards,
    cardBackRef: INTRUDER_ACTION_CARD_BACK,
    reshuffleCount: state.reshuffleCount,
    activePlay,
    rules: state.rules,
    lastError: state.lastError,
    recentPublicLog: state.history.slice(-8).map(h => ({
      turn: h.turn,
      round: h.round,
      action: h.action,
      cardId: h.cardId ?? null,
      mode: h.mode ?? null,
      publicSummary: h.publicSummary,
    })),
    ...(triggerPad && { triggerPad }),
    ...(providerStatus && { providerStatus }),
    updatedAt: state.updatedAt,
  };
}
