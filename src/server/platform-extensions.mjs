// Generic Platform Extension Host & Shared AI/TTS Core Facade (Step 5).
// Decouples game-specific companions, importers, and solo-AI modules from the TT-Beamer core.
// Supports built-in reference extensions plus user-dropped extensions under `extensions/<id>/index.mjs`.

import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  ADDON_SDK_VERSION,
  buildVirtualAddonBoard,
  buildVirtualAddonBoards,
  createAddonStorage,
  defineAddonBoard,
  defineAddonCameraModels,
  defineAddonModels,
  defineAddonSettings,
  getAddonDataDir,
  normalizeAddonRoutePath,
  resolveAddonModelPath,
} from "./addon-sdk.mjs";
import { registerCameraModelPresets, unregisterCameraModelPresets } from "./camera-vision.mjs";
import { PROVIDER_CATALOG } from "./xeno-ai-credentials.mjs";

export function createGenericAiTtsService({
  providers = null,
  voiceService = null,
  credentialsStore = null,
  getSpeechLanguage = () => "en",
} = {}) {
  return {
    getCapabilities() {
      const activeProvider = credentialsStore?.getActiveProvider?.() ?? null;
      const entry = PROVIDER_CATALOG.find(p => p.id === activeProvider) || null;
      return {
        aiAvailable: Boolean(providers && credentialsStore),
        activeProvider,
        activeProviderLabel: entry?.label || activeProvider,
        activeProviderKind: entry?.kind || null,
        activeModel: credentialsStore?.getModel?.() ?? null,
        ttsAvailable: Boolean(voiceService),
        language: getSpeechLanguage(),
      };
    },

    async getProviderStatus() {
      if (!providers || !credentialsStore) {
        return {
          configured: false,
          ready: false,
          verified: false,
          providerId: null,
          providerLabel: null,
          providerKind: null,
          activeModel: "",
          accountLabel: null,
          detail: "AI provider service is not configured.",
        };
      }
      const providerId = credentialsStore.getActiveProvider?.() ?? null;
      const entry = PROVIDER_CATALOG.find(p => p.id === providerId) || null;
      const activeModel = credentialsStore.getModel?.(providerId) ?? "";
      const readiness = typeof providers.getAccessReadiness === "function"
        ? await providers.getAccessReadiness().catch(() => null)
        : null;
      const activeStatus = readiness?.activeStatus || null;
      return {
        configured: Boolean(activeStatus?.authenticated || readiness?.ready),
        ready: Boolean(readiness?.ready),
        verified: Boolean(activeStatus?.verified || readiness?.verified),
        providerId,
        providerLabel: entry?.label || providerId,
        providerKind: entry?.kind || null,
        activeModel,
        accountLabel: activeStatus?.accountLabel || null,
        detail: readiness?.detail || activeStatus?.detail || "",
      };
    },

    async promptAi(req = {}) {
      if (!providers) {
        return { ok: false, error: "AI provider service is not configured." };
      }
      const invokeFn = typeof providers.invokeGenericPrompt === "function"
        ? providers.invokeGenericPrompt
        : (typeof providers.runTurn === "function" ? providers.runTurn : null);
      if (!invokeFn) {
        return { ok: false, error: "AI provider service does not support generic prompts." };
      }
      try {
        const res = await invokeFn(req);
        if (res && typeof res === "object" && "ok" in res) {
          return res;
        }
        return { ok: true, result: res };
      } catch (err) {
        return { ok: false, error: err?.message || String(err) };
      }
    },

    async testConnection() {
      if (!providers || typeof providers.testConnection !== "function") {
        return { ok: false, error: "AI provider service is not configured." };
      }
      try {
        const res = await providers.testConnection();
        const entry = PROVIDER_CATALOG.find(p => p.id === res?.providerId) || null;
        return { ...res, providerLabel: entry?.label || res?.providerId || "" };
      } catch (err) {
        return { ok: false, error: err?.message || String(err) };
      }
    },

    getVoiceClip: (clipId) => voiceService?.getClip?.(clipId) ?? null,
    async speak({ text, language = null, voiceModel = null, voiceProfile = null } = {}) {
      const clean = String(text || "").trim();
      if (!clean) return { ok: false, error: "Empty narration text." };
      if (!voiceService || typeof voiceService.synthesize !== "function") {
        return { ok: false, text: clean, synthesized: false };
      }
      try {
        const audio = await voiceService.synthesize({
          text: clean,
          language: language ?? getSpeechLanguage(),
          ...(voiceModel ? { modelId: voiceModel } : {}),
          ...(voiceProfile ? { voiceProfile } : {}),
        });
        return { ok: true, text: clean, synthesized: true, audio };
      } catch (err) {
        return { ok: false, text: clean, synthesized: false, error: err?.message || String(err) };
      }
    },
  };
}

