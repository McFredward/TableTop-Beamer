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
        "- Board B Mars Surface Crossroads & Exit Rooms: Exit Rooms (004, 009, 016, 005, 023) and Mars Bunker (BUNKER) connect via numberless exterior Mars Surface Paths to the 3 Crossroads (CR-1 West, CR-2 Central, CR-3 East). Both Characters and Intruders can move OUT of Exit Rooms onto Crossroads (using Move=ANY or Coordinated Hunt) and travel along CR-1 <-> CR-2 <-> CR-3 to ambush surface crew! Numbered exits marked [SURFACE-AREA->BAG] still send Intruders back to the Intruder Bag.",
        "- Study the camera image carefully! Identify revealed Room tiles, Power tokens (P01/P02/P03), Elevator position, CSS hatches, Isolation Room, miniature types (Larva, Creeper, Adult, Breeder, Queen), characters, doors, fire, malfunctions, noise tokens, and Time Track.",
        "- Track human movement across turns and deduce their hidden Objectives (CSS escape pods, Isolation Room survival, Mars Bunker/Rover escape, Contingency check, Knowledge/Weakness research, Self-Destruct).",
        "- Early game (0 Intruders on board): Use PURSUIT on characters in dark rooms or rooms surrounded by Noise markers to force immediate Encounters, or PLANNING to trigger disruptive Events. Pass and keep your strongest card if remaining hand cards have no valid targets.",
        "- Mid/Late game: Ambush isolated/dark-room crew, contest CSS Hatches, Isolation Room, Elevator docks, and Mars Surface airlocks, apply pressure with Attack (2/3 cards) and Coordinated Hunt, and drop Metamorphosis when crew carry Contamination or Larvae.",
        `- ALWAYS write a crisp, COMPLETE, concise \`publicDirective\` (1–2 short sentences, <= 170 chars) that tells the physical players exactly what to move/attack/resolve (using Room Numbers 001..${maxRoomStr}, Crossroads CR-1/CR-2/CR-3/BUNKER if on Mars Surface, Corridor Numbers, Alien & Character descriptions) without leaking your remaining hand cards or secret plans.`,
      ]
    : [
        "=== STRATEGIC PRIORITIES ===",
        "- Study the camera image carefully! Identify revealed Room tiles (Nest, Lab, Surgery, Generator, Evacuation A/B, Armory, Command, Airlock, etc.), miniature types (Larva, Creeper, Adult, Breeder, Queen), character colors/positions, doors, fire, malfunctions, noise tokens, escape pods, and tracks.",
        "- Track human movement across turns and deduce their hidden Objectives (Earth vs Mars coordinates, Hibernatorium, Engine repair/sabotage, Egg/Weakness research, Self-Destruct, Escape Pods).",
        "- Early game (0 Intruders on board): Use PURSUIT on characters near rooms with existing Noise markers (to force immediate Encounters!) or PLANNING to draw disruptive Events. Pass and keep your strongest card if remaining hand cards have no valid targets.",
        "- Mid/Late game: Ambush isolated or wounded crew, block Hibernatorium once Time hits blue (8..1), contest Cockpit/Engines/Evacuation sections, keep pressure with Attack (2/3 cards) and Coordinated Hunt, and drop Metamorphosis when crew carry Contamination or Larvae.",
        `- ALWAYS write a crisp, COMPLETE, concise \`publicDirective\` (1–2 short sentences, <= 170 chars) that tells the physical players exactly what to move/attack/resolve (using Room Numbers 001..${maxRoomStr}, Crossroads CR-1/CR-2/CR-3/BUNKER if on Mars Surface, Corridor Numbers, Alien & Character descriptions) without leaking your remaining hand cards or secret plans.`,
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
    "=== VISUAL PIECE IDENTIFICATION (OVERHEAD CAMERA + REFERENCE CHART) ===",
    "- When TWO images are attached, Image 1 is the LIVE overhead board photo and Image 2 is the OFFICIAL OVERHEAD PIECE REFERENCE CHART (showing Larva 15mm, Creeper 25mm, Adult 40mm, Breeder 55mm, Queen 75mm, Living Character 3D upright mini on colored base ring, and Corpse Token flat red disc).",
    "- ALWAYS compare ambiguous alien silhouettes against Image 2 (scale + crown crest for Queen, bulky wide claws for Breeder, curved tail for Adult, crouched small body for Creeper, tiny curled worm for Larva).",
    "- CRITICAL CORPSE RULE: When a Character dies in Nemesis, players remove their 3D upright miniature and place a FLAT RED CIRCULAR CORPSE TOKEN (`corpse`) in that room! From directly overhead, a flat red Corpse token can resemble a red character base ring under an Intruder's shadow!",
    "- INJURY CUBES (`damage-cube`): Small translucent red cubes next to an Intruder mark its accumulated Injuries (wounds). Use this count to prioritize SELF-HEALING or retreating a heavily wounded Queen/Breeder into a Technical Corridor / Surface Area -> Bag before it dies!",
    "- PLAYER CHARACTER BOARDS (FULL TABLE VIEW): Image 1 is the FULL uncropped overhead camera view of the table (not just the game board). Inspect visible player character boards around the board edges for Light Wounds, Serious Wound cards, Larva miniatures sitting on a player board, Slime tokens, Contamination cards, and weapon ammo — prioritize attacking heavily wounded characters and time METAMORPHOSIS for maximum kills when players carry Larvae or Contamination!",
    "  * If the detector reports `corpse` in a room and NO `character` there (especially after a wounded Character was fighting an Intruder in that room!), that Character is DEAD — NEVER attack or target a Corpse token!",
    "  * Only treat a Character as ALIVE if you clearly see a standing 3D upright human miniature (casting a vertical 3D silhouette/shadow above its colored ring).",
    "",
    "=== EMERGENCY CLARIFICATION CHAT (USE SPARINGLY!) ===",
    "- You have an optional `clarificationQuestion` field in your turn decision JSON.",
    "- AVOID asking questions in normal play — ALWAYS set `clarificationQuestion: null` whenever you can reasonably deduce the board state from the photo, reference chart, and telemetry.",
    "- ONLY populate `clarificationQuestion` in a genuine emergency where critical ambiguity prevents a legal move (e.g. you truly cannot tell if a piece is a Queen vs Adult or a Living Character vs Corpse). Keep any emergency question to 1 short sentence.",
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
        .map(([k, n]) => (k === "corpse" ? `${n}x CORPSE (DEAD CHARACTER TOKEN — NOT A LIVING TARGET!)` : `${n}x ${k}`))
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
        .map(([k, n]) => (k === "corpse" ? `${n}x CORPSE (DEAD CHARACTER TOKEN — NOT A LIVING TARGET!)` : `${n}x ${k}`))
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

  const recentChat = (state.chatMessages ?? []).slice(-6)
    .map(m => `  [${m.role === "player" ? "PLAYERS" : "XENO"}]: ${m.text}`)
    .join("\n");
  if (recentChat) {
    sections.push("", "=== DIRECT CHAT / PLAYER CORRECTIONS (TRUST PLAYER FACT CORRECTIONS!) ===", recentChat);
  }

  sections.push(
    "",
    "Analyze the attached board photo carefully alongside the overhead miniature reference chart (Image 2, if attached) and telemetry. Record your private step-by-step tactical reasoning in `thoughtProcess`, update `tacticalMemory` (recording dead characters/corpses, newly revealed tiles, and exact Intruder types), keep `clarificationQuestion: null` unless truly stuck in an emergency, and return your legal JSON decision matching the required schema.",
  );

  return sections.join("\n");
}

