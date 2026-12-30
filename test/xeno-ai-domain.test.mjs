import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  INTRUDER_ACTION_CARDS,
  INTRUDER_ATTACK_CARDS,
  EVENT_CARDS,
  LOCKDOWN_EVENT_CARDS,
  getEventCardsForBoard,
  getActionCard,
  getAttackCard,
  getEventCard,
} from "../builtin-addons/nemesis/page/domain/xeno-ai-cards.js";
import {
  getBoardTopology,
  getLegalMovesFromRoom,
  findCorridorBetween,
  shortestPathRooms,
  validateBoardTopology,
  isXenoAiSupportedBoard,
  isLockdownBoard,
  getVirtualSurfaceNode,
  getNeighborRooms,
  normalizeRoomNumber,
} from "../builtin-addons/nemesis/page/domain/xeno-ai-topology.js";
import { buildXenoSystemPrompt } from "../builtin-addons/nemesis/server/xeno-ai-prompts.mjs";
import {
  METAMORPHOSIS_CARD_ID,
  createInitialXenoMatch,
  advanceXenoRound,
  mergeTacticalMemory,
  syncMatchMetamorphosisRule,
  validateXenoDecision,
  applyXenoDecision,
  applyCardScanChoice,
  completeActivePlay,
  getPublicXenoState,
  normalizeXenoAiConfig,
  XENO_AI_HUD_BOUNDS,
  DEFAULT_XENO_AI_HUD_LAYOUT,
  computeDefaultXenoHudLayoutForMapping,
  computeMovedXenoHudLayout,
  applyHomography2D,
  buildLocalScanFocus,
  mergeAiScoutScanFocus,
  mergeKnownTableSpots,
  projectCameraSpotToTableSpot,
  computeProjectorBoardBounds,
  computeResizedXenoHudLayout,
  computeXenoHudBoardCorners,
  projectXenoHudCorners,
  getXenoTriggerWellSubRect,
} from "../builtin-addons/nemesis/page/domain/xeno-ai.js";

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

test("All 4 Nemesis & Lockdown topologies satisfy {1,2,3,4} invariant and match board JSON roomCatalog", () => {
  const boards = [
    ["nemesis-board-a", 21, false],
    ["nemesis-board-b", 21, false],
    ["nemesis-lockdown-a", 27, true],
    ["nemesis-lockdown-b", 27, true],
  ];
  for (const [boardId, expectedRooms, expectedLockdown] of boards) {
    assert.equal(isXenoAiSupportedBoard(boardId), true);
    assert.equal(isLockdownBoard(boardId), expectedLockdown);
    assert.deepEqual(validateBoardTopology(boardId), []);

    const boardJson = JSON.parse(readFileSync(path.join(ROOT, "builtin-addons", "nemesis", "boards", `${boardId}.json`), "utf8")).board;
    const roomNames = new Set(boardJson.roomCatalog.map(r => r.name));
    const roomIds = new Set(boardJson.roomCatalog.map(r => r.id));
    const topo = getBoardTopology(boardId);
    assert.equal(topo.roomCount, expectedRooms);

    for (let i = 1; i <= expectedRooms; i++) {
      const name = String(i).padStart(3, "0");
      assert.ok(roomNames.has(name), `${boardId} missing room ${name} in board JSON`);
    }
    for (const edge of topo.edges) {
      assert.ok(roomNames.has(edge.corridorName), `${boardId} missing corridor polygon ${edge.corridorName}`);
      if (edge.corridorRoomId) {
        assert.ok(roomIds.has(edge.corridorRoomId), `${boardId} missing corridorRoomId ${edge.corridorRoomId}`);
      }
    }
    for (const tcName of topo.tcNetworks) {
      assert.ok(roomNames.has(tcName), `${boardId} missing TC polygon ${tcName}`);
    }
    // Optional by default on all supported board files, with Tactical as default playstyle
    assert.equal(boardJson.xenoAi?.supported, true);
    assert.equal(boardJson.xenoAi?.enabled, false);
    assert.equal(boardJson.xenoAi?.difficulty, "tactical");
  }
  assert.equal(normalizeXenoAiConfig({}, "nemesis-board-b").difficulty, "tactical");
  assert.equal(isXenoAiSupportedBoard("frostpunk"), false);
});

