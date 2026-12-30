import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  XENO_VOICE_MODELS,
  normalizeXenoAiConfig,
  normalizeXenoVoiceModel,
} from "../builtin-addons/nemesis/page/domain/xeno-ai.js";
import {
  buildVenvEnv,
  createXenoVoiceService,
  resolvePiperArchiveSpec,
  resolveTorchWheelIndexes,
  wrapPcm16MonoToWav,
} from "../src/server/xeno-ai-voice.mjs";
import { buildXenoSpokenNarration } from "../builtin-addons/nemesis/server/xeno-ai-narration.mjs";
import { createXenoAiEngine } from "../builtin-addons/nemesis/server/xeno-ai-engine.mjs";
import { createXenoAiRouteHandler } from "../builtin-addons/nemesis/server/xeno-ai-routes.mjs";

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
  assert.equal(legacy.audio.voiceModel, "");

  // Voice model normalization & catalog coverage
  assert.ok(XENO_VOICE_MODELS.length >= 7);
  for (const m of XENO_VOICE_MODELS) {
    assert.ok(m.id && m.label && m.shortTag && m.description && m.installSummary && m.downloadSize && m.vramHint && m.languages);
    assert.equal(normalizeXenoVoiceModel(m.id), m.id);
  }
  assert.equal(normalizeXenoVoiceModel("unknown-tts"), "");
  assert.equal(normalizeXenoAiConfig({ audio: { voiceModel: "chatterbox" } }, "nemesis-board-a").audio.voiceModel, "chatterbox");
  assert.equal(normalizeXenoAiConfig({ audio: { voiceModel: "invalid-model" } }, "nemesis-board-a").audio.voiceModel, "");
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

  const larvaDe = buildXenoSpokenNarration({
    kind: "attack",
    intruderType: "Larva",
    targetRoomId: "012",
    targetCharacter: "Pilot",
    attackDrawCount: 3,
  }, { language: "de" });
  assert.match(larvaDe, /Keine Angriffskarten ziehen/);
  assert.match(larvaDe, /Kontaminationskarte/);

  const larvaEn = buildXenoSpokenNarration({
    kind: "attack",
    intruderType: "Larva",
    targetRoomId: "012",
    targetCharacter: "Pilot",
    attackDrawCount: 3,
  }, { language: "en" });
  assert.match(larvaEn, /Do not draw Intruder Attack cards/i);
  assert.match(larvaEn, /Contamination card/i);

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
  assert.match(atkScanDe, /Lege sie offen in das dunkle Scanfeld und entferne danach den roten Würfel zum Scannen/);

  // When pad is already empty after a scan (padOccupied: false), narration prompts dropping cube for next turn instead of removing it!
  const postScanEmptyEn = buildXenoSpokenNarration({
    kind: "event_chosen",
    chosenCardName: "Elevator Shutdown",
    chosenCardText: "Place a Malfunction marker in each Elevator Room.",
  }, { language: "en", markerPadEnabled: true, padOccupied: false });
  assert.match(postScanEmptyEn, /Drop the red cube back on the pad when it is the Intruder Player's turn again/);
  assert.doesNotMatch(postScanEmptyEn, /remove the red cube/i);

  const atkChosenEn = buildXenoSpokenNarration({
    kind: "attack",
    intruderType: "Queen",
    targetRoomId: "016",
    targetCharacter: "Scientist",
    chosenCardName: "Bite",
    chosenCardText: "The character suffers 1 Serious Wound.",
  }, { language: "en" });
  assert.match(atkChosenEn, /The Queen resolves the attack in Room 16 against Scientist\. Chosen Attack card: Bite\. Effect: Scientist suffers 1 Serious Wound/);

  // German attack card personalizes "Der Charakter" / "The Character" AND localizes English ring prefixes!
  const atkChosenDe = buildXenoSpokenNarration({
    kind: "attack",
    intruderType: "Adult",
    targetRoomId: "021",
    targetCharacter: "Blue ring — CEO",
    chosenCardName: "SCRATCH",
    chosenCardText: "The Character suffers 1 Light Wound and receives 1 Contamination card.",
  }, { language: "de" });
  assert.match(atkChosenDe, /gegen CEO \(blauer Ring\)/);
  assert.match(atkChosenDe, /Effekt: CEO \(blauer Ring\) suffers 1 Light Wound/);
  assert.doesNotMatch(atkChosenDe, /\bThe Character\b|\bder Charakter\b/i);

  // Pursuit narration in German names the exact targeted Character with localized ring color!
  const pursuitDe = buildXenoSpokenNarration({
    kind: "effect",
    specialEffectId: "pursuit",
    targetRoomId: "016",
    targetCharacter: "Red ring — Sträfling",
  }, { language: "de" });
  assert.match(pursuitDe, /Spezialeffekt Verfolgung in Raum 16\. Sträfling \(roter Ring\) muss sofort einen Geräuschwurf durchführen/);

  const effectDe = buildXenoSpokenNarration({
    kind: "effect",
    intruderType: "Creeper",
    targetRoomId: "008",
    specialEffectId: "metamorphosis",
  }, { language: "de" });
  assert.match(effectDe, /Spezialeffekt Metamorphose\. Jeder Charakter mit einer Larve stirbt sofort/);
  assert.match(effectDe, /scannen ihre Kontaminationskarten/);

  const passEn = buildXenoSpokenNarration({ kind: "pass", keptCount: 1 }, { language: "en" });
  assert.match(passEn, /Intruder Player passes.*keeps one card in hand/);

  // Button-only mode (markerPadEnabled: false) omits red cube wording cleanly
  const moveBtnDe = buildXenoSpokenNarration({
    kind: "move",
    intruderType: "Queen",
    sourceRoomId: "011",
    targetRoomId: "016",
    corridorNumber: 2,
  }, { language: "de", markerPadEnabled: false });
  assert.doesNotMatch(moveBtnDe, /roten Würfel/);
  assert.match(moveBtnDe, /Dashboard/);

  // Real downloaded CC0 board-scanning audio asset exists on disk
  const scanSfxPath = path.join(process.cwd(), "builtin-addons/nemesis/resources/sounds/xeno/xeno-board-scan.mp3");
  assert.ok(fs.existsSync(scanSfxPath) && fs.statSync(scanSfxPath).size > 20_000, "xeno-board-scan.mp3 must exist");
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

  // Smart environment-aware PyTorch wheel index resolution & venv env activation
  assert.deepEqual(resolveTorchWheelIndexes("qwen3-0.6b", { backend: "cuda", cudaVersion: 12.8 }), [
    "https://download.pytorch.org/whl/cu128",
    "https://download.pytorch.org/whl/cu126",
    "https://download.pytorch.org/whl/cu124",
  ]);
  assert.deepEqual(resolveTorchWheelIndexes("qwen3-0.6b", { backend: "cuda", cudaVersion: 12.4 }), [
    "https://download.pytorch.org/whl/cu124",
    "https://download.pytorch.org/whl/cu121",
  ]);
  assert.equal(resolveTorchWheelIndexes("chatterbox", { backend: "cuda", cudaVersion: 12.8 })[0],
    "https://download.pytorch.org/whl/cu124");
  assert.equal(resolveTorchWheelIndexes("kokoro", { backend: "cuda", cudaVersion: 12.8 }).at(-1), null);
  assert.deepEqual(resolveTorchWheelIndexes("kokoro", { backend: "cpu" }), [null]);

  const winEnv = buildVenvEnv({
    venvDir: "D:\\proj\\venv-kokoro",
    pyBin: "D:\\proj\\venv-kokoro\\Scripts\\python.exe",
    uvBin: "D:\\proj\\.vision\\uv.exe",
    uvCacheDir: "D:\\proj\\uv-cache",
    baseEnv: { Path: "C:\\Windows\\System32" },
    platform: "win32",
  });
  assert.equal(winEnv.VIRTUAL_ENV, "D:\\proj\\venv-kokoro");
  assert.equal(winEnv.UV_PYTHON, "D:\\proj\\venv-kokoro\\Scripts\\python.exe");
  assert.equal(winEnv.UV_PYTHON_DOWNLOADS, "automatic");
  assert.equal(winEnv.HF_HUB_DISABLE_SYMLINKS_WARNING, "1");
  assert.ok(winEnv.Path.startsWith("D:\\proj\\venv-kokoro\\Scripts;D:\\proj\\.vision;"));
  assert.equal(winEnv.PATH, winEnv.Path);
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

test("Warm persistent GPU worker JSON-lines protocol synthesizes via Qwen3-TTS VoiceDesign and shuts down cleanly", async () => {
  const dir = makeTempDir("ttb-gpu-rpc-");
  const pyDir = path.join(dir, "venv-gpu", process.platform === "win32" ? "Scripts" : "bin");
  fs.mkdirSync(pyDir, { recursive: true });
  // Symlink / wrapper to python3 or node? Use a tiny node script or python3! Let's use python3 symlink on Linux.
  const pythonExec = process.platform === "win32" ? "python.exe" : "python";
  const realPy = "/usr/bin/python3";
  if (fs.existsSync(realPy)) {
    fs.symlinkSync(realPy, path.join(pyDir, pythonExec));
    fs.writeFileSync(path.join(dir, "qwen3-tts-ready.json"), JSON.stringify({ modelId: "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign" }));

    const mockWorker = path.join(dir, "mock_worker.py");
    fs.writeFileSync(mockWorker, [
      "import base64, json, struct, sys",
      "sys.stdout.write(json.dumps({'event':'ready','device':'cuda:0','gpuName':'Mock RTX 4090','attnImpl':'sdpa','loadMs':42}) + '\\n')",
      "sys.stdout.flush()",
      "for line in sys.stdin:",
      "  req = json.loads(line)",
      "  if req.get('cmd') == 'shutdown':",
      "    sys.stdout.write(json.dumps({'id': req.get('id'), 'ok': True}) + '\\n')",
      "    sys.stdout.flush()",
      "    break",
      "  pcm = b'\\x00\\x00' * 400",
      "  hdr = b'RIFF' + struct.pack('<I', 36 + len(pcm)) + b'WAVEfmt ' + struct.pack('<IHHIIHH', 16, 1, 1, 24000, 48000, 2, 16) + b'data' + struct.pack('<I', len(pcm))",
      "  sys.stdout.write(json.dumps({'id': req['id'], 'ok': True, 'wavBase64': base64.b64encode(hdr + pcm).decode('ascii'), 'sampleRate': 24000, 'elapsedMs': 1180, 'device': 'cuda:0', 'gpuName': 'Mock RTX 4090'}) + '\\n')",
      "  sys.stdout.flush()",
    ].join("\n"));

    const svc = createXenoVoiceService({
      runtimeDir: dir,
      workerScriptPath: mockWorker,
      gpuHardware: { supported: true, backend: "cuda", gpuName: "Mock RTX 4090", vramMb: 24564 },
    });

    const st0 = svc.getStatus("de", "whisper");
    assert.equal(st0.engine, "qwen3-tts-gpu");
    assert.equal(st0.gpuInstalled, true);

    const clip = await svc.synthesize("Die Königin greift in Raum 16 an.", { language: "de", voiceProfile: "whisper" });
    assert.equal(clip.provider, "qwen3-tts-gpu");
    assert.equal(clip.elapsedMs, 1180);
    const raw = svc.getClip(clip.clipId);
    assert.equal(raw.contentType, "audio/wav");
    assert.equal(raw.buffer.subarray(0, 4).toString("ascii"), "RIFF");
    assert.equal(raw.buffer.readUInt32LE(24), 24000);
    assert.equal(svc.getStatus("de", "whisper").gpuWarm, true);

    svc.shutdown();
    assert.equal(svc.getStatus("de", "whisper").gpuWarm, false);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test("Xeno engine broadcasts visual + SFX immediately and streams voice_only follow-up for async GPU synthesis", async () => {
  const dir = makeTempDir("ttb-async-voice-");
  const statePath = path.join(dir, "xeno-state.json");
  const boardCfg = normalizeXenoAiConfig({ audio: { soundEffects: true, voiceEnabled: true, voiceProfile: "abyss" } }, "nemesis-board-a");
  const fakeWav = wrapPcm16MonoToWav(Buffer.alloc(1024, 0x08), 24000);

  const mockSlowGpuVoice = {
    getStatus: () => ({ engine: "qwen3-tts-gpu", ready: true, gpuInstalled: true, gpuWarm: true }),
    getClip: () => ({ buffer: fakeWav, contentType: "audio/wav" }),
    async synthesize(text) {
      await new Promise(r => setTimeout(r, 320)); // > 180ms inline grace window
      return {
        clipId: "xv_0000000000000099",
        clipUrl: "/api/xeno-ai/voice/xv_0000000000000099",
        provider: "qwen3-tts-gpu",
        voiceProfile: "abyss",
        language: "de",
        spokenText: text,
        elapsedMs: 320,
        fallback: null,
      };
    },
  };

  const reasons = [];
  let lastCue = null;
  const engine = createXenoAiEngine({
    stateFilePath: statePath,
    voiceService: mockSlowGpuVoice,
    getSpeechLanguage: () => "de",
    providers: {
      getAccessReadiness: async () => ({ ready: true }),
      invokeStructured: async ({ userPrompt }) => {
        const m = userPrompt.match(/action-\d+/);
        return {
          providerId: "mock",
          model: "mock",
          decision: {
            action: "pass",
            keepCardId: m ? m[0] : "action-01",
            publicDirective: "Pass.",
            thoughtProcess: "Async voice test.",
            clarificationQuestion: null,
          },
        };
      },
    },
    getBoardConfig: () => boardCfg,
    getActiveBoardId: () => "nemesis-board-a",
    getLatestCameraJpeg: () => null,
    getLatestBoardObjects: () => null,
    publishUpdate: (snap, reason) => {
      reasons.push(reason);
      if (snap?.match?.audioCue) lastCue = snap.match.audioCue;
    },
  });

  await engine.setEnabled("nemesis-board-a", true, { startNew: true });
  const t0 = Date.now();
  const res = await engine.triggerTurn({ boardId: "nemesis-board-a" });
  const turnElapsed = Date.now() - t0;
  // Returned promptly without waiting the full 320ms GPU synthesis time
  assert.equal(res.snapshot.match.audioCue.kind, "pass");
  assert.equal(res.snapshot.match.audioCue.voiceClipUrl, null);
  assert.ok(turnElapsed < 300, `Expected immediate visual return, took ${turnElapsed}ms`);

  // Wait for background GPU voice follow-up cue
  await new Promise(r => setTimeout(r, 250));
  assert.ok(reasons.includes("xeno-ai-voice-ready"));
  assert.equal(lastCue?.kind, "voice_only");
  assert.equal(lastCue?.voiceClipUrl, "/api/xeno-ai/voice/xv_0000000000000099");
  assert.equal(lastCue?.voiceProvider, "qwen3-tts-gpu");

  fs.rmSync(dir, { recursive: true, force: true });
});

test("Multi-model voice service tracks per-model installation, switches warm engines, and blocks unselected voice tests", async () => {
  const dir = makeTempDir("ttb-multimodel-voice-");
  const binSub = process.platform === "win32" ? "Scripts" : "bin";
  const pyName = process.platform === "win32" ? "python.exe" : "python";
  const realPy = "/usr/bin/python3";

  // 1. CPU-only host with OpenAI key: GPU models report canInstall=false, Kokoro/Piper canInstall=true, openai-tts installed=true
  const cpuSvc = createXenoVoiceService({
    runtimeDir: dir,
    gpuHardware: { supported: false, backend: "none", gpuName: null, vramMb: null },
    credentialsStore: { resolveApiKey: id => (id === "openai-api" ? { key: "sk-live-test" } : null) },
  });
  const stUnselected = cpuSvc.getStatus("de", "abyss", "");
  assert.equal(stUnselected.selectedModel, "");
  assert.equal(stUnselected.selectedModelReady, false);
  assert.equal(stUnselected.models["qwen3-0.6b"].installed, false);
  assert.equal(stUnselected.models["qwen3-0.6b"].canInstall, false);
  assert.equal(stUnselected.models.chatterbox.canInstall, false);
  assert.equal(stUnselected.models.kokoro.canInstall, true);
  assert.equal(stUnselected.models.piper.canInstall, true);
  assert.equal(stUnselected.models["openai-tts"].installed, true);
  assert.equal(stUnselected.models["openai-tts"].canInstall, false);
  assert.equal(stUnselected.models["gemini-tts"].installed, false);

  const stOpenAi = cpuSvc.getStatus("de", "abyss", "openai-tts");
  assert.equal(stOpenAi.selectedModel, "openai-tts");
  assert.equal(stOpenAi.selectedModelReady, true);

  // Strict explicit voiceModel for an uninstalled model refuses silent fallback
  await assert.rejects(
    () => cpuSvc.synthesize("Test line.", { language: "en", voiceModel: "chatterbox", voiceProfile: "abyss" }),
    /not installed yet/i,
  );

  // 2. Engine + route gating: voice test returns 400 when no installed voiceModel is selected, while sfx still returns 200
  const statePath = path.join(dir, "xeno-state.json");
  let boardCfg = normalizeXenoAiConfig({ audio: { soundEffects: true, voiceEnabled: false, voiceModel: "" } }, "nemesis-board-a");
  const engine = createXenoAiEngine({
    stateFilePath: statePath,
    voiceService: cpuSvc,
    getSpeechLanguage: () => "en",
    providers: { getAccessReadiness: async () => ({ ready: true }) },
    getBoardConfig: () => boardCfg,
    getActiveBoardId: () => "nemesis-board-a",
    getLatestCameraJpeg: () => null,
    getLatestBoardObjects: () => null,
    publishUpdate: () => {},
  });
  const routeHandler = createXenoAiRouteHandler({
    engine,
    providers: { getAccessReadiness: async () => ({ ready: true }) },
    credentialsStore: { getSanitizedState: () => ({ provider: "mock", models: {} }) },
    voiceService: cpuSvc,
    getSpeechLanguage: () => "en",
    getActiveBoardId: () => "nemesis-board-a",
    updateBoardXenoConfig: async (_b, norm) => { boardCfg = norm; },
    parseJsonBody: async req => req._body,
    sendJson: (res, code, payload) => { res.statusCode = code; res.payload = payload; },
  });

  const blockedVoiceTest = {};
  await routeHandler(
    { method: "POST", headers: {}, _body: { boardId: "nemesis-board-a", mode: "voice" } },
    blockedVoiceTest,
    "/api/xeno-ai/audio/test",
    new URLSearchParams(),
  );
  assert.equal(blockedVoiceTest.statusCode, 400);
  assert.equal(blockedVoiceTest.payload.ok, false);
  assert.match(blockedVoiceTest.payload.error, /install a Voice Model/i);

  const sfxTest = {};
  await routeHandler(
    { method: "POST", headers: {}, _body: { boardId: "nemesis-board-a", mode: "sfx", kind: "attack" } },
    sfxTest,
    "/api/xeno-ai/audio/test",
    new URLSearchParams(),
  );
  assert.equal(sfxTest.statusCode, 200);
  assert.equal(sfxTest.payload.ok, true);

  // Dashboard AI Xeno Player option is visible by default (still Off until enabled), while AI Thoughts viewer is disabled by default
  assert.equal(engine.getPublicSnapshot("nemesis-board-a").showInDashboard, true);
  assert.equal(engine.getPublicSnapshot("nemesis-board-a").allowThoughtViewer, false);
  const visOff = {};
  await routeHandler(
    { method: "POST", headers: {}, _body: { boardId: "nemesis-board-a", showInDashboard: false } },
    visOff,
    "/api/xeno-ai/ui-visibility",
    new URLSearchParams(),
  );
  assert.equal(visOff.statusCode, 200);
  assert.equal(visOff.payload.showInDashboard, false);
  const visOn = {};
  await routeHandler(
    { method: "POST", headers: {}, _body: { boardId: "nemesis-board-a", showInDashboard: true, allowThoughtViewer: true } },
    visOn,
    "/api/xeno-ai/ui-visibility",
    new URLSearchParams(),
  );
  assert.equal(visOn.statusCode, 200);
  assert.equal(visOn.payload.showInDashboard, true);
  assert.equal(visOn.payload.allowThoughtViewer, true);

  // 3. Multi-engine warm GPU worker switching (qwen3-0.6b -> chatterbox)
  if (fs.existsSync(realPy)) {
    const gpuPyDir = path.join(dir, "venv-gpu", binSub);
    const cbPyDir = path.join(dir, "venv-chatterbox", binSub);
    fs.mkdirSync(gpuPyDir, { recursive: true });
    fs.mkdirSync(cbPyDir, { recursive: true });
    fs.symlinkSync(realPy, path.join(gpuPyDir, pyName));
    fs.symlinkSync(realPy, path.join(cbPyDir, pyName));
    fs.writeFileSync(path.join(dir, "qwen3-0.6b-ready.json"), JSON.stringify({ engine: "qwen3-0.6b" }));
    fs.writeFileSync(path.join(dir, "chatterbox-ready.json"), JSON.stringify({ engine: "chatterbox" }));

    const mockWorker = path.join(dir, "multi_worker.py");
    fs.writeFileSync(mockWorker, [
      "import argparse, base64, json, struct, sys",
      "ap = argparse.ArgumentParser()",
      "ap.add_argument('--engine', default='qwen3-1.7b')",
      "ap.add_argument('--preload-only', action='store_true')",
      "args = ap.parse_args()",
      "sys.stdout.write(json.dumps({'event':'ready','engine':args.engine,'device':'cuda:0','gpuName':'Mock RTX 4090','attnImpl':'sdpa','loadMs':20}) + '\\n')",
      "sys.stdout.flush()",
      "for line in sys.stdin:",
      "  req = json.loads(line)",
      "  if req.get('cmd') == 'shutdown':",
      "    sys.stdout.write(json.dumps({'id': req.get('id'), 'ok': True}) + '\\n')",
      "    sys.stdout.flush()",
      "    break",
      "  pcm = b'\\x00\\x00' * 320",
      "  hdr = b'RIFF' + struct.pack('<I', 36 + len(pcm)) + b'WAVEfmt ' + struct.pack('<IHHIIHH', 16, 1, 1, 24000, 48000, 2, 16) + b'data' + struct.pack('<I', len(pcm))",
      "  sys.stdout.write(json.dumps({'id': req['id'], 'ok': True, 'engine': args.engine, 'wavBase64': base64.b64encode(hdr + pcm).decode('ascii'), 'sampleRate': 24000, 'elapsedMs': 640, 'device': 'cuda:0', 'gpuName': 'Mock RTX 4090'}) + '\\n')",
      "  sys.stdout.flush()",
    ].join("\n"));

    const gpuSvc = createXenoVoiceService({
      runtimeDir: dir,
      workerScriptPath: mockWorker,
      gpuHardware: { supported: true, backend: "cuda", gpuName: "Mock RTX 4090", vramMb: 24564 },
    });

    const st6 = gpuSvc.getStatus("de", "abyss", "qwen3-0.6b");
    assert.equal(st6.selectedModelReady, true);
    assert.equal(st6.models["qwen3-0.6b"].installed, true);
    assert.equal(st6.models["qwen3-1.7b"].installed, false);
    assert.equal(st6.models.chatterbox.installed, true);

    const c1 = await gpuSvc.synthesize("Der Adult bewegt sich.", { language: "de", voiceModel: "qwen3-0.6b", voiceProfile: "abyss" });
    assert.equal(c1.provider, "qwen3-0.6b");
    assert.equal(gpuSvc.getStatus("de", "abyss", "qwen3-0.6b").models["qwen3-0.6b"].warm, true);

    const c2 = await gpuSvc.synthesize("Der Adult bewegt sich.", { language: "de", voiceModel: "chatterbox", voiceProfile: "abyss" });
    assert.equal(c2.provider, "chatterbox");
    const stCb = gpuSvc.getStatus("de", "abyss", "chatterbox");
    assert.equal(stCb.models.chatterbox.warm, true);
    assert.equal(stCb.models["qwen3-0.6b"].warm, false);

    gpuSvc.shutdown();
  }

  fs.rmSync(dir, { recursive: true, force: true });
});
