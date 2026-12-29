// Mr. Jack (London, revised edition) board topology and movement rules.
// Cells are named column letter + row number from the top, e.g. "G5", with the
// yellow board edge at the bottom. The geometry is normalized to a board image
// cropped to the playing area.

export const MR_JACK_BOARD_ID = "mr-jack";

const COLUMNS = "ABCDEFGHIJKLM";
const ROWS_PER_COLUMN = [5, 7, 6, 6, 7, 8, 8, 8, 7, 6, 6, 7, 5];
// Vertical offset of each column's first hex, in half hexes.
const COLUMN_OFFSET = [5, 2, 3, 2, 1, 0, 1, 2, 3, 4, 3, 2, 3];

export const MANHOLES = Object.freeze(["B2", "B7", "C4", "F1", "G5", "H8", "K3", "L1", "L6"]);
export const GASLIGHTS = Object.freeze(["B6", "C1", "F2", "F6", "H3", "H7", "K6", "L2"]);
const BUILDINGS = [
  "B3", "B4", "C3", "D1", "D3", "D5", "F3", "F5", "F7",
  "H2", "H4", "H6", "J2", "J4", "J6", "K4", "L4", "L5",
];

export const CHARACTERS = Object.freeze([
  { id: "holmes", name: "Holmes", color: "#ef4444", range: 3, start: "G6" },
  { id: "watson", name: "Watson", color: "#b98a5e", range: 3, start: "I7" },
  { id: "smith", name: "Smith", color: "#facc15", range: 3, start: "G3" },
  { id: "lestrade", name: "Lestrade", color: "#3b82f6", range: 3, start: "E5" },
  { id: "stealthy", name: "Stealthy", color: "#22c55e", range: 4, crossesObstacles: true, start: "A3" },
  { id: "goodley", name: "Goodley", color: "#64748b", range: 3, start: "M3" },
  { id: "gull", name: "Gull", color: "#c026d3", range: 3, start: "E1" },
  { id: "bert", name: "Bert", color: "#f97316", range: 3, start: "I3" },
]);

// Reference size of the board image; every cell is a regular hexagon in it.
export const BOARD_SIZE = Object.freeze({ width: 1802, height: 1516 });
const GRID = { x0: 132.4, dx: 127.007, y0: 142.56, dy: 154.876 };

// The six ways Watson can point his lantern. `offset` is in columns and half hexes,
// `vector` leads to the next hex in board image units.
export const DIRECTIONS = Object.freeze([
  { id: "nw", name: "Haut gauche", arrow: "↖", offset: [-1, -1] },
  { id: "n", name: "Haut", arrow: "↑", offset: [0, -2] },
  { id: "ne", name: "Haut droite", arrow: "↗", offset: [1, -1] },
  { id: "sw", name: "Bas gauche", arrow: "↙", offset: [-1, 1] },
  { id: "s", name: "Bas", arrow: "↓", offset: [0, 2] },
  { id: "se", name: "Bas droite", arrow: "↘", offset: [1, 1] },
].map(item => ({ ...item, vector: [item.offset[0] * GRID.dx, (item.offset[1] * GRID.dy) / 2] })));

// The four ways out of the district. `ends` spans the opening between the houses,
// in board image units; a police cordon closes it. Leaving takes one step from `cell`.
export const EXITS = Object.freeze([
  { id: "nw", name: "Haut gauche", cell: "B1", ends: [[113, 248], [255, 188]] },
  { id: "ne", name: "Haut droite", cell: "L1", ends: [[1516, 172], [1602, 214]] },
  { id: "sw", name: "Bas gauche", cell: "B7", ends: [[165, 1287], [283, 1348]] },
  { id: "se", name: "Bas droite", cell: "L7", ends: [[1512, 1343], [1667, 1286]] },
]);

// Display settings, kept from one game to the next: when to show who is seen
// ("call" means during a call for witnesses), and which extra marks to draw.
export const RING_MODES = Object.freeze(["call", "always", "never"]);
const DEFAULT_SETTINGS = Object.freeze({ rings: "call", links: true, innocents: true });

function cellType(id) {
  if (MANHOLES.includes(id)) return "manhole";
  if (GASLIGHTS.includes(id)) return "gaslight";
  if (BUILDINGS.includes(id)) return "building";
  return "street";
}

function buildCells() {
  const cells = new Map();
  const byPosition = new Map();
  ROWS_PER_COLUMN.forEach((rows, col) => {
    for (let row = 0; row < rows; row++) {
      const id = `${COLUMNS[col]}${row + 1}`;
      const half = COLUMN_OFFSET[col] + row * 2;
      const x = GRID.x0 + GRID.dx * col;
      const y = GRID.y0 + (GRID.dy * half) / 2;
      const w = (GRID.dx * 2) / 3;
      const h = GRID.dy / 2;
      const type = cellType(id);
      cells.set(id, {
        id,
        type,
        passable: type === "street" || type === "manhole",
        center: [x / BOARD_SIZE.width, y / BOARD_SIZE.height],
        polygon: [[-w, 0], [-w / 2, -h], [w / 2, -h], [w, 0], [w / 2, h], [-w / 2, h]]
          .map(([px, py]) => [(x + px) / BOARD_SIZE.width, (y + py) / BOARD_SIZE.height]),
        adjacent: {},
        neighbors: [],
      });
      byPosition.set(`${col}:${half}`, id);
    }
  });
  for (const [key, id] of byPosition) {
    const [col, half] = key.split(":").map(Number);
    const cell = cells.get(id);
    for (const { id: direction, offset: [dc, dh] } of DIRECTIONS) {
      const next = byPosition.get(`${col + dc}:${half + dh}`);
      if (next) cell.adjacent[direction] = next;
    }
    cell.neighbors = Object.values(cell.adjacent);
  }
  return cells;
}

