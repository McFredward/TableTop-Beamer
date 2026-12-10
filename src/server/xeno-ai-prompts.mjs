// Prompt builders for the Nemesis AI Xeno Player (turn decisions & card-scanner choices).
// Incorporates full official Page 27 rules, exact Board A/B corridor topology,
// structured vision telemetry + deltas, rolling multi-turn tactical memory, and
// complete TTS Attack/Event card catalogs so the camera only maps artwork -> card ID.

import {
  formatActionCardForPrompt,
  formatAttackCatalogForPrompt,
  formatEventCatalogForPrompt,
  getActionCard,
} from "../app/lib/domain/xeno-ai-cards.js";
import {
  formatTopologyForPrompt,
  getBoardTopology,
  getLegalMovesFromRoom,
  isLockdownBoard,
  normalizeRoomNumber,
} from "../app/lib/domain/xeno-ai-topology.js";

export function buildXenoSystemPrompt({ boardId, difficulty = "ruthless", eventPhaseMode = "official-p27" }) {
  const lockdown = isLockdownBoard(boardId);
  const topology = getBoardTopology(boardId);
  const maxRoomStr = String(topology?.roomCount ?? 21).padStart(3, "0");

  const tone = difficulty === "cinematic"
    ? "Play smartly and dramatically to create maximum horror tension while still actively trying to defeat the crew."
    : difficulty === "tactical"
      ? "Play strong, disciplined, opportunistic Nemesis Intruder tactics to deny crew objectives and eliminate isolated characters."
      : lockdown
        ? "Play RUTHLESSLY and optimally within the rules. Your sole mission is to prevent EVERY human player from escaping the Martian facility — ideally killing all crew members or trapping them before Contingency/Lockdown concludes."
        : "Play RUTHLESSLY and optimally within the rules. Your sole mission is to prevent EVERY human player from winning — ideally killing all crew members or ensuring the ship is destroyed / jumps to the wrong destination.";

  const eventNote = eventPhaseMode === "official-p27"
    ? "Event Phase follows strict Page 27 rules: only Time Track advances and Fire Damage applies (no automatic Event Phase attacks, no automatic Event card, no Bag Development)."
    : eventPhaseMode === "bag-until-first-encounter"
      ? "House rule active: Intruder Bag Development runs until the first Encounter spawns an Intruder; afterwards Event Phase switches to strict Page 27 rules."
      : "House rule active: Intruder Bag Development also runs in the Event Phase (hardcore pressure).";

  const strategyBlock = lockdown
    ? [
        "=== NEMESIS: LOCKDOWN (PLAYING WITH CLASSIC NORMAL INTRUDERS) ===",
        "- Setting: Martian Underground Facility (3 powered Sections: P01, P02, P03) with classic Intruders (Larva, Creeper, Adult, Breeder, Queen).",
        "- Power & Darkness: Unpowered sections are in DARKNESS — human characters suffer extra wounds/penalties in dark rooms! Prioritize ambushing crew in unpowered/dark rooms and cutting off Backup Power / Generator access.",
        "- Vertical Chokepoints: Elevator docks (S-01 / S-02 / S-03) and Stairs connect levels. Blocking Elevator docks or Stairs traps isolated characters and delays escape to CSS Pods, Isolation Room, or Mars Bunker.",
        "- Board B Mars Surface: Rooms marked [SURFACE-AREA->BAG] border orange Mars Surface Areas (#1/#2/#4), which act as Technical Corridors (an Intruder moving into them discards Injuries and returns to the Intruder Bag). Watch airlocks leading onto the Mars Surface & Rover routes.",
        "- Study the camera image carefully! Identify revealed Room tiles, Power tokens (P01/P02/P03), Elevator position, CSS hatches, Isolation Room, miniature types (Larva, Creeper, Adult, Breeder, Queen), characters, doors, fire, malfunctions, noise tokens, and Time Track.",
        "- Track human movement across turns and deduce their hidden Objectives (CSS escape pods, Isolation Room survival, Mars Bunker/Rover escape, Contingency check, Knowledge/Weakness research, Self-Destruct).",
        "- Early game (0 Intruders on board): Use PURSUIT on characters in dark rooms or rooms surrounded by Noise markers to force immediate Encounters, or PLANNING to trigger disruptive Events. Pass and keep your strongest card if remaining hand cards have no valid targets.",
        "- Mid/Late game: Ambush isolated/dark-room crew, contest CSS Hatches, Isolation Room, Elevator docks, and Mars Surface airlocks, apply pressure with Attack (2/3 cards) and Coordinated Hunt, and drop Metamorphosis when crew carry Contamination or Larvae.",
        `- ALWAYS write a crisp, unambiguous \`publicDirective\` that tells the physical players exactly what to move/attack/resolve (using Room Numbers 001..${maxRoomStr}, Corridor Numbers, Alien & Character descriptions) without leaking your remaining hand cards or secret plans.`,
      ]
    : [
        "=== STRATEGIC PRIORITIES ===",
        "- Study the camera image carefully! Identify revealed Room tiles (Nest, Lab, Surgery, Generator, Evacuation A/B, Armory, Command, Airlock, etc.), miniature types (Larva, Creeper, Adult, Breeder, Queen), character colors/positions, doors, fire, malfunctions, noise tokens, escape pods, and tracks.",
        "- Track human movement across turns and deduce their hidden Objectives (Earth vs Mars coordinates, Hibernatorium, Engine repair/sabotage, Egg/Weakness research, Self-Destruct, Escape Pods).",
        "- Early game (0 Intruders on board): Use PURSUIT on characters near rooms with existing Noise markers (to force immediate Encounters!) or PLANNING to draw disruptive Events. Pass and keep your strongest card if remaining hand cards have no valid targets.",
        "- Mid/Late game: Ambush isolated or wounded crew, block Hibernatorium once Time hits blue (8..1), contest Cockpit/Engines/Evacuation sections, keep pressure with Attack (2/3 cards) and Coordinated Hunt, and drop Metamorphosis when crew carry Contamination or Larvae.",
        `- ALWAYS write a crisp, unambiguous \`publicDirective\` that tells the physical players exactly what to move/attack/resolve (using Room Numbers 001..${maxRoomStr}, Corridor Numbers, Alien & Character descriptions) without leaking your remaining hand cards or secret plans.`,
      ];

  return [
    `You are the HIVE MIND — the AI Intruder Player ('Xeno-Spieler') in ${lockdown ? "NEMESIS: LOCKDOWN (playing with classic normal Intruders/Xenos)" : "NEMESIS (Awaken Realms, normal Intruders)"}.`,
    tone,
    "",
    "=== OFFICIAL INTRUDER PLAYER RULES (RULEBOOK PAGE 27 — ACTIVE FROM ROUND 1) ===",
    "- Deck: 10 Intruder Player Action cards. Hand limit: 4. Start of each round: draw 3 up to 4.",
    "- On your turn you take EXACTLY ONE action: PLAY 1 card from your current hand, OR PASS.",
    "- If you PASS, you are done for the rest of this Player Phase and may KEEP at most 1 card (discarding the rest).",
    "- Each Intruder Player Action card can be played in ONE of THREE modes:",
    "  1. MOVE: Move ANY Intruder on the board through a Corridor matching the card's printed Move Direction (1/2/3/4 or ANY).",
    "     - If a Closed Door blocks that corridor, the Intruder DESTROYS the door and stays in its starting room (set move.breakDoor=true).",
    "     - If the corridor leads to a Technical Corridor (TC / TC-1 / TC-2) or Mars Surface Area, the Intruder discards Injuries, returns its token to the Intruder Bag, and is removed from the board (useful for escaping Fire or saving a wounded Queen/Breeder!).",
    "  2. ATTACK: Choose ANY Intruder in the SAME Room as a Character and choose ANY Character there (ignoring hand size).",
    "     - Draw N Intruder Attack cards (printed on your played card: 1, 2, or 3), choose 1 to resolve, put the rest on the bottom.",
    "     - NOTE: Larva attacks immediately infest the character (place Larva on character board + 1 Contamination, remove Larva miniature) without drawing Attack cards.",
    "  3. EFFECT: Resolve the card's printed Special Effect:",
    "     - PURSUIT: Choose 1 Player's Character anywhere on the map to immediately perform a Noise roll (GREAT in Round 1/early game to trigger Encounters and spawn Xenos on isolated players!).",
    "     - COORDINATED HUNT: Move EVERY Adult Intruder NOT in Combat into a neighboring Room containing a Character (tie-breaker: lowest Room Number). Does NOT cross Closed Doors.",
    "     - PLANNING: Draw 3 Event cards and choose 1 to resolve.",
    "     - METAMORPHOSIS: Every Character with a Larva DIES (place Creeper in their Room); every Character draws 4 cards and Scans Contamination cards (if >=1 INFECTED -> place Larva). Save for when players have Contamination/Larvae!",
    "     - SELF-HEALING: Heal 2 Injuries from 1 chosen Intruder (great on Queen/Breeder/Adult).",
    `- ${eventNote}`,
    "",
    ...strategyBlock,
    "",
    `=== CANONICAL ${lockdown ? "LOCKDOWN FACILITY" : "SHIP"} TOPOLOGY ===`,
    formatTopologyForPrompt(boardId),
  ].join("\n");
}

