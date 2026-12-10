// Server-side orchestration engine for the Nemesis AI Xeno Player module.
// Manages:
//   - Optional per-board activation & persistent match state (`config/runtime-xeno-ai.json`)
//   - Turn lifecycle (standby -> scanning -> thinking -> card_scan -> active_play -> standby)
//   - Strict Nemesis rules validation with automatic AI self-correction retries
//   - Camera Trigger Pad occupancy/clear events & automatic Time Track round syncing
//   - Card Scanner resolution (maps physical camera slot crops -> TTS card catalog -> AI pick)

import { readFileSync } from "node:fs";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  advanceXenoRound,
  applyCardScanChoice,
  applyXenoDecision,
  completeActivePlay,
  createInitialXenoMatch,
  getPublicXenoState,
  normalizeXenoAiConfig,
  normalizeXenoAiHudLayout,
  validateXenoDecision,
} from "../app/lib/domain/xeno-ai.js";
import { getAttackCard, getEventCard } from "../app/lib/domain/xeno-ai-cards.js";
import { isXenoAiSupportedBoard } from "../app/lib/domain/xeno-ai-topology.js";
import {
  XENO_CARD_SCAN_SCHEMA,
  XENO_TURN_DECISION_SCHEMA,
} from "./xeno-ai-providers.mjs";
import {
  buildCardScanPrompt,
  buildXenoSystemPrompt,
  buildXenoTurnPrompt,
} from "./xeno-ai-prompts.mjs";

const MAX_VALIDATION_RETRIES = 2;

