// Mr. Jack companion: tracks characters, Watson's lantern, covered manholes, lit
// gaslights and cordons.
// The scene itself is drawn by src/app/runtime/render/mr-jack-scene.js.

import {
  CELLS,
  createInitialState,
  DIRECTIONS,
  EXITS,
  GASLIGHTS,
  getCharacter,
  MANHOLES,
  MR_JACK_BOARD_ID,
  restoreState,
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
  if (action === "setup") return createInitialState();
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
  return fail(`Unknown action '${action}'.`);
}

export const mrJackExtension = {
  id: "mr-jack",
  name: "Mr. Jack",
  version: "1.0.0",
  category: "boardgame",
  description: "Movement, sewers and gaslights for Mr. Jack (London, revised edition).",
  actions: ["setup", "select", "place", "aim-lantern", "toggle-manhole", "toggle-gaslight", "toggle-cordon"],
  builtin: true,
  handleAction(action, payload, ctx) {
    if (ctx.boardId !== MR_JACK_BOARD_ID) fail("The Mr. Jack board is not active.");
    const state = applyMrJackAction(restoreState(ctx.getBoardState()?.mrJack), action, payload);
    ctx.patchBoardState({ mrJack: state });
    return state;
  },
};
