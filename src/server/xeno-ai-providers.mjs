// Unified multimodal AI provider layer for the Nemesis AI Xeno Player.
// Supports:
//   - Direct REST API keys: Anthropic Messages API, OpenAI Responses API, Google Gemini API
//   - Official Subscription CLIs: Claude Code (`claude`), OpenAI Codex (`codex`), Antigravity (`agy`)
//
// All auth operations use strictly official documented commands/endpoints.

import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fingerprintApiKey, PROVIDER_CATALOG } from "./xeno-ai-credentials.mjs";

const execFileAsync = promisify(execFile);

export const XENO_TURN_DECISION_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["action", "publicDirective", "tacticalMemory"],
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
      required: ["revealedRooms", "suspectedPlayerPlans", "intruderTracking", "strategyNotes"],
    },
  },
});

export const XENO_CARD_SCAN_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["identifiedSlots", "chosenSlotIndex", "chosenCardId", "reasoningPublic"],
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
    reasoningPublic: { type: "string" },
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

async function binaryExists(bin, execFn = execFileAsync) {
  const cmd = process.platform === "win32" ? "where" : "which";
  try {
    const { stdout } = await execFn(cmd, [bin], { timeout: 3000 });
    return Boolean(stdout.trim());
  } catch {
    return false;
  }
}

