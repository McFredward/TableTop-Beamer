// Configuration and timing shared by the authoritative server and the output.
const bounded = (value, min, max, fallback) => Number.isInteger(value)
  ? Math.max(min, Math.min(max, value)) : fallback;
const gain = (value, fallback) => Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback;
const soundPath = value => typeof value === "string" && !value.split("/").includes("..")
  && /^\/resources\/sounds\/(?:[^/?#\\]+\/)*[^/?#\\]+\.(mp3|wav|ogg|m4a)$/i.test(value)
  ? value : null;
const firePath = value => typeof value === "string" && !value.split("/").includes("..")
  && /^\/resources\/animations\/(?:[^/]+\/)*[^/]+\.gif$/i.test(value) ? value : undefined;
const ids = value => Array.isArray(value)
  ? [...new Set(value.filter(id => typeof id === "string" && id.length <= 80))].slice(0, 64) : [];
const lightLevels = (value, roomIds = ids(Object.keys(value ?? {}))) =>
  Object.fromEntries(roomIds.filter(id => Number.isFinite(value?.[id])).map(id => [id, gain(value[id], 1)]));
const clamp01 = value => Math.max(0, Math.min(1, value));
const smooth01 = value => {
  const t = clamp01(value);
  return t * t * (3 - 2 * t);
};
const numeric = (value, min, max, fallback) => Number.isFinite(value)
  ? Math.max(min, Math.min(max, value)) : fallback;

export function varySoundPlaybackRate(variation, random = Math.random) {
  const amount = numeric(variation, 0, .20, 0);
  return amount > 0 ? 1 + (random() * 2 - 1) * amount : 1;
}

const detonationStyles = [
  { id: "shockwave", name: "Pressure wave" },
  { id: "rupture", name: "Hull rupture", soundKey: "ruptureSound" },
  { id: "electrical", name: "Electrical burst", soundKey: "electricalSound" },
  { id: "cascade", name: "Chain reaction", soundKey: "cascadeSound" },
];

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
    retainRoomAnimationIds: ids(settings.retainRoomAnimationIds),
    audioLeadMs: bounded(settings.audioLeadMs, 0, 3000, 1100),
    audioOffsetMs: bounded(settings.audioOffsetMs, -450, 450, 0),
    fadeWindowMs: bounded(settings.fadeWindowMs, 0, 15000, 0),
    roomFadeMs: bounded(settings.roomFadeMs, 0, 3000, 0),
    powerFlicker: settings.powerFlicker === true,
  };
}

function shutdownSettings(settings) {
  return {
    ...(Array.isArray(settings.powerLightAnimationIds) && { powerLightAnimationIds: ids(settings.powerLightAnimationIds) }),
    ...(settings.staggerPowerByRoom === true && { staggerPowerByRoom: true }),
    powerLossSound: soundPath(settings.powerLossSound),
    powerLossVolume: gain(settings.powerLossVolume, .45),
    powerLossMinSpacingMs: bounded(settings.powerLossMinSpacingMs, 0, 4000, 0),
  };
}

export function jumpAbortSettings(settings) {
  const abort = settings?.jumpAbort;
  if (typeof abort?.jumpAnimationId !== "string" || !/^[\w.-]{1,80}$/.test(abort.jumpAnimationId)) return null;
  return {
    jumpAnimationId: abort.jumpAnimationId,
    roundValue: Number.isInteger(abort.roundValue) && abort.roundValue >= 0 && abort.roundValue <= 15
      ? abort.roundValue : null,
    collapseMs: bounded(abort.collapseMs, 600, 60000, 1750),
    audioFadeMs: bounded(abort.audioFadeMs, 100, 2500, 900),
    voice: soundPath(abort.voice),
    voiceWindowMs: bounded(abort.voiceWindowMs, 500, 20000, 4800),
    continueWithBreakupVoice: abort.continueWithBreakupVoice !== false,
  };
}

export function makeJumpAbortTransition(sequence, jump, fallback, now, startedAt) {
  if (!sequence?.jumpAbort) return null;
  const warp = jump?.effectSequence ?? makeEffectSequence(fallback?.sequence ?? {}, "hyperspace-jump");
  const wasRunning = jump?.startedAtEpochMs <= now;
  const elapsed = wasRunning ? now - jump.startedAtEpochMs : 0;
  const intensity = numeric(Number(fallback?.intensity ?? jump?.intensity ?? 1), .2, 1.5, .7);
  const opacity = numeric(Number(jump?.opacity ?? fallback?.opacity ?? 1), 0, 1, 1);
  const nominalBrightness = intensity * opacity;
  return {
    leadMs: Math.max(0, startedAt - now),
    elapsed, wasRunning, warp, sourceId: jump?.id,
    wasSuppressing: wasRunning && jump.suppressOthers === true && !jump.fadeOutStartedAtEpochMs,
    brightness: wasRunning ? clamp01(nominalBrightness * jumpVisualFade(jump, now)) : 0,
    nominalBrightness: clamp01(nominalBrightness),
  };
}

