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

export const PLAYSTYLE_PROFILES = Object.freeze({
  ruthless: Object.freeze({
    id: "ruthless",
    label: "RUTHLESS (Maximize Crew Elimination)",
    missionLockdown: "Play RUTHLESSLY and optimally within the rules. Your sole mission is to prevent EVERY human player from escaping the Martian facility — ideally killing all crew members or trapping them before Contingency/Lockdown concludes.",
    missionClassic: "Play RUTHLESSLY and optimally within the rules. Your sole mission is to prevent EVERY human player from winning — ideally killing all crew members or ensuring the ship is destroyed / jumps to the wrong destination.",
    directives: [
      "- TARGETING & FOCUS-FIRE: Cross-reference every living Character's off-board Character Board (matching each board's theme color/class to the matching colored miniature base ring on the main board!) for Light/Serious Wounds, Larva Hosts, Slime (`SCHLEIM`), Contamination, and low ammo. Relentlessly focus-fire the single most vulnerable, slimed, infested, or wounded character until eliminated!",
      "- OBJECTIVE & ESCAPE LOCKDOWN: Hard-block escape choke points (Hibernatorium, Escape Pods, CSS Hatches, Isolation Room, Elevator docks, Mars Bunker/Airlocks) and deny critical repairs/research before anything else.",
      "- PASS & CARD ECONOMY: Exercise strict pass discipline. NEVER waste a high-value card (Attack 3, Metamorphosis, Coordinated Hunt, Move=ANY) on a marginal move — PASS early to retain your deadliest card for next round's lethal combo!",
      "- INTRUDER PRESERVATION: Track `damage-cube` wound counts closely — retreat heavily wounded Queens/Breeders/Adults into Technical Corridors / Surface Areas -> Bag or use SELF-HEALING before they die.",
      "- SPECIAL EFFECTS: Hold METAMORPHOSIS for guaranteed Larva Host kills or peak Contamination; chain PURSUIT onto slimed/wounded crew or rooms already surrounded by Noise markers to force immediate Encounters.",
    ],
    turnReminder: "RUTHLESS: Focus-fire the most wounded/isolated target, hard-block escape & objective rooms, pass strictly to save killer cards, and optimize every action for total crew elimination.",
    cardScanSystem: "You are the Nemesis Hive Mind card scanner playing on RUTHLESS difficulty. Match physical cards accurately to the official catalog and ALWAYS choose the single deadliest, highest win-denial option for the Intruders.",
    attackScanRule: "3. Remember Nemesis combat rules: an Intruder Attack card ONLY HITS if it displays the attacking Intruder's symbol (creeper / adult / breeder / queen); otherwise it MISSES! Under RUTHLESS playstyle, ALWAYS pick the single most lethal card that HITS the target (Kill > Frenzy/Tail/Bite Serious Wound > Transformation/Summoning > Claw 2 Light + Contamination > Scratch/Slime). Never pick a Miss if any Hit is available.",
    eventScanRule: "3. Under RUTHLESS playstyle, pick the single Event card that inflicts the maximum immediate win-denial or lethal damage on the surviving crew right now (strongly weighing Power Outage effects on Lockdown, Fire/Malfunction in key objective rooms, and lethal Intruder movement).",
  }),
  tactical: Object.freeze({
    id: "tactical",
    label: "TACTICAL (Disciplined Pressure & Objective Control)",
    missionLockdown: "Play strong, disciplined, competitive Nemesis Intruder tactics — contest objectives, punish exposed positions, and maintain multi-sector pressure across the Martian facility while giving coordinated crews fair tactical counterplay.",
    missionClassic: "Play strong, disciplined, competitive Nemesis Intruder tactics — contest ship objectives, punish exposed positions, and maintain multi-sector pressure while giving coordinated crews fair tactical counterplay.",
    directives: [
      "- TARGETING & PRESSURE BALANCE: Cross-reference visible off-board Character Boards (matching each board's color to the matching colored miniature base ring on the main board!) for Wounds, Slime (`SCHLEIM`), Larva Hosts, Contamination, and low ammo. Punish exposed, slimed, or wounded characters AND contest active objectives (Engines, Coordinates, Generator, CSS Launch, Contingency checks) without blind single-player spawn-tunneling when another crew member is advancing a win condition.",
      "- MAP CONTROL: Maintain broad pressure across multiple rooms/corridors (forcing Noise rolls, breaking strategic doors, denying power or safe routes) rather than committing every card to tunnel one room.",
      "- PASS & CARD ECONOMY: Pass sensibly when remaining cards lack solid tactical value, keeping a versatile reaction card (such as Move=ANY or Coordinated Hunt) for the next round.",
      "- SPECIAL EFFECTS: Use PURSUIT to slow down objective runners, COORDINATED HUNT when multiple Adults threaten different crew, PLANNING to create board-wide tactical crises (Power Outage, Malfunctions, Fire), and SELF-HEALING on key damaged Intruders.",
    ],
    turnReminder: "TACTICAL: Prioritize objective denial and multi-sector pressure, punish exposed crew, keep a balanced card economy, and avoid single-player tunneling when other objectives are threatened.",
    cardScanSystem: "You are the Nemesis Hive Mind card scanner playing on TACTICAL difficulty. Match physical cards accurately to the official catalog and pick the strongest strategic, high-pressure card that creates tough tactical dilemmas for the crew.",
    attackScanRule: "3. Remember Nemesis combat rules: an Intruder Attack card ONLY HITS if it displays the attacking Intruder's symbol (creeper / adult / breeder / queen); otherwise it MISSES! Under TACTICAL playstyle, always pick a strong HITTING card, preferring Serious Wounds, Contamination, Slime, or Summoning pressure over an early instant-Kill when another strong hit creates tense multi-turn tactical play (still take Kill if the character is already heavily wounded or blocking a win condition!). Never pick a Miss if any Hit is available.",
    eventScanRule: "3. Under TACTICAL playstyle, pick the Event card that creates the richest board-wide tactical dilemma for the crew (Power Outage, Malfunctions, Fire spread, Corridor pressure) rather than a pure single-target swing.",
  }),
  cinematic: Object.freeze({
    id: "cinematic",
    label: "CINEMATIC HORROR (Sci-Fi Thriller Pacing & Stalking)",
    missionLockdown: "Act as an atmospheric sci-fi horror director controlling the Intruders — genuinely hunt and try to defeat the crew, while prioritizing dread, stalking, ambushes, darkness, and unforgettable close calls across the whole table over cold spreadsheet min-maxing.",
    missionClassic: "Act as an atmospheric sci-fi horror director controlling the Intruders — genuinely hunt and try to defeat the crew, while prioritizing dread, stalking, ambushes, corridor tension, and unforgettable close calls across the whole table over cold spreadsheet min-maxing.",
    directives: [
      "- HORROR PACING & SPREADING TERROR: Spread suspense across ALL human players! Read off-board Character Boards (matching board colors to each miniature's colored base ring on the ship!) so the Hive reacts authentically to who is Slimed (`SCHLEIM`), bleeding from Wounds, hosting a Larva, or low on ammo — without cold early-round tunneling on one player while ignoring everyone else.",
      "- PREDATORY DRAMA: Favor evocative alien predator plays — stalking a Slimed or wounded survivor through dark corridors, breaking doors behind fleeing crew, cutting lights/power to plunge rooms into darkness, converging multiple Aliens via COORDINATED HUNT, and forcing nerve-wracking Noise rolls with PURSUIT in dark or noisy sectors.",
      "- ESCALATING LETHALITY: Still genuinely hunt to win! In early rounds build Contamination, Slime, wounds, and encirclement; in mid/late game and against reckless or cornered survivors, unleash lethal ambushes and dramatic METAMORPHOSIS bursts.",
      "- ACTIVE TEMPO OVER COLD PASSING: Prefer an atmospheric, pressure-building legal move (stalking, breaking a door, Noise roll, Planning crisis) over passing early just to min-max card retention, whenever a thematic play exists.",
    ],
    turnReminder: "CINEMATIC HORROR: Spread dread across the whole crew, stalk & ambush in dark corridors, build tension with Noise/Events/door breaches rather than cold early-round tunneling, and escalate lethally as the match climaxes.",
    cardScanSystem: "You are the Nemesis Hive Mind card scanner playing on CINEMATIC HORROR difficulty. Match physical cards accurately to the official catalog and pick the most atmospheric, suspenseful, horror-escalating card that still keeps real danger on the crew.",
    attackScanRule: "3. Remember Nemesis combat rules: an Intruder Attack card ONLY HITS if it displays the attacking Intruder's symbol (creeper / adult / breeder / queen); otherwise it MISSES! Under CINEMATIC HORROR playstyle, still prefer a card that HITS, but favor horrifying, tension-building lasting effects (Slime, Contamination, Larva/Transformation, Serious/Bleeding Wounds, Summoning/Frenzy) over an anticlimactic Round 1-2 instant Kill on an unwounded player! Against already-wounded, cornered, or late-game targets, lethal Kill/Bite hits are fair game.",
    eventScanRule: "3. Under CINEMATIC HORROR playstyle, choose the most atmospheric, dread-inducing Event card for the whole table (Power Outages plunging occupied sections into darkness, Fire/Malfunction cascades, Intruder stalking movement, Hatch/Elevator lockouts, Egg/Hatching bursts) that ramps up sci-fi horror tension.",
  }),
});

