// Output-side Xeno AI Sound Effects & Cinema-Grade Creepy Deep Voice engine.
// Plays on /output/ via output-audio-binder's shared Web Audio context (and exports
// `playProcessedXenoVoice` so AI Settings "Test Voice" can audition with the exact same chain).

import { computeOffBoardScanTimeline } from "../../lib/domain/xeno-ai.js";

const XENO_SFX_ASSETS = Object.freeze({
  boardScan: "/resources/sounds/xeno/xeno-board-scan.mp3",
  hullDrone: "/resources/sounds/ambience/nemesis-hull.ogg",
  ventilation: "/resources/sounds/ambience/nemesis-ventilation.ogg",
  crawl: "/resources/sounds/ambience/nemesis-alien-vent-crawl.ogg",
  corridorShriek: "/resources/sounds/ambience/nemesis-alien-corridor-shriek.ogg",
  shaftShriek: "/resources/sounds/ambience/nemesis-alien-shaft-shriek.ogg",
  ventShriek: "/resources/sounds/ambience/nemesis-alien-vent-shriek.ogg",
  distantScreech: "/resources/sounds/ambience/nemesis-alien-distant-screech.ogg",
  ductHiss: "/resources/sounds/ambience/nemesis-alien-duct-hiss.ogg",
  farCall: "/resources/sounds/ambience/nemesis-alien-far-call.ogg",
  lowGrowl: "/resources/sounds/ambience/nemesis-alien-low-growl.ogg",
  distantThroat: "/resources/sounds/ambience/nemesis-alien-distant-throat.ogg",
  doorBreak: "/resources/sounds/nemesis-explosion-crack.mp3",
  powerDrop: "/resources/sounds/lockdown-power-drop.mp3",
});

const CUE_STALE_MS = 18_000;
const impulseCache = new WeakMap();
const noiseBufferCache = new WeakMap();

/**
 * Generate a soft dark-filtered noise buffer (~0.9s) cached per AudioContext for
 * organic corridor air sweeps & non-musical mechanical bulkhead relay clicks.
 */
function getDarkNoiseBuffer(ctx) {
  const existing = noiseBufferCache.get(ctx);
  if (existing) return existing;
  if (typeof ctx?.createBuffer !== "function") return null;
  const sampleRate = ctx.sampleRate || 44100;
  const length = Math.floor(sampleRate * 0.9);
  const buffer = ctx.createBuffer(1, length, sampleRate);
  const data = buffer.getChannelData(0);
  let seed = 0x3c6ef35f;
  let pink = 0;
  for (let i = 0; i < length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const white = (seed / 0xffffffff) * 2 - 1;
    pink = pink * 0.86 + white * 0.14;
    data[i] = pink * 1.4;
  }
  noiseBufferCache.set(ctx, buffer);
  return buffer;
}

/**
 * Generate a dark metallic spaceship corridor stereo impulse response (~0.92s)
 * cached per AudioContext. Tasteful subtle space — never hollow or gimmicky.
 */
function getCorridorImpulse(ctx) {
  const existing = impulseCache.get(ctx);
  if (existing) return existing;
  const sampleRate = ctx.sampleRate || 44100;
  const length = Math.floor(sampleRate * 0.92);
  const buffer = ctx.createBuffer(2, length, sampleRate);
  let seed = 0x51a7c3d1;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };
  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch);
    let lp = 0;
    for (let i = 0; i < length; i++) {
      const t = i / sampleRate;
      const env = Math.exp(-t * 4.4) * (1 - Math.exp(-t * 65));
      const white = nextRand();
      // Simple one-pole lowpass so the corridor tail stays dark & steel-warm
      lp = lp * 0.78 + white * 0.22;
      data[i] = lp * env * 0.65;
    }
    // Subtle discrete early corridor reflections (18ms, 41ms, 74ms)
    for (const [ms, amp] of [[18, 0.34], [41, 0.21], [74, 0.13]]) {
      const idx = Math.floor((ms / 1000) * sampleRate) + (ch * 13);
      if (idx > 0 && idx < length) data[idx] += amp * (ch === 0 ? 1 : -0.9);
    }
  }
  impulseCache.set(ctx, buffer);
  return buffer;
}

const VOICE_DSP_PRESETS = Object.freeze({
  abyss: Object.freeze({
    localRate: 0.90, studioRate: 1.00,
    lowFreq: 130, lowGainLocal: 4.2, lowGainStudio: 1.4,
    presFreq: 2400, presGainLocal: 2.0, presGainStudio: 0.8,
    highFreq: 5500, highGainLocal: -3.0, highGainStudio: -0.6,
    dry: 0.96, wetLocal: 0.22, wetStudio: 0.14, shadowLocal: 0.14, shadowDelay: 0.017, shadowLp: 620,
  }),
  whisper: Object.freeze({
    localRate: 0.94, studioRate: 1.00,
    lowFreq: 150, lowGainLocal: 1.5, lowGainStudio: 0.6,
    presFreq: 2950, presGainLocal: 2.8, presGainStudio: 1.2,
    highFreq: 6000, highGainLocal: -1.5, highGainStudio: -0.4,
    dry: 0.94, wetLocal: 0.28, wetStudio: 0.18, shadowLocal: 0.16, shadowDelay: 0.021, shadowLp: 920,
  }),
  apex: Object.freeze({
    localRate: 0.92, studioRate: 1.00,
    lowFreq: 200, lowGainLocal: 3.4, lowGainStudio: 1.2,
    presFreq: 2200, presGainLocal: 2.5, presGainStudio: 1.0,
    highFreq: 5200, highGainLocal: -2.0, highGainStudio: -0.4,
    dry: 1.00, wetLocal: 0.16, wetStudio: 0.10, shadowLocal: 0.10, shadowDelay: 0.014, shadowLp: 540,
  }),
  mother: Object.freeze({
    localRate: 0.95, studioRate: 1.00,
    lowFreq: 160, lowGainLocal: 1.0, lowGainStudio: 0.4,
    presFreq: 3100, presGainLocal: 2.4, presGainStudio: 1.0,
    highFreq: 6400, highGainLocal: -1.2, highGainStudio: -0.3,
    dry: 0.95, wetLocal: 0.24, wetStudio: 0.16, shadowLocal: 0.10, shadowDelay: 0.018, shadowLp: 800,
  }),
  clinical: Object.freeze({
    localRate: 0.99, studioRate: 1.00,
    lowFreq: 140, lowGainLocal: 0.4, lowGainStudio: 0.0,
    presFreq: 2600, presGainLocal: 1.8, presGainStudio: 0.6,
    highFreq: 7000, highGainLocal: -0.8, highGainStudio: 0.0,
    dry: 1.00, wetLocal: 0.08, wetStudio: 0.04, shadowLocal: 0.0, shadowDelay: 0.012, shadowLp: 600,
  }),
});

