import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { createXenoCredentialsStore, maskApiKey } from "../src/server/xeno-ai-credentials.mjs";

const XENO_TURN_DECISION_SCHEMA = Object.freeze({
  type: "object",
  required: ["action", "cardId", "observedTableSpots"],
  properties: {
    action: { type: "string" },
    cardId: { type: ["string", "null"] },
    observedTableSpots: {
      type: "array",
      items: {
        type: "object",
        properties: {
          cx: { type: "number" },
          cy: { type: "number" },
          label: { type: "string" },
        },
      },
    },
  },
});

const XENO_SCOUT_HIGHLIGHTS_SCHEMA = Object.freeze({
  type: "object",
  required: ["rooms", "tableSpots"],
  properties: {
    rooms: { type: "array", items: { type: "string" } },
    tableSpots: {
      type: "array",
      items: {
        type: "object",
        properties: {
          cx: { type: "number" },
          cy: { type: "number" },
        },
      },
    },
  },
});
import {
  buildOfficialInstallCommand,
  createXenoAiProviders,
  extractJsonFromText,
  normalizeParsedDecision,
  parseAgyModelsOutput,
  resolveFastScoutModel,
  toGeminiSchema,
} from "../src/server/xeno-ai-providers.mjs";

test("credentials store masks keys, persists with 0600, and supports env fallback", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ttb-cred-test-"));
  try {
    const filePath = path.join(dir, "ai-credentials.local.json");
    const store = createXenoCredentialsStore({ filePath, env: { OPENAI_API_KEY: "sk-env-9876543210" } });
    assert.equal(store.resolveApiKey("openai-api").source, "env");
    assert.equal(store.getPublicSummary().apiKeys["openai-api"].configured, true);
    assert.equal(store.getPublicSummary().apiKeys["openai-api"].preview, maskApiKey("sk-env-9876543210"));

    await store.setApiKey("anthropic-api", "sk-ant-secret-key-1234");
    await store.updateSettings({ provider: "anthropic-api", model: "claude-sonnet-4-5", effort: "high" });
    const pub = store.getPublicSummary();
    assert.equal(pub.provider, "anthropic-api");
    assert.equal(pub.effort, "high");
    assert.ok(!JSON.stringify(pub).includes("sk-ant-secret-key-1234"));

    const st = await stat(filePath);
    assert.equal(st.mode & 0o777, 0o600);

    // Reload from disk
    const store2 = createXenoCredentialsStore({ filePath, env: {} });
    assert.equal(store2.getActiveProvider(), "anthropic-api");
    assert.equal(store2.resolveApiKey("anthropic-api").key, "sk-ant-secret-key-1234");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Anthropic, OpenAI, and Google API key providers run via stateful official CLIs (claude, codex, gemini) with scoped API keys and session resume", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ttb-prov-test-"));
  try {
    const store = createXenoCredentialsStore({
      filePath: path.join(dir, "creds.json"),
      env: {
        ANTHROPIC_API_KEY: "sk-ant-test-key-0001",
        OPENAI_API_KEY: "sk-openai-test-key-0002",
        GEMINI_API_KEY: "AIza-test-key-0003",
      },
    });
    const spawned = [];
    const sampleDecision = {
      action: "play",
      cardId: "action-01",
      mode: "effect",
      keepCardId: null,
      move: null,
      attack: null,
      effect: { targetRoom: "006", targetCharacter: "Scout", intruderType: null, coordinatedMoves: [], affectedRooms: [] },
      publicDirective: "PURSUIT · Scout performs Noise roll in Room 006",
      tacticalMemory: {
        revealedRooms: [{ room: "006", tileName: "Laboratory" }],
        suspectedPlayerPlans: ["Scout rushing Lab"],
        intruderTracking: [],
        strategyNotes: "Force early noise",
      },
    };
    const fakeSpawn = (bin, args, opts) => {
      const rec = { bin, args, cwd: opts?.cwd, env: opts?.env || {}, stdinWritten: "" };
      spawned.push(rec);
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.stdin = { write(s) { rec.stdinWritten += String(s); }, end() {} };
      setImmediate(async () => {
        const base = path.basename(bin);
        if (base === "claude") {
          proc.stdout.emit("data", Buffer.from(JSON.stringify({ session_id: "claude-api-sess-1", structured_output: sampleDecision })));
        } else if (base === "codex") {
          const outIdx = args.indexOf("-o");
          if (outIdx !== -1) await writeFile(args[outIdx + 1], JSON.stringify(sampleDecision), "utf8");
          proc.stdout.emit("data", Buffer.from(JSON.stringify({ thread_id: "codex-api-thread-2" }) + "\n"));
        } else if (base === "gemini") {
          proc.stdout.emit("data", Buffer.from(JSON.stringify({ session_id: "gemini-api-sess-3", response: JSON.stringify(sampleDecision), stats: { total_tokens: 150 } })));
        }
        proc.emit("close", 0);
      });
      return proc;
    };

    const providers = createXenoAiProviders({
      credentialsStore: store,
      spawnFn: fakeSpawn,
      resolveBinaryFn: async bin => `/fake/bin/${bin}`,
      disableCliAutoDetect: false,
    });
    const fakeImg = [{ base64: Buffer.from("fakejpg").toString("base64"), mimeType: "image/jpeg" }];

    // 1. Anthropic API -> claude --bare with ANTHROPIC_API_KEY + session capture + Turn 2 --resume in SAME cwd
    const a1 = await providers.invokeStructured({
      providerId: "anthropic-api",
      systemPrompt: "UNIQUE_SYS_PROMPT",
      userPrompt: "Decide turn 1.",
      images: fakeImg,
      schema: XENO_TURN_DECISION_SCHEMA,
    });
    assert.equal(a1.decision.action, "play");
    assert.equal(a1.decision.cardId, "action-01");
    assert.equal(a1.decision.tacticalMemory.revealedRooms["006"], "Laboratory");
    assert.equal(a1.sessionId, "claude-api-sess-1");
    assert.equal(path.basename(spawned[0].bin), "claude");
    assert.ok(spawned[0].args.includes("--bare"), "anthropic-api must pass --bare to ignore OAuth/subscription keychain");
    assert.equal(spawned[0].env.ANTHROPIC_API_KEY, "sk-ant-test-key-0001");
    assert.equal(spawned[0].env.CLAUDE_CODE_FORCE_SESSION_PERSISTENCE, "1");

    await providers.invokeStructured({
      providerId: "anthropic-api",
      sessionId: a1.sessionId,
      systemPrompt: "UNIQUE_SYS_PROMPT",
      userPrompt: "Decide turn 2.",
      images: [],
      schema: XENO_TURN_DECISION_SCHEMA,
    });
    assert.ok(spawned[1].args.includes("--resume"));
    assert.equal(spawned[1].args[spawned[1].args.indexOf("--resume") + 1], "claude-api-sess-1");
    assert.equal(spawned[1].cwd, spawned[0].cwd, "resumed CLI turns must keep identical workspace cwd");
    assert.ok(!spawned[1].stdinWritten.includes("UNIQUE_SYS_PROMPT"));

    // 2. OpenAI API -> codex exec with CODEX_API_KEY + thread_id capture + Turn 2 resume
    const o1 = await providers.invokeStructured({
      providerId: "openai-api",
      systemPrompt: "UNIQUE_SYS_PROMPT",
      userPrompt: "Decide turn 1.",
      images: fakeImg,
      schema: XENO_TURN_DECISION_SCHEMA,
    });
    assert.equal(o1.sessionId, "codex-api-thread-2");
    assert.equal(path.basename(spawned[2].bin), "codex");
    assert.equal(spawned[2].env.CODEX_API_KEY, "sk-openai-test-key-0002");
    assert.equal(spawned[2].env.OPENAI_API_KEY, "sk-openai-test-key-0002");
    assert.ok(spawned[2].args.includes("--image"));

    await providers.invokeStructured({
      providerId: "openai-api",
      sessionId: o1.sessionId,
      systemPrompt: "UNIQUE_SYS_PROMPT",
      userPrompt: "Decide turn 2.",
      images: [],
      schema: XENO_TURN_DECISION_SCHEMA,
    });
    assert.equal(spawned[3].args[1], "resume");
    assert.deepEqual(spawned[3].args.slice(-2), ["codex-api-thread-2", "-"]);
    assert.equal(spawned[3].cwd, spawned[2].cwd);

    // 3. Google Gemini API -> gemini CLI with GEMINI_API_KEY + @image + session_id capture + Turn 2 --resume
    const g1 = await providers.invokeStructured({
      providerId: "google-api",
      systemPrompt: "UNIQUE_SYS_PROMPT",
      userPrompt: "Decide turn 1.",
      images: fakeImg,
      schema: XENO_TURN_DECISION_SCHEMA,
    });
    assert.equal(g1.sessionId, "gemini-api-sess-3");
    assert.equal(path.basename(spawned[4].bin), "gemini");
    assert.equal(spawned[4].env.GEMINI_API_KEY, "AIza-test-key-0003");
    assert.equal(spawned[4].env.GOOGLE_GENAI_USE_VERTEXAI, "false");
    assert.ok(spawned[4].args.includes("--output-format"));
    assert.ok(spawned[4].args.includes("--include-directories"));
    const pIdx = spawned[4].args.indexOf("-p");
    assert.ok(pIdx !== -1 && spawned[4].args[pIdx + 1].includes("@"), "gemini CLI must inject image via @path");
    assert.ok(spawned[4].stdinWritten.includes("REQUIRED JSON OUTPUT SCHEMA"));

    await providers.invokeStructured({
      providerId: "google-api",
      sessionId: g1.sessionId,
      systemPrompt: "UNIQUE_SYS_PROMPT",
      userPrompt: "Decide turn 2.",
      images: [],
      schema: XENO_TURN_DECISION_SCHEMA,
    });
    assert.ok(spawned[5].args.includes("--resume"));
    assert.equal(spawned[5].args[spawned[5].args.indexOf("--resume") + 1], "gemini-api-sess-3");
    assert.equal(spawned[5].cwd, spawned[4].cwd);
    assert.ok(!spawned[5].stdinWritten.includes("UNIQUE_SYS_PROMPT"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Subscription CLI bridges (codex, claude, agy) build official commands and capture session IDs", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ttb-cli-test-"));
  try {
    const store = createXenoCredentialsStore({ filePath: path.join(dir, "creds.json"), env: {} });
    const spawned = [];
    const fakeDecision = {
      action: "pass",
      cardId: null,
      mode: null,
      keepCardId: "action-01",
      move: null,
      attack: null,
      effect: null,
      publicDirective: "Hive Mind passes.",
      tacticalMemory: { revealedRooms: [], suspectedPlayerPlans: [], intruderTracking: [], strategyNotes: "Conserve cards" },
    };

    const fakeSpawn = (bin, args) => {
      const rec = { bin, args, stdinWritten: "", promptFileContent: null };
      spawned.push(rec);
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.stdin = { write(s) { rec.stdinWritten += String(s); }, end() {} };
      setImmediate(async () => {
        const base = path.basename(bin);
        if (base === "codex") {
          const outIdx = args.indexOf("-o");
          if (outIdx !== -1) await writeFile(args[outIdx + 1], JSON.stringify(fakeDecision), "utf8");
          proc.stdout.emit("data", Buffer.from(JSON.stringify({ thread_id: "codex-thread-99" }) + "\n"));
        } else if (base === "claude") {
          proc.stdout.emit("data", Buffer.from(JSON.stringify({ session_id: "claude-sess-7", structured_output: fakeDecision })));
        } else if (base === "agy") {
          const addDirIdx = args.indexOf("--add-dir");
          if (addDirIdx !== -1) {
            try { rec.promptFileContent = await readFile(path.join(args[addDirIdx + 1], "prompt.txt"), "utf8"); } catch {}
          }
          proc.stdout.emit("data", Buffer.from(JSON.stringify({ conversation_id: "agy-conv-42", structured_output: fakeDecision })));
        }
        proc.emit("close", 0);
      });
      return proc;
    };

    const providers = createXenoAiProviders({ credentialsStore: store, spawnFn: fakeSpawn });
    const img = [{ base64: Buffer.from("img").toString("base64"), mimeType: "image/jpeg" }];

    const rCodex = await providers.invokeStructured({ providerId: "codex-cli", systemPrompt: "S", userPrompt: "U", images: img });
    assert.equal(rCodex.sessionId, "codex-thread-99");
    assert.ok(spawned[0].args.includes("--image"));
    assert.ok(spawned[0].args.includes("--output-schema"));
    assert.equal(spawned[0].args.at(-1), "-");

    // Codex resume keeps --skip-git-repo-check and places sessionId + "-" at the end
    await providers.invokeStructured({ providerId: "codex-cli", sessionId: "codex-thread-99", systemPrompt: "S", userPrompt: "U2", images: [] });
    assert.equal(spawned[1].args[1], "resume");
    assert.ok(spawned[1].args.includes("--skip-git-repo-check"));
    assert.deepEqual(spawned[1].args.slice(-2), ["codex-thread-99", "-"]);

    const rClaude = await providers.invokeStructured({ providerId: "claude-code-cli", systemPrompt: "S", userPrompt: "U", images: img });
    assert.equal(rClaude.sessionId, "claude-sess-7");
    assert.ok(spawned[2].args.includes("--json-schema"));
    assert.ok(spawned[2].stdinWritten.includes("U"));

    // Antigravity: `-p=<prompt>` MUST attach the prompt to `-p` AFTER `--output-format json` (never bare `-p --output-format`)
    const rAgy = await providers.invokeStructured({ providerId: "antigravity-cli", systemPrompt: "S", userPrompt: "U", images: img });
    assert.equal(rAgy.sessionId, "agy-conv-42");
    assert.ok(spawned[3].args.includes("--json-schema"));
    assert.ok(!spawned[3].args.includes("-p"), "agy must never receive bare '-p' separate from prompt value");
    assert.equal(spawned[3].args.indexOf("--output-format"), 0);
    assert.ok(spawned[3].args.at(-1).startsWith("-p="), "agy prompt must be attached as '-p=<prompt>'");
    assert.ok(spawned[3].args.at(-1).includes("U"));
    assert.equal(spawned[3].stdinWritten, "");

    // Antigravity oversized prompt (> 24KB) spills to tmpDir/prompt.txt for Windows CreateProcessW safety
    const hugePrompt = "X".repeat(25_000);
    await providers.invokeStructured({ providerId: "antigravity-cli", systemPrompt: "S", userPrompt: hugePrompt, images: [] });
    assert.ok(spawned[4].args.at(-1).startsWith("-p=Read and follow all instructions in "));
    assert.ok(spawned[4].args.at(-1).length < 400);
    assert.ok(spawned[4].promptFileContent?.includes(hugePrompt));

    // Resumed Antigravity session omits repeated heavy systemPrompt to keep Turn 2+ fast & inline
    await providers.invokeStructured({
      providerId: "antigravity-cli",
      sessionId: "agy-conv-42",
      systemPrompt: "UNIQUE_HEAVY_SYSTEM_RULES_BLOCK",
      userPrompt: "TURN_2_PROMPT",
      images: [],
    });
    assert.ok(spawned[5].args.includes("-r"));
    assert.ok(!spawned[5].args.at(-1).includes("UNIQUE_HEAVY_SYSTEM_RULES_BLOCK"));
    assert.ok(spawned[5].args.at(-1).includes("TURN_2_PROMPT"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Antigravity models parser strips ANSI/CR spinners and verifyProvider heals unavailable saved models", async () => {
  const parsed = parseAgyModelsOutput(
    "\r\x1b[2K⠋ Fetching available models...\r\x1b[2Kgemini-3-pro\tGemini 3 Pro\r\nclaude-sonnet-4-6\tClaude Sonnet 4.6\n",
  );
  assert.deepEqual(parsed, ["gemini-3-pro", "claude-sonnet-4-6"]);

  const dir = await mkdtemp(path.join(os.tmpdir(), "ttb-agy-heal-"));
  try {
    const store = createXenoCredentialsStore({ filePath: path.join(dir, "creds.json"), env: {} });
    // Simulate a stale model saved from an older build that does not exist on this user's Antigravity account
    await store.setModel("antigravity-cli", "gemini-4-neon-medium");
    assert.equal(store.getModel("antigravity-cli"), "gemini-4-neon-medium");

    const spawnedArgs = [];
    const providers = createXenoAiProviders({
      credentialsStore: store,
      resolveBinaryFn: async () => "/fake/bin/agy",
      disableCliAutoDetect: false,
      execFn: async (_bin, args) => {
        if (args[0] === "usage") return { stdout: "Gemini Models\tWeekly Limit Remaining\t99%\n", stderr: "" };
        if (args[0] === "models") return { stdout: "Fetching available models...\ngemini-3-pro\tGemini 3 Pro\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      spawnFn: (_bin, args) => {
        spawnedArgs.push(args);
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.stdin = { write() {}, end() {} };
        setImmediate(() => {
          proc.stdout.emit("data", Buffer.from(JSON.stringify({
            conversation_id: "agy-verify-1",
            structured_output: { ok: true, reply: "Hive Mind online" },
          })));
          proc.emit("close", 0);
        });
        return proc;
      },
    });

    const ver = await providers.verifyProvider("antigravity-cli");
    assert.equal(ver.ok, true);
    assert.equal(ver.verified, true);
    assert.ok(!spawnedArgs[0].includes("--model"), "unavailable saved model must be omitted to use account default");
    assert.ok(spawnedArgs[0].at(-1).startsWith("-p="));
    assert.equal(store.getModel("antigravity-cli"), "");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("JSON extraction and Gemini schema conversion handle markdown fences and nullable types", () => {
  assert.deepEqual(extractJsonFromText("Here:\n```json\n{\"a\":1}\n```"), { a: 1 });
  const gem = toGeminiSchema(XENO_TURN_DECISION_SCHEMA);
  assert.equal(gem.type, "OBJECT");
  assert.equal(gem.properties.cardId.nullable, true);
  assert.equal(gem.properties.cardId.type, "STRING");
  const norm = normalizeParsedDecision({ tacticalMemory: { revealedRooms: [{ room: "001", tileName: "Cockpit" }] } });
  assert.equal(norm.tacticalMemory.revealedRooms["001"], "Cockpit");
});

test("First-entry API key verification rejects bad keys, persists fingerprint on success, and invalidates on key change", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ttb-verify-test-"));
  try {
    const filePath = path.join(dir, "creds.json");
    const store = createXenoCredentialsStore({ filePath, env: {} });

    const fakeFetch = async (url, init) => {
      const apiKey = init.headers?.["x-api-key"] || "";
      if (apiKey === "sk-ant-valid-1234567890") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ content: [{ type: "tool_use", input: { ok: true, reply: "Hive Mind online" } }] }),
        };
      }
      return {
        ok: false,
        status: 401,
        json: async () => ({ error: { message: "invalid x-api-key" } }),
        text: async () => "invalid x-api-key",
      };
    };

    const providers = createXenoAiProviders({
      credentialsStore: store,
      fetchFn: fakeFetch,
      disableCliAutoDetect: true,
    });

    // Initially unconfigured -> readiness.ready is false
    const r0 = await providers.getAccessReadiness({ force: true });
    assert.equal(r0.ready, false);
    assert.equal(r0.reason, "no_credentials");

    // Malformed key rejected immediately
    await assert.rejects(
      () => providers.verifyProvider("anthropic-api", { apiKeyOverride: "bad key" }),
      /Invalid API key format/,
    );

    // 401 invalid key rejected by live check
    await assert.rejects(
      () => providers.verifyProvider("anthropic-api", { apiKeyOverride: "sk-ant-wrong-9999999" }),
      /invalid x-api-key/,
    );

    // Valid key passes live verification and returns fingerprint
    const v = await providers.verifyProvider("anthropic-api", { apiKeyOverride: "sk-ant-valid-1234567890" });
    assert.equal(v.ok, true);
    assert.equal(v.verified, true);
    assert.ok(v.fingerprint.length >= 12);

    await store.setApiKey("anthropic-api", "sk-ant-valid-1234567890");
    await store.updateSettings({ provider: "anthropic-api" });
    await store.setVerification("anthropic-api", v);
    providers.invalidateReadinessCache();

    const r1 = await providers.getAccessReadiness({ force: true });
    assert.equal(r1.ready, true);
    assert.equal(r1.activeVerified, true);

    // Changing the key automatically invalidates old verification
    await store.setApiKey("anthropic-api", "sk-ant-different-000000");
    assert.equal(store.getVerification("anthropic-api"), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Subscription CLI setup auto-installs missing CLI, starts login with URL/code, and auto-detects completion", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ttb-wizard-cli-"));
  try {
    // Official install command builders for Linux & Windows
    assert.ok(buildOfficialInstallCommand("antigravity-cli", "linux").args.join(" ").includes("antigravity.google/cli/install.sh"));
    assert.ok(buildOfficialInstallCommand("antigravity-cli", "win32").args.join(" ").includes("antigravity.google/cli/install.ps1"));
    assert.ok(buildOfficialInstallCommand("claude-code-cli", "linux").args.join(" ").includes("claude.ai/install.sh"));
    assert.ok(buildOfficialInstallCommand("claude-code-cli", "win32").args.join(" ").includes("claude.ai/install.ps1"));
    assert.ok(buildOfficialInstallCommand("anthropic-api", "linux").args.join(" ").includes("claude.ai/install.sh"));
    assert.deepEqual(buildOfficialInstallCommand("codex-cli").args, ["install", "-g", "@openai/codex"]);
    assert.deepEqual(buildOfficialInstallCommand("openai-api").args, ["install", "-g", "@openai/codex"]);
    assert.deepEqual(buildOfficialInstallCommand("google-api").args, ["install", "-g", "@google/gemini-cli"]);

    const store = createXenoCredentialsStore({ filePath: path.join(dir, "creds.json"), env: {} });
    let installed = false;
    let loggedIn = false;
    const spawnedCalls = [];

    const fakeResolveBinary = async bin => (installed ? `/fake/bin/${bin}` : null);
    const fakeExec = async (_bin, args) => {
      if (args[0] === "login" && args[1] === "status") {
        return { stdout: loggedIn ? "Logged in using ChatGPT" : "Not logged in", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };
    const fakeSpawn = (bin, args) => {
      spawnedCalls.push({ bin, args });
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.stdin = { written: "", write(s) { this.written += s; }, end() {} };
      proc.kill = () => { proc.killed = true; };
      if (args.includes("@openai/codex")) {
        // Simulated npm install succeeding quickly
        setTimeout(() => {
          installed = true;
          proc.stdout.emit("data", Buffer.from("added 1 package\n"));
          proc.emit("close", 0);
        }, 25);
      } else if (args.includes("--device-auth")) {
        // Simulated codex login emitting URL + device code
        setTimeout(() => {
          proc.stdout.emit("data", Buffer.from("Open https://auth.openai.com/codex/device and enter code WXYZ-7890\n"));
        }, 20);
      }
      return proc;
    };

    const providers = createXenoAiProviders({
      credentialsStore: store,
      execFn: fakeExec,
      spawnFn: fakeSpawn,
      resolveBinaryFn: fakeResolveBinary,
      disableCliAutoDetect: false,
    });

    // Requesting codex-cli when NOT installed automatically starts installation with live progress!
    const step1 = await providers.startSubscriptionSetup("codex-cli");
    assert.equal(step1.phase, "installing");
    assert.ok(step1.progress >= 10 && step1.progress <= 92);
    assert.ok(typeof step1.stage === "string" && step1.stage.length > 0);
    assert.equal(spawnedCalls.length, 1);
    assert.ok(spawnedCalls[0].args.includes("@openai/codex"));

    // Wait for install -> automatic chained login to emit URL & device code
    await new Promise(r => setTimeout(r, 1600));
    const step2 = await providers.getSetupStatus("codex-cli");
    assert.equal(step2.phase, "awaiting_login");
    assert.equal(step2.url, "https://auth.openai.com/codex/device");
    assert.equal(step2.code, "WXYZ-7890");

    // Once user completes login in browser, getSetupStatus detects it automatically!
    loggedIn = true;
    const step3 = await providers.getSetupStatus("codex-cli");
    assert.equal(step3.phase, "authenticated");
    assert.equal(step3.authenticated, true);

    // Defensive check: if installer exits 0 but binary still cannot be found, NEVER infinite-loop!
    let installCount = 0;
    const missingProviders = createXenoAiProviders({
      credentialsStore: store,
      resolveBinaryFn: async () => null,
      disableCliAutoDetect: false,
      spawnFn: () => {
        installCount++;
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.kill = () => {};
        setTimeout(() => proc.emit("close", 0), 15);
        return proc;
      },
    });
    const rec = missingProviders.installCli("antigravity-cli", { autoStartLogin: true });
    await rec.promise;
    assert.equal(installCount, 1);
    const failedSt = await missingProviders.getSetupStatus("antigravity-cli");
    assert.equal(failedSt.phase, "failed");
    assert.ok(/not found/i.test(failedSt.error));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("API key verification auto-installs missing stateful CLI and transitions setup-status to verified", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ttb-apikey-autoinstall-"));
  try {
    const store = createXenoCredentialsStore({ filePath: path.join(dir, "creds.json"), env: {} });
    let installed = false;
    const spawned = [];
    const fakeFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify({ ok: true, reply: "Hive Mind online" }) }] } }] }),
    });
    const fakeSpawn = (bin, args) => {
      spawned.push({ bin, args });
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => {};
      setTimeout(() => {
        installed = true;
        proc.stdout.emit("data", Buffer.from("added 1 package\n"));
        proc.emit("close", 0);
      }, 40);
      return proc;
    };
    const providers = createXenoAiProviders({
      credentialsStore: store,
      fetchFn: fakeFetch,
      spawnFn: fakeSpawn,
      resolveBinaryFn: async bin => (installed ? `/fake/bin/${bin}` : null),
      disableCliAutoDetect: false,
    });

    const ver = await providers.verifyProvider("google-api", { apiKeyOverride: "AIzaSyValidKeyForTest12345" });
    assert.equal(ver.ok, true);
    assert.equal(ver.verified, true);
    assert.equal(ver.cliInstalling, true);
    assert.equal(ver.cliBinary, "gemini");
    assert.ok(spawned[0].args.includes("@google/gemini-cli"));

    await store.setApiKey("google-api", "AIzaSyValidKeyForTest12345");
    await store.setVerification("google-api", ver);

    const mid = await providers.getSetupStatus("google-api");
    assert.equal(mid.phase, "installing");

    await new Promise(r => setTimeout(r, 120));
    const done = await providers.getSetupStatus("google-api");
    assert.equal(done.phase, "verified");
    assert.equal(done.installed, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Fast scout schema & model selector support Gemini schema conversion and safe per-provider fast models", () => {
  const gemTurn = toGeminiSchema(XENO_TURN_DECISION_SCHEMA);
  assert.equal(gemTurn.properties.observedTableSpots.type, "ARRAY");
  assert.equal(gemTurn.properties.observedTableSpots.items.type, "OBJECT");

  const gemScout = toGeminiSchema(XENO_SCOUT_HIGHLIGHTS_SCHEMA);
  assert.equal(gemScout.type, "OBJECT");
  assert.deepEqual(gemScout.required, ["rooms", "tableSpots"]);
  assert.equal(gemScout.properties.rooms.type, "ARRAY");
  assert.equal(gemScout.properties.tableSpots.items.properties.cx.type, "NUMBER");

  assert.equal(resolveFastScoutModel("claude-code-cli", "opus"), "haiku");
  assert.equal(resolveFastScoutModel("anthropic-api", "claude-opus-4-1"), "claude-haiku-4-5");
  assert.equal(resolveFastScoutModel("openai-api", "gpt-4.1"), "gpt-4.1-mini");
  assert.equal(resolveFastScoutModel("google-api", "gemini-2.5-pro"), "gemini-2.5-flash");
  assert.equal(resolveFastScoutModel("codex-cli", "gpt-5.4"), "gpt-5.4");
  assert.equal(resolveFastScoutModel("antigravity-cli", ""), "");
});

