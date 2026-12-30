// Multi-Model GPU + Cloud + CPU Text-to-Speech & explanatory narration service
// for the Nemesis AI Xeno Player.
//
// Selectable Voice Models (user picks from dropdown; uninstalled models prompt a confirmation popup):
//   - qwen3-0.6b  : Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice (Fast GPU, ~1.5-2.5s, native DE/EN)
//   - chatterbox  : ResembleAI/chatterbox Multilingual (Fast expressive GPU, ~1-2s, native DE/EN)
//   - kokoro      : hexgrad/Kokoro-82M (Ultra-fast <0.2s GPU/CPU, studio EN)
//   - qwen3-1.7b  : Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign (Peak GPU horror acting, native DE/EN)
//   - openai-tts  : Official OpenAI gpt-4o-mini-tts / tts-1 (Cloud, ~0.8s, requires OpenAI key)
//   - gemini-tts  : Official Google Gemini 2.5 Flash TTS (Cloud, ~1.0s, requires Google key)
//   - piper       : Piper standalone offline CPU fallback (~60 MB, ~0.3s, works without GPU)

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_XENO_VOICE_PROFILE,
  XENO_VOICE_MODELS,
  normalizeXenoVoiceModel,
  normalizeXenoVoiceProfile,
} from "../app/lib/domain/ai-voice-models.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const DEFAULT_WORKER_SCRIPT = path.join(REPO_ROOT, "scripts", "xeno_tts_worker.py");
const GPU_WORKER_IDLE_MS = 20 * 60 * 1000;

const UV_VERSION = "0.9.28";
const UV_ARCHIVES = Object.freeze({
  "win32-x64": "x86_64-pc-windows-msvc.zip",
  "win32-arm64": "aarch64-pc-windows-msvc.zip",
  "linux-x64": "x86_64-unknown-linux-musl.tar.gz",
  "linux-arm64": "aarch64-unknown-linux-musl.tar.gz",
  "darwin-x64": "x86_64-apple-darwin.tar.gz",
  "darwin-arm64": "aarch64-apple-darwin.tar.gz",
});

const PIPER_RELEASE_TAG = "2023.11.14-2";
const PIPER_RELEASE_BASE = `https://github.com/rhasspy/piper/releases/download/${PIPER_RELEASE_TAG}`;
const PIPER_VOICE_BASE = "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0";

const LOCAL_WORKER_SPECS = Object.freeze({
  "qwen3-1.7b": Object.freeze({
    venvName: "venv-gpu",
    markerName: "qwen3-1.7b-ready.json",
    legacyMarkerName: "qwen3-tts-ready.json",
    hfModelId: "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign",
    cudaIndex: "https://download.pytorch.org/whl/cu128",
    torchPkgs: ["torch", "torchaudio"],
    extraPkgs: ["qwen-tts", "soundfile"],
    verifyImport: "import torch, torchaudio, soundfile, qwen_tts",
    requiresCudaTorch: true,
  }),
  "qwen3-0.6b": Object.freeze({
    venvName: "venv-gpu",
    markerName: "qwen3-0.6b-ready.json",
    legacyMarkerName: null,
    hfModelId: "Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice",
    cudaIndex: "https://download.pytorch.org/whl/cu128",
    torchPkgs: ["torch", "torchaudio"],
    extraPkgs: ["qwen-tts", "soundfile"],
    verifyImport: "import torch, torchaudio, soundfile, qwen_tts",
    requiresCudaTorch: true,
  }),
  chatterbox: Object.freeze({
    venvName: "venv-chatterbox",
    markerName: "chatterbox-ready.json",
    legacyMarkerName: null,
    hfModelId: "ResembleAI/chatterbox",
    cudaIndex: "https://download.pytorch.org/whl/cu124",
    torchPkgs: ["torch==2.6.0", "torchaudio==2.6.0"],
    extraPkgs: ["chatterbox-tts", "soundfile"],
    verifyImport: "import torch, torchaudio, soundfile, chatterbox",
    requiresCudaTorch: true,
  }),
  kokoro: Object.freeze({
    venvName: "venv-kokoro",
    markerName: "kokoro-ready.json",
    legacyMarkerName: null,
    hfModelId: "hexgrad/Kokoro-82M",
    cudaIndex: "https://download.pytorch.org/whl/cu128",
    torchPkgs: ["torch"],
    extraPkgs: ["kokoro>=0.9.4", "soundfile"],
    spacyModels: ["en_core_web_sm"],
    verifyImport: "import torch, soundfile, kokoro",
    requiresCudaTorch: false,
  }),
});

