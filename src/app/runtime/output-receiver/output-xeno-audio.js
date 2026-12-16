// Output-side Xeno AI Sound Effects & Cinema-Grade Creepy Deep Voice engine.
// Plays on /output/ via output-audio-binder's shared Web Audio context (and exports
// `playProcessedXenoVoice` so AI Settings "Test Voice" can audition with the exact same chain).

const XENO_SFX_ASSETS = Object.freeze({
  boardScan: "/resources/sounds/xeno/xeno-board-scan.mp3",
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
    if (!scannerNode) return;
    const node = scannerNode;
    scannerNode = null;
    try { node.stop(); } catch {}
    notifyAudible();
  }

  async function startScannerLoop(volume = 0.9) {
    if (scannerNode) return;
    const session = ++scannerSessionId;
    try {
      const ctx = getOutput();
      const [buffer, hissBuf, growlBuf] = await Promise.all([
        readSound(XENO_SFX_ASSETS.boardScan, ctx),
        readSound(XENO_SFX_ASSETS.ductHiss, ctx).catch(() => null),
        readSound(XENO_SFX_ASSETS.lowGrowl, ctx).catch(() => null),
        wakeOutput(ctx),
      ]);
      if (ctx.state === "closed" || session !== scannerSessionId || scannerNode) return;

      const now = Math.max(ctx.currentTime + 0.02, getReadyAt?.() ?? 0);
      const master = ctx.createGain();
      master.gain.setValueAtTime(0.0001, now);
      // Cinema-grade atmospheric Predator / Sauron's Eye scanner level with smooth fade-in
      master.gain.linearRampToValueAtTime(0.28 * volume, now + 0.55);
      master.connect(ctx.destination);

      // Shared dark steel corridor reverb bus for sonar lock-on pings & subtle organic breaths
      let reverbSend = null;
      let reverbNode = null;
      if (typeof ctx.createConvolver === "function") {
        try {
          reverbNode = ctx.createConvolver();
          reverbNode.buffer = getCorridorImpulse(ctx);
          reverbSend = ctx.createGain();
          reverbSend.gain.setValueAtTime(0.36, now);
          reverbNode.connect(reverbSend);
          reverbSend.connect(master);
        } catch {
          reverbNode = null;
          reverbSend = null;
        }
      }

      // Layer A: Deep ominous dual-detuned sub-bass Hive Drone (42 Hz + 42.55 Hz beating)
      const synthNodes = [];
      if (typeof ctx.createOscillator === "function") {
        try {
          const droneLp = typeof ctx.createBiquadFilter === "function" ? ctx.createBiquadFilter() : null;
          const droneGain = ctx.createGain();
          droneGain.gain.setValueAtTime(0.24, now);
          if (droneLp) {
            droneLp.type = "lowpass";
            droneLp.frequency.setValueAtTime(145, now);
            droneLp.Q.setValueAtTime(1.1, now);
            droneLp.connect(droneGain);
          }
          droneGain.connect(master);

          const droneA = ctx.createOscillator();
          const droneB = ctx.createOscillator();
          droneA.type = "sine";
          droneB.type = "triangle";
          droneA.frequency.setValueAtTime(42, now);
          droneB.frequency.setValueAtTime(42.55, now);
          const subGainB = ctx.createGain();
          subGainB.gain.setValueAtTime(0.35, now);
          droneA.connect(droneLp || droneGain);
          droneB.connect(subGainB);
          subGainB.connect(droneLp || droneGain);

          // Slow organic breathing LFO modulating the drone amplitude
          const lfo = ctx.createOscillator();
          const lfoGain = ctx.createGain();
          lfo.type = "sine";
          lfo.frequency.setValueAtTime(0.21, now);
          lfoGain.gain.setValueAtTime(0.08, now);
          lfo.connect(lfoGain);
          lfoGain.connect(droneGain.gain);

          droneA.start(now);
          droneB.start(now);
          lfo.start(now);
          synthNodes.push(droneA, droneB, lfo, subGainB, lfoGain, droneGain);
          if (droneLp) synthNodes.push(droneLp);
        } catch {}
      }

      // Layer B: Sweeping resonant bio-radar texture over crossfaded boardScan buffer (zero clicks!)
      let outputBus = master;
      let softener = null;
      let sweepLfo = null;
      let sweepLfoGain = null;
      if (typeof ctx.createBiquadFilter === "function") {
        softener = ctx.createBiquadFilter();
        softener.type = "lowpass";
        softener.frequency.setValueAtTime(760, now);
        softener.Q.setValueAtTime(2.4, now);
        const texGain = ctx.createGain();
        texGain.gain.setValueAtTime(0.56, now);
        softener.connect(texGain);
        texGain.connect(master);
        outputBus = softener;
        synthNodes.push(texGain);

        if (typeof ctx.createOscillator === "function") {
          try {
            sweepLfo = ctx.createOscillator();
            sweepLfoGain = ctx.createGain();
            sweepLfo.type = "sine";
            sweepLfo.frequency.setValueAtTime(0.28, now);
            sweepLfoGain.gain.setValueAtTime(420, now);
            sweepLfo.connect(sweepLfoGain);
            sweepLfoGain.connect(softener.frequency);
            sweepLfo.start(now);
            synthNodes.push(sweepLfo, sweepLfoGain);
          } catch {}
        }
      }

      const dur = Number.isFinite(buffer?.duration) ? buffer.duration : 0;
      const trimStart = dur > 1.8 ? 0.24 : 0;
      const trimEnd = dur > 1.8 ? Math.max(trimStart + 1.0, dur - 0.28) : dur;
      const segDur = Math.max(0.5, trimEnd - trimStart);
      const xfade = Math.min(0.75, segDur * 0.28);
      const stride = Math.max(0.4, segDur - xfade);

      const liveSources = new Set();
      let stopped = false;
      let loopTimer = null;
      let pulseTimer = null;
      let pulseStep = 0;

      // Layer C: Synchronized Eye-Lock Bio-Sonar Ping & subtle organic Predator breath/growl
      const triggerScanPulse = () => {
        if (stopped || ctx.state === "closed") return;
        const t = ctx.currentTime + 0.03;
        pulseStep += 1;

        // 1. Crisp eerie dual-harmonic Predator Eye Lock-On Ping
        if (typeof ctx.createOscillator === "function") {
          try {
            const pGain = ctx.createGain();
            pGain.gain.setValueAtTime(0.0001, t);
            pGain.gain.linearRampToValueAtTime(0.22, t + 0.018);
            pGain.gain.exponentialRampToValueAtTime(0.0001, t + 0.58);
            pGain.connect(master);
            if (reverbNode) pGain.connect(reverbNode);

            const o1 = ctx.createOscillator();
            const o2 = ctx.createOscillator();
            const baseHz = pulseStep % 3 === 0 ? 590 : 660;
            o1.type = "sine";
            o2.type = "triangle";
            o1.frequency.setValueAtTime(baseHz, t);
            o1.frequency.exponentialRampToValueAtTime(baseHz * 0.72, t + 0.45);
            o2.frequency.setValueAtTime(baseHz * 1.498, t);
            o2.frequency.exponentialRampToValueAtTime(baseHz * 1.08, t + 0.38);

            const o2Gain = ctx.createGain();
            o2Gain.gain.setValueAtTime(0.26, t);
            o1.connect(pGain);
            o2.connect(o2Gain);
            o2Gain.connect(pGain);

            o1.start(t);
            o2.start(t);
            o1.stop(t + 0.62);
            o2.stop(t + 0.62);
            o1.addEventListener?.("ended", () => {
              try { o1.disconnect(); o2.disconnect(); o2Gain.disconnect(); pGain.disconnect(); } catch {}
            }, { once: true });
          } catch {}
        }

        // 2. Every 2nd lock cycle, blend a subtle dark-reverb alien vent breath or low throat rumble
        const organicBuf = pulseStep % 4 === 2 ? hissBuf : (pulseStep % 4 === 0 ? growlBuf : null);
        if (organicBuf) {
          try {
            const orgSrc = ctx.createBufferSource();
            orgSrc.buffer = organicBuf;
            orgSrc.playbackRate.setValueAtTime(pulseStep % 4 === 0 ? 0.88 : 0.96, t + 0.25);
            const orgGain = ctx.createGain();
            orgGain.gain.setValueAtTime(0.0001, t + 0.25);
            orgGain.gain.linearRampToValueAtTime(0.26, t + 0.65);
            orgGain.gain.exponentialRampToValueAtTime(0.0001, t + Math.min(2.6, organicBuf.duration || 2.2));
            orgSrc.connect(orgGain);
            orgGain.connect(reverbNode || master);
            const orgEntry = { src: orgSrc, segGain: orgGain };
            liveSources.add(orgEntry);
            orgSrc.addEventListener?.("ended", () => {
              liveSources.delete(orgEntry);
              try { orgSrc.disconnect(); orgGain.disconnect(); } catch {}
            }, { once: true });
            orgSrc.start(t + 0.25);
          } catch {}
        }

        pulseTimer = setTimeout(triggerScanPulse, 3350);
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
      pulseTimer = setTimeout(triggerScanPulse, 900);

      scannerNode = {
        stop() {
          if (stopped) return;
          stopped = true;
          if (loopTimer) { clearTimeout(loopTimer); loopTimer = null; }
          if (pulseTimer) { clearTimeout(pulseTimer); pulseTimer = null; }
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
    const isVoiceOnlyFollowup = cue.kind === "voice_only";
    const playSfxNow = !isVoiceOnlyFollowup && (isTest ? (cue.testMode === "sfx" || cue.testMode === "both") : allowSfx);
    const playVoiceNow = isTest ? (cue.testMode === "voice" || cue.testMode === "both") : allowVoice;

    if (playSfxNow) {
      voiceLeadMs = playCueEffects(cue, { volume });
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