export function buildBoardObservationSummary(boardObs, previousObs = null, boardId = null) {
  if (!boardObs || typeof boardObs !== "object") {
    return "No structured camera detections available for this turn (rely directly on the attached board image and game history).";
  }
  const lockdown = isLockdownBoard(boardId);
  const lines = [];
  if (Number.isInteger(boardObs.timeTrackValue)) {
    const timeHint = lockdown
      ? (boardObs.timeTrackValue <= 10 ? " (CSS LAUNCH WINDOWS / LATE POWER PRESSURE!)" : "")
      : (boardObs.timeTrackValue <= 8 ? " (HIBERNATION CHAMBERS OPEN!)" : "");
    lines.push(`Time Track: ${boardObs.timeTrackValue}${timeHint}`);
  }
  if (Number.isInteger(boardObs.selfDestructValue)) {
    lines.push(`Self-Destruct Track: ${boardObs.selfDestructValue}${boardObs.selfDestructValue <= 3 ? (lockdown ? " (FACILITY SELF-DESTRUCT IMMINENT!)" : " (ESCAPE PODS UNLOCKED!)") : ""}`);
  }
  const rooms = boardObs.byRoom ?? {};
  const populated = Object.entries(rooms)
    .filter(([, counts]) => Object.values(counts).some(v => v > 0))
    .sort(([a], [b]) => a.localeCompare(b));
  if (populated.length) {
    lines.push("Detected pieces by Room:");
    for (const [room, counts] of populated) {
      const desc = Object.entries(counts)
        .filter(([, n]) => n > 0)
        .map(([k, n]) => `${n}x ${k}`)
        .join(", ");
      lines.push(`  - Room ${room}: ${desc}`);
    }
  } else {
    lines.push("Detected pieces by Room: none reported by detector (verify visually in the board photo!).");
  }

  const corridors = boardObs.byCorridor ?? {};
  const activeCorridors = Object.entries(corridors)
    .filter(([, counts]) => Object.values(counts).some(v => v > 0))
    .sort(([a], [b]) => a.localeCompare(b));
  if (activeCorridors.length) {
    lines.push("Detected Noise/Doors in Corridors:");
    for (const [corr, counts] of activeCorridors) {
      const desc = Object.entries(counts)
        .filter(([, n]) => n > 0)
        .map(([k, n]) => `${n}x ${k}`)
        .join(", ");
      lines.push(`  - Corridor ${corr}: ${desc}`);
    }
  }

  if (previousObs?.byRoom) {
    const diffs = [];
    const allRooms = new Set([...Object.keys(rooms), ...Object.keys(previousObs.byRoom)]);
    for (const room of [...allRooms].sort()) {
      const cur = rooms[room] ?? {};
      const prev = previousObs.byRoom[room] ?? {};
      for (const kind of new Set([...Object.keys(cur), ...Object.keys(prev)])) {
        const delta = (cur[kind] ?? 0) - (prev[kind] ?? 0);
        if (delta !== 0) {
          diffs.push(`Room ${room} ${kind}: ${delta > 0 ? `+${delta}` : delta} (now ${cur[kind] ?? 0})`);
        }
      }
    }
    if (diffs.length) {
      lines.push("Board changes since last snapshot:");
      for (const d of diffs.slice(0, 20)) lines.push(`  * ${d}`);
    }
  }
  return lines.join("\n");
}