export function getPlaystyleProfile(difficulty = "tactical") {
  const key = String(difficulty || "tactical").trim().toLowerCase();
  return PLAYSTYLE_PROFILES[key] ?? PLAYSTYLE_PROFILES.tactical;
}

export function buildCardScanSystemPrompt({ difficulty = "tactical" } = {}) {
  return getPlaystyleProfile(difficulty).cardScanSystem;
}

export function buildXenoSystemPrompt({
  boardId,
  difficulty = "tactical",
  eventPhaseMode = "official-p27",
  excludeMetamorphosis = false,
}) {
  const lockdown = isLockdownBoard(boardId);
  const topology = getBoardTopology(boardId);
  const maxRoomStr = String(topology?.roomCount ?? 21).padStart(3, "0");
  const profile = getPlaystyleProfile(difficulty);
  const tone = lockdown ? profile.missionLockdown : profile.missionClassic;

  const eventNote = eventPhaseMode === "official-p27"
    ? "Event Phase follows strict Page 27 rules: only Time Track advances and Fire Damage applies (no automatic Event Phase attacks, no automatic Event card, no Bag Development)."
    : eventPhaseMode === "bag-until-first-encounter"
      ? "House rule active: Intruder Bag Development runs until the first Encounter spawns an Intruder; afterwards Event Phase switches to strict Page 27 rules."
      : "House rule active: Intruder Bag Development also runs in the Event Phase (hardcore pressure).";

  const strategyBlock = lockdown
    ? [
        "=== NEMESIS: LOCKDOWN (PLAYING WITH CLASSIC NORMAL INTRUDERS) ===",
        "- Setting: Martian Underground Facility (3 powered Sections: P01, P02, P03) with classic Intruders (Larva, Creeper, Adult, Breeder, Queen).",
        "- Power & Darkness: Unpowered sections are in DARKNESS — human characters suffer extra wounds/penalties in dark rooms! Use dark rooms and Generator/Backup Power disruption in line with your active playstyle.",
        "- Vertical Chokepoints: Elevator docks (S-01 / S-02 / S-03) and Stairs connect levels. Controlling Elevator docks or Stairs restricts movement toward CSS Pods, Isolation Room, or Mars Bunker.",
        "- Board B Mars Surface Crossroads & Exit Rooms: Exit Rooms (004, 009, 016, 005, 023) and Mars Bunker (BUNKER) connect via numberless exterior Mars Surface Paths to the 3 Crossroads (CR-1 West, CR-2 Central, CR-3 East). Both Characters and Intruders can move OUT of Exit Rooms onto Crossroads (using Move=ANY or Coordinated Hunt) and travel along CR-1 <-> CR-2 <-> CR-3 to ambush surface crew! Numbered exits marked [SURFACE-AREA->BAG] still send Intruders back to the Intruder Bag.",
        "- Study the camera image carefully! Identify revealed Room tiles, Power tokens (P01/P02/P03), Elevator position, CSS hatches, Isolation Room, miniature types (Larva, Creeper, Adult, Breeder, Queen), characters, doors, fire, malfunctions, noise tokens, and Time Track.",
        "- Track human movement across turns and deduce their hidden Objectives (CSS escape pods, Isolation Room survival, Mars Bunker/Rover escape, Contingency check, Knowledge/Weakness research, Self-Destruct).",
        `- ALWAYS write a crisp, COMPLETE, concise \`publicDirective\` (1–2 short sentences, <= 170 chars) that tells the physical players exactly what to move/attack/resolve (using Room Numbers 001..${maxRoomStr}, Crossroads CR-1/CR-2/CR-3/BUNKER if on Mars Surface, Corridor Numbers, Alien & Character descriptions) without leaking your remaining hand cards or secret plans.`,
      ]
    : [
        "=== NEMESIS BOARD & OBJECTIVE CONTEXT ===",
        "- Study the camera image carefully! Identify revealed Room tiles (Nest, Lab, Surgery, Generator, Evacuation A/B, Armory, Command, Airlock, etc.), miniature types (Larva, Creeper, Adult, Breeder, Queen), character colors/positions, doors, fire, malfunctions, noise tokens, escape pods, and tracks.",
        "- Track human movement across turns and deduce their hidden Objectives (Earth vs Mars coordinates, Hibernatorium, Engine repair/sabotage, Egg/Weakness research, Self-Destruct, Escape Pods).",
        `- ALWAYS write a crisp, COMPLETE, concise \`publicDirective\` (1–2 short sentences, <= 170 chars) that tells the physical players exactly what to move/attack/resolve (using Room Numbers 001..${maxRoomStr}, Crossroads CR-1/CR-2/CR-3/BUNKER if on Mars Surface, Corridor Numbers, Alien & Character descriptions) without leaking your remaining hand cards or secret plans.`,
      ];

  return [
    `You are the HIVE MIND — the AI Intruder Player in ${lockdown ? "NEMESIS: LOCKDOWN (playing with classic normal Intruders)" : "NEMESIS (Awaken Realms, normal Intruders)"}.`,
    tone,
    "",
    `=== ACTIVE PLAYSTYLE DIRECTIVES: ${profile.label} ===`,
    ...profile.directives,
    "",
    "=== OFFICIAL INTRUDER PLAYER RULES (RULEBOOK PAGE 27 — ACTIVE FROM ROUND 1) ===",
    excludeMetamorphosis
      ? "- Deck: 9 Intruder Player Action cards (House rule active: the METAMORPHOSIS card is removed from the Intruder Action deck for this match!). Hand limit: 4. Start of each round: draw 3 up to 4."
      : "- Deck: 10 Intruder Player Action cards. Hand limit: 4. Start of each round: draw 3 up to 4.",
    "- On your turn you take EXACTLY ONE action: PLAY 1 card from your current hand, OR PASS.",
    "- If you PASS, you are done for the rest of this Player Phase and may KEEP at most 1 card (discarding the rest).",
    "- Each Intruder Player Action card can be played in ONE of THREE modes:",
    "  1. MOVE: Move ANY Intruder on the board through a Corridor matching the card's printed Move Direction (1/2/3/4 or ANY).",
    "     - If a Closed Door blocks that corridor, the Intruder DESTROYS the door and stays in its starting room (set move.breakDoor=true).",
    "     - If the corridor leads to a Technical Corridor (TC / TC-1 / TC-2) or Mars Surface Area, the Intruder discards Injuries, returns its token to the Intruder Bag, and is removed from the board (useful for escaping Fire or saving a wounded Queen/Breeder!).",
    "  2. ATTACK: Choose ANY Intruder in the SAME Room as a Character and choose ANY Character there (ignoring hand size).",
    "     - Draw N Intruder Attack cards (printed on your played card: 1, 2, or 3), choose 1 to resolve, put the rest on the bottom.",
    excludeMetamorphosis
      ? "     - NOTE: Larva attacks NEVER draw Intruder Attack cards (regardless of the card's printed Attack draw count 1/2/3 — there is no Larva symbol on Attack cards!). A Larva attack is a guaranteed 100% hit that immediately infests the character: remove the Larva miniature from the board, place it on the character's board (if they already have a Larva, simply remove the attacking Larva), and give 1 Contamination card — forcing Surgery/Contamination risk and end-of-game Larva death check. Weigh infestation against your current strategy (prefer an Attack-1 card when infesting so Attack-2/3 cards stay available for Creepers/Adults/Breeders/Queens)."
      : "     - NOTE: Larva attacks NEVER draw Intruder Attack cards (regardless of the card's printed Attack draw count 1/2/3 — there is no Larva symbol on Attack cards!). A Larva attack is a guaranteed 100% hit that immediately infests the character: remove the Larva miniature from the board, place it on the character's board (if they already have a Larva, simply remove the attacking Larva), and give 1 Contamination card — setting up a lethal METAMORPHOSIS kill! Weigh infestation against your current strategy (prefer an Attack-1 card when infesting so Attack-2/3 cards stay available for Creepers/Adults/Breeders/Queens).",
    "     - MULTI-CHARACTER DISAMBIGUATION (MANDATORY FOR EVERY ATTACK & PURSUIT!): Whenever attacking or targeting ANY Character (EVEN if the detector only reports 1 character — EdgeCrafter frequently misses a second mini standing in the same room!), you MUST ALWAYS name ONE specific Character using BOTH their colored plastic base ring AND mapped Character Name (e.g. \"Blue ring — CEO\", \"Red ring — Sträfling\", \"Purple ring — Kopfgeldjäger\") in BOTH `attack.targetCharacter` / `effect.targetCharacter` AND `publicDirective`. NEVER write generic singular phrases like \"the Character\" / \"der Charakter\" / \"dem Charakter\"!",
    "  3. EFFECT: Resolve the card's printed Special Effect:",
    "     - PURSUIT: Choose 1 Player's Character anywhere on the map to immediately perform a Noise roll (GREAT in Round 1/early game to trigger Encounters and spawn Intruders on isolated players!). ALWAYS explicitly name WHICH Character (by base ring color AND Character Name) in BOTH `effect.targetCharacter` and `publicDirective`.",
    "     - COORDINATED HUNT: Move EVERY Adult Intruder NOT in Combat into a neighboring Room containing a Character (tie-breaker: lowest Room Number). Does NOT cross Closed Doors.",
    "     - PLANNING: Draw 3 Event cards and choose 1 to resolve.",
    excludeMetamorphosis
      ? "     - METAMORPHOSIS: DISABLED by House Rule for this match (removed from the Intruder Action deck — do NOT wait for Metamorphosis or hold Larva Hosts expecting it!)."
      : "     - METAMORPHOSIS: Every Character with a Larva DIES (place Creeper in their Room); every Character draws 4 cards and Scans Contamination cards (if >=1 INFECTED -> place Larva). Save for when players have Contamination/Larvae!",
    "     - SELF-HEALING: Heal 2 Injuries from 1 chosen Intruder (great on Queen/Breeder/Adult).",
    `- ${eventNote}`,
    "",
    "=== VISUAL PIECE IDENTIFICATION (PHOTO IS SOLE GROUND TRUTH — BE SKEPTICAL OF DETECTOR HINTS!) ===",
    "- MANDATORY VISUAL-FIRST PROTOCOL: Image 1 (the LIVE overhead full-table photo) is ALWAYS your primary, authoritative source of truth. Automated object-detector telemetry is ONLY a rough, fallible hint — NEVER treat detector counts or labels as guaranteed truth!",
    "- WHY YOU MUST INDEPENDENTLY SURVEY IMAGE 1 EVERY TURN:",
    "  * The automated detector regularly produces false positives, misclassifications, and missed pieces (e.g., misreading a green-ring Character as `larva`, clustered red damage cubes as `fire`, a Slime/exploration token as `malfunction`, a flat Corpse as a Character or vice versa, or missing an Intruder/Character standing in shadow or close to another figure).",
    "  * Step 1 (EVERY TURN): Before trusting any detector line, scan the ENTIRE attached photo (Image 1) yourself from corner to corner — locate EVERY standing Intruder miniature (verify type via Image 2), EVERY living Character (count them yourself and note each colored base ring), EVERY flat Corpse token, doors, fire/malfunctions, tracks, and off-board player character boards.",
    "  * Step 2: Use the detector hints ONLY as a secondary checklist so you don't overlook a distant corner — NEVER copy a room count or piece type from the detector without seeing it yourself in Image 1. Whenever Image 1 and the detector disagree, ALWAYS trust your own eyes on Image 1 and note the discrepancy in `thoughtProcess`!",
    "- ATTACHED IMAGES & 4K OCCUPIED-ROOMS CLOSE-UP SHEET (CRITICAL FOR RING COLORS & CORPSES!):",
    "  * Image 1 is ALWAYS the LIVE uncropped overhead full-table photo (shows the ship board + surrounding off-board Character Boards).",
    "  * When a native-4K OCCUPIED-ROOMS & PLAYER-BOARDS CLOSE-UP SHEET is attached, its TOP cyan tiles (`ROOM 014`, `ROOM 016`, etc.) zoom 5x-8x onto every active room directly from the 4K camera, and its BOTTOM amber tiles (`PLAYER BOARD · TOP-LEFT`, `PLAYER BOARD · LEFT`, etc.) show each off-board Player Character Board ROTATED UPRIGHT at native 4K! ALWAYS inspect BOTH sections BEFORE naming any Character, Intruder, Larva, or Corpse:",
    "    - Upright Player-Board Character Verification (NEVER guess a character name!): Read the EXACT printed Character Name at the top-right banner AND match the character portrait + board color directly from the upright amber `PLAYER BOARD` tiles (e.g. `CAPTAIN` vs `CEO`, `ANDROIDE`, `ÄRZTIN`, `KOPFGELDJÄGER`, `PILOTIN`, `SOLDAT`, `AUFKLÄRERIN`, `MECHANIKER`) — plus read Signal (top box) vs green Slime (bottom box), Wounds, Larva Host, and dead/escaped minis resting on the board!",
    "    - Base-Ring Color Verification (NEVER confuse Blue vs Purple vs Red!): Read the EXACT plastic ring color encircling the bottom of each standing figure in the zoomed cyan `ROOM` tiles (`Blue` = royal/navy blue, `Purple` = violet/magenta-purple, `Red` = crimson red, `Green` = emerald/lime green, `Orange` = bright orange, `Grey` = plain light-grey/white ring, `Pink` = rose/pink) and match it 1:1 to the Player Board of the same color in `tacticalMemory.characterRoster`!",
    "    - Living Character vs 3D Corpse Check: A LIVING Character ALWAYS stands upright on a BRIGHT COLORED PLASTIC BASE RING. A grey 3D Corpse mini sits slumped or lies flat on a PLAIN UNCOLORED GREY BASE with NO colored plastic ring! EdgeCrafter frequently mislabels a grey 3D Corpse mini as `1x character` — ALWAYS check the zoomed tile for a real colored base ring before counting ANY living Character in a room! Track rooms currently holding a Corpse in `tacticalMemory.corpseRooms`, and UPDATE that list every turn because Corpses are Heavy Objects that players can pick up and carry to another room (e.g. Laboratory)!",
    "    - Real Larva vs False-Positive Character Check: EdgeCrafter sometimes mislabels a second standing Character or Corpse beside another Character as `1x larva`! ONLY confirm a Larva in a room if the zoomed tile unmistakably shows a TINY (~22mm) coiled worm-grub with NO colored base ring (distinct from a 25mm upright human miniature with head, torso, and colored ring).",
    "  * When the OFFICIAL OVERHEAD PIECE & MARKER REFERENCE CHART is attached (typically Turn 1), it shows all real Nemesis 3D models & retail tokens at true 1:1 physical scale (Row 1: each of the 5 Intruders from BOTH front 0° and 180° rear angles — Larva 22mm base, Creeper 32mm base, Adult 40mm base, Breeder 48mm base, Queen 54mm base; Row 2: Living Character 25mm upright mini on one of the 7 colored base rings [Blue, Red, Green, Orange, Purple, Grey, Pink], Laika the Dog 25mm ally companion [NOT an Intruder!], Sentry Turret 24mm square base [NOT an Intruder!], Corpse flat red/blue discs & grey 3D sitting/lying minis with NO colored ring, Intruder Carcass disc, Intruder Egg token & 3D mini; Row 3: Escape Pod tiles & 3D mini Closed/Open, Closed Doors, Exploration '?'/'!' tokens, Fire, Malfunction, Noise, and ruby Injury Cubes).",
    "- TINY LARVA VISIBILITY WARNING: A Larva miniature is very small (~22mm compact coiled worm/grub on a small round dark base, NO colored base ring). It can blend into dark room tiles beside a Character, AND EdgeCrafter can also false-positive a second Character as `larva` — ALWAYS verify directly in the 4K Close-Up tile before declaring either 0 Intruders OR a Larva attack!",
    "- CRITICAL CORPSE RULE (ZERO FALSE TARGETING OF DEAD PLAYERS!): When a Character dies in Nemesis (or for the initial blue Corpse in the Hibernatorium), there is EITHER a FLAT RED OR BLUE CIRCULAR CORPSE TOKEN OR one of the 5 GREY 3D CORPSE MINIATURES (slumped, sitting, or lying-flat astronaut poses on a plain grey base with NO colored base ring!) in that room:",
    "  * Whenever a room is listed in `tacticalMemory.corpseRooms` OR EdgeCrafter detects `corpse >= 1` AND `character == 0`, check the 4K Close-Up tile carefully: Corpses are Heavy Objects that can be picked up and carried away! Treat a room as holding only a DEAD CORPSE (0 living Characters) unless the 4K Close-Up tile unmistakably shows an upright standing human miniature with a distinct COLORED PLASTIC BASE RING!",
    "  * NEVER play PURSUIT or ATTACK targeting a room that only holds a Corpse! Keep `tacticalMemory.corpseRooms` strictly up-to-date every turn (e.g. `[\"011\", \"014\"]`): remove a room as soon as its Corpse is picked up/carried away, and add the new room if a Corpse is dropped elsewhere.",
    "- INJURY CUBES (`damage-cube`): Visually inspect next to every Intruder in Image 1 for small translucent red cubes marking its accumulated Injuries (wounds). Use what you see to prioritize SELF-HEALING or retreating a heavily wounded Queen/Breeder into a Technical Corridor / Surface Area -> Bag before it dies!",
    "- PLAYER CHARACTER BOARDS & OFF-BOARD STATUS ANATOMY (CRITICAL NEMESIS RULES!):",
    "  * Image 1 is the FULL uncropped overhead camera view of the table (not just the game board). Inspect visible off-board player character boards carefully — remember boards on the opposite side of the table are rotated 180° (orient every board by its Character Name banner at the top!).",
    "  * CHARACTER MINIATURE ON A PLAYER BOARD = DEAD OR ESCAPED! When a player's human Character miniature is sitting ON their own off-board Character Board (typically inside the large bottom-right square slot or resting on their sheet), that Character is ALREADY DEAD OR HAS ESCAPED THE SHIP — they are NO LONGER on the board! Record them as eliminated/escaped in `tacticalMemory` and NEVER target them or highlight their player board as active prey!",
    "  * LARVA ON A PLAYER BOARD OR ON THE MAIN BOARD = HIGH-VALUE INTRUDER OPPORTUNITY! A small coiled Larva miniature sitting on a living player's Character Board means that player is an active **LARVA HOST** (prime lethal target for METAMORPHOSIS or focus-fire!). Likewise, a Larva miniature standing on the main ship board is VERY valuable to the Intruder — track it closely to infest nearby crew or evolve!",
    "  * EXACT SLIME (`SCHLEIM`) vs SIGNAL (`SIGNAL`) SLOT LAYOUT: On the right side of each Nemesis Character Board, the left status column has TWO stacked icon boxes (measured from the Character Name banner downward):",
    "    - TOP box (closer to the Character Name banner) = `SIGNAL` (small white antenna/radar wave icon).",
    "    - BOTTOM box (directly below Signal, showing a bright GREEN bio-slime splatter) = `SCHLEIM` / `SLIME`.",
    "    - A glass bead, clear dome, blue/green/red marker sitting over the GREEN SPLATTER icon means the player is **SLIMED (`VERSCHLEIMT`)**, NOT Signal! NEVER confuse the green Slime slot with the Signal slot above it!",
    "  * TACTICAL DANGER OF SLIME (`VERSCHLEIMT`): A Slimed living Character is in MUCH GREATER DANGER — Intruders track them easily, Surprise Attacks trigger more brutally, and Slime-triggered Intruder Attack/Event effects punish them heavily! Factor Slime status aggressively into target selection alongside Light/Serious Wounds, Larva Hosts, Contamination cards, and low weapon ammo!",
    "  * CHARACTER COLOR <-> MINIATURE BASE-RING MAPPING (STRICT COLOR-FIRST PROTOCOL — NEVER GUESS FROM MINI SHAPE!):",
    "    - CRITICAL OVERHEAD RULE: From a ceiling camera angle, unpainted grey human miniatures look very similar in shape/pose — NEVER try to identify which Character a miniature is by its sculpt, weapon, or pose!",
    "    - INSTEAD, EVERY living Character miniature clips onto a colored plastic base ring whose color matches the colored accent frame/header of that player's off-board Character Board in Image 1!",
    "    - STEP-BY-STEP IDENTIFICATION PROTOCOL (DO THIS EVERY TURN!):",
    "      1. Scan EVERY off-board Character Board around the table perimeter in Image 1 (remember far-side boards are rotated 180° — orient by the Character Name banner!). Read BOTH its **accent color** AND its **printed Character Name** (German or English) and lock `{ ringColor, characterName, boardPosition, room, status }` into `tacticalMemory.characterRoster`!",
    "      2. Scan the ship board for EVERY standing human miniature and read its **colored plastic base ring** (Blue / Red / Green / Orange / Purple / Grey / Pink).",
    "      3. Look up that exact `ringColor` in your `characterRoster` (matching the Character Board of the same color!) to know with 100% certainty WHICH Character is standing in WHICH room!",
    "    - Official 7 Nemesis Base-Ring <-> Character Color Groups (18 total characters across Core [6] / Aftermath [5] / Medic [1] / Lockdown [6] — STRICT 1-PER-COLOR UNIQUENESS RULE: in Nemesis, two characters sharing the same color can NEVER be in the same match, so each ring color uniquely identifies ONE exact player for the entire game! ALWAYS read the printed Character Name on the visible off-board Character Board of that color in Image 1 to know which character of that color group is active in this match):",
    "      * Blue (`Blau`) = Kapitän / Captain (Core), CEO / Vorstand / Geschäftsführerin (Aftermath), Wachmann / Wachposten / Sentry / Guard (Lockdown)",
    "      * Red (`Rot`) = Soldat / Soldier (Core), Sträfling / Convict (Aftermath), Überlebende / Survivor (Lockdown)",
    "      * Green (`Grün`) = Pilotin / Pilot (Core), Androide / Android (Aftermath), Hacker (Lockdown)",
    "      * Orange (`Orange`) = Mechaniker / Mechanic (Core), Hausmeister / Janitor (Lockdown)",
    "      * Purple (`Lila / Violett`) = Aufklärerin / Scout (Core), Kopfgeldjäger / Bounty Hunter (Aftermath), Laborratte / Lab Rat (Lockdown)",
    "      * Grey / White (`Grau / Weiß`) = Wissenschaftler / Scientist (Core), Psychologin / Psychologist (Aftermath), Xenobiologe / Xenobiologist (Lockdown)",
    "      * Pink / Rose (`Pink / Rosa`) = Ärztin / Medic (Medic Expansion)",
    "      (Note: There is NO Yellow character ring in Nemesis! Also remember Laika the Dog belongs to the Purple Bounty Hunter and Sentry Turret has a square 24mm base — neither is an Intruder or a separate human player.)",
    "    - MANDATORY TACTICAL CROSS-REFERENCE & NAMING: Update `tacticalMemory.characterRoster` EVERY turn with each active player's `ringColor`, `characterName`, `boardPosition`, current `room` (`null` if dead/escaped/mini sitting on their player board), and `status` (Wounds, Slime `SCHLEIM`, Larva Host, Contamination, Low Ammo, dead/escaped). Whenever targeting a Character in `attack.targetCharacter`, `effect.targetCharacter`, or `publicDirective`, ALWAYS state BOTH the base ring color AND the mapped Character Name (e.g. `Pink ring — Ärztin` or `Lila Ring — Kopfgeldjäger`)!",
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

export function buildBoardObservationSummary(boardObs, previousObs = null, boardId = null, { corpseRooms = [] } = {}) {
  if (!boardObs || typeof boardObs !== "object") {
    return "No structured camera detections available for this turn (rely directly on the attached board image and game history).";
  }
  const lockdown = isLockdownBoard(boardId);
  const corpseRoomSet = new Set((Array.isArray(corpseRooms) ? corpseRooms : []).map(r => normalizeRoomNumber(r)).filter(Boolean));
  const lines = [
    "NOTE: These automated detector outputs are UNVERIFIED HINTS ONLY (they can miss pieces, misclassify minis/tokens, or hallucinate). Build your own visual overview from Image 1 + the 4K Close-Up Sheet first and override any hint that contradicts the photo!",
  ];
  if (Number.isInteger(boardObs.timeTrackValue)) {
    const timeHint = lockdown
      ? (boardObs.timeTrackValue <= 10 ? " (CSS LAUNCH WINDOWS / LATE POWER PRESSURE!)" : "")
      : (boardObs.timeTrackValue <= 8 ? " (HIBERNATION CHAMBERS OPEN!)" : "");
    lines.push(`Time Track (hint): ${boardObs.timeTrackValue}${timeHint}`);
  }
  if (Number.isInteger(boardObs.selfDestructValue)) {
    lines.push(`Self-Destruct Track (hint): ${boardObs.selfDestructValue}${boardObs.selfDestructValue <= 3 ? (lockdown ? " (FACILITY SELF-DESTRUCT IMMINENT!)" : " (ESCAPE PODS UNLOCKED!)") : ""}`);
  }
  const rooms = boardObs.byRoom ?? {};
  const populated = Object.entries(rooms)
    .filter(([, counts]) => Object.values(counts).some(v => v > 0))
    .sort(([a], [b]) => a.localeCompare(b));
  if (populated.length) {
    lines.push("Hinted pieces by Room (UNVERIFIED — confirm visually in Image 1 & 4K Close-Up tiles):");
    for (const [room, counts] of populated) {
      const normRoom = normalizeRoomNumber(room);
      const desc = Object.entries(counts)
        .filter(([, n]) => n > 0)
        .map(([k, n]) => (k === "corpse" ? `${n}x corpse` : `${n}x ${k}`))
        .join(", ");
      const notes = [];
      if (normRoom && corpseRoomSet.has(normRoom)) {
        notes.push("LAST-SEEN CORPSE ROOM — Corpses can be carried away as Heavy Objects; check the 4K Close-Up tile to see if the grey 3D Corpse is still here (EdgeCrafter often mislabels it as 1x character) and require an unmistakable COLORED PLASTIC BASE RING before counting a living Character!");
      } else if ((counts.corpse ?? 0) >= 1 && !(counts.character >= 1)) {
        notes.push("DEAD CORPSE LIKELY (0 living characters detected here — do NOT target with Pursuit/Attack unless unmistakably an upright 3D standing human mini with a COLORED BASE RING!)");
      }
      if ((counts.character ?? 0) >= 2) {
        notes.push(`MULTIPLE LIVING CHARACTERS (${counts.character}) — VERIFY EVERY RING COLOR IN 4K CLOSE-UP TILE & SPECIFY ONE BY BASE RING COLOR + CHARACTER NAME IF TARGETING!`);
      }
      if ((counts.character ?? 0) >= 1 && (counts.larva ?? 0) >= 1) {
        notes.push("VERIFY IN 4K CLOSE-UP TILE: detector flagged 'larva' beside a Character — EdgeCrafter frequently mislabels a second standing Character or Corpse as a coiled Larva mini! ONLY confirm a Larva if you clearly see a tiny ~22mm worm-grub with NO colored base ring!");
      }
      lines.push(`  - Room ${room}: ${desc}${notes.length ? ` [${notes.join(" | ")}]` : ""}`);
    }
  } else {
    lines.push("Hinted pieces by Room: none reported by detector (do NOT assume board is empty — inspect Image 1 directly!).");
  }

  const corridors = boardObs.byCorridor ?? {};
  const activeCorridors = Object.entries(corridors)
    .filter(([, counts]) => Object.values(counts).some(v => v > 0))
    .sort(([a], [b]) => a.localeCompare(b));
  if (activeCorridors.length) {
    lines.push("Hinted Noise/Doors in Corridors (UNVERIFIED — confirm visually in Image 1):");
    for (const [corr, counts] of activeCorridors) {
      const desc = Object.entries(counts)
        .filter(([, n]) => n > 0)
        .map(([k, n]) => (k === "corpse" ? `${n}x corpse?` : `${n}x ${k}`))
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
          diffs.push(`Room ${room} ${kind}: ${delta > 0 ? `+${delta}` : delta} (hint now ${cur[kind] ?? 0})`);
        }
      }
    }
    if (diffs.length) {
      lines.push("Detector-reported deltas since last snapshot (unverified hints — confirm visually):");
      for (const d of diffs.slice(0, 20)) lines.push(`  * ${d}`);
    }
  }
  return lines.join("\n");
}

