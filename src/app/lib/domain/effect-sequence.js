// Configuration and timing shared by the authoritative server and the output.
const bounded = (value, min, max, fallback) => Number.isInteger(value)
  ? Math.max(min, Math.min(max, value)) : fallback;
const gain = (value, fallback) => Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback;
const soundPath = value => typeof value === "string" && /^\/resources\/sounds\/[^/]+\.(mp3|wav|ogg|m4a)$/i.test(value)
  ? value : null;
const firePath = value => typeof value === "string" && !value.split("/").includes("..")
  && /^\/resources\/animations\/(?:[^/]+\/)*[^/]+\.gif$/i.test(value) ? value : undefined;
const ids = value => Array.isArray(value)
  ? [...new Set(value.filter(id => typeof id === "string" && id.length <= 80))].slice(0, 64) : [];
const clamp01 = value => Math.max(0, Math.min(1, value));
const numeric = (value, min, max, fallback) => Number.isFinite(value)
  ? Math.max(min, Math.min(max, value)) : fallback;

function hashUnit(seed, key) {
  let hash = seed | 0;
  for (const char of String(key)) hash = Math.imul(hash ^ char.charCodeAt(0), 0x45d9f3b);
  hash = Math.imul(hash ^ (hash >>> 16), 0x45d9f3b);
  return ((hash ^ (hash >>> 16)) >>> 0) / 4294967296;
}

function presentationSettings(settings, seed) {
  return {
    seed,
    keepOutside: settings.keepOutside === true,
    retainAnimationIds: ids(settings.retainAnimationIds),
    audioLeadMs: bounded(settings.audioLeadMs, 0, 3000, 1100),
    audioOffsetMs: bounded(settings.audioOffsetMs, -450, 450, 0),
    fadeWindowMs: bounded(settings.fadeWindowMs, 0, 15000, 0),
    roomFadeMs: bounded(settings.roomFadeMs, 0, 3000, 0),
    powerFlicker: settings.powerFlicker === true,
  };
}

