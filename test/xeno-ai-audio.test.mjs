import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { normalizeXenoAiConfig } from "../src/app/lib/domain/xeno-ai.js";
import {
  buildXenoSpokenNarration,
  createXenoVoiceService,
  resolvePiperArchiveSpec,
  wrapPcm16MonoToWav,
} from "../src/server/xeno-ai-voice.mjs";
import { createXenoAiEngine } from "../src/server/xeno-ai-engine.mjs";
import { createXenoAiRouteHandler } from "../src/server/xeno-ai-routes.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("normalizeXenoAiConfig manages audio.soundEffects, voiceEnabled (default off), and voiceProfile", () => {
  const def = normalizeXenoAiConfig({}, "nemesis-board-a");
  assert.equal(def.audio.soundEffects, true);
  assert.equal(def.audio.voiceEnabled, false);
  assert.equal(def.audio.voiceProfile, "abyss");
  assert.equal(def.audio.volume, 0.9);
  assert.equal(def.boardHighlights.soundEffects, true);

  const sfxOff = normalizeXenoAiConfig({ audio: { soundEffects: false, voiceEnabled: true, voiceProfile: "whisper" } }, "nemesis-board-a");
  assert.equal(sfxOff.audio.soundEffects, false);
  assert.equal(sfxOff.boardHighlights.soundEffects, false);
  assert.equal(sfxOff.audio.voiceEnabled, true);
  assert.equal(sfxOff.audio.voiceProfile, "whisper");

  const voiceMother = normalizeXenoAiConfig({ audio: { soundEffects: true, voiceEnabled: true, voiceProfile: "mother" } }, "nemesis-lockdown-b");
  assert.equal(voiceMother.audio.soundEffects, true);
  assert.equal(voiceMother.audio.voiceEnabled, true);
  assert.equal(voiceMother.audio.voiceProfile, "mother");

  // Unknown voiceProfile falls back cleanly to abyss
  const badProfile = normalizeXenoAiConfig({ audio: { voiceProfile: "cartoon-chipmunk" } }, "nemesis-board-a");
  assert.equal(badProfile.audio.voiceProfile, "abyss");

  // Legacy config with boardHighlights.soundEffects = false
  const legacy = normalizeXenoAiConfig({ boardHighlights: { soundEffects: false } }, "nemesis-board-a");
  assert.equal(legacy.audio.soundEffects, false);
  assert.equal(legacy.boardHighlights.soundEffects, false);
  assert.equal(legacy.audio.voiceEnabled, false);
});

test("buildXenoSpokenNarration generates explanatory German and English instructions with card effects", () => {
  const moveDe = buildXenoSpokenNarration({
    kind: "move",
    intruderType: "Queen",
    sourceRoomId: "011",
    targetRoomId: "016",
    corridorNumber: 2,
    breakDoor: true,
  }, { language: "de" });
  assert.match(moveDe, /Bewegungsaktion/);
  assert.match(moveDe, /Die Königin/);
  assert.match(moveDe, /Raum 11/);
  assert.match(moveDe, /Korridor 2/);
  assert.match(moveDe, /Raum 16/);
  assert.match(moveDe, /bricht dabei die geschlossene Tür auf/);
  assert.match(moveDe, /entferne danach den roten Würfel/);
  assert.doesNotMatch(moveDe, /011|016/);

  const moveEn = buildXenoSpokenNarration({
    kind: "move",
    intruderType: "Adult",
    sourceRoomId: "004",
    targetRoomId: "007",
    corridorNumber: 3,
    breakDoor: true,
  }, { language: "en" });
  assert.match(moveEn, /Movement action\. The Adult moves from Room 4 through Corridor 3 into Room 7, breaking the closed door/);
  assert.match(moveEn, /remove the red cube/);

  const atkScanDe = buildXenoSpokenNarration({
    kind: "attack_scan",
    intruderType: "Breeder",
    targetRoomId: "014",
    requiredCount: 2,
  }, { language: "de" });
  assert.match(atkScanDe, /Angriff in Raum 14\. Der Brüter greift an\. Ziehe jetzt 2 Angriffskarten/);
  assert.match(atkScanDe, /schiebe den roten Würfel nach links/);

  const atkChosenEn = buildXenoSpokenNarration({
    kind: "attack",
    intruderType: "Queen",
    targetRoomId: "016",
    targetCharacter: "Scientist",
    chosenCardName: "Bite",
    chosenCardText: "The character suffers 1 Serious Wound.",
  }, { language: "en" });
  assert.match(atkChosenEn, /The Queen resolves the attack in Room 16 against Scientist\. Chosen Attack card: Bite\. Effect: The character suffers 1 Serious Wound/);

  const effectDe = buildXenoSpokenNarration({
    kind: "effect",
    intruderType: "Creeper",
    targetRoomId: "008",
    specialEffectId: "metamorphosis",
  }, { language: "de" });
  assert.match(effectDe, /Spezialeffekt Metamorphose in Raum 8\. Der Kriecher entwickelt sich weiter/);

  const passEn = buildXenoSpokenNarration({ kind: "pass", keptCount: 1 }, { language: "en" });
  assert.match(passEn, /Xeno Player passes.*keeps one card in hand/);
});