export const CELLS = buildCells();

export function getCharacter(id) {
  return CHARACTERS.find(character => character.id === id) ?? null;
}

export function createInitialState() {
  return {
    selected: null,
    positions: Object.fromEntries(CHARACTERS.map(c => [c.id, c.start])),
    coveredManholes: ["B7", "L1"],
    litGaslights: ["B6", "C1", "F6", "H3", "K6", "L2"],
    cordons: ["ne", "sw"],
    lantern: "ne",
    calling: false, // a call for witnesses is under way
    innocents: [],
    innocentsBefore: null, // what undoing the last testimony restores
    settings: { ...DEFAULT_SETTINGS },
  };
}

/** Fills in what a missing or older saved state lacks. */
export function restoreState(saved) {
  return { ...createInitialState(), ...saved, settings: { ...DEFAULT_SETTINGS, ...saved?.settings } };
}

/** Street cells lit by a gaslight: the ones next to it. */
export function getIlluminatedCells(gaslight) {
  return CELLS.get(gaslight).neighbors.filter(id => CELLS.get(id).passable);
}

/**
 * Cells lit by Watson's lantern, nearest first: straight ahead up to the first
 * obstacle. Characters do not stop the light, and Watson's own cell stays dark.
 */
export function getLanternCells({ positions, lantern }) {
  const cells = [];
  let next = CELLS.get(positions.watson).adjacent[lantern];
  while (next && CELLS.get(next).passable) {
    cells.push(next);
    next = CELLS.get(next).adjacent[lantern];
  }
  return cells;
}

/**
 * What a call for witnesses finds, per character: seen when next to a lit
 * gaslight, in the lantern's beam, or next to another character.
 */
export function getWitnessReport(state) {
  const beam = getLanternCells(state);
  return CHARACTERS.map(({ id }) => {
    const cell = state.positions[id];
    const { neighbors } = CELLS.get(cell);
    const companions = CHARACTERS.filter(other => neighbors.includes(state.positions[other.id])).map(other => other.id);
    const lit = beam.includes(cell) || neighbors.some(next => state.litGaslights.includes(next));
    return { id, seen: lit || companions.length > 0, companions };
  });
}

// Breadth-first search from `start`, as cell -> { steps, from }. An open manhole is one step from every other open one.
function searchFrom(start, { range, crossesObstacles, openManholes }) {
  const found = new Map([[start, { steps: 0, from: null }]]);
  let frontier = [start];
  for (let step = 1; step <= range; step++) {
    const next = [];
    for (const id of frontier) {
      const sewers = openManholes.has(id) ? openManholes : [];
      for (const target of [...CELLS.get(id).neighbors, ...sewers]) {
        if (found.has(target)) continue;
        if (!crossesObstacles && !CELLS.get(target).passable) continue;
        found.set(target, { steps: step, from: id });
        next.push(target);
      }
    }
    frontier = next;
  }
  return found;
}

/**
 * Cells where a character may end its move: at least one step away, on a street.
 * `viaSewer` means the sewers make the cell closer than walking would.
 * `from` is the previous cell on a shortest path.
 * `occupiedBy` marks a cell where stopping is an accusation.
 */
export function getReachableCells({ characterId, positions, coveredManholes = [] }) {
  const character = getCharacter(characterId);
  const start = positions?.[characterId];
  if (!character || !CELLS.has(start)) return [];
  const openManholes = new Set(MANHOLES.filter(id => !coveredManholes.includes(id)));
  const options = { range: character.range, crossesObstacles: character.crossesObstacles === true };
  const all = searchFrom(start, { ...options, openManholes });
  const walking = searchFrom(start, { ...options, openManholes: new Set() });
  const occupants = new Map(Object.entries(positions)
    .filter(([id]) => id !== characterId)
    .map(([id, cell]) => [cell, id]));
  return [...all]
    .filter(([cell, { steps }]) => steps > 0 && CELLS.get(cell).passable)
    .map(([cell, { steps, from }]) => ({
      cell,
      steps,
      from,
      viaSewer: steps < (walking.get(cell)?.steps ?? Infinity),
      occupiedBy: occupants.get(cell) ?? null,
    }));
}

/**
 * Exits without a police cordon that a character can go through with its steps.
 * Whether it may (it must be Jack, unseen last round) is for the players to know.
 */
export function getReachableExits({ characterId, positions, coveredManholes = [], cordons = [] }) {
  const range = getCharacter(characterId)?.range;
  const start = positions?.[characterId];
  const steps = new Map(getReachableCells({ characterId, positions, coveredManholes })
    .map(item => [item.cell, item.steps]));
  steps.set(start, 0);
  return EXITS
    .filter(({ id, cell }) => !cordons.includes(id) && steps.get(cell) < range)
    .map(({ id, cell }) => ({ exit: id, steps: steps.get(cell) + 1 }));
}
