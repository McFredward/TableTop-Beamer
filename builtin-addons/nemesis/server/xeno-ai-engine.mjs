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
  buildLocalScanFocus,
  completeActivePlay,
  createInitialXenoMatch,
  getPublicXenoState,
  mergeAiScoutScanFocus,
  mergeKnownTableSpots,
  mergeTacticalMemory,
  normalizeXenoAiConfig,
  normalizeXenoAiHudLayout,
  syncMatchMetamorphosisRule,
  validateXenoDecision,
} from "../page/domain/xeno-ai.js";
import { getAttackCard, getEventCard } from "../page/domain/xeno-ai-cards.js";
import { isXenoAiSupportedBoard } from "../page/domain/xeno-ai-topology.js";
import { buildXenoSpokenNarration } from "./xeno-ai-narration.mjs";
import {
  XENO_CARD_SCAN_SCHEMA,
  XENO_CHAT_SCHEMA,
  XENO_SCOUT_HIGHLIGHTS_SCHEMA,
  XENO_TURN_DECISION_SCHEMA,
} from "./xeno-ai-schemas.mjs";
import {
  buildCardScanPrompt,
  buildCardScanSystemPrompt,
  buildFastScoutPrompt,
  buildFastScoutSystemPrompt,
  buildXenoChatPrompt,
  buildXenoSystemPrompt,
  buildXenoTurnPrompt,
} from "./xeno-ai-prompts.mjs";

const MAX_VALIDATION_RETRIES = 2;
const MAX_SAVED_SESSIONS = 12;
const OVERLAY_COOLDOWN_MS = 1800;

