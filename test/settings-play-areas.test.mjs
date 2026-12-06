import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

test("play area undo restores membership, animation coverage and selection", () => {
  const source = readFileSync(new URL("../src/app/runtime/polygon-editor/runtime-polygon-undo.js", import.meta.url), "utf8");
  const window = {};
  runInNewContext(source, { window });
  const undo = window.TT_BEAMER_RUNTIME_POLYGON_UNDO;
  const outline = [[0.1, 0.1], [0.2, 0.1], [0.2, 0.2]];
  let areas = [{ id: "courtyard", name: "Courtyard", kind: "outside", polygon: outline, holes: [outline] }];
  let selected = "courtyard";
  const board = { rooms: [] };
  undo.init({
    state: { boardId: "test-board" },
    getBoard: () => board,
    getPlayAreas: () => areas,
    getSelectedPlayAreaId: () => selected,
    setPlayAreas(_boardId, nextAreas, { selectedPlayAreaId }) {
      areas = Array.from(nextAreas);
      selected = selectedPlayAreaId;
    },
    persistBoardProfiles() {},
    syncPolygonEditorPanel() {},
    syncRoomPanelFromSelection() {},
    renderRoomOverlay() {},
    triggerFeedback: {},
  });
  undo.pushUndoState("Add area");
  areas = [...areas, { id: "other-area", name: "Workshop", polygon: outline }];
  selected = "other-area";
  undo.undo();
  assert.equal(areas.length, 1);
  assert.equal(areas[0].kind, "outside");
  assert.equal(areas[0].holes[0].length, 3);
  assert.equal(selected, "courtyard");
  undo.redo();
  assert.equal(areas.length, 2);
  assert.equal(selected, "other-area");
  undo.pushUndoState("Change coverage");
  areas = areas.map(area => area.id === selected ? { ...area, kind: "outside" } : area);
  undo.undo();
  assert.equal(areas.find(area => area.id === selected).kind, undefined);
  undo.undo();
  undo.pushUndoState("Delete last area");
  areas = [];
  selected = null;
  undo.undo();
  assert.equal(areas.length, 1);
  assert.equal(selected, "courtyard");
  undo.redo();
  assert.equal(areas.length, 0);
  assert.equal(selected, null);
});

test("an explicitly empty play-area layout overrides stale live geometry", () => {
  const source = readFileSync(new URL("../src/app/runtime/core/polygon-contract.js", import.meta.url), "utf8");
  const window = { TT_BEAMER_RUNTIME_UTILS: { clamp01: n => Math.max(0, Math.min(1, n)) } };
  runInNewContext(source, { window });
  const contract = window.TT_BEAMER_POLYGON_CONTRACT;
  const oldAreas = [{ id: "courtyard", polygon: [[0.1, 0.1], [0.2, 0.1], [0.2, 0.2]] }];
  const defaults = contract.normalizePlayAreasCollection(undefined);
  assert.equal(defaults.length, 1);
  const result = contract.applySnapshotPolygonState({
    state: { playAreasByBoard: { board: oldAreas } },
    snapshot: { boardProfiles: { board: { playAreas: [] } }, playAreasByBoard: { board: oldAreas } },
  });
  assert.equal(result.playAreasByBoard.board.length, 0);
  assert.equal(result.selectedPlayAreaIdByBoard.board, null);
});

test("legacy Inside outlines become editable cutouts and saved Outside coverage is authoritative", () => {
  const source = readFileSync(new URL("../src/app/runtime/core/polygon-contract.js", import.meta.url), "utf8");
  const window = { TT_BEAMER_RUNTIME_UTILS: { clamp01: n => Math.max(0, Math.min(1, n)) } };
  runInNewContext(source, { window });
  const contract = window.TT_BEAMER_POLYGON_CONTRACT;
  const hull = [[.1, .1], [.8, .1], [.8, .8], [.1, .8]];
  const courtyard = { id: "yard", kind: "outside", polygon: [[.3, .3], [.6, .3], [.4, .5]] };
  const areas = contract.migratePlayAreaLayout([{ id: "hull", polygon: hull }, courtyard]);
  assert.equal(areas[0].id, "outside-surroundings");
  assert.equal(areas[0].holes[0], hull);
  assert.equal(areas[1], courtyard);
  const version = contract.PLAY_AREA_LAYOUT_VERSION;
  const result = contract.applySnapshotPolygonState({
    state: { playAreasByBoard: { board: areas } },
    snapshot: { boardProfiles: { board: { playAreas: [courtyard], playAreaLayoutVersion: version } }, playAreasByBoard: { board: areas } },
  });
  assert.equal(result.playAreasByBoard.board.length, 1);
  assert.equal(result.playAreasByBoard.board[0].id, "yard");
});

test("Lockdown A joins adjacent outside regions and includes both outdoor power symbols", () => {
  const file = new URL("../config/boards/nemesis-lockdown-a.json", import.meta.url);
  const { board } = JSON.parse(readFileSync(file, "utf8"));
  const outside = board.playAreas.filter(area => area.kind === "outside");
  const contains = (x, y, polygon) => {
    let contained = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
      const [u, v] = polygon[j], [a, b] = polygon[i];
      if ((v > y) !== (b > y) && x < u + (y - v) * (a - u) / (b - v)) contained = !contained;
    }
    return contained;
  };
  const areasAt = (x, y) => outside.filter(area =>
    contains(x, y, area.polygon) && !area.holes?.some(hole => contains(x, y, hole)));

  assert.deepEqual(areasAt(15 / 1400, 15 / 933).map(area => area.name), ["Surroundings"]);
  for (const [x, y] of [[351, 571], [469, 327], [912, 703], [1280, 445], [1100, 453], [838, 784], [603, 428]]) {
    assert.equal(areasAt(x / 1400, y / 933).length, 1, `Outside surface at ${x},${y}`);
  }
  for (const [x, y] of [[600, 116], [131, 824]]) {
    assert.equal(areasAt(x / 1400, y / 933).length, 0, `Room or console at ${x},${y}`);
  }
  const [west] = areasAt(469 / 1400, 327 / 933);
  const [east] = areasAt(912 / 1400, 703 / 933);
  assert.deepEqual(areasAt(620 / 1400, 784 / 933), [west], "west rock cut and power yard form one area");
  assert.deepEqual(areasAt(972 / 1400, 200 / 933), [east], "north and south ravine form one area");
  for (const [powerId, area] of [["P02", west], ["P03", east]]) {
    const power = board.roomCatalog.find(room => room.name === powerId);
    for (const [x, y] of power.polygon) assert.deepEqual(areasAt(x, y), [area], `Entire power symbol ${powerId} is outside`);
  }
});
