import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import polygonClipping from "polygon-clipping";
import layout from "../src/app/lib/domain/play-area-layout.cjs";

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
  const window = { TT_BEAMER_PLAY_AREA_LAYOUT: layout };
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
  const window = { TT_BEAMER_PLAY_AREA_LAYOUT: layout };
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

test("legacy packages retain Outside IDs, convert single hulls and preserve empty layouts", () => {
  const hull = [[.1, .1], [.8, .1], [.8, .8], [.1, .8]];
  const yard = { id: "roof-yard", name: "Roof yard", kind: "outside", polygon: [[.3, .3], [.6, .3], [.4, .5]] };
  const migrated = layout.migratePlayAreaProfile({
    playAreas: [{ id: "hull", points: hull }, yard],
    selectedPlayAreaId: yard.id,
  });
  assert.deepEqual(migrated.playAreas[0].holes, [hull]);
  assert.deepEqual(migrated.playAreas[1], yard);
  assert.equal(migrated.selectedPlayAreaId, yard.id);
  assert.deepEqual(layout.migratePlayAreaProfile(migrated), migrated);
  assert.deepEqual(layout.migratePlayAreaProfile({ shipPolygon: hull }).playAreas[0].holes, [hull]);
  assert.deepEqual(layout.migratePlayAreaProfile({}).playAreas[0].holes, [layout.DEFAULT_SHIP_POLYGON]);
  assert.deepEqual(layout.migratePlayAreaProfile({ playAreas: [] }), {
    playAreaLayoutVersion: layout.PLAY_AREA_LAYOUT_VERSION, playAreas: [], selectedPlayAreaId: null,
  });
});

test("Lockdown A joins adjacent outside regions and cuts sandstorm holes around outdoor power symbols", (t) => {
  const file = new URL("../extensions/nemesis/boards/nemesis-lockdown-a.json", import.meta.url);
  let raw;
  try { raw = readFileSync(file, "utf8"); } catch { t.skip("Requires optional Nemesis add-on in extensions/nemesis"); return; }
  const { board } = JSON.parse(raw);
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
    assert.equal(area.holes?.length, 1, `${area.id} cuts a hole around ${powerId}`);
    const cx = power.polygon.reduce((sum, [x]) => sum + x, 0) / power.polygon.length;
    const cy = power.polygon.reduce((sum, [, y]) => sum + y, 0) / power.polygon.length;
    assert.deepEqual(areasAt(cx, cy), [], `Power symbol ${powerId} center is shielded from outside effects`);
    for (const [x, y] of power.polygon) assert.deepEqual(areasAt(x, y), [], `Entire power symbol ${powerId} is shielded from outside effects`);
  }
});

test("Lockdown B has a printed-board image and shields rooms and corridors from Outside effects", (t) => {
  let raw;
  try { raw = readFileSync(new URL("../extensions/nemesis/boards/nemesis-lockdown-b.json", import.meta.url), "utf8"); } catch { t.skip("Requires optional Nemesis add-on in extensions/nemesis"); return; }
  const { board } = JSON.parse(raw);
  const image = readFileSync(new URL(`../extensions/nemesis${board.metadata.imageSrc}`, import.meta.url));
  assert.equal(image.readUInt32BE(16), 2500);
  assert.equal(image.readUInt32BE(20), 1667);
  assert.equal(board.playAreaLayoutVersion, layout.PLAY_AREA_LAYOUT_VERSION);
  assert.deepEqual(board.playAreas.map(area => area.id), ["outside-surroundings", "outside-central-power"]);
  const outside = polygonClipping.union(board.playAreas.map(area => [area.polygon, ...(area.holes ?? [])]));
  const lights = board.roomCatalog.filter(room => /^R\d+$/.test(room.name));
  assert.equal(lights.length, 12);
  for (const light of lights) {
    assert.ok(board.defaultAnimations.some(animation =>
      animation.roomId === light.id && animation.roomAssetRef === "solid-color" && animation.colorHex === "#ff0000"));
  }
  const centralPower = board.playAreas.find(area => area.id === "outside-central-power");
  assert.equal(centralPower.holes?.length, 1, "outside-central-power cuts a hole around P02");
  for (const room of board.roomCatalog) {
    if (room.meta?.projectionObject || lights.includes(room)) continue;
    const surface = [room.polygon];
    if (room.name === "TC" || /^Mine light \d+$/.test(room.name)) {
      assert.deepEqual(polygonClipping.difference(surface, outside), [], `${room.name} should be entirely outside`);
    } else {
      const overlap = polygonClipping.intersection(surface, outside).reduce((total, [boundary, ...holes]) =>
        total + layout.getNormalizedPolygonArea(boundary)
          - holes.reduce((sum, hole) => sum + layout.getNormalizedPolygonArea(hole), 0), 0);
      assert.ok(overlap < layout.getNormalizedPolygonArea(room.polygon) * .007,
        `${room.name} should remain inside`);
    }
  }
});

