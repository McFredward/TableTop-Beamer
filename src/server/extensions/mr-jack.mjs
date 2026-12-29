// Mr. Jack companion: tracks characters, Watson's lantern, covered manholes, lit
// gaslights, cordons and testimonies.
// The scene itself is drawn by src/app/runtime/render/mr-jack-scene.js.

import {
  CELLS,
  CHARACTERS,
  createInitialState,
  DIRECTIONS,
  EXITS,
  GASLIGHTS,
  getCharacter,
  getWitnessReport,
  MANHOLES,
  MR_JACK_BOARD_ID,
  restoreState,
  RING_MODES,
} from "../../app/lib/domain/mr-jack.js";

function fail(message) {
  const err = new Error(message);
  err.statusCode = 400;
  throw err;
}

function toggle(list, cell) {
  return list.includes(cell) ? list.filter(id => id !== cell) : [...list, cell];
}

export function applyMrJackAction(state, action, payload = {}) {
  if (action === "setup") return { ...createInitialState(), settings: state.settings };
  if (action === "select") {
    if (payload.character != null && !getCharacter(payload.character)) fail("Unknown character.");
    return { ...state, selected: payload.character ?? null };
  }
  if (action === "place") {
    const { character, cell } = payload;
    if (!getCharacter(character)) fail("Unknown character.");
    if (!CELLS.get(cell)?.passable) fail("A character must stand on a street cell.");
    if (Object.entries(state.positions).some(([id, at]) => id !== character && at === cell)) {
      fail("Another character already stands on this cell.");
    }
    return { ...state, selected: character, positions: { ...state.positions, [character]: cell } };
  }
  if (action === "aim-lantern") {
    if (!DIRECTIONS.some(direction => direction.id === payload.direction)) fail("Unknown direction.");
    return { ...state, lantern: payload.direction };
  }
  if (action === "toggle-manhole") {
    if (!MANHOLES.includes(payload.cell)) fail("Unknown manhole.");
    return { ...state, coveredManholes: toggle(state.coveredManholes, payload.cell) };
  }
  if (action === "toggle-gaslight") {
    if (!GASLIGHTS.includes(payload.cell)) fail("Unknown gaslight.");
    return { ...state, litGaslights: toggle(state.litGaslights, payload.cell) };
  }
  if (action === "toggle-cordon") {
    if (!EXITS.some(exit => exit.id === payload.exit)) fail("Unknown exit.");
    return { ...state, cordons: toggle(state.cordons, payload.exit) };
  }
  if (action === "toggle-call") {
    return { ...state, calling: !state.calling, innocentsBefore: state.calling ? state.innocentsBefore : null };
  }
  if (action === "testify") {
    if (typeof payload.seen !== "boolean") fail("Tell whether Jack is seen.");
    if (!state.calling || state.innocentsBefore) fail("No call for witnesses awaits an answer.");
    const cleared = getWitnessReport(state).filter(({ seen }) => seen !== payload.seen).map(({ id }) => id);
    const innocents = [...new Set([...state.innocents, ...cleared])];
    if (innocents.length === CHARACTERS.length) fail("This answer would leave no suspect.");
    return { ...state, innocents, innocentsBefore: state.innocents };
  }
  if (action === "undo-testimony") {
    if (!state.innocentsBefore) fail("No testimony to undo.");
    return { ...state, innocents: state.innocentsBefore, innocentsBefore: null };
  }
  if (action === "configure") {
    const { setting, value } = payload;
    const valid = setting === "rings" ? RING_MODES.includes(value)
      : ["links", "innocents"].includes(setting) && typeof value === "boolean";
    if (!valid) fail("Unknown setting or value.");
    return { ...state, settings: { ...state.settings, [setting]: value } };
  }
  return fail(`Unknown action '${action}'.`);
}

export const mrJackExtension = {
  id: "mr-jack",
  name: "Mr. Jack",
  version: "1.0.0",
  category: "boardgame",
  description: "Movement, sewers, lighting and witnesses for Mr. Jack (London, revised edition).",
  actions: [
    "setup", "select", "place", "aim-lantern", "toggle-manhole", "toggle-gaslight", "toggle-cordon",
    "toggle-call", "testify", "undo-testimony", "configure",
  ],
  builtin: true,
  handleAction(action, payload, ctx) {
    if (ctx.boardId !== MR_JACK_BOARD_ID) fail("The Mr. Jack board is not active.");
    const state = applyMrJackAction(restoreState(ctx.getBoardState()?.mrJack), action, payload);
    ctx.patchBoardState({ mrJack: state });
    return state;
  },
};