export function createXenoAiProviders({
  credentialsStore,
  fetchFn = globalThis.fetch,
  execFn = execFileAsync,
  spawnFn = spawn,
  disableCliAutoDetect = process.env.TT_BEAMER_XENO_DISABLE_CLI_PROBE === "1",
} = {}) {
  const activeLogins = new Map(); // providerId -> { status, url, code, output, startedAt, proc }
  let readinessCache = null; // { value, expiresAt }

  function invalidateReadinessCache() {
    readinessCache = null;
  }

  async function getCliStatus(providerId) {
    const entry = PROVIDER_CATALOG.find(p => p.id === providerId);
    const bin = entry?.cliBinary;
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
        loginInProgress: false,
        detail: `${bin} CLI probe disabled.`,
      };
    }
    const installed = bin ? await binaryExists(bin, execFn) : false;
    const login = activeLogins.get(providerId);
    if (!installed) {
      return {
        providerId,
        kind: "subscription",
        installed: false,
        authenticated: false,
        accountLabel: null,
        models: entry?.suggestedModels ?? [],
        loginInProgress: false,
        detail: `${bin} CLI not found on PATH.`,
      };
    }

    if (providerId === "claude-code-cli") {
      try {
        const { stdout } = await execFn("claude", ["auth", "status"], { timeout: 6000 });
        const parsed = JSON.parse(stdout);
        return {
          providerId,
          kind: "subscription",
          installed: true,
          authenticated: parsed.loggedIn === true,
          accountLabel: parsed.email || parsed.authMethod || (parsed.loggedIn ? "Claude Subscription" : null),
          models: entry.suggestedModels,
          loginInProgress: login?.status === "pending",
          loginPrompt: login ? { url: login.url, code: login.code, status: login.status } : null,
          detail: parsed.loggedIn ? `Signed in (${parsed.authMethod})` : "Not signed in. Run Claude Code login.",
        };
      } catch (err) {
        return {
          providerId, kind: "subscription", installed: true, authenticated: false,
          accountLabel: null, models: entry.suggestedModels,
          loginInProgress: login?.status === "pending",
          detail: err.message,
        };
      }
    }

    if (providerId === "codex-cli") {
      try {
        const { stdout, stderr } = await execFn("codex", ["login", "status"], { timeout: 6000 });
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
          loginPrompt: login ? { url: login.url, code: login.code, status: login.status } : null,
          detail: text || (loggedIn ? "Logged in" : "Not logged in."),
        };
      } catch (err) {
        return {
          providerId, kind: "subscription", installed: true, authenticated: false,
          accountLabel: null, models: entry.suggestedModels,
          loginInProgress: login?.status === "pending",
          loginPrompt: login ? { url: login.url, code: login.code, status: login.status } : null,
          detail: String(err.stderr || err.stdout || err.message).trim(),
        };
      }
    }

    if (providerId === "antigravity-cli") {
      try {
        const [usageRes, modelsRes] = await Promise.all([
          execFn("agy", ["usage"], { timeout: 8000 }),
          execFn("agy", ["models"], { timeout: 8000 }).catch(() => ({ stdout: "" })),
        ]);
        const stdout = usageRes.stdout || "";
        const lines = stdout.trim().split("\n").filter(Boolean);
        let models = entry.suggestedModels;
        const parsedModels = (modelsRes.stdout || "")
          .split("\n")
          .map(l => l.trim().split(/\s+/)[0])
          .filter(id => id && !id.startsWith("Fetching") && /^[a-z0-9][a-z0-9._-]+$/i.test(id));
        if (parsedModels.length) models = parsedModels;
        return {
          providerId,
          kind: "subscription",
          installed: true,
          authenticated: lines.length > 0 && !/authentication required|not logged in/i.test(stdout),
          accountLabel: "Antigravity Subscription",
          models,
          loginInProgress: login?.status === "pending",
          detail: lines.slice(0, 2).join(" · ") || "Authenticated",
        };
      } catch (err) {
        return {
          providerId, kind: "subscription", installed: true, authenticated: false,
          accountLabel: null, models: entry.suggestedModels,
          loginInProgress: false,
          detail: "Not authenticated. Run `agy` once in a terminal on this server to sign in.",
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
        return [item.id, {
          providerId: item.id,
          kind: "api-key",
          installed: true,
          authenticated: keyInfo.configured,
          verified: Boolean(keyInfo.configured && ver?.ok),
          verification: keyInfo.configured ? ver : null,
          accountLabel: keyInfo.configured ? `${keyInfo.source === "env" ? "Env" : "Saved"} key (${keyInfo.preview})` : null,
          models: item.suggestedModels,
          detail: keyInfo.configured
            ? (ver?.ok ? `API key verified (${keyInfo.preview})` : `API key saved (${keyInfo.preview}) — not yet verified`)
            : `Enter ${item.envVar} or save API key.`,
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

  async function startSubscriptionLogin(providerId) {
    if (!["claude-code-cli", "codex-cli", "antigravity-cli"].includes(providerId)) {
      throw new Error(`Provider "${providerId}" does not support CLI subscription login.`);
    }
    const existing = activeLogins.get(providerId);
    if (existing?.proc && !existing.proc.killed) {
      try { existing.proc.kill(); } catch {}
    }

    if (providerId === "antigravity-cli") {
      // agy login is interactive TUI; verify status and report clean instructions if needed.
      const st = await getCliStatus("antigravity-cli");
      return {
        providerId,
        status: st.authenticated ? "authenticated" : "manual_required",
        message: st.authenticated
          ? "Antigravity CLI is already authenticated."
          : "Run `agy` once in a terminal on the TT-Beamer host to complete Google Antigravity sign-in, then click Refresh.",
      };
    }

    const args = providerId === "claude-code-cli"
      ? ["auth", "login"]
      : ["login", "--device-auth"];
    const bin = providerId === "claude-code-cli" ? "claude" : "codex";

    const proc = spawnFn(bin, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, BROWSER: "echo" },
    });
    const record = {
      status: "pending",
      url: null,
      code: null,
      output: "",
      startedAt: Date.now(),
      proc,
    };
    activeLogins.set(providerId, record);

    const parseChunk = chunk => {
      const text = chunk.toString("utf8");
      record.output = (record.output + text).slice(-4000);
      const urlMatch = /https:\/\/[^\s"'<>]+/i.exec(record.output);
      if (urlMatch) record.url = urlMatch[0];
      const codeMatch = /\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/.exec(record.output);
      if (codeMatch) record.code = codeMatch[1];
    };
    proc.stdout?.on("data", parseChunk);
    proc.stderr?.on("data", parseChunk);
    proc.on("exit", code => {
      record.status = code === 0 ? "completed" : "failed";
      record.proc = null;
    });

    // Wait briefly so URL / device code appears in output before responding to UI.
    await new Promise(resolve => setTimeout(resolve, 1400));
    return {
      providerId,
      status: record.status,
      url: record.url,
      code: record.code,
      output: record.output.trim().slice(-600),
    };
  }

  async function logoutSubscription(providerId) {
    if (providerId === "claude-code-cli") {
      await execFn("claude", ["auth", "logout"], { timeout: 6000 });
    } else if (providerId === "codex-cli") {
      await execFn("codex", ["logout"], { timeout: 6000 });
    } else if (providerId === "antigravity-cli") {
      return { ok: false, message: "Use `/logout` inside `agy` to disconnect your Antigravity account." };
    }
    activeLogins.delete(providerId);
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
          description: "Submit the structured Nemesis AI Xeno Player decision.",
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

  // ── Official Subscription CLI Bridges ──

  async function runCliProcess(bin, args, { stdinText = null, timeoutMs = 120_000, cwd = os.tmpdir(), signal } = {}) {
    return new Promise((resolve, reject) => {
      const proc = spawnFn(bin, args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        try { proc.kill("SIGTERM"); } catch {}
        reject(new Error(`${bin} timed out after ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);
      const onAbort = () => {
        clearTimeout(timer);
        try { proc.kill("SIGTERM"); } catch {}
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
      if (stdinText !== null) proc.stdin?.write(stdinText);
      proc.stdin?.end();
    });
  }

  async function callSubscriptionCli({
    providerId, model, effort, sessionId, systemPrompt, userPrompt, images, schema, signal,
  }) {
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

      if (providerId === "codex-cli") {
        const outPath = path.join(tmpDir, "out.json");
        const args = ["exec"];
        if (sessionId) {
          args.push("resume", sessionId);
        } else {
          args.push("--sandbox", "read-only", "--skip-git-repo-check", "-C", tmpDir);
        }
        if (model) args.push("-m", model);
        for (const p of imagePaths) args.push("--image", p);
        args.push("--output-schema", schemaPath, "-o", outPath, "--json");
        const combinedPrompt = `${systemPrompt}\n\n${userPrompt}`;
        const { stdout } = await runCliProcess("codex", args, { stdinText: combinedPrompt, cwd: tmpDir, signal });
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

      const imageNote = imagePaths.length
        ? `\n\nIMPORTANT: First inspect the board camera image(s) using your file-reading tool:\n${imagePaths.map(p => `- ${p}`).join("\n")}\nDo NOT guess board positions without viewing the image(s).`
        : "";
      const fullPrompt = `${systemPrompt}\n\n${userPrompt}${imageNote}`;

      if (providerId === "claude-code-cli") {
        const args = [
          "-p",
          "--output-format", "json",
          "--json-schema", JSON.stringify(schema),
          "--allowedTools", "Read",
          "--add-dir", tmpDir,
          "--disable-slash-commands",
        ];
        if (model) args.push("--model", model);
        if (effort) args.push("--effort", effort);
        if (sessionId) args.push("--resume", sessionId);
        const { stdout } = await runCliProcess("claude", args, { stdinText: fullPrompt, cwd: tmpDir, signal });
        const envelope = JSON.parse(stdout);
        const structured = envelope.structured_output ?? extractJsonFromText(envelope.result || envelope.response || stdout);
        return {
          decision: normalizeParsedDecision(structured),
          usage: envelope.usage ?? null,
          sessionId: envelope.session_id || sessionId || null,
        };
      }

      if (providerId === "antigravity-cli") {
        const args = [
          "-p",
          "--output-format", "json",
          "--json-schema", schemaPath,
          "--add-dir", tmpDir,
          "--disable-slash-commands",
          "--dangerously-skip-permissions",
        ];
        if (model) args.push("--model", model);
        if (effort) args.push("--effort", effort);
        if (sessionId) args.push("-r", sessionId);
        const { stdout } = await runCliProcess("agy", args, { stdinText: fullPrompt, cwd: tmpDir, signal });
        const envelope = JSON.parse(stdout);
        const structured = envelope.structured_output ?? extractJsonFromText(envelope.response || stdout);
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
    if (["anthropic-api", "openai-api", "google-api"].includes(providerId)) {
      const key = apiKeyOverride !== null
        ? String(apiKeyOverride).trim()
        : credentialsStore.resolveApiKey(providerId).key;
      if (!key) throw new Error(`No API key configured for ${providerId}.`);
      if (providerId === "anthropic-api") {
        return callAnthropicApi({ apiKey: key, model, systemPrompt, userPrompt, images, schema, signal });
      }
      if (providerId === "openai-api") {
        return callOpenAiApi({ apiKey: key, model, systemPrompt, userPrompt, images, schema, signal });
      }
      return callGoogleApi({ apiKey: key, model, systemPrompt, userPrompt, images, schema, signal });
    }
    return callSubscriptionCli({
      providerId, model, effort, sessionId, systemPrompt, userPrompt, images, schema, signal,
    });
  }

  async function testConnection(providerId = credentialsStore.getActiveProvider(), {
    apiKeyOverride = null,
    modelOverride = null,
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
    const model = modelOverride || credentialsStore.getModel(providerId);
    const started = Date.now();
    const res = await invokeStructured({
      providerId,
      model,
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
        throw new Error(`Kein API-Key für ${entry.label} eingegeben.`);
      }
      if (/\s/.test(candidateKey) || candidateKey.length < 10) {
        throw new Error(`Ungültiges API-Key-Format für ${entry.label} (zu kurz oder enthält Leerzeichen).`);
      }
      const res = await testConnection(providerId, { apiKeyOverride: candidateKey, modelOverride });
      if (!res.ok) {
        throw new Error(`${entry.label} hat die Verbindungsprüfung nicht bestätigt.`);
      }
      return {
        ...res,
        verified: true,
        fingerprint: fingerprintApiKey(candidateKey),
      };
    }

    const cliSt = await getCliStatus(providerId);
    if (!cliSt.installed) {
      throw new Error(cliSt.detail || `${entry.cliBinary} CLI nicht gefunden.`);
    }
    if (!cliSt.authenticated) {
      throw new Error(cliSt.detail || `${entry.label} ist nicht angemeldet.`);
    }
    const res = await testConnection(providerId, { modelOverride });
    if (!res.ok) {
      throw new Error(`${entry.label} konnte keine gültige Modellantwort liefern.`);
    }
    return {
      ...res,
      verified: true,
      accountLabel: cliSt.accountLabel,
    };
  }

  return {
    getAllStatuses,
    getAccessReadiness,
    invalidateReadinessCache,
    getCliStatus,
    startSubscriptionLogin,
    logoutSubscription,
    invokeStructured,
    testConnection,
    verifyProvider,
  };
}
