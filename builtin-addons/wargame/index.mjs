// TableTop Beamer Built-in SDK Add-on: Wargame / RPG
// Self-contained add-on bundling the Wargame / RPG tabletop mode, Battlemap Library,
// Online Map Sources, Reusable Kits, Roster Importer, Solo AI Director, and modular
// Dashboard / Overlay / HUD client modules.

import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createStaticAssetHandler, defineAddon } from "../../src/server/addon-sdk.mjs";
import { createAiLocalModelsManager } from "./server/ai-local-models.mjs";
import { BUILTIN_KITS, mergeKitIntoBoard } from "./server/platform-kits.mjs";
import { rosterImporterExtension } from "./server/roster-importer.mjs";
import { soloAiDirectorExtension } from "./server/solo-ai-director.mjs";
import { createWargameRouteHandler } from "./server/wargame-routes.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = path.join(__dirname, "config", "boards", "assets");
const PAGE_DIR = path.join(__dirname, "page");

const WARGAME_DEFAULT_BOARD = Object.freeze({
  schema: "tt-beamer.board.v2",
  boardId: "wargame",
  metadata: {
    name: "Wargame / RPG",
    subtitle: "Wargames · RPG · Battlemaps",
    imageSrc: "/config/boards/assets/wargame-surface.svg",
    imageWidth: 1760,
    imageHeight: 1200,
    source: "addon",
    exportable: false,
    deletable: false,
  },
  roomCatalog: [],
  roomClusters: [],
  platform: {
    schema: "tt-beamer.platform.v1",
    gameCategory: "wargame",
    features: {
      physicalScale: true,
      measuringTools: true,
      layers: false,
      terrainOcclusion3d: false,
      tableHud: false,
    },
    physicalSize: { width: 44, height: 30, unit: "in" },
    surface: {
      backgroundMode: "camera-snapshot",
      matContrast: "dark",
      dashboardViewMode: "live-camera",
      liveCameraFps: 10,
      gridOverlay: {
        enabled: false,
        kind: "square",
        spacing: 1,
        unit: "in",
        opacity: 0.28,
        color: "#94a3b8",
        offsetX: 0,
        offsetY: 0,
        showOnProjector: true,
        showOnDashboard: true,
      },
      tableShape: { fitMode: "table-shape", detectedKind: "unknown", contour: null },
    },
  },
  insideFx: { animations: [] },
  outsideFx: { enabled: false, animations: [] },
  roomFx: { animations: [] },
});

const serveStatic = createStaticAssetHandler({
  baseUrl: "/extensions/wargame/",
  rootDir: PAGE_DIR,
});

