// TableTop Beamer Built-in SDK Add-on: Wargame / RPG
// Provides the modular tabletop mode for wargames and RPG battlemaps with table
// calibration, Fog of War, WebGL2 FX brushes, terrain cutouts, rulers, and live
// camera table tracking — using the exact same SDK contract as external add-ons.

import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createStaticAssetHandler, defineAddon } from "../../src/server/addon-sdk.mjs";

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
    source: "builtin-addon",
    builtin: true,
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
  description: "Modular tabletop mode for wargames and RPG battlemaps with table calibration, Fog of War, WebGL2 FX brushes, terrain cutouts, and rulers.",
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
  dashboardModule: "/extensions/wargame/addon-client.js",

  async init(hostApi) {
    hostApi.registerAssetMap?.([
      {
        route: "/config/boards/assets/wargame-surface.svg",
        filePath: path.join(ASSETS_DIR, "wargame-surface.svg"),
        allowedBaseDir: ASSETS_DIR,
      },
    ]);
    const rootDir = hostApi.rootDir || process.cwd();
    const battlemapsDir = process.env.TT_BEAMER_BATTLEMAPS_DIR
      ? path.resolve(process.env.TT_BEAMER_BATTLEMAPS_DIR)
      : path.join(rootDir, "config", "battlemaps");
    await mkdir(battlemapsDir, { recursive: true }).catch(() => {});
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
