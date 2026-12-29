import test from "node:test";
import assert from "node:assert/strict";

import {
  CELLS, createInitialState, getIlluminatedCells, getLanternCells, getReachableCells, getReachableExits, MANHOLES, restoreState,
} from "../src/app/lib/domain/mr-jack.js";
import { applyMrJackAction } from "../src/server/extensions/mr-jack.mjs";

// Far from everyone else's cells unless a test says otherwise.
function reach(characterId, cell, { coveredManholes = MANHOLES, others = {} } = {}) {
  const cells = getReachableCells({ characterId, positions: { ...others, [characterId]: cell }, coveredManholes });
  return new Map(cells.map(item => [item.cell, item]));
}

test("board has the printed cell counts and symmetric neighbors", () => {
  const count = type => [...CELLS.values()].filter(cell => cell.type === type).length;
  assert.equal(CELLS.size, 86);
  assert.equal(count("manhole"), 9);
  assert.equal(count("gaslight"), 8);
  assert.equal(count("building"), 18);
  for (const cell of CELLS.values()) {
    for (const id of cell.neighbors) assert.ok(CELLS.get(id).neighbors.includes(cell.id), `${cell.id}-${id}`);
  }
  assert.deepEqual([...CELLS.get("G5").neighbors].sort(), ["F5", "F6", "G4", "G6", "H4", "H5"]);
  assert.deepEqual([...CELLS.get("F1").neighbors].sort(), ["E1", "F2", "G1"]);
});

test("initial setup stands on streets, on distinct cells", () => {
  const { positions, coveredManholes } = createInitialState();
  assert.equal(new Set(Object.values(positions)).size, 8);
  for (const cell of Object.values(positions)) assert.equal(CELLS.get(cell).type, "street");
  assert.deepEqual(coveredManholes, ["B7", "L1"]);
});

test("walking goes around obstacles and never ends where it started", () => {
  const cells = reach("holmes", "G6");
  assert.equal(cells.get("G5").steps, 1);
  assert.equal(cells.get("H5").steps, 1);
  assert.equal(cells.get("G4").steps, 2);
  assert.equal(cells.get("G3").steps, 3);
  for (const blocked of ["G6", "F6", "F7", "H6", "H4"]) assert.equal(cells.has(blocked), false, blocked);
  assert.ok([...cells.values()].every(item => item.steps <= 3 && !item.viaSewer));
});

test("an open manhole reaches every other open manhole for one step", () => {
  const cells = reach("holmes", "G6", { coveredManholes: ["B7", "L1"] });
  assert.deepEqual([cells.get("G5").steps, cells.get("G5").viaSewer], [1, false]);
  assert.deepEqual([cells.get("K3").steps, cells.get("K3").viaSewer], [2, true]);
  assert.deepEqual([cells.get("L3").steps, cells.get("L3").viaSewer], [3, true]);
  assert.equal(cells.has("B7"), false);
  assert.equal(cells.has("L1"), false);
});

test("a covered manhole stays walkable but does not lead underground", () => {
  const cells = reach("holmes", "G6", { coveredManholes: ["G5", "B7"] });
  assert.equal(cells.get("G5").steps, 1);
  assert.equal(cells.get("G4").steps, 2);
  assert.equal(cells.has("B2"), false);
});

test("Miss Stealthy crosses obstacles, up to four steps, and ends on a street", () => {
  const cells = reach("stealthy", "G6");
  assert.equal(cells.get("E6").steps, 2); // across F6 or F7
  assert.equal(cells.has("F7"), false);
  assert.equal(Math.max(...[...cells.values()].map(item => item.steps)), 4);
  assert.ok([...cells.keys()].every(id => CELLS.get(id).passable));
});

test("other characters do not block movement; stopping on them is an accusation", () => {
  const free = reach("holmes", "G6");
  const crowded = reach("holmes", "G6", { others: { smith: "G5", gull: "H5", bert: "G7" } });
  assert.deepEqual([...crowded.keys()].sort(), [...free.keys()].sort());
  assert.equal(crowded.get("G5").occupiedBy, "smith");
  assert.equal(crowded.get("G4").occupiedBy, null);
});

test("actions reject illegal placements and update the state", () => {
  const start = createInitialState();
  assert.throws(() => applyMrJackAction(start, "place", { character: "holmes", cell: "F6" }), /street/);
  assert.throws(() => applyMrJackAction(start, "place", { character: "holmes", cell: "G3" }), /already/);
  assert.throws(() => applyMrJackAction(start, "place", { character: "nobody", cell: "G4" }), /Unknown/);
  assert.throws(() => applyMrJackAction(start, "toggle-manhole", { cell: "A1" }), /manhole/);
  const placed = applyMrJackAction(start, "place", { character: "holmes", cell: "G4" });
  assert.equal(placed.positions.holmes, "G4");
  assert.equal(placed.selected, "holmes");
  assert.equal(start.positions.holmes, "G6");
  assert.deepEqual(applyMrJackAction(start, "toggle-manhole", { cell: "B7" }).coveredManholes, ["L1"]);
});

