// Shared loopback-only AI Provider & Auth HTTP routes for TableTop Beamer Core.
// Serves `/api/platform/ai/providers*` (and can also be mounted under a custom
// prefix such as `/api/xeno-ai/providers` for backwards compatibility).

export function createAiProviderRouteHandler({
  providers,
  credentialsStore,
  routePrefix = "/api/platform/ai/providers",
  parseJsonBody,
  sendJson,
}) {
  const cleanPrefix = String(routePrefix || "/api/platform/ai/providers").replace(/\/+$/, "");

  function isLoopbackIp(rawIp) {
    const ip = String(rawIp || "").trim();
    return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
  }

  function requireLocal(req, res) {
    const ip = req.socket?.remoteAddress || "";
    if (!isLoopbackIp(ip)) {
      sendJson(res, 403, { error: "AI provider setup and credentials can only be changed from the host machine (localhost)." });
      return false;
    }
    return true;
  }

  function requireSameOrigin(req, res) {
    const origin = req.headers.origin;
    if (origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) {
      sendJson(res, 403, { error: "Cross-origin requests are not allowed." });
      return false;
    }
    return true;
  }

  return async function handleAiProviderRoute(req, res, routePath, searchParams) {
    if (routePath !== cleanPrefix && !routePath.startsWith(`${cleanPrefix}/`)) {
      return false;
    }
    if (!providers || !credentialsStore) {
      sendJson(res, 503, { error: "AI provider service is not available." });
      return true;
    }
    const subPath = routePath.slice(cleanPrefix.length) || "/";

    try {
      if (subPath === "/" && req.method === "GET") {
        if (!requireLocal(req, res)) return true;
        sendJson(res, 200, await providers.getAllStatuses());
        return true;
      }

      if (subPath === "/settings" && req.method === "POST") {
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

      if (subPath === "/api-key" && req.method === "POST") {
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

      if (subPath === "/verify" && req.method === "POST") {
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

      if (subPath === "/install" && req.method === "POST") {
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

      if (subPath === "/setup" && req.method === "POST") {
        if (!requireLocal(req, res) || !requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 });
        const result = await providers.startSubscriptionSetup(body?.providerId);
        providers.invalidateReadinessCache?.();
        sendJson(res, 200, result);
        return true;
      }

      if (subPath === "/setup-status" && req.method === "GET") {
        if (!requireLocal(req, res)) return true;
        const providerId = searchParams.get("providerId") || credentialsStore.getActiveProvider();
        const status = await providers.getSetupStatus(providerId);
        sendJson(res, 200, status);
        return true;
      }

      if (subPath === "/cancel-setup" && req.method === "POST") {
        if (!requireLocal(req, res) || !requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 }).catch(() => ({}));
        const result = providers.cancelSetup?.(body?.providerId) ?? { ok: true };
        sendJson(res, 200, result);
        return true;
      }

      if (subPath === "/login-input" && req.method === "POST") {
        if (!requireLocal(req, res) || !requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 });
        const status = await providers.submitLoginInput(body?.providerId, body?.code);
        sendJson(res, 200, status);
        return true;
      }

      if (subPath === "/login" && req.method === "POST") {
        if (!requireLocal(req, res) || !requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 });
        const result = await providers.startSubscriptionLogin(body?.providerId);
        providers.invalidateReadinessCache?.();
        sendJson(res, 200, result);
        return true;
      }

      if (subPath === "/logout" && req.method === "POST") {
        if (!requireLocal(req, res) || !requireSameOrigin(req, res)) return true;
        const body = await parseJsonBody(req, { maxBytes: 4096 });
        const result = await providers.logoutSubscription(body?.providerId);
        providers.invalidateReadinessCache?.();
        sendJson(res, 200, { ...result, ...(await providers.getAllStatuses()) });
        return true;
      }

      if (subPath === "/test" && req.method === "POST") {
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

      sendJson(res, 404, { error: "Unknown AI provider endpoint." });
      return true;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 400;
      sendJson(res, statusCode, { error: msg });
      return true;
    }
  };
}
