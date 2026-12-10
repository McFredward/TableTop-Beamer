// On-the-fly deep neural TTS & explanatory action narration service for the AI Xeno Player.
// Zero npm dependencies. Uses strictly documented, official TTS engines with 5 distinct voices:
//   - abyss    (Deep Cold Male)
//   - whisper  (Hive Whisper — Dark Predatory Whisper)
//   - apex     (Harsh Hunter Male)
//   - mother   (Brood Mother — Cold Female Hive AI)
//   - clinical (Ship Log — Clear Neutral Narrator)
//
// 3-tier synthesis pipeline:
//   Tier 1: Official OpenAI TTS (`gpt-4o-mini-tts` / `tts-1`) or Official Google Gemini TTS
//           (`gemini-2.5-flash-preview-tts`) when an API key is configured.
//   Tier 2: Official local offline Piper Neural TTS (`rhasspy/piper` + v1.0.0 neural models),
//           auto-downloaded on demand into gitignored `config/xeno-voice-runtime/`.
//   Tier 3: Instant fallback — Windows `System.Speech` WAV synthesis, or client-side
//           `browser-speech` metadata if offline before Piper download completes.

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_XENO_VOICE_PROFILE, normalizeXenoVoiceProfile } from "../app/lib/domain/xeno-ai.js";

const PIPER_RELEASE_TAG = "2023.11.14-2";
const PIPER_RELEASE_BASE = `https://github.com/rhasspy/piper/releases/download/${PIPER_RELEASE_TAG}`;
const PIPER_VOICE_BASE = "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0";

