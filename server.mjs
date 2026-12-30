import { createServer } from "node:http";
import { createCameraReceiver } from "./src/server/camera-receiver.mjs";
import { createOutputCameraUpload, isLoopbackPeerAddress } from "./src/server/output-camera-upload.mjs";
import { cameraFrameId, createCameraVision, getCameraModelPresets, isLocalCameraRequest, sendCameraFrame } from "./src/server/camera-vision.mjs";
import {
  buildClusterStaggerSchedule, createCameraAutomation, createCameraClusterAnimations,
  rememberCameraStops, removeCameraAnimations, resolveCameraSlotCluster,
} from "./src/server/camera-automation.mjs";
import { trackActivation, trackAnimationBindings } from "./src/app/runtime/vision/game-observer.js";
import { animationEventKey, animationGateOpen, cameraAnimationEvents, eventConditionClasses,
  isHeldEvent, isTrackEvent } from "./src/app/runtime/vision/animation-camera-events.js";
import { capturePowerLights, effectStartTime, jumpAbortSettings, makeEffectSequence, makeJumpAbortTransition,
  presentationFor, varySoundPlaybackRate } from "./src/app/lib/domain/effect-sequence.js";
import { normalizeSpeechLanguage, speechAssetForLanguage } from "./src/app/lib/domain/speech-language.js";
import { boardShipAmbience, hasAlienAmbienceSounds, normalizeShipAmbience } from "./src/app/lib/domain/ship-ambience.js";
import playAreaLayout from "./src/app/lib/domain/play-area-layout.cjs";
import {
  createManagedVision,
  downloadVisionCheckpoint,
  inspectVisionSettings,
  localVisionOptions,
  saveVisionSettings,
} from "./src/server/managed-vision.mjs";
import { createDiagnosticCollector, rotateLogFileIfOversized } from "./src/server/diagnostics.mjs";
import { createCameraPairing, readPairedCameraAddress } from "./src/server/camera-pairing.mjs";
import { createPiOutput, isLocalPiRequest, readPiLauncher } from "./src/server/pi-output.mjs";
import { createCalibrationSession } from "./src/server/calibration-session.mjs";
import { createProjectionObjects } from "./src/server/projection-objects.mjs";
import { createReleaseUpdater, isLocalUpdateRequest, UPDATE_EXIT_CODE } from "./src/server/release-update.mjs";
import { normalizeProjectionObject } from "./src/app/lib/domain/projection-objects.js";
import { createXenoCredentialsStore } from "./src/server/xeno-ai-credentials.mjs";
import { createXenoAiProviders, extractJsonFromText, resolveCliBinary } from "./src/server/xeno-ai-providers.mjs";
import { createXenoVoiceService } from "./src/server/xeno-ai-voice.mjs";
import { normalizePlatformConfig, normalizeTableShape } from "./src/app/lib/domain/platform-board.js";
import { createPlatformService } from "./src/server/platform-service.mjs";
import { createGenericAiTtsService, createPlatformExtensionHost } from "./src/server/platform-extensions.mjs";
import { readDisabledDeveloperAddonIds } from "./src/server/extension-catalog.mjs";
import { createExtensionInstaller } from "./src/server/extension-installer.mjs";
import { BOARD_PACKAGE_STATE_FILE, createBoardPackageAddonAdapter } from "./src/server/board-package-addon.mjs";
import { createPlatformRouteHandler } from "./src/server/platform-routes.mjs";
import { createBuiltinAddonsRegistry, readBuiltinBoardPackageSync } from "./src/server/builtin-addons.mjs";
import appInfo from "./package.json" with { type: "json" };
import outputCameraDefaults from "./config/output-camera.json" with { type: "json" };
import { isIPv4 } from "node:net";
import { readFile, writeFile, stat, appendFile, mkdir, readdir, rename, unlink } from "node:fs/promises";
import { createReadStream, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createFairQueueState,
  dequeueFairMutation,
  createApplySliceController,
} from "./src/live/hf9-command-pipeline.mjs";
import { bootSsrRenderHost, setActiveSsrRenderHost, shutdownSsrRenderHost, getActiveSsrRenderHost } from "./src/server/ssr-render-host.mjs";
import { bootMediasoupRouter, shutdownMediasoupRouter, purgeStaleMediasoupWorker, setOnRouterRecreated, getAnnouncedIp } from "./src/server/ssr-mediasoup-router.mjs";
import { attachWebRtcSignaling } from "./src/server/ssr-webrtc-signaling.mjs";
import { buildSsrReadyResponse } from "./src/server/ssr-ready-handler.mjs";
import { ensureMediasoupClientBundle, readMediasoupClientBundle, MEDIASOUP_CLIENT_BUNDLE_PATH } from "./src/server/ssr-stream-publisher.mjs";
// active-animations persistence (in-session writer; cold-start
// restore was retired in Phase 43 per operator request) + align-mode
// grid round-trip.
import {
  persistRunningAnimations, flushRunningAnimations,
  loadActiveGrid, persistActiveGrid, flushActiveGrid,
} from "./src/server/ssr-state-restore.mjs";
// Phase 31 Plan 04: serverRendering config schema (5 enum settings) + live-sync.
import {
  validateServerRenderingPatch,
  applyServerRenderingPatch,
  readFullConfig as readServerRenderingFullConfig,
  scheduleServerRenderingWrite,
  SERVER_RENDERING_DEFAULTS,
  resolveEffectiveCodec,
  defaultCodecForBoard,
} from "./src/server/ssr-server-rendering-config.mjs";
// Phase-31 h15: hardware-agnostic resource header helper (Connection: close
// for /resources/animations/* etc.) — see module header for rationale.
import { buildStaticResourceHeaders } from "./src/server/static-resource-headers.mjs";
import { resolvePublicStaticFile, verifyRealStaticPath } from "./src/server/static-file-security.mjs";

// Phase 32 D-B5: module-scoped signalingState reference so the /api/ssr/ready
// route handler can read state.videoProducer without touching the boot block.
let signalingState = null;

const HOST = process.env.HOST ?? "0.0.0.0";
const PORT = Number(process.env.PORT ?? 4173);
const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const releaseUpdater = createReleaseUpdater({ root: ROOT_DIR, currentVersion: appInfo.version,
  managed: process.env.TT_BEAMER_UPDATE_LAUNCHER === "1",
  restart: () => void shutdownServer(UPDATE_EXIT_CODE),
});
const OUTPUT_RECEIVER_DIR = "src/app/runtime/output-receiver";
const outputRevisionHash = createHash("sha256");
for (const file of [
  "output.html", "src/styles.css", "src/app/lib/shared/runtime-env.js", "src/app/lib/domain/ship-ambience.js",
  "src/app/lib/domain/play-area-layout.cjs", "src/app/runtime/core/polygon-contract.js",
  ...readdirSync(path.join(ROOT_DIR, OUTPUT_RECEIVER_DIR)).filter(name => name.endsWith(".js")).sort()
    .map(name => `${OUTPUT_RECEIVER_DIR}/${name}`),
]) {
  outputRevisionHash.update(file).update(readFileSync(path.join(ROOT_DIR, file)));
}
const OUTPUT_REVISION = outputRevisionHash.digest("hex").slice(0, 16);
const PAIRED_CAMERA_PATH = process.env.TT_BEAMER_PAIRED_CAMERA_PATH ?? path.join(ROOT_DIR, "config", "runtime-output-camera.json");
const nativeCameraUrl = process.env.TT_BEAMER_CAMERA_URL;
const fixedCameraAddress = process.env.TT_BEAMER_OUTPUT_CAMERA_IP;
const cameraSetupAvailable = fixedCameraAddress === undefined && !nativeCameraUrl;
const cameraReceiver = createCameraReceiver({ sourceUrl: nativeCameraUrl });
const outputCamera = createOutputCameraUpload({
  address: cameraSetupAvailable ? readPairedCameraAddress(PAIRED_CAMERA_PATH) ?? outputCameraDefaults.piAddress : fixedCameraAddress,
  defaultFps: 2,
  defaultHighRes: true,
});
let platformLiveCameraFps = 10;
function isLiveTrackCameraBoard(boardId) {
  const bId = normalizeNonEmptyString(boardId);
  if (!bId) return false;
  const board = readConfiguredBoard(bId);
  const plat = board?.platform;
  return Boolean(plat && (
    plat.gameCategory === "wargame"
    || plat.gameCategory === "rpg"
    || plat.boardType === "freeform"
    || plat.boardType === "table"
    || plat.cameraMode === "live-track"
  ));
}
function isAddonLiveCameraBoard(board) {
  const addonCam = board?.platform?.addon?.board?.camera;
  if (!addonCam || typeof addonCam !== "object") return false;
  return addonCam.mode === "live" || addonCam.highRes === false || addonCam.liveFpsControl === true;
}
function syncCameraStreamModeForBoard(boardId = getPlatformActiveBoardId()) {
  if (calibration?.current?.()) {
    outputCamera.setHighResMode?.(true);
    return;
  }
  const board = readConfiguredBoard(boardId);
  const addonCam = board?.platform?.addon?.board?.camera;
  if (addonCam && typeof addonCam === "object") {
    if (isAddonLiveCameraBoard(board)) {
      const savedFps = Number(platformService?.getSnapshot?.(boardId)?.config?.surface?.liveCameraFps);
      const targetFps = Number.isFinite(savedFps) && savedFps >= 1 && savedFps <= 30
        ? Math.round(savedFps)
        : (Number.isFinite(Number(addonCam.fps)) ? Math.round(Number(addonCam.fps)) : platformLiveCameraFps);
      outputCamera.setHighResMode?.(targetFps <= 2);
      outputCamera.setTargetFps?.(targetFps);
    } else {
      outputCamera.setHighResMode?.(addonCam.highRes !== false);
      outputCamera.setTargetFps?.(Number.isFinite(Number(addonCam.fps)) ? Number(addonCam.fps) : 2);
    }
    return;
  }
  if (isLiveTrackCameraBoard(boardId)) {
    const savedFps = Number(platformService?.getSnapshot?.(boardId)?.config?.surface?.liveCameraFps);
    const targetFps = Number.isFinite(savedFps) && savedFps >= 1 && savedFps <= 30
      ? Math.round(savedFps)
      : platformLiveCameraFps;
    outputCamera.setHighResMode?.(targetFps <= 2);
    outputCamera.setTargetFps?.(targetFps);
  } else {
    outputCamera.setHighResMode?.(true);
    outputCamera.setTargetFps?.(2);
  }
}
const cameraInput = () => outputCamera.enabled ? outputCamera : cameraReceiver;
const cameraVision = createCameraVision({ latestFrame: () => cameraInput().latestFrame() });
const cameraAutomation = createCameraAutomation();
const managedVision = createManagedVision({ ...localVisionOptions({ root: ROOT_DIR }), vision: cameraVision });
let visionDownloadState = {
  active: false,
  checkpoint: null,
  fileName: null,
  receivedBytes: 0,
  totalBytes: 0,
  percent: 0,
  error: "",
};
function buildVisionSettingsPayload() {
  const settings = inspectVisionSettings({ root: ROOT_DIR });
  const modelId = settings.modelId || getCameraModelPresets()[0]?.id || "";
  return {
    settings,
    status: modelId ? cameraVision.modelStatus(modelId) : { phase: "not-connected" },
    automation: cameraAutomation.status(),
    cameraConnected: Boolean(cameraInput().latestFrame()),
    managed: modelId ? managedVision.manages(modelId) : false,
    download: { ...visionDownloadState },
  };
}
let cameraObservationViews = 0;
process.on("exit", () => managedVision.stop());
const cameraPairing = createCameraPairing({ file: PAIRED_CAMERA_PATH, setAddress: outputCamera.setAddress });
const PI_LAUNCHER_ROUTE = "/scripts/setup-pi-output.sh";
const V4L2_UPLOADER_ROUTE = "/scripts/v4l2-camera-uploader.py";
const WIN_LAUNCHER_ROUTE = "/scripts/setup-windows-output.ps1";
const piOutput = createPiOutput({
  stateFile: path.join(ROOT_DIR, "config", "runtime-output-pi.json"),
  launcherFile: path.join(ROOT_DIR, PI_LAUNCHER_ROUTE.slice(1)),
  configuredAddress: () => fixedCameraAddress ?? readPairedCameraAddress(PAIRED_CAMERA_PATH),
  issueToken: address => cameraSetupAvailable && readPairedCameraAddress(PAIRED_CAMERA_PATH) !== address
    ? cameraPairing.issue().token : null,
});
const calibration = createCalibrationSession();
const projectionObjects = createProjectionObjects({
  file: path.join(ROOT_DIR, "config", "runtime-projection-objects.json"),
  getRooms: readProjectionObjectRooms,
  publish(objects) {
    for (const { role, socket } of liveClients.values()) {
      if (role === "control" || role === "final-output") sendLiveSocketMessage(socket, { type: "projection-objects", objects });
    }
  },
  onMove(event) {
    triggerProjectionObjectMoveAnimations(event);
  },
});
const xenoAiCredentials = createXenoCredentialsStore({
  filePath: process.env.TT_BEAMER_AI_CREDENTIALS_PATH ?? path.join(ROOT_DIR, "config", "ai-credentials.local.json"),
});
const xenoAiProviders = createXenoAiProviders({
  credentialsStore: xenoAiCredentials,
});
const xenoAiVoice = createXenoVoiceService({
  runtimeDir: process.env.TT_BEAMER_XENO_VOICE_DIR ?? path.join(ROOT_DIR, "config", "xeno-voice-runtime"),
  credentialsStore: xenoAiCredentials,
  autoDownloadPiper: false,
});
const genericAiTts = createGenericAiTtsService({
  providers: xenoAiProviders,
  voiceService: xenoAiVoice,
  credentialsStore: xenoAiCredentials,
  getSpeechLanguage: () => speechLanguage,
});
const BATTLEMAPS_DIR = process.env.TT_BEAMER_BATTLEMAPS_DIR
  ? path.resolve(process.env.TT_BEAMER_BATTLEMAPS_DIR)
  : path.join(ROOT_DIR, "config", "battlemaps");
const BOARD_STORAGE_DIR = process.env.TT_BEAMER_BOARDS_DIR
  ? path.resolve(process.env.TT_BEAMER_BOARDS_DIR)
  : path.join(ROOT_DIR, "config", "boards");
const BOARD_ASSETS_DIR = path.join(BOARD_STORAGE_DIR, "assets");
const EXTENSIONS_DIR = process.env.TT_BEAMER_EXTENSIONS_DIR
  ? path.resolve(process.env.TT_BEAMER_EXTENSIONS_DIR)
  : path.join(ROOT_DIR, "extensions");
const LOCAL_EXTENSIONS_CATALOG_PATH = process.env.TT_BEAMER_LOCAL_CATALOG_PATH
  ? path.resolve(process.env.TT_BEAMER_LOCAL_CATALOG_PATH)
  : path.join(ROOT_DIR, "config", "extensions.local.json");
const configuredBoardCache = new Map(); // safeFileName -> { mtimeMs, size, board }
const builtinAddons = createBuiltinAddonsRegistry({
  rootDir: ROOT_DIR,
  builtinAddonsDir: path.join(ROOT_DIR, "builtin-addons"),
});
void builtinAddons.discover().catch(() => {});
let platformExtensionHost = null;
const platformService = createPlatformService({
  stateFile: process.env.TT_BEAMER_PLATFORM_STATE_PATH ?? path.join(ROOT_DIR, "config", "runtime-platform-state.json"),
  getBoard: (boardId) => readConfiguredBoard(boardId),
  persistBoardPlatform: async (boardId, normalized) => {
    return await persistBoardProfileToBoardFile(boardId, { platform: normalized });
  },
  persistBoardRooms: async (boardId, roomCatalog) => {
    await persistBoardProfileToBoardFile(boardId, { roomCatalog });
  },
  publishUpdate(platform) {
    for (const { role, socket } of liveClients.values()) {
      if (role === "control" || role === "final-output") {
        sendLiveSocketMessage(socket, { type: "platform-state", platform });
      }
    }
  },
  onTriggerAction: async ({ boardId, trigger }) => {
    if (trigger?.action?.kind === "speak" && trigger.action.text) {
      await genericAiTts.speak({ text: trigger.action.text });
    } else if (trigger?.action?.kind === "extension-action" && trigger.action.extensionId) {
      await platformExtensionHost.invoke(trigger.action.extensionId, trigger.action.extensionAction || "run", {}, boardId);
    }
  },
});

platformExtensionHost = createPlatformExtensionHost({
  platformService,
  aiTtsService: genericAiTts,
  getBoard: (boardId) => readConfiguredBoard(boardId),
  persistBoardProfile: (boardId, patch) => persistBoardProfileToBoardFile(boardId, patch),
  getCameraFrame: () => cameraInput()?.latestFrame?.() ?? null,
  getVisionObjects: (modelId) => cameraVision.objectsFor(undefined, modelId),
  broadcastLiveMessage(envelope) {
    for (const { role, socket } of liveClients.values()) {
      if (role === "control" || role === "final-output") {
        sendLiveSocketMessage(socket, envelope);
      }
    }
  },
  extensionsDir: EXTENSIONS_DIR,
  builtinAddonsDir: path.join(ROOT_DIR, "builtin-addons"),
  isExtensionDisabled: (extId) => readDisabledDeveloperAddonIds(LOCAL_EXTENSIONS_CATALOG_PATH).includes(String(extId || "").toLowerCase()),
  hostHelpers: {
    aiProviders: xenoAiProviders,
    credentialsStore: xenoAiCredentials,
    voiceService: xenoAiVoice,
    battlemapsDir: BATTLEMAPS_DIR,
    rootDir: ROOT_DIR,
    getSpeechLanguage: () => speechLanguage,
    getActiveBoardId: () => liveSessionState.snapshot.selectedBoard,
    getCalibrationSurface: (boardId) => projectionObjects.surfaceFor(boardId) ?? null,
    isCameraConnected: () => {
      const st = cameraInput()?.snapshot?.();
      return Boolean(st?.status === "streaming" || st?.connected === true || Boolean(cameraInput()?.latestFrame?.()));
    },
    getCameraStatus: () => cameraInput()?.snapshot?.() ?? null,
    persistBoardFull: async (boardId, updatedBoard) => {
      await persistBoardProfileToBoardFile(boardId, {
        roomCatalog: updatedBoard.roomCatalog,
        roomClusters: updatedBoard.roomClusters,
        platform: updatedBoard.platform,
        ...(updatedBoard.shipAmbience ? { shipAmbience: updatedBoard.shipAmbience } : {}),
      });
    },
    readRawBody,
    parseJsonBody,
    sendJson,
    resolveCliBinary,
    extractJsonFromText,
  },
});
const boardPackageAddonAdapter = createBoardPackageAddonAdapter({
  rootDir: ROOT_DIR,
  boardStorageDir: BOARD_STORAGE_DIR,
  boardAssetsDir: BOARD_ASSETS_DIR,
  resourcesDir: path.join(ROOT_DIR, "resources"),
  normalizeBoardDefinition: (incoming, opts) => normalizeBoardDefinition(incoming, opts),
  migratePlayAreaProfile: (incoming) => playAreaLayout.migratePlayAreaProfile(incoming),
  playAreaLayoutVersion: playAreaLayout.PLAY_AREA_LAYOUT_VERSION,
  sanitizeBoardFileName: (id) => sanitizeBoardFileName(id),
  editProjectionProfiles: (fn) => editProjectionProfiles(fn),
  saveProjectionProfilesRaw: (all) => saveProjectionProfilesRaw(all),
  speechAssetForLanguage,
  isBuiltinBoardId: (id) => isBuiltinBoardId(id),
  isSdkBoardId: (id) => Boolean(platformExtensionHost.getExtensionBoard?.(id)),
});
async function releaseAddonVisionHandles({ cameraModelIds = [] } = {}) {
  if (cameraModelIds.some(mid => managedVision.manages(mid))) {
    managedVision.configure({ enabled: false });
    // Brief pause so Windows releases open ONNX/mmap file handles before swap or unlink
    await new Promise(r => setTimeout(r, 250));
  }
}
const extensionInstaller = createExtensionInstaller({
  rootDir: ROOT_DIR,
  extensionsDir: EXTENSIONS_DIR,
  localCatalogPath: LOCAL_EXTENSIONS_CATALOG_PATH,
  extensionHost: platformExtensionHost,
  boardPackageAdapter: boardPackageAddonAdapter,
  onBeforeUpdate: releaseAddonVisionHandles,
  onBeforeUninstall: releaseAddonVisionHandles,
});
void platformExtensionHost.discoverDirectory().then(() => {
  configuredBoardCache.clear();
  syncCameraStreamModeForBoard();
  extensionInstaller.triggerBackgroundUpdateCheck?.();
}).catch(() => {});

function getPlatformActiveBoardId() {
  if (liveSessionState.snapshot.selectedBoard) return liveSessionState.snapshot.selectedBoard;
  try {
    const saved = JSON.parse(readFileSync(ACTIVE_BOARD_JSON_PATH, "utf8"))?.boardId;
    if (typeof saved === "string" && saved.trim()) return saved.trim();
  } catch { /* no active-board.json yet */ }
  return "default";
}

function sanitizePreviewRuler(rawRuler) {
  if (!isPlainObject(rawRuler) || !Array.isArray(rawRuler.start) || !Array.isArray(rawRuler.end)) return null;
  const sx = Number(rawRuler.start[0]);
  const sy = Number(rawRuler.start[1]);
  const ex = Number(rawRuler.end[0]);
  const ey = Number(rawRuler.end[1]);
  if (!Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(ex) || !Number.isFinite(ey)) return null;
  return {
    id: "preview-ruler",
    start: [Math.min(1, Math.max(0, sx)), Math.min(1, Math.max(0, sy))],
    end: [Math.min(1, Math.max(0, ex)), Math.min(1, Math.max(0, ey))],
    color: typeof rawRuler.color === "string" ? rawRuler.color.slice(0, 32) : "#38bdf8",
    checkLoS: rawRuler.checkLoS === true,
    rangeBands: Array.isArray(rawRuler.rangeBands)
      ? rawRuler.rangeBands.map(Number).filter(n => Number.isFinite(n) && n > 0).slice(0, 8)
      : [6, 12, 18, 24],
  };
}

function broadcastPlatformPreviewRuler(boardId, rawRuler, excludeSocket = null) {
  const bId = normalizeNonEmptyString(boardId) || getPlatformActiveBoardId();
  const preview = sanitizePreviewRuler(rawRuler);
  for (const { role: cRole, socket: cSock } of liveClients.values()) {
    if (cSock === excludeSocket || cSock.destroyed) continue;
    if (cRole === "control" || cRole === "final-output") {
      sendLiveSocketMessage(cSock, { type: "platform-ruler-preview", boardId: bId, ruler: preview });
    }
  }
}

function broadcastPlatformPreviewStamp(boardId, rawStamp, excludeSocket = null) {
  const bId = normalizeNonEmptyString(boardId) || getPlatformActiveBoardId();
  const preview = rawStamp && typeof rawStamp === "object" ? rawStamp : null;
  for (const { role: cRole, socket: cSock } of liveClients.values()) {
    if (cSock === excludeSocket || cSock.destroyed) continue;
    if (cRole === "control" || cRole === "final-output") {
      sendLiveSocketMessage(cSock, { type: "platform-stamp-preview", boardId: bId, stamp: preview });
    }
  }
}

function broadcastPlatformScalePreview(boardId, rawScaleCheck) {
  const bId = normalizeNonEmptyString(boardId) || getPlatformActiveBoardId();
  let scaleCheck = null;
  if (rawScaleCheck && typeof rawScaleCheck === "object") {
    const barSpan = Number.isFinite(Number(rawScaleCheck.barSpan))
      ? Math.max(0.10, Math.min(0.80, Number(rawScaleCheck.barSpan)))
      : 0.30;
    const width = Number(rawScaleCheck.width) > 0 && Number(rawScaleCheck.width) <= 5000 ? Number(rawScaleCheck.width) : null;
    const height = Number(rawScaleCheck.height) > 0 && Number(rawScaleCheck.height) <= 5000 ? Number(rawScaleCheck.height) : null;
    const unit = rawScaleCheck.unit === "cm" || rawScaleCheck.unit === "mm" ? rawScaleCheck.unit : "in";
    scaleCheck = { barSpan, width, height, unit, spotlight: rawScaleCheck.spotlight !== false };
  }
  for (const { role: cRole, socket: cSock } of liveClients.values()) {
    if (cSock.destroyed) continue;
    if (cRole === "control" || cRole === "final-output") {
      sendLiveSocketMessage(cSock, { type: "platform-scale-preview", boardId: bId, scaleCheck });
    }
  }
}

function broadcastPlatformScanPattern(boardId, pattern) {
  let sent = 0;
  for (const { role: cRole, socket: cSock } of liveClients.values()) {
    if (cSock.destroyed) continue;
    if (cRole === "final-output") {
      sendLiveSocketMessage(cSock, { type: "calibration-pattern", pattern: pattern ?? null });
      sent++;
    }
  }
  return sent;
}

function getPlatformCameraCalibrationMap(boardId) {
  const bId = normalizeNonEmptyString(boardId) || getPlatformActiveBoardId();
  if (!bId) return null;
  let profiles = null;
  try {
    const all = JSON.parse(readFileSync(PROJECTION_PROFILES_PATH, "utf8"));
    profiles = all?.[bId] ?? null;
  } catch {
    profiles = null;
  }
  const activeSnap = liveSessionState.snapshot.runtime?.lastAlignGridSnapshot;
  const activeProfileId = activeSnap?.boardId === bId ? activeSnap?.profileId : null;
  const activeSnapMatchesBoard = Boolean(
    activeSnap?.boardId === bId
    && Array.isArray(activeSnap?.points)
    && activeSnap.points.length >= 4
    && (!activeProfileId || activeProfileId.startsWith("unsaved-") || Boolean(profiles?.[activeProfileId])),
  );
  const candidates = [];
  if (activeProfileId && profiles?.[activeProfileId]) candidates.push([activeProfileId, profiles[activeProfileId]]);
  if (profiles?.[AUTO_CALIBRATED_PROFILE]) candidates.push([AUTO_CALIBRATED_PROFILE, profiles[AUTO_CALIBRATED_PROFILE]]);
  if (profiles && typeof profiles === "object") {
    for (const [name, prof] of Object.entries(profiles)) {
      if (prof && typeof prof === "object") candidates.push([name, prof]);
    }
  }
  const chosen = candidates.find(([, prof]) => Array.isArray(prof?.objectCalibration?.surface) && prof.objectCalibration.surface.length > 0)
    ?? candidates[0]
    ?? null;
  const profileId = chosen?.[0] ?? (activeSnapMatchesBoard ? activeProfileId : null) ?? null;
  const profile = chosen?.[1] ?? null;
  const grid = activeSnapMatchesBoard
    ? { srcXs: activeSnap.srcXs, srcYs: activeSnap.srcYs, points: activeSnap.points }
    : (profile && Array.isArray(profile.points) ? { srcXs: profile.srcXs, srcYs: profile.srcYs, points: profile.points } : null);
  const surface = Array.isArray(profile?.objectCalibration?.surface) ? profile.objectCalibration.surface : null;
  return { profileId, grid, surface };
}

// RPG / Wargame automatic figure detection worker archived in v2.3.0 (see docs/archive/wargame-figure-detection-and-mask.md).
const handlePlatformRoute = createPlatformRouteHandler({
  platformService,
  extensionHost: platformExtensionHost,
  extensionInstaller,
  builtinAddons,
  isLocalControlRequest: isLocalUpdateRequest,
  serverBootId: releaseUpdater.status(false)?.bootId ?? randomUUID(),
  canRestartServer: () => process.env.TT_BEAMER_UPDATE_LAUNCHER === "1",
  restartServer: () => {
    setTimeout(() => void shutdownServer(UPDATE_EXIT_CODE), 120);
  },
  getActiveBoardId: getPlatformActiveBoardId,
  getBoard: (boardId) => readConfiguredBoard(boardId),
  broadcastPreviewRuler: (boardId, ruler) => broadcastPlatformPreviewRuler(boardId, ruler),
  broadcastPreviewStamp: (boardId, stamp) => broadcastPlatformPreviewStamp(boardId, stamp),
  broadcastScalePreview: (boardId, scaleCheck) => broadcastPlatformScalePreview(boardId, scaleCheck),
  onExtensionsChanged: async ({ op = "update", extId = null } = {}) => {
    configuredBoardCache.clear();
    try {
      await ensureAssetManifestOnBoot();
    } catch (err) {
      console.warn("[asset-manifest] post-extension refresh failed:", err?.message || err);
    }
    let seededFirstBoard = false;
    try {
      const currentBoardId = liveSessionState.snapshot?.selectedBoard || liveSessionState.snapshot?.runtime?.boardId || null;
      const currentStillValid = currentBoardId ? Boolean(readConfiguredBoard(currentBoardId)) : false;
      if (!currentStillValid) {
        const catalog = await loadBoardCatalog();
        const nextBoard = (extId && catalog.boards.find(b => b.metadata?.addonId === extId || b.boardId === extId))
          || catalog.boards[0]
          || null;
        if (nextBoard?.boardId) {
          const nextId = nextBoard.boardId;
          const boardDefaults = buildDefaultAnimationsForBoard(nextId);
          if (!liveSessionState.snapshot.runtime) liveSessionState.snapshot.runtime = {};
          liveSessionState.snapshot.runtime.boardId = nextId;
          liveSessionState.snapshot.runtime.selectedBoard = nextId;
          liveSessionState.snapshot.runtime.selectedLayout = nextId;
          liveSessionState.snapshot.selectedBoard = nextId;
          liveSessionState.snapshot.selectedLayout = nextId;
          liveSessionState.snapshot.shipAmbienceConfig = boardShipAmbience(readConfiguredBoard(nextId));
          liveSessionState.snapshot.runtime.runningAnimations = boardDefaults;
          liveSessionState.version += 1;
          liveSessionState.updatedAt = new Date().toISOString();
          void persistActiveBoardId(nextId).catch(() => {});
          seededFirstBoard = true;
        } else if (currentBoardId) {
          if (liveSessionState.snapshot.runtime) {
            liveSessionState.snapshot.runtime.boardId = null;
            liveSessionState.snapshot.runtime.selectedBoard = null;
            liveSessionState.snapshot.runtime.selectedLayout = null;
            liveSessionState.snapshot.runtime.runningAnimations = [];
          }
          liveSessionState.snapshot.selectedBoard = null;
          liveSessionState.snapshot.selectedLayout = null;
          liveSessionState.version += 1;
          liveSessionState.updatedAt = new Date().toISOString();
          seededFirstBoard = true;
        }
      }
    } catch (err) {
      console.warn("[extensions] active-board sync failed:", err?.message || err);
    }
    try {
      broadcastLiveSession("global-config-update", {
        target: "extensions",
        source: `extension-${op}`,
        extId,
        savedAt: new Date().toISOString(),
      });
      if (seededFirstBoard) {
        broadcastLiveSession("live-session-update", {
          source: `extension-${op}`,
          mutationType: "context-update",
        });
      }
    } catch (err) {
      console.warn("[extensions] live broadcast failed:", err?.message || err);
    }
  },
  broadcastScanPattern: (boardId, pattern) => broadcastPlatformScanPattern(boardId, pattern),
  getCameraCalibrationMap: (boardId) => getPlatformCameraCalibrationMap(boardId),
  getCameraStreamSettings: () => {
    const snap = cameraInput()?.snapshot?.();
    return {
      targetFps: outputCamera.getTargetFps?.() ?? 10,
      streamFps: snap?.rate?.fps ?? null,
      highResMode: outputCamera.getHighResMode?.() ?? false,
    };
  },
  setCameraStreamSettings: ({ fps } = {}) => {
    const nextFps = outputCamera.setTargetFps?.(fps) ?? 10;
    if (Number.isFinite(Number(fps))) platformLiveCameraFps = nextFps;
    const activeId = getPlatformActiveBoardId();
    const activeBoard = readConfiguredBoard(activeId);
    if (!calibration?.current?.() && (isLiveTrackCameraBoard(activeId) || isAddonLiveCameraBoard(activeBoard))) {
      outputCamera.setHighResMode?.(nextFps <= 2);
    }
    return { targetFps: nextFps, highResMode: outputCamera.getHighResMode?.() ?? false };
  },
  saveBoardAssetDataUrl: async (prefix, dataUrl) => {
    const safePrefix = sanitizeBoardFileName(prefix) || "board-asset";
    const match = /^data:image\/(jpeg|png|webp);base64,([a-zA-Z0-9+/=\s]+)$/.exec(String(dataUrl || "").trim());
    if (!match) return null;
    const ext = match[1] === "jpeg" ? "jpg" : match[1];
    const buf = Buffer.from(match[2].replace(/\s+/g, ""), "base64");
    if (!buf.length || buf.length > 10 * 1024 * 1024) return null;
    await mkdir(BOARD_ASSETS_DIR, { recursive: true });
    const fileName = `${safePrefix}-${Date.now().toString(36)}.${ext}`;
    await writeFile(path.join(BOARD_ASSETS_DIR, fileName), buf);
    return `/config/boards/assets/${fileName}`;
  },
  saveNewBoard: async (board) => {
    await mkdir(BOARD_STORAGE_DIR, { recursive: true });
    await mkdir(BOARD_ASSETS_DIR, { recursive: true });
    let safeId = sanitizeBoardFileName(board.boardId) || `board-${Date.now().toString(36)}`;
    let jsonPath = path.join(BOARD_STORAGE_DIR, `${safeId}.json`);
    let suffix = 2;
    while (isBuiltinBoardId(safeId) || await pathExists(jsonPath)) {
      safeId = `${sanitizeBoardFileName(board.boardId) || "board"}-${suffix++}`;
      jsonPath = path.join(BOARD_STORAGE_DIR, `${safeId}.json`);
    }
    const w = Math.max(200, Math.round(board.metadata?.imageWidth || 1760));
    const h = Math.max(200, Math.round(board.metadata?.imageHeight || 1200));
    const svgName = `${safeId}-surface.svg`;
    const svgContent = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="100%" height="100%" fill="#000000"/></svg>\n`;
    await writeFile(path.join(BOARD_ASSETS_DIR, svgName), svgContent, "utf8");
    const savedBoard = {
      ...board,
      boardId: safeId,
      metadata: {
        ...board.metadata,
        imageSrc: `/config/boards/assets/${svgName}`,
        imageWidth: w,
        imageHeight: h,
      },
      insideFx: board.insideFx ?? { animations: [] },
      outsideFx: board.outsideFx ?? { enabled: false, animations: [] },
      roomFx: board.roomFx ?? { animations: [] },
    };
    const envelope = {
      schema: BOARD_IMPORT_SCHEMA,
      importedAt: new Date().toISOString(),
      board: savedBoard,
    };
    await writeFile(jsonPath, `${JSON.stringify(envelope, null, 2)}\n`, "utf8");
    return savedBoard;
  },
  persistBoardFull: async (boardId, updatedBoard) => {
    await persistBoardProfileToBoardFile(boardId, {
      roomCatalog: updatedBoard.roomCatalog,
      roomClusters: updatedBoard.roomClusters,
      platform: updatedBoard.platform,
      ...(updatedBoard.shipAmbience ? { shipAmbience: updatedBoard.shipAmbience } : {}),
    });
  },
  captureCameraSnapshot: async (boardId) => {
    const frame = cameraInput()?.latestFrame?.();
    if (!frame?.jpeg?.length) return null;
    await mkdir(BOARD_ASSETS_DIR, { recursive: true });
    const safeId = sanitizeBoardFileName(boardId) || "board";
    const fileName = `${safeId}-table-snapshot-${Date.now().toString(36)}.jpg`;
    await writeFile(path.join(BOARD_ASSETS_DIR, fileName), frame.jpeg);
    return `/config/boards/assets/${fileName}`;
  },
  getLatestCameraFrame: () => cameraInput()?.latestFrame?.() ?? null,
  getCameraStatusSnapshot: () => outputCamera.snapshot(),
  updateBoardSurfaceImage: async (boardId, { dataUrl, width, height } = {}) => {
    const safeId = sanitizeBoardFileName(boardId);
    if (!safeId) throw new Error("Invalid board ID.");
    const match = /^data:image\/(jpeg|png|webp);base64,([a-zA-Z0-9+/=\s]+)$/.exec(String(dataUrl || "").trim());
    if (!match) throw new Error("Invalid rectified table image format.");
    const ext = match[1] === "jpeg" ? "jpg" : match[1];
    const buf = Buffer.from(match[2].replace(/\s+/g, ""), "base64");
    if (!buf.length || buf.length > 10 * 1024 * 1024) throw new Error("Rectified table image size is out of bounds.");
    await mkdir(BOARD_ASSETS_DIR, { recursive: true });
    const fileName = `${safeId}-table-${Date.now().toString(36)}.${ext}`;
    await writeFile(path.join(BOARD_ASSETS_DIR, fileName), buf);
    const imageSrc = `/config/boards/assets/${fileName}`;
    const imgW = Math.max(100, Math.min(8192, Math.round(Number(width) || 1400)));
    const imgH = Math.max(100, Math.min(8192, Math.round(Number(height) || 960)));
    const filePath = path.join(BOARD_STORAGE_DIR, `${safeId}.json`);
    if (await pathExists(filePath)) {
      const outer = JSON.parse(await readFile(filePath, "utf8"));
      const inner = outer?.board ?? outer;
      if (inner && typeof inner === "object") {
        inner.metadata = {
          ...(inner.metadata ?? {}),
          imageSrc,
          imageWidth: imgW,
          imageHeight: imgH,
          source: inner.metadata?.source === "platform-blank" ? "platform-table" : (inner.metadata?.source || "platform-table"),
        };
        if (outer.board) outer.board = inner;
        await writeFile(filePath, `${JSON.stringify(outer, null, 2)}\n`, "utf8");
      }
    }
    return { imageSrc, imageWidth: imgW, imageHeight: imgH };
  },
  getBaseModelStatus: () => ({
    available: false,
    archived: true,
    running: false,
    provider: null,
  }),
  aiProviders: xenoAiProviders,
  credentialsStore: xenoAiCredentials,
  detectBaseObjects: async () => ({
    ok: true,
    available: false,
    disabled: true,
    archived: true,
    detections: [],
  }),
  parseJsonBody,
  sendJson,
});
const GLOBAL_DEFAULTS_PATH = path.join(ROOT_DIR, "config", "global-defaults.json");
const SPEECH_LANGUAGE_PATH = path.join(ROOT_DIR, "config", "runtime-speech-language.json");
let speechLanguage = "de";
try {
  speechLanguage = normalizeSpeechLanguage(JSON.parse(readFileSync(SPEECH_LANGUAGE_PATH, "utf8"))?.speechLanguage);
} catch (error) {
  if (error.code !== "ENOENT") console.warn("[speech-language] could not read preference:", error.message);
}
let speechLanguageWrite = Promise.resolve();

function saveSpeechLanguage(language) {
  const save = speechLanguageWrite.then(async () => {
    if (language === speechLanguage) return;
    const temporaryFile = SPEECH_LANGUAGE_PATH + ".tmp";
    try {
      await writeFile(temporaryFile, JSON.stringify({ speechLanguage: language }) + "\n", "utf8");
      await rename(temporaryFile, SPEECH_LANGUAGE_PATH);
    } finally {
      await unlink(temporaryFile).catch(() => {});
    }
    speechLanguage = language;
    broadcastLiveSession("speech-language-update");
    platformExtensionHost.notifyBoardChanged(liveSessionState.snapshot.selectedBoard);
  });
  speechLanguageWrite = save.catch(() => {});
  return save;
}
const LIVE_LOG_PATH = process.env.TT_BEAMER_LIVE_LOG_PATH ?? path.join(ROOT_DIR, "logs", "live-sync.jsonl");
rotateLogFileIfOversized(LIVE_LOG_PATH);
const diagnosticCollector = createDiagnosticCollector({
  rootDir: ROOT_DIR,
  liveLogPath: LIVE_LOG_PATH,
  appVersion: appInfo.version,
});
diagnosticCollector.installConsoleCapture();
const PROJECTION_PROFILES_PATH = path.join(ROOT_DIR, "config", "projection-profiles.json");
const AUTO_CALIBRATED_PROFILE = "autocalibrated";
const RESOURCES_DIR = path.join(ROOT_DIR, "resources");
// Phase 58 Wave 3: server-side cache for ffmpeg-reversed mp4 files.
// Keyed by source filename + mtime; cache miss spawns ffmpeg -vf
// reverse synchronously and writes the result here. Subsequent
// requests serve from disk. See Phase 8 P8-T47-REVERSE-ROOT-CAUSE.md
// for why runtime video.currentTime seeking does NOT work for mp4
// reverse — pre-computed reverse mp4 is the right architecture.
const REVERSE_CACHE_DIR = path.join(RESOURCES_DIR, ".reverse-cache");
// Track in-flight encodes so concurrent requests for the same asset
// don't spawn duplicate ffmpeg processes.
const REVERSE_ENCODE_INFLIGHT = new Map();
// Phase 58 Wave 3.7n (2026-06-05): server-side cache for ffmpeg
// downscaled "proxy" mp4 variants (adaptive video quality). Keyed by
// source filename + mtime + target height; cache miss spawns
// ffmpeg -vf scale=-2:<height> synchronously. Mirrors the
// REVERSE_CACHE_DIR pattern above 1:1.
const PROXY_CACHE_DIR = path.join(RESOURCES_DIR, ".proxy-cache");
const PROXY_ENCODE_INFLIGHT = new Map();
// Allowed proxy heights. 480 is the adaptive controller's default
// downswitch target; 360/720 are available for manual tuning.
const PROXY_ALLOWED_HEIGHTS = new Set([360, 480, 720]);
// Phase 28 B5 — central asset manifest with sha256[:12] cache-busting tokens.
const ASSET_MANIFEST_PATH = path.join(ROOT_DIR, "config", "asset-manifest.json");
const ASSET_MANIFEST_SCHEMA = "tt-beamer.asset-manifest.v1";

const BOARD_CATALOG_SCHEMA = "tt-beamer.board-catalog.v1";
const BOARD_DEFINITION_SCHEMA = "tt-beamer.board.v2";
const BOARD_IMPORT_SCHEMA = "tt-beamer.board-import.v1";
const BOARD_PACKAGE_SCHEMA = "tt-beamer.board-package.v4";
const BOARD_PACKAGE_IMAGE_FIELDS = {
  boardImagePath: "imageSrc",
  calibrationImagePath: "calibrationImageSrc",
};
function isBuiltinBoardId(boardId) {
  return builtinAddons.hasBoard(boardId) || Boolean(platformExtensionHost?.hasBuiltinBoard?.(boardId));
}

// Phase 26: per-board live-state fields stored inline in
// config/boards/<id>.json. Anything in this list is what used to
// live in global-defaults.json :: boardProfiles[<id>] before the
// unification. global-defaults.json now only holds truly-global
// state (audio, animationSpeed, projectionMapping).
// Phase 29 h1: per-room polygons collapsed to `roomCatalog[*].polygon`
// (single source of truth — the polygon-editor now writes/reads
// `room.polygon` directly). `roomGeometry` removed from disk
// persistence — runtime keeps the in-memory `roomGeometryByBoard`
// slice (drawAnimation reads stretchX/offsetX defaults) but the
// on-disk field was always `{}` and contributed nothing.
const BOARD_PROFILE_FIELDS = Object.freeze([
  "hitareaCalibration",
  "playAreas",
  "playAreaLayoutVersion",
  "selectedPlayAreaId",
  "outsideFx",
  "insideFx",
  "roomFx",
  "defaultAnimations",
  "frozenRooms",
  // Phase 28 B1 (D-02): per-board memory of the last-loaded/saved
  // projection profile. Read+written via the existing extract/persist
  // iterators below — no other server.mjs change is required.
  "lastUsedProfileName",
  // Phase 58 hotfix (2026-06-28): per-board video codec ("h264" | "vp9").
  // The effective codec used by the SSR encoder is this value when the
  // global codec MODE is "board" (see resolveEffectiveCodec).
  "videoCodec",
  "shipAmbience",
  "xenoAi",
  "cameraTracks",
  "platform",
]);

// ── Per-board video codec (Phase 58 hotfix, 2026-06-28) ──
// The SSR encoder's codec is baked into the in-page WebRTC publisher at
// stream start — there is no live codec swap — so changing it requires a
// full SSR host restart. The effective codec depends on the global codec
// MODE and (in "board" mode) the active board's per-board codec. We persist
// the active board to config/active-board.json (which resolveEffectiveCodec
// reads, and which doubles as board-selection persistence across restarts),
// then re-evaluate the effective codec and restart the host ONLY when it
// actually changed — so a board switch with the same codec causes no
// /output reconnect.
const ACTIVE_BOARD_JSON_PATH = process.env.TT_BEAMER_ACTIVE_BOARD_PATH
  ? path.resolve(process.env.TT_BEAMER_ACTIVE_BOARD_PATH)
  : path.join(ROOT_DIR, "config", "active-board.json");

async function persistActiveBoardId(boardId) {
  if (!boardId || typeof boardId !== "string") return;
  try {
    await writeFile(ACTIVE_BOARD_JSON_PATH, `${JSON.stringify({ boardId }, null, 2)}\n`, "utf8");
  } catch (err) {
    console.warn("[active-board] persist failed:", err?.message || err);
  }
}

function bootSsrHostWithStandardWiring() {
  // Mirrors the boot options used at server start + serverRendering-update.
  return bootSsrRenderHost({
    port: PORT,
    autoStart: true,
    onHostDown: () => {
      try { signalingState?.broadcastRenderHostDown?.(); } catch (err) {
        console.warn(`[server] broadcastRenderHostDown failed: ${err?.message ?? err}`);
      }
    },
    getPublisherWsAgeMs: () => {
      try { return signalingState?.getPublisherWsAgeMs?.() ?? -1; }
      catch { return -1; }
    },
  });
}

async function maybeRestartSsrForCodec(reason) {
  try {
    const next = await resolveEffectiveCodec({ rootDir: ROOT_DIR });
    const host = getActiveSsrRenderHost?.();
    const current = host?.getStatus?.()?.encoderConfig?.codecPreference ?? null;
    // Skip when the host hasn't resolved a codec yet (cold boot already used
    // the right codec) or when nothing changed — no spurious reconnects.
    if (!next || !current || current === next) return;
    console.log(`[codec] effective codec ${current} → ${next} (${reason}); restarting SSR render host…`);
    try { await shutdownSsrRenderHost(); } catch (err) {
      console.warn("[codec] shutdown error:", err?.message || err);
    }
    const ssrHost = bootSsrHostWithStandardWiring();
    setActiveSsrRenderHost(ssrHost);
    try { await globalThis.__ttbRefreshServerInfo?.(ssrHost); } catch (err) {
      console.warn("[codec] serverInfo refresh failed:", err?.message || err);
    }
  } catch (err) {
    console.warn(`[codec] restart check failed (${reason}):`, err?.message || err);
  }
}

function extractProfileFromUnifiedBoard(board) {
  if (!board || typeof board !== "object") return {};
  const profile = {};
  // roomCatalog and roomClusters are part of the unified board
  // shape AND part of what runtime-side boardProfiles consumers
  // expect. Both surfaces read them — emit them in the synthesized
  // profile too.
  if (Array.isArray(board.roomCatalog)) profile.roomCatalog = board.roomCatalog;
  if (Array.isArray(board.roomClusters)) profile.roomClusters = board.roomClusters;
  for (const field of BOARD_PROFILE_FIELDS) {
    if (board[field] !== undefined) {
      profile[field] = board[field];
    }
  }
  return profile;
}

// Phase 29 D-07: Bundle export filters the board payload to LIVE fields only.
// The allowed-set is derived from BOARD_PROFILE_FIELDS (post-Phase-29 = 11 entries)
// plus the structural keys that every board carries (schema, boardId, metadata,
// roomCatalog, roomClusters). Any DEAD field still lingering in in-memory state
// is silently dropped from the exported package.
function filterBoardToLiveFields(board) {
  if (!board || typeof board !== "object") return board;
  const allowedTopKeys = new Set([
    "schema",
    "boardId",
    "metadata",
    "roomCatalog",
    "roomClusters",
    ...BOARD_PROFILE_FIELDS,
  ]);
  const out = {};
  for (const [k, v] of Object.entries(board)) {
    if (allowedTopKeys.has(k)) out[k] = v;
  }
  return out;
}

const LIVE_STATE_SCHEMA = "tt-beamer.live-state.v1";
const SERVER_BOOT_ID = randomUUID();
let liveConfigRevision = 1;

const liveSessionState = {
  version: 0,
  updatedAt: new Date().toISOString(),
  lastMutation: null,
  snapshot: {
    schema: LIVE_STATE_SCHEMA,
    configRevision: liveConfigRevision,
    alignMode: false,
    // Phase 27 (B5/D-06): true while /output/ has unsaved align-mode geometry.
    // Cleared on /output/ save/discard, OR by the 10s grace timer if /output/
    // disconnects while dirty.
    alignModeDirtyOnOutput: false,
    shipAmbienceEnabled: false,
    shipAmbienceConfig: null,
    selectedBoard: null,
    selectedLayout: null,
    outsideFxByBoard: {},
    runtime: null,
  },
};

const liveClients = new Map();
const processedMutations = new Map();
const lastClientSequenceById = new Map();
const lastBroadcastVersionByClient = new Map();
const cameraAnimationCommands = new WeakSet();
const cameraTrackAnnouncements = new Set();
const cameraAnimationReadings = new Map();
let alienAmbienceReading;
const ALIEN_READING_MAX_AGE_MS = 9_000;
const cameraEventOccurrences = new Map();
const startedAnimations = new Set();
const MAX_PROCESSED_MUTATIONS = 4000;
const LIVE_MUTATION_TYPES = new Set([
  "trigger-global",
  "trigger-room",
  "edit-room",
  "camera-animation",
  "camera-automation",
  "ship-ambience",
  "stop-animation",
  "clear-all",
  "align-toggle",
  "outside-update",
  "context-update",
  // Phase 31 Plan 04 (D-D1): Pi pointer drag → server mesh-warp update.
  "align-corner-drag",
  // Phase 31 h30 (2026-05-06): full-grid sync from Pi handle-drag to SSR tab.
  // The single-vertex align-corner-drag misses rotate / scale / line / squish
  // gestures; this mutation carries the full grid so the SSR tab can
  // reproduce any handle-ui drag.
  "align-grid-snapshot",
  // Phase 31 Plan 04 (publishability): live-sync write to
  // config/global-defaults.json#serverRendering (5 enum settings).
  "serverRendering-update",
]);
const RUNTIME_ONLY_MUTATIONS = new Set([
  "trigger-room",
  "edit-room",
  "trigger-global",
  "camera-animation",
  "stop-animation",
  "ship-ambience",
  "align-corner-drag",
  "align-grid-snapshot",
  "serverRendering-update",
]);
const CONTROL_CRITICAL_MUTATIONS = new Set(["stop-animation", "clear-all"]);
const NON_COALESCING_MUTATIONS = new Set([
  "trigger-global",
  "trigger-room",
  "edit-room",
  "camera-animation",
  "camera-automation",
  "ship-ambience",
  "stop-animation",
  "clear-all",
  "align-toggle",
  // Phase 31 Plan 04: each serverRendering-update click is a discrete
  // intent — config writes must NOT coalesce. align-corner-drag is
  // INTENTIONALLY coalescible (60Hz drag benefits from coalescing).
  "serverRendering-update",
]);
const LIVE_QUEUE_MAX_SIZE = 512;
const LIVE_COALESCE_CLASS_MAX_SIZE = 96;
const LIVE_APPLY_SLICE_BUDGET_MS = 8;
const GLOBAL_ONE_SHOT_DEFAULT_DURATION_MS = 4_000;

const liveMutationQueue = {
  control: [],
  state: [],
  noisy: [],
  processing: false,
  queued: 0,
  droppedOverflow: 0,
  coalesced: 0,
  maxDepthObserved: 0,
  droppedByClass: {
    "control-critical": 0,
    "state-sync": 0,
    "config-noisy": 0,
  },
};
const liveFairQueueState = createFairQueueState();
const liveApplySliceController = createApplySliceController({
  budgetMs: LIVE_APPLY_SLICE_BUDGET_MS,
  now: () => Date.now(),
});

const liveTelemetry = {
  hops: {
    ingestToCommit: [],
    commitToClientAck: [],
    commitToApplyAck: [],
  },
  gates: {
    commandAccepted: 0,
    snapshotVersionVisible: 0,
    snapshotApplied: 0,
    ghostStateDetections: 0,
    duplicateCommands: 0,
    staleCommands: 0,
  },
  perClient: new Map(),
};
const LIVE_TELEMETRY_SAMPLE_LIMIT = 5000;

async function appendLiveLog(className, payload = {}) {
  const entry = {
    ts: new Date().toISOString(),
    class: className,
    ...payload,
  };
  try {
    await mkdir(path.dirname(LIVE_LOG_PATH), { recursive: true });
    await appendFile(LIVE_LOG_PATH, `${JSON.stringify(entry)}\n`, "utf8");
  } catch (error) {
    console.error("[live-log] failed to write log entry", error);
  }
}

function logSessionEvent(event, context = {}) {
  void appendLiveLog("session_event", {
    event,
    ...context,
  });
}

function logStateChange(mutationType, context = {}) {
  void appendLiveLog("state_change", {
    mutationType,
    ...context,
  });
}

function logErrorEvent(event, detail, context = {}) {
  void appendLiveLog("error", {
    event,
    detail,
    ...context,
  });
}

function rememberProcessedMutation(key, value) {
  processedMutations.set(key, value);
  if (processedMutations.size <= MAX_PROCESSED_MUTATIONS) {
    return;
  }
  const oldestKey = processedMutations.keys().next().value;
  if (oldestKey) {
    processedMutations.delete(oldestKey);
  }
}

function acceptLiveMutationType(type) {
  return LIVE_MUTATION_TYPES.has(type);
}

function classifyLiveMutationType(type, payload = null) {
  if (payload?.priorityHint === "high" || CONTROL_CRITICAL_MUTATIONS.has(type) || (type === "trigger-global" && payload?.action === "stop")) {
    return "control-critical";
  }
  if (type === "outside-update" && normalizeNonEmptyString(payload?.reason) === "outside-apply-changes") {
    return "state-sync";
  }
  if (type === "outside-update" || type === "context-update") {
    return "config-noisy";
  }
  return "state-sync";
}

function resolveMutationPriority(type, payload = null) {
  if (payload?.priorityHint === "high" || CONTROL_CRITICAL_MUTATIONS.has(type) || (type === "trigger-global" && payload?.action === "stop")) {
    return "high";
  }
  if (type === "outside-update" && normalizeNonEmptyString(payload?.reason) === "outside-apply-changes") {
    return "normal";
  }
  if (type === "outside-update" || type === "context-update") {
    return "low";
  }
  return "normal";
}

function recordLiveHopSample(bucket, value) {
  if (!Array.isArray(bucket) || !Number.isFinite(value) || value < 0) {
    return;
  }
  bucket.push(value);
  if (bucket.length > LIVE_TELEMETRY_SAMPLE_LIMIT) {
    bucket.shift();
  }
}

function upsertClientTelemetry(clientId, role) {
  if (!liveTelemetry.perClient.has(clientId)) {
    liveTelemetry.perClient.set(clientId, {
      role,
      commitToAck: [],
      commitToApplyAck: [],
      lastAckAt: null,
      lastApplyAckAt: null,
    });
  }
  const current = liveTelemetry.perClient.get(clientId);
  if (role) {
    current.role = role;
  }
  return current;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value ?? null));
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeNonEmptyString(value) {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function resolveAnimationStartEpochMs(animation, nowEpochMs = Date.now()) {
  const directEpoch = Number(animation?.startedAtEpochMs);
  if (Number.isFinite(directEpoch)) {
    return directEpoch;
  }
  const startedAtPerf = Number(animation?.startedAt);
  if (!Number.isFinite(startedAtPerf)) {
    return nowEpochMs;
  }
  return nowEpochMs;
}

function isAnimationActiveForSnapshot(animation, nowEpochMs = Date.now()) {
  if (!isPlainObject(animation)) {
    return false;
  }
  if (animation.hold === true) {
    return true;
  }
  const durationMs = Number(animation.durationMs);
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return true;
  }
  const hasExplicitStart = Number.isFinite(Number(animation?.startedAtEpochMs)) || Number.isFinite(Number(animation?.startedAt));
  if (!hasExplicitStart) {
    return false;
  }
  const startedAtEpochMs = resolveAnimationStartEpochMs(animation, nowEpochMs);
  return startedAtEpochMs + durationMs > nowEpochMs;
}

function reconcileSnapshotRunningAnimations(runningAnimations, nowEpochMs = Date.now()) {
  return (Array.isArray(runningAnimations) ? runningAnimations : [])
    .filter((animation) => isAnimationActiveForSnapshot(animation, nowEpochMs));
}

// Phase 31 Plan 04 (D-D1) — V5 ASVS payload validation for align-corner-drag.
// STRIDE T-31-04-01 mitigation: Pi pointer events are LAN-trusted but the
// payload shape must still be validated server-side before apply.
//
//   phase           ∈ {"start","move","end"}
//   vertexId        ∈ ℤ ∩ [0, 99]
//   normalizedX/Y   ∈ ℝ ∩ [0, 1] (finite)
//   profileId       ∈ string, length 1..200
function validateAlignCornerDragPayload(p) {
  if (!p || typeof p !== "object") return false;
  if (p.phase !== "start" && p.phase !== "move" && p.phase !== "end") return false;
  if (!Number.isInteger(p.vertexId) || p.vertexId < 0 || p.vertexId > 99) return false;
  if (!Number.isFinite(p.normalizedX) || p.normalizedX < 0 || p.normalizedX > 1) return false;
  if (!Number.isFinite(p.normalizedY) || p.normalizedY < 0 || p.normalizedY > 1) return false;
  if (typeof p.profileId !== "string" || p.profileId.length === 0 || p.profileId.length > 200) return false;
  return true;
}

// Phase 35-iter2 h8 (2026-05-10): the h4-h7 align-input-event mutation
// + validator was removed because the architecture was incorrect — the
// SSR Chromium tab doesn't render align-mode handles (per
// runtime-projection-handle-ui.js _isSsrChromiumTab gate at line 1638),
// so dispatching synthetic events on the SSR tab had no effect. Pi
// /output/ owns the full align-mode UI; align-grid-snapshot is the
// single mutation that Pi → SSR uses to keep the warp grid in sync.

// Phase 31 h30 (2026-05-06) — full-grid sync mutation.
//
// align-corner-drag is too narrow: it only conveys a single vertex move
// matching the receiver-input-forwarder's 4-corner hit-test. When the user
// drags handles directly on Pi /output/ (handle-ui's full feature set —
// rotate handles, scale handles, line drag, squish bars, arrow-key fine
// tune), each gesture mutates many points or shifts the srcXs/srcYs lines.
// align-grid-snapshot carries the FULL grid so the SSR Chromium tab can
// reproduce ANY gesture exactly.
//
// Payload shape:
//   srcXs    : finite numbers in [0, 1], strictly ascending, length 2..16
//   srcYs    : same as srcXs
//   points   : array of {row:int, col:int, x:number, y:number}, each
//              row/col in-range, x/y in [0, 1]; length === srcXs.length * srcYs.length
//   profileId: string 1..200 (active projection-profile id; informational)
//
// Sized to the existing 5x5 default grid (25 points) plus headroom.
// 16x16 = 256 points * ~32 bytes JSON ≈ 8 KB, well under the WS frame
// budget.  STRIDE T-31-30-01 mitigation: full server-side shape check
// before apply.
function validateAlignGridSnapshotPayload(p) {
  if (!p || typeof p !== "object") return false;
  if (typeof p.profileId !== "string" || p.profileId.length === 0 || p.profileId.length > 200) return false;
  if (!Array.isArray(p.srcXs) || p.srcXs.length < 2 || p.srcXs.length > 16) return false;
  if (!Array.isArray(p.srcYs) || p.srcYs.length < 2 || p.srcYs.length > 16) return false;
  for (const v of p.srcXs) {
    if (!Number.isFinite(v) || v < 0 || v > 1) return false;
  }
  for (const v of p.srcYs) {
    if (!Number.isFinite(v) || v < 0 || v > 1) return false;
  }
  if (!Array.isArray(p.points)) return false;
  const expected = p.srcXs.length * p.srcYs.length;
  if (p.points.length !== expected) return false;
  for (const pt of p.points) {
    if (!pt || typeof pt !== "object") return false;
    if (!Number.isInteger(pt.row) || pt.row < 0 || pt.row >= p.srcYs.length) return false;
    if (!Number.isInteger(pt.col) || pt.col < 0 || pt.col >= p.srcXs.length) return false;
    if (!Number.isFinite(pt.x) || pt.x < 0 || pt.x > 1) return false;
    if (!Number.isFinite(pt.y) || pt.y < 0 || pt.y > 1) return false;
  }
  return true;
}

function isBoardContextSuppressedReason(reason) {
  const normalized = normalizeNonEmptyString(reason);
  if (!normalized) {
    return false;
  }
  return normalized === "room-draft-sync" || normalized === "align-toggle";
}

function readRuntimeSnapshot() {
  return isPlainObject(liveSessionState.snapshot.runtime) ? cloneJson(liveSessionState.snapshot.runtime) : {};
}

function cameraAutomationPaused() {
  return Boolean(
    liveSessionState.snapshot.alignMode
    || liveSessionState.snapshot.runtime?.alignMode
    || calibration.isActive()
    || platformExtensionHost.isAnyBoardOverlayActive(liveSessionState.snapshot.selectedBoard),
  );
}

function currentAlienAmbienceReading() {
  const reading = alienAmbienceReading;
  if (!reading || reading.boardId !== liveSessionState.snapshot.selectedBoard || cameraAutomationPaused() ||
      !cameraAutomation.accepts(reading.token, reading.observedAt)) return null;
  const expiresAt = reading.observedAt + ALIEN_READING_MAX_AGE_MS;
  return expiresAt > Date.now() ? { boardId: reading.boardId, count: reading.count, expiresAt } : null;
}

function cameraAnimationOwner(scope, animationId, roomId) {
  return JSON.stringify([scope, animationId, roomId]);
}

function removeCameraAnimation(boardId, scope, animation) {
  const patch = scope === "room"
    ? applyRoomMutationPatch("stop-animation", { boardId, animationId: animation.id })
    : applyGlobalMutationPatch({ boardId, animationType: animation.type, action: "stop",
      animationId: animation.id, outsideHint: scope === "outside" });
  const stoppedIds = animation.scope === "cluster" && Array.isArray(animation.memberAnimationIds)
    ? [animation.id, ...animation.memberAnimationIds] : [animation.id];
  return { ...patch, runtime: rememberCameraStops(patch.runtime, stoppedIds) };
}

function beginCameraFadeOut(boardId, scope, animation, runtime, { playShutdownSound = true } = {}) {
  if (animation.fadeOutStartedAtEpochMs > 0) return;
  const duration = Math.max(100, Math.min(5000, Number(animation.fadeDurationMs) || 800));
  const fadeStartedAt = Date.now();
  animation.fadeOutStartedAtEpochMs = fadeStartedAt;
  let cleanupAfter = duration;
  if (animation.scope === "cluster" && runtime) {
    const windowMs = Math.max(0, Math.min(10000, Number(animation.clusterShutdownWindowMs) || 0));
    const members = (runtime.runningAnimations ?? []).filter(item =>
      item?.scope === "room" && item.parentClusterRunId === animation.id);
    const activeRoomIds = members
      .filter(room => !Number.isFinite(room.startedAtEpochMs) || room.startedAtEpochMs <= fadeStartedAt)
      .map(room => room.roomId);
    const schedule = windowMs > 0 ? buildClusterStaggerSchedule(activeRoomIds, windowMs) : [];
    const delaysByRoom = Object.fromEntries(schedule.map(({ roomId, delayMs }) => [roomId, delayMs]));
    if (windowMs > 0) animation.memberShutdownDelays = delaysByRoom;
    for (const room of members) {
      if (windowMs > 0) {
        scheduleClusterRoomShutdown(animation, room);
      } else {
        room.fadeOutStartedAtEpochMs = fadeStartedAt;
        room.fadeEnabled = true;
      }
      const delay = windowMs > 0 ? (delaysByRoom[room.roomId] ?? 0) : 0;
      const roomFade = Math.max(100, Math.min(5000, Number(room.fadeDurationMs) || duration));
      cleanupAfter = Math.max(cleanupAfter, delay + roomFade);
    }
  }
  if (runtime && playShutdownSound) queueRoomShutdownSound(runtime, animation, fadeStartedAt);
  const payload = { action: "finish-fade", boardId, scope, animationId: animation.id, fadeStartedAt };
  cameraAnimationCommands.add(payload);
  setTimeout(() => {
    void acceptCommandMutation({ mutationType: "camera-animation", role: "camera-observer", payload });
  }, cleanupAfter).unref();
}

function eventEvidence(rule, frameId, modelId) {
  if (modelId === undefined) {
    return rule.conditions.some(condition => condition.kind === "track") && cameraVision.sourceFor(frameId);
  }
  const reading = cameraVision.objectsFor(frameId, modelId);
  return reading && rule.conditions.some(condition => condition.modelId === modelId &&
    eventConditionClasses(condition).every(kind => reading.classes.includes(kind)));
}

function cameraSoundRetentionMs(sound) {
  const durationMs = Number(sound?.durationMs);
  return Number.isFinite(durationMs) && durationMs > 0
    ? Math.max(10_000, Math.min(120_000, durationMs + 5_000))
    : 30_000;
}

function isCameraSoundRetained(sound, now = Date.now()) {
  return Number.isFinite(sound?.startedAtEpochMs)
    && sound.startedAtEpochMs + cameraSoundRetentionMs(sound) > now;
}

function scheduleCameraEventExpiry(instance, scope) {
  if (!instance.durationMs) return;
  const payload = { action: "expire-event", boardId: instance.boardId, scope, animationId: instance.id };
  cameraAnimationCommands.add(payload);
  setTimeout(() => {
    void acceptCommandMutation({ mutationType: "camera-animation", role: "camera-observer", payload });
  }, instance.durationMs + Math.max(0, instance.startedAtEpochMs - Date.now())).unref();
}

function applyCameraEventPatch({ boardId, modelId, frameId, scope, roomId, action, definition, rule, token, abortJump }, observedAt) {
  if (!eventEvidence(rule, frameId, modelId) || !cameraAutomation.accepts(token, observedAt)) return null;
  if (action === "start" && !animationGateOpen(rule, startedAnimations)) return null;
  const runtime = readRuntimeSnapshot();
  const running = runtime.runningAnimations ?? [];
  const targetIds = scope !== "room" || rule.mode === "while" ? [roomId] : rule.roomIds;
  const owner = target => cameraAnimationOwner(scope, definition.id, target);
  const eventKey = animationEventKey(scope, definition.id);
  const occurrences = cameraEventOccurrences.get(boardId) ?? new Map();
  const trackEvent = isTrackEvent(rule.mode);
  const entryEvent = rule.mode === "entry";
  const repeatableEntry = rule.mode === "track-entry" || entryEvent;
  const heldEvent = isHeldEvent(rule.mode);
  const oneShot = rule.mode === "once" || repeatableEntry;
  const trackInstances = trackEvent || heldEvent || entryEvent ? running.filter(item => item.boardId === boardId &&
    item.cameraEventKey === eventKey && item.cameraEventMode === rule.mode) : [];
  if ((trackEvent || heldEvent || entryEvent) && action === "stop") {
    if (occurrences.get(eventKey)?.observedAt > observedAt ||
        trackInstances.some(item => item.cameraTriggerObservedAt > observedAt)) return { runtime };
    if (repeatableEntry) occurrences.delete(eventKey);
    const stopped = new Set();
    for (const item of trackInstances) {
      if (heldEvent && item.fadeEnabled === true &&
          item.startedAtEpochMs - (item.effectSequence?.abortedJump?.leadMs ?? 0) <= Date.now()) {
        beginCameraFadeOut(boardId, scope, item, runtime);
      } else {
        stopped.add(item.id);
      }
    }
    runtime.runningAnimations = running.filter(item => !stopped.has(item.id));
    runtime.cameraSounds = (runtime.cameraSounds ?? []).filter(sound =>
      sound.boardId !== boardId || sound.cameraEventKey !== eventKey);
    if (scope === "outside" && trackInstances.length) {
      return removeExpiredCameraEvent(runtime, boardId, scope, trackInstances[0]);
    }
    return { runtime: rememberCameraStops(runtime, [...stopped]) };
  }
  if (heldEvent && trackInstances.some(item => item.cameraTriggerObservedAt > observedAt ||
    (!item.fadeOutStartedAtEpochMs && (!abortJump || item.effectSequence?.abortedJump)))) return { runtime };

  const existing = running.find(item => item.boardId === boardId && item.cameraTriggerOwner === owner(roomId));
  if (action === "stop") {
    if (!existing || existing.cameraTriggerObservedAt > observedAt) return { runtime };
    if (existing.fadeEnabled !== true) return removeCameraAnimation(boardId, scope, existing);
    beginCameraFadeOut(boardId, scope, existing, runtime);
    return { runtime };
  }
  if (rule.mode === "while" && existing) {
    if (existing.cameraTriggerObservedAt > observedAt || !existing.fadeOutStartedAtEpochMs) return { runtime };
    existing.fadeOutStartedAtEpochMs = null;
    existing.cameraTriggerObservedAt = observedAt;
    return { runtime };
  }

  if (oneShot && occurrences.has(eventKey)) return { runtime };
  const blocksEvent = entry => entry.exclusiveGroup === rule.exclusiveGroup && entry.priority >= rule.priority;
  const blocked = oneShot && rule.exclusiveGroup && (
    [...occurrences.values()].some(entry => (rule.mode === "once" || entry.repeatable) && blocksEvent(entry)) ||
    running.some(item => item.boardId === boardId && item.cameraEventGroup === rule.exclusiveGroup &&
      item.cameraEventPriority >= rule.priority));
  if (blocked && rule.mode === "once") return { runtime };
  if (oneShot) {
    occurrences.set(eventKey, { exclusiveGroup: blocked ? undefined : rule.exclusiveGroup,
      priority: rule.priority, repeatable: repeatableEntry, observedAt });
    cameraEventOccurrences.set(boardId, occurrences);
  }
  if (blocked) return { runtime };

  const startedAtEpochMs = Date.now() + rule.delayMs;
  const soundOnce = oneShot && !definition.sequence && definition.soundLoop === false &&
    /^\/resources\/sounds\/[^/]+\.(mp3|wav|ogg|m4a)$/i.test(definition.soundAssetRef ?? "");
  const instances = targetIds.map(target => ({
    ...definition, id: `camera-${randomUUID()}`, boardId, roomId: target, scope: scope === "room" ? "room" : "global",
    type: definition.id, animationName: definition.name, startedAtEpochMs, hold: rule.durationMs === null,
    durationMs: rule.durationMs, roomAssetType: definition.assetType, roomAssetRef: definition.assetRef,
    cameraTriggerOwner: owner(target), cameraTriggerObservedAt: observedAt, cameraEventInstance: true,
    cameraEventKey: eventKey, cameraEventMode: rule.mode,
    cameraEventLatched: rule.mode === "once" && rule.durationMs === null,
    cameraEventGroup: rule.exclusiveGroup, cameraEventPriority: rule.priority,
    suppressOthers: rule.suppressOthers,
    ...(soundOnce && { soundAssetRef: "none" }),
    ...(heldEvent && { playbackMode: "loop" }),
    ...(rule.replacesAnimationId && { replacesAnimationId: rule.replacesAnimationId }),
  }));
  const superseded = new Set(trackInstances.map(item => item.id));
  const patch = scope === "room" ? { runtime: rememberCameraStops({ ...runtime,
    runningAnimations: [...running.filter(item => !superseded.has(item.id)), ...instances] }, [...superseded]) }
    : applyGlobalMutationPatch({ boardId, animationType: definition.id, action: "start", animation: instances[0],
      outsideHint: scope === "outside", loopUntilStopped: instances[0].hold,
      playSequenceSounds: true,
      playSound: !soundOnce && Boolean(definition.soundAssetRef && definition.soundAssetRef !== "none") }, abortJump);
  if (scope !== "room") {
    const started = patch.runtime.runningAnimations.find(item => item.scope === "global" &&
      item.boardId === boardId && item.type === definition.id);
    if (!started) {
      return patch.runtime.runningAnimations.some(item => item.boardId === boardId &&
        item.effectSequence?.abortedJump && item.effectSequence.jumpAbort.jumpAnimationId === definition.id) ? patch : null;
    }
    Object.assign(started, {
      cameraTriggerOwner: owner(roomId), cameraTriggerObservedAt: observedAt, cameraEventInstance: true,
      cameraEventKey: eventKey, cameraEventMode: rule.mode,
      cameraEventLatched: instances[0].cameraEventLatched,
      cameraEventGroup: rule.exclusiveGroup, cameraEventPriority: rule.priority,
      suppressOthers: rule.suppressOthers,
      playbackDirection: definition.playbackDirection,
      ...(!soundOnce && Number.isFinite(definition.soundVolume) && !started.effectSequence &&
        { soundVolume: definition.soundVolume }),
    });
    instances[0] = started;
  }
  if (rule.exclusiveGroup && !heldEvent) {
    const cancelled = patch.runtime.runningAnimations.filter(item => item.boardId === boardId &&
      item.cameraEventGroup === rule.exclusiveGroup && !isHeldEvent(item.cameraEventMode) &&
      item.cameraEventPriority < rule.priority);
    const ids = new Set(cancelled.map(item => item.id));
    if (ids.size) {
      patch.runtime = rememberCameraStops({ ...patch.runtime,
        runningAnimations: patch.runtime.runningAnimations.filter(item => !ids.has(item.id)) }, [...ids]);
    }
    patch.runtime.cameraSounds = (patch.runtime.cameraSounds ?? []).filter(sound => sound.boardId !== boardId ||
      sound.cameraEventGroup !== rule.exclusiveGroup || sound.cameraEventPriority >= rule.priority);
  }
  if (soundOnce) {
    const now = Date.now();
    const soundDurationMs = Number.isFinite(rule.durationMs) && rule.durationMs > 0
      ? rule.durationMs
      : (Number.isFinite(definition.manualDurationMs) && definition.manualDurationMs > 0
        ? definition.manualDurationMs : undefined);
    const sounds = (patch.runtime.cameraSounds ?? []).filter(sound => isCameraSoundRetained(sound, now));
    patch.runtime.cameraSounds = [...sounds.slice(-7), {
      id: `camera-event-sound-${randomUUID()}`, boardId, startedAtEpochMs, cameraEventInstance: true,
      soundAssetRef: definition.soundAssetRef, soundLoop: false, soundVolume: definition.soundVolume ?? 1,
      ...(soundDurationMs !== undefined && { durationMs: soundDurationMs }),
      ...(Number.isFinite(definition.fadeDurationMs) && { fadeDurationMs: definition.fadeDurationMs }),
      cameraEventKey: eventKey,
      cameraEventGroup: rule.exclusiveGroup, cameraEventPriority: rule.priority,
    }];
  }
  for (const instance of instances) scheduleCameraEventExpiry(instance, scope);
  return patch;
}

function activeSuppressingPresentation(animations, boardId, now = Date.now()) {
  if (!boardId || !Array.isArray(animations) || !animations.length) return null;
  return presentationFor(animations, boardId, now) ??
    animations.find(animation =>
      animation?.suppressOthers === true
      && animation.boardId === boardId
      && !animation.fadeOutStartedAtEpochMs
      && Number.isFinite(animation.startedAtEpochMs)
      && animation.startedAtEpochMs > now) ?? null;
}

function triggerProjectionObjectMoveAnimations(event) {
  if (!event?.boardId || !event?.roomId) return;
  if (event.boardId !== liveSessionState.snapshot.selectedBoard || !cameraAutomation.status().enabled || cameraAutomationPaused()) {
    return;
  }
  if (activeSuppressingPresentation(liveSessionState.snapshot.runtime?.runningAnimations, event.boardId)) {
    return;
  }
  const board = readConfiguredBoard(event.boardId);
  const definitions = board?.roomFx?.animations ?? [];
  for (const definition of definitions) {
    const trigger = definition?.cameraTrigger;
    if (trigger?.kind !== "projection-object-move") continue;
    if (Array.isArray(trigger.roomIds) && trigger.roomIds.length && !trigger.roomIds.includes(event.roomId)) continue;
    const minMoveDistance = Number.isFinite(trigger.minMoveDistance) ? trigger.minMoveDistance : 0.08;
    const matched = trigger.dockChangeOnly === true
      ? Boolean(event.dockChanged)
      : Boolean(event.dockChanged || (Number.isFinite(event.distance) && event.distance >= minMoveDistance));
    if (!matched) continue;
    const payload = {
      boardId: event.boardId,
      frameId: event.frameId,
      scope: "room",
      roomId: event.roomId,
      action: "object-move",
      definition,
    };
    cameraAnimationCommands.add(payload);
    void acceptCommandMutation({ mutationType: "camera-animation", role: "camera-observer", payload })
      .catch(error => console.warn("[camera-animation] projection-object-move failed:", error?.message || error));
  }
}

function applyCameraAnimationPatch({ boardId, slotCluster, modelId, frameId, scope, roomId, action, definition, rule, token, track, value,
  animationId, fadeStartedAt, abortJump }) {
  if (action === "expire-event") {
    const runtime = readRuntimeSnapshot();
    const instance = runtime.runningAnimations?.find(item =>
      item.id === animationId && item.boardId === boardId && item.cameraEventInstance);
    if (!instance) return null;
    runtime.runningAnimations = runtime.runningAnimations.filter(item => item.id !== animationId);
    return removeExpiredCameraEvent(runtime, boardId, scope, instance);
  }
  if (boardId !== liveSessionState.snapshot.selectedBoard) return null;
  if (action === "finish-fade") {
    const instance = liveSessionState.snapshot.runtime?.runningAnimations?.find(item =>
      item.id === animationId && item.boardId === boardId && item.cameraTriggerOwner &&
      item.fadeOutStartedAtEpochMs === fadeStartedAt);
    return instance ? removeCameraAnimation(boardId, scope, instance) : null;
  }
  if (action === "object-move") {
    if (!definition || scope !== "room" || !roomId || cameraAutomationPaused() || !cameraAutomation.status().enabled) return null;
    const observedAt = Number(String(frameId || "").split("-")[0]) || Date.now();
    const startedAtEpochMs = Date.now();
    const runtime = readRuntimeSnapshot();
    const running = Array.isArray(runtime.runningAnimations) ? runtime.runningAnimations : [];
    const owner = cameraAnimationOwner("room", definition.id, roomId);
    const superseded = running.filter(item =>
      item.boardId === boardId && item.scope === "room" && item.type === definition.id && item.roomId === roomId);
    const supersededIds = new Set(superseded.map(item => item.id));
    const oneShot = definition.playbackMode === "play-once-disappear";
    const durationMs = oneShot
      ? Math.max(500, Math.min(60000, Number(definition.manualDurationMs) || 3200))
      : null;
    const instance = {
      ...definition,
      id: `camera-${randomUUID()}`,
      boardId,
      roomId,
      scope: "room",
      type: definition.id,
      animationName: definition.name,
      startedAtEpochMs,
      hold: durationMs === null,
      durationMs,
      roomAssetType: definition.assetType,
      roomAssetRef: definition.assetRef,
      cameraTriggerOwner: owner,
      cameraTriggerObservedAt: observedAt,
      cameraEventInstance: durationMs !== null,
    };
    const nextRuntime = rememberCameraStops({
      ...runtime,
      runningAnimations: [...running.filter(item => !supersededIds.has(item.id)), instance],
    }, [...supersededIds]);
    if (durationMs !== null) scheduleCameraEventExpiry(instance, "room");
    return { runtime: nextRuntime };
  }
  const [observedAt, generation, sequence] = frameId.split("-").map(Number);
  if (!definition || cameraAutomationPaused() || !cameraAutomation.accepts(token, observedAt)) return null;
  if (rule) return applyCameraEventPatch({ boardId, modelId, frameId, scope, roomId, action, definition, rule, token, abortJump }, observedAt);
  if (track ? !cameraVision.sourceFor(frameId) :
    !cameraVision.objectsFor(frameId, modelId)?.classes.includes(definition.cameraTrigger?.className)) return null;

  const runtime = readRuntimeSnapshot();
  const soundOnCountIncrease = definition.cameraTrigger?.soundRule === "count-increase";
  const soundOnTrackValue = Boolean(track && Number.isInteger(definition.trackSoundValue));
  const trackSoundKey = JSON.stringify([boardId, track, definition.id, definition.trackSoundValue]);
  if (action === "announce") {
    const configured = track ? soundOnTrackValue && definition.trackSoundValue === value : soundOnCountIncrease;
    if (!configured || !/^\/resources\/sounds\/[^/]+\.(mp3|wav|ogg|m4a)$/i.test(definition.soundAssetRef ?? "")) return null;
    const createdAt = Date.now();
    const id = `camera-sound-${boardId}-${definition.id}-${frameId}`;
    const sounds = (runtime.cameraSounds ?? []).filter(sound => isCameraSoundRetained(sound, createdAt));
    if (sounds.some(sound => sound.id === id) || (track && cameraTrackAnnouncements.has(trackSoundKey))) return null;
    if (track) cameraTrackAnnouncements.add(trackSoundKey);
    const soundDurationMs = Number.isFinite(definition.manualDurationMs) && definition.manualDurationMs > 0
      ? definition.manualDurationMs : undefined;
    return { runtime: { ...runtime, cameraSounds: [...sounds.slice(-7), {
      id, boardId, soundAssetRef: definition.soundAssetRef, soundLoop: false, startedAtEpochMs: createdAt,
      ...(soundDurationMs !== undefined && { durationMs: soundDurationMs }),
    }] } };
  }
  const animations = runtime.runningAnimations ?? [];
  const runtimeScope = scope === "room" ? "room" : "global";
  const owner = cameraAnimationOwner(scope, definition.id, roomId);
  const existing = animations.find(item => item.boardId === boardId && item.cameraTriggerOwner === owner);
  if (action !== "verify") {
    const key = `${boardId}:${owner}`;
    const previous = cameraAnimationReadings.get(key);
    if (previous?.generation === generation && previous.sequence >= sequence) return null;
    cameraAnimationReadings.delete(key);
    cameraAnimationReadings.set(key, { generation, sequence });
    if (cameraAnimationReadings.size > 1024) cameraAnimationReadings.delete(cameraAnimationReadings.keys().next().value);
  }
  if (action === "stop") {
    if (soundOnTrackValue && value > definition.trackSoundValue) cameraTrackAnnouncements.delete(trackSoundKey);
    if (!existing || existing.cameraTriggerObservedAt > observedAt) return null;
    const shouldFade = existing.fadeEnabled === true ||
      (existing.scope === "cluster" && Number(existing.clusterShutdownWindowMs) > 0);
    if (!shouldFade) return removeCameraAnimation(boardId, scope, existing);
    beginCameraFadeOut(boardId, scope, existing, runtime);
    return { runtime };
  }

  if (action === "verify") {
    const opacity = definition.cameraTrigger.verificationOpacity;
    const now = Date.now();
    if (scope !== "room" || !existing || !Number.isFinite(opacity) || opacity < 0.1 || opacity > 1 ||
        existing.cameraVisibilityCheck?.until > now + 5500 ||
        activeSuppressingPresentation(animations, boardId, now)) return null;
    const from = existing.cameraVisibilityCheck?.until > now ? existing.cameraVisibilityCheck.from : now;
    const duration = ["malfunction", "power-on", "power-off"].includes(definition.cameraTrigger.className) ? 4500 : 11_000;
    existing.cameraVisibilityCheck = { opacity, from, until: now + duration };
    return { runtime };
  }

  if (action === "start" && existing?.fadeOutStartedAtEpochMs > 0) {
    const now = Date.now();
    existing.fadeOutStartedAtEpochMs = null;
    if (existing.memberShutdownDelays) existing.memberShutdownDelays = null;
    existing.cameraTriggerObservedAt = observedAt;
    if (existing.scope === "cluster") {
      for (const member of animations) {
        if (member?.scope === "room" && member.parentClusterRunId === existing.id) {
          member.fadeOutStartedAtEpochMs = null;
        }
      }
    }
    if (Array.isArray(runtime.roomSounds)) {
      runtime.roomSounds = runtime.roomSounds.filter(sound =>
        !sound.id.startsWith(`${existing.id}:shutdown:`) || sound.startedAtEpochMs <= now);
    }
    return { runtime };
  }
  const resolvedCluster = scope === "room"
    ? (slotCluster ?? resolveCameraSlotCluster(readConfiguredBoard(boardId), definition, roomId)) : null;
  if (action !== "start" || existing || animations.some(item => item.boardId === boardId && (resolvedCluster
      ? item.scope === "cluster" && item.type === definition.id && item.clusterId === resolvedCluster.cluster.clusterId
      : item.scope === runtimeScope && item.type === definition.id && (scope !== "room" || item.roomId === roomId)))) return null;

  if (resolvedCluster) {
    const soundPlaybackRate = definition.soundLoop === false && definition.soundRateVariation > 0
      ? varySoundPlaybackRate(definition.soundRateVariation) : undefined;
    const { clusterAnimation, memberAnimations } = createCameraClusterAnimations({
      boardId, definition, cluster: resolvedCluster.cluster, roomIds: resolvedCluster.roomIds,
      owner, observedAt, soundPlaybackRate,
    });
    return {
      runtime: {
        ...runtime,
        selectedBoard: boardId,
        boardId,
        runningAnimations: [...animations, clusterAnimation, ...memberAnimations],
      },
    };
  }

  const separateSound = soundOnCountIncrease || soundOnTrackValue;
  const animation = { ...definition, ...(separateSound && { soundAssetRef: "none" }),
    id: `camera-${randomUUID()}`, boardId, scope: runtimeScope, roomId,
    type: definition.id, animationName: definition.name, hold: true, startedAtEpochMs: Date.now(),
    ...(track && { playbackMode: "loop" }),
    roomAssetType: definition.assetType, roomAssetRef: definition.assetRef,
    cameraTriggerOwner: owner, cameraTriggerObservedAt: observedAt };
  if (scope === "room") return applyRoomMutationPatch("trigger-room", { boardId, animation });

  const patch = applyGlobalMutationPatch({ boardId, animationType: definition.id, action: "start", animation,
    outsideHint: scope === "outside", loopUntilStopped: Boolean(track) || scope === "outside" || Boolean(definition.loopUntilStopped),
    playSound: !separateSound && (scope === "outside" ? definition.soundEnabled : definition.soundAssetRef !== "none") });
  const started = patch.runtime.runningAnimations.find(item => item.scope === "global" &&
    item.boardId === boardId && item.type === definition.id);
  if (started) {
    started.cameraTriggerOwner = owner;
    started.cameraTriggerObservedAt = observedAt;
    started.playbackDirection = definition.playbackDirection;
  }
  return patch;
}

function removeExpiredCameraEvent(runtime, boardId, scope, instance) {
  const patch = { runtime: rememberCameraStops(runtime, [instance.id]) };
  if (scope === "outside") {
    const outside = readOutsideFxByBoard();
    if (outside[boardId]?.selectedAnimationId === instance.type) {
      outside[boardId] = { ...outside[boardId], enabled: false };
      patch.runtime.outsideFxByBoard = outside;
      patch.outsideFxByBoard = outside;
    }
  }
  return patch;
}

function readOutsideFxByBoard() {
  const topLevel = isPlainObject(liveSessionState.snapshot.outsideFxByBoard)
    ? cloneJson(liveSessionState.snapshot.outsideFxByBoard)
    : {};
  const runtime = readRuntimeSnapshot();
  const runtimeOutside = isPlainObject(runtime.outsideFxByBoard) ? runtime.outsideFxByBoard : {};
  return {
    ...runtimeOutside,
    ...topLevel,
  };
}

function applyOutsideUpdatePatch(payload) {
  const nextRuntime = readRuntimeSnapshot();
  const outsideFxByBoard = readOutsideFxByBoard();
  const targetBoardId = normalizeNonEmptyString(payload?.outsideBoardId) ?? null;

  if (isPlainObject(payload?.outsideFxByBoard)) {
    for (const [boardId, profile] of Object.entries(payload.outsideFxByBoard)) {
      if (!boardId || !isPlainObject(profile)) {
        continue;
      }
      outsideFxByBoard[boardId] = {
        ...(isPlainObject(outsideFxByBoard[boardId]) ? outsideFxByBoard[boardId] : {}),
        ...profile,
      };
    }
  }

  if (targetBoardId && isPlainObject(payload?.outsideFx)) {
    outsideFxByBoard[targetBoardId] = {
      ...(isPlainObject(outsideFxByBoard[targetBoardId]) ? outsideFxByBoard[targetBoardId] : {}),
      ...payload.outsideFx,
    };
  }

  nextRuntime.outsideFxByBoard = outsideFxByBoard;
  return {
    runtime: nextRuntime,
    outsideFxByBoard,
    ...(targetBoardId
      ? {
        selectedBoard: targetBoardId,
        selectedLayout: targetBoardId,
      }
      : {}),
  };
}

function queueRoomShutdownSound(runtime, animation, at = Date.now()) {
  const isClusterCue = animation?.scope === "cluster" && animation.clusterSoundMode === "once";
  if ((!isClusterCue && animation?.scope !== "room") || !Number.isFinite(animation.startedAtEpochMs) ||
      animation.startedAtEpochMs > at || animation.soundVolume === 0) return;
  if (animation.parentClusterRunId && runtime.runningAnimations?.some(item =>
    item.id === animation.parentClusterRunId && item.clusterSoundMode === "once")) return;
  const definitions = readConfiguredBoard(animation.boardId)?.roomFx?.animations;
  const definition = Array.isArray(definitions) && definitions.find(item => item?.id === animation.type);
  const clusterRef = definition?.clusterShutdownSoundAssetRef;
  const soundAssetRef = isClusterCue && clusterRef && clusterRef !== "none" ? clusterRef : definition?.shutdownSoundAssetRef;
  if (typeof soundAssetRef !== "string" || soundAssetRef.split("/").includes("..") ||
      !/^\/resources\/sounds\/(?:[^/?#\\]+\/)*[^/?#\\]+\.(mp3|wav|ogg|m4a|flac)$/i.test(soundAssetRef)) return;
  const sounds = (Array.isArray(runtime.roomSounds) ? runtime.roomSounds : [])
    .filter(sound => sound.startedAtEpochMs > at - 10000);
  if (sounds.some(sound => sound.boardId === animation.boardId && sound.soundAssetRef === soundAssetRef &&
      Math.abs(at - sound.startedAtEpochMs) < 120)) return;
  runtime.roomSounds = [...sounds.slice(-127), {
    id: `${animation.id}:shutdown:${at}`, boardId: animation.boardId, soundAssetRef,
    soundLoop: false, soundVolume: animation.soundVolume ?? 1, startedAtEpochMs: at, soundStartAtEpochMs: at,
    soundPlaybackRate: varySoundPlaybackRate(definition?.soundRateVariation),
  }];
}

function scheduleClusterRoomShutdown(cluster, room) {
  const delay = Math.min(10000, Math.max(0, Number(cluster.memberShutdownDelays[room.roomId]) || 0));
  room.fadeOutStartedAtEpochMs = cluster.fadeOutStartedAtEpochMs + delay;
  room.fadeEnabled = true;
}

function applyRoomMutationPatch(mutationType, payload) {
  const nextRuntime = readRuntimeSnapshot();
  const serverNowEpochMs = Date.now();
  const runningAnimations = Array.isArray(nextRuntime.runningAnimations) ? cloneJson(nextRuntime.runningAnimations) : [];
  const globalStopRevisions = isPlainObject(nextRuntime.globalStopRevisions)
    ? { ...nextRuntime.globalStopRevisions }
    : {};
  let globalClearRevision = Number(nextRuntime.globalClearRevision) || 0;
  const stopAnimationId = normalizeNonEmptyString(payload?.animationId);
  const stopTargetScope = normalizeNonEmptyString(payload?.targetScope);
  const stopTargetType = normalizeNonEmptyString(payload?.targetType);
  const stopTargetBoardId = normalizeNonEmptyString(payload?.boardId);
  // Phase 58 Wave 3.9d: room hint for the robust fallback match (see stop branch).
  const stopTargetRoomId = normalizeNonEmptyString(payload?.roomId);
  const payloadBoardId =
    normalizeNonEmptyString(payload?.boardId)
    ?? normalizeNonEmptyString(payload?.animation?.boardId)
    ?? normalizeNonEmptyString(payload?.runtime?.selectedBoard)
    ?? normalizeNonEmptyString(payload?.runtime?.boardId)
    ?? null;
  const inferredRunningBoardId = normalizeNonEmptyString(runningAnimations[0]?.boardId) ?? null;
  const authoritativeBoardId =
    payloadBoardId
    ?? inferredRunningBoardId
    ?? normalizeNonEmptyString(nextRuntime?.selectedBoard)
    ?? normalizeNonEmptyString(nextRuntime?.boardId)
    ?? normalizeNonEmptyString(liveSessionState.snapshot?.selectedBoard)
    ?? null;
  let outsideFxByBoardPatch = null;

  if (authoritativeBoardId) {
    nextRuntime.selectedBoard = authoritativeBoardId;
    nextRuntime.boardId = authoritativeBoardId;
  }

  if (mutationType === "trigger-room" && isPlainObject(payload?.animation) && typeof payload.animation.id === "string") {
    const existingIndex = runningAnimations.findIndex((entry) => entry?.id === payload.animation.id);
    if (existingIndex === -1) {
      const animation = cloneJson(payload.animation);
      if (animation.cameraTriggerOwner && animation.soundLoop === false && animation.soundRateVariation > 0) {
        animation.soundPlaybackRate = varySoundPlaybackRate(animation.soundRateVariation);
      }
      if (animation.scope === "room" && animation.parentClusterRunId) {
        const cluster = runningAnimations.find(entry => entry.id === animation.parentClusterRunId);
        if (cluster?.fadeOutStartedAtEpochMs > 0 && isPlainObject(cluster.memberShutdownDelays)) {
          scheduleClusterRoomShutdown(cluster, animation);
        }
      }
      runningAnimations.push(animation);
    }
  } else if (
    mutationType === "edit-room" &&
    isPlainObject(payload?.animation) &&
    typeof payload.animation.id === "string"
  ) {
    const existingIndex = runningAnimations.findIndex((entry) => entry?.id === payload.animation.id);
    if (existingIndex >= 0) {
      const previous = runningAnimations[existingIndex];
      runningAnimations[existingIndex] = {
        ...previous,
        ...cloneJson(payload.animation),
      };
      const fadeAt = runningAnimations[existingIndex].fadeOutStartedAtEpochMs;
      if (!previous.fadeOutStartedAtEpochMs && fadeAt > 0) {
        queueRoomShutdownSound(nextRuntime, previous, Math.max(serverNowEpochMs, fadeAt));
        const cluster = runningAnimations[existingIndex];
        if (cluster.scope === "cluster" && isPlainObject(cluster.memberShutdownDelays)) {
          for (const room of runningAnimations) {
            if (room.scope !== "room" || room.parentClusterRunId !== cluster.id || room.fadeOutStartedAtEpochMs > 0) continue;
            scheduleClusterRoomShutdown(cluster, room);
            queueRoomShutdownSound(nextRuntime, room, Math.max(serverNowEpochMs, room.fadeOutStartedAtEpochMs));
          }
        }
      } else if (previous.fadeOutStartedAtEpochMs > serverNowEpochMs && !fadeAt && nextRuntime.roomSounds) {
        nextRuntime.roomSounds = nextRuntime.roomSounds.filter(sound =>
          !sound.id.startsWith(`${previous.id}:shutdown:`) || sound.startedAtEpochMs <= serverNowEpochMs);
      }
    } else {
      runningAnimations.push(cloneJson(payload.animation));
    }
  } else if (mutationType === "stop-animation") {
    if (!stopAnimationId) {
      if (stopTargetScope !== "global" || !stopTargetType) {
        nextRuntime.runningAnimations = runningAnimations;
        nextRuntime.globalStopRevisions = globalStopRevisions;
        nextRuntime.globalClearRevision = globalClearRevision;
        return {
          runtime: nextRuntime,
          ...(authoritativeBoardId
            ? {
              selectedBoard: authoritativeBoardId,
              selectedLayout: authoritativeBoardId,
            }
            : {}),
        };
      }
    }
    const stoppedEntry = runningAnimations.find((entry) => entry?.id === stopAnimationId);
    // Phase 58 Wave 3.9d: robust fallback. If the id misses (client/server id
    // drift, or a retried stop after the original instance object was
    // replaced) match the authoritative running ROOM instance(s) by
    // scope+type+room+board so the stop still lands instead of being a silent
    // server no-op (which wedged the client on "Stopping" forever). Only
    // engaged when the id resolves nothing AND room hints are present.
    const fallbackRoomEntries =
      (!stoppedEntry && stopTargetScope === "room" && stopTargetType)
        ? runningAnimations.filter((entry) => (
          entry?.scope === "room"
          && normalizeNonEmptyString(entry?.type) === stopTargetType
          && (!stopTargetRoomId || normalizeNonEmptyString(entry?.roomId) === stopTargetRoomId)
          && (!stopTargetBoardId || normalizeNonEmptyString(entry?.boardId) === stopTargetBoardId)
        ))
        : [];
    const resolvedStopEntry = stoppedEntry ?? fallbackRoomEntries[0] ?? null;
    if (resolvedStopEntry && !resolvedStopEntry.fadeOutStartedAtEpochMs) {
      queueRoomShutdownSound(nextRuntime, resolvedStopEntry, serverNowEpochMs);
    }
    if (typeof console?.warn === "function") {
      console.warn("[58] server-stop", JSON.stringify({
        animationId: stopAnimationId ?? null,
        idMatched: Boolean(stoppedEntry),
        fallbackMatched: fallbackRoomEntries.length,
        targetScope: stopTargetScope ?? null,
        targetType: stopTargetType ?? null,
        roomId: stopTargetRoomId ?? null,
      }));
    }
    const resolvedGlobalStopScope = stoppedEntry?.scope ?? stopTargetScope;
    const resolvedGlobalStopType = normalizeNonEmptyString(stoppedEntry?.type) ?? stopTargetType;
    const resolvedGlobalStopBoardId = normalizeNonEmptyString(stoppedEntry?.boardId) ?? stopTargetBoardId;
    if (resolvedGlobalStopScope === "global" && resolvedGlobalStopBoardId && resolvedGlobalStopType) {
      const triggerKey = `${resolvedGlobalStopBoardId}:${resolvedGlobalStopType}`;
      const stopRevision = Number(globalStopRevisions[triggerKey]) || 0;
      globalStopRevisions[triggerKey] = stopRevision + 1;
    }
    const stopIds = new Set();
    if (stopAnimationId) {
      stopIds.add(stopAnimationId);
    }
    for (const fallbackEntry of fallbackRoomEntries) {
      const fallbackId = normalizeNonEmptyString(fallbackEntry?.id);
      if (fallbackId) {
        stopIds.add(fallbackId);
      }
    }
    if (resolvedStopEntry?.scope === "cluster") {
      const linkedMemberIds = Array.isArray(resolvedStopEntry.memberAnimationIds)
        ? resolvedStopEntry.memberAnimationIds.map((entry) => normalizeNonEmptyString(entry)).filter(Boolean)
        : [];
      for (const memberId of linkedMemberIds) {
        stopIds.add(memberId);
      }
    }
    if (resolvedStopEntry?.scope === "room" && resolvedStopEntry?.parentClusterRunId) {
      const parentClusterId = normalizeNonEmptyString(resolvedStopEntry.parentClusterRunId);
      if (parentClusterId) {
        const hasOtherMembers = runningAnimations.some((entry) => (
          !stopIds.has(normalizeNonEmptyString(entry?.id))
          && entry?.scope === "room"
          && normalizeNonEmptyString(entry?.parentClusterRunId) === parentClusterId
        ));
        if (!hasOtherMembers) {
          stopIds.add(parentClusterId);
        }
      }
    }
    const shouldFallbackGlobalTypeStop =
      resolvedGlobalStopScope === "global"
      && Boolean(resolvedGlobalStopType)
      && (!stopAnimationId || !stoppedEntry);
    const nextList = runningAnimations.filter((entry) => !stopIds.has(normalizeNonEmptyString(entry?.id)));
    runningAnimations.length = 0;
    if (shouldFallbackGlobalTypeStop) {
      runningAnimations.push(...nextList.filter((entry) => !(
        entry?.scope === "global"
        && normalizeNonEmptyString(entry?.type) === resolvedGlobalStopType
        && (!resolvedGlobalStopBoardId || normalizeNonEmptyString(entry?.boardId) === resolvedGlobalStopBoardId)
      )));
    } else {
      runningAnimations.push(...nextList);
    }
    if (
      (resolvedGlobalStopScope === "global" && resolvedGlobalStopType === "outside-space")
      || payload?.outsideHint === true
    ) {
      const outsideStopBoardId =
        resolvedGlobalStopBoardId
        ?? normalizeNonEmptyString(liveSessionState.snapshot?.selectedBoard)
        ?? null;
      if (outsideStopBoardId) {
        const outsideFxByBoard = readOutsideFxByBoard();
        outsideFxByBoard[outsideStopBoardId] = {
          ...(isPlainObject(outsideFxByBoard[outsideStopBoardId]) ? outsideFxByBoard[outsideStopBoardId] : {}),
          enabled: false,
        };
        outsideFxByBoardPatch = outsideFxByBoard;
        nextRuntime.outsideFxByBoard = outsideFxByBoard;
      }
    }
  } else if (mutationType === "clear-all") {
    nextRuntime.roomSounds = [];
    const clearDefaults = payload?.clearDefaults === true;
    const isDefault = (entry) => String(entry?.id || "").startsWith("default-");
    const shouldStop = (entry) => clearDefaults || !isDefault(entry);

    for (const entry of runningAnimations) {
      if (!shouldStop(entry)) continue;
      if (entry?.scope !== "global" || !entry?.boardId || !entry?.type) continue;
      const triggerKey = `${entry.boardId}:${entry.type}`;
      const stopRevision = Number(globalStopRevisions[triggerKey]) || 0;
      globalStopRevisions[triggerKey] = stopRevision + 1;
    }
    const kept = runningAnimations.filter((e) => !shouldStop(e));
    runningAnimations.length = 0;
    runningAnimations.push(...kept);

    let outsideFxByBoard = null;
    if (clearDefaults) {
      outsideFxByBoard = readOutsideFxByBoard();
      for (const [boardId, profile] of Object.entries(outsideFxByBoard)) {
        outsideFxByBoard[boardId] = {
          ...(isPlainObject(profile) ? profile : {}),
          enabled: false,
        };
      }
      nextRuntime.outsideFxByBoard = outsideFxByBoard;
    }
    nextRuntime.runningAnimations = runningAnimations;
    nextRuntime.globalStopRevisions = globalStopRevisions;
    nextRuntime.cameraSounds = (nextRuntime.cameraSounds ?? []).filter(sound => !sound.cameraEventInstance);
    cameraEventOccurrences.clear();
    cameraAutomation.reset();
    globalClearRevision += 1;
    nextRuntime.globalClearRevision = globalClearRevision;
    return {
      runtime: nextRuntime,
      ...(outsideFxByBoard ? { outsideFxByBoard } : {}),
      ...(authoritativeBoardId
        ? {
          selectedBoard: authoritativeBoardId,
          selectedLayout: authoritativeBoardId,
        }
        : {}),
    };
  }

  nextRuntime.runningAnimations = runningAnimations;
  nextRuntime.globalStopRevisions = globalStopRevisions;
  nextRuntime.globalClearRevision = globalClearRevision;
  return {
    runtime: nextRuntime,
    ...(authoritativeBoardId
      ? {
        selectedBoard: authoritativeBoardId,
        selectedLayout: authoritativeBoardId,
      }
      : {}),
    ...(outsideFxByBoardPatch ? { outsideFxByBoard: outsideFxByBoardPatch } : {}),
  };
}

function resolveGlobalJumpAbort(runtime, started, revisions, fallback, now) {
  const animations = runtime.runningAnimations;
  const alive = item => item?.scope === "global" && item.boardId === started.boardId &&
    (item.hold || !Number.isFinite(item.durationMs) || now < item.startedAtEpochMs + item.durationMs);
  const sequence = started.effectSequence;
  let breakup, jump;
  if (sequence?.jumpAbort) {
    breakup = started;
    jump = animations.find(item => alive(item) && item.type === sequence.jumpAbort.jumpAnimationId &&
      item.effectSequence?.kind === "hyperspace-jump" && (!item.fadeOutStartedAtEpochMs ||
        now - item.fadeOutStartedAtEpochMs < Math.max(100, Math.min(5000, item.fadeDurationMs ?? 800))));
  } else if (sequence?.kind === "hyperspace-jump") {
    jump = started;
    breakup = animations.find(item => alive(item) && !item.fadeOutStartedAtEpochMs &&
      item.effectSequence?.jumpAbort?.jumpAnimationId === jump.type);
  }
  if (!breakup || (!jump && !fallback)) return;

  const stopped = jump ? [jump.id] : [];
  if (!breakup.effectSequence.abortedJump) {
    if (breakup !== started) {
      // Replacing a running finale gives the new cues a fresh ID and cancels all previously queued cues.
      stopped.push(breakup.id);
      const key = breakup.triggerKey ?? `${breakup.boardId}:${breakup.type}`;
      const revision = (Number(revisions[key]) || 0) + 1;
      revisions[key] = revision;
      Object.assign(breakup, { id: `global-${key}-${revision}`, triggerKey: key, triggerRevision: revision,
        startedAtEpochMs: effectStartTime(breakup.effectSequence, now, undefined, breakup.effectSoundsEnabled) });
      if (breakup.cameraEventInstance) scheduleCameraEventExpiry(breakup, "inside");
    }
    breakup.effectSequence.abortedJump = makeJumpAbortTransition(breakup.effectSequence, jump, fallback, now, breakup.startedAtEpochMs);
  }
  runtime.runningAnimations = animations.filter(item => item !== jump);
  Object.assign(runtime, rememberCameraStops(runtime, stopped));
}

function applyGlobalMutationPatch(payload, abortJump) {
  const nextRuntime = readRuntimeSnapshot();
  const serverNowEpochMs = Date.now();
  const runningAnimations = Array.isArray(nextRuntime.runningAnimations) ? cloneJson(nextRuntime.runningAnimations) : [];
  const globalTriggerRevisions = isPlainObject(nextRuntime.globalTriggerRevisions)
    ? { ...nextRuntime.globalTriggerRevisions }
    : {};
  const globalStopRevisions = isPlainObject(nextRuntime.globalStopRevisions)
    ? { ...nextRuntime.globalStopRevisions }
    : {};
  const action = normalizeNonEmptyString(payload?.action) ?? "start";
  const animationType = normalizeNonEmptyString(payload?.animationType)
    ?? normalizeNonEmptyString(payload?.animation?.type);
  const boardId = normalizeNonEmptyString(payload?.boardId)
    ?? normalizeNonEmptyString(payload?.animation?.boardId)
    ?? normalizeNonEmptyString(liveSessionState.snapshot?.selectedBoard)
    ?? null;
  const directTriggerKey = boardId && animationType ? `${boardId}:${animationType}` : null;

  if (boardId) {
    nextRuntime.selectedBoard = boardId;
    nextRuntime.boardId = boardId;
  }

  if (action === "stop") {
    const stopAnimationId = normalizeNonEmptyString(payload?.animationId);
    let inferredTriggerKey = directTriggerKey;
    if (!inferredTriggerKey && stopAnimationId) {
      const match = runningAnimations.find((entry) => entry?.id === stopAnimationId);
      if (match?.boardId && match?.type) {
        inferredTriggerKey = `${match.boardId}:${match.type}`;
      }
    }
    if (inferredTriggerKey) {
      const currentStopRevision = Number(globalStopRevisions[inferredTriggerKey]) || 0;
      globalStopRevisions[inferredTriggerKey] = currentStopRevision + 1;
    }
    const filtered = runningAnimations.filter((entry) => {
      if (stopAnimationId && entry?.id === stopAnimationId) {
        return false;
      }
      if (!stopAnimationId && entry?.scope === "global" && entry?.type === animationType && (!boardId || entry?.boardId === boardId)) {
        return false;
      }
      return true;
    });
    nextRuntime.runningAnimations = filtered;
  } else if (action === "start" && boardId && animationType) {
    const incomingAnimation = isPlainObject(payload?.animation) ? payload.animation : {};
    const triggerKey = normalizeNonEmptyString(incomingAnimation.triggerKey) ?? directTriggerKey;
    const requestedLoopUntilStopped =
      typeof payload?.loopUntilStopped === "boolean"
        ? payload.loopUntilStopped
        : incomingAnimation?.hold === true;
    const requestedDurationMs = Number(incomingAnimation?.durationMs);
    const requestedSoundVolume = Number(incomingAnimation?.soundVolume);
    const soundEnabled =
      typeof payload?.playSound === "boolean"
        ? payload.playSound
        : !(Number.isFinite(requestedSoundVolume) && requestedSoundVolume <= 0);
    // Phase 21-1: persist per-instance outside knobs (speed/opacity/mode/
    // direction) through the server-authoritative record so the Pi client
    // (and /output) render with the values the control client captured
    // from the definition at trigger time. Without this, the snapshot
    // roundtrip stripped these fields and the draw path had to fall back
    // to the definition.
    const incomingSpeed = Number(incomingAnimation?.speed);
    const incomingOpacity = Number(incomingAnimation?.opacity);
    const incomingMode = normalizeNonEmptyString(incomingAnimation?.mode);
    const incomingDirection = normalizeNonEmptyString(incomingAnimation?.direction);
    // Phase 49 gap-closure-10 (2026-05-17): preserve soundAssetRef from the
    // dashboard payload onto the authoritative server snapshot. Without this
    // the /output/ thin consumer's audio binder (which reads
    // animation.soundAssetRef from snap.runningAnimations) never sees the
    // operator's mapping — silent for ALL global animations regardless of
    // the FX panel save state. Operator UAT 2026-05-17 confirmed: dashboard
    // sent soundAssetRef in payload, server's broadcast envelope stripped
    // it, /output/ saw soundAssetRef=undefined for every animation.
    const incomingSoundAssetRef = typeof incomingAnimation?.soundAssetRef === "string"
      ? incomingAnimation.soundAssetRef
      : null;
    // Phase 58 Wave 3.8z (2026-06-08): preserve the definition NAME onto the
    // server-authoritative global record. The authoritative object is rebuilt
    // field-by-field (unlike trigger-room, which carries the full snapshot),
    // so without this the trigger-global → snapshot roundtrip strips
    // animationName and the Active Animations list falls back to the bare
    // type id ("inside-xxxx-y") instead of the animation's name.
    const incomingAnimationName = typeof incomingAnimation?.animationName === "string"
      ? incomingAnimation.animationName
      : null;
    // Phase 58 Wave 3.8l (2026-06-08): preserve the per-animation playback
    // schema (playbackMode / onRetrigger / playbackPhase) onto the
    // server-authoritative global record. Without this, the trigger-global
    // → snapshot roundtrip stripped these fields (the authoritative object
    // is reconstructed field-by-field, unlike trigger-room which carries
    // the full incoming snapshot). The stripped instance then failed the
    // re-trigger flip check in advanceReversibleFreezePhaseIfPossible
    // (`existing.playbackMode !== "play-then-freeze"` → fell through to the
    // stop path), so an inside Freeze gif DISAPPEARED on re-trigger instead
    // of reversing — even though the RENDER path masked the gap by falling
    // back to the definition's mode. Carrying the fields makes inside/
    // outside global animations behave exactly like rooms.
    const incomingPlaybackMode = typeof incomingAnimation?.playbackMode === "string"
      ? incomingAnimation.playbackMode
      : null;
    const incomingOnRetrigger = typeof incomingAnimation?.onRetrigger === "string"
      ? incomingAnimation.onRetrigger
      : null;
    const incomingPlaybackPhase = typeof incomingAnimation?.playbackPhase === "string"
      ? incomingAnimation.playbackPhase
      : null;
    // Phase 58 Wave 3.8o (2026-06-08): the inside reversible-freeze family
    // (play-then-freeze + reverse-*) carries a STABLE client-assigned id so
    // the re-trigger phase flip is deterministic (see upsertGlobalAnimation).
    // Preserve that id and skip the per-trigger revision bump — mirroring
    // trigger-room, which never rewrites the client id. These instances are
    // hold=true, hence exempt from the finite one-shot replay subsystem, so
    // a stable revision-less id is safe.
    const incomingStableId = normalizeNonEmptyString(incomingAnimation?.id);
    const isReversibleFreezeIncoming =
      incomingPlaybackMode === "play-then-freeze"
      && (incomingOnRetrigger === "reverse-then-freeze-first"
        || incomingOnRetrigger === "reverse-then-disappear");
    // Phase 58 Wave 3.8n (2026-06-08): preserve the inside-animation
    // transform schema (+ roomAssetType/Ref) onto the authoritative
    // global record — same rationale as the playback schema above. The
    // render path reads instance transform (falling back to definition),
    // and the live-editor Transform fieldset is gated on the instance's
    // roomAssetType, so both need these to survive the trigger-global
    // → snapshot roundtrip. Only carried when present (outside triggers
    // don't send them).
    const incomingRoomAssetType = typeof incomingAnimation?.roomAssetType === "string"
      ? incomingAnimation.roomAssetType
      : null;
    const incomingRoomAssetRef = typeof incomingAnimation?.roomAssetRef === "string"
      ? incomingAnimation.roomAssetRef
      : null;
    const transformKeys = ["rotationDeg", "stretchToPolygon", "widthScale", "heightScale", "offsetXScale", "offsetYScale"];
    const incomingTransform = {};
    for (const key of transformKeys) {
      const v = incomingAnimation?.[key];
      if (v !== undefined && v !== null) incomingTransform[key] = v;
    }
    // Phase 58 Wave 3.9n: carry ALL coded-effect options through the
    // trigger-global field-by-field rebuild. Without this, a FRESH inside/
    // outside coded trigger (snow / heat / city-workers) lands on the SSR
    // and /output (beamer) snapshot with these stripped, so the renderer
    // falls back to factory defaults — e.g. a "Sturm" snow trigger renders
    // as CALM snow on the beamer until a later edit-room spread-merge
    // happens to re-supply them. trigger-room already preserves the full
    // payload via spread-merge; this brings the global (inside/outside)
    // path to parity. Only present values are copied (booleans included),
    // so any omitted field keeps the renderer's own default. Keys mirror
    // the coded-option set read in runtime-draw-loop.js (drawEffectVisual).
    const codedOptionKeys = [
      "colorHex", "heatShowSource", "heatIrregularPulse",
      "workerStyle", "workerCount", "workerGroups", "workerLanternShare",
      "workerTrails", "workerSize", "workerSwayAmount", "workerClothingBrightness",
      "workerTrailIntensity", "workerCenterExclusion", "workerCenterExclusionRadius",
      "workerExclusionOffsetX", "workerExclusionOffsetY", "workerExclusionRingVisible",
      "snowDensity", "snowSpeed", "snowStorm", "snowFlakeSize",
    ];
    const incomingCodedOptions = {};
    for (const key of codedOptionKeys) {
      const v = incomingAnimation?.[key];
      if (v !== undefined && v !== null) incomingCodedOptions[key] = v;
    }
    const effectSequence = capturePowerLights(makeEffectSequence(incomingAnimation.sequence, incomingRoomAssetRef),
      boardId, runningAnimations, serverNowEpochMs);
    const effectSoundsEnabled = payload?.playSequenceSounds ?? soundEnabled;
    const plannedStart = incomingAnimation.cameraEventInstance && Number.isFinite(incomingAnimation.startedAtEpochMs)
      ? Math.min(serverNowEpochMs + 60000, incomingAnimation.startedAtEpochMs) : undefined;
    const authoritativeAnimation = {
      id: "",
      scope: "global",
      boardId,
      type: animationType,
      intensity: Number.isFinite(Number(incomingAnimation?.intensity)) ? Number(incomingAnimation.intensity) : 1,
      ...(Number.isFinite(incomingSpeed) ? { speed: incomingSpeed } : {}),
      ...(Number.isFinite(incomingOpacity) ? { opacity: incomingOpacity } : {}),
      ...(incomingMode ? { mode: incomingMode } : {}),
      ...(incomingDirection ? { direction: incomingDirection } : {}),
      hold: requestedLoopUntilStopped,
      durationMs: requestedLoopUntilStopped
        ? null
        : (Number.isFinite(requestedDurationMs) && requestedDurationMs > 0
          ? Math.max(1000, Math.trunc(requestedDurationMs))
          : GLOBAL_ONE_SHOT_DEFAULT_DURATION_MS),
      soundVolume: soundEnabled ? effectSequence?.alarmVolume ?? 1 : 0,
      // Phase 49 gap-closure-10: preserve sound mapping in the snapshot.
      soundAssetRef: incomingSoundAssetRef ?? "none",
      soundLoop: incomingAnimation?.soundLoop !== false,
      // Phase 58 Wave 3.8z: preserve definition name (Active Animations list).
      ...(incomingAnimationName ? { animationName: incomingAnimationName } : {}),
      // Phase 58 Wave 3.8l: per-animation playback schema (see above).
      playbackMode: incomingPlaybackMode ?? "loop",
      onRetrigger: incomingOnRetrigger ?? "instant-disappear",
      playbackPhase: incomingPlaybackPhase ?? "forward",
      // Phase 58 Wave 3.8n: inside transform + asset type (see above).
      ...(incomingRoomAssetType ? { roomAssetType: incomingRoomAssetType } : {}),
      ...(incomingRoomAssetRef ? { roomAssetRef: incomingRoomAssetRef } : {}),
      ...(effectSequence && { effectSequence, effectSoundsEnabled }),
      ...((payload?.outsideHint === true || animationType === "outside-space") && { outsideEffect: true }),
      ...(incomingAnimation.suppressOthers === true && { suppressOthers: true,
        cameraEventPriority: Math.max(0, Math.min(99, Number(incomingAnimation.cameraEventPriority) || 0)) }),
      ...incomingTransform,
      // Phase 58 Wave 3.9n: coded-effect options (snow/heat/workers) — see
      // codedOptionKeys above. Brings inside/outside triggers to parity
      // with trigger-room so storm snow etc. reach the beamer on first fire.
      ...incomingCodedOptions,
      // Phase 58 Wave 3.9h: preserve the per-animation fade config onto the
      // server-authoritative global record (rebuilt field-by-field, unlike
      // trigger-room). Without this the trigger-global → snapshot roundtrip
      // strips fadeEnabled/fadeDurationMs and /output never fades. (fadeOut*
      // timestamps ride the later edit-room spread-merge, not the trigger.)
      fadeEnabled: incomingAnimation?.fadeEnabled === true,
      ...(Number.isFinite(Number(incomingAnimation?.fadeDurationMs))
        ? { fadeDurationMs: Number(incomingAnimation.fadeDurationMs) }
        : {}),
      startedAtEpochMs: effectStartTime(effectSequence, serverNowEpochMs, plannedStart, effectSoundsEnabled),
    };
    if (isReversibleFreezeIncoming && incomingStableId) {
      // Phase 58 Wave 3.8o: preserve the client's stable id; no revision
      // bump (revision-less id avoids the client revision-drop logic in
      // primeGlobalTriggerRuntimeTimestamps and lets the snapshot merge in
      // place). The `retained` filter below still evicts any stale
      // same-key instance before this one is pushed.
      authoritativeAnimation.id = incomingStableId;
      if (triggerKey) {
        authoritativeAnimation.triggerKey = triggerKey;
      }
    } else if (triggerKey) {
      const currentTriggerRevision = Number(globalTriggerRevisions[triggerKey]) || 0;
      const nextTriggerRevision = currentTriggerRevision + 1;
      globalTriggerRevisions[triggerKey] = nextTriggerRevision;
      authoritativeAnimation.triggerKey = triggerKey;
      authoritativeAnimation.triggerRevision = nextTriggerRevision;
      authoritativeAnimation.id = `global-${triggerKey}-${nextTriggerRevision}`;
    }
    if (!authoritativeAnimation.id) {
      authoritativeAnimation.id = `global-${boardId}-${animationType}-${serverNowEpochMs}`;
    }
    const retained = runningAnimations.filter((entry) => !(
      entry?.scope === "global"
      && normalizeNonEmptyString(entry?.boardId) === boardId
      && normalizeNonEmptyString(entry?.type) === animationType
    ));
    retained.push(authoritativeAnimation);
    nextRuntime.runningAnimations = retained;
    resolveGlobalJumpAbort(nextRuntime, authoritativeAnimation, globalTriggerRevisions, abortJump, serverNowEpochMs);
    if (!authoritativeAnimation.hold && authoritativeAnimation.roomAssetType === "coded") {
      const { id, startedAtEpochMs, durationMs } = authoritativeAnimation;
      const delay = Math.min(2147483647, Math.max(0, startedAtEpochMs + durationMs - Date.now()));
      setTimeout(() => {
        const cue = liveSessionState.snapshot.runtime?.runningAnimations?.find(item => item.id === id);
        if (cue && !isAnimationActiveForSnapshot(cue)) {
          void acceptCommandMutation({ mutationType: "trigger-global", payload: { action: "stop", animationId: id } });
        }
      }, delay).unref();
    }
  } else {
    nextRuntime.runningAnimations = runningAnimations;
  }

  nextRuntime.globalTriggerRevisions = globalTriggerRevisions;
  nextRuntime.globalStopRevisions = globalStopRevisions;

  if (animationType === "outside-space" || payload?.outsideHint === true) {
    const outsideFxByBoard = readOutsideFxByBoard();
    const targetBoardId = boardId ?? normalizeNonEmptyString(liveSessionState.snapshot?.selectedBoard) ?? null;
    if (targetBoardId) {
      const prevProfile = isPlainObject(outsideFxByBoard[targetBoardId]) ? outsideFxByBoard[targetBoardId] : {};
      outsideFxByBoard[targetBoardId] = {
        ...prevProfile,
        enabled: action !== "stop",
        // Phase 20: trigger-global for an outside animation must also point
        // the renderer at that specific definition — otherwise starting
        // "outside-sandstorm" still renders whatever selectedAnimationId
        // previously pointed to (often "outside-space" or nothing).
        ...(action !== "stop" && animationType
          ? { selectedAnimationId: animationType }
          : {}),
      };
      nextRuntime.outsideFxByBoard = outsideFxByBoard;
      return {
        runtime: nextRuntime,
        outsideFxByBoard,
        ...(boardId
          ? {
            selectedBoard: boardId,
            selectedLayout: boardId,
          }
          : {}),
      };
    }
  }

  return {
    runtime: nextRuntime,
    ...(boardId
      ? {
        selectedBoard: boardId,
        selectedLayout: boardId,
      }
      : {}),
  };
}

function applyContextUpdatePatch(payload) {
  const nextRuntime = readRuntimeSnapshot();
  const runtimePatch = isPlainObject(payload?.runtime) ? payload.runtime : {};
  const reason =
    normalizeNonEmptyString(payload?.reason)
    ?? normalizeNonEmptyString(runtimePatch?.reason)
    ?? null;
  const previousSelectedBoard =
    normalizeNonEmptyString(liveSessionState.snapshot?.selectedBoard) ??
    normalizeNonEmptyString(nextRuntime?.selectedBoard) ??
    normalizeNonEmptyString(nextRuntime?.boardId) ??
    null;
  const alignMode =
    typeof payload?.alignMode === "boolean"
      ? payload.alignMode
      : typeof runtimePatch?.alignMode === "boolean"
        ? runtimePatch.alignMode
        : null;
  const requestedSelectedBoard =
    normalizeNonEmptyString(payload?.selectedBoard) ??
    normalizeNonEmptyString(payload?.boardId) ??
    normalizeNonEmptyString(runtimePatch?.selectedBoard) ??
    normalizeNonEmptyString(runtimePatch?.boardId) ??
    normalizeNonEmptyString(liveSessionState.snapshot?.selectedBoard) ??
    normalizeNonEmptyString(nextRuntime?.selectedBoard) ??
    normalizeNonEmptyString(nextRuntime?.boardId) ??
    null;
  const requestedSelectedLayout =
    normalizeNonEmptyString(payload?.selectedLayout) ??
    normalizeNonEmptyString(payload?.layoutId) ??
    normalizeNonEmptyString(runtimePatch?.selectedLayout) ??
    normalizeNonEmptyString(runtimePatch?.layoutId) ??
    requestedSelectedBoard;
  const atomicSwitchTransactionId =
    normalizeNonEmptyString(payload?.contextSwitchTransactionId)
    ?? normalizeNonEmptyString(runtimePatch?.contextSwitchTransactionId)
    ?? null;
  const allowBoardContextMutation = Boolean(atomicSwitchTransactionId) || !isBoardContextSuppressedReason(reason);
  const selectedBoard = allowBoardContextMutation
    ? requestedSelectedBoard
    : previousSelectedBoard;
  const selectedLayout = allowBoardContextMutation
    ? requestedSelectedLayout
    : (
      normalizeNonEmptyString(liveSessionState.snapshot?.selectedLayout)
      ?? normalizeNonEmptyString(nextRuntime?.selectedLayout)
      ?? normalizeNonEmptyString(nextRuntime?.layoutId)
      ?? previousSelectedBoard
      ?? null
    );
  const boardSwitched =
    Boolean(selectedBoard)
    && Boolean(previousSelectedBoard)
    && selectedBoard !== previousSelectedBoard;
  const initialBoardSelection =
    Boolean(selectedBoard)
    && !previousSelectedBoard
    && (!Array.isArray(nextRuntime.runningAnimations) || nextRuntime.runningAnimations.length === 0);
  const alreadyAppliedTransaction =
    Boolean(atomicSwitchTransactionId)
    && normalizeNonEmptyString(nextRuntime?.lastContextSwitchTransactionId) === atomicSwitchTransactionId;
  const shouldAtomicClear = (boardSwitched || initialBoardSelection) && !alreadyAppliedTransaction;

  if (selectedBoard) {
    nextRuntime.boardId = selectedBoard;
    nextRuntime.selectedBoard = selectedBoard;
  }
  if (selectedLayout) {
    nextRuntime.selectedLayout = selectedLayout;
  }
  if (isPlainObject(runtimePatch?.roomDraft)) {
    nextRuntime.roomDraft = {
      ...(isPlainObject(nextRuntime.roomDraft) ? nextRuntime.roomDraft : {}),
      ...cloneJson(runtimePatch.roomDraft),
    };
  }

  if (shouldAtomicClear) {
    nextRuntime.runningAnimations = buildDefaultAnimationsForBoard(selectedBoard);
    cameraEventOccurrences.delete(selectedBoard);
    cameraAutomation.reset();
    syncCameraStreamModeForBoard(selectedBoard);
  }

  if (atomicSwitchTransactionId) {
    nextRuntime.lastContextSwitchTransactionId = atomicSwitchTransactionId;
    nextRuntime.lastContextSwitchBoardId = selectedBoard;
  }

  if (alignMode !== null) {
    nextRuntime.alignMode = alignMode;
  }

  return {
    runtime: nextRuntime,
    selectedBoard,
    selectedLayout,
    ...(alignMode !== null ? { alignMode } : {}),
  };
}

function sanitizeLiveSnapshotForBoardContext(snapshot) {
  const baseSnapshot = isPlainObject(snapshot) ? cloneJson(snapshot) : {};
  const runtime = isPlainObject(baseSnapshot.runtime) ? baseSnapshot.runtime : {};
  const runningAnimations = reconcileSnapshotRunningAnimations(runtime.runningAnimations, Date.now());
  const inferredBoardFromRunning = runningAnimations.reduce((first, entry) => {
    if (first) {
      return first;
    }
    return normalizeNonEmptyString(entry?.boardId) ?? null;
  }, null);
  const selectedBoard =
    normalizeNonEmptyString(baseSnapshot.selectedBoard)
    ?? normalizeNonEmptyString(baseSnapshot.selectedLayout)
    ?? normalizeNonEmptyString(runtime.selectedBoard)
    ?? normalizeNonEmptyString(runtime.boardId)
    ?? inferredBoardFromRunning
    ?? null;
  const sanitizedRunningAnimations =
    selectedBoard
      ? runningAnimations.filter((entry) => normalizeNonEmptyString(entry?.boardId) === selectedBoard)
      : runningAnimations;

  runtime.runningAnimations = sanitizedRunningAnimations;
  if (selectedBoard) {
    runtime.selectedBoard = selectedBoard;
    runtime.boardId = selectedBoard;
    baseSnapshot.selectedBoard = selectedBoard;
    baseSnapshot.selectedLayout =
      normalizeNonEmptyString(baseSnapshot.selectedLayout)
      ?? normalizeNonEmptyString(runtime.selectedLayout)
      ?? selectedBoard;
  }
  baseSnapshot.runtime = runtime;
  return baseSnapshot;
}

function getMutationQueueByPriority(priority) {
  if (priority === "high") {
    return liveMutationQueue.control;
  }
  if (priority === "low") {
    return liveMutationQueue.noisy;
  }
  return liveMutationQueue.state;
}

function getLiveQueueSize() {
  return liveMutationQueue.control.length + liveMutationQueue.state.length + liveMutationQueue.noisy.length;
}

function buildCoalesceKey({ mutationType, payload, clientId }) {
  if (mutationType === "outside-update" && normalizeNonEmptyString(payload?.reason) === "outside-apply-changes") {
    return null;
  }
  if (NON_COALESCING_MUTATIONS.has(mutationType)) {
    return null;
  }
  const boardId = normalizeNonEmptyString(payload?.outsideBoardId) ?? normalizeNonEmptyString(payload?.selectedBoard) ?? "global";
  return `${clientId}:${mutationType}:${boardId}`;
}

function maybeCoalesceQueuedMutation(nextEntry, queue) {
  if (!nextEntry?.coalesceKey) {
    return false;
  }
  let found = false;
  let classCount = 0;
  for (let index = queue.length - 1; index >= 0; index -= 1) {
    const current = queue[index];
    if (current?.mutationClass === nextEntry.mutationClass) {
      classCount += 1;
    }
    if (current?.coalesceKey === nextEntry.coalesceKey) {
      queue[index] = {
        ...nextEntry,
        enqueuedAt: current.enqueuedAt,
      };
      found = true;
      break;
    }
  }
  if (!found && classCount >= LIVE_COALESCE_CLASS_MAX_SIZE) {
    const dropIndex = queue.findIndex((item) => item?.mutationClass === nextEntry.mutationClass);
    if (dropIndex >= 0) {
      queue.splice(dropIndex, 1);
      liveMutationQueue.droppedOverflow += 1;
      if (nextEntry.mutationClass && Object.hasOwn(liveMutationQueue.droppedByClass, nextEntry.mutationClass)) {
        liveMutationQueue.droppedByClass[nextEntry.mutationClass] += 1;
      }
    }
  }
  if (found) {
    liveMutationQueue.coalesced += 1;
  }
  return found;
}

function dequeueNextLiveMutation() {
  return dequeueFairMutation(liveFairQueueState, {
    control: liveMutationQueue.control,
    state: liveMutationQueue.state,
    noisy: liveMutationQueue.noisy,
  });
}

function applyLiveMutation({
  clientId,
  role,
  mutationType,
  payload,
  mutationId,
  clientSequence,
  ingestAt,
  clientSentAt,
  mutationClass,
  priority,
}) {
  if (!acceptLiveMutationType(mutationType)) {
    logErrorEvent("invalid-mutation-type", String(mutationType ?? "unknown"), {
      clientId,
      role,
    });
    return null;
  }

  const normalizedMutationId = typeof mutationId === "string" && mutationId.trim() ? mutationId.trim() : null;
  const dedupKey = normalizedMutationId ? normalizedMutationId : null;
  if (dedupKey && processedMutations.has(dedupKey)) {
    const previous = processedMutations.get(dedupKey);
    return {
      applied: false,
      duplicate: true,
      stale: false,
      mutationClass: mutationClass ?? classifyLiveMutationType(mutationType, payload),
      priority: priority ?? resolveMutationPriority(mutationType, payload),
      serverTimestamp: previous?.serverTimestamp ?? new Date().toISOString(),
      serverIngestTimestamp: previous?.serverIngestTimestamp ?? ingestAt ?? new Date().toISOString(),
      version: previous?.version ?? liveSessionState.version,
    };
  }

  const normalizedSequence = Number.isFinite(Number(clientSequence)) ? Math.trunc(Number(clientSequence)) : null;
  if (Number.isInteger(normalizedSequence) && normalizedSequence > 0) {
    const lastSequence = lastClientSequenceById.get(clientId) ?? 0;
    // Phase 58 Wave 3.9d: control-critical mutations (stop-animation,
    // clear-all) must NEVER be dropped by the per-client sequence-stale gate.
    // The fair scheduler (FAIR_SEQUENCE rotating cursor) can dequeue+apply a
    // higher-sequence STATE mutation (a rapid toggle-on trigger-room /
    // edit-room) BEFORE an already-queued lower-sequence high-priority STOP;
    // the stop then tripped `seq <= last` and was silently dropped, leaving
    // the animation in runningAnimations forever and the client wedged on
    // "Stopping" until a server restart reset this map. A stop is idempotent
    // and already deduped by mutationId, so honoring an out-of-order one is
    // safe. The sequence watermark still advances (max) so later state
    // mutations behave normally.
    const isControlCritical = CONTROL_CRITICAL_MUTATIONS.has(mutationType);
    if (!isControlCritical && normalizedSequence <= lastSequence) {
      return {
        applied: false,
        duplicate: false,
        stale: true,
        mutationClass: mutationClass ?? classifyLiveMutationType(mutationType, payload),
        priority: priority ?? resolveMutationPriority(mutationType, payload),
        serverTimestamp: new Date().toISOString(),
        serverIngestTimestamp: ingestAt ?? new Date().toISOString(),
        version: liveSessionState.version,
      };
    }
    lastClientSequenceById.set(clientId, Math.max(lastSequence, normalizedSequence));
  }

  // Phase 31 Plan 04 (D-D1): V5 ASVS validation for align-corner-drag.
  // STRIDE T-31-04-01 mitigation. Reject malformed payloads BEFORE apply.
  if (mutationType === "align-corner-drag") {
    if (!validateAlignCornerDragPayload(payload)) {
      logErrorEvent("align-corner-drag-rejected", "invalid-payload-shape", {
        clientId,
        role,
        mutationId: normalizedMutationId,
      });
      return {
        applied: false,
        duplicate: false,
        stale: false,
        rejected: true,
        rejectReason: "align-corner-drag-invalid-payload",
        mutationClass: mutationClass ?? classifyLiveMutationType(mutationType, payload),
        priority: priority ?? resolveMutationPriority(mutationType, payload),
        serverTimestamp: new Date().toISOString(),
        serverIngestTimestamp: ingestAt ?? new Date().toISOString(),
        version: liveSessionState.version,
      };
    }
  }

  // Phase 31 h30: full-grid sync validation. Reject malformed payloads
  // BEFORE apply. STRIDE T-31-30-01 mitigation.
  if (mutationType === "align-grid-snapshot") {
    const expected = payload?.calibrationAgainst;
    const staleCalibration = expected && (expected.boardId !== liveSessionState.snapshot.selectedBoard ||
      expected.gridAt !== (liveSessionState.snapshot.runtime?.lastAlignGridSnapshot?.at ?? null));
    if (staleCalibration || !validateAlignGridSnapshotPayload(payload)) {
      logErrorEvent("align-grid-snapshot-rejected", "invalid-payload-shape", {
        clientId,
        role,
        mutationId: normalizedMutationId,
      });
      return {
        applied: false,
        duplicate: false,
        stale: false,
        rejected: true,
        rejectReason: "align-grid-snapshot-invalid-payload",
        mutationClass: mutationClass ?? classifyLiveMutationType(mutationType, payload),
        priority: priority ?? resolveMutationPriority(mutationType, payload),
        serverTimestamp: new Date().toISOString(),
        serverIngestTimestamp: ingestAt ?? new Date().toISOString(),
        version: liveSessionState.version,
      };
    }
  }

  // Phase 31 Plan 04 (publishability): validate serverRendering-update before apply.
  if (mutationType === "serverRendering-update") {
    const validation = validateServerRenderingPatch(payload);
    if (!validation.valid) {
      logErrorEvent("serverRendering-update-rejected", validation.reason, {
        clientId,
        role,
        mutationId: normalizedMutationId,
      });
      return {
        applied: false,
        duplicate: false,
        stale: false,
        rejected: true,
        rejectReason: validation.reason,
        mutationClass: mutationClass ?? classifyLiveMutationType(mutationType, payload),
        priority: priority ?? resolveMutationPriority(mutationType, payload),
        serverTimestamp: new Date().toISOString(),
        serverIngestTimestamp: ingestAt ?? new Date().toISOString(),
        version: liveSessionState.version,
      };
    }
  }

  let nextSnapshotPatch = null;
  if (mutationType === "outside-update") {
    nextSnapshotPatch = applyOutsideUpdatePatch(payload);
  } else if (mutationType === "ship-ambience") {
    const boardId = liveSessionState.snapshot.selectedBoard;
    if (role !== "control" || payload.boardId !== boardId || !liveSessionState.snapshot.shipAmbienceConfig ||
        typeof payload.enabled !== "boolean") {
      return { applied: false, version: liveSessionState.version };
    }
    nextSnapshotPatch = { shipAmbienceEnabled: payload.enabled };
  } else if (mutationType === "trigger-global") {
    nextSnapshotPatch = applyGlobalMutationPatch(payload);
  } else if (mutationType === "camera-animation") {
    nextSnapshotPatch = cameraAnimationCommands.has(payload) ? applyCameraAnimationPatch(payload) : null;
    if (!nextSnapshotPatch) return { applied: false, version: liveSessionState.version };
  } else if (mutationType === "camera-automation") {
    if (!cameraAnimationCommands.has(payload) || !cameraAutomation.setEnabled(payload.enabled)) {
      return { applied: false, version: liveSessionState.version };
    }
    managedVision.refresh();
    cameraAnimationReadings.clear();
    const runtime = readRuntimeSnapshot();
    if (payload.enabled) {
      projectionObjects.cancelPlacement();
      projectionObjects.syncCamera(liveSessionState.snapshot.selectedBoard);
      nextSnapshotPatch = { runtime };
    } else {
      projectionObjects.disableCamera();
      const fading = new Set();
      for (const animation of runtime.runningAnimations ?? []) {
        const shouldFade = animation.fadeEnabled === true ||
          (animation.scope === "cluster" && Number(animation.clusterShutdownWindowMs) > 0);
        if (!shouldFade || !animation.cameraTriggerOwner || animation.cameraEventLatched) continue;
        const scope = animation.scope === "room" || animation.scope === "cluster" ? "room"
          : animation.cameraTriggerOwner.startsWith('["outside",') ? "outside" : "inside";
        beginCameraFadeOut(animation.boardId, scope, animation, runtime, { playShutdownSound: false });
        fading.add(animation.id);
        if (animation.scope === "cluster") {
          for (const memberId of animation.memberAnimationIds ?? []) fading.add(memberId);
        }
      }
      nextSnapshotPatch = removeCameraAnimations(runtime, readOutsideFxByBoard(), fading);
    }
  } else if (mutationType === "context-update") {
    const prevBoardForCodec = liveSessionState.snapshot?.selectedBoard ?? null;
    nextSnapshotPatch = applyContextUpdatePatch(payload);
    const nextBoardForCodec = nextSnapshotPatch?.selectedBoard ?? null;
    // Phase 58 hotfix: on a real board switch, persist the active board
    // (also makes selection survive a restart) THEN re-evaluate the codec
    // so resolveEffectiveCodec reads the new board; restart SSR only if the
    // effective codec actually changed.
    if (nextBoardForCodec && nextBoardForCodec !== prevBoardForCodec) {
      _setAlignModeDirty(false, "board-switch");
      projectionObjects.changeBoard();
      const boardDef = readConfiguredBoard(nextBoardForCodec);
      let pickName = sanitizeProfileName(boardDef?.lastUsedProfileName) ?? null;
      let stored = pickName ? readNamedProjectionProfile(nextBoardForCodec, pickName) : null;
      if (!stored) {
        const allProfs = readProjectionProfilesSync();
        const forBoard = allProfs?.[nextBoardForCodec];
        if (forBoard && typeof forBoard === "object") {
          const first = Object.keys(forBoard).sort()[0] ?? null;
          if (first) {
            pickName = first;
            stored = forBoard[first];
          }
        }
      }
      useProjectionObjectProfile(nextBoardForCodec, { ...stored, profileId: pickName }, true, stored);
      const curGrid = readRuntimeSnapshot().lastAlignGridSnapshot;
      if (
        stored && Array.isArray(stored.srcXs) && Array.isArray(stored.srcYs) && Array.isArray(stored.points) && stored.points.length > 0 &&
        (!curGrid || curGrid.boardId !== nextBoardForCodec)
      ) {
        const syncedGrid = {
          boardId: nextBoardForCodec,
          srcXs: stored.srcXs.slice(),
          srcYs: stored.srcYs.slice(),
          points: stored.points.map((pt) => ({ row: Number(pt.row), col: Number(pt.col), x: Number(pt.x), y: Number(pt.y) })),
          profileId: pickName,
          originatorClientId: "server-board-switch",
          at: new Date().toISOString(),
          isBaseline: true,
        };
        nextSnapshotPatch = {
          ...nextSnapshotPatch,
          runtime: {
            ...readRuntimeSnapshot(),
            ...(nextSnapshotPatch?.runtime ?? {}),
            lastAlignGridSnapshot: syncedGrid,
          },
        };
        persistActiveGrid({
          rootDir: ROOT_DIR,
          boardId: nextBoardForCodec,
          srcXs: syncedGrid.srcXs,
          srcYs: syncedGrid.srcYs,
          points: syncedGrid.points,
          profileId: pickName,
        }).catch(() => {});
      }
      void persistActiveBoardId(nextBoardForCodec)
        .then(() => maybeRestartSsrForCodec("board-switch"))
        .catch(() => {});
    }
  } else if (
    mutationType === "trigger-room" ||
    mutationType === "edit-room" ||
    mutationType === "stop-animation" ||
    mutationType === "clear-all"
  ) {
    nextSnapshotPatch = applyRoomMutationPatch(mutationType, payload);
  } else if (mutationType === "align-corner-drag") {
    if (process.env.SSR_ALIGN_DEBUG === "1"
      && (payload.phase === "start" || payload.phase === "end")) {
      console.log(
        `[align-drag] received phase=${payload.phase} v=${payload.vertexId}`,
        `xy=(${Number(payload.normalizedX).toFixed(3)},${Number(payload.normalizedY).toFixed(3)})`,
        `from=${role}/${clientId}`,
      );
    }
    // The SSR Chromium tab is a live-sync client and applies the mesh-warp
    // update via existing client-side align-mode handlers. Server's role
    // here is validation + fanout — runtime patch carries the drag event
    // through unchanged so the SSR tab and dashboard preview both see it.
    nextSnapshotPatch = {
      runtime: {
        ...readRuntimeSnapshot(),
        lastAlignCornerDrag: {
          phase: payload.phase,
          vertexId: payload.vertexId,
          normalizedX: payload.normalizedX,
          normalizedY: payload.normalizedY,
          profileId: payload.profileId,
          at: new Date().toISOString(),
        },
      },
    };
  } else if (mutationType === "align-grid-snapshot") {
    // Write the full grid snapshot to runtime so the broadcast carries
    // it to all clients. The SSR Chromium tab applies it via
    // gridState.restoreGridSnapshot. The originating client ignores it
    // via the originatorClientId check in the live-sync apply path.
    //
    // Diagnostic log fires per snapshot (one line per drag tick) — it's
    // the proof-of-decode signal for phase-38-w10 WS reassembly tests.
    // Only emits during active align-mode drag, so it's bounded by
    // operator interaction; no steady-state spam.
    {
      const cornerTL = payload.points?.find?.((p) => p.row === 0 && p.col === 0);
      const lastRow = (payload.srcYs?.length ?? 1) - 1;
      const lastCol = (payload.srcXs?.length ?? 1) - 1;
      const cornerBR = payload.points?.find?.((p) => p.row === lastRow && p.col === lastCol);
      const dims = `${payload.srcYs?.length ?? 0}×${payload.srcXs?.length ?? 0}`;
      console.log(
        `[align-grid-snapshot] server-recv from=${role}/${clientId} `
        + `dims=${dims} `
        + `corners=TL(${cornerTL?.x?.toFixed(2)},${cornerTL?.y?.toFixed(2)})..`
        + `BR(${cornerBR?.x?.toFixed(2)},${cornerBR?.y?.toFixed(2)}) `
        + `profile=${payload.profileId}`,
      );
    }
    const gridBoardId = normalizeNonEmptyString(payload.boardId) || liveSessionState.snapshot.selectedBoard || null;
    nextSnapshotPatch = {
      runtime: {
        ...readRuntimeSnapshot(),
        lastAlignGridSnapshot: {
          boardId: gridBoardId,
          srcXs: payload.srcXs.slice(),
          srcYs: payload.srcYs.slice(),
          points: payload.points.map((pt) => ({
            row: pt.row, col: pt.col, x: pt.x, y: pt.y,
          })),
          profileId: payload.profileId,
          originatorClientId: clientId,
          at: new Date().toISOString(),
          // 2026-05-15 fix: propagate isBaseline so /output/'s WS-receive
          // can distinguish a profile-load reset from a drag-mutation and
          // POST dirty=false (instead of the relay POST(true)) — fixes
          // operator's "Unsaved on /output/" sticking after a clean load.
          isBaseline: Boolean(payload.isBaseline),
        },
      },
    };
    // Server-side mirror: a baseline mutation also clears the dirty flag
    // immediately, so the broadcast that lands on clients carries
    // alignModeDirtyOnOutput=false in the same envelope (no race with the
    // separate /api/align-mode-dirty POST).
    if (payload.isBaseline) {
      _setAlignModeDirty(false, "align-grid-snapshot-baseline");
    }
    useProjectionObjectProfile(gridBoardId || liveSessionState.snapshot.selectedBoard, payload, Boolean(payload.isBaseline));
    // Phase-31 h41: persist the active grid to disk so the SSR Chromium
    // tab's next boot and any newly-connecting client picks it up via
    // live-hello + the h40 apply path. Debounced 200 ms inside
    // persistActiveGrid; fire-and-forget here.
    persistActiveGrid({
      rootDir: ROOT_DIR,
      boardId: gridBoardId,
      srcXs: payload.srcXs,
      srcYs: payload.srcYs,
      points: payload.points,
      profileId: payload.profileId,
    }).catch((err) => {
      console.error("[active-grid] persist failed:", err?.message || err);
    });
  } else if (mutationType === "serverRendering-update") {
    // Persist the patched 5-key serverRendering block to global-defaults.json
    // via the Phase-13-style debounced writer. Snapshot patch is a no-op
    // wrt runtime state — the broadcast itself is the live-sync signal so
    // Plan-05's UI re-fetches /api/global-defaults.
    //
    // When the patched key includes `encoder`/`qualityPreset`/
    // `fpsTarget`/`resolutionPreference`, restart the SSR Chromium tab so
    // the new value takes effect on the next launch. /output/ reconnect
    // banner fires automatically.
    (async () => {
      try {
        const current = await readServerRenderingFullConfig({ rootDir: ROOT_DIR });
        const next = applyServerRenderingPatch(current, payload);
        await scheduleServerRenderingWrite({ rootDir: ROOT_DIR, fullConfig: next });
        // h18 (2026-05-06): restart the SSR host on ANY quality-relevant
        // key change (not just `encoder`). resolveEncoderConfig reads
        // qualityPreset, fpsTarget, resolutionPreference too — so user
        // changing preset in the dashboard MUST restart for the change
        // to be reflected in the encoder, the diagnostic overlay's
        // serverInfo, AND the streamed output. Without this, the user
        // sees "balanced" forever in the chip (h17 reported issue).
        // Phase 50 (2026-05-24): `qualityPreset` replaced with
        // `streamBitrateMbps` (numeric slider). resolveEncoderConfig reads
        // the new key at SSR launch; without it in restartKeys, slider
        // changes persisted to global-defaults.json but the running SSR
        // tab kept the old bitrate.
        const restartKeys = ["encoder", "streamBitrateMbps", "vp9MaxBitrateMbps", "fpsTarget", "resolutionPreference", "streamFpsCap", "codecPreference", "codecMode", "contentHint"];
        const needsRestart =
          payload && typeof payload === "object"
          && restartKeys.some((k) => Object.prototype.hasOwnProperty.call(payload, k));
        if (!needsRestart && payload && typeof payload === "object" && Object.prototype.hasOwnProperty.call(payload, "receiverJitterBufferMs")) {
          // Receiver smoothing buffer applies live on /output/ via heartbeat
          // serverInfo — no SSR Chromium restart needed.
          const jbMs = Number(next?.serverRendering?.receiverJitterBufferMs);
          if (Number.isFinite(jbMs) && signalingState?.setServerInfo) {
            const currentInfo = (signalingState.serverInfo && typeof signalingState.serverInfo === "object")
              ? signalingState.serverInfo
              : {};
            signalingState.setServerInfo({
              ...currentInfo,
              receiverJitterBufferMs: jbMs,
            });
            const activeStatus = getActiveSsrRenderHost()?.getStatus?.();
            if (activeStatus?.encoderConfig) {
              activeStatus.encoderConfig.receiverJitterBufferMs = jbMs;
            }
          }
        }
        if (needsRestart) {
          const changedKeys = restartKeys.filter((k) =>
            Object.prototype.hasOwnProperty.call(payload, k),
          );
          console.log(
            `[serverRendering-update] keys=${changedKeys.join(",")} → restarting SSR render host…`,
          );
          try { await shutdownSsrRenderHost(); } catch (err) {
            console.warn("[serverRendering-update] shutdown error:", err?.message || err);
          }
          try {
            // Phase 33 Plan 01-T3 + 02-T2: same onHostDown + watchdog wiring.
            const ssrHost = bootSsrRenderHost({
              port: PORT,
              autoStart: true,
              onHostDown: () => {
                try { signalingState?.broadcastRenderHostDown?.(); } catch (err) {
                  console.warn(`[server] broadcastRenderHostDown failed: ${err?.message ?? err}`);
                }
              },
              // Phase 33 Plan 02-T2 (h2): default to -1 (the cold-boot
              // sentinel) when signaling isn't attached or accessor is
              // missing — Infinity would falsely trip the watchdog before
              // the publisher has had a chance to connect.
              getPublisherWsAgeMs: () => {
                try { return signalingState?.getPublisherWsAgeMs?.() ?? -1; }
                catch { return -1; }
              },
            });
            setActiveSsrRenderHost(ssrHost);
            // h18: re-publish serverInfo from the new host so the
            // diagnostic overlay reflects the new preset/encoder/bitrate
            // within ~250ms of the restart completing.
            try {
              await globalThis.__ttbRefreshServerInfo?.(ssrHost);
            } catch (err) {
              console.warn(
                "[serverRendering-update] serverInfo refresh failed:",
                err?.message || err,
              );
            }
          } catch (err) {
            console.warn("[serverRendering-update] reboot error:", err?.message || err);
          }
        }
      } catch (err) {
        console.warn("[serverRendering-update] persist failed:", err?.message || err);
      }
    })();
    nextSnapshotPatch = {
      runtime: readRuntimeSnapshot(),
    };
  } else {
    nextSnapshotPatch = {
      runtime: payload?.runtime ?? liveSessionState.snapshot.runtime,
      selectedBoard:
        normalizeNonEmptyString(payload?.selectedBoard) ??
        normalizeNonEmptyString(payload?.runtime?.selectedBoard) ??
        normalizeNonEmptyString(payload?.runtime?.boardId) ??
        normalizeNonEmptyString(liveSessionState.snapshot.selectedBoard),
      selectedLayout:
        normalizeNonEmptyString(payload?.selectedLayout) ??
        normalizeNonEmptyString(payload?.runtime?.selectedLayout) ??
        normalizeNonEmptyString(payload?.runtime?.layoutId) ??
        normalizeNonEmptyString(payload?.runtime?.boardId) ??
        normalizeNonEmptyString(liveSessionState.snapshot.selectedLayout),
      outsideFxByBoard:
        payload?.outsideFxByBoard ??
        payload?.runtime?.outsideFxByBoard ??
        liveSessionState.snapshot.outsideFxByBoard ?? {},
    };
  }

  if (typeof payload?.alignMode === "boolean") {
    if (payload.alignMode !== Boolean(liveSessionState.snapshot.alignMode)) cameraAutomation.reset();
    if (!payload.alignMode && liveSessionState.snapshot.alignMode) {
      projectionObjects.discardAlignment(liveSessionState.snapshot.selectedBoard);
    }
    nextSnapshotPatch.alignMode = payload.alignMode;
    if (isPlainObject(nextSnapshotPatch.runtime)) {
      nextSnapshotPatch.runtime.alignMode = payload.alignMode;
    }
  }
  if (mutationType === "stop-animation") {
    const stopTargetType = normalizeNonEmptyString(payload?.targetType);
    const isGlobalOutsideStop = stopTargetType === "outside-space" || payload?.outsideHint === true;
    if (isGlobalOutsideStop) {
      const targetBoardId =
        normalizeNonEmptyString(payload?.boardId)
        ?? normalizeNonEmptyString(nextSnapshotPatch?.selectedBoard)
        ?? normalizeNonEmptyString(nextSnapshotPatch?.runtime?.selectedBoard)
        ?? normalizeNonEmptyString(nextSnapshotPatch?.runtime?.boardId)
        ?? normalizeNonEmptyString(liveSessionState.snapshot?.selectedBoard)
        ?? null;
      if (targetBoardId) {
        const outsideFxByBoard = isPlainObject(nextSnapshotPatch?.outsideFxByBoard)
          ? cloneJson(nextSnapshotPatch.outsideFxByBoard)
          : readOutsideFxByBoard();
        outsideFxByBoard[targetBoardId] = {
          ...(isPlainObject(outsideFxByBoard[targetBoardId]) ? outsideFxByBoard[targetBoardId] : {}),
          enabled: false,
        };
        nextSnapshotPatch.outsideFxByBoard = outsideFxByBoard;
        if (!isPlainObject(nextSnapshotPatch.runtime)) {
          nextSnapshotPatch.runtime = readRuntimeSnapshot();
        }
        nextSnapshotPatch.runtime.outsideFxByBoard = outsideFxByBoard;
      }
    }
  }
  const serverTimestamp = new Date().toISOString();
  const session = mutateLiveSession({
    mutation: {
      type: mutationType,
      mutationId: normalizedMutationId,
      byClientId: clientId,
      byRole: role,
      mutationClass: mutationClass ?? classifyLiveMutationType(mutationType, payload),
      priority: priority ?? resolveMutationPriority(mutationType, payload),
      clientSentAt: clientSentAt ?? null,
      ingestAt: ingestAt ?? null,
      at: serverTimestamp,
    },
    nextSnapshotPatch,
  });

  const commitLatencyMs = Math.max(0, Date.now() - Date.parse(ingestAt ?? serverTimestamp));
  recordLiveHopSample(liveTelemetry.hops.ingestToCommit, commitLatencyMs);

  if (dedupKey) {
    rememberProcessedMutation(dedupKey, {
      version: session.version,
      serverTimestamp,
      serverIngestTimestamp: ingestAt ?? serverTimestamp,
    });
  }

  const envelope = {
    mutationId: normalizedMutationId,
    mutationType,
    mutationClass: mutationClass ?? classifyLiveMutationType(mutationType, payload),
    priority: priority ?? resolveMutationPriority(mutationType, payload),
    clientId,
    role,
    serverVersion: session.version,
    serverTimestamp,
    serverIngestTimestamp: ingestAt ?? serverTimestamp,
    clientSentTimestamp: clientSentAt ?? null,
  };

  return {
    applied: true,
    duplicate: false,
    stale: false,
    mutationClass: envelope.mutationClass,
    priority: envelope.priority,
    serverTimestamp: envelope.serverTimestamp,
    serverIngestTimestamp: envelope.serverIngestTimestamp,
    envelope,
    version: session.version,
  };
}

function encodeWebSocketTextFrame(message) {
  const payload = Buffer.from(message, "utf8");
  const payloadLength = payload.length;
  if (payloadLength < 126) {
    return Buffer.concat([Buffer.from([0x81, payloadLength]), payload]);
  }
  if (payloadLength < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payloadLength, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(payloadLength), 2);
  return Buffer.concat([header, payload]);
}

// Phase 38 W10 (2026-05-11) — streaming-capable WebSocket frame decoder.
//
// Sentinel return shapes:
//   { kind: "need-more", consumed: 0 }                 // not enough bytes yet
//   { kind: "frame", frame: {close, text}, consumed }  // one complete frame consumed
//   { kind: "protocol-error", consumed }               // malformed / non-text / unmasked
//
// Callers maintain a per-socket Buffer and drain it in a loop. This replaces
// the pre-W10 single-shot decoder (which assumed each socket.on("data", chunk)
// event delivered a complete frame). That assumption held on localhost (MTU
// 65536) but broke on real Ethernet (MTU 1500) the moment a single frame
// exceeded ~1380 bytes — e.g. the operator's 9×9 xrandrv2 align-grid-snapshot
// (~3-5 KB) which fragmented across multiple TCP segments and was silently
// dropped. See test/phase-38-w10-ws-frame-fragmentation.test.mjs for the
// reproducer that proved this.
function tryDecodeWebSocketFrame(buf) {
  if (!buf || buf.length < 2) {
    return { kind: "need-more", consumed: 0 };
  }
  const firstByte = buf[0];
  const secondByte = buf[1];
  const opcode = firstByte & 0x0f;
  // Opcodes we accept: 0x1 (text), 0x8 (close), 0x9 (ping), 0xA (pong).
  // Anything else is a protocol error — consume the header byte to make forward progress.
  if (opcode === 0x8) {
    // Close frames: we don't care about the body, just signal close. Still
    // need enough bytes for the 2-byte header + optional mask+payload.
    if (buf.length < 2) return { kind: "need-more", consumed: 0 };
    // Don't bother parsing close payload; the caller will close the socket.
    return { kind: "frame", frame: { close: true, text: null }, consumed: 2 };
  }
  if (opcode !== 0x1 && opcode !== 0x9 && opcode !== 0xa) {
    return { kind: "protocol-error", consumed: 1 };
  }
  const masked = (secondByte & 0x80) === 0x80;
  const initialPayloadLength = secondByte & 0x7f;
  // Client→server frames MUST be masked per RFC 6455 §5.1. If a client
  // sends an unmasked frame, the connection is malformed.
  if (!masked) {
    return { kind: "protocol-error", consumed: 0 };
  }
  let cursor = 2;
  let payloadLength = initialPayloadLength;
  if (initialPayloadLength === 126) {
    if (buf.length < cursor + 2) return { kind: "need-more", consumed: 0 };
    payloadLength = buf.readUInt16BE(cursor);
    cursor += 2;
  } else if (initialPayloadLength === 127) {
    if (buf.length < cursor + 8) return { kind: "need-more", consumed: 0 };
    const value = Number(buf.readBigUInt64BE(cursor));
    if (!Number.isFinite(value) || value > 8 * 1024 * 1024) {
      // 8 MB hard cap (T-31-30-01 sized for grid-snapshot 16×16 worst case
      // with headroom). Frames larger than this are rejected to bound
      // memory; consume the whole frame's header so the buffer can move on.
      return { kind: "protocol-error", consumed: cursor + 8 };
    }
    payloadLength = value;
    cursor += 8;
  }
  // 4-byte mask + payload bytes must all be present before we can decode.
  const need = cursor + 4 + payloadLength;
  if (buf.length < need) {
    return { kind: "need-more", consumed: 0 };
  }
  const maskOffset = cursor;
  const payloadOffset = maskOffset + 4;
  const mask = buf.subarray(maskOffset, maskOffset + 4);
  const payload = buf.subarray(payloadOffset, payloadOffset + payloadLength);
  const unmasked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i += 1) {
    unmasked[i] = payload[i] ^ mask[i % 4];
  }
  if (opcode === 0x9) {
    return { kind: "frame", frame: { close: false, ping: true, payload: unmasked }, consumed: need };
  }
  if (opcode === 0xa) {
    return { kind: "frame", frame: { close: false, pong: true }, consumed: need };
  }
  return {
    kind: "frame",
    frame: { close: false, text: unmasked.toString("utf8") },
    consumed: need,
  };
}

function encodeWebSocketControlFrame(opcode, payload = Buffer.alloc(0)) {
  const body = Buffer.isBuffer(payload) ? payload.subarray(0, 125) : Buffer.alloc(0);
  return Buffer.concat([Buffer.from([0x80 | (opcode & 0x0f), body.length]), body]);
}

function sendLiveSocketMessage(socket, payload) {
  if (!socket || socket.destroyed || socket.writable === false) {
    return;
  }
  try {
    const encoded = encodeWebSocketTextFrame(JSON.stringify(payload));
    socket.write(encoded);
  } catch {
    try { socket.destroy(); } catch {}
  }
}

function publishCalibrationPreview(preview) {
  for (const { socket, projectionRenderer } of liveClients.values()) {
    if (projectionRenderer) sendLiveSocketMessage(socket, { type: "calibration-preview", preview });
  }
}

function endCalibration(id) {
  const output = calibration.stop(id);
  syncCameraStreamModeForBoard(liveSessionState.snapshot.selectedBoard);
  if (!output) return;
  cameraAutomation.reset();
  publishCalibrationPreview(null);
  sendLiveSocketMessage(output.socket, { type: "calibration-pattern", pattern: null });
}

function buildLiveSessionEnvelope(type, extra = {}) {
  const session = {
    version: liveSessionState.version,
    updatedAt: liveSessionState.updatedAt,
    lastMutation: liveSessionState.lastMutation,
    ...(type !== "state-dirty" ? { snapshot: liveSessionState.snapshot } : {}),
  };
  return {
    type,
    speechLanguage,
    session,
    ...extra,
  };
}

function buildLiveTelemetrySnapshot() {
  const perClient = {};
  for (const [clientId, stats] of liveTelemetry.perClient.entries()) {
    perClient[clientId] = {
      role: stats.role,
      commitToAckMs: stats.commitToAck,
      commitToApplyAckMs: stats.commitToApplyAck,
      lastAckAt: stats.lastAckAt,
      lastApplyAckAt: stats.lastApplyAckAt,
    };
  }
  return {
    queue: {
      depth: getLiveQueueSize(),
      maxDepthObserved: liveMutationQueue.maxDepthObserved,
      droppedOverflow: liveMutationQueue.droppedOverflow,
      droppedByClass: liveMutationQueue.droppedByClass,
      coalesced: liveMutationQueue.coalesced,
    },
    hopsMs: {
      ingestToCommit: liveTelemetry.hops.ingestToCommit,
      commitToClientAck: liveTelemetry.hops.commitToClientAck,
      commitToApplyAck: liveTelemetry.hops.commitToApplyAck,
    },
    gates: {
      ...liveTelemetry.gates,
    },
    perClient,
  };
}

function broadcastLiveSession(type, extra = {}, { finalFirst = false } = {}) {
  if (type === "global-config-update") {
    liveConfigRevision += 1;
    liveSessionState.snapshot.configRevision = liveConfigRevision;
  }
  const payload = buildLiveSessionEnvelope(type, extra);
  const clients = [...liveClients.entries()];
  const orderedClients = finalFirst
    ? clients.sort(([, left], [, right]) => {
      const leftFinal = left?.role === "final-output" ? 0 : 1;
      const rightFinal = right?.role === "final-output" ? 0 : 1;
      return leftFinal - rightFinal;
    })
    : clients;
  let encoded = null;
  for (const [clientId, client] of orderedClients) {
    if (!client?.socket || client.socket.destroyed) {
      liveClients.delete(clientId);
      continue;
    }
    if (type === "live-session-update") {
      const lastVersion = Number(lastBroadcastVersionByClient.get(clientId) ?? 0);
      const nextVersion = Number(payload?.session?.version ?? 0);
      if (Number.isFinite(nextVersion) && nextVersion <= lastVersion) {
        continue;
      }
      if (Number.isFinite(nextVersion)) {
        lastBroadcastVersionByClient.set(clientId, nextVersion);
      }
    }
    if (!encoded) {
      encoded = encodeWebSocketTextFrame(JSON.stringify(payload));
    }
    try {
      client.socket.write(encoded);
    } catch {
      try { client.socket.destroy(); } catch {}
      liveClients.delete(clientId);
      lastBroadcastVersionByClient.delete(clientId);
    }
  }
}

function processLiveMutationQueue() {
  if (liveMutationQueue.processing) {
    return;
  }
  liveMutationQueue.processing = true;

  const step = () => {
    const sliceStartedAt = Date.now();
    while (liveApplySliceController.shouldContinue(sliceStartedAt)) {
      const next = dequeueNextLiveMutation();
      if (!next) {
        liveMutationQueue.processing = false;
        return;
      }
      liveMutationQueue.queued = Math.max(0, liveMutationQueue.queued - 1);
      const mutationResult = applyLiveMutation(next);
      if (!mutationResult) {
        continue;
      }
      liveTelemetry.gates.commandAccepted += 1;
      if (mutationResult.duplicate) {
        liveTelemetry.gates.duplicateCommands += 1;
      }
      if (mutationResult.stale) {
        liveTelemetry.gates.staleCommands += 1;
      }
      const nowIso = new Date().toISOString();
      const ackPayload = buildLiveSessionEnvelope("live-ack", {
        mutationType: next.mutationType,
        mutationId: next.mutationId,
        version: mutationResult.version,
        applied: mutationResult.applied,
        duplicate: mutationResult.duplicate,
        stale: mutationResult.stale,
        mutationClass: mutationResult.mutationClass,
        priority: mutationResult.priority,
        serverTimestamp: mutationResult.serverTimestamp,
        serverIngestTimestamp: mutationResult.serverIngestTimestamp,
        queueDepth: getLiveQueueSize(),
        queueWaitMs: Math.max(0, Date.now() - Number(next.enqueuedAt || Date.now())),
        ackTimestamp: nowIso,
      });
      if (next.socket) {
        sendLiveSocketMessage(next.socket, ackPayload);
      }
      if (typeof next.resolveAck === "function") {
        next.resolveAck(ackPayload);
      }
      if (mutationResult.applied) {
        liveTelemetry.gates.snapshotVersionVisible += 1;
        broadcastLiveSession("live-session-update", {
          mutationType: next.mutationType,
          mutationId: next.mutationId,
          version: mutationResult.version,
          mutationEnvelope: mutationResult.envelope,
        }, {
          finalFirst: true,
        });
        broadcastLiveSession("state-dirty", {
          mutationType: next.mutationType,
          mutationId: next.mutationId,
          version: mutationResult.version,
          wake: true,
        }, {
          finalFirst: true,
        });
      }
    }
    setImmediate(step);
  };

  setImmediate(step);
}

function enqueueLiveMutation({ socket = null, clientId, role, mutationType, payload, mutationId, clientSequence, clientSentAt, resolveAck = null }) {
  const mutationClass = classifyLiveMutationType(mutationType, payload);
  const priority = resolveMutationPriority(mutationType, payload);
  const ingestAt = new Date().toISOString();
  const queue = getMutationQueueByPriority(priority);
  const queueSize = getLiveQueueSize();
  const queueEntry = {
    socket,
    clientId,
    role,
    mutationType,
    payload,
    mutationId,
    clientSequence,
    clientSentAt: normalizeNonEmptyString(clientSentAt),
    mutationClass,
    priority,
    ingestAt,
    enqueuedAt: Date.now(),
    coalesceKey: buildCoalesceKey({ mutationType, payload, clientId }),
    resolveAck,
  };

  if (queueSize >= LIVE_QUEUE_MAX_SIZE && priority !== "high") {
    logSessionEvent("queue-backpressure", {
      queueDepth: queueSize,
      mutationType,
      mutationClass,
      priority,
      policy: "no-drop",
    });
  }

  const coalesced = maybeCoalesceQueuedMutation(queueEntry, queue);
  if (!coalesced) {
    queue.push(queueEntry);
    liveMutationQueue.queued += 1;
    liveMutationQueue.maxDepthObserved = Math.max(liveMutationQueue.maxDepthObserved, getLiveQueueSize());
  }
  processLiveMutationQueue();
}

function attachLiveWebSocket(server) {
  server.on("upgrade", (req, socket) => {
    const routePath = normalizeRoutePath(req.url || "/");
    if (routePath !== "/api/live/ws") {
      // Phase 31 h1: do NOT destroy — other upgrade handlers (e.g. SSR
      // WebRTC signaling at /api/webrtc/signal) need a chance to claim
      // this socket. Just ignore and return; if no other handler claims
      // it, Node closes the socket itself when no listener responds.
      return;
    }

    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.destroy();
      return;
    }

    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`, "utf8")
      .digest("base64");
    const responseHeaders = [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      "",
    ];
    socket.write(responseHeaders.join("\r\n"));
    try {
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 10_000);
    } catch {}

    const requestUrl = new URL(req.url || "/api/live/ws", "http://localhost");
    const role = requestUrl.searchParams.get("role") || "control";
    const sameOrigin = [`http://${req.headers.host}`, `https://${req.headers.host}`].includes(req.headers.origin);
    const projectionControls = role === "control" && sameOrigin;
    const clientId = `live-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const calibrationOutput = role === "final-output" && requestUrl.searchParams.get("calibration") === "1";
    const projectionRenderer = role === "final-output" && sameOrigin && isLocalCameraRequest(req) &&
      requestUrl.searchParams.get("projectionRenderer") === "1";
    liveClients.set(clientId, { socket, role, calibrationOutput, projectionRenderer, connectedAt: new Date().toISOString() });
    lastBroadcastVersionByClient.set(clientId, Number(liveSessionState.version || 0));
    upsertClientTelemetry(clientId, role);
    if (role === "final-output") {
      // Phase 27 (B5/D-06): a fresh /output/ client connecting cancels any pending grace timer.
      // The new client will (re)broadcast its dirty state via POST /api/align-mode-dirty as needed.
      _resetAlignModeDirtyGraceTimer();
    }
    logSessionEvent("connect", {
      clientId,
      role,
      routePath,
      remoteAddress: req.socket.remoteAddress ?? null,
      connectedClients: liveClients.size,
    });

    sendLiveSocketMessage(socket, buildLiveSessionEnvelope("live-hello", {
      clientId,
      role,
      serverBootId: SERVER_BOOT_ID,
      projectionObjects: projectionObjects.frame(liveSessionState.snapshot.selectedBoard),
      ...platformExtensionHost.collectLiveSnapshotSlices(liveSessionState.snapshot.selectedBoard),
      platform: platformService.getSnapshot(getPlatformActiveBoardId()),
      ...(role === "final-output" && { outputRevision: OUTPUT_REVISION }),
      replay: {
        mode: "snapshot-base-version",
        baseVersion: liveSessionState.version,
      },
    }));
    const preview = projectionRenderer && calibration.preview();
    if (preview?.boardId === liveSessionState.snapshot.selectedBoard) {
      sendLiveSocketMessage(socket, { type: "calibration-preview", preview });
    }
    logSessionEvent("join-snapshot", {
      clientId,
      role,
      snapshotVersion: liveSessionState.version,
    });

    // Phase 38 W10 (2026-05-11): per-socket WS frame reassembly buffer.
    // Each socket.on("data", chunk) appends to recvBuf; we then drain the
    // buffer via tryDecodeWebSocketFrame in a loop until either no more
    // complete frames are available or a protocol error is encountered.
    // The 8 MB cap on the accumulator bounds memory if a misbehaving client
    // sends junk without ever completing a frame.
    let recvBuf = Buffer.alloc(0);
    const RECV_BUF_MAX = 8 * 1024 * 1024 + 1024; // payload cap + header headroom
    let lastSocketActivityAt = Date.now();
    // Active RFC 6455 Ping/Pong keepalive so half-open Wi-Fi sockets (e.g. Raspberry Pi
    // brcmfmac drops / ECONNRESET) are detected & evicted within ~30s instead of hanging silently.
    const livePingTimer = setInterval(() => {
      if (socket.destroyed) {
        clearInterval(livePingTimer);
        return;
      }
      if (Date.now() - lastSocketActivityAt > 35_000) {
        logSessionEvent("ping-timeout", { clientId, role });
        try { socket.destroy(); } catch {}
        return;
      }
      try {
        socket.write(encodeWebSocketControlFrame(0x9));
      } catch {
        try { socket.destroy(); } catch {}
      }
    }, 10_000);
    livePingTimer.unref?.();

    function handleDecodedFrame(frame) {
      lastSocketActivityAt = Date.now();
      if (frame.close) {
        socket.end();
        return false; // stop draining
      }
      if (frame.ping) {
        try { socket.write(encodeWebSocketControlFrame(0xa, frame.payload)); } catch {}
        return true;
      }
      if (frame.pong) {
        return true;
      }
      try {
        const parsed = JSON.parse(frame.text || "{}");
        if (projectionRenderer && parsed?.type === "calibration-preview-shown") {
          calibration.current(parsed.id)?.resolvePreview?.(true);
          return true;
        }
        if (projectionControls && parsed?.type === "projection-object-drag") {
          const preview = parsed.previewOnly === true;
          if (preview ? !calibration.isActive() && !liveSessionState.snapshot.alignMode : !cameraAutomation.status().enabled) {
            projectionObjects.drag(clientId, liveSessionState.snapshot.selectedBoard, parsed);
          }
          return true;
        }
        if (sameOrigin && (projectionControls || calibrationOutput) && parsed?.type === "projection-object-align") {
          const boardId = liveSessionState.snapshot.selectedBoard;
          if (parsed.boardId === boardId && liveSessionState.snapshot.alignMode && !calibration.isActive() &&
              projectionObjects.editAlignment(boardId, parsed)) {
            _setAlignModeDirty(true, "projection-object-align");
          }
          return true;
        }
        if (projectionControls && parsed?.type === "platform-role") {
          platformService.setClientRole(clientId, parsed.role);
          const snap = platformService.getSnapshot(getPlatformActiveBoardId());
          if (snap) {
            for (const { role: cRole, socket: cSock } of liveClients.values()) {
              if (cRole === "control" || cRole === "final-output") sendLiveSocketMessage(cSock, { type: "platform-state", platform: snap });
            }
          }
          return true;
        }
        if (projectionControls && parsed?.type === "platform-ruler") {
          const bId = parsed.boardId || getPlatformActiveBoardId();
          if (parsed.clear) platformService.removeRuler(bId, { ownerClientId: clientId, id: parsed.id });
          else platformService.upsertRuler(bId, { ...(parsed.ruler ?? {}), ownerClientId: clientId });
          return true;
        }
        if (projectionControls && parsed?.type === "platform-ruler-preview") {
          broadcastPlatformPreviewRuler(parsed.boardId, parsed.ruler ?? null, socket);
          return true;
        }
        if (projectionControls && parsed?.type === "platform-stamp-preview") {
          broadcastPlatformPreviewStamp(parsed.boardId, parsed.stamp ?? null, socket);
          return true;
        }
        if (parsed?.type === "live-receive-ack") {
          const envelope = isPlainObject(parsed?.mutationEnvelope) ? parsed.mutationEnvelope : null;
          const commitAt = Date.parse(envelope?.serverTimestamp ?? "");
          const receiveAt = Date.parse(parsed?.receivedAt ?? "");
          if (Number.isFinite(commitAt) && Number.isFinite(receiveAt) && receiveAt >= commitAt) {
            const delta = receiveAt - commitAt;
            const clientStats = upsertClientTelemetry(clientId, role);
            clientStats.commitToAck.push(delta);
            if (clientStats.commitToAck.length > LIVE_TELEMETRY_SAMPLE_LIMIT) {
              clientStats.commitToAck.shift();
            }
            clientStats.lastAckAt = new Date(receiveAt).toISOString();
            recordLiveHopSample(liveTelemetry.hops.commitToClientAck, delta);
          }
          return true;
        }
        if (parsed?.type === "live-apply-ack") {
          const envelope = isPlainObject(parsed?.mutationEnvelope) ? parsed.mutationEnvelope : null;
          const commitAt = Date.parse(envelope?.serverTimestamp ?? "");
          const applyAt = Date.parse(parsed?.appliedAt ?? "");
          if (Number.isFinite(commitAt) && Number.isFinite(applyAt) && applyAt >= commitAt) {
            const delta = applyAt - commitAt;
            const clientStats = upsertClientTelemetry(clientId, role);
            clientStats.commitToApplyAck.push(delta);
            if (clientStats.commitToApplyAck.length > LIVE_TELEMETRY_SAMPLE_LIMIT) {
              clientStats.commitToApplyAck.shift();
            }
            clientStats.lastApplyAckAt = new Date(applyAt).toISOString();
            recordLiveHopSample(liveTelemetry.hops.commitToApplyAck, delta);
            liveTelemetry.gates.snapshotApplied += 1;
          }
          return true;
        }
        if (parsed?.type !== "live-mutation") {
          return true;
        }
        const mutationId = typeof parsed?.mutationId === "string" ? parsed.mutationId : null;
        enqueueLiveMutation({
          socket,
          clientId,
          role,
          mutationType: parsed.mutationType,
          payload: parsed.payload,
          mutationId,
          clientSequence: parsed?.clientSequence,
          clientSentAt: parsed?.clientTimestamp,
        });
      } catch {
        logErrorEvent("malformed-ws-payload", "invalid-json", {
          clientId,
          role,
        });
      }
      return true;
    }

    socket.on("data", (chunk) => {
      lastSocketActivityAt = Date.now();
      // Append the new bytes to the per-socket reassembly buffer. Bound the
      // accumulator so a stuck client cannot exhaust server memory.
      recvBuf = recvBuf.length === 0 ? chunk : Buffer.concat([recvBuf, chunk]);
      if (recvBuf.length > RECV_BUF_MAX) {
        logErrorEvent("invalid-ws-frame", "recv-buffer-overflow", {
          clientId,
          role,
          bufLen: recvBuf.length,
        });
        socket.destroy();
        return;
      }
      // Drain all complete frames currently in the buffer.
      while (recvBuf.length > 0) {
        const r = tryDecodeWebSocketFrame(recvBuf);
        if (r.kind === "need-more") {
          // Wait for more bytes to arrive in a subsequent "data" event.
          return;
        }
        if (r.kind === "protocol-error") {
          logErrorEvent("invalid-ws-frame", "frame-decode-failed", {
            clientId,
            role,
            consumed: r.consumed,
            bufLen: recvBuf.length,
          });
          // Advance past the broken header byte to make forward progress
          // (or drop the buffer entirely if consumed === 0 — defensive).
          if (r.consumed > 0 && r.consumed <= recvBuf.length) {
            recvBuf = recvBuf.subarray(r.consumed);
          } else {
            recvBuf = Buffer.alloc(0);
          }
          continue;
        }
        // r.kind === "frame" — consume and dispatch.
        recvBuf = recvBuf.subarray(r.consumed);
        const keepDraining = handleDecodedFrame(r.frame);
        if (!keepDraining) return;
      }
    });

    socket.on("close", () => {
      clearInterval(livePingTimer);
      if (calibrationOutput) endCalibration(calibration.forOutput(clientId)?.id);
      projectionObjects.cancelDrag(clientId);
      platformService.removeClientRole(clientId);
      liveClients.delete(clientId);
      lastBroadcastVersionByClient.delete(clientId);
      logSessionEvent("disconnect", {
        clientId,
        role,
        connectedClients: liveClients.size,
      });
      // Phase 27 (B5/D-06): if a final-output client disconnected while dirty=true,
      // start the 10 s grace timer. D-04 single-/output/ assumption keeps this safe.
      if (role === "final-output" && liveSessionState.snapshot.alignModeDirtyOnOutput) {
        _startAlignModeDirtyGraceTimer();
      }
    });
    socket.on("error", (error) => {
      liveClients.delete(clientId);
      lastBroadcastVersionByClient.delete(clientId);
      logErrorEvent("socket-error", error instanceof Error ? error.message : "unknown", {
        clientId,
        role,
      });
      // Phase 27 (B5/D-06): same grace timer on socket error for final-output.
      if (role === "final-output" && liveSessionState.snapshot.alignModeDirtyOnOutput) {
        _startAlignModeDirtyGraceTimer();
      }
    });
  });
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".cjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  // Phase 39 Plan 39-2 D-01: video MIME types. Without these, Chromium 131
  // refuses to decode .mp4 served as application/octet-stream and the
  // <video> element errors with MEDIA_ELEMENT_ERROR (Format error /
  // NETWORK_NO_SOURCE). Verified empirically in 39-RESEARCH.md.
  ".mp4":  "video/mp4",
  ".webm": "video/webm",
  ".m4v":  "video/mp4",
  ".mov":  "video/quicktime",
  // Additional audio MIME entries (research Pitfall 2 — audit asset extensions).
  ".ogg":  "audio/ogg",
  ".aac":  "audio/aac",
  ".m4a":  "audio/mp4",
  ".sh":   "text/plain; charset=utf-8",
  ".py":   "text/plain; charset=utf-8",
  ".ps1":  "text/plain; charset=utf-8",
};

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? "application/octet-stream";
}

function toSafePath(urlPath) {
  const resolved = resolvePublicStaticFile(urlPath || "/", null, {
    rootDir: ROOT_DIR,
    battlemapsDir: BATTLEMAPS_DIR,
    boardAssetsDir: BOARD_ASSETS_DIR,
  });
  return resolved ? resolved.filePath : null;
}

function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

// Phase 58 Wave 3: ffmpeg-driven reverse encode for mp4 animations.
// Given a source asset URL like "/resources/animations/snow.mp4",
// returns the path to a cached reverse-encoded .mp4 file on disk.
// First call for a given (asset, mtime) pair spawns ffmpeg
// synchronously (~0.5-3s for typical short animation clips); the
// result is cached on disk under REVERSE_CACHE_DIR and served
// directly thereafter.
//
// Cache invalidation: keyed by mtime, so if the operator replaces
// the source mp4 the next request triggers a re-encode automatically.
//
// Concurrent requests for the same key share the in-flight promise
// via REVERSE_ENCODE_INFLIGHT — no duplicate ffmpeg processes.
// Phase 58 Wave 3.7n: shared validation for the animation-mp4 encode
// endpoints (reverse + proxy). Must be /resources/animations/*.mp4 —
// same surface as the operator-upload endpoint. Path traversal blocked
// by prefix + extension check. Returns the absolute source path plus
// the cache-key ingredients (sanitized basename + mtime key).
async function _resolveAnimationMp4Source(assetUrl) {
  const trimmed = String(assetUrl || "").trim();
  if (!trimmed.startsWith("/resources/animations/") || !/\.mp4$/i.test(trimmed)) {
    throw new Error(`invalid asset path: ${trimmed}`);
  }
  const relPath = trimmed.replace(/^\//, "");
  let sourceAbsPath = path.join(ROOT_DIR, relPath);
  if (!sourceAbsPath.startsWith(RESOURCES_DIR)) {
    throw new Error(`asset escape: ${sourceAbsPath}`);
  }
  let sourceStat;
  try {
    sourceStat = await stat(sourceAbsPath);
  } catch {
    await builtinAddons.ensureDiscovered();
    await platformExtensionHost.ensureDiscovered?.();
    const fallback = builtinAddons.resolveAssetFile(trimmed) ?? platformExtensionHost.resolveAddonAsset?.(trimmed);
    if (!fallback) throw new Error(`asset not found: ${trimmed}`);
    sourceAbsPath = fallback.filePath;
    try {
      sourceStat = await stat(sourceAbsPath);
    } catch {
      throw new Error(`asset not found: ${trimmed}`);
    }
  }
  const basename = path.basename(sourceAbsPath, ".mp4").replace(/[^a-zA-Z0-9._-]/g, "_");
  // Cache filename includes mtime so source replacement auto-invalidates.
  const mtimeKey = Math.floor(sourceStat.mtimeMs);
  return { sourceAbsPath, basename, mtimeKey };
}

// Phase 58 Wave 3.7n: shared cache-or-encode runner for the ffmpeg
// mp4 variants. Checks the on-disk cache, dedups concurrent requests
// via the supplied in-flight map, encodes to a temp file and renames
// atomically so a partial encode is never observable as a cache hit.
async function _getOrEncodeMp4Variant({ cacheDir, cacheFile, inflightMap, ffmpegVf, sourceAbsPath, label }) {
  // Cache hit?
  try {
    const cacheStat = await stat(cacheFile);
    if (cacheStat.isFile() && cacheStat.size > 0) {
      return cacheFile;
    }
  } catch {
    // cache miss
  }

  // In-flight dedup
  if (inflightMap.has(cacheFile)) {
    return inflightMap.get(cacheFile);
  }

  const encodePromise = (async () => {
    await mkdir(cacheDir, { recursive: true });
    // Write to a temp file first so partial encodes never get served.
    const tmpFile = `${cacheFile}.tmp-${process.pid}-${Date.now()}`;
    const startedAt = Date.now();
    // Phase 58 Wave 3.7n: permanent encode diagnostics (mirrors the
    // [58] console.warn pattern on the client).
    console.warn(`[58] ${label} encode start`, JSON.stringify({ source: path.basename(sourceAbsPath), vf: ffmpegVf }));
    await new Promise((resolve, reject) => {
      // -f mp4 forces format detection — the temp filename doesn't
      // carry a .mp4 extension at the very end (it has .tmp-PID-TS).
      const args = ["-y", "-i", sourceAbsPath, "-vf", ffmpegVf, "-an", "-f", "mp4", tmpFile];
      const proc = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
      let stderr = "";
      proc.stderr.on("data", (chunk) => { stderr += String(chunk); });
      proc.on("error", reject);
      proc.on("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg exit ${code}: ${stderr.slice(-400)}`));
      });
    });
    // Atomic rename so partial-temp never observable as cache file.
    const { rename } = await import("node:fs/promises");
    await rename(tmpFile, cacheFile);
    console.warn(`[58] ${label} encode done`, JSON.stringify({
      source: path.basename(sourceAbsPath),
      cacheFile: path.basename(cacheFile),
      tookMs: Date.now() - startedAt,
    }));
    return cacheFile;
  })();

  inflightMap.set(cacheFile, encodePromise);
  try {
    return await encodePromise;
  } finally {
    inflightMap.delete(cacheFile);
  }
}

// Phase 58 Wave 3.7n: optional `height` — when given (whitelist
// {360,480,720}) the reverse encode also downscales in the same pass
// (`-vf reverse,scale=-2:<h>`), cached under a height-suffixed key.
// Without the param behavior is byte-identical to the pre-3.7n
// reverse cache (backward compatible).
async function getOrEncodeReverseMp4(assetUrl, height = 0) {
  const { sourceAbsPath, basename, mtimeKey } = await _resolveAnimationMp4Source(assetUrl);
  const normalizedHeight = Number(height) || 0;
  if (normalizedHeight && !PROXY_ALLOWED_HEIGHTS.has(normalizedHeight)) {
    throw new Error(`invalid height: ${height}`);
  }
  const heightSuffix = normalizedHeight ? `-h${normalizedHeight}` : "";
  const cacheFile = path.join(REVERSE_CACHE_DIR, `${basename}-${mtimeKey}${heightSuffix}.mp4`);
  return _getOrEncodeMp4Variant({
    cacheDir: REVERSE_CACHE_DIR,
    cacheFile,
    inflightMap: REVERSE_ENCODE_INFLIGHT,
    ffmpegVf: normalizedHeight ? `reverse,scale=-2:${normalizedHeight}` : "reverse",
    sourceAbsPath,
    label: "reverse",
  });
}

// Phase 58 Wave 3.7n: ffmpeg-driven downscaled "proxy" variant for
// adaptive video quality. Keeps fps and h264 (ffmpeg defaults for
// -f mp4), drops audio, scales to the requested height with width
// auto-derived (-2 keeps it even, required by h264). Serves the
// /api/animation-proxy endpoint; same cache + in-flight pattern as
// the reverse encoder.
async function getOrEncodeProxyMp4(assetUrl, height = 480) {
  const { sourceAbsPath, basename, mtimeKey } = await _resolveAnimationMp4Source(assetUrl);
  const normalizedHeight = Number(height) || 480;
  if (!PROXY_ALLOWED_HEIGHTS.has(normalizedHeight)) {
    throw new Error(`invalid height: ${height}`);
  }
  const cacheFile = path.join(PROXY_CACHE_DIR, `${basename}-${mtimeKey}-h${normalizedHeight}.mp4`);
  return _getOrEncodeMp4Variant({
    cacheDir: PROXY_CACHE_DIR,
    cacheFile,
    inflightMap: PROXY_ENCODE_INFLIGHT,
    ffmpegVf: `scale=-2:${normalizedHeight}`,
    sourceAbsPath,
    label: "proxy",
  });
}

async function parseJsonBody(req, { maxBytes = 2 * 1024 * 1024 } = {}) {
  const chunks = [];
  let totalSize = 0;
  for await (const chunk of req) {
    totalSize += chunk.length;
    if (totalSize > maxBytes) {
      throw new Error("payload too large");
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) {
    return {};
  }
  return JSON.parse(raw);
}

// ── Projection profiles (per-board, server-side) ───────────────────────────
// Layout on disk: { [boardId]: { [profileName]: gridState } }

function readProjectionProfilesSync() {
  try {
    const parsed = JSON.parse(readFileSync(PROJECTION_PROFILES_PATH, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function readNamedProjectionProfile(boardId, name) {
  if (!name) return null;
  const all = readProjectionProfilesSync();
  const profiles = all[boardId];
  return profiles && Object.hasOwn(profiles, name) ? profiles[name] : null;
}

function useProjectionObjectProfile(boardId, grid, force = false, stored) {
  if (!boardId) return;
  const name = sanitizeProfileName(grid?.profileId) ?? null;
  const changed = force || projectionObjects.profileName(boardId) !== name;
  const profile = changed ? (stored ?? readNamedProjectionProfile(boardId, name)) : null;
  projectionObjects.activateProfile(boardId, name, grid, changed ? (profile?.objectCalibration ?? null) : undefined);
  if (changed && cameraAutomation.status().enabled) projectionObjects.syncCamera(boardId);
}

async function loadProjectionProfilesRaw() {
  try {
    const content = await readFile(PROJECTION_PROFILES_PATH, "utf8");
    const parsed = JSON.parse(content);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

async function saveProjectionProfilesRaw(data) {
  await mkdir(path.dirname(PROJECTION_PROFILES_PATH), { recursive: true });
  const temporaryFile = PROJECTION_PROFILES_PATH + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temporaryFile, JSON.stringify(data, null, 2) + "\n", "utf8");
    await rename(temporaryFile, PROJECTION_PROFILES_PATH);
  } finally {
    await unlink(temporaryFile).catch(() => {});
  }
}

let projectionProfileWrite = Promise.resolve();
function editProjectionProfiles(edit) {
  const next = projectionProfileWrite.then(async () => edit(await loadProjectionProfilesRaw()));
  projectionProfileWrite = next.catch(() => {});
  return next;
}

// ── Minimal pure-Node ZIP encoder/decoder (DEFLATE) ───────────────────────
// Used by the board-package export/import so large MP4 assets travel as
// real .zip instead of base64-inflated JSON.
let ZIP_CRC_TABLE = null;
function zipCrc32(buffer) {
  if (!ZIP_CRC_TABLE) {
    ZIP_CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      ZIP_CRC_TABLE[n] = c >>> 0;
    }
  }
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buffer.length; i++) {
    c = ZIP_CRC_TABLE[(c ^ buffer[i]) & 0xFF] ^ (c >>> 8);
  }
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function buildZipArchive(entries) {
  // entries: [{ path: string, data: Buffer, store?: boolean }]
  const chunks = [];
  const central = [];
  let offset = 0;
  const now = new Date();
  const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >>> 1)) & 0xFFFF;
  const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xFFFF;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.path, "utf8");
    const raw = entry.data;
    const crc = zipCrc32(raw);
    // Already-compressed media (mp4/gif/png/jpg/mp3/webm/...) barely shrinks
    // through deflate and just wastes CPU. Store them uncompressed.
    const ext = path.extname(entry.path).slice(1).toLowerCase();
    const incompressible = new Set(["mp4", "mp3", "gif", "png", "jpg", "jpeg", "webp", "webm", "ogg", "m4a", "aac", "flac"]);
    const store = entry.store ?? incompressible.has(ext);
    const compressed = store ? raw : deflateRawSync(raw);
    const method = store ? 0 : 8;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6); // UTF-8 filename
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(dosTime, 10);
    lh.writeUInt16LE(dosDate, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(compressed.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    chunks.push(lh, nameBuf, compressed);
    central.push({ nameBuf, crc, compressedSize: compressed.length, uncompressedSize: raw.length, offset, dosTime, dosDate, method });
    offset += 30 + nameBuf.length + compressed.length;
  }

  const centralStart = offset;
  for (const e of central) {
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(0x031E, 4); // made by: UNIX / v3.0
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(e.method, 10);
    c.writeUInt16LE(e.dosTime, 12);
    c.writeUInt16LE(e.dosDate, 14);
    c.writeUInt32LE(e.crc, 16);
    c.writeUInt32LE(e.compressedSize, 20);
    c.writeUInt32LE(e.uncompressedSize, 24);
    c.writeUInt16LE(e.nameBuf.length, 28);
    c.writeUInt16LE(0, 30);
    c.writeUInt16LE(0, 32);
    c.writeUInt16LE(0, 34);
    c.writeUInt16LE(0, 36);
    c.writeUInt32LE(0, 38);
    c.writeUInt32LE(e.offset, 42);
    chunks.push(c, e.nameBuf);
    offset += 46 + e.nameBuf.length;
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(central.length, 8);
  eocd.writeUInt16LE(central.length, 10);
  eocd.writeUInt32LE(offset - centralStart, 12);
  eocd.writeUInt32LE(centralStart, 16);
  eocd.writeUInt16LE(0, 20);
  chunks.push(eocd);
  return Buffer.concat(chunks);
}

function parseZipArchive(buffer) {
  // Scan backwards for EOCD signature (allow for ZIP comments up to 65535)
  let eocd = -1;
  const maxScan = Math.max(0, buffer.length - 65558);
  for (let i = buffer.length - 22; i >= maxScan; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd === -1) throw new Error("not a ZIP file (no end-of-central-directory signature)");
  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const centralStart = buffer.readUInt32LE(eocd + 16);

  const entries = [];
  let p = centralStart;
  for (let i = 0; i < totalEntries; i++) {
    if (buffer.readUInt32LE(p) !== 0x02014b50) throw new Error("bad central directory");
    const method = buffer.readUInt16LE(p + 10);
    const compressedSize = buffer.readUInt32LE(p + 20);
    const nameLen = buffer.readUInt16LE(p + 28);
    const extraLen = buffer.readUInt16LE(p + 30);
    const commentLen = buffer.readUInt16LE(p + 32);
    const localOffset = buffer.readUInt32LE(p + 42);
    const filename = buffer.slice(p + 46, p + 46 + nameLen).toString("utf8");

    if (buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new Error("bad local header");
    const lnl = buffer.readUInt16LE(localOffset + 26);
    const lel = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lnl + lel;
    const rawData = buffer.slice(dataStart, dataStart + compressedSize);
    let data;
    if (method === 0) data = rawData;
    else if (method === 8) data = inflateRawSync(rawData);
    else throw new Error(`unsupported compression method ${method} in entry "${filename}"`);
    entries.push({ path: filename, data });

    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function readRawBody(req, { maxBytes = 500 * 1024 * 1024 } = {}) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error("payload too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Phase 27 (B5/D-06) — align-mode dirty-flag enforcement.
let _alignModeDirtyGraceTimer = null;
let _alignModeDirtyLastAcceptedMs = 0;   // T-27-03 rate limit (one toggle per 100 ms)
const ALIGN_MODE_DIRTY_RATE_LIMIT_MS = 100;
const ALIGN_MODE_DIRTY_GRACE_TIMEOUT_MS = 10_000;

function _broadcastAlignModeDirty() {
  try {
    broadcastLiveSession("global-config-update", {
      target: "live-session.alignModeDirtyOnOutput",
      source: "align-mode-dirty-update",
      savedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.warn("[align-mode-dirty] broadcast failed:", error?.message || error);
  }
}

function _setAlignModeDirty(nextDirty, sourceContext = "unknown") {
  const next = Boolean(nextDirty);
  if (liveSessionState.snapshot.alignModeDirtyOnOutput === next) {
    return false;
  }
  liveSessionState.snapshot = {
    ...liveSessionState.snapshot,
    alignModeDirtyOnOutput: next,
  };
  liveSessionState.version += 1;
  liveSessionState.updatedAt = new Date().toISOString();
  logSessionEvent("align-mode-dirty-update", { dirty: next, source: sourceContext });
  _broadcastAlignModeDirty();
  return true;
}

function _resetAlignModeDirtyGraceTimer() {
  if (_alignModeDirtyGraceTimer) {
    clearTimeout(_alignModeDirtyGraceTimer);
    _alignModeDirtyGraceTimer = null;
  }
}

function _startAlignModeDirtyGraceTimer() {
  _resetAlignModeDirtyGraceTimer();
  _alignModeDirtyGraceTimer = setTimeout(() => {
    _alignModeDirtyGraceTimer = null;
    if (liveSessionState.snapshot.alignModeDirtyOnOutput) {
      _setAlignModeDirty(false, "grace-timer-expired");
    }
  }, ALIGN_MODE_DIRTY_GRACE_TIMEOUT_MS);
}

function sanitizeProfileName(value) {
  const s = String(value || "").trim();
  if (!s) return null;
  if (s.length > 80) return null;
  return s;
}

function mutateLiveSession({ mutation, nextSnapshotPatch }) {
  const previousBoard = liveSessionState.snapshot.selectedBoard;
  const previousAnimations = liveSessionState.snapshot.runtime?.runningAnimations ?? [];
  liveSessionState.version += 1;
  liveSessionState.updatedAt = new Date().toISOString();
  liveSessionState.lastMutation = mutation;
  const isRuntimeOnlyMutation = RUNTIME_ONLY_MUTATIONS.has(mutation?.type)
    && !nextSnapshotPatch?.outsideFxByBoard
    && !nextSnapshotPatch?.insideFxByBoard
    && !nextSnapshotPatch?.roomFxByBoard
    && !nextSnapshotPatch?.playAreasByBoard
    && !nextSnapshotPatch?.selectedPlayAreaIdByBoard
    && !nextSnapshotPatch?.shipPolygonsByBoard;
  const mergedSnapshot = {
    ...liveSessionState.snapshot,
    ...nextSnapshotPatch,
    schema: LIVE_STATE_SCHEMA,
  };
  liveSessionState.snapshot = sanitizeLiveSnapshotForBoardContext(mergedSnapshot);
  if (!isRuntimeOnlyMutation || liveSessionState.snapshot.selectedBoard !== previousBoard) {
    liveConfigRevision += 1;
  }
  liveSessionState.snapshot.configRevision = liveConfigRevision;
  if (liveSessionState.snapshot.selectedBoard !== previousBoard) {
    liveSessionState.snapshot.shipAmbienceConfig = boardShipAmbience(readConfiguredBoard(liveSessionState.snapshot.selectedBoard));
    platformExtensionHost.notifyBoardChanged(liveSessionState.snapshot.selectedBoard);
    const nextPlatform = platformService.getSnapshot(liveSessionState.snapshot.selectedBoard);
    if (nextPlatform) {
      for (const { role: cRole, socket: cSock } of liveClients.values()) {
        if (cRole === "control" || cRole === "final-output") sendLiveSocketMessage(cSock, { type: "platform-state", platform: nextPlatform });
      }
    }
  }
  if (liveSessionState.snapshot.selectedBoard !== previousBoard || mutation?.type === "clear-all") {
    startedAnimations.clear();
  }
  if (mutation?.type === "clear-all") {
    platformService.clearTransientTools(getPlatformActiveBoardId());
  }
  if (["trigger-room", "trigger-global", "camera-animation"].includes(mutation?.type)) {
    const previousIds = new Set(previousAnimations.map(item => item.id));
    for (const animation of liveSessionState.snapshot.runtime?.runningAnimations ?? []) {
      if (previousIds.has(animation.id) || typeof animation.type !== "string") continue;
      let scope = animation.scope;
      if (scope === "global") scope = animation.outsideEffect ? "outside" : "inside";
      if (["room", "inside", "outside"].includes(scope)) startedAnimations.add(animationEventKey(scope, animation.type));
    }
  }
  const outsideFxByBoard = liveSessionState.snapshot?.runtime?.outsideFxByBoard;
  const outsideEnabledBoards =
    outsideFxByBoard && typeof outsideFxByBoard === "object"
      ? Object.values(outsideFxByBoard).filter((entry) => Boolean(entry?.enabled)).length
      : 0;
  logStateChange(mutation?.type ?? "unknown", {
    version: liveSessionState.version,
    byClientId: mutation?.byClientId ?? null,
    byRole: mutation?.byRole ?? null,
    alignMode: liveSessionState.snapshot.alignMode,
    selectedBoard: liveSessionState.snapshot.selectedBoard ?? null,
    selectedLayout: liveSessionState.snapshot.selectedLayout ?? null,
    outsideEnabledBoards,
  });
  // Persist running animations to disk for in-session SSR-tab crash
  // recovery (200ms debounce in ssr-state-restore.mjs). Phase 43 retired
  // the cold-boot restore path; the file is still useful for mid-session
  // SSR-tab respawn.
  {
    const runtime = liveSessionState.snapshot?.runtime;
    if (runtime && Array.isArray(runtime.runningAnimations)) {
      const boardId =
        normalizeNonEmptyString(liveSessionState.snapshot.selectedBoard)
        ?? normalizeNonEmptyString(runtime.selectedBoard)
        ?? normalizeNonEmptyString(runtime.boardId)
        ?? null;
      persistRunningAnimations({
        rootDir: ROOT_DIR,
        boardId,
        runningAnimations: runtime.runningAnimations,
      }).catch((err) => {
        console.error("[ssr-persist] failed:", err?.message || err);
      });
    }
  }
  return {
    version: liveSessionState.version,
    updatedAt: liveSessionState.updatedAt,
    lastMutation: liveSessionState.lastMutation,
    snapshot: liveSessionState.snapshot,
  };
}

async function acceptCommandMutation({ mutationType, payload, mutationId = null, role = "control", clientId = "http-command" }) {
  return new Promise((resolve) => {
    const fallbackTimeout = setTimeout(() => {
      resolve(buildLiveSessionEnvelope("live-ack", {
        mutationType,
        mutationId,
        applied: false,
        duplicate: false,
        stale: false,
        timeout: true,
        version: liveSessionState.version,
      }));
    }, 3500);
    enqueueLiveMutation({
      socket: null,
      clientId,
      role,
      mutationType,
      payload,
      mutationId,
      clientSequence: null,
      clientSentAt: new Date().toISOString(),
      resolveAck: (ack) => {
        clearTimeout(fallbackTimeout);
        resolve(ack);
      },
    });
  });
}

function normalizeRoutePath(urlValue = "/") {
  try {
    const routeUrl = new URL(urlValue, "http://localhost");
    const pathname = routeUrl.pathname || "/";
    return pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  } catch {
    return "/";
  }
}

function normalizeUnit(value, fallback = 0) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return fallback;
  }
  return Math.max(-0.2, Math.min(1.2, numeric));
}

function normalizeRadius(value, fallback = 0.055) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return fallback;
  }
  return Math.max(0.01, Math.min(0.25, numeric));
}

function isValidRoomPolygon(points) {
  return (
    Array.isArray(points) &&
    points.length >= 3 &&
    points.every((point) => Array.isArray(point) && point.length >= 2 && Number.isFinite(Number(point[0])) && Number.isFinite(Number(point[1])))
  );
}

function normalizeRoomCatalogEntry(room, index = 0) {
  const id = String(room?.id || "").trim() || `room-${index + 1}`;
  const name = String(room?.name || room?.label || "").trim() || `Room ${index + 1}`;
  const radius = normalizeRadius(room?.radius, 0.055);
  const polygon = isValidRoomPolygon(room?.polygon)
    ? room.polygon
    : isValidRoomPolygon(room?.points)
      ? room.points
      : null;

  const normalized = {
    id,
    name,
    radius,
    meta: {
      ...(room?.meta && typeof room.meta === "object" ? room.meta : {}),
      schema: "tt-beamer.room.v2",
    },
  };
  const projectionObject = normalizeProjectionObject(room?.meta?.projectionObject);
  if (projectionObject) normalized.meta.projectionObject = projectionObject;
  else delete normalized.meta.projectionObject;

  if (polygon) {
    const [min, max] = projectionObject?.space === "board" ? [-0.5, 1.5] : [0, 1];
    normalized.polygon = polygon.map(point => point.slice(0, 2).map(value => projectionObject
      ? Math.max(min, Math.min(max, Number(value))) : normalizeUnit(value)));
  } else {
    normalized.x = normalizeUnit(room?.x, 0.5);
    normalized.y = normalizeUnit(room?.y, 0.5);
  }

  return normalized;
}

function readProjectionObjectRooms(boardId) {
  const safe = sanitizeBoardFileName(boardId);
  if (!safe) return [];
  try {
    const board = readConfiguredBoard(boardId);
    if (!board || board.boardId !== boardId) return [];
    return (board.roomCatalog ?? []).filter(room => room.meta?.projectionObject && isValidRoomPolygon(room.polygon))
      .map(normalizeRoomCatalogEntry);
  } catch {
    return [];
  }
}

function normalizeRoomClusterEntry(cluster, roomIds = new Set(), index = 0) {
  const clusterId = String(cluster?.clusterId || cluster?.id || "").trim() || `cluster-${index + 1}`;
  const name = String(cluster?.name || cluster?.label || "").trim() || `Cluster ${index + 1}`;
  const uniqueRoomIds = Array.from(new Set((Array.isArray(cluster?.roomIds) ? cluster.roomIds : [])
    .map((roomId) => String(roomId || "").trim())
    .filter((roomId) => roomId && roomIds.has(roomId))));
  return {
    clusterId,
    name,
    roomIds: uniqueRoomIds,
  };
}

function normalizeBoardDefinition(inputBoard, { source = "catalog", allowEmptyRoomCatalog = false } = {}) {
  const boardId = String(inputBoard?.boardId || inputBoard?.id || "").trim();
  const name = String(inputBoard?.metadata?.name || inputBoard?.label || "").trim();
  const imageSrc = String(inputBoard?.metadata?.imageSrc || inputBoard?.src || "").trim();
  const calibrationImageSrc = String(inputBoard?.metadata?.calibrationImageSrc || "").trim();
  const roomCatalogRaw = Array.isArray(inputBoard?.roomCatalog)
    ? inputBoard.roomCatalog
    : Array.isArray(inputBoard?.rooms)
      ? inputBoard.rooms
      : [];
  const roomCatalog = roomCatalogRaw.map((room, index) => normalizeRoomCatalogEntry(room, index));
  const roomIdSet = new Set(roomCatalog.map((room) => room.id));
  const roomClustersRaw = Array.isArray(inputBoard?.roomClusters)
    ? inputBoard.roomClusters
    : Array.isArray(inputBoard?.clusters)
      ? inputBoard.clusters
      : [];
  const roomClusters = roomClustersRaw
    .map((cluster, index) => normalizeRoomClusterEntry(cluster, roomIdSet, index))
    .filter((cluster) => cluster.roomIds.length > 0);

  const issues = [];
  if (!boardId) {
    issues.push("boardId is required");
  }
  if (!name) {
    issues.push("metadata.name is required");
  }
  if (!imageSrc) {
    issues.push("metadata.imageSrc is required");
  }
  if (roomCatalog.length === 0 && !allowEmptyRoomCatalog) {
    issues.push("roomCatalog must contain at least one room");
  }

  const roomSeen = new Set();
  for (const room of roomCatalog) {
    if (roomSeen.has(room.id)) {
      issues.push(`duplicate room id: ${room.id}`);
      continue;
    }
    roomSeen.add(room.id);
    if (!room.id) {
      issues.push("room id cannot be empty");
    }
    if (!room.name) {
      issues.push(`room ${room.id || "<unknown>"} requires a name`);
    }
    if (!isValidRoomPolygon(room.polygon) && (!Number.isFinite(Number(room.x)) || !Number.isFinite(Number(room.y)))) {
      issues.push(`room ${room.id || "<unknown>"} requires polygon or x/y`);
    }
  }

  const clusterSeen = new Set();
  for (const cluster of roomClusters) {
    if (clusterSeen.has(cluster.clusterId)) {
      issues.push(`duplicate cluster id: ${cluster.clusterId}`);
      continue;
    }
    clusterSeen.add(cluster.clusterId);
  }

  // Pass through Phase-26 unified profile fields so the on-disk
  // shape (config/boards/<id>.json) can carry both static catalog
  // data and live-state data in one file.
  const profileExtras = {};
  for (const field of BOARD_PROFILE_FIELDS) {
    if (inputBoard?.[field] !== undefined) {
      profileExtras[field] = field === "shipAmbience"
        ? normalizeShipAmbience(inputBoard[field])
        : platformExtensionHost?.normalizeBoardField
          ? platformExtensionHost.normalizeBoardField(field, inputBoard[field], boardId)
          : inputBoard[field];
    }
  }
  // Phase 58 hotfix (2026-06-28): the per-board video codec is a first-class
  // board-config field — always materialize it (default per board) so it is
  // present on disk for every board created from an image, imported from a
  // package, or normalized on load, and therefore travels with export/import.
  if (profileExtras.videoCodec !== "h264" && profileExtras.videoCodec !== "vp9") {
    profileExtras.videoCodec = defaultCodecForBoard(boardId, inputBoard);
  }

  return {
    ok: issues.length === 0,
    issues,
    board: {
      schema: BOARD_DEFINITION_SCHEMA,
      boardId,
      metadata: {
        name,
        imageSrc,
        ...(calibrationImageSrc && { calibrationImageSrc }),
        source,
      },
      roomCatalog,
      roomClusters,
      ...profileExtras,
    },
  };
}

function buildDefaultSpecialCluster(roomCatalog = []) {
  const specialRoomIds = roomCatalog
    .map((room) => String(room?.id || "").trim())
    .filter((roomId) => roomId.startsWith("special-"));
  if (specialRoomIds.length < 2) {
    return [];
  }
  return [
    {
      clusterId: "cluster-special-rooms",
      name: "Special Rooms",
      roomIds: specialRoomIds,
    },
  ];
}

// Phase 50 (2026-05-25): per-board image dimension cache. Read PNG /
// JPEG dimensions from disk so the runtime board record carries
// `imageWidth` / `imageHeight` / `aspectRatio`. The play-area-geometry
// default-polygon builder uses these to keep the default polygon's
// pixel margins approximately equal on all four sides regardless of
// the board image's aspect ratio (was: a single 88%-wide × 84%-high
// polygon stretched non-uniformly across boards with different ARs).
const _boardImageDimCache = new Map(); // key: absPath, value: { mtimeMs, width, height }

function _parsePngDimensions(buf) {
  // PNG: 8-byte signature, then IHDR chunk at offset 8 with 4-byte length,
  // 4-byte "IHDR", then 4-byte width BE and 4-byte height BE.
  if (buf.length < 24) return null;
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4E || buf[3] !== 0x47) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function _parseJpegDimensions(buf) {
  // JPEG: scan SOFn markers (0xFFC0..0xFFCF, excluding 0xC4, 0xC8, 0xCC).
  if (buf.length < 4 || buf[0] !== 0xFF || buf[1] !== 0xD8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xFF) return null;
    let marker = buf[i + 1];
    // Skip fill bytes (0xFF padding).
    while (marker === 0xFF && i + 1 < buf.length) {
      i += 1;
      marker = buf[i + 1];
    }
    i += 2;
    if (marker === 0xD8 || marker === 0xD9) return null; // SOI/EOI without dims
    if (marker >= 0xD0 && marker <= 0xD7) continue; // RSTn — no length
    if (i + 2 > buf.length) return null;
    const segLen = buf.readUInt16BE(i);
    if ((marker >= 0xC0 && marker <= 0xCF) && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
      if (i + 7 > buf.length) return null;
      const height = buf.readUInt16BE(i + 3);
      const width = buf.readUInt16BE(i + 5);
      return { width, height };
    }
    i += segLen;
  }
  return null;
}

async function _probeImageDimensions(absPath) {
  let mtimeMs = 0;
  try {
    const stats = await stat(absPath);
    mtimeMs = stats.mtimeMs;
  } catch {
    return null;
  }
  const cached = _boardImageDimCache.get(absPath);
  if (cached && cached.mtimeMs === mtimeMs) {
    return { width: cached.width, height: cached.height };
  }
  // First 64KB is plenty to find SOF in JPEGs and IHDR in PNGs.
  let head;
  try {
    const fd = await readFile(absPath);
    head = fd.subarray(0, Math.min(fd.length, 65536));
  } catch {
    return null;
  }
  let dims = _parsePngDimensions(head);
  if (!dims) dims = _parseJpegDimensions(head);
  if (!dims || dims.width <= 0 || dims.height <= 0) return null;
  _boardImageDimCache.set(absPath, { mtimeMs, width: dims.width, height: dims.height });
  return dims;
}

async function _resolveBoardImageDimensions(imageSrc) {
  const raw = String(imageSrc || "").trim();
  // Only local `/config/boards/assets/...` paths are probed — external
  // URLs (http/https/data:) can't be read from disk; client will fall
  // back to a 1:1 default polygon in that case.
  if (!raw.startsWith("/config/boards/assets/")) return null;
  const rel = raw.slice("/config/boards/assets/".length);
  const abs = path.join(BOARD_ASSETS_DIR, rel);
  const direct = await _probeImageDimensions(abs);
  if (direct) return direct;
  const builtinAsset = builtinAddons.resolveAssetFile(raw) ?? platformExtensionHost?.resolveAddonAsset?.(raw);
  return builtinAsset ? _probeImageDimensions(builtinAsset.filePath) : null;
}

function toRuntimeBoard(boardDefinition, dimensions = null) {
  const base = {
    id: boardDefinition.boardId,
    label: boardDefinition.metadata.name,
    src: boardDefinition.metadata.imageSrc,
    rooms: boardDefinition.roomCatalog.map((room) => ({
      id: room.id,
      name: room.name,
      label: room.name,
      radius: normalizeRadius(room.radius, 0.055),
      polygon: isValidRoomPolygon(room.polygon) ? room.polygon : undefined,
      points: isValidRoomPolygon(room.polygon) ? room.polygon : undefined,
      x: Number.isFinite(Number(room.x)) ? Number(room.x) : undefined,
      y: Number.isFinite(Number(room.y)) ? Number(room.y) : undefined,
      meta: {
        ...(room.meta && typeof room.meta === "object" ? room.meta : {}),
        schema: "tt-beamer.room.v2",
      },
    })),
    roomClusters: boardDefinition.roomClusters.map((cluster) => ({
      clusterId: cluster.clusterId,
      name: cluster.name,
      roomIds: [...cluster.roomIds],
    })),
    ...(boardDefinition.metadata?.source ? { source: boardDefinition.metadata.source } : {}),
    ...(boardDefinition.metadata?.subtitle ? { subtitle: boardDefinition.metadata.subtitle } : {}),
    ...(boardDefinition.metadata?.addonId ? { addonId: boardDefinition.metadata.addonId } : {}),
    ...(boardDefinition.metadata?.builtinAddonId ? { builtinAddonId: boardDefinition.metadata.builtinAddonId } : {}),
    ...(boardDefinition.metadata?.builtin === true ? { builtin: true } : {}),
    ...(boardDefinition.metadata?.exportable === false ? { exportable: false } : {}),
    ...(boardDefinition.metadata?.deletable === false ? { deletable: false } : {}),
    ...(boardDefinition.videoCodec === "h264" || boardDefinition.videoCodec === "vp9" ? { videoCodec: boardDefinition.videoCodec } : {}),
    ...(boardDefinition.platform ? { platform: boardDefinition.platform } : {}),
    ...(boardDefinition.cameraTracks && { cameraTracks: boardDefinition.cameraTracks }),
  };
  if (dimensions && dimensions.width > 0 && dimensions.height > 0) {
    base.imageWidth = dimensions.width;
    base.imageHeight = dimensions.height;
    base.aspectRatio = dimensions.width / dimensions.height;
  } else if (
    Number.isFinite(Number(boardDefinition.metadata?.imageWidth))
    && Number.isFinite(Number(boardDefinition.metadata?.imageHeight))
    && Number(boardDefinition.metadata.imageWidth) > 0
    && Number(boardDefinition.metadata.imageHeight) > 0
  ) {
    base.imageWidth = Number(boardDefinition.metadata.imageWidth);
    base.imageHeight = Number(boardDefinition.metadata.imageHeight);
    base.aspectRatio = base.imageWidth / base.imageHeight;
  }
  return base;
}

function sanitizeBoardFileName(boardId) {
  const safe = String(boardId || "").trim().toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-");
  return safe.replace(/^-|-$/g, "");
}

// Phase 15-4 helper: used by auto-suffix board ID resolution during
// image board import. Returns true if the given path exists on disk.
async function pathExists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

function isOrphanedAddonOverride(board) {
  if (!board || typeof board !== "object" || !board.boardId) return false;
  const meta = board.metadata || {};
  const src = typeof meta.source === "string" ? meta.source.trim().toLowerCase() : "";
  const isAddonOrigin = Boolean(
    meta.builtin === true
    || meta.builtinAddonId
    || meta.addonId
    || src === "addon"
    || src.startsWith("builtin-")
  );
  if (!isAddonOrigin) return false;
  const providedByBuiltin = builtinAddons?.hasBoard?.(board.boardId) ?? false;
  const providedByExt = Boolean(platformExtensionHost?.getExtensionBoard?.(board.boardId));
  return !providedByBuiltin && !providedByExt;
}

function mergeAddonMetadataIntoStoredBoard(board) {
  if (!board || typeof board !== "object" || !board.boardId) return board;
  const extBoard = platformExtensionHost?.getExtensionBoard?.(board.boardId) ?? null;
  const isBuiltinPkg = builtinAddons?.hasBoard?.(board.boardId) ?? false;
  if (!extBoard && !isBuiltinPkg) return board;
  const nextMeta = {
    ...(board.metadata ?? {}),
    ...(board.metadata?.name === "Wargame" && extBoard?.metadata?.name ? { name: extBoard.metadata.name } : {}),
    ...(isBuiltinPkg || extBoard?.metadata?.builtin ? { builtin: true } : {}),
    ...(extBoard?.metadata?.addonId ? { addonId: extBoard.metadata.addonId } : {}),
    ...(extBoard?.metadata?.builtinAddonId ? { builtinAddonId: extBoard.metadata.builtinAddonId } : {}),
    ...(extBoard?.metadata?.subtitle && !board.metadata?.subtitle ? { subtitle: extBoard.metadata.subtitle } : {}),
    ...(extBoard?.metadata?.exportable === false ? { exportable: false } : {}),
    ...(extBoard?.metadata?.deletable === false ? { deletable: false } : {}),
    ...(Number.isFinite(Number(extBoard?.metadata?.imageWidth)) && !Number.isFinite(Number(board.metadata?.imageWidth))
      ? { imageWidth: Number(extBoard.metadata.imageWidth) }
      : {}),
    ...(Number.isFinite(Number(extBoard?.metadata?.imageHeight)) && !Number.isFinite(Number(board.metadata?.imageHeight))
      ? { imageHeight: Number(extBoard.metadata.imageHeight) }
      : {}),
  };
  const nextPlatform = extBoard?.platform?.addon
    ? {
      ...(board.platform && typeof board.platform === "object" ? board.platform : (extBoard.platform && typeof extBoard.platform === "object" ? extBoard.platform : {})),
      addon: extBoard.platform.addon,
    }
    : board.platform;
  return {
    ...board,
    metadata: nextMeta,
    ...(nextPlatform ? { platform: nextPlatform } : {}),
  };
}

async function loadCanonicalBoardsFromStorage() {
  await builtinAddons.ensureDiscovered();
  await platformExtensionHost.ensureDiscovered?.();
  await mkdir(BOARD_STORAGE_DIR, { recursive: true });
  const entries = await readdir(BOARD_STORAGE_DIR, { withFileTypes: true });
  const catalogBoards = [];
  const seenIds = new Set();

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json") || entry.name.startsWith(".")) {
      continue;
    }
    const filePath = path.join(BOARD_STORAGE_DIR, entry.name);
    try {
      const raw = await readFile(filePath, "utf8");
      const payload = JSON.parse(raw);
      const rawBoard = payload?.board ?? payload;
      if (isOrphanedAddonOverride(rawBoard)) {
        continue;
      }
      const normalized = normalizeBoardDefinition(rawBoard, {
        source: "catalog-storage",
        allowEmptyRoomCatalog: true,
      });
      if (!normalized.ok) {
        continue;
      }
      catalogBoards.push(mergeAddonMetadataIntoStoredBoard(normalized.board));
      seenIds.add(normalized.board.boardId);
    } catch {
      continue;
    }
  }

  for (const builtinBoard of builtinAddons.getBoards()) {
    if (!builtinBoard?.boardId || seenIds.has(builtinBoard.boardId)) continue;
    const normalized = normalizeBoardDefinition(builtinBoard, {
      source: "builtin-addon",
      allowEmptyRoomCatalog: true,
    });
    if (!normalized.ok) continue;
    normalized.board.metadata = {
      ...(normalized.board.metadata ?? {}),
      builtin: true,
      ...(builtinBoard.metadata?.builtinAddonId ? { builtinAddonId: builtinBoard.metadata.builtinAddonId } : {}),
    };
    catalogBoards.push(normalized.board);
    seenIds.add(normalized.board.boardId);
  }

  for (const extBoard of platformExtensionHost.getEditableExtensionBoards?.() || []) {
    if (!extBoard?.boardId || seenIds.has(extBoard.boardId)) continue;
    const normalized = normalizeBoardDefinition(extBoard, {
      source: extBoard.metadata?.builtin ? "builtin-addon" : "addon",
      allowEmptyRoomCatalog: true,
    });
    if (!normalized.ok) continue;
    catalogBoards.push(mergeAddonMetadataIntoStoredBoard(normalized.board));
    seenIds.add(normalized.board.boardId);
  }

  catalogBoards.sort((a, b) => a.boardId.localeCompare(b.boardId));
  return catalogBoards;
}

function enrichAddonBoardWithPlatformState(board) {
  if (!board || typeof board !== "object" || !board.boardId) return board;
  const savedCfg = platformService?.getConfigOverride?.(board.boardId) ?? null;
  if (!savedCfg || typeof savedCfg !== "object") return board;
  const snapSrc = savedCfg.surface?.snapshotSrc;
  const aspectRatio = Number(savedCfg.surface?.tableShape?.aspectRatio);
  const nextMeta = { ...(board.metadata ?? {}) };
  if (typeof snapSrc === "string" && snapSrc.startsWith("/config/boards/assets/")) {
    nextMeta.imageSrc = snapSrc;
  }
  if (Number.isFinite(aspectRatio) && aspectRatio > 0.25 && aspectRatio < 4.5 && nextMeta.imageWidth) {
    nextMeta.imageHeight = Math.max(100, Math.round(nextMeta.imageWidth / aspectRatio));
  }
  return {
    ...board,
    metadata: nextMeta,
    platform: {
      ...(board.platform ?? {}),
      ...(savedCfg.physicalSize ? { physicalSize: savedCfg.physicalSize } : {}),
      ...(savedCfg.surface ? { surface: { ...(board.platform?.surface ?? {}), ...savedCfg.surface } } : {}),
    },
  };
}

// All built-in and community boards come from builtin-addons/, extensions/, and user config/boards/.
async function loadBoardCatalog() {
  await builtinAddons.ensureDiscovered();
  await platformExtensionHost.ensureDiscovered?.();
  const storedBoards = await loadCanonicalBoardsFromStorage();
  const storedIds = new Set(storedBoards.map(b => b.boardId));
  const addonBoards = (platformExtensionHost.getExtensionBoards?.() || [])
    .filter(b => b?.boardId && !storedIds.has(b.boardId))
    .map(enrichAddonBoardWithPlatformState);
  const boards = [
    ...storedBoards.sort((a, b) => {
      const aWargame = a.platform?.gameCategory === "wargame" ? 1 : 0;
      const bWargame = b.platform?.gameCategory === "wargame" ? 1 : 0;
      if (aWargame !== bWargame) return aWargame - bWargame;
      return a.boardId.localeCompare(b.boardId);
    }),
    ...addonBoards.sort((a, b) => a.boardId.localeCompare(b.boardId)),
  ];
  const runtimeBoards = await Promise.all(
    boards.map(async (board) => {
      const dims = await _resolveBoardImageDimensions(board.metadata.imageSrc);
      const rt = toRuntimeBoard(board, dims);
      if (isBuiltinBoardId(board.boardId)) rt.builtin = true;
      if (board.metadata?.exportable === false) rt.exportable = false;
      return rt;
    }),
  );
  return {
    schema: BOARD_CATALOG_SCHEMA,
    generatedAt: new Date().toISOString(),
    boardCount: boards.length,
    boards,
    runtimeBoards,
  };
}

// Phase 26: synthesize the runtime-side boardProfiles map by
// reading every config/boards/<id>.json and projecting each into
// just the live-state fields. Used to keep the GET /api/global-
// defaults response shape stable for existing clients.
async function synthesizeBoardProfiles() {
  const storedBoards = await loadCanonicalBoardsFromStorage();
  const profiles = {};
  for (const board of storedBoards) {
    profiles[board.boardId] = extractProfileFromUnifiedBoard(board);
  }
  return profiles;
}

// Phase 26: write a single board's live-state fields back into
// its config/boards/<id>.json, preserving the static fields (and
// any extras the caller didn't touch). Caller passes the
// per-board slice of the incoming boardProfiles payload.
async function persistBoardProfileToBoardFile(boardId, profile) {
  const safeFileName = sanitizeBoardFileName(boardId);
  if (!safeFileName) return false;
  const filePath = path.join(BOARD_STORAGE_DIR, `${safeFileName}.json`);
  let outer;
  try {
    const raw = await readFile(filePath, "utf8");
    outer = JSON.parse(raw);
  } catch {
    await builtinAddons.ensureDiscovered();
    await platformExtensionHost.ensureDiscovered?.();
    let seedBoard = builtinAddons.getBoard(boardId);
    if (!seedBoard) {
      const extBoard = platformExtensionHost.getExtensionBoard?.(boardId);
      if (extBoard?.platform?.addon?.board?.editable) {
        seedBoard = structuredClone(extBoard);
        seedBoard.metadata = {
          ...(seedBoard.metadata ?? {}),
          source: "addon",
          ...(extBoard.metadata?.addonId ? { addonId: extBoard.metadata.addonId } : {}),
        };
        if (seedBoard.platform?.addon) {
          delete seedBoard.platform.addon;
          if (Object.keys(seedBoard.platform).length === 0) delete seedBoard.platform;
        }
      }
    }
    if (!seedBoard) return false;
    await mkdir(BOARD_STORAGE_DIR, { recursive: true });
    outer = {
      schema: "tt-beamer.board-import.v1",
      importedAt: new Date().toISOString(),
      board: seedBoard,
    };
  }
  const inner = outer && typeof outer === "object" ? (outer.board ?? outer) : null;
  if (!inner || typeof inner !== "object") return false;
  const previousEvents = cameraAnimationEvents(inner);

  // Apply incoming profile fields. Profile owns roomCatalog +
  // roomClusters because the runtime is the canonical source for
  // user-edited geometry.
  if (profile && typeof profile === "object") {
    if (Array.isArray(profile.roomCatalog)) inner.roomCatalog = profile.roomCatalog;
    if (Array.isArray(profile.roomClusters)) inner.roomClusters = profile.roomClusters;
    for (const field of BOARD_PROFILE_FIELDS) {
      if (profile[field] !== undefined) {
        inner[field] = field === "shipAmbience"
          ? normalizeShipAmbience(profile[field])
          : field === "platform"
            ? normalizePlatformConfig(profile[field])
            : platformExtensionHost?.normalizeBoardField
              ? platformExtensionHost.normalizeBoardField(field, profile[field], boardId)
              : profile[field];
      }
    }
  }

  if (outer.board) {
    outer.board = inner;
  } else {
    outer = inner;
  }
  await writeFile(filePath, `${JSON.stringify(outer, null, 2)}\n`, "utf8");
  configuredBoardCache.delete(safeFileName);
  const updatedEvents = cameraAnimationEvents(inner);
  if (boardId === liveSessionState.snapshot?.selectedBoard && JSON.stringify(previousEvents) !== JSON.stringify(updatedEvents)) {
    cameraAutomation.reset();
    const updatedRules = new Map(updatedEvents.map(({ scope, definition, rule }) => [
      JSON.stringify([scope, definition.id]), JSON.stringify(rule),
    ]));
    const previousRules = new Map(previousEvents.map(({ scope, definition, rule }) => [
      JSON.stringify([scope, definition.id]), JSON.stringify(rule),
    ]));
    for (const animation of liveSessionState.snapshot.runtime?.runningAnimations ?? []) {
      const key = animation.cameraEventKey;
      if (animation.boardId !== boardId || !key || previousRules.get(key) === updatedRules.get(key) ||
          (!animation.suppressOthers && updatedRules.has(key))) continue;
      const [scope] = JSON.parse(key);
      const payload = { action: "expire-event", boardId, scope, animationId: animation.id };
      cameraAnimationCommands.add(payload);
      await acceptCommandMutation({ mutationType: "camera-animation", role: "camera-observer", payload });
    }
  }
  return true;
}

async function listResourceFilesRecursive(baseDir, relativeDir = "") {
  const absoluteDir = path.join(baseDir, relativeDir);
  let entries = [];
  try {
    entries = await readdir(absoluteDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    const nextRelative = relativeDir ? path.join(relativeDir, entry.name) : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await listResourceFilesRecursive(baseDir, nextRelative)));
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }
    files.push(`/${path.posix.join("resources", ...nextRelative.split(path.sep))}`);
  }
  return files;
}

async function loadResourceAssetCatalog() {
  await builtinAddons.ensureDiscovered();
  await platformExtensionHost.ensureDiscovered?.();
  const files = Array.from(new Set([
    ...(await listResourceFilesRecursive(RESOURCES_DIR)),
    ...builtinAddons.listResourcePaths(),
    ...(platformExtensionHost.listAddonResourcePaths?.() || []),
  ]));
  files.sort((a, b) => a.localeCompare(b));
  // Phase 28 B5 — flat hashByPath map for client cache-busting.
  const manifest = runtimeAssetManifest || (await loadAssetManifest());
  const hashByPath = {};
  for (const [url, entry] of Object.entries(manifest.hashByPath || {})) {
    if (entry && typeof entry.hash === "string") {
      hashByPath[url] = entry.hash;
    }
  }
  return {
    schema: "tt-beamer.resources.v1",
    generatedAt: new Date().toISOString(),
    count: files.length,
    files,
    hashByPath,
  };
}

const ANIMATION_RESOURCE_CONFIG = {
  folder: "animations",
  absoluteDir: path.join(RESOURCES_DIR, "animations"),
  maxBytes: 50 * 1024 * 1024,
  extensions: new Set(["gif", "mp4"]),
};
const SOUND_RESOURCE_CONFIG = {
  folder: "sounds",
  absoluteDir: path.join(RESOURCES_DIR, "sounds"),
  maxBytes: 20 * 1024 * 1024,
  extensions: new Set(["mp3", "wav", "ogg", "m4a"]),
};

// ============================================================================
// Phase 28 B5 — asset manifest infrastructure.
//
// The manifest is a single JSON file at config/asset-manifest.json holding a
// flat hashByPath map. Each entry stores `{ hash, size, mtime }` where `hash`
// is a sha256(bytes).digest("hex").substring(0, 12) cache-busting token (NOT
// a security/integrity control — purely a URL cache-busting suffix). Clients
// build `?v=<hash>` URL suffixes which invalidate (a) the browser HTTP cache,
// (b) the path-keyed in-memory `Image`/`HTMLVideoElement` Maps in the render
// layer, all in one stroke because the URL string IS the cache key.
// ============================================================================

let runtimeAssetManifest = null;

async function loadAssetManifest() {
  try {
    const raw = await readFile(ASSET_MANIFEST_PATH, "utf8");
    const parsed = JSON.parse(raw);
    if (
      parsed?.schema !== ASSET_MANIFEST_SCHEMA
      || !parsed.hashByPath
      || typeof parsed.hashByPath !== "object"
    ) {
      return {
        schema: ASSET_MANIFEST_SCHEMA,
        generatedAt: new Date().toISOString(),
        hashByPath: {},
      };
    }
    return parsed;
  } catch (error) {
    if (error?.code === "ENOENT") {
      return {
        schema: ASSET_MANIFEST_SCHEMA,
        generatedAt: new Date().toISOString(),
        hashByPath: {},
      };
    }
    console.warn("[asset-manifest] load failed:", error?.message || error);
    return {
      schema: ASSET_MANIFEST_SCHEMA,
      generatedAt: new Date().toISOString(),
      hashByPath: {},
    };
  }
}

async function saveAssetManifest(manifest) {
  manifest.schema = ASSET_MANIFEST_SCHEMA;
  manifest.generatedAt = new Date().toISOString();
  await mkdir(path.dirname(ASSET_MANIFEST_PATH), { recursive: true });
  await writeFile(
    ASSET_MANIFEST_PATH,
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
}

function computeAssetHash(buffer) {
  // D-12: sha256[:12] — cache-busting token only, NOT for content authentication.
  return createHash("sha256").update(buffer).digest("hex").substring(0, 12);
}

async function synthesizeAssetManifestFromDisk(existing = null) {
  const priorMap = existing?.hashByPath && typeof existing.hashByPath === "object"
    ? existing.hashByPath
    : {};
  const manifest = {
    schema: ASSET_MANIFEST_SCHEMA,
    generatedAt: new Date().toISOString(),
    hashByPath: {},
  };
  async function hashOrReuse(url, filePath) {
    const fileStat = await stat(filePath);
    const mtimeIso = fileStat.mtime.toISOString();
    const prior = priorMap[url];
    if (prior && typeof prior.hash === "string" && prior.size === fileStat.size && prior.mtime === mtimeIso) {
      return { hash: prior.hash, size: prior.size, mtime: prior.mtime };
    }
    const buf = await readFile(filePath);
    return { hash: computeAssetHash(buf), size: buf.length, mtime: mtimeIso };
  }
  for (const config of [ANIMATION_RESOURCE_CONFIG, SOUND_RESOURCE_CONFIG]) {
    let entries = [];
    try {
      entries = await readdir(config.absoluteDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const filename = entry.name;
      const ext = path.extname(filename).replace(/^\./, "").toLowerCase();
      if (!config.extensions.has(ext)) continue;
      const absolute = path.join(config.absoluteDir, filename);
      try {
        const url = `/resources/${config.folder}/${filename}`;
        manifest.hashByPath[url] = await hashOrReuse(url, absolute);
      } catch (err) {
        console.warn(
          `[asset-manifest] failed to hash ${absolute}:`,
          err?.message || err,
        );
      }
    }
  }
  // Include built-in and extension add-on animation & sound assets in the manifest
  await builtinAddons.ensureDiscovered();
  await platformExtensionHost.ensureDiscovered?.();
  const addonResourceUrls = [
    ...builtinAddons.listResourcePaths().map(url => [url, builtinAddons.resolveAssetFile(url)]),
    ...(platformExtensionHost.listAddonAssetEntries?.() || []).filter(([url]) => url.startsWith("/resources/")),
  ];
  for (const [url, entry] of addonResourceUrls) {
    if (!entry?.filePath || manifest.hashByPath[url]) continue;
    const isAnim = url.startsWith("/resources/animations/");
    const isSound = url.startsWith("/resources/sounds/");
    if (!isAnim && !isSound) continue;
    const cfg = isAnim ? ANIMATION_RESOURCE_CONFIG : SOUND_RESOURCE_CONFIG;
    const ext = path.extname(url).replace(/^\./, "").toLowerCase();
    if (!cfg.extensions.has(ext)) continue;
    try {
      manifest.hashByPath[url] = await hashOrReuse(url, entry.filePath);
    } catch { /* ignore unreadable add-on resource */ }
  }
  return manifest;
}

async function ensureAssetManifestOnBoot() {
  const existing = await loadAssetManifest();
  const synthesized = await synthesizeAssetManifestFromDisk(existing);
  // Preserve existing mtime where the hash matches (avoid touching mtime on
  // every boot just because the file was re-stat'd). Idempotent: re-running
  // yields identical output as long as the bytes on disk are unchanged.
  for (const [url, entry] of Object.entries(synthesized.hashByPath)) {
    const prior = existing.hashByPath?.[url];
    if (prior && prior.hash === entry.hash && prior.mtime) {
      entry.mtime = prior.mtime;
    }
  }
  await saveAssetManifest(synthesized);
  runtimeAssetManifest = synthesized;
  console.log(
    `[asset-manifest] ready (${Object.keys(synthesized.hashByPath).length} entries)`,
  );
}

function sanitizeResourceFilename(raw, config) {
  const cleaned = String(raw ?? "")
    .replace(/\\/g, "/")
    .split("/").pop()
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!cleaned) return null;
  const ext = path.extname(cleaned).replace(/^\./, "");
  if (!config.extensions.has(ext)) return null;
  const stem = path.basename(cleaned, `.${ext}`);
  if (!stem) return null;
  return `${stem}.${ext}`;
}

function resolveResourcePath(filename, config) {
  const safe = sanitizeResourceFilename(filename, config);
  if (!safe) return null;
  const resolved = path.join(config.absoluteDir, safe);
  if (!resolved.startsWith(config.absoluteDir + path.sep)) return null;
  return { absolute: resolved, filename: safe, url: `/resources/${config.folder}/${safe}` };
}

async function handleResourceUpload(req, res, config) {
  const requestUrl = new URL(req.url || `/api/resources/${config.folder}`, "http://localhost");
  const rawName = requestUrl.searchParams.get("filename");
  const target = resolveResourcePath(rawName, config);
  if (!target) {
    const allow = Array.from(config.extensions).map((e) => `.${e}`).join(", ");
    sendJson(res, 400, { ok: false, error: `invalid filename; allowed extensions: ${allow}` });
    return;
  }
  const chunks = [];
  let totalSize = 0;
  try {
    for await (const chunk of req) {
      totalSize += chunk.length;
      if (totalSize > config.maxBytes) {
        sendJson(res, 413, { ok: false, error: "payload too large" });
        return;
      }
      chunks.push(chunk);
    }
  } catch {
    sendJson(res, 400, { ok: false, error: "upload stream error" });
    return;
  }
  if (totalSize === 0) {
    sendJson(res, 400, { ok: false, error: "empty payload" });
    return;
  }
  // Phase 28 B5 — compute cache-busting hash + persist manifest + broadcast.
  const buffer = Buffer.concat(chunks);
  const hash = computeAssetHash(buffer);
  try {
    await mkdir(config.absoluteDir, { recursive: true });
    await writeFile(target.absolute, buffer);
  } catch {
    sendJson(res, 500, { ok: false, error: "write failed" });
    return;
  }
  // Manifest update + broadcast — failures here MUST NOT fail the upload (the
  // file is already on disk). The manifest will be lazy-rebuilt on next boot.
  try {
    const manifest = await loadAssetManifest();
    manifest.hashByPath[target.url] = {
      hash,
      size: buffer.length,
      mtime: new Date().toISOString(),
    };
    await saveAssetManifest(manifest);
    runtimeAssetManifest = manifest;
    try {
      broadcastLiveSession("global-config-update", {
        target: "config/asset-manifest.json",
        savedAt: manifest.generatedAt,
        source: "asset-upload",
        assetPath: target.url,
      });
    } catch (broadcastErr) {
      console.warn(
        "[asset-manifest] broadcast failed:",
        broadcastErr?.message || broadcastErr,
      );
    }
  } catch (manifestErr) {
    console.warn(
      "[asset-manifest] update on upload failed:",
      manifestErr?.message || manifestErr,
    );
  }
  sendJson(res, 200, { ok: true, path: target.url, filename: target.filename, hash });
}

async function handleResourceDelete(req, res, config) {
  const requestUrl = new URL(req.url || `/api/resources/${config.folder}`, "http://localhost");
  const rawPath = requestUrl.searchParams.get("path") || requestUrl.searchParams.get("filename");
  const prefixRegex = new RegExp(`^resources\\/${config.folder}\\/`);
  const candidate = String(rawPath || "").replace(/^\/+/, "").replace(prefixRegex, "");
  const target = resolveResourcePath(candidate, config);
  if (!target) {
    sendJson(res, 400, { ok: false, error: "invalid path" });
    return;
  }
  try {
    await unlink(target.absolute);
  } catch (error) {
    if (error?.code === "ENOENT") {
      sendJson(res, 404, { ok: false, error: "file not found" });
      return;
    }
    sendJson(res, 500, { ok: false, error: "delete failed" });
    return;
  }
  // Phase 28 B5 — drop manifest entry + broadcast. Same fail-soft semantics as
  // the upload path: file is already removed, manifest will heal on next boot.
  try {
    const manifest = await loadAssetManifest();
    delete manifest.hashByPath[target.url];
    await saveAssetManifest(manifest);
    runtimeAssetManifest = manifest;
    try {
      broadcastLiveSession("global-config-update", {
        target: "config/asset-manifest.json",
        savedAt: manifest.generatedAt,
        source: "asset-delete",
        assetPath: target.url,
      });
    } catch (broadcastErr) {
      console.warn(
        "[asset-manifest] broadcast failed:",
        broadcastErr?.message || broadcastErr,
      );
    }
  } catch (manifestErr) {
    console.warn(
      "[asset-manifest] update on delete failed:",
      manifestErr?.message || manifestErr,
    );
  }
  sendJson(res, 200, { ok: true, path: target.url });
}

const handleAnimationResourceUpload = (req, res) => handleResourceUpload(req, res, ANIMATION_RESOURCE_CONFIG);
const handleAnimationResourceDelete = (req, res) => handleResourceDelete(req, res, ANIMATION_RESOURCE_CONFIG);
const handleSoundResourceUpload = (req, res) => handleResourceUpload(req, res, SOUND_RESOURCE_CONFIG);
const handleSoundResourceDelete = (req, res) => handleResourceDelete(req, res, SOUND_RESOURCE_CONFIG);

const IMAGE_IMPORT_ALLOWED_MIME_TO_EXT = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};
const IMAGE_IMPORT_ALLOWED_EXTENSIONS = new Set(["jpg", "jpeg", "png", "webp"]);
const IMAGE_IMPORT_MAX_BYTES = 10 * 1024 * 1024;

function parseMultipartBoundary(contentType = "") {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(contentType));
  const rawBoundary = (match?.[1] ?? match?.[2] ?? "").trim();
  return rawBoundary || null;
}

function parseContentDispositionParams(headerValue = "") {
  const params = {};
  const parts = String(headerValue).split(";").map((entry) => entry.trim());
  for (const part of parts.slice(1)) {
    const [rawKey, ...rest] = part.split("=");
    const key = String(rawKey || "").trim().toLowerCase();
    const rawValue = rest.join("=").trim();
    if (!key) {
      continue;
    }
    params[key] = rawValue.replace(/^"|"$/g, "");
  }
  return params;
}

async function parseMultipartFormData(req, { maxBytes = IMAGE_IMPORT_MAX_BYTES } = {}) {
  const contentType = String(req.headers["content-type"] || "");
  const boundary = parseMultipartBoundary(contentType);
  if (!boundary) {
    throw Object.assign(new Error("missing multipart boundary"), { code: "IMPORT_MULTIPART_BOUNDARY_MISSING" });
  }

  const chunks = [];
  let totalSize = 0;
  for await (const chunk of req) {
    totalSize += chunk.length;
    if (totalSize > maxBytes) {
      throw Object.assign(new Error("multipart payload too large"), { code: "IMPORT_PAYLOAD_TOO_LARGE" });
    }
    chunks.push(chunk);
  }

  const raw = Buffer.concat(chunks).toString("binary");
  const marker = `--${boundary}`;
  const segments = raw.split(marker);
  const parts = [];

  for (let segment of segments) {
    if (!segment || segment === "--" || segment === "--\r\n") {
      continue;
    }
    if (segment.startsWith("\r\n")) {
      segment = segment.slice(2);
    }
    if (segment.endsWith("\r\n")) {
      segment = segment.slice(0, -2);
    }
    if (segment.endsWith("--")) {
      segment = segment.slice(0, -2);
    }
    const separatorIndex = segment.indexOf("\r\n\r\n");
    if (separatorIndex < 0) {
      continue;
    }
    const headerBlock = segment.slice(0, separatorIndex);
    const bodyBinary = segment.slice(separatorIndex + 4);
    const headers = {};
    for (const line of headerBlock.split("\r\n")) {
      const colonIndex = line.indexOf(":");
      if (colonIndex <= 0) {
        continue;
      }
      const key = line.slice(0, colonIndex).trim().toLowerCase();
      const value = line.slice(colonIndex + 1).trim();
      headers[key] = value;
    }
    const disposition = parseContentDispositionParams(headers["content-disposition"] || "");
    const part = {
      headers,
      name: disposition.name || null,
      filename: disposition.filename || null,
      contentType: String(headers["content-type"] || "").toLowerCase(),
      data: Buffer.from(bodyBinary, "binary"),
    };
    parts.push(part);
  }

  return parts;
}

function resolveImageImportExtension(filePart) {
  const mimeExt = IMAGE_IMPORT_ALLOWED_MIME_TO_EXT[filePart.contentType] ?? null;
  if (mimeExt) {
    return mimeExt;
  }
  const filename = String(filePart.filename || "").toLowerCase();
  const ext = path.extname(filename).replace(/^\./, "");
  if (IMAGE_IMPORT_ALLOWED_EXTENSIONS.has(ext)) {
    return ext === "jpeg" ? "jpg" : ext;
  }
  return null;
}

async function handleImageBoardImport(req, res) {
  let parts;
  try {
    parts = await parseMultipartFormData(req, { maxBytes: IMAGE_IMPORT_MAX_BYTES });
  } catch (error) {
    const code = String(error?.code || "");
    if (code === "IMPORT_PAYLOAD_TOO_LARGE") {
      sendJson(res, 413, { error: "payload too large", code });
      return;
    }
    sendJson(res, 400, { error: "invalid multipart payload", code: code || "IMPORT_MULTIPART_INVALID" });
    return;
  }

  const textFieldMap = new Map();
  let imagePart = null;
  for (const part of parts) {
    if (part.filename && part.name === "image" && !imagePart) {
      imagePart = part;
      continue;
    }
    if (part.name && !part.filename) {
      textFieldMap.set(part.name, part.data.toString("utf8").trim());
    }
  }

  if (!imagePart) {
    sendJson(res, 400, {
      error: "missing image file field 'image'",
      code: "IMPORT_IMAGE_MISSING_FILE",
    });
    return;
  }

  if (!imagePart.data || imagePart.data.length === 0) {
    sendJson(res, 400, {
      error: "uploaded image is empty",
      code: "IMPORT_IMAGE_EMPTY",
    });
    return;
  }

  const extension = resolveImageImportExtension(imagePart);
  if (!extension) {
    sendJson(res, 400, {
      error: "unsupported image type; allowed: jpg, jpeg, png, webp",
      code: "IMPORT_IMAGE_INVALID_TYPE",
    });
    return;
  }

  const requestedBoardId = String(textFieldMap.get("boardId") || "").trim();
  const requestedBoardName = String(textFieldMap.get("boardName") || textFieldMap.get("name") || "").trim();
  const filenameStem = path.basename(String(imagePart.filename || "upload"), path.extname(String(imagePart.filename || "upload")));
  // Phase 15-4: prefer boardName -> filenameStem -> timestamp when no
  // explicit boardId is supplied. The client no longer exposes a
  // boardId text input; the server derives + conflict-resolves.
  const boardIdSeed = requestedBoardId
    || requestedBoardName
    || filenameStem
    || `board-${Date.now().toString(36)}`;
  const baseSafeBoardId = sanitizeBoardFileName(boardIdSeed);
  if (!baseSafeBoardId) {
    sendJson(res, 400, {
      error: "boardId is invalid after normalization",
      code: "IMPORT_INVALID_BOARD_ID",
    });
    return;
  }

  await mkdir(BOARD_STORAGE_DIR, { recursive: true });
  await mkdir(BOARD_ASSETS_DIR, { recursive: true });

  // Phase 15-4: auto-resolve conflicts with a -2 / -3 / ... suffix so
  // the user never needs to type an ID themselves. If the user DID
  // provide an explicit boardId we still respect it exactly and
  // return 409 on collision (caller opted into their own naming).
  let safeBoardId = baseSafeBoardId;
  let boardJsonPath = path.join(BOARD_STORAGE_DIR, `${safeBoardId}.json`);
  if (requestedBoardId) {
    if (isBuiltinBoardId(safeBoardId)) {
      sendJson(res, 409, {
        error: "boardId conflicts with a built-in board",
        code: "IMPORT_BOARD_ID_CONFLICT",
        boardId: safeBoardId,
      });
      return;
    }
    try {
      await stat(boardJsonPath);
      sendJson(res, 409, {
        error: "board import already exists",
        code: "IMPORT_ALREADY_EXISTS",
        boardId: safeBoardId,
      });
      return;
    } catch {
      // proceed
    }
  } else {
    let suffix = 2;
    while (isBuiltinBoardId(safeBoardId) || await pathExists(boardJsonPath)) {
      safeBoardId = `${baseSafeBoardId}-${suffix}`;
      boardJsonPath = path.join(BOARD_STORAGE_DIR, `${safeBoardId}.json`);
      suffix += 1;
      if (suffix > 500) {
        sendJson(res, 500, {
          error: "could not find a free boardId after 500 attempts",
          code: "IMPORT_BOARD_ID_EXHAUSTED",
          boardId: baseSafeBoardId,
        });
        return;
      }
    }
  }

  const imageFileName = `${safeBoardId}-${Date.now().toString(36)}.${extension}`;
  const imageFilePath = path.join(BOARD_ASSETS_DIR, imageFileName);
  await writeFile(imageFilePath, imagePart.data);

  const imageSrc = `/config/boards/assets/${imageFileName}`;
  // Phase 26: image-imported boards start completely empty —
  // including the FX libraries. Explicit empty arrays are written
  // (rather than omitting the fields) so the client's normalizers
  // respect them as "intentionally empty" instead of falling back
  // to factory defaults. The user populates the new board via the
  // animation editor's "copy from another board" feature.
  const normalized = normalizeBoardDefinition({
    boardId: safeBoardId,
    metadata: {
      name: requestedBoardName || safeBoardId,
      imageSrc,
    },
    roomCatalog: [],
    roomClusters: [],
    insideFx: { animations: [] },
    outsideFx: { enabled: false, animations: [] },
    roomFx: { animations: [] },
  }, {
    source: "catalog-image",
    allowEmptyRoomCatalog: true,
  });
  if (!normalized.ok) {
    sendJson(res, 400, {
      error: "board image import validation failed",
      code: "IMPORT_IMAGE_VALIDATION_FAILED",
      issues: normalized.issues,
    });
    return;
  }

  const payload = {
    schema: BOARD_IMPORT_SCHEMA,
    importedAt: new Date().toISOString(),
    board: normalized.board,
  };
  await writeFile(boardJsonPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  const catalog = await loadBoardCatalog();
  sendJson(res, 201, {
    ok: true,
    code: "IMPORT_IMAGE_OK",
    boardId: safeBoardId,
    board: normalized.board,
    imagePath: `config/boards/assets/${imageFileName}`,
    targetPath: `config/boards/${safeBoardId}.json`,
    boardCount: catalog.boardCount,
    catalogGeneratedAt: catalog.generatedAt,
  });
}

async function handleBoardImport(req, res) {
  const contentType = String(req.headers["content-type"] || "").toLowerCase();
  if (contentType.startsWith("multipart/form-data")) {
    await handleImageBoardImport(req, res);
    return;
  }
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
    if (chunks.reduce((size, item) => size + item.length, 0) > 5 * 1024 * 1024) {
      sendJson(res, 413, { error: "payload too large", code: "IMPORT_PAYLOAD_TOO_LARGE" });
      return;
    }
  }

  const raw = Buffer.concat(chunks).toString("utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    sendJson(res, 400, { error: "invalid JSON payload", code: "IMPORT_INVALID_JSON" });
    return;
  }

  const incomingBoard = parsed?.board ?? parsed;
  const normalized = normalizeBoardDefinition(incomingBoard, { source: "catalog-import" });
  if (!normalized.ok) {
    sendJson(res, 400, {
      error: "board import validation failed",
      code: "IMPORT_VALIDATION_FAILED",
      issues: normalized.issues,
    });
    return;
  }

  const board = normalized.board;
  if (isBuiltinBoardId(board.boardId)) {
    sendJson(res, 409, {
      error: "boardId conflicts with a built-in board",
      code: "IMPORT_BOARD_ID_CONFLICT",
      boardId: board.boardId,
    });
    return;
  }

  const safeFileName = sanitizeBoardFileName(board.boardId);
  if (!safeFileName) {
    sendJson(res, 400, {
      error: "boardId produced an invalid file name",
      code: "IMPORT_INVALID_BOARD_ID",
    });
    return;
  }

  await mkdir(BOARD_STORAGE_DIR, { recursive: true });
  const targetPath = path.join(BOARD_STORAGE_DIR, `${safeFileName}.json`);
  try {
    await stat(targetPath);
    sendJson(res, 409, {
      error: "board import already exists",
      code: "IMPORT_ALREADY_EXISTS",
      boardId: board.boardId,
    });
    return;
  } catch {
    // proceed
  }

  const payload = {
    schema: BOARD_IMPORT_SCHEMA,
    importedAt: new Date().toISOString(),
    board,
  };
  await writeFile(targetPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");

  const catalog = await loadBoardCatalog();
  sendJson(res, 201, {
    ok: true,
    code: "IMPORT_OK",
    boardId: board.boardId,
    targetPath: `config/boards/${safeFileName}.json`,
    board,
    catalogGeneratedAt: catalog.generatedAt,
    boardCount: catalog.boardCount,
  });
}

async function handleBoardDelete(req, res) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
    if (chunks.reduce((size, item) => size + item.length, 0) > 64 * 1024) {
      sendJson(res, 413, { error: "payload too large", code: "DELETE_PAYLOAD_TOO_LARGE" });
      return;
    }
  }
  let parsed = {};
  if (chunks.length > 0) {
    const raw = Buffer.concat(chunks).toString("utf8");
    if (raw.trim()) {
      try {
        parsed = JSON.parse(raw);
      } catch {
        sendJson(res, 400, { error: "invalid JSON payload", code: "DELETE_INVALID_JSON" });
        return;
      }
    }
  }
  const boardId = String(parsed?.boardId || "").trim();
  if (!boardId) {
    sendJson(res, 400, { error: "boardId required", code: "DELETE_BOARD_ID_REQUIRED" });
    return;
  }
  if (isBuiltinBoardId(boardId)) {
    sendJson(res, 409, { error: "cannot delete a built-in board", code: "DELETE_BUILTIN_FORBIDDEN", boardId });
    return;
  }
  if (platformExtensionHost.getExtensionBoard?.(boardId)) {
    sendJson(res, 409, { error: "Remove this add-on board under Settings -> Add-ons.", code: "DELETE_ADDON_FORBIDDEN", boardId });
    return;
  }
  const safeFileName = sanitizeBoardFileName(boardId);
  if (!safeFileName) {
    sendJson(res, 400, { error: "invalid boardId", code: "DELETE_INVALID_BOARD_ID" });
    return;
  }
  const targetPath = path.join(BOARD_STORAGE_DIR, `${safeFileName}.json`);
  try {
    await stat(targetPath);
  } catch {
    sendJson(res, 404, { error: "board not found", code: "DELETE_NOT_FOUND", boardId });
    return;
  }
  // Read the board to find its image asset (if any) so we can clean
  // up the orphan image file too. Best-effort — proceeds even if
  // metadata is missing or malformed.
  const imageAssetPaths = new Set();
  try {
    const raw = await readFile(targetPath, "utf8");
    const parsedBoard = JSON.parse(raw);
    const addonPkgId = typeof parsedBoard?.addonPackageId === "string" ? parsedBoard.addonPackageId.trim() : "";
    if (addonPkgId && /^[a-z0-9][a-z0-9-]{0,63}$/.test(addonPkgId)) {
      const statePath = path.join(EXTENSIONS_DIR, addonPkgId, BOARD_PACKAGE_STATE_FILE);
      if (await pathExists(statePath)) {
        sendJson(res, 409, { error: "Remove this add-on board under Settings -> Add-ons.", code: "DELETE_ADDON_FORBIDDEN", boardId });
        return;
      }
    }
    const metadata = parsedBoard?.board?.metadata;
    const imageSrc = String(metadata?.imageSrc || "").trim();
    if (imageSrc.startsWith("/config/boards/assets/")) {
      imageAssetPaths.add(path.join(ROOT_DIR, imageSrc.slice(1)));
    }
    const calibrationSrc = String(metadata?.calibrationImageSrc || "").trim();
    if (calibrationSrc.startsWith(`/config/boards/assets/${safeFileName}-calibration-`)) {
      const calibrationPath = path.join(ROOT_DIR, calibrationSrc.slice(1));
      if (path.dirname(calibrationPath) === BOARD_ASSETS_DIR) imageAssetPaths.add(calibrationPath);
    }
  } catch { /* best-effort */ }
  await unlink(targetPath);
  for (const imageAssetPath of imageAssetPaths) {
    try { await unlink(imageAssetPath); } catch { /* asset already gone — fine */ }
  }

  // Phase 26: per-board live-state lives inline in the board JSON
  // we just unlinked, so no boardProfiles cascade is needed. We
  // still scrub projection-profiles since those are stored
  // separately keyed by boardId. Shared media (animation gifs/
  // mp4s under /resources/animations/) is intentionally left in
  // place — those are not board-owned.
  try {
    await editProjectionProfiles(async all => {
      if (!Object.hasOwn(all, boardId)) return;
      delete all[boardId];
      await saveProjectionProfilesRaw(all);
    });
  } catch { /* fine */ }

  const catalog = await loadBoardCatalog();
  sendJson(res, 200, {
    ok: true,
    code: "DELETE_OK",
    boardId,
    catalogGeneratedAt: catalog.generatedAt,
    boardCount: catalog.boardCount,
  });
}

function isValidPolygon(points) {
  return (
    Array.isArray(points) &&
    points.length >= 3 &&
    points.every(
      (point) =>
        Array.isArray(point) &&
        point.length >= 2 &&
        Number.isFinite(Number(point[0])) &&
        Number.isFinite(Number(point[1])),
    )
  );
}

async function handleGlobalDefaultsSave(req, res) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
    if (chunks.reduce((size, item) => size + item.length, 0) > 5 * 1024 * 1024) {
      sendJson(res, 413, { error: "payload too large" });
      return;
    }
  }

  const raw = Buffer.concat(chunks).toString("utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    sendJson(res, 400, { error: "invalid JSON payload" });
    return;
  }

  if (!parsed || typeof parsed !== "object") {
    sendJson(res, 400, { error: "payload must be an object" });
    return;
  }

  let existing = null;
  try {
    const currentRaw = await readFile(GLOBAL_DEFAULTS_PATH, "utf8");
    existing = JSON.parse(currentRaw);
  } catch {
    existing = null;
  }

  // Phase 26: per-board live state goes into config/boards/<id>.json,
  // not global-defaults.json. Split the incoming boardProfiles map
  // here and dispatch each entry to its own file.
  const incomingProfiles = parsed.boardProfiles && typeof parsed.boardProfiles === "object"
    ? parsed.boardProfiles
    : {};
  for (const boardId of Object.keys(incomingProfiles)) {
    const profile = incomingProfiles[boardId];
    if (!profile || typeof profile !== "object") continue;
    try {
      await persistBoardProfileToBoardFile(boardId, profile);
    } catch (error) {
      console.warn(`[global-defaults] persist board profile ${boardId} failed:`, error?.message || error);
    }
  }
  if (Object.hasOwn(incomingProfiles, liveSessionState.snapshot.selectedBoard)) {
    cameraAutomation.reset();
    if (cameraAutomation.status().enabled) projectionObjects.syncCamera(liveSessionState.snapshot.selectedBoard);
    const config = boardShipAmbience(readConfiguredBoard(liveSessionState.snapshot.selectedBoard));
    if (JSON.stringify(config) !== JSON.stringify(liveSessionState.snapshot.shipAmbienceConfig)) {
      mutateLiveSession({
        mutation: { type: "ship-ambience-config" },
        nextSnapshotPatch: { shipAmbienceConfig: config },
      });
    }
  }

  // Phase 58 hotfix: a per-board codec edit (Board settings) lands here via
  // the board profile's `videoCodec`. In "board" codec mode this may change
  // the active board's effective codec → restart SSR if so (idempotent: only
  // restarts when the codec actually differs from the running one).
  void maybeRestartSsrForCodec("board-profile-save");

  const incomingDiagnosticOverlay = typeof parsed.diagnosticOverlay === "boolean" ? parsed.diagnosticOverlay : null;
  const existingDiagnosticOverlay = typeof existing?.diagnosticOverlay === "boolean" ? existing.diagnosticOverlay : null;
  const diagnosticOverlay = incomingDiagnosticOverlay ?? existingDiagnosticOverlay ?? false;
  const DASHBOARD_PREVIEW_FPS = [0, 15, 20, 24, 30, 45, 60];
  const DASHBOARD_PREVIEW_PIXEL_RATIOS = [0, 1, 1.5, 2];
  const previewSource = parsed.dashboardPreview && typeof parsed.dashboardPreview === "object"
    ? parsed.dashboardPreview : existing?.dashboardPreview;
  const dashboardPreview = previewSource && typeof previewSource === "object" ? {
    maxFps: DASHBOARD_PREVIEW_FPS.includes(Number(previewSource.maxFps)) ? Number(previewSource.maxFps) : 30,
    maxPixelRatio: DASHBOARD_PREVIEW_PIXEL_RATIOS.includes(Number(previewSource.maxPixelRatio))
      ? Number(previewSource.maxPixelRatio) : 1,
  } : null;

  const next = {
    schema: "tt-beamer.global-defaults.v1",
    savedAt: new Date().toISOString(),
    source: parsed.source ?? "browser-local-state",
    audio: parsed.audio ?? { enabled: true, volume: 0.7 },
    animationSpeed: parsed.animationSpeed ?? 1,
    diagnosticOverlay,
    ...(dashboardPreview && { dashboardPreview }),
    // Phase 19-2: projection mapping corners persist across saves
    ...(parsed.projectionMapping || existing?.projectionMapping
      ? { projectionMapping: parsed.projectionMapping ?? existing?.projectionMapping }
      : {}),
    // Preserve the serverRendering block written by the separate
    // serverRendering-update mutation path. Without this preserve,
    // every saveGlobalDefaults POST (diagnosticOverlay toggle, audio
    // volume change, etc.) wipes the operator's encoder / preset /
    // resolution / fpsTarget / streamFpsCap and the Settings → System
    // → Server-side Rendering radios reset to "no value selected".
    ...(existing?.serverRendering && typeof existing.serverRendering === "object"
      ? { serverRendering: existing.serverRendering }
      : {}),
  };

  await writeFile(GLOBAL_DEFAULTS_PATH, `${JSON.stringify(next, null, 2)}\n`, "utf8");

  // Phase 13-1: broadcast a config-update notification to every connected
  // client so they refetch and apply the new global config immediately.
  // We reuse the existing live-session WebSocket fan-out.
  try {
    broadcastLiveSession("global-config-update", {
      target: "config/global-defaults.json",
      savedAt: next.savedAt,
      source: next.source,
    });
  } catch (error) {
    // Broadcast failures must not break the file write response.
    console.warn("[global-defaults] broadcast failed:", error?.message || error);
  }

  sendJson(res, 200, {
    ok: true,
    target: "config/global-defaults.json",
    savedAt: next.savedAt,
  });
}

function resolveStaticPath(urlValue, routePath) {
  return resolvePublicStaticFile(urlValue || routePath || "/", routePath, {
    rootDir: ROOT_DIR,
    battlemapsDir: BATTLEMAPS_DIR,
    boardAssetsDir: BOARD_ASSETS_DIR,
  });
}

async function handleStaticFile(req, res, routePath) {
  let resolvedEntry = resolveStaticPath(req.url, routePath);
  if (!resolvedEntry) {
    res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
    res.end("forbidden");
    return;
  }

  try {
    let fileStat = await stat(resolvedEntry.filePath).catch(async (err) => {
      if (err?.code === "ENOENT") {
        await builtinAddons.ensureDiscovered();
        await platformExtensionHost.ensureDiscovered?.();
        const fallback = builtinAddons.resolveAssetFile(routePath) ?? platformExtensionHost.resolveAddonAsset?.(routePath);
        if (fallback) {
          resolvedEntry = fallback;
          return stat(resolvedEntry.filePath);
        }
      }
      throw err;
    });
    if (!fileStat.isFile()) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      res.end("forbidden");
      return;
    }
    const resolvedPath = await verifyRealStaticPath(resolvedEntry.filePath, resolvedEntry.allowedBaseDir);
    if (!resolvedPath) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      res.end("forbidden");
      return;
    }
    const contentType = getMimeType(resolvedPath);
    // Phase-31 h15 (2026-05-06): hardware-agnostic GIF/MP4 fetch fix.
    // Resource paths get Connection: close so HTTP/1.1 clients (Chromium,
    // Pi, Firefox, curl) cannot reuse a half-broken keep-alive socket.
    // See src/server/static-resource-headers.mjs for full rationale.
    const headers = buildStaticResourceHeaders(routePath, contentType);
    if (routePath === "/output" || routePath === "/output/final" ||
        routePath.startsWith(`/${OUTPUT_RECEIVER_DIR}/`) || routePath.startsWith("/src/app/runtime/calibration/") ||
        routePath === "/src/app/runtime/ui/camera-preview.js") {
      headers["cache-control"] = "no-cache";
    }

    if (routePath === PI_LAUNCHER_ROUTE || routePath === V4L2_UPLOADER_ROUTE || routePath === WIN_LAUNCHER_ROUTE) {
      const launcher = (routePath === PI_LAUNCHER_ROUTE || routePath === V4L2_UPLOADER_ROUTE)
        ? await readPiLauncher(resolvedPath)
        : await readFile(resolvedPath);
      res.writeHead(200, { ...headers, "content-length": String(launcher.length), "cache-control": "no-cache" });
      res.end(req.method === "HEAD" ? undefined : launcher);
      return;
    }

    // Phase 39 Plan 39-2 D-01: HTTP Range request support.
    // Required so Chromium's <video> element can seek (loop-wrap in
    // runtime-outside-mp4.js#maybeWrapOutsideMp4Loop sets video.currentTime
    // and Chromium issues a Range request). Without 206 support the
    // mp4 re-buffers from byte 0 on every loop wrap.
    const rangeHeader = req.headers["range"];
    if (typeof rangeHeader === "string" && rangeHeader.toLowerCase().startsWith("bytes=")) {
      const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader);
      if (match) {
        const totalSize = fileStat.size;
        const startRaw = match[1];
        const endRaw = match[2];
        let start;
        let end;
        if (startRaw === "" && endRaw !== "") {
          // suffix length form: bytes=-N -> last N bytes
          const suffix = Number(endRaw);
          start = Math.max(0, totalSize - suffix);
          end = totalSize - 1;
        } else if (startRaw !== "" && endRaw === "") {
          // open-ended form: bytes=N-
          start = Number(startRaw);
          end = totalSize - 1;
        } else if (startRaw !== "" && endRaw !== "") {
          start = Number(startRaw);
          end = Math.min(Number(endRaw), totalSize - 1);
        } else {
          start = NaN;
          end = NaN;
        }
        if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start <= end && start < totalSize) {
          headers["accept-ranges"] = "bytes";
          headers["content-range"] = `bytes ${start}-${end}/${totalSize}`;
          headers["content-length"] = String(end - start + 1);
          res.writeHead(206, headers);
          if (req.method === "HEAD") {
            res.end();
            return;
          }
          createReadStream(resolvedPath, { start, end }).pipe(res);
          return;
        }
        // Range header was syntactically valid `bytes=N-M` but out of range
        // → 416 Range Not Satisfiable.
        res.writeHead(416, { ...headers, "content-range": `bytes */${totalSize}` });
        res.end();
        return;
      }
      // Unknown units in Range header → fall through to 200 (RFC 7233 §4.4).
    }

    // Default: full 200 response. Advertise Accept-Ranges on all responses
    // so clients know seeking is supported (additive header — does not
    // affect the Phase 31 h15 `connection: close` contract on /resources/animations/).
    headers["accept-ranges"] = "bytes";
    headers["content-length"] = String(fileStat.size);
    res.writeHead(200, headers);
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    createReadStream(resolvedPath).pipe(res);
  } catch {
    res.writeHead(404, {
      "content-type": "text/plain; charset=utf-8",
    });
    res.end("not found");
  }
}

const server = createServer(async (req, res) => {
  try {
    const routePath = normalizeRoutePath(req.url || "/");

    if (routePath === "/extensions" || routePath.startsWith("/extensions/")) {
      await platformExtensionHost.handleRequest(req, res, routePath);
      return;
    }

    if (routePath === "/api/update") {
      res.setHeader("Cache-Control", "no-store");
      const local = isLocalUpdateRequest(req);
      if (req.method === "GET") return sendJson(res, 200, releaseUpdater.status(local));
      if (req.method === "POST") {
        if (!local || req.headers.origin !== `http://${req.headers.host}` || req.headers["x-ttb-update"] !== "install") {
          return sendJson(res, 403, { error: "Install updates from the dashboard on the TT-Beamer server." });
        }
        if (!releaseUpdater.start()) return sendJson(res, 409, { error: "No update is ready to download." });
        return sendJson(res, 202, releaseUpdater.status(local));
      }
    }

    // Phase 32 D-B5: producer-readiness gate endpoint.
    // Pi receiver polls this before opening a WebRTC session to avoid the
    // cold-boot race where consume() is attempted before the SSR tab's
    // producer is up. Returns 503 until videoProducer is non-null, then 200.
    if (req.method === "GET" && routePath === "/api/ssr/ready") {
      const { status, body } = buildSsrReadyResponse(signalingState);
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
      return;
    }

    // Phase 38 W0 diagnostic — query the SSR Chromium tab's runtime grid
    // state directly via CDP. Bypasses console.log scraping (which is rate-
    // limited and buffered) so tests can deterministically verify that the
    // SSR tab's grid.points matches the latest broadcast.
    //
    // Returns 503 when CDP isn't yet attached to the SSR tab. Returns 200
    // with { grid: {srcXs, srcYs, points} } otherwise.
    if (req.method === "GET" && routePath === "/api/diag/ssr-grid") {
      const host = getActiveSsrRenderHost();
      if (!host || typeof host.evaluateInTab !== "function") {
        sendJson(res, 503, { ok: false, reason: "ssr-host-inactive" });
        return;
      }
      try {
        const result = await host.evaluateInTab(
          "(() => { const g = window.TT_BEAMER_RUNTIME_PROJECTION_GRID_STATE; "
          + "if (!g || typeof g.snapshotGridState !== 'function') return null; "
          + "return JSON.stringify(g.snapshotGridState()); })()",
        );
        if (!result?.ok) {
          sendJson(res, 503, { ok: false, reason: result?.reason || "eval-failed", detail: result });
          return;
        }
        const grid = result.value ? JSON.parse(result.value) : null;
        sendJson(res, 200, { ok: true, grid });
      } catch (err) {
        sendJson(res, 500, { ok: false, reason: "exception", detail: err?.message || String(err) });
      }
      return;
    }

    // Phase 38 W0 — JPEG screenshot of the SSR tab via CDP. Tests use this
    // to verify the mesh-warp render reflects grid mutations, end-to-end.
    // Phase 58 Wave 3: serve ffmpeg-reversed mp4. Query param `asset`
    // = URL path like "/resources/animations/snow.mp4". First call
    // synchronously encodes; subsequent calls serve from cache.
    // Used by the runtime when the operator picks Direction=Reverse
    // or playbackMode=Boomerang on a mp4-based animation.
    // Phase 58 Wave 3.7n: optional `height` query param (whitelist
    // 360/480/720) — encodes reverse + downscale in one pass for the
    // adaptive-video-quality proxy tier. Without the param the
    // behavior is unchanged (full-resolution reverse).
    if (req.method === "GET" && routePath === "/api/animation-reverse") {
      const requestUrl = new URL(req.url || "", "http://localhost");
      const assetParam = requestUrl.searchParams.get("asset") || "";
      const heightParam = requestUrl.searchParams.get("height");
      let height = 0;
      if (heightParam !== null && heightParam !== "") {
        height = Number(heightParam);
        if (!PROXY_ALLOWED_HEIGHTS.has(height)) {
          sendJson(res, 400, { ok: false, reason: "invalid-height", detail: `height must be one of ${[...PROXY_ALLOWED_HEIGHTS].join(", ")}` });
          return;
        }
      }
      try {
        const cacheFile = await getOrEncodeReverseMp4(assetParam, height);
        const cacheStat = await stat(cacheFile);
        res.writeHead(200, {
          "content-type": "video/mp4",
          "content-length": String(cacheStat.size),
          "accept-ranges": "bytes",
          "cache-control": "public, max-age=86400",
        });
        const stream = createReadStream(cacheFile);
        stream.pipe(res);
        stream.on("error", () => {
          try { res.destroy(); } catch { /* ignore */ }
        });
      } catch (err) {
        sendJson(res, 500, { ok: false, reason: "reverse-encode-failed", detail: err?.message || String(err) });
      }
      return;
    }

    // Phase 58 Wave 3.7n: downscaled "proxy" mp4 variant for adaptive
    // video quality. `asset` = URL path like
    // "/resources/animations/snow.mp4"; `height` optional (default 480,
    // whitelist 360/480/720). First call synchronously encodes
    // (ffmpeg -vf scale=-2:<h>, fps preserved, audio dropped);
    // subsequent calls serve from PROXY_CACHE_DIR. Used by the runtime
    // when the adaptive quality controller downswitches under
    // sustained framedrops.
    if (req.method === "GET" && routePath === "/api/animation-proxy") {
      const requestUrl = new URL(req.url || "", "http://localhost");
      const assetParam = requestUrl.searchParams.get("asset") || "";
      const heightParam = requestUrl.searchParams.get("height");
      let height = 480;
      if (heightParam !== null && heightParam !== "") {
        height = Number(heightParam);
        if (!PROXY_ALLOWED_HEIGHTS.has(height)) {
          sendJson(res, 400, { ok: false, reason: "invalid-height", detail: `height must be one of ${[...PROXY_ALLOWED_HEIGHTS].join(", ")}` });
          return;
        }
      }
      try {
        const cacheFile = await getOrEncodeProxyMp4(assetParam, height);
        const cacheStat = await stat(cacheFile);
        res.writeHead(200, {
          "content-type": "video/mp4",
          "content-length": String(cacheStat.size),
          "accept-ranges": "bytes",
          "cache-control": "public, max-age=86400",
        });
        const stream = createReadStream(cacheFile);
        stream.pipe(res);
        stream.on("error", () => {
          try { res.destroy(); } catch { /* ignore */ }
        });
      } catch (err) {
        sendJson(res, 500, { ok: false, reason: "proxy-encode-failed", detail: err?.message || String(err) });
      }
      return;
    }

    if (req.method === "GET" && routePath === "/api/diag/ssr-screenshot") {
      const host = getActiveSsrRenderHost();
      if (!host || typeof host.captureScreenshot !== "function") {
        sendJson(res, 503, { ok: false, reason: "ssr-host-inactive" });
        return;
      }
      try {
        const result = await host.captureScreenshot();
        if (!result?.ok) {
          sendJson(res, 503, { ok: false, reason: result?.reason || "screenshot-failed", detail: result });
          return;
        }
        res.writeHead(200, { "content-type": "image/jpeg" });
        res.end(Buffer.from(result.base64, "base64"));
      } catch (err) {
        sendJson(res, 500, { ok: false, reason: "exception", detail: err?.message || String(err) });
      }
      return;
    }

    // Phase 39 Plan 39-1: Generic CDP eval endpoint for diagnostic tests.
    // Reused by D-01 (probe <video> readyState) and D-03 (probe renderMode +
    // DOM state). Security: localhost-only OR SSR_DIAG_ENABLE=1; expr length
    // <= 2048; no newlines; no nested eval/Function patterns. See
    // 39-RESEARCH.md "Security baseline".
    //
    // Returns:
    //   200 { ok: true, value: <CDP-returnByValue result> } on success
    //   403 { ok: false, error: "forbidden" } when non-localhost without env-gate
    //   400 { ok: false, error: "invalid_expr" } when expr fails validation
    //   503 { ok: false, error: "ssr_host_not_available" } when CDP not attached
    //   500 { ok: false, error: <msg> } on host.evaluateInTab throw
    if (req.method === "GET" && routePath === "/api/diag/ssr-eval-in-tab") {
      const remote = req.socket?.remoteAddress || "";
      const isLocalhostAddr = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
      if (!isLocalhostAddr && process.env.SSR_DIAG_ENABLE !== "1") {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "forbidden" }));
        return;
      }
      const urlObj = new URL(req.url, `http://${req.headers.host || "localhost"}`);
      const expr = urlObj.searchParams.get("expr");
      if (
        typeof expr !== "string"
        || expr.length === 0
        || expr.length > 2048
        || /[\n\r]/.test(expr)
        || /eval\s*\(|Function\s*\(/.test(expr)
      ) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid_expr" }));
        return;
      }
      const host = getActiveSsrRenderHost();
      if (!host || typeof host.evaluateInTab !== "function") {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "ssr_host_not_available" }));
        return;
      }
      try {
        const result = await host.evaluateInTab(expr, { timeoutMs: 3000 });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, value: result }));
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
      }
      return;
    }

    if (req.method === "GET" && routePath === "/api/camera/status") {
      res.setHeader("Cache-Control", "no-store");
      const snap = nativeCameraUrl ? cameraReceiver.snapshot() : outputCamera.snapshot();
      sendJson(res, 200, { ...snap, outputMode: cameraPairing.getMode() });
      return;
    }

    if (routePath === "/api/calibration" && ["GET", "POST"].includes(req.method)) {
      res.setHeader("Cache-Control", "no-store");
      const query = new URL(req.url, "http://localhost").searchParams;
      const local = isLocalCameraRequest(req) && (req.method === "GET" || req.headers.origin === "http://" + req.headers.host);
      const fromOutput = outputCamera.isPairedPeer(req) && req.headers.origin === "http://" + req.headers.host;
      if (!local && (req.method !== "POST" || !fromOutput)) {
        req.resume();
        sendJson(res, 403, { error: "Open calibration on the TT-Beamer PC." });
        return;
      }
      if (req.method === "GET") {
        const frame = calibration.frame(query.get("id"), Number(query.get("step")), outputCamera.latestFrame());
        if (frame === false) sendJson(res, 409, { error: "Calibration stopped because the session or camera changed." });
        else if (!frame) res.writeHead(204).end();
        else sendCameraFrame(res, frame);
        return;
      }
      let request;
      try { request = await parseJsonBody(req, { maxBytes: local ? 240 * 1024 : 1024 }); }
      catch { sendJson(res, 400, { error: "Invalid calibration request." }); return; }
      const { action, id, step, clientId, width, height, points, paths, boardId: requestedBoardId } = request ?? {};
      if (action === "shown" && fromOutput) {
        const accepted = calibration.shown(id, step, clientId, width, height, outputCamera.latestFrame());
        res.writeHead(accepted ? 204 : 409).end();
        return;
      }
      if (!local) { res.writeHead(403).end(); return; }
      if (action === "start") {
        const requestedId = normalizeNonEmptyString(requestedBoardId);
        let boardId = normalizeNonEmptyString(liveSessionState.snapshot.selectedBoard);
        if (requestedId && requestedId !== boardId && readConfiguredBoard(requestedId)) {
          const ack = await acceptCommandMutation({
            mutationType: "context-update",
            payload: {
              reason: "auto-calibration-start",
              contextSwitchTransactionId: `auto-cal-${requestedId}-${Date.now().toString(36)}`,
              selectedBoard: requestedId,
              selectedLayout: requestedId,
              boardId: requestedId,
              layoutId: requestedId,
            },
            clientId: "auto-calibration",
          });
          if (ack?.applied) {
            boardId = normalizeNonEmptyString(liveSessionState.snapshot.selectedBoard) ?? requestedId;
          }
        }
        const gridAt = liveSessionState.snapshot.runtime?.lastAlignGridSnapshot?.at ?? null;
        const frame = outputCamera.latestFrame();
        const pairedClients = [...liveClients].filter(([, client]) => client.role === "final-output" &&
          !client.socket.destroyed && outputCamera.isPairedPeer({ socket: client.socket }));
        const outputs = pairedClients.filter(([, client]) => client.calibrationOutput);
        let problem;
        if (!boardId) problem = "Select the board you want to calibrate.";
        else if (pairedClients.length && !outputs.length) problem = "The output host has an older Output page open. Reload /output/ and try again.";
        else if (!outputs.length) problem = "Open /output/ on the paired output device (Raspberry Pi, Linux PC, or this PC) and try again.";
        else if (outputs.length > 1) problem = "Close the extra /output/ tabs on the paired output device and try again.";
        else if (!frame) problem = "Waiting for the board camera. Allow camera access in /output/ and try again.";
        if (problem) {
          console.info(`[auto-calibration] ${problem}`);
          sendJson(res, 409, { error: problem });
          return;
        }
        const [outputId, output] = outputs[0];
        const started = calibration.start({ boardId, generation: frame.generation, gridAt, output: { ...output, id: outputId } });
        if (!started) sendJson(res, 409, { error: "A calibration is already running." });
        else {
          outputCamera.setHighResMode?.(true);
          console.info(`[auto-calibration] started for ${boardId}`);
          publishCalibrationPreview(null);
          sendLiveSocketMessage(output.socket, { type: "calibration-pattern", pattern: { id: started.id, starting: true } });
          sendJson(res, 200, started);
        }
        return;
      }
      if (action === "pattern") {
        const run = calibration.current(id);
        const pattern = run?.boardId === liveSessionState.snapshot.selectedBoard && calibration.pattern(id, points, paths);
        if (!pattern) sendJson(res, 409, { error: "The active board or projector changed during calibration." });
        else {
          sendLiveSocketMessage(run.output.socket, { type: "calibration-pattern", pattern });
          sendJson(res, 200, { step: pattern.step });
        }
        return;
      }
      if (action === "review") {
        const run = calibration.current(id);
        if (!run || run.boardId !== liveSessionState.snapshot.selectedBoard ||
            run.gridAt !== (liveSessionState.snapshot.runtime?.lastAlignGridSnapshot?.at ?? null)) {
          sendJson(res, 409, { error: "The board or grid changed during calibration. Run it again." });
          return;
        }
        const { srcXs, srcYs, points } = request.grid ?? {};
        const grid = { srcXs, srcYs, points };
        if (!validateAlignGridSnapshotPayload({ ...grid, profileId: AUTO_CALIBRATED_PROFILE })) {
          sendJson(res, 400, { error: "Invalid calibration grid." });
          return;
        }
        const objectCalibration = projectionObjects.profileCalibration(run.boardId, {
          surface: request.surface, objects: request.objectPlacements,
        });
        const tableShape = request.tableShape && typeof request.tableShape === "object"
          ? normalizeTableShape(request.tableShape)
          : null;
        const sanitizeScaleCheck = (raw) => {
          if (!raw || typeof raw !== "object") return null;
          const barSpan = Number.isFinite(Number(raw.barSpan))
            ? Math.max(0.10, Math.min(0.80, Number(raw.barSpan)))
            : 0.30;
          const width = Number(raw.width) > 0 && Number(raw.width) <= 5000 ? Number(raw.width) : null;
          const height = Number(raw.height) > 0 && Number(raw.height) <= 5000 ? Number(raw.height) : null;
          const unit = raw.unit === "cm" || raw.unit === "mm" ? raw.unit : "in";
          const spotlight = raw.spotlight === true;
          return { barSpan, width, height, unit, spotlight };
        };
        const scaleCheck = sanitizeScaleCheck(request.scaleCheck);
        const preview = { id, boardId: run.boardId, grid,
          objects: projectionObjects.calibrationPreview(run.boardId, objectCalibration),
          ...(tableShape ? { tableShape } : {}),
          ...(scaleCheck ? { scaleCheck } : {}) };
        const output = calibration.review(id, outputCamera.latestFrame(), preview);
        if (!output) {
          sendJson(res, 409, { error: "The calibration measurements are no longer available." });
          return;
        }
        clearTimeout(run.previewExpiry);
        run.resolvePreview?.(false);
        run.objectCalibration = objectCalibration;
        const { promise, resolve } = Promise.withResolvers();
        run.resolvePreview = resolve;
        run.previewExpiry = setTimeout(() => endCalibration(id), Math.max(0, run.deadline - performance.now()));
        run.previewExpiry.unref();
        const timeout = setTimeout(() => resolve(false), 7500);
        publishCalibrationPreview(preview);
        const shown = await promise;
        clearTimeout(timeout);
        run.resolvePreview = null;
        if (!shown || calibration.current(id) !== run) {
          endCalibration(id);
          sendJson(res, 409, { error: "The projection renderer did not show the preview. Check Output and try again." });
          return;
        }
        run.previewShown = true;
        sendLiveSocketMessage(output.socket, { type: "calibration-pattern", pattern: null });
        res.writeHead(204).end();
        return;
      }
      if (action === "preview-scale") {
        const run = calibration.current(id);
        if (!run?.preview || run.boardId !== liveSessionState.snapshot.selectedBoard) {
          sendJson(res, 409, { error: "The calibration preview is no longer active." });
          return;
        }
        const raw = request.scaleCheck;
        if (raw && typeof raw === "object") {
          const barSpan = Number.isFinite(Number(raw.barSpan))
            ? Math.max(0.10, Math.min(0.80, Number(raw.barSpan)))
            : 0.30;
          const width = Number(raw.width) > 0 && Number(raw.width) <= 5000 ? Number(raw.width) : null;
          const height = Number(raw.height) > 0 && Number(raw.height) <= 5000 ? Number(raw.height) : null;
          const unit = raw.unit === "cm" || raw.unit === "mm" ? raw.unit : "in";
          const spotlight = raw.spotlight === true;
          run.preview = { ...run.preview, scaleCheck: { barSpan, width, height, unit, spotlight } };
          publishCalibrationPreview(run.preview);
        }
        res.writeHead(204).end();
        return;
      }
      if (action === "apply") {
        const run = calibration.current(id);
        if (!run?.step || run.applying || (run.reviewing && !run.previewShown) ||
            (!run.reviewing && !calibration.frame(id, run.step.number, outputCamera.latestFrame()))) {
          sendJson(res, 409, { error: "The calibration run or its camera measurements are no longer available." });
          return;
        }
        const { srcXs, srcYs, points } = run.preview?.grid ?? request.grid ?? {};
        const grid = { srcXs, srcYs, points };
        const objectCalibration = run.objectCalibration ?? projectionObjects.profileCalibration(run.boardId, {
          surface: request.surface, objects: request.objectPlacements,
        });
        const payload = {
          ...grid, profileId: AUTO_CALIBRATED_PROFILE, isBaseline: true,
          calibrationAgainst: { boardId: run.boardId, gridAt: run.gridAt },
        };
        if (!validateAlignGridSnapshotPayload(payload)) {
          sendJson(res, 400, { error: "Invalid calibration grid." });
          return;
        }
        run.applying = true;
        let applied;
        try {
          applied = await editProjectionProfiles(async all => {
            if (run.boardId !== liveSessionState.snapshot.selectedBoard ||
                run.gridAt !== (liveSessionState.snapshot.runtime?.lastAlignGridSnapshot?.at ?? null)) return false;
            const profiles = all[run.boardId] ??= {};
            const previous = profiles[AUTO_CALIBRATED_PROFILE];
            profiles[AUTO_CALIBRATED_PROFILE] = { ...grid, objectCalibration };
            await saveProjectionProfilesRaw(all);
            const ack = await acceptCommandMutation({ mutationType: "align-grid-snapshot", payload });
            if (ack.applied) return true;
            if (previous) profiles[AUTO_CALIBRATED_PROFILE] = previous;
            else delete profiles[AUTO_CALIBRATED_PROFILE];
            if (!Object.keys(profiles).length) delete all[run.boardId];
            await saveProjectionProfilesRaw(all);
            return false;
          });
          if (applied) {
            await persistBoardProfileToBoardFile(run.boardId, { lastUsedProfileName: AUTO_CALIBRATED_PROFILE })
              .catch(error => console.warn("[auto-calibration] could not remember profile:", error.message));
            projectionObjects.activateProfile(run.boardId, AUTO_CALIBRATED_PROFILE, grid, objectCalibration, { applyPlacement: true });
            if (cameraAutomation.status().enabled) projectionObjects.syncCamera(run.boardId);
            sendJson(res, 200, { profileId: AUTO_CALIBRATED_PROFILE });
          } else sendJson(res, 409, { error: "The board or grid changed during calibration. Run it again." });
        } finally {
          run.applying = false;
          endCalibration(id);
        }
        return;
      }
      if (action === "stop") {
        endCalibration(id);
        res.writeHead(204).end();
        return;
      }
      sendJson(res, 400, { error: "Invalid calibration action." });
      return;
    }

    if (req.method === "POST" && routePath === "/api/camera/pi-output") {
      res.setHeader("Cache-Control", "no-store");
      if (!isLocalPiRequest(req) || req.headers.origin !== `http://${req.headers.host}`) {
        req.resume();
        sendJson(res, 403, { error: "Open the dashboard on the TT-Beamer PC to start the Pi." });
        return;
      }
      let request;
      try { request = await parseJsonBody(req, { maxBytes: 2048 }); }
      catch { sendJson(res, 400, { error: "Invalid Pi output request." }); return; }
      const announcedIp = getAnnouncedIp();
      const listenPort = server.address().port;
      const result = await piOutput(request, announcedIp, listenPort);
      if (!res.destroyed) sendJson(res, result.code, result.body);
      if (result.code === 200 && (request?.action === "start" || request?.action === "refresh" || request?.action === "heal-camera")) {
        for (const { role, socket } of liveClients.values()) {
          if (role === "final-output" && !socket.destroyed) sendLiveSocketMessage(socket, { type: "camera-config-changed" });
        }
        const camRes = result.body?.camera;
        if (camRes?.status === "healed") {
          console.info(`[pi-output] Board camera auto-healed (${camRes.device || "usb"}).`);
        } else if (camRes?.status === "unavailable") {
          console.warn(`[pi-output] Board camera still unavailable after Pi check (${camRes.device || "no-usb-camera"}).`);
        }
        if ((request?.action === "start" || request?.action === "refresh") && result.body?.address && !outputCamera.latestFrame()) {
          piOutput.schedulePostConnectCameraWatchdog(result.body.address, announcedIp, listenPort, {
            isStreaming: () => Boolean(outputCamera.latestFrame()),
            onStateChange: (st) => outputCamera.setHealingState(st),
            delayMs: 12_000,
            onResult: (err, healRes) => {
              if (err) console.warn("[pi-output] Automatic post-connect camera recovery failed:", err.message);
              else if (healRes) console.info("[pi-output] Automatic post-connect camera recovery finished:", healRes.camera?.status || "done");
            },
          });
        }
      }
      return;
    }

    if (req.method === "POST" && routePath === "/api/camera/setup") {
      res.setHeader("Cache-Control", "no-store");
      const host = req.headers.host;
      if (!isLocalCameraRequest(req) || !host || req.headers.origin !== "http://" + host) {
        sendJson(res, 403, { error: "Open Camera setup on the TT-Beamer PC using localhost." });
        return;
      }
      if (!cameraSetupAvailable) {
        sendJson(res, 409, { error: "Camera setup is controlled by a server environment variable." });
        return;
      }
      const address = getAnnouncedIp();
      if (!isIPv4(address) || address.startsWith("127.")) {
        sendJson(res, 503, { error: "Connect the TT-Beamer PC to the Pi's network and try again." });
        return;
      }
      const origin = `http://${address}:${server.address().port}`;
      sendJson(res, 200, { origin, ...cameraPairing.issue() });
      return;
    }

    if (req.method === "POST" && routePath === "/api/camera/switch-mode") {
      res.setHeader("Cache-Control", "no-store");
      const host = req.headers.host;
      if (!isLocalPiRequest(req) || !host || req.headers.origin !== "http://" + host) {
        req.resume();
        sendJson(res, 403, { error: "Open the dashboard on this PC to switch the output device." });
        return;
      }
      if (!cameraSetupAvailable) {
        req.resume();
        sendJson(res, 409, { error: "Camera setup is controlled by a server environment variable." });
        return;
      }
      let body;
      try {
        body = JSON.parse(await readRawBody(req, { maxBytes: 256 }));
      } catch {
        if (!res.destroyed) sendJson(res, 400, { error: "Invalid output mode request." });
        return;
      }
      const mode = typeof body?.mode === "string" ? body.mode.trim() : "";
      if (!["local", "ssh", "manual"].includes(mode)) {
        sendJson(res, 400, { error: "Unsupported output mode." });
        return;
      }
      let nextAddress = null;
      if (mode === "local") {
        nextAddress = "127.0.0.1";
      } else if (mode === "ssh") {
        const curAddr = cameraPairing.getAddress();
        if (cameraPairing.getMode() === "ssh" && curAddr && curAddr !== "127.0.0.1") {
          nextAddress = curAddr;
        } else {
          nextAddress = await piOutput.rememberedAddress();
        }
      } else if (mode === "manual") {
        const curAddr = cameraPairing.getAddress();
        if (cameraPairing.getMode() === "manual" && curAddr && curAddr !== "127.0.0.1") {
          nextAddress = curAddr;
        } else {
          nextAddress = null;
        }
      }
      const code = await cameraPairing.setMode(mode, { address: nextAddress });
      if (code === 204) {
        piOutput.noteCameraHealthy();
        for (const { role, socket } of liveClients.values()) {
          if (role === "final-output" && !socket.destroyed) sendLiveSocketMessage(socket, { type: "camera-config-changed" });
        }
        platformExtensionHost.notifyCameraStatusChanged();
        sendJson(res, 200, {
          mode,
          address: cameraPairing.getAddress(),
          local: mode === "local",
          status: { ...outputCamera.snapshot(), outputMode: cameraPairing.getMode() },
        });
      } else {
        sendJson(res, code, { error: "Could not switch output device mode." });
      }
      return;
    }

    if (req.method === "POST" && routePath === "/api/camera/pair-local") {
      res.setHeader("Cache-Control", "no-store");
      const host = req.headers.host;
      if (!isLocalPiRequest(req) || !host || req.headers.origin !== "http://" + host) {
        req.resume();
        sendJson(res, 403, { error: "Open the dashboard on this PC to enable the local board camera." });
        return;
      }
      if (!cameraSetupAvailable) {
        req.resume();
        sendJson(res, 409, { error: "Camera setup is controlled by a server environment variable." });
        return;
      }
      const code = await cameraPairing.pairLocal();
      if (code === 204) {
        piOutput.noteCameraHealthy();
        for (const { role, socket } of liveClients.values()) {
          if (role === "final-output" && !socket.destroyed) sendLiveSocketMessage(socket, { type: "camera-config-changed" });
        }
        platformExtensionHost.notifyCameraStatusChanged();
        const listenPort = server.address().port;
        sendJson(res, 200, { address: "127.0.0.1", local: true, outputUrl: `http://localhost:${listenPort}/output/` });
      } else {
        sendJson(res, code, { error: "Could not save local board camera setting." });
      }
      return;
    }

    if (req.method === "POST" && routePath === "/api/camera/pair") {
      res.setHeader("Cache-Control", "no-store");
      if (!cameraSetupAvailable || req.headers["content-type"] !== "application/json") {
        req.resume();
        sendJson(res, 403, { error: "Camera pairing is unavailable." });
        return;
      }
      let token;
      try {
        ({ token } = JSON.parse(await readRawBody(req, { maxBytes: 256 })));
      } catch {
        if (!res.destroyed) sendJson(res, 400, { error: "Invalid pairing request." });
        return;
      }
      const code = await cameraPairing.accept(req.socket.remoteAddress, token);
      if (code === 204) {
        for (const { role, socket } of liveClients.values()) {
          if (role === "final-output" && !socket.destroyed) sendLiveSocketMessage(socket, { type: "camera-config-changed" });
        }
        res.writeHead(204).end();
      } else sendJson(res, code, { error: "Camera pairing failed. Get a new setup command from the dashboard." });
      return;
    }

    if (req.method === "GET" && routePath === "/api/camera/output-config") {
      res.setHeader("Cache-Control", "no-store");
      sendJson(res, 200, outputCamera.config(req));
      return;
    }

    if (req.method === "POST" && routePath === "/api/camera/output-status") {
      const { code, error, headers, report, nativeTransition } = await outputCamera.reportStatus(req, readRawBody);
      if (res.destroyed) return;
      if (error) {
        req.resume();
        sendJson(res, code, { error });
      } else {
        res.writeHead(204, headers ?? undefined).end();
        if (nativeTransition) {
          for (const { role, socket } of liveClients.values()) {
            if (role === "final-output" && !socket.destroyed) sendLiveSocketMessage(socket, { type: "camera-config-changed" });
          }
        }
        const errText = `${report?.errorName || ""} ${report?.detail || ""}`;
        if (report?.detail || report?.errorName) {
          console.warn(
            `[camera-status] ${report?.errorName || "info"}: ${report?.detail || "(no detail)"}`
            + `${report?.consecutiveFailures ? ` (failures=${report.consecutiveFailures})` : ""}`
            + `${report?.healRequested ? " [healRequested]" : ""}`,
          );
        }
        const aiBusy = Boolean(platformExtensionHost.isBackgroundInstallActive?.());
        const isCaptureHardwareStall = /CameraFrozenError|CameraCaptureTimeoutError|CameraOpenTimeoutError|CameraTrackMutedError|grabFrame timed out|takePhoto timed out|openBoardCameraStream timed out|track stayed muted|camera image frozen/i.test(errText);
        const isNetworkUploadStall = !isCaptureHardwareStall &&
          /Camera upload|Failed to fetch|NetworkError|HTTP 5|HTTP 429|Camera stream slowed|encoder/i.test(errText);
        const isHardwareCameraFailure = isCaptureHardwareStall || report?.videoInputCount === 0 ||
          /NotFoundError|DevicesNotFoundError|NotReadableError|TrackStartError|OverconstrainedError|No USB board camera|device busy|Camera disconnected/i.test(errText);
        // Trigger Pi USB `--heal-camera` when the Pi reports genuine USB/V4L2 hardware failures
        // (including wedged grabFrame timeouts, muted tracks, or frozen identical frames) — NEVER
        // on transient HTTP upload/network stalls or during local AI model installs!
        const recoverableCameraError = !aiBusy && !isNetworkUploadStall && !outputCamera.latestFrame() &&
          !isLoopbackPeerAddress(req.socket.remoteAddress) &&
          !/NotAllowedError|PermissionDeniedError|permission denied/i.test(errText) &&
          Boolean(report?.healRequested) && isHardwareCameraFailure;
        if (recoverableCameraError) {
          const recovery = piOutput.recoverCameraAfterFailure(
            req.socket.remoteAddress,
            getAnnouncedIp(),
            server.address().port,
            {
              reason: report?.errorName || report?.detail || "camera-unavailable",
              isStreaming: () => Boolean(outputCamera.latestFrame()),
              onStateChange: (st) => outputCamera.setHealingState(st),
            },
          );
          if (recovery) {
            void recovery.then((healRes) => {
              if (!healRes) return;
              console.info(`[pi-output] Automatic camera self-heal completed (${healRes.camera?.status || "done"}${healRes.launcherUpdateNeeded ? " — launcher update recommended" : ""}).`);
            }).catch((err) => console.warn("[pi-output] Automatic camera self-heal failed:", err.message));
          }
        }
      }
      return;
    }

    if (req.method === "POST" && routePath === "/api/camera/frame") {
      const { code, error, headers, frozen, nativeTransition } = await outputCamera.upload(req, readRawBody);
      if (res.destroyed) return;
      if (error) {
        req.resume();
        sendJson(res, code, { error });
      } else {
        res.writeHead(code || 204, headers ?? undefined).end();
        if (nativeTransition) {
          for (const { role, socket } of liveClients.values()) {
            if (role === "final-output" && !socket.destroyed) sendLiveSocketMessage(socket, { type: "camera-config-changed" });
          }
        }
        if (!frozen) {
          piOutput.noteCameraHealthy();
        }
        // Do NOT kill Chromium + cycle HDMI on first camera frame by default (causes Pi desktop
        // flash & camera drop right after connecting!). Operators can trigger HDMI audio repair
        // anytime via Pi output › Repair audio, or opt in via TT_BEAMER_AUTO_RECOVER_PI_AUDIO=1.
        if (process.env.TT_BEAMER_AUTO_RECOVER_PI_AUDIO === "1") {
          const recovery = piOutput.recoverAudioAfterReconnect(req.socket.remoteAddress, getAnnouncedIp(), server.address().port);
          if (recovery) void recovery.then(result => {
            if (!result) return;
            if (result.repair === "ready" && result.audio?.status === "ready") console.info("[pi-output] HDMI audio recovered.");
            else console.warn("[pi-output] Could not fully restore HDMI audio. See Output & camera › Repair audio.");
          }).catch(error => console.warn("[pi-output] Could not restore HDMI audio:", error.message));
        }
      }
      return;
    }

    if (routePath === "/api/camera/models" && req.method === "GET") {
      res.setHeader("Cache-Control", "no-store");
      await platformExtensionHost.ensureDiscovered?.();
      const models = new Map(getCameraModelPresets().map(({ id, name, classes }) => [id, { id, name, classes }]));
      for (const model of cameraVision.models()) {
        models.set(model.id, model);
      }
      sendJson(res, 200, { models: [...models.values()] });
      return;
    }

    if (routePath === "/api/camera/vision/settings" && ["GET", "POST"].includes(req.method)) {
      res.setHeader("Cache-Control", "no-store");
      if (req.method === "POST") {
        if (req.headers.origin !== `http://${req.headers.host}`) {
          req.resume();
          res.writeHead(403).end();
          return;
        }
        let payload;
        try { payload = await parseJsonBody(req, { maxBytes: 1024 }); }
        catch { res.writeHead(400).end(); return; }
        if (!payload || typeof payload !== "object") { res.writeHead(400).end(); return; }
        try {
          saveVisionSettings({
            root: ROOT_DIR,
            ...(Object.prototype.hasOwnProperty.call(payload, "checkpoint") ? { checkpoint: payload.checkpoint } : {}),
            ...(Object.prototype.hasOwnProperty.call(payload, "device") ? { device: payload.device } : {}),
          });
          managedVision.reconfigure(localVisionOptions({ root: ROOT_DIR }));
        } catch (error) {
          sendJson(res, 400, { error: error?.message || "Invalid vision settings" });
          return;
        }
      }
      sendJson(res, 200, buildVisionSettingsPayload());
      return;
    }

    if (routePath === "/api/camera/vision/download" && req.method === "POST") {
      res.setHeader("Cache-Control", "no-store");
      if (req.headers.origin !== `http://${req.headers.host}`) {
        req.resume();
        res.writeHead(403).end();
        return;
      }
      let payload;
      try { payload = await parseJsonBody(req, { maxBytes: 1024 }); }
      catch { res.writeHead(400).end(); return; }
      const checkpoint = typeof payload?.checkpoint === "string" ? payload.checkpoint.trim() : "";
      if (!checkpoint) {
        sendJson(res, 400, { error: "Missing checkpoint identifier" });
        return;
      }
      if (visionDownloadState.active) {
        sendJson(res, 409, { error: "A vision model download is already in progress", ...buildVisionSettingsPayload() });
        return;
      }
      const inspected = inspectVisionSettings({ root: ROOT_DIR });
      const entry = inspected.checkpoints.find(item => item.id === checkpoint && item.downloadable);
      if (!entry) {
        sendJson(res, 400, { error: "Selected checkpoint is not an official downloadable release" });
        return;
      }
      visionDownloadState = {
        active: true,
        checkpoint: entry.id,
        fileName: entry.fileName,
        receivedBytes: 0,
        totalBytes: 0,
        percent: 0,
        error: "",
      };
      const selectAfter = payload?.select === true;
      void downloadVisionCheckpoint({
        root: ROOT_DIR,
        checkpoint: entry.id,
        onProgress({ receivedBytes, totalBytes, percent }) {
          visionDownloadState = {
            ...visionDownloadState,
            receivedBytes,
            totalBytes,
            percent,
          };
        },
      }).then(() => {
        if (selectAfter) {
          saveVisionSettings({ root: ROOT_DIR, checkpoint: entry.id });
        }
        managedVision.reconfigure(localVisionOptions({ root: ROOT_DIR }));
        visionDownloadState = {
          active: false,
          checkpoint: entry.id,
          fileName: entry.fileName,
          receivedBytes: visionDownloadState.receivedBytes,
          totalBytes: visionDownloadState.totalBytes,
          percent: 100,
          error: "",
        };
      }).catch((error) => {
        visionDownloadState = {
          active: false,
          checkpoint: entry.id,
          fileName: entry.fileName,
          receivedBytes: 0,
          totalBytes: 0,
          percent: 0,
          error: error?.message || "Checkpoint download failed",
        };
      });
      sendJson(res, 202, buildVisionSettingsPayload());
      return;
    }

    if (routePath === "/api/camera/observations" && req.method === "POST") {
      req.resume();
      if (!isLocalCameraRequest(req) || req.headers.origin !== `http://${req.headers.host}`) {
        res.writeHead(403).end();
        return;
      }
      // The view holds this request open for as long as it needs inference.
      cameraObservationViews++;
      res.once("close", () => {
        cameraObservationViews--;
        managedVision.refresh();
      });
      res.writeHead(200, { "Cache-Control": "no-store", "Content-Type": "text/plain" }).write("\n");
      managedVision.refresh();
      return;
    }

    if (routePath === "/api/camera/automation" && ["GET", "POST"].includes(req.method)) {
      res.setHeader("Cache-Control", "no-store");
      if (req.method === "POST") {
        if (req.headers.origin !== `http://${req.headers.host}`) {
          req.resume();
          res.writeHead(403).end();
          return;
        }
        let payload;
        try { payload = await parseJsonBody(req, { maxBytes: 256 }); }
        catch { res.writeHead(400).end(); return; }
        if (typeof payload?.enabled !== "boolean") { res.writeHead(400).end(); return; }
        cameraAnimationCommands.add(payload);
        await acceptCommandMutation({ mutationType: "camera-automation", role: "camera-observer", payload });
      }
      const state = cameraAutomation.status();
      const boardId = liveSessionState.snapshot.selectedBoard;
      const ids = new Set([...cameraAutomation.modelIds(boardId), ...managedVision.modelIds,
        ...projectionObjects.bindings(boardId).flatMap(binding => binding.modelId || [])]);
      const presetModels = getCameraModelPresets();
      const modelProgress = [...ids].map(id => {
        const report = cameraVision.modelStatus(id);
        return { ...report, id, name: report.name ?? presetModels.find(model => model.id === id)?.name ?? id,
          managed: managedVision.manages(id) };
      });
      sendJson(res, 200, { ...state, modelProgress, cameraStatus: cameraInput()?.snapshot?.() ?? null });
      return;
    }

    if (routePath === "/api/camera/automation/lease" && req.method === "POST") {
      res.setHeader("Cache-Control", "no-store");
      if (!isLocalCameraRequest(req) || req.headers.origin !== `http://${req.headers.host}`) {
        req.resume();
        res.writeHead(403).end();
        return;
      }
      let request;
      try { request = await parseJsonBody(req, { maxBytes: 2048 }); }
      catch { res.writeHead(400).end(); return; }
      if (typeof request?.owner !== "string" || !/^[a-zA-Z0-9-]{1,80}$/.test(request.owner)) {
        res.writeHead(400).end();
        return;
      }
      const boardId = liveSessionState.snapshot.selectedBoard;
      const targets = request.boardId === boardId && Array.isArray(request.modelIds) && request.modelIds.length <= 16 &&
        request.modelIds.every(id => typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(id))
        ? { boardId, modelIds: [...new Set(request.modelIds)] } : undefined;
      const lease = cameraAutomation.heartbeat(request.owner, request.phase, targets);
      if (!lease) { res.writeHead(204).end(); return; }
      const paused = cameraAutomationPaused();
      const roundReading = request.roundTrackReading;
      if (!paused && boardId && roundReading?.token === lease.token && Number.isInteger(roundReading.value) &&
          roundReading.value >= 0 && roundReading.value <= 15 && typeof roundReading.frameId === "string") {
        platformExtensionHost.notifyTrackReading({ boardId, track: "round", value: roundReading.value });
      }
      const configured = liveSessionState.snapshot.shipAmbienceConfig?.alienSounds;
      const reading = request.alienReading;
      if (!paused && targets && hasAlienAmbienceSounds(configured) && reading?.modelId === configured.modelId &&
          reading.token === lease.token && Number.isInteger(reading.count) && reading.count >= 0 && reading.count <= 256 &&
          typeof reading.frameId === "string" && reading.frameId !== alienAmbienceReading?.frameId) {
        const observedAt = Number(reading.frameId.split("-")[0]);
        const model = cameraVision.objectsFor(reading.frameId, reading.modelId);
        if (model?.classes.includes(configured.className) && cameraAutomation.accepts(lease.token, observedAt) &&
            (alienAmbienceReading?.token !== lease.token || observedAt >= alienAmbienceReading.observedAt)) {
          alienAmbienceReading = { boardId, count: reading.count, frameId: reading.frameId, observedAt, token: lease.token };
        }
      }
      const frame = cameraInput().latestFrame();
      if (frame) cameraVision.rememberSource(frame);
      const activeEventTargets = (liveSessionState.snapshot.runtime?.runningAnimations ?? [])
        .filter(item => item.boardId === boardId && item.cameraEventInstance && item.hold &&
          !item.cameraEventLatched && !item.fadeOutStartedAtEpochMs && item.scope === "room" &&
          !isHeldEvent(item.cameraEventMode))
        .map(item => ({ scope: "room", animationId: item.type, roomId: item.roomId }));
      const activeTrackEvents = new Map((liveSessionState.snapshot.runtime?.runningAnimations ?? [])
        .filter(item => item.boardId === boardId && isHeldEvent(item.cameraEventMode) && !item.fadeOutStartedAtEpochMs)
        .map(item => [item.cameraEventKey, Boolean(item.effectSequence?.abortedJump)]));
      for (const [key, episode] of cameraEventOccurrences.get(boardId) ?? []) {
        if (episode.repeatable) activeTrackEvents.set(key, false);
      }
      for (const [key, abortedJump] of activeTrackEvents) {
        const [scope, animationId] = JSON.parse(key);
        activeEventTargets.push({ scope, animationId, roomId: null, ...(abortedJump && { abortedJump }) });
      }
      const activeTriggerTargets = [];
      const seenTriggerOwners = new Set();
      for (const item of liveSessionState.snapshot.runtime?.runningAnimations ?? []) {
        if (item?.boardId !== boardId || !item.cameraTriggerOwner || item.cameraEventInstance || item.fadeOutStartedAtEpochMs) continue;
        if (seenTriggerOwners.has(item.cameraTriggerOwner)) continue;
        seenTriggerOwners.add(item.cameraTriggerOwner);
        try {
          const parsed = JSON.parse(item.cameraTriggerOwner);
          if (Array.isArray(parsed) && parsed.length === 3 &&
              ["room", "inside", "outside"].includes(parsed[0]) && typeof parsed[1] === "string") {
            activeTriggerTargets.push({ scope: parsed[0], animationId: parsed[1], roomId: parsed[2] ?? null });
          }
        } catch {}
      }
      const xenoOverlayActive = Boolean(platformExtensionHost.isAnyBoardOverlayActive(boardId));
      const presentationActive = Boolean(
        activeSuppressingPresentation(liveSessionState.snapshot.runtime?.runningAnimations, boardId, Date.now())
        || xenoOverlayActive,
      );
      sendJson(res, 200, { ...lease, paused, presentationActive, xenoOverlayActive, boardId, projectionObjectBindings: projectionObjects.bindings(boardId),
        projectionObjectZones: projectionObjects.boardPolygons(boardId),
        projectionObjectRevision: projectionObjects.bindingRevision,
        frameId: frame ? cameraFrameId(frame) : null, activeEventTargets, activeTriggerTargets, startedAnimations: [...startedAnimations] });
      return;
    }

    if (routePath === "/api/camera/projection-objects" && req.method === "GET") {
      res.setHeader("Cache-Control", "no-store");
      if (!isLocalCameraRequest(req)) { res.writeHead(403).end(); return; }
      const frameId = new URL(req.url, "http://localhost").searchParams.get("frameId");
      const result = frameId && cameraAutomation.status().enabled && !cameraAutomationPaused()
        ? projectionObjects.artworkObservations(liveSessionState.snapshot.selectedBoard, frameId) : null;
      if (result) sendJson(res, 200, result);
      else res.writeHead(204).end();
      return;
    }

    if (routePath === "/api/camera/projection-objects" && req.method === "POST") {
      if (!isLocalCameraRequest(req) || req.headers.origin !== `http://${req.headers.host}`) {
        req.resume();
        res.writeHead(403).end();
        return;
      }
      let reading;
      try { reading = await parseJsonBody(req, { maxBytes: 12000 }); }
      catch { res.writeHead(400).end(); return; }
      const { token, boardId, frameId, positions } = reading ?? {};
      if (typeof frameId !== "string" || !Array.isArray(positions) || positions.length > 32) {
        res.writeHead(400).end();
        return;
      }
      if (boardId !== liveSessionState.snapshot.selectedBoard || !cameraVision.sourceFor(frameId) ||
          !cameraAutomation.accepts(token, Number(frameId.split("-")[0])) || cameraAutomationPaused()) {
        res.writeHead(409).end();
        return;
      }
      projectionObjects.observeArtwork(boardId, frameId, positions);
      res.writeHead(204).end();
      return;
    }

    if (routePath === "/api/camera/animation" && req.method === "POST") {
      if (!isLocalCameraRequest(req) || req.headers.origin !== "http://" + req.headers.host) {
        req.resume();
        res.writeHead(403).end();
        return;
      }
      let command;
      try { command = await parseJsonBody(req, { maxBytes: 2048 }); }
      catch { res.writeHead(400).end(); return; }
      const { boardId, modelId, frameId, scope, animationId, roomId, action, token, track, value, event } = command ?? {};
      const native = track !== undefined;
      const active = native ? trackActivation(track, value) : undefined;
      const eventCommand = event === true;
      const needsRoom = scope === "room" && (native || action !== "announce");
      const validEventCommand = !native && ["start", "stop"].includes(action) &&
        (modelId === undefined || typeof modelId === "string") &&
        (roomId === null || (scope === "room" && typeof roomId === "string"));
      const validTriggerEvidence = native
        ? active !== undefined && (action === "announce" || action === (active ? "start" : "stop"))
        : typeof modelId === "string";
      const validTriggerCommand = validTriggerEvidence && (needsRoom ? typeof roomId === "string" : roomId === null);
      if (!["room", "inside", "outside"].includes(scope) || !["start", "stop", "verify", "announce"].includes(action) ||
          typeof frameId !== "string" || typeof animationId !== "string" ||
          !(eventCommand ? validEventCommand : validTriggerCommand)) {
        res.writeHead(400).end();
        return;
      }
      if (!cameraAutomation.accepts(token, Number(frameId.split("-")[0])) || cameraAutomationPaused()) {
        res.writeHead(409).end();
        return;
      }
      const { boards } = await loadBoardCatalog();
      const board = boards.find(candidate => candidate.boardId === boardId);
      if (eventCommand) {
        const binding = board && cameraAnimationEvents(board).find(entry => entry.scope === scope && entry.definition.id === animationId);
        const validRoom = id => board?.roomCatalog.some(room => room.id === id);
        const trackEvent = isTrackEvent(binding?.rule.mode);
        const modelHold = binding?.rule.mode === "hold" || binding?.rule.mode === "entry";
        if (boardId !== liveSessionState.snapshot.selectedBoard || !binding ||
            (action === "start" && platformExtensionHost.isAnyBoardOverlayActive(boardId)) ||
            (binding.rule.mode === "while" ? !validRoom(roomId) ||
              (action === "start" && binding.rule.roomIds.length && !binding.rule.roomIds.includes(roomId)) :
              roomId !== null || !binding.rule.roomIds.every(validRoom) ||
              (trackEvent ? modelId !== undefined : modelHold ? modelId === undefined : action !== "start"))) {
          res.writeHead(409).end();
          return;
        }
        const abort = jumpAbortSettings(binding.definition.sequence);
        const abortJump = action === "start" && trackEvent && Number.isInteger(command.abortRound) &&
          command.abortRound === abort?.roundValue
          ? board.insideFx?.animations?.find(item => item.id === abort.jumpAnimationId && item.assetRef === "hyperspace-jump")
          : undefined;
        const payload = { boardId, modelId, frameId, scope, roomId, action, ...binding, token, abortJump };
        cameraAnimationCommands.add(payload);
        const ack = await acceptCommandMutation({ mutationType: "camera-animation", role: "camera-observer", payload });
        if (!eventEvidence(binding.rule, frameId, modelId)) res.setHeader("X-Camera-Reading-Expired", "1");
        res.writeHead(ack?.applied ? 204 : 409).end();
        return;
      }
      const definition = native && board
        ? trackAnimationBindings(board).find(binding => binding.track === track && binding.scope === scope &&
          binding.roomId === roomId && binding.definition.id === animationId)?.definition
        : board?.[scope + "Fx"]?.animations?.find(candidate => candidate.id === animationId && candidate.cameraTrigger?.modelId === modelId);
      if (boardId !== liveSessionState.snapshot.selectedBoard || !definition ||
          (native && action !== "stop" && platformExtensionHost.isAnyBoardOverlayActive(boardId)) ||
          (scope === "room" && (native || action !== "announce") && !board?.roomCatalog.some(room => room.id === roomId))) {
        res.writeHead(409).end();
        return;
      }
      const slotCluster = scope === "room" ? resolveCameraSlotCluster(board, definition, roomId) : null;
      if (native && track === "round" && Number.isInteger(value)) {
        platformExtensionHost.notifyTrackReading({ boardId, track, value });
      }
      const payload = { boardId, slotCluster, modelId, frameId, scope, roomId, action, definition, token, track, value };
      cameraAnimationCommands.add(payload);
      const ack = await acceptCommandMutation({ mutationType: "camera-animation", role: "camera-observer", payload });
      if (ack?.applied) { res.writeHead(204).end(); return; }
      if (!(native ? cameraVision.sourceFor(frameId) : cameraVision.objectsFor(frameId, modelId))) {
        res.setHeader("X-Camera-Reading-Expired", "1");
      } else if (!native && action === "stop") {
        const owner = cameraAnimationOwner(scope, animationId, roomId);
        const stillRunning = liveSessionState.snapshot.runtime?.runningAnimations?.some(animation =>
          animation.boardId === boardId && animation.cameraTriggerOwner === owner && !animation.fadeOutStartedAtEpochMs) ?? false;
        if (stillRunning) res.setHeader("X-Camera-Reading-Expired", "1");
      } else if (native && action === "announce" && cameraTrackAnnouncements.has(JSON.stringify([boardId, track, definition.id, value]))) {
        res.writeHead(204).end();
        return;
      } else if (native && action !== "announce" && boardId === liveSessionState.snapshot.selectedBoard && !cameraAutomationPaused() &&
        cameraAutomation.accepts(token, Number(frameId.split("-")[0]))) {
        const owner = cameraAnimationOwner(scope, animationId, roomId);
        const running = liveSessionState.snapshot.runtime?.runningAnimations?.some(animation =>
          animation.boardId === boardId && animation.cameraTriggerOwner === owner) ?? false;
        if (running === active) { res.writeHead(204).end(); return; }
      }
      res.writeHead(409).end();
      return;
    }

    if (routePath === "/api/camera/model-status" && req.method === "POST") {
      if (!isLocalCameraRequest(req) || req.headers.origin !== undefined) {
        req.resume();
        res.writeHead(403).end();
        return;
      }
      if (req.headers["content-type"] !== "application/json") {
        req.resume();
        res.writeHead(415).end();
        return;
      }
      let payload;
      try { payload = await parseJsonBody(req, { maxBytes: 512 }); }
      catch { res.writeHead(400).end(); return; }
      res.writeHead(cameraVision.reportModelStatus(payload ?? {})).end();
      return;
    }

    if (routePath === "/api/camera/board-objects" && ["GET", "POST"].includes(req.method)) {
      res.setHeader("Cache-Control", "no-store");
      if (!isLocalCameraRequest(req) || (req.method === "POST" && req.headers.origin !== undefined)) {
        req.resume();
        res.writeHead(403).end();
        return;
      }
      if (req.method === "GET") {
        const query = new URL(req.url, "http://localhost").searchParams;
        const objects = cameraVision.objectsFor(query.get("frameId"), query.get("modelId"), {
          includePreview: query.get("preview") === "1",
        });
        if (!objects) res.writeHead(204).end();
        else sendJson(res, 200, objects);
      } else {
        if (req.headers["content-type"] !== "application/json") {
          req.resume();
          res.writeHead(415).end();
          return;
        }
        let items;
        try { items = await parseJsonBody(req, { maxBytes: 320 * 1024 }); }
        catch { res.writeHead(400).end(); return; }
        const status = cameraVision.publishObjects(items);
        res.writeHead(status).end();
        if (status === 204 && items.modelId && !items.previewOnly && cameraAutomation.status().enabled && !cameraAutomationPaused()) {
          projectionObjects.observe(liveSessionState.snapshot.selectedBoard, items);
        }
      }
      return;
    }

    if ((routePath === "/api/camera/latest.jpg" && req.method === "GET") ||
        (routePath === "/api/camera/vision.jpg" && ["GET", "POST"].includes(req.method))) {
      res.setHeader("Cache-Control", "no-store");
      if (!isLocalCameraRequest(req)) {
        req.resume();
        sendJson(res, 403, { error: "Camera frames are only available on the server" });
        return;
      }
      if (req.method === "POST") {
        const code = await cameraVision.publish(req, readRawBody);
        if (!res.destroyed) {
          req.resume();
          res.writeHead(code).end();
        }
        return;
      }
      const options = new URL(req.url, "http://localhost").searchParams;
      const raw = routePath === "/api/camera/latest.jpg";
      const id = raw ? options.get("frameId") : null;
      const frame = id ? cameraVision.sourceFor(id) : (raw ? cameraInput() : cameraVision).latestFrame();
      if (!frame) {
        sendJson(res, 503, { error: "No recent camera frame" });
        return;
      }
      if (raw && !id) cameraVision.rememberSource(frame, { inference: options.get("purpose") === "inference" });
      sendCameraFrame(res, frame, options.get("after"));
      return;
    }

    if (req.method === "GET" && routePath === "/api/health") {
      sendJson(res, 200, {
        ok: true,
        service: "tt-beamer-api",
        saveEndpoint: "/api/global-defaults",
        boardCatalogEndpoint: "/api/boards",
        boardImportEndpoint: "/api/boards/import",
        liveTelemetryEndpoint: "/api/live/telemetry",
        diagnosticsBundleEndpoint: "/api/diagnostics/bundle",
        postSupported: true,
        liveLogPath: LIVE_LOG_PATH,
      });
      return;
    }

    if (routePath === "/api/diagnostics/summary" && req.method === "GET") {
      res.setHeader("Cache-Control", "no-store");
      sendJson(res, 200, { ok: true, summary: diagnosticCollector.summary() });
      return;
    }

    if (routePath === "/api/diagnostics/client-log" && req.method === "POST") {
      res.setHeader("Cache-Control", "no-store");
      if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) {
        req.resume();
        res.writeHead(403).end();
        return;
      }
      let payload;
      try { payload = await parseJsonBody(req, { maxBytes: 32768 }); }
      catch { res.writeHead(400).end(); return; }
      const rawEntries = Array.isArray(payload?.entries) ? payload.entries : (payload && typeof payload === "object" ? [payload] : []);
      diagnosticCollector.recordClientEntries(rawEntries, {
        userAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : "",
      });
      res.writeHead(204).end();
      return;
    }

    if (routePath === "/api/diagnostics/bundle" && req.method === "GET") {
      res.setHeader("Cache-Control", "no-store");
      try {
        const visionInfo = inspectVisionSettings({ root: ROOT_DIR });
        const modelId = visionInfo.modelId || getCameraModelPresets()[0]?.id || "";
        const { filename, zipBuffer } = diagnosticCollector.buildBundle({
          buildZip: buildZipArchive,
          getSystemSnapshot: () => ({
            selectedBoard: liveSessionState.snapshot.selectedBoard ?? null,
            selectedLayout: liveSessionState.snapshot.selectedLayout ?? null,
            activeClientRoles: [...liveClients.values()].map(c => c.role || "unknown"),
            camera: {
              connected: Boolean(cameraInput().latestFrame()),
              outputCameraEnabled: Boolean(outputCamera.enabled),
              automation: cameraAutomation.status(),
            },
            vision: {
              modelId,
              selectedMode: visionInfo.selectedMode,
              resolvedCheckpoint: visionInfo.resolvedCheckpoint,
              resolvedInstalled: visionInfo.resolvedInstalled,
              device: visionInfo.device,
              pythonReady: visionInfo.pythonReady,
              status: cameraVision.modelStatus(modelId),
            },
            piControl: (() => {
              try { return piOutput.status?.() ?? null; } catch { return null; }
            })(),
            liveTelemetry: { ...liveTelemetry.counters },
          }),
        });
        res.writeHead(200, {
          "Content-Type": "application/zip",
          "Content-Length": zipBuffer.length,
          "Content-Disposition": `attachment; filename="${filename}"`,
          "Cache-Control": "no-store",
        });
        res.end(zipBuffer);
      } catch (error) {
        sendJson(res, 500, { error: error?.message || "Failed to build diagnostic log bundle" });
      }
      return;
    }

    // Phase 31 Plan 02 — serve the bundled mediasoup-client browser blob
    // for the in-page publisher script injected into the SSR Chromium tab.
    // The bundle is built on first request (esbuild, ~218 KB IIFE) and
    // cached on disk. Subsequent boots are instant.
    if ((req.method === "GET" || req.method === "HEAD") && routePath === "/vendor/mediasoup-client.min.js") {
      try {
        const bundle = await readMediasoupClientBundle({ logger: console });
        res.writeHead(200, {
          "content-type": "application/javascript; charset=utf-8",
          "content-length": bundle.length,
          "cache-control": "public, max-age=3600",
        });
        if (req.method === "HEAD") {
          res.end();
        } else {
          res.end(bundle);
        }
      } catch (err) {
        sendJson(res, 500, { error: "mediasoup-client bundle unavailable", detail: err?.message ?? "unknown" });
      }
      return;
    }

    if (req.method === "OPTIONS" && routePath === "/api/global-defaults") {
      res.writeHead(204, {
        allow: "GET,HEAD,POST,OPTIONS",
      });
      res.end();
      return;
    }

    if (req.method === "GET" && routePath === "/api/live/state") {
      sendJson(res, 200, {
        ok: true,
        session: liveSessionState,
      });
      return;
    }

    // Phase-31 h33 — Pi → server diagnostic-log bridge.
    // Pi /output/'s browser console isn't visible in server stdout (the
    // CDP forwarding only covers the SSR Chromium tab spawned by the
    // server). To trace Pi-side issues — handle-drag, layout, broadcast —
    // we ship Pi-side logs through a tiny POST endpoint and echo them to
    // server stdout with a [pi-log] prefix.  Heavily rate-limited (one
    // payload per call, 4 KB cap) to keep an unhelpful client from
    // flooding the server.  Tagged so the operator can grep for them.
    if (req.method === "POST" && routePath === "/api/diag-log") {
      let parsed;
      try {
        parsed = await parseJsonBody(req, { maxBytes: 4 * 1024 });
      } catch (_) {
        sendJson(res, 400, { ok: false, error: "invalid-body" });
        return;
      }
      const tag = typeof parsed?.tag === "string" ? parsed.tag.slice(0, 32) : "pi";
      const message = typeof parsed?.message === "string" ? parsed.message.slice(0, 1024) : "";
      console.log(`[${tag}-log] ${message}`);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "GET" && routePath === "/api/live/snapshot") {
      const requestUrl = new URL(req.url || "/api/live/snapshot", "http://localhost");
      const sinceVersion = Number.parseInt(requestUrl.searchParams.get("sinceVersion") ?? "0", 10);
      const normalizedSince = Number.isFinite(sinceVersion) && sinceVersion > 0 ? sinceVersion : 0;
      const currentVersion = Number(liveSessionState.version ?? 0);
      const changed = currentVersion > normalizedSince;
      sendJson(res, 200, {
        ok: true,
        speechLanguage,
        changed,
        serverNowEpochMs: Date.now(),
        alienAmbienceReading: currentAlienAmbienceReading(),
        sinceVersion: normalizedSince,
        session: {
          version: currentVersion,
          updatedAt: liveSessionState.updatedAt,
          snapshot: liveSessionState.snapshot,
          lastMutation: liveSessionState.lastMutation,
        },
      });
      return;
    }

    if (routePath.startsWith("/api/platform")) {
      const searchParams = new URL(req.url || "/", "http://localhost").searchParams;
      if (await handlePlatformRoute(req, res, routePath, searchParams)) return;
      if (await platformExtensionHost.handleApiRoute(req, res, routePath, searchParams)) return;
      sendJson(res, 404, { error: `Unknown platform route: ${routePath}` });
      return;
    }

    if (routePath.startsWith("/api/")) {
      const searchParams = new URL(req.url || "/", "http://localhost").searchParams;
      if (await platformExtensionHost.handleApiRoute(req, res, routePath, searchParams)) return;
    }

    if (routePath === "/api/speech-language") {
      if (req.method === "GET") {
        sendJson(res, 200, { speechLanguage });
        return;
      }
      if (req.method === "POST") {
        const origin = req.headers.origin;
        if (origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) {
          sendJson(res, 403, { error: "Use the TT-Beamer dashboard to change the speech language." });
          return;
        }
        let body;
        try { body = await parseJsonBody(req, { maxBytes: 1024 }); }
        catch { sendJson(res, 400, { error: "Invalid speech language request." }); return; }
        if (body?.speechLanguage !== "de" && body?.speechLanguage !== "en") {
          sendJson(res, 400, { error: "Choose Deutsch or English." });
          return;
        }
        await saveSpeechLanguage(body.speechLanguage);
        sendJson(res, 200, { speechLanguage });
        return;
      }
    }

    if (req.method === "POST" && routePath === "/api/live/command") {
      let parsed;
      try {
        parsed = await parseJsonBody(req, { maxBytes: 2 * 1024 * 1024 });
      } catch (error) {
        const message = error instanceof Error ? error.message : "invalid JSON payload";
        if (message.includes("payload too large")) {
          sendJson(res, 413, { ok: false, error: "payload too large" });
          return;
        }
        sendJson(res, 400, { ok: false, error: "invalid JSON payload" });
        return;
      }
      const mutationType = normalizeNonEmptyString(parsed?.mutationType);
      if (!mutationType || !acceptLiveMutationType(mutationType)) {
        sendJson(res, 400, {
          ok: false,
          error: "invalid mutationType",
          code: "LIVE_COMMAND_INVALID_TYPE",
        });
        return;
      }
      if (mutationType === "camera-animation" || mutationType === "camera-automation") {
        res.writeHead(403).end();
        return;
      }
      const payload = isPlainObject(parsed?.payload) ? parsed.payload : {};
      const mutationId = normalizeNonEmptyString(parsed?.mutationId)
        ?? `cmd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const role = normalizeNonEmptyString(parsed?.role) ?? "control";
      const clientId = normalizeNonEmptyString(parsed?.clientId) ?? "http-command";
      const ack = await acceptCommandMutation({
        mutationType,
        payload,
        mutationId,
        role,
        clientId,
      });
      sendJson(res, 202, {
        ok: true,
        commandAccepted: true,
        mutationType,
        mutationId,
        version: ack?.version ?? liveSessionState.version,
        applied: Boolean(ack?.applied),
        duplicate: Boolean(ack?.duplicate),
        stale: Boolean(ack?.stale),
        overflow: Boolean(ack?.overflow),
        queueDepth: ack?.queueDepth ?? getLiveQueueSize(),
        serverTimestamp: ack?.serverTimestamp ?? liveSessionState.updatedAt,
        serverIngestTimestamp: ack?.serverIngestTimestamp ?? null,
      });
      return;
    }

    if (req.method === "GET" && routePath === "/api/live/telemetry") {
      sendJson(res, 200, {
        ok: true,
        schema: "tt-beamer.live-telemetry.v1",
        generatedAt: new Date().toISOString(),
        telemetry: buildLiveTelemetrySnapshot(),
      });
      return;
    }

    if (req.method === "GET" && routePath === "/api/boards") {
      const catalog = await loadBoardCatalog();
      sendJson(res, 200, catalog);
      return;
    }

    if (req.method === "GET" && routePath === "/api/resources") {
      const catalog = await loadResourceAssetCatalog();
      sendJson(res, 200, catalog);
      return;
    }

    if (req.method === "POST" && routePath === "/api/resources/animations") {
      await handleAnimationResourceUpload(req, res);
      return;
    }

    if (req.method === "DELETE" && routePath === "/api/resources/animations") {
      await handleAnimationResourceDelete(req, res);
      return;
    }

    if (req.method === "POST" && routePath === "/api/resources/sounds") {
      await handleSoundResourceUpload(req, res);
      return;
    }

    if (req.method === "DELETE" && routePath === "/api/resources/sounds") {
      await handleSoundResourceDelete(req, res);
      return;
    }

    // Per-board PACKAGE: a real .zip holding board definition, runtime
    // profile, align-mode profiles, the board image, and every GIF / MP4 /
    // sound the animations reference. Self-contained — share the exported
    // file and the receiver has everything they need.
    if (req.method === "GET" && routePath === "/api/boards/bundle-export") {
      const requestUrl = new URL(req.url || "/api/boards/bundle-export", "http://localhost");
      const boardId = normalizeNonEmptyString(requestUrl.searchParams.get("boardId"));
      if (!boardId) {
        sendJson(res, 400, { ok: false, error: "boardId required" });
        return;
      }
      const safeFileName = sanitizeBoardFileName(boardId);
      if (!safeFileName) {
        sendJson(res, 400, { ok: false, error: "invalid boardId" });
        return;
      }
      await builtinAddons.ensureDiscovered();
      await platformExtensionHost.ensureDiscovered?.();
      const extExportBoard = platformExtensionHost.getExtensionBoard?.(safeFileName) ?? null;
      if (extExportBoard?.metadata?.exportable === false) {
        sendJson(res, 403, { ok: false, error: "This built-in mode cannot be exported as a board package." });
        return;
      }
      if (extExportBoard && !extExportBoard.platform?.addon?.board?.editable) {
        sendJson(res, 403, { ok: false, error: "Add-on boards cannot be exported as board packages." });
        return;
      }
      // Phase 26: board JSON is now self-contained — both static
      // catalog data AND live-state fields live inline. The package
      // exports the unified board verbatim; no separate boardProfile
      // field is needed.
      let board = null;
      try {
        const boardRaw = await readFile(path.join(BOARD_STORAGE_DIR, `${safeFileName}.json`), "utf8");
        const parsed = JSON.parse(boardRaw);
        board = parsed?.board ?? parsed;
      } catch {
        const builtinSrc = builtinAddons.getBoard(safeFileName) ?? (extExportBoard?.platform?.addon?.board?.editable ? extExportBoard : null);
        if (!builtinSrc) {
          sendJson(res, 404, { ok: false, error: "board not found" });
          return;
        }
        board = structuredClone(builtinSrc);
        if (board.platform?.addon) {
          delete board.platform.addon;
          if (Object.keys(board.platform).length === 0) delete board.platform;
        }
      }
      const allProjection = await loadProjectionProfilesRaw();
      const projectionProfiles = allProjection[boardId] ?? {};
      if (Array.isArray(board.roomCatalog)) {
        board.roomCatalog = board.roomCatalog.map(room => projectionObjects.exportRoom(boardId, room));
      }

      const imagePaths = { boardImagePath: null };
      const imageEntries = new Map();
      const boardAssetsRoot = path.resolve(BOARD_ASSETS_DIR);
      const resourcesRoot = path.resolve(ROOT_DIR, "resources");
      for (const [packageField, metadataField] of Object.entries(BOARD_PACKAGE_IMAGE_FIELDS)) {
        const relPath = String(board?.metadata?.[metadataField] || "").replace(/^\/+/, "");
        if (!relPath) continue;
        try {
          const resolvedPath = path.resolve(ROOT_DIR, relPath);
          const inBoardAssets = resolvedPath.startsWith(boardAssetsRoot + path.sep);
          const inResources = resolvedPath.startsWith(resourcesRoot + path.sep);
          if (!inBoardAssets && !inResources) continue;
          let data = await readFile(resolvedPath).catch(() => null);
          if (!data) {
            const fallback = builtinAddons.resolveAssetFile(`/${relPath}`) ?? platformExtensionHost.resolveAddonAsset?.(`/${relPath}`);
            if (fallback) data = await readFile(fallback.filePath).catch(() => null);
          }
          if (!data) continue;
          imageEntries.set(relPath, { path: relPath, data });
          imagePaths[packageField] = relPath;
        } catch { /* the image may come from an external URL */ }
      }

      // Collect every /resources/... path referenced anywhere in
      // the unified board (animations, sound assets, etc.).
      const referencedPaths = new Set();
      const collectRefs = (node) => {
        if (!node) return;
        if (typeof node === "string") {
          const trimmed = node.trim();
          if (/^\/?resources\//i.test(trimmed)) {
            const resource = "/" + trimmed.replace(/^\/+/, "");
            referencedPaths.add(resource.slice(1));
            for (const language of ["de", "en"]) {
              const variant = speechAssetForLanguage(resource, language);
              if (variant !== resource) referencedPaths.add(variant.slice(1));
            }
          }
          return;
        }
        if (Array.isArray(node)) { for (const e of node) collectRefs(e); return; }
        if (typeof node === "object") for (const v of Object.values(node)) collectRefs(v);
      };
      collectRefs(board);

      // Read each resource file from disk (strictly confined to resources/).
      const resourceEntries = [];
      for (const relPath of referencedPaths) {
        try {
          const resolved = path.resolve(ROOT_DIR, relPath);
          if (!resolved.startsWith(resourcesRoot + path.sep)) continue;
          let buf = await readFile(resolved).catch(() => null);
          if (!buf) {
            const fallback = builtinAddons.resolveAssetFile(`/${relPath}`) ?? platformExtensionHost.resolveAddonAsset?.(`/${relPath}`);
            if (fallback) buf = await readFile(fallback.filePath).catch(() => null);
          }
          if (buf) resourceEntries.push({ path: relPath, data: buf });
        } catch { /* missing — skip silently */ }
      }

      // Assemble the zip. `package.json` carries the manifest; all referenced
      // files live at their canonical paths inside the archive.
      const manifest = {
        schema: BOARD_PACKAGE_SCHEMA,
        version: normalizeNonEmptyString(board?.metadata?.version) || "1.0.0",
        exportedAt: new Date().toISOString(),
        boardId,
        // Phase 29 D-07: filter the outgoing board payload to LIVE fields only.
        // Any DEAD field still lingering in in-memory state is silently dropped
        // before the v4 package is built.
        board: filterBoardToLiveFields(board),
        projectionProfiles,
        ...imagePaths,
        resourcePaths: resourceEntries.map((e) => e.path),
      };
      const zipEntries = [
        { path: "package.json", data: Buffer.from(JSON.stringify(manifest, null, 2), "utf8") },
        ...imageEntries.values(),
      ];
      for (const entry of resourceEntries) {
        if (!imageEntries.has(entry.path)) zipEntries.push(entry);
      }

      const zipBuffer = buildZipArchive(zipEntries);
      const downloadName = `tt-beamer-board-${safeFileName}-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.zip`;
      res.writeHead(200, {
        "content-type": "application/zip",
        "content-length": zipBuffer.length,
        "content-disposition": `attachment; filename="${downloadName}"`,
      });
      res.end(zipBuffer);
      return;
    }

    if (req.method === "POST" && routePath === "/api/boards/bundle-import") {
      // Phase 21-2: optional ?renameTo=<label> overrides the embedded
      // board.metadata.name so users can rename a package before import.
      const importUrl = new URL(req.url || "/api/boards/bundle-import", "http://localhost");
      const renameTo = String(importUrl.searchParams.get("renameTo") || "").trim().slice(0, 80);
      let body;
      try {
        body = await readRawBody(req, { maxBytes: 500 * 1024 * 1024 });
      } catch (error) {
        const message = error instanceof Error ? error.message : "invalid payload";
        if (message.includes("payload too large")) {
          sendJson(res, 413, { ok: false, error: "payload too large" });
          return;
        }
        sendJson(res, 400, { ok: false, error: "invalid payload" });
        return;
      }
      let entries;
      try {
        entries = parseZipArchive(body);
      } catch (error) {
        sendJson(res, 400, { ok: false, error: `not a valid board package (.zip): ${error?.message || error}` });
        return;
      }

      // Find the manifest.
      const fileMap = new Map(entries.map((e) => [e.path, e.data]));
      const manifestBuf = fileMap.get("package.json");
      if (!manifestBuf) {
        sendJson(res, 400, { ok: false, error: "package.json missing inside the zip" });
        return;
      }
      let manifest;
      try {
        manifest = JSON.parse(manifestBuf.toString("utf8"));
      } catch {
        sendJson(res, 400, { ok: false, error: "package.json inside the zip is invalid JSON" });
        return;
      }
      const schema = manifest?.schema;
      if (schema !== BOARD_PACKAGE_SCHEMA) {
        sendJson(res, 400, {
          ok: false,
          error: `Package format outdated (schema=${schema || "unknown"}). Re-export from a v0.29+ server.`,
          code: "SCHEMA_OUTDATED",
        });
        return;
      }
      // Phase 26: package format v3 carries the unified board
      // (static + live-state inline). Older v1/v2 packages with a
      // separate boardProfile field are rejected — pre-release, no
      // back-compat for old packages.
      const incomingBoard = manifest?.board;
      if (renameTo && incomingBoard && typeof incomingBoard === "object") {
        if (!incomingBoard.metadata || typeof incomingBoard.metadata !== "object") {
          incomingBoard.metadata = {};
        }
        incomingBoard.metadata.name = renameTo;
        // Phase 28 h6: also re-derive a fresh boardId from the new name
        // so the import lands as a NEW independent board instead of
        // overwriting whichever board the package was originally exported
        // from. Apply the same -2/-3 collision-suffix logic that
        // image-imports already use.
        const renamedBaseBoardId = sanitizeBoardFileName(renameTo);
        if (renamedBaseBoardId) {
          let candidate = renamedBaseBoardId;
          let candidatePath = path.join(BOARD_STORAGE_DIR, `${candidate}.json`);
          let suffix = 2;
          while (isBuiltinBoardId(candidate) || await pathExists(candidatePath)) {
            candidate = `${renamedBaseBoardId}-${suffix}`;
            candidatePath = path.join(BOARD_STORAGE_DIR, `${candidate}.json`);
            suffix += 1;
            if (suffix > 500) break;
          }
          incomingBoard.boardId = candidate;
          // Phase 28 h8: defaultAnimations entries embed a per-entry
          // boardId pointing back at the package's original board. The
          // server's autostart loop (buildDefaultAnimationsForBoard ->
          // line 3697 `def.boardId || targetBoardId`) preserves whatever
          // boardId is on the entry, so without this remap the imported
          // board's autostart animations would spawn under the original
          // boardId and the runtime would route them to the wrong board.
          // Same risk for nested clusterId references in cluster-scoped
          // entries — but cluster IDs are preserved 1:1 across import,
          // so only boardId needs rewriting here.
          if (Array.isArray(incomingBoard.defaultAnimations)) {
            for (const entry of incomingBoard.defaultAnimations) {
              if (entry && typeof entry === "object") {
                entry.boardId = candidate;
              }
            }
          }
        }
      }
      const normalized = normalizeBoardDefinition(incomingBoard, { source: "package-import", allowEmptyRoomCatalog: true });
      if (!normalized.ok) {
        sendJson(res, 400, { ok: false, error: "board package validation failed", issues: normalized.issues });
        return;
      }
      const board = normalized.board;
      const boardId = board.boardId;
      if (!(Number(incomingBoard.playAreaLayoutVersion) >= playAreaLayout.PLAY_AREA_LAYOUT_VERSION)) {
        Object.assign(board, playAreaLayout.migratePlayAreaProfile(incomingBoard));
      }
      const safeBoardId = sanitizeBoardFileName(boardId);
      if (!safeBoardId) {
        sendJson(res, 400, { ok: false, error: "invalid boardId" });
        return;
      }

      await mkdir(BOARD_ASSETS_DIR, { recursive: true });

      // Resources: write everything the manifest flagged, but NEVER overwrite
      // existing files. Skipping pre-existing resources means the same MP4
      // doesn't accumulate as copies when importing multiple boards that
      // reference it.
      let resourcesWritten = 0;
      let resourcesSkipped = 0;
      const resourcePaths = Array.isArray(manifest?.resourcePaths) ? manifest.resourcePaths : [];
      for (const relRaw of resourcePaths) {
        const rel = String(relRaw || "").replace(/^\/+/, "");
        if (!rel.startsWith("resources/") || rel.includes("..")) { resourcesSkipped++; continue; }
        const data = fileMap.get(rel);
        if (!data) { resourcesSkipped++; continue; }
        const resolved = path.join(ROOT_DIR, rel);
        if (!resolved.startsWith(ROOT_DIR)) { resourcesSkipped++; continue; }
        try {
          try { await stat(resolved); resourcesSkipped++; continue; } catch { /* new, proceed */ }
          await mkdir(path.dirname(resolved), { recursive: true });
          await writeFile(resolved, data);
          resourcesWritten++;
        } catch { resourcesSkipped++; }
      }

      // Import board images under distinct filenames and keep existing
      // references for packages that rely on locally available images.
      for (const [packageField, metadataField] of Object.entries(BOARD_PACKAGE_IMAGE_FIELDS)) {
        const imagePathInZip = String(manifest?.[packageField] || "").replace(/^\/+/, "");
        const imgBuf = fileMap.get(imagePathInZip);
        if (!imagePathInZip || !imgBuf?.length || imgBuf.length > IMAGE_IMPORT_MAX_BYTES) continue;
        if (imagePathInZip.startsWith("resources/")) {
          // The resource loop already wrote the file.
          board.metadata[metadataField] = `/${imagePathInZip}`;
          continue;
        }
        const ext = path.extname(imagePathInZip).slice(1).toLowerCase();
        const validExt = ["jpg", "jpeg", "png", "webp"].includes(ext) ? ext : "png";
        const prefix = metadataField === "imageSrc" ? safeBoardId : `${safeBoardId}-calibration`;
        const fileName = `${prefix}-${Date.now().toString(36)}.${validExt}`;
        try {
          await writeFile(path.join(BOARD_ASSETS_DIR, fileName), imgBuf);
          board.metadata[metadataField] = `/config/boards/assets/${fileName}`;
        } catch { /* keep the original reference */ }
      }

      // Phase 26: write the unified board JSON. The normalized
      // shape already includes profile fields (roomCatalog,
      // roomClusters, hitareaCalibration, playAreas, etc.),
      // pulled directly from manifest.board.
      await mkdir(BOARD_STORAGE_DIR, { recursive: true });
      const targetPath = path.join(BOARD_STORAGE_DIR, `${safeBoardId}.json`);
      const boardPayload = {
        schema: BOARD_IMPORT_SCHEMA,
        importedAt: new Date().toISOString(),
        board,
      };
      await writeFile(targetPath, JSON.stringify(boardPayload, null, 2) + "\n", "utf8");

      // Merge align-mode projection profiles.
      const projectionProfiles = manifest?.projectionProfiles;
      if (projectionProfiles && typeof projectionProfiles === "object") {
        await editProjectionProfiles(async all => {
          all[boardId] = {
            ...(all[boardId] && typeof all[boardId] === "object" ? all[boardId] : {}),
            ...projectionProfiles,
          };
          await saveProjectionProfilesRaw(all);
        });
      }

      sendJson(res, 200, { ok: true, boardId, resourcesWritten, resourcesSkipped });
      return;
    }

    if (req.method === "POST" && routePath === "/api/boards/import") {
      await handleBoardImport(req, res);
      return;
    }

    if (req.method === "POST" && routePath === "/api/boards/delete") {
      await handleBoardDelete(req, res);
      return;
    }

    if (req.method === "POST" && routePath === "/api/global-defaults") {
      await handleGlobalDefaultsSave(req, res);
      return;
    }

    if (req.method === "GET" && routePath === "/api/global-defaults") {
      try {
        const content = await readFile(GLOBAL_DEFAULTS_PATH, "utf8");
        const parsed = JSON.parse(content);
        // Phase 26: per-board profile data lives inline in each
        // config/boards/<id>.json now; synthesize boardProfiles
        // here so existing clients (which still expect the merged
        // shape on /api/global-defaults) keep working.
        const synthesized = await synthesizeBoardProfiles();
        const response = { ...parsed, boardProfiles: synthesized };
        // Always surface a fully-populated serverRendering block so the
        // dashboard Settings → System radios reflect the current state
        // on first paint. Disk-resident keys win; missing keys fall back
        // to hardware-aware defaults. The auto-detected encoder list
        // (read-only, populated by SSR boot) is layered on top.
        const detected = liveSessionState.snapshot?.serverRendering?.availableEncoders;
        const sr = (parsed && typeof parsed === "object" && parsed.serverRendering
          && typeof parsed.serverRendering === "object")
            ? parsed.serverRendering
            : {};
        const srDefaults = SERVER_RENDERING_DEFAULTS({
          available: Array.isArray(detected) ? detected : [],
        });
        response.serverRendering = {
          ...srDefaults,
          ...sr,
          ...(Array.isArray(detected) && detected.length > 0 ? { availableEncoders: detected } : {}),
        };
        // Phase 50 (2026-05-24, follow-up): include the live-session's
        // current selectedBoard so a fresh dashboard load (especially on
        // mobile where no localStorage hint exists yet) can pick the
        // correct board on the FIRST render instead of flashing BOARDS[0]
        // first and then switching when the WS snapshot arrives later.
        // Operator UAT: "es hat erst das falsche board (frostpunk) geladen
        // und dann nochmal ne minute gedauert bis es das richtige board
        // geladen hat". Best-effort: missing snapshot → field omitted →
        // dashboard falls back to localStorage / BOARDS[0] as before.
        const runtimeSelectedBoard = normalizeNonEmptyString(
          liveSessionState.snapshot?.selectedBoard,
        );
        if (runtimeSelectedBoard) {
          response.selectedBoard = runtimeSelectedBoard;
        }
        sendJson(res, 200, response);
      } catch {
        sendJson(res, 404, { error: "global defaults not found" });
      }
      return;
    }

    // Projection profiles — per-board server-side calibration profiles
    if (req.method === "GET" && routePath === "/api/projection-profiles") {
      const requestUrl = new URL(req.url || "/api/projection-profiles", "http://localhost");
      const boardId = normalizeNonEmptyString(requestUrl.searchParams.get("boardId"));
      if (!boardId) {
        sendJson(res, 400, { ok: false, error: "boardId required" });
        return;
      }
      const all = await loadProjectionProfilesRaw();
      const boardProfiles = all[boardId] && typeof all[boardId] === "object" ? all[boardId] : {};
      sendJson(res, 200, { ok: true, boardId, names: Object.keys(boardProfiles).sort() });
      return;
    }

    if (req.method === "GET" && routePath === "/api/projection-profiles/load") {
      const requestUrl = new URL(req.url || "/api/projection-profiles/load", "http://localhost");
      const boardId = normalizeNonEmptyString(requestUrl.searchParams.get("boardId"));
      const name = sanitizeProfileName(requestUrl.searchParams.get("name"));
      if (!boardId || !name) {
        sendJson(res, 400, { ok: false, error: "boardId and name required" });
        return;
      }
      const all = await loadProjectionProfilesRaw();
      const data = all[boardId]?.[name];
      if (!data) {
        sendJson(res, 404, { ok: false, error: "profile not found" });
        return;
      }
      sendJson(res, 200, { ok: true, boardId, name, data });
      return;
    }

    if (req.method === "POST" && routePath === "/api/projection-profiles") {
      let parsed;
      try {
        parsed = await parseJsonBody(req, { maxBytes: 128 * 1024 });
      } catch {
        sendJson(res, 400, { ok: false, error: "invalid JSON payload" });
        return;
      }
      const boardId = normalizeNonEmptyString(parsed?.boardId);
      const name = sanitizeProfileName(parsed?.name);
      const data = parsed?.data;
      if (!boardId || !name || !data || typeof data !== "object") {
        sendJson(res, 400, { ok: false, error: "boardId, name, data required" });
        return;
      }
      if (name.toLowerCase() === AUTO_CALIBRATED_PROFILE) {
        sendJson(res, 409, { error: "Save manual adjustments under a new profile name." });
        return;
      }
      const saved = await editProjectionProfiles(async all => {
        if (!all[boardId] || typeof all[boardId] !== "object") all[boardId] = {};
        if (parsed.createOnly === true && Object.keys(all[boardId]).some(key => key.toLowerCase() === name.toLowerCase())) {
          return false;
        }
        const base = sanitizeProfileName(parsed.basedOn);
        const previous = all[boardId][name]?.objectCalibration ?? (base && all[boardId][base]?.objectCalibration);
        const draft = parsed.includeObjectEdits === true && liveSessionState.snapshot.selectedBoard === boardId
          ? projectionObjects.alignmentDraft(boardId) : [];
        if (draft.length) {
          const active = all[boardId][projectionObjects.profileName(boardId)]?.objectCalibration ?? previous;
          const objects = new Map((active?.objects ?? []).map(item => [item.roomId, item]));
          for (const pose of draft) objects.set(pose.roomId, pose);
          all[boardId][name] = { ...data, objectCalibration: projectionObjects.profileCalibration(boardId, {
            surface: active?.surface, objects: [...objects.values()],
          }) };
        } else {
          all[boardId][name] = previous && !Object.hasOwn(data, "objectCalibration")
            ? { ...data, objectCalibration: previous } : data;
        }
        await saveProjectionProfilesRaw(all);
        projectionObjects.rememberAlignment(boardId, draft);
        return true;
      });
      if (saved) sendJson(res, 200, { ok: true, boardId, name });
      else sendJson(res, 409, { error: "A profile with this name already exists." });
      return;
    }

    if (req.method === "DELETE" && routePath === "/api/projection-profiles") {
      const requestUrl = new URL(req.url || "/api/projection-profiles", "http://localhost");
      const boardId = normalizeNonEmptyString(requestUrl.searchParams.get("boardId"));
      const name = sanitizeProfileName(requestUrl.searchParams.get("name"));
      if (!boardId || !name) {
        sendJson(res, 400, { ok: false, error: "boardId and name required" });
        return;
      }
      if (name.toLowerCase() === AUTO_CALIBRATED_PROFILE) {
        sendJson(res, 409, { error: "Auto calibrate updates this profile for the selected board." });
        return;
      }
      await editProjectionProfiles(async all => {
        if (!all[boardId]?.[name]) return;
        delete all[boardId][name];
        if (Object.keys(all[boardId]).length === 0) delete all[boardId];
        await saveProjectionProfilesRaw(all);
      });
      sendJson(res, 200, { ok: true, boardId, name });
      return;
    }

    // Phase 27 (B5/D-06): align-mode dirty-flag endpoint.
    if (req.method === "OPTIONS" && routePath === "/api/align-mode-dirty") {
      res.writeHead(204, { allow: "POST,OPTIONS" });
      res.end();
      return;
    }

    if (req.method === "POST" && routePath === "/api/align-mode-dirty") {
      // T-27-03: rate limit (max 1 accepted toggle per 100 ms) to prevent grace-timer reset DoS.
      const nowMs = Date.now();
      if (nowMs - _alignModeDirtyLastAcceptedMs < ALIGN_MODE_DIRTY_RATE_LIMIT_MS) {
        sendJson(res, 429, { ok: false, error: "rate-limited" });
        return;
      }
      let parsed;
      try { parsed = await parseJsonBody(req, { maxBytes: 1024 }); }
      catch { sendJson(res, 400, { ok: false, error: "invalid JSON payload" }); return; }
      // T-27-02: strict type validation — only boolean accepted.
      if (typeof parsed?.dirty !== "boolean") {
        sendJson(res, 400, { ok: false, error: "dirty must be a boolean" });
        return;
      }
      _alignModeDirtyLastAcceptedMs = nowMs;
      const dirty = parsed.dirty;
      // Phase 36 W0 (T9): observable stdout marker for the live-E2E rail.
      // The prefix `[align-mode-dirty] received dirty=` is grep-asserted by
      // test_phase36_align_handles.py::test_t9_dirty_flag_visible_on_dashboard.
      console.log(`[align-mode-dirty] received dirty=${Boolean(dirty)} from=http-post`);
      // Never accept dirty=true while align mode is OFF (e.g. stale or
      // board-switch race while no align handles are even mounted).
      if (dirty && !liveSessionState.snapshot.alignMode) {
        sendJson(res, 200, {
          ok: true,
          alignModeDirtyOnOutput: false,
          ignored: "align-mode-inactive",
        });
        return;
      }
      // Heartbeat semantics (D-06): if a still-dirty POST arrives during the grace window,
      // reset the timer so the flag stays set as long as /output/ keeps reporting dirty.
      if (dirty && _alignModeDirtyGraceTimer) {
        _startAlignModeDirtyGraceTimer();
      }
      _setAlignModeDirty(dirty, "post-endpoint");
      sendJson(res, 200, { ok: true, alignModeDirtyOnOutput: liveSessionState.snapshot.alignModeDirtyOnOutput });
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, {
        allow: "GET,HEAD,POST,OPTIONS",
      });
      res.end();
      return;
    }

    // Phase 46: legacy /favicon.ico probe served as the inline SVG icon
    // (same artwork as index.html / output.html link[rel=icon]). Many
    // browsers still auto-fetch /favicon.ico even when a <link rel=icon>
    // is declared; without this route the dev console gets a stray 404.
    if (routePath === "/favicon.ico" || routePath === "/favicon.svg") {
      const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#32D3A3"/><path d="M13.5 16L9 27h14L18.5 16z" fill="#06110C" fill-opacity="0.22"/><g fill="none" stroke="#06110C" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="6" width="22" height="10" rx="2"/><line x1="9" y1="9.5" x2="13" y2="9.5"/><line x1="9" y1="12.5" x2="13" y2="12.5"/><circle cx="16" cy="14.5" r="2.4" fill="#32D3A3"/><path d="M13.5 16L9 27h14L18.5 16z"/></g></svg>`;
      res.writeHead(200, {
        "content-type": "image/svg+xml",
        "cache-control": "public, max-age=86400",
      });
      res.end(FAVICON_SVG);
      return;
    }

    await handleStaticFile(req, res, routePath);
  } catch (error) {
    logErrorEvent("http-handler-error", error instanceof Error ? error.message : "unknown", {
      route: req.url || "/",
      method: req.method,
    });
    sendJson(res, 500, {
      error: "internal server error",
      detail: error instanceof Error ? error.message : "unknown",
    });
  }
});

attachLiveWebSocket(server);

// Phase 44: SSR is the only render path. The previous SSR_RENDER_HOST
// + SSR_PUBLISH env-var gating (added during the Phase 31 experimental
// rollout) is retired — `node server.mjs` now always boots the
// Chromium SSR tab + publisher, no opt-in required.
{
  (async () => {
    try {
      // Phase 43: server-restart no longer restores operator-triggered
      // animations. Only the default-animations pre-load (top-level,
      // synchronous, board-scoped) seeds runningAnimations on boot —
      // anything the operator triggered during the previous session is
      // dropped. runtime-active-animations.json is still written during
      // the session (so an SSR-tab in-session crash recovery could
      // theoretically read it) but the cold-server-start path ignores
      // it. Operator request 2026-05-16: "Bei Server Start sollen NUR
      // die autostart Animationen direkt starten ansonsten soll sich
      // nichts über einen neustart hinweg halten".

      // Phase-31 h41: load the persisted active projection grid so the
      // SSR Chromium tab — which spawns with a fresh user-data-dir and
      // therefore an empty localStorage — picks up the operator's
      // calibrated grid via live-hello on its first connect. The
      // applyLiveRuntimeSnapshot path on the SSR tab handles
      // runtime.lastAlignGridSnapshot (h40) and snaps the warp +
      // handles + polygons in lockstep.
      //
      // Phase 38 W5 (2026-05-11): operator UAT — "after server start the
      // board fills the entire screen with no mesh-warp distortion" (Bug B).
      // Root cause: when `runtime-active-grid.json` is absent (e.g. fresh
      // install, or operator never saved an align edit since the file was
      // introduced), this block leaves `runtime.lastAlignGridSnapshot` null
      // and `liveSessionState.version` at 0. Every client then falls back
      // through autoLoadRememberedProjectionProfile → applyDefaultAndCaptureSnapshot
      // → identity 3×3 grid → `hasGridDisplacements()` returns false →
      // postDrawMeshWarp returns at the "no warp" guard → fx-canvas is the
      // visible surface, board fills full screen.
      //
      // Fix (W5): if loadActiveGrid returns nothing, scan
      // config/boards/<id>.json for the active board and apply its
      // `lastUsedProfileName` from config/projection-profiles.json. Failing
      // that, pick the first available profile for the active board. The
      // SSR mesh-warp now has real geometry on cold boot — exactly what
      // the operator expects when xrandrv2 was their saved profile.
      try {
        let gridSeed = null;
        let gridSeedSource = "none";

        let preferredBootBoardId = normalizeNonEmptyString(liveSessionState.snapshot.selectedBoard);
        if (!preferredBootBoardId) {
          try {
            const rawActive = JSON.parse(await readFile(ACTIVE_BOARD_JSON_PATH, "utf8"));
            if (typeof rawActive?.boardId === "string" && rawActive.boardId.trim()) {
              preferredBootBoardId = rawActive.boardId.trim();
            }
          } catch { /* no active-board.json yet */ }
        }

        const gridRestored = await loadActiveGrid({ rootDir: ROOT_DIR });
        const restoredMatchesPreferred = Boolean(
          gridRestored && Array.isArray(gridRestored.points) && gridRestored.points.length > 0 &&
          (!preferredBootBoardId || gridRestored.boardId === preferredBootBoardId),
        );
        if (restoredMatchesPreferred) {
          let sanitizedProfileId = gridRestored.profileId || null;
          try {
            if (sanitizedProfileId) {
              const allProfiles = await loadProjectionProfilesRaw();
              const profileExistsOnAnyBoard = Object.values(allProfiles || {}).some(
                (boardProfiles) =>
                  boardProfiles
                  && typeof boardProfiles === "object"
                  && Object.prototype.hasOwnProperty.call(boardProfiles, sanitizedProfileId),
              );
              if (!profileExistsOnAnyBoard) {
                console.log(
                  `[active-grid] cleared stale profileId=${sanitizedProfileId}: `
                  + `not present in projection-profiles.json (orphan from test or removed profile)`,
                );
                sanitizedProfileId = null;
              }
            }
          } catch (sanitizeErr) {
            console.warn("[active-grid] profileId sanitization failed:", sanitizeErr?.message || sanitizeErr);
          }
          gridSeed = {
            boardId: gridRestored.boardId || preferredBootBoardId || null,
            srcXs: gridRestored.srcXs.slice(),
            srcYs: gridRestored.srcYs.slice(),
            points: gridRestored.points.map((p) => ({
              row: p.row, col: p.col, x: p.x, y: p.y,
            })),
            profileId: sanitizedProfileId,
            persistedAt: gridRestored.persistedAt || null,
          };
          gridSeedSource = "runtime-active-grid";
        } else if (gridRestored && preferredBootBoardId) {
          console.log(
            `[active-grid] ignoring cross-board/untagged grid (grid.boardId=${gridRestored.boardId ?? "none"}) `
            + `for active board=${preferredBootBoardId}; loading board's own saved profile instead.`,
          );
        }

        // W5 fallback path — when runtime-active-grid.json was missing, empty, or belonged to a different board!
        // Prioritize preferredBootBoardId first so the active board ALWAYS boots with its own calibrated grid!
        if (!gridSeed) {
          try {
            const storedBoards = await loadCanonicalBoardsFromStorage();
            const allProfiles = await loadProjectionProfilesRaw();
            const orderedBoards = preferredBootBoardId
              ? storedBoards.filter((b) => b?.boardId === preferredBootBoardId)
              : storedBoards;
            for (const board of orderedBoards) {
              const boardId = board?.boardId;
              if (!boardId) continue;
              const profilesForBoard = allProfiles[boardId];
              if (!profilesForBoard || typeof profilesForBoard !== "object") continue;
              const profileNames = Object.keys(profilesForBoard);
              if (profileNames.length === 0) continue;
              // Prefer board's remembered lastUsedProfileName when it exists,
              // otherwise the first sorted name (stable across reboots).
              const remembered = typeof board.lastUsedProfileName === "string"
                ? board.lastUsedProfileName
                : null;
              const pickName = remembered && profilesForBoard[remembered]
                ? remembered
                : profileNames.sort()[0];
              const data = profilesForBoard[pickName];
              if (data
                  && Array.isArray(data.srcXs)
                  && Array.isArray(data.srcYs)
                  && Array.isArray(data.points)
                  && data.points.length > 0) {
                gridSeed = {
                  boardId,
                  srcXs: data.srcXs.slice(),
                  srcYs: data.srcYs.slice(),
                  points: data.points.map((p) => ({
                    row: p.row, col: p.col, x: p.x, y: p.y,
                  })),
                  profileId: pickName,
                  persistedAt: null,
                };
                gridSeedSource = `projection-profile/${boardId}/${pickName}`;
                if (!normalizeNonEmptyString(liveSessionState.snapshot.selectedBoard)) {
                  liveSessionState.snapshot.selectedBoard = boardId;
                  liveSessionState.snapshot.shipAmbienceConfig = boardShipAmbience(readConfiguredBoard(boardId));
                }
                break;
              }
            }
          } catch (err) {
            console.warn("[active-grid w5] profile-fallback failed:", err?.message || err);
          }
        }

        if (preferredBootBoardId && !normalizeNonEmptyString(liveSessionState.snapshot.selectedBoard)) {
          const bootBoardDef = readConfiguredBoard(preferredBootBoardId);
          if (bootBoardDef) {
            liveSessionState.snapshot.selectedBoard = preferredBootBoardId;
            liveSessionState.snapshot.shipAmbienceConfig = boardShipAmbience(bootBoardDef);
          }
        }

        if (gridSeed) {
          if (!liveSessionState.snapshot.runtime) liveSessionState.snapshot.runtime = {};
          const resolvedGridBoardId = gridSeed.boardId || preferredBootBoardId || null;
          liveSessionState.snapshot.runtime.lastAlignGridSnapshot = {
            boardId: resolvedGridBoardId,
            srcXs: gridSeed.srcXs,
            srcYs: gridSeed.srcYs,
            points: gridSeed.points,
            profileId: gridSeed.profileId,
            // No client originated this — it came from disk. Use a
            // server sentinel so live-sync's originator filter won't
            // match any real client.
            originatorClientId: "server-disk-restore",
            at: gridSeed.persistedAt || new Date().toISOString(),
          };
          if (resolvedGridBoardId && !normalizeNonEmptyString(liveSessionState.snapshot.selectedBoard)) {
            liveSessionState.snapshot.selectedBoard = resolvedGridBoardId;
            liveSessionState.snapshot.shipAmbienceConfig = boardShipAmbience(readConfiguredBoard(resolvedGridBoardId));
          }
          useProjectionObjectProfile(liveSessionState.snapshot.selectedBoard, gridSeed, true);
          // h42: bump the live-session version so clients DO apply the
          // seeded snapshot via live-hello. shouldApplySnapshotVersion
          // rejects incomingVersion <= client.lastAppliedVersion, and
          // a fresh client starts with lastAppliedVersion=0; if the
          // server's version stays at 0, the live-hello snapshot is
          // dropped silently and the client's own auto-loaded grid
          // wins. Bumping to 1 lets the gate pass so the disk-restored
          // grid lands on every client immediately on connect.
          liveSessionState.version = Math.max(1, Number(liveSessionState.version || 0) + 1);
          liveSessionState.updatedAt = new Date().toISOString();
          console.log(
            `[active-grid] restored profile=${gridSeed.profileId} `
            + `srcXs=${gridSeed.srcXs.length} srcYs=${gridSeed.srcYs.length} `
            + `points=${gridSeed.points.length} `
            + `version=${liveSessionState.version} `
            + `source=${gridSeedSource}`,
          );
        } else {
          console.log("[active-grid] no persisted profile available — SSR will boot at identity");
        }
      } catch (err) {
        console.warn("[active-grid] load failed:", err?.message || err);
      }
      // 2026-05-14 boot-race fix: attach the /api/webrtc/signal WebSocket
      // upgrade handler BEFORE the mediasoup boot. Without this, the HTTP
      // server is listening but `/api/webrtc/signal` has no upgrade handler
      // during the multi-second mediasoup boot — Firefox sees "Can't
      // connect" and the receiver waits the full 10 s ws-open timeout
      // before retrying. With the handler attached early, the WS opens
      // immediately; per-RPC handlers return "router-not-ready" until the
      // router boots, and the receiver's INITIAL_CONNECT 300 ms silent-
      // retry path picks up the moment it's ready.
      signalingState = attachWebRtcSignaling(server);
      // Phase 32 D-B4: purge any stale mediasoup-worker process from a prior
      // crashed server run before booting the new Worker. This frees the RTC
      // port range (40000-40100) and clears dangling state.
      console.log("[server] purging stale mediasoup-worker (D-B4 / Phase 33-02-T3 PID-scoped)");
      await purgeStaleMediasoupWorker();
      await bootMediasoupRouter();
      // Phase 33 Plan 02-T1 (Suspect 8): when the mediasoup-worker auto-respawns
      // after a `worker.died` event, broadcast `producer-ready` to the still-
      // connected consumers so they jump out of their backoff window. The
      // SSR Chromium tab will re-attach + re-publish on its own restart path
      // (or the next health-ping breach triggers it).
      setOnRouterRecreated(() => {
        try { signalingState?.broadcastProducerReady?.(); } catch (err) {
          console.warn(`[server] broadcastProducerReady from router-recreated failed: ${err?.message ?? err}`);
        }
      });
      // Best-effort: pre-warm the mediasoup-client browser bundle so the
      // first SSR-tab fetch is instant. Failure is non-fatal — the route
      // will rebuild on demand.
      ensureMediasoupClientBundle().catch((err) => {
        console.warn(`[server] mediasoup-client pre-warm failed: ${err?.message ?? "unknown"}`);
      });
      // Phase 33 Plan 01-T3 (Suspect 7): wire render-host → consumer signal.
      // The render-host invokes onHostDown when its CDP health-ping breaches
      // the 3-failures-in-15s threshold OR Chromium browser disconnects. The
      // signaling layer fans out a `render-host-down` text frame to every
      // open consumer WS, so the Pi UI flips to the actionable
      // "Render host crashed" overlay instead of the generic reconnect banner.
      // Phase 33 Plan 02-T2 (Suspect 6): wire publisher-WS watchdog.
      const ssrHost = bootSsrRenderHost({
        port: PORT,
        autoStart: true,
        onHostDown: () => {
          try { signalingState?.broadcastRenderHostDown?.(); } catch (err) {
            console.warn(`[server] broadcastRenderHostDown failed: ${err?.message ?? err}`);
          }
        },
        getPublisherWsAgeMs: () => {
          try { return signalingState?.getPublisherWsAgeMs?.() ?? -1; }
          catch { return -1; }
        },
      });
      setActiveSsrRenderHost(ssrHost);
      // Phase 31 Plan 05 Task 2b step 6: surface the auto-detection result
      // to the System & Performance UI's Detected-encoders badge. The badge
      // reads `serverRendering.availableEncoders` from /api/global-defaults
      // (response is enriched here), or — when live-sync push is wired in
      // a follow-up — from a snapshot listener.
      // h17: poll the SSR host status until encoderConfig is resolved
      // (start() sets it synchronously after spawn). Fire-and-forget —
      // the rest of server boot doesn't depend on this.
      // h18: extracted into a reusable helper so the
      // serverRendering-update path can re-publish after a host restart.
      async function refreshServerInfoFromActiveHost(host = ssrHost) {
        const startedAt = Date.now();
        const TIMEOUT_MS = 15000;
        while (Date.now() - startedAt < TIMEOUT_MS) {
          const status = host?.getStatus?.();
          if (status?.encoderConfig) {
            const enc = status.encoderConfig;
            try {
              if (enc.available) {
                if (!liveSessionState.snapshot.serverRendering) {
                  liveSessionState.snapshot.serverRendering = {};
                }
                liveSessionState.snapshot.serverRendering.availableEncoders = enc.available;
                // Phase 50 (2026-05-24): broadcast a config-update so the
                // dashboard's Settings → System "Detected:" badge picks up
                // the freshly-resolved encoder list. Without this, the
                // dashboard's initial /api/global-defaults fetch (which
                // happens before encoder probing finishes) saw no
                // availableEncoders → badge stuck at "(auto-detection in
                // progress…)" forever.
                try {
                  broadcastLiveSession("global-config-update", {
                    target: "config/global-defaults.json",
                    savedAt: new Date().toISOString(),
                    source: "encoder-detection",
                  });
                } catch (broadcastErr) {
                  console.warn(
                    "[server] encoder-list broadcast failed:",
                    broadcastErr?.message || broadcastErr,
                  );
                }
              }
              if (signalingState?.setServerInfo) {
                signalingState.setServerInfo({
                  encoder: String(enc.encoder || "unknown"),
                  encoderSource: String(enc.source || "auto"),
                  availableEncoders: Array.isArray(enc.available) ? enc.available.join(",") : "",
                  qualityPreset: String(enc.preset || "balanced"),
                  bitrateBps: Number(enc.bitrate || 0),
                  streamBitrateMbps: Number(enc.streamBitrateMbps || 0),
                  fpsTarget: Number(enc.fpsTarget || 30),
                  keyframeIntervalSec: Number(enc.keyframeIntervalSec || 2),
                  x264Preset: String(enc.x264Preset || ""),
                  // Phase 50 (2026-05-24, follow-up): publish codec +
                  // content-hint so the /output/ overlay can show the
                  // operator's chosen optimization mode. Lets the
                  // operator confirm at a glance "yes, I'm on VP9 +
                  // detail" without leaving /output/.
                  codecPreference: String(enc.codecPreference || "h264"),
                  contentHint: String(enc.contentHint || "default"),
                  vp9MaxBitrateMbps: Number.isFinite(enc.vp9MaxBitrateMbps) ? enc.vp9MaxBitrateMbps : 0,
                  receiverJitterBufferMs: Number.isFinite(enc.receiverJitterBufferMs) ? enc.receiverJitterBufferMs : 0,
                });
                console.log(
                  `[server] serverInfo published — encoder=${enc.encoder} preset=${enc.preset} bitrate=${enc.bitrate} fpsTarget=${enc.fpsTarget}`,
                );
              }
            } catch (err) {
              console.warn(`[server] availableEncoders snapshot wire failed: ${err?.message ?? "unknown"}`);
            }
            return;
          }
          await new Promise((r) => setTimeout(r, 250));
        }
        console.warn("[server] encoder-config snapshot timed out — diagnostic overlay will lack encoder info");
      }
      // h18: kick off the initial poll. Fire-and-forget — boot doesn't
      // wait. We expose the helper on globalThis so the
      // serverRendering-update mutation handler in applyMutation()
      // can re-call it after a host restart, refreshing the consumer's
      // diagnostic overlay's serverInfo with the new preset/bitrate
      // immediately instead of leaving stale h17 boot-time data.
      globalThis.__ttbRefreshServerInfo = refreshServerInfoFromActiveHost;
      void refreshServerInfoFromActiveHost();
    } catch (err) {
      console.error(`[server] SSR boot failed: ${err?.message ?? "unknown"}`);
      process.exit(1);
    }
  })();
}

let shuttingDown = false;
async function shutdownServer(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("[server] Shutting down SSR render host…");
  try { await cameraReceiver.stop(); } catch (err) { console.error(err); }
  try { await flushRunningAnimations(); } catch (err) { console.error(err); }
  try { await flushActiveGrid(); } catch (err) { console.error(err); }
  try { await shutdownSsrRenderHost(); } catch (err) { console.error(err); }
  try { await shutdownMediasoupRouter(); } catch (err) { console.error(err); }
  process.exit(exitCode);
}
process.on("SIGINT", () => void shutdownServer());
process.on("SIGTERM", () => void shutdownServer());

function readConfiguredBoard(boardId) {
  const safeFileName = sanitizeBoardFileName(boardId);
  if (!safeFileName) return null;
  const filePath = path.join(BOARD_STORAGE_DIR, `${safeFileName}.json`);
  if (existsSync(filePath)) {
    try {
      const st = statSync(filePath);
      const hit = configuredBoardCache.get(safeFileName);
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
        return hit.board;
      }
      const outer = JSON.parse(readFileSync(filePath, "utf8"));
      const inner = outer?.board ?? outer;
      if (isOrphanedAddonOverride(inner)) {
        configuredBoardCache.delete(safeFileName);
        return null;
      }
      const merged = mergeAddonMetadataIntoStoredBoard(inner);
      configuredBoardCache.set(safeFileName, { mtimeMs: st.mtimeMs, size: st.size, board: merged });
      return merged;
    } catch {
      configuredBoardCache.delete(safeFileName);
    }
  } else {
    configuredBoardCache.delete(safeFileName);
  }
  const builtinBoard = builtinAddons?.getBoard?.(boardId) ?? readBuiltinBoardPackageSync(ROOT_DIR, boardId);
  if (builtinBoard) return builtinBoard;
  const addon = platformExtensionHost?.getExtensionBoard?.(boardId) ?? null;
  return addon ? enrichAddonBoardWithPlatformState(addon) : null;
}

// Phase 26: read defaultAnimations from the board's unified JSON
// (config/boards/<id>.json) instead of global-defaults.boardProfiles.
function buildDefaultAnimationsForBoard(targetBoardId) {
  try {
    const inner = readConfiguredBoard(targetBoardId);
    if (!isPlainObject(inner)) return [];
    const defaults = Array.isArray(inner.defaultAnimations) ? [...inner.defaultAnimations] : [];
    const rooms = new Set((inner.roomCatalog ?? []).map(room => room.id));
    for (const definition of inner.roomFx?.animations ?? []) {
      if (!Array.isArray(definition.defaultRoomIds)) continue;
      for (const roomId of new Set(definition.defaultRoomIds.slice(0, 64))) {
        if (!rooms.has(roomId) || defaults.some(entry => entry.type === definition.id && entry.roomId === roomId)) continue;
        defaults.push({ ...definition, type: definition.id, scope: "room", roomId, animationName: definition.name,
          roomAssetType: definition.assetType, roomAssetRef: definition.assetRef });
      }
    }
    return defaults
      .filter((def) => def?.type && def?.scope)
      .map((def) => ({
        id: `default-${targetBoardId}-${def.roomId || def.type}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        boardId: def.boardId || targetBoardId,
        type: def.type,
        animationName: def.animationName ?? def.type,
        scope: def.scope || "room",
        roomId: def.roomId ?? null,
        clusterId: def.clusterId ?? null,
        clusterName: def.clusterName ?? null,
        roomAssetType: def.roomAssetType ?? "coded",
        roomAssetRef: def.roomAssetRef ?? def.type,
        soundAssetRef: def.soundAssetRef ?? "none",
        soundLoop: def.soundLoop !== false,
        intensity: def.intensity ?? 0.8,
        speed: def.speed ?? 1,
        opacity: def.opacity ?? 0.9,
        soundVolume: def.soundVolume ?? 1,
        rotationDeg: def.rotationDeg ?? 0,
        stretchToPolygon: def.stretchToPolygon !== false,
        widthScale: def.widthScale ?? 1,
        heightScale: def.heightScale ?? 1,
        offsetXScale: def.offsetXScale ?? 0,
        offsetYScale: def.offsetYScale ?? 0,
        fadeEnabled: def.fadeEnabled === true,
        fadeDurationMs: def.fadeDurationMs ?? 800,
        // Phase 21-1: carry colorHex so autostarted solid-color
        // animations come back up with the user's chosen color
        // instead of the factory #ff0000 default.
        ...(typeof def.colorHex === "string" && /^#[0-9a-f]{6}$/i.test(def.colorHex)
          ? { colorHex: def.colorHex }
          : {}),
        hold: true,
        durationMs: null,
        startedAtEpochMs: Date.now(),
      }));
  } catch {
    return [];
  }
}

await builtinAddons.ensureDiscovered();
await platformExtensionHost.ensureDiscovered();

// Auto-start default animations on server startup — only for the
// ACTIVE board (taken from runtime-active-animations.json#boardId),
// not every board on disk. Pre-loading defaults for boards that
// aren't selected wastes asset cache slots and adds noise to the
// snapshot fanout. If no persisted boardId is available we fall
// back to the first board file we find on disk so a fresh install
// still has something to render.
try {
  let activeBoardId = null;
  try {
    const srcPath = process.env.TT_BEAMER_ACTIVE_BOARD_PATH
      ? ACTIVE_BOARD_JSON_PATH
      : path.join(ROOT_DIR, "config", "runtime-active-animations.json");
    const raw = readFileSync(srcPath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.boardId === "string") activeBoardId = parsed.boardId;
  } catch { /* missing or unparseable — fall back below */ }

  if (activeBoardId && !readConfiguredBoard(activeBoardId)) {
    activeBoardId = null;
  }

  if (!activeBoardId) {
    try {
      const entries = readdirSync(BOARD_STORAGE_DIR, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".json") || entry.name.startsWith(".")) continue;
        const candidateId = entry.name.replace(/\.json$/, "");
        if (!readConfiguredBoard(candidateId)) continue;
        activeBoardId = candidateId;
        break;
      }
    } catch { /* dir missing — fall back to built-in add-ons */ }
  }

  if (!activeBoardId) {
    const fallbackBuiltins = [
      ...builtinAddons.getBoards(),
      ...(platformExtensionHost.getEditableExtensionBoards?.() || []),
    ].sort((a, b) => a.boardId.localeCompare(b.boardId));
    activeBoardId = fallbackBuiltins[0]?.boardId ?? null;
  }

  if (activeBoardId) {
    // Phase 58 hotfix: persist the active board for codec resolution +
    // selection persistence, and (one-time) re-sync the SSR codec — the
    // host booted before the active board was known, so on a fresh install
    // (no active-board.json yet) its cold-boot codec guess may be wrong.
    void persistActiveBoardId(activeBoardId)
      .then(() => {
        // Wait until the freshly-booted host has resolved its codec, then
        // re-sync once (active-board.json is now written, so resolveEffective-
        // Codec reads the right board). No-op unless the cold-boot guess was
        // wrong (e.g. fresh install with no active-board.json yet).
        const refreshServerInfo = globalThis.__ttbRefreshServerInfo;
        return typeof refreshServerInfo === "function"
          ? refreshServerInfo().then(() => maybeRestartSsrForCodec("boot"))
          : undefined;
      })
      .catch(() => {});
    const boardDefaults = buildDefaultAnimationsForBoard(activeBoardId);
    if (!liveSessionState.snapshot.runtime) liveSessionState.snapshot.runtime = {};
    liveSessionState.snapshot.runtime.boardId = activeBoardId;
    liveSessionState.snapshot.runtime.selectedBoard = activeBoardId;
    liveSessionState.snapshot.runtime.selectedLayout = activeBoardId;
    liveSessionState.snapshot.selectedBoard = activeBoardId;
    liveSessionState.snapshot.selectedLayout = activeBoardId;
    liveSessionState.snapshot.shipAmbienceConfig = boardShipAmbience(readConfiguredBoard(activeBoardId));
    if (boardDefaults.length > 0) {
      liveSessionState.snapshot.runtime.runningAnimations = boardDefaults;
      liveSessionState.version = 1;
      liveSessionState.updatedAt = new Date().toISOString();
      console.log(
        `[default-animations] Pre-loaded ${boardDefaults.length} default animation(s) for board ${activeBoardId}`,
      );
    }
  }
} catch (error) {
  console.warn("[default-animations] Could not load defaults:", error?.message || error);
}

// Phase 28 B5 — synchronously ensure the asset manifest is ready BEFORE the
// HTTP listener accepts requests. Synthesis is idempotent (sha256[:12] of every
// file in resources/animations + resources/sounds); existing entries with
// matching hashes preserve their mtime to keep the manifest stable across boots.
try {
  await ensureAssetManifestOnBoot();
} catch (error) {
  console.warn(
    "[asset-manifest] boot synthesis failed (continuing without manifest):",
    error?.message || error,
  );
}

// Mid-game board camera watchdog: if a previously streaming Pi camera silently stalls (>=25s)
// or freezes on identical frames mid-session, automatically run Pi USB self-heal without
// requiring a manual server restart, and notify open dashboards / Xeno AI immediately.
let lastObservedCameraHealth = null;
const midGameCameraWatchdogTimer = setInterval(() => {
  const snap = cameraInput()?.snapshot?.();
  if (!snap) return;
  const healthKey = `${snap.status}|${snap.healing ? 1 : 0}|${snap.frozen ? 1 : 0}`;
  if (healthKey !== lastObservedCameraHealth) {
    lastObservedCameraHealth = healthKey;
    platformExtensionHost.notifyCameraStatusChanged();
  }
  if (!outputCamera.enabled) return;
  const piAddr = fixedCameraAddress ?? readPairedCameraAddress(PAIRED_CAMERA_PATH);
  if (!piAddr || isLoopbackPeerAddress(piAddr)) return;
  const aiBusy = Boolean(platformExtensionHost.isBackgroundInstallActive?.());
  if (aiBusy || snap.healing || snap.framesReceived <= 0) return;
  const midGameStalled = snap.status === "frozen" || (snap.status === "stale" && (snap.staleMs ?? 0) >= 25_000);
  if (!midGameStalled) return;
  const listenPort = server.address()?.port;
  const announcedIp = getAnnouncedIp();
  if (!listenPort || !announcedIp) return;
  const reason = snap.status === "frozen" ? "mid-game-camera-frozen" : "mid-game-camera-stale";
  const recovery = piOutput.recoverCameraAfterFailure(piAddr, announcedIp, listenPort, {
    reason,
    isStreaming: () => Boolean(outputCamera.latestFrame()),
    onStateChange: (st) => {
      outputCamera.setHealingState(st);
      platformExtensionHost.notifyCameraStatusChanged();
    },
  });
  if (recovery) {
    console.warn(`[pi-output] Board camera ${snap.status} mid-game (${snap.status === "frozen" ? `${Math.round((snap.frozenMs ?? 0) / 1000)}s identical` : `${Math.round((snap.staleMs ?? 0) / 1000)}s stale`}) — starting automatic USB recovery…`);
    void recovery.then((healRes) => {
      if (!healRes) return;
      console.info(`[pi-output] Mid-game camera self-heal completed (${healRes.camera?.status || "done"}).`);
    }).catch((err) => console.warn("[pi-output] Mid-game camera self-heal failed:", err.message));
  }
}, 5_000);
midGameCameraWatchdogTimer.unref?.();

server.on("close", () => {
  clearInterval(midGameCameraWatchdogTimer);
  managedVision.stop();
  void cameraReceiver.stop();
});
server.listen(PORT, HOST, () => {
  if (process.stdout.isTTY) {
    try { process.stdout.write("\x1b]0;TableTop Beamer\x07"); } catch {}
  }
  syncCameraStreamModeForBoard(getPlatformActiveBoardId());
  void releaseUpdater.check();
  if (!outputCamera.enabled) cameraReceiver.start();
  managedVision.start(server.address().port, {
    hasCamera: () => Boolean(cameraInput().latestFrame()),
    isRequested: () => cameraAutomation.status().enabled || cameraObservationViews > 0,
  });
  logSessionEvent("server-start", {
    host: HOST,
    port: PORT,
    logPath: LIVE_LOG_PATH,
  });
  console.log(`TT Beamer server listening on http://${HOST}:${PORT}`);
});
