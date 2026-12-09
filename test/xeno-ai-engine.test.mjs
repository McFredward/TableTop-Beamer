import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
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
            decision: {
              identifiedSlots: [
                { slotIndex: 0, cardId: "attack-01", confidence: 0.92 },
                { slotIndex: 1, cardId: "attack-09", confidence: 0.95 },
              ],
              chosenSlotIndex: 1,
              chosenCardId: "attack-09",
              reasoningPublic: "Bite inflicts a Serious Wound on the Soldier.",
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
          decision: {
            action: "play",
            cardId: activeCardInHand,
            mode: "attack",
            keepCardId: null,
            move: null,
            attack: { room: "006", intruderType: "Adult", targetCharacter: "Soldier" },
            effect: null,
            publicDirective: "ATTACK · Adult attacks Soldier in Room 006",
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

    const engine = createXenoAiEngine({
      stateFilePath: path.join(dir, "runtime-xeno-ai.json"),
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

    // Marker placed in physical Trigger Pad -> starts AI turn!
    const turnRes = await engine.handleTriggerPadObservation({
      boardId: "nemesis-board-a",
      state: "occupied",
      score: 0.85,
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
    if (afterTurn.match.phase === "card_scan") {
      const scanRes = await engine.resolveCardScan({ boardId: "nemesis-board-a" });
      assert.equal(scanRes.ok, true);
      assert.equal(scanRes.snapshot.match.phase, "active_play");
      assert.equal(scanRes.snapshot.match.activePlay.cardScan.chosenCardName, "BITE");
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
    assert.equal(execRes.snapshot.match.discardCount, 1);
    assert.equal(execRes.snapshot.match.discardCards[0].id, activeCardInHand);
    assert.equal(execRes.snapshot.match.handCount, 2);

    // Debug snapshot contains private memory, public snapshot NEVER leaks it
    assert.equal(engine.getDebugSnapshot("nemesis-board-a").debug.tacticalMemory.revealedRooms["006"], "Laboratory");
    assert.equal(execRes.snapshot.match.tacticalMemory, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
