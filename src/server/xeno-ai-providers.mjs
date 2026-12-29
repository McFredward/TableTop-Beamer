// Unified multimodal AI provider layer for the Nemesis AI Xeno Player.
// Supports stateful multi-turn CLI sessions for ALL providers:
//   - Official Subscription CLIs: Claude Code (`claude`), OpenAI Codex (`codex`), Antigravity (`agy`)
//   - API-Key Stateful CLIs: Anthropic API via `claude --bare` (`ANTHROPIC_API_KEY`),
//     OpenAI API via `codex exec` (`CODEX_API_KEY`), Google Gemini API via `gemini` (`GEMINI_API_KEY`)
//
// All auth operations use strictly official documented commands/endpoints.

import { execFile, spawn } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fingerprintApiKey, PROVIDER_CATALOG } from "./xeno-ai-credentials.mjs";

const execFileAsync = promisify(execFile);

function extraCliBinDirs() {
  const home = os.homedir();
  const nodeDir = path.dirname(process.execPath);
  if (process.platform === "win32") {
    return [
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "agy", "bin") : "",
      path.join(home, ".local", "bin"),
      path.join(home, ".claude", "bin"),
      path.join(home, ".claude", "local"),
      process.env.APPDATA ? path.join(process.env.APPDATA, "npm") : "",
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs") : "",
      nodeDir,
    ].filter(Boolean);
  }
  return [
    path.join(home, ".local", "bin"),
    path.join(home, ".npm-global", "bin"),
    nodeDir,
    "/usr/local/bin",
  ].filter(Boolean);
}

function buildEnhancedEnv(extra = {}) {
  const sep = process.platform === "win32" ? ";" : ":";
  const existing = (process.env.PATH || "").split(sep).filter(Boolean);
  const merged = [...new Set([...extraCliBinDirs(), ...existing])];
  return {
    ...process.env,
    PATH: merged.join(sep),
    CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1",
    ...extra,
  };
}

