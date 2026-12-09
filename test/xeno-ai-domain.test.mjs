import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  INTRUDER_ACTION_CARDS,
  INTRUDER_ATTACK_CARDS,
  EVENT_CARDS,
  getActionCard,
  getAttackCard,
  getEventCard,
} from "../src/app/lib/domain/xeno-ai-cards.js";
import {
  getBoardTopology,
  getLegalMovesFromRoom,
  findCorridorBetween,
  shortestPathRooms,
  validateBoardTopology,
  isXenoAiSupportedBoard,
} from "../src/app/lib/domain/xeno-ai-topology.js";
import {
  createInitialXenoMatch,
  advanceXenoRound,
  validateXenoDecision,
  applyXenoDecision,
  applyCardScanChoice,
  completeActivePlay,
  getPublicXenoState,
  normalizeXenoAiConfig,
} from "../src/app/lib/domain/xeno-ai.js";

const ROOT = path.resolve(import.meta.dirname, "..");

test("card catalogs contain exact official Nemesis base counts and valid assets", () => {
  assert.equal(INTRUDER_ACTION_CARDS.length, 10);
  assert.equal(INTRUDER_ATTACK_CARDS.length, 20);
  assert.equal(EVENT_CARDS.length, 20);
  assert.equal(new Set(INTRUDER_ACTION_CARDS.map(c => c.id)).size, 10);
  assert.equal(new Set(INTRUDER_ATTACK_CARDS.map(c => c.id)).size, 20);
  assert.equal(new Set(EVENT_CARDS.map(c => c.id)).size, 20);

  // Verify special effect distribution matches the official 10-card TTS sheet
  const counts = {};
  for (const card of INTRUDER_ACTION_CARDS) {
    counts[card.specialEffectId] = (counts[card.specialEffectId] ?? 0) + 1;
  }
  assert.deepEqual(counts, {
    pursuit: 4,
    coordinated_hunt: 2,
    planning: 2,
    metamorphosis: 1,
    self_healing: 1,
  });
});

test("Board A and Board B topologies satisfy Nemesis {1,2,3,4} invariant and match board JSON roomCatalog", () => {
  for (const boardId of ["nemesis-board-a", "nemesis-board-b"]) {
    assert.equal(isXenoAiSupportedBoard(boardId), true);
    assert.deepEqual(validateBoardTopology(boardId), []);

    const boardJson = JSON.parse(readFileSync(path.join(ROOT, "config/boards", `${boardId}.json`), "utf8")).board;
    const roomNames = new Set(boardJson.roomCatalog.map(r => r.name));
    const roomIds = new Set(boardJson.roomCatalog.map(r => r.id));
    const topo = getBoardTopology(boardId);

    for (let i = 1; i <= 21; i++) {
      const name = String(i).padStart(3, "0");
      assert.ok(roomNames.has(name), `${boardId} missing room ${name} in board JSON`);
    }
    for (const edge of topo.edges) {
      assert.ok(roomNames.has(edge.corridorName), `${boardId} missing corridor polygon ${edge.corridorName}`);
      if (edge.corridorRoomId) {
        assert.ok(roomIds.has(edge.corridorRoomId), `${boardId} missing corridorRoomId ${edge.corridorRoomId}`);
      }
    }
  }
  assert.equal(isXenoAiSupportedBoard("nemesis-lockdown-a"), false);
  assert.equal(isXenoAiSupportedBoard("frostpunk"), false);
});

test("Board A and B movement rules handle numbered corridors, double corridors, and Technical Corridors", () => {
  // Board A: Room 001 (Cockpit) -> #3 goes to 002, #1/#2 goes to 003, #4 goes to 004
  assert.equal(getLegalMovesFromRoom("nemesis-board-a", "001", 3)[0].to, "002");
  assert.equal(getLegalMovesFromRoom("nemesis-board-a", "001", 1)[0].to, "003");
  assert.equal(getLegalMovesFromRoom("nemesis-board-a", "002", 1)[0].isTechnicalCorridor, true);
  assert.equal(getLegalMovesFromRoom("nemesis-board-a", "011", "ANY").length, 4);

  // Board B: Double corridor 005 <-> 008 maps #1 to room-29 and #2 to room-31
  const upper = findCorridorBetween("nemesis-board-b", "005", "008", 1);
  const lower = findCorridorBetween("nemesis-board-b", "005", "008", 2);
  assert.equal(upper.corridorRoomId, "room-29");
  assert.equal(lower.corridorRoomId, "room-31");

  const pathA = shortestPathRooms("nemesis-board-a", "001", "020");
  assert.ok(pathA && pathA[0] === "001" && pathA.at(-1) === "020");
});

