// Dedicated HTTP route handler for `/api/xeno-ai/*`.
// All credential / provider auth endpoints enforce loopback-only access via `isLocalCameraRequest`.

import { normalizeXenoAiConfig, normalizeXenoAiHudLayout } from "../page/domain/xeno-ai.js";
import { EVENT_CARDS, getEventCardsForBoard, INTRUDER_ATTACK_CARDS, LOCKDOWN_EVENT_CARDS } from "../page/domain/xeno-ai-cards.js";
import { isXenoAiSupportedBoard } from "../page/domain/xeno-ai-topology.js";
import { isLocalCameraRequest } from "../../../src/server/camera-vision.mjs";

export function createXenoAiRouteHandler({
  engine,
  providers,
  credentialsStore,
  voiceService = null,
  getSpeechLanguage = () => "de",
  getActiveBoardId,
  getCalibrationSurface = null,
  isCameraConnected = null,
  updateBoardXenoConfig,
  parseJsonBody,
  sendJson,
}) {
  function requireSameOrigin(req, res) {
    const origin = req.headers.origin;
    if (origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) {
      sendJson(res, 403, { error: "Cross-origin requests are not allowed." });
      return false;
    }
    return true;
  }

  function requireLocal(req, res) {
    if (!isLocalCameraRequest(req)) {
      sendJson(res, 403, { error: "AI provider credentials and CLI logins can only be managed locally on the TT-Beamer server." });
      return false;
    }
    return true;
  }

  return async function handleXenoAiRoute(req, res, routePath, searchParams) {
    if (!routePath.startsWith("/api/xeno-ai")) return false;

    try {
      // GET /api/xeno-ai/state
      if (routePath === "/api/xeno-ai/state" && req.method === "GET") {
        const boardId = searchParams.get("boardId") || getActiveBoardId();
        const wantDebug = searchParams.get("debug") === "1" && isLocalCameraRequest(req);
        const snap = wantDebug ? engine.getDebugSnapshot(boardId) : engine.getPublicSnapshot(boardId);
        const readiness = await providers.getAccessReadiness?.().catch(() => null);
        sendJson(res, 200, {
          ...snap,
          localHost: isLocalCameraRequest(req),
          readiness,
          providerSummary: {
            activeProvider: credentialsStore.getActiveProvider(),
            activeModel: credentialsStore.getModel(),
          },
        });
        return true;
      }

      // GET /api/xeno-ai/catalog (card metadata for manual picker / UI)
      if (routePath === "/api/xeno-ai/catalog" && req.method === "GET") {
        const boardId = searchParams.get("boardId") || getActiveBoardId();
        sendJson(res, 200, {
          boardId,
          attackCards: INTRUDER_ATTACK_CARDS,
          eventCards: getEventCardsForBoard(boardId),
          baseEventCards: EVENT_CARDS,
          lockdownEventCards: LOCKDOWN_EVENT_CARDS,
        });
        return true;
      }

      // GET /api/xeno-ai/calibration-surface (active calibrated projector<->camera surface for Trigger Pad & Card Scanner)
      if (routePath === "/api/xeno-ai/calibration-surface" && req.method === "GET") {
        const boardId = searchParams.get("boardId") || getActiveBoardId();
        const surface = typeof getCalibrationSurface === "function" ? getCalibrationSurface(boardId) : null;
        sendJson(res, 200, {
          ok: true,
          boardId,
          surface: Array.isArray(surface) && surface.length > 0 ? surface : null,
        });
        return true;
      }

      // GET /api/xeno-ai/logs (loopback-only persistent AI agent thought log for post-match analysis)
      if (routePath === "/api/xeno-ai/logs" && req.method === "GET") {
        if (!requireLocal(req, res)) return true;
        const limit = Number(searchParams.get("limit")) || 40;
        const matchId = searchParams.get("matchId") || null;
        const data = typeof engine.getThoughtLogs === "function"
          ? await engine.getThoughtLogs({ limit, matchId })
          : { logPath: null, entries: [] };
        sendJson(res, 200, { ok: true, ...data });
        return true;
      }

      // GET /api/xeno-ai/thoughts (Dashboard-safe scrollable AI thought feed, requires opt-in in Settings -> AI)
      if (routePath === "/api/xeno-ai/thoughts" && req.method === "GET") {
        if (typeof engine.isThoughtViewerAllowed === "function" && !engine.isThoughtViewerAllowed()) {
          sendJson(res, 200, { ok: true, allowed: false, entries: [] });
          return true;
        }
        const limit = Number(searchParams.get("limit")) || 120;
        const matchId = searchParams.get("matchId") || null;
        const data = typeof engine.getThoughts === "function"
          ? await engine.getThoughts({ limit, matchId })
          : typeof engine.getThoughtLogs === "function"
            ? { entries: (await engine.getThoughtLogs({ limit, matchId }))?.entries ?? [] }
            : { entries: [] };
        sendJson(res, 200, { ok: true, allowed: true, entries: data.entries ?? [] });
        return true;
      }

      // GET /api/xeno-ai/sessions (saved sessions available to resume on enable)
      if (routePath === "/api/xeno-ai/sessions" && req.method === "GET") {
        const boardId = searchParams.get("boardId") || getActiveBoardId();
        const sessions = typeof engine.listSavedSessions === "function"
          ? engine.listSavedSessions(boardId)
          : [];
        sendJson(res, 200, { ok: true, boardId, sessions });
        return true;
      }

      if (routePath === "/api/xeno-ai/sessions/delete" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 });
        const sessions = typeof engine.deleteSavedSession === "function"
          ? await engine.deleteSavedSession(body?.matchId)
          : [];
        sendJson(res, 200, { ok: true, sessions });
        return true;
      }

      // POST /api/xeno-ai/enable
      if (routePath === "/api/xeno-ai/enable" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 });
        const boardId = body?.boardId || getActiveBoardId();
        if (!isXenoAiSupportedBoard(boardId)) {
          sendJson(res, 400, { error: "AI Intruder Player is only available on Nemesis & Nemesis: Lockdown boards (A & B)." });
          return true;
        }
        const wantEnable = Boolean(body?.enabled);
        if (wantEnable && typeof isCameraConnected === "function" && !isCameraConnected()) {
          sendJson(res, 412, {
            ok: false,
            needsCamera: true,
            error: "A connected board camera is required to enable the AI Intruder Player.",
          });
          return true;
        }
        if (wantEnable && providers.getAccessReadiness) {
          let readiness = await providers.getAccessReadiness({ force: false });
          if (!readiness?.ready) {
            readiness = await providers.getAccessReadiness({ force: true });
          }
          if (!readiness?.ready) {
            sendJson(res, 412, {
              ok: false,
              needsSetup: true,
              readiness,
              error: "No AI API key or signed-in subscription account configured yet. Open Settings → AI to set one up.",
            });
            return true;
          }
        }
        const snapshot = await engine.setEnabled(boardId, wantEnable, {
          sessionId: body?.sessionId ?? null,
          startNew: body?.startNew === true,
        });
        sendJson(res, 200, snapshot);
        return true;
      }

      // POST /api/xeno-ai/ui-visibility (toggles Dashboard AI Xeno Player visibility and/or AI Thoughts opt-in)
      if (routePath === "/api/xeno-ai/ui-visibility" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 }).catch(() => ({}));
        const boardId = body?.boardId || getActiveBoardId();
        let snapshot = engine.getPublicSnapshot(boardId);
        if (body?.showInDashboard !== undefined) {
          const wantVisible = Boolean(body.showInDashboard);
          if (wantVisible && typeof isCameraConnected === "function" && !isCameraConnected()) {
            sendJson(res, 412, {
              ok: false,
              needsCamera: true,
              error: "Connect a board camera first to enable the AI Intruder Player option.",
            });
            return true;
          }
          snapshot = await engine.setShowInDashboard?.(wantVisible, boardId) ?? snapshot;
        }
        if (body?.allowThoughtViewer !== undefined) {
          snapshot = await engine.setAllowThoughtViewer?.(Boolean(body.allowThoughtViewer), boardId) ?? snapshot;
        }
        sendJson(res, 200, snapshot);
        return true;
      }

      // POST /api/xeno-ai/config (updates rules, highlights, triggerZone, or hudLayout in board config)
      if (routePath === "/api/xeno-ai/config" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 16 * 1024 });
        const boardId = body?.boardId || getActiveBoardId();
        if (!isXenoAiSupportedBoard(boardId)) {
          sendJson(res, 400, { error: "AI Intruder Player config is only supported on Nemesis & Nemesis: Lockdown boards (A & B)." });
          return true;
        }
        const current = engine.getPublicSnapshot(boardId)?.config ?? normalizeXenoAiConfig({}, boardId);
        // Transient HUD preview during live drag/resize: broadcasts immediately to /output & /ssr without disk I/O
        if (body?.transient === true && body?.hudLayout) {
          const previewLayout = normalizeXenoAiHudLayout({ ...current.hudLayout, ...body.hudLayout });
          const snap = engine.setTransientHudLayout?.(boardId, previewLayout) ?? engine.getPublicSnapshot(boardId);
          sendJson(res, 200, snap);
          return true;
        }
        const nextAudio = body?.audio && typeof body.audio === "object"
          ? { ...(current.audio ?? {}), ...body.audio }
          : current.audio;
        const nextHighlights = {
          ...(current.boardHighlights ?? {}),
          ...(body?.boardHighlights && typeof body.boardHighlights === "object" ? body.boardHighlights : {}),
          ...(body?.audio?.soundEffects !== undefined ? { soundEffects: Boolean(body.audio.soundEffects) } : {}),
        };
        const nextPatch = {
          ...current,
          ...(body?.eventPhaseMode !== undefined && { eventPhaseMode: body.eventPhaseMode }),
          ...(body?.cardChoiceMode !== undefined && { cardChoiceMode: body.cardChoiceMode }),
          ...(body?.difficulty !== undefined && { difficulty: body.difficulty }),
          ...(body?.excludeMetamorphosis !== undefined && { excludeMetamorphosis: Boolean(body.excludeMetamorphosis) }),
          ...(body?.language !== undefined && { language: body.language }),
          boardHighlights: nextHighlights,
          ...(nextAudio && { audio: nextAudio }),
          ...(body?.triggerZone && { triggerZone: { ...current.triggerZone, ...body.triggerZone } }),
          ...(body?.hudLayout && { hudLayout: normalizeXenoAiHudLayout({ ...current.hudLayout, ...body.hudLayout }) }),
        };
        const normalized = normalizeXenoAiConfig(nextPatch, boardId);
        engine.clearTransientHudLayout?.(boardId);
        await updateBoardXenoConfig(boardId, normalized);
        // Warm up selected local neural model when voice is enabled (or release VRAM when disabled / switched)
        if (voiceService) {
          const lang = getSpeechLanguage?.() || "de";
          const profile = normalized.audio?.voiceProfile;
          const modelId = normalized.audio?.voiceModel;
          if (normalized.audio?.voiceEnabled === true && modelId) {
            const st = voiceService.getStatus?.(lang, profile, modelId);
            if (st?.selectedModelReady) {
              voiceService.warmupModel?.(modelId);
            }
          } else if (body?.audio?.voiceEnabled === false || body?.audio?.voiceModel === "") {
            voiceService.shutdown?.();
          } else if (body?.audio?.voiceModel && normalized.audio?.voiceModel) {
            // Pre-warm newly selected installed model so Test Selected Voice responds fast!
            const st = voiceService.getStatus?.(lang, profile, normalized.audio.voiceModel);
            if (st?.selectedModelReady) {
              voiceService.warmupModel?.(normalized.audio.voiceModel);
            }
          }
        }
        engine.onBoardChanged();
        sendJson(res, 200, engine.getPublicSnapshot(boardId));
        return true;
      }

      // GET /api/xeno-ai/voice/:clipId (serves cached on-the-fly WAV/MP3 clips to /output/ and Dashboard)
      const voiceClipMatch = req.method === "GET" && routePath.match(/^\/api\/xeno-ai\/voice\/(xv_[a-f0-9]{16})$/);
      if (voiceClipMatch) {
        const clip = voiceService?.getClip?.(voiceClipMatch[1]) ?? null;
        if (!clip || !clip.buffer) {
          sendJson(res, 404, { error: "Voice clip not found or expired." });
          return true;
        }
        res.writeHead(200, {
          "Content-Type": clip.contentType || "audio/wav",
          "Content-Length": String(clip.buffer.length),
          "Cache-Control": "private, max-age=300",
        });
        res.end(clip.buffer);
        return true;
      }

      // GET /api/xeno-ai/audio/status
      if (routePath === "/api/xeno-ai/audio/status" && req.method === "GET") {
        const lang = searchParams.get("language") || getSpeechLanguage?.() || "de";
        const boardId = searchParams.get("boardId") || getActiveBoardId();
        const cfg = engine.getPublicSnapshot(boardId)?.config;
        const profile = searchParams.get("voiceProfile") || cfg?.audio?.voiceProfile;
        const model = searchParams.get("voiceModel") ?? cfg?.audio?.voiceModel ?? "";
        sendJson(res, 200, {
          ok: true,
          voiceStatus: voiceService?.getStatus?.(lang, profile, model) ?? null,
        });
        return true;
      }

      // POST /api/xeno-ai/audio/install-voice (starts background install for a specific Voice Model)
      if (routePath === "/api/xeno-ai/audio/install-voice" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 }).catch(() => ({}));
        const lang = body?.language || getSpeechLanguage?.() || "de";
        const boardId = body?.boardId || getActiveBoardId();
        const cfg = engine.getPublicSnapshot(boardId)?.config;
        const profile = body?.voiceProfile || cfg?.audio?.voiceProfile;
        const modelId = body?.modelId || (body?.target === "piper" ? "piper" : "qwen3-1.7b");
        if (!voiceService?.installModel) {
          sendJson(res, 501, { error: "Voice service is unavailable." });
          return true;
        }
        void voiceService.installModel(modelId, { language: lang, voiceProfile: profile })
          .then(() => engine.onBoardChanged())
          .catch(() => engine.onBoardChanged());
        sendJson(res, 202, {
          ok: true,
          voiceStatus: voiceService.getStatus?.(lang, profile, modelId) ?? null,
        });
        return true;
      }

      // POST /api/xeno-ai/audio/test
      if (routePath === "/api/xeno-ai/audio/test" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 }).catch(() => ({}));
        const boardId = body?.boardId || getActiveBoardId();
        const testMode = body?.mode === "sfx" ? "sfx" : body?.mode === "both" ? "both" : "voice";
        const kind = typeof body?.kind === "string" ? body.kind : "attack";
        const voiceModel = typeof body?.voiceModel === "string" ? body.voiceModel : null;
        const voiceProfile = typeof body?.voiceProfile === "string" ? body.voiceProfile : null;
        const result = await engine.triggerAudioTest?.({ boardId, testMode, kind, voiceModel, voiceProfile });
        if (result && result.ok === false) {
          sendJson(res, 400, result);
          return true;
        }
        sendJson(res, 200, result ?? { ok: false, error: "Audio test unavailable." });
        return true;
      }

      // Match lifecycle endpoints
      if (routePath === "/api/xeno-ai/match/new" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 }).catch(() => ({}));
        const boardId = body?.boardId || getActiveBoardId();
        const snapshot = await engine.startNewMatch(boardId);
        sendJson(res, 200, snapshot);
        return true;
      }

      if (routePath === "/api/xeno-ai/match/turn" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 16 * 1024 * 1024 }).catch(() => ({}));
        const boardId = body?.boardId || getActiveBoardId();
        const result = await engine.triggerTurn({
          boardId,
          boardObservation: body?.boardObservation ?? null,
          imageBase64: body?.imageBase64 ?? null,
          closeUpImageBase64: body?.closeUpImageBase64 ?? null,
          localTableSpots: Array.isArray(body?.localTableSpots) ? body.localTableSpots : null,
          cameraProjection: body?.cameraProjection && typeof body.cameraProjection === "object" ? body.cameraProjection : null,
        });
        sendJson(res, 200, result);
        return true;
      }

      if (routePath === "/api/xeno-ai/match/scan-cards" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 16 * 1024 * 1024 }).catch(() => ({}));
        const boardId = body?.boardId || getActiveBoardId();
        const result = await engine.resolveCardScan({
          boardId,
          imageBase64: body?.imageBase64 ?? null,
          boardObservation: body?.boardObservation ?? null,
          scannerCropUsed: typeof body?.scannerCropUsed === "boolean" ? body.scannerCropUsed : null,
        });
        sendJson(res, 200, result);
        return true;
      }

      if (routePath === "/api/xeno-ai/match/scan-select" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 });
        const boardId = body?.boardId || getActiveBoardId();
        const snapshot = await engine.selectCardScanManually({
          boardId,
          slotIndex: body?.slotIndex ?? 0,
          cardId: body?.cardId ?? null,
        });
        sendJson(res, 200, snapshot);
        return true;
      }

      if (routePath === "/api/xeno-ai/match/executed" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 256 * 1024 }).catch(() => ({}));
        const boardId = body?.boardId || getActiveBoardId();
        const snapshot = await engine.markExecuted({
          boardId,
          boardObservation: body?.boardObservation ?? null,
        });
        sendJson(res, 200, snapshot);
        return true;
      }

      if (routePath === "/api/xeno-ai/match/next-round" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 }).catch(() => ({}));
        const boardId = body?.boardId || getActiveBoardId();
        const snapshot = await engine.nextRound({
          boardId,
          timeTrackValue: Number.isInteger(body?.timeTrackValue) ? body.timeTrackValue : null,
        });
        sendJson(res, 200, snapshot);
        return true;
      }

      if (routePath === "/api/xeno-ai/match/chat" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 16 * 1024 * 1024 });
        const boardId = body?.boardId || getActiveBoardId();
        const result = await engine.handleChatMessage({
          boardId,
          message: body?.message,
          boardObservation: body?.boardObservation ?? null,
          imageBase64: body?.imageBase64 ?? null,
          closeUpImageBase64: body?.closeUpImageBase64 ?? null,
        });
        sendJson(res, 200, result);
        return true;
      }

      if (routePath === "/api/xeno-ai/match/chat-read" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 }).catch(() => ({}));
        const boardId = body?.boardId || getActiveBoardId();
        const snapshot = engine.markChatRead?.(boardId) ?? engine.getPublicSnapshot(boardId);
        sendJson(res, 200, snapshot);
        return true;
      }

      if (routePath === "/api/xeno-ai/match/undo" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 }).catch(() => ({}));
        const boardId = body?.boardId || getActiveBoardId();
        const result = await engine.undoMatchStep?.({ boardId }) ?? { ok: false, snapshot: engine.getPublicSnapshot(boardId) };
        sendJson(res, 200, result);
        return true;
      }

      if (routePath === "/api/xeno-ai/match/redo" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 }).catch(() => ({}));
        const boardId = body?.boardId || getActiveBoardId();
        const result = await engine.redoMatchStep?.({ boardId }) ?? { ok: false, snapshot: engine.getPublicSnapshot(boardId) };
        sendJson(res, 200, result);
        return true;
      }

      if (routePath === "/api/xeno-ai/match/undo-turn" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 16 * 1024 * 1024 }).catch(() => ({}));
        const boardId = body?.boardId || getActiveBoardId();
        const result = await engine.undoAndReplayTurn({
          boardId,
          correctionNote: body?.correctionNote ?? "",
          boardObservation: body?.boardObservation ?? null,
          imageBase64: body?.imageBase64 ?? null,
          closeUpImageBase64: body?.closeUpImageBase64 ?? null,
        });
        sendJson(res, 200, result);
        return true;
      }

      if (routePath === "/api/xeno-ai/trigger-pad" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 16 * 1024 * 1024 });
        const boardId = body?.boardId || getActiveBoardId();
        const result = await engine.handleTriggerPadObservation({
          boardId,
          pad: body?.pad === "scan" ? "scan" : "turn",
          state: body?.state,
          transition: body?.transition === "placed" || body?.transition === "cleared" ? body.transition : null,
          score: body?.score,
          cameraConnected: body?.cameraConnected !== false,
          detectedKind: body?.detectedKind ?? null,
          padCalibrating: typeof body?.padCalibrating === "boolean" ? body.padCalibrating : undefined,
          heartbeat: body?.heartbeat === true,
          boardObservation: body?.boardObservation ?? null,
          imageBase64: body?.imageBase64 ?? null,
          closeUpImageBase64: body?.closeUpImageBase64 ?? null,
          scannerCropUsed: typeof body?.scannerCropUsed === "boolean" ? body.scannerCropUsed : null,
          localTableSpots: Array.isArray(body?.localTableSpots) ? body.localTableSpots : null,
          cameraProjection: body?.cameraProjection && typeof body.cameraProjection === "object" ? body.cameraProjection : null,
        });
        sendJson(res, 200, result);
        return true;
      }

      // ── Loopback-only Provider & Auth Endpoints ──
      if (routePath === "/api/xeno-ai/providers" && req.method === "GET") {
        if (!requireLocal(req, res)) return true;
        sendJson(res, 200, await providers.getAllStatuses());
        return true;
      }

      if (routePath === "/api/xeno-ai/providers/settings" && req.method === "POST") {
        if (!requireLocal(req, res) || !requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 });
        await credentialsStore.updateSettings({
          provider: body?.provider,
          model: body?.model,
          effort: body?.effort,
        });
        providers.invalidateReadinessCache?.();
        sendJson(res, 200, await providers.getAllStatuses());
        return true;
      }

      if (routePath === "/api/xeno-ai/providers/api-key" && req.method === "POST") {
        if (!requireLocal(req, res) || !requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 });
        if (body?.clear === true) {
          await credentialsStore.clearApiKey(body.providerId);
          providers.invalidateReadinessCache?.();
          sendJson(res, 200, await providers.getAllStatuses());
          return true;
        }
        const providerId = body?.providerId;
        const candidateKey = String(body?.apiKey ?? "").trim();
        let verification = null;
        if (providers.verifyProvider && body?.verify !== false) {
          try {
            verification = await providers.verifyProvider(providerId, { apiKeyOverride: candidateKey });
          } catch (verifyErr) {
            sendJson(res, 422, {
              ok: false,
              verified: false,
              error: verifyErr instanceof Error ? verifyErr.message : String(verifyErr),
            });
            return true;
          }
        }
        await credentialsStore.setApiKey(providerId, candidateKey);
        if (body?.activate !== false) {
          await credentialsStore.updateSettings({ provider: providerId });
        }
        if (verification) {
          await credentialsStore.setVerification?.(providerId, verification);
        }
        providers.invalidateReadinessCache?.();
        sendJson(res, 200, {
          ok: true,
          verified: Boolean(verification?.ok),
          cliInstalling: Boolean(verification?.cliInstalling),
          verification,
          ...(await providers.getAllStatuses()),
        });
        return true;
      }

      if (routePath === "/api/xeno-ai/providers/verify" && req.method === "POST") {
        if (!requireLocal(req, res) || !requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 }).catch(() => ({}));
        const providerId = body?.providerId || credentialsStore.getActiveProvider();
        try {
          const verification = await providers.verifyProvider(providerId);
          if (body?.activate !== false) {
            await credentialsStore.updateSettings({ provider: providerId });
          }
          await credentialsStore.setVerification?.(providerId, verification);
          providers.invalidateReadinessCache?.();
          sendJson(res, 200, {
            ok: true,
            verified: true,
            cliInstalling: Boolean(verification?.cliInstalling),
            verification,
            ...(await providers.getAllStatuses()),
          });
        } catch (verifyErr) {
          await credentialsStore.clearVerification?.(providerId);
          providers.invalidateReadinessCache?.();
          sendJson(res, 422, {
            ok: false,
            verified: false,
            error: verifyErr instanceof Error ? verifyErr.message : String(verifyErr),
            ...(await providers.getAllStatuses()),
          });
        }
        return true;
      }

      if (routePath === "/api/xeno-ai/providers/install" && req.method === "POST") {
        if (!requireLocal(req, res) || !requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 });
        const rec = providers.installCli(body?.providerId, { autoStartLogin: body?.autoStartLogin === true });
        sendJson(res, 200, {
          providerId: rec.providerId,
          phase: rec.status === "failed" ? "failed" : rec.status === "installed" ? "installed" : "installing",
          status: rec.status,
          message: rec.message,
          error: rec.error,
        });
        return true;
      }

      if (routePath === "/api/xeno-ai/providers/setup" && req.method === "POST") {
        if (!requireLocal(req, res) || !requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 });
        const result = await providers.startSubscriptionSetup(body?.providerId);
        providers.invalidateReadinessCache?.();
        sendJson(res, 200, result);
        return true;
      }

      if (routePath === "/api/xeno-ai/providers/setup-status" && req.method === "GET") {
        if (!requireLocal(req, res)) return true;
        const providerId = searchParams.get("providerId") || credentialsStore.getActiveProvider();
        const status = await providers.getSetupStatus(providerId);
        sendJson(res, 200, status);
        return true;
      }

      if (routePath === "/api/xeno-ai/providers/cancel-setup" && req.method === "POST") {
        if (!requireLocal(req, res) || !requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 }).catch(() => ({}));
        const result = providers.cancelSetup?.(body?.providerId) ?? { ok: true };
        sendJson(res, 200, result);
        return true;
      }

      if (routePath === "/api/xeno-ai/providers/login-input" && req.method === "POST") {
        if (!requireLocal(req, res) || !requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 });
        const status = await providers.submitLoginInput(body?.providerId, body?.code);
        sendJson(res, 200, status);
        return true;
      }

      if (routePath === "/api/xeno-ai/providers/login" && req.method === "POST") {
        if (!requireLocal(req, res) || !requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 });
        const result = await providers.startSubscriptionLogin(body?.providerId);
        providers.invalidateReadinessCache?.();
        sendJson(res, 200, result);
        return true;
      }

      if (routePath === "/api/xeno-ai/providers/logout" && req.method === "POST") {
        if (!requireLocal(req, res) || !requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 });
        const result = await providers.logoutSubscription(body?.providerId);
        providers.invalidateReadinessCache?.();
        sendJson(res, 200, { ...result, ...(await providers.getAllStatuses()) });
        return true;
      }

      if (routePath === "/api/xeno-ai/providers/test" && req.method === "POST") {
        if (!requireLocal(req, res) || !requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 }).catch(() => ({}));
        const providerId = body?.providerId || credentialsStore.getActiveProvider();
        const result = await providers.testConnection(providerId);
        if (result?.ok) {
          await credentialsStore.setVerification?.(providerId, result);
          providers.invalidateReadinessCache?.();
        }
        sendJson(res, 200, { ...result, ...(await providers.getAllStatuses()) });
        return true;
      }

      sendJson(res, 404, { error: "Unknown AI Intruder Player endpoint." });
      return true;
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
      return true;
    }
  };
}
