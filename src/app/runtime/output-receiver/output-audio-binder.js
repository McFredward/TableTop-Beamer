// The thin /output/ page plays locally on the projector host.
// Live sync owns animation lifetimes, including the stop for one-shot effects.
import { bootOutputLiveSync } from "./output-live-sync.js";
import { createOutputShipAmbience } from "./output-ship-ambience.js";
import { createOutputXenoAudio } from "./output-xeno-audio.js";
import { effectSoundPaths } from "../../lib/domain/effect-sequence.js";
import { resolveSpeechAsset, speechAssetForLanguage } from "../../lib/domain/speech-language.js";

const OUTPUT_WAKE_SECONDS = 0.55;
const SOUND_START_LEAD_SECONDS = 0.025;
const KEEP_ALIVE_AMPLITUDE = 1 / 65536;
const MAX_CACHED_SOUNDS = 64;
const AUDIO_RECONNECT_RESET_MS = 3000;

function resolveSoundPath(animation) {
  const ref = typeof animation?.soundAssetRef === "string" ? animation.soundAssetRef.trim() : "";
  if (!ref || ref === "none") return null;
  if (/^\/resources\/sounds\/.+\.(mp3|wav|ogg|m4a)$/i.test(ref)) return ref;
  if (/^\/extensions\/[a-z0-9][a-z0-9-]{0,63}\/[^\s\\\0]+\.(mp3|wav|ogg|m4a)$/i.test(ref) && !ref.includes("..")) return ref;
  if (/^[^/]+\.(mp3|wav|ogg|m4a)$/i.test(ref)) return `/resources/sounds/${ref}`;
  return null;
}