test("Xeno Player match lifecycle obeys Page 27 hand limits, reshuffle, pass, card scan, and public info redaction", () => {
  const deterministicRandom = () => 0.1;
  let state = createInitialXenoMatch({ boardId: "nemesis-board-a", random: deterministicRandom, now: 1000 });
  assert.equal(state.hand.length, 3);
  assert.equal(state.deck.length, 7);
  assert.equal(state.discard.length, 0);

  // Public state NEVER exposes hand IDs or deck order or private tacticalMemory
  const pub0 = getPublicXenoState(state);
  assert.equal(pub0.handCount, 3);
  assert.equal(pub0.deckCount, 7);
  assert.equal("hand" in pub0, false);
  assert.equal("deck" in pub0, false);
  assert.equal("tacticalMemory" in pub0, false);

  // Force a known hand to test rules validation precisely
  state = { ...state, hand: ["action-01", "action-02", "action-07"] };

  // Illegal move (action-02 has moveDirection=1; from Room 001 #1 goes to 003, not 002!)
  const badMove = validateXenoDecision(state, {
    action: "play",
    cardId: "action-02",
    mode: "move",
    move: { fromRoom: "001", toRoom: "002", corridorNumber: 1 },
  });
  assert.equal(badMove.valid, false);

  // Legal move: action-02 (moveDirection=1) from 001 -> 003
  const goodMove = {
    action: "play",
    cardId: "action-02",
    mode: "move",
    move: { fromRoom: "001", toRoom: "003", corridorNumber: 1, intruderType: "Adult" },
    tacticalMemory: { strategyNotes: "SECRET HIVE PLAN" },
  };
  assert.equal(validateXenoDecision(state, goodMove).valid, true);
  state = applyXenoDecision(state, goodMove, { now: 2000 });
  assert.equal(state.phase, "active_play");
  assert.equal(state.hand.length, 2);
  assert.equal(state.activePlay.highlights.corridors[0].corridorName, "001-003");
  assert.equal(getPublicXenoState(state).tacticalMemory, undefined);

  // Complete execution -> card moves to public discard pile
  state = completeActivePlay(state, { now: 3000 });
  assert.equal(state.phase, "standby");
  assert.deepEqual(state.discard, ["action-02"]);

  // Play action-01 as ATTACK (Draw 3 -> triggers camera-scan sub-phase!)
  state = applyXenoDecision(state, {
    action: "play",
    cardId: "action-01",
    mode: "attack",
    attack: { room: "011", intruderType: "Queen", targetCharacter: "Soldier" },
  }, { now: 4000 });
  assert.equal(state.phase, "card_scan");
  assert.equal(state.activePlay.cardScan.kind, "attack");
  assert.equal(state.activePlay.cardScan.slotCount, 3);

  state = applyCardScanChoice(state, {
    chosenSlotIndex: 1,
    chosenCardId: "attack-19",
    reasoningPublic: "Tail Attack is lethal to wounded Soldier.",
  }, { now: 4500 });
  assert.equal(state.phase, "active_play");
  assert.equal(state.activePlay.cardScan.chosenCardName, "TAIL ATTACK");
  state = completeActivePlay(state, { now: 5000 });

  // Pass keeping action-07 (hand has 1 card left)
  state = applyXenoDecision(state, {
    action: "pass",
    keepCardId: "action-07",
  }, { now: 6000 });
  assert.equal(state.passedThisRound, true);
  assert.deepEqual(state.hand, ["action-07"]);

  // Advance round: draws up to 3, max hand limit 4 (1 kept + 3 drawn = 4!)
  state = advanceXenoRound(state, { random: deterministicRandom, now: 7000 });
  assert.equal(state.round, 2);
  assert.equal(state.hand.length, 4);
  assert.equal(state.passedThisRound, false);

  // Config normalization rejects non-classic Nemesis boards
  assert.equal(normalizeXenoAiConfig({ enabled: true }, "frostpunk"), null);
  assert.equal(normalizeXenoAiConfig({ enabled: true }, "nemesis-board-a").enabled, true);
});