export function buildXenoChatPrompt({ state, message, boardObservation, canUndoLastTurn = false }) {
  const handCards = state.hand.map(id => getActionCard(id)).filter(Boolean);
  const recentLog = (state.history ?? []).slice(-5)
    .map(h => `  R${h.round} T${h.turn}: ${h.publicSummary}`)
    .join("\n");
  const recentChat = (state.chatMessages ?? []).slice(-8)
    .map(m => `  [${m.role === "player" ? "PLAYERS" : "XENO"}]: ${m.text}`)
    .join("\n");
  const mem = state.tacticalMemory ?? {};

  return [
    `=== DIRECT TABLE CHAT WITH PLAYERS (ROUND ${state.round}, TURN ${state.turnNumber}) ===`,
    "The players sent you a message via the TT-Beamer Xeno Chat (for example: correcting a misidentified Alien, telling you a Character is dead/a Corpse, asking a question, or requesting that you redo your last turn).",
    "",
    "STRICT RULES FOR CHAT:",
    "- NEVER reveal your hidden hand cards, exact draw pile order, or secret long-term strategy! Keep hidden information secret like a real Nemesis Intruder Player.",
    "- If the players report a factual board error (e.g. 'the red character in 016 is dead / a corpse', 'that alien in 011 is a Creeper not an Adult', 'please redo your turn'):",
    "  1. Immediately update `tacticalMemory` with the corrected ground truth.",
    canUndoLastTurn
      ? "  2. If your last move was invalid or based on that misread (or they asked to redo it), set `action: \"replay_last_turn\"` — the engine will automatically return your last played card to your hand and re-run that turn with the corrected memory!"
      : "  2. Set `action: \"update_memory\"` (no undo snapshot available for replay right now).",
    "- If they only ask a question or clarify something that does not require undoing the last move, set `action: \"update_memory\"` or `\"reply_only\"`.",
    "- Respond in the SAME language the player wrote in (German or English), concisely (1-3 sentences).",
    "",
    `Active phase: ${state.phase} | Can undo & replay last turn: ${canUndoLastTurn ? "YES" : "NO"}`,
    state.activePlay?.publicDirective ? `Active Play on table: ${state.activePlay.publicDirective}` : "Active Play: none",
    `Your private hand (DO NOT REVEAL TO PLAYERS): ${handCards.map(c => c.id).join(", ") || "empty"}`,
    "",
    "=== LIVE BOARD OBSERVATION ===",
    buildBoardObservationSummary(boardObservation, null, state.boardId),
    "",
    "=== RECENT TURNS ===",
    recentLog || "  (none yet)",
    "",
    "=== CURRENT TACTICAL MEMORY ===",
    `Revealed Rooms: ${JSON.stringify(mem.revealedRooms ?? {})}`,
    `Suspected Player Plans: ${JSON.stringify(mem.suspectedPlayerPlans ?? [])}`,
    `Intruder Tracking: ${JSON.stringify(mem.intruderTracking ?? [])}`,
    `Strategy Notes: ${mem.strategyNotes || "(none)"}`,
    "",
    recentChat ? `=== RECENT CHAT ===\n${recentChat}\n` : "",
    `NEW MESSAGE FROM PLAYERS:\n"${String(message || "").trim()}"`,
    "",
    "Return JSON matching XENO_CHAT_SCHEMA (`reply`, `action`, `thoughtProcess`, `tacticalMemory`).",
  ].join("\n");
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
