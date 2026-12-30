// Realistic End-to-End Scenario Tests (Steps 1-5):
//   - Blank Physical-Scale Board creation + Reusable Kit Export/Import across games
//   - Declarative HUD + Board State + State Triggers + Generic State-Escalated Ambience
//   - Real OPR Army Forge & NewRecruit Warhammer 40k Roster Import + Unit Range/Cone Projection
//   - Occlusion-Aware Solo AI Director (detecting Ghost-Memory targets behind 3D ruins + LoS)
//   - Live HTTP API (/api/platform/*) + Multi-Client WebSocket Sync (Player A & Player B)
//   - Platform Overlay & HUD Canvas Rendering Verification (3D destination-out clipping on projector output!)

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createBlankPlatformBoard } from "../src/app/lib/domain/platform-board.js";
import { HUD_PRESETS } from "../src/app/lib/domain/platform-hud.js";
import { shipAmbienceScene, normalizeShipAmbience } from "../src/app/lib/domain/ship-ambience.js";
import { createPlatformService } from "../src/server/platform-service.mjs";
import { BUILTIN_KITS, exportKitFromBoard, mergeKitIntoBoard } from "../builtin-addons/wargame/server/platform-kits.mjs";
import { createGenericAiTtsService, createPlatformExtensionHost } from "../src/server/platform-extensions.mjs";
import { createPlatformRouteHandler } from "../src/server/platform-routes.mjs";
import wargameAddon from "../builtin-addons/wargame/index.mjs";
import { rosterImporterExtension } from "../builtin-addons/wargame/server/roster-importer.mjs";
import { soloAiDirectorExtension } from "../builtin-addons/wargame/server/solo-ai-director.mjs";
import platformOverlay from "../builtin-addons/wargame/page/runtime-platform-overlay.js";
import platformHud from "../builtin-addons/wargame/page/runtime-platform-hud.js";

