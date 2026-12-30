// TableTop Beamer Built-in SDK Add-on: Nemesis & Nemesis: Lockdown
// Self-contained add-on bundling all 4 official Nemesis/Lockdown boards, board art,
// EdgeCrafter/RF-DETR camera vision catalog, AI Intruder (Xeno) engine, prompts,
// routes, HUD, trigger observer, audio engine, cards, and media resources.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createStaticAssetHandler, defineAddon } from "../../src/server/addon-sdk.mjs";
import { normalizeXenoAiConfig } from "./page/domain/xeno-ai.js";
import { createXenoAiEngine } from "./server/xeno-ai-engine.mjs";
import { createXenoAiRouteHandler } from "./server/xeno-ai-routes.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BOARDS_DIR = path.join(__dirname, "boards");
const ASSETS_DIR = path.join(__dirname, "config", "boards", "assets");
const RESOURCES_DIR = path.join(__dirname, "resources");
const PAGE_DIR = path.join(__dirname, "page");

const BOARD_FILES = [
  "nemesis-board-a.json",
  "nemesis-board-b.json",
  "nemesis-lockdown-a.json",
  "nemesis-lockdown-b.json",
];

function loadBoardDefinitions() {
  const descriptors = [];
  for (const fileName of BOARD_FILES) {
    const filePath = path.join(BOARDS_DIR, fileName);
    if (!existsSync(filePath)) continue;
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    const inner = parsed?.board ?? parsed;
    if (!inner || typeof inner !== "object" || !inner.boardId) continue;
    const isLockdown = String(inner.boardId).includes("lockdown");
    descriptors.push({
      id: inner.boardId,
      name: inner.metadata?.name || inner.boardId,
      subtitle: isLockdown ? "Nemesis: Lockdown" : "Nemesis",
      imageSrc: inner.metadata?.imageSrc || "",
      ...(inner.metadata?.calibrationImageSrc ? { calibrationImageSrc: inner.metadata.calibrationImageSrc } : {}),
      editable: true,
      rawBoard: inner,
      calibrationMode: "board",
      hasCustomStage: false,
      hideClassicBoardPanels: false,
      disableBuiltinRoomClick: false,
      hideWargameDock: true,
      hideXenoAiPanel: false,
      hideCameraEffectsSwitch: false,
      disabledSettingsTabs: [],
      camera: {
        mode: "highres",
        highRes: true,
        fps: 2,
        liveFpsControl: false,
      },
    });
  }
  return descriptors;
}

function loadCameraModels() {
  const modelsPath = path.join(__dirname, "camera-models.json");
  if (!existsSync(modelsPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(modelsPath, "utf8"));
    return Array.isArray(parsed?.models) ? parsed.models : [];
  } catch {
    return [];
  }
}

function collectFilesRecursive(baseDir, routePrefix, allowedBaseDir = baseDir, relParts = []) {
  if (!existsSync(baseDir)) return [];
  const entries = [];
  for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const abs = path.join(baseDir, entry.name);
    const nextParts = [...relParts, entry.name];
    if (entry.isDirectory()) {
      entries.push(...collectFilesRecursive(abs, routePrefix, allowedBaseDir, nextParts));
    } else if (entry.isFile()) {
      entries.push({
        route: `${routePrefix}/${nextParts.join("/")}`,
        filePath: abs,
        allowedBaseDir,
      });
    }
  }
  return entries;
}

const serveStatic = createStaticAssetHandler({
  baseUrl: "/extensions/nemesis/",
  rootDir: PAGE_DIR,
});

let xenoEngine = null;

