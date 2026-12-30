import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createXenoAiEngine } from "../builtin-addons/nemesis/server/xeno-ai-engine.mjs";
import { mergeTacticalMemory, normalizeRingColor } from "../builtin-addons/nemesis/page/domain/xeno-ai.js";
import { toGeminiSchema } from "../src/server/xeno-ai-providers.mjs";
import { XENO_TURN_DECISION_SCHEMA } from "../builtin-addons/nemesis/server/xeno-ai-schemas.mjs";
import {
  PLAYSTYLE_PROFILES,
  buildCardScanPrompt,
  buildCardScanSystemPrompt,
  buildXenoSystemPrompt,
  buildXenoTurnPrompt,
} from "../builtin-addons/nemesis/server/xeno-ai-prompts.mjs";

test("Xeno AI engine handles marker trigger, retries illegal AI moves, runs card scanner, and completes on marker removal", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ttb-xeno-engine-"));
  try {
    let aiCallCount = 0;
    const broadcasts = [];
    let activeCardInHand = null;

    const fakeProviders = {
      async invokeStructured({ userPrompt, schema }) {
        aiCallCount++;
        // Card scan call
        if (schema.required?.includes("chosenSlotIndex")) {
          assert.ok(userPrompt.includes("TAIL ATTACK"));
          assert.ok(userPrompt.includes("BITE"));
          return {
            sessionId: "sess-1",
            providerId: "antigravity-cli",
            model: "gemini-3-pro",
            decision: {
              identifiedSlots: [
                { slotIndex: 0, cardId: "attack-01", confidence: 0.92 },
                { slotIndex: 1, cardId: "attack-09", confidence: 0.95 },
              ],
              chosenSlotIndex: 1,
              chosenCardId: "attack-09",
              reasoningPublic: "Bite inflicts a Serious Wound on the Soldier.",
              thoughtProcess: "Slot 1 is clearly Bite (yellow fang art), much deadlier than Scratch.",
            },
          };
        }

        // First attempt intentionally returns an ILLEGAL card not in hand -> engine must retry!
        if (aiCallCount === 1) {
          return {
            sessionId: "sess-1",
            decision: {
              action: "play",
              cardId: "action-99",
              mode: "move",
              move: { fromRoom: "001", toRoom: "002", corridorNumber: 3, intruderType: "Adult", breakDoor: false },
              publicDirective: "Bad card",
              tacticalMemory: { revealedRooms: {}, suspectedPlayerPlans: [], intruderTracking: [], strategyNotes: "" },
            },
          };
        }

        // Second attempt reads the error feedback and plays a real card from hand as ATTACK!
        assert.ok(userPrompt.includes("VIOLATED NEMESIS RULES"));
        const matchCard = /-\s+(action-\d+):/.exec(userPrompt);
        activeCardInHand = matchCard[1];
        return {
          sessionId: "sess-1",
          providerId: "antigravity-cli",
          model: "gemini-3-pro",
          decision: {
            action: "play",
            cardId: activeCardInHand,
            mode: "attack",
            keepCardId: null,
            move: null,
            attack: { room: "006", intruderType: "Adult", targetCharacter: "Soldier" },
            effect: null,
            publicDirective: "ATTACK · Adult attacks Soldier in Room 006",
            thoughtProcess: "Soldier is cornered in Room 006 with Adult; attack now before they reach Escape Pods.",
            tacticalMemory: {
              revealedRooms: { "006": "Laboratory" },
              suspectedPlayerPlans: ["Soldier escorting Scientist to Lab"],
              intruderTracking: ["Adult in 006 (0 wounds)"],
              strategyNotes: "Bleed Soldier out in Lab",
            },
          },
        };
      },
    };

    const thoughtLogPath = path.join(dir, "xeno-ai-thoughts.jsonl");
    const lastScanImagePath = path.join(dir, "xeno-ai-last-scan.jpg");
    const engine = createXenoAiEngine({
      stateFilePath: path.join(dir, "runtime-xeno-ai.json"),
      thoughtLogPath,
      lastScanImagePath,
      providers: fakeProviders,
      getActiveBoardId: () => "nemesis-board-a",
      getBoardConfig: () => ({ supported: true, enabled: false, cardChoiceMode: "camera-scan" }),
      getLatestCameraJpeg: () => ({ jpeg: Buffer.from("fake-jpeg-bytes") }),
      getLatestBoardObjects: () => null,
      publishUpdate: (snap, reason) => broadcasts.push({ reason, phase: snap.match?.phase }),
      random: () => 0.0, // deterministic so action-01/02/03 (attackDrawCount >= 2) are drawn!
    });

    // Disabled by default
    assert.equal(engine.isEnabledFor("nemesis-board-a"), false);
    assert.equal(engine.getPublicSnapshot("frostpunk").supported, false);

    // Enable on Nemesis A
    await engine.setEnabled("nemesis-board-a", true);
    assert.equal(engine.isEnabledFor("nemesis-board-a"), true);

    // Camera heartbeat marks Trigger Pad connected without firing a turn
    const hbRes = await engine.handleTriggerPadObservation({
      boardId: "nemesis-board-a",
      state: "empty",
      score: 0.02,
      cameraConnected: true,
      heartbeat: true,
    });
    assert.equal(hbRes.action, "heartbeat");
    assert.equal(hbRes.snapshot.match.triggerPad.cameraConnected, true);
    assert.equal(hbRes.snapshot.match.triggerPad.state, "empty");
    assert.equal(aiCallCount, 0);

    // Marker placed in physical Trigger Pad -> starts AI turn!
    const turnRes = await engine.handleTriggerPadObservation({
      boardId: "nemesis-board-a",
      state: "occupied",
      score: 0.85,
      detectedKind: "alien",
      boardObservation: {
        timeTrackValue: 15,
        byRoom: { "006": { alien: 1, character: 1 } },
        byCorridor: {},
      },
    });
    assert.equal(turnRes.action, "triggered_turn");
    assert.equal(aiCallCount, 2); // 1 invalid + 1 retry!

    const afterTurn = engine.getPublicSnapshot("nemesis-board-a");
    // Because deterministic random put action-01/02/03 (Attack Draw >= 2) in hand, card_scan activates if draw >= 2
    let didCardScan = false;
    const fakeCropPayload = "fake-4k-crop-bytes-payload-".repeat(4);
    if (afterTurn.match.phase === "card_scan") {
      didCardScan = true;
      const scanRes = await engine.resolveCardScan({
        boardId: "nemesis-board-a",
        imageBase64: Buffer.from(fakeCropPayload).toString("base64"),
        scannerCropUsed: true,
      });
      assert.equal(scanRes.ok, true);
      assert.equal(scanRes.snapshot.match.phase, "active_play");
      assert.equal(scanRes.snapshot.match.activePlay.cardScan.chosenCardName, "BITE");
      assert.equal(scanRes.snapshot.match.activePlay.cardScan.thoughtProcess, undefined);
    } else {
      assert.equal(afterTurn.match.phase, "active_play");
    }

    // Marker removed from Trigger Pad -> marks executed, moves card to public discard pile
    const execRes = await engine.handleTriggerPadObservation({
      boardId: "nemesis-board-a",
      state: "cleared",
      score: 0.05,
    });
    assert.equal(execRes.action, "marked_executed");
    assert.equal(execRes.snapshot.match.phase, "standby");
    assert.equal(execRes.snapshot.match.triggerPad.state, "empty");
    assert.equal(execRes.snapshot.match.discardCount, 1);
    assert.equal(execRes.snapshot.match.discardCards[0].id, activeCardInHand);
    assert.equal(execRes.snapshot.match.handCount, 2);

    // Debug snapshot contains private memory, public snapshot NEVER leaks it or thoughtProcess
    assert.equal(engine.getDebugSnapshot("nemesis-board-a").debug.tacticalMemory.revealedRooms["006"], "Laboratory");
    assert.equal(execRes.snapshot.match.tacticalMemory, undefined);
    assert.equal(execRes.snapshot.match.thoughtProcess, undefined);

    // Persistent JSONL thought log recorded retry + valid turn (+ card scan if triggered)
    const { entries } = await engine.getThoughtLogs({ limit: 20 });
    assert.ok(entries.some(e => e.eventType === "turn_validation_retry" && e.validationErrors.length > 0));
    const turnLog = entries.find(e => e.eventType === "turn_decision");
    assert.ok(turnLog);
    assert.match(turnLog.thoughtProcess, /Soldier is cornered/);
    assert.equal(turnLog.provider, "antigravity-cli");
    if (didCardScan) {
      const scanLog = entries.find(e => e.eventType === "card_scan");
      assert.ok(scanLog);
      assert.equal(scanLog.scannerCropUsed, true);
      assert.match(scanLog.thoughtProcess, /yellow fang art/);
      const savedImg = await readFile(lastScanImagePath, "utf8");
      assert.equal(savedImg, fakeCropPayload);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Xeno AI engine starts disabled by default on restart, lists/resumes saved sessions, suppresses board overlays, attaches overhead reference sheet, and handles chat undo/replay + emergency question", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ttb-xeno-chat-"));
  try {
    const stateFilePath = path.join(dir, "runtime-xeno-ai.json");
    const refPath = path.join(process.cwd(), "builtin-addons", "nemesis", "resources", "xeno-ai", "reference", "nemesis-pieces-overhead.jpg");
    let turnImagesCount = 0;
    let turnNum = 0;
    let nowClock = 100_000;

    const fakeProviders = {
      async invokeStructured({ userPrompt, images, schema }) {
        // Chat call
        if (schema.required?.includes("reply")) {
          assert.ok(userPrompt.includes("corpse"));
          return {
            sessionId: "sess-chat",
            providerId: "antigravity-cli",
            model: "gemini-3-pro",
            decision: {
              reply: "Got it — the red character in 016 is dead. Redoing my turn now!",
              action: "replay_last_turn",
              thoughtProcess: "Player corrected that Room 016 only has a corpse; I must replay and target Room 023 instead.",
              tacticalMemory: {
                revealedRooms: { "016": "Dead red character (corpse)" },
                suspectedPlayerPlans: ["Only grey character remains in 023"],
                intruderTracking: ["Queen in 016"],
                strategyNotes: "Red character is DEAD. Pivot to Room 023.",
              },
            },
          };
        }
        // Turn call
        turnNum++;
        turnImagesCount = images.length;
        const matchCard = /-\s+(action-\d+):/.exec(userPrompt);
        const cardId = matchCard[1];
        return {
          sessionId: "sess-chat",
          providerId: "antigravity-cli",
          model: "gemini-3-pro",
          decision: {
            action: "play",
            cardId,
            mode: "effect",
            keepCardId: null,
            move: null,
            attack: null,
            effect: { targetRoom: "023", targetCharacter: "Grey", intruderType: null, coordinatedMoves: [], affectedRooms: ["023"] },
            publicDirective: turnNum === 1 ? "Initial move" : "Corrected move targeting Room 023",
            thoughtProcess: turnNum === 1 ? "First attempt" : "Replayed after chat correction!",
            clarificationQuestion: turnNum === 1 ? "Is the red disc in 016 a Corpse?" : null,
            tacticalMemory: {
              revealedRooms: {},
              suspectedPlayerPlans: [],
              intruderTracking: [],
              strategyNotes: turnNum === 1 ? "Unsure about 016" : "Confirmed 016 dead",
            },
          },
        };
      },
    };

    const engine = createXenoAiEngine({
      stateFilePath,
      referenceImagePath: refPath,
      providers: fakeProviders,
      getActiveBoardId: () => "nemesis-lockdown-b",
      getBoardConfig: () => ({ supported: true, enabled: true, cardChoiceMode: "manual" }),
      getLatestCameraJpeg: () => ({ jpeg: Buffer.from("fake-live-camera-jpeg-".repeat(6)) }),
      getLatestBoardObjects: () => null,
      now: () => nowClock,
      random: () => 0.5,
    });

    // ALWAYS starts disabled by default even if board config says enabled: true!
    assert.equal(engine.isEnabledFor("nemesis-lockdown-b"), false);
    assert.equal(engine.isBoardOverlayActive("nemesis-lockdown-b"), false);

    await engine.setEnabled("nemesis-lockdown-b", true, { startNew: true });
    const turn1 = await engine.triggerTurn({ boardId: "nemesis-lockdown-b" });
    assert.equal(turn1.ok, true);
    // Overhead miniature reference sheet was attached alongside the live camera photo!
    assert.equal(turnImagesCount, 2);
    // Overlay is active during active_play (suppresses spurious camera triggers!)
    assert.equal(engine.isBoardOverlayActive("nemesis-lockdown-b"), true);
    // Emergency question surfaced in chat with unread badge
    assert.equal(turn1.snapshot.match.hasUnreadQuestion, true);
    assert.equal(turn1.snapshot.match.chatMessages.length, 1);
    assert.equal(turn1.snapshot.match.canUndoLastTurn, true);

    const handCountAfterTurn1 = turn1.snapshot.match.handCount;

    // Player sends chat message correcting the corpse -> AI triggers replay_last_turn!
    const chatRes = await engine.handleChatMessage({
      boardId: "nemesis-lockdown-b",
      message: "Room 016 only has a corpse, the red character is dead! Please redo.",
    });
    assert.equal(chatRes.ok, true);
    assert.equal(chatRes.replayed, true);
    assert.equal(chatRes.snapshot.match.activePlay.publicDirective, "Corrected move targeting Room 023");
    // Card from turn 1 was restored to hand before replaying -> hand count stays identical (not double-spent!)
    assert.equal(chatRes.snapshot.match.handCount, handCountAfterTurn1);

    // Mark executed -> overlay enters cooldown and clears cleanly after 2 seconds
    await engine.markExecuted({ boardId: "nemesis-lockdown-b" });
    assert.equal(engine.isBoardOverlayActive("nemesis-lockdown-b"), true);
    nowClock += 2500;
    assert.equal(engine.isBoardOverlayActive("nemesis-lockdown-b"), false);

    const savedMatchId = chatRes.snapshot.match.matchId;

    // Simulate server restart -> MUST start disabled by default AND expose saved session for resume!
    const restarted = createXenoAiEngine({
      stateFilePath,
      providers: fakeProviders,
      getActiveBoardId: () => "nemesis-lockdown-b",
      getBoardConfig: () => ({ supported: true, enabled: true }),
    });
    assert.equal(restarted.isEnabledFor("nemesis-lockdown-b"), false);
    const sessions = restarted.listSavedSessions("nemesis-lockdown-b");
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].matchId, savedMatchId);

    const resumed = await restarted.setEnabled("nemesis-lockdown-b", true, { sessionId: savedMatchId });
    assert.equal(resumed.enabled, true);
    assert.equal(resumed.match.matchId, savedMatchId);
    assert.equal(resumed.match.turnNumber, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Empty card scan stays in card_scan without repeating speech, ignores Turn-Pad bounce, and Undo/Redo stack restores steps", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "xeno-scan-undo-"));
  try {
    const stateFilePath = path.join(dir, "runtime-xeno-ai.json");
    let scanAttempt = 0;
    const providers = {
      async invokeStructured({ userPrompt, schema }) {
        if (schema?.properties?.chosenSlotIndex) {
          scanAttempt++;
          if (scanAttempt === 1) {
            // Simulates premature scan while table is still empty (chosenSlotIndex = -1, identifiedSlots = [])
            return {
              sessionId: "sess-scan",
              providerId: "antigravity-cli",
              model: "gemini-3-pro",
              decision: {
                identifiedSlots: [],
                chosenSlotIndex: -1,
                chosenCardId: "",
                reasoningPublic: "No cards visible in the scanner slots yet. Place all 3 cards and scan again.",
              },
            };
          }
          return {
            sessionId: "sess-scan",
            providerId: "antigravity-cli",
            model: "gemini-3-pro",
            decision: {
              identifiedSlots: [{ slotIndex: 0, cardId: "attack-09", confidence: 0.95 }],
              chosenSlotIndex: 0,
              chosenCardId: "attack-09",
              reasoningPublic: "Bite deals a Serious Wound.",
            },
          };
        }
        // Pick an attack card with draw >= 2 so engine enters card_scan!
        const m = /-\s+(action-0[1-4]):/.exec(userPrompt);
        const cardId = m ? m[1] : /-\s+(action-\d+):/.exec(userPrompt)[1];
        return {
          sessionId: "sess-scan",
          providerId: "antigravity-cli",
          model: "gemini-3-pro",
          decision: {
            action: "play",
            cardId,
            mode: "attack",
            keepCardId: null,
            move: null,
            attack: { intruderType: "Adult", room: "016", targetCharacter: "Red" },
            effect: null,
            publicDirective: "Adult attacks in Room 016! Draw cards to scan.",
            thoughtProcess: "Testing card scan retry.",
          },
        };
      },
    };

    const engine = createXenoAiEngine({
      stateFilePath,
      providers,
      getActiveBoardId: () => "nemesis-lockdown-b",
      getBoardConfig: () => ({ supported: true, enabled: true, cardChoiceMode: "camera-scan" }),
      getLatestCameraJpeg: () => null,
      getLatestBoardObjects: () => null,
      random: () => 0.0, // guarantees action-01 (Attack draw 3) is in initial hand!
    });

    await engine.setEnabled("nemesis-lockdown-b", true, { startNew: true });
    // Trigger Turn 1 via dropping the red cube on the SINGLE Trigger Pad -> enters card_scan with padGate="remove_to_scan"
    const t1 = await engine.handleTriggerPadObservation({
      boardId: "nemesis-lockdown-b",
      pad: "turn",
      state: "occupied",
      transition: "placed",
      score: 0.85,
    });
    assert.equal(t1.action, "triggered_turn");
    assert.equal(t1.snapshot.match.phase, "card_scan");
    assert.equal(t1.snapshot.match.activePlay.cardScan.padGate, "remove_to_scan");
    assert.equal(t1.snapshot.match.canUndo, true);
    assert.equal(t1.snapshot.match.canRedo, false);

    // 1. Hand bounce / duplicate occupied while padGate === "remove_to_scan" MUST be a noop (never triggers premature scan!)
    const bounce = await engine.handleTriggerPadObservation({
      boardId: "nemesis-lockdown-b",
      pad: "turn",
      state: "occupied",
      score: 0.8,
    });
    assert.equal(bounce.action, "noop");
    assert.equal(bounce.snapshot.match.phase, "card_scan");
    assert.equal(scanAttempt, 0);

    // 2. Removing the cube starts the scan immediately; empty slots keep phase === "card_scan" with warning + ready_to_scan!
    const emptyScan = await engine.handleTriggerPadObservation({
      boardId: "nemesis-lockdown-b",
      pad: "turn",
      state: "cleared",
      transition: "cleared",
      score: 0.02,
    });
    assert.equal(emptyScan.ok, false);
    assert.equal(emptyScan.retryNeeded, true);
    assert.equal(emptyScan.snapshot.match.phase, "card_scan");
    assert.equal(emptyScan.snapshot.match.activePlay.cardScan.status, "awaiting_cards");
    assert.equal(emptyScan.snapshot.match.activePlay.cardScan.padGate, "ready_to_scan");
    assert.match(emptyScan.snapshot.match.activePlay.cardScan.lastWarning, /No cards visible/i);
    assert.equal(emptyScan.snapshot.match.audioCue.kind, "stop_scan");

    // 3. Real scan with visible cards (dropping cube while padGate === "ready_to_scan") succeeds -> transitions to active_play!
    const goodScan = await engine.handleTriggerPadObservation({
      boardId: "nemesis-lockdown-b",
      pad: "turn",
      state: "occupied",
      transition: "placed",
      score: 0.85,
    });
    assert.equal(goodScan.ok, true);
    assert.equal(goodScan.snapshot.match.phase, "active_play");
    assert.equal(goodScan.snapshot.match.activePlay.cardScan.chosenCardId, "attack-09");

    // 5. Direct Undo reverts back to card_scan, second Undo reverts back to Turn 0 standby, Redo walks forward cleanly!
    const u1 = await engine.undoMatchStep({ boardId: "nemesis-lockdown-b" });
    assert.equal(u1.ok, true);
    assert.equal(u1.snapshot.match.phase, "card_scan");
    assert.equal(u1.snapshot.match.canRedo, true);

    const u2 = await engine.undoMatchStep({ boardId: "nemesis-lockdown-b" });
    assert.equal(u2.ok, true);
    assert.equal(u2.snapshot.match.phase, "standby");
    assert.equal(u2.snapshot.match.turnNumber, 0);

    const r1 = await engine.redoMatchStep({ boardId: "nemesis-lockdown-b" });
    assert.equal(r1.ok, true);
    assert.equal(r1.snapshot.match.phase, "card_scan");
    assert.equal(r1.snapshot.match.turnNumber, 1);

    const r2 = await engine.redoMatchStep({ boardId: "nemesis-lockdown-b" });
    assert.equal(r2.ok, true);
    assert.equal(r2.snapshot.match.phase, "active_play");
    assert.equal(r2.snapshot.match.canRedo, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Empty hand auto-passes instantly (<50ms) without invoking LLM", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "xeno-autopass-"));
  try {
    let llmCalls = 0;
    const providers = {
      async invokeStructured({ userPrompt }) {
        llmCalls++;
        const cardId = /-\s+(action-\d+):/.exec(userPrompt)[1];
        return {
          sessionId: "sess-fast",
          providerId: "antigravity-cli",
          model: "",
          decision: {
            action: "play",
            cardId,
            mode: "effect",
            keepCardId: null,
            move: null,
            attack: null,
            effect: { targetRoom: "016", targetCharacter: "Red", intruderType: null, coordinatedMoves: [], affectedRooms: ["016"] },
            publicDirective: "Play action.",
            thoughtProcess: "Fast test.",
          },
        };
      },
    };
    const engine = createXenoAiEngine({
      stateFilePath: path.join(dir, "runtime-xeno-ai.json"),
      providers,
      getActiveBoardId: () => "nemesis-lockdown-b",
      getBoardConfig: () => ({ supported: true, enabled: true, cardChoiceMode: "manual" }),
      getLatestCameraJpeg: () => null,
      getLatestBoardObjects: () => null,
      random: () => 0.4,
    });
    await engine.setEnabled("nemesis-lockdown-b", true, { startNew: true });
    // Play all 3 initial hand cards; executing the 3rd (last) card immediately auto-passes Round 1!
    let lastExecSnap = null;
    for (let i = 0; i < 3; i++) {
      await engine.triggerTurn({ boardId: "nemesis-lockdown-b" });
      lastExecSnap = await engine.markExecuted({ boardId: "nemesis-lockdown-b" });
    }
    assert.equal(llmCalls, 3);
    assert.equal(lastExecSnap.match.phase, "passed");
    assert.equal(lastExecSnap.match.passedThisRound, true);
    assert.equal(lastExecSnap.match.lastPassSummary.autoPassedEmptyHand, true);

    // Calling triggerTurn with autoAdvanceIfPassed: false on 0 cards also fast-path passes with ZERO LLM calls!
    const passRes = await engine.triggerTurn({ boardId: "nemesis-lockdown-b", autoAdvanceIfPassed: false });
    assert.equal(passRes.ok, true);
    assert.equal(passRes.snapshot.match.phase, "passed");
    assert.equal(passRes.snapshot.match.passedThisRound, true);
    assert.equal(llmCalls, 3, "empty hand must auto-pass without calling LLM");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Post-scan empty pad keeps card visible until next cube drop, and next round starts cleanly after pass even with heartbeat", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ttb-xeno-postscan-"));
  const stateFilePath = path.join(dir, "xeno-ai-state.json");
  try {
    let turnCall = 0;
    const providers = {
      async invokeStructured({ schema }) {
        if (schema?.properties?.chosenSlotIndex) {
          return {
            providerId: "mock",
            model: "mock-1",
            decision: {
              thoughtProcess: "Choose Elevator Shutdown.",
              identifiedSlots: [{ slotIndex: 0, cardId: "lockdown-event-22", confidence: 0.99 }],
              chosenSlotIndex: 0,
              chosenCardId: "lockdown-event-22",
              detectedCardTitle: "AUFZUGABSCHALTUNG",
              detectedCardText: "Flip Elevator Power token.",
              reasoningPublic: "Shut down Elevator.",
            },
          };
        }
        turnCall += 1;
        if (turnCall === 1) {
          // Pick Planning card from current hand (action-07 or action-08)
          const hand = engine.getDebugSnapshot("nemesis-lockdown-b").debug.hand;
          const planCard = hand.find(id => id === "action-07" || id === "action-08") || hand[0];
          return {
            providerId: "mock",
            model: "mock-1",
            decision: {
              action: "play",
              cardId: planCard, // Planning -> Event Card Scan!
              mode: "effect",
              keepCardId: null,
              move: null,
              attack: null,
              effect: { targetRoom: null, fromRoom: null, toRoom: null, intruderType: null },
              publicDirective: "Play Planning: scan 3 Event cards.",
              thoughtProcess: "Trigger event scan.",
              tacticalMemory: { revealedRooms: {}, suspectedPlayerPlans: [], intruderTracking: [], strategyNotes: "" },
            },
          };
        }
        if (turnCall === 2) {
          return {
            providerId: "mock",
            model: "mock-1",
            decision: {
              action: "pass",
              cardId: null,
              mode: null,
              keepCardId: null,
              move: null,
              attack: null,
              effect: null,
              publicDirective: "Pass Round 1.",
              thoughtProcess: "Passing.",
              tacticalMemory: { revealedRooms: {}, suspectedPlayerPlans: [], intruderTracking: [], strategyNotes: "" },
            },
          };
        }
        const r2Hand = engine.getDebugSnapshot("nemesis-lockdown-b").debug.hand;
        return {
          providerId: "mock",
          model: "mock-1",
          decision: {
            action: "play",
            cardId: r2Hand[0],
            mode: "move",
            keepCardId: null,
            move: { intruderType: "Adult", fromRoom: "024", corridorNumber: 1, toRoom: "023", breakDoor: false },
            attack: null,
            effect: null,
            publicDirective: "Round 2 Turn 3 move.",
            thoughtProcess: "Start Round 2.",
            tacticalMemory: { revealedRooms: {}, suspectedPlayerPlans: [], intruderTracking: [], strategyNotes: "" },
          },
        };
      },
    };

    const engine = createXenoAiEngine({
      stateFilePath,
      providers,
      getActiveBoardId: () => "nemesis-lockdown-b",
      getBoardConfig: () => ({ supported: true, enabled: true, cardChoiceMode: "camera-scan" }),
      getLatestCameraJpeg: () => null,
      getLatestBoardObjects: () => null,
      random: () => 0.68, // places action-07/08 (Planning) into initial 3-card hand
    });

    await engine.setEnabled("nemesis-lockdown-b", true, { startNew: true });
    const firstPlanCard = engine.getDebugSnapshot("nemesis-lockdown-b").debug.hand.find(id => id === "action-07" || id === "action-08");
    assert.ok(firstPlanCard, "Expected Planning card in initial hand");

    // 1. Drop cube -> Turn 1 plays Planning (card_scan, padGate="remove_to_scan")
    const t1 = await engine.handleTriggerPadObservation({
      boardId: "nemesis-lockdown-b", state: "occupied", transition: "placed", score: 0.9,
    });
    assert.equal(t1.snapshot.match.phase, "card_scan");
    assert.equal(t1.snapshot.match.activePlay.cardScan.padGate, "remove_to_scan");

    // 2. Remove cube -> immediately scans 3 Event cards -> chosen card stays displayed with pad EMPTY!
    const scanned = await engine.handleTriggerPadObservation({
      boardId: "nemesis-lockdown-b", state: "cleared", transition: "cleared", score: 0.02,
    });
    assert.equal(scanned.action, "scanned_cards");
    assert.equal(scanned.snapshot.match.phase, "active_play");
    assert.equal(scanned.snapshot.match.triggerPad.state, "empty");
    assert.equal(scanned.snapshot.match.activePlay.cardScan.chosenCardId, "lockdown-event-22");
    // Event card with empty pad must NOT suppress normal camera board triggers!
    assert.equal(engine.isBoardOverlayActive("nemesis-lockdown-b"), false);

    // 3. Player drops cube back in for Xeno's next turn -> automatically finalizes Planning & triggers Turn 2 (Pass)!
    const t2 = await engine.handleTriggerPadObservation({
      boardId: "nemesis-lockdown-b", state: "occupied", transition: "placed", score: 0.9,
    });
    assert.equal(t2.action, "triggered_turn");
    assert.equal(t2.snapshot.match.turnNumber, 2);
    assert.equal(t2.snapshot.match.phase, "passed");
    assert.ok(t2.snapshot.match.discardCards.some(c => c.id === firstPlanCard), "Executed scan card must be discarded");

    // 4. Player removes cube after Pass -> cleared to passed standby
    await engine.handleTriggerPadObservation({
      boardId: "nemesis-lockdown-b", state: "cleared", transition: "cleared", score: 0.01,
    });

    // 5. Simulate a racing heartbeat arriving with occupied right before explicit transition="placed" at start of Round 2!
    await engine.handleTriggerPadObservation({
      boardId: "nemesis-lockdown-b", state: "occupied", heartbeat: true, score: 0.88,
    });
    const r2 = await engine.handleTriggerPadObservation({
      boardId: "nemesis-lockdown-b", state: "occupied", transition: "placed", score: 0.9,
    });
    assert.equal(r2.action, "triggered_turn");
    assert.equal(r2.snapshot.match.round, 2);
    assert.equal(r2.snapshot.match.turnNumber, 3);
    assert.equal(r2.snapshot.match.phase, "active_play");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Post-scan Attack clears board highlight on cube drop (without triggering next turn), and Pass preserves lastPassSummary after cube removal", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ttb-xeno-atk-ack-"));
  try {
    const stateFilePath = path.join(dir, "xeno-state.json");
    let turnCall = 0;
    const providers = {
      async invokeStructured({ userPrompt }) {
        if (userPrompt.includes("CARD SCANNER")) {
          return {
            providerId: "mock",
            model: "mock-1",
            decision: {
              identifiedSlots: [
                { slotIndex: 0, cardId: "attack-scratch", confidence: 0.94 },
                { slotIndex: 1, cardId: "attack-bite", confidence: 0.96 },
              ],
              chosenSlotIndex: 1,
              chosenCardId: "attack-bite",
              detectedCardTitle: "Bite",
              detectedCardText: "2 Serious Wounds.",
              thoughtProcess: "Bite deals lethal wounds.",
              reasoningPublic: "Bite deals heavy damage.",
            },
          };
        }
        turnCall += 1;
        const hand = engine.getDebugSnapshot("nemesis-lockdown-b").debug.hand;
        if (turnCall === 1) {
          // Pick a card with attackDrawCount >= 2 so camera card scan triggers!
          const atkCard = hand.find(id => !["action-05", "action-06", "action-09"].includes(id)) || hand[0];
          return {
            providerId: "mock",
            model: "mock-1",
            decision: {
              action: "play",
              cardId: atkCard,
              mode: "attack",
              keepCardId: null,
              move: null,
              attack: { intruderType: "Adult", room: "024", targetCharacter: "Scout" },
              effect: null,
              publicDirective: "Adult attacks Scout in Room 024.",
              thoughtProcess: "Scout has 2 wounds on their player board.",
              tacticalMemory: { revealedRooms: {}, suspectedPlayerPlans: [], intruderTracking: [], strategyNotes: "" },
            },
          };
        }
        if (turnCall === 2) {
          return {
            providerId: "mock",
            model: "mock-1",
            decision: {
              action: "pass",
              cardId: null,
              mode: null,
              keepCardId: hand[0],
              move: null,
              attack: null,
              effect: null,
              publicDirective: "Xeno Player passes Round 1.",
              thoughtProcess: "Keep best card for Round 2.",
              tacticalMemory: { revealedRooms: {}, suspectedPlayerPlans: [], intruderTracking: [], strategyNotes: "" },
            },
          };
        }
        return {
          providerId: "mock",
          model: "mock-1",
          decision: {
            action: "play",
            cardId: hand[0],
            mode: "move",
            keepCardId: null,
            move: { intruderType: "Adult", fromRoom: "024", corridorNumber: 1, toRoom: "023", breakDoor: false },
            attack: null,
            effect: null,
            publicDirective: "Round 2 opening move.",
            thoughtProcess: "Pursue Scout.",
            tacticalMemory: { revealedRooms: {}, suspectedPlayerPlans: [], intruderTracking: [], strategyNotes: "" },
          },
        };
      },
    };

    const engine = createXenoAiEngine({
      stateFilePath,
      providers,
      getActiveBoardId: () => "nemesis-lockdown-b",
      getBoardConfig: () => ({ supported: true, enabled: true, cardChoiceMode: "camera-scan" }),
      getLatestCameraJpeg: () => null,
      getLatestBoardObjects: () => null,
      random: () => 0.12,
    });

    await engine.setEnabled("nemesis-lockdown-b", true, { startNew: true });

    // 1. Drop cube -> Turn 1 Attack with board highlight on Room 024 -> card_scan
    const t1 = await engine.handleTriggerPadObservation({
      boardId: "nemesis-lockdown-b", state: "occupied", transition: "placed", score: 0.9,
    });
    assert.equal(t1.snapshot.match.phase, "card_scan");
    assert.ok(t1.snapshot.match.activePlay.highlights.rooms.length > 0);

    // 2. Remove cube -> 4K Attack Card Scan resolves -> active_play with empty pad & board highlight STILL active!
    const scanned = await engine.handleTriggerPadObservation({
      boardId: "nemesis-lockdown-b", state: "cleared", transition: "cleared", score: 0.01,
    });
    assert.equal(scanned.action, "scanned_cards");
    assert.equal(scanned.snapshot.match.phase, "active_play");
    assert.equal(scanned.snapshot.match.triggerPad.state, "empty");
    assert.equal(engine.isBoardOverlayActive("nemesis-lockdown-b"), true);

    // 3. Player finishes Attack and drops cube back on pad -> marks Attack EXECUTED (does NOT start Turn 2!)
    const ack = await engine.handleTriggerPadObservation({
      boardId: "nemesis-lockdown-b", state: "occupied", transition: "placed", score: 0.92,
    });
    assert.equal(ack.action, "marked_executed");
    assert.equal(ack.snapshot.match.phase, "standby");
    assert.equal(ack.snapshot.match.activePlay, null);
    assert.equal(ack.snapshot.match.turnNumber, 1);
    assert.equal(ack.snapshot.match.triggerPad.state, "occupied");
    assert.equal(turnCall, 1);

    // 4. Player lifts cube back off in standby -> clean noop, pad ready
    const lift = await engine.handleTriggerPadObservation({
      boardId: "nemesis-lockdown-b", state: "cleared", transition: "cleared", score: 0.02,
    });
    assert.equal(lift.action, "noop");
    assert.equal(lift.snapshot.match.phase, "standby");
    assert.equal(lift.snapshot.match.triggerPad.state, "empty");

    // 5. Later, player drops cube for Xeno's next turn -> Turn 2 (Pass)
    const t2 = await engine.handleTriggerPadObservation({
      boardId: "nemesis-lockdown-b", state: "occupied", transition: "placed", score: 0.9,
    });
    assert.equal(t2.action, "triggered_turn");
    assert.equal(t2.snapshot.match.phase, "passed");
    assert.equal(t2.snapshot.match.activePlay.action, "pass");

    // 6. Player removes cube after Pass -> phase STAYS "passed" AND lastPassSummary preserves kept/discarded info!
    const passAck = await engine.handleTriggerPadObservation({
      boardId: "nemesis-lockdown-b", state: "cleared", transition: "cleared", score: 0.01,
    });
    assert.equal(passAck.action, "marked_executed");
    assert.equal(passAck.snapshot.match.phase, "passed");
    assert.equal(passAck.snapshot.match.activePlay, null);
    assert.ok(passAck.snapshot.match.lastPassSummary, "Expected lastPassSummary to persist after removing cube on Pass");
    assert.equal(passAck.snapshot.match.lastPassSummary.round, 1);
    assert.equal(passAck.snapshot.match.lastPassSummary.keptCount, 1);

    // 7. Player drops cube in Round 2 -> starts Round 2 cleanly & clears lastPassSummary!
    const r2 = await engine.handleTriggerPadObservation({
      boardId: "nemesis-lockdown-b", state: "occupied", transition: "placed", score: 0.91,
    });
    assert.equal(r2.action, "triggered_turn");
    assert.equal(r2.snapshot.match.round, 2);
    assert.equal(r2.snapshot.match.lastPassSummary, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("AI Playstyles (ruthless, tactical, cinematic) deeply differentiate turn directives, turn reminders, and Attack/Event card-scanner policies", () => {
  const baseState = {
    boardId: "nemesis-lockdown-b",
    round: 2,
    turnNumber: 3,
    deck: ["action-01", "action-02"],
    hand: ["action-03", "action-04"],
    discard: ["action-05"],
    history: [],
    tacticalMemory: { revealedRooms: {}, suspectedPlayerPlans: [], intruderTracking: [], strategyNotes: "" },
    activePlay: { decision: { attack: { intruderType: "Adult", targetCharacter: "Scout", room: "024" } } },
  };
  const attackScan = { kind: "attack", slotCount: 2 };
  const eventScan = { kind: "event", slotCount: 3 };

  for (const style of ["ruthless", "tactical", "cinematic"]) {
    assert.ok(PLAYSTYLE_PROFILES[style], `Missing profile ${style}`);
    const sys = buildXenoSystemPrompt({ boardId: "nemesis-lockdown-b", difficulty: style });
    const turn = buildXenoTurnPrompt({ state: { ...baseState, rules: { difficulty: style } } });
    const scanSys = buildCardScanSystemPrompt({ difficulty: style });
    const atkPrompt = buildCardScanPrompt({ state: { ...baseState, rules: { difficulty: style } }, scan: attackScan });
    const evtPrompt = buildCardScanPrompt({ state: { ...baseState, rules: { difficulty: style } }, scan: eventScan });

    assert.match(sys, new RegExp(`ACTIVE PLAYSTYLE DIRECTIVES: ${style.toUpperCase()}`, "i"));
    assert.match(turn, new RegExp(`Active Playstyle: ${style.toUpperCase()}`, "i"));
    assert.match(scanSys, new RegExp(style, "i"));
    assert.match(atkPrompt, new RegExp(style, "i"));
    assert.match(evtPrompt, new RegExp(style, "i"));
  }

  // Distinct behavioral directives between ruthless vs cinematic
  const ruthlessSys = buildXenoSystemPrompt({ boardId: "nemesis-lockdown-b", difficulty: "ruthless" });
  const cinematicSys = buildXenoSystemPrompt({ boardId: "nemesis-lockdown-b", difficulty: "cinematic" });
  assert.match(ruthlessSys, /focus-fire/i);
  assert.match(cinematicSys, /Spread suspense across ALL human players/i);
  assert.notEqual(buildCardScanSystemPrompt({ difficulty: "ruthless" }), buildCardScanSystemPrompt({ difficulty: "cinematic" }));
  assert.notEqual(buildCardScanSystemPrompt({ difficulty: "tactical" }), buildCardScanSystemPrompt({ difficulty: "cinematic" }));
});

test("Full-table dynamic scan focus: Option A uses 0 extra calls + AI table memory, Option B runs non-blocking parallel AI scout", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ttb-xeno-scout-"));
  try {
    const broadcasts = [];
    let scoutCalls = 0;
    let scoutAborted = false;
    let releaseMainTurn = null;
    let releaseScout = null;
    let liveScoutEnabled = false;

    const fakeProviders = {
      async invokeStructured() {
        await new Promise(resolve => { releaseMainTurn = resolve; });
        return {
          providerId: "claude-code-cli",
          model: "sonnet",
          sessionId: "sess-scout",
          decision: {
            action: "pass",
            cardId: null,
            mode: null,
            keepCardId: null,
            publicDirective: "The Hive Mind watches silently and passes.",
            thoughtProcess: "Noticed wounded Scout on right player board.",
            observedTableSpots: [{ cx: 0.88, cy: 0.48, cw: 0.14, ch: 0.20 }],
            tacticalMemory: { revealedRooms: {}, suspectedPlayerPlans: [], intruderTracking: [], strategyNotes: "" },
          },
        };
      },
      async invokeFastScout({ signal }) {
        scoutCalls++;
        signal?.addEventListener("abort", () => { scoutAborted = true; }, { once: true });
        await new Promise((resolve, reject) => {
          releaseScout = resolve;
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
        return {
          providerId: "claude-code-cli",
          model: "haiku",
          decision: {
            rooms: ["024", "CR-2"],
            tableSpots: [{ cx: 0.90, cy: 0.30, cw: 0.14, ch: 0.18 }],
          },
        };
      },
    };

    const camToProjH = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const camToBoardH = [2, 0, -0.5, 0, 1 / 0.7, -0.15 / 0.7, 0, 0, 1];

    const engine = createXenoAiEngine({
      stateFilePath: path.join(dir, "runtime-xeno-ai.json"),
      providers: fakeProviders,
      getActiveBoardId: () => "nemesis-lockdown-b",
      getBoardConfig: () => ({
        supported: true,
        enabled: true,
        difficulty: "ruthless",
        eventPhaseMode: "official-p27",
        cardChoiceMode: "camera-scan",
        boardHighlights: { enabled: true, soundEffects: false, liveScoutHighlights: liveScoutEnabled },
        triggerZone: { cameraEnabled: true },
      }),
      publishUpdate: (snap, reason) => broadcasts.push({ reason, snap }),
    });

    await engine.setEnabled("nemesis-lockdown-b", true);

    // --- 1. Option A (default, liveScoutHighlights: false): instant local scanFocus, ZERO scout calls ---
    const turn1Promise = engine.triggerTurn({
      boardId: "nemesis-lockdown-b",
      imageBase64: "A".repeat(128),
      boardObservation: { byRoom: { "016": { character: 1, alien: 1 } } },
      localTableSpots: [{ cx: 0.86, cy: 0.52, cw: 0.14, ch: 0.18, weight: 0.9 }],
      cameraProjection: { camToProjH, camToBoardH, boardAspect: 1.5 },
    });

    await new Promise(r => setTimeout(r, 15));
    assert.equal(scoutCalls, 0, "Option B scout must NOT run when liveScoutHighlights is false");
    const thinkingBroadcast1 = broadcasts.find(b => b.reason === "xeno-ai-thinking");
    assert.ok(thinkingBroadcast1?.snap?.match?.scanFocus, "Expected immediate local scanFocus during thinking");
    assert.equal(thinkingBroadcast1.snap.match.scanFocus.source, "local");
    assert.equal(thinkingBroadcast1.snap.match.scanFocus.rooms[0].room, "016");
    assert.equal(thinkingBroadcast1.snap.match.scanFocus.tableSpots.length, 1);

    releaseMainTurn();
    const res1 = await turn1Promise;
    assert.equal(res1.snapshot.match.scanFocus, null, "scanFocus clears once turn completes");

    // --- 2. Option B enabled (liveScoutHighlights: true): Turn 2 starts with AI-learned hybrid_memory,
    //        then live AI Scout upgrades scanFocus mid-thinking WITHOUT delaying the main turn! ---
    liveScoutEnabled = true;
    broadcasts.length = 0;
    const turn2Promise = engine.triggerTurn({
      boardId: "nemesis-lockdown-b",
      imageBase64: "B".repeat(128),
      boardObservation: { byRoom: { "016": { character: 1 } } },
      localTableSpots: [],
      cameraProjection: { camToProjH, camToBoardH, boardAspect: 1.5 },
    });

    await new Promise(r => setTimeout(r, 15));
    assert.equal(scoutCalls, 1, "Option B scout must launch in parallel when liveScoutHighlights is true");
    const thinkingBroadcast2 = broadcasts.find(b => b.reason === "xeno-ai-thinking");
    assert.equal(thinkingBroadcast2.snap.match.scanFocus.source, "hybrid_memory", "Turn 2 should immediately use AI-learned observedTableSpots from Turn 1!");
    assert.equal(thinkingBroadcast2.snap.match.scanFocus.tableSpots.length, 1);

    // Scout finishes BEFORE main AI -> broadcasts xeno-ai-scan-focus with source='ai_scout'!
    releaseScout();
    await new Promise(r => setTimeout(r, 15));
    const scoutBroadcast = broadcasts.find(b => b.reason === "xeno-ai-scan-focus");
    assert.ok(scoutBroadcast, "Expected live xeno-ai-scan-focus broadcast when parallel scout completes");
    assert.equal(scoutBroadcast.snap.match.scanFocus.source, "ai_scout");
    assert.deepEqual(scoutBroadcast.snap.match.scanFocus.rooms.map(r => r.room), ["024", "CR-2"]);
    assert.equal(scoutBroadcast.snap.match.scanFocus.tableSpots.length, 1);

    releaseMainTurn();
    await turn2Promise;

    // --- 3. If main AI finishes BEFORE scout, scout is cleanly aborted and never leaks! ---
    scoutAborted = false;
    const turn3Promise = engine.triggerTurn({
      boardId: "nemesis-lockdown-b",
      imageBase64: "C".repeat(128),
      boardObservation: { byRoom: { "024": { alien: 1 } } },
      cameraProjection: { camToProjH, camToBoardH, boardAspect: 1.5 },
    });
    await new Promise(r => setTimeout(r, 15));
    assert.equal(scoutCalls, 2);
    releaseMainTurn();
    await turn3Promise;
    assert.equal(scoutAborted, true, "Pending scout must be aborted immediately once main AI completes");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Playing the last card in hand auto-passes on cube removal (no extra cube drop needed) and next cube drop starts Round + 1", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ttb-xeno-autopass-"));
  try {
    let calls = 0;
    let engine;
    const fakeProviders = {
      async invokeStructured() {
        calls++;
        const hand = engine.getDebugSnapshot("nemesis-board-b").debug.hand;
        const cardId = hand[0];
        // Play a Larva attack on every card until hand is empty (all skip card_scan!)
        return {
          providerId: "codex-cli",
          model: "gpt-5.4",
          sessionId: "sess-ap",
          decision: {
            action: "play",
            cardId,
            mode: "attack",
            attack: { room: "012", intruderType: "Larva", targetCharacter: "Pilot" },
            publicDirective: "",
            thoughtProcess: "Infest Pilot with Larva.",
            tacticalMemory: { revealedRooms: {}, suspectedPlayerPlans: [], intruderTracking: [], strategyNotes: "" },
          },
        };
      },
    };
    engine = createXenoAiEngine({
      stateFilePath: path.join(dir, "runtime-xeno-ai.json"),
      providers: fakeProviders,
      getActiveBoardId: () => "nemesis-board-b",
      getBoardConfig: () => ({
        supported: true,
        enabled: true,
        difficulty: "ruthless",
        eventPhaseMode: "official-p27",
        cardChoiceMode: "camera-scan",
        boardHighlights: { enabled: true, soundEffects: false },
        triggerZone: { cameraEnabled: true },
      }),
    });

    await engine.setEnabled("nemesis-board-b", true);
    // Round 1 starts with 3 cards in hand. Play & remove cube 3 times.
    for (let i = 1; i <= 3; i++) {
      const placed = await engine.handleTriggerPadObservation({
        boardId: "nemesis-board-b", state: "occupied", transition: "placed", score: 0.9,
      });
      assert.equal(placed.action, "triggered_turn");
      assert.equal(placed.snapshot.match.phase, "active_play", `Turn ${i}: Larva attack must skip card_scan`);
      assert.equal(placed.snapshot.match.activePlay.isLarvaAttack, true);

      const removed = await engine.handleTriggerPadObservation({
        boardId: "nemesis-board-b", state: "cleared", transition: "cleared", score: 0.01,
      });
      assert.equal(removed.action, "marked_executed");
      if (i < 3) {
        assert.equal(removed.snapshot.match.phase, "standby");
      } else {
        // After executing the 3rd (last) card, hand is 0 -> MUST immediately show PASSED!
        assert.equal(removed.snapshot.match.handCount, 0);
        assert.equal(removed.snapshot.match.phase, "passed");
        assert.equal(removed.snapshot.match.passedThisRound, true);
        assert.equal(removed.snapshot.match.lastPassSummary.autoPassedEmptyHand, true);
      }
    }
    assert.equal(calls, 3);

    // Very next cube drop starts Round 2 directly (draws 3 new cards, plays Turn 4 — NO wasted pass turn!)
    const r2 = await engine.handleTriggerPadObservation({
      boardId: "nemesis-board-b", state: "occupied", transition: "placed", score: 0.91,
    });
    assert.equal(r2.action, "triggered_turn");
    assert.equal(r2.snapshot.match.round, 2);
    assert.equal(r2.snapshot.match.handCount, 2); // drew 3, played 1
    assert.equal(calls, 4);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Undo during active turn scan or card scan aborts the in-flight request cleanly and PASS with cube occupied does not suppress board camera triggers", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ttb-xeno-cancel-"));
  let releaseBlockedCall = null;
  try {
    let nowClock = 500_000;
    let mode = "block-turn";
    let turnAborted = false;
    let cardScanAborted = false;
    let engine = null;

    const fakeProviders = {
      async invokeStructured({ userPrompt, signal }) {
        if (userPrompt.includes("CARD SCANNER")) {
          if (mode === "block-card-scan") {
            return await new Promise((resolve, reject) => {
              const onAbort = () => {
                cardScanAborted = true;
                reject(new Error("card scan aborted"));
              };
              signal?.addEventListener("abort", onAbort, { once: true });
              releaseBlockedCall = () => {
                signal?.removeEventListener("abort", onAbort);
                resolve({ providerId: "mock", model: "mock-1", decision: {} });
              };
            });
          }
          return {
            providerId: "mock",
            model: "mock-1",
            decision: {
              identifiedSlots: [{ slotIndex: 0, cardId: "attack-09", confidence: 0.95 }],
              chosenSlotIndex: 0,
              chosenCardId: "attack-09",
              detectedCardTitle: "Bite",
              detectedCardText: "2 Serious Wounds.",
              thoughtProcess: "Choose Bite.",
              reasoningPublic: "Bite.",
            },
          };
        }

        if (mode === "block-turn") {
          return await new Promise((resolve, reject) => {
            const onAbort = () => {
              turnAborted = true;
              reject(new Error("turn aborted"));
            };
            signal?.addEventListener("abort", onAbort, { once: true });
            releaseBlockedCall = () => {
              signal?.removeEventListener("abort", onAbort);
              resolve({ providerId: "mock", model: "mock-1", decision: {} });
            };
          });
        }

        const hand = engine.getDebugSnapshot("nemesis-board-b").debug.hand;
        if (mode === "pass") {
          return {
            providerId: "mock",
            model: "mock-1",
            decision: {
              action: "pass",
              cardId: null,
              mode: null,
              keepCardId: hand[0] ?? null,
              move: null,
              attack: null,
              effect: null,
              publicDirective: "Hive Mind passes Round 1.",
              thoughtProcess: "Pass to conserve hand.",
              tacticalMemory: { revealedRooms: {}, suspectedPlayerPlans: [], intruderTracking: [], strategyNotes: "" },
            },
          };
        }

        // Play an Attack card with >=2 draw count to enter card_scan
        const atkCard = hand.find(id => !["action-05", "action-06", "action-09"].includes(id)) || hand[0];
        return {
          providerId: "mock",
          model: "mock-1",
          decision: {
            action: "play",
            cardId: atkCard,
            mode: "attack",
            keepCardId: null,
            move: null,
            attack: { intruderType: "Adult", room: "006", targetCharacter: "Pilot" },
            effect: null,
            publicDirective: "Adult attacks Pilot in Room 006.",
            thoughtProcess: "Attack Pilot.",
            tacticalMemory: { revealedRooms: {}, suspectedPlayerPlans: [], intruderTracking: [], strategyNotes: "" },
          },
        };
      },
    };

    engine = createXenoAiEngine({
      stateFilePath: path.join(dir, "runtime-xeno-ai.json"),
      providers: fakeProviders,
      getActiveBoardId: () => "nemesis-board-b",
      getBoardConfig: () => ({
        supported: true,
        enabled: true,
        eventPhaseMode: "official-p27",
        cardChoiceMode: "camera-scan",
        boardHighlights: { enabled: true, soundEffects: false },
        triggerZone: { cameraEnabled: true },
      }),
      now: () => nowClock,
      random: () => 0.12,
    });

    await engine.setEnabled("nemesis-board-b", true, { startNew: true });
    assert.equal(engine.getPublicSnapshot("nemesis-board-b").config.difficulty, "tactical");
    const handBefore = [...engine.getDebugSnapshot("nemesis-board-b").debug.hand];

    // 1. Start a turn scan (blocks inside provider) -> Undo immediately cancels it cleanly!
    const pendingTurn = engine.triggerTurn({ boardId: "nemesis-board-b" });
    await new Promise(r => setTimeout(r, 10));
    const midScan = engine.getPublicSnapshot("nemesis-board-b");
    assert.equal(midScan.busy, true);
    assert.equal(midScan.match.phase, "thinking");
    assert.equal(midScan.match.canUndo, true, "canUndo must be true while scanning/thinking even on Turn 1");
    assert.equal(engine.isBoardOverlayActive("nemesis-board-b"), true);

    const cancelTurn = await engine.undoMatchStep({ boardId: "nemesis-board-b" });
    const turnResult = await pendingTurn;
    assert.equal(turnAborted, true, "Provider AbortSignal must be aborted on Undo");
    assert.equal(cancelTurn.ok, true);
    assert.equal(cancelTurn.cancelled, true);
    assert.equal(turnResult.cancelled, true);
    assert.equal(cancelTurn.snapshot.busy, false);
    assert.equal(cancelTurn.snapshot.match.phase, "standby");
    assert.equal(cancelTurn.snapshot.match.lastError, null);
    assert.equal(cancelTurn.snapshot.match.audioCue.kind, "stop_scan");
    assert.deepEqual(engine.getDebugSnapshot("nemesis-board-b").debug.hand, handBefore);
    // Cooldown protects the fading laser beam, then clears cleanly
    assert.equal(engine.isBoardOverlayActive("nemesis-board-b"), true);
    nowClock += 2500;
    assert.equal(engine.isBoardOverlayActive("nemesis-board-b"), false);

    // 2. Trigger an Attack that opens card_scan, start scanning cards, then press Undo mid-card-scan!
    mode = "attack-scan";
    const atkTurn = await engine.triggerTurn({ boardId: "nemesis-board-b" });
    assert.equal(atkTurn.snapshot.match.phase, "card_scan");

    mode = "block-card-scan";
    const pendingCardScan = engine.resolveCardScan({ boardId: "nemesis-board-b" });
    await new Promise(r => setTimeout(r, 10));
    const midCardScan = engine.getPublicSnapshot("nemesis-board-b");
    assert.equal(midCardScan.busy, true);
    assert.equal(midCardScan.match.activePlay.cardScan.status, "scanning");
    assert.equal(midCardScan.match.canUndo, true);

    const cancelCardScan = await engine.undoMatchStep({ boardId: "nemesis-board-b" });
    const scanResult = await pendingCardScan;
    assert.equal(cardScanAborted, true, "Card scan AbortSignal must be aborted on Undo");
    assert.equal(cancelCardScan.ok, true);
    assert.equal(cancelCardScan.cancelled, true);
    assert.equal(scanResult.cancelled, true);
    assert.equal(cancelCardScan.snapshot.busy, false);
    assert.equal(cancelCardScan.snapshot.match.phase, "card_scan");
    assert.equal(cancelCardScan.snapshot.match.activePlay.cardScan.status, "awaiting_cards");
    assert.equal(cancelCardScan.snapshot.match.lastError, null);

    // 3. PASS with the red cube STILL sitting on the Trigger Pad must NOT suppress board camera triggers (e.g. Malfunction)!
    await engine.markExecuted({ boardId: "nemesis-board-b" });
    nowClock += 2500;
    mode = "pass";
    const passRes = await engine.handleTriggerPadObservation({
      boardId: "nemesis-board-b",
      state: "occupied",
      transition: "placed",
      score: 0.92,
    });
    assert.equal(passRes.action, "triggered_turn");
    assert.equal(passRes.snapshot.match.phase, "passed");
    assert.equal(passRes.snapshot.match.triggerPad.state, "occupied");
    // Brief laser fade-out cooldown right after PASS...
    assert.equal(engine.isBoardOverlayActive("nemesis-board-b"), true);
    // ...then board camera automation resumes even while the cube rests on the side PASS pad!
    nowClock += 2500;
    assert.equal(engine.isBoardOverlayActive("nemesis-board-b"), false);
  } finally {
    if (releaseBlockedCall) releaseBlockedCall();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Xeno AI engine retries automatically when the model targets a 2-player room without naming a specific Character", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ttb-xeno-multiplayer-"));
  try {
    let calls = 0;
    let sawMultiCharPromptHint = false;
    let sawDisambiguationError = false;
    let engine;
    const fakeProviders = {
      async invokeStructured({ userPrompt }) {
        calls++;
        if (userPrompt.includes("MULTIPLE LIVING CHARACTERS (2)")) sawMultiCharPromptHint = true;
        if (userPrompt.includes("2 living Characters")) sawDisambiguationError = true;
        const hand = engine.getDebugSnapshot("nemesis-board-a").debug.hand;
        const cardId = hand[0];
        if (calls === 1) {
          return {
            providerId: "mock",
            model: "mock-1",
            decision: {
              action: "play",
              cardId,
              mode: "attack",
              keepCardId: null,
              move: null,
              attack: { intruderType: "Adult", room: "018", targetCharacter: "Character in Room 018" },
              effect: null,
              publicDirective: "Adult in Room 018 attacks the Character in Room 018.",
              thoughtProcess: "Attack player in 018.",
              tacticalMemory: { revealedRooms: {}, suspectedPlayerPlans: [], intruderTracking: [], strategyNotes: "" },
            },
          };
        }
        return {
          providerId: "mock",
          model: "mock-1",
          decision: {
            action: "play",
            cardId,
            mode: "attack",
            keepCardId: null,
            move: null,
            attack: { intruderType: "Adult", room: "018", targetCharacter: "Character with pink base ring" },
            effect: null,
            publicDirective: "Adult in Room 018 attacks the pink-ring Character.",
            thoughtProcess: "Focus-fire the wounded pink-ring Character in 018.",
            tacticalMemory: { revealedRooms: {}, suspectedPlayerPlans: [], intruderTracking: [], strategyNotes: "" },
          },
        };
      },
    };

    engine = createXenoAiEngine({
      stateFilePath: path.join(dir, "runtime-xeno-ai.json"),
      providers: fakeProviders,
      getActiveBoardId: () => "nemesis-board-a",
      getBoardConfig: () => ({
        supported: true,
        enabled: true,
        eventPhaseMode: "official-p27",
        cardChoiceMode: "manual-table",
        boardHighlights: { enabled: true, soundEffects: false },
        triggerZone: { cameraEnabled: false },
      }),
      random: () => 0.2,
    });

    await engine.setEnabled("nemesis-board-a", true, { startNew: true });
    const res = await engine.triggerTurn({
      boardId: "nemesis-board-a",
      boardObservation: {
        byRoom: { "018": { alien: 1, character: 2 } },
        byCorridor: {},
      },
    });
    assert.equal(res.ok, true);
    assert.equal(calls, 2);
    assert.equal(sawMultiCharPromptHint, true);
    assert.equal(sawDisambiguationError, true);
    assert.match(res.snapshot.match.activePlay.highlights.rooms[0].label, /pink base ring/i);
    assert.match(res.snapshot.match.activePlay.publicDirective, /pink-ring/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Character base-ring color roster persists across turns, normalizes DE/EN ring colors, and enforces color-first mapping in prompts & schema", () => {
  assert.equal(normalizeRingColor("Lila Ring"), "Purple");
  assert.equal(normalizeRingColor("rosa"), "Pink");
  assert.equal(normalizeRingColor("Weißer Basisring"), "Grey");
  assert.equal(normalizeRingColor("Grüner Ring"), "Green");
  assert.equal(normalizeRingColor("Blau"), "Blue");

  const mem1 = mergeTacticalMemory(null, {
    revealedRooms: [{ room: "18", tileName: "Nest" }],
    characterRoster: [
      { ringColor: "Rosa", characterName: "Ärztin", boardPosition: "bottom-left", room: "010", status: "active" },
      { ringColor: "Lila", characterName: "Kopfgeldjäger", boardPosition: "top-right", room: "018", status: "active, slimed" },
      { ringColor: "Blau", characterName: "Captain", boardPosition: "mid-left", room: "004", status: "active" },
    ],
    suspectedPlayerPlans: [],
    intruderTracking: [],
    strategyNotes: "Round 1 survey.",
  });
  assert.equal(mem1.revealedRooms["018"], "Nest");
  assert.equal(mem1.characterRoster.length, 3);
  assert.equal(mem1.characterRoster.find(r => r.ringColor === "Pink")?.characterName, "Ärztin");
  assert.equal(mem1.characterRoster.find(r => r.ringColor === "Purple")?.characterName, "Kopfgeldjäger");

  // Turn 2: Pink's board banner is briefly occluded ("unknown") and Blue is omitted — both locked names must persist!
  const mem2 = mergeTacticalMemory(mem1, {
    revealedRooms: [{ room: "010", tileName: "Waffenkammer" }],
    characterRoster: [
      { ringColor: "Pink", characterName: "unknown", boardPosition: "", room: "011", status: "active, 1 serious wound" },
      { ringColor: "Purple", characterName: "Kopfgeldjäger", boardPosition: "top-right", room: null, status: "dead (mini on board)" },
    ],
  });
  assert.equal(mem2.revealedRooms["018"], "Nest");
  assert.equal(mem2.revealedRooms["010"], "Waffenkammer");
  assert.equal(mem2.characterRoster.length, 3);
  const pink = mem2.characterRoster.find(r => r.ringColor === "Pink");
  assert.equal(pink.characterName, "Ärztin");
  assert.equal(pink.boardPosition, "bottom-left");
  assert.equal(pink.room, "011");
  assert.match(pink.status, /serious wound/);
  assert.equal(mem2.characterRoster.find(r => r.ringColor === "Purple")?.room, null);
  assert.equal(mem2.characterRoster.find(r => r.ringColor === "Blue")?.characterName, "Captain");

  // System prompt must list all 7 official Nemesis ring colors and forbid shape-guessing
  const sys = buildXenoSystemPrompt({ boardId: "nemesis-board-a" });
  assert.match(sys, /NEVER try to identify which Character a miniature is by its sculpt, weapon, or pose/i);
  assert.match(sys, /Purple.*Kopfgeldjäger/i);
  assert.match(sys, /Pink.*Ärztin/i);
  assert.match(sys, /NO Yellow character ring/i);

  // Turn prompt renders the locked Character Roster clearly
  const prompt = buildXenoTurnPrompt({
    state: {
      boardId: "nemesis-board-a",
      round: 2,
      turnNumber: 1,
      hand: ["int_01"],
      deck: ["int_02"],
      discard: [],
      history: [],
      tacticalMemory: mem2,
      rules: { difficulty: "tactical" },
    },
    boardObservation: { byRoom: { "011": { character: 1, alien: 1 } }, byCorridor: {} },
  });
  assert.match(prompt, /Pink ring -> Ärztin \[bottom-left\] \| Room: 011/);
  assert.match(prompt, /Purple ring -> Kopfgeldjäger \[top-right\] \| Room: off-board\/dead/);

  // Gemini schema conversion handles characterRoster cleanly
  const gemini = toGeminiSchema(XENO_TURN_DECISION_SCHEMA);
  assert.equal(gemini.properties.tacticalMemory.properties.characterRoster.type, "ARRAY");
  assert.equal(gemini.properties.tacticalMemory.properties.characterRoster.items.properties.room.nullable, true);
  assert.equal(gemini.properties.tacticalMemory.properties.corpseRooms.type, "ARRAY");
});

test("Xeno AI engine attaches 4K Close-Up sheet, speaks PURSUIT targetCharacter, and refuses blind turns when camera is frozen/offline", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ttb-xeno-closeup-"));
  try {
    let cameraOnline = false;
    let capturedImages = [];
    let capturedPrompt = "";
    const spokenTexts = [];
    const refPath = path.join(process.cwd(), "builtin-addons", "nemesis", "resources", "xeno-ai", "reference", "nemesis-pieces-overhead.jpg");

    const engine = createXenoAiEngine({
      stateFilePath: path.join(dir, "runtime-xeno-ai.json"),
      referenceImagePath: refPath,
      providers: {
        async invokeStructured({ userPrompt, images }) {
          capturedPrompt = userPrompt;
          capturedImages = images;
          const pursuitCard = /-\s+(action-0[1-4]):/.exec(userPrompt)?.[1]
            || /-\s+(action-\d+):/.exec(userPrompt)[1];
          return {
            sessionId: "sess-closeup",
            providerId: "antigravity-cli",
            model: "gemini-3-pro",
            decision: {
              action: "play",
              cardId: pursuitCard,
              mode: "effect",
              keepCardId: null,
              move: null,
              attack: null,
              effect: {
                targetRoom: "016",
                targetCharacter: "Red ring — Sträfling",
                intruderType: null,
                coordinatedMoves: [],
                affectedRooms: [],
              },
              publicDirective: "PURSUIT: Sträfling (roter Ring) in Raum 016 führt einen Geräuschwurf durch.",
              thoughtProcess: "Verified red ring in 4K Close-Up tile.",
              tacticalMemory: {
                revealedRooms: [],
                characterRoster: [],
                corpseRooms: ["014"],
                suspectedPlayerPlans: [],
                intruderTracking: [],
                strategyNotes: "Room 014 holds only a 3D corpse.",
              },
            },
          };
        },
      },
      voiceService: {
        getStatus: () => ({ selectedModelReady: true }),
        async synthesize(text) {
          spokenTexts.push(text);
          return { clipUrl: "/api/xeno-ai/voice/xv_0123456789abcdef", provider: "mock" };
        },
      },
      getSpeechLanguage: () => "de",
      getActiveBoardId: () => "nemesis-board-a",
      getBoardConfig: () => ({
        supported: true,
        enabled: true,
        cardChoiceMode: "camera-scan",
        audio: { voiceEnabled: true, voiceModel: "piper" },
      }),
      getLatestCameraJpeg: () => (cameraOnline ? { jpeg: Buffer.from("live-full-board-".repeat(8)) } : null),
      getLatestBoardObjects: () => null,
      isCameraConnected: () => cameraOnline,
      getCameraStatus: () => (cameraOnline
        ? { status: "streaming", frozen: false, healing: false }
        : { status: "frozen", frozen: true, healing: true, detail: "Board camera image is frozen" }),
      random: () => 0.0, // guarantees action-01..03 (PURSUIT) in hand!
    });

    await engine.setEnabled("nemesis-board-a", true, { startNew: true });

    // 1. While camera is frozen/offline and no custom image provided -> refuses blind turn!
    await assert.rejects(
      () => engine.triggerTurn({ boardId: "nemesis-board-a" }),
      /camera.*recovering|froze|offline/i,
    );
    assert.equal(engine.getPublicSnapshot("nemesis-board-a").cameraStatus.frozen, true);

    // 2. Once camera is online -> attaches Image 1 (full board) + Image 2 (4K close-up sheet) + Image 3 (reference chart)
    cameraOnline = true;
    const fakeCloseUp = Buffer.from("fake-4k-occupied-rooms-closeup-".repeat(6)).toString("base64");
    const res = await engine.triggerTurn({
      boardId: "nemesis-board-a",
      closeUpImageBase64: fakeCloseUp,
      boardObservation: { byRoom: { "016": { character: 1 } }, byCorridor: {} },
    });
    assert.equal(res.ok, true);
    assert.equal(capturedImages.length, 3, "Must attach full table + 4K Close-Up sheet + Reference chart on Turn 1");
    assert.equal(capturedImages[1].base64, fakeCloseUp);
    assert.match(capturedPrompt, /4K OCCUPIED-ROOMS & UPRIGHT PLAYER-BOARDS CLOSE-UP SHEET/);

    // 3. PURSUIT spoken narration received effect.targetCharacter (localized to German!)
    assert.equal(spokenTexts.length, 1);
    assert.match(spokenTexts[0], /Sträfling \(roter Ring\) muss sofort einen Geräuschwurf durchführen/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Xeno AI engine live-syncs excludeMetamorphosis config toggles and propagates 9-card rule to system prompt", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ttb-xeno-nometa-"));
  try {
    let excludeMeta = false;
    let lastSystemPrompt = "";
    const engine = createXenoAiEngine({
      stateFilePath: path.join(dir, "runtime-xeno-ai.json"),
      providers: {
        getProviderStatus: () => ({ activeProvider: "antigravity-cli", model: "gemini-3-pro", ready: true }),
        async invokeStructured({ systemPrompt, userPrompt }) {
          lastSystemPrompt = systemPrompt;
          const cardId = /-\s+(action-\d+):/.exec(userPrompt)[1];
          return {
            sessionId: "sess-nometa",
            providerId: "antigravity-cli",
            model: "gemini-3-pro",
            decision: {
              action: "pass",
              cardId: null,
              mode: null,
              keepCardId: cardId,
              move: null,
              attack: null,
              effect: null,
              publicDirective: "Intruders pass.",
              thoughtProcess: "Testing 9-card deck prompt.",
              tacticalMemory: {
                revealedRooms: [],
                characterRoster: [],
                corpseRooms: [],
                suspectedPlayerPlans: [],
                intruderTracking: [],
                strategyNotes: "",
              },
            },
          };
        },
      },
      getActiveBoardId: () => "nemesis-board-a",
      getBoardConfig: () => ({
        supported: true,
        enabled: true,
        excludeMetamorphosis: excludeMeta,
      }),
      getLatestCameraJpeg: () => ({ jpeg: Buffer.from("live-board-".repeat(12)) }),
      getLatestBoardObjects: () => null,
      isCameraConnected: () => true,
      random: () => 0.1,
    });

    await engine.setEnabled("nemesis-board-a", true, { startNew: true });
    assert.equal(engine.getPublicSnapshot("nemesis-board-a").match.deckTotalCount, 10);

    // Flip excludeMetamorphosis ON mid-match -> engine immediately strips action-09 and updates deckTotalCount to 9
    excludeMeta = true;
    engine.onBoardChanged("nemesis-board-a");
    const snapExcluded = engine.getPublicSnapshot("nemesis-board-a");
    assert.equal(snapExcluded.match.deckTotalCount, 9);
    assert.equal(snapExcluded.match.rules.excludeMetamorphosis, true);
    assert.equal(snapExcluded.match.handCount + snapExcluded.match.deckCount + snapExcluded.match.discardCount, 9);

    // Turn trigger must send 9-card / Metamorphosis-disabled system prompt!
    const res = await engine.triggerTurn({ boardId: "nemesis-board-a" });
    assert.equal(res.ok, true);
    assert.match(lastSystemPrompt, /9 Intruder Player Action cards/);
    assert.match(lastSystemPrompt, /METAMORPHOSIS.*DISABLED|removed from the Intruder Action deck/i);

    // Flip excludeMetamorphosis back OFF -> deckTotalCount returns to 10
    excludeMeta = false;
    engine.onBoardChanged("nemesis-board-a");
    const snapRestored = engine.getPublicSnapshot("nemesis-board-a");
    assert.equal(snapRestored.match.deckTotalCount, 10);
    assert.equal(snapRestored.match.rules.excludeMetamorphosis, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
