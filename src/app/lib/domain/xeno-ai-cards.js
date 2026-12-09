// Official Nemesis (Base Game — Normal Intruders / Xenos) card catalogs extracted
// from Tabletop Simulator mod 1265009992 (300 DPI EN sheets).
//
// All 3 decks are included:
// 1. 10 Intruder Player Action cards ("Play as the Intruders", rulebook p. 27)
// 2. 20 Intruder Attack cards (used by Attack actions & camera card-scanner lookup)
// 3. 20 Event cards (used by Planning special effect & camera card-scanner lookup)

export const CARD_BASE_PATH = "/resources/xeno-ai/cards";

// Exact normalized vertical section rects on Intruder Player Action card artwork (450x628).
// Measured per Awaken Realms card layout template (short effect vs Coordinated Hunt vs Metamorphosis).
export const ACTION_CARD_SECTION_BOUNDS = Object.freeze({
  default: Object.freeze({
    move:   Object.freeze({ x: 0.04, y: 0.35,  w: 0.92, h: 0.145 }),
    attack: Object.freeze({ x: 0.04, y: 0.495, w: 0.92, h: 0.105 }),
    effect: Object.freeze({ x: 0.04, y: 0.60,  w: 0.92, h: 0.28  }),
  }),
  coordinated_hunt: Object.freeze({
    move:   Object.freeze({ x: 0.04, y: 0.20,  w: 0.92, h: 0.145 }),
    attack: Object.freeze({ x: 0.04, y: 0.345, w: 0.92, h: 0.105 }),
    effect: Object.freeze({ x: 0.04, y: 0.45,  w: 0.92, h: 0.43  }),
  }),
  metamorphosis: Object.freeze({
    move:   Object.freeze({ x: 0.04, y: 0.135, w: 0.92, h: 0.145 }),
    attack: Object.freeze({ x: 0.04, y: 0.28,  w: 0.92, h: 0.105 }),
    effect: Object.freeze({ x: 0.04, y: 0.385, w: 0.92, h: 0.49  }),
  }),
});

export function getActionCardSectionBounds(card, mode) {
  const layout = ACTION_CARD_SECTION_BOUNDS[card?.specialEffectId] ?? ACTION_CARD_SECTION_BOUNDS.default;
  return layout[mode] ?? null;
}

