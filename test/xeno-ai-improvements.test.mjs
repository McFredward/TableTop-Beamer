import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  BOARD_SCAN_CHOREOGRAPHIES,
  buildLocalScanFocus,
  CARD_SCAN_STAGE_TIMING,
  computeBoardScanSweepState,
  computeCardScanStageState,
  computeOffBoardBadgeOrientation,
  computeOffBoardScanTimeline,
  createInitialXenoMatch,
  getFindingSubCaption,
  getXenoTriggerWellSubRect,
  mergeKnownTableSpots,
  normalizeCameraSpot,
  normalizeXenoAiHudLayout,
  OFF_BOARD_SCAN_TIMING,
  sanitizePublicScanFocus,
} from "../builtin-addons/nemesis/page/domain/xeno-ai.js";
import { createOutputXenoAudio } from "../builtin-addons/nemesis/page/output-xeno-audio.js";
import {
  detectCyanCalibrationQuad,
  expandOrientedQuad,
  hudRenderedSubRectCorners,
  isCameraSpotPopulated,
  selectCloseUpRoomIds,
  summarizeBoardDetections,
} from "../builtin-addons/nemesis/page/xeno-trigger-observer.js";
import {
  buildBoardObservationSummary,
  buildFastScoutPrompt,
  buildFastScoutSystemPrompt,
  buildXenoSystemPrompt,
  buildXenoTurnPrompt,
} from "../builtin-addons/nemesis/server/xeno-ai-prompts.mjs";
import { createXenoAiEngine } from "../builtin-addons/nemesis/server/xeno-ai-engine.mjs";

test("Point 1: hudRenderedSubRectCorners matches /ssr affine parallelogram & detectCyanCalibrationQuad locks pixel-exact offset", () => {
  const layout = normalizeXenoAiHudLayout({ x: 1.04, y: 0.07, width: 0.318, height: 0.79, rotationDeg: 0 });
  const well = getXenoTriggerWellSubRect(layout);
  // Perspective-like remap where x>1 bends slightly
  const remap = (u, v) => ({ x: 0.24 + u * 0.51 + v * 0.01 * u, y: 0.16 + v * 0.61 });
  const rendered = hudRenderedSubRectCorners(layout, well, 16 / 9, remap);
  assert.equal(rendered.length, 4);
  assert.ok(rendered.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y)));

  // Simulate a 96x96 search window where the true projected cyan well sits shifted left by -0.025 (barrel distortion!)
  const geo = [[0.92, 0.57], [0.96, 0.57], [0.96, 0.63], [0.92, 0.63]];
  const search = expandOrientedQuad(geo, 1.05);
  const W = 96;
  const H = 96;
  const dark = new Uint8Array(W * H * 3);
  const lit = new Uint8Array(W * H * 3);
  dark.fill(195); // bright white IKEA table
  lit.fill(195);
  // Paint pure cyan boost shifted left inside the search window (x in [20..44], y in [34..62])
  for (let y = 34; y < 62; y++) {
    for (let x = 20; x < 44; x++) {
      const p = (y * W + x) * 3;
      lit[p] = 198;     // slight R crosstalk
      lit[p + 1] = 250; // strong G jump (+55)
      lit[p + 2] = 255; // strong B jump (+60)
    }
  }
  const lock = detectCyanCalibrationQuad(lit, dark, W, H, search, geo);
  assert.ok(lock, "Cyan beacon lock must succeed on white table");
  assert.ok(lock.offset[0] < -0.01, `Expected negative leftward offset correcting barrel drift, got ${lock.offset[0]}`);
  assert.ok(Math.abs(lock.offset[1]) < 0.008, `Expected near-zero vertical offset, got ${lock.offset[1]}`);

  // Blank unchanged frames must return null (safe fallback to geometric ROI)
  const noLock = detectCyanCalibrationQuad(dark, dark, W, H, search, geo);
  assert.equal(noLock, null);

  // Real-world bright white table under ceiling light ([206, 223, 232]) + -8 auto-exposure dip
  // + 20% right-edge out-of-frame black strip + #ffffff pure white beacon shifted -110px left!
  const searchWide = expandOrientedQuad(geo, 1.35);
  const darkBright = new Uint8Array(W * H * 3);
  const litBright = new Uint8Array(W * H * 3);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const p = (y * W + x) * 3;
      if (x >= 78) continue; // out-of-frame right edge stays [0,0,0] in both frames
      darkBright[p] = 206;
      darkBright[p + 1] = 223;
      darkBright[p + 2] = 232;
      // Camera AE dips surrounding table by -8 when bright white beacon flashes
      litBright[p] = 198;
      litBright[p + 1] = 215;
      litBright[p + 2] = 224;
    }
  }
  // White beacon clipped at camera 255 inside shifted well [14..40] x [34..60]
  for (let y = 34; y < 60; y++) {
    for (let x = 14; x < 40; x++) {
      const p = (y * W + x) * 3;
      litBright[p] = 250;
      litBright[p + 1] = 255;
      litBright[p + 2] = 255;
    }
  }
  const whiteLock = detectCyanCalibrationQuad(litBright, darkBright, W, H, searchWide, geo);
  assert.ok(whiteLock, "Pure white beacon must lock cleanly on saturated bright white table even with AE dip & edge clipping");
  assert.ok(whiteLock.offset[0] < -0.02, `Expected strong leftward barrel-distortion correction, got ${whiteLock.offset[0]}`);

  // Sheared geoCamCorners (+50px top-to-bottom shear) with an upright real rectangular beacon:
  // fitted quad must match the true upright rectangle WITHOUT inheriting geoCamCorners' wrong shear!
  const shearedGeo = [[0.935, 0.56], [0.970, 0.56], [0.985, 0.625], [0.950, 0.625]];
  const shearedSearch = expandOrientedQuad(shearedGeo, 1.35);
  const [sTL, sTR, sBR, sBL] = shearedSearch;
  const sVx = ((sTR[0] - sTL[0]) + (sBR[0] - sBL[0])) / 2;
  const sVy = ((sTR[1] - sTL[1]) + (sBR[1] - sBL[1])) / 2;
  const sUx = ((sBL[0] - sTL[0]) + (sBR[0] - sTR[0])) / 2;
  const sUy = ((sBL[1] - sTL[1]) + (sBR[1] - sTR[1])) / 2;
  const sOx = (sTL[0] + sTR[0] + sBR[0] + sBL[0]) / 4 - (sVx + sUx) / 2;
  const sOy = (sTL[1] + sTR[1] + sBR[1] + sBL[1]) / 4 - (sVy + sUy) / 2;
  const darkS = new Uint8Array(W * H * 3);
  const litS = new Uint8Array(W * H * 3);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const p = (y * W + x) * 3;
      const cx = sOx + sVx * ((x + 0.5) / W) + sUx * ((y + 0.5) / H);
      const cy = sOy + sVy * ((x + 0.5) / W) + sUy * ((y + 0.5) / H);
      darkS[p] = 206; darkS[p + 1] = 223; darkS[p + 2] = 232;
      litS[p] = 206; litS[p + 1] = 223; litS[p + 2] = 232;
      // Paint true UPRIGHT rectangle in real camera space: x in [0.920..0.950], y in [0.575..0.635]
      if (cx >= 0.920 && cx <= 0.950 && cy >= 0.575 && cy <= 0.635) {
        litS[p] = 254; litS[p + 1] = 255; litS[p + 2] = 255;
      }
    }
  }
  const uprightLock = detectCyanCalibrationQuad(litS, darkS, W, H, shearedSearch, shearedGeo, { camAspect: 16 / 9 });
  assert.ok(uprightLock, "Must lock upright beacon inside sheared search quad");
  const [uTL, uTR, uBR, uBL] = uprightLock.camCorners;
  // Top-left and bottom-left must share x ≈ 0.920 (ZERO inherited +0.015 shear from shearedGeo!)
  assert.ok(Math.abs(uBL[0] - uTL[0]) < 0.004, `Left edge must stay upright (|BL.x-TL.x|=${Math.abs(uBL[0] - uTL[0]).toFixed(4)})`);
  assert.ok(Math.abs(uBR[0] - uTR[0]) < 0.004, `Right edge must stay upright (|BR.x-TR.x|=${Math.abs(uBR[0] - uTR[0]).toFixed(4)})`);
  assert.ok(Math.abs(uTL[0] - 0.920) < 0.004 && Math.abs(uTR[0] - 0.950) < 0.004);
  assert.ok(Math.abs(uTL[1] - 0.575) < 0.005 && Math.abs(uBL[1] - 0.635) < 0.005);
});