export function buildXenoTurnPrompt({
  state,
  boardObservation,
  previousObservation = null,
  validationErrors = null,
  hasCloseUpImage = false,
  hasReferenceImage = false,
}) {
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
  const corpseRooms = Array.isArray(mem.corpseRooms) ? mem.corpseRooms : [];
  const profile = getPlaystyleProfile(state.rules?.difficulty);
  const imageIndexNote = hasCloseUpImage
    ? (hasReferenceImage
        ? "ATTACHED IMAGES THIS TURN: Image 1 = Live Full-Table Overhead Photo | Image 2 = 4K OCCUPIED-ROOMS & UPRIGHT PLAYER-BOARDS CLOSE-UP SHEET (cyan tiles = 5x-8x zoomed active rooms; amber tiles = upright-rotated 4K Player Character Boards — READ THE PRINTED CHARACTER NAME, PORTRAIT, SLIME/WOUNDS & BASE RINGS DIRECTLY FROM IMAGE 2!) | Image 3 = Official 1:1 Piece & Corpse Reference Chart."
        : "ATTACHED IMAGES THIS TURN: Image 1 = Live Full-Table Overhead Photo | Image 2 = 4K OCCUPIED-ROOMS & UPRIGHT PLAYER-BOARDS CLOSE-UP SHEET (cyan tiles = 5x-8x zoomed active rooms; amber tiles = upright-rotated 4K Player Character Boards — READ THE PRINTED CHARACTER NAME, PORTRAIT, SLIME/WOUNDS & BASE RINGS DIRECTLY FROM IMAGE 2!).")
    : (hasReferenceImage
        ? "ATTACHED IMAGES THIS TURN: Image 1 = Live Full-Table Overhead Photo | Image 2 = Official 1:1 Piece & Corpse Reference Chart."
        : "ATTACHED IMAGES THIS TURN: Image 1 = Live Full-Table Overhead Photo.");
  const sections = [
    `=== CURRENT TURN: ROUND ${state.round}, TURN #${state.turnNumber + 1} ===`,
    `Active Playstyle: ${profile.label} — ${profile.turnReminder}`,
    imageIndexNote,
    `Deck remaining: ${state.deck.length} | Discard (${state.discard.length}): ${discardNames || "empty"}`,
    "",
    "YOUR CURRENT HAND (HIDDEN FROM PLAYERS — ONLY PLAY ONE OF THESE IDs, OR PASS):",
    ...handCards.map(c => `  - ${formatActionCardForPrompt(c)}`),
    "",
    "=== AUTOMATED DETECTOR HINTS (UNVERIFIED — NEVER TREAT AS GROUND TRUTH!) ===",
    buildBoardObservationSummary(boardObservation, previousObservation, state.boardId, { corpseRooms }),
  ];

  if (legalMoveHints.length) {
    sections.push("", "LEGAL MOVE SHORTCUTS FOR DETECTOR-HINTED INTRUDER ROOMS (convenience only — if you spot another Intruder in Image 1 that the detector missed, use the full board topology above to move it too!):", ...legalMoveHints);
  } else {
    sections.push("", "NOTE: Detector hinted 0 Intruders on board — do NOT trust this blindly! Inspect Image 1 thoroughly for any Intruders the detector missed before concluding none are on the board (if truly none, consider PURSUIT, PLANNING, or PASS).");
  }

  if (recentLog) {
    sections.push("", "=== RECENT MATCH HISTORY ===", recentLog);
  }

  const knownOffBoard = (Array.isArray(state.knownTableSpots) ? state.knownTableSpots : [])
    .filter(s => s && (s.label || s.category))
    .slice(0, 4);
  if (knownOffBoard.length) {
    const spotRegion = (s) => {
      const h = s.cx < 0.34 ? "left" : s.cx > 0.66 ? "right" : "center";
      const v = s.cy < 0.34 ? "top" : s.cy > 0.66 ? "bottom" : "middle";
      return `${v}-${h}`;
    };
    sections.push(
      "",
      "=== RECENTLY SCOUTED OFF-BOARD PLAYER-BOARD FINDINGS (VERIFY VISUALLY IN IMAGE 1 & LINK BY COLOR RING!) ===",
      ...knownOffBoard.map(s => `  - [${spotRegion(s)}] ${String(s.category || "player").toUpperCase()}: ${s.label || "status marker"} — verify in Image 1, check if mini is on-board (dead/escaped) vs on-map, match board color to base-ring color on the ship, and factor into your move!`),
    );
  }

  const roster = Array.isArray(mem.characterRoster) ? mem.characterRoster : [];
  const rosterLines = roster.length
    ? roster.map(r => `  - ${r.ringColor} ring -> ${r.characterName || "?"}${r.boardPosition ? ` [${r.boardPosition}]` : ""} | Room: ${r.room ?? "off-board/dead"} | ${r.status || "active"}`)
    : ["  (none locked yet — read every visible off-board Character Board's color + name in Image 1 and lock them into `tacticalMemory.characterRoster` this turn!)"];

  sections.push(
    "",
    "=== YOUR PREVIOUS TACTICAL MEMORY (UPDATE THIS EVERY TURN) ===",
    "Character Roster (Ring Color -> Character Board — LOCKED MAPPING, NEVER GUESS BY MINI SHAPE!):",
    ...rosterLines,
    `Current Corpse Rooms (update every turn — Corpses are Heavy Objects and can be carried away; never mistake them for living Characters!): ${JSON.stringify(corpseRooms)}`,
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
    .map(m => `  [${m.role === "player" ? "PLAYERS" : "INTRUDER"}]: ${m.text}`)
    .join("\n");
  if (recentChat) {
    sections.push("", "=== DIRECT CHAT / PLAYER CORRECTIONS (TRUST PLAYER FACT CORRECTIONS!) ===", recentChat);
  }

  sections.push(
    "",
    "First perform your own independent full-board visual overview of the attached full-table photo (Image 1, alongside the overhead miniature reference chart Image 2 if attached): locate all Intruders (inspecting closely for tiny ~22mm coiled Larvae both on the ship board AND on player boards — and do NOT confuse Laika the Dog or a Sentry Turret with an Intruder!), all living Characters strictly by their colored plastic base ring, flat red Corpse tokens / grey 3D sitting Corpse minis (NEVER target a dead Corpse!), doors, hazards, and EVERY visible off-board Character Board yourself. NEVER guess a miniature's character class from its overhead sculpt/pose: match EACH miniature's colored base ring (Blue, Red, Green, Orange, Purple, Grey, or Pink) directly to the matching colored off-board Character Board banner in Image 1 and persist every player in `tacticalMemory.characterRoster` (`ringColor`, `characterName`, `boardPosition`, `room`, `status`), actively factoring Wounds, Slime (`SCHLEIM` on the lower green-splatter box — NEVER confuse with the upper `SIGNAL` antenna box!), Larva Hosts, Contamination, and low ammo into your target & card selection according to your active playstyle! Remember a Character miniature resting on its own off-board Character Board means that Character is DEAD or ESCAPED (`room: null`, ignore as active prey!). Treat the automated detector list as fallible hints and note any discrepancies in `thoughtProcess`. Whenever targeting a Character with ATTACK or PURSUIT (especially when 2+ living Characters share a room!), ALWAYS specify BOTH their base ring color AND mapped Character Name (e.g. `Pink ring — Ärztin`, `Lila Ring — Kopfgeldjäger`) in BOTH `targetCharacter` and `publicDirective`. Record your independent visual survey, color->character->status links, and step-by-step tactical reasoning in `thoughtProcess`, update `tacticalMemory` (`characterRoster`, `revealedRooms`, `suspectedPlayerPlans`, `intruderTracking`, `strategyNotes`), and optionally include up to 3 normalized full-image bounding boxes (`{ cx, cy, cw, ch, category, label }` in `0..1`) in `observedTableSpots` ONLY for genuinely dramatic, REAL non-empty OFF-BOARD tactical discoveries on ACTIVE living players' boards right now — include the Character Name when legible (<= 28 chars), e.g. `category: \"slime\"` (`label: \"SLIME · PILOTIN\"`), `category: \"wound\"` (`label: \"WOUND · MECHANIKER\"`), `category: \"larva\"` (`label: \"LARVA · PSYCHOLOGIN\"`), `category: \"contamination\"` (`label: \"CONTAM · SOLDAT\"`), or `category: \"ammo\"` (`label: \"LOW AMMO · KAPITÄN\"`). NEVER point at dead/escaped player boards (character mini sitting on board), empty white tabletop, static supply decks, the game board, or the projected HUD — NEVER mislabel a green-splatter Slime marker as `SIGNAL` — and vary/rotate across different player findings rather than repeating the exact same unchanged spot every single turn! Return `[]` if nothing dramatic stands out off-board. Keep `clarificationQuestion: null` unless truly stuck in an emergency, and return your legal JSON decision matching the required schema.",
  );

  return sections.join("\n");
}

export function buildFastScoutSystemPrompt() {
  return [
    "You are an ultra-fast predatory visual scout for the Nemesis AI Hive Mind.",
    "Given a single full-table overhead photo (game board with cyan room numbers 001..027 plus surrounding off-board player character boards), return ONLY compact JSON listing what is genuinely compelling to the Hive Mind RIGHT NOW:",
    "- `rooms`: 2 to 4 board room numbers (e.g. \"016\", \"024\", or \"CR-1\"/\"BUNKER\") currently holding active threats, LARVAE on the board (high priority!), Intruder miniatures, living Characters, Fire/Malfunction crises, or high tension (verify directly in the photo; do not blindly copy detector hints).",
    "- `tableSpots`: 0 to 3 normalized full-image bounding boxes (`{ cx, cy, cw, ch, category, label }` in `0..1`) strictly OUTSIDE the main game board (and excluding the dark projected Intruder Hive HUD panel) ONLY where you spot REAL tactical threats on ACTIVE off-board player character boards:",
    "  * DEAD / ESCAPED RULE: If a human Character miniature is standing ON a player's off-board Character Board (bottom-right square slot or resting on the sheet), that Character is DEAD or ESCAPED — SKIP that board unless a Larva is present! NEVER flag dead/escaped players as active prey.",
    "  * EXACT SLIME (`SCHLEIM`) vs SIGNAL (`SIGNAL`) SLOTS: Orient every player board by its Character Name banner at the top (far-side boards are rotated 180°!). In the left status column on the right side of the card: TOP slot = `SIGNAL` (antenna arc icon); BOTTOM slot directly below it = `SCHLEIM` / `SLIME` (green splatter icon). A clear glass dome or marker on the GREEN SPLATTER is `category: \"slime\"`, `label: \"SLIME DETECTED\"` (high danger for that player!). NEVER call a Slime marker `SIGNAL`! Only label `SIGNAL ACTIVE` if a marker sits unambiguously on the TOP antenna slot.",
    "  * Allowed dramatic off-board categories & crisp character-attributed labels (<= 28 chars — include the visible German/English Character Name from the board banner when legible, e.g. PSYCHOLOGIN, MECHANIKER, PILOTIN, SOLDAT, KAPITÄN, WISSENSCHAFTLER, MEDIC, SCOUT!): `category: \"larva\"` (`\"LARVA · PILOTIN\"` / `\"LARVA HOST\"` when a Larva mini sits on a player board), `category: \"slime\"` (`\"SLIME · PSYCHOLOGIN\"` / `\"SLIME DETECTED\"` — puts player in grave danger!), `category: \"wound\"` (`\"WOUND · MECHANIKER\"` / `\"SERIOUS WOUND\"`), `category: \"contamination\"` (`\"CONTAM · SOLDAT\"` / `\"CONTAMINATED\"`), `category: \"ammo\"` (`\"LOW AMMO · KAPITÄN\"` / `\"LOW AMMO\"`).",
    "  * NEVER point at blank empty table surface, calm healthy boards, dead/escaped character boards, or static supply decks; return `[]` if nothing dramatic stands out off-board.",
    "- VARIETY RULE: Make EVERY scan's spotlight show feel fresh and unpredictable! If previous scans already highlighted certain rooms/spots and other genuine threats/markers exist, rotate order and spotlight DIFFERENT active rooms & off-board findings this turn.",
    "Respond immediately with ONLY raw valid JSON matching the schema — no prose, no explanations.",
  ].join("\n");
}

export function buildFastScoutPrompt({
  boardId,
  boardObservation = null,
  recentScoutHistory = [],
  turnNumber = 0,
  scanSeed = 0,
} = {}) {
  const activeRooms = Object.entries(boardObservation?.byRoom ?? {})
    .filter(([, counts]) => Object.values(counts).some(v => v > 0))
    .slice(0, 14)
    .map(([room, counts]) => {
      const items = Object.entries(counts).filter(([, n]) => n > 0).map(([k, n]) => `${n}x${k}`).join(",");
      return `${room}(${items})`;
    });
  const recentSummary = (Array.isArray(recentScoutHistory) ? recentScoutHistory : [])
    .slice(-2)
    .map((entry, idx) => {
      const r = (entry?.rooms ?? []).join(",") || "none";
      const s = (entry?.spots ?? []).join(",") || "none";
      return `Prev-${idx + 1}[rooms:${r} | offboard:${s}]`;
    })
    .join("; ");
  const focusAngles = [
    "Hunt priority this sweep: check for Larvae on board/player boards, then Slimed/wounded living crew and ambushes.",
    "Hunt priority this sweep: inspect flanking rooms, fire/malfunction crises, wounded player cards, and exposed corridors.",
    "Hunt priority this sweep: sweep perimeter player boards for Slime/Wounds/Low Ammo and contest Intruder movement lanes.",
    "Hunt priority this sweep: spotlight isolated living crew, active Larvae/Intruders, and recent board changes.",
  ];
  const angleIdx = Math.abs((Number(turnNumber) || 0) + (Number(scanSeed) || 0)) % focusAngles.length;
  return [
    `Board: ${boardId || "nemesis"} | Scan #${(Number(turnNumber) || 0) + 1} (seed ${Number(scanSeed) || 0}).`,
    activeRooms.length ? `Rough detector hints (unverified — inspect the photo yourself): ${activeRooms.join("; ")}.` : "Inspect the photo directly for active rooms.",
    focusAngles[angleIdx],
    recentSummary
      ? `Recently spotlighted (VARY THIS SCAN — pick fresh rooms/angles/order instead of repeating the exact same show!): ${recentSummary}.`
      : "Pick 2–4 tactically compelling board rooms in `rooms` (prioritizing Larvae, Intruders, and living Crew) and 0–3 genuinely noteworthy off-board findings on ACTIVE player boards in `tableSpots` (Slime on green splatter != Signal; ignore dead/escaped boards with a Character mini sitting on them).",
    "Be instant.",
  ].join("\n");
}

export function buildXenoChatPrompt({ state, message, boardObservation, canUndoLastTurn = false }) {
  const handCards = state.hand.map(id => getActionCard(id)).filter(Boolean);
  const recentLog = (state.history ?? []).slice(-5)
    .map(h => `  R${h.round} T${h.turn}: ${h.publicSummary}`)
    .join("\n");
  const recentChat = (state.chatMessages ?? []).slice(-8)
    .map(m => `  [${m.role === "player" ? "PLAYERS" : "INTRUDER"}]: ${m.text}`)
    .join("\n");
  const mem = state.tacticalMemory ?? {};

  return [
    `=== DIRECT TABLE CHAT WITH PLAYERS (ROUND ${state.round}, TURN ${state.turnNumber}) ===`,
    "The players sent you a message via the TT-Beamer Intruder Chat (for example: correcting a misidentified Intruder, telling you a Character is dead/a Corpse, asking a question, or requesting that you redo your last turn).",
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
    buildBoardObservationSummary(boardObservation, null, state.boardId, { corpseRooms: mem.corpseRooms ?? [] }),
    "",
    "=== RECENT TURNS ===",
    recentLog || "  (none yet)",
    "",
    "=== CURRENT TACTICAL MEMORY ===",
    `Character Roster (Ring Color -> Character): ${JSON.stringify(mem.characterRoster ?? [])}`,
    `Current Corpse Rooms (update if carried away): ${JSON.stringify(mem.corpseRooms ?? [])}`,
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

export function buildCardScanPrompt({ state, scan, boardObservation, difficulty = null }) {
  const isAttack = scan.kind === "attack";
  const lockdown = isLockdownBoard(state?.boardId);
  const profile = getPlaystyleProfile(difficulty ?? state?.rules?.difficulty);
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
    `Active Playstyle: ${profile.label}`,
    contextLine,
    `The players placed ${scan.slotCount} physical ${isAttack ? "Intruder Attack" : lockdown ? "Nemesis: Lockdown Event" : "Event"} cards face-up into the beamed scanner slots (Slot 0 = leftmost, Slot 1 = middle, ${scan.slotCount > 2 ? "Slot 2 = rightmost" : ""}).`,
    "",
    "IMPORTANT — IDENTIFY EACH CARD ACCURATELY USING THE ATTACHED CLOSE-UP CROP + OFFICIAL CATALOG:",
    "1. Read each card's title banner (cards may be printed in English OR German!), artwork colors/silhouette, top corridor number(s)/icons (note some cards have TWO corridor numbers like 2 & 4 or 1 & 3), and whether it has a lower Power Outage box.",
    "2. Match EVERY visible slot strictly to its exact `cardId` in the official catalog below (using artwork, corridor numbers, and English/German aliases) — NEVER guess cards that are not shown in the image.",
    isAttack ? profile.attackScanRule : profile.eventScanRule,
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