export const INTRUDER_ACTION_CARDS = Object.freeze([
  Object.freeze({
    id: "action-01",
    index: 1,
    moveDirection: "ANY",
    attackDrawCount: 3,
    specialEffectId: "pursuit",
    specialEffectName: "PURSUIT",
    specialEffectText: "1 chosen Player's Character performs Noise roll.",
    imageRef: `${CARD_BASE_PATH}/en/action/action-01.jpg`,
  }),
  Object.freeze({
    id: "action-02",
    index: 2,
    moveDirection: 1,
    attackDrawCount: 2,
    specialEffectId: "pursuit",
    specialEffectName: "PURSUIT",
    specialEffectText: "1 chosen Player's Character performs Noise roll.",
    imageRef: `${CARD_BASE_PATH}/en/action/action-02.jpg`,
  }),
  Object.freeze({
    id: "action-03",
    index: 3,
    moveDirection: 2,
    attackDrawCount: 2,
    specialEffectId: "pursuit",
    specialEffectName: "PURSUIT",
    specialEffectText: "1 chosen Player's Character performs Noise roll.",
    imageRef: `${CARD_BASE_PATH}/en/action/action-03.jpg`,
  }),
  Object.freeze({
    id: "action-04",
    index: 4,
    moveDirection: 3,
    attackDrawCount: 2,
    specialEffectId: "pursuit",
    specialEffectName: "PURSUIT",
    specialEffectText: "1 chosen Player's Character performs Noise roll.",
    imageRef: `${CARD_BASE_PATH}/en/action/action-04.jpg`,
  }),
  Object.freeze({
    id: "action-05",
    index: 5,
    moveDirection: 3,
    attackDrawCount: 1,
    specialEffectId: "coordinated_hunt",
    specialEffectName: "COORDINATED HUNT",
    specialEffectText:
      "Move every Adult Intruder not in Combat to any neighboring Room with a Character. If there are several possible Rooms to choose from, it goes to the Room with the lowest Room Number.",
    imageRef: `${CARD_BASE_PATH}/en/action/action-05.jpg`,
  }),
  Object.freeze({
    id: "action-06",
    index: 6,
    moveDirection: 4,
    attackDrawCount: 1,
    specialEffectId: "coordinated_hunt",
    specialEffectName: "COORDINATED HUNT",
    specialEffectText:
      "Move every Adult Intruder not in Combat to any neighboring Room with a Character. If there are several possible Rooms to choose from, it goes to the Room with the lowest Room Number.",
    imageRef: `${CARD_BASE_PATH}/en/action/action-06.jpg`,
  }),
  Object.freeze({
    id: "action-07",
    index: 7,
    moveDirection: "ANY",
    attackDrawCount: 1,
    specialEffectId: "planning",
    specialEffectName: "PLANNING",
    specialEffectText: "Draw 3 Event cards, choose 1 to resolve.",
    imageRef: `${CARD_BASE_PATH}/en/action/action-07.jpg`,
  }),
  Object.freeze({
    id: "action-08",
    index: 8,
    moveDirection: 4,
    attackDrawCount: 1,
    specialEffectId: "planning",
    specialEffectName: "PLANNING",
    specialEffectText: "Draw 3 Event cards, choose 1 to resolve.",
    imageRef: `${CARD_BASE_PATH}/en/action/action-08.jpg`,
  }),
  Object.freeze({
    id: "action-09",
    index: 9,
    moveDirection: 1,
    attackDrawCount: 1,
    specialEffectId: "metamorphosis",
    specialEffectName: "METAMORPHOSIS",
    specialEffectText:
      "Characters with Larva die (place a Creeper in this Room). Every Character draws 4 cards from his deck and Scans all drawn Contamination cards. If they have at least 1 INFECTED card, put a Larva on their Character board. Discard drawn cards.",
    imageRef: `${CARD_BASE_PATH}/en/action/action-09.jpg`,
  }),
  Object.freeze({
    id: "action-10",
    index: 10,
    moveDirection: 2,
    attackDrawCount: 1,
    specialEffectId: "self_healing",
    specialEffectName: "SELF-HEALING",
    specialEffectText: "Heal 2 Injuries from 1 chosen Intruder.",
    imageRef: `${CARD_BASE_PATH}/en/action/action-10.jpg`,
  }),
]);

export const INTRUDER_ACTION_CARD_BACK = `${CARD_BASE_PATH}/en/action/back.jpg`;
export const INTRUDER_ATTACK_CARD_BACK = `${CARD_BASE_PATH}/en/attack/back.jpg`;
export const EVENT_CARD_BACK = `${CARD_BASE_PATH}/en/event/back.jpg`;