function isExecutableFile(filePath) {
  try {
    accessSync(filePath, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function resolveCliBinary(bin, execFn = execFileAsync) {
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of extraCliBinDirs()) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${bin}${ext}`);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  const cmd = process.platform === "win32" ? "where" : "which";
  try {
    const { stdout } = await execFn(cmd, [bin], { timeout: 3000, env: buildEnhancedEnv(), windowsHide: true });
    const first = String(stdout || "").split(/\r?\n/).map(s => s.trim()).find(Boolean);
    return first || null;
  } catch {
    return null;
  }
}

function resolveNpmBinary() {
  const nodeDir = path.dirname(process.execPath);
  const bundled = path.join(nodeDir, process.platform === "win32" ? "npm.cmd" : "npm");
  if (isExecutableFile(bundled)) return bundled;
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

export function buildOfficialInstallCommand(providerId, platform = process.platform) {
  if (providerId === "antigravity-cli") {
    return platform === "win32"
      ? { bin: "powershell.exe", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://antigravity.google/cli/install.ps1 | iex"] }
      : { bin: "bash", args: ["-lc", "curl -fsSL https://antigravity.google/cli/install.sh | bash"] };
  }
  if (providerId === "claude-code-cli" || providerId === "anthropic-api") {
    return platform === "win32"
      ? { bin: "powershell.exe", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://claude.ai/install.ps1 | iex"] }
      : { bin: "bash", args: ["-lc", "curl -fsSL https://claude.ai/install.sh | bash"] };
  }
  if (providerId === "codex-cli" || providerId === "openai-api") {
    return { bin: resolveNpmBinary(), args: ["install", "-g", "@openai/codex"] };
  }
  if (providerId === "google-api") {
    return { bin: resolveNpmBinary(), args: ["install", "-g", "@google/gemini-cli"] };
  }
  throw new Error(`Provider "${providerId}" does not require CLI installation.`);
}

function estimateInstallProgress(record) {
  if (!record) return { progress: 0, elapsedSec: 0, stage: "" };
  const elapsedSec = Math.max(0, Math.floor(((record.finishedAt || Date.now()) - record.startedAt) / 1000));
  if (record.status === "installed") return { progress: 100, elapsedSec, stage: "Installation complete" };
  if (record.status === "failed") return { progress: record.progress || 0, elapsedSec, stage: "Installation failed" };
  // Smooth live progression while the official download/installer process is running
  const timeCurve = Math.round(12 + 74 * (1 - Math.exp(-elapsedSec / 22)));
  const progress = Math.min(92, Math.max(record.progress || 10, timeCurve));
  const stage = record.stage || (
    elapsedSec < 4 ? "Starting official installer…"
      : elapsedSec < 18 ? "Downloading CLI binary…"
        : "Installing & configuring module…"
  );
  return { progress, elapsedSec, stage };
}

export const XENO_TURN_DECISION_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["action", "publicDirective", "thoughtProcess", "tacticalMemory"],
  properties: {
    action: { type: "string", enum: ["play", "pass"] },
    cardId: { type: ["string", "null"] },
    mode: { type: ["string", "null"], enum: ["move", "attack", "effect", null] },
    keepCardId: { type: ["string", "null"] },
    move: {
      type: ["object", "null"],
      additionalProperties: false,
      properties: {
        fromRoom: { type: "string" },
        toRoom: { type: "string" },
        corridorNumber: { type: ["integer", "null"] },
        intruderType: { type: "string" },
        breakDoor: { type: "boolean" },
      },
      required: ["fromRoom", "toRoom", "corridorNumber", "intruderType", "breakDoor"],
    },
    attack: {
      type: ["object", "null"],
      additionalProperties: false,
      properties: {
        room: { type: "string" },
        intruderType: { type: "string" },
        targetCharacter: { type: "string" },
      },
      required: ["room", "intruderType", "targetCharacter"],
    },
    effect: {
      type: ["object", "null"],
      additionalProperties: false,
      properties: {
        targetRoom: { type: ["string", "null"] },
        targetCharacter: { type: ["string", "null"] },
        intruderType: { type: ["string", "null"] },
        coordinatedMoves: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              fromRoom: { type: "string" },
              toRoom: { type: "string" },
            },
            required: ["fromRoom", "toRoom"],
          },
        },
        affectedRooms: {
          type: "array",
          items: { type: "string" },
        },
      },
      required: ["targetRoom", "targetCharacter", "intruderType", "coordinatedMoves", "affectedRooms"],
    },
    publicDirective: { type: "string" },
    thoughtProcess: { type: "string" },
    clarificationQuestion: { type: ["string", "null"] },
    observedTableSpots: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          cx: { type: "number" },
          cy: { type: "number" },
          cw: { type: "number" },
          ch: { type: "number" },
          category: { type: ["string", "null"] },
          label: { type: ["string", "null"] },
        },
        required: ["cx", "cy", "cw", "ch"],
      },
    },
    tacticalMemory: {
      type: "object",
      additionalProperties: false,
      properties: {
        revealedRooms: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              room: { type: "string" },
              tileName: { type: "string" },
            },
            required: ["room", "tileName"],
          },
        },
        characterRoster: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              ringColor: { type: "string" },
              characterName: { type: "string" },
              boardPosition: { type: "string" },
              room: { type: ["string", "null"] },
              status: { type: "string" },
            },
            required: ["ringColor", "characterName", "boardPosition", "room", "status"],
          },
        },
        corpseRooms: {
          type: "array",
          items: { type: "string" },
        },
        suspectedPlayerPlans: {
          type: "array",
          items: { type: "string" },
        },
        intruderTracking: {
          type: "array",
          items: { type: "string" },
        },
        strategyNotes: { type: "string" },
      },
      required: ["revealedRooms", "characterRoster", "corpseRooms", "suspectedPlayerPlans", "intruderTracking", "strategyNotes"],
    },
  },
});

export const XENO_CARD_SCAN_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["identifiedSlots", "chosenSlotIndex", "chosenCardId", "detectedCardTitle", "detectedCardText", "reasoningPublic", "thoughtProcess"],
  properties: {
    identifiedSlots: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          slotIndex: { type: "integer" },
          cardId: { type: "string" },
          confidence: { type: "number" },
        },
        required: ["slotIndex", "cardId", "confidence"],
      },
    },
    chosenSlotIndex: { type: "integer" },
    chosenCardId: { type: "string" },
    detectedCardTitle: { type: "string" },
    detectedCardText: { type: "string" },
    reasoningPublic: { type: "string" },
    thoughtProcess: { type: "string" },
  },
});

export const XENO_SCOUT_HIGHLIGHTS_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["rooms", "tableSpots"],
  properties: {
    rooms: {
      type: "array",
      items: { type: "string" },
    },
    tableSpots: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          cx: { type: "number" },
          cy: { type: "number" },
          cw: { type: "number" },
          ch: { type: "number" },
          category: { type: ["string", "null"] },
          label: { type: ["string", "null"] },
        },
        required: ["cx", "cy", "cw", "ch"],
      },
    },
  },
});

export function resolveFastScoutModel(providerId, configuredModel = "") {
  if (providerId === "claude-code-cli") return "haiku";
  if (providerId === "anthropic-api") return "claude-haiku-4-5";
  if (providerId === "openai-api") return "gpt-4.1-mini";
  if (providerId === "google-api") return "gemini-2.5-flash";
  // Codex OAuth and Antigravity CLI use account-scoped model allowlists; stay on configured model with effort=low.
  return configuredModel || "";
}

export const XENO_CHAT_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["reply", "action", "thoughtProcess", "tacticalMemory"],
  properties: {
    reply: { type: "string" },
    action: { type: "string", enum: ["reply_only", "update_memory", "replay_last_turn"] },
    thoughtProcess: { type: "string" },
    tacticalMemory: {
      type: "object",
      additionalProperties: false,
      properties: {
        revealedRooms: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              room: { type: "string" },
              tileName: { type: "string" },
            },
            required: ["room", "tileName"],
          },
        },
        characterRoster: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              ringColor: { type: "string" },
              characterName: { type: "string" },
              boardPosition: { type: "string" },
              room: { type: ["string", "null"] },
              status: { type: "string" },
            },
            required: ["ringColor", "characterName", "boardPosition", "room", "status"],
          },
        },
        corpseRooms: {
          type: "array",
          items: { type: "string" },
        },
        suspectedPlayerPlans: {
          type: "array",
          items: { type: "string" },
        },
        intruderTracking: {
          type: "array",
          items: { type: "string" },
        },
        strategyNotes: { type: "string" },
      },
      required: ["revealedRooms", "characterRoster", "corpseRooms", "suspectedPlayerPlans", "intruderTracking", "strategyNotes"],
    },
  },
});

// Convert JSON Schema with union types ["string","null"] into Gemini's OpenAPI-subset schema.
export function toGeminiSchema(schema) {
  if (!schema || typeof schema !== "object") return schema;
  const out = {};
  if (Array.isArray(schema.type)) {
    const nonNull = schema.type.find(t => t !== "null") || "string";
    out.type = nonNull.toUpperCase();
    if (schema.type.includes("null")) out.nullable = true;
  } else if (typeof schema.type === "string") {
    out.type = schema.type.toUpperCase();
  }
  if (Array.isArray(schema.enum)) {
    out.enum = schema.enum.filter(v => v !== null);
  }
  if (schema.properties && typeof schema.properties === "object") {
    out.properties = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      out.properties[k] = toGeminiSchema(v);
    }
  }
  if (Array.isArray(schema.required)) out.required = schema.required;
  if (schema.items) out.items = toGeminiSchema(schema.items);
  return out;
}

export function extractJsonFromText(text) {
  if (!text) throw new Error("Empty response from AI provider.");
  const trimmed = String(text).trim();
  try {
    return JSON.parse(trimmed);
  } catch {}
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced) {
    try { return JSON.parse(fenced[1].trim()); } catch {}
  }
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first !== -1 && last > first) {
    return JSON.parse(trimmed.slice(first, last + 1));
  }
  throw new Error("Could not parse JSON decision from AI output.");
}

export function parseCliJsonEnvelope(stdout) {
  const raw = String(stdout ?? "").trim();
  try {
    return JSON.parse(raw);
  } catch {
    return extractJsonFromText(raw);
  }
}

export function parseAgyModelsOutput(stdout) {
  const clean = String(stdout ?? "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  const seen = new Set();
  const models = [];
  for (const rawLine of clean.split(/[\r\n]+/)) {
    const line = rawLine.trim();
    if (!line || /fetching/i.test(line)) continue;
    const token = line.split(/\s+/)[0];
    if (token && /^[a-z0-9][a-z0-9._-]+$/i.test(token) && !seen.has(token)) {
      seen.add(token);
      models.push(token);
    }
  }
  return models;
}

// Convert array-form revealedRooms [{room, tileName}] from strict schema back to map { "006": "Nest" }
export function normalizeParsedDecision(raw) {
  if (!raw || typeof raw !== "object") return raw;
  const mem = raw.tacticalMemory;
  if (mem && Array.isArray(mem.revealedRooms)) {
    const map = {};
    for (const item of mem.revealedRooms) {
      if (item?.room && item?.tileName) map[String(item.room)] = String(item.tileName);
    }
    return { ...raw, tacticalMemory: { ...mem, revealedRooms: map } };
  }
  return raw;
}

export function createXenoAiProviders({
  credentialsStore,
  fetchFn = globalThis.fetch,
  execFn = execFileAsync,
  spawnFn = spawn,
  resolveBinaryFn = resolveCliBinary,
  disableCliAutoDetect = process.env.TT_BEAMER_XENO_DISABLE_CLI_PROBE === "1",
} = {}) {
  const activeLogins = new Map(); // providerId -> { status, url, code, needsCodeInput, output, startedAt, proc, error }
  const activeInstalls = new Map(); // providerId -> { status, message, output, error, startedAt, finishedAt, promise }
  let readinessCache = null; // { value, expiresAt }
  let cachedAgyModels = null; // string[] | null

  function resolveEffectiveAgyModel(requestedModel, availableModels = cachedAgyModels) {
    const cleaned = String(requestedModel ?? "").trim();
    if (!cleaned) return "";
    if (Array.isArray(availableModels) && availableModels.length > 0 && !availableModels.includes(cleaned)) {
      return "";
    }
    return cleaned;
  }

  function invalidateReadinessCache() {
    readinessCache = null;
  }

  function stopLoginProcess(providerId) {
    const existing = activeLogins.get(providerId);
    if (existing?.proc && !existing.proc.killed) {
      try { existing.proc.kill("SIGTERM"); } catch {}
      existing.proc = null;
    }
  }

  function stopInstallProcess(providerId) {
    const existing = activeInstalls.get(providerId);
    if (existing?.proc && !existing.proc.killed) {
      try { existing.proc.kill("SIGTERM"); } catch {}
      existing.proc = null;
    }
    if (existing?.status === "installing") {
      existing.status = "cancelled";
      existing.finishedAt = Date.now();
    }
  }

  async function findBinary(bin) {
    if (!bin || disableCliAutoDetect) return null;
    return resolveBinaryFn(bin, execFn);
  }

  async function getCliStatus(providerId) {
    const entry = PROVIDER_CATALOG.find(p => p.id === providerId);
    const bin = entry?.cliBinary;
    const installRec = activeInstalls.get(providerId);
    const login = activeLogins.get(providerId);

    if (disableCliAutoDetect) {
      return {
        providerId,
        kind: "subscription",
        installed: false,
        authenticated: false,
        verified: false,
        verification: null,
        accountLabel: null,
        models: entry?.suggestedModels ?? [],
        installState: installRec ? { status: installRec.status, message: installRec.message, error: installRec.error } : null,
        loginInProgress: login?.status === "pending",
        detail: "Not installed yet — TT-Beamer installs it automatically on selection.",
      };
    }

    const binPath = await findBinary(bin);
    if (!binPath) {
      return {
        providerId,
        kind: "subscription",
        installed: false,
        authenticated: false,
        accountLabel: null,
        models: entry?.suggestedModels ?? [],
        installState: installRec ? { status: installRec.status, message: installRec.message, error: installRec.error } : null,
        loginInProgress: false,
        detail: installRec?.status === "installing"
          ? `Installing ${entry?.label} automatically…`
          : "Not installed yet — TT-Beamer installs it automatically on selection.",
      };
    }

    const enhancedEnv = buildEnhancedEnv();

    if (providerId === "claude-code-cli") {
      try {
        const { stdout } = await execFn(binPath, ["auth", "status"], { timeout: 6000, env: enhancedEnv, windowsHide: true });
        const parsed = JSON.parse(stdout);
        return {
          providerId,
          kind: "subscription",
          installed: true,
          authenticated: parsed.loggedIn === true,
          accountLabel: parsed.email || parsed.authMethod || (parsed.loggedIn ? "Claude Subscription" : null),
          models: entry.suggestedModels,
          loginInProgress: login?.status === "pending",
          loginPrompt: login ? { url: login.url, code: login.code, needsCodeInput: login.needsCodeInput, status: login.status } : null,
          detail: parsed.loggedIn ? `Signed in (${parsed.email || parsed.authMethod})` : "Ready to sign in with your Claude subscription.",
        };
      } catch {
        return {
          providerId, kind: "subscription", installed: true, authenticated: false,
          accountLabel: null, models: entry.suggestedModels,
          loginInProgress: login?.status === "pending",
          detail: "Ready to sign in with your Claude subscription.",
        };
      }
    }

    if (providerId === "codex-cli") {
      try {
        const { stdout, stderr } = await execFn(binPath, ["login", "status"], { timeout: 6000, env: enhancedEnv, windowsHide: true });
        const text = `${stdout}\n${stderr}`.trim();
        const loggedIn = /logged in/i.test(text) && !/not logged in/i.test(text);
        return {
          providerId,
          kind: "subscription",
          installed: true,
          authenticated: loggedIn,
          accountLabel: loggedIn ? text.split("\n")[0] : null,
          models: entry.suggestedModels,
          loginInProgress: login?.status === "pending",
          loginPrompt: login ? { url: login.url, code: login.code, needsCodeInput: login.needsCodeInput, status: login.status } : null,
          detail: loggedIn ? (text.split("\n")[0] || "Signed in") : "Ready to sign in with your ChatGPT / Codex subscription.",
        };
      } catch {
        return {
          providerId, kind: "subscription", installed: true, authenticated: false,
          accountLabel: null, models: entry.suggestedModels,
          loginInProgress: login?.status === "pending",
          loginPrompt: login ? { url: login.url, code: login.code, needsCodeInput: login.needsCodeInput, status: login.status } : null,
          detail: "Ready to sign in with your ChatGPT / Codex subscription.",
        };
      }
    }

    if (providerId === "antigravity-cli") {
      try {
        const [usageRes, modelsRes] = await Promise.all([
          execFn(binPath, ["usage"], { timeout: 8000, env: enhancedEnv, windowsHide: true }),
          execFn(binPath, ["models"], { timeout: 8000, env: enhancedEnv, windowsHide: true }).catch(() => ({ stdout: "" })),
        ]);
        const stdout = usageRes.stdout || "";
        const lines = stdout.trim().split(/[\r\n]+/).filter(Boolean);
        let models = entry.suggestedModels;
        const parsedModels = parseAgyModelsOutput(modelsRes.stdout || "");
        if (parsedModels.length) {
          models = parsedModels;
          cachedAgyModels = parsedModels;
        }
        const authed = lines.length > 0 && !/authentication required|not logged in|please sign in/i.test(stdout);
        cliAuthCache.set(providerId, { authenticated: authed, at: Date.now() });
        return {
          providerId,
          kind: "subscription",
          installed: true,
          authenticated: authed,
          accountLabel: authed ? "Google Antigravity Subscription" : null,
          models,
          loginInProgress: login?.status === "pending",
          loginPrompt: login ? { url: login.url, code: login.code, needsCodeInput: login.needsCodeInput, status: login.status } : null,
          detail: authed ? (lines.slice(0, 2).join(" · ") || "Signed in") : "Ready to sign in with your Google Antigravity account.",
        };
      } catch {
        return {
          providerId, kind: "subscription", installed: true, authenticated: false,
          accountLabel: null, models: entry.suggestedModels,
          loginInProgress: login?.status === "pending",
          loginPrompt: login ? { url: login.url, code: login.code, needsCodeInput: login.needsCodeInput, status: login.status } : null,
          detail: "Ready to sign in with your Google Antigravity account.",
        };
      }
    }

    return { providerId, installed: false, authenticated: false };
  }

  async function getAllStatuses() {
    const active = credentialsStore.getActiveProvider();
    const summary = credentialsStore.getPublicSummary();
    const entries = await Promise.all(PROVIDER_CATALOG.map(async item => {
      if (item.kind === "api-key") {
        const keyInfo = summary.apiKeys[item.id];
        const ver = credentialsStore.getVerification?.(item.id) ?? null;
        const installRec = activeInstalls.get(item.id);
        const cliBin = item.cliBinary ? await findBinary(item.cliBinary) : null;
        const cliInstalled = disableCliAutoDetect ? true : Boolean(cliBin);
        const cliTag = item.cliLabel || item.cliBinary || "CLI";
        return [item.id, {
          providerId: item.id,
          kind: "api-key",
          installed: cliInstalled,
          cliBinary: item.cliBinary || null,
          cliLabel: item.cliLabel || null,
          installing: installRec?.status === "installing",
          authenticated: keyInfo.configured,
          verified: Boolean(keyInfo.configured && ver?.ok),
          verification: keyInfo.configured ? ver : null,
          accountLabel: keyInfo.configured ? `${keyInfo.source === "env" ? "Env" : "Saved"} key (${keyInfo.preview})` : null,
          models: item.suggestedModels,
          detail: keyInfo.configured
            ? (installRec?.status === "installing"
              ? `Installing ${cliTag} for persistent sessions…`
              : ver?.ok
                ? `API key verified (${keyInfo.preview}) · ${cliInstalled ? `${cliTag} ready` : `${cliTag} auto-installs on first use`}`
                : `API key saved (${keyInfo.preview}) — not yet verified`)
            : `Enter ${item.envVar} or save API key (runs stateful ${cliTag}).`,
        }];
      }
      const cliSt = await getCliStatus(item.id);
      const ver = cliSt.authenticated ? (credentialsStore.getVerification?.(item.id) ?? null) : null;
      return [item.id, {
        ...cliSt,
        verified: Boolean(cliSt.authenticated && ver?.ok),
        verification: ver,
      }];
    }));
    const statuses = Object.fromEntries(entries);
    const activeSt = statuses[active] ?? null;
    const authenticatedProviders = Object.values(statuses).filter(s => s.authenticated).map(s => s.providerId);
    const verifiedProviders = Object.values(statuses).filter(s => s.verified).map(s => s.providerId);
    const readiness = {
      ready: Boolean(activeSt?.authenticated),
      activeProvider: active,
      activeAuthenticated: Boolean(activeSt?.authenticated),
      activeVerified: Boolean(activeSt?.verified),
      authenticatedProviders,
      verifiedProviders,
      reason: activeSt?.authenticated
        ? "ok"
        : (authenticatedProviders.length > 0 ? "active_provider_not_configured" : "no_credentials"),
    };
    readinessCache = { value: readiness, expiresAt: Date.now() + 8000 };
    return {
      activeProvider: active,
      activeModel: credentialsStore.getModel(active),
      effort: credentialsStore.getEffort(),
      readiness,
      summary,
      statuses,
    };
  }

  async function getAccessReadiness({ force = false } = {}) {
    if (!force && readinessCache && Date.now() < readinessCache.expiresAt) {
      return readinessCache.value;
    }
    const all = await getAllStatuses();
    return all.readiness;
  }

  function installCli(providerId, { autoStartLogin = false } = {}) {
    const entry = PROVIDER_CATALOG.find(p => p.id === providerId);
    if (!entry || !entry.cliBinary) {
      throw new Error(`Provider "${providerId}" does not support automatic CLI installation.`);
    }
    const existing = activeInstalls.get(providerId);
    if (existing?.status === "installing") {
      return existing;
    }
    const displayName = entry.kind === "api-key" ? (entry.cliLabel || entry.label) : entry.label;
    const cmd = buildOfficialInstallCommand(providerId);
    const record = {
      providerId,
      status: "installing",
      progress: 10,
      stage: "Starting official installer…",
      message: `Installing ${displayName} automatically…`,
      lastLogLine: "",
      output: "",
      error: null,
      proc: null,
      startedAt: Date.now(),
      finishedAt: null,
      promise: null,
    };
    activeInstalls.set(providerId, record);

    record.promise = new Promise(resolve => {
      let proc;
      try {
        proc = spawnFn(cmd.bin, cmd.args, {
          stdio: ["ignore", "pipe", "pipe"],
          env: buildEnhancedEnv(),
          shell: process.platform === "win32" && cmd.bin.endsWith(".cmd"),
          windowsHide: true,
        });
        record.proc = proc;
      } catch (spawnErr) {
        record.status = "failed";
        record.error = spawnErr.message || String(spawnErr);
        record.message = `Failed to install ${entry.label}.`;
        record.finishedAt = Date.now();
        resolve(record);
        return;
      }

      const appendOut = chunk => {
        const clean = chunk.toString("utf8").replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
        record.output = (record.output + clean).slice(-6000);
        const lines = clean.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        if (lines.length) {
          record.lastLogLine = lines[lines.length - 1].slice(0, 140);
        }
        const lower = clean.toLowerCase();
        if (/manifest|fetching|resolving|latest/.test(lower)) {
          record.progress = Math.max(record.progress, 25);
          record.stage = "Fetching release manifest…";
        }
        if (/download|receiving|tar|extract/.test(lower)) {
          record.progress = Math.max(record.progress, 48);
          record.stage = "Downloading CLI package…";
        }
        if (/verif|checksum|hash/.test(lower)) {
          record.progress = Math.max(record.progress, 72);
          record.stage = "Verifying package checksum…";
        }
        if (/setting up|install|added \d+ package|already installed/.test(lower)) {
          record.progress = Math.max(record.progress, 88);
          record.stage = "Finalizing installation…";
        }
      };
      proc.stdout?.on("data", appendOut);
      proc.stderr?.on("data", appendOut);

      const timer = setTimeout(() => {
        try { proc.kill("SIGTERM"); } catch {}
        if (record.status === "installing") {
          record.status = "failed";
          record.error = "Installer timed out after 3 minutes. Please check your internet connection and retry.";
          record.message = `${entry.label} installation timed out.`;
          record.finishedAt = Date.now();
        }
      }, 180_000);

      proc.on("error", err => {
        clearTimeout(timer);
        record.proc = null;
        if (record.status === "cancelled") { resolve(record); return; }
        record.status = "failed";
        record.error = err.message || String(err);
        record.message = `Failed to install ${entry.label}.`;
        record.finishedAt = Date.now();
        resolve(record);
      });

      proc.on("close", async code => {
        clearTimeout(timer);
        record.proc = null;
        if (record.status === "cancelled" || record.status === "failed") {
          resolve(record);
          return;
        }
        record.finishedAt = Date.now();
        if (code !== 0) {
          record.status = "failed";
          record.error = record.output.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(" · ") || `Installer exited with code ${code}`;
          record.message = `Failed to install ${entry.label}.`;
          resolve(record);
          return;
        }

        // Verify the binary is actually discoverable right now — NEVER loop recursively!
        invalidateReadinessCache();
        const located = await findBinary(entry.cliBinary);
        if (!located) {
          record.status = "failed";
          record.error = `Installer completed, but "${entry.cliBinary}" was not found in standard install directories. Please restart TT-Beamer or retry.`;
          record.message = `${entry.label} executable not found after install.`;
          resolve(record);
          return;
        }

        record.status = "installed";
        record.progress = 100;
        record.stage = "Installation complete";
        record.message = `${displayName} installed successfully.`;
        if (autoStartLogin && entry.kind === "subscription") {
          try {
            await startSubscriptionLogin(providerId, { allowAutoInstall: false });
          } catch (loginErr) {
            record.status = "failed";
            record.error = loginErr.message || String(loginErr);
          }
        }
        resolve(record);
      });
    });

    return record;
  }

  async function startSubscriptionLogin(providerId, { allowAutoInstall = true } = {}) {
    const entry = PROVIDER_CATALOG.find(p => p.id === providerId);
    if (!entry || entry.kind !== "subscription") {
      throw new Error(`Provider "${providerId}" does not support subscription sign-in.`);
    }

    const binPath = await findBinary(entry.cliBinary);
    if (!binPath) {
      if (!allowAutoInstall) {
        throw new Error(`${entry.label} executable ("${entry.cliBinary}") was not found.`);
      }
      const rec = installCli(providerId, { autoStartLogin: true });
      const prog = estimateInstallProgress(rec);
      return {
        providerId,
        phase: "installing",
        status: rec.status,
        progress: prog.progress,
        stage: prog.stage,
        elapsedSec: prog.elapsedSec,
        lastLogLine: rec.lastLogLine,
        message: rec.message,
      };
    }

    const curStatus = await getCliStatus(providerId);
    if (curStatus.authenticated) {
      stopLoginProcess(providerId);
      return {
        providerId,
        phase: "authenticated",
        status: "authenticated",
        message: `${entry.label} is already signed in.`,
      };
    }

    stopLoginProcess(providerId);

    // On Windows, Google Antigravity (`agy`) uses an interactive sign-in selector on first launch.
    // Launching it in a desktop sign-in window opens the official Google OAuth browser flow cleanly.
    if (providerId === "antigravity-cli" && process.platform === "win32") {
      const proc = spawnFn("cmd.exe", ["/c", "start", "Google Antigravity Sign-In", binPath], {
        stdio: "ignore",
        env: buildEnhancedEnv(),
      });
      const record = {
        status: "pending",
        url: null,
        code: null,
        needsCodeInput: false,
        output: "",
        error: null,
        startedAt: Date.now(),
        proc: null,
      };
      activeLogins.set(providerId, record);
      proc.on("error", err => {
        record.status = "failed";
        record.error = err.message || String(err);
      });
      return {
        providerId,
        phase: "awaiting_login",
        status: "pending",
        url: null,
        code: null,
        needsCodeInput: false,
        message: "A Google Antigravity sign-in window opened on your desktop. Complete Google Sign-In in your browser — TT-Beamer detects completion automatically.",
      };
    }

    const args = providerId === "claude-code-cli"
      ? ["auth", "login"]
      : providerId === "codex-cli"
        ? ["login", "--device-auth"]
        : [];

    const extraEnv = providerId === "codex-cli"
      ? { BROWSER: "echo" }
      : providerId === "antigravity-cli"
        ? { SSH_CONNECTION: "127.0.0.1 1 127.0.0.1 22" } // triggers official URL + auth-code flow on Unix headless hosts
        : {};

    const proc = spawnFn(binPath, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: buildEnhancedEnv(extraEnv),
      windowsHide: true,
    });
    const record = {
      status: "pending",
      url: null,
      code: null,
      needsCodeInput: false,
      output: "",
      error: null,
      startedAt: Date.now(),
      proc,
    };
    activeLogins.set(providerId, record);

    const parseChunk = chunk => {
      const text = chunk.toString("utf8").replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
      record.output = (record.output + text).slice(-6000);
      const urlMatch = /https:\/\/[^\s"'<>)\]]+/i.exec(record.output);
      if (urlMatch) record.url = urlMatch[0];
      const codeMatch = /\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/.exec(record.output);
      if (codeMatch) record.code = codeMatch[1];
      if (/paste.*code|enter.*code|authorization code/i.test(record.output)) {
        record.needsCodeInput = true;
      }
    };
    proc.stdout?.on("data", parseChunk);
    proc.stderr?.on("data", parseChunk);
    proc.on("error", err => {
      record.status = "failed";
      record.error = err.message || String(err);
      record.proc = null;
    });
    proc.on("exit", code => {
      if (record.status === "pending") {
        record.status = code === 0 ? "completed" : "failed";
        if (code !== 0) {
          record.error = record.output.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(" · ") || `Sign-in exited with code ${code}`;
        }
      }
      record.proc = null;
      invalidateReadinessCache();
    });

    await new Promise(resolve => setTimeout(resolve, 1400));
    return {
      providerId,
      phase: record.status === "failed" ? "failed" : "awaiting_login",
      status: record.status,
      url: record.url,
      code: record.code,
      needsCodeInput: record.needsCodeInput,
      error: record.error,
      message: record.url
        ? "Click the sign-in button below to authenticate in your browser — TT-Beamer detects completion automatically."
        : `Sign-in for ${entry.label} started. Complete authentication in your browser — TT-Beamer detects completion automatically.`,
    };
  }

  async function startSubscriptionSetup(providerId) {
    const entry = PROVIDER_CATALOG.find(p => p.id === providerId);
    if (!entry || entry.kind !== "subscription") {
      throw new Error(`Provider "${providerId}" is not a subscription provider.`);
    }
    // Clear any previous failed/cancelled install record so retries start fresh
    const prevInstall = activeInstalls.get(providerId);
    if (prevInstall && prevInstall.status !== "installing") {
      activeInstalls.delete(providerId);
    }

    const binPath = await findBinary(entry.cliBinary);
    if (!binPath) {
      const rec = installCli(providerId, { autoStartLogin: true });
      const prog = estimateInstallProgress(rec);
      return {
        providerId,
        phase: rec.status === "failed" ? "failed" : "installing",
        installed: false,
        authenticated: false,
        verified: false,
        progress: prog.progress,
        stage: prog.stage,
        elapsedSec: prog.elapsedSec,
        lastLogLine: rec.lastLogLine,
        message: rec.message,
        error: rec.error,
      };
    }
    const st = await getCliStatus(providerId);
    if (st.authenticated) {
      return {
        providerId,
        phase: "authenticated",
        installed: true,
        authenticated: true,
        verified: Boolean(credentialsStore.getVerification?.(providerId)?.ok),
        accountLabel: st.accountLabel,
        message: `${entry.label} is already signed in.`,
      };
    }
    const loginRes = await startSubscriptionLogin(providerId, { allowAutoInstall: false });
    return {
      ...loginRes,
      installed: true,
      authenticated: loginRes.phase === "authenticated",
      verified: false,
    };
  }

  function cancelSetup(providerId) {
    stopInstallProcess(providerId);
    stopLoginProcess(providerId);
    activeInstalls.delete(providerId);
    activeLogins.delete(providerId);
    return { ok: true, providerId, phase: "cancelled" };
  }

  async function submitLoginInput(providerId, code) {
    const rec = activeLogins.get(providerId);
    if (!rec?.proc || !rec.proc.stdin) {
      throw new Error("No active sign-in session is waiting for an authorization code.");
    }
    const cleaned = String(code ?? "").trim();
    if (!cleaned) throw new Error("Please paste the authorization code shown in your browser.");
    rec.proc.stdin.write(`${cleaned}\n`);
    await new Promise(resolve => setTimeout(resolve, 600));
    return getSetupStatus(providerId);
  }

  async function getSetupStatus(providerId) {
    const entry = PROVIDER_CATALOG.find(p => p.id === providerId);
    if (!entry) throw new Error(`Unknown provider "${providerId}".`);

    if (entry.kind === "api-key") {
      const keyInfo = credentialsStore.resolveApiKey(providerId);
      const ver = credentialsStore.getVerification?.(providerId) ?? null;
      const installRec = activeInstalls.get(providerId);
      if (installRec?.status === "installing") {
        const prog = estimateInstallProgress(installRec);
        return {
          providerId,
          kind: "api-key",
          phase: "installing",
          installed: false,
          authenticated: Boolean(keyInfo.key),
          verified: false,
          progress: prog.progress,
          stage: prog.stage,
          elapsedSec: prog.elapsedSec,
          lastLogLine: installRec.lastLogLine,
          message: installRec.message,
        };
      }
      if (installRec?.status === "failed") {
        return {
          providerId,
          kind: "api-key",
          phase: "failed",
          installed: false,
          authenticated: Boolean(keyInfo.key),
          verified: false,
          progress: installRec.progress || 0,
          stage: "Installation failed",
          message: installRec.message,
          error: installRec.error,
        };
      }
      const cliBin = entry.cliBinary ? await findBinary(entry.cliBinary) : null;
      const cliInstalled = disableCliAutoDetect ? true : Boolean(cliBin);
      const phase = !keyInfo.key
        ? "needs_key"
        : !cliInstalled
          ? "needs_install"
          : (ver?.ok ? "verified" : "authenticated");
      return {
        providerId,
        kind: "api-key",
        phase,
        installed: cliInstalled,
        authenticated: Boolean(keyInfo.key),
        verified: Boolean(keyInfo.key && cliInstalled && ver?.ok),
        progress: cliInstalled ? 100 : 0,
      };
    }

    const installRec = activeInstalls.get(providerId);
    if (installRec?.status === "installing") {
      const prog = estimateInstallProgress(installRec);
      return {
        providerId,
        kind: "subscription",
        phase: "installing",
        installed: false,
        authenticated: false,
        verified: false,
        progress: prog.progress,
        stage: prog.stage,
        elapsedSec: prog.elapsedSec,
        lastLogLine: installRec.lastLogLine,
        message: installRec.message,
      };
    }
    if (installRec?.status === "failed") {
      return {
        providerId,
        kind: "subscription",
        phase: "failed",
        installed: false,
        authenticated: false,
        verified: false,
        progress: installRec.progress || 0,
        stage: "Installation failed",
        message: installRec.message,
        error: installRec.error,
      };
    }

    const st = await getCliStatus(providerId);
    if (st.authenticated) {
      stopLoginProcess(providerId);
      activeLogins.delete(providerId);
      const ver = credentialsStore.getVerification?.(providerId) ?? null;
      return {
        providerId,
        kind: "subscription",
        phase: ver?.ok ? "verified" : "authenticated",
        installed: true,
        authenticated: true,
        verified: Boolean(ver?.ok),
        progress: 100,
        accountLabel: st.accountLabel,
        message: `${entry.label} signed in successfully.`,
      };
    }

    const loginRec = activeLogins.get(providerId);
    if (loginRec) {
      if (loginRec.status === "failed") {
        return {
          providerId,
          kind: "subscription",
          phase: "failed",
          installed: st.installed,
          authenticated: false,
          verified: false,
          error: loginRec.error || "Sign-in was cancelled or failed.",
        };
      }
      const elapsedSec = Math.max(0, Math.floor((Date.now() - loginRec.startedAt) / 1000));
      return {
        providerId,
        kind: "subscription",
        phase: "awaiting_login",
        installed: st.installed,
        authenticated: false,
        verified: false,
        elapsedSec,
        url: loginRec.url,
        code: loginRec.code,
        needsCodeInput: loginRec.needsCodeInput,
        message: loginRec.url
          ? "Click the sign-in button below to authenticate in your browser — TT-Beamer detects completion automatically."
          : `Waiting for ${entry.label} browser sign-in to complete…`,
      };
    }

    return {
      providerId,
      kind: "subscription",
      phase: st.installed ? "needs_login" : "needs_install",
      installed: st.installed,
      authenticated: false,
      verified: false,
      message: st.detail,
    };
  }

  async function logoutSubscription(providerId) {
    stopLoginProcess(providerId);
    activeLogins.delete(providerId);
    const entry = PROVIDER_CATALOG.find(p => p.id === providerId);
    const binPath = entry?.cliBinary ? await findBinary(entry.cliBinary) : null;
    if (binPath && providerId === "claude-code-cli") {
      await execFn(binPath, ["auth", "logout"], { timeout: 6000, env: buildEnhancedEnv(), windowsHide: true });
    } else if (binPath && providerId === "codex-cli") {
      await execFn(binPath, ["logout"], { timeout: 6000, env: buildEnhancedEnv(), windowsHide: true });
    } else if (providerId === "antigravity-cli") {
      await credentialsStore.clearVerification?.(providerId);
      invalidateReadinessCache();
      return { ok: true, message: "Verification cleared. To fully sign out, sign out from the Google Antigravity app." };
    }
    await credentialsStore.clearVerification?.(providerId);
    invalidateReadinessCache();
    return { ok: true };
  }

  // ── Direct REST API calls ──

  async function callAnthropicApi({ apiKey, model, systemPrompt, userPrompt, images, schema, signal }) {
    const content = [];
    for (const img of images) {
      content.push({
        type: "image",
        source: {
          type: "base64",
          media_type: img.mimeType || "image/jpeg",
          data: img.base64,
        },
      });
    }
    content.push({ type: "text", text: userPrompt });

    const res = await fetchFn("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model,
        max_tokens: 1800,
        system: systemPrompt,
        tools: [{
          name: "submit_xeno_decision",
          description: "Submit the structured Nemesis AI Intruder Player decision.",
          input_schema: schema,
        }],
        tool_choice: { type: "tool", name: "submit_xeno_decision" },
        messages: [{ role: "user", content }],
      }),
      signal,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error?.message || `Anthropic API HTTP ${res.status}`);
    const toolBlock = (data.content || []).find(b => b.type === "tool_use" && b.input);
    const parsed = toolBlock ? toolBlock.input : extractJsonFromText((data.content || []).map(b => b.text || "").join("\n"));
    return {
      decision: normalizeParsedDecision(parsed),
      usage: data.usage ?? null,
      sessionId: null,
    };
  }

  async function callOpenAiApi({ apiKey, model, systemPrompt, userPrompt, images, schema, signal }) {
    const content = [{ type: "input_text", text: userPrompt }];
    for (const img of images) {
      content.push({
        type: "input_image",
        image_url: `data:${img.mimeType || "image/jpeg"};base64,${img.base64}`,
        detail: "high",
      });
    }
    const res = await fetchFn("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        instructions: systemPrompt,
        input: [{ role: "user", content }],
        text: {
          format: {
            type: "json_schema",
            name: "xeno_decision",
            strict: true,
            schema,
          },
        },
      }),
      signal,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error?.message || `OpenAI API HTTP ${res.status}`);
    const outputText = data.output_text ||
      (data.output || []).flatMap(item => item.content || []).map(c => c.text || "").join("\n");
    return {
      decision: normalizeParsedDecision(extractJsonFromText(outputText)),
      usage: data.usage ?? null,
      sessionId: data.id ?? null,
    };
  }

  async function callGoogleApi({ apiKey, model, systemPrompt, userPrompt, images, schema, signal }) {
    const parts = [];
    for (const img of images) {
      parts.push({
        inline_data: {
          mime_type: img.mimeType || "image/jpeg",
          data: img.base64,
        },
      });
    }
    parts.push({ text: userPrompt });
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetchFn(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: "user", parts }],
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema: toGeminiSchema(schema),
          temperature: 0.35,
        },
      }),
      signal,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error?.message || `Google Gemini API HTTP ${res.status}`);
    const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("\n") || "";
    return {
      decision: normalizeParsedDecision(extractJsonFromText(text)),
      usage: data.usageMetadata ?? null,
      sessionId: null,
    };
  }

  // ── Official Stateful CLI Bridges (Subscription + API-Key) ──

  // Persistent shared working directory outside the TT-Beamer repo so every CLI
  // (`claude --resume`, `codex exec resume`, `gemini --resume`, `agy -r`) keeps a
  // stable project/workspace CWD across turns and server restarts while never reading
  // TT-Beamer's own repo files. Per-turn images/schemas live in a cleaned temp dir.
  const cliWorkspaceDir = path.join(os.tmpdir(), "ttb-xeno-cli-workspace");

  async function ensureCliWorkspace() {
    await mkdir(cliWorkspaceDir, { recursive: true });
    return cliWorkspaceDir;
  }

  const cliAuthCache = new Map(); // providerId -> { authenticated, at }

  async function ensureSubscriptionCliAuthenticated(providerId, entry) {
    if (disableCliAutoDetect) return;
    const now = Date.now();
    const cached = cliAuthCache.get(providerId);
    if (cached && now - cached.at < (cached.authenticated ? 30_000 : 2_000)) {
      if (!cached.authenticated) {
        throw new Error(`${entry.label} is not logged in. Open Settings -> AI to sign in.`);
      }
      return;
    }
    const status = await getCliStatus(providerId);
    const authed = Boolean(status?.authenticated);
    cliAuthCache.set(providerId, { authenticated: authed, at: Date.now() });
    if (!authed) {
      throw new Error(`${entry.label} is not logged in. Open Settings -> AI to sign in.`);
    }
  }

  function killCliProc(proc) {
    try { proc.kill("SIGTERM"); } catch {}
    if (process.platform === "win32" && proc?.pid) {
      try {
        spawnFn("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      } catch {}
    }
  }

  async function runCliProcess(bin, args, { stdinText = null, timeoutMs = 120_000, cwd = cliWorkspaceDir, extraEnv = {}, signal } = {}) {
    const resolvedBin = (await findBinary(bin)) || bin;
    return new Promise((resolve, reject) => {
      const stdio = [stdinText === null ? "ignore" : "pipe", "pipe", "pipe"];
      const proc = spawnFn(resolvedBin, args, { cwd, stdio, env: buildEnhancedEnv(extraEnv), windowsHide: true });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        killCliProc(proc);
        reject(new Error(`${bin} timed out after ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);
      const onAbort = () => {
        clearTimeout(timer);
        killCliProc(proc);
        reject(new Error(`${bin} request aborted.`));
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      proc.stdout?.on("data", d => { stdout += d.toString("utf8"); });
      proc.stderr?.on("data", d => { stderr += d.toString("utf8"); });
      proc.on("error", err => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        reject(err);
      });
      proc.on("close", code => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (code !== 0) {
          reject(new Error(`${bin} exited with code ${code}: ${(stderr || stdout).trim().slice(-500)}`));
        } else {
          resolve({ stdout, stderr });
        }
      });
      if (stdinText !== null && proc.stdin) {
        proc.stdin.write(stdinText);
        proc.stdin.end();
      }
    });
  }

  async function callCliProvider({
    providerId, model, effort, apiKey = null, sessionId, systemPrompt, userPrompt, images, schema, signal,
  }) {
    const workspaceDir = await ensureCliWorkspace();
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "ttb-xeno-"));
    try {
      const imagePaths = [];
      for (let i = 0; i < images.length; i++) {
        const ext = images[i].mimeType === "image/png" ? "png" : "jpg";
        const filePath = path.join(tmpDir, `frame-${i + 1}.${ext}`);
        await writeFile(filePath, Buffer.from(images[i].base64, "base64"));
        imagePaths.push(filePath);
      }
      const schemaPath = path.join(tmpDir, "schema.json");
      await writeFile(schemaPath, JSON.stringify(schema, null, 2), "utf8");

      // On resumed CLI sessions, rules + board topology + reference chart are already in session context;
      // omitting the repeated ~9KB system prompt cuts input tokens and speeds up Turn 2+ across all CLIs!
      const promptPrefix = sessionId
        ? "Continue the active Nemesis Hive Mind match using the official rules, board topology, and miniature reference chart already established in this session."
        : systemPrompt;

      if (providerId === "codex-cli" || providerId === "openai-api") {
        const isApiKey = providerId === "openai-api";
        const outPath = path.join(tmpDir, "out.json");
        const args = ["exec"];
        if (sessionId) {
          args.push("resume", "--skip-git-repo-check");
        } else {
          args.push("--sandbox", "read-only", "--skip-git-repo-check", "-C", workspaceDir);
        }
        if (model) args.push("-m", model);
        for (const p of imagePaths) args.push("--image", p);
        args.push("--output-schema", schemaPath, "-o", outPath, "--json");
        if (sessionId) args.push(sessionId);
        args.push("-");
        const combinedPrompt = `${promptPrefix}\n\n${userPrompt}`;
        const extraEnv = isApiKey && apiKey
          ? { CODEX_API_KEY: apiKey, OPENAI_API_KEY: apiKey }
          : {};
        const { stdout } = await runCliProcess("codex", args, {
          stdinText: combinedPrompt,
          cwd: workspaceDir,
          extraEnv,
          signal,
        });
        let threadId = sessionId || null;
        for (const line of stdout.split("\n")) {
          try {
            const ev = JSON.parse(line);
            if (ev.thread_id) threadId = ev.thread_id;
          } catch {}
        }
        const outRaw = await readFile(outPath, "utf8");
        return {
          decision: normalizeParsedDecision(extractJsonFromText(outRaw)),
          usage: null,
          sessionId: threadId,
        };
      }

      if (providerId === "google-api") {
        const args = ["--output-format", "json", "--approval-mode=yolo"];
        if (imagePaths.length) args.push("--include-directories", tmpDir);
        if (model) args.push("-m", model);
        if (sessionId) args.push("--resume", sessionId);
        const imageAtRefs = imagePaths.map(p => `@${p}`).join(" ");
        const headlessPrompt = imageAtRefs
          ? `Inspect ${imageAtRefs} and follow the turn instructions piped on stdin. Return ONLY a single valid JSON object matching the requested schema.`
          : "Follow the turn instructions piped on stdin. Return ONLY a single valid JSON object matching the requested schema.";
        args.push("-p", headlessPrompt);
        const stdinPrompt = [
          promptPrefix,
          "",
          userPrompt,
          "",
          "REQUIRED JSON OUTPUT SCHEMA (return ONLY raw JSON matching this schema — no markdown fences or commentary):",
          JSON.stringify(schema),
        ].join("\n");
        const extraEnv = apiKey
          ? { GEMINI_API_KEY: apiKey, GOOGLE_API_KEY: apiKey, GOOGLE_GENAI_USE_VERTEXAI: "false" }
          : {};
        const { stdout } = await runCliProcess("gemini", args, {
          stdinText: stdinPrompt,
          cwd: workspaceDir,
          extraEnv,
          signal,
        });
        const envelope = parseCliJsonEnvelope(stdout);
        const structured = envelope.structured_output ?? extractJsonFromText(envelope.response || envelope.result || stdout);
        return {
          decision: normalizeParsedDecision(structured),
          usage: envelope.stats ?? envelope.usage ?? null,
          sessionId: envelope.session_id || sessionId || null,
        };
      }

      const imageNote = imagePaths.length
        ? `\n\nIMPORTANT: First inspect the image(s) using your file-reading tool:\n${imagePaths.map(p => `- ${p}`).join("\n")}\nSPEED RULE: Read each listed image ONCE (in parallel if multiple), do NOT run shell/python scripts or crop images, and return ONLY the required JSON immediately.`
        : "";
      const fullPrompt = `${promptPrefix}\n\n${userPrompt}${imageNote}`;

      if (providerId === "claude-code-cli" || providerId === "anthropic-api") {
        const isApiKey = providerId === "anthropic-api";
        const args = [];
        // `--bare` strictly authenticates via ANTHROPIC_API_KEY (never reading OAuth/keychain
        // subscription tokens) while CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1 keeps --resume active.
        if (isApiKey) args.push("--bare");
        args.push(
          "-p",
          "--output-format", "json",
          "--json-schema", JSON.stringify(schema),
          "--allowedTools", "Read",
          "--add-dir", tmpDir,
          "--disable-slash-commands",
        );
        if (model) args.push("--model", model);
        if (effort) args.push("--effort", effort);
        if (sessionId) args.push("--resume", sessionId);
        const extraEnv = isApiKey && apiKey
          ? { ANTHROPIC_API_KEY: apiKey, CLAUDE_CODE_FORCE_SESSION_PERSISTENCE: "1" }
          : {};
        const { stdout } = await runCliProcess("claude", args, {
          stdinText: fullPrompt,
          cwd: workspaceDir,
          extraEnv,
          signal,
        });
        const envelope = parseCliJsonEnvelope(stdout);
        const structured = envelope.structured_output ?? extractJsonFromText(envelope.result || envelope.response || stdout);
        return {
          decision: normalizeParsedDecision(structured),
          usage: envelope.usage ?? null,
          sessionId: envelope.session_id || sessionId || null,
        };
      }

      if (providerId === "antigravity-cli") {
        const effectiveModel = resolveEffectiveAgyModel(model);
        const args = [
          "--output-format", "json",
          "--json-schema", schemaPath,
          "--add-dir", tmpDir,
          "--disable-slash-commands",
          "--dangerously-skip-permissions",
        ];
        if (effectiveModel) args.push("--model", effectiveModel);
        if (effort) args.push("--effort", effort);
        if (sessionId) args.push("-r", sessionId);

        // `agy`'s `-p` / `--print` flag takes the prompt string as its value (unlike `claude -p`).
        // Pass `-p=<prompt>` after all other flags so prompts starting with `-` are never parsed as flags,
        // and spill oversized prompts to a temp file to stay safely under Windows' 32KB command-line limit.
        let promptArg = fullPrompt;
        if (fullPrompt.length > 24_000) {
          const promptPath = path.join(tmpDir, "prompt.txt");
          await writeFile(promptPath, fullPrompt, "utf8");
          promptArg = `Read and follow all instructions in ${promptPath} strictly, then return ONLY the required JSON matching the schema.`;
        }
        args.push(`-p=${promptArg}`);

        const { stdout } = await runCliProcess("agy", args, { stdinText: null, cwd: workspaceDir, signal });
        const envelope = parseCliJsonEnvelope(stdout);
        const structured = envelope.structured_output ?? extractJsonFromText(envelope.response || envelope.result || stdout);
        return {
          decision: normalizeParsedDecision(structured),
          usage: envelope.usage ?? null,
          sessionId: envelope.conversation_id || sessionId || null,
        };
      }

      throw new Error(`Unsupported CLI provider "${providerId}".`);
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function ensureApiKeyCliReady(providerId) {
    const entry = PROVIDER_CATALOG.find(p => p.id === providerId);
    if (!entry?.cliBinary || disableCliAutoDetect) return;
    const binPath = await findBinary(entry.cliBinary);
    if (binPath) return;
    const rec = installCli(providerId, { autoStartLogin: false });
    await rec.promise;
    if (rec.status !== "installed") {
      throw new Error(rec.error || `Failed to install ${entry.cliLabel || entry.cliBinary} for stateful ${entry.label} sessions.`);
    }
  }

  async function invokeRestApiPing({ providerId, apiKey, model, schema, signal }) {
    const common = {
      apiKey,
      model,
      systemPrompt: "Respond strictly with JSON.",
      userPrompt: 'Return {"ok": true, "reply": "Hive Mind online"}',
      images: [],
      schema,
      signal,
    };
    if (providerId === "anthropic-api") return callAnthropicApi(common);
    if (providerId === "openai-api") return callOpenAiApi(common);
    return callGoogleApi(common);
  }

  async function invokeStructured({
    providerId = credentialsStore.getActiveProvider(),
    model = credentialsStore.getModel(providerId),
    effort = credentialsStore.getEffort(),
    apiKeyOverride = null,
    sessionId = null,
    systemPrompt,
    userPrompt,
    images = [],
    schema = XENO_TURN_DECISION_SCHEMA,
    signal,
  }) {
    const isApiKeyProvider = ["anthropic-api", "openai-api", "google-api"].includes(providerId);
    let apiKey = null;
    if (isApiKeyProvider) {
      apiKey = apiKeyOverride !== null
        ? String(apiKeyOverride).trim()
        : credentialsStore.resolveApiKey(providerId).key;
      if (!apiKey) throw new Error(`No API key configured for ${providerId}.`);
      await ensureApiKeyCliReady(providerId);
    }
    const result = await callCliProvider({
      providerId, model, effort, apiKey, sessionId, systemPrompt, userPrompt, images, schema, signal,
    });
    return { ...result, providerId, model };
  }

  async function invokeFastScout({
    providerId = credentialsStore.getActiveProvider(),
    systemPrompt,
    userPrompt,
    images = [],
    signal,
  } = {}) {
    const configuredModel = credentialsStore.getModel(providerId);
    const scoutModel = resolveFastScoutModel(providerId, configuredModel);
    return invokeStructured({
      providerId,
      model: scoutModel,
      effort: providerId === "antigravity-cli" ? null : "low",
      sessionId: null, // strictly stateless so it NEVER collides with main match sessionId!
      systemPrompt,
      userPrompt,
      images,
      schema: XENO_SCOUT_HIGHLIGHTS_SCHEMA,
      signal,
    });
  }

  async function testConnection(providerId = credentialsStore.getActiveProvider(), {
    apiKeyOverride = null,
    modelOverride = null,
    effortOverride = "low",
  } = {}) {
    const pingSchema = {
      type: "object",
      additionalProperties: false,
      required: ["ok", "reply"],
      properties: {
        ok: { type: "boolean" },
        reply: { type: "string" },
      },
    };
    const model = modelOverride !== null && modelOverride !== undefined
      ? modelOverride
      : credentialsStore.getModel(providerId);
    const started = Date.now();
    const res = await invokeStructured({
      providerId,
      model,
      effort: effortOverride,
      apiKeyOverride,
      systemPrompt: "Respond strictly with JSON.",
      userPrompt: 'Return {"ok": true, "reply": "Hive Mind online"}',
      images: [],
      schema: pingSchema,
    });
    return {
      ok: Boolean(res?.decision?.ok),
      reply: res?.decision?.reply || "OK",
      elapsedMs: Date.now() - started,
      providerId,
      model,
    };
  }

  async function verifyProvider(providerId = credentialsStore.getActiveProvider(), {
    apiKeyOverride = null,
    modelOverride = null,
  } = {}) {
    const entry = PROVIDER_CATALOG.find(p => p.id === providerId);
    if (!entry) throw new Error(`Unsupported provider "${providerId}".`);

    if (entry.kind === "api-key") {
      const candidateKey = apiKeyOverride !== null
        ? String(apiKeyOverride).trim()
        : credentialsStore.resolveApiKey(providerId).key;
      if (!candidateKey) {
        throw new Error(`No API key entered for ${entry.label}.`);
      }
      if (/\s/.test(candidateKey) || candidateKey.length < 10) {
        throw new Error(`Invalid API key format for ${entry.label} (too short or contains spaces).`);
      }
      const model = modelOverride !== null && modelOverride !== undefined
        ? modelOverride
        : credentialsStore.getModel(providerId);
      const cliBin = entry.cliBinary ? await findBinary(entry.cliBinary) : null;
      let res;
      let cliInstalling = false;
      if (cliBin) {
        res = await testConnection(providerId, { apiKeyOverride: candidateKey, modelOverride: model });
      } else {
        // Fast REST key check before auto-installing the paired stateful CLI so bad keys fail immediately (<1s).
        const pingSchema = {
          type: "object",
          additionalProperties: false,
          required: ["ok", "reply"],
          properties: { ok: { type: "boolean" }, reply: { type: "string" } },
        };
        const started = Date.now();
        const ping = await invokeRestApiPing({ providerId, apiKey: candidateKey, model, schema: pingSchema });
        res = {
          ok: Boolean(ping?.decision?.ok),
          reply: ping?.decision?.reply || "OK",
          elapsedMs: Date.now() - started,
          providerId,
          model,
        };
        if (res.ok && !disableCliAutoDetect && entry.cliBinary) {
          installCli(providerId, { autoStartLogin: false });
          cliInstalling = true;
        }
      }
      if (!res.ok) {
        throw new Error(`${entry.label} did not confirm the connection check.`);
      }
      return {
        ...res,
        verified: true,
        fingerprint: fingerprintApiKey(candidateKey),
        cliInstalling,
        cliBinary: entry.cliBinary || null,
        cliLabel: entry.cliLabel || null,
      };
    }

    const cliSt = await getCliStatus(providerId);
    if (!cliSt.installed) {
      throw new Error(cliSt.detail || `${entry.label} module is not installed.`);
    }
    if (!cliSt.authenticated) {
      throw new Error(cliSt.detail || `${entry.label} is not signed in yet.`);
    }
    let effectiveModelOverride = modelOverride;
    if (providerId === "antigravity-cli") {
      const requested = modelOverride !== null && modelOverride !== undefined
        ? modelOverride
        : credentialsStore.getModel(providerId);
      const resolved = resolveEffectiveAgyModel(requested, cliSt.models);
      if (requested && !resolved) {
        await credentialsStore.setModel?.(providerId, "").catch(() => {});
      }
      effectiveModelOverride = resolved;
    }
    const res = await testConnection(providerId, {
      modelOverride: effectiveModelOverride,
      effortOverride: providerId === "antigravity-cli" ? null : "low",
    });
    if (!res.ok) {
      throw new Error(`${entry.label} did not return a valid model response.`);
    }
    return {
      ...res,
      verified: true,
      accountLabel: cliSt.accountLabel,
    };
  }

  function normalizeGenericUsage(usage) {
    if (!usage || typeof usage !== "object") {
      return { tokensIn: 0, tokensOut: 0, costUsd: 0 };
    }
    const tokensIn = Number(
      (usage.input_tokens ?? usage.promptTokenCount ?? usage.prompt_tokens ?? 0)
      + (usage.cache_creation_input_tokens ?? 0)
      + (usage.cache_read_input_tokens ?? 0),
    ) || 0;
    const tokensOut = Number(
      usage.output_tokens ?? usage.candidatesTokenCount ?? usage.completion_tokens ?? 0,
    ) || 0;
    const costUsd = Number(usage.total_cost_usd ?? usage.costUsd ?? 0) || 0;
    return { tokensIn, tokensOut, costUsd };
  }

  async function callAnthropicGenericApi({ apiKey, model, systemPrompt, userPrompt, images, schema, responseFormat, signal }) {
    const content = [];
    for (const img of images) {
      content.push({
        type: "image",
        source: {
          type: "base64",
          media_type: img.mimeType || "image/jpeg",
          data: img.base64,
        },
      });
    }
    content.push({ type: "text", text: userPrompt });
    const wantJson = responseFormat !== "text" && schema;
    const payload = {
      model,
      max_tokens: 1800,
      ...(systemPrompt ? { system: systemPrompt } : {}),
      messages: [{ role: "user", content }],
      ...(wantJson ? {
        tools: [{
          name: "submit_structured_response",
          description: "Submit the structured JSON response.",
          input_schema: schema,
        }],
        tool_choice: { type: "tool", name: "submit_structured_response" },
      } : {}),
    };
    const res = await fetchFn("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(payload),
      signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error?.message || `Anthropic API HTTP ${res.status}`);
    const textParts = (data.content || []).filter(b => b.type === "text").map(b => b.text || "").join("\n");
    if (wantJson) {
      const toolBlock = (data.content || []).find(b => b.type === "tool_use" && b.input);
      const parsed = toolBlock ? toolBlock.input : extractJsonFromText(textParts);
      return { text: JSON.stringify(parsed), json: parsed, usage: normalizeGenericUsage(data.usage) };
    }
    return { text: textParts.trim(), json: null, usage: normalizeGenericUsage(data.usage) };
  }

  async function callOpenAiGenericApi({ apiKey, model, systemPrompt, userPrompt, images, schema, responseFormat, signal }) {
    const content = [{ type: "input_text", text: userPrompt }];
    for (const img of images) {
      content.push({
        type: "input_image",
        image_url: `data:${img.mimeType || "image/jpeg"};base64,${img.base64}`,
        detail: "high",
      });
    }
    const wantJson = responseFormat !== "text" && schema;
    const payload = {
      model,
      ...(systemPrompt ? { instructions: systemPrompt } : {}),
      input: [{ role: "user", content }],
      ...(wantJson ? {
        text: {
          format: {
            type: "json_schema",
            name: "structured_response",
            strict: true,
            schema,
          },
        },
      } : {}),
    };
    const res = await fetchFn("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
      signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error?.message || `OpenAI API HTTP ${res.status}`);
    const outputText = data.output_text ||
      (data.output || []).flatMap(item => item.content || []).map(c => c.text || "").join("\n");
    const parsed = wantJson ? extractJsonFromText(outputText) : null;
    return {
      text: wantJson ? JSON.stringify(parsed) : String(outputText || "").trim(),
      json: parsed,
      usage: normalizeGenericUsage(data.usage),
    };
  }

  async function callGoogleGenericApi({ apiKey, model, systemPrompt, userPrompt, images, schema, responseFormat, signal }) {
    const parts = [];
    for (const img of images) {
      parts.push({
        inline_data: {
          mime_type: img.mimeType || "image/jpeg",
          data: img.base64,
        },
      });
    }
    parts.push({ text: userPrompt });
    const wantJson = responseFormat !== "text" && schema;
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetchFn(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(systemPrompt ? { system_instruction: { parts: [{ text: systemPrompt }] } } : {}),
        contents: [{ role: "user", parts }],
        generationConfig: {
          ...(wantJson ? { responseMimeType: "application/json", responseSchema: toGeminiSchema(schema) } : {}),
          temperature: 0.25,
        },
      }),
      signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error?.message || `Google Gemini API HTTP ${res.status}`);
    const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("\n") || "";
    const parsed = wantJson ? extractJsonFromText(text) : null;
    return {
      text: wantJson ? JSON.stringify(parsed) : text.trim(),
      json: parsed,
      usage: normalizeGenericUsage(data.usageMetadata),
    };
  }

  /**
   * Generic stateless multimodal/text AI prompt shared across all TableTop Beamer add-ons.
   * Uses whichever of the 6 providers (Google Antigravity, Claude Code, OpenAI Codex subscriptions
   * or Anthropic, OpenAI, Google Gemini API keys) the user configured under Settings -> AI.
   */
  async function invokeGenericPrompt({
    providerId = credentialsStore.getActiveProvider(),
    model = null,
    modelTier = "fast",
    effort = "low",
    systemPrompt = "",
    userPrompt = "",
    images = [],
    schema = null,
    responseFormat = schema ? "json" : "text",
    timeoutMs = 90_000,
    signal = null,
  } = {}) {
    const started = Date.now();
    const entry = PROVIDER_CATALOG.find(p => p.id === providerId);
    if (!entry) {
      throw new Error(`Unsupported AI provider "${providerId}". Open Settings -> AI to connect a provider.`);
    }
    const configuredModel = credentialsStore.getModel(providerId);
    const resolvedModel = model !== null && model !== undefined && String(model).trim()
      ? String(model).trim()
      : (modelTier === "fast" ? resolveFastScoutModel(providerId, configuredModel) : configuredModel);
    const cleanImages = (Array.isArray(images) ? images : [])
      .filter(img => img && typeof img.base64 === "string" && img.base64.length > 0)
      .map(img => ({ base64: img.base64, mimeType: img.mimeType || "image/jpeg" }));
    const wantJson = responseFormat !== "text";

    // Fast direct REST path for API-key providers (instant single-shot, native vision & schema, exact tokens)
    if (entry.kind === "api-key") {
      const apiKey = credentialsStore.resolveApiKey(providerId).key;
      if (!apiKey) {
        throw new Error(`No API key configured for ${entry.label}. Open Settings -> AI to connect an AI provider.`);
      }
      const apiArgs = {
        apiKey,
        model: resolvedModel || entry.defaultModel,
        systemPrompt: String(systemPrompt || ""),
        userPrompt: String(userPrompt || ""),
        images: cleanImages,
        schema: wantJson ? schema : null,
        responseFormat: wantJson ? "json" : "text",
        signal,
      };
      const out = providerId === "anthropic-api"
        ? await callAnthropicGenericApi(apiArgs)
        : providerId === "openai-api"
          ? await callOpenAiGenericApi(apiArgs)
          : await callGoogleGenericApi(apiArgs);
      return {
        ok: true,
        text: out.text,
        json: out.json,
        providerId,
        providerLabel: entry.label,
        providerKind: entry.kind,
        model: apiArgs.model,
        usage: out.usage,
        ms: Date.now() - started,
      };
    }

    // Official subscription CLI providers (Google Antigravity, Claude Code, OpenAI Codex)
    const binPath = await findBinary(entry.cliBinary);
    if (!binPath) {
      throw new Error(`${entry.label} is not installed yet. Open Settings -> AI to install and sign in automatically.`);
    }
    await ensureSubscriptionCliAuthenticated(providerId, entry);

    const workspaceDir = await ensureCliWorkspace();
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "ttb-addon-ai-"));
    try {
      const imagePaths = [];
      for (let i = 0; i < cleanImages.length; i++) {
        const ext = cleanImages[i].mimeType === "image/png" ? "png" : "jpg";
        const filePath = path.join(tmpDir, `image-${i + 1}.${ext}`);
        await writeFile(filePath, Buffer.from(cleanImages[i].base64, "base64"));
        imagePaths.push(filePath);
      }
      let schemaPath = null;
      if (wantJson && schema) {
        schemaPath = path.join(tmpDir, "schema.json");
        await writeFile(schemaPath, JSON.stringify(schema, null, 2), "utf8");
      }

      if (providerId === "claude-code-cli") {
        // Lean stateless Claude Code call (stream-json when images are present so images pass inline without tool calls)
        if (cleanImages.length > 0) {
          const args = [
            "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
            "--tools", "", "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence",
            "--disable-slash-commands",
          ];
          if (resolvedModel) args.push("--model", resolvedModel);
          if (effort) args.push("--effort", effort);
          if (systemPrompt) args.push("--system-prompt", String(systemPrompt));
          if (wantJson && schema) args.push("--json-schema", JSON.stringify(schema));
          const blocks = cleanImages.map(img => ({
            type: "image",
            source: { type: "base64", media_type: img.mimeType, data: img.base64 },
          }));
          blocks.push({ type: "text", text: String(userPrompt || "") });
          const stdinText = `${JSON.stringify({ type: "user", message: { role: "user", content: blocks } })}\n`;
          const { stdout } = await runCliProcess("claude", args, { stdinText, timeoutMs, cwd: workspaceDir, signal });
          const resultEv = stdout.split("\n").map(l => { try { return JSON.parse(l); } catch { return null; } }).find(ev => ev?.type === "result");
          if (!resultEv || resultEv.is_error) {
            throw new Error(resultEv?.result || "Claude Code returned an error. Check Settings -> AI.");
          }
          const parsed = wantJson ? (resultEv.structured_output ?? extractJsonFromText(resultEv.result)) : null;
          const usage = normalizeGenericUsage({ ...(resultEv.usage || {}), total_cost_usd: resultEv.total_cost_usd });
          return {
            ok: true,
            text: wantJson ? JSON.stringify(parsed) : String(resultEv.result || "").trim(),
            json: parsed,
            providerId,
            providerLabel: entry.label,
            providerKind: entry.kind,
            model: resolvedModel || configuredModel || "",
            usage,
            ms: Date.now() - started,
          };
        }

        const args = [
          "-p", "--output-format", "json",
          "--tools", "", "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence",
          "--disable-slash-commands",
        ];
        if (resolvedModel) args.push("--model", resolvedModel);
        if (effort) args.push("--effort", effort);
        if (systemPrompt) args.push("--system-prompt", String(systemPrompt));
        if (wantJson && schema) args.push("--json-schema", JSON.stringify(schema));
        const { stdout } = await runCliProcess("claude", args, {
          stdinText: String(userPrompt || ""),
          timeoutMs,
          cwd: workspaceDir,
          signal,
        });
        const envelope = parseCliJsonEnvelope(stdout);
        const rawText = String(envelope.result ?? envelope.response ?? "");
        const parsed = wantJson ? (envelope.structured_output ?? extractJsonFromText(rawText)) : null;
        const usage = normalizeGenericUsage({ ...(envelope.usage || {}), total_cost_usd: envelope.total_cost_usd });
        return {
          ok: true,
          text: wantJson ? JSON.stringify(parsed) : rawText.trim(),
          json: parsed,
          providerId,
          providerLabel: entry.label,
          providerKind: entry.kind,
          model: resolvedModel || configuredModel || "",
          usage,
          ms: Date.now() - started,
        };
      }

      if (providerId === "codex-cli") {
        const outPath = path.join(tmpDir, "out.txt");
        const args = ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "-C", workspaceDir];
        if (resolvedModel) args.push("-m", resolvedModel);
        for (const p of imagePaths) args.push("--image", p);
        if (schemaPath) args.push("--output-schema", schemaPath);
        args.push("-o", outPath, "--json", "-");
        const combinedPrompt = [systemPrompt, userPrompt].filter(Boolean).join("\n\n");
        await runCliProcess("codex", args, { stdinText: combinedPrompt, timeoutMs, cwd: workspaceDir, signal });
        const outRaw = (await readFile(outPath, "utf8")).trim();
        const parsed = wantJson ? extractJsonFromText(outRaw) : null;
        return {
          ok: true,
          text: wantJson ? JSON.stringify(parsed) : outRaw,
          json: parsed,
          providerId,
          providerLabel: entry.label,
          providerKind: entry.kind,
          model: resolvedModel || configuredModel || "",
          usage: { tokensIn: 0, tokensOut: 0, costUsd: 0 },
          ms: Date.now() - started,
        };
      }

      if (providerId === "antigravity-cli") {
        const effectiveModel = resolveEffectiveAgyModel(resolvedModel);
        const args = [
          "--output-format", "json",
          "--disable-slash-commands",
          "--dangerously-skip-permissions",
        ];
        if (imagePaths.length) args.push("--add-dir", tmpDir);
        if (schemaPath) args.push("--json-schema", schemaPath);
        if (effectiveModel) args.push("--model", effectiveModel);
        if (effort && effectiveModel) args.push("--effort", effort);
        const imageNote = imagePaths.length
          ? `\n\nInspect the attached image file(s) once:\n${imagePaths.map(p => `- ${p}`).join("\n")}\nDo not run shell scripts.`
          : "";
        const fullPrompt = `${systemPrompt ? `${systemPrompt}\n\n` : ""}${userPrompt}${imageNote}`;
        let promptArg = fullPrompt;
        if (fullPrompt.length > 24_000) {
          const promptPath = path.join(tmpDir, "prompt.txt");
          await writeFile(promptPath, fullPrompt, "utf8");
          promptArg = `Read and follow all instructions in ${promptPath} strictly.`;
        }
        args.push(`-p=${promptArg}`);
        const { stdout } = await runCliProcess("agy", args, { stdinText: null, timeoutMs, cwd: workspaceDir, signal });
        const envelope = parseCliJsonEnvelope(stdout);
        const rawText = String(envelope.response ?? envelope.result ?? "");
        const parsed = wantJson ? (envelope.structured_output ?? extractJsonFromText(rawText)) : null;
        return {
          ok: true,
          text: wantJson ? JSON.stringify(parsed) : rawText.trim(),
          json: parsed,
          providerId,
          providerLabel: entry.label,
          providerKind: entry.kind,
          model: effectiveModel || configuredModel || "",
          usage: normalizeGenericUsage(envelope.usage),
          ms: Date.now() - started,
        };
      }

      throw new Error(`Unsupported AI provider "${providerId}".`);
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  return {
    getAllStatuses,
    getAccessReadiness,
    invalidateReadinessCache,
    getCliStatus,
    installCli,
    startSubscriptionSetup,
    startSubscriptionLogin,
    cancelSetup,
    submitLoginInput,
    getSetupStatus,
    logoutSubscription,
    invokeStructured,
    invokeFastScout,
    invokeGenericPrompt,
    testConnection,
    verifyProvider,
  };
}
