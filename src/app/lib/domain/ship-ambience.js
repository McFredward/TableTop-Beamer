const soundPathPattern = /^\/resources\/sounds\/(?:[^/?#%\\]+\/)*[^/?#%\\]+\.(mp3|wav|ogg|m4a)$/i;
const percent = (value, fallback) => Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback;
const bounded = (value, min, max, fallback) => Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;

export function normalizeAmbienceSound(assetRef) {
  return typeof assetRef === "string" && soundPathPattern.test(assetRef) && !assetRef.split("/").some(part => part === "." || part === "..")
    ? assetRef : "";
}

export function normalizeShipAmbience(settings) {
  return {
    enabled: settings?.enabled === true,
    layers: (Array.isArray(settings?.layers) ? settings.layers : []).slice(0, 8)
      .map(layer => ({ assetRef: normalizeAmbienceSound(layer?.assetRef), volume: percent(layer?.volume, .15) }))
      .filter(layer => layer.assetRef),
    maxVolume: percent(settings?.maxVolume, .6),
    duckGain: percent(settings?.duckGain, .4),
    fadeMs: bounded(settings?.fadeMs, 150, 6000, 1800),
    loopCrossfadeMs: bounded(settings?.loopCrossfadeMs, 40, 2000, 250),
  };
}

export function boardShipAmbience(board) {
  const settings = normalizeShipAmbience(board?.shipAmbience);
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

export function shipAmbienceScene(settings, boardId, animations, now, presentation) {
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
  const active = new Map();
  for (const animation of animations) {
    if (animation?.boardId !== boardId || animation.scope === "cluster") continue;
    if (presentation && animation.id !== presentation.id && !animation.outsideEffect) continue;
    const groups = settings.effects;
    const lookup = group => Object.hasOwn(group, animation.type) ? group[animation.type] : null;
    const profile = animation.scope === "room" ? lookup(groups.room)
      : animation.outsideEffect ? lookup(groups.outside)
      : lookup(groups.inside) ?? lookup(groups.outside);
    if (!profile) continue;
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
    if (!active.has(profile)) active.set(profile, new Set());
    const target = animation.scope === "room" && animation.roomId ? animation.roomId : animation;
    active.get(profile).add(target);
    nextChange = Math.min(nextChange, deadline);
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
  return { mix: { layers, fadeMs: settings.fadeMs, duckGain: settings.duckGain, loopCrossfadeMs: settings.loopCrossfadeMs }, nextChange };
}
