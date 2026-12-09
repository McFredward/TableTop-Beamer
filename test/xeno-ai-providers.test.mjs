import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { createXenoCredentialsStore, maskApiKey } from "../src/server/xeno-ai-credentials.mjs";
import {
  createXenoAiProviders,
  extractJsonFromText,
  normalizeParsedDecision,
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
      spawned.push({ bin, args });
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.stdin = { write() {}, end() {} };
      setImmediate(async () => {
        if (bin === "codex") {
          const outIdx = args.indexOf("-o");
          if (outIdx !== -1) await writeFile(args[outIdx + 1], JSON.stringify(fakeDecision), "utf8");
          proc.stdout.emit("data", Buffer.from(JSON.stringify({ thread_id: "codex-thread-99" }) + "\n"));
        } else if (bin === "claude") {
          proc.stdout.emit("data", Buffer.from(JSON.stringify({ session_id: "claude-sess-7", structured_output: fakeDecision })));
        } else if (bin === "agy") {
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

    const rClaude = await providers.invokeStructured({ providerId: "claude-code-cli", systemPrompt: "S", userPrompt: "U", images: img });
    assert.equal(rClaude.sessionId, "claude-sess-7");
    assert.ok(spawned[1].args.includes("--json-schema"));

    const rAgy = await providers.invokeStructured({ providerId: "antigravity-cli", systemPrompt: "S", userPrompt: "U", images: img });
    assert.equal(rAgy.sessionId, "agy-conv-42");
    assert.ok(spawned[2].args.includes("--json-schema"));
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
      /Ungültiges API-Key-Format/,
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