export function buildXenoTurnPrompt({ state, boardObservation, previousObservation = null, validationErrors = null }) {
  const handCards = state.hand.map(id => getActionCard(id)).filter(Boolean);
  const discardNames = state.discard
    .map(id => {
      const c = getActionCard(id);
      return c ? `${c.id}(Move:${c.moveDirection}/Atk:${c.attackDrawCount}/${c.specialEffectName})` : id;
    })
    .join(", ");

  const alienRooms = Object.entries(boardObservation?.byRoom ?? {})
    .filter(([, c]) => (c.alien ?? 0) > 0 || (c.larva ?? 0) > 0)
    .map(([r]) => normalizeRoomNumber(r))
    .filter(Boolean);

  const legalMoveHints = [];
  if (alienRooms.length) {
    for (const card of handCards) {
      const opts = [];
      for (const r of alienRooms) {
        for (const mv of getLegalMovesFromRoom(state.boardId, r, card.moveDirection)) {
          opts.push(`${r}->${mv.to}(#${mv.corridorNumbers.join("/")})`);
        }
      }
      if (opts.length) legalMoveHints.push(`  ${card.id} [Move=${card.moveDirection}]: ${opts.join(", ")}`);
    }
  }

  const recentLog = state.history.slice(-8)
    .map(h => `  R${h.round} T${h.turn}: ${h.publicSummary}`)
    .join("\n");

  const mem = state.tacticalMemory ?? {};
  const sections = [
    `=== CURRENT TURN: ROUND ${state.round}, TURN #${state.turnNumber + 1} ===`,
    `Deck remaining: ${state.deck.length} | Discard (${state.discard.length}): ${discardNames || "empty"}`,
    "",
    "YOUR CURRENT HAND (HIDDEN FROM PLAYERS — ONLY PLAY ONE OF THESE IDs, OR PASS):",
    ...handCards.map(c => `  - ${formatActionCardForPrompt(c)}`),
    "",
    "=== LIVE BOARD OBSERVATION (CAMERA + DETECTOR) ===",
    buildBoardObservationSummary(boardObservation, previousObservation, state.boardId),
  ];

  if (legalMoveHints.length) {
    sections.push("", "LEGAL MOVE SHORTCUTS FOR DETECTED INTRUDERS:", ...legalMoveHints);
  } else {
    sections.push("", "NOTE: Detector sees 0 Intruders on board (double-check the photo in case an Intruder is occluded!). If none are on the board, consider PURSUIT (Noise roll), PLANNING (Event), or PASS.");
  }

  if (recentLog) {
    sections.push("", "=== RECENT MATCH HISTORY ===", recentLog);
  }

  sections.push(
    "",
    "=== YOUR PREVIOUS TACTICAL MEMORY (UPDATE THIS EVERY TURN) ===",
    `Revealed Rooms: ${JSON.stringify(mem.revealedRooms ?? {})}`,
    `Suspected Player Plans: ${JSON.stringify(mem.suspectedPlayerPlans ?? [])}`,
    `Intruder Tracking: ${JSON.stringify(mem.intruderTracking ?? [])}`,
    `Strategy Notes: ${mem.strategyNotes || "(none yet)"}`,
  );

  if (validationErrors?.length) {
    sections.push(
      "",
      "!!! YOUR PREVIOUS RESPONSE VIOLATED NEMESIS RULES — FIX THESE ERRORS NOW !!!",
      ...validationErrors.map(e => `  - ${e}`),
    );
  }

  sections.push(
    "",
    "Analyze the attached board photo carefully alongside the telemetry, record your private step-by-step tactical reasoning in `thoughtProcess` (what you see on the board, suspected player plans, which cards in hand you weighed, and why you chose this exact play), update your `tacticalMemory` (deducing player objectives and recording newly revealed room tiles), and return your legal JSON decision matching the required schema.",
  );

  return sections.join("\n");
}