export function createXenoAiEngine({
  stateFilePath,
  thoughtLogPath = null,
  lastScanImagePath = null,
  providers,
  getBoardConfig,
  getActiveBoardId,
  getLatestCameraJpeg,
  getLatestBoardObjects,
  publishUpdate,
  now = Date.now,
  random = Math.random,
} = {}) {
  let enabledByBoard = Object.create(null);
  let transientHudLayoutByBoard = Object.create(null);
  let match = null;
  let lastBoardObservation = null;
  let previousBoardObservation = null;
  let triggerPadStatus = {
    state: "unknown", // unknown | empty | occupied | occluded
    lastChangedAt: 0,
    cameraConnected: false,
    score: 0,
    detectedKind: null,
  };
  let busy = false;
  let activeAbort = null;
  let writeQueue = Promise.resolve();
  let logWriteQueue = Promise.resolve();

  // Restore saved runtime state if present
  try {
    const saved = JSON.parse(readFileSync(stateFilePath, "utf8"));
    if (saved && typeof saved === "object") {
      if (saved.enabledByBoard && typeof saved.enabledByBoard === "object") {
        enabledByBoard = { ...saved.enabledByBoard };
      }
      if (saved.match && isXenoAiSupportedBoard(saved.match.boardId)) {
        match = saved.match;
        // Recover cleanly from interrupted mid-inference crash
        if (match.phase === "scanning" || match.phase === "thinking") {
          match.phase = match.passedThisRound ? "passed" : "standby";
        }
      }
      if (saved.lastBoardObservation) lastBoardObservation = saved.lastBoardObservation;
    }
  } catch (err) {
    if (err.code !== "ENOENT") console.warn("[xeno-ai-engine] Could not restore state:", err.message);
  }

  function persist() {
    if (!stateFilePath) return Promise.resolve();
    const payload = JSON.stringify({
      schema: "tt-beamer.xeno-ai-runtime.v1",
      savedAt: now(),
      enabledByBoard,
      match,
      lastBoardObservation,
    }, null, 2) + "\n";
    writeQueue = writeQueue.then(async () => {
      await mkdir(path.dirname(stateFilePath), { recursive: true });
      const tmp = `${stateFilePath}.tmp`;
      await writeFile(tmp, payload, "utf8");
      await rename(tmp, stateFilePath);
    }).catch(err => console.warn("[xeno-ai-engine] Persist failed:", err.message));
    return writeQueue;
  }

  function appendThoughtLog(entry) {
    if (!thoughtLogPath) return Promise.resolve();
    const record = {
      timestamp: new Date(now()).toISOString(),
      ...entry,
    };
    const line = `${JSON.stringify(record)}\n`;
    logWriteQueue = logWriteQueue.then(async () => {
      await mkdir(path.dirname(thoughtLogPath), { recursive: true });
      await appendFile(thoughtLogPath, line, "utf8");
    }).catch(err => console.warn("[xeno-ai-engine] Thought log write failed:", err.message));
    return logWriteQueue;
  }

  function saveLastScanImage(images) {
    if (!lastScanImagePath || !images?.length || !images[0]?.base64) return Promise.resolve();
    const buf = Buffer.from(images[0].base64, "base64");
    logWriteQueue = logWriteQueue.then(async () => {
      await mkdir(path.dirname(lastScanImagePath), { recursive: true });
      await writeFile(lastScanImagePath, buf);
    }).catch(err => console.warn("[xeno-ai-engine] Last scan image write failed:", err.message));
    return logWriteQueue;
  }

  async function getThoughtLogs({ limit = 40 } = {}) {
    await logWriteQueue;
    if (!thoughtLogPath) return { logPath: null, entries: [] };
    try {
      const raw = await readFile(thoughtLogPath, "utf8");
      const lines = raw.split(/\r?\n/).filter(Boolean);
      const cap = Math.max(1, Math.min(200, Number(limit) || 40));
      const slice = lines.slice(-cap);
      const entries = [];
      for (const line of slice) {
        try {
          entries.push(JSON.parse(line));
        } catch {}
      }
      return { logPath: thoughtLogPath, entries };
    } catch (err) {
      if (err.code === "ENOENT") return { logPath: thoughtLogPath, entries: [] };
      throw err;
    }
  }

  function boardConfigFor(boardId = getActiveBoardId?.()) {
    if (!isXenoAiSupportedBoard(boardId)) return null;
    const raw = getBoardConfig?.(boardId);
    const normalized = normalizeXenoAiConfig(raw, boardId);
    if (!normalized) return null;
    const runtimeEnabled = Object.hasOwn(enabledByBoard, boardId)
      ? Boolean(enabledByBoard[boardId])
      : normalized.enabled;
    const transientLayout = transientHudLayoutByBoard[boardId];
    return {
      ...normalized,
      enabled: runtimeEnabled,
      ...(transientLayout && { hudLayout: transientLayout }),
    };
  }

  function setTransientHudLayout(boardId, hudLayout) {
    const target = boardId || getActiveBoardId?.();
    if (!isXenoAiSupportedBoard(target)) return null;
    transientHudLayoutByBoard[target] = normalizeXenoAiHudLayout(hudLayout);
    broadcast("xeno-ai-hud-preview");
    return getPublicSnapshot(target);
  }

  function clearTransientHudLayout(boardId) {
    const target = boardId || getActiveBoardId?.();
    if (target && Object.hasOwn(transientHudLayoutByBoard, target)) {
      delete transientHudLayoutByBoard[target];
    }
  }

  function isEnabledFor(boardId = getActiveBoardId?.()) {
    return Boolean(boardConfigFor(boardId)?.enabled);
  }

  function ensureMatchFor(boardId = getActiveBoardId?.()) {
    const cfg = boardConfigFor(boardId);
    if (!cfg) return null;
    if (!match || match.boardId !== boardId) {
      match = createInitialXenoMatch({ boardId, config: cfg, random, now: now() });
    } else {
      match = {
        ...match,
        rules: {
          eventPhaseMode: cfg.eventPhaseMode,
          cardChoiceMode: cfg.cardChoiceMode,
          difficulty: cfg.difficulty,
        },
      };
    }
    return match;
  }

  function getPublicSnapshot(boardId = getActiveBoardId?.()) {
    const cfg = boardConfigFor(boardId);
    if (!cfg) {
      return { supported: false, enabled: false, config: null, match: null };
    }
    const activeMatch = cfg.enabled ? ensureMatchFor(boardId) : (match?.boardId === boardId ? match : null);
    return {
      supported: true,
      enabled: cfg.enabled,
      busy,
      config: cfg,
      match: activeMatch ? getPublicXenoState(activeMatch, { triggerPad: triggerPadStatus }) : null,
    };
  }

  function getDebugSnapshot(boardId = getActiveBoardId?.()) {
    const pub = getPublicSnapshot(boardId);
    if (!match || match.boardId !== boardId) return pub;
    return {
      ...pub,
      debug: {
        hand: [...match.hand],
        deck: [...match.deck],
        tacticalMemory: match.tacticalMemory,
        providerSessionId: match.providerSessionId,
        lastBoardObservation,
      },
    };
  }

  function broadcast(reason = "xeno-ai-update") {
    publishUpdate?.(getPublicSnapshot(), reason);
  }

  function buildBoardObservationFromDetections(rawObs) {
    if (rawObs && typeof rawObs === "object" && (rawObs.byRoom || rawObs.byCorridor)) {
      return rawObs;
    }
    const model = getLatestBoardObjects?.();
    if (!model?.objects?.length) return rawObs ?? null;
    const counts = {};
    for (const item of model.objects) {
      counts[item.kind] = (counts[item.kind] ?? 0) + 1;
    }
    return {
      frameId: model.frameId,
      capturedAt: now(),
      totals: counts,
      byRoom: rawObs?.byRoom ?? {},
      byCorridor: rawObs?.byCorridor ?? {},
      timeTrackValue: rawObs?.timeTrackValue ?? match?.timeTrackValue ?? null,
      selfDestructValue: rawObs?.selfDestructValue ?? null,
    };
  }

  function collectImages(customImageBase64 = null) {
    const images = [];
    if (typeof customImageBase64 === "string" && customImageBase64.length > 64) {
      const cleaned = customImageBase64.replace(/^data:image\/\w+;base64,/, "");
      images.push({ base64: cleaned, mimeType: "image/jpeg" });
      return images;
    }
    const latest = getLatestCameraJpeg?.();
    if (latest?.jpeg && Buffer.isBuffer(latest.jpeg)) {
      images.push({ base64: latest.jpeg.toString("base64"), mimeType: "image/jpeg" });
    }
    return images;
  }

  async function setEnabled(boardId, enabled) {
    const target = boardId || getActiveBoardId?.();
    if (!isXenoAiSupportedBoard(target)) {
      throw new Error(`AI Xeno Player is only supported on Nemesis & Nemesis: Lockdown boards (A & B).`);
    }
    enabledByBoard[target] = Boolean(enabled);
    if (enabledByBoard[target]) {
      ensureMatchFor(target);
    }
    await persist();
    broadcast("xeno-ai-toggle");
    return getPublicSnapshot(target);
  }

  async function startNewMatch(boardId = getActiveBoardId?.()) {
    const cfg = boardConfigFor(boardId);
    if (!cfg) throw new Error(`Board "${boardId}" does not support AI Xeno Player.`);
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
    busy = false;
    match = createInitialXenoMatch({ boardId, config: cfg, random, now: now() });
    lastBoardObservation = null;
    previousBoardObservation = null;
    await persist();
    broadcast("xeno-ai-new-match");
    return getPublicSnapshot(boardId);
  }

  async function triggerTurn({
    boardId = getActiveBoardId?.(),
    boardObservation = null,
    imageBase64 = null,
    autoAdvanceIfPassed = true,
  } = {}) {
    const cfg = boardConfigFor(boardId);
    if (!cfg?.enabled) {
      throw new Error("AI Xeno Player is disabled on the current board.");
    }
    if (busy) {
      return { skipped: true, reason: "already-thinking", snapshot: getPublicSnapshot(boardId) };
    }
    ensureMatchFor(boardId);

    // If AI already passed this round and players trigger again, cleanly start the next round!
    if (match.passedThisRound && autoAdvanceIfPassed) {
      match = advanceXenoRound(match, { random, now: now() });
    } else if (match.activePlay) {
      // Finalize any previously displayed play before taking a new turn
      match = completeActivePlay(match, { now: now() });
    }

    busy = true;
    activeAbort = new AbortController();
    const signal = activeAbort.signal;
    const turnStartedAt = now();

    try {
      match = { ...match, phase: "scanning", lastError: null, updatedAt: now() };
      broadcast("xeno-ai-scanning");

      const currentObs = buildBoardObservationFromDetections(boardObservation);
      const prevObs = lastBoardObservation;
      if (currentObs) {
        previousBoardObservation = prevObs;
        lastBoardObservation = currentObs;
        const alienTotal = Object.values(currentObs.byRoom ?? {}).reduce(
          (sum, c) => sum + (c.alien ?? 0) + (c.larva ?? 0),
          0,
        );
        if (alienTotal > 0 && !match.firstEncounterOccurred) {
          match = { ...match, firstEncounterOccurred: true };
        }
        if (Number.isInteger(currentObs.timeTrackValue)) {
          match = { ...match, timeTrackValue: currentObs.timeTrackValue };
        }
      }

      const images = collectImages(imageBase64);

      match = { ...match, phase: "thinking", updatedAt: now() };
      broadcast("xeno-ai-thinking");

      const systemPrompt = buildXenoSystemPrompt({
        boardId,
        difficulty: cfg.difficulty,
        eventPhaseMode: cfg.eventPhaseMode,
      });

      let validationErrors = null;
      let decision = null;
      let nextSessionId = match.providerSessionId;

      for (let attempt = 0; attempt <= MAX_VALIDATION_RETRIES; attempt++) {
        const attemptStart = now();
        const userPrompt = buildXenoTurnPrompt({
          state: match,
          boardObservation: currentObs,
          previousObservation: prevObs,
          validationErrors,
        });
        const response = await providers.invokeStructured({
          sessionId: nextSessionId,
          systemPrompt,
          userPrompt,
          images,
          schema: XENO_TURN_DECISION_SCHEMA,
          signal,
        });
        if (response.sessionId) nextSessionId = response.sessionId;
        const check = validateXenoDecision(match, response.decision);
        void appendThoughtLog({
          eventType: check.valid ? "turn_decision" : "turn_validation_retry",
          matchId: match.matchId,
          boardId,
          round: match.round,
          turnNumber: match.turnNumber + 1,
          attempt: attempt + 1,
          provider: response.providerId ?? null,
          model: response.model ?? null,
          elapsedMs: Math.max(0, now() - attemptStart),
          hasCameraImage: images.length > 0,
          hand: [...match.hand],
          deckCount: match.deck.length,
          discardCount: match.discard.length,
          boardObservation: currentObs,
          thoughtProcess: response.decision?.thoughtProcess || null,
          tacticalMemory: response.decision?.tacticalMemory || null,
          decision: response.decision
            ? {
                action: response.decision.action,
                cardId: response.decision.cardId ?? null,
                mode: response.decision.mode ?? null,
                keepCardId: response.decision.keepCardId ?? null,
                move: response.decision.move ?? null,
                attack: response.decision.attack ?? null,
                effect: response.decision.effect ?? null,
                publicDirective: response.decision.publicDirective ?? "",
              }
            : null,
          validationErrors: check.valid ? [] : check.errors,
        });
        if (check.valid) {
          decision = response.decision;
          break;
        }
        validationErrors = check.errors;
      }

      if (!decision) {
        throw new Error(`AI could not produce a valid Nemesis move after ${MAX_VALIDATION_RETRIES + 1} attempts: ${(validationErrors || []).join(" ")}`);
      }

      match = applyXenoDecision(
        { ...match, providerSessionId: nextSessionId },
        decision,
        { now: now(), boardSummary: currentObs ? `Time:${currentObs.timeTrackValue ?? "?"}` : "" },
      );
      await persist();
      broadcast("xeno-ai-turn-ready");
      return { ok: true, snapshot: getPublicSnapshot(boardId) };
    } catch (err) {
      void appendThoughtLog({
        eventType: "turn_error",
        matchId: match?.matchId ?? null,
        boardId,
        round: match?.round ?? null,
        turnNumber: match?.turnNumber ?? null,
        elapsedMs: Math.max(0, now() - turnStartedAt),
        error: err.message || String(err),
      });
      match = {
        ...match,
        phase: "error",
        lastError: err.message || String(err),
        updatedAt: now(),
      };
      await persist();
      broadcast("xeno-ai-error");
      throw err;
    } finally {
      busy = false;
      activeAbort = null;
    }
  }

  async function resolveCardScan({
    boardId = getActiveBoardId?.(),
    imageBase64 = null,
    boardObservation = null,
    scannerCropUsed = null,
  } = {}) {
    if (!match || match.boardId !== boardId || !match.activePlay?.cardScan) {
      throw new Error("No active card scan waiting for cards.");
    }
    if (busy) {
      return { skipped: true, reason: "busy", snapshot: getPublicSnapshot(boardId) };
    }
    busy = true;
    activeAbort = new AbortController();
    const signal = activeAbort.signal;
    const scanStartedAt = now();
    try {
      const scan = match.activePlay.cardScan;
      match = {
        ...match,
        activePlay: { ...match.activePlay, cardScan: { ...scan, status: "scanning" } },
        updatedAt: now(),
      };
      broadcast("xeno-ai-card-scanning");

      const images = collectImages(imageBase64);
      void saveLastScanImage(images);
      const obs = buildBoardObservationFromDetections(boardObservation) ?? lastBoardObservation;
      const systemPrompt = "You are the Nemesis Hive Mind card scanner. Match physical cards by artwork/icons to the official TTS card catalog and pick the single deadliest option for the Xenos.";
      const userPrompt = buildCardScanPrompt({ state: match, scan, boardObservation: obs });

      const response = await providers.invokeStructured({
        sessionId: match.providerSessionId,
        systemPrompt,
        userPrompt,
        images,
        schema: XENO_CARD_SCAN_SCHEMA,
        signal,
      });

      const out = response.decision ?? {};
      const slotIdx = Math.max(0, Math.min(scan.slotCount - 1, Number(out.chosenSlotIndex) || 0));
      const validCard = scan.kind === "attack"
        ? getAttackCard(out.chosenCardId)
        : getEventCard(out.chosenCardId);

      void appendThoughtLog({
        eventType: "card_scan",
        matchId: match.matchId,
        boardId,
        round: match.round,
        turnNumber: match.turnNumber,
        provider: response.providerId ?? null,
        model: response.model ?? null,
        elapsedMs: Math.max(0, now() - scanStartedAt),
        scanKind: scan.kind,
        slotCount: scan.slotCount,
        scannerCropUsed,
        hasCameraImage: images.length > 0,
        boardObservation: obs,
        thoughtProcess: out.thoughtProcess || null,
        identifiedSlots: Array.isArray(out.identifiedSlots) ? out.identifiedSlots : [],
        chosenSlotIndex: slotIdx,
        chosenCardId: validCard?.id ?? out.chosenCardId ?? null,
        chosenCardName: validCard?.name ?? null,
        reasoningPublic: out.reasoningPublic || "",
      });

      match = applyCardScanChoice(match, {
        chosenSlotIndex: slotIdx,
        chosenCardId: validCard?.id ?? out.chosenCardId ?? null,
        candidatesBySlot: Array.isArray(out.identifiedSlots) ? out.identifiedSlots : [],
        detectedCardTitle: out.detectedCardTitle || "",
        detectedCardText: out.detectedCardText || "",
        reasoningPublic: out.reasoningPublic || "",
      }, { now: now() });
      if (response.sessionId) match = { ...match, providerSessionId: response.sessionId };
      await persist();
      broadcast("xeno-ai-card-scan-chosen");
      return { ok: true, snapshot: getPublicSnapshot(boardId) };
    } catch (err) {
      void appendThoughtLog({
        eventType: "card_scan_error",
        matchId: match?.matchId ?? null,
        boardId,
        round: match?.round ?? null,
        turnNumber: match?.turnNumber ?? null,
        elapsedMs: Math.max(0, now() - scanStartedAt),
        scannerCropUsed,
        error: err.message || String(err),
      });
      match = {
        ...match,
        lastError: err.message || String(err),
        activePlay: {
          ...match.activePlay,
          cardScan: { ...match.activePlay.cardScan, status: "awaiting_cards" },
        },
        updatedAt: now(),
      };
      await persist();
      broadcast("xeno-ai-error");
      throw err;
    } finally {
      busy = false;
      activeAbort = null;
    }
  }

  async function selectCardScanManually({
    boardId = getActiveBoardId?.(),
    slotIndex = 0,
    cardId = null,
  } = {}) {
    if (!match || match.boardId !== boardId || !match.activePlay?.cardScan) {
      throw new Error("No active card scan to resolve.");
    }
    match = applyCardScanChoice(match, {
      chosenSlotIndex: slotIndex,
      chosenCardId: cardId,
      reasoningPublic: "Selected manually via Dashboard.",
    }, { now: now() });
    await persist();
    broadcast("xeno-ai-card-scan-chosen");
    return getPublicSnapshot(boardId);
  }

  async function markExecuted({ boardId = getActiveBoardId?.(), boardObservation = null } = {}) {
    if (!match || match.boardId !== boardId) return getPublicSnapshot(boardId);
    const postObs = buildBoardObservationFromDetections(boardObservation);
    if (postObs) {
      previousBoardObservation = lastBoardObservation;
      lastBoardObservation = postObs;
    }
    match = completeActivePlay(match, { now: now() });
    await persist();
    broadcast("xeno-ai-executed");
    return getPublicSnapshot(boardId);
  }

  async function nextRound({ boardId = getActiveBoardId?.(), timeTrackValue = null } = {}) {
    const cfg = boardConfigFor(boardId);
    if (!cfg) throw new Error(`Board "${boardId}" does not support AI Xeno Player.`);
    ensureMatchFor(boardId);
    match = advanceXenoRound(match, { random, now: now(), timeTrackValue });
    await persist();
    broadcast("xeno-ai-next-round");
    return getPublicSnapshot(boardId);
  }

  async function syncTimeTrack({ boardId = getActiveBoardId?.(), value } = {}) {
    if (!isEnabledFor(boardId) || !match || match.boardId !== boardId) return false;
    if (!Number.isInteger(value) || value < 0 || value > 15) return false;
    const prev = match.timeTrackValue;
    match = { ...match, timeTrackValue: value, updatedAt: now() };
    // Time track counts DOWN from 15 -> 1 in Nemesis!
    // If it decremented by 1 and the Xeno Player had already passed (or finished round), auto-draw for the new round!
    if (Number.isInteger(prev) && value === prev - 1 && (match.passedThisRound || match.phase === "passed")) {
      match = advanceXenoRound(match, { random, now: now(), timeTrackValue: value });
      await persist();
      broadcast("xeno-ai-auto-round");
      return true;
    }
    await persist();
    return false;
  }

  async function handleTriggerPadObservation({
    boardId = getActiveBoardId?.(),
    state,
    score = 0,
    cameraConnected = true,
    detectedKind = null,
    heartbeat = false,
    boardObservation = null,
    imageBase64 = null,
    scannerCropUsed = null,
  } = {}) {
    const cfg = boardConfigFor(boardId);
    const prevPadState = triggerPadStatus.state;
    const prevCameraConnected = triggerPadStatus.cameraConnected;
    const prevDetectedKind = triggerPadStatus.detectedKind ?? null;
    const normalizedState = state === "cleared" ? "empty" : (state || "unknown");
    const nextDetectedKind = typeof detectedKind === "string" && detectedKind ? detectedKind : null;
    triggerPadStatus = {
      state: normalizedState,
      lastChangedAt: normalizedState !== prevPadState ? now() : triggerPadStatus.lastChangedAt,
      cameraConnected: Boolean(cameraConnected),
      score: Number(score) || 0,
      detectedKind: nextDetectedKind,
    };

    if (heartbeat) {
      const meaningfulChange = prevCameraConnected !== triggerPadStatus.cameraConnected
        || prevPadState !== triggerPadStatus.state
        || prevDetectedKind !== triggerPadStatus.detectedKind;
      if (meaningfulChange) broadcast("xeno-ai-trigger-status");
      return { action: "heartbeat", snapshot: getPublicSnapshot(boardId) };
    }

    if (!cfg?.enabled || !cfg.triggerZone?.cameraEnabled) {
      broadcast("xeno-ai-trigger-status");
      return { action: "ignored", snapshot: getPublicSnapshot(boardId) };
    }

    ensureMatchFor(boardId);

    if (state === "occupied" && prevPadState !== "occupied") {
      if (match.phase === "standby" || match.phase === "error" || match.phase === "passed") {
        // Marker placed in Trigger Pad -> AI takes its turn!
        const result = await triggerTurn({ boardId, boardObservation, imageBase64, autoAdvanceIfPassed: true });
        return { action: "triggered_turn", ...result };
      }
      if (match.phase === "card_scan" && match.activePlay?.cardScan?.status === "awaiting_cards") {
        const result = await resolveCardScan({ boardId, boardObservation, imageBase64, scannerCropUsed });
        return { action: "scanned_cards", ...result };
      }
    } else if (state === "cleared" && prevPadState === "occupied") {
      if (match.phase === "active_play" || (match.phase === "passed" && match.activePlay)) {
        // Players finished executing the AI's play and removed the marker!
        const snapshot = await markExecuted({ boardId, boardObservation });
        return { action: "marked_executed", snapshot };
      }
    } else if (state === "cards_ready" && match.phase === "card_scan" && match.activePlay?.cardScan?.status === "awaiting_cards") {
      const result = await resolveCardScan({ boardId, boardObservation, imageBase64, scannerCropUsed });
      return { action: "scanned_cards", ...result };
    }

    broadcast("xeno-ai-trigger-status");
    return { action: "noop", snapshot: getPublicSnapshot(boardId) };
  }

  return {
    isEnabledFor,
    getPublicSnapshot,
    getDebugSnapshot,
    getThoughtLogs,
    setEnabled,
    startNewMatch,
    triggerTurn,
    resolveCardScan,
    selectCardScanManually,
    markExecuted,
    nextRound,
    syncTimeTrack,
    handleTriggerPadObservation,
    setTransientHudLayout,
    clearTransientHudLayout,
    onBoardChanged() {
      broadcast("xeno-ai-board-change");
    },
  };
}
