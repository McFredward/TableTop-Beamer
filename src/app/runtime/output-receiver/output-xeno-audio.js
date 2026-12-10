// Output-side Xeno AI Sound Effects & Cinema-Grade Creepy Deep Voice engine.
// Plays on /output/ via output-audio-binder's shared Web Audio context (and exports
// `playProcessedXenoVoice` so AI Settings "Test Voice" can audition with the exact same chain).

const XENO_SFX_ASSETS = Object.freeze({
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
    localRate: 0.89, cloudRate: 0.96,
    lowFreq: 135, lowGainLocal: 4.6, lowGainCloud: 3.2,
    presFreq: 2350, presGain: 2.2, highFreq: 5200, highGain: -3.5,
    dry: 0.95, wet: 0.22, shadow: 0.16, shadowDelay: 0.017, shadowLp: 620,
  }),
  whisper: Object.freeze({
    localRate: 0.93, cloudRate: 0.97,
    lowFreq: 150, lowGainLocal: 1.8, lowGainCloud: 1.4,
    presFreq: 2950, presGain: 3.1, highFreq: 5800, highGain: -1.8,
    dry: 0.90, wet: 0.30, shadow: 0.20, shadowDelay: 0.022, shadowLp: 950,
  }),
  apex: Object.freeze({
    localRate: 0.91, cloudRate: 0.97,
    lowFreq: 210, lowGainLocal: 3.8, lowGainCloud: 2.6,
    presFreq: 2150, presGain: 2.8, highFreq: 5000, highGain: -2.4,
    dry: 1.00, wet: 0.16, shadow: 0.12, shadowDelay: 0.014, shadowLp: 540,
  }),
  mother: Object.freeze({
    localRate: 0.94, cloudRate: 0.98,
    lowFreq: 160, lowGainLocal: 1.2, lowGainCloud: 0.8,
    presFreq: 3150, presGain: 2.6, highFreq: 6200, highGain: -1.5,
    dry: 0.93, wet: 0.26, shadow: 0.14, shadowDelay: 0.019, shadowLp: 820,
  }),
  clinical: Object.freeze({
    localRate: 0.99, cloudRate: 1.00,
    lowFreq: 140, lowGainLocal: 0.5, lowGainCloud: 0.3,
    presFreq: 2600, presGain: 2.0, highFreq: 6800, highGain: -1.0,
    dry: 1.00, wet: 0.08, shadow: 0.0, shadowDelay: 0.012, shadowLp: 600,
  }),
});

/**
 * Play a decoded TTS AudioBuffer through the serious dark sci-fi horror mastering chain
 * tailored to the selected `voiceProfile` (abyss | whisper | apex | mother | clinical).
 * Returns a handle `{ stop() }`.
 */
