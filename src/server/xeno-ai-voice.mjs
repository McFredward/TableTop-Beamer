// On-the-fly deep neural TTS & localized action narration service for the AI Xeno Player.
// Zero npm dependencies. Uses strictly documented, official TTS engines:
//   Tier 1: Official OpenAI TTS (`gpt-4o-mini-tts` / `tts-1`, voice `onyx`) or
//           Official Google Gemini TTS (`gemini-2.5-flash-preview-tts`, voice `Charon`)
//           when an API key is configured.
//   Tier 2: Official local offline Piper Neural TTS (`rhasspy/piper` +
//           `de_DE-thorsten-medium` / `en_US-ryan-medium`), auto-downloaded on demand
//           into gitignored `config/xeno-voice-runtime/` (~150ms local synthesis).
//   Tier 3: Instant fallback — Windows `System.Speech` WAV synthesis, or client-side
//           `browser-speech` metadata if offline before Piper download completes.

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const PIPER_RELEASE_TAG = "2023.11.14-2";
const PIPER_RELEASE_BASE = `https://github.com/rhasspy/piper/releases/download/${PIPER_RELEASE_TAG}`;
const PIPER_VOICE_BASE = "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0";

export const PIPER_VOICES = Object.freeze({
  de: Object.freeze({
    id: "de_DE-thorsten-medium",
    onnxPath: "de/de_DE/thorsten/medium/de_DE-thorsten-medium.onnx",
    jsonPath: "de/de_DE/thorsten/medium/de_DE-thorsten-medium.onnx.json",
    defaultSampleRate: 22050,
  }),
  en: Object.freeze({
    id: "en_US-ryan-medium",
    onnxPath: "en/en_US/ryan/medium/en_US-ryan-medium.onnx",
    jsonPath: "en/en_US/ryan/medium/en_US-ryan-medium.onnx.json",
    defaultSampleRate: 22050,
  }),
});

const INTRUDER_LABELS_DE = Object.freeze({
  queen: "Die Königin",
  breeder: "Der Brüter",
  adult: "Der Adult",
  creeper: "Der Kriecher",
  larva: "Die Larve",
  "night stalker": "Der Nachtjäger",
  intruder: "Der Eindringling",
});

const INTRUDER_LABELS_EN = Object.freeze({
  queen: "The Queen",
  breeder: "The Breeder",
  adult: "The Adult",
  creeper: "The Creeper",
  larva: "The Larva",
  "night stalker": "The Night Stalker",
  intruder: "The Intruder",
});

const EFFECT_LABELS_DE = Object.freeze({
  pursuit: "Verfolgung",
  coordinated_hunt: "Koordinierte Jagd",
  planning: "Planung",
  metamorphosis: "Metamorphose",
  self_healing: "Selbstheilung",
});

const EFFECT_LABELS_EN = Object.freeze({
  pursuit: "Pursuit",
  coordinated_hunt: "Coordinated Hunt",
  planning: "Planning",
  metamorphosis: "Metamorphosis",
  self_healing: "Self-Healing",
});

function normalizeLanguage(lang) {
  return String(lang || "de").toLowerCase().startsWith("en") ? "en" : "de";
}

function cleanRoomNumber(roomId) {
  if (roomId == null) return "";
  const str = String(roomId).trim();
  if (!str) return "";
  if (/^\d+$/.test(str)) {
    const n = parseInt(str, 10);
    return Number.isFinite(n) ? String(n) : str;
  }
  return str;
}

function formatIntruderName(intruderType, lang) {
  const key = String(intruderType || "intruder").trim().toLowerCase();
  const table = lang === "de" ? INTRUDER_LABELS_DE : INTRUDER_LABELS_EN;
  if (table[key]) return table[key];
  const raw = String(intruderType || "").trim();
  if (!raw) return lang === "de" ? "Der Eindringling" : "The Intruder";
  return lang === "de" ? `Der ${raw}` : `The ${raw}`;
}