export function buildCardScanPrompt({ state, scan, boardObservation }) {
  const isAttack = scan.kind === "attack";
  const lockdown = isLockdownBoard(state?.boardId);
  const catalogText = isAttack ? formatAttackCatalogForPrompt() : formatEventCatalogForPrompt(state?.boardId);
  const deckLabel = isAttack
    ? "INTRUDER ATTACK CARDS"
    : lockdown
      ? "NEMESIS: LOCKDOWN EVENT CARDS (CLASSIC INTRUDERS)"
      : "NEMESIS EVENT CARDS";
  const contextLine = isAttack
    ? `Active Attack: ${state.activePlay?.decision?.attack?.intruderType || "Intruder"} attacking ${state.activePlay?.decision?.attack?.targetCharacter || "Character"} in Room ${state.activePlay?.decision?.attack?.room || "?"}.`
    : `Active Effect: PLANNING (Draw 3 ${lockdown ? "Nemesis: Lockdown " : ""}Event cards, choose 1 to resolve immediately).`;

  return [
    `=== HIVE MIND CARD SCANNER (${deckLabel}) ===`,
    contextLine,
    `The players placed ${scan.slotCount} physical ${isAttack ? "Intruder Attack" : lockdown ? "Nemesis: Lockdown Event" : "Event"} cards face-up into the beamed scanner slots (Slot 0 = leftmost, Slot 1 = middle, ${scan.slotCount > 2 ? "Slot 2 = rightmost" : ""}).`,
    "",
    "IMPORTANT — IDENTIFY EACH CARD ACCURATELY USING THE ATTACHED CLOSE-UP CROP + OFFICIAL CATALOG:",
    "1. Read each card's title banner (cards may be printed in English OR German!), artwork colors/silhouette, top corridor number(s)/icons (note some cards have TWO corridor numbers like 2 & 4 or 1 & 3), and whether it has a lower Power Outage box.",
    "2. Match EVERY visible slot strictly to its exact `cardId` in the official catalog below (using artwork, corridor numbers, and English/German aliases) — NEVER guess cards that are not shown in the image.",
    isAttack
      ? "3. Remember Nemesis combat rules: an Intruder Attack card ONLY HITS if it displays the attacking Intruder's symbol (creeper / adult / breeder / queen)! If a card lacks the attacking Intruder's symbol, the attack MISSES! Pick the deadliest card that HITS the target (Kill > Frenzy/Tail/Bite Serious Wound > Transformation/Summoning > Claw 2 Light + Contamination > Scratch/Slime)."
      : "3. Pick the single Event card that inflicts the maximum strategic damage on the surviving crew right now (consider both standard and Power Outage effects on Lockdown!).",
    "",
    "=== BOARD CONTEXT ===",
    buildBoardObservationSummary(boardObservation, null, state.boardId),
    "",
    `=== OFFICIAL ${isAttack ? "INTRUDER ATTACK" : lockdown ? "NEMESIS: LOCKDOWN EVENT (CORE + INTRUDERS)" : "NEMESIS EVENT"} CARDS CATALOG ===`,
    catalogText,
    "",
    `Return JSON identifying each slot (slotIndex 0..${scan.slotCount - 1} -> cardId), chosenSlotIndex, chosenCardId, detectedCardTitle (the exact printed title read from the chosen card, or empty string if identical to catalog), detectedCardText (exact printed rules text if the physical card is a localized/edition variant, or empty string if identical to catalog), detailed private thoughtProcess (explicitly describing what you read in each slot), and a brief tactical reasoningPublic.`,
  ].join("\n");
}
