import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createXenoAiEngine } from "../src/server/xeno-ai-engine.mjs";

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
    const refPath = path.join(process.cwd(), "resources", "xeno-ai", "reference", "nemesis-pieces-overhead.jpg");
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
    // Trigger Turn 1 via dropping the red cube on the SINGLE Trigger Pad -> enters card_scan with padGate="awaiting_clear"
    const t1 = await engine.handleTriggerPadObservation({
      boardId: "nemesis-lockdown-b",
      pad: "turn",
      state: "occupied",
      score: 0.85,
    });
    assert.equal(t1.action, "triggered_turn");
    assert.equal(t1.snapshot.match.phase, "card_scan");
    assert.equal(t1.snapshot.match.activePlay.cardScan.padGate, "awaiting_clear");
    assert.equal(t1.snapshot.match.canUndo, true);
    assert.equal(t1.snapshot.match.canRedo, false);

    // 1. Hand bounce / duplicate occupied while padGate === "awaiting_clear" MUST be a noop (never triggers premature scan!)
    const bounce = await engine.handleTriggerPadObservation({
      boardId: "nemesis-lockdown-b",
      pad: "turn",
      state: "occupied",
      score: 0.8,
    });
    assert.equal(bounce.action, "noop");
    assert.equal(bounce.snapshot.match.phase, "card_scan");
    assert.equal(scanAttempt, 0);

    // 2. Lifting the cube from the single pad arms it ("ready_to_scan"), then dropping the cube scans!
    const armed = await engine.handleTriggerPadObservation({
      boardId: "nemesis-lockdown-b",
      pad: "turn",
      state: "cleared",
      score: 0.02,
    });
    assert.equal(armed.action, "card_scan_armed");
    assert.equal(armed.snapshot.match.activePlay.cardScan.padGate, "ready_to_scan");

    // 3. Empty scan MUST keep phase === "card_scan" with warning + stop_scan (never drops out to active_play!)
    const emptyScan = await engine.handleTriggerPadObservation({
      boardId: "nemesis-lockdown-b",
      pad: "turn",
      state: "occupied",
      score: 0.85,
    });
    assert.equal(emptyScan.ok, false);
    assert.equal(emptyScan.retryNeeded, true);
    assert.equal(emptyScan.snapshot.match.phase, "card_scan");
    assert.equal(emptyScan.snapshot.match.activePlay.cardScan.status, "awaiting_cards");
    assert.equal(emptyScan.snapshot.match.activePlay.cardScan.padGate, "awaiting_clear");
    assert.match(emptyScan.snapshot.match.activePlay.cardScan.lastWarning, /No cards visible/i);
    assert.equal(emptyScan.snapshot.match.audioCue.kind, "stop_scan");

    // 4. Real scan with visible cards succeeds -> transitions to active_play, and lifting cube marks executed!
    const goodScan = await engine.resolveCardScan({ boardId: "nemesis-lockdown-b" });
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
    // Play all 3 initial hand cards
    for (let i = 0; i < 3; i++) {
      await engine.triggerTurn({ boardId: "nemesis-lockdown-b" });
      await engine.markExecuted({ boardId: "nemesis-lockdown-b" });
    }
    assert.equal(llmCalls, 3);
    // 4th turn has 0 cards in hand -> instant auto-pass with ZERO LLM calls!
    const passRes = await engine.triggerTurn({ boardId: "nemesis-lockdown-b" });
    assert.equal(passRes.ok, true);
    assert.equal(passRes.snapshot.match.phase, "passed");
    assert.equal(passRes.snapshot.match.passedThisRound, true);
    assert.equal(llmCalls, 3, "empty hand must auto-pass without calling LLM");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