export function jumpVisualFade(jump, now) {
  if (!jump.fadeEnabled) return 1;
  const duration = jump.hold ? Infinity : jump.durationMs ?? Infinity;
  const fadeMs = numeric(jump.fadeDurationMs, 100, 5000, 800);
  const edge = Math.min(fadeMs, duration / 2);
  const stoppedAt = jump.fadeOutStartedAtEpochMs > 0 ? Math.min(jump.fadeOutStartedAtEpochMs, now) : now;
  const initial = smooth01((stoppedAt - jump.startedAtEpochMs) / edge);
  const release = 1 - smooth01((now - stoppedAt) / fadeMs);
  return Math.min(initial * release, smooth01((jump.startedAtEpochMs + duration - now) / edge));
}

export function jumpAbortFrame(sequence, ageMs) {
  const jump = sequence?.abortedJump;
  if (!jump?.warp) return null;
  const durationMs = Math.min(sequence.jumpAbort.collapseMs, sequence.durationMs + jump.leadMs);
  const progress = clamp01((ageMs + jump.leadMs) / durationMs);
  const elapsedMs = durationMs * progress;
  // Integrate the deceleration from full speed down to a residual drift.
  const motionMs = elapsedMs * (.09 + .91 * (1 - 1.5 * progress + progress ** 2 - .25 * progress ** 3));
  return {
    durationMs, elapsedMs, progress, handoff: jumpAbortHandoff(sequence, ageMs),
    wasRunning: jump.wasRunning, startAge: jump.elapsed / 1000, age: (jump.elapsed + motionMs) / 1000,
  };
}

function jumpAbortHandoff(sequence, ageMs) {
  const duration = Math.min(1200, sequence.jumpAbort.collapseMs * .45);
  return smooth01((ageMs + sequence.abortedJump.leadMs) / duration);
}

function sparkBursts(settings, seed, durationMs) {
  const rooms = ids(settings.sparkRoomIds);
  const corridors = ids(settings.sparkCorridorIds);
  const count = bounded(settings.sparkBurstCount, 0, 40, 0);
  const span = (durationMs / 1000 - 1.6) / Math.max(1, count);
  const locations = [rooms, corridors].filter(group => group.length);
  if (!locations.length) return [];
  return Array.from({ length: count }, (_, index) => {
    const group = locations[index % locations.length];
    const pick = hashUnit(seed, `spark-location/${index}`);
    return {
      roomId: group[Math.floor(pick * group.length)],
      time: .78 + (index + .18 + .62 * hashUnit(seed, `spark-time/${index}`)) * span,
      duration: .26 + .38 * hashUnit(seed, `spark-duration/${index}`),
      seed: hashUnit(seed, `spark-draw/${index}`) * 1000,
    };
  });
}

export function shipAfterSparks(sequence, age) {
  const { afterSparkRoomIds, afterSparkIntervalMs, seed } = sequence;
  const end = sequence.durationMs / 1000;
  if (!afterSparkRoomIds?.length || !afterSparkIntervalMs || age < end) return [];
  const interval = afterSparkIntervalMs / 1000;
  const current = Math.floor((age - end) / interval);
  return [current - 1, current].flatMap(index => {
    if (index < 0) return [];
    const time = end + interval * (index + .18 + .67 * hashUnit(seed, `after-spark-time/${index}`));
    const duration = .27 + .34 * hashUnit(seed, `after-spark-duration/${index}`);
    if (age < time || age >= time + duration) return [];
    const room = hashUnit(seed, `after-spark-room/${index}`);
    return [{ time, duration, roomId: afterSparkRoomIds[Math.floor(room * afterSparkRoomIds.length)],
      seed: hashUnit(seed, `after-spark-draw/${index}`) * 1000 }];
  });
}