test("Lockdown defaults illuminate the corresponding printed alert rooms and the three Mars mine lights", (t) => {
  for (const [side, roomNumber] of [["a", "012"], ["b", "017"]]) {
    let raw;
    try { raw = readFileSync(new URL(`../extensions/nemesis/boards/nemesis-lockdown-${side}.json`, import.meta.url), "utf8"); } catch { t.skip("Requires optional Nemesis add-on in extensions/nemesis"); return; }
    const { board } = JSON.parse(raw);
    const room = board.roomCatalog.find(entry => entry.name === roomNumber);
    const consoles = board.roomFx.animations.find(effect => effect.id === "alert-room-consoles");
    assert.deepEqual(consoles.defaultRoomIds, [room.id]);
    assert.equal(consoles.assetRef, "console-lighting");
    assert.ok(consoles.consoleLights.some(light => light.pattern === "screen"));
    const strips = consoles.consoleLights.filter(light => light.pattern === "chase-inward");
    assert.ok(strips.filter(light => light.y < .22).length >= 2);
    assert.ok(strips.filter(light => light.y > .80).length >= 2);
    const power = board.roomFx.animations.find(effect => effect.id === board.roomFx.selectedAnimationId);
    assert.equal(power.assetRef, "power-light");
    assert.equal(power.defaultRoomIds, undefined);
    assert.ok(power.shutdownSoundAssetRef.endsWith("lockdown-power-drop.mp3"));
    assert.equal(power.clusterSoundMode, "once");
    assert.equal(power.soundLoop, false);
    assert.ok(power.clusterSoundAssetRef.endsWith("lockdown-cluster-power-engage.mp3"));
    assert.ok(power.clusterShutdownSoundAssetRef.endsWith("lockdown-cluster-power-drop.mp3"));
    assert.ok(power.clusterStartWindowMs > 3000 && power.clusterStartWindowMs + power.powerWarmupMaxMs <= 6000);
    assert.ok(power.clusterShutdownWindowMs > 3000 && power.clusterShutdownWindowMs + power.fadeDurationMs <= 6000);
    const generator = board.roomFx.animations.find(effect => effect.assetRef === "generator-status");
    const standby = board.roomFx.animations.find(effect => effect.assetRef === "generator-standby");
    const elevatorLight = board.roomFx.animations.find(effect => effect.id === "elevator-light");
    const powerSlotIds = ["P01", "P02", "P03"].map(name => board.roomCatalog.find(entry => entry.name === name).id);
    assert.equal(generator.replacesAnimationId, standby.id);
    assert.equal(standby.defaultRoomIds, undefined);
    assert.deepEqual(generator.cameraTrigger.roomIds, powerSlotIds);
    assert.deepEqual(standby.cameraTrigger.roomIds, powerSlotIds);
    assert.deepEqual(elevatorLight.cameraTrigger.roomIds, ["elevator"]);
    const mines = board.roomFx.animations.find(effect => effect.id === "mine-lamps");
    if (side === "a") assert.equal(mines, undefined);
    else {
      assert.equal(mines.defaultRoomIds.length, 3);
      assert.ok(mines.defaultRoomIds.every(id => board.roomCatalog.find(room => room.id === id)?.name.startsWith("Mine light")));
      assert.ok(mines.consoleLights.some(light => light.pattern === "flash"));
    }
  }
});