test("Nemesis & Lockdown movement rules handle numbered corridors, double corridors, Technical Corridors, and Mars Surface Areas", () => {
  // Board A: Room 001 (Cockpit) -> #3 goes to 002, #1/#2 goes to 003, #4 goes to 004
  assert.equal(getLegalMovesFromRoom("nemesis-board-a", "001", 3)[0].to, "002");
  assert.equal(getLegalMovesFromRoom("nemesis-board-a", "001", 1)[0].to, "003");
  assert.equal(getLegalMovesFromRoom("nemesis-board-a", "002", 1)[0].isTechnicalCorridor, true);
  assert.equal(getLegalMovesFromRoom("nemesis-board-a", "011", "ANY").length, 4);
  // Classic Board A still rejects Lockdown rooms 022..027
  assert.deepEqual(getLegalMovesFromRoom("nemesis-board-a", "025", "ANY"), []);

  // Board B: Double corridor 005 <-> 008 maps #1 to room-29 and #2 to room-31
  const upper = findCorridorBetween("nemesis-board-b", "005", "008", 1);
  const lower = findCorridorBetween("nemesis-board-b", "005", "008", 2);
  assert.equal(upper.corridorRoomId, "room-29");
  assert.equal(lower.corridorRoomId, "room-31");

  // Lockdown A: 27 rooms including Elevator Docks & Stairs
  assert.equal(getLegalMovesFromRoom("nemesis-lockdown-a", "001", 3)[0].to, "006");
  assert.equal(getLegalMovesFromRoom("nemesis-lockdown-a", "016", 1)[0].to, "022");
  assert.equal(getLegalMovesFromRoom("nemesis-lockdown-a", "027", 1)[0].isTechnicalCorridor, true);
  const pathLA = shortestPathRooms("nemesis-lockdown-a", "001", "027");
  assert.ok(pathLA && pathLA[0] === "001" && pathLA.at(-1) === "027");

  // Lockdown B: 27 rooms + Mars Surface Areas (#2 on 001..004, #4 on 005..008, #1 on 016..017)
  const surfExit2 = getLegalMovesFromRoom("nemesis-lockdown-b", "001", 2)[0];
  assert.equal(surfExit2.isTechnicalCorridor, true);
  assert.equal(surfExit2.tcNetwork, "surface-area-2");
  assert.equal(getLegalMovesFromRoom("nemesis-lockdown-b", "005", 4)[0].tcNetwork, "surface-area-4");
  assert.equal(getLegalMovesFromRoom("nemesis-lockdown-b", "017", 1)[0].tcNetwork, "surface-area-1");
  assert.equal(getLegalMovesFromRoom("nemesis-lockdown-b", "022", 3)[0].to, "027");

  // Lockdown B validation accepts ROOM 027 and Mars Surface Area aliases ("AREA-2" -> TC)
  let lockState = createInitialXenoMatch({ boardId: "nemesis-lockdown-b", random: () => 0.1, now: 1000 });
  lockState = { ...lockState, hand: ["action-03", "action-01"] }; // action-03 moveDirection=2
  assert.equal(validateXenoDecision(lockState, {
    action: "play",
    cardId: "action-03",
    mode: "move",
    move: { fromRoom: "001", toRoom: "AREA-2", corridorNumber: 2, intruderType: "Adult" },
  }).valid, true);
  assert.equal(validateXenoDecision(lockState, {
    action: "play",
    cardId: "action-01",
    mode: "attack",
    attack: { room: "027", intruderType: "Queen", targetCharacter: "Survivor" },
  }).valid, true);

  // Lockdown prompt includes Darkness/Power/CSS/Isolation strategy & 001..027 topology
  const lockPrompt = buildXenoSystemPrompt({ boardId: "nemesis-lockdown-b" });
  assert.ok(lockPrompt.includes("NEMESIS: LOCKDOWN"));
  assert.ok(lockPrompt.includes("Room 027"));
  assert.ok(lockPrompt.includes("[SURFACE-AREA->BAG]"));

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

  // Config normalization rejects non-Nemesis boards and accepts Nemesis & Lockdown
  assert.equal(normalizeXenoAiConfig({ enabled: true }, "frostpunk"), null);
  assert.equal(normalizeXenoAiConfig({ enabled: true }, "nemesis-board-a").enabled, true);
  assert.equal(normalizeXenoAiConfig({ enabled: true }, "nemesis-lockdown-a").enabled, true);
  assert.equal(normalizeXenoAiConfig({ enabled: false }, "nemesis-lockdown-b").enabled, false);
});