export function makeEffectSequence(settings, asset, random = Math.random) {
  if (!settings || typeof settings !== "object") return null;
  const presentation = presentationSettings(settings, Math.floor(random() * 4294967296));
  if (asset === "power-outage" && Array.isArray(settings.powerLightAnimationIds)) {
    return { kind: asset, ...presentation, ...shutdownSettings(settings) };
  }
  if (asset === "warning-beacons") {
    const beaconRoomIds = ids(settings.beaconRoomIds);
    const beaconColorsByRoom = Object.fromEntries(beaconRoomIds.flatMap(id => {
      const color = settings.beaconColorsByRoom?.[id];
      return typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color) ? [[id, color]] : [];
    }));
    return {
      kind: asset, ...presentation,
      beaconRoomIds, beaconColorsByRoom,
      beaconBeamOnlyRoomIds: ids(settings.beaconBeamOnlyRoomIds).filter(id => beaconRoomIds.includes(id)),
      beaconIntensityByRoom: lightLevels(settings.beaconIntensityByRoom, beaconRoomIds),
      beaconRadius: numeric(settings.beaconRadius, .03, .3, .11),
      beaconBeamWidth: numeric(settings.beaconBeamWidth, 10, 100, 41),
      alarmVolume: gain(settings.alarmVolume, .45),
      introVoice: soundPath(settings.introVoice),
      announcementDelayMs: bounded(settings.announcementDelayMs, 0, 10000, 950),
      voiceVolume: gain(settings.voiceVolume, .95),
    };
  }
  if (asset === "ship-breakup") {
    const durationMs = bounded(settings.durationMs, 4000, 60000, 18000);
    const flashGroups = Array.isArray(settings.flashGroups) ? settings.flashGroups.flatMap(group => {
      const roomIds = ids(group?.roomIds);
      return roomIds.length ? [{ roomIds }] : [];
    }) : [];
    const count = bounded(settings.detonationCount, 1, 36, 16);
    const parallel = bounded(settings.maxParallel, 1, Math.min(4, count), Math.min(3, count));
    const waves = Math.ceil(count / ((parallel + 1) / 2));
    const styles = ids(settings.detonationStyles)
      .filter(id => detonationStyles.some(style => style.id === id));
    const variation = gain(settings.detonationVariation, .8);
    const styleSounds = Object.fromEntries(detonationStyles.filter(style => style.soundKey)
      .map(style => [style.id, soundPath(settings[style.soundKey])]));
    const detonations = [];
    let styleBag = [];
    let previousStyle;
    let previousWaveAt = null;
    for (let wave = 0; wave < waves; wave++) {
      const remaining = count - detonations.length;
      const minimum = Math.max(1, remaining - (waves - wave - 1) * parallel);
      const maximum = Math.min(parallel, remaining - (waves - wave - 1));
      const size = minimum + Math.floor(random() * (maximum - minimum + 1));
      const span = (durationMs - 2000) / waves;
      const rawAt = 750 + (wave + random() * .36) * span;
      const at = previousWaveAt === null ? rawAt : Math.min(rawAt, previousWaveAt + span * 1.15);
      previousWaveAt = at;
      for (let i = 0; i < size; i++) {
        const cue = {
          time: (at + random() * Math.min(210, span * .32)) / 1000,
          x: .09 + random() * .82, y: .12 + random() * .76,
          strength: .68 + random() * .46 + .12 * wave / waves,
          gain: i === 0 ? 1 : .65 / (size - 1) ** .64,
          ...(flashGroups.length && { wave }),
        };
        if (styles.length) {
          if (!styleBag.length) {
            styleBag = styles.map(id => ({ id, order: random() })).sort((a, b) => a.order - b.order).map(style => style.id);
            if (styleBag.length > 1 && styleBag.at(-1) === previousStyle) {
              [styleBag[0], styleBag[styleBag.length - 1]] = [styleBag.at(-1), styleBag[0]];
            }
          }
          cue.style = previousStyle = styleBag.pop();
          cue.rotation = random() * 2 * Math.PI;
          cue.size = 1 + (random() * 1.4 - .6) * variation;
          cue.brightness = 1 + (random() * .95 - .42) * variation;
          cue.duration = 1.05 + (random() * .9 - .35) * variation;
          cue.soundRate = 1 + (random() * .28 - .14) * variation;
        }
        detonations.push(cue);
      }
    }
    detonations.sort((a, b) => a.time - b.time);
    const crackSound = soundPath(settings.crackSound);
    const crackCount = bounded(settings.crackCount, 0, 12, 0);
    const accented = crackSound ? Math.min(crackCount, count) : 0;
    for (let index = 0; index < accented; index++) {
      const start = Math.floor(index * count / accented);
      const end = Math.floor((index + 1) * count / accented);
      const pick = hashUnit(presentation.seed, `blast-crack/${index}`);
      detonations[start + Math.floor(pick * (end - start))].crack = true;
    }

    const breakupVoiceWindowMs = bounded(settings.breakupVoiceWindowMs, 800, 20000, 6400);
    const afterSparkIntervalMs = settings.afterSparkIntervalMs > 0 ? bounded(settings.afterSparkIntervalMs, 800, 30000, 0) : 0;
    const sparkLocations = [...new Set([...ids(settings.sparkRoomIds), ...ids(settings.sparkCorridorIds)])];
    return {
      kind: asset, durationMs, detonations,
      ...presentation,
      sparkBursts: sparkBursts(settings, presentation.seed, durationMs),
      sparkIntensity: gain(settings.sparkIntensity, .8),
      ...(afterSparkIntervalMs && { afterSparkIntervalMs, afterSparkIntensity: gain(settings.afterSparkIntensity, .63),
        afterSparkRoomIds: sparkLocations.length ? sparkLocations : ids(settings.aftermathRoomIds) }),
      ...(flashGroups.length && { flashGroups, intruderAlertIntensity: gain(settings.intruderAlertIntensity, 0) }),
      ...shutdownSettings(settings),
      warningBeaconAnimationId: ids([settings.warningBeaconAnimationId])[0],
      warningBeaconIntensityByRoom: lightLevels(settings.warningBeaconIntensityByRoom),
      crackSound,
      crackVolume: gain(settings.crackVolume, .8),
      explosionRoomIds: ids(settings.explosionRoomIds),
      aftermathRoomIds: ids(settings.aftermathRoomIds),
      fireSpreadMs: bounded(settings.fireSpreadMs, 500, Math.min(8000, durationMs - 1200),
        Math.min(3000, durationMs - 1200)),
      fireGif: firePath(settings.fireGif),
      ...(typeof settings.fireAmbienceAnimationId === "string" && settings.fireAmbienceAnimationId.length <= 80 &&
        { fireAmbienceAnimationId: settings.fireAmbienceAnimationId }),
      alarmVolume: gain(settings.alarmVolume, .4),
      impactSound: soundPath(settings.impactSound),
      alternateImpactSound: soundPath(settings.alternateImpactSound),
      styleSounds,
      hullSound: soundPath(settings.hullSound),
      hullVolume: gain(settings.hullVolume, .34),
      breakupVoice: soundPath(settings.breakupVoice),
      jumpAbort: jumpAbortSettings(settings),
      breakupVoiceWindowMs,
      breakupMixMs: bounded(settings.breakupMixMs, 0, breakupVoiceWindowMs, breakupVoiceWindowMs),
      voiceVolume: gain(settings.voiceVolume, .9),
      impactVolume: gain(settings.impactVolume, .5),
      keepAlarm: settings.keepAlarm === true,
    };
  }
  if (asset === "hyperspace-jump") {
    const countdownMs = bounded(settings.countdownSeconds, 1, 10, 10) * 1000;
    const introVoice = soundPath(settings.introVoice);
    const countdownStartMs = introVoice ? bounded(settings.introDurationMs, 500, 8000, 3200) : 0;
    const durationMs = countdownStartMs + countdownMs;
    const earlyInterval = bounded(settings.earlyPulseMs, 800, 7000, 3000);
    const lateInterval = bounded(settings.latePulseMs, 160, earlyInterval, 260);
    const pulseDirection = settings.pulseDirection === "left-to-right" ? -1 : 1;
    const earlyTravel = bounded(settings.earlyTravelMs, 300, 1600, 950);
    const lateTravel = bounded(settings.lateTravelMs, 140, earlyTravel, 280);
    const chargePulses = [];
    let ms = earlyInterval * (.28 + random() * .24);
    while (ms < countdownMs - 200) {
      const progress = ms / countdownMs;
      chargePulses.push({ time: (countdownStartMs + ms) / 1000, strength: .32 + .46 * progress,
        direction: pulseDirection, travelSeconds: (earlyTravel + (lateTravel - earlyTravel) * progress) / 1000 });
      ms += earlyInterval + (lateInterval - earlyInterval) * (1 - (1 - progress) ** 2);
    }
    return {
      kind: asset, durationMs, countdownStartMs, countdownMs, ...presentation, chargePulses,
      pulseDirection, jumpPulseTravelSec: lateTravel / 1000,
      cruisePulseMs: bounded(settings.cruisePulseMs, 500, 10000, 1000),
      outsideSpeed: numeric(settings.outsideSpeed, 1, 4, 1),
      outsideIntensity: numeric(settings.outsideIntensity, 1, 2.5, 1),
      showCountdown: settings.showCountdown !== false,
      cruiseSpeed: Number.isFinite(settings.cruiseSpeed) ? Math.min(6, Math.max(.25, settings.cruiseSpeed)) : 2.2,
      alarmVolume: gain(settings.alarmVolume, .4),
      introVoice,
      countdownVoice: soundPath(settings.countdownVoice),
      jumpVoice: soundPath(settings.jumpVoice),
      voiceVolume: gain(settings.voiceVolume, .75),
      lightRoomIds: ids(settings.lightRoomIds),
      lightFlickerAmount: gain(settings.lightFlickerAmount, 0),
      hullGlow: gain(settings.hullGlow, 0),
      hullPulseHz: numeric(settings.hullPulseHz, .2, 3, .50),
      jumpVoiceWindowMs: bounded(settings.jumpVoiceWindowMs, 500, 7000, 2200),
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
        !(animation.startedAtEpochMs - (animation.effectSequence?.abortedJump?.leadMs ?? 0) <= now) ||
        (!animation.hold && Number.isFinite(animation.durationMs) && now >= animation.startedAtEpochMs + animation.durationMs)) continue;
    if (!winner || (animation.cameraEventPriority ?? 0) > (winner.cameraEventPriority ?? 0)) winner = animation;
  }
  return winner;
}

