// Generic Platform Extension Host & Shared AI/TTS Core Facade (Step 5).
// Decouples game-specific companions, importers, and solo-AI modules from the TT-Beamer core.
// Supports built-in reference extensions plus user-dropped extensions under `extensions/<id>/index.mjs`.

import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export function createGenericAiTtsService({
  providers = null,
  voiceService = null,
  credentialsStore = null,
  getSpeechLanguage = () => "en",
} = {}) {
  return {
    getCapabilities() {
      return {
        aiAvailable: Boolean(providers && credentialsStore),
        activeProvider: credentialsStore?.getActiveProvider?.() ?? null,
        activeModel: credentialsStore?.getModel?.() ?? null,
        ttsAvailable: Boolean(voiceService),
        language: getSpeechLanguage(),
      };
    },

    async promptAi({ systemPrompt = "", userPrompt = "", imagePath = null, sessionId = null } = {}) {
      if (!providers || typeof providers.runTurn !== "function") {
        return { ok: false, error: "AI provider service is not configured." };
      }
      try {
        const res = await providers.runTurn({
          systemPrompt,
          userPrompt,
          imagePath,
          sessionId,
        });
        return { ok: true, result: res };
      } catch (err) {
        return { ok: false, error: err?.message || String(err) };
      }
    },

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
  getCameraFrame = null,
  extensionsDir = null,
}) {
  const extensions = new Map();

  function buildContext(boardId, extensionId) {
    return {
      extensionId,
      boardId,
      getBoard: () => getBoard?.(boardId) ?? null,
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

  function register(extension) {
    if (!extension || typeof extension.id !== "string" || !/^[\w.-]{1,64}$/.test(extension.id)) {
      throw new Error("Extension must have a valid alphanumeric id.");
    }
    if (typeof extension.handleAction !== "function") {
      throw new Error(`Extension '${extension.id}' must define handleAction(action, payload, ctx).`);
    }
    extensions.set(extension.id, {
      id: extension.id,
      name: String(extension.name || extension.id).slice(0, 80),
      version: String(extension.version || "1.0.0").slice(0, 24),
      description: String(extension.description || "").slice(0, 240),
      category: String(extension.category || "general").slice(0, 32),
      actions: Array.isArray(extension.actions) ? extension.actions : [],
      handleAction: extension.handleAction,
      builtin: extension.builtin === true,
    });
    return extensions.get(extension.id);
  }

  async function discoverDirectory(dir = extensionsDir) {
    if (!dir || !existsSync(dir)) return [];
    const loaded = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const indexPath = path.join(dir, entry.name, "index.mjs");
      if (!existsSync(indexPath)) continue;
      try {
        const mod = await import(pathToFileURL(indexPath).href);
        const ext = mod.default ?? mod.extension;
        if (ext) {
          register({ ...ext, builtin: false });
          loaded.push(ext.id);
        }
      } catch (err) {
        console.warn(`[platform-extensions] Failed to load '${entry.name}':`, err?.message || err);
      }
    }
    return loaded;
  }

  function list() {
    return [...extensions.values()].map(({ handleAction, ...meta }) => meta);
  }

  async function invoke(extensionId, action, payload, boardId) {
    const ext = extensions.get(extensionId);
    if (!ext) {
      const err = new Error(`Unknown extension '${extensionId}'.`);
      err.statusCode = 404;
      throw err;
    }
    const ctx = buildContext(boardId, extensionId);
    return await ext.handleAction(action, payload ?? {}, ctx);
  }

  return {
    register,
    discoverDirectory,
    list,
    invoke,
    has: (id) => extensions.has(id),
    getAiCapabilities: () => aiTtsService?.getCapabilities?.() ?? { aiAvailable: false, ttsAvailable: false },
  };
}