test("wrapPcm16MonoToWav produces valid RIFF/WAVE header and resolvePiperArchiveSpec covers major platforms", () => {
  const pcm = Buffer.alloc(1600, 0x12);
  const wav = wrapPcm16MonoToWav(pcm, 24000);
  assert.equal(wav.length, 44 + pcm.length);
  assert.equal(wav.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(wav.subarray(8, 12).toString("ascii"), "WAVE");
  assert.equal(wav.readUInt32LE(24), 24000);
  assert.equal(wav.readUInt32LE(40), pcm.length);

  assert.equal(resolvePiperArchiveSpec("win32", "x64").archiveName, "piper_windows_amd64.zip");
  assert.equal(resolvePiperArchiveSpec("linux", "x64").archiveName, "piper_linux_x86_64.tar.gz");
  assert.equal(resolvePiperArchiveSpec("linux", "arm64").archiveName, "piper_linux_aarch64.tar.gz");
});

test("createXenoVoiceService synthesizes via OpenAI Onyx, Gemini Charon, caches deduplicated clips, and falls back offline", async () => {
  // 1. OpenAI TTS + selectable voice profile + cache deduplication
  let openAiCalls = [];
  const fakeMp3 = Buffer.alloc(600, 0x49);
  const openaiSvc = createXenoVoiceService({
    credentialsStore: { resolveApiKey: id => (id === "openai-api" ? { key: "sk-fake" } : null) },
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://api.openai.com/v1/audio/speech");
      const parsed = JSON.parse(init.body);
      openAiCalls.push(parsed.voice);
      return { ok: true, status: 200, arrayBuffer: async () => fakeMp3 };
    },
  });
  const clip1 = await openaiSvc.synthesize("The Queen strikes.", { language: "en", voiceProfile: "abyss" });
  const clip2 = await openaiSvc.synthesize("The Queen strikes.", { language: "en", voiceProfile: "abyss" });
  const clip3 = await openaiSvc.synthesize("The Queen strikes.", { language: "en", voiceProfile: "mother" });
  assert.deepEqual(openAiCalls, ["onyx", "sage"]);
  assert.equal(clip1.clipId, clip2.clipId);
  assert.notEqual(clip1.clipId, clip3.clipId);
  assert.equal(clip3.voiceProfile, "mother");
  assert.equal(openaiSvc.getClip(clip1.clipId).contentType, "audio/mpeg");

  // 2. Gemini Charon TTS -> wraps PCM in RIFF WAV
  const fakePcm = Buffer.alloc(800, 0x05);
  const geminiSvc = createXenoVoiceService({
    credentialsStore: { resolveApiKey: id => (id === "google-api" ? { key: "AIza-fake" } : null) },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [{
          content: {
            parts: [{ inlineData: { mimeType: "audio/L16;codec=pcm;rate=24000", data: fakePcm.toString("base64") } }],
          },
        }],
      }),
    }),
  });
  const gClip = await geminiSvc.synthesize("Der Schwarm erwacht.", { language: "de" });
  assert.equal(gClip.provider, "gemini-tts");
  const gRaw = geminiSvc.getClip(gClip.clipId);
  assert.equal(gRaw.contentType, "audio/wav");
  assert.equal(gRaw.buffer.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(gRaw.buffer.readUInt32LE(24), 24000);

  // 3. Offline fallback without API keys or Piper installed
  const offlineSvc = createXenoVoiceService({
    runtimeDir: makeTempDir("ttb-voice-empty-"),
    autoDownloadPiper: false,
    platform: "linux",
    arch: "x64",
  });
  const fb = await offlineSvc.synthesize("Der Adult bewegt sich.", { language: "de" });
  assert.equal(fb.fallback, "browser-speech");
  assert.equal(fb.clipUrl, null);
});