function cleanSpokenText(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .replace(/[•·|]+/g, ". ")
    .replace(/→|->/g, " ")
    .trim()
    .slice(0, 320);
}

/**
 * Build concise, ominous, tabletop-accurate spoken narration for a Xeno AI cue.
 */
export function buildXenoSpokenNarration(event, { language = "de" } = {}) {
  const lang = normalizeLanguage(language);
  const kind = String(event?.kind || "").toLowerCase();
  const intruder = formatIntruderName(event?.intruderType, lang);
  const fromRoom = cleanRoomNumber(event?.sourceRoomId);
  const toRoom = cleanRoomNumber(event?.targetRoomId);
  const corridor = event?.corridorNumber != null ? String(event.corridorNumber).trim() : "";

  if (kind === "test") {
    return lang === "de"
      ? "Der Schwarm erwacht. Die Königin bewegt sich durch die dunklen Korridore in Raum 16."
      : "The hive awakens. The Queen stalks through the dark corridors into Room 16.";
  }

  if (kind === "pass") {
    return lang === "de"
      ? "Der Schwarm zieht sich in die Schatten zurück. Der Xeno-Spieler passt."
      : "The hive withdraws into the shadows. The Xeno Player passes.";
  }

  if (kind === "move") {
    if (lang === "de") {
      let line = fromRoom && toRoom
        ? `${intruder} bewegt sich von Raum ${fromRoom}${corridor ? ` über Korridor ${corridor}` : ""} in Raum ${toRoom}.`
        : toRoom
          ? `${intruder} bewegt sich in Raum ${toRoom}.`
          : `${intruder} bewegt sich durch das Schiff.`;
      if (event?.breakDoor) {
        line = line.replace(/\.$/, "") + " und bricht die Tür auf.";
      }
      return cleanSpokenText(line);
    }
    let line = fromRoom && toRoom
      ? `${intruder} moves from Room ${fromRoom}${corridor ? ` through Corridor ${corridor}` : ""} into Room ${toRoom}.`
      : toRoom
        ? `${intruder} moves into Room ${toRoom}.`
        : `${intruder} moves through the ship.`;
    if (event?.breakDoor) {
      line = line.replace(/\.$/, "") + ", breaking the door.";
    }
    return cleanSpokenText(line);
  }

  if (kind === "attack_scan") {
    const count = Math.max(1, Number(event?.requiredCount) || 1);
    const roomPartDe = toRoom || fromRoom ? ` in Raum ${toRoom || fromRoom}` : "";
    const roomPartEn = toRoom || fromRoom ? ` in Room ${toRoom || fromRoom}` : "";
    if (lang === "de") {
      const cardsWord = count === 1 ? "eine Angriffskarte" : `${count} Angriffskarten`;
      return cleanSpokenText(`${intruder} greift${roomPartDe} an. Ziehe ${cardsWord} und schiebe den roten Würfel nach links.`);
    }
    const cardsWord = count === 1 ? "one attack card" : `${count} attack cards`;
    return cleanSpokenText(`${intruder} attacks${roomPartEn}. Draw ${cardsWord} and slide the red cube left to scan.`);
  }

  if (kind === "attack") {
    const roomPartDe = toRoom || fromRoom ? ` in Raum ${toRoom || fromRoom}` : "";
    const roomPartEn = toRoom || fromRoom ? ` in Room ${toRoom || fromRoom}` : "";
    const cardName = String(event?.chosenCardName || "").trim();
    if (cardName) {
      return lang === "de"
        ? cleanSpokenText(`${intruder} schlägt${roomPartDe} zu. Angriffskarte gewählt: ${cardName}.`)
        : cleanSpokenText(`${intruder} strikes${roomPartEn}. Attack card chosen: ${cardName}.`);
    }
    const count = Number(event?.attackDrawCount) || 0;
    if (count > 0) {
      return lang === "de"
        ? cleanSpokenText(`${intruder} greift${roomPartDe} an. Ziehe ${count === 1 ? "eine Angriffskarte" : `${count} Angriffskarten`}.`)
        : cleanSpokenText(`${intruder} attacks${roomPartEn}. Draw ${count === 1 ? "one attack card" : `${count} attack cards`}.`);
    }
    return lang === "de"
      ? cleanSpokenText(`${intruder} greift${roomPartDe} an.`)
      : cleanSpokenText(`${intruder} attacks${roomPartEn}.`);
  }

  if (kind === "event_scan") {
    const count = Math.max(1, Number(event?.requiredCount) || 2);
    return lang === "de"
      ? cleanSpokenText(`Ereignisphase. Ziehe ${count} Ereigniskarten und schiebe den roten Würfel nach links zum Scannen.`)
      : cleanSpokenText(`Event phase. Draw ${count} event cards and slide the red cube left to scan.`);
  }

  if (kind === "event_chosen") {
    const cardName = String(event?.chosenCardName || "").trim();
    if (cardName) {
      return lang === "de"
        ? cleanSpokenText(`Ereignis gewählt: ${cardName}.`)
        : cleanSpokenText(`Event chosen: ${cardName}.`);
    }
    return lang === "de" ? "Das Ereignis tritt ein." : "The event takes effect.";
  }

  if (kind === "effect") {
    const effId = String(event?.specialEffectId || "").toLowerCase();
    const effLabel = (lang === "de" ? EFFECT_LABELS_DE : EFFECT_LABELS_EN)[effId]
      || String(event?.specialEffectName || "").trim();
    const room = toRoom || fromRoom;
    if (effId === "self_healing") {
      return lang === "de"
        ? cleanSpokenText(`Selbstheilung${room ? ` in Raum ${room}` : ""}. ${intruder} heilt zwei Verletzungen.`)
        : cleanSpokenText(`Self-Healing${room ? ` in Room ${room}` : ""}. ${intruder} heals two injuries.`);
    }
    if (effId === "metamorphosis") {
      return lang === "de"
        ? cleanSpokenText(`Metamorphose${room ? ` in Raum ${room}` : ""}. ${intruder} entwickelt sich weiter.`)
        : cleanSpokenText(`Metamorphosis${room ? ` in Room ${room}` : ""}. ${intruder} evolves.`);
    }
    if (effId === "pursuit") {
      return lang === "de"
        ? cleanSpokenText(`Verfolgung. ${intruder} folgt der Beute${room ? ` in Raum ${room}` : ""}.`)
        : cleanSpokenText(`Pursuit. ${intruder} closes in${room ? ` on Room ${room}` : ""}.`);
    }
    if (effId === "coordinated_hunt") {
      return lang === "de"
        ? cleanSpokenText(`Koordinierte Jagd${room ? ` auf Raum ${room}` : ""}. Der Schwarm rückt zusammen.`)
        : cleanSpokenText(`Coordinated Hunt${room ? ` toward Room ${room}` : ""}. The hive converges.`);
    }
    if (effId === "planning") {
      return lang === "de"
        ? "Planung. Der Schwarm sammelt neue Kraft."
        : "Planning. The hive gathers strength.";
    }
    if (effLabel) {
      return lang === "de"
        ? cleanSpokenText(`${effLabel}${room ? ` in Raum ${room}` : ""}.`)
        : cleanSpokenText(`${effLabel}${room ? ` in Room ${room}` : ""}.`);
    }
  }

  if (event?.fallbackSummary) {
    return cleanSpokenText(event.fallbackSummary);
  }
  return "";
}