test("each reachable cell knows the previous cell on a shortest path", () => {
  const cells = reach("holmes", "G6", { coveredManholes: ["B7", "L1"] });
  assert.equal(cells.get("G5").from, "G6");
  assert.equal(cells.get("K3").from, "G5");
  for (const { from, steps } of cells.values()) {
    assert.equal(from === "G6" ? 0 : cells.get(from).steps, steps - 1);
  }
});

test("gaslights toggle and light only the adjacent streets", () => {
  const start = createInitialState();
  assert.equal(start.litGaslights.length, 6);
  assert.deepEqual(getIlluminatedCells("F6").sort(), ["E5", "E6", "G5", "G6"]);
  const off = applyMrJackAction(start, "toggle-gaslight", { cell: "F6" });
  assert.equal(off.litGaslights.includes("F6"), false);
  assert.equal(applyMrJackAction(off, "toggle-gaslight", { cell: "F6" }).litGaslights.includes("F6"), true);
  assert.throws(() => applyMrJackAction(start, "toggle-gaslight", { cell: "A1" }), /gaslight/);
});

test("police cordons toggle on the four exits", () => {
  const start = createInitialState();
  const moved = applyMrJackAction(applyMrJackAction(start, "toggle-cordon", { exit: "ne" }), "toggle-cordon", { exit: "se" });
  assert.deepEqual(moved.cordons, ["sw", "se"]);
  assert.throws(() => applyMrJackAction(start, "toggle-cordon", { exit: "north" }), /exit/);
});

test("leaving takes one more step than the corner cell, and cordons block it", () => {
  const exits = (characterId, cell, cordons = [], coveredManholes = MANHOLES) => getReachableExits({
    characterId, positions: { [characterId]: cell }, coveredManholes, cordons,
  });
  assert.deepEqual(exits("holmes", "B1"), [{ exit: "nw", steps: 1 }]);
  assert.deepEqual(exits("holmes", "B1", ["nw"]), []);
  assert.deepEqual(exits("holmes", "M2"), [{ exit: "ne", steps: 3 }]);
  assert.deepEqual(exits("holmes", "M3"), []); // the corner is three steps away
  assert.deepEqual(exits("stealthy", "M3"), [{ exit: "ne", steps: 4 }]);
  // Underground: G6 > G5 > L1 or B7 > out.
  assert.deepEqual(exits("holmes", "G6", [], []).map(item => item.exit), ["ne", "sw"]);
  assert.deepEqual(exits("holmes", "G6", ["ne"], []).map(item => item.exit), ["sw"]);
});

test("Watson's lantern lights a straight line up to the first obstacle", () => {
  const lit = (watson, lantern) => getLanternCells({ positions: { ...createInitialState().positions, watson }, lantern });
  // Bert on I3 does not stop the light, and Watson's cell is not lit.
  assert.deepEqual(lit("I7", "n"), ["I6", "I5", "I4", "I3", "I2", "I1"]);
  assert.deepEqual(lit("I7", "ne"), []); // building J6
  assert.deepEqual(lit("I7", "nw"), []); // gaslight H7, though it is shut off
  assert.deepEqual(lit("I7", "s"), []); // board edge
  assert.deepEqual(lit("E1", "s"), ["E2", "E3", "E4", "E5", "E6", "E7"]);
});

test("the lantern can be aimed in the six directions only", () => {
  const start = createInitialState();
  assert.equal(applyMrJackAction(start, "aim-lantern", { direction: "sw" }).lantern, "sw");
  assert.throws(() => applyMrJackAction(start, "aim-lantern", { direction: "e" }), /direction/);
});

test("a state saved by an older version is completed", () => {
  const saved = createInitialState();
  saved.positions.holmes = "H5";
  delete saved.litGaslights;
  delete saved.cordons;
  delete saved.lantern;
  assert.equal(restoreState(saved).positions.holmes, "H5");
  assert.equal(restoreState(saved).litGaslights.length, 6);
  assert.deepEqual(restoreState(saved).cordons, ["ne", "sw"]);
  assert.equal(restoreState(saved).lantern, "ne");
  assert.deepEqual(restoreState(undefined), createInitialState());
});