test("Points 4a & 6: Corpse guard warns against dead-corpse rooms & Larva detections at 0.38 confidence are preserved", () => {
  const sys = buildXenoSystemPrompt({ boardId: "nemesis-board-b", difficulty: "tactical" });
  assert.match(sys, /DEAD CORPSE/i);
  assert.match(sys, /TINY LARVA VISIBILITY WARNING/i);

  const summary = buildBoardObservationSummary({
    byRoom: {
      "011": { corpse: 1, "xeno-corpse": 1, fire: 1 },
      "004": { character: 1, larva: 1 },
      "014": { character: 1 },
    },
    byCorridor: {},
  }, null, "nemesis-board-b", { corpseRooms: ["014"] });
  assert.match(summary, /Room 011:.*DEAD CORPSE LIKELY/i);
  assert.match(summary, /Room 004:.*coiled Larva mini/i);
  assert.match(summary, /Room 004:.*NO colored base ring/i);
  assert.match(summary, /Room 014:.*LAST-SEEN CORPSE ROOM/i);

  // 4K Close-Up room selection prioritizes rooms with characters, aliens, larvae, and corpses
  const picked = selectCloseUpRoomIds({
    byRoom: {
      "002": { fire: 1 },
      "014": { corpse: 1 },
      "016": { character: 2, alien: 1 },
      "021": { character: 1, larva: 1 },
    },
  }, { maxRooms: 4 });
  assert.deepEqual(picked, ["016", "021", "014"]);

  const fakeBoard = {
    boardId: "nemesis-board-b",
    roomCatalog: [
      { id: "r004", name: "004", polygon: [[0.2, 0.2], [0.4, 0.2], [0.4, 0.4], [0.2, 0.4]] },
    ],
  };
  const reg = { at: ({ x, y }) => ({ x: x * 1000, y: y * 1000 }) };
  const det = summarizeBoardDetections(
    fakeBoard,
    { objects: [{ kind: "larva", confidence: 0.38, anchor: [0.3, 0.3] }] },
    reg,
    1000,
    1000,
  );
  assert.equal(det.byRoom["004"]?.larva, 1, "Larva at 0.38 confidence must not be dropped");
});