export const VOICE_PROFILE_MODELS = Object.freeze({
  abyss: Object.freeze({
    id: "abyss",
    gender: "male",
    qwenSeed: 4109,
    qwenInstruct: "A very deep, cold, resonant baritone-bass male voice speaking at a measured, ominous pace in a dark sci-fi horror atmosphere. Calm, serious, menacing, studio-clear natural human diction, never theatrical or cartoonish.",
    openaiVoice: "onyx",
    openaiSpeed: 0.94,
    openaiInstructions: "Speak slowly in a low, cold, dark, serious sci-fi voice. Measured, ominous, and crystal clear — never goofy or cartoonish.",
    geminiVoice: "Charon",
    geminiStyle: "Speak slowly in a dark, low, cold, serious sci-fi voice (never goofy or cartoonish)",
    piper: Object.freeze({
      de: Object.freeze({
        id: "de_DE-thorsten-high",
        onnxPath: "de/de_DE/thorsten/high/de_DE-thorsten-high.onnx",
        jsonPath: "de/de_DE/thorsten/high/de_DE-thorsten-high.onnx.json",
        lengthScale: 1.10,
        speakerId: null,
        defaultSampleRate: 22050,
      }),
      en: Object.freeze({
        id: "en_US-ryan-medium",
        onnxPath: "en/en_US/ryan/medium/en_US-ryan-medium.onnx",
        jsonPath: "en/en_US/ryan/medium/en_US-ryan-medium.onnx.json",
        lengthScale: 1.10,
        speakerId: null,
        defaultSampleRate: 22050,
      }),
    }),
  }),
  whisper: Object.freeze({
    id: "whisper",
    gender: "male",
    qwenSeed: 7331,
    qwenInstruct: "An unsettling, low, raspy, hushed predatory whisper speaking slowly from dark shadows. Intimate dark sci-fi horror tone, eerie and serious, while every spoken word stays crisp and clearly intelligible.",
    openaiVoice: "ash",
    openaiSpeed: 0.92,
    openaiInstructions: "Speak in a dark, unsettling, hushed low whisper as if lurking inside dark metal air vents. Serious sci-fi horror, crisp and intelligible, never cartoonish.",
    geminiVoice: "Enceladus",
    geminiStyle: "Speak in a low, eerie, hushed sci-fi horror whisper, measured and intelligible",
    piper: Object.freeze({
      de: Object.freeze({
        id: "de_DE-thorsten_emotional-medium",
        onnxPath: "de/de_DE/thorsten_emotional/medium/de_DE-thorsten_emotional-medium.onnx",
        jsonPath: "de/de_DE/thorsten_emotional/medium/de_DE-thorsten_emotional-medium.onnx.json",
        lengthScale: 1.12,
        speakerId: 7,
        defaultSampleRate: 22050,
      }),
      en: Object.freeze({
        id: "en_US-joe-medium",
        onnxPath: "en/en_US/joe/medium/en_US-joe-medium.onnx",
        jsonPath: "en/en_US/joe/medium/en_US-joe-medium.onnx.json",
        lengthScale: 1.15,
        speakerId: null,
        defaultSampleRate: 22050,
      }),
    }),
  }),
  apex: Object.freeze({
    id: "apex",
    gender: "male",
    qwenSeed: 2819,
    qwenInstruct: "A gravelly, intense, commanding low male hunter voice with dark cinematic authority. Taut, lethal, and focused sci-fi thriller delivery with natural human breathing and crisp articulation.",
    openaiVoice: "echo",
    openaiSpeed: 0.96,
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
    qwenSeed: 6047,
    qwenInstruct: "A chilling, calm, low-pitched, coldly intelligent female voice like a dark sci-fi spaceship AI merged with an alien brood mother. Smooth, ominous, clinical, natural human elegance and crystal clarity.",
    openaiVoice: "sage",
    openaiSpeed: 0.95,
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
    qwenSeed: 1903,
    qwenInstruct: "A composed, warm-deep, authoritative sci-fi shipboard tactical narrator voice with clear natural human cadence and crisp studio broadcast quality.",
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
export function buildXenoSpokenNarration(event, { language = "de", markerPadEnabled = true, padOccupied = true } = {}) {
  const lang = normalizeLanguage(language);
  const adaptForPadMode = text => {
    if (!markerPadEnabled) {
      if (lang === "de") {
        return text
          .replace(/Lege sie offen in das dunkle Scanfeld und entferne danach den roten Würfel zum Scannen\./g, "Lege sie offen in das dunkle Scanfeld und starte dann den Scan im Dashboard.")
          .replace(/Lege sie offen in das dunkle Scanfeld und entferne danach den roten Würfel, damit der Xeno-Spieler eine Karte auswählt\./g, "Lege sie offen in das dunkle Scanfeld und starte dann den Scan im Dashboard.")
          .replace(/Nimm den roten Würfel herunter, lege sie offen in das dunkle Scanfeld und lege den Würfel zum Scannen wieder auf das Feld\./g, "Lege sie offen in das dunkle Scanfeld und starte dann den Scan im Dashboard.")
          .replace(/Nimm den roten Würfel herunter, lege sie offen in das dunkle Scanfeld und lege den Würfel wieder auf das Feld, damit der Xeno-Spieler eine Karte auswählt\./g, "Lege sie offen in das dunkle Scanfeld und starte dann den Scan im Dashboard.")
          .replace(/und schiebe den roten Würfel nach links zum Scannen\./g, "und starte dann den Scan im Dashboard.")
          .replace(/und schiebe den roten Würfel nach links, damit der Xeno-Spieler eine Karte auswählt\./g, "und starte dann den Scan im Dashboard.")
          .replace(/und entferne danach den roten Würfel\./g, "und bestätige danach im Dashboard.")
          .replace(/und nimm danach den roten Würfel herunter\./g, "und bestätige danach im Dashboard.")
          .replace(/Entferne den roten Würfel, sobald du bereit bist\./g, "Bestätige im Dashboard, sobald du bereit bist.")
          .replace(/Lege den roten Würfel erst zu Beginn der nächsten Runde wieder auf das Feld\./g, "Starte die nächste Runde im Dashboard, sobald ihr bereit seid.");
      }
      return text
        .replace(/Place them face up in the dark scanner area, then remove the red cube to scan\./g, "Place them face up in the dark scanner area, then click Scan Cards in the Dashboard.")
        .replace(/Place them face up in the dark scanner zone, then remove the red cube so the Intruder Player can choose one\./g, "Place them face up in the dark scanner zone, then click Scan Cards in the Dashboard.")
        .replace(/Lift the red cube, place them face up in the dark scanner area, then drop the red cube back on the pad to scan\./g, "Place them face up in the dark scanner area, then click Scan Cards in the Dashboard.")
        .replace(/Lift the red cube, place them face up in the dark scanner zone, then drop the red cube back on the pad so the Intruder Player can choose one\./g, "Place them face up in the dark scanner zone, then click Scan Cards in the Dashboard.")
        .replace(/and slide the red cube left to scan\./g, "then click Scan Cards in the Dashboard.")
        .replace(/and slide the red cube left so the Intruder Player can choose one\./g, "then click Scan Cards in the Dashboard.")
        .replace(/, then remove the red cube\./g, ", then confirm in the Dashboard.")
        .replace(/, and remove the red cube\./g, ", then confirm in the Dashboard.")
        .replace(/, then clear the red cube\./g, ", then confirm in the Dashboard.")
        .replace(/Remove the red cube when ready\./g, "Confirm in the Dashboard when ready.")
        .replace(/Drop the red cube back on the pad when the next round begins\./g, "Start the next round in the Dashboard when ready.");
    }
    if (!padOccupied) {
      if (lang === "de") {
        return text
          .replace(/und entferne danach den roten Würfel\./g, ". Lege den roten Würfel wieder auf das Feld, sobald der Xeno-Spieler erneut am Zug ist.")
          .replace(/und nimm danach den roten Würfel herunter\./g, ". Lege den roten Würfel wieder auf das Feld, sobald der Xeno-Spieler erneut am Zug ist.")
          .replace(/Entferne den roten Würfel, sobald du bereit bist\./g, "Lege den roten Würfel wieder auf das Feld, sobald der Xeno-Spieler erneut am Zug ist.");
      }
      return text
        .replace(/, then remove the red cube\./g, ". Drop the red cube back on the pad when it is the Intruder Player's turn again.")
        .replace(/, and remove the red cube\./g, ". Drop the red cube back on the pad when it is the Intruder Player's turn again.")
        .replace(/, then clear the red cube\./g, ". Drop the red cube back on the pad when it is the Intruder Player's turn again.")
        .replace(/Remove the red cube when ready\./g, "Drop the red cube back on the pad when it is the Intruder Player's turn again.");
    }
    return text;
  };
  const baseLine = buildXenoSpokenNarrationCore(event, lang);
  return adaptForPadMode(baseLine);
}

const RING_COLOR_DE = Object.freeze({
  blue: "blauer Ring",
  red: "roter Ring",
  green: "grüner Ring",
  orange: "oranger Ring",
  purple: "lila Ring",
  violet: "lila Ring",
  grey: "grauer Ring",
  gray: "grauer Ring",
  white: "grauer Ring",
  pink: "pinker Ring",
  rose: "pinker Ring",
});

function localizeTargetCharacter(rawTarget, lang) {
  const raw = String(rawTarget || "").trim();
  if (!raw) return "";
  if (lang !== "de") return raw;
  // Convert patterns like "Purple ring — Kopfgeldjäger" or "Blue ring - CEO" into natural German "Kopfgeldjäger (lila Ring)"
  const m = raw.match(/^(blue|red|green|orange|purple|violet|grey|gray|white|pink|rose)\s+(?:base\s+)?ring\s*(?:—|–|-|:)\s*(.+)$/i);
  if (m) {
    const colorDe = RING_COLOR_DE[m[1].toLowerCase()] || `${m[1]} Ring`;
    const name = m[2].trim();
    return `${name} (${colorDe})`;
  }
  const mSolo = raw.match(/^(blue|red|green|orange|purple|violet|grey|gray|white|pink|rose)\s+(?:base\s+)?ring$/i);
  if (mSolo) {
    return RING_COLOR_DE[mSolo[1].toLowerCase()] || raw;
  }
  return raw;
}

function personalizeCardEffectText(text, targetChar, lang) {
  const cleaned = String(text || "").trim();
  if (!cleaned || !targetChar) return cleaned;
  if (lang === "de") {
    return cleaned
      .replace(/\b(?:The\s+|the\s+)Character\b/g, targetChar)
      .replace(/\b(?:Der|der|Dem|dem|Den|den)\s+Charakter\b/g, targetChar)
      .replace(/\b(?:the\s+|The\s+)?character\b/gi, targetChar);
  }
  return cleaned.replace(/\b(?:The|the)\s+[Cc]haracter\b/g, targetChar);
}

function buildXenoSpokenNarrationCore(event, lang) {
  const kind = String(event?.kind || "").toLowerCase();
  const intruder = formatIntruderName(event?.intruderType, lang);
  const fromRoom = cleanRoomNumber(event?.sourceRoomId);
  const toRoom = cleanRoomNumber(event?.targetRoomId);
  const corridor = event?.corridorNumber != null ? String(event.corridorNumber).trim() : "";
  const targetChar = localizeTargetCharacter(event?.targetCharacter, lang);
  const cardName = String(event?.chosenCardName || "").trim();
  const rawCardText = shortenEffectText(event?.chosenCardText || "");
  const cardText = kind === "attack" && targetChar
    ? personalizeCardEffectText(rawCardText, targetChar, lang)
    : rawCardText;

  if (kind === "test") {
    return lang === "de"
      ? "Angriff in Raum 16. Die Königin schlägt zu. Ziehe zwei Angriffskarten und lege den roten Würfel zum Scannen auf das Feld."
      : "Attack in Room 16. The Queen stalks from the dark and strikes. Draw two Attack cards and drop the red cube on the pad to scan.";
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
    return cleanSpokenText(`The Intruder Player passes for the rest of this round ${keptPhrase}. Drop the red cube back on the pad when the next round begins.`);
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
      return cleanSpokenText(`Angriff${roomDe}. ${intruder} greift${targetDe} an. Ziehe jetzt ${cardsWord}. Lege sie offen in das dunkle Scanfeld und entferne danach den roten Würfel zum Scannen.`);
    }
    const cardsWord = count === 1 ? "one Intruder Attack card" : `${count} Intruder Attack cards`;
    return cleanSpokenText(`Attack${roomEn}. ${intruder} strikes${targetEn}. Draw ${cardsWord}. Place them face up in the dark scanner area, then remove the red cube to scan.`);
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
    if (/^\s*larv(a|e)\b/i.test(String(event?.intruderType || ""))) {
      if (lang === "de") {
        const recipient = targetChar || "dem Spieler";
        return cleanSpokenText(`Infektion${roomDe}. Die Larve greift${targetDe} an. Keine Angriffskarten ziehen: Entferne die Larve vom Brett, lege sie auf das Charakter-Tableau und gib ${recipient} eine Kontaminationskarte. Entferne danach den roten Würfel.`);
      }
      const recipient = targetChar || "the player";
      return cleanSpokenText(`Infestation${roomEn}. The Larva strikes${targetEn}. Do not draw Intruder Attack cards: remove the Larva from the board, place it on the Character board, and give ${recipient} one Contamination card. Then remove the red cube.`);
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
      ? cleanSpokenText(`Ereignisphase. Ziehe ${count} Ereigniskarten. Lege sie offen in das dunkle Scanfeld und entferne danach den roten Würfel, damit der Xeno-Spieler eine Karte auswählt.`)
      : cleanSpokenText(`Event phase. Draw ${count} Event cards. Place them face up in the dark scanner zone, then remove the red cube so the Intruder Player can choose one.`);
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
        ? cleanSpokenText("Spezialeffekt Metamorphose. Jeder Charakter mit einer Larve stirbt sofort und platziert einen Kriecher in seinem Raum. Alle aktiven Charaktere ziehen 4 Karten und scannen ihre Kontaminationskarten. Entferne danach den roten Würfel.")
        : cleanSpokenText("Special effect: Metamorphosis. Every Character with a Larva dies immediately and places a Creeper in their room. All active Characters draw 4 cards and scan their Contamination cards. Then remove the red cube.");
    }
    if (effId === "pursuit") {
      if (targetChar) {
        return lang === "de"
          ? cleanSpokenText(`Spezialeffekt Verfolgung${room ? ` in Raum ${room}` : ""}. ${targetChar} muss sofort einen Geräuschwurf durchführen. Führe den Wurf aus und entferne danach den roten Würfel.`)
          : cleanSpokenText(`Special effect: Pursuit${room ? ` in Room ${room}` : ""}. ${targetChar} must immediately perform a Noise roll. Resolve the roll, then remove the red cube.`);
      }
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
        : "Special effect: Planning. The Intruder Player reinforces its hand for the next strike. Remove the red cube when ready.";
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

export function resolveTorchWheelIndexes(modelId, hw = {}) {
  const backend = hw?.backend || "cpu";
  if (backend !== "cuda") return [null];
  const cudaVer = Number(hw?.cudaVersion) || 0;
  if (modelId === "chatterbox") {
    // chatterbox-tts pins torch==2.6.0, which publishes cu124, cu126, and cu121 wheels
    if (cudaVer > 0 && cudaVer < 12.4) {
      return ["https://download.pytorch.org/whl/cu121", "https://download.pytorch.org/whl/cu118"];
    }
    return [
      "https://download.pytorch.org/whl/cu124",
      "https://download.pytorch.org/whl/cu126",
      "https://download.pytorch.org/whl/cu121",
    ];
  }
  const list = [];
  if (cudaVer === 0 || cudaVer >= 12.8) {
    list.push(
      "https://download.pytorch.org/whl/cu128",
      "https://download.pytorch.org/whl/cu126",
      "https://download.pytorch.org/whl/cu124",
    );
  } else if (cudaVer >= 12.6) {
    list.push(
      "https://download.pytorch.org/whl/cu126",
      "https://download.pytorch.org/whl/cu124",
      "https://download.pytorch.org/whl/cu121",
    );
  } else if (cudaVer >= 12.4) {
    list.push(
      "https://download.pytorch.org/whl/cu124",
      "https://download.pytorch.org/whl/cu121",
    );
  } else {
    list.push(
      "https://download.pytorch.org/whl/cu121",
      "https://download.pytorch.org/whl/cu118",
    );
  }
  // Kokoro runs cleanly on CPU as well if CUDA PyTorch wheels ever fail on an exotic driver/OS
  if (modelId === "kokoro") list.push(null);
  return list;
}

export function buildVenvEnv({
  venvDir,
  pyBin,
  uvBin = null,
  uvCacheDir = null,
  baseEnv = process.env,
  platform = process.platform,
} = {}) {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const delim = platform === "win32" ? ";" : ":";
  const env = { ...baseEnv };
  const pathKey = Object.keys(env).find(k => k.toLowerCase() === "path") || "PATH";
  const prefixDirs = [];
  if (pyBin) prefixDirs.push(pathApi.dirname(pyBin));
  if (uvBin && pathApi.isAbsolute(uvBin)) prefixDirs.push(pathApi.dirname(uvBin));
  const existingPath = env[pathKey] || "";
  const combinedPath = [...new Set([...prefixDirs, ...(existingPath ? [existingPath] : [])])].join(delim);
  env[pathKey] = combinedPath;
  if (pathKey !== "PATH") env.PATH = combinedPath;
  if (venvDir) env.VIRTUAL_ENV = venvDir;
  if (pyBin) env.UV_PYTHON = pyBin;
  if (uvCacheDir) env.UV_CACHE_DIR = uvCacheDir;
  env.UV_LINK_MODE = "copy";
  env.UV_PYTHON_DOWNLOADS = "automatic";
  env.PYTHONIOENCODING = "utf-8";
  env.HF_HUB_DISABLE_SYMLINKS_WARNING = "1";
  env.TOKENIZERS_PARALLELISM = "false";
  return env;
}

export function detectGpuHardware({ platform = process.platform, arch = process.arch } = {}) {
  if (platform === "win32" || platform === "linux") {
    try {
      const res = spawnSync("nvidia-smi", ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"], {
        encoding: "utf8",
        timeout: 4000,
        windowsHide: true,
      });
      if (res.status === 0 && res.stdout?.trim()) {
        const firstLine = res.stdout.trim().split(/\r?\n/)[0];
        const [rawName, rawVram] = firstLine.split(",").map(s => s.trim());
        const vramMb = Number.parseInt(rawVram, 10) || 0;
        let cudaVersion = null;
        try {
          const full = spawnSync("nvidia-smi", [], { encoding: "utf8", timeout: 3000, windowsHide: true });
          const m = String(full.stdout || "").match(/CUDA Version:\s*(\d+\.\d+)/i);
          if (m) cudaVersion = Number.parseFloat(m[1]);
        } catch {}
        if (rawName) {
          return {
            supported: vramMb === 0 || vramMb >= 3500,
            backend: "cuda",
            gpuName: rawName,
            vramMb,
            cudaVersion,
          };
        }
      }
    } catch {}
  }
  if (platform === "darwin" && arch === "arm64") {
    return {
      supported: true,
      backend: "mps",
      gpuName: "Apple Silicon (MPS)",
      vramMb: Math.round(os.totalmem() / (1024 * 1024)),
      cudaVersion: null,
    };
  }
  return { supported: false, backend: "cpu", gpuName: null, vramMb: 0, cudaVersion: null };
}

function runSubprocess(cmd, args, { timeoutMs = 120_000, stdinBuffer = null, cwd = undefined, env = undefined, onStderrLine = null } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, {
      cwd,
      env: env ?? process.env,
      stdio: [stdinBuffer != null ? "pipe" : "ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    let stderrBuf = "";
    let finished = false;
    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      try { proc.kill("SIGKILL"); } catch {}
      reject(new Error(`${cmd} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    proc.stdout.on("data", chunk => stdoutChunks.push(chunk));
    proc.stderr.on("data", chunk => {
      stderrChunks.push(chunk);
      if (onStderrLine) {
        stderrBuf += chunk.toString("utf8");
        const lines = stderrBuf.split(/\r?\n/);
        stderrBuf = lines.pop() ?? "";
        for (const l of lines) if (l.trim()) onStderrLine(l.trim());
      }
    });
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
        reject(new Error(`${cmd} exited with code ${code}: ${stderr.slice(-400)}`));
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
  const res = await fetchImpl(url, { redirect: "follow", signal: AbortSignal.timeout(180_000) });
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
  visionDir = path.join(REPO_ROOT, ".vision"),
  workerScriptPath = DEFAULT_WORKER_SCRIPT,
  credentialsStore = null,
  fetchImpl = globalThis.fetch,
  autoDownloadPiper = false,
  gpuHardware = null,
  maxCachedClips = 36,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const clipsById = new Map();
  const clipIdByHash = new Map();
  const hw = gpuHardware ?? detectGpuHardware({ platform, arch });

  const installState = {
    installing: false,
    target: null, // model ID being installed
    progress: 0,
    stage: "",
    error: null,
    promise: null,
  };

  // Single active warm Python worker (swaps cleanly when user switches local GPU model)
  const localWorker = {
    engineId: null,
    proc: null,
    ready: false,
    starting: false,
    startPromise: null,
    device: null,
    gpuName: hw.gpuName,
    attnImpl: null,
    loadMs: null,
    lastElapsedMsByModel: Object.create(null),
    reqSeq: 0,
    queue: Promise.resolve(),
    pending: new Map(),
    idleTimer: null,
  };

  function getVenvPythonPath(venvName) {
    if (!runtimeDir || !venvName) return null;
    const venvDir = path.join(runtimeDir, venvName);
    return platform === "win32"
      ? path.join(venvDir, "Scripts", "python.exe")
      : path.join(venvDir, "bin", "python");
  }

  function isLocalWorkerModelInstalled(modelId) {
    const spec = LOCAL_WORKER_SPECS[modelId];
    if (!spec || !runtimeDir) return false;
    const py = getVenvPythonPath(spec.venvName);
    if (!py || !existsSync(py)) return false;
    const primaryMarker = path.join(runtimeDir, spec.markerName);
    if (existsSync(primaryMarker)) return true;
    if (spec.legacyMarkerName && existsSync(path.join(runtimeDir, spec.legacyMarkerName))) return true;
    return false;
  }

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

  function isPiperInstalled(language, voiceProfile) {
    const binPath = getPiperBinaryPath();
    if (!binPath || !existsSync(binPath)) return false;
    const { onnxFile, jsonFile } = getVoicePaths(language, voiceProfile);
    return Boolean(onnxFile && jsonFile && existsSync(onnxFile) && existsSync(jsonFile));
  }

  function hasApiKey(providerId) {
    return Boolean(credentialsStore?.resolveApiKey?.(providerId)?.key);
  }

  function getModelsStatusMap(language = "de", voiceProfile = DEFAULT_XENO_VOICE_PROFILE) {
    const map = {};
    for (const def of XENO_VOICE_MODELS) {
      let installed = false;
      let canInstall = true;
      let reason = "";
      if (LOCAL_WORKER_SPECS[def.id]) {
        installed = isLocalWorkerModelInstalled(def.id);
        if (def.requiresGpu && !hw.supported) {
          canInstall = false;
          reason = "Requires an NVIDIA CUDA GPU or Apple Silicon GPU";
        }
      } else if (def.id === "openai-tts") {
        installed = hasApiKey("openai-api");
        canInstall = false;
        if (!installed) reason = "Add an OpenAI API key in AI Model Access";
      } else if (def.id === "gemini-tts") {
        installed = hasApiKey("google-api");
        canInstall = false;
        if (!installed) reason = "Add a Google Gemini API key in AI Model Access";
      } else if (def.id === "piper") {
        installed = isPiperInstalled(language, voiceProfile);
        canInstall = Boolean(resolvePiperArchiveSpec(platform, arch));
      }
      map[def.id] = {
        id: def.id,
        label: def.label,
        shortTag: def.shortTag,
        kind: def.kind,
        installed,
        canInstall,
        reason,
        warm: Boolean(localWorker.ready && localWorker.proc && localWorker.engineId === def.id),
        lastElapsedMs: localWorker.lastElapsedMsByModel[def.id] ?? null,
      };
    }
    return map;
  }

  function getStatus(language = "de", voiceProfile = DEFAULT_XENO_VOICE_PROFILE, selectedModel = "") {
    const lang = normalizeLanguage(language);
    const profileId = normalizeXenoVoiceProfile(voiceProfile);
    const modelId = normalizeXenoVoiceModel(selectedModel);
    const models = getModelsStatusMap(lang, profileId);
    const selectedInfo = modelId ? models[modelId] ?? null : null;
    const selectedModelReady = Boolean(selectedInfo?.installed);
    const { profileSpec, meta } = getVoicePaths(lang, profileId);

    // Backwards-compatible summary fields
    const anyGpuInstalled = Boolean(models["qwen3-0.6b"]?.installed || models["qwen3-1.7b"]?.installed || models.chatterbox?.installed || models.kokoro?.installed);
    const engine = selectedModelReady
      ? (modelId === "qwen3-1.7b" ? "qwen3-tts-gpu" : modelId)
      : anyGpuInstalled
        ? "qwen3-tts-gpu"
        : models["openai-tts"]?.installed
          ? "openai-tts"
          : models["gemini-tts"]?.installed
            ? "gemini-tts"
            : models.piper?.installed
              ? "piper-local"
              : "none";

    return {
      engine,
      ready: selectedModelReady,
      selectedModel: modelId,
      selectedModelReady,
      models,
      gpuSupported: Boolean(hw.supported),
      gpuBackend: hw.backend,
      gpuName: localWorker.gpuName || hw.gpuName,
      gpuVramMb: hw.vramMb,
      gpuInstalled: anyGpuInstalled,
      gpuWarm: Boolean(localWorker.ready && localWorker.proc && (!modelId || localWorker.engineId === modelId)),
      gpuStarting: Boolean(localWorker.starting),
      gpuLastElapsedMs: (modelId && localWorker.lastElapsedMsByModel[modelId]) || null,
      hasCloudTts: Boolean(models["openai-tts"]?.installed || models["gemini-tts"]?.installed),
      cloudProvider: models["openai-tts"]?.installed ? "openai-tts" : models["gemini-tts"]?.installed ? "gemini-tts" : null,
      cloudVoiceName: modelId === "openai-tts" ? profileSpec.openaiVoice : modelId === "gemini-tts" ? profileSpec.geminiVoice : null,
      piperSupported: Boolean(resolvePiperArchiveSpec(platform, arch)),
      piperInstalled: Boolean(getPiperBinaryPath() && existsSync(getPiperBinaryPath())),
      voiceInstalled: Boolean(models.piper?.installed),
      voiceProfile: profileId,
      voiceModelId: modelId || meta.id,
      language: lang,
      installing: installState.installing,
      installTarget: installState.target,
      progress: installState.progress,
      stage: installState.stage,
      error: installState.error,
    };
  }

  function storeClip({ buffer, contentType, provider, voiceModel, voiceProfile, language, spokenText, hashKey, elapsedMs = null }) {
    const clipId = `xv_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const record = {
      clipId,
      clipUrl: `/api/xeno-ai/voice/${clipId}`,
      buffer,
      contentType,
      provider,
      voiceModel,
      voiceProfile,
      language,
      spokenText,
      hashKey,
      elapsedMs,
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

  function findExistingUvBinary() {
    const uvExe = platform === "win32" ? "uv.exe" : "uv";
    const candidates = [
      path.join(visionDir, uvExe),
      runtimeDir ? path.join(runtimeDir, uvExe) : null,
    ];
    for (const c of candidates) {
      if (c && existsSync(c)) return c;
    }
    try {
      const locator = platform === "win32" ? "where" : "which";
      const res = spawnSync(locator, [uvExe], { encoding: "utf8", timeout: 3000, windowsHide: true });
      if (res.status === 0 && res.stdout?.trim()) {
        const found = res.stdout.trim().split(/\r?\n/)[0].trim();
        if (found && existsSync(found)) return found;
      }
    } catch {}
    return null;
  }

  async function ensureUvBinary() {
    const existing = findExistingUvBinary();
    if (existing) return existing;
    const uvExe = platform === "win32" ? "uv.exe" : "uv";
    const archiveName = UV_ARCHIVES[`${platform}-${arch}`];
    if (!archiveName) {
      throw new Error(`Automatic uv download unsupported on ${platform}-${arch}`);
    }
    const url = `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${archiveName}`;
    const archivePath = path.join(runtimeDir, `uv-${archiveName}`);
    await mkdir(runtimeDir, { recursive: true });
    installState.stage = "Downloading uv Python package manager…";
    await downloadFileToPath(url, archivePath, { fetchImpl });
    if (archiveName.endsWith(".zip")) {
      const psCmd = `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${runtimeDir.replace(/'/g, "''")}' -Force`;
      await runSubprocess("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psCmd], { timeoutMs: 60_000 });
    } else {
      await runSubprocess("tar", ["-xzf", archivePath, "--strip-components=1", "-C", runtimeDir], { timeoutMs: 60_000 });
    }
    await unlink(archivePath).catch(() => {});
    const target = path.join(runtimeDir, uvExe);
    if (platform !== "win32" && existsSync(target)) {
      try { await chmod(target, 0o755); } catch {}
    }
    if (!existsSync(target)) {
      throw new Error(`uv binary not found after extraction at ${target}`);
    }
    return target;
  }

  async function ensureSpacyModels(uvBin, pyBin, spacyModels, venvEnv, metaLabel) {
    if (!Array.isArray(spacyModels) || !spacyModels.length) return;
    for (const modelName of spacyModels) {
      const hasModel = spawnSync(pyBin, ["-c", `import ${modelName}`], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 15_000,
        env: venvEnv,
      }).status === 0;
      if (hasModel) continue;

      installState.progress = 64;
      installState.stage = `Installing ${metaLabel} language model (${modelName})…`;

      // Resolve installed spaCy major.minor so we install the exact matching wheel directly via uv
      const verRes = spawnSync(pyBin, [
        "-c",
        "import spacy; p = spacy.__version__.split('.'); print(f'{p[0]}.{p[1]}.0')",
      ], { encoding: "utf8", windowsHide: true, timeout: 15_000, env: venvEnv });
      const mmVer = (verRes.status === 0 && verRes.stdout?.trim().match(/^\d+\.\d+\.\d+$/))
        ? verRes.stdout.trim()
        : "3.8.0";
      const wheelUrl = `https://github.com/explosion/spacy-models/releases/download/${modelName}-${mmVer}/${modelName}-${mmVer}-py3-none-any.whl`;

      try {
        await runSubprocess(uvBin, ["pip", "install", "--python", pyBin, wheelUrl], {
          timeoutMs: 240_000,
          env: venvEnv,
        });
      } catch {
        // Fallback: let spaCy CLI resolve and install the best compatible model inside the activated venv
        await runSubprocess(pyBin, ["-m", "spacy", "download", modelName], {
          timeoutMs: 240_000,
          env: venvEnv,
        });
      }
    }
  }

  async function installLocalWorkerModel(modelId) {
    const spec = LOCAL_WORKER_SPECS[modelId];
    const meta = XENO_VOICE_MODELS.find(m => m.id === modelId);
    if (!spec || !meta) throw new Error(`Unsupported local model: ${modelId}`);
    if (!runtimeDir) throw new Error("Voice runtimeDir is not configured.");
    if (meta.requiresGpu && !hw.supported) {
      throw new Error(`${meta.label} requires an NVIDIA CUDA GPU or Apple Silicon GPU.`);
    }
    if (isLocalWorkerModelInstalled(modelId)) {
      return getStatus("de", DEFAULT_XENO_VOICE_PROFILE, modelId);
    }
    if (installState.installing && installState.promise) {
      await installState.promise;
      if (isLocalWorkerModelInstalled(modelId)) {
        return getStatus("de", DEFAULT_XENO_VOICE_PROFILE, modelId);
      }
    }

    installState.installing = true;
    installState.target = modelId;
    installState.progress = 5;
    installState.error = null;
    installState.stage = `Preparing ${meta.label}…`;

    installState.promise = (async () => {
      try {
        await mkdir(runtimeDir, { recursive: true });
        const uvBin = await ensureUvBinary();
        const venvDir = path.join(runtimeDir, spec.venvName);
        const pyBin = getVenvPythonPath(spec.venvName);
        const uvCacheDir = existsSync(path.join(visionDir, "uv-cache"))
          ? path.join(visionDir, "uv-cache")
          : path.join(runtimeDir, "uv-cache");
        const venvEnv = buildVenvEnv({ venvDir, pyBin, uvBin, uvCacheDir, platform });

        // 1. Create or self-heal isolated Python 3.12 venv (seeded with pip/setuptools/wheel)
        let venvHealthy = existsSync(pyBin) && spawnSync(pyBin, ["-c", "import sys"], {
          windowsHide: true,
          stdio: "ignore",
          timeout: 15_000,
          env: venvEnv,
        }).status === 0;

        if (!venvHealthy) {
          if (existsSync(venvDir)) {
            installState.stage = `Repairing broken Python environment (${spec.venvName})…`;
            await rm(venvDir, { recursive: true, force: true }).catch(() => {});
          }
          installState.progress = 12;
          installState.stage = `Creating isolated Python 3.12 environment (${spec.venvName})…`;
          await runSubprocess(uvBin, ["venv", "--seed", "--python", "3.12", venvDir], {
            timeoutMs: 180_000,
            env: venvEnv,
          });
          venvHealthy = true;
        } else {
          // Self-heal pre-existing unseeded venvs (e.g. from earlier install attempts) that lack pip
          const hasPip = spawnSync(pyBin, ["-m", "pip", "--version"], {
            windowsHide: true,
            stdio: "ignore",
            timeout: 15_000,
            env: venvEnv,
          }).status === 0;
          if (!hasPip) {
            installState.progress = 14;
            installState.stage = `Bootstrapping pip inside ${spec.venvName}…`;
            await runSubprocess(uvBin, ["pip", "install", "--python", pyBin, "pip", "setuptools", "wheel"], {
              timeoutMs: 120_000,
              env: venvEnv,
            });
          }
        }

        // 2. Verify all required imports + CUDA torch availability; install with automatic index fallback
        const checkCmd = hw.backend === "cuda" && spec.requiresCudaTorch
          ? `${spec.verifyImport}; assert torch.cuda.is_available()`
          : spec.verifyImport;
        const depsReady = spawnSync(pyBin, ["-c", checkCmd], {
          windowsHide: true,
          stdio: "ignore",
          timeout: 20_000,
          env: venvEnv,
        }).status === 0;

        if (!depsReady) {
          const wheelIndexes = resolveTorchWheelIndexes(modelId, hw);
          let lastInstallErr = null;
          let installedOk = false;
          for (const idxUrl of wheelIndexes) {
            try {
              const cudaTag = idxUrl ? idxUrl.split("/").pop() : "CPU/PyPI";
              if (idxUrl) {
                installState.progress = 26;
                installState.stage = `Installing PyTorch (${cudaTag}) for ${hw.gpuName || "GPU"}…`;
                await runSubprocess(uvBin, [
                  "pip", "install", "--python", pyBin,
                  ...spec.torchPkgs,
                  "--index-url", idxUrl,
                ], { timeoutMs: 420_000, env: venvEnv });

                installState.progress = 52;
                installState.stage = `Installing ${meta.label} runtime packages…`;
                await runSubprocess(uvBin, [
                  "pip", "install", "--python", pyBin,
                  "--extra-index-url", idxUrl,
                  "--index-strategy", "unsafe-best-match",
                  ...spec.extraPkgs,
                ], { timeoutMs: 360_000, env: venvEnv });
              } else {
                installState.progress = 32;
                installState.stage = `Installing PyTorch (${cudaTag}) & ${meta.label} packages…`;
                await runSubprocess(uvBin, [
                  "pip", "install", "--python", pyBin,
                  ...spec.torchPkgs, ...spec.extraPkgs,
                ], { timeoutMs: 420_000, env: venvEnv });
              }
              installedOk = true;
              break;
            } catch (err) {
              lastInstallErr = err;
            }
          }
          if (!installedOk && lastInstallErr) {
            throw lastInstallErr;
          }
        }

        // 3. Pre-install any required spaCy / auxiliary language models (e.g. en_core_web_sm for Kokoro)
        await ensureSpacyModels(uvBin, pyBin, spec.spacyModels, venvEnv, meta.label);

        // 4. Download model weights & verify end-to-end warmup inside activated venvEnv
        installState.progress = 72;
        installState.stage = `Downloading ${meta.label} weights (${meta.downloadSize}) & warming up…`;
        await runSubprocess(pyBin, [workerScriptPath, "--engine", modelId, "--preload-only"], {
          timeoutMs: 600_000,
          env: venvEnv,
          onStderrLine: line => {
            if (/downloading|fetching/i.test(line)) {
              installState.stage = `Downloading ${meta.label}… ${line.slice(0, 60)}`;
            }
          },
        });

        await writeFile(path.join(runtimeDir, spec.markerName), JSON.stringify({
          modelId,
          hfModelId: spec.hfModelId,
          gpuName: hw.gpuName,
          backend: hw.backend,
          cudaVersion: hw.cudaVersion ?? null,
          installedAt: new Date().toISOString(),
        }, null, 2) + "\n", "utf8");

        installState.progress = 100;
        installState.stage = `${meta.label} ready`;
      } catch (err) {
        installState.error = err.message || String(err);
        installState.stage = `${meta.label} installation failed`;
        throw err;
      } finally {
        installState.installing = false;
      }
    })();

    await installState.promise;
    void ensureLocalWorker(modelId).catch(() => {});
    return getStatus("de", DEFAULT_XENO_VOICE_PROFILE, modelId);
  }

  async function installModel(modelId, { language = "de", voiceProfile = DEFAULT_XENO_VOICE_PROFILE } = {}) {
    const id = normalizeXenoVoiceModel(modelId);
    if (!id) throw new Error(`Unknown voice model "${modelId}".`);
    if (LOCAL_WORKER_SPECS[id]) {
      return installLocalWorkerModel(id);
    }
    if (id === "piper") {
      await ensurePiperInstalled(language, voiceProfile);
      return getStatus(language, voiceProfile, "piper");
    }
    throw new Error(`Model "${id}" is a cloud API model and does not require local installation.`);
  }

  function resetWorkerIdleTimer() {
    if (localWorker.idleTimer) clearTimeout(localWorker.idleTimer);
    localWorker.idleTimer = setTimeout(() => {
      stopLocalWorker();
    }, GPU_WORKER_IDLE_MS);
    localWorker.idleTimer.unref?.();
  }

  function stopLocalWorker() {
    if (localWorker.idleTimer) {
      clearTimeout(localWorker.idleTimer);
      localWorker.idleTimer = null;
    }
    const proc = localWorker.proc;
    localWorker.proc = null;
    localWorker.engineId = null;
    localWorker.ready = false;
    localWorker.starting = false;
    localWorker.startPromise = null;
    for (const [, p] of localWorker.pending) {
      p.reject(new Error("Local TTS worker stopped"));
    }
    localWorker.pending.clear();
    if (proc) {
      try { proc.stdin.write(JSON.stringify({ id: "shutdown", cmd: "shutdown" }) + "\n"); } catch {}
      setTimeout(() => { try { proc.kill("SIGTERM"); } catch {} }, 400).unref?.();
    }
  }

  async function ensureLocalWorker(modelId) {
    const spec = LOCAL_WORKER_SPECS[modelId];
    if (!spec || !isLocalWorkerModelInstalled(modelId)) return false;

    if (localWorker.ready && localWorker.proc && localWorker.engineId === modelId) {
      resetWorkerIdleTimer();
      return true;
    }
    // Switching local model -> cleanly unload previous worker to free VRAM first!
    if (localWorker.proc && localWorker.engineId !== modelId) {
      stopLocalWorker();
    }
    if (localWorker.starting && localWorker.startPromise && localWorker.engineId === modelId) {
      return localWorker.startPromise;
    }

    localWorker.engineId = modelId;
    localWorker.starting = true;
    localWorker.startPromise = new Promise((resolve, reject) => {
      const venvDir = path.join(runtimeDir, spec.venvName);
      const pyBin = getVenvPythonPath(spec.venvName);
      const uvBin = findExistingUvBinary();
      const proc = spawn(pyBin, [workerScriptPath, "--engine", modelId], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: buildVenvEnv({ venvDir, pyBin, uvBin, platform }),
      });
      localWorker.proc = proc;
      let settled = false;
      let lastStderr = "";

      const startTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          if (localWorker.proc === proc) stopLocalWorker();
          reject(new Error(`${modelId} worker failed to load within 90s`));
        }
      }, 90_000);

      proc.stderr.on("data", chunk => {
        lastStderr = (lastStderr + chunk.toString("utf8")).slice(-600);
      });

      const rl = readline.createInterface({ input: proc.stdout });
      rl.on("line", line => {
        if (localWorker.proc !== proc) return;
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg;
        try { msg = JSON.parse(trimmed); } catch { return; }

        if (msg.event === "status") {
          if (msg.gpuName) localWorker.gpuName = msg.gpuName;
          return;
        }
        if (msg.event === "ready") {
          clearTimeout(startTimer);
          localWorker.ready = true;
          localWorker.starting = false;
          localWorker.device = msg.device || "cuda:0";
          localWorker.gpuName = msg.gpuName || hw.gpuName;
          localWorker.attnImpl = msg.attnImpl || "sdpa";
          localWorker.loadMs = msg.loadMs ?? null;
          resetWorkerIdleTimer();
          if (!settled) {
            settled = true;
            resolve(true);
          }
          return;
        }
        if (msg.event === "fatal") {
          clearTimeout(startTimer);
          const err = new Error(msg.error || `${modelId} worker fatal error`);
          if (localWorker.proc === proc) stopLocalWorker();
          if (!settled) {
            settled = true;
            reject(err);
          }
          return;
        }
        if (msg.id && localWorker.pending.has(msg.id)) {
          const entry = localWorker.pending.get(msg.id);
          localWorker.pending.delete(msg.id);
          entry.resolve(msg);
        }
      });

      proc.on("error", err => {
        clearTimeout(startTimer);
        if (localWorker.proc === proc) stopLocalWorker();
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      proc.on("close", code => {
        clearTimeout(startTimer);
        const isActiveProc = localWorker.proc === proc;
        const wasReady = isActiveProc && localWorker.ready;
        if (isActiveProc) stopLocalWorker();
        if (!settled) {
          settled = true;
          reject(new Error(`${modelId} worker exited (${code}): ${lastStderr.slice(-260)}`));
        } else if (wasReady) {
          console.warn(`[xeno-ai-voice] Local TTS worker (${modelId}) closed unexpectedly (code ${code})`);
        }
      });
    });

    try {
      return await localWorker.startPromise;
    } finally {
      localWorker.starting = false;
    }
  }

  async function synthesizeLocalWorker(modelId, text, language, profileSpec) {
    if (!isLocalWorkerModelInstalled(modelId)) return null;
    await ensureLocalWorker(modelId);
    if (!localWorker.ready || !localWorker.proc || localWorker.engineId !== modelId) return null;

    const task = async () => {
      resetWorkerIdleTimer();
      const reqId = `w_${++localWorker.reqSeq}`;
      const payload = {
        id: reqId,
        cmd: "synthesize",
        text,
        language,
        voiceProfile: profileSpec.id,
        instruct: profileSpec.qwenInstruct,
        seed: profileSpec.qwenSeed,
      };
      const resp = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          localWorker.pending.delete(reqId);
          reject(new Error(`${modelId} synthesis timed out after 40s`));
        }, 40_000);
        localWorker.pending.set(reqId, {
          resolve: msg => { clearTimeout(timer); resolve(msg); },
          reject: err => { clearTimeout(timer); reject(err); },
        });
        try {
          localWorker.proc.stdin.write(JSON.stringify(payload) + "\n");
        } catch (err) {
          clearTimeout(timer);
          localWorker.pending.delete(reqId);
          reject(err);
        }
      });
      if (!resp?.ok || !resp.wavBase64) {
        throw new Error(resp?.error || `${modelId} returned empty audio`);
      }
      if (Number.isFinite(resp.elapsedMs)) {
        localWorker.lastElapsedMsByModel[modelId] = resp.elapsedMs;
      }
      const providerTag = modelId === "qwen3-1.7b" ? "qwen3-tts-gpu" : modelId;
      return {
        buffer: Buffer.from(resp.wavBase64, "base64"),
        contentType: "audio/wav",
        provider: providerTag,
        elapsedMs: resp.elapsedMs ?? null,
      };
    };

    const run = localWorker.queue.then(task, task);
    localWorker.queue = run.catch(() => {});
    return run;
  }

  async function ensurePiperInstalled(language = "de", voiceProfile = DEFAULT_XENO_VOICE_PROFILE) {
    const lang = normalizeLanguage(language);
    const profileId = normalizeXenoVoiceProfile(voiceProfile);
    const spec = resolvePiperArchiveSpec(platform, arch);
    if (!runtimeDir || !spec) {
      throw new Error(`Piper offline voice is not supported on ${platform}/${arch}.`);
    }
    const binPath = getPiperBinaryPath();
    const { meta, onnxFile, jsonFile } = getVoicePaths(lang, profileId);
    const needBin = !existsSync(binPath);
    const needVoice = !existsSync(onnxFile) || !existsSync(jsonFile);
    if (!needBin && !needVoice) {
      return getStatus(lang, profileId, "piper");
    }
    if (installState.installing && installState.promise) {
      await installState.promise;
      if (existsSync(binPath) && existsSync(onnxFile) && existsSync(jsonFile)) {
        return getStatus(lang, profileId, "piper");
      }
    }

    installState.installing = true;
    installState.target = "piper";
    installState.progress = 5;
    installState.error = null;
    installState.stage = needBin
      ? "Downloading Piper offline CPU runtime…"
      : `Downloading ${meta.id} voice…`;

    installState.promise = (async () => {
      try {
        await mkdir(runtimeDir, { recursive: true });
        if (!existsSync(binPath)) {
          const archivePath = path.join(runtimeDir, spec.archiveName);
          const archiveUrl = `${PIPER_RELEASE_BASE}/${spec.archiveName}`;
          await downloadFileToPath(archiveUrl, archivePath, {
            fetchImpl,
            onProgress: pct => { installState.progress = Math.round(5 + pct * 35); },
          });
          installState.progress = 42;
          if (spec.kind === "zip") {
            const psCmd = `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${runtimeDir.replace(/'/g, "''")}' -Force`;
            await runSubprocess("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psCmd], { timeoutMs: 90_000 });
          } else {
            await runSubprocess("tar", ["-xzf", archivePath, "-C", runtimeDir], { timeoutMs: 90_000 });
            try { await chmod(binPath, 0o755); } catch {}
          }
          await unlink(archivePath).catch(() => {});
        }
        if (!existsSync(jsonFile)) {
          installState.progress = 48;
          await downloadFileToPath(`${PIPER_VOICE_BASE}/${meta.jsonPath}`, jsonFile, { fetchImpl });
        }
        if (!existsSync(onnxFile)) {
          installState.progress = 52;
          await downloadFileToPath(`${PIPER_VOICE_BASE}/${meta.onnxPath}`, onnxFile, {
            fetchImpl,
            onProgress: pct => { installState.progress = Math.round(52 + pct * 46); },
          });
        }
        installState.progress = 100;
        installState.stage = "Piper CPU voice ready";
      } catch (err) {
        installState.error = err.message || String(err);
        installState.stage = "Piper installation failed";
        throw err;
      } finally {
        installState.installing = false;
      }
    })();

    await installState.promise;
    return getStatus(lang, profileId, "piper");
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
      const t0 = Date.now();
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
          const elapsedMs = Date.now() - t0;
          localWorker.lastElapsedMsByModel["openai-tts"] = elapsedMs;
          return { buffer: buf, contentType: "audio/mpeg", provider: `openai-${attempt.model}`, elapsedMs };
        }
      }
      const errTxt = await res.text().catch(() => "");
      lastErr = new Error(`OpenAI TTS (${attempt.model}) HTTP ${res.status}: ${errTxt.slice(0, 200)}`);
      if (res.status === 401 || res.status === 403 || res.status === 429) break;
    }
    throw lastErr;
  }

  async function synthesizeGemini(text, apiKey, profileSpec) {
    const t0 = Date.now();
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
    const elapsedMs = Date.now() - t0;
    localWorker.lastElapsedMsByModel["gemini-tts"] = elapsedMs;
    if (mime.includes("wav") || mime.includes("mpeg") || mime.includes("mp3") || mime.includes("ogg")) {
      return { buffer: rawBuf, contentType: mime.split(";")[0], provider: "gemini-tts", elapsedMs };
    }
    const rateMatch = mime.match(/rate=(\d+)/);
    const sampleRate = rateMatch ? parseInt(rateMatch[1], 10) : 24000;
    return {
      buffer: wrapPcm16MonoToWav(rawBuf, Number.isFinite(sampleRate) ? sampleRate : 24000),
      contentType: "audio/wav",
      provider: "gemini-tts",
      elapsedMs,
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
      "--length_scale", String(meta.lengthScale ?? 1.08),
      "--noise_scale", "0.52",
      "--noise_w", "0.65",
      ...(Number.isInteger(meta.speakerId) ? ["--speaker", String(meta.speakerId)] : []),
      "--output_raw",
    ];
    const t0 = Date.now();
    const { stdout } = await runSubprocess(binPath, args, {
      timeoutMs: 15_000,
      stdinBuffer: Buffer.from(`${text}\n`, "utf8"),
      cwd: path.dirname(binPath),
    });
    if (!stdout || stdout.length < 320) {
      throw new Error("Piper produced empty PCM output");
    }
    const elapsedMs = Date.now() - t0;
    localWorker.lastElapsedMsByModel.piper = elapsedMs;
    return {
      buffer: wrapPcm16MonoToWav(stdout, sampleRate),
      contentType: "audio/wav",
      provider: "piper-local",
      elapsedMs,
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
        "$synth.Rate = -1",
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
    voiceModel = null,
    voiceProfile = DEFAULT_XENO_VOICE_PROFILE,
    allowInstallWait = false,
  } = {}) {
    const spokenText = cleanSpokenText(text);
    const lang = normalizeLanguage(language);
    const profileId = normalizeXenoVoiceProfile(voiceProfile);
    const profileSpec = resolveProfileSpec(profileId);
    if (!spokenText) return null;

    // Explicit model mode: strictly run ONLY the user-selected installed model (never silently downgrade!)
    const explicitModel = voiceModel !== null && voiceModel !== undefined ? normalizeXenoVoiceModel(voiceModel) : null;
    if (explicitModel !== null) {
      if (!explicitModel) return null;
      const hashKey = createHash("sha1").update(`${explicitModel}|${profileId}|${lang}|${spokenText}`).digest("hex");
      const cachedId = clipIdByHash.get(hashKey);
      if (cachedId && clipsById.has(cachedId)) {
        const hit = clipsById.get(cachedId);
        return {
          clipId: hit.clipId,
          clipUrl: hit.clipUrl,
          provider: hit.provider,
          voiceModel: explicitModel,
          voiceProfile: profileId,
          language: hit.language,
          spokenText: hit.spokenText,
          elapsedMs: 0,
          fallback: null,
        };
      }

      if (LOCAL_WORKER_SPECS[explicitModel]) {
        const res = await synthesizeLocalWorker(explicitModel, spokenText, lang, profileSpec);
        if (!res) throw new Error(`${explicitModel} is not installed yet.`);
        const rec = storeClip({ ...res, voiceModel: explicitModel, voiceProfile: profileId, language: lang, spokenText, hashKey });
        return {
          clipId: rec.clipId,
          clipUrl: rec.clipUrl,
          provider: rec.provider,
          voiceModel: explicitModel,
          voiceProfile: profileId,
          language: lang,
          spokenText,
          elapsedMs: rec.elapsedMs,
          fallback: null,
        };
      }
      if (explicitModel === "openai-tts") {
        const key = credentialsStore?.resolveApiKey?.("openai-api")?.key;
        if (!key) throw new Error("OpenAI API key is not configured.");
        const res = await synthesizeOpenAi(spokenText, key, profileSpec);
        const rec = storeClip({ ...res, voiceModel: explicitModel, voiceProfile: profileId, language: lang, spokenText, hashKey });
        return { clipId: rec.clipId, clipUrl: rec.clipUrl, provider: rec.provider, voiceModel: explicitModel, voiceProfile: profileId, language: lang, spokenText, elapsedMs: rec.elapsedMs, fallback: null };
      }
      if (explicitModel === "gemini-tts") {
        const key = credentialsStore?.resolveApiKey?.("google-api")?.key;
        if (!key) throw new Error("Google Gemini API key is not configured.");
        const res = await synthesizeGemini(spokenText, key, profileSpec);
        const rec = storeClip({ ...res, voiceModel: explicitModel, voiceProfile: profileId, language: lang, spokenText, hashKey });
        return { clipId: rec.clipId, clipUrl: rec.clipUrl, provider: rec.provider, voiceModel: explicitModel, voiceProfile: profileId, language: lang, spokenText, elapsedMs: rec.elapsedMs, fallback: null };
      }
      if (explicitModel === "piper") {
        if (!isPiperInstalled(lang, profileId) && allowInstallWait) {
          await ensurePiperInstalled(lang, profileId);
        }
        const res = await synthesizePiper(spokenText, lang, profileId);
        if (!res) throw new Error("Piper voice is not installed yet.");
        const rec = storeClip({ ...res, voiceModel: explicitModel, voiceProfile: profileId, language: lang, spokenText, hashKey });
        return { clipId: rec.clipId, clipUrl: rec.clipUrl, provider: rec.provider, voiceModel: explicitModel, voiceProfile: profileId, language: lang, spokenText, elapsedMs: rec.elapsedMs, fallback: null };
      }
      return null;
    }

    // Auto / legacy tier mode (when caller didn't specify a modelId)
    const status = getStatus(lang, profileId);
    const hashKey = createHash("sha1").update(`${status.engine}|${profileId}|${lang}|${spokenText}`).digest("hex");
    const cachedId = clipIdByHash.get(hashKey);
    if (cachedId && clipsById.has(cachedId)) {
      const hit = clipsById.get(cachedId);
      return { clipId: hit.clipId, clipUrl: hit.clipUrl, provider: hit.provider, voiceProfile: profileId, language: hit.language, spokenText: hit.spokenText, elapsedMs: 0, fallback: null };
    }

    for (const gpuId of ["qwen3-0.6b", "chatterbox", "qwen3-1.7b", "kokoro"]) {
      if (isLocalWorkerModelInstalled(gpuId)) {
        try {
          const gpuRes = await synthesizeLocalWorker(gpuId, spokenText, lang, profileSpec);
          if (gpuRes) {
            const rec = storeClip({ ...gpuRes, voiceModel: gpuId, voiceProfile: profileId, language: lang, spokenText, hashKey });
            return { clipId: rec.clipId, clipUrl: rec.clipUrl, provider: rec.provider, voiceModel: gpuId, voiceProfile: profileId, language: lang, spokenText, elapsedMs: rec.elapsedMs, fallback: null };
          }
        } catch {}
      }
    }

    const openaiKey = credentialsStore?.resolveApiKey?.("openai-api")?.key;
    if (openaiKey) {
      try {
        const res = await synthesizeOpenAi(spokenText, openaiKey, profileSpec);
        const rec = storeClip({ ...res, voiceModel: "openai-tts", voiceProfile: profileId, language: lang, spokenText, hashKey });
        return { clipId: rec.clipId, clipUrl: rec.clipUrl, provider: rec.provider, voiceModel: "openai-tts", voiceProfile: profileId, language: lang, spokenText, elapsedMs: rec.elapsedMs, fallback: null };
      } catch {}
    }

    const googleKey = credentialsStore?.resolveApiKey?.("google-api")?.key;
    if (googleKey) {
      try {
        const res = await synthesizeGemini(spokenText, googleKey, profileSpec);
        const rec = storeClip({ ...res, voiceModel: "gemini-tts", voiceProfile: profileId, language: lang, spokenText, hashKey });
        return { clipId: rec.clipId, clipUrl: rec.clipUrl, provider: rec.provider, voiceModel: "gemini-tts", voiceProfile: profileId, language: lang, spokenText, elapsedMs: rec.elapsedMs, fallback: null };
      } catch {}
    }

    if (runtimeDir && resolvePiperArchiveSpec(platform, arch)) {
      if (!isPiperInstalled(lang, profileId) && autoDownloadPiper && !hw.supported) {
        if (allowInstallWait) { try { await ensurePiperInstalled(lang, profileId); } catch {} }
      }
      try {
        const piperRes = await synthesizePiper(spokenText, lang, profileId);
        if (piperRes) {
          const rec = storeClip({ ...piperRes, voiceModel: "piper", voiceProfile: profileId, language: lang, spokenText, hashKey });
          return { clipId: rec.clipId, clipUrl: rec.clipUrl, provider: rec.provider, voiceModel: "piper", voiceProfile: profileId, language: lang, spokenText, elapsedMs: rec.elapsedMs, fallback: null };
        }
      } catch {}
    }

    try {
      const sapiRes = await synthesizeWindowsSapi(spokenText, lang, profileSpec);
      if (sapiRes) {
        const rec = storeClip({ ...sapiRes, voiceModel: "windows-speech", voiceProfile: profileId, language: lang, spokenText, hashKey });
        return { clipId: rec.clipId, clipUrl: rec.clipUrl, provider: rec.provider, voiceProfile: profileId, language: lang, spokenText, elapsedMs: null, fallback: null };
      }
    } catch {}

    return {
      clipId: null,
      clipUrl: null,
      provider: "browser-speech",
      voiceProfile: profileId,
      language: lang,
      spokenText,
      elapsedMs: null,
      fallback: "browser-speech",
    };
  }

  function warmupModel(modelId) {
    const id = normalizeXenoVoiceModel(modelId);
    if (id && LOCAL_WORKER_SPECS[id] && isLocalWorkerModelInstalled(id)) {
      void ensureLocalWorker(id).catch(err => {
        console.warn(`[xeno-ai-voice] Worker warmup (${id}) warning:`, err.message);
      });
    }
  }

  function shutdown() {
    stopLocalWorker();
  }

  process.once("exit", () => stopLocalWorker());

  return {
    getStatus,
    getClip,
    installModel,
    installGpuRuntime: () => installLocalWorkerModel("qwen3-1.7b"),
    ensurePiperInstalled,
    warmupModel,
    warmupGpuVoice: modelId => warmupModel(modelId || "qwen3-1.7b"),
    shutdown,
    synthesize,
  };
}