export function makeEffectSequence(settings, asset, random = Math.random) {
  if (!settings || typeof settings !== "object") return null;
  const presentation = presentationSettings(settings, Math.floor(random() * 4294967296));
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
          gain: i === 0 ? 1 : .65 / (size - 1) ** .64,
        });
      }
    }
    return {
      kind: asset, durationMs, detonations: detonations.sort((a, b) => a.time - b.time),
      ...presentation,
      explosionRoomIds: ids(settings.explosionRoomIds),
      aftermathRoomIds: ids(settings.aftermathRoomIds),
      fireGif: firePath(settings.fireGif),
      alarmVolume: gain(settings.alarmVolume, .4),
      impactSound: soundPath(settings.impactSound),
      alternateImpactSound: soundPath(settings.alternateImpactSound),
      hullSound: soundPath(settings.hullSound),
      hullVolume: gain(settings.hullVolume, .34),
      impactVolume: gain(settings.impactVolume, .5),
      keepAlarm: settings.keepAlarm === true,
    };
  }
  if (asset === "hyperspace-jump") {
    const durationMs = bounded(settings.countdownSeconds, 1, 10, 10) * 1000;
    const earlyInterval = bounded(settings.earlyPulseMs, 800, 7000, 3000);
    const lateInterval = bounded(settings.latePulseMs, 160, earlyInterval, 260);
    const pulseDirection = settings.pulseDirection === "left-to-right" ? -1 : 1;
    const earlyTravel = bounded(settings.earlyTravelMs, 300, 1600, 950);
    const lateTravel = bounded(settings.lateTravelMs, 140, earlyTravel, 280);
    const chargePulses = [];
    let ms = earlyInterval * (.28 + random() * .24);
    while (ms < durationMs - 200) {
      const progress = ms / durationMs;
      chargePulses.push({ time: ms / 1000, strength: .32 + .46 * progress,
        direction: pulseDirection, travelSeconds: (earlyTravel + (lateTravel - earlyTravel) * progress) / 1000 });
      ms += earlyInterval + (lateInterval - earlyInterval) * (1 - (1 - progress) ** 2);
    }
    return {
      kind: asset, durationMs, ...presentation, chargePulses, pulseDirection, jumpPulseTravelSec: lateTravel / 1000,
      cruisePulseMs: bounded(settings.cruisePulseMs, 500, 10000, 1000),
      outsideSpeed: numeric(settings.outsideSpeed, 1, 4, 1),
      outsideIntensity: numeric(settings.outsideIntensity, 1, 2.5, 1),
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

export function presentationFor(animations, boardId, now = Date.now(), matches = animation => animation.suppressOthers) {
  let winner;
  for (const animation of animations) {
    if (!animation || !matches(animation) || animation.boardId !== boardId || animation.fadeOutStartedAtEpochMs ||
        !(animation.startedAtEpochMs <= now) ||
        (!animation.hold && Number.isFinite(animation.durationMs) && now >= animation.startedAtEpochMs + animation.durationMs)) continue;
    if (!winner || (animation.cameraEventPriority ?? 0) > (winner.cameraEventPriority ?? 0)) winner = animation;
  }
  return winner;
}

// All members of a room use the same power state on every renderer.
export function powerLevel(sequence, ageMs, roomId) {
  if (!sequence || (!sequence.fadeWindowMs && !sequence.roomFadeMs)) return 0;
  const order = roomId == null ? .08 : hashUnit(sequence.seed, roomId);
  const delay = order * sequence.fadeWindowMs;
  const elapsed = ageMs - delay;
  if (elapsed < -460) return 1;
  const progress = clamp01(elapsed / Math.max(1, sequence.roomFadeMs));
  const fading = 1 - progress * progress * (3 - 2 * progress);
  if (!sequence.powerFlicker || ageMs < 0 || !fading) return fading;
  const tick = Math.floor(elapsed / 90);
  const jitter = hashUnit(sequence.seed, `${roomId}/${tick}`);
  const loss = jitter < .26 ? .24 + .38 * jitter : .76 + .24 * jitter;
  return fading * loss;
}

export function powerFadeEnd(sequence) {
  return (sequence?.fadeWindowMs ?? 0) + (sequence?.roomFadeMs ?? 0);
}

export function retainsAnimation(presentation, animation) {
  return animation?.scope === "global" && animation.boardId === presentation?.boardId
    && presentation.effectSequence?.retainAnimationIds?.includes(animation.type);
}

export function effectStartTime(sequence, now, requestedAt, soundEnabled) {
  return Math.max(requestedAt ?? now, now + (soundEnabled ? sequence?.audioLeadMs ?? 0 : 0));
}

export function effectSoundPaths(definition) {
  const sequence = definition?.sequence ?? definition?.effectSequence;
  return [definition?.soundAssetRef, sequence?.countdownVoice, sequence?.impactSound,
    sequence?.alternateImpactSound, sequence?.hullSound].map(soundPath).filter(Boolean);
}

export function cruisePulses(sequence, age) {
  const start = sequence.durationMs / 1000;
  if (age < start || !sequence.cruisePulseMs) return [];
  const interval = sequence.cruisePulseMs / 1000;
  const segment = Math.floor((age - start) / interval);
  return [segment - 1, segment].filter(index => index >= 0).map(index => ({
    time: start + (index + .2 + .62 * hashUnit(sequence.seed, `wave/${index}`)) * interval,
    strength: .47 + .33 * hashUnit(sequence.seed, index),
    direction: sequence.pulseDirection ?? 1,
    travelSeconds: sequence.jumpPulseTravelSec,
  }));
}

export function outsideBoost(presentation, now = Date.now()) {
  const sequence = presentation?.effectSequence;
  if (sequence?.kind !== "hyperspace-jump" || !sequence.keepOutside) return { speed: 1, intensity: 1 };
  const charge = clamp01((now - presentation.startedAtEpochMs) / sequence.durationMs);
  return {
    speed: 1 + ((sequence.outsideSpeed ?? 1) - 1) * charge ** 2,
    intensity: 1 + ((sequence.outsideIntensity ?? 1) - 1) * charge ** 2,
  };
}

export function sequenceAudio(animation, now) {
  const sequence = animation.effectSequence;
  if (!sequence || !Number.isFinite(animation.startedAtEpochMs)) return [animation];
  if (animation.fadeOutStartedAtEpochMs || animation.effectSoundsEnabled === false) return [];
  const base = animation.startedAtEpochMs;
  const audioOffsetMs = sequence.audioOffsetMs ?? 0;
  const mainAlarm = endAt => ({ ...animation, soundStartAtEpochMs: base + audioOffsetMs,
    ...(sequence.keepAlarm ? {} : { soundEndAtEpochMs: endAt + audioOffsetMs }) });
  const sound = (key, path, volume, time, offset, duration, endAt) => ({
    id: `${animation.id}:${key}`, boardId: animation.boardId,
    soundAssetRef: path, soundVolume: volume, soundLoop: false,
    startedAtEpochMs: base + time, cameraEventInstance: true,
    soundStartAtEpochMs: base + time + audioOffsetMs,
    sequenceCue: true, soundOffsetSec: offset, soundDurationSec: duration,
    soundEndAtEpochMs: endAt === undefined ? undefined : endAt + audioOffsetMs,
  });
  const result = [];
  if (sequence.kind === "ship-breakup") {
    const end = base + sequence.durationMs;
    if (sequence.keepAlarm || now < end + audioOffsetMs) {
      result.push(mainAlarm(end));
    }
    if (sequence.hullSound) {
      result.push(sound("hull", sequence.hullSound, sequence.hullVolume, 0, undefined, undefined, end));
    }
    sequence.detonations.forEach((blast, index) => {
      const path = index % 2 === 1 && sequence.alternateImpactSound ? sequence.alternateImpactSound : sequence.impactSound;
      if (path) {
        result.push(sound(`impact-${index}`, path, sequence.impactVolume * blast.gain,
          blast.time * 1000, undefined, undefined, end));
      }
    });
  } else {
    const jumpAt = base + sequence.durationMs;
    if (sequence.keepAlarm || now < jumpAt + audioOffsetMs) {
      result.push(mainAlarm(jumpAt));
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

if (typeof window !== "undefined") window.TT_BEAMER_EFFECT_SEQUENCE = {
  makeEffectSequence, presentationFor, powerLevel, powerFadeEnd, retainsAnimation, cruisePulses, outsideBoost,
};