/**
 * Play a decoded TTS AudioBuffer through transparent studio mastering (for SOTA Qwen3-TTS /
 * OpenAI / Gemini models at pure 1.0x native rate — ZERO metallic pitch distortion!) or light
 * horror weight shaping for legacy CPU fallback voices.
 */
export function playProcessedXenoVoice(ctx, audioBuffer, destination, {
  provider = "qwen3-tts-gpu",
  voiceProfile = "abyss",
  volume = 0.92,
  delaySec = 0,
  onEnded = null,
} = {}) {
  const startAt = Math.max(ctx.currentTime + 0.02, ctx.currentTime + Math.max(0, delaySec));
  const isStudioNeural = /^qwen3|^chatterbox|^kokoro|^openai|^gemini/i.test(String(provider || ""));
  const preset = VOICE_DSP_PRESETS[String(voiceProfile || "abyss").toLowerCase()] ?? VOICE_DSP_PRESETS.abyss;
  const playbackRate = isStudioNeural ? preset.studioRate : preset.localRate;

  const source = ctx.createBufferSource();
  source.buffer = audioBuffer;
  source.playbackRate.setValueAtTime(playbackRate, startAt);

  const highpass = ctx.createBiquadFilter();
  highpass.type = "highpass";
  highpass.frequency.setValueAtTime(isStudioNeural ? 45 : 55, startAt);

  const lowShelf = ctx.createBiquadFilter();
  lowShelf.type = "lowshelf";
  lowShelf.frequency.setValueAtTime(preset.lowFreq, startAt);
  lowShelf.gain.setValueAtTime(isStudioNeural ? preset.lowGainStudio : preset.lowGainLocal, startAt);

  const presence = ctx.createBiquadFilter();
  presence.type = "peaking";
  presence.frequency.setValueAtTime(preset.presFreq, startAt);
  presence.Q.setValueAtTime(1.1, startAt);
  presence.gain.setValueAtTime(isStudioNeural ? preset.presGainStudio : preset.presGainLocal, startAt);

  const highShelf = ctx.createBiquadFilter();
  highShelf.type = "highshelf";
  highShelf.frequency.setValueAtTime(preset.highFreq, startAt);
  highShelf.gain.setValueAtTime(isStudioNeural ? preset.highGainStudio : preset.highGainLocal, startAt);

  const dryGain = ctx.createGain();
  dryGain.gain.setValueAtTime(preset.dry, startAt);

  const reverb = ctx.createConvolver();
  reverb.buffer = getCorridorImpulse(ctx);
  const wetGain = ctx.createGain();
  wetGain.gain.setValueAtTime(isStudioNeural ? preset.wetStudio : preset.wetLocal, startAt);

  // Never add phasing shadow layer onto SOTA studio neural voices (Qwen3-TTS / OpenAI / Gemini)
  const shadowDelay = ctx.createDelay(0.08);
  shadowDelay.delayTime.setValueAtTime(preset.shadowDelay, startAt);
  const shadowLp = ctx.createBiquadFilter();
  shadowLp.type = "lowpass";
  shadowLp.frequency.setValueAtTime(preset.shadowLp, startAt);
  const shadowGain = ctx.createGain();
  shadowGain.gain.setValueAtTime(isStudioNeural ? 0.0 : preset.shadowLocal, startAt);

  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.setValueAtTime(-16, startAt);
  compressor.knee.setValueAtTime(14, startAt);
  compressor.ratio.setValueAtTime(3.5, startAt);
  compressor.attack.setValueAtTime(0.008, startAt);
  compressor.release.setValueAtTime(0.18, startAt);

  const master = ctx.createGain();
  const gainLevel = Math.min(1.25, Math.max(0.05, Number(volume) || 0.92));
  master.gain.setValueAtTime(gainLevel, startAt);

  source.connect(highpass);
  highpass.connect(lowShelf);
  lowShelf.connect(presence);
  presence.connect(highShelf);

  highShelf.connect(dryGain);
  dryGain.connect(compressor);

  highShelf.connect(reverb);
  reverb.connect(wetGain);
  wetGain.connect(compressor);

  highShelf.connect(shadowDelay);
  shadowDelay.connect(shadowLp);
  shadowLp.connect(shadowGain);
  shadowGain.connect(compressor);

  compressor.connect(master);
  master.connect(destination);

  let stopped = false;
  const cleanup = () => {
    if (stopped) return;
    stopped = true;
    try { source.disconnect(); } catch {}
    try { master.disconnect(); } catch {}
    onEnded?.();
  };

  source.addEventListener("ended", cleanup, { once: true });
  source.start(startAt);

  return {
    stop() {
      if (stopped) return;
      try {
        master.gain.cancelScheduledValues(ctx.currentTime);
        master.gain.setTargetAtTime(0.0001, ctx.currentTime, 0.04);
        source.stop(ctx.currentTime + 0.14);
      } catch {
        cleanup();
      }
    },
  };
}

function resolveIntruderSizeProfile(intruderType) {
  const key = String(intruderType || "").toLowerCase();
  if (key.includes("queen") || key.includes("breeder")) {
    return { shriek: XENO_SFX_ASSETS.corridorShriek, shriekRate: 0.86, crawlRate: 0.84, stepHz: 62, stepInterval: 0.40, steps: 3 };
  }
  if (key.includes("larva") || key.includes("creeper")) {
    return { shriek: XENO_SFX_ASSETS.ventShriek, shriekRate: 1.08, crawlRate: 1.12, stepHz: 112, stepInterval: 0.22, steps: 5 };
  }
  return { shriek: XENO_SFX_ASSETS.shaftShriek, shriekRate: 0.96, crawlRate: 0.96, stepHz: 82, stepInterval: 0.31, steps: 4 };
}