export function releasingPresentationFor(animations, boardId, now = Date.now(), matches = animation => animation.suppressOthers) {
  let winner;
  for (const animation of animations) {
    if (!animation || !matches(animation) || animation.boardId !== boardId || !animation.fadeEnabled) continue;
    const fadeStart = Number(animation.fadeOutStartedAtEpochMs);
    if (!Number.isFinite(fadeStart) || fadeStart <= 0 || fadeStart > now) continue;
    const fadeDuration = numeric(animation.fadeDurationMs, 100, 5000, 800);
    if (now >= fadeStart + fadeDuration) continue;
    if (!winner || (animation.cameraEventPriority ?? 0) > (winner.cameraEventPriority ?? 0)) winner = animation;
  }
  return winner;
}

export function presentationReleaseLevel(releasing, animation, now, roomId) {
  if (!releasing || !animation || animation.id === releasing.id) return 1;
  const fadeStart = Number(releasing.fadeOutStartedAtEpochMs);
  if (!Number.isFinite(fadeStart) || fadeStart <= 0) return 1;
  const fadeDuration = numeric(releasing.fadeDurationMs, 100, 5000, 800);
  const progress = smooth01((now - fadeStart) / fadeDuration);
  if (progress >= 1) return 1;
  const startAgeMs = fadeStart - (releasing.startedAtEpochMs ?? fadeStart);
  const startLevel = presentationPowerLevel(releasing, animation, startAgeMs, roomId);
  return startLevel + (1 - startLevel) * progress;
}