test("Point 5: Non-empty off-board filter rejects blank tabletop, preserves dramatic labels & rotates stale repeats", () => {
  const W = 96;
  const H = 54;
  const rgb = new Uint8Array(W * H * 3);
  rgb.fill(235); // blank white table
  // Paint a richly printed player board at top-right (cx=0.85, cy=0.15)
  for (let y = 2; y < 14; y++) {
    for (let x = 74; x < 90; x++) {
      const p = (y * W + x) * 3;
      const dark = ((x + y) % 2 === 0);
      rgb[p] = dark ? 25 : 210;
      rgb[p + 1] = dark ? 190 : 40;
      rgb[p + 2] = dark ? 40 : 60;
    }
  }
  assert.equal(isCameraSpotPopulated(rgb, W, H, { cx: 0.12, cy: 0.15, cw: 0.12, ch: 0.12 }), false, "Blank table patch must be rejected");
  assert.equal(isCameraSpotPopulated(rgb, W, H, { cx: 0.85, cy: 0.15, cw: 0.14, ch: 0.16 }), true, "Printed player board must be accepted");

  const spot1 = normalizeCameraSpot({ cx: 0.85, cy: 0.13, cw: 0.13, ch: 0.12, category: "slime", label: "Slime Detected" });
  assert.equal(spot1.category, "slime");
  assert.equal(spot1.label, "SLIME DETECTED");

  // Generic filler labels ("TABLETOP ACTIVITY", "CREW BOARD") must normalize to no label so no generic text badge is shown
  const genericActivity = normalizeCameraSpot({ cx: 0.85, cy: 0.13, cw: 0.13, ch: 0.12, category: "player", label: "TABLETOP ACTIVITY" });
  assert.equal(genericActivity.label, undefined);
  const genericCrew = normalizeCameraSpot({ cx: 0.85, cy: 0.13, cw: 0.13, ch: 0.12, category: "player", label: "CREW BOARD" });
  assert.equal(genericCrew.label, undefined);

  // Repeating the exact same unchanged spot 4 turns in a row increments repeatStreak and drops it once stale!
  let known = [];
  for (let t = 1; t <= 4; t++) {
    known = mergeKnownTableSpots(known, [{ cx: 0.85, cy: 0.13, cw: 0.13, ch: 0.12, category: "slime", label: "SLIME DETECTED" }], { turn: t });
  }
  assert.ok(known[0].repeatStreak >= 3, `Expected repeatStreak >= 3, got ${known[0].repeatStreak}`);

  const idH = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const focus = buildLocalScanFocus({
    boardId: "nemesis-board-b",
    boardObservation: {
      byRoom: {
        "011": { character: 1, larva: 1 },
        "014": { character: 1, fire: 1 },
      },
    },
    knownTableSpots: [
      known[0], // stale streak >= 3
      { cx: 0.11, cy: 0.65, cw: 0.14, ch: 0.16, category: "wound", label: "SERIOUS WOUND", updatedTurn: 4, repeatStreak: 0, weight: 0.9 },
    ],
    cameraProjection: { camToProjH: idH, camToBoardH: [0.5, 0, -0.2, 0, 0.5, -0.1, 0, 0, 1] },
    turn: 4,
  });
  assert.ok(focus.rooms.some(r => r.room === "011" && r.cue === "LARVA + CREW"));
  // Stale spot (streak >= 3) is suppressed in favor of fresh SERIOUS WOUND spot!
  assert.ok(focus.tableSpots.some(s => s.category === "wound" && s.label === "SERIOUS WOUND"));
  assert.ok(!focus.tableSpots.some(s => s.category === "slime"), "Stale 4-turn repeated spot should step aside");
});

test("Extra Bugs A & B: Chosen Attack card stays visible on cube lift; Time Track advance while passed draws cards without starting turn; fallback cube drop advances & starts turn", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ttb-xeno-ab-"));
  try {
    let modeQueue = ["attack", "pass", "pass"];
    let turnCalls = 0;
    const providers = {
      async invokeStructured({ userPrompt }) {
        if (userPrompt.includes("CARD SCANNER")) {
          return {
            providerId: "mock",
            model: "mock-v1",
            decision: {
              identifiedSlots: [
                { slotIndex: 0, cardId: "attack-09", confidence: 0.99 },
                { slotIndex: 1, cardId: "attack-01", confidence: 0.98 },
              ],
              chosenSlotIndex: 0,
              chosenCardId: "attack-09",
              detectedCardTitle: "BISS",
              detectedCardText: "1 Schwere Wunde.",
              reasoningPublic: "Bite hits hard.",
              thoughtProcess: "Choose Bite.",
            },
          };
        }
        turnCalls += 1;
        const nextMode = modeQueue.shift() || "pass";
        const handMatch = [...userPrompt.matchAll(/- (action-\d+)/g)].map(m => m[1]);
        if (nextMode === "attack") {
          // Pick a draw>=2 card (action-01..04)
          const atkCard = handMatch.find(id => ["action-01", "action-02", "action-03", "action-04"].includes(id)) || handMatch[0];
          return {
            providerId: "mock",
            model: "mock-v1",
            decision: {
              action: "play",
              cardId: atkCard,
              mode: "attack",
              keepCardId: null,
              move: null,
              attack: { room: "011", intruderType: "Adult", targetCharacter: "Pilotin" },
              effect: null,
              publicDirective: "Adult attacks Pilotin in 011!",
              thoughtProcess: "Attack!",
              tacticalMemory: { revealedRooms: [], suspectedPlayerPlans: [], intruderTracking: [], strategyNotes: "" },
            },
          };
        }
        return {
          providerId: "mock",
          model: "mock-v1",
          decision: {
            action: "pass",
            cardId: null,
            mode: null,
            keepCardId: handMatch[0] || null,
            move: null,
            attack: null,
            effect: null,
            publicDirective: "Hive Mind passes.",
            thoughtProcess: "Pass.",
            tacticalMemory: { revealedRooms: [], suspectedPlayerPlans: [], intruderTracking: [], strategyNotes: "" },
          },
        };
      },
    };

    const engine = createXenoAiEngine({
      stateFilePath: path.join(dir, "xeno.json"),
      providers,
      getActiveBoardId: () => "nemesis-board-b",
      getBoardConfig: () => ({ supported: true, enabled: true, cardChoiceMode: "camera-scan" }),
      getLatestCameraJpeg: () => null,
      getLatestBoardObjects: () => null,
      random: () => 0.05,
    });

    await engine.setEnabled("nemesis-board-b", true, { startNew: true });

    // A: Trigger Attack-2/3 via Dashboard -> card_scan -> drop cube (`ready_to_scan`) -> chosen Attack card appears!
    await engine.triggerTurn({ boardId: "nemesis-board-b" });
    assert.equal(engine.getPublicSnapshot("nemesis-board-b").match.phase, "card_scan");
    const scanRes = await engine.handleTriggerPadObservation({
      boardId: "nemesis-board-b", state: "occupied", transition: "placed", score: 0.9,
    });
    assert.equal(scanRes.snapshot.match.phase, "active_play");
    assert.equal(scanRes.snapshot.match.activePlay.cardScan.status, "chosen");

    // Lifting the cube off the pad after card_scan MUST NOT hide the chosen Attack card!
    const liftAfterScan = await engine.handleTriggerPadObservation({
      boardId: "nemesis-board-b", state: "cleared", transition: "cleared", score: 0.02,
    });
    assert.equal(liftAfterScan.action, "noop");
    assert.equal(liftAfterScan.snapshot.match.phase, "active_play");
    assert.equal(liftAfterScan.snapshot.match.activePlay.cardScan.chosenCardId, "attack-09");

    // Explicitly marking executed clears it cleanly
    await engine.markExecuted({ boardId: "nemesis-board-b" });

    // B1: Xeno passes Round 1 -> Time Track camera confirms 15 -> 14 -> draws cards + shows lastRoundDraw + stays standby (NO turn yet!)
    const passRes = await engine.triggerTurn({ boardId: "nemesis-board-b" });
    assert.equal(passRes.snapshot.match.phase, "passed");
    const callsBeforeRound = turnCalls;
    const synced = await engine.syncTimeTrack({ boardId: "nemesis-board-b", value: 14 });
    assert.equal(synced, true);
    const afterSync = engine.getPublicSnapshot("nemesis-board-b").match;
    assert.equal(afterSync.round, 2);
    assert.equal(afterSync.phase, "standby", "New round auto-draw must NOT start a turn yet!");
    assert.equal(afterSync.handCount, 4, "Should immediately draw up to 4 cards (1 kept + 3 drawn)");
    assert.ok(afterSync.lastRoundDraw, "lastRoundDraw announcement must be exposed for HUD & Dashboard");
    assert.equal(afterSync.lastRoundDraw.drawn, 3);
    assert.equal(turnCalls, callsBeforeRound, "syncTimeTrack must NOT call the AI yet");

    // B2: Xeno passes Round 2 -> Time Track is NOT detected -> player drops red cube -> advances to Round 3 (draws cards) AND immediately triggers turn!
    const pass2 = await engine.triggerTurn({ boardId: "nemesis-board-b" });
    assert.equal(pass2.snapshot.match.phase, "passed");
    assert.equal(pass2.snapshot.match.round, 2);
    const callsBeforeFallback = turnCalls;
    const fallbackTurn = await engine.handleTriggerPadObservation({
      boardId: "nemesis-board-b", state: "occupied", transition: "placed", score: 0.92,
    });
    assert.equal(fallbackTurn.action, "triggered_turn");
    assert.equal(fallbackTurn.snapshot.match.round, 3, "Cube drop while passed must advance round & draw cards");
    assert.equal(turnCalls, callsBeforeFallback + 1, "Cube drop while passed must immediately execute next turn");
  } finally {
    await new Promise(r => setTimeout(r, 40));
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }).catch(() => {});
  }
});