// Intruder symbols on Attack & Event cards:
// "creeper" (crescent/C), "adult" (S-swirl), "breeder" (3-arm spiral), "queen" (4-arm swirl)
export const INTRUDER_ATTACK_CARDS = Object.freeze([
  // Row 0 (cols 0..9) of 10x2 TTS sheet id:78
  Object.freeze({
    id: "attack-01",
    name: "SCRATCH",
    hp: 2,
    symbols: Object.freeze(["creeper", "adult", "breeder", "queen"]),
    text: "The Character suffers 1 Light Wound and gets 1 Contamination Card.",
    visualCue: "Dark blue/grey standing alien facing left-to-right with long glowing crimson claws on right; blood-splatter '2' top-left.",
    imageRef: `${CARD_BASE_PATH}/en/attack/attack-01.jpg`,
  }),
  Object.freeze({
    id: "attack-02",
    name: "SCRATCH",
    hp: 3,
    symbols: Object.freeze(["creeper", "adult", "breeder", "queen"]),
    text: "The Character suffers 1 Light Wound and gets 1 Contamination Card.",
    visualCue: "Dark blue/grey standing alien with glowing crimson claws; blood-splatter '3' top-left.",
    imageRef: `${CARD_BASE_PATH}/en/attack/attack-02.jpg`,
  }),
  Object.freeze({
    id: "attack-03",
    name: "SCRATCH",
    hp: 5,
    symbols: Object.freeze(["creeper", "adult", "breeder", "queen"]),
    text: "The Character suffers 1 Light Wound and gets 1 Contamination Card.",
    visualCue: "Dark blue/grey standing alien with glowing crimson claws; blood-splatter '5' top-left.",
    imageRef: `${CARD_BASE_PATH}/en/attack/attack-03.jpg`,
  }),
  Object.freeze({
    id: "attack-04",
    name: "SCRATCH",
    hp: 6,
    symbols: Object.freeze(["creeper", "adult", "breeder", "queen"]),
    text: "The Character suffers 1 Light Wound and gets 1 Contamination Card.",
    visualCue: "Dark blue/grey standing alien with glowing crimson claws; blood-splatter '6' top-left.",
    imageRef: `${CARD_BASE_PATH}/en/attack/attack-04.jpg`,
  }),
  Object.freeze({
    id: "attack-05",
    name: "CLAW ATTACK",
    hp: 3,
    symbols: Object.freeze(["adult", "breeder", "queen"]),
    text: "The Character suffers 2 Light Wounds and gets 1 Contamination Card.",
    visualCue: "Purple/magenta and cyan close-up of slashing multi-clawed alien; '3' top-left.",
    imageRef: `${CARD_BASE_PATH}/en/attack/attack-05.jpg`,
  }),
  Object.freeze({
    id: "attack-06",
    name: "CLAW ATTACK",
    hp: 5,
    symbols: Object.freeze(["adult", "breeder", "queen"]),
    text: "The Character suffers 2 Light Wounds and gets 1 Contamination Card.",
    visualCue: "Purple/magenta and cyan close-up of slashing multi-clawed alien; '5' top-left.",
    imageRef: `${CARD_BASE_PATH}/en/attack/attack-06.jpg`,
  }),
  Object.freeze({
    id: "attack-07",
    name: "CLAW ATTACK",
    hp: 4,
    symbols: Object.freeze(["adult", "breeder", "queen"]),
    text: "The Character suffers 2 Light Wounds and gets 1 Contamination Card.",
    visualCue: "Purple/magenta and cyan close-up of slashing multi-clawed alien; '4' top-left.",
    imageRef: `${CARD_BASE_PATH}/en/attack/attack-07.jpg`,
  }),
  Object.freeze({
    id: "attack-08",
    name: "CLAW ATTACK",
    hp: "retreat",
    symbols: Object.freeze(["adult", "breeder", "queen"]),
    text: "The Character suffers 2 Light Wounds and gets 1 Contamination Card.",
    visualCue: "Purple/magenta and cyan slashing alien; white Retreat arrow icon top-left.",
    imageRef: `${CARD_BASE_PATH}/en/attack/attack-08.jpg`,
  }),
  Object.freeze({
    id: "attack-09",
    name: "BITE",
    hp: 4,
    symbols: Object.freeze(["adult", "breeder", "queen"]),
    text: "If the Character has 2 Serious Wounds, they die. If not, they suffer 1 Serious Wound.",
    visualCue: "Frontal close-up of pale bloody jaws with red fangs; '4' top-left.",
    imageRef: `${CARD_BASE_PATH}/en/attack/attack-09.jpg`,
  }),
  Object.freeze({
    id: "attack-10",
    name: "BITE",
    hp: 4,
    symbols: Object.freeze(["adult", "breeder", "queen"]),
    text: "If the Character has 2 Serious Wounds, they die. If not, they suffer 1 Serious Wound.",
    visualCue: "Frontal close-up of pale bloody jaws with red fangs; '4' top-left.",
    imageRef: `${CARD_BASE_PATH}/en/attack/attack-10.jpg`,
  }),
  // Row 1 (cols 0..9)
  Object.freeze({
    id: "attack-11",
    name: "BITE",
    hp: "retreat",
    symbols: Object.freeze(["adult", "breeder", "queen"]),
    text: "If the Character has 2 Serious Wounds, they die. If not, they suffer 1 Serious Wound.",
    visualCue: "Frontal close-up of pale bloody jaws with red fangs; white Retreat arrow top-left.",
    imageRef: `${CARD_BASE_PATH}/en/attack/attack-11.jpg`,
  }),
  Object.freeze({
    id: "attack-12",
    name: "BITE",
    hp: 6,
    symbols: Object.freeze(["adult", "breeder", "queen"]),
    text: "If the Character has 2 Serious Wounds, they die. If not, they suffer 1 Serious Wound.",
    visualCue: "Frontal close-up of pale bloody jaws with red fangs; '6' top-left.",
    imageRef: `${CARD_BASE_PATH}/en/attack/attack-12.jpg`,
  }),
  Object.freeze({
    id: "attack-13",
    name: "SLIME",
    hp: 5,
    symbols: Object.freeze(["creeper", "adult", "breeder", "queen"]),
    text: "The Character gets a Slime marker and 1 Contamination card.",
    visualCue: "Bright yellow-ochre alien dripping glowing yellow slime from mouth; '5' top-left.",
    imageRef: `${CARD_BASE_PATH}/en/attack/attack-13.jpg`,
  }),
  Object.freeze({
    id: "attack-14",
    name: "SUMMONING",
    hp: 3,
    symbols: Object.freeze(["creeper", "queen"]),
    text: "Draw 1 Intruder token from the Intruder bag and place this Intruder in the Room. This new Intruder doesn't perform a Surprise Attack or Attack in the current Attack Phase.",
    visualCue: "Teal-green crouching Creeper in green fog; only Creeper & Queen symbols; '3' top-left.",
    imageRef: `${CARD_BASE_PATH}/en/attack/attack-14.jpg`,
  }),
  Object.freeze({
    id: "attack-15",
    name: "TRANSFORMATION",
    hp: 4,
    symbols: Object.freeze(["creeper"]),
    text: "Change a Creeper into a Breeder. If the player has no cards in hand, the Breeder makes a Surprise Attack.",
    visualCue: "Electric blue alien emerging over skulls; single Creeper symbol; '4' top-left.",
    imageRef: `${CARD_BASE_PATH}/en/attack/attack-15.jpg`,
  }),
  Object.freeze({
    id: "attack-16",
    name: "TRANSFORMATION",
    hp: 5,
    symbols: Object.freeze(["creeper"]),
    text: "Change a Creeper into a Breeder. If the player has no cards in hand, the Breeder makes a Surprise Attack.",
    visualCue: "Electric blue alien emerging over skulls; single Creeper symbol; '5' top-left.",
    imageRef: `${CARD_BASE_PATH}/en/attack/attack-16.jpg`,
  }),
  Object.freeze({
    id: "attack-17",
    name: "FRENZY",
    hp: 4,
    symbols: Object.freeze(["breeder", "queen"]),
    text: "All Characters in the Room who have at least 2 Serious Wounds die. Any other Characters in this Room suffer 1 Serious Wound.",
    visualCue: "Warm amber-gold backlit hulking Breeder lunging forward; Breeder & Queen symbols; '4' top-left.",
    imageRef: `${CARD_BASE_PATH}/en/attack/attack-17.jpg`,
  }),
  Object.freeze({
    id: "attack-18",
    name: "FRENZY",
    hp: 3,
    symbols: Object.freeze(["breeder", "queen"]),
    text: "All Characters in the Room who have at least 2 Serious Wounds die. Any other Characters in this Room suffer 1 Serious Wound.",
    visualCue: "Warm amber-gold backlit hulking Breeder lunging forward; Breeder & Queen symbols; '3' top-left.",
    imageRef: `${CARD_BASE_PATH}/en/attack/attack-18.jpg`,
  }),
  Object.freeze({
    id: "attack-19",
    name: "TAIL ATTACK",
    hp: 5,
    symbols: Object.freeze(["queen"]),
    text: "If the Character has at least 1 Serious Wound, they die. If not, they suffer 1 Serious Wound.",
    visualCue: "Cyan-blue alien sweeping a huge curved spiked tail; single Queen symbol; '5' top-left.",
    imageRef: `${CARD_BASE_PATH}/en/attack/attack-19.jpg`,
  }),
  Object.freeze({
    id: "attack-20",
    name: "TAIL ATTACK",
    hp: 2,
    symbols: Object.freeze(["queen"]),
    text: "If the Character has at least 1 Serious Wound, they die. If not, they suffer 1 Serious Wound.",
    visualCue: "Cyan-blue alien sweeping a huge curved spiked tail; single Queen symbol; '2' top-left.",
    imageRef: `${CARD_BASE_PATH}/en/attack/attack-20.jpg`,
  }),
]);

