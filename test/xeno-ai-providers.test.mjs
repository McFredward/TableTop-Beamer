import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { createXenoCredentialsStore, maskApiKey } from "../src/server/xeno-ai-credentials.mjs";
import {
  buildOfficialInstallCommand,
  createXenoAiProviders,
  extractJsonFromText,
  normalizeParsedDecision,
  parseAgyModelsOutput,
  toGeminiSchema,
  XENO_TURN_DECISION_SCHEMA,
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

test("Anthropic, OpenAI, and Google API providers format multimodal requests and parse structured output", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ttb-prov-test-"));
  try {
    const store = createXenoCredentialsStore({
      filePath: path.join(dir, "creds.json"),
      env: {
        ANTHROPIC_API_KEY: "sk-ant-test",
        OPENAI_API_KEY: "sk-openai-test",
        GEMINI_API_KEY: "AIza-test",
      },
    });
    const requests = [];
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
    const fakeFetch = async (url, init) => {
      requests.push({ url, body: JSON.parse(init.body) });
      if (url.includes("anthropic.com")) {
        return { ok: true, status: 200, json: async () => ({ content: [{ type: "tool_use", input: sampleDecision }], usage: { input_tokens: 100 } }) };
      }
      if (url.includes("openai.com")) {
        return { ok: true, status: 200, json: async () => ({ id: "resp_1", output_text: JSON.stringify(sampleDecision) }) };
      }
      return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(sampleDecision) }] } }] }) };
    };

    const providers = createXenoAiProviders({ credentialsStore: store, fetchFn: fakeFetch });
    const fakeImg = [{ base64: Buffer.from("fakejpg").toString("base64"), mimeType: "image/jpeg" }];

    for (const providerId of ["anthropic-api", "openai-api", "google-api"]) {
      const res = await providers.invokeStructured({
        providerId,
        systemPrompt: "You are the Nemesis Hive Mind.",
        userPrompt: "Decide turn 1.",
        images: fakeImg,
        schema: XENO_TURN_DECISION_SCHEMA,
      });
      assert.equal(res.decision.action, "play");
      assert.equal(res.decision.cardId, "action-01");
      assert.equal(res.decision.tacticalMemory.revealedRooms["006"], "Laboratory");
    }
    assert.equal(requests.length, 3);
    assert.equal(requests[0].body.messages[0].content[0].type, "image");
    assert.equal(requests[1].body.input[0].content[1].type, "input_image");
    assert.ok(requests[2].body.contents[0].parts[0].inline_data.data);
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
    assert.deepEqual(buildOfficialInstallCommand("codex-cli").args, ["install", "-g", "@openai/codex"]);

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