test("Player-board anatomy rules, Slime vs Signal guard, standalone Larva priority & per-scan variety", async () => {
  // 1. Dead/escaped off-board player sheets must be rejected by normalizeCameraSpot
  assert.equal(normalizeCameraSpot({ cx: 0.12, cy: 0.62, cw: 0.14, ch: 0.18, category: "dead", label: "DEAD PLAYER" }), null);
  assert.equal(normalizeCameraSpot({ cx: 0.88, cy: 0.18, cw: 0.14, ch: 0.18, category: "escaped", label: "ESCAPED" }), null);

  // 2. Slime mislabeled as SIGNAL must snap cleanly to SLIME DETECTED, and generic player spots must NOT default to CREW SIGNAL
  const fixedSlime = normalizeCameraSpot({ cx: 0.12, cy: 0.62, cw: 0.14, ch: 0.18, category: "slime", label: "SIGNAL" });
  assert.equal(fixedSlime.category, "slime");
  assert.equal(fixedSlime.label, "SLIME DETECTED");

  const genericSpot = normalizeCameraSpot({ cx: 0.12, cy: 0.62, cw: 0.14, ch: 0.18, category: "player" });
  assert.equal(genericSpot.label, undefined, "Generic player spot must never stamp a fake SIGNAL label");

  // 3. Standalone Larva on the main board gets high priority ("LARVA SPOTTED") and scanSeed/choreography are preserved
  const focus = buildLocalScanFocus({
    boardId: "nemesis-board-b",
    boardObservation: {
      byRoom: {
        "008": { larva: 1 },
        "014": { fire: 1 },
      },
    },
    scanSeed: 424242,
    choreography: "dual_pincer",
    turn: 2,
  });
  assert.equal(focus.scanSeed, 424242);
  assert.equal(focus.choreography, "dual_pincer");
  assert.equal(focus.rooms[0].room, "008");
  assert.equal(focus.rooms[0].cue, "LARVA SPOTTED");

  // 4. System & Fast Scout prompts explicitly encode dead/escaped mini on board, Slime vs Signal slot order, Slime danger & Larva value
  const sysPrompt = buildXenoSystemPrompt({ boardId: "nemesis-board-b", difficulty: "tactical" });
  assert.match(sysPrompt, /DEAD OR ESCAPED/i);
  assert.match(sysPrompt, /SCHLEIM.*SLIME/i);
  assert.match(sysPrompt, /TOP box.*SIGNAL/i);
  assert.match(sysPrompt, /LARVA HOST/i);

  const scoutSys = buildFastScoutSystemPrompt();
  assert.match(scoutSys, /DEAD \/ ESCAPED RULE/i);
  assert.match(scoutSys, /NEVER call a Slime marker `SIGNAL`/i);
  assert.match(scoutSys, /LARVAE on the board/i);

  const scoutUser = buildFastScoutPrompt({
    boardId: "nemesis-board-b",
    boardObservation: { byRoom: { "011": { larva: 1 } } },
    recentScoutHistory: [{ rooms: ["016"], spots: ["SLIME DETECTED"] }],
    turnNumber: 3,
    scanSeed: 9911,
  });
  assert.match(scoutUser, /VARY THIS SCAN/i);
  assert.match(scoutUser, /SLIME DETECTED/);

  // 5. Consecutive scans with Live AI Scouts generate non-repeating choreography & forward recentScoutHistory!
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ttb-xeno-variety-"));
  try {
    const scoutPrompts = [];
    const seenChoreos = [];
    const seenSeeds = [];
    const providers = {
      async invokeFastScout({ userPrompt }) {
        scoutPrompts.push(userPrompt);
        return {
          decision: {
            rooms: [scoutPrompts.length === 1 ? "011" : "016"],
            tableSpots: [{ cx: 0.12, cy: 0.62, cw: 0.14, ch: 0.18, category: "slime", label: "SLIME DETECTED" }],
          },
        };
      },
      async invokeStructured() {
        await new Promise(r => setTimeout(r, 25));
        return {
          providerId: "mock",
          model: "mock-v1",
          decision: {
            action: "pass",
            cardId: null,
            mode: null,
            keepCardId: null,
            move: null,
            attack: null,
            effect: null,
            publicDirective: "Pass.",
            thoughtProcess: "Pass.",
            tacticalMemory: { revealedRooms: [], suspectedPlayerPlans: [], intruderTracking: [], strategyNotes: "" },
            observedTableSpots: [],
            clarificationQuestion: null,
          },
        };
      },
    };
    const engine = createXenoAiEngine({
      stateFilePath: path.join(dir, "state.json"),
      providers,
      getActiveBoardId: () => "nemesis-board-b",
      getBoardConfig: () => ({
        supported: true,
        enabled: true,
        difficulty: "tactical",
        eventPhaseMode: "official-p27",
        boardHighlights: { enabled: true, liveScoutHighlights: true, soundEffects: false },
        hudLayout: { space: "board", x: 1.04, y: 0.08, width: 0.28, height: 0.72, rotationDeg: 0 },
      }),
      publishUpdate: (snap) => {
        if (snap?.match?.phase === "scanning" && snap.match.scanFocus) {
          seenChoreos.push(snap.match.scanFocus.choreography);
          seenSeeds.push(snap.match.scanFocus.scanSeed);
        }
      },
    });
    engine.setEnabled("nemesis-board-b", true);
    await engine.startNewMatch("nemesis-board-b");
    await engine.triggerTurn({
      boardId: "nemesis-board-b",
      imageBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      boardObservation: { byRoom: { "011": { larva: 1 }, "016": { character: 1 } } },
    });
    await engine.nextRound({ boardId: "nemesis-board-b" });
    await engine.triggerTurn({
      boardId: "nemesis-board-b",
      imageBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      boardObservation: { byRoom: { "011": { larva: 1 }, "016": { character: 1 } } },
    });
    assert.equal(seenChoreos.length, 2);
    assert.notEqual(seenChoreos[0], seenChoreos[1], "Consecutive scans must vary board sweep choreography!");
    assert.notEqual(seenSeeds[0], seenSeeds[1], "Consecutive scans must get unique scanSeed!");
    assert.equal(scoutPrompts.length, 2);
    assert.match(scoutPrompts[1], /Prev-1\[rooms:011/, "Second Live AI Scout must receive previous scan history to vary the show!");
  } finally {
    await new Promise(r => setTimeout(r, 40));
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }).catch(() => {});
  }
});

