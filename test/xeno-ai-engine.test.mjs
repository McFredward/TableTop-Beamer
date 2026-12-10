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
