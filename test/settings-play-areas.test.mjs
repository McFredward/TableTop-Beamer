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
  let areas = [{ id: "courtyard", name: "Courtyard", kind: "outside", polygon: outline }];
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
  assert.equal(selected, "courtyard");
  undo.redo();
  assert.equal(areas.length, 2);
  assert.equal(selected, "other-area");
  undo.pushUndoState("Change coverage");
  areas = areas.map(area => area.id === selected ? { ...area, kind: "outside" } : area);
  undo.undo();
  assert.equal(areas.find(area => area.id === selected).kind, undefined);
});

test("Lockdown A fills the interior courtyards and ravines while preserving their consoles", () => {
  const file = new URL("../config/boards/nemesis-lockdown-a.json", import.meta.url);
  const { board } = JSON.parse(readFileSync(file, "utf8"));
  const outside = board.playAreas.filter(area => area.kind === "outside");
  const countAt = (x, y) => outside.filter(({ polygon }) => {
    let contained = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
      const [u, v] = polygon[j], [a, b] = polygon[i];
      if ((v > y) !== (b > y) && x < u + (y - v) * (a - u) / (b - v)) contained = !contained;
    }
    return contained;
  }).length;

  for (const [x, y] of [[351, 571], [469, 327], [912, 703], [1280, 445], [1100, 453]]) {
    assert.equal(countAt(x / 1400, y / 933), 1, `Outside surface at ${x},${y}`);
  }
  for (const [x, y] of [[600, 116], [838, 784], [999, 778], [536, 784], [131, 824], [603, 428]]) {
    assert.equal(countAt(x / 1400, y / 933), 0, `Room or console at ${x},${y}`);
  }
});