export const VOICE_PROFILE_MODELS = Object.freeze({
  abyss: Object.freeze({
    id: "abyss",
    gender: "male",
    openaiVoice: "onyx",
    openaiSpeed: 0.93,
    openaiInstructions: "Speak slowly in a low, cold, dark, serious sci-fi voice. Measured, ominous, and crystal clear — never goofy or cartoonish.",
    geminiVoice: "Charon",
    geminiStyle: "Speak slowly in a dark, low, cold, serious sci-fi voice (never goofy or cartoonish)",
    piper: Object.freeze({
      de: Object.freeze({
        id: "de_DE-thorsten-high",
        onnxPath: "de/de_DE/thorsten/high/de_DE-thorsten-high.onnx",
        jsonPath: "de/de_DE/thorsten/high/de_DE-thorsten-high.onnx.json",
        lengthScale: 1.12,
        speakerId: null,
        defaultSampleRate: 22050,
      }),
      en: Object.freeze({
        id: "en_US-ryan-medium",
        onnxPath: "en/en_US/ryan/medium/en_US-ryan-medium.onnx",
        jsonPath: "en/en_US/ryan/medium/en_US-ryan-medium.onnx.json",
        lengthScale: 1.12,
        speakerId: null,
        defaultSampleRate: 22050,
      }),
    }),
  }),
  whisper: Object.freeze({
    id: "whisper",
    gender: "male",
    openaiVoice: "ash",
    openaiSpeed: 0.90,
    openaiInstructions: "Speak in a dark, unsettling, hushed low whisper as if lurking inside dark metal air vents. Serious sci-fi horror, crisp and intelligible, never cartoonish.",
    geminiVoice: "Enceladus",
    geminiStyle: "Speak in a low, eerie, hushed sci-fi horror whisper, measured and intelligible",
    piper: Object.freeze({
      de: Object.freeze({
        id: "de_DE-thorsten_emotional-medium",
        onnxPath: "de/de_DE/thorsten_emotional/medium/de_DE-thorsten_emotional-medium.onnx",
        jsonPath: "de/de_DE/thorsten_emotional/medium/de_DE-thorsten_emotional-medium.onnx.json",
        lengthScale: 1.14,
        speakerId: 7, // native neural "whisper" speaker embedding
        defaultSampleRate: 22050,
      }),
      en: Object.freeze({
        id: "en_US-joe-medium",
        onnxPath: "en/en_US/joe/medium/en_US-joe-medium.onnx",
        jsonPath: "en/en_US/joe/medium/en_US-joe-medium.onnx.json",
        lengthScale: 1.18,
        speakerId: null,
        defaultSampleRate: 22050,
      }),
    }),
  }),
  apex: Object.freeze({
    id: "apex",
    gender: "male",
    openaiVoice: "echo",
    openaiSpeed: 0.95,
    openaiInstructions: "Speak with a harsh, intense, gravelly predator's command. Dark, serious, focused sci-fi threat — never silly or exaggerated.",
    geminiVoice: "Fenrir",
    geminiStyle: "Speak in an intense, gravelly, authoritative dark sci-fi voice",
    piper: Object.freeze({
      de: Object.freeze({
        id: "de_DE-karlsson-low",
        onnxPath: "de/de_DE/karlsson/low/de_DE-karlsson-low.onnx",
        jsonPath: "de/de_DE/karlsson/low/de_DE-karlsson-low.onnx.json",
        lengthScale: 1.06,
        speakerId: null,
        defaultSampleRate: 16000,
      }),
      en: Object.freeze({
        id: "en_GB-northern_english_male-medium",
        onnxPath: "en/en_GB/northern_english_male/medium/en_GB-northern_english_male-medium.onnx",
        jsonPath: "en/en_GB/northern_english_male/medium/en_GB-northern_english_male-medium.onnx.json",
        lengthScale: 1.08,
        speakerId: null,
        defaultSampleRate: 22050,
      }),
    }),
  }),
  mother: Object.freeze({
    id: "mother",
    gender: "female",
    openaiVoice: "sage",
    openaiSpeed: 0.94,
    openaiInstructions: "Speak as a cold, chilling, clinical female alien hive intelligence merged with a dark spaceship AI. Calm, ominous, perfectly articulate.",
    geminiVoice: "Kore",
    geminiStyle: "Speak in a cold, calm, chilling clinical female sci-fi AI voice",
    piper: Object.freeze({
      de: Object.freeze({
        id: "de_DE-ramona-low",
        onnxPath: "de/de_DE/ramona/low/de_DE-ramona-low.onnx",
        jsonPath: "de/de_DE/ramona/low/de_DE-ramona-low.onnx.json",
        lengthScale: 1.08,
        speakerId: null,
        defaultSampleRate: 16000,
      }),
      en: Object.freeze({
        id: "en_GB-alba-medium",
        onnxPath: "en/en_GB/alba/medium/en_GB-alba-medium.onnx",
        jsonPath: "en/en_GB/alba/medium/en_GB-alba-medium.onnx.json",
        lengthScale: 1.08,
        speakerId: null,
        defaultSampleRate: 22050,
      }),
    }),
  }),
  clinical: Object.freeze({
    id: "clinical",
    gender: "male",
    openaiVoice: "alloy",
    openaiSpeed: 0.98,
    openaiInstructions: "Speak clearly, calmly, and neutrally like a professional sci-fi shipboard tactical log narrator.",
    geminiVoice: "Orus",
    geminiStyle: "Speak clearly and calmly like a tactical sci-fi shipboard narrator",
    piper: Object.freeze({
      de: Object.freeze({
        id: "de_DE-thorsten-medium",
        onnxPath: "de/de_DE/thorsten/medium/de_DE-thorsten-medium.onnx",
        jsonPath: "de/de_DE/thorsten/medium/de_DE-thorsten-medium.onnx.json",
        lengthScale: 1.02,
        speakerId: null,
        defaultSampleRate: 22050,
      }),
      en: Object.freeze({
        id: "en_GB-alan-medium",
        onnxPath: "en/en_GB/alan/medium/en_GB-alan-medium.onnx",
        jsonPath: "en/en_GB/alan/medium/en_GB-alan-medium.onnx.json",
        lengthScale: 1.02,
        speakerId: null,
        defaultSampleRate: 22050,
      }),
    }),
  }),
});

