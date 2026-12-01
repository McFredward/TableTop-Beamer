// Configuration and timing shared by the authoritative server and the output.
const bounded = (value, min, max, fallback) => Number.isInteger(value)
  ? Math.max(min, Math.min(max, value)) : fallback;
const gain = (value, fallback) => Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback;
const soundPath = value => typeof value === "string" && /^\/resources\/sounds\/[^/]+\.(mp3|wav|ogg|m4a)$/i.test(value)
  ? value : null;
const firePath = value => typeof value === "string" && !value.split("/").includes("..")
  && /^\/resources\/animations\/(?:[^/]+\/)*[^/]+\.gif$/i.test(value) ? value : undefined;
const roomIds = value => Array.isArray(value)
  ? [...new Set(value.filter(id => typeof id === "string" && id.length <= 80))].slice(0, 64) : [];

export function makeEffectSequence(settings, asset, random = Math.random) {
  if (!settings || typeof settings !== "object") return null;
  if (asset === "ship-breakup") {
    const durationMs = bounded(settings.durationMs, 4000, 60000, 18000);
    const count = bounded(settings.detonationCount, 1, 36, 16);
    const parallel = bounded(settings.maxParallel, 1, Math.min(4, count), Math.min(3, count));
    const waves = Math.ceil(count / ((parallel + 1) / 2));
    const detonations = [];
    for (let wave = 0; wave < waves; wave++) {
      const remaining = count - detonations.length;
      const minimum = Math.max(1, remaining - (waves - wave - 1) * parallel);
      const maximum = Math.min(parallel, remaining - (waves - wave - 1));
      const size = minimum + Math.floor(random() * (maximum - minimum + 1));
      const span = (durationMs - 2000) / waves;
      const at = 750 + (wave + random() * .52) * span;
      for (let i = 0; i < size; i++) {
        detonations.push({
          time: (at + random() * Math.min(210, span * .32)) / 1000,
          x: .09 + random() * .82, y: .12 + random() * .76,
          strength: .68 + random() * .46 + .12 * wave / waves,
          gain: 1 / size ** .78,
        });
      }
    }
    return {
      kind: asset, durationMs, detonations: detonations.sort((a, b) => a.time - b.time),
      explosionRoomIds: roomIds(settings.explosionRoomIds),
      aftermathRoomIds: roomIds(settings.aftermathRoomIds),
      fireGif: firePath(settings.fireGif),
      alarmVolume: gain(settings.alarmVolume, .4),
      impactSound: soundPath(settings.impactSound),
      impactVolume: gain(settings.impactVolume, .5),
    };
  }
  if (asset === "hyperspace-jump") {
    return {
      kind: asset, durationMs: bounded(settings.countdownSeconds, 1, 10, 10) * 1000,
      showCountdown: settings.showCountdown !== false,
      cruiseSpeed: Number.isFinite(settings.cruiseSpeed) ? Math.min(6, Math.max(.25, settings.cruiseSpeed)) : 2.2,
      alarmVolume: gain(settings.alarmVolume, .4),
      countdownVoice: soundPath(settings.countdownVoice),
      voiceVolume: gain(settings.voiceVolume, .75),
      impactSound: soundPath(settings.impactSound),
      impactVolume: gain(settings.impactVolume, .56),
      keepAlarm: settings.keepAlarm === true,
    };
  }
  return null;
}

export function presentationFor(animations, boardId, now = Date.now()) {
  let winner;
  for (const animation of animations) {
    if (!animation?.suppressOthers || animation.boardId !== boardId || animation.fadeOutStartedAtEpochMs ||
        !(animation.startedAtEpochMs <= now) ||
        (!animation.hold && Number.isFinite(animation.durationMs) && now >= animation.startedAtEpochMs + animation.durationMs)) continue;
    if (!winner || (animation.cameraEventPriority ?? 0) > (winner.cameraEventPriority ?? 0)) winner = animation;
  }
  return winner;
}

export function sequenceAudio(animation, now) {
  const sequence = animation.effectSequence;
  if (!sequence || !Number.isFinite(animation.startedAtEpochMs)) return [animation];
  if (animation.fadeOutStartedAtEpochMs || animation.effectSoundsEnabled === false) return [];
  const base = animation.startedAtEpochMs;
  const sound = (key, path, volume, time, offset, duration) => ({
    id: `${animation.id}:${key}`, boardId: animation.boardId,
    soundAssetRef: path, soundVolume: volume, soundLoop: false,
    startedAtEpochMs: base + time, cameraEventInstance: true,
    sequenceCue: true, soundOffsetSec: offset, soundDurationSec: duration,
  });
  const result = [];
  if (sequence.kind === "ship-breakup") {
    result.push(animation);
    sequence.detonations.forEach((blast, index) => {
      if (sequence.impactSound) {
        result.push(sound(`impact-${index}`, sequence.impactSound, sequence.impactVolume * blast.gain, blast.time * 1000));
      }
    });
  } else {
    const jumpAt = base + sequence.durationMs;
    if (sequence.keepAlarm || now < jumpAt) {
      result.push({ ...animation, ...(sequence.keepAlarm ? {} : { soundEndAtEpochMs: jumpAt }) });
    }
    const start = sequence.durationMs / 1000;
    for (let second = 0; second <= start; second++) {
      if (sequence.countdownVoice) {
        result.push(sound(`voice-${second}`, sequence.countdownVoice, sequence.voiceVolume, second * 1000, start - second, .9));
      }
    }
    if (sequence.impactSound) {
      result.push(sound("jump", sequence.impactSound, sequence.impactVolume, sequence.durationMs));
    }
  }
  return result;
}

if (typeof window !== "undefined") window.TT_BEAMER_EFFECT_SEQUENCE = { makeEffectSequence, presentationFor };