/**
 * Wrap raw 16-bit signed mono little-endian PCM bytes in a standard 44-byte RIFF/WAVE header.
 */
export function wrapPcm16MonoToWav(pcmBuffer, sampleRate = 22050) {
  const pcm = Buffer.isBuffer(pcmBuffer) ? pcmBuffer : Buffer.from(pcmBuffer);
  const channels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, 4, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, 4, "ascii");
  header.write("fmt ", 12, 4, "ascii");
  header.writeUInt32LE(16, 16); // PCM subchunk size
  header.writeUInt16LE(1, 20);  // AudioFormat = 1 (PCM)
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36, 4, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export function resolvePiperArchiveSpec(platform = process.platform, arch = process.arch) {
  if (platform === "win32") {
    return { archiveName: "piper_windows_amd64.zip", kind: "zip", binRelPath: path.join("piper", "piper.exe") };
  }
  if (platform === "linux" && arch === "x64") {
    return { archiveName: "piper_linux_x86_64.tar.gz", kind: "tgz", binRelPath: path.join("piper", "piper") };
  }
  if (platform === "linux" && arch === "arm64") {
    return { archiveName: "piper_linux_aarch64.tar.gz", kind: "tgz", binRelPath: path.join("piper", "piper") };
  }
  if (platform === "linux" && arch === "arm") {
    return { archiveName: "piper_linux_armv7l.tar.gz", kind: "tgz", binRelPath: path.join("piper", "piper") };
  }
  if (platform === "darwin" && arch === "arm64") {
    return { archiveName: "piper_macos_aarch64.tar.gz", kind: "tgz", binRelPath: path.join("piper", "piper") };
  }
  if (platform === "darwin" && arch === "x64") {
    return { archiveName: "piper_macos_x64.tar.gz", kind: "tgz", binRelPath: path.join("piper", "piper") };
  }
  return null;
}

