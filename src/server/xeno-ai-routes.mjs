// Dedicated HTTP route handler for `/api/xeno-ai/*`.
// All credential / provider auth endpoints enforce loopback-only access via `isLocalCameraRequest`.

import { normalizeXenoAiConfig, normalizeXenoAiHudLayout } from "../app/lib/domain/xeno-ai.js";
import { EVENT_CARDS, INTRUDER_ATTACK_CARDS } from "../app/lib/domain/xeno-ai-cards.js";
import { isXenoAiSupportedBoard } from "../app/lib/domain/xeno-ai-topology.js";
import { isLocalCameraRequest } from "./camera-vision.mjs";

export function createXenoAiRouteHandler({
  engine,
  providers,
  credentialsStore,
  getActiveBoardId,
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
        sendJson(res, 200, {
          ...snap,
          localHost: isLocalCameraRequest(req),
          providerSummary: {
            activeProvider: credentialsStore.getActiveProvider(),
            activeModel: credentialsStore.getModel(),
          },
        });
        return true;
      }

      // GET /api/xeno-ai/catalog (card metadata for manual picker / UI)
      if (routePath === "/api/xeno-ai/catalog" && req.method === "GET") {
        sendJson(res, 200, {
          attackCards: INTRUDER_ATTACK_CARDS,
          eventCards: EVENT_CARDS,
        });
        return true;
      }

      // POST /api/xeno-ai/enable
      if (routePath === "/api/xeno-ai/enable" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 });
        const boardId = body?.boardId || getActiveBoardId();
        if (!isXenoAiSupportedBoard(boardId)) {
          sendJson(res, 400, { error: "AI Xeno Player is only available on Nemesis & Nemesis: Lockdown boards (A & B)." });
          return true;
        }
        const snapshot = await engine.setEnabled(boardId, Boolean(body?.enabled));
        sendJson(res, 200, snapshot);
        return true;
      }

      // POST /api/xeno-ai/config (updates rules, highlights, triggerZone, or hudLayout in board config)
      if (routePath === "/api/xeno-ai/config" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 16 * 1024 });
        const boardId = body?.boardId || getActiveBoardId();
        if (!isXenoAiSupportedBoard(boardId)) {
          sendJson(res, 400, { error: "AI Xeno Player config is only supported on Nemesis & Nemesis: Lockdown boards (A & B)." });
          return true;
        }
        const current = engine.getPublicSnapshot(boardId)?.config ?? normalizeXenoAiConfig({}, boardId);
        const nextPatch = {
          ...current,
          ...(body?.eventPhaseMode !== undefined && { eventPhaseMode: body.eventPhaseMode }),
          ...(body?.cardChoiceMode !== undefined && { cardChoiceMode: body.cardChoiceMode }),
          ...(body?.difficulty !== undefined && { difficulty: body.difficulty }),
          ...(body?.language !== undefined && { language: body.language }),
          ...(body?.boardHighlights && { boardHighlights: { ...current.boardHighlights, ...body.boardHighlights } }),
          ...(body?.triggerZone && { triggerZone: { ...current.triggerZone, ...body.triggerZone } }),
          ...(body?.hudLayout && { hudLayout: normalizeXenoAiHudLayout({ ...current.hudLayout, ...body.hudLayout }) }),
        };
        const normalized = normalizeXenoAiConfig(nextPatch, boardId);
        await updateBoardXenoConfig(boardId, normalized);
        engine.onBoardChanged();
        sendJson(res, 200, engine.getPublicSnapshot(boardId));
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
        const body = await parseJsonBody(req, { maxBytes: 8 * 1024 * 1024 }).catch(() => ({}));
        const boardId = body?.boardId || getActiveBoardId();
        const result = await engine.triggerTurn({
          boardId,
          boardObservation: body?.boardObservation ?? null,
          imageBase64: body?.imageBase64 ?? null,
        });
        sendJson(res, 200, result);
        return true;
      }

      if (routePath === "/api/xeno-ai/match/scan-cards" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 8 * 1024 * 1024 }).catch(() => ({}));
        const boardId = body?.boardId || getActiveBoardId();
        const result = await engine.resolveCardScan({
          boardId,
          imageBase64: body?.imageBase64 ?? null,
          boardObservation: body?.boardObservation ?? null,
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

      if (routePath === "/api/xeno-ai/trigger-pad" && req.method === "POST") {
        if (!requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 8 * 1024 * 1024 });
        const boardId = body?.boardId || getActiveBoardId();
        const result = await engine.handleTriggerPadObservation({
          boardId,
          state: body?.state,
          score: body?.score,
          cameraConnected: body?.cameraConnected !== false,
          boardObservation: body?.boardObservation ?? null,
          imageBase64: body?.imageBase64 ?? null,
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
        sendJson(res, 200, await providers.getAllStatuses());
        return true;
      }

      if (routePath === "/api/xeno-ai/providers/api-key" && req.method === "POST") {
        if (!requireLocal(req, res) || !requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 });
        if (body?.clear === true) {
          await credentialsStore.clearApiKey(body.providerId);
        } else {
          await credentialsStore.setApiKey(body?.providerId, body?.apiKey);
        }
        sendJson(res, 200, await providers.getAllStatuses());
        return true;
      }

      if (routePath === "/api/xeno-ai/providers/login" && req.method === "POST") {
        if (!requireLocal(req, res) || !requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 });
        const result = await providers.startSubscriptionLogin(body?.providerId);
        sendJson(res, 200, result);
        return true;
      }

      if (routePath === "/api/xeno-ai/providers/logout" && req.method === "POST") {
        if (!requireLocal(req, res) || !requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 });
        const result = await providers.logoutSubscription(body?.providerId);
        sendJson(res, 200, { ...result, ...(await providers.getAllStatuses()) });
        return true;
      }

      if (routePath === "/api/xeno-ai/providers/test" && req.method === "POST") {
        if (!requireLocal(req, res) || !requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 }).catch(() => ({}));
        const result = await providers.testConnection(body?.providerId || credentialsStore.getActiveProvider());
        sendJson(res, 200, result);
        return true;
      }

      sendJson(res, 404, { error: "Unknown Xeno AI endpoint." });
      return true;
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
      return true;
    }
  };
}