// All members of a room use the same power state on every renderer.
export function powerLevel(sequence, ageMs, roomId) {
  if (!sequence || (!sequence.fadeWindowMs && !sequence.roomFadeMs)) return 0;
  const delay = powerRoomDelay(sequence, roomId);
  const elapsed = ageMs - delay;
  if (elapsed < (sequence.staggerPowerByRoom ? 0 : -460)) return 1;
  const progress = clamp01(elapsed / Math.max(1, sequence.roomFadeMs));
  const fading = 1 - progress * progress * (3 - 2 * progress);
  if (!sequence.powerFlicker || ageMs < 0 || !fading) return fading;
  const tick = Math.floor(elapsed / 90);
  const jitter = hashUnit(sequence.seed, `${roomId}/${tick}`);
  const loss = jitter < .26 ? .24 + .38 * jitter : .76 + .24 * jitter;
  return fading * loss;
}

function powerRoomDelay(sequence, roomId) {
  const offset = sequence.powerRoomOffsetsMs?.[roomId];
  if (Number.isFinite(offset)) return offset;
  return (roomId == null ? .08 : hashUnit(sequence.seed, roomId)) * sequence.fadeWindowMs;
}

export function roomOutageLevel(outage, animation, ageMs, roomId, blend) {
  const sequence = outage?.effectSequence;
  if (!roomId || !sequence?.powerLightAnimationIds?.includes(animation.type)) return 1;
  const level = sequence.litRoomIds?.includes(roomId) ? powerLevel(sequence, ageMs, roomId) : 0;
  return 1 + (level - 1) * blend;
}

export function powerFadeEnd(sequence) {
  return (sequence?.fadeWindowMs ?? 0) + (sequence?.roomFadeMs ?? 0);
}

export function retainsAnimation(presentation, animation) {
  if (!presentation || !animation || animation.boardId !== presentation.boardId) return false;
  const sequence = presentation.effectSequence;
  return animation.scope === "global" ? Boolean(sequence?.retainAnimationIds?.includes(animation.type))
    : (animation.scope === "room" || animation.scope === "cluster") &&
      Boolean(sequence?.retainRoomAnimationIds?.includes(animation.type));
}

export function presentationPowerLevel(presentation, animation, ageMs, roomId) {
  if (!presentation || animation.id === presentation.id) return 1;
  const sequence = presentation.effectSequence;
  if (roomId && sequence?.litRoomIds && sequence.powerLightAnimationIds?.includes(animation.type) &&
      !sequence.litRoomIds.includes(roomId)) return 0;
  const retained = retainsAnimation(presentation, animation);
  const level = retained ? 1 : powerLevel(sequence, ageMs, roomId);
  const jump = sequence?.abortedJump;
  if (!jump) return level;
  const handoff = jumpAbortHandoff(sequence, ageMs);
  if (!(jump.wasSuppressing ?? jump.wasRunning)) return 1 + (level - 1) * handoff;
  const wasRetained = retainsAnimation({ boardId: presentation.boardId, effectSequence: jump.warp }, animation);
  const previous = wasRetained ? 1 : powerLevel(jump.warp, jump.elapsed, roomId);
  const target = retained ? 1 : Math.min(previous, level);
  return previous + (target - previous) * handoff;
}