export const PIPER_VOICES = Object.freeze({
  de: VOICE_PROFILE_MODELS.abyss.piper.de,
  en: VOICE_PROFILE_MODELS.abyss.piper.en,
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

function resolveProfileSpec(voiceProfile) {
  const id = normalizeXenoVoiceProfile(voiceProfile);
  return VOICE_PROFILE_MODELS[id] ?? VOICE_PROFILE_MODELS[DEFAULT_XENO_VOICE_PROFILE];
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
    .replace(/\.\s*\./g, ".")
    .trim()
    .slice(0, 520);
}

function shortenEffectText(text, maxLen = 190) {
  const cleaned = cleanSpokenText(text);
  if (!cleaned) return "";
  if (cleaned.length <= maxLen) return cleaned;
  const cut = cleaned.slice(0, maxLen);
  const lastPeriod = Math.max(cut.lastIndexOf("."), cut.lastIndexOf("!"), cut.lastIndexOf(";"));
  if (lastPeriod > 50) return cut.slice(0, lastPeriod + 1);
  return cut.replace(/\s+\S*$/, "") + ".";
}

/**
 * Build clear, explanatory, atmospheric tabletop narration for a Xeno AI cue so players
 * immediately know what happened and exactly what to execute on the board.
 */
export function buildXenoSpokenNarration(event, { language = "de" } = {}) {
  const lang = normalizeLanguage(language);
  const kind = String(event?.kind || "").toLowerCase();
  const intruder = formatIntruderName(event?.intruderType, lang);
  const fromRoom = cleanRoomNumber(event?.sourceRoomId);
  const toRoom = cleanRoomNumber(event?.targetRoomId);
  const corridor = event?.corridorNumber != null ? String(event.corridorNumber).trim() : "";
  const targetChar = String(event?.targetCharacter || "").trim();
  const cardName = String(event?.chosenCardName || "").trim();
  const cardText = shortenEffectText(event?.chosenCardText || "");

  if (kind === "test") {
    return lang === "de"
      ? "Angriff in Raum 16. Die Königin bewegt sich über Korridor 2 und greift den Wissenschaftler an. Ziehe zwei Angriffskarten, lege sie in das dunkle Scanfeld und schiebe den roten Würfel nach links."
      : "Attack in Room 16. The Queen stalks through Corridor 2 and strikes the Scientist. Draw two Intruder Attack cards, place them in the dark scanner zone, and slide the red cube left.";
  }

  if (kind === "pass") {
    const kept = Number.isInteger(event?.keptCount) ? event.keptCount : null;
    if (lang === "de") {
      const keptPhrase = kept === 1
        ? "und behält eine Karte auf der Hand"
        : kept === 0
          ? "und legt alle restlichen Handkarten ab"
          : "und zieht sich in die Schatten zurück";
      return cleanSpokenText(`Der Xeno-Spieler passt für den Rest dieser Runde ${keptPhrase}. Lege den roten Würfel erst zu Beginn der nächsten Runde wieder auf das Feld.`);
    }
    const keptPhrase = kept === 1
      ? "and keeps one card in hand"
      : kept === 0
        ? "and discards the rest of its hand"
        : "and withdraws into the shadows";
    return cleanSpokenText(`The Xeno Player passes for the rest of this round ${keptPhrase}. Drop the red cube back on the pad when the next round begins.`);
  }

  if (kind === "move") {
    if (lang === "de") {
      let line = fromRoom && toRoom
        ? `Bewegungsaktion. ${intruder} bewegt sich von Raum ${fromRoom}${corridor ? ` über Korridor ${corridor}` : ""} in Raum ${toRoom}`
        : toRoom
          ? `Bewegungsaktion. ${intruder} bewegt sich in Raum ${toRoom}`
          : `Bewegungsaktion. ${intruder} bewegt sich durch die Korridore des Schiffs`;
      if (event?.breakDoor) {
        line += " und bricht dabei die geschlossene Tür auf";
      }
      line += ". Bewege die Figur auf dem Brett und entferne danach den roten Würfel.";
      return cleanSpokenText(line);
    }
    let line = fromRoom && toRoom
      ? `Movement action. ${intruder} moves from Room ${fromRoom}${corridor ? ` through Corridor ${corridor}` : ""} into Room ${toRoom}`
      : toRoom
        ? `Movement action. ${intruder} moves into Room ${toRoom}`
        : `Movement action. ${intruder} stalks through the corridors`;
    if (event?.breakDoor) {
      line += ", breaking the closed door along the way";
    }
    line += ". Move the miniature on the board, then remove the red cube.";
    return cleanSpokenText(line);
  }

  if (kind === "attack_scan") {
    const count = Math.max(1, Number(event?.requiredCount) || 2);
    const roomDe = toRoom || fromRoom ? ` in Raum ${toRoom || fromRoom}` : "";
    const roomEn = toRoom || fromRoom ? ` in Room ${toRoom || fromRoom}` : "";
    const targetDe = targetChar ? ` gegen ${targetChar}` : "";
    const targetEn = targetChar ? ` against ${targetChar}` : "";
    if (lang === "de") {
      const cardsWord = count === 1 ? "eine Angriffskarte" : `${count} Angriffskarten`;
      return cleanSpokenText(`Angriff${roomDe}. ${intruder} greift${targetDe} an. Ziehe jetzt ${cardsWord}, lege sie offen in das dunkle Scanfeld unter dem Display und schiebe den roten Würfel nach links zum Scannen.`);
    }
    const cardsWord = count === 1 ? "one Intruder Attack card" : `${count} Intruder Attack cards`;
    return cleanSpokenText(`Attack${roomEn}. ${intruder} strikes${targetEn}. Draw ${cardsWord}, place them face up in the dark scanner area below the display, and slide the red cube left to scan.`);
  }

  if (kind === "attack") {
    const roomDe = toRoom || fromRoom ? ` in Raum ${toRoom || fromRoom}` : "";
    const roomEn = toRoom || fromRoom ? ` in Room ${toRoom || fromRoom}` : "";
    const targetDe = targetChar ? ` gegen ${targetChar}` : "";
    const targetEn = targetChar ? ` against ${targetChar}` : "";
    if (cardName) {
      if (lang === "de") {
        const eff = cardText ? ` Effekt: ${cardText}` : "";
        return cleanSpokenText(`${intruder} führt den Angriff${roomDe}${targetDe} aus. Gewählte Angriffskarte: ${cardName}.${eff} Führe den Angriff aus und entferne danach den roten Würfel.`);
      }
      const eff = cardText ? ` Effect: ${cardText}` : "";
      return cleanSpokenText(`${intruder} resolves the attack${roomEn}${targetEn}. Chosen Attack card: ${cardName}.${eff} Resolve the attack, then remove the red cube.`);
    }
    const count = Number(event?.attackDrawCount) || 1;
    if (lang === "de") {
      const cardsWord = count === 1 ? "eine Angriffskarte" : `${count} Angriffskarten`;
      return cleanSpokenText(`Angriff${roomDe}. ${intruder} greift${targetDe} an. Ziehe ${cardsWord}, führe den Angriff aus und entferne danach den roten Würfel.`);
    }
    const cardsWord = count === 1 ? "one Intruder Attack card" : `${count} Intruder Attack cards`;
    return cleanSpokenText(`Attack${roomEn}. ${intruder} strikes${targetEn}. Draw ${cardsWord}, resolve the attack, and remove the red cube.`);
  }

  if (kind === "event_scan") {
    const count = Math.max(1, Number(event?.requiredCount) || 2);
    return lang === "de"
      ? cleanSpokenText(`Ereignisphase. Ziehe ${count} Ereigniskarten, lege sie offen in das dunkle Scanfeld unter dem Display und schiebe den roten Würfel nach links, damit der Xeno-Spieler eine Karte auswählt.`)
      : cleanSpokenText(`Event phase. Draw ${count} Event cards, place them face up inside the dark scanner zone, and slide the red cube left so the Xeno Player can choose one.`);
  }

  if (kind === "event_chosen") {
    if (cardName) {
      if (lang === "de") {
        const eff = cardText ? ` Effekt: ${cardText}` : "";
        return cleanSpokenText(`Ereigniskarte gewählt: ${cardName}.${eff} Führe das Ereignis auf dem Brett aus und entferne danach den roten Würfel.`);
      }
      const eff = cardText ? ` Effect: ${cardText}` : "";
      return cleanSpokenText(`Event card chosen: ${cardName}.${eff} Resolve the event on the board, then remove the red cube.`);
    }
    return lang === "de"
      ? "Das gewählte Ereignis tritt ein. Führe es aus und entferne danach den roten Würfel."
      : "The chosen event takes effect. Resolve it on the board, then remove the red cube.";
  }

  if (kind === "effect") {
    const effId = String(event?.specialEffectId || "").toLowerCase();
    const effLabel = (lang === "de" ? EFFECT_LABELS_DE : EFFECT_LABELS_EN)[effId]
      || String(event?.specialEffectName || "").trim();
    const room = toRoom || fromRoom;
    if (effId === "self_healing") {
      return lang === "de"
        ? cleanSpokenText(`Spezialeffekt Selbstheilung${room ? ` in Raum ${room}` : ""}. ${intruder} regeneriert und heilt bis zu zwei Verletzungen. Entferne zwei Schadensmarker von der Figur und nimm danach den roten Würfel herunter.`)
        : cleanSpokenText(`Special effect: Self-Healing${room ? ` in Room ${room}` : ""}. ${intruder} regenerates and heals up to two injuries. Remove two injury markers from the miniature, then clear the red cube.`);
    }
    if (effId === "metamorphosis") {
      return lang === "de"
        ? cleanSpokenText(`Spezialeffekt Metamorphose${room ? ` in Raum ${room}` : ""}. ${intruder} entwickelt sich weiter. Ersetze die Figur entsprechend den Regeln durch das nächste Stadium und entferne danach den roten Würfel.`)
        : cleanSpokenText(`Special effect: Metamorphosis${room ? ` in Room ${room}` : ""}. ${intruder} evolves. Replace the miniature with the next life stage per the rules, then remove the red cube.`);
    }
    if (effId === "pursuit") {
      return lang === "de"
        ? cleanSpokenText(`Spezialeffekt Verfolgung. ${intruder} folgt der Beute direkt${room ? ` in Raum ${room}` : ""}. Bewege den Eindringling nach und entferne danach den roten Würfel.`)
        : cleanSpokenText(`Special effect: Pursuit. ${intruder} closes in on its prey${room ? ` in Room ${room}` : ""}. Move the intruder accordingly, then remove the red cube.`);
    }
    if (effId === "coordinated_hunt") {
      return lang === "de"
        ? cleanSpokenText(`Spezialeffekt Koordinierte Jagd${room ? ` auf Raum ${room}` : ""}. Der Schwarm rückt zusammen. Bewege die betroffenen Eindringlinge Richtung Zielraum und entferne danach den roten Würfel.`)
        : cleanSpokenText(`Special effect: Coordinated Hunt${room ? ` toward Room ${room}` : ""}. The hive converges. Move the targeted intruders toward the room, then remove the red cube.`);
    }
    if (effId === "planning") {
      return lang === "de"
        ? "Spezialeffekt Planung. Der Xeno-Spieler verstärkt seine Hand und bereitet den nächsten Angriff vor. Entferne den roten Würfel, sobald du bereit bist."
        : "Special effect: Planning. The Xeno Player reinforces its hand for the next strike. Remove the red cube when ready.";
    }
    if (effLabel) {
      return lang === "de"
        ? cleanSpokenText(`Spezialeffekt ${effLabel}${room ? ` in Raum ${room}` : ""}. Führe den Effekt auf dem Brett aus und entferne danach den roten Würfel.`)
        : cleanSpokenText(`Special effect: ${effLabel}${room ? ` in Room ${room}` : ""}. Resolve the effect on the board, then remove the red cube.`);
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
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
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

  function getVoicePaths(language, voiceProfile = DEFAULT_XENO_VOICE_PROFILE) {
    const lang = normalizeLanguage(language);
    const profileSpec = resolveProfileSpec(voiceProfile);
    const meta = profileSpec.piper[lang] ?? profileSpec.piper.de;
    if (!runtimeDir) return { profileSpec, meta, onnxFile: null, jsonFile: null };
    const voicesDir = path.join(runtimeDir, "voices");
    return {
      profileSpec,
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

  function getStatus(language = "de", voiceProfile = DEFAULT_XENO_VOICE_PROFILE) {
    const lang = normalizeLanguage(language);
    const profileId = normalizeXenoVoiceProfile(voiceProfile);
    const cloud = resolveCloudTtsProvider();
    const binPath = getPiperBinaryPath();
    const { profileSpec, onnxFile, jsonFile, meta } = getVoicePaths(lang, profileId);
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
      cloudVoiceName: cloud?.provider === "openai-tts"
        ? profileSpec.openaiVoice
        : cloud?.provider === "gemini-tts"
          ? profileSpec.geminiVoice
          : null,
      piperSupported: Boolean(resolvePiperArchiveSpec(platform, arch)),
      piperInstalled,
      voiceInstalled,
      voiceProfile: profileId,
      voiceModelId: meta.id,
      language: lang,
      installing: installState.installing,
      progress: installState.progress,
      stage: installState.stage,
      error: installState.error,
    };
  }

  function storeClip({ buffer, contentType, provider, voiceProfile, language, spokenText, hashKey }) {
    const clipId = `xv_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const record = {
      clipId,
      clipUrl: `/api/xeno-ai/voice/${clipId}`,
      buffer,
      contentType,
      provider,
      voiceProfile,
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

  async function ensurePiperInstalled(language = "de", voiceProfile = DEFAULT_XENO_VOICE_PROFILE) {
    const lang = normalizeLanguage(language);
    const profileId = normalizeXenoVoiceProfile(voiceProfile);
    const spec = resolvePiperArchiveSpec(platform, arch);
    if (!runtimeDir || !spec) {
      throw new Error(`Local Piper neural voice is not supported on ${platform}/${arch}.`);
    }
    const binPath = getPiperBinaryPath();
    const { meta, onnxFile, jsonFile } = getVoicePaths(lang, profileId);
    const needBin = !existsSync(binPath);
    const needVoice = !existsSync(onnxFile) || !existsSync(jsonFile);
    if (!needBin && !needVoice) {
      return getStatus(lang, profileId);
    }
    if (installState.installing && installState.promise) {
      await installState.promise;
      if (existsSync(binPath) && existsSync(onnxFile) && existsSync(jsonFile)) {
        return getStatus(lang, profileId);
      }
    }

    installState.installing = true;
    installState.progress = 5;
    installState.error = null;
    installState.stage = needBin
      ? "Downloading local neural voice engine…"
      : `Downloading ${meta.id} neural voice…`;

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
          installState.stage = `Downloading ${meta.id} neural voice model…`;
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
    return getStatus(lang, profileId);
  }

  async function synthesizeOpenAi(text, apiKey, profileSpec) {
    const models = [
      {
        model: "gpt-4o-mini-tts",
        body: {
          model: "gpt-4o-mini-tts",
          voice: profileSpec.openaiVoice,
          input: text,
          response_format: "mp3",
          speed: profileSpec.openaiSpeed,
          instructions: profileSpec.openaiInstructions,
        },
      },
      {
        model: "tts-1",
        body: {
          model: "tts-1",
          voice: profileSpec.openaiVoice,
          input: text,
          response_format: "mp3",
          speed: profileSpec.openaiSpeed,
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

  async function synthesizeGemini(text, apiKey, profileSpec) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-tts:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{
          parts: [{
            text: `${profileSpec.geminiStyle}: ${text}`,
          }],
        }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: profileSpec.geminiVoice },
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
    const rateMatch = mime.match(/rate=(\d+)/);
    const sampleRate = rateMatch ? parseInt(rateMatch[1], 10) : 24000;
    return {
      buffer: wrapPcm16MonoToWav(rawBuf, Number.isFinite(sampleRate) ? sampleRate : 24000),
      contentType: "audio/wav",
      provider: "gemini-tts",
    };
  }

  async function synthesizePiper(text, language, voiceProfile) {
    const binPath = getPiperBinaryPath();
    const { meta, onnxFile, jsonFile } = getVoicePaths(language, voiceProfile);
    if (!binPath || !existsSync(binPath) || !onnxFile || !existsSync(onnxFile)) {
      return null;
    }
    let sampleRate = meta.defaultSampleRate;
    try {
      const cfg = JSON.parse(readFileSync(jsonFile, "utf8"));
      if (Number.isFinite(cfg?.audio?.sample_rate)) sampleRate = cfg.audio.sample_rate;
    } catch {}
    const args = [
      "--model", onnxFile,
      "--length_scale", String(meta.lengthScale ?? 1.10),
      "--noise_scale", "0.52",
      "--noise_w", "0.65",
      ...(Number.isInteger(meta.speakerId) ? ["--speaker", String(meta.speakerId)] : []),
      "--output_raw",
    ];
    const { stdout } = await runSubprocess(binPath, args, {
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

  async function synthesizeWindowsSapi(text, language, profileSpec) {
    if (platform !== "win32") return null;
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "ttb-xeno-tts-"));
    const wavPath = path.join(tmpDir, "speech.wav");
    try {
      const langPrefix = normalizeLanguage(language) === "de" ? "de" : "en";
      const prefGender = profileSpec.gender === "female" ? "Female" : "Male";
      const textB64 = Buffer.from(text, "utf8").toString("base64");
      const psScript = [
        "Add-Type -AssemblyName System.Speech",
        "$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer",
        "$synth.Rate = -2",
        "$synth.Volume = 100",
        `$voices = $synth.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Culture.TwoLetterISOLanguageName -eq '${langPrefix}' }`,
        `$pref = $voices | Where-Object { $_.VoiceInfo.Gender -eq '${prefGender}' } | Select-Object -First 1`,
        "$pick = if ($pref) { $pref } else { $voices | Select-Object -First 1 }",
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

  async function synthesize(text, {
    language = "de",
    voiceProfile = DEFAULT_XENO_VOICE_PROFILE,
    allowInstallWait = false,
  } = {}) {
    const spokenText = cleanSpokenText(text);
    const lang = normalizeLanguage(language);
    const profileId = normalizeXenoVoiceProfile(voiceProfile);
    const profileSpec = resolveProfileSpec(profileId);
    if (!spokenText) return null;

    const status = getStatus(lang, profileId);
    const hashKey = createHash("sha1").update(`${status.engine}|${profileId}|${lang}|${spokenText}`).digest("hex");
    const cachedId = clipIdByHash.get(hashKey);
    if (cachedId && clipsById.has(cachedId)) {
      const hit = clipsById.get(cachedId);
      return {
        clipId: hit.clipId,
        clipUrl: hit.clipUrl,
        provider: hit.provider,
        voiceProfile: profileId,
        language: hit.language,
        spokenText: hit.spokenText,
        fallback: null,
      };
    }

    // Tier 1: Cloud Neural TTS if OpenAI or Google API key is configured
    const cloud = resolveCloudTtsProvider();
    if (cloud) {
      try {
        const res = cloud.provider === "openai-tts"
          ? await synthesizeOpenAi(spokenText, cloud.apiKey, profileSpec)
          : await synthesizeGemini(spokenText, cloud.apiKey, profileSpec);
        const rec = storeClip({ ...res, voiceProfile: profileId, language: lang, spokenText, hashKey });
        return {
          clipId: rec.clipId,
          clipUrl: rec.clipUrl,
          provider: rec.provider,
          voiceProfile: profileId,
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
      const { onnxFile, jsonFile } = getVoicePaths(lang, profileId);
      const ready = Boolean(existsSync(binPath) && existsSync(onnxFile) && existsSync(jsonFile));
      if (!ready && autoDownloadPiper) {
        if (allowInstallWait) {
          try { await ensurePiperInstalled(lang, profileId); } catch (err) {
            console.warn("[xeno-ai-voice] Piper install wait failed:", err.message);
          }
        } else if (!installState.installing) {
          void ensurePiperInstalled(lang, profileId).catch(err => {
            console.warn("[xeno-ai-voice] Background Piper download failed:", err.message);
          });
        }
      }
      try {
        const piperRes = await synthesizePiper(spokenText, lang, profileId);
        if (piperRes) {
          const rec = storeClip({ ...piperRes, voiceProfile: profileId, language: lang, spokenText, hashKey });
          return {
            clipId: rec.clipId,
            clipUrl: rec.clipUrl,
            provider: rec.provider,
            voiceProfile: profileId,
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
      const sapiRes = await synthesizeWindowsSapi(spokenText, lang, profileSpec);
      if (sapiRes) {
        const rec = storeClip({ ...sapiRes, voiceProfile: profileId, language: lang, spokenText, hashKey });
        return {
          clipId: rec.clipId,
          clipUrl: rec.clipUrl,
          provider: rec.provider,
          voiceProfile: profileId,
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
      voiceProfile: profileId,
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