test("CLI probes and runs hide Windows console and disable Claude terminal title overrides", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ttb-cli-winhide-"));
  try {
    const store = createXenoCredentialsStore({ filePath: path.join(dir, "creds.json"), env: {} });
    const execCalls = [];
    const fakeExec = async (bin, args, opts) => {
      execCalls.push({ bin, args, opts });
      return { stdout: JSON.stringify({ loggedIn: true, email: "test@example.com" }), stderr: "" };
    };
    const providers = createXenoAiProviders({
      credentialsStore: store,
      execFn: fakeExec,
      resolveBinaryFn: async bin => (bin === "claude" ? "C:\\Users\\test\\.local\\bin\\claude.exe" : null),
      disableCliAutoDetect: false,
    });
    const st = await providers.getCliStatus("claude-code-cli");
    assert.equal(st.authenticated, true);
    assert.equal(execCalls.length, 1);
    assert.equal(execCalls[0].opts.windowsHide, true, "claude auth status must pass windowsHide: true");
    assert.equal(execCalls[0].opts.env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE, "1", "claude auth status must disable terminal title override");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("invokeGenericPrompt fails immediately instead of hanging when a subscription CLI is not logged in", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ttb-cli-unauth-"));
  try {
    const store = createXenoCredentialsStore({ filePath: path.join(dir, "creds.json"), env: {} });
    let spawnCalled = 0;
    const providers = createXenoAiProviders({
      credentialsStore: store,
      execFn: async () => { throw new Error("Error: Please sign in to view account usage."); },
      spawnFn: () => { spawnCalled++; throw new Error("should not spawn unauthenticated CLI"); },
      resolveBinaryFn: async bin => (bin === "agy" ? "/usr/local/bin/agy" : null),
      disableCliAutoDetect: false,
    });
    await assert.rejects(
      () => providers.invokeGenericPrompt({
        providerId: "antigravity-cli",
        userPrompt: "Which card?",
      }),
      /not logged in/i,
    );
    assert.equal(spawnCalled, 0, "unauthenticated subscription CLI must never be spawned");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("startSubscriptionLogin for Google Antigravity uses 'agy login --no-browser', captures OAuth URL, and forwards pasted auth code", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ttb-agy-login-"));
  try {
    const store = createXenoCredentialsStore({ filePath: path.join(dir, "creds.json"), env: {} });
    let signedIn = false;
    const spawned = [];
    const written = [];
    const fakeSpawn = (bin, args, opts) => {
      spawned.push({ bin, args, opts });
      const ee = new EventEmitter();
      ee.stdout = new EventEmitter();
      ee.stderr = new EventEmitter();
      ee.stdin = {
        write(chunk) {
          written.push(String(chunk));
          signedIn = true;
          setTimeout(() => ee.emit("exit", 0), 30);
        },
        end() {},
      };
      ee.kill = () => {};
      setTimeout(() => {
        ee.stdout.emit(
          "data",
          Buffer.from("Open this URL in a browser to sign in with Google:\n\n  https://accounts.google.com/o/oauth2/auth?client_id=test\n\nPaste the authorization code (or full callback URL) and press Enter:\n"),
        );
      }, 20);
      return ee;
    };
    const providers = createXenoAiProviders({
      credentialsStore: store,
      execFn: async (bin, args) => {
        if (!signedIn) throw new Error("Error: Please sign in to view account usage.");
        if (args[0] === "usage") return { stdout: "Quota: 99% remaining\n", stderr: "" };
        return { stdout: "gemini-2.5-pro\n", stderr: "" };
      },
      spawnFn: fakeSpawn,
      resolveBinaryFn: async bin => (bin === "agy" ? "C:\\Users\\test\\AppData\\Local\\agy\\bin\\agy.exe" : null),
      disableCliAutoDetect: false,
    });
    const loginRes = await providers.startSubscriptionLogin("antigravity-cli", { allowAutoInstall: false });
    assert.equal(spawned.length, 1);
    assert.deepEqual(spawned[0].args, ["login", "--no-browser"]);
    assert.equal(spawned[0].opts.windowsHide, true);
    assert.equal(loginRes.phase, "awaiting_login");
    assert.equal(loginRes.url, "https://accounts.google.com/o/oauth2/auth?client_id=test");
    assert.equal(loginRes.needsCodeInput, true);

    const doneRes = await providers.submitLoginInput("antigravity-cli", "4/0A-fake-code");
    assert.equal(written[0], "4/0A-fake-code\n");
    assert.equal(doneRes.phase, "authenticated");
    assert.equal(doneRes.authenticated, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("getAllStatuses coalesces concurrent CLI probes, caches results, and getCachedReadiness never blocks", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ttb-probe-coalesce-"));
  try {
    const store = createXenoCredentialsStore({ filePath: path.join(dir, "creds.json"), env: {} });
    let execCount = 0;
    const providers = createXenoAiProviders({
      credentialsStore: store,
      execFn: async (_bin, args) => {
        execCount += 1;
        await new Promise(r => setTimeout(r, 40));
        if (args[0] === "usage") return { stdout: "Quota: 90%\n", stderr: "" };
        if (args[0] === "models") return { stdout: "gemini-2.5-pro\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      resolveBinaryFn: async bin => (bin === "agy" ? "/fake/bin/agy" : null),
      disableCliAutoDetect: false,
    });

    // Non-blocking getCachedReadiness returns immediately while triggering a single background probe
    const initial = providers.getCachedReadiness();
    assert.equal(initial, null);

    // 6 concurrent callers must share ONE underlying CLI probe pass (2 execs for agy usage+models, NOT 12!)
    const results = await Promise.all([
      providers.getAllStatuses(),
      providers.getAllStatuses(),
      providers.getAllStatuses(),
      providers.getAccessReadiness(),
      providers.getAccessReadiness(),
      providers.getAllStatuses(),
    ]);
    assert.equal(execCount, 2, "Concurrent getAllStatuses/getAccessReadiness must coalesce into a single CLI probe pass");
    assert.equal(results[0].statuses["antigravity-cli"].authenticated, true);

    // Subsequent call within TTL hits cache with zero extra CLI spawns
    const cached = await providers.getAllStatuses();
    assert.equal(execCount, 2);
    assert.equal(cached.statuses["antigravity-cli"].authenticated, true);
    assert.equal(providers.getCachedReadiness()?.authenticatedProviders?.includes("antigravity-cli"), true);

    // Invalidation forces a fresh probe on next call
    providers.invalidateReadinessCache();
    await providers.getAllStatuses();
    assert.equal(execCount, 4);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