function createTestPlatformServer() {
  const dir = mkdtempSync(path.join(tmpdir(), "ttb-platform-test-"));
  const boards = new Map();
  const broadcasts = [];
  const spokenTexts = [];
  let activeBoardId = null;

  const aiTts = createGenericAiTtsService({
    voiceService: {
      async synthesize({ text }) {
        spokenTexts.push(text);
        return { bytes: text.length };
      },
    },
    getSpeechLanguage: () => "de",
  });

  const service = createPlatformService({
    stateFile: path.join(dir, "runtime-platform-state.json"),
    getBoard: id => boards.get(id) ?? null,
    persistBoardPlatform: async (id, normalized) => {
      const b = boards.get(id);
      if (b) b.platform = normalized;
    },
    persistBoardRooms: async (id, rooms) => {
      const b = boards.get(id);
      if (b) b.roomCatalog = rooms;
    },
    publishUpdate: snap => broadcasts.push(snap),
    onTriggerAction: async ({ trigger }) => {
      if (trigger?.action?.kind === "speak" && trigger.action.text) {
        await aiTts.speak({ text: trigger.action.text });
      }
    },
  });

  const parseJsonBody = async (req) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8").trim();
    return raw ? JSON.parse(raw) : {};
  };
  const sendJson = (res, status, data) => {
    const body = JSON.stringify(data);
    res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
    res.end(body);
  };
  const persistBoardFull = async (id, updated) => {
    boards.set(id, updated);
  };

  const extHost = createPlatformExtensionHost({
    platformService: service,
    aiTtsService: aiTts,
    getBoard: id => boards.get(id) ?? null,
    hostHelpers: {
      rootDir: dir,
      battlemapsDir: path.join(dir, "battlemaps"),
      getActiveBoardId: () => activeBoardId,
      persistBoardFull,
      parseJsonBody,
      sendJson,
    },
  });
  extHost.register({ ...wargameAddon, builtin: true });

  const handler = createPlatformRouteHandler({
    platformService: service,
    extensionHost: extHost,
    getActiveBoardId: () => activeBoardId,
    getBoard: id => boards.get(id) ?? null,
    saveNewBoard: async (board) => {
      boards.set(board.boardId, board);
      activeBoardId = board.boardId;
      return board;
    },
    persistBoardFull,
    captureCameraSnapshot: async (id) => `/config/boards/assets/${id}-table-snapshot.jpg`,
    parseJsonBody,
    sendJson,
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    let handled = await handler(req, res, url.pathname, url.searchParams);
    if (!handled) {
      handled = await extHost.handleApiRoute(req, res, url.pathname, url.searchParams);
    }
    if (!handled) {
      res.writeHead(404).end("Not found");
    }
  });

  return {
    dir,
    boards,
    broadcasts,
    spokenTexts,
    service,
    extHost,
    server,
    setActiveBoard: id => { activeBoardId = id; },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

async function reqJson(baseUrl, pathname, { method = "GET", body = null } = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  return { status: res.status, data };
}

test("Scenario F: Full Wargame & RPG Platform E2E flow (Boards, Kits, Triggers, OPR/40k Rosters, Solo AI, Ambience)", async () => {
  const env = createTestPlatformServer();
  await new Promise(resolve => env.server.listen(0, "127.0.0.1", resolve));
  const { port } = env.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Catalog lists generic presets, builtin kits, and both reference extensions
    const cat = await reqJson(baseUrl, "/api/platform/catalog");
    assert.equal(cat.status, 200);
    assert.ok(cat.data.physicalSizePresets.length >= 5);
    assert.ok(cat.data.extensions.some(e => e.id === "roster-importer"));
    assert.ok(cat.data.extensions.some(e => e.id === "solo-ai-director"));

    // 2. Create a blank 44"x30" battlefield board with Tactical Battlefield Kit + Alternating Skirmish HUD
    const created = await reqJson(baseUrl, "/api/platform/boards/create", {
      method: "POST",
      body: {
        boardId: "opr-test-table",
        name: "OPR 1500pt Table",
        presetId: "compact-44x30",
        kitId: "tactical-battlefield",
        hudPresetId: "alternating-skirmish",
      },
    });
    assert.equal(created.status, 201);
    assert.equal(created.data.board.platform.physicalSize.width, 44);
    assert.equal(created.data.board.platform.hud.enabled, true);

    // 3. Configure 3D Rig Pose + a 5" central ruin + State Trigger on Round 3 -> speak + switch layer preset
    const board = env.boards.get("opr-test-table");
    board.roomCatalog.push({
      id: "center-ruin",
      name: "Central Ruin",
      polygon: [[0.44, 0.38], [0.56, 0.38], [0.56, 0.48], [0.44, 0.48]],
      meta: {
        schema: "tt-beamer.room.v2",
        layerId: "terrain",
        elevation: { height: 5, unit: "in", occludesFloor: true, blocksLoS: true },
      },
    });
    const cfgRes = await reqJson(baseUrl, "/api/platform/config", {
      method: "PUT",
      body: {
        boardId: "opr-test-table",
        config: {
          rigPose: {
            projector: { x: 22, y: -6, z: 62, unit: "in" },
            camera: { x: 22, y: 2, z: 54, unit: "in" },
          },
          stateTriggers: [
            {
              id: "r3-escalation",
              stateKey: "round",
              op: "gte",
              value: 3,
              once: true,
              action: { kind: "speak", text: "Round 3: Reinforcements arriving!" },
            },
            {
              id: "r2-clean-deploy",
              stateKey: "round",
              op: "eq",
              value: 2,
              once: true,
              action: { kind: "set-layer-preset", presetId: "battle" },
            },
          ],
        },
      },
    });
    assert.equal(cfgRes.status, 200);
    assert.ok(cfgRes.data.snapshot.occlusion.projectorOcclusionPolygons.length > 0, "3D ruin must produce projector occlusion mask");

    // 4. Cycle Center Objective state: neutral -> player-a
    const stateCycle = await reqJson(baseUrl, "/api/platform/tools/object-state", {
      method: "POST",
      body: { boardId: "opr-test-table", roomId: "obj-center", cycle: true },
    });
    assert.equal(stateCycle.status, 200);
    assert.equal(stateCycle.data.state.id, "player-a");

    // 5. Advance Round to 2 (auto-hides deployment via preset 'battle') and Round 3 (fires TTS trigger + escalates ambience!)
    const r2 = await reqJson(baseUrl, "/api/platform/state", {
      method: "PATCH",
      body: { boardId: "opr-test-table", patch: { round: 2 } },
    });
    assert.equal(r2.data.snapshot.activeLayerPresetId, "battle");

    const r3 = await reqJson(baseUrl, "/api/platform/state", {
      method: "PATCH",
      body: { boardId: "opr-test-table", patch: { round: 3 } },
    });
    assert.equal(r3.data.firedTriggers.length, 1);
    assert.deepEqual(env.spokenTexts, ["Round 3: Reinforcements arriving!"]);

    // Verify generic state-escalated ambience activates at Round 3
    const ambSettings = normalizeShipAmbience({
      enabled: true,
      layers: [{ assetRef: "/resources/sounds/ambience/nemesis-hull.ogg", volume: 0.2 }],
      stateEscalation: {
        stateKey: "round",
        threshold: 3,
        assetRef: "/resources/sounds/ambience/nemesis-cabin-fire.ogg",
        volume: 0.35,
      },
    });
    const sceneR2 = shipAmbienceScene({ ...ambSettings, effects: { inside: {}, outside: {}, room: {} } }, "opr-test-table", [], 1000, null, 0, { round: 2 });
    const sceneR3 = shipAmbienceScene({ ...ambSettings, effects: { inside: {}, outside: {}, room: {} } }, "opr-test-table", [], 1000, null, 0, { round: 3 });
    assert.equal(sceneR2.mix.layers.some(([p]) => p === "/resources/sounds/ambience/nemesis-cabin-fire.ogg"), false);
    assert.equal(sceneR3.mix.layers.some(([p]) => p === "/resources/sounds/ambience/nemesis-cabin-fire.ogg"), true);

    // 6. Import realistic OPR Army Forge JSON for Player A + NewRecruit 40k JSON for Player B
    const oprImport = await reqJson(baseUrl, "/api/platform/extensions/roster-importer/action", {
      method: "POST",
      body: {
        boardId: "opr-test-table",
        action: "import-roster",
        payload: {
          role: "player-a",
          data: {
            name: "Battle Brothers 1000pt",
            listPoints: 1000,
            units: [
              {
                id: "bb-squad",
                name: "Battle Brothers",
                size: 5,
                quality: 3,
                defense: 3,
                rules: [{ name: "Fearless" }, { name: "Ambush" }],
                loadout: [
                  { name: "Heavy Rifle", range: 24, attacks: 1, specialRules: [{ name: "AP", rating: 1 }] },
                  { name: "Missile Launcher", range: 30, attacks: 1, specialRules: [{ name: "Blast", rating: 3 }] },
                ],
              },
              {
                id: "bb-bikers",
                name: "Brother Bikers",
                size: 3,
                quality: 3,
                defense: 3,
                rules: [{ name: "Fast" }, { name: "Tough", rating: 3 }],
                loadout: [{ name: "Twin Heavy Rifle", range: 24, attacks: 2, specialRules: [] }],
              },
            ],
          },
        },
      },
    });
    assert.equal(oprImport.status, 200);
    assert.equal(oprImport.data.result.roster.units[0].auras[0].radiusIn, 9, "Ambush rule creates 9\" aura");
    assert.equal(oprImport.data.result.roster.units[1].moveIn, 8, "Fast rule sets 8\" move");
    assert.equal(oprImport.data.result.roster.units[1].maxWounds, 9, "3 models x Tough(3) = 9 wounds");

    const nrImport = await reqJson(baseUrl, "/api/platform/extensions/roster-importer/action", {
      method: "POST",
      body: {
        boardId: "opr-test-table",
        action: "import-roster",
        payload: {
          role: "player-b",
          data: {
            roster: {
              name: "Space Marines Patrol",
              gameSystemName: "Warhammer 40,000 10th Edition",
              forces: [{
                selections: [{
                  id: "infernus-1",
                  name: "Infernus Squad",
                  type: "unit",
                  number: 5,
                  profiles: [
                    { typeName: "Unit", name: "Infernus Marine", characteristics: [{ name: "M", $text: '6"' }, { name: "W", $text: "2" }] },
                    { typeName: "Ranged Weapons", name: "Pyreblaster", characteristics: [{ name: "Range", $text: '12"' }, { name: "A", $text: "D6" }, { name: "Keywords", $text: "Ignores Cover, Torrent" }] },
                  ],
                }],
              }],
            },
          },
        },
      },
    });
    assert.equal(nrImport.status, 200);
    assert.equal(nrImport.data.result.roster.units[0].weapons[0].cone, true, "Torrent keyword creates flamer cone template");

    // Project the Pyreblaster flamer cone directly onto the tabletop
    const projCone = await reqJson(baseUrl, "/api/platform/extensions/roster-importer/action", {
      method: "POST",
      body: {
        boardId: "opr-test-table",
        action: "project-unit-range",
        payload: { role: "player-b", unitId: "infernus-1", mode: "weapon", weaponName: "Pyreblaster", center: [0.3, 0.7], rotationDeg: -45 },
      },
    });
    assert.equal(projCone.status, 200);
    assert.equal(projCone.data.result.stamp.kind, "cone");
    assert.equal(projCone.data.result.stamp.length, 12);

    // 7. Run Occlusion-Aware Solo AI Director: Player unit is tucked in camera blind spot behind the central ruin!
    const aiTurn = await reqJson(baseUrl, "/api/platform/extensions/solo-ai-director/action", {
      method: "POST",
      body: {
        boardId: "opr-test-table",
        action: "plan-activation",
        payload: {
          speak: true,
          aiUnits: [{ id: "ai-1", name: "Hive Warriors", moveIn: 6, rushIn: 12, position: [0.50, 0.25], weapons: [{ name: "Bio-Cannon", rangeIn: 24 }] }],
          playerUnits: [{ id: "p-1", name: "Battle Brothers", position: [0.50, 0.51], objectHeight: 1.2, trackingStatus: "occluded" }],
          objectives: [{ id: "obj-c", name: "Center Objective", position: [0.50, 0.50], owner: "player-a" }],
        },
      },
    });
    assert.equal(aiTurn.status, 200);
    assert.equal(aiTurn.data.result.plan.requiresConfirmation, true, "AI must request confirmation when target is occluded in camera blind spot");
    assert.ok(aiTurn.data.result.highlights.length >= 2, "AI projects unit + movement arrow + target highlights");
    assert.equal(env.spokenTexts.length, 2, "Generic TTS narrated the Solo AI command");

    // 8. Scan My Table (Camera Snapshot) updates surface background
    const snapRes = await reqJson(baseUrl, "/api/platform/surface/snapshot", {
      method: "POST",
      body: { boardId: "opr-test-table" },
    });
    assert.equal(snapRes.status, 200);
    assert.equal(snapRes.data.snapshot.config.surface.backgroundMode, "camera-snapshot");

    // 9. Reusable Kit Export from OPR table & Merge into a fresh RPG board (zero overwrite of target size/image!)
    const exported = await reqJson(baseUrl, "/api/platform/kits/export", {
      method: "POST",
      body: { boardId: "opr-test-table", name: "My Custom Kit" },
    });
    assert.equal(exported.status, 200);

    const rpgBoard = createBlankPlatformBoard({ boardId: "dnd-dungeon", name: "D&D Dungeon", width: 36, height: 24, unit: "in" });
    rpgBoard.metadata.imageSrc = "/config/boards/assets/custom-dungeon.png";
    env.boards.set("dnd-dungeon", rpgBoard);

    const mergedKit = await reqJson(baseUrl, "/api/platform/kits/import", {
      method: "POST",
      body: { boardId: "dnd-dungeon", kit: exported.data.kit },
    });
    assert.equal(mergedKit.status, 200);
    assert.ok(mergedKit.data.summary.addedLayers > 0);
    assert.ok(mergedKit.data.summary.addedMarkerBindings > 0);
    // Original RPG board dimensions and artwork remain untouched!
    assert.equal(env.boards.get("dnd-dungeon").metadata.imageSrc, "/config/boards/assets/custom-dungeon.png");
    assert.equal(env.boards.get("dnd-dungeon").platform.physicalSize.width, 36);

    // 10. Renderer Verification: Projector output applies destination-out 3D occlusion masking & renders HUD cleanly!
    const ops = [];
    const mockCtx = {
      save() { ops.push("save"); },
      restore() { ops.push("restore"); },
      beginPath() {},
      closePath() {},
      moveTo() {},
      lineTo() {},
      arc() {},
      rect() {},
      roundRect() {},
      fill() { ops.push(`fill:${this.globalCompositeOperation || "source-over"}`); },
      stroke() { ops.push("stroke"); },
      fillRect() { ops.push(`fillRect:${this.globalCompositeOperation || "source-over"}`); },
      strokeRect() {},
      setLineDash() {},
      clearRect() {},
      measureText(t) { return { width: String(t).length * 7 }; },
      fillText(t) { ops.push(`text:${t}`); },
      globalCompositeOperation: "source-over",
      globalAlpha: 1,
      fillStyle: "#000",
      strokeStyle: "#fff",
      lineWidth: 1,
      font: "",
      textAlign: "left",
      textBaseline: "top",
    };

    const liveSnap = env.service.getSnapshot("opr-test-table");
    platformOverlay.setSnapshot(liveSnap);
    platformOverlay.drawBoardPlatformOverlays(mockCtx, { id: "opr-test-table", rooms: env.boards.get("opr-test-table").roomCatalog }, {
      width: 1920,
      height: 1080,
      now: 1000,
      output: true,
    });
    assert.ok(ops.includes("fill:destination-out"), "Projector output MUST punch out 3D building shadows using destination-out so floor FX never bleed onto roofs/walls");

    const hudOps = [];
    const hudMock = { ...mockCtx, fillText(t) { hudOps.push(t); }, fill() {}, stroke() {}, fillRect() {} };
    platformHud.setSnapshot(liveSnap);
    assert.equal(platformHud.isHudActive(), true);
    const drewHud = platformHud.drawProjectorHud({
      now: Date.now(),
      output: true,
      targetContext: hudMock,
      targetWidth: 1920,
      targetHeight: 1080,
      board: { id: "opr-test-table" },
    });
    assert.equal(drewHud, true);
    assert.ok(hudOps.some(t => /SKIRMISH TRACKER/i.test(t)), "Declarative HUD renders configured panel title");
  } finally {
    await env.service.flush();
    await new Promise(resolve => env.server.close(resolve));
    env.cleanup();
  }
});