test("Lockdown Event deck includes all Core + Intruder cards with local assets and board-aware selection", () => {
  assert.equal(LOCKDOWN_EVENT_CARDS.length, 28);
  const lockdownList = getEventCardsForBoard("nemesis-lockdown-b");
  const baseList = getEventCardsForBoard("nemesis-board-a");
  assert.equal(lockdownList.length, 28);
  assert.equal(lockdownList[0].id, "lockdown-event-01");
  assert.ok(lockdownList.some(c => c.id === "lockdown-event-21" && c.name === "FIRE IN THE HOLE"));
  assert.ok(lockdownList.some(c => c.id === "lockdown-event-22" && c.name === "ELEVATOR SHUTDOWN"));
  assert.ok(lockdownList.some(c => c.id === "lockdown-event-26" && c.name === "SANITARY NETWORK FAILURE"));
  assert.equal(baseList.length, EVENT_CARDS.length);
  assert.equal(baseList[0].id, "event-01");

  for (const card of LOCKDOWN_EVENT_CARDS) {
    assert.ok(card.imageRef.startsWith("/resources/xeno-ai/cards/en/event-lockdown/"));
    const absPath = path.join(process.cwd(), "builtin-addons", "nemesis", card.imageRef.replace(/^\//, ""));
    assert.ok(existsSync(absPath), `Missing Lockdown Event card asset: ${absPath}`);
  }
});

test("Xeno HUD drag & 8-handle resize stay strictly within bounds and anchor opposite edges", () => {
  // Default HUD sits cleanly to the LEFT beside the board (matching Windows layout)
  assert.ok(DEFAULT_XENO_AI_HUD_LAYOUT.x < 0 && DEFAULT_XENO_AI_HUD_LAYOUT.x + DEFAULT_XENO_AI_HUD_LAYOUT.width < 0);
  const base = { ...DEFAULT_XENO_AI_HUD_LAYOUT, x: 0.2, y: 0.2, width: 0.3, height: 0.5, rotationDeg: 0 };
  assert.ok(XENO_AI_HUD_BOUNDS.minWidth >= 0.24);
  assert.ok(XENO_AI_HUD_BOUNDS.minHeight >= 0.42);

  // Move inside bounds
  const m1 = computeMovedXenoHudLayout(base, 0.1, 0.05);
  assert.equal(m1.clamped, false);
  assert.ok(Math.abs(m1.layout.x - 0.3) < 1e-6);
  assert.ok(Math.abs(m1.layout.y - 0.25) < 1e-6);

  // Move past right/bottom edges -> clamped cleanly
  const m2 = computeMovedXenoHudLayout(base, 0.9, 0.9);
  assert.equal(m2.clamped, true);
  assert.ok(Math.abs(m2.layout.x - (1 - base.width)) < 1e-6);
  assert.ok(Math.abs(m2.layout.y - (1 - base.height)) < 1e-6);

  // Move past left/top edges -> clamped to 0
  const m3 = computeMovedXenoHudLayout(base, -0.5, -0.5);
  assert.equal(m3.clamped, true);
  assert.equal(m3.layout.x, 0);
  assert.equal(m3.layout.y, 0);

  // Scale down SE below minWidth/minHeight -> clamped to XENO_AI_HUD_BOUNDS
  const rMin = computeResizedXenoHudLayout(base, "se", -500, -500, 1000, 1000);
  assert.equal(rMin.hitLimit, true);
  assert.equal(rMin.layout.width, XENO_AI_HUD_BOUNDS.minWidth);
  assert.equal(rMin.layout.height, XENO_AI_HUD_BOUNDS.minHeight);
  assert.ok(Math.abs(rMin.layout.x - base.x) < 1e-6);
  assert.ok(Math.abs(rMin.layout.y - base.y) < 1e-6);

  // Scale up SE past maxWidth/maxHeight -> clamped cleanly to projector edge
  const rMax = computeResizedXenoHudLayout(base, "se", 900, 900, 1000, 1000);
  assert.equal(rMax.hitLimit, true);
  assert.ok(Math.abs(rMax.layout.width - Math.min(XENO_AI_HUD_BOUNDS.maxWidth, 1 - base.x)) < 1e-6);
  assert.ok(Math.abs(rMax.layout.height - Math.min(XENO_AI_HUD_BOUNDS.maxHeight, 1 - base.y)) < 1e-6);

  // Drag NW corner past left/top screen border -> right/bottom edge stays anchored at (0.5, 0.6)
  const rNW = computeResizedXenoHudLayout(base, "nw", -400, -400, 1000, 1000);
  assert.equal(rNW.hitLimit, true);
  assert.equal(rNW.layout.x, 0);
  assert.equal(rNW.layout.y, 0);
  assert.ok(Math.abs((rNW.layout.x + rNW.layout.width) - (base.x + base.width)) < 1e-6);
  assert.ok(Math.abs((rNW.layout.y + rNW.layout.height) - (base.y + base.height)) < 1e-6);

  // Rotated 90 deg: dragging East handle downward grows local width cleanly
  const rot90 = { ...base, rotationDeg: 90 };
  const rRot = computeResizedXenoHudLayout(rot90, "e", 0, 100, 1000, 1000);
  assert.ok(rRot.layout.width > rot90.width);
  assert.ok(rRot.layout.width <= XENO_AI_HUD_BOUNDS.maxWidth);
});

test("Board-relative Xeno HUD maps 1:1 through projection warp into table margins outside [0..1]", () => {
  // Realistic table mapping (board occupies projector [0.20..0.72] x [0.18..0.83])
  const remap = (u, v) => ({ x: 0.20 + u * 0.52, y: 0.18 + v * 0.65 });

  const bounds = computeProjectorBoardBounds(remap);
  assert.ok(bounds.margins.left > 0.35 && bounds.margins.left < 0.42);
  assert.ok(bounds.margins.right > 0.50 && bounds.margins.right < 0.58);
  assert.ok(bounds.margins.top > 0.24 && bounds.margins.top < 0.31);
  assert.ok(bounds.margins.bottom > 0.22 && bounds.margins.bottom < 0.30);

  // Default layout for this mapping lands cleanly beside the left edge of the board!
  const resetLayout = computeDefaultXenoHudLayoutForMapping(remap, 1.5);
  assert.equal(resetLayout.space, "board");
  assert.ok(resetLayout.x < 0 && resetLayout.x + resetLayout.width <= 0.01);

  // Dragging outside the left edge of the board stays inside the projector beam [0..1]
  const base = { ...DEFAULT_XENO_AI_HUD_LAYOUT, x: 0.05, y: 0.15, width: 0.24, height: 0.60, rotationDeg: 0 };
  const leftMove = computeMovedXenoHudLayout(base, -0.35, 0, { remapPoint: remap, boardAspect: 1.5 });
  assert.equal(leftMove.clamped, false);
  assert.ok(Math.abs(leftMove.layout.x - (-0.30)) < 1e-4);

  // Dragging past the physical projector left beam (u < -0.3846) clamps right at projector x = 0!
  const tooFarLeft = computeMovedXenoHudLayout(base, -0.80, 0, { remapPoint: remap, boardAspect: 1.5 });
  assert.equal(tooFarLeft.clamped, true);
  const projCorners = projectXenoHudCorners(computeXenoHudBoardCorners(tooFarLeft.layout, 1.5), remap);
  const minProjX = Math.min(...projCorners.map(p => p[0]));
  assert.ok(minProjX >= -0.002 && minProjX <= 0.01, `expected clamped projector left near 0, got ${minProjX}`);

  // Dragging outside the right edge of the board (u = 1.05) stays inside projector [0..1]
  const rightMove = computeMovedXenoHudLayout(base, 1.0, 0, { remapPoint: remap, boardAspect: 1.5 });
  assert.equal(rightMove.clamped, false);
  assert.ok(rightMove.layout.x > 1.0);
});

test("Lockdown Side B Mars Surface Crossroads allow moving out of Exit Rooms & Trigger Well sub-rect excludes labels", () => {
  assert.equal(normalizeRoomNumber("Crossroads 2"), "CR-2");
  assert.equal(normalizeRoomNumber("Kreuzung 1"), "CR-1");
  assert.equal(normalizeRoomNumber("Mars Bunker"), "BUNKER");

  const cr2 = getVirtualSurfaceNode("nemesis-lockdown-b", "CR-2");
  assert.ok(cr2 && cr2.center.length === 2);

  // Room 016 -> CR-2 is a legal Move=ANY exterior surface path exit, and CR-2 connects to CR-1, CR-3, BUNKER, 016
  const moves016 = getLegalMovesFromRoom("nemesis-lockdown-b", "016", "ANY");
  assert.ok(moves016.some(m => m.to === "CR-2"), "Room 016 should reach Central Crossroads CR-2 via Mars Path");
  const cr2Neighbors = getNeighborRooms("nemesis-lockdown-b", "CR-2");
  assert.deepEqual(cr2Neighbors, ["016", "BUNKER", "CR-1", "CR-3"]);

  // Decision moving an Adult from Exit Room 016 OUT onto CR-2 validates & generates Mars Surface highlights!
  let state = createInitialXenoMatch({ boardId: "nemesis-lockdown-b", random: () => 0.0 });
  state = { ...state, hand: ["action-01", "action-02", "action-03"] };
  const decision = {
    action: "play",
    cardId: "action-01",
    mode: "move",
    move: { intruderType: "Adult", fromRoom: "016", toRoom: "CR-2", breakDoor: false },
    publicDirective: "Adult exits Room 016 onto Central Crossroads (CR-2).",
  };
  const v = validateXenoDecision(state, decision);
  assert.equal(v.valid, true, `Expected valid Crossroads move, got: ${v.errors.join("; ")}`);
  const next = applyXenoDecision(state, decision);
  assert.ok(next.activePlay.highlights.rooms.some(r => r.room === "CR-2" && r.role === "destination"));
  assert.ok(next.activePlay.highlights.corridors.some(c => c.from === "016" && c.to === "CR-2" && c.isSurfacePath));

  // Trigger well sub-rect strictly stays inside the unlit #000000 drop interior (y in 23%..82% of pad height)
  const tp = DEFAULT_XENO_AI_HUD_LAYOUT.triggerPad;
  const well = getXenoTriggerWellSubRect(DEFAULT_XENO_AI_HUD_LAYOUT);
  assert.ok(well.y >= tp.y + tp.height * 0.22);
  assert.ok(well.y + well.height <= tp.y + tp.height * 0.83);
  assert.ok(well.x > tp.x && well.x + well.width < tp.x + tp.width);
});

test("Dynamic full-table scan focus projects off-board player boards, rejects board/HUD overlaps, and exposes zero reasons publicly", () => {
  const defCfg = normalizeXenoAiConfig({}, "nemesis-lockdown-b");
  assert.equal(defCfg.boardHighlights.liveScoutHighlights, false, "Option B Live AI Scout must default to OFF");
  const scoutCfg = normalizeXenoAiConfig({ boardHighlights: { liveScoutHighlights: true } }, "nemesis-lockdown-b");
  assert.equal(scoutCfg.boardHighlights.liveScoutHighlights, true);

  // Linear homographies:
  // Camera [0..1]x[0..1] -> Projector px = cx, py = cy (identity)
  // Camera [0.25..0.75]x[0.15..0.85] -> Board [0..1]x[0..1]
  //   bx = (cx - 0.25) / 0.5 = 2*cx - 0.5
  //   by = (cy - 0.15) / 0.7 = (1/0.7)*cy - (0.15/0.7)
  const camToProjH = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const camToBoardH = [2, 0, -0.5, 0, 1 / 0.7, -0.15 / 0.7, 0, 0, 1];
  const hudLayout = { ...DEFAULT_XENO_AI_HUD_LAYOUT, x: -0.35, y: 0.1, width: 0.30, height: 0.75 };

  // Identity homography sanity
  assert.deepEqual(applyHomography2D(camToProjH, 0.86, 0.45), [0.86, 0.45]);

  // 1. Off-board player board on the right (cx=0.88, cy=0.50 -> bx=1.26, by=0.50) projects cleanly!
  const rightBoard = projectCameraSpotToTableSpot(
    { cx: 0.88, cy: 0.50, cw: 0.14, ch: 0.20, weight: 0.9 },
    { camToProjH, camToBoardH, hudLayout },
  );
  assert.ok(rightBoard);
  assert.ok(Math.abs(rightBoard.px - 0.88) < 1e-3);
  assert.ok(rightBoard.bx > 1.0);
  assert.equal(rightBoard.offProjector, false);

  // 2. Spot inside the game board (cx=0.50, cy=0.50 -> bx=0.50, by=0.50) is rejected as off-board tableSpot
  assert.equal(
    projectCameraSpotToTableSpot({ cx: 0.50, cy: 0.50, cw: 0.12, ch: 0.12 }, { camToProjH, camToBoardH, hudLayout }),
    null,
  );

  // 3. Spot overlapping the Xeno Hive HUD on the left (bx=-0.20 -> cx=0.15, by=0.45 -> cy=0.465) is strictly rejected!
  assert.equal(
    projectCameraSpotToTableSpot({ cx: 0.15, cy: 0.465, cw: 0.12, ch: 0.16 }, { camToProjH, camToBoardH, hudLayout }),
    null,
  );

  // 4. Spot outside projector throw (camToProj shifted so px > 1.0) sets offProjector: true
  const tightProjH = [1.4, 0, -0.2, 0, 1.4, -0.2, 0, 0, 1];
  const farPlayer = projectCameraSpotToTableSpot(
    { cx: 0.92, cy: 0.50, cw: 0.12, ch: 0.16 },
    { camToProjH: tightProjH, camToBoardH, hudLayout },
  );
  assert.ok(farPlayer);
  assert.equal(farPlayer.offProjector, true);

  // 5. buildLocalScanFocus prioritizes contested + changed rooms & combines AI-learned knownTableSpots with local spots
  const localFocus = buildLocalScanFocus({
    boardId: "nemesis-lockdown-b",
    boardObservation: {
      byRoom: {
        "016": { character: 1, alien: 1 },
        "024": { character: 1, fire: 1 },
        "004": { noise: 1 },
      },
    },
    previousObservation: {
      byRoom: {
        "016": { character: 1 },
      },
    },
    knownTableSpots: [{ cx: 0.88, cy: 0.50, cw: 0.14, ch: 0.20, weight: 0.8 }],
    localTableSpots: [{ cx: 0.87, cy: 0.51, cw: 0.15, ch: 0.18, changed: true, weight: 0.95 }],
    cameraProjection: { camToProjH, camToBoardH, boardAspect: 1.5 },
    hudLayout,
  });
  assert.equal(localFocus.source, "hybrid_memory");
  assert.equal(localFocus.rooms[0].room, "016", "Contested changed room 016 must rank #1");
  assert.equal(localFocus.tableSpots.length, 1, "Overlapping memory + local spot should deduplicate cleanly");
  assert.equal(localFocus.tableSpots[0].weight, 1, "Changed overlap should boost spot weight to 1.0");

  // 6. mergeAiScoutScanFocus upgrades to source='ai_scout' and strips invalid room IDs
  const scoutFocus = mergeAiScoutScanFocus(localFocus, {
    rooms: ["024", "999", "CR-2"],
    tableSpots: [{ cx: 0.90, cy: 0.25, cw: 0.12, ch: 0.16 }],
  }, {
    boardId: "nemesis-lockdown-b",
    cameraProjection: { camToProjH, camToBoardH, boardAspect: 1.5 },
    hudLayout,
  });
  assert.equal(scoutFocus.source, "ai_scout");
  assert.deepEqual(scoutFocus.rooms.map(r => r.room), ["024", "CR-2"]);
  assert.equal(scoutFocus.tableSpots.length, 1);

  // 7. Public snapshot exposes scanFocus ONLY during scanning/thinking, never leaks knownTableSpots or reasons
  let match = createInitialXenoMatch({ boardId: "nemesis-lockdown-b", random: () => 0.1 });
  match = { ...match, phase: "thinking", scanFocus: scoutFocus, knownTableSpots: [{ cx: 0.88, cy: 0.5, cw: 0.14, ch: 0.2 }] };
  const pubThinking = getPublicXenoState(match);
  assert.ok(pubThinking.scanFocus);
  assert.equal(pubThinking.scanFocus.source, "ai_scout");
  assert.equal("knownTableSpots" in pubThinking, false);
  assert.equal("reason" in pubThinking.scanFocus.tableSpots[0], false);

  const pubStandby = getPublicXenoState({ ...match, phase: "standby" });
  assert.equal(pubStandby.scanFocus, null);
});

test("Larva attacks skip Intruder Attack card scanning (direct infestation) and completing the last card in hand auto-passes immediately", () => {
  // Find an action card with attackDrawCount >= 2 (e.g. action-01 has Attack 2 or 3)
  const highAtkCard = INTRUDER_ACTION_CARDS.find(c => c.attackDrawCount >= 2);
  assert.ok(highAtkCard);

  let state = createInitialXenoMatch({ boardId: "nemesis-board-b", random: () => 0.2 });
  // Only 1 card left in hand!
  state = { ...state, hand: [highAtkCard.id] };

  // 1. Larva attack on a Draw-2/3 card MUST NOT enter card_scan!
  const afterLarvaAtk = applyXenoDecision(state, {
    action: "play",
    cardId: highAtkCard.id,
    mode: "attack",
    attack: { room: "012", intruderType: "Larva", targetCharacter: "Scout" },
    publicDirective: "",
  });
  assert.equal(afterLarvaAtk.phase, "active_play", "Larva attack must go straight to active_play (never card_scan)");
  assert.equal(afterLarvaAtk.activePlay.cardScan, null);
  assert.match(afterLarvaAtk.activePlay.publicDirective, /INFESTATION/i);
  assert.match(afterLarvaAtk.activePlay.publicDirective, /no Attack cards/i);
  assert.equal(afterLarvaAtk.hand.length, 0);

  const pubDuringPlay = getPublicXenoState(afterLarvaAtk);
  assert.equal(pubDuringPlay.activePlay.isLarvaAttack, true);

  // 2. Completing that last card when 0 cards remain in hand MUST immediately auto-pass!
  const afterExec = completeActivePlay(afterLarvaAtk, { now: 99999 });
  assert.equal(afterExec.phase, "passed", "Executing the final card with 0 cards remaining must auto-pass immediately");
  assert.equal(afterExec.passedThisRound, true);
  assert.equal(afterExec.activePlay, null);
  assert.equal(afterExec.lastPassSummary.keptCount, 0);
  assert.equal(afterExec.lastPassSummary.autoPassedEmptyHand, true);

  const pubPassed = getPublicXenoState(afterExec);
  assert.equal(pubPassed.phase, "passed");
  assert.equal(pubPassed.lastPassSummary.autoPassedEmptyHand, true);

  // 3. Contrast: Adult attack on the SAME Draw-2/3 card STILL triggers card_scan!
  const adultState = { ...createInitialXenoMatch({ boardId: "nemesis-board-b", random: () => 0.2 }), hand: [highAtkCard.id, "action-02"] };
  const afterAdultAtk = applyXenoDecision(adultState, {
    action: "play",
    cardId: highAtkCard.id,
    mode: "attack",
    attack: { room: "012", intruderType: "Adult", targetCharacter: "Scout" },
    publicDirective: "Adult attacks Scout in Room 012.",
  });
  assert.equal(afterAdultAtk.phase, "card_scan");
  assert.equal(afterAdultAtk.activePlay.cardScan.kind, "attack");
  assert.equal(afterAdultAtk.activePlay.cardScan.slotCount, highAtkCard.attackDrawCount);
});

test("validateXenoDecision rejects vague singular targets when 2+ living Characters occupy the target room", () => {
  const baseState = {
    ...createInitialXenoMatch({ boardId: "nemesis-board-a", random: () => 0.2 }),
    hand: ["action-01", "action-02"],
  };
  const twoPlayersObs = { byRoom: { "018": { alien: 1, character: 2 } } };
  const onePlayerObs = { byRoom: { "018": { alien: 1, character: 1 } } };

  // 1. Generic targetCharacter in a 2-player room -> rejected!
  const vagueTarget = validateXenoDecision(baseState, {
    action: "play",
    cardId: "action-01",
    mode: "attack",
    attack: { room: "018", intruderType: "Adult", targetCharacter: "Character in Room 018" },
    publicDirective: "Adult in Room 018 attacks the Character in Room 018: draw 2 Attack cards.",
  }, { boardObservation: twoPlayersObs });
  assert.equal(vagueTarget.valid, false);
  assert.match(vagueTarget.errors[0], /2 living Characters/i);

  // 2. Specific targetCharacter but vague publicDirective in a 2-player room -> rejected!
  const vagueDirective = validateXenoDecision(baseState, {
    action: "play",
    cardId: "action-01",
    mode: "attack",
    attack: { room: "018", intruderType: "Adult", targetCharacter: "Pink-ring Character" },
    publicDirective: "Adult in Room 018 attacks the Character in Room 018.",
  }, { boardObservation: twoPlayersObs });
  assert.equal(vagueDirective.valid, false);
  assert.match(vagueDirective.errors[0], /publicDirective/i);

  // 3. Specific targetCharacter AND disambiguated publicDirective -> accepted!
  const specificAttack = validateXenoDecision(baseState, {
    action: "play",
    cardId: "action-01",
    mode: "attack",
    attack: { room: "018", intruderType: "Adult", targetCharacter: "Character with pink base ring" },
    publicDirective: "Adult in Room 018 attacks the pink-ring Character: draw 2 Attack cards.",
  }, { boardObservation: twoPlayersObs });
  assert.equal(specificAttack.valid, true);

  // 4. Generic targetCharacter EVEN in a detector-reported 1-player room -> STILL rejected!
  //    (EdgeCrafter often misses a second mini standing beside the first, so vague "the Character" is never allowed.)
  const soloRoom = validateXenoDecision(baseState, {
    action: "play",
    cardId: "action-01",
    mode: "attack",
    attack: { room: "018", intruderType: "Adult", targetCharacter: "Character in Room 018" },
    publicDirective: "Adult in Room 018 attacks the Character in Room 018.",
  }, { boardObservation: onePlayerObs });
  assert.equal(soloRoom.valid, false);

  // 5. German Aftermath character names & ring colors pass validation AND expose targetCharacter publicly!
  const germanTarget = validateXenoDecision(baseState, {
    action: "play",
    cardId: "action-01",
    mode: "attack",
    attack: { room: "018", intruderType: "Adult", targetCharacter: "Red ring — Sträfling" },
    publicDirective: "Adult in Raum 018 greift Sträfling (roter Ring) an!",
  }, { boardObservation: onePlayerObs });
  assert.equal(germanTarget.valid, true);

  // 6. PURSUIT rejects generic "der Charakter" and accepts explicit named target
  const pursuitState = { ...baseState, hand: ["action-02"] }; // action-02 = PURSUIT
  assert.equal(validateXenoDecision(pursuitState, {
    action: "play",
    cardId: "action-02",
    mode: "effect",
    effect: { targetRoom: "016", targetCharacter: "der Charakter", intruderType: null, coordinatedMoves: [], affectedRooms: [] },
    publicDirective: "Der Charakter in Raum 016 muss einen Geräuschwurf machen.",
  }, { boardObservation: onePlayerObs }).valid, false);
  assert.equal(validateXenoDecision(pursuitState, {
    action: "play",
    cardId: "action-02",
    mode: "effect",
    effect: { targetRoom: "016", targetCharacter: "Blue ring — CEO", intruderType: null, coordinatedMoves: [], affectedRooms: [] },
    publicDirective: "CEO (blauer Ring) in Raum 016 muss einen Geräuschwurf durchführen.",
  }, { boardObservation: onePlayerObs }).valid, true);

  // 7. Public activePlay exposes targetCharacter so HUD never falls back to generic "the Character"
  const applied = applyXenoDecision(baseState, {
    action: "play",
    cardId: "action-01",
    mode: "attack",
    attack: { room: "018", intruderType: "Adult", targetCharacter: "Blue ring — CEO" },
    publicDirective: "Adult greift CEO (blauer Ring) in Raum 018 an.",
    tacticalMemory: { corpseRooms: ["014", "11"] },
  });
  const pub = getPublicXenoState(applied);
  assert.equal(pub.activePlay.targetCharacter, "Blue ring — CEO");
  assert.deepEqual(applied.tacticalMemory.corpseRooms, ["011", "014"]);

  // 8. Corpses are movable Heavy Objects: carrying a corpse from 011 to 006 updates corpseRooms cleanly,
  //    while omitting corpseRooms preserves the last-seen snapshot.
  const kept = mergeTacticalMemory(applied.tacticalMemory, { strategyNotes: "Tracking crew." });
  assert.deepEqual(kept.corpseRooms, ["011", "014"]);
  const moved = mergeTacticalMemory(kept, { corpseRooms: ["6", "014"] });
  assert.deepEqual(moved.corpseRooms, ["006", "014"]);
  const allCarried = mergeTacticalMemory(moved, { corpseRooms: [] });
  assert.deepEqual(allCarried.corpseRooms, []);
});

test("mergeKnownTableSpots expires stale spots and buildLocalScanFocus ignores unchanged static clutter when tactical or changed spots exist", () => {
  const camToProjH = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const camToBoardH = [2, 0, -0.5, 0, 1 / 0.7, -0.15 / 0.7, 0, 0, 1];
  const hudLayout = { ...DEFAULT_XENO_AI_HUD_LAYOUT, x: -0.35, y: 0.1, width: 0.30, height: 0.75 };

  // Old spot from Turn 1 expires once Turn 5 flags a new tactical spot (e.g. player board with Larva)
  const existing = [{ cx: 0.88, cy: 0.20, cw: 0.14, ch: 0.16, weight: 0.85, updatedTurn: 1 }];
  const merged = mergeKnownTableSpots(existing, [{ cx: 0.88, cy: 0.80, cw: 0.14, ch: 0.16 }], { turn: 5 });
  assert.equal(merged.length, 1);
  assert.ok(Math.abs(merged[0].cy - 0.80) < 1e-4, "Stale Turn-1 spot must expire once Turn 5 replaces focus");

  // Unchanged static local spots (changed: false) must NOT be appended alongside fresh AI tactical / changed spots
  const focus = buildLocalScanFocus({
    boardId: "nemesis-lockdown-b",
    boardObservation: { byRoom: { "016": { character: 1, alien: 1 } } },
    knownTableSpots: merged,
    localTableSpots: [
      { cx: 0.88, cy: 0.50, cw: 0.14, ch: 0.16, changed: true, weight: 0.85 },  // fresh wound/card change -> INCLUDED (#1)
      { cx: 0.10, cy: 0.85, cw: 0.14, ch: 0.16, changed: false, weight: 0.90 }, // static unchanged clutter -> EXCLUDED
    ],
    cameraProjection: { camToProjH, camToBoardH, boardAspect: 1.5 },
    hudLayout,
    turn: 6,
  });
  assert.equal(focus.tableSpots.length, 2, "Only the fresh changed spot + active AI tactical spot should highlight");
  assert.ok(Math.abs(focus.tableSpots[0].py - 0.50) < 1e-3, "Fresh changed player board must rank #1");
  assert.ok(Math.abs(focus.tableSpots[1].py - 0.80) < 1e-3, "Active AI-flagged tactical board must rank #2");
});

test("Optional excludeMetamorphosis house rule defaults to false, removes action-09 cleanly on new & live matches, and updates system prompt", () => {
  // 1. Default config keeps Metamorphosis enabled (10-card deck)
  const defaultCfg = normalizeXenoAiConfig({}, "nemesis-board-a");
  assert.equal(defaultCfg.excludeMetamorphosis, false);
  const defaultMatch = createInitialXenoMatch({ boardId: "nemesis-board-a", config: defaultCfg, random: () => 0.25, now: 1000 });
  assert.equal(defaultMatch.hand.length + defaultMatch.deck.length + defaultMatch.discard.length, 10);
  assert.ok([...defaultMatch.hand, ...defaultMatch.deck].includes(METAMORPHOSIS_CARD_ID));
  assert.equal(getPublicXenoState(defaultMatch).deckTotalCount, 10);

  // 2. Enabling excludeMetamorphosis builds a 9-card deck with ZERO Metamorphosis (action-09)
  const noMetaCfg = normalizeXenoAiConfig({ excludeMetamorphosis: true }, "nemesis-board-a");
  assert.equal(noMetaCfg.excludeMetamorphosis, true);
  const noMetaMatch = createInitialXenoMatch({ boardId: "nemesis-board-a", config: noMetaCfg, random: () => 0.25, now: 1000 });
  assert.equal(noMetaMatch.rules.excludeMetamorphosis, true);
  assert.equal(noMetaMatch.hand.length, 3);
  assert.equal(noMetaMatch.deck.length, 6);
  assert.equal(noMetaMatch.hand.length + noMetaMatch.deck.length + noMetaMatch.discard.length, 9);
  assert.ok(![...noMetaMatch.hand, ...noMetaMatch.deck, ...noMetaMatch.discard].includes(METAMORPHOSIS_CARD_ID));
  assert.equal(getPublicXenoState(noMetaMatch).deckTotalCount, 9);

  // 3. Mid-match sync when Metamorphosis is currently in hand replaces it with 1 drawn card (not passed)
  const midMatchWithMetaInHand = {
    ...defaultMatch,
    hand: ["action-01", METAMORPHOSIS_CARD_ID, "action-03"],
    deck: ["action-04", "action-05", "action-06", "action-07", "action-08", "action-10"],
    discard: ["action-02"],
    passedThisRound: false,
  };
  const stripped = syncMatchMetamorphosisRule(midMatchWithMetaInHand, true, { random: () => 0.1 });
  assert.equal(stripped.rules.excludeMetamorphosis, true);
  assert.equal(stripped.hand.length, 3, "Replacement card must be drawn when stripping Metamorphosis from active hand");
  assert.ok(!stripped.hand.includes(METAMORPHOSIS_CARD_ID));
  assert.ok(!stripped.deck.includes(METAMORPHOSIS_CARD_ID));
  assert.ok(!stripped.discard.includes(METAMORPHOSIS_CARD_ID));
  assert.equal(stripped.hand.length + stripped.deck.length + stripped.discard.length, 9);

  // 4. Mid-match sync while passed does NOT draw an extra replacement card
  const passedWithMeta = {
    ...midMatchWithMetaInHand,
    hand: [METAMORPHOSIS_CARD_ID],
    passedThisRound: true,
    phase: "passed",
  };
  const strippedPassed = syncMatchMetamorphosisRule(passedWithMeta, true, { random: () => 0.1 });
  assert.equal(strippedPassed.hand.length, 0);
  assert.ok(!strippedPassed.deck.includes(METAMORPHOSIS_CARD_ID));

  // 5. Completing an activePlay of Metamorphosis after house rule was turned on must NOT re-add action-09 to discard
  const activeMeta = {
    ...noMetaMatch,
    activePlay: { action: "play", cardId: METAMORPHOSIS_CARD_ID, mode: "effect", playedAt: 2000 },
  };
  const completedMeta = completeActivePlay(activeMeta, { now: 3000 });
  assert.ok(!completedMeta.discard.includes(METAMORPHOSIS_CARD_ID));

  // 6. Toggling excludeMetamorphosis back off restores action-09 to deck once (no duplicates!)
  const restored = syncMatchMetamorphosisRule(stripped, false, { random: () => 0.5 });
  assert.equal(restored.rules.excludeMetamorphosis, false);
  assert.ok(restored.deck.includes(METAMORPHOSIS_CARD_ID));
  assert.equal(restored.hand.length + restored.deck.length + restored.discard.length, 10);
  const restoredAgain = syncMatchMetamorphosisRule(restored, false, { random: () => 0.5 });
  assert.equal(
    [...restoredAgain.hand, ...restoredAgain.deck, ...restoredAgain.discard].filter(id => id === METAMORPHOSIS_CARD_ID).length,
    1,
  );

  // 7. System prompt clearly communicates 9-card deck & Metamorphosis disabled vs default 10-card deck
  const promptDefault = buildXenoSystemPrompt({ boardId: "nemesis-board-a", excludeMetamorphosis: false });
  const promptNoMeta = buildXenoSystemPrompt({ boardId: "nemesis-board-a", excludeMetamorphosis: true });
  assert.match(promptDefault, /10 Intruder Player Action cards/);
  assert.match(promptNoMeta, /9 Intruder Player Action cards/);
  assert.match(promptNoMeta, /METAMORPHOSIS.*DISABLED|removed from the Intruder Action deck/i);
  assert.doesNotMatch(promptNoMeta, /setting up a lethal METAMORPHOSIS kill/);
});