export function capturePowerLights(sequence, boardId, animations, now) {
  if (!sequence?.powerLightAnimationIds) return sequence;
  const isOn = (animation, delay = 0) => {
    const elapsed = now - animation.startedAtEpochMs - delay;
    return elapsed >= 0 && (animation.hold || !Number.isFinite(animation.durationMs) || elapsed < animation.durationMs) &&
      (animation.opacity ?? 1) > 0 && (animation.intensity ?? 1) > 0 &&
      (!animation.fadeOutStartedAtEpochMs ||
        now - animation.fadeOutStartedAtEpochMs < (animation.fadeDurationMs ?? 800));
  };
  const candidates = animations.filter(animation => animation?.boardId === boardId &&
    sequence.powerLightAnimationIds.includes(animation.type));
  const linkedRooms = new Map();
  const litRooms = new Set();
  for (const animation of candidates) {
    if (animation.scope !== "room" || typeof animation.roomId !== "string") continue;
    if (animation.parentClusterRunId) {
      if (!linkedRooms.has(animation.parentClusterRunId)) linkedRooms.set(animation.parentClusterRunId, new Set());
      linkedRooms.get(animation.parentClusterRunId).add(animation.roomId);
    }
    if (isOn(animation)) litRooms.add(animation.roomId);
  }
  for (const animation of candidates) {
    if (animation.scope !== "cluster") continue;
    for (const roomId of animation.memberRoomIds ?? []) {
      if (!linkedRooms.get(animation.id)?.has(roomId) &&
          isOn(animation, Math.max(0, Number(animation.memberStartDelays?.[roomId]) || 0))) {
        litRooms.add(roomId);
      }
    }
  }
  const litRoomIds = [...litRooms];
  if (!sequence.staggerPowerByRoom) return { ...sequence, litRoomIds };
  const first = Math.min(340, sequence.fadeWindowMs * .12);
  const step = (sequence.fadeWindowMs - first) / Math.max(1, litRoomIds.length - 1);
  const ordered = litRoomIds.map(id => [id, hashUnit(sequence.seed, `shutdown/${id}`)])
    .sort((a, b) => a[1] - b[1]);
  const powerRoomOffsetsMs = Object.fromEntries(ordered.map(([id], index) => {
    const jitter = index > 0 && index < ordered.length - 1 ? .24 * (hashUnit(sequence.seed, `gap/${id}`) - .5) : 0;
    return [id, first + step * (index + jitter)];
  }));
  return { ...sequence, litRoomIds, powerRoomOffsetsMs };
}

export function effectStartTime(sequence, now, requestedAt, soundEnabled) {
  return Math.max(requestedAt ?? now, now + (soundEnabled ? sequence?.audioLeadMs ?? 0 : 0));
}

export function effectSoundPaths(definition) {
  const sequence = definition?.sequence ?? definition?.effectSequence;
  return [definition?.soundAssetRef, definition?.shutdownSoundAssetRef, definition?.clusterSoundAssetRef,
    definition?.clusterShutdownSoundAssetRef, sequence?.powerLossSound,
    sequence?.introVoice, sequence?.countdownVoice, sequence?.jumpVoice,
    sequence?.impactSound, sequence?.alternateImpactSound, sequence?.crackSound, sequence?.hullSound, sequence?.breakupVoice,
    sequence?.jumpAbort?.voice,
    ...detonationStyles.filter(style => style.soundKey)
      .map(style => sequence?.[style.soundKey] ?? sequence?.styleSounds?.[style.id])]
    .map(soundPath).filter(Boolean);
}

export function hyperspaceLightLevel(sequence, age, roomId, chargeAge = age) {
  const stagger = hashUnit(sequence.seed, roomId) * 1.7;
  const t = age + stagger;
  const cycle = Math.floor(t / 1.7);
  const phase = t % 1.7;
  const progress = clamp01(chargeAge * 1000 / sequence.durationMs);
  const dip = .52 - .33 * hashUnit(sequence.seed, `${roomId}/${cycle}`);
  if (phase >= dip + progress * .38) return 0;
  const envelope = clamp01(Math.min(phase * 11, (dip + progress * .38 - phase) * 8));
  const flutter = Math.sin(t * (17 + progress * 10)) ** 4;
  return sequence.lightFlickerAmount * envelope * (.25 + .75 * flutter);
}