export async function bootOutputAudioBinder({ logger = console, liveSync = null } = {}) {
  const sub = liveSync ?? bootOutputLiveSync({ logger, role: "final-output" });
  const serverNow = () => sub.getServerNow?.() ?? Date.now();
  const wanted = new Map();
  const active = new Map();
  const releasing = new Map();
  const buffers = new Map();
  let context;
  let finaleBus;
  let keepAlive;
  let readyAt = 0;
  let resume;
  let soundCatalogRequest;
  let speechAssetsRequest;
  let disconnectedAt;
  let ambienceMix = sub.getShipAmbience?.() ?? null;
  const shipAmbience = createOutputShipAmbience({
    getOutput: getAudioOutput, readSound, wakeOutput, getReadyAt: () => readyAt, logger,
  });
  const xenoAudio = createOutputXenoAudio({
    getOutput: getAudioOutput,
    readSound,
    wakeOutput,
    getReadyAt: () => readyAt,
    onAudibleChange: () => syncShipAmbience(),
    logger,
  });

  const addonAudioControllers = new Map(); // moduleUrl -> { isAudible?, stop?, dispose? }

  function anyAddonAudioAudible() {
    for (const ctrl of addonAudioControllers.values()) {
      try { if (ctrl?.isAudible?.()) return true; } catch {}
    }
    return false;
  }

  async function syncAddonAudioModules() {
    if (typeof window === "undefined" || typeof fetch !== "function") return;
    try {
      const res = await fetch("/api/platform/extensions", { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      const exts = Array.isArray(data?.extensions) ? data.extensions : [];
      const desired = new Set();
      for (const ext of exts) {
        const modUrl = typeof ext?.outputAudioModule === "string" ? ext.outputAudioModule : "";
        if (!modUrl || !modUrl.startsWith(`/extensions/${ext.id}/`)) continue;
        desired.add(modUrl);
        if (addonAudioControllers.has(modUrl)) continue;
        addonAudioControllers.set(modUrl, { loading: true });
        void import(modUrl).then(async (mod) => {
          if (!desired.has(modUrl)) return;
          if (typeof mod?.mountOutputAudio === "function") {
            const ctrl = await mod.mountOutputAudio({
              subscribe: sub,
              getAudioOutput,
              readSound,
              wakeOutput,
              getReadyAt: () => readyAt,
              onAudibleChange: () => syncShipAmbience(),
              logger,
            });
            addonAudioControllers.set(modUrl, ctrl || {});
            syncShipAmbience();
          }
        }).catch((err) => {
          addonAudioControllers.delete(modUrl);
          logger?.warn?.(`[output-audio] Failed to load outputAudioModule '${modUrl}':`, err?.message || err);
        });
      }
      for (const [url, ctrl] of [...addonAudioControllers.entries()]) {
        if (!desired.has(url)) {
          try { ctrl?.dispose?.(); } catch {}
          addonAudioControllers.delete(url);
        }
      }
    } catch { /* offline / test environment without /api/platform/extensions */ }
  }
  void syncAddonAudioModules();

  function syncShipAmbience() {
    const mix = disconnectedAt === undefined ? ambienceMix : null;
    const foreground = mix !== null && (
      xenoAudio.isAudible() ||
      anyAddonAudioAudible() ||
      [...active.values(), ...releasing.values()].some(playback => playback.audible)
    );
    shipAmbience.update(mix, foreground);
  }

  async function localizedSoundPath(path, language) {
    if (speechAssetForLanguage(path, language) === path) return path;
    speechAssetsRequest ??= fetch("/api/resources").then(async response => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return new Set((await response.json()).files ?? []);
    }).catch(() => {
      speechAssetsRequest = null;
      return new Set();
    });
    const assets = await speechAssetsRequest;
    return resolveSpeechAsset(path, language, candidate => assets.has(candidate));
  }
  function getAudioOutput() {
    if (!context) {
      const AudioContext = globalThis.AudioContext ?? globalThis.webkitAudioContext;
      if (!AudioContext) throw new Error("Web Audio is unavailable");
      const output = new AudioContext({ latencyHint: "playback" });
      const holdForDevice = () => {
        if (context !== output) return;
        if (output.state === "running") {
          readyAt = output.currentTime + OUTPUT_WAKE_SECONDS;
        } else if (
          (output.state === "suspended" || output.state === "interrupted")
          && disconnectedAt === undefined
          && (ambienceMix !== null || active.size > 0 || releasing.size > 0 || xenoAudio.isAudible() || anyAddonAudioAudible())
        ) {
          // PipeWire/HDMI audio glitch suspended AudioContext mid-session — auto-resume immediately!
          void wakeOutput(output)?.catch(() => {});
        }
      };
      output.addEventListener("statechange", holdForDevice);
      output.addEventListener("sinkchange", holdForDevice);
      context = output;
    }
    return context;
  }

  function getFinaleBus(output) {
    if (!finaleBus) {
      // Leave single cues intact while rounding off peaks from overlapping waves.
      const limiter = output.createWaveShaper();
      const headroom = output.createGain();
      headroom.gain.value = 1 / 4;
      limiter.curve = Float32Array.from({ length: 2049 }, (_, i) => {
        const sample = (i / 1024 - 1) * 4;
        const peak = Math.abs(sample);
        return peak < .76 ? sample : Math.sign(sample) * (.76 + .2 * (1 - Math.exp(-5 * (peak - .76))));
      });
      limiter.oversample = "none";
      headroom.connect(limiter);
      limiter.connect(output.destination);
      finaleBus = headroom;
    }
    return finaleBus;
  }

  function wakeOutput(output) {
    if (!resume && (!keepAlive || output.state !== "running")) {
      const pending = (async () => {
        if (output.state !== "running") await output.resume();
        if (context !== output || output.state === "closed") return;
        if (!keepAlive) {
          // Chromium can pause the real sink when it receives all-zero PCM.
          // Keep the stream active with a DC-free signal below a 16-bit step.
          keepAlive = output.createBufferSource();
          keepAlive.buffer = output.createBuffer(1, 128, output.sampleRate);
          const samples = keepAlive.buffer.getChannelData(0);
          for (let i = 0; i < samples.length; i += 2) {
            samples[i] = KEEP_ALIVE_AMPLITUDE;
            samples[i + 1] = -KEEP_ALIVE_AMPLITUDE;
          }
          keepAlive.loop = true;
          keepAlive.connect(output.destination);
          keepAlive.start();
        }
        readyAt = output.currentTime + OUTPUT_WAKE_SECONDS;
      })().finally(() => { if (resume === pending) resume = null; });
      resume = pending;
    }
    return resume;
  }

  function readSound(path, output) {
    const cached = buffers.get(path);
    if (cached) {
      buffers.delete(path);
      buffers.set(path, cached);
      return cached;
    }
    const pending = fetch(path, { signal: AbortSignal.timeout(6000) }).then(response => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.arrayBuffer();
    }).then(bytes => output.decodeAudioData(bytes)).catch(error => {
      if (buffers.get(path) === pending) buffers.delete(path);
      throw error;
    });
    buffers.set(path, pending);
    if (buffers.size > MAX_CACHED_SOUNDS) buffers.delete(buffers.keys().next().value);
    return pending;
  }

  function preloadBoardSounds(boardId) {
    if (!boardId) return;
    soundCatalogRequest ??= fetch("/api/boards")
      .then(response => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
      })
      .finally(() => { soundCatalogRequest = null; });
    const request = soundCatalogRequest;
    const language = sub.getSpeechLanguage?.();
    void request.then(async ({ boards }) => {
      if (sub.getSelectedBoardId?.() !== boardId) return;
      const board = boards?.find(entry => entry.boardId === boardId);
      if (!board) return;
      const paths = new Set();
      for (const scope of [board.insideFx, board.outsideFx, board.roomFx]) {
        for (const animation of scope?.animations ?? []) {
          const path = resolveSoundPath(animation);
          if (path) paths.add(path);
          for (const cue of effectSoundPaths(animation)) paths.add(cue);
          for (const key of ["backgroundSoundAssetRef", "escalationSoundAssetRef"]) {
            const bg = resolveSoundPath({ soundAssetRef: animation?.[key] });
            if (bg) paths.add(bg);
          }
        }
      }
      for (const layer of board.shipAmbience?.layers ?? []) {
        const bg = resolveSoundPath({ soundAssetRef: layer?.assetRef });
        if (bg) paths.add(bg);
      }
      const localized = await Promise.all([...paths].slice(0, MAX_CACHED_SOUNDS)
        .map(path => localizedSoundPath(path, language)));
      if (sub.getSelectedBoardId?.() !== boardId || sub.getSpeechLanguage?.() !== language) return;
      for (const path of new Set(localized)) {
        if (context?.state === "closed") return;
        void readSound(path, getAudioOutput()).catch(() => {});
      }
    }).catch(() => {});
  }

  function stop(id, release) {
    const playback = active.get(id) ?? releasing.get(id);
    active.delete(id);
    releasing.delete(id);
    if (!playback) return;
    const duration = release?.durationMs > 0
      ? Math.max(.035, (release.durationMs - Math.max(0, serverNow() - release.at)) / 1000) : 0;
    if ((duration && playback.release?.(duration)) || (release?.finish && playback.finish?.())) releasing.set(id, playback);
    else playback.stop?.();
    syncShipAmbience();
  }

  function clear() {
    for (const id of active.keys()) stop(id);
    for (const id of releasing.keys()) stop(id);
  }

  function resetOutput() {
    clear();
    shipAmbience.stop();
    xenoAudio.stop();
    buffers.clear();
    if (keepAlive) {
      keepAlive.stop();
      keepAlive.disconnect();
      keepAlive = null;
    }
    if (context) void context.close().catch(() => {});
    context = null;
    finaleBus = null;
    resume = null;
    readyAt = 0;
  }

  async function play(animation) {
    const id = animation?.id;
    let path = resolveSoundPath(animation);
    if (!id || !path || animation.soundVolume === 0 || active.has(id)) return;
    if (releasing.has(id)) stop(id);
    const loop = animation.soundLoop !== false;
    const volume = Number.isFinite(animation.soundVolume) ? Math.min(1, Math.max(0, animation.soundVolume)) : 1;
    const rate = animation.soundPlaybackRate ?? 1;
    const playAt = animation.soundStartAtEpochMs ??
      (animation.cameraEventInstance || animation.parentClusterRunId ? animation.startedAtEpochMs : undefined);
    const delay = () => Number.isFinite(playAt) ? (playAt - serverNow()) / 1000 : 0;
    const cueAge = () => animation.sequenceCue
      ? Math.max(0, -delay()) : 0;
    const phaseEndsAt = animation.soundPhaseEndsAtEpochMs;
    const secondsUntilPhaseEnd = () => Number.isFinite(phaseEndsAt) ? (phaseEndsAt - serverNow()) / 1000 : Infinity;
    if (secondsUntilPhaseEnd() <= 0) return;
    const duckSeconds = () => Number.isFinite(animation.duckUntil)
      ? Math.max(0, (animation.duckUntil - Math.max(serverNow(), playAt ?? 0)) / 1000) : 0;
    const fadeIn = (animation.soundFadeInMs ?? 0) / 1000;
    const playback = {};
    const ended = () => {
      if (releasing.get(id) === playback) releasing.delete(id);
      playback.audible = false;
      syncShipAmbience();
      delete playback.stop;
      delete playback.release;
      delete playback.finish;
    };
    active.set(id, playback);
    try {
      const output = getAudioOutput();
      if (speechAssetForLanguage(path, animation.playbackSpeechLanguage) !== path) {
        path = await localizedSoundPath(path, animation.playbackSpeechLanguage);
        if (active.get(id) !== playback) return;
      }
      const [buffer] = await Promise.all([readSound(path, output), wakeOutput(output)]);
      if (active.get(id) !== playback) return;
      const timestamp = Number.isFinite(playAt) ? output.getOutputTimestamp?.() : null;
      const target = timestamp?.performanceTime > 0
        ? timestamp.contextTime + (performance.now() - timestamp.performanceTime) / 1000 + delay()
        : output.currentTime + delay();
      const start = Math.max(output.currentTime + SOUND_START_LEAD_SECONDS, target, readyAt);
      const age = cueAge();
      const offset = (animation.soundOffsetSec ?? 0) + age * rate;
      const length = animation.soundDurationSec === undefined ? Infinity : animation.soundDurationSec - age * rate;
      const phaseEnd = Number.isFinite(playAt) && Number.isFinite(phaseEndsAt)
        ? target + (phaseEndsAt - playAt) / 1000 : output.currentTime + secondsUntilPhaseEnd();
      if (length <= 0 || (animation.sequenceCue && age > (animation.soundDurationSec ?? .5)) ||
          offset >= buffer.duration || phaseEnd <= start) return;
      const source = output.createBufferSource();
      source.buffer = buffer;
      source.loop = loop;
      if (rate !== 1) source.playbackRate.value = rate;
      const destination = animation.effectSequence || animation.sequenceCue ? getFinaleBus(output) : output.destination;
      const duck = duckSeconds();
      const gain = volume < 1 || duck > 0 ? output.createGain() : null;
      const envelope = output.createGain();
      envelope.connect(destination);
      if (gain) {
        gain.gain.value = volume;
        gain.connect(envelope);
      }
      source.connect(gain ?? envelope);
      if (fadeIn > 0) {
        envelope.gain.setValueAtTime(0, start);
        envelope.gain.linearRampToValueAtTime(1, start + fadeIn);
      }
      if (Number.isFinite(length)) source.start(start, offset, length);
      else source.start(start, offset);
      if (duck > 0) {
        gain.gain.setValueAtTime(volume * .48, start);
        gain.gain.setValueAtTime(volume * .48, start + duck);
        gain.gain.linearRampToValueAtTime(volume, start + duck + .16);
      }
      // The phase deadline bars new repeats. Only the buffer boundary stops the last repeat.
      const endOfCycle = at => {
        const cycles = ((at - start) * rate + offset) / buffer.duration;
        return start + (Math.ceil(cycles - Number.EPSILON * 4) * buffer.duration - offset) / rate;
      };
      const end = loop && Number.isFinite(phaseEnd) ? endOfCycle(phaseEnd) : Infinity;
      if (Number.isFinite(end)) source.stop(end);
      playback.audible = true;
      syncShipAmbience();
      playback.stop = () => { source.stop(); };
      playback.finish = () => {
        const time = output.currentTime;
        if (time < start) return false;
        if (loop && time < end) source.stop(Math.min(end, endOfCycle(time)));
        return true;
      };
      playback.release = duration => {
        const time = output.currentTime;
        if (time < start || time >= end) return false;
        const releaseEnd = Math.min(end, time + duration);
        const param = envelope.gain;
        if (typeof param.cancelAndHoldAtTime === "function") param.cancelAndHoldAtTime(time);
        else {
          param.cancelScheduledValues(time);
          param.setValueAtTime(fadeIn > 0 ? Math.min(1, (time - start) / fadeIn) : 1, time);
        }
        param.linearRampToValueAtTime(0, releaseEnd);
        source.stop(releaseEnd);
        return true;
      };
      source.onended = () => {
        source.disconnect();
        gain?.disconnect();
        envelope.disconnect();
        ended();
      };
    } catch {
      if (active.get(id) !== playback) return;
      try {
        const audio = new Audio(path);
        audio.loop = loop;
        if (rate !== 1) {
          audio.preservesPitch = false;
          audio.playbackRate = rate;
        }
        let timer;
        let loopTimer;
        let duckTimer;
        let fadeTimer;
        let fadeGain = fadeIn > 0 ? 0 : 1;
        let duckGain = 1;
        const syncVolume = () => { audio.volume = volume * fadeGain * duckGain; };
        const stopAudio = () => {
          clearTimeout(timer);
          clearTimeout(loopTimer);
          clearTimeout(duckTimer);
          clearInterval(fadeTimer);
          audio.pause();
          ended();
        };
        const rampVolume = (toward, duration, done) => {
          clearInterval(fadeTimer);
          const from = fadeGain;
          const start = performance.now();
          fadeTimer = setInterval(() => {
            const progress = Math.min(1, (performance.now() - start) / (duration * 1000));
            fadeGain = from + (toward - from) * progress;
            syncVolume();
            if (progress === 1) {
              clearInterval(fadeTimer);
              done?.();
            }
          }, 20);
        };
        playback.stop = stopAudio;
        playback.finish = () => {
          if (audio.paused || audio.ended) return false;
          audio.loop = false;
          clearTimeout(loopTimer);
          return true;
        };
        playback.release = duration => {
          if (audio.paused) return false;
          rampVolume(0, duration, stopAudio);
          return true;
        };
        audio.addEventListener("ended", stopAudio, { once: true });
        const delayMs = delay() * 1000;
        if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
        if (active.get(id) !== playback) return;
        const age = cueAge();
        const limit = animation.soundDurationSec === undefined ? Infinity : animation.soundDurationSec / rate - age;
        const remaining = secondsUntilPhaseEnd();
        if (remaining <= 0 || limit <= 0 || (animation.sequenceCue && age > (animation.soundDurationSec ?? .5))) return;
        audio.currentTime = (animation.soundOffsetSec ?? 0) + age * rate;
        if (duckSeconds() > 0) {
          duckGain = .48;
          duckTimer = setTimeout(() => { duckGain = 1; syncVolume(); }, duckSeconds() * 1000);
        }
        syncVolume();
        if (fadeIn > 0) rampVolume(1, fadeIn);
        if (loop && Number.isFinite(remaining)) loopTimer = setTimeout(() => { audio.loop = false; }, remaining * 1000);
        if (Number.isFinite(limit)) timer = setTimeout(stopAudio, limit * 1000);
        await audio.play();
        if (active.get(id) === playback || releasing.get(id) === playback) {
          playback.audible = true;
          syncShipAmbience();
        }
      } catch (error) {
        if (active.get(id) === playback) active.delete(id);
        logger?.warn?.(`[output-audio] Could not play ${path}: ${error.message}`);
      }
    }
  }

  const offStart = sub.onAnimationStart(animation => {
    if (animation?.id && resolveSoundPath(animation) && animation.soundVolume !== 0) {
      const pending = { ...animation, playbackSpeechLanguage: sub.getSpeechLanguage?.() };
      wanted.set(pending.id, pending);
      void play(pending);
    }
  });
  const offStop = sub.onAnimationStop((id, release) => { wanted.delete(id); stop(id, release); });
  const offClear = sub.onClearAll(() => { wanted.clear(); clear(); });
  const offBoardChange = sub.onSelectedBoardChange?.(preloadBoardSounds);
  const preloadSelectedSounds = () => preloadBoardSounds(sub.getSelectedBoardId?.());
  const offConfigUpdate = sub.onBoardConfigChange?.(preloadSelectedSounds);
  const offSpeechLanguage = sub.onSpeechLanguageChange?.(preloadSelectedSounds);
  const offSoundAssets = sub.onSoundAssetsChange?.(path => {
    speechAssetsRequest = null;
    if (typeof path === "string" && (path.startsWith("/resources/sounds/") || /^\/extensions\/[a-z0-9][a-z0-9-]{0,63}\//i.test(path))) {
      buffers.delete(path);
      shipAmbience.refresh(path);
    }
    preloadSelectedSounds();
  });
  const offAmbience = sub.onShipAmbienceChange?.(gains => {
    ambienceMix = gains;
    syncShipAmbience();
  });
  const offXenoAi = sub.onXenoAiChange?.(snap => {
    xenoAudio.updateSnapshot(snap);
  });
  if (sub.getXenoAi?.()) {
    xenoAudio.updateSnapshot(sub.getXenoAi());
  }
  const offDisconnect = sub.onDisconnect?.(() => {
    disconnectedAt ??= Date.now();
    xenoAudio.stop();
    for (const ctrl of addonAudioControllers.values()) {
      try { ctrl?.stop?.(); } catch {}
    }
    syncShipAmbience();
    buffers.clear();
  });
  const wake = () => {
    try { void wakeOutput(getAudioOutput())?.catch(() => {}); } catch {}
  };
  const offConnect = sub.onConnect?.(() => {
      const now = serverNow();
    if (disconnectedAt !== undefined) {
      // The hello snapshot has already reconciled active loops with the server.
      const sounds = [...wanted.values()].filter(animation => animation.soundLoop !== false ||
        (animation.sequenceCue && animation.startedAtEpochMs >= now) ||
        (now - animation.startedAtEpochMs < 350 && !active.get(animation.id)?.stop));
      if (Date.now() - disconnectedAt >= AUDIO_RECONNECT_RESET_MS || context?.state === "closed") resetOutput();
      disconnectedAt = undefined;
      wake();
      for (const animation of sounds) void play(animation);
    }
    syncShipAmbience();
    preloadSelectedSounds();
  });
  // Standard desktop browsers (Windows/Linux Chrome & Edge without --autoplay-policy) keep
  // AudioContext suspended until the first user gesture (click, tap, F11, or keypress).
  // Calling output.resume() directly inside the gesture unlocks Web Audio automatically.
  const unlockAudioOnGesture = () => {
    try {
      const output = getAudioOutput();
      if (output.state === "running") {
        removeGestureUnlockListeners();
        return;
      }
      void output.resume().then(() => {
        if (context === output && output.state === "running") {
          removeGestureUnlockListeners();
          void wakeOutput(output)?.catch(() => {});
          syncShipAmbience();
        }
      }).catch(() => {});
    } catch {}
  };
  const gestureEvents = ["pointerdown", "keydown", "click"];
  function addGestureUnlockListeners() {
    if (typeof globalThis.window?.addEventListener !== "function") return;
    for (const ev of gestureEvents) {
      globalThis.window.addEventListener(ev, unlockAudioOnGesture, { capture: true, passive: true });
    }
  }
  function removeGestureUnlockListeners() {
    if (typeof globalThis.window?.removeEventListener !== "function") return;
    for (const ev of gestureEvents) {
      globalThis.window.removeEventListener(ev, unlockAudioOnGesture, { capture: true });
    }
  }
  addGestureUnlockListeners();

  // Kiosk Chromium can open the audio device while the output connects.
  wake();
  syncShipAmbience();
  preloadSelectedSounds();

  return {
    stop() {
      removeGestureUnlockListeners();
      offStart?.();
      offStop?.();
      offClear?.();
      offBoardChange?.();
      offConfigUpdate?.();
      offSpeechLanguage?.();
      offSoundAssets?.();
      offAmbience?.();
      offXenoAi?.();
      offDisconnect?.();
      offConnect?.();
      wanted.clear();
      ambienceMix = null;
      resetOutput();
      if (!liveSync) sub.stop?.();
    },
  };
}
