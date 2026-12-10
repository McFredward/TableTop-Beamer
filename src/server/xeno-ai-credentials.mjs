// Local-only credential and AI provider configuration store.
// Stored in gitignored `config/ai-credentials.local.json` with 0600 permissions.
// NEVER exported into board JSON bundles and NEVER returns plaintext API keys over HTTP.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export const VALID_PROVIDERS = Object.freeze([
  "anthropic-api",
  "openai-api",
  "google-api",
  "claude-code-cli",
  "codex-cli",
  "antigravity-cli",
]);

export const DEFAULT_MODELS = Object.freeze({
  "anthropic-api": "claude-sonnet-4-5",
  "openai-api": "gpt-4.1",
  "google-api": "gemini-2.5-pro",
  "claude-code-cli": "sonnet",
  "codex-cli": "gpt-5.4",
  "antigravity-cli": "",
});

export const PROVIDER_CATALOG = Object.freeze([
  {
    id: "antigravity-cli",
    label: "Google Antigravity",
    shortDesc: "Use Gemini & Claude models with your Google Antigravity subscription",
    kind: "subscription",
    cliBinary: "agy",
    suggestedModels: [],
  },
  {
    id: "claude-code-cli",
    label: "Claude Code",
    shortDesc: "Use Claude models with your existing Anthropic Claude subscription",
    kind: "subscription",
    cliBinary: "claude",
    suggestedModels: ["sonnet", "opus", "haiku"],
  },
  {
    id: "codex-cli",
    label: "OpenAI Codex",
    shortDesc: "Use GPT models with your ChatGPT Plus or Pro subscription",
    kind: "subscription",
    cliBinary: "codex",
    suggestedModels: ["gpt-5.4", "gpt-5.3-codex", "o4-mini"],
  },
  {
    id: "anthropic-api",
    label: "Anthropic API",
    shortDesc: "Claude API key via stateful Claude Code CLI (pay-as-you-go)",
    kind: "api-key",
    cliBinary: "claude",
    cliLabel: "Claude Code CLI",
    envVar: "ANTHROPIC_API_KEY",
    consoleUrl: "https://console.anthropic.com/settings/keys",
    suggestedModels: ["claude-sonnet-4-5", "claude-opus-4-1", "claude-haiku-4-5"],
  },
  {
    id: "openai-api",
    label: "OpenAI API",
    shortDesc: "OpenAI API key via stateful Codex CLI (pay-as-you-go)",
    kind: "api-key",
    cliBinary: "codex",
    cliLabel: "OpenAI Codex CLI",
    envVar: "OPENAI_API_KEY",
    consoleUrl: "https://platform.openai.com/api-keys",
    suggestedModels: ["gpt-4.1", "gpt-4.1-mini", "o4-mini"],
  },
  {
    id: "google-api",
    label: "Google Gemini API",
    shortDesc: "Gemini API key via stateful Gemini CLI (pay-as-you-go)",
    kind: "api-key",
    cliBinary: "gemini",
    cliLabel: "Google Gemini CLI",
    envVar: "GEMINI_API_KEY",
    consoleUrl: "https://aistudio.google.com/apikey",
    suggestedModels: ["gemini-2.5-pro", "gemini-2.5-flash"],
  },
]);

export function maskApiKey(key) {
  const trimmed = String(key ?? "").trim();
  if (!trimmed) return "";
  if (trimmed.length <= 8) return "••••••••";
  return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
}

export function fingerprintApiKey(key) {
  const trimmed = String(key ?? "").trim();
  if (!trimmed) return "";
  return createHash("sha256").update(trimmed).digest("hex").slice(0, 16);
}