export function shipFireStart(sequence, roomId, hitAt) {
  const stagger = hashUnit(sequence?.seed ?? 0, roomId);
  if (Number.isFinite(hitAt)) return hitAt + .18 + .34 * stagger;
  const end = sequence.durationMs / 1000;
  return end - .4 - (1 - stagger) * (sequence.fireSpreadMs ?? 3000) / 1000;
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
  const collapse = jumpAbortFrame(sequence, now - presentation?.startedAtEpochMs);
  if (collapse && sequence.keepOutside) {
    const jump = sequence.abortedJump;
    if (!jump.warp.keepOutside || !jump.wasRunning) return { speed: 1, intensity: 1 };
    const charge = clamp01(jump.elapsed / jump.warp.durationMs);
    const power = charge ** 2 * Math.sqrt(1 - smooth01(collapse.progress));
    return {
      speed: 1 + (jump.warp.outsideSpeed - 1) * power,
      intensity: 1 + (jump.warp.outsideIntensity - 1) * power,
    };
  }
  if (sequence?.kind !== "hyperspace-jump" || !sequence.keepOutside) return { speed: 1, intensity: 1 };
  const charge = clamp01((now - presentation.startedAtEpochMs) / sequence.durationMs);
  return {
    speed: 1 + ((sequence.outsideSpeed ?? 1) - 1) * charge ** 2,
    intensity: 1 + ((sequence.outsideIntensity ?? 1) - 1) * charge ** 2,
  };
}

export function sequenceAudio(animation) {
  if (animation.fadeOutStartedAtEpochMs > 0) return [];
  const sequence = animation.effectSequence;
  if (!sequence || !Number.isFinite(animation.startedAtEpochMs)) return [animation];
  if (animation.effectSoundsEnabled === false) return [];
  const base = animation.startedAtEpochMs;
  const audioOffsetMs = sequence.audioOffsetMs ?? 0;
  const end = base + (sequence.durationMs ?? animation.durationMs ?? Infinity);
  const source = { sequenceSourceId: animation.id, fadeDurationMs: animation.fadeDurationMs,
    sequenceEndAtEpochMs: !animation.hold && Number.isFinite(animation.durationMs) ? base + animation.durationMs : undefined };
  const mainAlarm = (endAt, delay = 0) => ({ ...animation, ...source,
    soundStartAtEpochMs: base + delay + audioOffsetMs,
    soundPhaseEndsAtEpochMs: sequence.keepAlarm ? undefined : endAt + audioOffsetMs });
  const sound = (key, path, volume, time, offset, duration, endAt) => ({
    id: `${animation.id}:${key}`, boardId: animation.boardId,
    soundAssetRef: path, soundVolume: volume, soundLoop: false,
    startedAtEpochMs: base + time, cameraEventInstance: true,
    soundStartAtEpochMs: base + time + audioOffsetMs,
    sequenceCue: true, soundOffsetSec: offset, soundDurationSec: duration,
    ...source,
    soundPhaseEndsAtEpochMs: endAt === undefined ? undefined : endAt + audioOffsetMs,
  });
  const voice = (...args) => ({ ...sound(...args), sequenceVoice: true });
  const result = [];
  const addPowerLoss = () => {
    const rooms = sequence.litRoomIds ?? [];
    if (!sequence.powerLossSound || !rooms.length || sequence.powerLossVolume <= 0) return;
    if (!sequence.staggerPowerByRoom) {
      result.push(sound("power-loss", sequence.powerLossSound, sequence.powerLossVolume,
        Math.min(...rooms.map(id => powerRoomDelay(sequence, id)))));
      return;
    }
    const times = rooms.map((id, index) => ({ id, index, at: powerRoomDelay(sequence, id) })).sort((a, b) => a.at - b.at);
    const spacing = sequence.powerLossMinSpacingMs ?? 0;
    const volume = sequence.powerLossVolume * (spacing > 0 ? 1 : Math.min(1, Math.sqrt(5 / rooms.length)));
    let last = -Infinity;
    for (const { id, index, at } of times) {
      if (at - last < spacing) continue;
      last = at;
      result.push({ ...sound(`power-loss-${index}`, sequence.powerLossSound, volume, at),
        soundPlaybackRate: .88 + hashUnit(sequence.seed, `power-audio/${id}`) * .27 });
    }
  };
  if (sequence.kind === "warning-beacons") {
    result.push(mainAlarm(end));
    if (sequence.introVoice && sequence.voiceVolume > 0) {
      result.push(voice("announcement", sequence.introVoice, sequence.voiceVolume, sequence.announcementDelayMs));
    }
  } else if (sequence.kind === "ship-breakup") {
    const abort = sequence.abortedJump;
    const abortVoice = abort ? sequence.jumpAbort.voice : null;
    const fadeInMs = abort ? sequence.jumpAbort.audioFadeMs ?? 900 : 0;
    const lead = abort?.leadMs ?? 0;
    const bedAt = -lead;
    const voiceAt = abort?.sourceId ? Math.max(0, fadeInMs / 2 - lead) : 0;
    const abortVoiceWindowMs = abortVoice ? sequence.jumpAbort.voiceWindowMs : 0;
    const breakupVoice = !abortVoice || sequence.jumpAbort.continueWithBreakupVoice ? sequence.breakupVoice : null;
    const breakupMixMs = sequence.breakupMixMs ?? sequence.breakupVoiceWindowMs;
    const mixMs = breakupVoice ? abortVoiceWindowMs + breakupMixMs : Math.min(abortVoiceWindowMs, breakupMixMs);
    const duckUntil = sequence.voiceVolume > 0 && mixMs > 0 ? base + audioOffsetMs + voiceAt + mixMs : undefined;
    result.push({ ...mainAlarm(end, bedAt), duckUntil, soundFadeInMs: fadeInMs });
    if (sequence.hullSound) {
      result.push({ ...sound("hull", sequence.hullSound, sequence.hullVolume, bedAt, undefined, undefined, end),
        duckUntil, soundFadeInMs: fadeInMs });
    }
    if (abortVoice) {
      result.push(voice("jump-abort", abortVoice, sequence.voiceVolume, voiceAt, 0, abortVoiceWindowMs / 1000, end));
    }
    if (breakupVoice) {
      result.push(voice("breakup-voice", breakupVoice, sequence.voiceVolume, voiceAt + abortVoiceWindowMs, 0,
        sequence.breakupVoiceWindowMs / 1000, end));
    }
    addPowerLoss();
    let standardBlast = Math.round(hashUnit(sequence.seed, "impact-alternate"));
    sequence.detonations.forEach((blast, index) => {
      const styleSound = sequence.styleSounds?.[blast.style];
      const variant = blast.style && !styleSound ? standardBlast++ % 2 : index % 2;
      const path = styleSound ?? (variant === 1 && sequence.alternateImpactSound
        ? sequence.alternateImpactSound : sequence.impactSound);
      if (path) {
        result.push({ ...sound(`impact-${index}`, path, sequence.impactVolume * blast.gain,
          blast.time * 1000, undefined, undefined, end), soundPlaybackRate: blast.soundRate, duckUntil });
      }
      if (blast.crack && sequence.crackSound && sequence.crackVolume > 0) {
        result.push({ ...sound(`crack-${index}`, sequence.crackSound, sequence.crackVolume * (.65 + .35 * blast.gain),
          blast.time * 1000, undefined, undefined, end), soundPlaybackRate: blast.soundRate, duckUntil });
      }
    });
  } else if (sequence.kind === "power-outage") {
    addPowerLoss();
  } else {
    const jumpAt = base + sequence.durationMs;
    const countdownStartMs = sequence.countdownStartMs ?? 0;
    if (sequence.introVoice) {
      result.push(voice("intro", sequence.introVoice, sequence.voiceVolume, 0, 0, countdownStartMs / 1000));
    }
    result.push(mainAlarm(jumpAt, countdownStartMs));
    const start = (sequence.countdownMs ?? sequence.durationMs) / 1000;
    const finalNumber = sequence.jumpVoice ? 1 : 0;
    for (let digit = start; sequence.countdownVoice && digit >= finalNumber; digit--) {
      result.push(voice(`voice-${start - digit}`, sequence.countdownVoice, sequence.voiceVolume,
        countdownStartMs + (start - digit) * 1000, digit, .9));
    }
    if (sequence.jumpVoice) {
      result.push(voice("jump-voice", sequence.jumpVoice, sequence.voiceVolume, sequence.durationMs, 0,
        sequence.jumpVoiceWindowMs / 1000));
    }
    if (sequence.impactSound) {
      result.push({ ...sound("jump", sequence.impactSound, sequence.impactVolume, sequence.durationMs),
        duckUntil: sequence.jumpVoice && sequence.voiceVolume > 0
          ? jumpAt + audioOffsetMs + sequence.jumpVoiceWindowMs : undefined });
    }
  }
  return result;
}