function cloneObj(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function isSubstantiveMatch(m) {
  return Boolean(m && isXenoAiSupportedBoard(m.boardId) && (
    (m.turnNumber ?? 0) > 0
    || (m.discard?.length ?? 0) > 0
    || Boolean(m.activePlay)
    || (m.chatMessages?.length ?? 0) > 0
  ));
}

function summarizeSession(m) {
  const lastLog = Array.isArray(m.history) && m.history.length ? m.history[m.history.length - 1] : null;
  return {
    matchId: m.matchId,
    boardId: m.boardId,
    round: m.round ?? 1,
    turnNumber: m.turnNumber ?? 0,
    handCount: m.hand?.length ?? 0,
    discardCount: m.discard?.length ?? 0,
    phase: m.phase ?? "standby",
    updatedAt: m.updatedAt ?? Date.now(),
    lastSummary: lastLog?.publicSummary ?? "",
  };
}

export function createXenoAiEngine({
  stateFilePath,
  thoughtLogPath = null,
  lastScanImagePath = null,
  referenceImagePath = null,
  providers,
  voiceService = null,
  getSpeechLanguage = () => "de",
  getBoardConfig,
  getActiveBoardId,
  getLatestCameraJpeg,
  getLatestBoardObjects,
  isCameraConnected = null,
  getCameraStatus = null,
  publishUpdate,
  now = Date.now,
  random = Math.random,
} = {}) {
  // Always start disabled by default on server launch; users explicitly enable (and pick/start a session).
  // The Dashboard AI Xeno Player option is visible by default on supported boards (and can be hidden in Settings -> AI).
  // Viewing the AI's internal thoughts in the Dashboard is disabled by default for maximum unpredictability.
  const enabledByBoard = Object.create(null);
  let showInDashboard = true;
  let allowThoughtViewer = false;
  let transientHudLayoutByBoard = Object.create(null);
  let match = null;
  let savedSessions = [];
  let lastTurnUndoSnapshot = null;
  let undoStack = [];
  let redoStack = [];
  let lastOverlayEndedAt = 0;
  let audioCueSeq = 0;
  let testAudioCue = null;
  let lastBoardObservation = null;
  let previousBoardObservation = null;
  let lastCameraProjection = null;
  let scanSequence = 0;
  let lastScanChoreography = null;
  let recentScoutHistory = [];

  function nextScanPresentationMeta() {
    scanSequence += 1;
    const choreos = ["sweep_lr", "sweep_rl", "sweep_tb", "dual_pincer"];
    const pool = choreos.filter(c => c !== lastScanChoreography);
    const pickIdx = Math.floor(Math.max(0, Math.min(0.999999, Number(random()) || 0)) * pool.length);
    const choreography = pool[pickIdx] ?? choreos[scanSequence % choreos.length];
    lastScanChoreography = choreography;
    const randMix = Math.floor((Number(random()) || 0) * 0x7fffffff);
    const scanSeed = ((now() ^ (scanSequence * 2654435761) ^ randMix) >>> 0) || (scanSequence * 997);
    return { scanSeed, choreography };
  }
  let triggerPadStatus = {
    state: "unknown", // unknown | empty | occupied | occluded
    lastChangedAt: 0,
    cameraConnected: false,
    score: 0,
    detectedKind: null,
    calibrating: false,
  };
  let padCalibratingTimer = null;
  let busy = false;
  let activeAbort = null;
  let activeRun = null; // { kind: "turn" | "card_scan", boardId, abort, restoreMatch, hadDirectOverlay, cancelled: false }
  let writeQueue = Promise.resolve();
  let logWriteQueue = Promise.resolve();

  // Load overhead miniature & corpse reference chart once if available
  let referenceImageBase64 = null;
  if (referenceImagePath) {
    try {
      referenceImageBase64 = readFileSync(referenceImagePath).toString("base64");
    } catch {}
  }

  function upsertSavedSession(m) {
    if (!isSubstantiveMatch(m)) return;
    const clean = cloneObj(m);
    if (clean.phase === "scanning" || clean.phase === "thinking") {
      clean.phase = clean.passedThisRound ? "passed" : "standby";
    }
    clean.audioCue = null;
    const idx = savedSessions.findIndex(s => s.matchId === clean.matchId);
    if (idx >= 0) savedSessions[idx] = clean;
    else savedSessions.unshift(clean);
    savedSessions.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    if (savedSessions.length > MAX_SAVED_SESSIONS) {
      savedSessions = savedSessions.slice(0, MAX_SAVED_SESSIONS);
    }
  }

  // Restore saved sessions from disk (while keeping enabledByBoard OFF by default!)
  try {
    const saved = JSON.parse(readFileSync(stateFilePath, "utf8"));
    if (saved && typeof saved === "object") {
      if (Array.isArray(saved.savedSessions)) {
        for (const s of saved.savedSessions) upsertSavedSession(s);
      }
      if (saved.match && isXenoAiSupportedBoard(saved.match.boardId)) {
        const recovered = cloneObj(saved.match);
        if (recovered.phase === "scanning" || recovered.phase === "thinking") {
          recovered.phase = recovered.passedThisRound ? "passed" : "standby";
        }
        upsertSavedSession(recovered);
      }
      if (saved.lastBoardObservation) lastBoardObservation = saved.lastBoardObservation;
      if (typeof saved.showInDashboard === "boolean") showInDashboard = saved.showInDashboard;
      if (typeof saved.allowThoughtViewer === "boolean") allowThoughtViewer = saved.allowThoughtViewer;
    }
  } catch (err) {
    if (err.code !== "ENOENT") console.warn("[xeno-ai-engine] Could not restore state:", err.message);
  }

  function persist() {
    if (match) upsertSavedSession(match);
    if (!stateFilePath) return Promise.resolve();
    const payload = JSON.stringify({
      schema: "tt-beamer.xeno-ai-runtime.v2",
      savedAt: now(),
      showInDashboard,
      allowThoughtViewer,
      match,
      savedSessions,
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

  const memoryThoughtLogs = [];

  function appendThoughtLog(entry) {
    const record = {
      timestamp: new Date(now()).toISOString(),
      ...entry,
    };
    memoryThoughtLogs.push(record);
    if (memoryThoughtLogs.length > 250) {
      memoryThoughtLogs.splice(0, memoryThoughtLogs.length - 250);
    }
    if (!thoughtLogPath) return Promise.resolve();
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

  async function getThoughtLogs({ limit = 40, matchId = null } = {}) {
    await logWriteQueue;
    const cap = Math.max(1, Math.min(200, Number(limit) || 40));
    const filterByMatch = list => (matchId ? list.filter(item => item?.matchId === matchId) : list);
    if (!thoughtLogPath) {
      return { logPath: null, entries: filterByMatch(memoryThoughtLogs).slice(-cap) };
    }
    try {
      const raw = await readFile(thoughtLogPath, "utf8");
      const lines = raw.split(/\r?\n/).filter(Boolean);
      const parsed = [];
      for (const line of lines) {
        try {
          parsed.push(JSON.parse(line));
        } catch {}
      }
      return { logPath: thoughtLogPath, entries: filterByMatch(parsed).slice(-cap) };
    } catch (err) {
      if (err.code === "ENOENT") {
        return { logPath: thoughtLogPath, entries: filterByMatch(memoryThoughtLogs).slice(-cap) };
      }
      throw err;
    }
  }

  async function getThoughts({ limit = 120, matchId = null } = {}) {
    const { entries } = await getThoughtLogs({ limit, matchId });
    return {
      entries: entries.map(entry => ({
        timestamp: entry.timestamp ?? null,
        eventType: entry.eventType ?? "turn_decision",
        matchId: entry.matchId ?? null,
        boardId: entry.boardId ?? null,
        round: entry.round ?? null,
        turnNumber: entry.turnNumber ?? null,
        attempt: entry.attempt ?? null,
        model: entry.model ?? null,
        elapsedMs: Number.isFinite(entry.elapsedMs) ? entry.elapsedMs : null,
        action: entry.decision?.action ?? entry.chatAction ?? null,
        mode: entry.decision?.mode ?? null,
        chosenCardName: entry.chosenCardName ?? null,
        chosenCardId: entry.chosenCardId ?? null,
        publicDirective: entry.decision?.publicDirective ?? null,
        thoughtProcess: entry.thoughtProcess ?? null,
        tacticalMemory: entry.tacticalMemory ?? null,
        playerMessage: entry.playerMessage ?? null,
        reply: entry.reply ?? null,
        error: entry.error ?? null,
      })),
    };
  }

  function boardConfigFor(boardId = getActiveBoardId?.()) {
    if (!isXenoAiSupportedBoard(boardId)) return null;
    const raw = getBoardConfig?.(boardId);
    const normalized = normalizeXenoAiConfig(raw, boardId);
    if (!normalized) return null;
    // Always off by default until explicitly enabled in this runtime session!
    const runtimeEnabled = Boolean(enabledByBoard[boardId]);
    const transientLayout = transientHudLayoutByBoard[boardId];
    return {
      ...normalized,
      enabled: runtimeEnabled,
      ...(transientLayout && { hudLayout: transientLayout }),
    };
  }

  function hasDirectBoardProjection(m) {
    if (!m) return false;
    if (m.phase === "scanning" || m.phase === "thinking") return true;
    const hasHighlights = Boolean(
      m.activePlay?.highlights?.rooms?.length || m.activePlay?.highlights?.corridors?.length,
    );
    if ((m.phase === "active_play" || m.phase === "card_scan") && hasHighlights) return true;
    return false;
  }

  function isBoardOverlayActive(boardId = getActiveBoardId?.()) {
    if (!isEnabledFor(boardId) || !match || match.boardId !== boardId) return false;
    if (hasDirectBoardProjection(match)) return true;
    if (lastOverlayEndedAt > 0 && now() - lastOverlayEndedAt < OVERLAY_COOLDOWN_MS) return true;
    return false;
  }

  function listSavedSessions(boardId = null) {
    const filtered = boardId
      ? savedSessions.filter(s => s.boardId === boardId)
      : savedSessions;
    return filtered.map(summarizeSession);
  }

  async function deleteSavedSession(matchId) {
    const before = savedSessions.length;
    savedSessions = savedSessions.filter(s => s.matchId !== matchId);
    if (savedSessions.length !== before) {
      await persist();
    }
    return listSavedSessions();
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
      match = syncMatchMetamorphosisRule(
        {
          ...match,
          rules: {
            eventPhaseMode: cfg.eventPhaseMode,
            cardChoiceMode: cfg.cardChoiceMode,
            difficulty: cfg.difficulty,
            excludeMetamorphosis: Boolean(match.rules?.excludeMetamorphosis),
          },
        },
        cfg.excludeMetamorphosis,
        { random },
      );
    }
    return match;
  }

  function sanitizeSnapshotForStack(m) {
    if (!m) return null;
    const copy = cloneObj(m);
    if (copy.phase === "scanning" || copy.phase === "thinking") {
      copy.phase = copy.passedThisRound ? "passed" : "standby";
    }
    if (copy.activePlay?.cardScan?.status === "scanning") {
      copy.activePlay.cardScan.status = "awaiting_cards";
    }
    copy.scanFocus = null;
    copy.audioCue = null;
    return copy;
  }

  function pushUndoState(stateBeforeChange) {
    const clean = sanitizeSnapshotForStack(stateBeforeChange);
    if (!clean) return;
    undoStack.push(clean);
    if (undoStack.length > 12) undoStack = undoStack.slice(-12);
    redoStack = [];
  }

  function getCameraConnected() {
    return typeof isCameraConnected === "function" ? Boolean(isCameraConnected()) : true;
  }

  function getCameraHealthSummary() {
    const raw = typeof getCameraStatus === "function" ? getCameraStatus() : null;
    if (!raw || typeof raw !== "object") return null;
    return {
      status: raw.status || (getCameraConnected() ? "streaming" : "stale"),
      frozen: Boolean(raw.frozen),
      healing: Boolean(raw.healing),
      detail: raw.detail || null,
      staleMs: Number(raw.staleMs) || 0,
      frozenMs: Number(raw.frozenMs) || 0,
    };
  }

  function getPublicSnapshot(boardId = getActiveBoardId?.()) {
    const cfg = boardConfigFor(boardId);
    const cameraConnected = getCameraConnected();
    const cameraStatus = getCameraHealthSummary();
    if (!cfg) {
      return { supported: false, enabled: false, showInDashboard, allowThoughtViewer, cameraConnected, cameraStatus, config: null, match: null, savedSessions: [] };
    }
    const activeMatch = cfg.enabled ? ensureMatchFor(boardId) : (match?.boardId === boardId ? match : null);
    const isActiveScan = Boolean(
      activeMatch && (
        (activeRun && activeRun.boardId === boardId && (activeRun.kind === "turn" || activeRun.kind === "card_scan"))
        || activeMatch.phase === "scanning"
        || activeMatch.phase === "thinking"
        || (activeMatch.phase === "card_scan" && activeMatch.activePlay?.cardScan?.status === "scanning")
      )
    );
    const canUndoLastTurn = Boolean(activeMatch && lastTurnUndoSnapshot && lastTurnUndoSnapshot.matchId === activeMatch.matchId);
    const canUndo = Boolean(
      isActiveScan
      || (activeMatch && undoStack.length > 0 && undoStack[undoStack.length - 1]?.matchId === activeMatch.matchId)
    );
    const canRedo = Boolean(!isActiveScan && activeMatch && redoStack.length > 0 && redoStack[redoStack.length - 1]?.matchId === activeMatch.matchId);
    return {
      boardId,
      supported: true,
      enabled: cfg.enabled,
      showInDashboard,
      allowThoughtViewer,
      cameraConnected,
      cameraStatus,
      busy,
      config: cfg,
      voiceStatus: voiceService?.getStatus?.(getSpeechLanguage?.() || "de", cfg?.audio?.voiceProfile, cfg?.audio?.voiceModel) ?? null,
      testAudioCue,
      savedSessions: listSavedSessions(boardId),
      match: activeMatch
        ? getPublicXenoState(activeMatch, { triggerPad: triggerPadStatus, canUndoLastTurn, canUndo, canRedo })
        : null,
    };
  }

  function nextCueMeta(kind, extra = {}) {
    audioCueSeq += 1;
    return {
      id: `xcue_${now().toString(36)}_${audioCueSeq}`,
      seq: audioCueSeq,
      kind,
      mode: extra.mode ?? null,
      intruderType: extra.intruderType ?? null,
      specialEffectId: extra.specialEffectId ?? null,
      breakDoor: Boolean(extra.breakDoor),
      sourceRoomId: extra.sourceRoomId ?? null,
      targetRoomId: extra.targetRoomId ?? null,
      voiceClipUrl: extra.voiceClipUrl ?? null,
      voiceProvider: extra.voiceProvider ?? null,
      voiceProfile: extra.voiceProfile ?? "abyss",
      spokenText: extra.spokenText ?? "",
      language: extra.language ?? (getSpeechLanguage?.() || "de"),
      fallback: extra.fallback ?? null,
      isTest: Boolean(extra.isTest),
      testMode: extra.testMode ?? null,
      createdAt: now(),
    };
  }

  async function buildAudioCueForMatch(m, cfg, { kindOverride = null, allowInstallWait = false } = {}) {
    if (!m && !kindOverride) return null;
    const lang = getSpeechLanguage?.() || "de";
    const voiceProfile = cfg?.audio?.voiceProfile || "abyss";
    const voiceModel = cfg?.audio?.voiceModel || "";
    const status = voiceService?.getStatus?.(lang, voiceProfile, voiceModel);
    // If voiceService exposes per-model status (`selectedModelReady`), require an installed selected model;
    // mocks in lightweight tests that omit `selectedModelReady` continue working seamlessly.
    const modelReady = status?.selectedModelReady !== undefined ? Boolean(status.selectedModelReady) : true;
    const voiceWanted = Boolean(cfg?.audio?.voiceEnabled && voiceService && modelReady);
    const ap = m?.activePlay ?? null;
    const dec = ap?.decision ?? null;
    const card = ap?.card ?? null;
    const scan = ap?.cardScan ?? null;

    let kind = kindOverride;
    let mode = ap?.mode ?? null;
    let intruderType = dec?.move?.intruderType ?? dec?.attack?.intruderType ?? dec?.effect?.intruderType ?? null;
    let sourceRoomId = dec?.move?.fromRoom ?? dec?.effect?.fromRoom ?? null;
    let targetRoomId = dec?.move?.toRoom ?? dec?.attack?.room ?? dec?.effect?.targetRoom ?? dec?.effect?.toRoom ?? null;
    let targetCharacter = dec?.attack?.targetCharacter ?? dec?.effect?.targetCharacter ?? null;
    let corridorNumber = card?.moveDirection ?? null;
    let breakDoor = Boolean(dec?.move?.breakDoor);
    let specialEffectId = card?.specialEffectId ?? null;
    let specialEffectName = card?.specialEffectName ?? null;
    let requiredCount = scan?.slotCount ?? null;
    let chosenCardName = scan?.chosenCardName ?? null;
    let chosenCardText = scan?.chosenCardText ?? null;
    let keptCount = Number.isInteger(ap?.keptCount)
      ? ap.keptCount
      : (Number.isInteger(m?.lastPassSummary?.keptCount) ? m.lastPassSummary.keptCount : null);

    if (!kind) {
      if (m.phase === "scanning" || m.phase === "thinking") {
        kind = "scanning";
      } else if (m.phase === "passed" || ap?.action === "pass") {
        kind = "pass";
      } else if (m.phase === "card_scan") {
        kind = scan?.kind === "event" ? "event_scan" : "attack_scan";
      } else if (m.phase === "active_play") {
        if (scan?.status === "chosen" && scan?.kind === "event") {
          kind = "event_chosen";
        } else if (mode === "move") {
          kind = "move";
        } else if (mode === "attack") {
          kind = "attack";
        } else if (mode === "effect") {
          kind = "effect";
        }
      }
    }

    if (!kind) return null;

    const spokenKinds = new Set(["move", "attack", "attack_scan", "effect", "event_scan", "event_chosen", "pass", "test"]);
    let voiceClipUrl = null;
    let voiceProvider = null;
    let spokenText = "";
    let fallback = null;

    if (voiceWanted && spokenKinds.has(kind)) {
      spokenText = buildXenoSpokenNarration({
        kind,
        intruderType,
        sourceRoomId,
        targetRoomId,
        targetCharacter,
        corridorNumber,
        breakDoor,
        specialEffectId,
        specialEffectName,
        requiredCount,
        attackDrawCount: card?.attackDrawCount ?? null,
        chosenCardName,
        chosenCardText,
        keptCount,
        fallbackSummary: ap?.publicDirective ?? "",
      }, {
        language: lang,
        markerPadEnabled: cfg?.triggerZone?.cameraEnabled !== false,
        padOccupied: triggerPadStatus.state === "occupied",
      });
      if (spokenText) {
        const expectedMatchId = m?.matchId ?? null;
        const expectedTurn = m?.turnNumber ?? null;
        const expectedPhase = m?.phase ?? null;
        const synthPromise = voiceService.synthesize(spokenText, {
          language: lang,
          ...(voiceModel ? { voiceModel } : {}),
          voiceProfile,
          allowInstallWait,
        });

        // Fast inline wait (180ms) for cached clips or instant mocks; for live GPU/cloud synthesis (~1-2s),
        // return the visual + SFX cue IMMEDIATELY so players never wait, then stream a `voice_only` follow-up
        // the instant the studio WAV finishes!
        const raceSentinel = Symbol("pending");
        let inlineResult = raceSentinel;
        try {
          inlineResult = await Promise.race([
            synthPromise,
            new Promise(resolve => setTimeout(() => resolve(raceSentinel), 180)),
          ]);
        } catch (err) {
          console.warn("[xeno-ai-engine] Voice synthesis error:", err.message);
          inlineResult = null;
        }

        if (inlineResult === raceSentinel) {
          void synthPromise.then(synth => {
            if (!synth || (!synth.clipUrl && synth.fallback !== "browser-speech")) return;
            if (!match || match.matchId !== expectedMatchId || match.turnNumber !== expectedTurn || match.phase !== expectedPhase) {
              return;
            }
            match = {
              ...match,
              audioCue: nextCueMeta("voice_only", {
                mode,
                intruderType,
                specialEffectId,
                breakDoor,
                sourceRoomId,
                targetRoomId,
                voiceClipUrl: synth.clipUrl ?? null,
                voiceProvider: synth.provider ?? null,
                voiceProfile,
                spokenText,
                language: lang,
                fallback: synth.fallback ?? null,
              }),
            };
            broadcast("xeno-ai-voice-ready");
          }).catch(err => {
            console.warn("[xeno-ai-engine] Background voice synthesis failed:", err.message);
          });
        } else if (inlineResult) {
          voiceClipUrl = inlineResult.clipUrl ?? null;
          voiceProvider = inlineResult.provider ?? null;
          fallback = inlineResult.fallback ?? null;
        }
      }
    }

    return nextCueMeta(kind, {
      mode,
      intruderType,
      specialEffectId,
      breakDoor,
      sourceRoomId,
      targetRoomId,
      voiceClipUrl,
      voiceProvider,
      voiceProfile,
      spokenText,
      language: lang,
      fallback,
    });
  }

  async function triggerAudioTest({
    boardId = getActiveBoardId?.(),
    testMode = "voice",
    kind = "test",
    voiceModel = null,
    voiceProfile = null,
  } = {}) {
    const lang = getSpeechLanguage?.() || "de";
    const cfg = boardConfigFor(boardId);
    const activeProfile = voiceProfile || cfg?.audio?.voiceProfile || "abyss";
    const activeModel = voiceModel !== null && voiceModel !== undefined ? voiceModel : (cfg?.audio?.voiceModel || "");
    const wantVoice = testMode === "voice" || testMode === "both";
    let voiceClipUrl = null;
    let voiceProvider = null;
    let spokenText = "";
    let fallback = null;

    if (wantVoice && voiceService) {
      const st = voiceService.getStatus?.(lang, activeProfile, activeModel);
      if (st?.selectedModelReady === false) {
        return {
          ok: false,
          error: "Select and install a Voice Model before testing voice narration.",
          voiceStatus: st,
        };
      }
      spokenText = buildXenoSpokenNarration({ kind: "test" }, { language: lang });
      const synth = await voiceService.synthesize(spokenText, {
        language: lang,
        ...(activeModel ? { voiceModel: activeModel } : {}),
        voiceProfile: activeProfile,
        allowInstallWait: false,
      });
      if (synth) {
        voiceClipUrl = synth.clipUrl ?? null;
        voiceProvider = synth.provider ?? null;
        fallback = synth.fallback ?? null;
      }
    }

    testAudioCue = nextCueMeta(testMode === "sfx" ? (kind || "attack") : "test", {
      mode: testMode === "sfx" ? (kind || "attack") : "attack",
      intruderType: "Queen",
      targetRoomId: "016",
      voiceClipUrl,
      voiceProvider,
      voiceProfile: activeProfile,
      spokenText,
      language: lang,
      fallback,
      isTest: true,
      testMode,
    });
    broadcast("xeno-ai-audio-test");
    return {
      ok: true,
      cue: testAudioCue,
      voiceStatus: voiceService?.getStatus?.(lang, activeProfile, activeModel) ?? null,
    };
  }

  function getVoiceStatus(boardId = getActiveBoardId?.()) {
    const cfg = boardConfigFor(boardId);
    return voiceService?.getStatus?.(getSpeechLanguage?.() || "de", cfg?.audio?.voiceProfile, cfg?.audio?.voiceModel) ?? null;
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

  function collectImages(customImageBase64 = null, { includeReference = false, closeUpImageBase64 = null } = {}) {
    const images = [];
    if (typeof customImageBase64 === "string" && customImageBase64.length > 64) {
      const cleaned = customImageBase64.replace(/^data:image\/\w+;base64,/, "");
      images.push({ base64: cleaned, mimeType: "image/jpeg" });
    } else {
      const latest = getLatestCameraJpeg?.();
      if (latest?.jpeg && Buffer.isBuffer(latest.jpeg)) {
        images.push({ base64: latest.jpeg.toString("base64"), mimeType: "image/jpeg" });
      }
    }
    if (typeof closeUpImageBase64 === "string" && closeUpImageBase64.length > 64) {
      const cleanedCloseUp = closeUpImageBase64.replace(/^data:image\/\w+;base64,/, "");
      images.push({ base64: cleanedCloseUp, mimeType: "image/jpeg" });
    }
    if (includeReference && referenceImageBase64 && images.length > 0) {
      images.push({ base64: referenceImageBase64, mimeType: "image/jpeg" });
    }
    return images;
  }

  async function setEnabled(boardId, enabled, { sessionId = null, startNew = false } = {}) {
    const target = boardId || getActiveBoardId?.();
    if (!isXenoAiSupportedBoard(target)) {
      throw new Error(`AI Intruder Player is only supported on Nemesis & Nemesis: Lockdown boards (A & B).`);
    }
    const wantEnable = Boolean(enabled);
    if (!wantEnable) {
      if (activeRun && activeRun.boardId === target) {
        activeRun.cancelled = true;
        try { activeRun.abort.abort(); } catch {}
        activeRun = null;
        activeAbort = null;
        busy = false;
      }
      if (match) upsertSavedSession(match);
      if (isBoardOverlayActive(target)) lastOverlayEndedAt = now();
      enabledByBoard[target] = false;
      voiceService?.shutdown?.();
      await persist();
      broadcast("xeno-ai-toggle");
      return getPublicSnapshot(target);
    }

    const cfg = boardConfigFor(target);
    showInDashboard = true;
    enabledByBoard[target] = true;
    if (cfg?.audio?.voiceEnabled === true && cfg?.audio?.voiceModel) {
      voiceService?.warmupModel?.(cfg.audio.voiceModel);
    }
    if (sessionId) {
      const found = savedSessions.find(s => s.matchId === sessionId && s.boardId === target);
      if (!found) {
        throw new Error(`Saved session "${sessionId}" not found for board "${target}".`);
      }
      match = syncMatchMetamorphosisRule(
        {
          ...cloneObj(found),
          rules: {
            eventPhaseMode: cfg.eventPhaseMode,
            cardChoiceMode: cfg.cardChoiceMode,
            difficulty: cfg.difficulty,
            excludeMetamorphosis: Boolean(found.rules?.excludeMetamorphosis),
          },
          updatedAt: now(),
        },
        cfg.excludeMetamorphosis,
        { random },
      );
      lastTurnUndoSnapshot = null;
    } else if (startNew) {
      if (match) upsertSavedSession(match);
      match = createInitialXenoMatch({ boardId: target, config: cfg, random, now: now() });
      lastTurnUndoSnapshot = null;
      lastBoardObservation = null;
      previousBoardObservation = null;
    } else {
      ensureMatchFor(target);
    }
    await persist();
    broadcast("xeno-ai-toggle");
    return getPublicSnapshot(target);
  }

  async function setShowInDashboard(visible, boardId = getActiveBoardId?.()) {
    const next = Boolean(visible);
    showInDashboard = next;
    if (!next) {
      if (match) upsertSavedSession(match);
      for (const b of Object.keys(enabledByBoard)) {
        if (enabledByBoard[b]) {
          if (isBoardOverlayActive(b)) lastOverlayEndedAt = now();
          enabledByBoard[b] = false;
        }
      }
      voiceService?.shutdown?.();
    }
    await persist();
    broadcast("xeno-ai-visibility");
    return getPublicSnapshot(boardId);
  }

  async function setAllowThoughtViewer(allowed, boardId = getActiveBoardId?.()) {
    allowThoughtViewer = Boolean(allowed);
    await persist();
    broadcast("xeno-ai-thought-visibility");
    return getPublicSnapshot(boardId);
  }

  function isThoughtViewerAllowed() {
    return allowThoughtViewer;
  }

  async function startNewMatch(boardId = getActiveBoardId?.()) {
    const cfg = boardConfigFor(boardId);
    if (!cfg) throw new Error(`Board "${boardId}" does not support AI Intruder Player.`);
    if (activeRun) {
      activeRun.cancelled = true;
      try { activeRun.abort.abort(); } catch {}
      activeRun = null;
    }
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
    if (match) upsertSavedSession(match);
    busy = false;
    match = createInitialXenoMatch({ boardId, config: cfg, random, now: now() });
    lastTurnUndoSnapshot = null;
    undoStack = [];
    redoStack = [];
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
    closeUpImageBase64 = null,
    autoAdvanceIfPassed = true,
    localTableSpots = null,
    cameraProjection = null,
  } = {}) {
    const cfg = boardConfigFor(boardId);
    if (!cfg?.enabled) {
      throw new Error("AI Intruder Player is disabled on the current board.");
    }
    if (busy) {
      return { skipped: true, reason: "already-thinking", snapshot: getPublicSnapshot(boardId) };
    }
    const hasCustomImage = typeof imageBase64 === "string" && imageBase64.length > 64;
    if (typeof isCameraConnected === "function" && !getCameraConnected() && !hasCustomImage) {
      const camHealth = getCameraHealthSummary();
      const camErr = camHealth?.healing
        ? "Board camera is recovering on the Pi — wait a few seconds for a live frame before triggering the turn."
        : camHealth?.frozen
          ? "Board camera image froze — automatic USB recovery is running. Wait for a fresh frame."
          : "Board camera stream interrupted — cannot take a turn without a live image. Waiting for recovery…";
      ensureMatchFor(boardId);
      match = { ...match, lastError: camErr, updatedAt: now() };
      broadcast("xeno-ai-camera-offline");
      throw new Error(camErr);
    }
    ensureMatchFor(boardId);

    // Save clean undo snapshot BEFORE advancing/executing so players can ask Xeno to undo & replay a mistaken turn!
    const preTurnUndoCandidate = cloneObj(match);

    // If AI already passed this round and players trigger again, cleanly start the next round!
    if (match.passedThisRound && autoAdvanceIfPassed) {
      match = advanceXenoRound(match, { random, now: now() });
    } else if (match.activePlay) {
      // Finalize any previously displayed play before taking a new turn
      const wasPassed = Boolean(match.passedThisRound);
      match = completeActivePlay(match, { now: now() });
      if (!wasPassed && match.passedThisRound) {
        // Last played card left 0 cards in hand -> completeActivePlay auto-passed this round immediately!
        lastTurnUndoSnapshot = preTurnUndoCandidate;
        pushUndoState(preTurnUndoCandidate);
        const passAudioCue = await buildAudioCueForMatch(match, cfg);
        if (passAudioCue) match = { ...match, audioCue: passAudioCue };
        await persist();
        broadcast("xeno-ai-turn-ready");
        return { ok: true, snapshot: getPublicSnapshot(boardId) };
      }
    }

    const abort = new AbortController();
    const signal = abort.signal;
    const run = {
      kind: "turn",
      boardId,
      abort,
      restoreMatch: cloneObj(preTurnUndoCandidate),
      hadDirectOverlay: true,
      cancelled: false,
    };
    busy = true;
    activeAbort = abort;
    activeRun = run;
    const turnStartedAt = now();
    let scoutAbort = null;
    let scoutTimer = null;

    if (cameraProjection && typeof cameraProjection === "object" && (cameraProjection.camToProjH || cameraProjection.camToBoardH)) {
      lastCameraProjection = { ...cameraProjection, boardId };
    }
    const effectiveProjection = lastCameraProjection?.boardId === boardId ? lastCameraProjection : null;

    try {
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

      // Build instant zero-latency focus targets (on-board active rooms + off-board tabletop/player-board hotspots
      // merged with AI-learned player-board locations from Turn 1+) BEFORE entering scanning!
      const { scanSeed, choreography } = nextScanPresentationMeta();
      const initialScanFocus = cfg.boardHighlights?.enabled !== false
        ? buildLocalScanFocus({
            boardId,
            boardObservation: currentObs,
            previousObservation: prevObs,
            knownTableSpots: match.knownTableSpots ?? [],
            localTableSpots: Array.isArray(localTableSpots) ? localTableSpots : [],
            cameraProjection: effectiveProjection,
            hudLayout: cfg.hudLayout,
            turn: match.turnNumber + 1,
            scanSeed,
            choreography,
            now: now(),
          })
        : null;

      match = {
        ...match,
        phase: "scanning",
        scanFocus: initialScanFocus,
        lastError: null,
        audioCue: nextCueMeta("scanning"),
        updatedAt: now(),
      };
      broadcast("xeno-ai-scanning");

      // Fast-path instant PASS (< 10ms!) when the Xeno Player has 0 cards remaining in hand:
      // per official Page 27 rules, PASS (keepCardId: null) is the ONLY legal move — no need to wait 20-30s for an LLM!
      if (!match.hand.length) {
        const autoPassDecision = {
          action: "pass",
          cardId: null,
          mode: null,
          keepCardId: null,
          move: null,
          attack: null,
          effect: null,
          publicDirective: `The Hive Mind has 0 cards left and PASSES for Round ${match.round}. Proceed to the Event Phase once all players pass.`,
          thoughtProcess: "Fast-path auto-pass: 0 cards remaining in hand, so PASS is the only legal move.",
        };
        void appendThoughtLog({
          eventType: "turn_decision",
          matchId: match.matchId,
          boardId,
          round: match.round,
          turnNumber: match.turnNumber + 1,
          attempt: 1,
          provider: "auto-rules",
          model: "instant-pass",
          elapsedMs: Math.max(0, now() - turnStartedAt),
          hasCameraImage: false,
          hand: [],
          deckCount: match.deck.length,
          discardCount: match.discard.length,
          boardObservation: currentObs,
          thoughtProcess: autoPassDecision.thoughtProcess,
          decision: autoPassDecision,
          validationErrors: [],
        });
        lastTurnUndoSnapshot = preTurnUndoCandidate;
        pushUndoState(preTurnUndoCandidate);
        match = applyXenoDecision(match, autoPassDecision, {
          now: now(),
          boardSummary: currentObs ? `Time:${currentObs.timeTrackValue ?? "?"}` : "",
        });
        const passAudioCue = await buildAudioCueForMatch(match, cfg);
        if (passAudioCue) match = { ...match, audioCue: passAudioCue };
        await persist();
        broadcast("xeno-ai-turn-ready");
        return { ok: true, snapshot: getPublicSnapshot(boardId) };
      }

      // On resumed CLI sessions (providerSessionId already established), the overhead miniature reference chart
      // is already in conversation history — skip re-sending it on Turn 2+ to cut latency dramatically!
      const hasCloseUpImage = typeof closeUpImageBase64 === "string" && closeUpImageBase64.length > 64;
      const images = collectImages(imageBase64, {
        includeReference: !match.providerSessionId,
        closeUpImageBase64: hasCloseUpImage ? closeUpImageBase64 : null,
      });

      match = { ...match, phase: "thinking", updatedAt: now() };
      broadcast("xeno-ai-thinking");

      // Optional Option B ("Live AI Scout Highlights"): non-blocking parallel fast vision scout
      // that runs alongside the main AI turn (+0s total wait time!) and upgrades live on-board &
      // off-board focus reticles ~2-4s into thinking. Aborted immediately when the main AI finishes.
      if (
        cfg.boardHighlights?.enabled !== false
        && cfg.boardHighlights?.liveScoutHighlights === true
        && images.length > 0
        && typeof providers?.invokeFastScout === "function"
      ) {
        const expectedMatchId = match.matchId;
        const expectedTurn = match.turnNumber;
        scoutAbort = new AbortController();
        const abortScout = () => {
          try { scoutAbort?.abort(); } catch {}
        };
        signal.addEventListener("abort", abortScout, { once: true });
        scoutTimer = setTimeout(abortScout, 15_000);
        void providers.invokeFastScout({
          systemPrompt: buildFastScoutSystemPrompt(),
          schema: XENO_SCOUT_HIGHLIGHTS_SCHEMA,
          userPrompt: buildFastScoutPrompt({
            boardId,
            boardObservation: currentObs,
            recentScoutHistory,
            turnNumber: expectedTurn,
            scanSeed,
          }),
          images: [images[0]],
          signal: scoutAbort.signal,
        }).then(scoutRes => {
          if (scoutAbort?.signal?.aborted) return;
          if (!match || match.matchId !== expectedMatchId || match.turnNumber !== expectedTurn) return;
          if (match.phase !== "scanning" && match.phase !== "thinking") return;
          const scoutDecision = scoutRes?.decision;
          if (!scoutDecision || typeof scoutDecision !== "object") return;
          const nextFocus = mergeAiScoutScanFocus(match.scanFocus, scoutDecision, {
            boardId,
            cameraProjection: effectiveProjection,
            hudLayout: cfg.hudLayout,
            scanSeed,
            choreography,
            now: now(),
          });
          const nextKnown = mergeKnownTableSpots(
            match.knownTableSpots,
            Array.isArray(scoutDecision.tableSpots) ? scoutDecision.tableSpots : [],
            { turn: expectedTurn },
          );
          if (nextFocus) {
            recentScoutHistory = [
              ...recentScoutHistory.slice(-2),
              {
                rooms: (nextFocus.rooms ?? []).map(r => r.room),
                spots: (nextFocus.tableSpots ?? []).map(s => s.label || s.category || "spot"),
              },
            ];
            match = {
              ...match,
              scanFocus: nextFocus,
              knownTableSpots: nextKnown,
              updatedAt: now(),
            };
            broadcast("xeno-ai-scan-focus");
          }
        }).catch(() => {
          // Non-critical visual enhancement — silently ignore scout timeouts/aborts/errors.
        });
      }

      // Keep match rules synced with latest board config so mid-match playstyle / house-rule switches take effect immediately
      if (
        match.rules?.difficulty !== cfg.difficulty
        || match.rules?.eventPhaseMode !== cfg.eventPhaseMode
        || Boolean(match.rules?.excludeMetamorphosis) !== Boolean(cfg.excludeMetamorphosis)
      ) {
        match = syncMatchMetamorphosisRule(
          {
            ...match,
            rules: {
              ...(match.rules ?? {}),
              difficulty: cfg.difficulty,
              eventPhaseMode: cfg.eventPhaseMode,
              cardChoiceMode: cfg.cardChoiceMode,
            },
          },
          cfg.excludeMetamorphosis,
          { random },
        );
      }

      const systemPrompt = buildXenoSystemPrompt({
        boardId,
        difficulty: cfg.difficulty,
        eventPhaseMode: cfg.eventPhaseMode,
        excludeMetamorphosis: Boolean(cfg.excludeMetamorphosis),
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
          hasCloseUpImage,
          hasReferenceImage: !match.providerSessionId && Boolean(referenceImageBase64),
        });
        const response = await providers.invokeStructured({
          sessionId: nextSessionId,
          systemPrompt,
          userPrompt,
          images,
          schema: XENO_TURN_DECISION_SCHEMA,
          signal,
        });
        if (run.cancelled || signal.aborted) {
          return { ok: true, cancelled: true, snapshot: getPublicSnapshot(boardId) };
        }
        if (response.sessionId) nextSessionId = response.sessionId;
        const check = validateXenoDecision(match, response.decision, { boardObservation: currentObs });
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
          hasCloseUpImage,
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
                observedTableSpots: Array.isArray(response.decision.observedTableSpots) ? response.decision.observedTableSpots : [],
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

      lastTurnUndoSnapshot = preTurnUndoCandidate;
      pushUndoState(preTurnUndoCandidate);
      const existingChat = Array.isArray(match.chatMessages) ? [...match.chatMessages] : [];
      const qText = typeof decision.clarificationQuestion === "string" ? decision.clarificationQuestion.trim() : "";
      let nextHasUnread = Boolean(match.hasUnreadQuestion);
      if (qText) {
        existingChat.push({
          id: `msg-${now().toString(36)}-q`,
          role: "xeno",
          kind: "question",
          text: qText,
          at: now(),
        });
        nextHasUnread = true;
      }

      match = applyXenoDecision(
        {
          ...match,
          providerSessionId: nextSessionId,
          chatMessages: existingChat.slice(-40),
          hasUnreadQuestion: nextHasUnread,
        },
        decision,
        { now: now(), boardSummary: currentObs ? `Time:${currentObs.timeTrackValue ?? "?"}` : "" },
      );
      if (match.phase === "card_scan" && match.activePlay?.cardScan) {
        match = {
          ...match,
          activePlay: {
            ...match.activePlay,
            cardScan: {
              ...match.activePlay.cardScan,
              // Single-pad flow: if the cube is currently sitting on the Trigger Pad, players lay the physical
              // cards into the dark scanner slots and remove the cube to start scanning immediately!
              // If the pad is already empty (e.g. triggered from Dashboard), dropping the cube scans.
              padGate: triggerPadStatus.state === "occupied" ? "remove_to_scan" : "ready_to_scan",
            },
          },
        };
      }
      if (run.cancelled || signal.aborted) {
        return { ok: true, cancelled: true, snapshot: getPublicSnapshot(boardId) };
      }
      const turnAudioCue = await buildAudioCueForMatch(match, cfg);
      if (run.cancelled || signal.aborted) {
        return { ok: true, cancelled: true, snapshot: getPublicSnapshot(boardId) };
      }
      if (turnAudioCue) match = { ...match, audioCue: turnAudioCue };
      // When the scanning laser finishes directly into PASS or a non-highlighted play on the side HUD,
      // apply the brief fade-out cooldown so the fading crimson beam never false-triggers board cameras;
      // after 1.8s normal board triggers resume even while the red cube stays on the side Trigger Pad!
      if (match.phase === "passed" || (match.phase === "active_play" && !hasDirectBoardProjection(match))) {
        lastOverlayEndedAt = now();
      }
      await persist();
      broadcast("xeno-ai-turn-ready");
      return { ok: true, snapshot: getPublicSnapshot(boardId) };
    } catch (err) {
      if (run.cancelled || signal.aborted) {
        return { ok: true, cancelled: true, snapshot: getPublicSnapshot(boardId) };
      }
      void appendThoughtLog({
        eventType: "turn_error",
        matchId: match?.matchId ?? null,
        boardId,
        round: match?.round ?? null,
        turnNumber: match?.turnNumber ?? null,
        elapsedMs: Math.max(0, now() - turnStartedAt),
        error: err.message || String(err),
      });
      lastOverlayEndedAt = now();
      match = {
        ...match,
        phase: "error",
        scanFocus: null,
        lastError: err.message || String(err),
        audioCue: nextCueMeta("stop_scan"),
        updatedAt: now(),
      };
      await persist();
      broadcast("xeno-ai-error");
      throw err;
    } finally {
      if (scoutTimer) {
        clearTimeout(scoutTimer);
        scoutTimer = null;
      }
      if (scoutAbort) {
        try { scoutAbort.abort(); } catch {}
        scoutAbort = null;
      }
      if (activeRun === run) {
        busy = false;
        activeAbort = null;
        activeRun = null;
      }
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
    const hasCustomScanImage = typeof imageBase64 === "string" && imageBase64.length > 64;
    if (typeof isCameraConnected === "function" && !getCameraConnected() && !hasCustomScanImage) {
      const camHealth = getCameraHealthSummary();
      const camErr = camHealth?.healing
        ? "Board camera is recovering on the Pi — wait for a live frame before scanning cards."
        : camHealth?.frozen
          ? "Board camera image froze — automatic USB recovery is running. Wait for a fresh frame."
          : "Board camera stream interrupted — cannot scan physical cards without a live camera image.";
      match = {
        ...match,
        lastError: camErr,
        activePlay: {
          ...match.activePlay,
          cardScan: { ...match.activePlay.cardScan, lastWarning: camErr },
        },
        updatedAt: now(),
      };
      broadcast("xeno-ai-camera-offline");
      throw new Error(camErr);
    }
    const preScanSnapshot = cloneObj(match);
    const abort = new AbortController();
    const signal = abort.signal;
    const run = {
      kind: "card_scan",
      boardId,
      abort,
      restoreMatch: preScanSnapshot,
      hadDirectOverlay: hasDirectBoardProjection(match),
      cancelled: false,
    };
    busy = true;
    activeAbort = abort;
    activeRun = run;
    const scanStartedAt = now();
    try {
      const scan = match.activePlay.cardScan;
      match = {
        ...match,
        audioCue: nextCueMeta("scanning"),
        activePlay: { ...match.activePlay, cardScan: { ...scan, status: "scanning" } },
        updatedAt: now(),
      };
      broadcast("xeno-ai-card-scanning");

      const images = collectImages(imageBase64);
      void saveLastScanImage(images);
      const obs = buildBoardObservationFromDetections(boardObservation) ?? lastBoardObservation;
      const activeDifficulty = boardConfigFor(boardId)?.difficulty ?? match.rules?.difficulty ?? "tactical";
      const systemPrompt = buildCardScanSystemPrompt({ difficulty: activeDifficulty });
      const userPrompt = buildCardScanPrompt({ state: match, scan, boardObservation: obs, difficulty: activeDifficulty });

      const response = await providers.invokeStructured({
        sessionId: match.providerSessionId,
        effort: "low",
        systemPrompt,
        userPrompt,
        images,
        schema: XENO_CARD_SCAN_SCHEMA,
        signal,
      });
      if (run.cancelled || signal.aborted) {
        return { ok: true, cancelled: true, snapshot: getPublicSnapshot(boardId) };
      }

      const out = response.decision ?? {};
      const identifiedSlots = Array.isArray(out.identifiedSlots)
        ? out.identifiedSlots.filter(s => s && typeof s.cardId === "string" && s.cardId.trim().length > 0)
        : [];
      const rawSlotIdx = Number(out.chosenSlotIndex);
      const validCard = scan.kind === "attack"
        ? getAttackCard(out.chosenCardId)
        : getEventCard(out.chosenCardId);
      const noCardsDetected = (
        !Number.isInteger(rawSlotIdx)
        || rawSlotIdx < 0
        || rawSlotIdx >= scan.slotCount
        || (identifiedSlots.length === 0 && !validCard && !String(out.chosenCardId || "").trim())
        || (!validCard && !String(out.chosenCardId || "").trim())
      );

      if (noCardsDetected) {
        const warning = String(out.reasoningPublic || "").trim()
          || `No ${scan.kind === "attack" ? "Intruder Attack" : "Event"} cards were visible in the scanner slots. Place all ${scan.slotCount} cards face-up and scan again.`;
        void appendThoughtLog({
          eventType: "card_scan_empty",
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
          identifiedSlots: [],
          chosenSlotIndex: -1,
          chosenCardId: "",
          chosenCardName: null,
          reasoningPublic: warning,
        });
        // Keep phase === "card_scan" intact so players can finish laying down cards and scan again (never repeat the old attack speech!).
        match = {
          ...match,
          ...(response.sessionId && { providerSessionId: response.sessionId }),
          audioCue: nextCueMeta("stop_scan"),
          activePlay: {
            ...match.activePlay,
            cardScan: {
              ...match.activePlay.cardScan,
              status: "awaiting_cards",
              padGate: triggerPadStatus.state === "occupied" ? "remove_to_scan" : "ready_to_scan",
              lastWarning: warning,
            },
          },
          updatedAt: now(),
        };
        await persist();
        broadcast("xeno-ai-card-scan-retry");
        return { ok: false, retryNeeded: true, warning, snapshot: getPublicSnapshot(boardId) };
      }

      const slotIdx = Math.max(0, Math.min(scan.slotCount - 1, rawSlotIdx));
      pushUndoState(preScanSnapshot);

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
      const scanChoiceCue = await buildAudioCueForMatch(match, boardConfigFor(boardId));
      if (run.cancelled || signal.aborted) {
        return { ok: true, cancelled: true, snapshot: getPublicSnapshot(boardId) };
      }
      if (scanChoiceCue) match = { ...match, audioCue: scanChoiceCue };
      await persist();
      broadcast("xeno-ai-card-scan-chosen");
      return { ok: true, snapshot: getPublicSnapshot(boardId) };
    } catch (err) {
      if (run.cancelled || signal.aborted) {
        return { ok: true, cancelled: true, snapshot: getPublicSnapshot(boardId) };
      }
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
        audioCue: nextCueMeta("stop_scan"),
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
      if (activeRun === run) {
        busy = false;
        activeAbort = null;
        activeRun = null;
      }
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
    pushUndoState(match);
    match = applyCardScanChoice(match, {
      chosenSlotIndex: slotIndex,
      chosenCardId: cardId,
      reasoningPublic: "Selected manually via Dashboard.",
    }, { now: now() });
    const manualScanCue = await buildAudioCueForMatch(match, boardConfigFor(boardId));
    if (manualScanCue) match = { ...match, audioCue: manualScanCue };
    await persist();
    broadcast("xeno-ai-card-scan-chosen");
    return getPublicSnapshot(boardId);
  }

  async function markExecuted({ boardId = getActiveBoardId?.(), boardObservation = null } = {}) {
    if (!match || match.boardId !== boardId) return getPublicSnapshot(boardId);
    pushUndoState(match);
    const postObs = buildBoardObservationFromDetections(boardObservation);
    if (postObs) {
      previousBoardObservation = lastBoardObservation;
      lastBoardObservation = postObs;
    }
    const hadBoardOverlay = hasDirectBoardProjection(match);
    const wasPassed = Boolean(match.passedThisRound);
    const completed = completeActivePlay(match, { now: now() });
    const autoPassed = !wasPassed && Boolean(completed.passedThisRound);
    let cue = nextCueMeta("executed");
    if (autoPassed) {
      const passCue = await buildAudioCueForMatch(completed, boardConfigFor(boardId));
      if (passCue) cue = passCue;
    }
    match = { ...completed, audioCue: cue };
    if (hadBoardOverlay) lastOverlayEndedAt = now();
    await persist();
    broadcast("xeno-ai-executed");
    return getPublicSnapshot(boardId);
  }

  function markChatRead(boardId = getActiveBoardId?.()) {
    if (!match || match.boardId !== boardId) return getPublicSnapshot(boardId);
    if (match.hasUnreadQuestion) {
      match = { ...match, hasUnreadQuestion: false };
      void persist();
      broadcast("xeno-ai-chat-read");
    }
    return getPublicSnapshot(boardId);
  }

  function restoreLastTurnState({ updatedMemory = null, chatMessages = null } = {}) {
    if (!lastTurnUndoSnapshot || !match || lastTurnUndoSnapshot.matchId !== match.matchId) {
      return false;
    }
    const restored = cloneObj(lastTurnUndoSnapshot);
    if (updatedMemory && typeof updatedMemory === "object") {
      restored.tacticalMemory = updatedMemory;
    }
    if (Array.isArray(chatMessages)) {
      restored.chatMessages = chatMessages.slice(-40);
    } else if (Array.isArray(match.chatMessages)) {
      restored.chatMessages = [...match.chatMessages].slice(-40);
    }
    restored.providerSessionId = match.providerSessionId;
    restored.hasUnreadQuestion = false;
    restored.updatedAt = now();
    match = restored;
    lastTurnUndoSnapshot = null;
    return true;
  }

  async function undoAndReplayTurn({
    boardId = getActiveBoardId?.(),
    correctionNote = "",
    boardObservation = null,
    imageBase64 = null,
    closeUpImageBase64 = null,
  } = {}) {
    const cfg = boardConfigFor(boardId);
    if (!cfg?.enabled || !match || match.boardId !== boardId) {
      throw new Error("AI Intruder Player is not active on this board.");
    }
    if (busy) {
      return { skipped: true, reason: "busy", snapshot: getPublicSnapshot(boardId) };
    }
    if (!lastTurnUndoSnapshot || lastTurnUndoSnapshot.matchId !== match.matchId) {
      throw new Error("No previous turn available to undo and replay.");
    }
    const chat = Array.isArray(match.chatMessages) ? [...match.chatMessages] : [];
    const cleanNote = String(correctionNote || "").trim();
    if (cleanNote) {
      chat.push({
        id: `msg-${now().toString(36)}-p`,
        role: "player",
        kind: "correction",
        text: cleanNote,
        at: now(),
      });
    }
    chat.push({
      id: `msg-${now().toString(36)}-sys`,
      role: "xeno",
      kind: "system",
      text: "Undoing last turn and re-evaluating with your correction…",
      at: now(),
    });
    restoreLastTurnState({ chatMessages: chat });
    await persist();
    broadcast("xeno-ai-undo-replay");
    return triggerTurn({ boardId, boardObservation, imageBase64, closeUpImageBase64, autoAdvanceIfPassed: true });
  }

  async function handleChatMessage({
    boardId = getActiveBoardId?.(),
    message,
    boardObservation = null,
    imageBase64 = null,
    closeUpImageBase64 = null,
  } = {}) {
    const cfg = boardConfigFor(boardId);
    if (!cfg?.enabled) {
      throw new Error("AI Intruder Player is disabled on the current board.");
    }
    const text = String(message || "").trim();
    if (!text) {
      throw new Error("Message cannot be empty.");
    }
    if (busy) {
      return { skipped: true, reason: "busy", snapshot: getPublicSnapshot(boardId) };
    }
    ensureMatchFor(boardId);

    const chat = Array.isArray(match.chatMessages) ? [...match.chatMessages] : [];
    chat.push({
      id: `msg-${now().toString(36)}-p`,
      role: "player",
      kind: "message",
      text,
      at: now(),
    });
    match = { ...match, chatMessages: chat.slice(-40), hasUnreadQuestion: false, updatedAt: now() };
    broadcast("xeno-ai-chat-user");

    busy = true;
    activeAbort = new AbortController();
    const signal = activeAbort.signal;
    const startedAt = now();
    let shouldReplay = false;
    let updatedMemory = null;
    let replyText = "";

    try {
      const obs = buildBoardObservationFromDetections(boardObservation) ?? lastBoardObservation;
      const images = collectImages(imageBase64, {
        includeReference: !match.providerSessionId,
        closeUpImageBase64,
      });
      const canUndo = Boolean(lastTurnUndoSnapshot && lastTurnUndoSnapshot.matchId === match.matchId);
      // Keep match rules synced with latest board config so mid-match playstyle / house-rule switches take effect immediately
      if (
        match.rules?.difficulty !== cfg.difficulty
        || match.rules?.eventPhaseMode !== cfg.eventPhaseMode
        || Boolean(match.rules?.excludeMetamorphosis) !== Boolean(cfg.excludeMetamorphosis)
      ) {
        match = syncMatchMetamorphosisRule(
          {
            ...match,
            rules: {
              ...(match.rules ?? {}),
              difficulty: cfg.difficulty,
              eventPhaseMode: cfg.eventPhaseMode,
              cardChoiceMode: cfg.cardChoiceMode,
            },
          },
          cfg.excludeMetamorphosis,
          { random },
        );
      }

      const systemPrompt = buildXenoSystemPrompt({
        boardId,
        difficulty: cfg.difficulty,
        eventPhaseMode: cfg.eventPhaseMode,
        excludeMetamorphosis: Boolean(cfg.excludeMetamorphosis),
      });
      const userPrompt = buildXenoChatPrompt({
        state: match,
        message: text,
        boardObservation: obs,
        canUndoLastTurn: canUndo,
      });
      const response = await providers.invokeStructured({
        sessionId: match.providerSessionId,
        systemPrompt,
        userPrompt,
        images,
        schema: XENO_CHAT_SCHEMA,
        signal,
      });
      const out = response.decision ?? {};
      replyText = String(out.reply || "Understood.").trim();
      updatedMemory = out.tacticalMemory && typeof out.tacticalMemory === "object"
        ? mergeTacticalMemory(match.tacticalMemory, out.tacticalMemory)
        : match.tacticalMemory;
      shouldReplay = out.action === "replay_last_turn" && canUndo;

      void appendThoughtLog({
        eventType: "chat",
        matchId: match.matchId,
        boardId,
        round: match.round,
        turnNumber: match.turnNumber,
        provider: response.providerId ?? null,
        model: response.model ?? null,
        elapsedMs: Math.max(0, now() - startedAt),
        playerMessage: text,
        chatAction: out.action || "reply_only",
        reply: replyText,
        thoughtProcess: out.thoughtProcess || null,
        tacticalMemory: updatedMemory,
      });

      const nextChat = [...(match.chatMessages ?? []), {
        id: `msg-${now().toString(36)}-x`,
        role: "xeno",
        kind: shouldReplay ? "replay" : "reply",
        text: replyText,
        at: now(),
      }].slice(-40);

      match = {
        ...match,
        ...(response.sessionId && { providerSessionId: response.sessionId }),
        tacticalMemory: updatedMemory,
        chatMessages: nextChat,
        updatedAt: now(),
      };
      if (shouldReplay) {
        restoreLastTurnState({ updatedMemory, chatMessages: nextChat });
      }
      await persist();
      broadcast("xeno-ai-chat-reply");
    } finally {
      busy = false;
      activeAbort = null;
    }

    if (shouldReplay) {
      const turnRes = await triggerTurn({ boardId, boardObservation, imageBase64, closeUpImageBase64, autoAdvanceIfPassed: true });
      return { ok: true, replayed: true, reply: replyText, snapshot: turnRes.snapshot };
    }
    return { ok: true, replayed: false, reply: replyText, snapshot: getPublicSnapshot(boardId) };
  }

  async function undoMatchStep({ boardId = getActiveBoardId?.() } = {}) {
    if (!match || match.boardId !== boardId) return { ok: false, error: "No active match.", snapshot: getPublicSnapshot(boardId) };

    // Pressing Undo during an active scan/think immediately cancels it and restores pre-scan state!
    if (activeRun && activeRun.boardId === boardId && (activeRun.kind === "turn" || activeRun.kind === "card_scan")) {
      const run = activeRun;
      run.cancelled = true;
      activeRun = null;
      busy = false;
      activeAbort = null;
      try { run.abort.abort(); } catch {}
      if (run.hadDirectOverlay || hasDirectBoardProjection(match)) {
        lastOverlayEndedAt = now();
      }
      const restored = sanitizeSnapshotForStack(run.restoreMatch) || cloneObj(run.restoreMatch);
      match = {
        ...restored,
        providerSessionId: match.providerSessionId,
        chatMessages: Array.isArray(match.chatMessages) ? [...match.chatMessages] : (restored?.chatMessages ?? []),
        scanFocus: null,
        lastError: null,
        audioCue: nextCueMeta("stop_scan"),
        updatedAt: now(),
      };
      if (match.phase === "card_scan" && match.activePlay?.cardScan) {
        match = {
          ...match,
          activePlay: {
            ...match.activePlay,
            cardScan: {
              ...match.activePlay.cardScan,
              status: "awaiting_cards",
              padGate: triggerPadStatus.state === "occupied" ? "remove_to_scan" : "ready_to_scan",
            },
          },
        };
      }
      await persist();
      broadcast("xeno-ai-scan-cancelled");
      return { ok: true, cancelled: true, snapshot: getPublicSnapshot(boardId) };
    }

    // Handle stale scanning/thinking phase (e.g. recovered without an active handle)
    if (match.phase === "scanning" || match.phase === "thinking") {
      lastOverlayEndedAt = now();
      match = {
        ...match,
        phase: match.passedThisRound ? "passed" : "standby",
        scanFocus: null,
        lastError: null,
        audioCue: nextCueMeta("stop_scan"),
        updatedAt: now(),
      };
      await persist();
      broadcast("xeno-ai-scan-cancelled");
      return { ok: true, cancelled: true, snapshot: getPublicSnapshot(boardId) };
    }
    if (match.phase === "card_scan" && match.activePlay?.cardScan?.status === "scanning") {
      match = {
        ...match,
        audioCue: nextCueMeta("stop_scan"),
        activePlay: {
          ...match.activePlay,
          cardScan: {
            ...match.activePlay.cardScan,
            status: "awaiting_cards",
            padGate: triggerPadStatus.state === "occupied" ? "remove_to_scan" : "ready_to_scan",
          },
        },
        updatedAt: now(),
      };
      await persist();
      broadcast("xeno-ai-scan-cancelled");
      return { ok: true, cancelled: true, snapshot: getPublicSnapshot(boardId) };
    }

    if (busy) return { ok: false, error: "Wait for the current AI action to finish first.", snapshot: getPublicSnapshot(boardId) };
    if (!undoStack.length || undoStack[undoStack.length - 1]?.matchId !== match.matchId) {
      return { ok: false, error: "Nothing to undo.", snapshot: getPublicSnapshot(boardId) };
    }
    const hadBoardOverlay = hasDirectBoardProjection(match);
    const prev = undoStack.pop();
    const curClean = sanitizeSnapshotForStack(match);
    if (curClean) {
      redoStack.push(curClean);
      if (redoStack.length > 12) redoStack = redoStack.slice(-12);
    }
    match = {
      ...cloneObj(prev),
      providerSessionId: match.providerSessionId,
      chatMessages: Array.isArray(match.chatMessages) ? [...match.chatMessages] : (prev.chatMessages ?? []),
      scanFocus: null,
      audioCue: nextCueMeta("stop_scan"),
      updatedAt: now(),
    };
    if (hadBoardOverlay) lastOverlayEndedAt = now();
    await persist();
    broadcast("xeno-ai-undo");
    return { ok: true, snapshot: getPublicSnapshot(boardId) };
  }

  async function redoMatchStep({ boardId = getActiveBoardId?.() } = {}) {
    if (!match || match.boardId !== boardId) return { ok: false, error: "No active match.", snapshot: getPublicSnapshot(boardId) };
    if (busy) return { ok: false, error: "Wait for the current AI turn to finish first.", snapshot: getPublicSnapshot(boardId) };
    if (!redoStack.length || redoStack[redoStack.length - 1]?.matchId !== match.matchId) {
      return { ok: false, error: "Nothing to redo.", snapshot: getPublicSnapshot(boardId) };
    }
    const nextState = redoStack.pop();
    const curClean = sanitizeSnapshotForStack(match);
    if (curClean) {
      undoStack.push(curClean);
      if (undoStack.length > 12) undoStack = undoStack.slice(-12);
    }
    match = {
      ...cloneObj(nextState),
      providerSessionId: match.providerSessionId,
      chatMessages: Array.isArray(match.chatMessages) ? [...match.chatMessages] : (nextState.chatMessages ?? []),
      audioCue: nextCueMeta("stop_scan"),
      updatedAt: now(),
    };
    await persist();
    broadcast("xeno-ai-redo");
    return { ok: true, snapshot: getPublicSnapshot(boardId) };
  }

  async function nextRound({ boardId = getActiveBoardId?.(), timeTrackValue = null } = {}) {
    const cfg = boardConfigFor(boardId);
    if (!cfg) throw new Error(`Board "${boardId}" does not support AI Intruder Player.`);
    ensureMatchFor(boardId);
    pushUndoState(match);
    match = advanceXenoRound(match, { random, now: now(), timeTrackValue });
    await persist();
    broadcast("xeno-ai-next-round");
    return getPublicSnapshot(boardId);
  }

  async function syncTimeTrack({ boardId = getActiveBoardId?.(), value } = {}) {
    if (!isEnabledFor(boardId) || !match || match.boardId !== boardId) return false;
    if (!Number.isInteger(value) || value < 0 || value > 15) return false;
    const prev = match.timeTrackValue;
    if (prev === value) return false;
    match = { ...match, timeTrackValue: value, updatedAt: now() };
    // Time track counts DOWN from 15 -> 0 in Nemesis!
    // If it decremented by 1–2 steps while the Xeno Player had already passed, automatically draw
    // cards for the new round and announce the draw WITHOUT starting a turn yet!
    if (
      Number.isInteger(prev)
      && value < prev
      && prev - value <= 2
      && (match.passedThisRound || match.phase === "passed")
    ) {
      pushUndoState(match);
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
    pad = "turn",
    state,
    transition = null,
    score = 0,
    cameraConnected = true,
    detectedKind = null,
    padCalibrating = undefined,
    heartbeat = false,
    boardObservation = null,
    imageBase64 = null,
    closeUpImageBase64 = null,
    scannerCropUsed = null,
    localTableSpots = null,
    cameraProjection = null,
  } = {}) {
    const cfg = boardConfigFor(boardId);
    const prevPadState = triggerPadStatus.state;
    const prevCameraConnected = triggerPadStatus.cameraConnected;
    const prevDetectedKind = triggerPadStatus.detectedKind ?? null;
    const prevCalibrating = Boolean(triggerPadStatus.calibrating);
    const normalizedState = state === "cleared" ? "empty" : (state || "unknown");
    const nextDetectedKind = typeof detectedKind === "string" && detectedKind ? detectedKind : null;
    const nextCalibrating = typeof padCalibrating === "boolean" ? padCalibrating : prevCalibrating;
    if (padCalibratingTimer) {
      clearTimeout(padCalibratingTimer);
      padCalibratingTimer = null;
    }
    if (nextCalibrating) {
      padCalibratingTimer = setTimeout(() => {
        padCalibratingTimer = null;
        if (triggerPadStatus.calibrating) {
          triggerPadStatus = { ...triggerPadStatus, calibrating: false };
          broadcast("xeno-ai-trigger-status");
        }
      }, 11000);
      padCalibratingTimer.unref?.();
    }
    triggerPadStatus = {
      state: normalizedState,
      lastChangedAt: normalizedState !== prevPadState ? now() : triggerPadStatus.lastChangedAt,
      cameraConnected: Boolean(cameraConnected),
      score: Number(score) || 0,
      detectedKind: nextDetectedKind,
      calibrating: nextCalibrating,
    };

    if (heartbeat) {
      const meaningfulChange = prevCameraConnected !== triggerPadStatus.cameraConnected
        || prevPadState !== triggerPadStatus.state
        || prevDetectedKind !== triggerPadStatus.detectedKind
        || prevCalibrating !== triggerPadStatus.calibrating;
      if (meaningfulChange) broadcast("xeno-ai-trigger-status");
      return { action: "heartbeat", snapshot: getPublicSnapshot(boardId) };
    }

    if (!cfg?.enabled || !cfg.triggerZone?.cameraEnabled) {
      broadcast("xeno-ai-trigger-status");
      return { action: "ignored", snapshot: getPublicSnapshot(boardId) };
    }

    ensureMatchFor(boardId);

    // Legacy `pad === "scan"` alias still supported cleanly
    if (pad === "scan" && state === "occupied") {
      if (match.phase === "card_scan" && match.activePlay?.cardScan?.status === "awaiting_cards") {
        const result = await resolveCardScan({ boardId, boardObservation, imageBase64, scannerCropUsed });
        return { action: "scanned_cards", ...result };
      }
      broadcast("xeno-ai-trigger-status");
      return { action: "noop", snapshot: getPublicSnapshot(boardId) };
    }

    const isFreshPlacement = state === "occupied" && (prevPadState !== "occupied" || transition === "placed");
    const isFreshRemoval = state === "cleared"
      || (state === "empty" && (prevPadState === "occupied" || transition === "cleared"));

    if (isFreshPlacement) {
      const hasBoardHighlights = Boolean(
        match.activePlay?.highlights?.rooms?.length || match.activePlay?.highlights?.corridors?.length,
      );
      if (match.phase === "active_play" && hasBoardHighlights) {
        // Post-scan Attack (or other board-highlighted action) where the cube was already removed to scan:
        // placing the red cube back on the pad confirms execution and turns off the board highlight
        // WITHOUT immediately starting the next Xeno turn!
        const snapshot = await markExecuted({ boardId, boardObservation });
        return { action: "marked_executed", snapshot };
      }
      if (
        match.phase === "standby"
        || match.phase === "error"
        || match.phase === "passed"
        || match.phase === "active_play"
      ) {
        // Red cube placed in Trigger Pad:
        // - standby / error -> start Xeno turn
        // - passed -> automatically advance to next round and start Xeno turn
        // - active_play without board highlights (e.g. post-scan Planning Event card on side HUD) -> finalize & start next turn!
        const result = await triggerTurn({
          boardId,
          boardObservation,
          imageBase64,
          closeUpImageBase64,
          autoAdvanceIfPassed: true,
          localTableSpots,
          cameraProjection,
        });
        return { action: "triggered_turn", ...result };
      }
      if (match.phase === "card_scan" && match.activePlay?.cardScan?.status === "awaiting_cards") {
        // When the pad was empty during card_scan (`ready_to_scan`), dropping the cube triggers the 4K Card Scan!
        if (match.activePlay.cardScan.padGate === "ready_to_scan") {
          const result = await resolveCardScan({ boardId, boardObservation, imageBase64, scannerCropUsed });
          return { action: "scanned_cards", ...result };
        }
      }
      broadcast("xeno-ai-trigger-status");
      return { action: "noop", snapshot: getPublicSnapshot(boardId) };
    } else if (isFreshRemoval) {
      if (match.phase === "card_scan" && match.activePlay?.cardScan?.status === "awaiting_cards") {
        const gate = match.activePlay.cardScan.padGate;
        // Player laid the physical cards into the dark scanner slots and removed the cube -> scan immediately!
        // (If slots happen to be empty because player lifted early, resolveCardScan catches it cleanly and arms `ready_to_scan`.)
        if (gate === "remove_to_scan" || gate === "awaiting_clear") {
          const result = await resolveCardScan({ boardId, boardObservation, imageBase64, scannerCropUsed });
          return { action: "scanned_cards", ...result };
        }
      } else if (
        match.phase === "active_play"
        && match.activePlay?.cardScan?.status === "chosen"
        && match.activePlay.cardScan.padGate === "ready_to_scan"
      ) {
        // Cube was dropped solely to trigger Card Scan (`ready_to_scan`) — lifting it right after
        // the Attack/Event card appears must NOT immediately dismiss the chosen card!
        broadcast("xeno-ai-trigger-status");
        return { action: "noop", snapshot: getPublicSnapshot(boardId) };
      } else if (match.phase === "active_play" || (match.phase === "passed" && match.activePlay)) {
        // Players finished executing the AI's play and removed the cube from the pad!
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
    isBoardOverlayActive,
    listSavedSessions,
    deleteSavedSession,
    getPublicSnapshot,
    getDebugSnapshot,
    getThoughtLogs,
    getThoughts,
    isThoughtViewerAllowed,
    setEnabled,
    setShowInDashboard,
    setAllowThoughtViewer,
    startNewMatch,
    triggerTurn,
    resolveCardScan,
    selectCardScanManually,
    markExecuted,
    markChatRead,
    handleChatMessage,
    undoMatchStep,
    redoMatchStep,
    undoAndReplayTurn,
    nextRound,
    syncTimeTrack,
    handleTriggerPadObservation,
    setTransientHudLayout,
    clearTransientHudLayout,
    triggerAudioTest,
    getVoiceStatus,
    onBoardChanged() {
      if (match?.boardId) {
        const cfg = boardConfigFor(match.boardId);
        if (cfg && Boolean(match.rules?.excludeMetamorphosis) !== Boolean(cfg.excludeMetamorphosis)) {
          match = syncMatchMetamorphosisRule(match, cfg.excludeMetamorphosis, { random });
          void persist();
        }
      }
      broadcast("xeno-ai-board-change");
    },
  };
}
