// Shared TTS voice model & profile catalog used by TableTop Beamer's core
// voice synthesis service (`src/server/xeno-ai-voice.mjs`) and add-ons.

export const DEFAULT_XENO_VOICE_PROFILE = "abyss";

export const XENO_VOICE_MODELS = Object.freeze([
  Object.freeze({
    id: "qwen3-0.6b",
    label: "Qwen3-TTS 0.6B Fast (GPU)",
    shortTag: "Fast GPU · ~1.5–2.5s",
    kind: "local-gpu",
    requiresGpu: true,
    downloadSize: "~1.8 GB",
    vramHint: "~2.5 GB VRAM",
    languages: "German & English (native)",
    description: "Fast local GPU neural model (~2.5× faster than 1.7B) with native German & English and emotion/tone control. Great balance of speed and naturalness.",
    installSummary: "Downloads an isolated Python 3.12 CUDA environment (reused across Qwen3 models) and Qwen3-TTS 0.6B CustomVoice (~1.8 GB, ~2.5 GB VRAM). Runs 100% offline on your GPU.",
  }),
  Object.freeze({
    id: "chatterbox",
    label: "Chatterbox Multilingual (GPU)",
    shortTag: "Fast GPU · ~1–2s",
    kind: "local-gpu",
    requiresGpu: true,
    downloadSize: "~2.2 GB",
    vramHint: "~3.5 GB VRAM",
    languages: "German & English (native)",
    description: "Expressive, natural multilingual GPU model (MIT) with fast ~1–2s generation on RTX GPUs and convincing German & English cadence.",
    installSummary: "Creates an isolated Python 3.12 CUDA environment and installs Resemble AI Chatterbox Multilingual (~2.2 GB download, ~3.5 GB VRAM). Runs 100% offline on your GPU.",
  }),
  Object.freeze({
    id: "kokoro",
    label: "Kokoro-82M Ultra-Fast (GPU/CPU)",
    shortTag: "Ultra-Fast · <0.2s",
    kind: "local-gpu",
    requiresGpu: false,
    downloadSize: "~330 MB",
    vramHint: "<1.5 GB VRAM",
    languages: "Best for English (limited German)",
    description: "Near-instant lightweight neural voice (<0.2s per turn) with studio-quality English narration. Best choice if you play in English and want zero wait.",
    installSummary: "Creates an isolated Python 3.12 environment and installs Kokoro-82M (~330 MB download). Generates speech in under 0.2 seconds locally.",
  }),
  Object.freeze({
    id: "qwen3-1.7b",
    label: "Qwen3-TTS 1.7B VoiceDesign (GPU)",
    shortTag: "Peak Acting · ~4–9s",
    kind: "local-gpu",
    requiresGpu: true,
    downloadSize: "~3.5 GB",
    vramHint: "~5 GB VRAM",
    languages: "German & English (native)",
    description: "Highest-detail cinematic voice design from text prompts (true deep horror, whispers, cold female AI). Slower per turn than 0.6B or Chatterbox.",
    installSummary: "Downloads an isolated Python 3.12 CUDA environment and Qwen3-TTS 1.7B VoiceDesign (~3.5 GB download, ~5 GB VRAM). Runs 100% offline on your GPU.",
  }),
  Object.freeze({
    id: "openai-tts",
    label: "OpenAI Cloud Neural (gpt-4o-mini-tts)",
    shortTag: "Cloud · ~0.8s",
    kind: "cloud-api",
    requiresApiKey: "openai-api",
    downloadSize: "0 MB (Cloud)",
    vramHint: "0 GB VRAM",
    languages: "German & English (native)",
    description: "Studio-quality cloud neural voice with natural horror/sci-fi acting in under 1 second and zero local VRAM usage. Requires an OpenAI API key.",
    installSummary: "No local download required — configure and verify an OpenAI API key under AI Model Access above to unlock OpenAI Cloud Neural voice.",
  }),
  Object.freeze({
    id: "gemini-tts",
    label: "Google Gemini Cloud Neural",
    shortTag: "Cloud · ~1.0s",
    kind: "cloud-api",
    requiresApiKey: "google-api",
    downloadSize: "0 MB (Cloud)",
    vramHint: "0 GB VRAM",
    languages: "German & English (native)",
    description: "Studio-quality Google Gemini 2.5 native neural voices in German & English with zero local VRAM usage. Requires a Google Gemini API key.",
    installSummary: "No local download required — configure and verify a Google Gemini API key under AI Model Access above to unlock Gemini Cloud Neural voice.",
  }),
  Object.freeze({
    id: "piper",
    label: "Piper Fast Offline (CPU)",
    shortTag: "CPU Fallback · ~0.3s",
    kind: "local-cpu",
    requiresGpu: false,
    downloadSize: "~60 MB",
    vramHint: "CPU only",
    languages: "German & English (native)",
    description: "Tiny offline CPU fallback for PCs without a GPU. Very fast (~0.3s) and lightweight, but sounds noticeably more compact/synthetic than GPU models.",
    installSummary: "Downloads the standalone Piper CPU binary and neural voice weights (~60 MB total). Works on any PC without a dedicated GPU.",
  }),
]);

export function normalizeXenoVoiceModel(id) {
  const key = String(id || "").trim().toLowerCase();
  if (!key) return "";
  return XENO_VOICE_MODELS.some(m => m.id === key) ? key : "";
}

export const XENO_VOICE_PROFILES = Object.freeze([
  Object.freeze({
    id: "abyss",
    label: "Abyss — Deep Cold Male",
    description: "Low, cold, ominous sci-fi bass voice echoing through steel corridors.",
  }),
  Object.freeze({
    id: "whisper",
    label: "Hive Whisper — Dark Low Whisper",
    description: "Unsettling, predatory low whisper from the ventilation shafts.",
  }),
  Object.freeze({
    id: "apex",
    label: "Apex — Harsh Hunter Male",
    description: "Gritty, intense, authoritative hunter tone with tight bulkhead acoustics.",
  }),
  Object.freeze({
    id: "mother",
    label: "Brood Mother — Cold Female Hive AI",
    description: "Chilling, clinical female hive intelligence.",
  }),
  Object.freeze({
    id: "clinical",
    label: "Ship Log — Clear Neutral Narrator",
    description: "Crisp, minimal-effect ship intercom voice for maximum tabletop clarity.",
  }),
]);

export function normalizeXenoVoiceProfile(id) {
  const key = String(id || "").trim().toLowerCase();
  return XENO_VOICE_PROFILES.some(v => v.id === key) ? key : DEFAULT_XENO_VOICE_PROFILE;
}
