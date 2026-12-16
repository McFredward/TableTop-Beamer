import { shipFireStart } from "./effect-sequence.js";

const soundPathPattern = /^\/resources\/sounds\/(?:[^/?#%\\]+\/)*[^/?#%\\]+\.(mp3|wav|ogg|m4a)$/i;
const percent = (value, fallback) => Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback;
const bounded = (value, min, max, fallback) => Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;

export function normalizeAmbienceSound(assetRef) {
  return typeof assetRef === "string" && soundPathPattern.test(assetRef) && !assetRef.split("/").some(part => part === "." || part === "..")
    ? assetRef : "";
}

export function normalizeAlienAmbience(settings) {
  const identifier = value => typeof value === "string" && /^[\w][\w.-]{0,79}$/.test(value) ? value : "";
  const paths = entries => [...new Set((Array.isArray(entries) ? entries : []).map(normalizeAmbienceSound).filter(Boolean))].slice(0, 12);
  const rareAssets = paths(settings?.rareAssets);
  const sparseMin = bounded(settings?.sparseMin, 5, 600, 42);
  const denseMin = bounded(settings?.denseMin, 5, 600, 16);
  return {
    modelId: identifier(settings?.modelId),
    className: identifier(settings?.className),
    minConfidence: percent(settings?.minConfidence, .62),
    volume: percent(settings?.volume, .24),
    assets: paths(settings?.assets).filter(path => !rareAssets.includes(path)),
    rareAssets,
    rareChance: percent(settings?.rareChance, .16),
    sparseMin,
    sparseMax: bounded(settings?.sparseMax, sparseMin, 600, Math.max(sparseMin, 78)),
    denseMin,
    denseMax: bounded(settings?.denseMax, denseMin, 600, Math.max(denseMin, 33)),
    denseCount: Math.round(bounded(settings?.denseCount, 2, 100, 4)),
  };
}

export function hasAlienAmbienceSounds(sounds) {
  return Boolean(sounds && (sounds.assets.length || sounds.rareChance > 0 && sounds.rareAssets.length));
}

export function chooseAlienAmbienceSound(sounds, previous, random = Math.random) {
  const { assets, rareAssets, rareChance } = sounds;
  const rare = rareAssets.length > 0 && rareChance > 0 &&
    (!assets.length || !rareAssets.includes(previous) && random() < rareChance);
  const pool = rare ? rareAssets : assets;
  const choices = pool.length > 1 ? pool.filter(path => path !== previous) : pool;
  return choices[Math.floor(random() * choices.length)];
}

export function normalizeShipAmbience(settings) {
  const profileName = typeof settings?.profileName === "string" ? settings.profileName.trim().slice(0, 64) : "";
  const stateEscalation = settings?.stateEscalation && typeof settings.stateEscalation === "object" &&
    typeof settings.stateEscalation.stateKey === "string" && /^[\w.-]{1,64}$/.test(settings.stateEscalation.stateKey)
    ? {
      stateKey: settings.stateEscalation.stateKey,
      threshold: Number.isFinite(Number(settings.stateEscalation.threshold)) ? Number(settings.stateEscalation.threshold) : 3,
      assetRef: normalizeAmbienceSound(settings.stateEscalation.assetRef),
      volume: percent(settings.stateEscalation.volume, .22),
    }
    : null;
  return {
    enabled: settings?.enabled === true,
    ...(profileName && { profileName }),
    volume: percent(settings?.volume, 1),
    layers: (Array.isArray(settings?.layers) ? settings.layers : []).slice(0, 8)
      .map(layer => ({ assetRef: normalizeAmbienceSound(layer?.assetRef), volume: percent(layer?.volume, .15) }))
      .filter(layer => layer.assetRef),
    maxVolume: percent(settings?.maxVolume, .6),
    fadeMs: bounded(settings?.fadeMs, 150, 6000, 1800),
    loopCrossfadeMs: bounded(settings?.loopCrossfadeMs, 40, 2000, 250),
    alienSounds: settings?.alienSounds ? normalizeAlienAmbience(settings.alienSounds) : null,
    ...(stateEscalation?.assetRef ? { stateEscalation } : {}),
  };
}

export function boardShipAmbience(board) {
  const raw = board?.shipAmbience ?? board?.ambience;
  const settings = normalizeShipAmbience(raw);
  if (!settings.enabled) return null;
  const effects = {};
  for (const scope of ["inside", "outside", "room"]) {
    const definitions = board[scope + "Fx"]?.animations;
    effects[scope] = Object.fromEntries((Array.isArray(definitions) ? definitions : []).flatMap(definition => {
      const assetRef = normalizeAmbienceSound(definition?.backgroundSoundAssetRef);
      const escalationAsset = normalizeAmbienceSound(definition?.escalationSoundAssetRef);
      if ((!assetRef && !escalationAsset) || typeof definition?.id !== "string") return [];
      return [[definition.id, {
        base: assetRef ? { assetRef, volume: percent(definition.backgroundSoundVolume, .12) } : null,
        escalation: escalationAsset ? { assetRef: escalationAsset, volume: percent(definition.escalationSoundVolume, .18) } : null,
        escalationCount: Math.round(bounded(definition.escalationSoundCount, 2, 100, 4)),
      }]];
    }));
  }
  return { ...settings, effects };
}

function sequenceFireStarts(sequence) {
  const { aftermathRoomIds, explosionRoomIds, detonations } = sequence;
  const starts = new Map(aftermathRoomIds.map(roomId => [roomId, shipFireStart(sequence, roomId)]));
  // The renderer visits each target once before reusing a room. For sound,
  // only the progression of the distinct fires is needed, independent of
  // the projected coordinates used to assign a blast to a room.
  const firstHits = explosionRoomIds.length ? detonations.slice(0, explosionRoomIds.length) : detonations;
  firstHits.forEach(({ time }, index) => {
    const target = explosionRoomIds[index] ?? Symbol();
    const ignition = shipFireStart(sequence, explosionRoomIds[index] ?? time, time);
    starts.set(target, Math.min(starts.get(target) ?? Infinity, ignition));
  });
  return starts;
}

export function shipAmbienceScene(settings, boardId, animations, now, presentation, alienCount = 0, boardState = null) {
  let nextChange = Infinity;
  const volumes = new Map();
  function add(layer, instances = 1) {
    if (layer?.volume > 0) {
      // Uncorrelated voices grow in energy, not linearly in amplitude. A
      // shared loop gives that rise without several copies cancelling out.
      volumes.set(layer.assetRef, Math.hypot(volumes.get(layer.assetRef) ?? 0, layer.volume * Math.sqrt(instances)));
    }
  }
  settings.layers.forEach(layer => add(layer));
  if (settings.stateEscalation?.assetRef && boardState && Number.isFinite(Number(boardState[settings.stateEscalation.stateKey]))) {
    const val = Number(boardState[settings.stateEscalation.stateKey]);
    if (val >= settings.stateEscalation.threshold) {
      add({ assetRef: settings.stateEscalation.assetRef, volume: settings.stateEscalation.volume });
    }
  }
  const active = new Map();
  function record(profile, target) {
    if (!active.has(profile)) active.set(profile, new Set());
    active.get(profile).add(target);
  }
  for (const animation of animations) {
    if (animation?.boardId !== boardId || animation.scope === "cluster") continue;
    if (presentation && animation.id !== presentation.id && !animation.outsideEffect) continue;
    const groups = settings.effects;
    const lookup = (group, id = animation.type) => Object.hasOwn(group, id) ? group[id] : null;
    const profile = animation.scope === "room" ? lookup(groups.room)
      : animation.outsideEffect ? lookup(groups.outside)
      : lookup(groups.inside) ?? lookup(groups.outside);
    const sequence = animation.effectSequence;
    const fireProfile = sequence?.kind === "ship-breakup" && sequence.fireAmbienceAnimationId
      ? lookup(groups.room, sequence.fireAmbienceAnimationId) : null;
    if (!profile && !fireProfile) continue;
    const start = animation.startedAtEpochMs;
    const end = !animation.hold && start > 0 && animation.durationMs > 0
      ? start + animation.durationMs : Infinity;
    const stop = animation.fadeOutStartedAtEpochMs > 0 ? animation.fadeOutStartedAtEpochMs : Infinity;
    const deadline = Math.min(end, stop);
    if (deadline <= now) continue;
    if (start > now) {
      nextChange = Math.min(nextChange, start);
      continue;
    }
    nextChange = Math.min(nextChange, deadline);
    if (profile) record(profile, animation.scope === "room" && animation.roomId ? animation.roomId : animation);
    if (fireProfile) {
      const afterWave = start + sequence.durationMs;
      const aftermath = new Set(sequence.aftermathRoomIds);
      if (aftermath.size && now < afterWave) nextChange = Math.min(nextChange, afterWave);
      for (const [target, ignition] of sequenceFireStarts(sequence)) {
        if (aftermath.size && now >= afterWave && !aftermath.has(target)) continue;
        const ignitionAt = start + ignition * 1000;
        if (ignitionAt <= now) record(fireProfile, target);
        else nextChange = Math.min(nextChange, ignitionAt);
      }
    }
  }
  for (const [profile, { size: count }] of active) {
    if (profile.escalation && count >= profile.escalationCount) {
      add(profile.escalation);
    } else {
      add(profile.base, count);
    }
  }
  const total = [...volumes.values()].reduce((sum, volume) => sum + volume, 0);
  const scale = total > settings.maxVolume ? settings.maxVolume / total : 1;
  const layers = [...volumes].map(([path, gain]) => [path, gain * scale]).filter(([, gain]) => gain > 0);
  const sounds = settings.alienSounds;
  const density = sounds ? Math.max(0, Math.min(1, (alienCount - 1) / (sounds.denseCount - 1))) : 0;
  const alien = !presentation && alienCount > 0 && hasAlienAmbienceSounds(sounds) && sounds.volume > 0 && settings.maxVolume > 0
    ? {
      boardId,
      assets: sounds.assets,
      rareAssets: sounds.rareAssets,
      rareChance: sounds.rareChance,
      volume: Math.min(sounds.volume, settings.maxVolume),
      min: Math.round(sounds.sparseMin * (1 - density) + sounds.denseMin * density),
      max: Math.round(sounds.sparseMax * (1 - density) + sounds.denseMax * density),
    }
    : null;
  return { mix: { layers, volume: settings.volume, alien, fadeMs: settings.fadeMs,
    loopCrossfadeMs: settings.loopCrossfadeMs }, nextChange };
}