export default defineAddon({
  id: "wargame",
  name: "Wargame / RPG",
  version: "1.0.0",
  description: "Modular tabletop mode for wargames and RPG battlemaps with table calibration, Fog of War, WebGL2 FX brushes, terrain cutouts, rulers, and Battlemap Library.",
  category: "wargame",
  board: {
    id: "wargame",
    name: "Wargame / RPG",
    subtitle: "Wargames · RPG · Battlemaps",
    imageSrc: "/config/boards/assets/wargame-surface.svg",
    imageWidth: 1760,
    imageHeight: 1200,
    editable: true,
    rawBoard: WARGAME_DEFAULT_BOARD,
    calibrationMode: "table",
    hasCustomStage: false,
    hideClassicBoardPanels: true,
    disableBuiltinRoomClick: true,
    hideWargameDock: false,
    hideXenoAiPanel: true,
    hideCameraEffectsSwitch: true,
    showPlatformFeatures: true,
    disabledSettingsTabs: ["rooms", "areas", "objects"],
    camera: {
      mode: "live",
      highRes: false,
      fps: 10,
      liveFpsControl: true,
    },
  },
  bootModules: [
    "/extensions/wargame/addon-ai-battlemaps.js",
    "/extensions/wargame/runtime-platform-overlay.js",
    "/extensions/wargame/runtime-platform-hud.js",
    "/extensions/wargame/platform-controls.js",
  ],
  dashboardModule: "/extensions/wargame/addon-client.js",
  settings: {
    aiGroup: {
      id: "wargames",
      label: "Wargames / RPG · Battlemaps",
    },
    aiModules: [
      {
        id: "i2v",
        title: "Battlemap Animator (Video)",
        subtitle: "Turn static battlemaps into seamless looping videos",
        scopeLabel: "Runs on your GPU",
        scopeKind: "gpu",
        usesSharedModelAccess: false,
        module: "/extensions/wargame/addon-ai-i2v.js",
      },
      {
        id: "inpaint",
        title: "Battlemap Create & Edit",
        subtitle: "Generate new battlemaps or paint AI edits directly on the map",
        scopeLabel: "Runs on your GPU",
        scopeKind: "gpu",
        usesSharedModelAccess: false,
        module: "/extensions/wargame/addon-ai-inpaint.js",
      },
    ],
  },

  async init(hostApi) {
    hostApi.registerAssetMap?.([
      {
        route: "/config/boards/assets/wargame-surface.svg",
        filePath: path.join(ASSETS_DIR, "wargame-surface.svg"),
        allowedBaseDir: ASSETS_DIR,
      },
    ]);

    hostApi.registerSubExtension?.(rosterImporterExtension);
    hostApi.registerSubExtension?.(soloAiDirectorExtension);

    const rootDir = hostApi.rootDir || process.cwd();
    const aiLocalModels = createAiLocalModelsManager({
      rootDir,
      modelsRootDir: process.env.TT_BEAMER_AI_MODELS_DIR
        ? path.resolve(process.env.TT_BEAMER_AI_MODELS_DIR)
        : path.join(rootDir, "config", "ai-models"),
    });

    hostApi.registerLifecycleHooks?.({
      isBackgroundInstallActive: () => Boolean(aiLocalModels.isBusy?.() ?? aiLocalModels.getStatus()?.installing),
      getCatalogSlice: () => ({
        builtinKits: Object.entries(BUILTIN_KITS).map(([id, kit]) => ({
          id,
          name: kit.name,
          description: kit.description,
        })),
      }),
      applyKit: (board, kitId) => (
        kitId && BUILTIN_KITS[kitId]
          ? mergeKitIntoBoard(board, BUILTIN_KITS[kitId]).board
          : null
      ),
    });

    const battlemapsDir = hostApi.battlemapsDir
      || (process.env.TT_BEAMER_BATTLEMAPS_DIR
        ? path.resolve(process.env.TT_BEAMER_BATTLEMAPS_DIR)
        : path.join(rootDir, "config", "battlemaps"));
    await mkdir(battlemapsDir, { recursive: true }).catch(() => {});

    if (hostApi.platformService && hostApi.parseJsonBody && hostApi.sendJson) {
      const handleWargameRoute = createWargameRouteHandler({
        platformService: hostApi.platformService,
        getActiveBoardId: hostApi.getActiveBoardId ?? (() => "wargame"),
        getBoard: (boardId) => hostApi.boards?.read?.(boardId) ?? null,
        persistBoardFull: hostApi.persistBoardFull ?? null,
        battlemapsDir,
        aiLocalModels,
        readRawBody: hostApi.readRawBody ?? null,
        parseJsonBody: hostApi.parseJsonBody,
        sendJson: hostApi.sendJson,
      });
      hostApi.registerApiRoute?.("/api/platform/battlemaps", handleWargameRoute);
      hostApi.registerApiRoute?.("/api/platform/battlemap", handleWargameRoute);
      hostApi.registerApiRoute?.("/api/platform/kits", handleWargameRoute);
      hostApi.registerApiRoute?.("/api/platform/ai/models", handleWargameRoute);
    }
  },

  async handleAction(action, _payload, ctx) {
    if (action === "get-snapshot") {
      return { ok: true, snapshot: ctx.getSnapshot() };
    }
    return { ok: false, error: `Unknown Wargame add-on action '${action}'.` };
  },

  async handleRequest(req, res) {
    return serveStatic(req, res);
  },
});