export const EVENT_CARDS = Object.freeze([
  // Row 0 (cols 0..9) of 10x2 TTS sheet id:80
  Object.freeze({
    id: "event-01",
    name: "EGG PROTECTION",
    moveSymbols: Object.freeze(["breeder", "queen"]),
    moveCorridor: 2,
    text: "Resolve an Encounter for each Character who is in the Nest or is carrying an Intruder Egg.",
    removeFromGame: false,
    visualCue: "Dark green clutch of alien eggs with huge Queen/alien looming behind; corridor '2'.",
    imageRef: `${CARD_BASE_PATH}/en/event/event-01.jpg`,
  }),
  Object.freeze({
    id: "event-02",
    name: "HATCHING",
    moveSymbols: Object.freeze(["adult", "breeder"]),
    moveCorridor: 3,
    text: "Discard 1 Egg from the Intruder Board. Any Characters in the Nest Room whose players have no Action cards left are Infested by Larva. If no Character was Infested, put a Larva token into the Intruder bag.",
    removeFromGame: false,
    visualCue: "Pale-cyan larva/creeper climbing out of green egg under vertical blue light beam; corridor '3'.",
    imageRef: `${CARD_BASE_PATH}/en/event/event-02.jpg`,
  }),
  Object.freeze({
    id: "event-03",
    name: "REGENERATION",
    moveSymbols: Object.freeze(["breeder", "queen"]),
    moveCorridor: 1,
    text: "Each Intruder on the board Heals 2 Injuries.",
    removeFromGame: false,
    visualCue: "Pale grey/white mist surrounding a hunched alien; corridor '1'.",
    imageRef: `${CARD_BASE_PATH}/en/event/event-03.jpg`,
  }),
  Object.freeze({
    id: "event-04",
    name: "DAMAGE",
    moveSymbols: Object.freeze(["creeper", "adult"]),
    moveCorridor: 2,
    text: "Put a Malfunction marker in each Room with an Adult, Breeder, or Queen.",
    removeFromGame: false,
    visualCue: "Bright crimson-red sparking explosion/sparks torn by alien; corridor '2'.",
    imageRef: `${CARD_BASE_PATH}/en/event/event-04.jpg`,
  }),
  Object.freeze({
    id: "event-05",
    name: "LURKING",
    moveSymbols: Object.freeze(["creeper", "adult"]),
    moveCorridor: 4,
    text: "Remove all Intruders which are not in a Room with any Character from the board. Put their respective tokens into the Intruder bag.",
    removeFromGame: false,
    visualCue: "Dark blue corridor with marine silhouette holding flashlight/rifle while alien hangs from ceiling; corridor '4'.",
    imageRef: `${CARD_BASE_PATH}/en/event/event-05.jpg`,
  }),
  Object.freeze({
    id: "event-06",
    name: "ECLOSION",
    moveSymbols: Object.freeze(["creeper", "breeder", "queen"]),
    moveCorridor: 1,
    text: "Each Character with a Larva on their Character board dies (place a Creeper in their Room). Every Character draws 4 cards from their deck and Scans all drawn Contamination cards. If they have at least 1 INFECTED card, put a Larva on their Character board. Discard drawn cards.",
    removeFromGame: false,
    visualCue: "Fiery orange-red grotesque organic chest-bursting scene; corridor '1'.",
    imageRef: `${CARD_BASE_PATH}/en/event/event-06.jpg`,
  }),
  Object.freeze({
    id: "event-07",
    name: "NOISE IN TECHNICAL CORRIDORS",
    moveSymbols: Object.freeze(["adult", "breeder"]),
    moveCorridor: 4,
    text: "Place a Noise marker in the Technical Corridor, if there isn't already one there. If there is, each Character in a Room with a Technical Corridors Entrance performs a Noise roll.",
    removeFromGame: false,
    visualCue: "Purple-blue lit hallway with astronaut walking toward lit vent/hatch; corridor '4'.",
    imageRef: `${CARD_BASE_PATH}/en/event/event-07.jpg`,
  }),
  Object.freeze({
    id: "event-08",
    name: "NEST",
    moveSymbols: Object.freeze(["creeper", "adult", "queen"]),
    moveCorridor: 3,
    text: "If the Nest Room is explored, place a Noise marker in each Corridor that is connected to the Nest. Do not place a Noise marker if one is already present.",
    removeFromGame: false,
    visualCue: "Teal-cyan misty hive chamber full of webbed alien silhouettes; corridor '3'.",
    imageRef: `${CARD_BASE_PATH}/en/event/event-08.jpg`,
  }),
  Object.freeze({
    id: "event-09",
    name: "FLAMMABLE COMPOUNDS",
    moveSymbols: Object.freeze(["breeder", "queen"]),
    moveCorridor: 4,
    text: "Place a Fire marker in the Hibernatorium. If the Hibernatorium is already on fire, place a Fire marker in each neighboring Room. Fire does not spread through Closed Doors or Technical Corridors.",
    removeFromGame: false,
    visualCue: "Bright golden-orange burning hibernation stasis pods; corridor '4'.",
    imageRef: `${CARD_BASE_PATH}/en/event/event-09.jpg`,
  }),
  Object.freeze({
    id: "event-10",
    name: "BULKHEADS OPEN",
    moveSymbols: Object.freeze(["adult", "breeder"]),
    moveCorridor: 1,
    text: "Open all Doors (except Destroyed Doors).",
    removeFromGame: false,
    visualCue: "Dark shadowy doorway with armored soldier facing alien emerging in teal haze; corridor '1'.",
    imageRef: `${CARD_BASE_PATH}/en/event/event-10.jpg`,
  }),
  // Row 1 (cols 0..9)
  Object.freeze({
    id: "event-11",
    name: "HUNT",
    moveSymbols: Object.freeze(["breeder", "queen"]),
    moveCorridor: 3,
    text: "Move every Adult not in Combat to a neighboring Room with a Character, if possible. If there are several Rooms to choose from, move the Adult to the Room with the lowest Room Number.",
    removeFromGame: false,
    visualCue: "Blue-lit corridor with multi-limbed alien stalking in doorway; corridor '3'.",
    imageRef: `${CARD_BASE_PATH}/en/event/event-11.jpg`,
  }),
  Object.freeze({
    id: "event-12",
    name: "HUNT",
    moveSymbols: Object.freeze(["creeper", "breeder", "queen"]),
    moveCorridor: 2,
    text: "Move every Adult not in Combat to a neighboring Room with a Character, if possible. If there are several Rooms to choose from, move the Adult to the Room with the lowest Room Number.",
    removeFromGame: false,
    visualCue: "Blue-lit corridor with multi-limbed alien stalking in doorway; corridor '2'.",
    imageRef: `${CARD_BASE_PATH}/en/event/event-12.jpg`,
  }),
  Object.freeze({
    id: "event-13",
    name: "SCENT OF PREY",
    moveSymbols: Object.freeze(["creeper", "adult"]),
    moveCorridor: 3,
    text: "Place a Noise marker in every Corridor connected to a Room containing a Character with a Slime marker (except Corridors that already have Noise markers).",
    removeFromGame: false,
    visualCue: "Vibrant thermal-vision rainbow/neon green-red human silhouette; corridor '3'.",
    imageRef: `${CARD_BASE_PATH}/en/event/event-13.jpg`,
  }),
  Object.freeze({
    id: "event-14",
    name: "MALFUNCTION",
    moveSymbols: Object.freeze(["adult", "breeder"]),
    moveCorridor: 2,
    text: "Place a Malfunction marker in the explored Room with the lowest Room Number. Then, shuffle this card back into the Events deck.",
    removeFromGame: false,
    visualCue: "Top-down blue holographic schematic / floor map with glowing spark burst; corridor '2'.",
    imageRef: `${CARD_BASE_PATH}/en/event/event-14.jpg`,
  }),
  Object.freeze({
    id: "event-15",
    name: "CONSUMING FIRE",
    moveSymbols: Object.freeze(["creeper", "breeder", "queen"]),
    moveCorridor: 4,
    text: "Set Item Counter to 0 in each Room with a Fire marker. Place a Fire marker in each Room neighboring a Room with a Fire marker. Fire does not spread through Closed Doors or Technical Corridors.",
    removeFromGame: false,
    visualCue: "Intense orange flames engulfing dark metal cargo/corridor; corridor '4'.",
    imageRef: `${CARD_BASE_PATH}/en/event/event-15.jpg`,
  }),
  Object.freeze({
    id: "event-16",
    name: "DAMAGING FIRE",
    moveSymbols: Object.freeze(["creeper", "adult"]),
    moveCorridor: 1,
    text: "Place a Malfunction marker in each Room with a Fire marker. Place a Fire marker in each Room neighboring a Room with a Fire marker. Fire does not spread through Closed Doors or Technical Corridors.",
    removeFromGame: false,
    visualCue: "Exploding yellow-orange fire & debris flying inside ship corridor; corridor '1'.",
    imageRef: `${CARD_BASE_PATH}/en/event/event-16.jpg`,
  }),
  Object.freeze({
    id: "event-17",
    name: "COOLANT LEAK",
    moveSymbols: Object.freeze(["adult", "breeder", "queen"]),
    moveCorridor: 1,
    text: "If there is a Malfunction marker in the Generator Room, start the Self-Destruct countdown. REMOVE this Event from the game and reshuffle the Events deck (including the Discard pile).",
    removeFromGame: true,
    visualCue: "Blue computer monitor showing red/orange engine schematic labeled 'ENGINE'; corridor '1'.",
    imageRef: `${CARD_BASE_PATH}/en/event/event-17.jpg`,
  }),
  Object.freeze({
    id: "event-18",
    name: "LIFE SUPPORT FAILURE",
    moveSymbols: Object.freeze(["adult", "breeder", "queen"]),
    moveCorridor: 2,
    text: "Place a Malfunction marker in each green Room. REMOVE this Event from the game and reshuffle the Events deck (including the Discard pile).",
    removeFromGame: true,
    visualCue: "Blue smoky room with gasping crewmember crouching on floor; corridor '2'.",
    imageRef: `${CARD_BASE_PATH}/en/event/event-18.jpg`,
  }),
  Object.freeze({
    id: "event-19",
    name: "EVACUATION POD EJECTION",
    moveSymbols: Object.freeze(["adult", "breeder", "queen"]),
    moveCorridor: 3,
    text: "Remove 1 Escape Pod token with the lowest number. REMOVE this Event from the game and reshuffle the Events deck (including the Discard pile).",
    removeFromGame: true,
    visualCue: "Space exterior view of white-blue escape pod firing thrusters away from ship; corridor '3'.",
    imageRef: `${CARD_BASE_PATH}/en/event/event-19.jpg`,
  }),
  Object.freeze({
    id: "event-20",
    name: "SHORT CIRCUIT",
    moveSymbols: Object.freeze(["adult", "breeder", "queen"]),
    moveCorridor: 4,
    text: "Place a Malfunction marker on each yellow Room with a Computer. REMOVE this Event from the game and reshuffle the Events deck (including the Discard pile).",
    removeFromGame: true,
    visualCue: "Bright blue error screen ('F-ERROR') glowing on dark computer console; corridor '4'.",
    imageRef: `${CARD_BASE_PATH}/en/event/event-20.jpg`,
  }),
]);