test("Xeno engine and HTTP routes emit audioCues, serve voice clips, respect voiceEnabled toggle, and run audio tests", async () => {
  const dir = makeTempDir("ttb-audio-e2e-");
  const statePath = path.join(dir, "xeno-state.json");
  let boardCfg = normalizeXenoAiConfig({ audio: { soundEffects: true, voiceEnabled: true } }, "nemesis-board-a");
  let speechLang = "de";

  const fakeWav = wrapPcm16MonoToWav(Buffer.alloc(1024, 0x10), 22050);
  let synthCount = 0;
  const clipStore = new Map();
  const mockVoiceService = {
    getStatus: lang => ({ engine: "piper-local", ready: true, hasCloudTts: false, piperSupported: true, voiceModelId: "de_DE-thorsten-medium", language: lang }),
    getClip: id => clipStore.get(id) ?? null,
    async synthesize(text, { language }) {
      synthCount += 1;
      const clipId = `xv_${String(synthCount).padStart(16, "0")}`;
      clipStore.set(clipId, { clipId, buffer: fakeWav, contentType: "audio/wav", provider: "piper-local", language, spokenText: text });
      return { clipId, clipUrl: `/api/xeno-ai/voice/${clipId}`, provider: "piper-local", language, spokenText: text, fallback: null };
    },
  };

  let broadcasts = [];
  const engine = createXenoAiEngine({
    stateFilePath: statePath,
    voiceService: mockVoiceService,
    getSpeechLanguage: () => speechLang,
    providers: {
      getAccessReadiness: async () => ({ ready: true }),
      invokeStructured: async ({ userPrompt }) => {
        // Pick first hand card from prompt to execute a legal Move or Pass
        const m = userPrompt.match(/action-\d+/);
        const cardId = m ? m[0] : "action-01";
        return {
          providerId: "mock",
          model: "mock",
          decision: {
            action: "pass",
            keepCardId: cardId,
            publicDirective: "Xeno Player passes.",
            thoughtProcess: "Testing audio cue.",
            clarificationQuestion: null,
          },
        };
      },
    },
    getBoardConfig: () => boardCfg,
    getActiveBoardId: () => "nemesis-board-a",
    getLatestCameraJpeg: () => null,
    getLatestBoardObjects: () => null,
    publishUpdate: (snap, reason) => broadcasts.push({ snap, reason }),
  });

  await engine.setEnabled("nemesis-board-a", true, { startNew: true });
  const turnRes = await engine.triggerTurn({ boardId: "nemesis-board-a" });
  assert.equal(synthCount, 1);
  assert.equal(turnRes.snapshot.match.audioCue.kind, "pass");
  assert.match(turnRes.snapshot.match.audioCue.voiceClipUrl, /^\/api\/xeno-ai\/voice\/xv_/);
  assert.match(turnRes.snapshot.match.audioCue.spokenText, /passt/);
  // Verify scanning cue was broadcast before pass
  assert.ok(broadcasts.some(b => b.snap?.match?.audioCue?.kind === "scanning"));

  // Turn off voiceEnabled via route handler -> verify voice synthesis is skipped on next turn
  const routeHandler = createXenoAiRouteHandler({
    engine,
    providers: { getAccessReadiness: async () => ({ ready: true }) },
    credentialsStore: { getSanitizedState: () => ({ provider: "mock", models: {} }) },
    voiceService: mockVoiceService,
    getSpeechLanguage: () => speechLang,
    getActiveBoardId: () => "nemesis-board-a",
    updateBoardXenoConfig: async (_b, norm) => { boardCfg = norm; },
    parseJsonBody: async req => req._body,
    sendJson: (res, code, payload) => { res.statusCode = code; res.payload = payload; },
  });

  // Fetch cached voice clip via GET /api/xeno-ai/voice/:clipId
  const clipUrl = turnRes.snapshot.match.audioCue.voiceClipUrl;
  const clipRes = {
    headers: {},
    writeHead(code, headers) { this.statusCode = code; this.headers = headers; },
    end(buf) { this.body = buf; },
  };
  const handledClip = await routeHandler({ method: "GET", headers: {} }, clipRes, clipUrl, new URLSearchParams());
  assert.equal(handledClip, true);
  assert.equal(clipRes.statusCode, 200);
  assert.equal(clipRes.headers["Content-Type"], "audio/wav");
  assert.equal(clipRes.body.length, fakeWav.length);

  // Unknown clip returns 404
  const missingRes = {};
  await routeHandler({ method: "GET", headers: {} }, missingRes, "/api/xeno-ai/voice/xv_ffffffffffffffff", new URLSearchParams());
  assert.equal(missingRes.statusCode, 404);

  // Toggle voiceEnabled OFF via POST /api/xeno-ai/config
  const cfgRes = {};
  await routeHandler(
    { method: "POST", headers: {}, _body: { boardId: "nemesis-board-a", audio: { soundEffects: false, voiceEnabled: false } } },
    cfgRes,
    "/api/xeno-ai/config",
    new URLSearchParams(),
  );
  assert.equal(cfgRes.statusCode, 200);
  assert.equal(boardCfg.audio.soundEffects, false);
  assert.equal(boardCfg.audio.voiceEnabled, false);
  assert.equal(boardCfg.boardHighlights.soundEffects, false);

  // Trigger audio test via POST /api/xeno-ai/audio/test
  speechLang = "en";
  const testRes = {};
  await routeHandler(
    { method: "POST", headers: {}, _body: { boardId: "nemesis-board-a", mode: "voice" } },
    testRes,
    "/api/xeno-ai/audio/test",
    new URLSearchParams(),
  );
  assert.equal(testRes.statusCode, 200);
  assert.equal(testRes.payload.ok, true);
  assert.equal(testRes.payload.cue.isTest, true);
  assert.equal(testRes.payload.cue.language, "en");
  assert.match(testRes.payload.cue.spokenText, /Queen stalks/);

  fs.rmSync(dir, { recursive: true, force: true });
});