function runSubprocess(cmd, args, { timeoutMs = 120_000, stdinBuffer = null, cwd = undefined } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, {
      cwd,
      stdio: [stdinBuffer != null ? "pipe" : "ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    let finished = false;
    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      try { proc.kill("SIGKILL"); } catch {}
      reject(new Error(`${cmd} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    proc.stdout.on("data", chunk => stdoutChunks.push(chunk));
    proc.stderr.on("data", chunk => stderrChunks.push(chunk));
    proc.on("error", err => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(err);
    });
    proc.on("close", code => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks);
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (code !== 0) {
        reject(new Error(`${cmd} exited with code ${code}: ${stderr.slice(0, 300)}`));
        return;
      }
      resolve({ stdout, stderr });
    });

    if (stdinBuffer != null) {
      proc.stdin.on("error", () => {});
      proc.stdin.end(stdinBuffer);
    }
  });
}

async function downloadFileToPath(url, destPath, { fetchImpl = globalThis.fetch, onProgress = null } = {}) {
  const res = await fetchImpl(url, { redirect: "follow", signal: AbortSignal.timeout(120_000) });
  if (!res.ok) {
    throw new Error(`Download failed (${res.status}) for ${url}`);
  }
  const totalBytes = Number(res.headers.get("content-length")) || 0;
  const reader = res.body?.getReader?.();
  const chunks = [];
  let loaded = 0;
  if (reader) {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
      loaded += value.byteLength;
      if (onProgress && totalBytes > 0) {
        onProgress(Math.min(1, loaded / totalBytes));
      }
    }
  } else {
    const ab = await res.arrayBuffer();
    chunks.push(Buffer.from(ab));
  }
  await mkdir(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.part.${process.pid}`;
  await writeFile(tmpPath, Buffer.concat(chunks));
  await rename(tmpPath, destPath);
}

export function createXenoVoiceService({
  runtimeDir,
  credentialsStore = null,
  fetchImpl = globalThis.fetch,
  autoDownloadPiper = false,
  maxCachedClips = 36,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const clipsById = new Map();
  const clipIdByHash = new Map();
  const installState = {
    installing: false,
    progress: 0,
    stage: "",
    error: null,
    promise: null,
  };

  function getPiperBinaryPath() {
    if (!runtimeDir) return null;
    const spec = resolvePiperArchiveSpec(platform, arch);
    if (!spec) return null;
    return path.join(runtimeDir, spec.binRelPath);
  }

  function getVoicePaths(language) {
    const lang = normalizeLanguage(language);
    const meta = PIPER_VOICES[lang] ?? PIPER_VOICES.de;
    if (!runtimeDir) return { meta, onnxFile: null, jsonFile: null };
    const voicesDir = path.join(runtimeDir, "voices");
    return {
      meta,
      onnxFile: path.join(voicesDir, `${meta.id}.onnx`),
      jsonFile: path.join(voicesDir, `${meta.id}.onnx.json`),
    };
  }

  function resolveCloudTtsProvider() {
    if (!credentialsStore?.resolveApiKey) return null;
    const openai = credentialsStore.resolveApiKey("openai-api");
    if (openai?.key) return { provider: "openai-tts", apiKey: openai.key };
    const google = credentialsStore.resolveApiKey("google-api");
    if (google?.key) return { provider: "gemini-tts", apiKey: google.key };
    return null;
  }

  function getStatus(language = "de") {
    const lang = normalizeLanguage(language);
    const cloud = resolveCloudTtsProvider();
    const binPath = getPiperBinaryPath();
    const { onnxFile, jsonFile, meta } = getVoicePaths(lang);
    const piperInstalled = Boolean(binPath && existsSync(binPath));
    const voiceInstalled = Boolean(onnxFile && jsonFile && existsSync(onnxFile) && existsSync(jsonFile));
    const localNeuralReady = piperInstalled && voiceInstalled;
    const engine = cloud
      ? cloud.provider
      : localNeuralReady
        ? "piper-local"
        : platform === "win32"
          ? "windows-speech"
          : "browser-speech";
    return {
      engine,
      ready: Boolean(cloud || localNeuralReady),
      hasCloudTts: Boolean(cloud),
      cloudProvider: cloud?.provider ?? null,
      piperSupported: Boolean(resolvePiperArchiveSpec(platform, arch)),
      piperInstalled,
      voiceInstalled,
      voiceModelId: meta.id,
      language: lang,
      installing: installState.installing,
      progress: installState.progress,
      stage: installState.stage,
      error: installState.error,
    };
  }

  function storeClip({ buffer, contentType, provider, language, spokenText, hashKey }) {
    const clipId = `xv_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const record = {
      clipId,
      clipUrl: `/api/xeno-ai/voice/${clipId}`,
      buffer,
      contentType,
      provider,
      language,
      spokenText,
      hashKey,
      createdAt: Date.now(),
    };
    clipsById.set(clipId, record);
    if (hashKey) clipIdByHash.set(hashKey, clipId);
    while (clipsById.size > maxCachedClips) {
      const oldestId = clipsById.keys().next().value;
      const oldest = clipsById.get(oldestId);
      clipsById.delete(oldestId);
      if (oldest?.hashKey && clipIdByHash.get(oldest.hashKey) === oldestId) {
        clipIdByHash.delete(oldest.hashKey);
      }
    }
    return record;
  }

  function getClip(clipId) {
    return clipsById.get(clipId) ?? null;
  }

  async function ensurePiperInstalled(language = "de") {
    const lang = normalizeLanguage(language);
    const spec = resolvePiperArchiveSpec(platform, arch);
    if (!runtimeDir || !spec) {
      throw new Error(`Local Piper neural voice is not supported on ${platform}/${arch}.`);
    }
    const binPath = getPiperBinaryPath();
    const { meta, onnxFile, jsonFile } = getVoicePaths(lang);
    const needBin = !existsSync(binPath);
    const needVoice = !existsSync(onnxFile) || !existsSync(jsonFile);
    if (!needBin && !needVoice) {
      return getStatus(lang);
    }
    if (installState.installing && installState.promise) {
      await installState.promise;
      // After current download finishes, check if the requested language still needs downloading
      if (existsSync(binPath) && existsSync(onnxFile) && existsSync(jsonFile)) {
        return getStatus(lang);
      }
    }

    installState.installing = true;
    installState.progress = 5;
    installState.error = null;
    installState.stage = needBin ? "Downloading local neural voice engine…" : `Downloading ${lang.toUpperCase()} neural voice…`;

    installState.promise = (async () => {
      try {
        await mkdir(runtimeDir, { recursive: true });
        if (!existsSync(binPath)) {
          const archivePath = path.join(runtimeDir, spec.archiveName);
          const archiveUrl = `${PIPER_RELEASE_BASE}/${spec.archiveName}`;
          installState.stage = "Downloading Piper neural voice runtime…";
          await downloadFileToPath(archiveUrl, archivePath, {
            fetchImpl,
            onProgress: pct => { installState.progress = Math.round(5 + pct * 35); },
          });
          installState.stage = "Extracting Piper runtime…";
          installState.progress = 42;
          if (spec.kind === "zip") {
            const psCmd = `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${runtimeDir.replace(/'/g, "''")}' -Force`;
            await runSubprocess("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psCmd], { timeoutMs: 90_000 });
          } else {
            await runSubprocess("tar", ["-xzf", archivePath, "-C", runtimeDir], { timeoutMs: 90_000 });
            try { await chmod(binPath, 0o755); } catch {}
          }
          await unlink(archivePath).catch(() => {});
          if (!existsSync(binPath)) {
            throw new Error(`Piper binary missing after extraction at ${binPath}`);
          }
        }

        if (!existsSync(jsonFile)) {
          installState.stage = `Downloading ${meta.id} config…`;
          installState.progress = 48;
          await downloadFileToPath(`${PIPER_VOICE_BASE}/${meta.jsonPath}`, jsonFile, { fetchImpl });
        }

        if (!existsSync(onnxFile)) {
          installState.stage = `Downloading ${lang === "de" ? "German" : "English"} deep neural voice model…`;
          installState.progress = 52;
          await downloadFileToPath(`${PIPER_VOICE_BASE}/${meta.onnxPath}`, onnxFile, {
            fetchImpl,
            onProgress: pct => { installState.progress = Math.round(52 + pct * 46); },
          });
        }

        installState.progress = 100;
        installState.stage = "Neural voice ready";
      } catch (err) {
        installState.error = err.message || String(err);
        installState.stage = "Voice installation failed";
        throw err;
      } finally {
        installState.installing = false;
      }
    })();

    await installState.promise;
    return getStatus(lang);
  }

  async function synthesizeOpenAi(text, apiKey) {
    const models = [
      {
        model: "gpt-4o-mini-tts",
        body: {
          model: "gpt-4o-mini-tts",
          voice: "onyx",
          input: text,
          response_format: "mp3",
          speed: 0.93,
          instructions: "Speak slowly in a low, cold, dark, serious sci-fi voice. Measured, menacing, and clear — never goofy, exaggerated, or cartoonish.",
        },
      },
      {
        model: "tts-1",
        body: {
          model: "tts-1",
          voice: "onyx",
          input: text,
          response_format: "mp3",
          speed: 0.92,
        },
      },
    ];
    let lastErr;
    for (const attempt of models) {
      const res = await fetchImpl("https://api.openai.com/v1/audio/speech", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(attempt.body),
        signal: AbortSignal.timeout(20_000),
      });
      if (res.ok) {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > 256) {
          return { buffer: buf, contentType: "audio/mpeg", provider: `openai-${attempt.model}` };
        }
      }
      const errTxt = await res.text().catch(() => "");
      lastErr = new Error(`OpenAI TTS (${attempt.model}) HTTP ${res.status}: ${errTxt.slice(0, 200)}`);
      if (res.status === 401 || res.status === 403 || res.status === 429) break;
    }
    throw lastErr;
  }

  async function synthesizeGemini(text, apiKey) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-tts:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{
          parts: [{
            text: `Speak slowly in a dark, low, cold, serious sci-fi voice (never goofy or cartoonish): ${text}`,
          }],
        }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: "Charon" },
            },
          },
        },
      }),
      signal: AbortSignal.timeout(25_000),
    });
    if (!res.ok) {
      const errTxt = await res.text().catch(() => "");
      throw new Error(`Gemini TTS HTTP ${res.status}: ${errTxt.slice(0, 200)}`);
    }
    const json = await res.json();
    const inline = json?.candidates?.[0]?.content?.parts?.find(p => p?.inlineData?.data)?.inlineData;
    if (!inline?.data) {
      throw new Error("Gemini TTS returned no inline audio data");
    }
    const rawBuf = Buffer.from(inline.data, "base64");
    const mime = String(inline.mimeType || "").toLowerCase();
    if (mime.includes("wav") || mime.includes("mpeg") || mime.includes("mp3") || mime.includes("ogg")) {
      return { buffer: rawBuf, contentType: mime.split(";")[0], provider: "gemini-tts" };
    }
    // Gemini returns audio/L16;codec=pcm;rate=24000 by default
    const rateMatch = mime.match(/rate=(\d+)/);
    const sampleRate = rateMatch ? parseInt(rateMatch[1], 10) : 24000;
    return {
      buffer: wrapPcm16MonoToWav(rawBuf, Number.isFinite(sampleRate) ? sampleRate : 24000),
      contentType: "audio/wav",
      provider: "gemini-tts",
    };
  }

  async function synthesizePiper(text, language) {
    const binPath = getPiperBinaryPath();
    const { meta, onnxFile, jsonFile } = getVoicePaths(language);
    if (!binPath || !existsSync(binPath) || !onnxFile || !existsSync(onnxFile)) {
      return null;
    }
    let sampleRate = meta.defaultSampleRate;
    try {
      const cfg = JSON.parse(readFileSync(jsonFile, "utf8"));
      if (Number.isFinite(cfg?.audio?.sample_rate)) sampleRate = cfg.audio.sample_rate;
    } catch {}
    const { stdout } = await runSubprocess(binPath, [
      "--model", onnxFile,
      "--length_scale", "1.12",
      "--noise_scale", "0.52",
      "--noise_w", "0.65",
      "--output_raw",
    ], {
      timeoutMs: 15_000,
      stdinBuffer: Buffer.from(`${text}\n`, "utf8"),
      cwd: path.dirname(binPath),
    });
    if (!stdout || stdout.length < 320) {
      throw new Error("Piper produced empty PCM output");
    }
    return {
      buffer: wrapPcm16MonoToWav(stdout, sampleRate),
      contentType: "audio/wav",
      provider: "piper-local",
    };
  }

  async function synthesizeWindowsSapi(text, language) {
    if (platform !== "win32") return null;
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "ttb-xeno-tts-"));
    const wavPath = path.join(tmpDir, "speech.wav");
    try {
      const langPrefix = normalizeLanguage(language) === "de" ? "de" : "en";
      const textB64 = Buffer.from(text, "utf8").toString("base64");
      const psScript = [
        "Add-Type -AssemblyName System.Speech",
        "$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer",
        "$synth.Rate = -2",
        "$synth.Volume = 100",
        `$voices = $synth.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Culture.TwoLetterISOLanguageName -eq '${langPrefix}' }`,
        "$male = $voices | Where-Object { $_.VoiceInfo.Gender -eq 'Male' } | Select-Object -First 1",
        "$pick = if ($male) { $male } else { $voices | Select-Object -First 1 }",
        "if ($pick) { $synth.SelectVoice($pick.VoiceInfo.Name) }",
        `$synth.SetOutputToWaveFile('${wavPath.replace(/'/g, "''")}')`,
        `$txt = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${textB64}'))`,
        "$synth.Speak($txt)",
        "$synth.Dispose()",
      ].join("; ");
      await runSubprocess("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psScript], { timeoutMs: 12_000 });
      const buf = await readFile(wavPath);
      if (buf.length < 256) return null;
      return { buffer: buf, contentType: "audio/wav", provider: "windows-speech" };
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Synthesize spoken narration on-the-fly and cache it at `/api/xeno-ai/voice/:clipId`.
   * Never throws fatal errors — falls back cleanly to Tier 3 (`windows-speech` or `browser-speech`).
   */
  async function synthesize(text, { language = "de", allowInstallWait = false } = {}) {
    const spokenText = cleanSpokenText(text);
    const lang = normalizeLanguage(language);
    if (!spokenText) return null;

    const status = getStatus(lang);
    const hashKey = createHash("sha1").update(`${status.engine}|${lang}|${spokenText}`).digest("hex");
    const cachedId = clipIdByHash.get(hashKey);
    if (cachedId && clipsById.has(cachedId)) {
      const hit = clipsById.get(cachedId);
      return {
        clipId: hit.clipId,
        clipUrl: hit.clipUrl,
        provider: hit.provider,
        language: hit.language,
        spokenText: hit.spokenText,
        fallback: null,
      };
    }

    // Tier 1: Cloud Neural TTS if OpenAI or Google API key is available
    const cloud = resolveCloudTtsProvider();
    if (cloud) {
      try {
        const res = cloud.provider === "openai-tts"
          ? await synthesizeOpenAi(spokenText, cloud.apiKey)
          : await synthesizeGemini(spokenText, cloud.apiKey);
        const rec = storeClip({ ...res, language: lang, spokenText, hashKey });
        return {
          clipId: rec.clipId,
          clipUrl: rec.clipUrl,
          provider: rec.provider,
          language: lang,
          spokenText,
          fallback: null,
        };
      } catch (err) {
        console.warn("[xeno-ai-voice] Cloud TTS failed, falling back to local engine:", err.message);
      }
    }

    // Tier 2: Official Local Offline Piper Neural TTS
    if (runtimeDir && resolvePiperArchiveSpec(platform, arch)) {
      const binPath = getPiperBinaryPath();
      const { onnxFile, jsonFile } = getVoicePaths(lang);
      const ready = Boolean(existsSync(binPath) && existsSync(onnxFile) && existsSync(jsonFile));
      if (!ready && autoDownloadPiper) {
        if (allowInstallWait) {
          try { await ensurePiperInstalled(lang); } catch (err) {
            console.warn("[xeno-ai-voice] Piper install wait failed:", err.message);
          }
        } else if (!installState.installing) {
          void ensurePiperInstalled(lang).catch(err => {
            console.warn("[xeno-ai-voice] Background Piper download failed:", err.message);
          });
        }
      }
      try {
        const piperRes = await synthesizePiper(spokenText, lang);
        if (piperRes) {
          const rec = storeClip({ ...piperRes, language: lang, spokenText, hashKey });
          return {
            clipId: rec.clipId,
            clipUrl: rec.clipUrl,
            provider: rec.provider,
            language: lang,
            spokenText,
            fallback: null,
          };
        }
      } catch (err) {
        console.warn("[xeno-ai-voice] Piper synthesis failed:", err.message);
      }
    }

    // Tier 3: Instant Windows SAPI fallback or client browser-speech fallback
    try {
      const sapiRes = await synthesizeWindowsSapi(spokenText, lang);
      if (sapiRes) {
        const rec = storeClip({ ...sapiRes, language: lang, spokenText, hashKey });
        return {
          clipId: rec.clipId,
          clipUrl: rec.clipUrl,
          provider: rec.provider,
          language: lang,
          spokenText,
          fallback: null,
        };
      }
    } catch (err) {
      console.warn("[xeno-ai-voice] Windows SAPI fallback failed:", err.message);
    }

    return {
      clipId: null,
      clipUrl: null,
      provider: "browser-speech",
      language: lang,
      spokenText,
      fallback: "browser-speech",
    };
  }

  return {
    getStatus,
    getClip,
    ensurePiperInstalled,
    synthesize,
  };
}