const ACTION_BY_ID = new Map(INTRUDER_ACTION_CARDS.map(c => [c.id, c]));
const ATTACK_BY_ID = new Map(INTRUDER_ATTACK_CARDS.map(c => [c.id, c]));
const EVENT_BY_ID = new Map(EVENT_CARDS.map(c => [c.id, c]));

export function getActionCard(id) {
  return ACTION_BY_ID.get(id) ?? null;
}

export function getAttackCard(id) {
  return ATTACK_BY_ID.get(id) ?? null;
}

export function getEventCard(id) {
  return EVENT_BY_ID.get(id) ?? null;
}

export function formatActionCardForPrompt(card) {
  return `${card.id}: MOVE=[${card.moveDirection}] | ATTACK=[Draw ${card.attackDrawCount}, use 1] | EFFECT=[${card.specialEffectName}: ${card.specialEffectText}]`;
}

export function formatAttackCatalogForPrompt() {
  return INTRUDER_ATTACK_CARDS.map(c =>
    `${c.id} | ${c.name} (HP:${c.hp}, Hits:[${c.symbols.join(",")}]) — ${c.text} [Art: ${c.visualCue}]`,
  ).join("\n");
}

export function formatEventCatalogForPrompt() {
  return EVENT_CARDS.map(c =>
    `${c.id} | ${c.name} (Move:[${c.moveSymbols.join(",")}]->#${c.moveCorridor}${c.removeFromGame ? ", REMOVE+RESHUFFLE" : ""}) — ${c.text} [Art: ${c.visualCue}]`,
  ).join("\n");
}