export function createXenoCredentialsStore({ filePath, env = process.env } = {}) {
  const defaultEnvProvider =
    env.ANTHROPIC_API_KEY?.trim() ? "anthropic-api"
      : env.OPENAI_API_KEY?.trim() ? "openai-api"
        : (env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim()) ? "google-api"
          : "antigravity-cli";

  let data = {
    schema: "tt-beamer.ai-credentials.v1",
    provider: defaultEnvProvider,
    models: { ...DEFAULT_MODELS },
    effort: "low",
    apiKeys: {
      "anthropic-api": "",
      "openai-api": "",
      "google-api": "",
    },
    verified: {},
  };

  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8"));
    if (raw && typeof raw === "object") {
      if (VALID_PROVIDERS.includes(raw.provider)) data.provider = raw.provider;
      if (raw.models && typeof raw.models === "object") {
        for (const id of VALID_PROVIDERS) {
          if (typeof raw.models[id] === "string") {
            const trimmed = raw.models[id].trim().slice(0, 120);
            if (trimmed || DEFAULT_MODELS[id] === "") {
              data.models[id] = trimmed;
            }
          }
        }
      }
      if (["low", "medium", "high"].includes(raw.effort)) data.effort = raw.effort;
      if (raw.apiKeys && typeof raw.apiKeys === "object") {
        for (const id of ["anthropic-api", "openai-api", "google-api"]) {
          if (typeof raw.apiKeys[id] === "string") {
            data.apiKeys[id] = raw.apiKeys[id].trim();
          }
        }
      }
      if (raw.verified && typeof raw.verified === "object") {
        for (const id of VALID_PROVIDERS) {
          const rec = raw.verified[id];
          if (rec && typeof rec === "object" && rec.ok === true) {
            data.verified[id] = {
              ok: true,
              verifiedAt: typeof rec.verifiedAt === "string" ? rec.verifiedAt : null,
              model: typeof rec.model === "string" ? rec.model : "",
              elapsedMs: Number.isFinite(rec.elapsedMs) ? rec.elapsedMs : null,
              fingerprint: typeof rec.fingerprint === "string" ? rec.fingerprint : "",
              accountLabel: typeof rec.accountLabel === "string" ? rec.accountLabel : null,
            };
          }
        }
      }
    }
  } catch (err) {
    if (err.code !== "ENOENT") console.warn("[xeno-ai-credentials] Could not load credentials:", err.message);
  }

  let writeQueue = Promise.resolve();

  function persist() {
    const payload = JSON.stringify({ ...data, updatedAt: new Date().toISOString() }, null, 2) + "\n";
    writeQueue = writeQueue.then(async () => {
      await mkdir(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.tmp`;
      await writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
      try { await chmod(tmp, 0o600); } catch {}
      await rename(tmp, filePath);
    }).catch(err => console.warn("[xeno-ai-credentials] Save failed:", err.message));
    return writeQueue;
  }

  function resolveApiKey(providerId) {
    const saved = data.apiKeys[providerId]?.trim();
    if (saved) return { key: saved, source: "saved" };
    if (providerId === "anthropic-api" && env.ANTHROPIC_API_KEY?.trim()) {
      return { key: env.ANTHROPIC_API_KEY.trim(), source: "env" };
    }
    if (providerId === "openai-api" && env.OPENAI_API_KEY?.trim()) {
      return { key: env.OPENAI_API_KEY.trim(), source: "env" };
    }
    if (providerId === "google-api") {
      const envKey = env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim();
      if (envKey) return { key: envKey, source: "env" };
    }
    return { key: "", source: "none" };
  }

  function getVerification(providerId) {
    const rec = data.verified[providerId];
    if (!rec || rec.ok !== true) return null;
    if (["anthropic-api", "openai-api", "google-api"].includes(providerId)) {
      const { key } = resolveApiKey(providerId);
      if (!key) return null;
      const fp = fingerprintApiKey(key);
      if (rec.fingerprint && rec.fingerprint !== fp) return null;
    }
    return { ...rec };
  }

  return {
    getActiveProvider() {
      return data.provider;
    },
    getModel(providerId = data.provider) {
      return data.models[providerId] || DEFAULT_MODELS[providerId] || "";
    },
    getEffort() {
      return data.effort;
    },
    resolveApiKey,
    getVerification,
    getPublicSummary() {
      const verified = {};
      for (const id of VALID_PROVIDERS) {
        const v = getVerification(id);
        if (v) verified[id] = v;
      }
      return {
        provider: data.provider,
        effort: data.effort,
        models: { ...data.models },
        apiKeys: {
          "anthropic-api": (() => {
            const r = resolveApiKey("anthropic-api");
            return { configured: Boolean(r.key), source: r.source, preview: maskApiKey(r.key), verified: Boolean(verified["anthropic-api"]) };
          })(),
          "openai-api": (() => {
            const r = resolveApiKey("openai-api");
            return { configured: Boolean(r.key), source: r.source, preview: maskApiKey(r.key), verified: Boolean(verified["openai-api"]) };
          })(),
          "google-api": (() => {
            const r = resolveApiKey("google-api");
            return { configured: Boolean(r.key), source: r.source, preview: maskApiKey(r.key), verified: Boolean(verified["google-api"]) };
          })(),
        },
        verified,
        catalog: PROVIDER_CATALOG,
      };
    },
    async updateSettings({ provider, model, effort } = {}) {
      if (provider !== undefined) {
        if (!VALID_PROVIDERS.includes(provider)) throw new Error(`Unsupported provider "${provider}".`);
        data.provider = provider;
      }
      if (model !== undefined) {
        const cleaned = String(model).trim().slice(0, 120);
        if (cleaned || DEFAULT_MODELS[data.provider] === "") {
          data.models[data.provider] = cleaned;
        }
      }
      if (effort !== undefined && ["low", "medium", "high"].includes(effort)) {
        data.effort = effort;
      }
      await persist();
      return this.getPublicSummary();
    },
    async setModel(providerId, model) {
      if (!VALID_PROVIDERS.includes(providerId)) {
        throw new Error(`Unsupported provider "${providerId}".`);
      }
      const cleaned = String(model ?? "").trim().slice(0, 120);
      if (cleaned || DEFAULT_MODELS[providerId] === "") {
        data.models[providerId] = cleaned;
        await persist();
      }
      return this.getPublicSummary();
    },
    async setApiKey(providerId, apiKey) {
      if (!["anthropic-api", "openai-api", "google-api"].includes(providerId)) {
        throw new Error(`Provider "${providerId}" does not accept an API key.`);
      }
      const next = String(apiKey ?? "").trim();
      const prev = data.apiKeys[providerId];
      data.apiKeys[providerId] = next;
      if (!next || next !== prev) {
        delete data.verified[providerId];
      }
      await persist();
      return this.getPublicSummary();
    },
    async clearApiKey(providerId) {
      return this.setApiKey(providerId, "");
    },
    async setVerification(providerId, info = {}) {
      if (!VALID_PROVIDERS.includes(providerId)) {
        throw new Error(`Unsupported provider "${providerId}".`);
      }
      data.verified[providerId] = {
        ok: true,
        verifiedAt: new Date().toISOString(),
        model: String(info.model || this.getModel(providerId) || "").slice(0, 120),
        elapsedMs: Number.isFinite(info.elapsedMs) ? Math.round(info.elapsedMs) : null,
        fingerprint: String(info.fingerprint || (["anthropic-api", "openai-api", "google-api"].includes(providerId) ? fingerprintApiKey(resolveApiKey(providerId).key) : "")),
        accountLabel: info.accountLabel ? String(info.accountLabel).slice(0, 120) : null,
      };
      await persist();
      return this.getPublicSummary();
    },
    async clearVerification(providerId) {
      if (data.verified[providerId]) {
        delete data.verified[providerId];
        await persist();
      }
      return this.getPublicSummary();
    },
  };
}