test("Persistent off-board Hive scan timeline, color-ring tactical prompts, and show-synced Nemesis scan audio", async () => {
  // 1. Empty spots -> perimeter_sweep (no blank-table lens stops!)
  const emptyTl = computeOffBoardScanTimeline([], { scanSeed: 123, elapsedSec: 1.5 });
  assert.equal(emptyTl.mode, "perimeter_sweep");
  assert.deepEqual(emptyTl.visitedIndices, []);

  // 2. Multi-spot findings -> sweep -> acquire -> inspect with cumulative persistent visitedIndices!
  const spots = [
    { id: "s0", category: "slime", label: "SLIME · PSYCHOLOGIN" },
    { id: "s1", category: "wound", label: "WOUND · MECHANIKER" },
    { id: "s2", category: "larva", label: "LARVA · PILOTIN" },
  ];
  const { sweepSec, stepDur } = OFF_BOARD_SCAN_TIMING;
  const tSweep0 = computeOffBoardScanTimeline(spots, { scanSeed: 777, elapsedSec: 0.4 });
  assert.equal(tSweep0.mode, "finding_hunt");
  assert.equal(tSweep0.activeIndex, 0);
  assert.equal(tSweep0.phase, "sweep");
  assert.deepEqual(tSweep0.visitedIndices, []);

  const tLock0 = computeOffBoardScanTimeline(spots, { scanSeed: 777, elapsedSec: sweepSec + 0.15 });
  assert.equal(tLock0.activeIndex, 0);
  assert.equal(tLock0.phase, "acquire");
  assert.deepEqual(tLock0.visitedIndices, [0]);

  const tLock1 = computeOffBoardScanTimeline(spots, { scanSeed: 777, elapsedSec: stepDur + sweepSec + 0.8 });
  assert.equal(tLock1.activeIndex, 1);
  assert.equal(tLock1.phase, "inspect");
  assert.deepEqual(tLock1.visitedIndices, [0, 1], "Spot 0 must remain persistently marked while inspecting Spot 1");

  const tLock2 = computeOffBoardScanTimeline(spots, { scanSeed: 777, elapsedSec: stepDur * 2 + sweepSec + 0.8 });
  assert.equal(tLock2.activeIndex, 2);
  assert.deepEqual(tLock2.visitedIndices, [0, 1, 2], "All 3 visited spots must stay persistently marked simultaneously");

  // Finding sub-captions & 30-char character-attributed labels
  assert.equal(getFindingSubCaption("slime"), "SLIMED · EXTREME DANGER");
  assert.equal(getFindingSubCaption("wound"), "CRITICAL TRAUMA");
  assert.equal(getFindingSubCaption("larva"), "PARASITE HOST · LETHAL");
  const attrSpot = normalizeCameraSpot({ cx: 0.12, cy: 0.62, cw: 0.14, ch: 0.18, category: "wound", label: "SERIOUS WOUND · MECHANIKER" });
  assert.equal(attrSpot.label, "SERIOUS WOUND · MECHANIKER");

  // 3. Tactical Color-Ring <-> Off-Board Player Board mapping in System, Turn & Fast Scout prompts
  for (const diff of ["ruthless", "tactical", "cinematic"]) {
    const sys = buildXenoSystemPrompt({ boardId: "nemesis-board-b", difficulty: diff });
    assert.match(sys, /CHARACTER COLOR <-> MINIATURE BASE-RING MAPPING/i);
    assert.match(sys, /White.*Psychologin/i);
    assert.match(sys, /Orange.*Mechaniker/i);
    assert.match(sys, /Green.*Pilotin/i);
  }
  const matchState = createInitialXenoMatch({ boardId: "nemesis-board-b", random: () => 0.2 });
  matchState.knownTableSpots = [
    { cx: 0.12, cy: 0.62, cw: 0.14, ch: 0.18, category: "slime", label: "SLIME · PSYCHOLOGIN", weight: 0.9, updatedTurn: 1 },
  ];
  const turnPrompt = buildXenoTurnPrompt({ state: matchState, boardObservation: null });
  assert.match(turnPrompt, /RECENTLY SCOUTED OFF-BOARD PLAYER-BOARD FINDINGS/i);
  assert.match(turnPrompt, /SLIME · PSYCHOLOGIN/);
  assert.match(turnPrompt, /NEVER guess a miniature's character class from its overhead sculpt\/pose/i);
  assert.match(turnPrompt, /tacticalMemory\.characterRoster/);

  const scoutSys = buildFastScoutSystemPrompt();
  assert.match(scoutSys, /SLIME · PSYCHOLOGIN/);
  assert.match(scoutSys, /WOUND · MECHANIKER/);

  // 4. Show-synchronized Nemesis scan audio reacts to live scanFocus & plays ship ambience + category alien cues!
  const playedBuffers = [];
  const makeGain = () => ({
    gain: {
      value: 0.3,
      setValueAtTime() {},
      linearRampToValueAtTime() {},
      exponentialRampToValueAtTime() {},
      cancelScheduledValues() {},
      setTargetAtTime() {},
    },
    connect() {},
    disconnect() {},
  });
  const makeFilter = () => ({
    type: "lowpass",
    frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
    Q: { setValueAtTime() {} },
    connect() {},
    disconnect() {},
  });
  const fakeCtx = {
    state: "running",
    currentTime: 0,
    sampleRate: 22050,
    destination: {},
    createGain: makeGain,
    createBiquadFilter: makeFilter,
    createOscillator: () => ({
      type: "sine",
      frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
      connect() {},
      start() {},
      stop() {},
      disconnect() {},
    }),
    createConvolver: () => ({ buffer: null, connect() {}, disconnect() {} }),
    createBuffer: (ch, len) => ({
      duration: len / 22050,
      getChannelData: () => new Float32Array(len),
    }),
    createBufferSource: () => {
      const src = {
        buffer: null,
        loop: false,
        playbackRate: { setValueAtTime() {} },
        connect() {},
        disconnect() {},
        addEventListener() {},
        start() {
          if (src.buffer?._assetPath) playedBuffers.push(src.buffer._assetPath);
        },
        stop() {},
      };
      return src;
    },
  };
  const audio = createOutputXenoAudio({
    getOutput: () => fakeCtx,
    readSound: async (assetPath) => ({ duration: 2.4, _assetPath: assetPath }),
    wakeOutput: async () => {},
    getReadyAt: () => 0,
  });

  // Start scanning in perimeter mode (0 spots) -> loads hull + ventilation + boardScan
  audio.updateSnapshot({
    enabled: true,
    config: { audio: { soundEffects: true, voiceEnabled: false, volume: 0.85 } },
    match: {
      phase: "scanning",
      scanFocus: { source: "local", updatedAt: Date.now(), scanSeed: 55, rooms: [], tableSpots: [] },
      audioCue: { id: "cue-scan-1", kind: "scanning", createdAt: Date.now() },
    },
  });
  await new Promise(r => setTimeout(r, 40));
  assert.ok(playedBuffers.some(p => p.includes("nemesis-hull.ogg")), "Nemesis hull ambience bed must run during scan");
  assert.ok(playedBuffers.some(p => p.includes("nemesis-ventilation.ogg")), "Nemesis ventilation bed must run during scan");

  // Mid-scan Live AI Scout discovers a SLIME finding -> updateFocus switches into synchronized finding_hunt!
  audio.updateSnapshot({
    enabled: true,
    config: { audio: { soundEffects: true, voiceEnabled: false, volume: 0.85 } },
    match: {
      phase: "thinking",
      scanFocus: {
        source: "ai_scout",
        updatedAt: Date.now() + 10,
        scanSeed: 55,
        rooms: [{ room: "011", weight: 0.9, cue: "LARVA + CREW" }],
        tableSpots: [{ id: "scout-0", px: 0.14, py: 0.65, category: "slime", label: "SLIME · PSYCHOLOGIN" }],
      },
      audioCue: { id: "cue-scan-1", kind: "scanning", createdAt: Date.now() },
    },
  });
  // Wait past sweepSec (1.05s) so the synchronized acquire moment fires the slime duct-hiss cue!
  await new Promise(r => setTimeout(r, 1280));
  assert.ok(
    playedBuffers.some(p => p.includes("nemesis-alien-duct-hiss.ogg")),
    `Expected slime duct-hiss synced at acquire lock, played: ${playedBuffers.join(", ")}`,
  );
  audio.stop();
});

test("Board scanning sweep variants cross 100% of board cleanly without mid-board cutoff and preserve choreography on empty detections", () => {
  // 1. Even with 0 rooms and 0 off-board spots (e.g. Turn 1 before telemetry), sanitizePublicScanFocus / buildLocalScanFocus
  //    must preserve scanSeed & choreography so ai_scout never flips the active beam direction mid-sweep!
  const emptyWithMeta = buildLocalScanFocus({
    boardId: "nemesis-board-b",
    boardObservation: null,
    knownTableSpots: [],
    localTableSpots: [],
    scanSeed: 777123,
    choreography: "sweep_rl",
    turn: 1,
  });
  assert.ok(emptyWithMeta, "Scan focus must keep choreography & scanSeed even with 0 initial rooms/spots");
  assert.equal(emptyWithMeta.choreography, "sweep_rl");
  assert.equal(emptyWithMeta.scanSeed, 777123);
  assert.deepEqual(emptyWithMeta.rooms, []);
  assert.deepEqual(emptyWithMeta.tableSpots, []);
  assert.equal(sanitizePublicScanFocus({ rooms: [], tableSpots: [] }), null, "Truly empty object without seed/choreography still sanitizes to null");

  // 2. Verify EVERY choreography variant (sweep_lr, sweep_rl, sweep_tb, dual_pincer) sweeps all the way
  //    across [0, 1] and exits completely offscreen (including trail + glow) before wrapping!
  const trailFracX = 0.25; // e.g. small 360px preview canvas where Math.max(90, width*0.20)/width = 0.25
  const trailFracY = 0.29;
  const glowFracX = 26 / 360;
  const glowFracY = 26 / 240;

  for (const choreo of BOARD_SCAN_CHOREOGRAPHIES) {
    const startState = computeBoardScanSweepState(choreo, 0, { trailFracX, trailFracY, glowFracX, glowFracY });
    assert.ok(startState.beams.length >= 1);

    // Every beam starts 100% offscreen (leading glow + blur outside [0, 1])
    for (const beam of startState.beams) {
      const trail = beam.axis === "y" ? trailFracY : trailFracX;
      const glow = beam.axis === "y" ? glowFracY : glowFracX;
      if (beam.dirSign > 0) {
        assert.ok(beam.pos + Math.max(trail * 0.16, glow) < 0, `${choreo} beam must enter from offscreen (<0), got pos=${beam.pos}`);
      } else {
        assert.ok(beam.pos - Math.max(trail * 0.16, glow) > 1, `${choreo} beam must enter from offscreen (>1), got pos=${beam.pos}`);
      }
    }

    // Sample finely across 10 seconds to ensure continuous motion with NO mid-board jump/vanish!
    const stepSec = 0.02;
    let prevBeams = startState.beams;
    const minSeen = startState.beams.map(b => b.pos);
    const maxSeen = startState.beams.map(b => b.pos);
    let sawWrap = false;

    for (let t = stepSec; t <= 10.0; t += stepSec) {
      const st = computeBoardScanSweepState(choreo, t, { trailFracX, trailFracY, glowFracX, glowFracY });
      st.beams.forEach((beam, idx) => {
        const prev = prevBeams[idx];
        const trail = beam.axis === "y" ? trailFracY : trailFracX;
        const glow = beam.axis === "y" ? glowFracY : glowFracX;
        minSeen[idx] = Math.min(minSeen[idx], beam.pos);
        maxSeen[idx] = Math.max(maxSeen[idx], beam.pos);
        const delta = beam.pos - prev.pos;
        const expectedSign = beam.dirSign;
        if (delta * expectedSign < 0) {
          // Wrap happened between prev and beam: BOTH the pre-wrap beam's trailing edge AND the post-wrap beam's leading edge must be 100% offscreen!
          sawWrap = true;
          if (expectedSign > 0) {
            assert.ok(prev.pos - Math.max(trail, glow) > 1, `${choreo} beam #${idx} vanished prematurely at pos=${prev.pos} before trail exited >1!`);
            assert.ok(beam.pos + Math.max(trail * 0.16, glow) < 0, `${choreo} beam #${idx} wrapped onto visible board at pos=${beam.pos}!`);
          } else {
            assert.ok(prev.pos + Math.max(trail, glow) < 0, `${choreo} beam #${idx} vanished prematurely at pos=${prev.pos} before trail exited <0!`);
            assert.ok(beam.pos - Math.max(trail * 0.16, glow) > 1, `${choreo} beam #${idx} wrapped onto visible board at pos=${beam.pos}!`);
          }
        }
      });
      prevBeams = st.beams;
    }

    assert.ok(sawWrap, `${choreo} must complete at least one full loop within 10s`);
    startState.beams.forEach((beam, idx) => {
      assert.ok(minSeen[idx] < 0 && maxSeen[idx] > 1, `${choreo} beam #${idx} must sweep across entire [0..1] board (saw ${minSeen[idx].toFixed(2)}..${maxSeen[idx].toFixed(2)})`);
    });
  }
});

test("Card Scanner stage always starts at Slot 1, checks off ALL cards (2/2 and 3/3), and never wipes checkmarks", () => {
  const { perSlotSec } = CARD_SCAN_STAGE_TIMING;

  for (const slotCount of [2, 3]) {
    // 1. At elapsed = 0: cleanly scanning Slot 0, zero premature checkmarks
    const t0 = computeCardScanStageState(slotCount, 0);
    assert.equal(t0.phase, "scanning");
    assert.equal(t0.allScanned, false);
    assert.equal(t0.activeIndex, 0);
    assert.equal(t0.slots[0].state, "scanning");
    assert.equal(t0.slots[1].state, "queued");

    // 2. Each slot scans sequentially and transitions to "done" once its window passes
    for (let i = 0; i < slotCount; i++) {
      const mid = computeCardScanStageState(slotCount, i * perSlotSec + perSlotSec * 0.5);
      assert.equal(mid.phase, "scanning");
      assert.equal(mid.activeIndex, i);
      assert.equal(mid.slots.filter(s => s.state === "done").length, i, `Expected ${i} checkmarks while scanning slot ${i + 1}/${slotCount}`);
      assert.equal(mid.slots[i].state, "scanning");
    }

    // 3. Once the final slot completes: ALL slotCount cards (including the last card!) are marked "done" (✓)!
    const justFinished = computeCardScanStageState(slotCount, slotCount * perSlotSec + 0.05);
    assert.equal(justFinished.phase, "evaluating");
    assert.equal(justFinished.allScanned, true);
    assert.equal(
      justFinished.slots.filter(s => s.state === "done").length,
      slotCount,
      `ALL ${slotCount}/${slotCount} cards must get checkmarks once scanned`,
    );
    assert.ok(justFinished.verifyFlash > 0, "Synchronized verify flash should fire once all cards finish scanning");

    // 4. Even after waiting 15 seconds while the AI decides, ALL checkmarks remain intact (never reset back to 0/3 or 2/3!)
    for (const laterSec of [slotCount * perSlotSec + 1.0, slotCount * perSlotSec + 4.5, 15.0]) {
      const later = computeCardScanStageState(slotCount, laterSec);
      assert.equal(later.phase, "evaluating");
      assert.equal(later.allScanned, true);
      assert.equal(
        later.slots.filter(s => s.state === "done").length,
        slotCount,
        `At ${laterSec}s, all ${slotCount}/${slotCount} cards must retain their checkmarks`,
      );
      assert.equal(later.slots.filter(s => s.evaluating).length, 1, "Exactly one verified slot pulses evaluation highlight at a time");
    }
  }
});

test("Off-board tabletop threat labels orient right-side-up toward the player sitting at each table edge (including 180-deg ceiling projectors)", () => {
  const approxEq = (a, b, tol = 1e-4) => Math.abs(a - b) <= tol;
  const approxAngle = (a, b, tol = 1e-4) => {
    const diff = Math.atan2(Math.sin(a - b), Math.cos(a - b));
    return Math.abs(diff) <= tol;
  };

  // 1. Standard upright projected board (rectangular 800x500 centered at 700, 450)
  const boardPoly = [[300, 200], [1100, 200], [1100, 700], [300, 700]];

  const bottom = computeOffBoardBadgeOrientation({ x: 700, y: 860, boardPoly, canvasW: 1920, canvasH: 1080 });
  assert.equal(bottom.side, "bottom");
  assert.ok(approxAngle(bottom.angle, 0), `Bottom player should read upright (0 rad), got ${bottom.angle}`);

  const top = computeOffBoardBadgeOrientation({ x: 700, y: 80, boardPoly, canvasW: 1920, canvasH: 1080 });
  assert.equal(top.side, "top");
  assert.ok(approxAngle(top.angle, Math.PI), `Top player should read rotated 180 deg, got ${top.angle}`);

  const left = computeOffBoardBadgeOrientation({ x: 120, y: 450, boardPoly, canvasW: 1920, canvasH: 1080 });
  assert.equal(left.side, "left");
  assert.ok(approxAngle(left.angle, Math.PI / 2), `Left player should read rotated +90 deg, got ${left.angle}`);

  const right = computeOffBoardBadgeOrientation({ x: 1300, y: 450, boardPoly, canvasW: 1920, canvasH: 1080 });
  assert.equal(right.side, "right");
  assert.ok(approxAngle(right.angle, -Math.PI / 2), `Right player should read rotated -90 deg, got ${right.angle}`);

  // 2. Classic 4-player layout: players near the left/right ends of the LONG top/bottom edges
  //    must STILL orient to top (180 deg) / bottom (0 deg), NOT flip to left/right!
  const topLeftSeat = computeOffBoardBadgeOrientation({ x: 350, y: 90, boardPoly, canvasW: 1920, canvasH: 1080 });
  assert.equal(topLeftSeat.side, "top");
  assert.ok(approxAngle(topLeftSeat.angle, Math.PI));

  const bottomRightSeat = computeOffBoardBadgeOrientation({ x: 1060, y: 820, boardPoly, canvasW: 1920, canvasH: 1080 });
  assert.equal(bottomRightSeat.side, "bottom");
  assert.ok(approxAngle(bottomRightSeat.angle, 0));

  // 3. Upside-down 180-deg ceiling projector: board TL is at bottom-right, BR at top-left!
  //    A physical North player sits at y=860 in projector pixels -> text up must point toward board center (0, -1),
  //    so angle = 0 in projector pixels (which projects 180 deg onto the table -> upright for physical North player!).
  const flippedBoard = [[1100, 700], [300, 700], [300, 200], [1100, 200]];
  const flippedNorth = computeOffBoardBadgeOrientation({ x: 700, y: 860, boardPoly: flippedBoard, canvasW: 1920, canvasH: 1080 });
  assert.equal(flippedNorth.side, "top");
  assert.ok(approxAngle(flippedNorth.angle, 0));
  assert.ok(approxEq(flippedNorth.inward[0], 0) && approxEq(flippedNorth.inward[1], -1));

  const flippedSouth = computeOffBoardBadgeOrientation({ x: 700, y: 80, boardPoly: flippedBoard, canvasW: 1920, canvasH: 1080 });
  assert.equal(flippedSouth.side, "bottom");
  assert.ok(approxAngle(flippedSouth.angle, Math.PI));
  assert.ok(approxEq(flippedSouth.inward[0], 0) && approxEq(flippedSouth.inward[1], 1));
});
