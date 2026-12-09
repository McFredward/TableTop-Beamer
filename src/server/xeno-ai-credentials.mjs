// Local-only credential and AI provider configuration store.
// Stored in gitignored `config/ai-credentials.local.json` with 0600 permissions.
// NEVER exported into board JSON bundles and NEVER returns plaintext API keys over HTTP.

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
  "antigravity-cli": "gemini-4-neon-medium",
});

export const PROVIDER_CATALOG = Object.freeze([
  {
    id: "antigravity-cli",
    label: "Antigravity Subscription (CLI)",
    kind: "subscription",
    cliBinary: "agy",
    suggestedModels: ["gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-carbon-medium", "claude-sonnet-5-5-medium"],
  },
  {
    id: "claude-code-cli",
    label: "Claude Code Subscription (CLI)",
    kind: "subscription",
    cliBinary: "claude",
    suggestedModels: ["sonnet", "opus", "haiku"],
  },
  {
    id: "codex-cli",
    label: "OpenAI Codex Subscription (CLI)",
    kind: "subscription",
    cliBinary: "codex",
    suggestedModels: ["gpt-5.4", "gpt-5.3-codex", "o4-mini"],
  },
  {
    id: "anthropic-api",
    label: "Anthropic API Key",
    kind: "api-key",
    envVar: "ANTHROPIC_API_KEY",
    suggestedModels: ["claude-sonnet-4-5", "claude-opus-4-1", "claude-haiku-4-5"],
  },
  {
    id: "openai-api",
    label: "OpenAI API Key",
    kind: "api-key",
    envVar: "OPENAI_API_KEY",
    suggestedModels: ["gpt-4.1", "gpt-4.1-mini", "o4-mini"],
  },
  {
    id: "google-api",
    label: "Google Gemini API Key",
    kind: "api-key",
    envVar: "GEMINI_API_KEY",
    suggestedModels: ["gemini-2.5-pro", "gemini-2.5-flash"],
  },
]);

export function maskApiKey(key) {
  const trimmed = String(key ?? "").trim();
  if (!trimmed) return "";
  if (trimmed.length <= 8) return "••••••••";
  return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
}

export function createXenoCredentialsStore({ filePath, env = process.env } = {}) {
  let data = {
    schema: "tt-beamer.ai-credentials.v1",
    provider: "antigravity-cli",
    models: { ...DEFAULT_MODELS },
    effort: "medium",
    apiKeys: {
      "anthropic-api": "",
      "openai-api": "",
      "google-api": "",
    },
  };

  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8"));
    if (raw && typeof raw === "object") {
      if (VALID_PROVIDERS.includes(raw.provider)) data.provider = raw.provider;
      if (raw.models && typeof raw.models === "object") {
        for (const id of VALID_PROVIDERS) {
          if (typeof raw.models[id] === "string" && raw.models[id].trim()) {
            data.models[id] = raw.models[id].trim().slice(0, 120);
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
    getPublicSummary() {
      return {
        provider: data.provider,
        effort: data.effort,
        models: { ...data.models },
        apiKeys: {
          "anthropic-api": (() => {
            const r = resolveApiKey("anthropic-api");
            return { configured: Boolean(r.key), source: r.source, preview: maskApiKey(r.key) };
          })(),
          "openai-api": (() => {
            const r = resolveApiKey("openai-api");
            return { configured: Boolean(r.key), source: r.source, preview: maskApiKey(r.key) };
          })(),
          "google-api": (() => {
            const r = resolveApiKey("google-api");
            return { configured: Boolean(r.key), source: r.source, preview: maskApiKey(r.key) };
          })(),
        },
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
        if (cleaned) data.models[data.provider] = cleaned;
      }
      if (effort !== undefined && ["low", "medium", "high"].includes(effort)) {
        data.effort = effort;
      }
      await persist();
      return this.getPublicSummary();
    },
    async setApiKey(providerId, apiKey) {
      if (!["anthropic-api", "openai-api", "google-api"].includes(providerId)) {
        throw new Error(`Provider "${providerId}" does not accept an API key.`);
      }
      data.apiKeys[providerId] = String(apiKey ?? "").trim();
      await persist();
      return this.getPublicSummary();
    },
    async clearApiKey(providerId) {
      return this.setApiKey(providerId, "");
    },
  };
}
