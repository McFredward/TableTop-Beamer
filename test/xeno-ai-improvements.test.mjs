import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  buildLocalScanFocus,
  createInitialXenoMatch,
  getXenoTriggerWellSubRect,
  mergeKnownTableSpots,
  normalizeCameraSpot,
  normalizeXenoAiHudLayout,
} from "../src/app/lib/domain/xeno-ai.js";
import {
  detectCyanCalibrationQuad,
  expandOrientedQuad,
  hudRenderedSubRectCorners,
  isCameraSpotPopulated,
  summarizeBoardDetections,
} from "../src/app/runtime/vision/xeno-trigger-observer.js";
import { buildBoardObservationSummary, buildXenoSystemPrompt } from "../src/server/xeno-ai-prompts.mjs";
import { createXenoAiEngine } from "../src/server/xeno-ai-engine.mjs";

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
    },
    byCorridor: {},
  }, null, "nemesis-board-b");
  assert.match(summary, /Room 011:.*DEAD CORPSE LIKELY/i);
  assert.match(summary, /Room 004:.*coiled Larva mini/i);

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
    await fs.rm(dir, { recursive: true, force: true });
  }
});