export function createPlatformExtensionHost({
  platformService,
  aiTtsService = null,
  getBoard,
  persistBoardProfile = null,
  getCameraFrame = null,
  getVisionObjects = null,
  broadcastLiveMessage = null,
  extensionsDir = null,
  builtinAddonsDir = null,
  isExtensionDisabled = null,
  hostHelpers = {},
}) {
  const extensions = new Map();
  const publicMetaCache = new Map(); // extensionId -> lightweight public meta (without rawBoard / room geometry)
  const virtualBoardCache = new Map(); // boardId (lowercase) -> cached virtual board object
  const apiRoutes = []; // [{ extensionId, prefix, handler }]
  const lifecycleHooks = new Map(); // extensionId -> { isBoardOverlayActive, onBoardChanged, onTrackReading, getLiveSnapshotSlice }
  const addonAssets = new Map(); // routePath -> { extensionId, filePath, allowedBaseDir }
  const addonResources = new Set(); // "/resources/..."
  const boardFieldNormalizers = new Map(); // fieldName -> { extensionId, fn }
  let discoveryPromise = null;

  function normalizeExtensionRoutePath(extensionId, rawPath) {
    return normalizeAddonRoutePath(extensionId, rawPath);
  }

  function buildHostApi(extensionId) {
    const resolvedExtDir = extensionsDir || path.join(process.cwd(), "extensions");
    const storage = /^[a-z0-9][a-z0-9-]{0,63}$/.test(extensionId)
      ? createAddonStorage(extensionId, resolvedExtDir)
      : null;
    const ai = {
      getStatus: () => aiTtsService?.getProviderStatus?.() ?? Promise.resolve({
        configured: false,
        ready: false,
        verified: false,
        providerId: null,
        providerLabel: null,
        providerKind: null,
        activeModel: "",
        accountLabel: null,
        detail: "AI unavailable",
      }),
      getCapabilities: () => aiTtsService?.getCapabilities?.() ?? { aiAvailable: false, ttsAvailable: false },
      prompt: (req) => aiTtsService ? aiTtsService.promptAi(req) : Promise.resolve({ ok: false, error: "AI unavailable" }),
      testConnection: () => aiTtsService?.testConnection?.() ?? Promise.resolve({ ok: false, error: "AI unavailable" }),
    };
    const board = (targetBoardId) => {
      const bid = targetBoardId || extensions.get(extensionId)?.board?.id || extensionId;
      return buildContext(bid, extensionId);
    };
    return {
      sdkVersion: ADDON_SDK_VERSION,
      extensionId,
      storage,
      board,
      getDataDir: () => getAddonDataDir(extensionId, resolvedExtDir),
      getModelPath: (modelIdOrFileName) => {
        const record = extensions.get(extensionId);
        const match = Array.isArray(record?.models)
          ? record.models.find(m => m.id === modelIdOrFileName || m.fileName === modelIdOrFileName)
          : null;
        return resolveAddonModelPath(
          extensionId,
          match ? match.fileName : modelIdOrFileName,
          resolvedExtDir,
        );
      },
      getCameraSnapshot: () => getCameraFrame?.() ?? null,
      vision: {
        getObjects: (modelId) => getVisionObjects?.(modelId) ?? null,
      },
      boards: {
        read: (boardId) => getBoard?.(boardId) ?? null,
        persistProfile: (boardId, patch) => persistBoardProfile ? persistBoardProfile(boardId, patch) : Promise.resolve(false),
      },
      broadcast: (envelope) => {
        if (typeof broadcastLiveMessage === "function") broadcastLiveMessage(envelope);
      },
      registerApiRoute: (prefix, handler) => {
        if (typeof prefix !== "string" || !prefix.startsWith("/api/") || typeof handler !== "function") return;
        const cleanPrefix = prefix.trim();
        const idx = apiRoutes.findIndex(r => r.extensionId === extensionId && r.prefix === cleanPrefix);
        if (idx >= 0) apiRoutes[idx] = { extensionId, prefix: cleanPrefix, handler };
        else apiRoutes.push({ extensionId, prefix: cleanPrefix, handler });
      },
      registerLifecycleHooks: (hooks = {}) => {
        if (hooks && typeof hooks === "object") {
          lifecycleHooks.set(extensionId, hooks);
        }
      },
      registerAssetMap: (entries = []) => {
        for (const item of Array.isArray(entries) ? entries : []) {
          if (!item || typeof item.route !== "string" || typeof item.filePath !== "string" || typeof item.allowedBaseDir !== "string") continue;
          addonAssets.set(item.route, { extensionId, filePath: item.filePath, allowedBaseDir: item.allowedBaseDir });
          if (item.route.startsWith("/resources/")) addonResources.add(item.route);
        }
      },
      registerBoardFieldNormalizer: (fieldName, fn) => {
        if (typeof fieldName === "string" && fieldName.trim() && typeof fn === "function") {
          boardFieldNormalizers.set(fieldName.trim(), { extensionId, fn });
        }
      },
      registerSubExtension: (subExt) => {
        if (subExt && typeof subExt === "object" && !extensions.has(subExt.id)) {
          const parentBuiltin = Boolean(extensions.get(extensionId)?.builtin);
          register({ ...subExt, parentExtensionId: extensionId, builtin: parentBuiltin });
        }
      },
      getAiCapabilities: ai.getCapabilities,
      speak: (text, opts) => aiTtsService ? aiTtsService.speak({ text, ...opts }) : Promise.resolve({ ok: false, text, synthesized: false }),
      promptAi: ai.prompt,
      ai,
      platformService,
      ...(hostHelpers.aiProviders ? { aiProviders: hostHelpers.aiProviders } : {}),
      ...(hostHelpers.credentialsStore ? { credentialsStore: hostHelpers.credentialsStore } : {}),
      ...(hostHelpers.voiceService ? { voiceService: hostHelpers.voiceService } : {}),
      ...(hostHelpers.battlemapsDir ? { battlemapsDir: hostHelpers.battlemapsDir } : {}),
      ...(hostHelpers.rootDir ? { rootDir: hostHelpers.rootDir } : {}),
      ...(typeof hostHelpers.getSpeechLanguage === "function" ? { getSpeechLanguage: hostHelpers.getSpeechLanguage } : {}),
      ...(typeof hostHelpers.getActiveBoardId === "function" ? { getActiveBoardId: hostHelpers.getActiveBoardId } : {}),
      ...(typeof hostHelpers.getCalibrationSurface === "function" ? { getCalibrationSurface: hostHelpers.getCalibrationSurface } : {}),
      ...(typeof hostHelpers.isCameraConnected === "function" ? { isCameraConnected: hostHelpers.isCameraConnected } : {}),
      ...(typeof hostHelpers.getCameraStatus === "function" ? { getCameraStatus: hostHelpers.getCameraStatus } : {}),
      ...(typeof hostHelpers.persistBoardFull === "function" ? { persistBoardFull: hostHelpers.persistBoardFull } : {}),
      ...(typeof hostHelpers.readRawBody === "function" ? { readRawBody: hostHelpers.readRawBody } : {}),
      ...(typeof hostHelpers.parseJsonBody === "function" ? { parseJsonBody: hostHelpers.parseJsonBody } : {}),
      ...(typeof hostHelpers.sendJson === "function" ? { sendJson: hostHelpers.sendJson } : {}),
      ...(typeof hostHelpers.resolveCliBinary === "function" ? { resolveCliBinary: hostHelpers.resolveCliBinary } : {}),
      ...(typeof hostHelpers.extractJsonFromText === "function" ? { extractJsonFromText: hostHelpers.extractJsonFromText } : {}),
    };
  }

  function buildContext(boardId, extensionId) {
    return {
      extensionId,
      boardId,
      getBoard: () => getBoard?.(boardId) ?? null,
      getSnapshot: () => platformService.getSnapshot?.(boardId) ?? null,
      getPlatformConfig: () => platformService.getPlatformConfig(boardId),
      getBoardState: () => platformService.getBoardState(boardId),
      patchBoardState: (patch, opts) => platformService.patchBoardState(boardId, patch, opts),
      spawnStamp: (stamp) => platformService.upsertStamp(boardId, { ...stamp, sourceTag: stamp?.sourceTag ?? `ext:${extensionId}` }),
      clearStamps: (filter) => platformService.removeStamp(boardId, filter ?? { sourceTag: `ext:${extensionId}` }),
      setHighlights: (highlights, opts) => platformService.setHighlights(boardId, highlights.map(h => ({ ...h, source: extensionId })), opts),
      setLayerPreset: (presetId) => platformService.setLayerState(boardId, { activeLayerPresetId: presetId }),
      setObjectState: (args) => platformService.setObjectState(boardId, args),
      getOcclusionMasks: () => platformService.getOcclusionMasks(boardId),
      getTrackedMarkers: () => platformService.getTrackedMarkers(boardId),
      checkLineOfSight: (p1, p2) => platformService.checkLineOfSight(boardId, p1, p2),
      getCameraSnapshot: () => getCameraFrame?.() ?? null,
      speak: (text, opts) => aiTtsService ? aiTtsService.speak({ text, ...opts }) : Promise.resolve({ ok: false, text, synthesized: false }),
      promptAi: (req) => aiTtsService ? aiTtsService.promptAi(req) : Promise.resolve({ ok: false, error: "AI unavailable" }),
      getAiCapabilities: () => aiTtsService?.getCapabilities?.() ?? { aiAvailable: false, ttsAvailable: false },
    };
  }

  function stripHeavyBoardDescriptor(board) {
    if (!board || typeof board !== "object") return board;
    const {
      rawBoard: _rawBoard,
      rooms: _rooms,
      clusters: _clusters,
      playAreas: _playAreas,
      selectedPlayAreaId: _selPa,
      roomFx: _roomFx,
      insideFx: _insideFx,
      outsideFx: _outsideFx,
      defaultAnimations: _defAnims,
      ...lightweight
    } = board;
    return lightweight;
  }

  function toPublicMeta(entry) {
    const cached = publicMetaCache.get(entry.id);
    if (cached && cached._record === entry) return cached.meta;
    const { handleAction: _ha, handleRequest, init: _init, dispose: _dispose, onUninstall: _ou, initPromise: _ip, ...meta } = entry;
    const lightBoard = meta.board ? stripHeavyBoardDescriptor(meta.board) : null;
    const lightBoards = Array.isArray(meta.boards)
      ? meta.boards.map(stripHeavyBoardDescriptor)
      : undefined;
    const publicMeta = {
      ...meta,
      board: lightBoard,
      ...(lightBoards ? { boards: lightBoards } : {}),
      hasHttpRoutes: typeof handleRequest === "function",
    };
    publicMetaCache.set(entry.id, { _record: entry, meta: publicMeta });
    return publicMeta;
  }

  function clearBoardCachesFor(extensionId = null) {
    if (extensionId) publicMetaCache.delete(extensionId);
    else publicMetaCache.clear();
    virtualBoardCache.clear();
  }

  function register(extension) {
    if (!extension || typeof extension.id !== "string" || !/^[\w.-]{1,64}$/.test(extension.id)) {
      throw new Error("Extension must have a valid alphanumeric id.");
    }
    if (typeof extension.handleAction !== "function") {
      throw new Error(`Extension '${extension.id}' must define handleAction(action, payload, ctx).`);
    }
    if (extension.handleRequest !== undefined && typeof extension.handleRequest !== "function") {
      throw new TypeError(`Extension '${extension.id}' handleRequest must be a function.`);
    }
    const openPath = normalizeExtensionRoutePath(extension.id, extension.openPath);
    const dashboardModule = normalizeExtensionRoutePath(extension.id, extension.dashboardModule);
    const settingsModule = normalizeExtensionRoutePath(extension.id, extension.settings?.board ?? extension.settingsModule);
    const outputModule = normalizeExtensionRoutePath(extension.id, extension.outputModule ?? extension.outputScript);
    const outputAudioModule = normalizeExtensionRoutePath(extension.id, extension.outputAudioModule);
    const bootModules = Array.isArray(extension.bootModules)
      ? [...new Set(extension.bootModules.map(p => normalizeExtensionRoutePath(extension.id, p)).filter(Boolean))]
      : [];
    const outputBootModules = Array.isArray(extension.outputBootModules)
      ? [...new Set(extension.outputBootModules.map(p => normalizeExtensionRoutePath(extension.id, p)).filter(Boolean))]
      : [];
    const rawBoards = Array.isArray(extension.boards) && extension.boards.length > 0
      ? extension.boards
      : (extension.board ? [extension.board] : []);
    const boards = rawBoards.map(rawB => defineAddonBoard(extension.id, rawB)).filter(Boolean);
    const board = boards[0] ?? null;
    const settings = defineAddonSettings(extension.id, extension.settings, {
      name: String(extension.name || extension.id).slice(0, 80),
      legacySettingsModule: settingsModule,
    });
    const models = defineAddonModels(extension.id, extension.models, {
      repository: typeof extension.repository === "string" ? extension.repository : "",
    });
    const cameraModels = defineAddonCameraModels(extension.cameraModels, {
      repository: typeof extension.repository === "string" ? extension.repository : "",
    });
    if (cameraModels.length > 0) {
      registerCameraModelPresets(cameraModels);
    }
    const rawPreview = typeof extension.previewImage === "string" ? extension.previewImage.trim() : "";
    const previewImage = (rawPreview && !rawPreview.includes("..") && (rawPreview.startsWith(`/extensions/${extension.id}/`) || rawPreview.startsWith("/config/boards/assets/")))
      ? rawPreview
      : null;
    const longDescription = typeof extension.longDescription === "string" ? extension.longDescription.trim().slice(0, 1600) : "";
    const highlights = Array.isArray(extension.highlights)
      ? [...new Set(extension.highlights.map(h => (typeof h === "string" ? h.trim().slice(0, 160) : "")).filter(Boolean))].slice(0, 12)
      : [];
    const aiFeatures = Array.isArray(extension.aiFeatures) ? extension.aiFeatures.slice(0, 8) : [];
    const record = {
      sdkVersion: String(extension.sdkVersion || ADDON_SDK_VERSION).slice(0, 24),
      id: extension.id,
      name: String(extension.name || extension.id).slice(0, 80),
      version: String(extension.version || "1.0.0").slice(0, 24),
      description: String(extension.description || "").slice(0, 240),
      ...(longDescription ? { longDescription } : {}),
      ...(highlights.length ? { highlights } : {}),
      ...(aiFeatures.length ? { aiFeatures } : {}),
      category: String(extension.category || "general").slice(0, 32),
      ...(previewImage ? { previewImage } : {}),
      actions: Array.isArray(extension.actions) ? extension.actions : [],
      handleAction: extension.handleAction,
      handleRequest: typeof extension.handleRequest === "function" ? extension.handleRequest : null,
      init: typeof extension.init === "function" ? extension.init : null,
      dispose: typeof extension.dispose === "function" ? extension.dispose : null,
      onUninstall: typeof extension.onUninstall === "function" ? extension.onUninstall : null,
      board,
      ...(boards.length > 0 ? { boards } : {}),
      settings,
      models,
      ...(cameraModels.length > 0 ? { cameraModels } : {}),
      ...(bootModules.length > 0 ? { bootModules } : {}),
      ...(outputBootModules.length > 0 ? { outputBootModules } : {}),
      dashboardModule,
      settingsModule,
      outputModule,
      ...(outputAudioModule ? { outputAudioModule } : {}),
      openPath,
      outputScript: outputModule,
      builtin: extension.builtin === true,
      parentExtensionId: typeof extension.parentExtensionId === "string" ? extension.parentExtensionId : null,
      initPromise: null,
    };
    extensions.set(extension.id, record);
    clearBoardCachesFor(extension.id);
    if (record.init) {
      try {
        record.initPromise = Promise.resolve(record.init(buildHostApi(record.id))).catch((err) => {
          console.warn(`[platform-extensions] init failed for '${record.id}':`, err?.message || err);
        });
      } catch (err) {
        console.warn(`[platform-extensions] init threw for '${record.id}':`, err?.message || err);
      }
    }
    return toPublicMeta(record);
  }

  async function loadExtensionFromDir(dirPath, { expectedId = null, bustCache = false, builtin = false } = {}) {
    const indexPath = path.join(dirPath, "index.mjs");
    if (!existsSync(indexPath)) {
      throw new Error(`Extension entrypoint not found: ${indexPath}`);
    }
    const moduleUrl = pathToFileURL(indexPath).href + (bustCache ? `?t=${Date.now()}` : "");
    const mod = await import(moduleUrl);
    const ext = mod.default ?? mod.extension;
    if (!ext || typeof ext !== "object") {
      throw new Error(`Extension '${path.basename(dirPath)}' did not export a default extension object.`);
    }
    if (expectedId && ext.id !== expectedId) {
      throw new Error(`Extension exported id '${ext.id}', expected '${expectedId}'.`);
    }
    return register({ ...ext, builtin: Boolean(builtin) });
  }

  async function unregister(extensionId, { uninstall = false } = {}) {
    const existing = extensions.get(extensionId);
    if (!existing || existing.builtin) return false;
    if (uninstall && typeof existing.onUninstall === "function") {
      try {
        await existing.onUninstall(buildHostApi(extensionId));
      } catch (err) {
        console.warn(`[platform-extensions] onUninstall failed for '${extensionId}':`, err?.message || err);
      }
    }
    extensions.delete(extensionId);
    clearBoardCachesFor(extensionId);
    lifecycleHooks.delete(extensionId);
    for (let i = apiRoutes.length - 1; i >= 0; i -= 1) {
      if (apiRoutes[i].extensionId === extensionId) apiRoutes.splice(i, 1);
    }
    for (const [k, v] of addonAssets.entries()) {
      if (v.extensionId === extensionId) {
        addonAssets.delete(k);
        addonResources.delete(k);
      }
    }
    for (const [k, v] of boardFieldNormalizers.entries()) {
      if (v.extensionId === extensionId) boardFieldNormalizers.delete(k);
    }
    for (const [childId, childRec] of [...extensions.entries()]) {
      if (childRec.parentExtensionId === extensionId) {
        extensions.delete(childId);
      }
    }
    if (Array.isArray(existing.cameraModels) && existing.cameraModels.length > 0) {
      unregisterCameraModelPresets(existing.cameraModels.map(m => m.id));
      for (const other of extensions.values()) {
        if (Array.isArray(other.cameraModels) && other.cameraModels.length > 0) {
          registerCameraModelPresets(other.cameraModels);
        }
      }
    }
    if (existing.dispose) {
      try {
        await existing.dispose();
      } catch (err) {
        console.warn(`[platform-extensions] dispose failed for '${extensionId}':`, err?.message || err);
      }
    }
    return true;
  }

  async function scanDirForExtensions(targetDir, { builtin = false } = {}) {
    if (!targetDir || !existsSync(targetDir)) return [];
    const loaded = [];
    for (const entry of readdirSync(targetDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name.endsWith("-data")) continue;
      if (!builtin && typeof isExtensionDisabled === "function" && isExtensionDisabled(entry.name)) continue;
      const dirPath = path.join(targetDir, entry.name);
      const indexPath = path.join(dirPath, "index.mjs");
      if (!existsSync(indexPath)) continue;
      try {
        const meta = await loadExtensionFromDir(dirPath, { builtin });
        loaded.push(meta.id);
      } catch (err) {
        console.warn(`[platform-extensions] Failed to load '${entry.name}':`, err?.message || err);
      }
    }
    return loaded;
  }

  function discoverDirectory(dir = extensionsDir) {
    const run = (async () => {
      const loaded = [];
      if (dir === extensionsDir && builtinAddonsDir) {
        loaded.push(...await scanDirForExtensions(builtinAddonsDir, { builtin: true }));
      }
      loaded.push(...await scanDirForExtensions(dir, { builtin: false }));
      return loaded;
    })();
    if (dir === extensionsDir) {
      discoveryPromise = run;
    }
    return run;
  }

  async function ensureDiscovered() {
    if (discoveryPromise) {
      await discoveryPromise.catch(() => []);
    }
    const pendingInits = [...extensions.values()].map(e => e.initPromise).filter(Boolean);
    if (pendingInits.length) {
      await Promise.all(pendingInits).catch(() => {});
    }
  }

  function list() {
    return [...extensions.values()].map(toPublicMeta);
  }

  function getOrBuildVirtualBoard(record, boardDesc) {
    const key = String(boardDesc?.id || "").trim().toLowerCase();
    if (!key) return null;
    const hit = virtualBoardCache.get(key);
    if (hit && hit._record === record) return hit.board;
    const built = buildVirtualAddonBoard(toPublicMeta(record), boardDesc);
    if (built) virtualBoardCache.set(key, { _record: record, board: built });
    return built;
  }

  function getExtensionBoards() {
    const out = [];
    for (const record of extensions.values()) {
      const list = Array.isArray(record.boards) && record.boards.length > 0
        ? record.boards
        : (record.board ? [record.board] : []);
      for (const b of list) {
        const built = getOrBuildVirtualBoard(record, b);
        if (built) out.push(built);
      }
    }
    return out;
  }

  function getExtensionBoard(boardId) {
    const target = String(boardId || "").trim().toLowerCase();
    if (!target) return null;
    const hit = virtualBoardCache.get(target);
    if (hit && extensions.get(hit._record?.id) === hit._record) return hit.board;
    for (const record of extensions.values()) {
      const list = Array.isArray(record.boards) && record.boards.length > 0
        ? record.boards
        : (record.board ? [record.board] : []);
      const match = list.find(b => b?.id === target);
      if (match) {
        return getOrBuildVirtualBoard(record, match);
      }
    }
    return null;
  }

  async function invoke(extensionId, action, payload, boardId) {
    await ensureDiscovered();
    const ext = extensions.get(extensionId);
    if (!ext) {
      const err = new Error(`Unknown extension '${extensionId}'.`);
      err.statusCode = 404;
      throw err;
    }
    if (ext.initPromise) await ext.initPromise;
    const ctx = buildContext(boardId, extensionId);
    return await ext.handleAction(action, payload ?? {}, ctx);
  }

  async function handleRequest(req, res, routePath = null) {
    await ensureDiscovered();
    const pathname = typeof routePath === "string"
      ? routePath
      : new URL(req.url || "/", "http://localhost").pathname;
    const match = /^\/extensions\/([a-z0-9][a-z0-9._-]{0,63})(?:\/|$)/i.exec(pathname);
    const extId = match?.[1] ?? null;
    const ext = extId ? extensions.get(extId) : null;
    if (!ext || typeof ext.handleRequest !== "function") {
      req.resume();
      if (!res.headersSent) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end("not found");
      }
      return false;
    }
    try {
      if (ext.initPromise) await ext.initPromise;
      await ext.handleRequest(req, res, buildHostApi(ext.id));
      return true;
    } catch (err) {
      console.warn(`[platform-extensions] Request error in '${ext.id}':`, err?.message || err);
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end("Extension error");
      } else if (!res.writableEnded) {
        res.destroy();
      }
      return true;
    }
  }

  function getEditableExtensionBoards() {
    const out = [];
    for (const record of extensions.values()) {
      const list = Array.isArray(record.boards) && record.boards.length > 0
        ? record.boards
        : (record.board ? [record.board] : []);
      for (const b of list) {
        if (!b?.editable) continue;
        const built = getOrBuildVirtualBoard(record, b);
        if (built) out.push(built);
      }
    }
    return out;
  }

  function hasBuiltinBoard(boardId) {
    const target = String(boardId || "").trim().toLowerCase();
    if (!target) return false;
    for (const record of extensions.values()) {
      if (!record.builtin) continue;
      const list = Array.isArray(record.boards) && record.boards.length > 0
        ? record.boards
        : (record.board ? [record.board] : []);
      if (list.some(b => b?.id === target)) return true;
    }
    return false;
  }

  async function handleApiRoute(req, res, routePath, searchParams) {
    await ensureDiscovered();
    for (const entry of apiRoutes) {
      if (routePath === entry.prefix || routePath.startsWith(entry.prefix)) {
        const ext = extensions.get(entry.extensionId);
        if (ext?.initPromise) await ext.initPromise;
        const handled = await entry.handler(req, res, routePath, searchParams);
        if (handled) return true;
      }
    }
    return false;
  }

  function isAnyBoardOverlayActive(boardId) {
    for (const hooks of lifecycleHooks.values()) {
      try {
        if (hooks?.isBoardOverlayActive?.(boardId)) return true;
      } catch {}
    }
    return false;
  }

  function isBackgroundInstallActive() {
    for (const hooks of lifecycleHooks.values()) {
      try {
        if (hooks?.isBackgroundInstallActive?.()) return true;
      } catch {}
    }
    return false;
  }

  function notifyBoardChanged(boardId) {
    for (const hooks of lifecycleHooks.values()) {
      try { hooks?.onBoardChanged?.(boardId); } catch {}
    }
  }

  function notifyCameraStatusChanged() {
    for (const hooks of lifecycleHooks.values()) {
      try { hooks?.onCameraStatusChanged?.(); } catch {}
    }
  }

  function notifyTrackReading(reading) {
    for (const hooks of lifecycleHooks.values()) {
      try { void hooks?.onTrackReading?.(reading); } catch {}
    }
  }

  function collectLiveSnapshotSlices(boardId) {
    const merged = {};
    for (const hooks of lifecycleHooks.values()) {
      try {
        const slice = hooks?.getLiveSnapshotSlice?.(boardId);
        if (slice && typeof slice === "object") Object.assign(merged, slice);
      } catch {}
    }
    return merged;
  }

  function collectCatalogSlices() {
    const merged = {};
    for (const hooks of lifecycleHooks.values()) {
      try {
        const slice = hooks?.getCatalogSlice?.();
        if (slice && typeof slice === "object") Object.assign(merged, slice);
      } catch {}
    }
    return merged;
  }

  function applyKit(board, kitId) {
    if (!kitId) return board;
    for (const hooks of lifecycleHooks.values()) {
      try {
        const next = hooks?.applyKit?.(board, kitId);
        if (next) return next;
      } catch {}
    }
    return board;
  }

  function resolveAddonAsset(routePath) {
    if (typeof routePath !== "string") return null;
    const clean = routePath.split(/[?#]/, 1)[0];
    return addonAssets.get(clean) || null;
  }

  function listAddonResourcePaths() {
    return [...addonResources];
  }

  function listAddonAssetEntries() {
    return [...addonAssets.entries()];
  }

  function normalizeBoardField(fieldName, value, boardId) {
    const entry = boardFieldNormalizers.get(fieldName);
    if (!entry) return value;
    try {
      return entry.fn(value, boardId);
    } catch {
      return value;
    }
  }

  function getCameraModelPresetsFromExtensions() {
    const out = [];
    for (const record of extensions.values()) {
      if (Array.isArray(record.cameraModels)) out.push(...record.cameraModels);
    }
    return out;
  }

  return {
    sdkVersion: ADDON_SDK_VERSION,
    register,
    unregister,
    discoverDirectory,
    ensureDiscovered,
    loadExtensionFromDir,
    list,
    getExtensionBoards,
    getExtensionBoard,
    getEditableExtensionBoards,
    hasBuiltinBoard,
    getCameraModelPresets: getCameraModelPresetsFromExtensions,
    invoke,
    handleRequest,
    handleApiRoute,
    isAnyBoardOverlayActive,
    isBackgroundInstallActive,
    notifyBoardChanged,
    notifyCameraStatusChanged,
    notifyTrackReading,
    collectLiveSnapshotSlices,
    collectCatalogSlices,
    applyKit,
    resolveAddonAsset,
    listAddonResourcePaths,
    listAddonAssetEntries,
    normalizeBoardField,
    has: (id) => extensions.has(id),
    getAiCapabilities: () => aiTtsService?.getCapabilities?.() ?? { aiAvailable: false, ttsAvailable: false },
    speak: (opts) => aiTtsService ? aiTtsService.speak(opts) : Promise.resolve({ ok: false, synthesized: false }),
    getVoiceClip: (clipId) => aiTtsService?.getVoiceClip?.(clipId) ?? null,
    getAiProviderStatus: () => aiTtsService?.getProviderStatus?.() ?? Promise.resolve({
      configured: false,
      ready: false,
      verified: false,
      providerId: null,
      providerLabel: null,
      providerKind: null,
      activeModel: "",
      accountLabel: null,
      detail: "AI unavailable",
    }),
    testAiConnection: () => aiTtsService?.testConnection?.() ?? Promise.resolve({ ok: false, error: "AI unavailable" }),
  };
}