export function createOutputXenoAudio({
  getOutput,
  readSound,
  wakeOutput,
  getReadyAt,
  onAudibleChange = null,
  logger = console,
} = {}) {
  let lastCueId = null;
  let lastTestCueId = null;
  let preloaded = false;
  let scannerNode = null;
  let scannerSessionId = 0;
  let pendingScanFocus = null;
  let lastScanFocusSig = "";
  let activeVoiceHandle = null;
  const activeSfxHandles = new Set();
  const activeTimers = new Set();

  function isAudible() {
    return Boolean(scannerNode || activeVoiceHandle || activeSfxHandles.size > 0);
  }

  function notifyAudible() {
    onAudibleChange?.(isAudible());
  }

  function scheduleTimer(fn, ms) {
    const id = setTimeout(() => {
      activeTimers.delete(id);
      fn();
    }, ms);
    activeTimers.add(id);
    return id;
  }

  function clearTimers() {
    for (const id of activeTimers) clearTimeout(id);
    activeTimers.clear();
  }

  function preloadAssets() {
    if (preloaded) return;
    preloaded = true;
    try {
      const ctx = getOutput();
      for (const assetPath of Object.values(XENO_SFX_ASSETS)) {
        void readSound(assetPath, ctx).catch(() => {});
      }
    } catch {}
  }

  function stopScannerLoop() {
    scannerSessionId += 1;
    lastScanFocusSig = "";
    pendingScanFocus = null;
    if (!scannerNode) return;
    const node = scannerNode;
    scannerNode = null;
    try { node.stop(); } catch {}
    notifyAudible();
  }

  async function startScannerLoop(volume = 0.9, initialScanFocus = null) {
    if (scannerNode) {
      if (initialScanFocus) scannerNode.updateFocus?.(initialScanFocus);
      return;
    }
    pendingScanFocus = initialScanFocus ?? pendingScanFocus;
    const session = ++scannerSessionId;
    try {
      const ctx = getOutput();
      const [buffer, hullBuf, ventBuf, crawlBuf, hissBuf, growlBuf, throatBuf, farCallBuf] = await Promise.all([
        readSound(XENO_SFX_ASSETS.boardScan, ctx),
        readSound(XENO_SFX_ASSETS.hullDrone, ctx).catch(() => null),
        readSound(XENO_SFX_ASSETS.ventilation, ctx).catch(() => null),
        readSound(XENO_SFX_ASSETS.crawl, ctx).catch(() => null),
        readSound(XENO_SFX_ASSETS.ductHiss, ctx).catch(() => null),
        readSound(XENO_SFX_ASSETS.lowGrowl, ctx).catch(() => null),
        readSound(XENO_SFX_ASSETS.distantThroat, ctx).catch(() => null),
        readSound(XENO_SFX_ASSETS.farCall, ctx).catch(() => null),
        wakeOutput(ctx),
      ]);
      if (ctx.state === "closed" || session !== scannerSessionId || scannerNode) return;

      const now = Math.max(ctx.currentTime + 0.02, getReadyAt?.() ?? 0);
      const master = ctx.createGain();
      master.gain.setValueAtTime(0.0001, now);
      // Oppressive derelict-ship Nemesis horror soundscape with smooth fade-in (zero playful synth beeps!)
      master.gain.linearRampToValueAtTime(0.32 * volume, now + 0.65);
      master.connect(ctx.destination);

      // Shared dark steel corridor reverb bus so organic alien cues sit deep inside the ship
      let reverbSend = null;
      let reverbNode = null;
      if (typeof ctx.createConvolver === "function") {
        try {
          reverbNode = ctx.createConvolver();
          reverbNode.buffer = getCorridorImpulse(ctx);
          reverbSend = ctx.createGain();
          reverbSend.gain.setValueAtTime(0.46, now);
          reverbNode.connect(reverbSend);
          reverbSend.connect(master);
        } catch {
          reverbNode = null;
          reverbSend = null;
        }
      }

      // Layer A: Barely-audible sub-bass bulkhead pressure rumble (36 Hz + 36.32 Hz, pure physical dread)
      const synthNodes = [];
      if (typeof ctx.createOscillator === "function") {
        try {
          const droneLp = typeof ctx.createBiquadFilter === "function" ? ctx.createBiquadFilter() : null;
          const droneGain = ctx.createGain();
          droneGain.gain.setValueAtTime(0.18, now);
          if (droneLp) {
            droneLp.type = "lowpass";
            droneLp.frequency.setValueAtTime(85, now);
            droneLp.Q.setValueAtTime(0.9, now);
            droneLp.connect(droneGain);
          }
          droneGain.connect(master);

          const droneA = ctx.createOscillator();
          const droneB = ctx.createOscillator();
          droneA.type = "sine";
          droneB.type = "sine";
          droneA.frequency.setValueAtTime(36, now);
          droneB.frequency.setValueAtTime(36.32, now);
          const subGainB = ctx.createGain();
          subGainB.gain.setValueAtTime(0.42, now);
          droneA.connect(droneLp || droneGain);
          droneB.connect(subGainB);
          subGainB.connect(droneLp || droneGain);

          const lfo = ctx.createOscillator();
          const lfoGain = ctx.createGain();
          lfo.type = "sine";
          lfo.frequency.setValueAtTime(0.14, now);
          lfoGain.gain.setValueAtTime(0.05, now);
          lfo.connect(lfoGain);
          lfoGain.connect(droneGain.gain);

          droneA.start(now);
          droneB.start(now);
          lfo.start(now);
          synthNodes.push(droneA, droneB, lfo, subGainB, lfoGain, droneGain);
          if (droneLp) synthNodes.push(droneLp);
        } catch {}
      }

      // Layer B: Heavily muffled bulkhead scan hum (lowpass 320 Hz, subtle behind steel walls)
      let outputBus = master;
      let softener = null;
      if (typeof ctx.createBiquadFilter === "function") {
        softener = ctx.createBiquadFilter();
        softener.type = "lowpass";
        softener.frequency.setValueAtTime(320, now);
        softener.Q.setValueAtTime(0.95, now);
        const texGain = ctx.createGain();
        texGain.gain.setValueAtTime(0.16, now);
        softener.connect(texGain);
        texGain.connect(master);
        outputBus = softener;
        synthNodes.push(texGain);
      }

      const liveSources = new Set();
      let stopped = false;
      let loopTimer = null;
      let showTimer = null;

      // Authentic Nemesis derelict ship ambience bed: hull creak + dark ventilation air duct
      const startAmbienceBed = (ambBuf, lpHz, bedGain) => {
        if (!ambBuf || !Number.isFinite(ambBuf.duration) || ambBuf.duration <= 1.0) return;
        try {
          const src = ctx.createBufferSource();
          src.buffer = ambBuf;
          src.loop = true;
          const lp = typeof ctx.createBiquadFilter === "function" ? ctx.createBiquadFilter() : null;
          const g = ctx.createGain();
          g.gain.setValueAtTime(bedGain, now);
          if (lp) {
            lp.type = "lowpass";
            lp.frequency.setValueAtTime(lpHz, now);
            src.connect(lp);
            lp.connect(g);
            synthNodes.push(lp);
          } else {
            src.connect(g);
          }
          g.connect(master);
          const randomOffset = Math.random() * Math.max(0.1, ambBuf.duration - 1.0);
          src.start(now, randomOffset);
          liveSources.add({ src, segGain: g });
        } catch {}
      };
      startAmbienceBed(hullBuf, 480, 0.34);
      startAmbienceBed(ventBuf, 620, 0.20);

      const dur = Number.isFinite(buffer?.duration) ? buffer.duration : 0;
      const trimStart = dur > 1.8 ? 0.24 : 0;
      const trimEnd = dur > 1.8 ? Math.max(trimStart + 1.0, dur - 0.28) : dur;
      const segDur = Math.max(0.5, trimEnd - trimStart);
      const xfade = Math.min(0.75, segDur * 0.28);
      const stride = Math.max(0.4, segDur - xfade);

      const noiseBuf = getDarkNoiseBuffer(ctx);

      // Soft dark corridor air-pressure/optics sweep during searchlight glides (zero cartoon synth!)
      const playBulkheadAirSweep = () => {
        if (stopped || ctx.state === "closed" || !noiseBuf) return;
        try {
          const t = ctx.currentTime + 0.02;
          const src = ctx.createBufferSource();
          src.buffer = noiseBuf;
          const bp = typeof ctx.createBiquadFilter === "function" ? ctx.createBiquadFilter() : null;
          const g = ctx.createGain();
          g.gain.setValueAtTime(0.0001, t);
          g.gain.linearRampToValueAtTime(0.12, t + 0.22);
          g.gain.exponentialRampToValueAtTime(0.0001, t + 0.72);
          if (bp) {
            bp.type = "bandpass";
            bp.Q.setValueAtTime(1.35, t);
            bp.frequency.setValueAtTime(145, t);
            bp.frequency.exponentialRampToValueAtTime(340, t + 0.28);
            bp.frequency.exponentialRampToValueAtTime(125, t + 0.70);
            src.connect(bp);
            bp.connect(g);
          } else {
            src.connect(g);
          }
          g.connect(master);
          if (reverbNode) g.connect(reverbNode);
          const entry = { src, segGain: g };
          liveSources.add(entry);
          src.addEventListener?.("ended", () => {
            liveSources.delete(entry);
            try { src.disconnect(); bp?.disconnect(); g.disconnect(); } catch {}
          }, { once: true });
          src.start(t, 0, 0.76);
        } catch {}
      };

      // Subtle non-musical mechanical bulkhead relay lock thud at the exact moment the beam acquires a target
      const playMechanicalLockThud = () => {
        if (stopped || ctx.state === "closed") return;
        const t = ctx.currentTime + 0.015;
        if (noiseBuf) {
          try {
            const src = ctx.createBufferSource();
            src.buffer = noiseBuf;
            const lp = typeof ctx.createBiquadFilter === "function" ? ctx.createBiquadFilter() : null;
            const g = ctx.createGain();
            g.gain.setValueAtTime(0.0001, t);
            g.gain.linearRampToValueAtTime(0.22, t + 0.006);
            g.gain.exponentialRampToValueAtTime(0.0001, t + 0.055);
            if (lp) {
              lp.type = "lowpass";
              lp.frequency.setValueAtTime(420, t);
              src.connect(lp);
              lp.connect(g);
            } else {
              src.connect(g);
            }
            g.connect(master);
            if (reverbNode) g.connect(reverbNode);
            const entry = { src, segGain: g };
            liveSources.add(entry);
            src.addEventListener?.("ended", () => {
              liveSources.delete(entry);
              try { src.disconnect(); lp?.disconnect(); g.disconnect(); } catch {}
            }, { once: true });
            src.start(t, 0.05, 0.07);
          } catch {}
        }
        if (typeof ctx.createOscillator === "function") {
          try {
            const osc = ctx.createOscillator();
            const g = ctx.createGain();
            osc.type = "sine";
            osc.frequency.setValueAtTime(88, t);
            osc.frequency.exponentialRampToValueAtTime(42, t + 0.09);
            g.gain.setValueAtTime(0.0001, t);
            g.gain.linearRampToValueAtTime(0.18, t + 0.008);
            g.gain.exponentialRampToValueAtTime(0.0001, t + 0.11);
            osc.connect(g);
            g.connect(master);
            osc.start(t);
            osc.stop(t + 0.12);
          } catch {}
        }
      };

      // Visceral double-beat sub-bass heartbeat (lub-dub) layered gently when locking onto a Wounded player!
      const playHeartbeatSubThump = () => {
        if (stopped || ctx.state === "closed" || typeof ctx.createOscillator !== "function") return;
        const base = ctx.currentTime + 0.08;
        for (const [offset, startHz, amp] of [[0, 58, 0.26], [0.22, 50, 0.20]]) {
          try {
            const osc = ctx.createOscillator();
            const g = ctx.createGain();
            osc.type = "sine";
            osc.frequency.setValueAtTime(startHz, base + offset);
            osc.frequency.exponentialRampToValueAtTime(32, base + offset + 0.13);
            g.gain.setValueAtTime(0.0001, base + offset);
            g.gain.linearRampToValueAtTime(amp, base + offset + 0.018);
            g.gain.exponentialRampToValueAtTime(0.0001, base + offset + 0.16);
            osc.connect(g);
            g.connect(master);
            osc.start(base + offset);
            osc.stop(base + offset + 0.18);
          } catch {}
        }
      };

      // Play an authentic Nemesis alien audio recording darkened slightly to sit seamlessly in ship ambience
      const playOrganicAlienClip = (clipBuf, { gain = 0.40, rateMin = 0.85, rateMax = 0.98, delaySec = 0, lpHz = 2100 } = {}) => {
        if (stopped || ctx.state === "closed" || !clipBuf) return;
        const t = ctx.currentTime + 0.03 + Math.max(0, delaySec);
        try {
          const orgSrc = ctx.createBufferSource();
          orgSrc.buffer = clipBuf;
          const rate = rateMin + Math.random() * (rateMax - rateMin);
          orgSrc.playbackRate.setValueAtTime(rate, t);

          const orgLp = typeof ctx.createBiquadFilter === "function" ? ctx.createBiquadFilter() : null;
          const orgGain = ctx.createGain();
          const clipDur = Math.min(2.8, (clipBuf.duration || 2.0) / rate);
          orgGain.gain.setValueAtTime(0.0001, t);
          orgGain.gain.linearRampToValueAtTime(gain, t + Math.min(0.28, clipDur * 0.22));
          orgGain.gain.exponentialRampToValueAtTime(0.0001, t + Math.max(0.55, clipDur));

          if (orgLp) {
            orgLp.type = "lowpass";
            orgLp.frequency.setValueAtTime(lpHz, t);
            orgSrc.connect(orgLp);
            orgLp.connect(orgGain);
          } else {
            orgSrc.connect(orgGain);
          }
          orgGain.connect(master);
          if (reverbNode) orgGain.connect(reverbNode);

          const orgEntry = { src: orgSrc, segGain: orgGain };
          liveSources.add(orgEntry);
          orgSrc.addEventListener?.("ended", () => {
            liveSources.delete(orgEntry);
            try { orgSrc.disconnect(); orgLp?.disconnect(); orgGain.disconnect(); } catch {}
          }, { once: true });
          orgSrc.start(t);
        } catch {}
      };

      // Shuffled pool for perimeter-sweep stalking ambience (when 0 off-board findings exist yet)
      const stalkingPool = [
        { buf: crawlBuf, gain: 0.40, rateMin: 0.88, rateMax: 1.02 },
        { buf: hissBuf, gain: 0.36, rateMin: 0.86, rateMax: 0.98 },
        { buf: throatBuf, gain: 0.38, rateMin: 0.84, rateMax: 0.96 },
        { buf: growlBuf, gain: 0.36, rateMin: 0.82, rateMax: 0.94 },
        { buf: farCallBuf, gain: 0.24, rateMin: 0.86, rateMax: 0.95 },
      ].filter(item => Boolean(item.buf));
      for (let i = stalkingPool.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [stalkingPool[i], stalkingPool[j]] = [stalkingPool[j], stalkingPool[i]];
      }
      let stalkCursor = 0;

      // Category-matched authentic Nemesis alien reaction when the searchlight locks onto a player board!
      const playCategoryAlienCue = (category) => {
        const cat = String(category || "").toLowerCase();
        if (cat === "slime" && hissBuf) {
          playOrganicAlienClip(hissBuf, { gain: 0.44, rateMin: 0.86, rateMax: 0.96, lpHz: 2000 });
          return;
        }
        if (cat === "larva" && (crawlBuf || throatBuf)) {
          if (crawlBuf) playOrganicAlienClip(crawlBuf, { gain: 0.44, rateMin: 1.00, rateMax: 1.12, lpHz: 2300 });
          if (throatBuf) playOrganicAlienClip(throatBuf, { gain: 0.26, rateMin: 0.86, rateMax: 0.95, delaySec: 0.34, lpHz: 1800 });
          return;
        }
        if (cat === "wound") {
          playHeartbeatSubThump();
          if (growlBuf) playOrganicAlienClip(growlBuf, { gain: 0.44, rateMin: 0.80, rateMax: 0.90, lpHz: 1700 });
          return;
        }
        // Contamination / ammo / hazard / fallback -> pull next dark stalking asset from pool
        if (stalkingPool.length > 0) {
          const item = stalkingPool[stalkCursor % stalkingPool.length];
          stalkCursor += 1;
          playOrganicAlienClip(item.buf, item);
        }
      };

      // Layer C: Show-Synchronized Audio Director driven by the exact same `computeOffBoardScanTimeline`
      //          used by `runtime-xeno-hud.js`!
      let activeScanFocus = pendingScanFocus;
      let scanStartedAtMs = Date.now();
      let lastSweepKey = "";
      let lastLockKey = "";
      let nextAmbientStalkAtMs = Date.now() + 750 + Math.random() * 850;

      const tickShowSync = () => {
        if (stopped || ctx.state === "closed") return;
        const spots = Array.isArray(activeScanFocus?.tableSpots) ? activeScanFocus.tableSpots : [];
        const scanSeed = Number.isFinite(Number(activeScanFocus?.scanSeed))
          ? Number(activeScanFocus.scanSeed)
          : Math.trunc((Number(activeScanFocus?.updatedAt) || 1) % 1000003);
        const elapsedSec = Math.max(0, (Date.now() - scanStartedAtMs) * 0.001);
        const timeline = computeOffBoardScanTimeline(spots, { scanSeed, elapsedSec });

        if (timeline.mode === "finding_hunt" && timeline.activeIndex >= 0) {
          const stepKey = `${timeline.cycleNumber}:${timeline.activeIndex}`;
          const activeSpot = timeline.orderedSpots[timeline.activeIndex];
          if (timeline.phase === "sweep" && lastSweepKey !== stepKey) {
            lastSweepKey = stepKey;
            playBulkheadAirSweep();
          } else if ((timeline.phase === "acquire" || timeline.phase === "inspect") && lastLockKey !== stepKey) {
            lastLockKey = stepKey;
            playMechanicalLockThud();
            playCategoryAlienCue(activeSpot?.category);
          }
        } else {
          // Perimeter sweep mode (0 off-board findings yet): organic Nemesis stalking cues + subtle air turn
          const nowMs = Date.now();
          if (nowMs >= nextAmbientStalkAtMs) {
            if (stalkingPool.length > 0) {
              const item = stalkingPool[stalkCursor % stalkingPool.length];
              stalkCursor += 1;
              playOrganicAlienClip(item.buf, item);
            }
            if (stalkCursor % 2 === 1) playBulkheadAirSweep();
            nextAmbientStalkAtMs = nowMs + Math.round(2600 + Math.random() * 2100);
          }
        }
      };

      const updateFocus = (nextFocus) => {
        if (stopped || !nextFocus || typeof nextFocus !== "object") return;
        const prevSpots = Array.isArray(activeScanFocus?.tableSpots) ? activeScanFocus.tableSpots : [];
        const nextSpots = Array.isArray(nextFocus.tableSpots) ? nextFocus.tableSpots : [];
        const prevSeed = activeScanFocus?.scanSeed ?? null;
        const nextSeed = nextFocus.scanSeed ?? null;
        const gainedFindings = prevSpots.length === 0 && nextSpots.length > 0;
        const seedChanged = nextSeed !== null && nextSeed !== prevSeed;
        activeScanFocus = nextFocus;
        if (gainedFindings || seedChanged) {
          scanStartedAtMs = Date.now();
          lastSweepKey = "";
          lastLockKey = "";
          tickShowSync();
        }
      };

      const spawnSegment = (startAt, first = false) => {
        if (stopped || ctx.state === "closed") return;
        const src = ctx.createBufferSource();
        src.buffer = buffer;
        const segGain = ctx.createGain();
        if (first) {
          segGain.gain.setValueAtTime(1.0, startAt);
        } else {
          segGain.gain.setValueAtTime(0.0001, startAt);
          segGain.gain.linearRampToValueAtTime(1.0, startAt + xfade);
        }
        const fadeOutAt = startAt + segDur - xfade;
        segGain.gain.setValueAtTime(1.0, Math.max(startAt + (first ? 0.02 : xfade), fadeOutAt));
        segGain.gain.linearRampToValueAtTime(0.0001, startAt + segDur);

        src.connect(segGain);
        segGain.connect(outputBus);
        const entry = { src, segGain };
        liveSources.add(entry);
        src.addEventListener?.("ended", () => {
          liveSources.delete(entry);
          try { src.disconnect(); segGain.disconnect(); } catch {}
        }, { once: true });

        if (dur > 1.8) {
          src.start(startAt, trimStart, segDur + 0.04);
        } else {
          src.loop = true;
          src.start(startAt);
        }

        if (dur > 1.8) {
          const nextStart = startAt + stride;
          const waitMs = Math.max(120, Math.round((nextStart - ctx.currentTime - 0.25) * 1000));
          loopTimer = setTimeout(() => {
            loopTimer = null;
            spawnSegment(Math.max(ctx.currentTime + 0.03, nextStart), false);
          }, waitMs);
        }
      };

      spawnSegment(now, true);
      tickShowSync();
      showTimer = setInterval(tickShowSync, 120);

      scannerNode = {
        updateFocus,
        stop() {
          if (stopped) return;
          stopped = true;
          if (loopTimer) { clearTimeout(loopTimer); loopTimer = null; }
          if (showTimer) { clearInterval(showTimer); showTimer = null; }
          const t = ctx.currentTime;
          try {
            master.gain.cancelScheduledValues(t);
            master.gain.setValueAtTime(Math.max(0.0001, master.gain.value), t);
            master.gain.exponentialRampToValueAtTime(0.0001, t + 0.38);
            for (const entry of liveSources) {
              try { entry.src.stop(t + 0.42); } catch {}
            }
            for (const n of synthNodes) {
              try { if (typeof n.stop === "function") n.stop(t + 0.42); } catch {}
            }
            setTimeout(() => {
              for (const entry of liveSources) {
                try { entry.src.disconnect(); entry.segGain.disconnect(); } catch {}
              }
              liveSources.clear();
              for (const n of synthNodes) {
                try { n.disconnect(); } catch {}
              }
              try { softener?.disconnect(); reverbNode?.disconnect(); reverbSend?.disconnect(); master.disconnect(); } catch {}
            }, 480);
          } catch {
            for (const entry of liveSources) {
              try { entry.src.disconnect(); entry.segGain.disconnect(); } catch {}
            }
            liveSources.clear();
            for (const n of synthNodes) {
              try { n.disconnect(); } catch {}
            }
            try { softener?.disconnect(); reverbNode?.disconnect(); reverbSend?.disconnect(); master.disconnect(); } catch {}
          }
        },
      };
      notifyAudible();
    } catch (err) {
      logger?.warn?.("[output-xeno-audio] scanner loop failed:", err?.message ?? err);
    }
  }

  function playSynthesizedFootsteps(ctx, profile, volume, startAt) {
    const master = ctx.createGain();
    master.gain.setValueAtTime(volume * 0.42, startAt);
    master.connect(ctx.destination);
    const totalDur = profile.steps * profile.stepInterval + 0.35;
    for (let i = 0; i < profile.steps; i++) {
      const t = startAt + i * profile.stepInterval;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(profile.stepHz * (1.12 - i * 0.03), t);
      osc.frequency.exponentialRampToValueAtTime(30, t + 0.16);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(0.75 - i * 0.08, t + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.19);
      osc.connect(g);
      g.connect(master);
      osc.start(t);
      osc.stop(t + 0.21);
    }
    const handle = {
      duck() {
        try { master.gain.setTargetAtTime(volume * 0.16, ctx.currentTime, 0.08); } catch {}
      },
      stop() {
        try { master.disconnect(); } catch {}
        activeSfxHandles.delete(handle);
        notifyAudible();
      },
    };
    activeSfxHandles.add(handle);
    notifyAudible();
    scheduleTimer(() => handle.stop(), Math.ceil(totalDur * 1000));
  }

  function playExecutedClick(ctx, volume) {
    const t = ctx.currentTime + 0.02;
    const master = ctx.createGain();
    master.gain.setValueAtTime(0.14 * volume, t);
    master.connect(ctx.destination);
    for (const [offset, freq] of [[0, 290], [0.065, 420]]) {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(freq, t + offset);
      g.gain.setValueAtTime(0.0001, t + offset);
      g.gain.linearRampToValueAtTime(0.8, t + offset + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, t + offset + 0.065);
      osc.connect(g);
      g.connect(master);
      osc.start(t + offset);
      osc.stop(t + offset + 0.075);
    }
    scheduleTimer(() => { try { master.disconnect(); } catch {} }, 250);
  }

  async function playAssetSfx(assetPath, { gain = 0.72, rate = 1.0, delaySec = 0 } = {}) {
    try {
      const ctx = getOutput();
      const [buffer] = await Promise.all([readSound(assetPath, ctx), wakeOutput(ctx)]);
      if (ctx.state === "closed") return;
      const startAt = Math.max(ctx.currentTime + 0.02, getReadyAt?.() ?? 0) + Math.max(0, delaySec);
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.playbackRate.setValueAtTime(rate, startAt);
      const g = ctx.createGain();
      g.gain.setValueAtTime(gain, startAt);
      src.connect(g);
      g.connect(ctx.destination);
      const handle = {
        duck() {
          try { g.gain.setTargetAtTime(gain * 0.36, ctx.currentTime, 0.1); } catch {}
        },
        stop() {
          try { src.stop(); } catch {}
          try { src.disconnect(); g.disconnect(); } catch {}
          activeSfxHandles.delete(handle);
          notifyAudible();
        },
      };
      activeSfxHandles.add(handle);
      notifyAudible();
      src.addEventListener("ended", () => {
        try { src.disconnect(); g.disconnect(); } catch {}
        activeSfxHandles.delete(handle);
        notifyAudible();
      }, { once: true });
      src.start(startAt);
    } catch (err) {
      logger?.warn?.(`[output-xeno-audio] SFX failed (${assetPath}):`, err?.message ?? err);
    }
  }

  function duckActiveSfx() {
    for (const h of activeSfxHandles) h.duck?.();
  }

  function stopActiveVoice() {
    if (activeVoiceHandle) {
      const prev = activeVoiceHandle;
      activeVoiceHandle = null;
      try { prev.stop(); } catch {}
    }
    try {
      if (typeof window !== "undefined" && window.speechSynthesis?.speaking) {
        window.speechSynthesis.cancel();
      }
    } catch {}
    notifyAudible();
  }

  async function playVoiceCue(cue, { volume = 0.92, delayMs = 0 } = {}) {
    stopActiveVoice();
    if (!cue) return;
    if (cue.voiceClipUrl) {
      try {
        const ctx = getOutput();
        const [buffer] = await Promise.all([readSound(cue.voiceClipUrl, ctx), wakeOutput(ctx)]);
        if (ctx.state === "closed") return;
        const delaySec = Math.max(0, delayMs / 1000);
        if (delayMs > 0) {
          scheduleTimer(() => duckActiveSfx(), Math.max(0, delayMs - 80));
        } else {
          duckActiveSfx();
        }
        const handle = playProcessedXenoVoice(ctx, buffer, ctx.destination, {
          provider: cue.voiceProvider,
          voiceProfile: cue.voiceProfile,
          volume,
          delaySec,
          onEnded() {
            if (activeVoiceHandle === handle) {
              activeVoiceHandle = null;
              notifyAudible();
            }
          },
        });
        activeVoiceHandle = handle;
        notifyAudible();
        return;
      } catch (err) {
        logger?.warn?.("[output-xeno-audio] Voice clip playback failed:", err?.message ?? err);
      }
    }

    // Fallback: browser speechSynthesis if server returned browser-speech fallback
    if (cue.fallback === "browser-speech" && cue.spokenText && typeof window !== "undefined" && window.speechSynthesis) {
      const speak = () => {
        try {
          duckActiveSfx();
          const utter = new SpeechSynthesisUtterance(cue.spokenText);
          utter.lang = cue.language === "en" ? "en-US" : "de-DE";
          utter.pitch = 0.62;
          utter.rate = 0.86;
          utter.volume = Math.min(1, Math.max(0.1, volume));
          const handle = {
            stop() {
              try { window.speechSynthesis.cancel(); } catch {}
              if (activeVoiceHandle === handle) {
                activeVoiceHandle = null;
                notifyAudible();
              }
            },
          };
          utter.onend = () => {
            if (activeVoiceHandle === handle) {
              activeVoiceHandle = null;
              notifyAudible();
            }
          };
          utter.onerror = utter.onend;
          activeVoiceHandle = handle;
          notifyAudible();
          window.speechSynthesis.speak(utter);
        } catch {}
      };
      if (delayMs > 0) scheduleTimer(speak, delayMs);
      else speak();
    }
  }

  function playCueEffects(cue, { volume = 0.9, scanFocus = null } = {}) {
    const kind = String(cue?.kind || "").toLowerCase();
    const profile = resolveIntruderSizeProfile(cue?.intruderType);

    if (kind === "scanning") {
      void startScannerLoop(volume, scanFocus);
      return 0;
    }
    stopScannerLoop();

    if (kind === "stop_scan") return 0;

    if (kind === "executed") {
      try {
        const ctx = getOutput();
        void wakeOutput(ctx).then(() => playExecutedClick(ctx, volume)).catch(() => {});
      } catch {}
      return 0;
    }

    if (kind === "move") {
      void playAssetSfx(XENO_SFX_ASSETS.crawl, { gain: 0.68 * volume, rate: profile.crawlRate });
      try {
        const ctx = getOutput();
        void wakeOutput(ctx).then(() => {
          playSynthesizedFootsteps(ctx, profile, volume, Math.max(ctx.currentTime + 0.04, getReadyAt?.() ?? 0));
        }).catch(() => {});
      } catch {}
      if (cue.breakDoor) {
        void playAssetSfx(XENO_SFX_ASSETS.doorBreak, { gain: 0.62 * volume, rate: 0.92, delaySec: 0.28 });
        void playAssetSfx(XENO_SFX_ASSETS.lowGrowl, { gain: 0.56 * volume, rate: 0.88, delaySec: 0.38 });
        return 620;
      }
      return 480;
    }

    if (kind === "attack" || kind === "attack_scan" || kind === "test") {
      void playAssetSfx(profile.shriek, { gain: 0.74 * volume, rate: profile.shriekRate });
      return 580;
    }

    if (kind === "effect") {
      const eff = String(cue?.specialEffectId || "").toLowerCase();
      if (eff === "pursuit") {
        void playAssetSfx(XENO_SFX_ASSETS.ductHiss, { gain: 0.68 * volume, rate: 0.95 });
        return 460;
      }
      if (eff === "coordinated_hunt") {
        void playAssetSfx(XENO_SFX_ASSETS.farCall, { gain: 0.72 * volume, rate: 0.92 });
        return 560;
      }
      if (eff === "planning") {
        void playAssetSfx(XENO_SFX_ASSETS.powerDrop, { gain: 0.52 * volume, rate: 0.95 });
        void playAssetSfx(XENO_SFX_ASSETS.lowGrowl, { gain: 0.55 * volume, rate: 0.88, delaySec: 0.22 });
        return 520;
      }
      if (eff === "metamorphosis") {
        void playAssetSfx(XENO_SFX_ASSETS.ventShriek, { gain: 0.66 * volume, rate: 0.90 });
        void playAssetSfx(XENO_SFX_ASSETS.distantThroat, { gain: 0.58 * volume, rate: 0.88, delaySec: 0.28 });
        return 560;
      }
      if (eff === "self_healing") {
        void playAssetSfx(XENO_SFX_ASSETS.distantThroat, { gain: 0.70 * volume, rate: 0.86 });
        return 500;
      }
      void playAssetSfx(XENO_SFX_ASSETS.distantScreech, { gain: 0.66 * volume, rate: 0.92 });
      return 500;
    }

    if (kind === "event_scan" || kind === "event_chosen") {
      void playAssetSfx(XENO_SFX_ASSETS.powerDrop, { gain: 0.48 * volume, rate: 0.94 });
      void playAssetSfx(XENO_SFX_ASSETS.lowGrowl, { gain: 0.54 * volume, rate: 0.88, delaySec: 0.16 });
      return 520;
    }

    if (kind === "pass") {
      void playAssetSfx(XENO_SFX_ASSETS.lowGrowl, { gain: 0.44 * volume, rate: 0.84 });
      return 420;
    }

    return 0;
  }

  function handleCue(cue, { allowSfx, allowVoice, volume, isTest = false, scanFocus = null }) {
    if (!cue || !cue.id) return;
    if (isTest) {
      if (cue.id === lastTestCueId) return;
      lastTestCueId = cue.id;
    } else {
      if (cue.id === lastCueId) return;
      lastCueId = cue.id;
    }
    const ageMs = Date.now() - (Number(cue.createdAt) || 0);
    if (ageMs > CUE_STALE_MS) return;

    let voiceLeadMs = 0;
    const isVoiceOnlyFollowup = cue.kind === "voice_only";
    const playSfxNow = !isVoiceOnlyFollowup && (isTest ? (cue.testMode === "sfx" || cue.testMode === "both") : allowSfx);
    const playVoiceNow = isTest ? (cue.testMode === "voice" || cue.testMode === "both") : allowVoice;

    if (playSfxNow) {
      voiceLeadMs = playCueEffects(cue, { volume, scanFocus });
    } else if (cue.kind !== "scanning" && !isVoiceOnlyFollowup) {
      stopScannerLoop();
    }

    if (playVoiceNow && (cue.voiceClipUrl || (cue.fallback === "browser-speech" && cue.spokenText))) {
      void playVoiceCue(cue, { volume, delayMs: playSfxNow ? voiceLeadMs : 0 });
    }
  }

  function updateSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== "object") return;
    const cfg = snapshot.config;
    const audioCfg = cfg?.audio ?? {};
    const allowSfx = audioCfg.soundEffects !== undefined
      ? audioCfg.soundEffects !== false
      : cfg?.boardHighlights?.soundEffects !== false;
    const allowVoice = audioCfg.voiceEnabled === true;
    const volume = Number.isFinite(Number(audioCfg.volume)) ? Math.min(1, Math.max(0.1, Number(audioCfg.volume))) : 0.9;

    if (snapshot.enabled && allowSfx) {
      preloadAssets();
    }

    // Handle standalone test cue from AI Settings (works even before match starts)
    if (snapshot.testAudioCue?.id) {
      handleCue(snapshot.testAudioCue, { allowSfx, allowVoice, volume, isTest: true });
    }

    if (!snapshot.enabled || !snapshot.match) {
      stopScannerLoop();
      return;
    }

    // Stop scanning loop immediately if phase moved out of scanning/thinking or SFX toggled off
    const phase = snapshot.match.phase;
    const scanningActive = phase === "scanning" || phase === "thinking" || snapshot.match.activePlay?.cardScan?.status === "scanning";
    const scanFocus = snapshot.match.scanFocus ?? null;
    if (!scanningActive || !allowSfx) {
      stopScannerLoop();
    } else if (scanFocus) {
      const sig = `${scanFocus.source || ""}|${scanFocus.updatedAt || 0}|${scanFocus.scanSeed ?? ""}|${(scanFocus.tableSpots ?? []).length}`;
      if (sig !== lastScanFocusSig) {
        lastScanFocusSig = sig;
        pendingScanFocus = scanFocus;
        scannerNode?.updateFocus?.(scanFocus);
      }
    }

    if (snapshot.match.audioCue?.id) {
      handleCue(snapshot.match.audioCue, { allowSfx, allowVoice, volume, isTest: false, scanFocus });
    }
  }

  function stop() {
    clearTimers();
    stopScannerLoop();
    stopActiveVoice();
    for (const h of [...activeSfxHandles]) h.stop?.();
    activeSfxHandles.clear();
    notifyAudible();
  }

  return {
    updateSnapshot,
    isAudible,
    stop,
  };
}