export function playProcessedXenoVoice(ctx, audioBuffer, destination, {
  provider = "piper-local",
  voiceProfile = "abyss",
  volume = 0.92,
  delaySec = 0,
  onEnded = null,
} = {}) {
  const startAt = Math.max(ctx.currentTime + 0.02, ctx.currentTime + Math.max(0, delaySec));
  const isCloudDeep = /^openai|^gemini/i.test(String(provider || ""));
  const preset = VOICE_DSP_PRESETS[String(voiceProfile || "abyss").toLowerCase()] ?? VOICE_DSP_PRESETS.abyss;
  const playbackRate = isCloudDeep ? preset.cloudRate : preset.localRate;

  const source = ctx.createBufferSource();
  source.buffer = audioBuffer;
  source.playbackRate.setValueAtTime(playbackRate, startAt);

  // Clean EQ chain: remove rumble, shape chest/air tone, preserve consonant intelligibility
  const highpass = ctx.createBiquadFilter();
  highpass.type = "highpass";
  highpass.frequency.setValueAtTime(55, startAt);

  const lowShelf = ctx.createBiquadFilter();
  lowShelf.type = "lowshelf";
  lowShelf.frequency.setValueAtTime(preset.lowFreq, startAt);
  lowShelf.gain.setValueAtTime(isCloudDeep ? preset.lowGainCloud : preset.lowGainLocal, startAt);

  const presence = ctx.createBiquadFilter();
  presence.type = "peaking";
  presence.frequency.setValueAtTime(preset.presFreq, startAt);
  presence.Q.setValueAtTime(1.1, startAt);
  presence.gain.setValueAtTime(preset.presGain, startAt);

  const highShelf = ctx.createBiquadFilter();
  highShelf.type = "highshelf";
  highShelf.frequency.setValueAtTime(preset.highFreq, startAt);
  highShelf.gain.setValueAtTime(preset.highGain, startAt);

  // Dry + dark hull corridor reverb + optional barely-conscious predatory low-passed shadow
  const dryGain = ctx.createGain();
  dryGain.gain.setValueAtTime(preset.dry, startAt);

  const reverb = ctx.createConvolver();
  reverb.buffer = getCorridorImpulse(ctx);
  const wetGain = ctx.createGain();
  wetGain.gain.setValueAtTime(preset.wet, startAt);

  const shadowDelay = ctx.createDelay(0.08);
  shadowDelay.delayTime.setValueAtTime(preset.shadowDelay, startAt);
  const shadowLp = ctx.createBiquadFilter();
  shadowLp.type = "lowpass";
  shadowLp.frequency.setValueAtTime(preset.shadowLp, startAt);
  const shadowGain = ctx.createGain();
  shadowGain.gain.setValueAtTime(preset.shadow, startAt);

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
    if (!scannerNode) return;
    const node = scannerNode;
    scannerNode = null;
    try { node.stop(); } catch {}
    notifyAudible();
  }

  async function startScannerLoop(volume = 0.9) {
    if (scannerNode) return;
    try {
      const ctx = getOutput();
      await wakeOutput(ctx);
      if (ctx.state === "closed" || scannerNode) return;

      const now = Math.max(ctx.currentTime + 0.02, getReadyAt?.() ?? 0);
      const master = ctx.createGain();
      master.gain.setValueAtTime(0.0001, now);
      master.gain.linearRampToValueAtTime(0.18 * volume, now + 0.45);
      master.connect(ctx.destination);

      // Deep dark bio-scanner sub-drone + slow sweeping resonant filter
      const subOsc = ctx.createOscillator();
      subOsc.type = "sine";
      subOsc.frequency.setValueAtTime(52, now);
      const subGain = ctx.createGain();
      subGain.gain.setValueAtTime(0.45, now);

      const sweepOsc = ctx.createOscillator();
      sweepOsc.type = "triangle";
      sweepOsc.frequency.setValueAtTime(104, now);
      const sweepFilter = ctx.createBiquadFilter();
      sweepFilter.type = "bandpass";
      sweepFilter.frequency.setValueAtTime(280, now);
      sweepFilter.Q.setValueAtTime(3.2, now);
      const sweepGain = ctx.createGain();
      sweepGain.gain.setValueAtTime(0.28, now);

      const lfo = ctx.createOscillator();
      lfo.type = "sine";
      lfo.frequency.setValueAtTime(0.46, now); // ~2.2s bio-scan sweep cycle
      const lfoDepth = ctx.createGain();
      lfoDepth.gain.setValueAtTime(160, now);
      lfo.connect(lfoDepth);
      lfoDepth.connect(sweepFilter.frequency);

      subOsc.connect(subGain);
      subGain.connect(master);
      sweepOsc.connect(sweepFilter);
      sweepFilter.connect(sweepGain);
      sweepGain.connect(master);

      subOsc.start(now);
      sweepOsc.start(now);
      lfo.start(now);

      scannerNode = {
        stop() {
          const t = ctx.currentTime;
          try {
            master.gain.cancelScheduledValues(t);
            master.gain.setValueAtTime(Math.max(0.0001, master.gain.value), t);
            master.gain.exponentialRampToValueAtTime(0.0001, t + 0.42);
            const endAt = t + 0.46;
            subOsc.stop(endAt);
            sweepOsc.stop(endAt);
            lfo.stop(endAt);
            setTimeout(() => { try { master.disconnect(); } catch {} }, 520);
          } catch {
            try { master.disconnect(); } catch {}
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

  function playCueEffects(cue, { volume = 0.9 } = {}) {
    const kind = String(cue?.kind || "").toLowerCase();
    const profile = resolveIntruderSizeProfile(cue?.intruderType);

    if (kind === "scanning") {
      void startScannerLoop(volume);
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

  function handleCue(cue, { allowSfx, allowVoice, volume, isTest = false }) {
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
    const playSfxNow = isTest ? (cue.testMode === "sfx" || cue.testMode === "both") : allowSfx;
    const playVoiceNow = isTest ? (cue.testMode === "voice" || cue.testMode === "both") : allowVoice;

    if (playSfxNow) {
      voiceLeadMs = playCueEffects(cue, { volume });
    } else if (cue.kind !== "scanning") {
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
    if (!scanningActive || !allowSfx) {
      stopScannerLoop();
    }

    if (snapshot.match.audioCue?.id) {
      handleCue(snapshot.match.audioCue, { allowSfx, allowVoice, volume, isTest: false });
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