export default defineAddon({
  id: "nemesis",
  name: "Nemesis & Lockdown",
  version: "1.0.0",
  description: "Nemesis (Boards A/B) and Nemesis: Lockdown (Boards A/B) with camera piece recognition, ship ambience, and AI Intruder Player.",
  category: "boardgame",
  boards: loadBoardDefinitions(),
  cameraModels: loadCameraModels(),
  bootModules: [
    "/extensions/nemesis/runtime-xeno-hud.js",
    "/extensions/nemesis/xeno-ai-controls.js",
    "/extensions/nemesis/addon-ai-vision.js",
  ],
  dashboardModule: "/extensions/nemesis/addon-client.js",
  outputModule: "/extensions/nemesis/output.js",
  outputAudioModule: "/extensions/nemesis/output-audio.js",
  settings: {
    aiGroup: {
      id: "boardgames",
      label: "Board Games · Nemesis & Lockdown",
    },
    aiModules: [
      {
        id: "xeno",
        title: "AI Intruder Player",
        subtitle: "Autonomous AI opponent & voice narrator for Nemesis",
        scopeLabel: "Cloud",
        scopeKind: "cloud",
        usesSharedModelAccess: true,
        module: "/extensions/nemesis/addon-ai-xeno.js",
      },
      {
        id: "vision",
        title: "Piece Recognition",
        subtitle: "Camera AI model for automatic Nemesis animations",
        scopeLabel: "Local · GPU / CPU",
        scopeKind: "local",
        usesSharedModelAccess: false,
        module: "/extensions/nemesis/addon-ai-vision.js",
      },
    ],
  },
  actions: [
    { id: "get-state", label: "Get Nemesis Xeno AI state" },
  ],

  init(hostApi) {
    hostApi.registerAssetMap?.([
      ...collectFilesRecursive(ASSETS_DIR, "/config/boards/assets"),
      ...collectFilesRecursive(RESOURCES_DIR, "/resources"),
    ]);
    hostApi.registerBoardFieldNormalizer?.("xenoAi", (value, boardId) => normalizeXenoAiConfig(value, boardId));

    if (!hostApi.aiProviders || !hostApi.credentialsStore) {
      return;
    }

    const rootDir = hostApi.rootDir || process.cwd();
    const engine = createXenoAiEngine({
      stateFilePath: process.env.TT_BEAMER_XENO_STATE_PATH ?? path.join(rootDir, "config", "runtime-xeno-ai.json"),
      thoughtLogPath: process.env.TT_BEAMER_XENO_THOUGHT_LOG_PATH ?? path.join(rootDir, "logs", "xeno-ai-thoughts.jsonl"),
      lastScanImagePath: process.env.TT_BEAMER_XENO_LAST_SCAN_PATH ?? path.join(rootDir, "logs", "xeno-ai-last-scan.jpg"),
      referenceImagePath: path.join(RESOURCES_DIR, "xeno-ai", "reference", "nemesis-pieces-overhead.jpg"),
      providers: hostApi.aiProviders,
      voiceService: hostApi.voiceService ?? null,
      getSpeechLanguage: hostApi.getSpeechLanguage ?? (() => "en"),
      getActiveBoardId: hostApi.getActiveBoardId ?? (() => "nemesis-board-a"),
      getBoardConfig: (boardId) => hostApi.boards?.read?.(boardId)?.xenoAi ?? null,
      getLatestCameraJpeg: () => hostApi.getCameraSnapshot?.() ?? null,
      getLatestBoardObjects: () => hostApi.vision?.getObjects?.("nemesis") ?? hostApi.vision?.getObjects?.() ?? null,
      isCameraConnected: hostApi.isCameraConnected ?? null,
      getCameraStatus: hostApi.getCameraStatus ?? null,
      publishUpdate(xenoAi) {
        hostApi.broadcast?.({ type: "xeno-ai", xenoAi });
      },
    });
    xenoEngine = engine;

    const handleXenoAiRoute = createXenoAiRouteHandler({
      engine,
      providers: hostApi.aiProviders,
      credentialsStore: hostApi.credentialsStore,
      voiceService: hostApi.voiceService ?? null,
      getSpeechLanguage: hostApi.getSpeechLanguage ?? (() => "en"),
      getActiveBoardId: hostApi.getActiveBoardId ?? (() => "nemesis-board-a"),
      getCalibrationSurface: hostApi.getCalibrationSurface ?? null,
      isCameraConnected: hostApi.isCameraConnected ?? null,
      getCameraStatus: hostApi.getCameraStatus ?? null,
      updateBoardXenoConfig: async (boardId, normalized) => {
        await hostApi.boards?.persistProfile?.(boardId, { xenoAi: normalized });
      },
      parseJsonBody: hostApi.parseJsonBody,
      sendJson: hostApi.sendJson,
    });

    hostApi.registerApiRoute?.("/api/xeno-ai", handleXenoAiRoute);
    hostApi.registerLifecycleHooks?.({
      isBoardOverlayActive: (boardId) => Boolean(engine.isBoardOverlayActive?.(boardId)),
      onBoardChanged: () => engine.onBoardChanged?.(),
      onCameraStatusChanged: () => {
        if (engine.isEnabledFor?.()) engine.onBoardChanged?.();
      },
      onTrackReading: ({ boardId, track, value } = {}) => {
        if (track === "round" && Number.isInteger(value)) {
          void engine.syncTimeTrack({ boardId, value }).catch(() => {});
        }
      },
      getLiveSnapshotSlice: (boardId) => ({
        xenoAi: engine.getPublicSnapshot(boardId),
      }),
    });
  },

  dispose() {
    xenoEngine = null;
  },

  async handleAction(action, _payload, ctx) {
    if (action === "get-state") {
      return {
        ok: true,
        boardId: ctx.boardId,
        xenoAi: xenoEngine ? xenoEngine.getPublicSnapshot(ctx.boardId) : null,
      };
    }
    return { ok: false, error: `Unknown Nemesis add-on action '${action}'.` };
  },

  async handleRequest(req, res) {
    return serveStatic(req, res);
  },
});