export function audioStopTransition(animation, release, now) {
  const start = animation.soundStartAtEpochMs ?? animation.startedAtEpochMs;
  if (release) {
    if (Number.isFinite(start) && start >= release.at) return undefined;
    return release.jumpAbort && animation.sequenceVoice
      ? { ...release, durationMs: release.durationMs / 2 } : release;
  }
  const naturalEnd = animation.sequenceEndAtEpochMs ??
    (!animation.hold && Number.isFinite(animation.durationMs) ? start + animation.durationMs : Infinity);
  if (now >= naturalEnd) return { finish: true };
  if (Number.isFinite(start) && start >= now) return undefined;
  return { at: now, durationMs: Math.max(100, Math.min(1200, animation.fadeDurationMs ?? 400)) };
}

if (typeof window !== "undefined") window.TT_BEAMER_EFFECT_SEQUENCE = {
  makeEffectSequence, presentationFor, releasingPresentationFor, presentationReleaseLevel, powerLevel, powerFadeEnd,
  retainsAnimation, cruisePulses, outsideBoost,
  detonationStyles, hyperspaceLightLevel, shipFireStart, jumpAbortFrame, jumpVisualFade, presentationPowerLevel,
  shipAfterSparks, roomOutageLevel, varySoundPlaybackRate,
};
