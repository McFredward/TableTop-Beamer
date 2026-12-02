const OFF_FADE_SECONDS = .06;

// Join a little of the head and tail before passing the buffer to Web Audio's
// native loop. The blend ends at the sample immediately before the loop start.
export function makeAmbienceLoop(output, buffer, overlapMs) {
  const overlap = Math.min(Math.floor(buffer.length / 4), Math.round(buffer.sampleRate * overlapMs / 1000));
  if (overlap < 2) return buffer;
  const length = buffer.length - overlap;
  const blendStart = length - overlap;
  const loop = output.createBuffer(buffer.numberOfChannels, length, buffer.sampleRate);
  for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
    const input = buffer.getChannelData(channel);
    const samples = loop.getChannelData(channel);
    samples.set(input.subarray(overlap, length));
    for (let index = 0; index < overlap; index++) {
      const fade = .5 - .5 * Math.cos(Math.PI * index / (overlap - 1));
      samples[blendStart + index] = input[length + index] * (1 - fade) + input[index] * fade;
    }
  }
  return loop;
}

export function createOutputShipAmbience({ getOutput, readSound, wakeOutput, getReadyAt, logger }) {
  const prepared = new WeakMap();
  const assetRevisions = new Map();
  let mix = null;
  let foreground = false;
  let graph;
  let request;
  let stopTimer;
  let layerKey;
  let alienKey;
  let alienDue;
  let alienTimer;
  let alienLoad;
  let alienVoice;
  let lastAlienSound;

  const audibleMix = () => mix && (mix.volume ?? 1) > 0 && (mix.layers.length || mix.alien);
  const assetUrl = path => assetRevisions.has(path) ? `${path}?ambience=${assetRevisions.get(path)}` : path;

  function stopLayer(layer) {
    clearTimeout(layer.timer);
    layer.source.stop();
    layer.source.disconnect();
    layer.gain.disconnect();
  }

  function dispose() {
    clearTimeout(stopTimer);
    stopTimer = undefined;
    request = undefined;
    clearTimeout(alienTimer);
    alienTimer = undefined;
    alienDue = undefined;
    alienLoad = undefined;
    if (!graph) return;
    if (alienVoice) {
      alienVoice.source.stop();
      alienVoice = undefined;
    }
    for (const layer of graph.layers.values()) stopLayer(layer);
    graph.master.disconnect();
    graph = undefined;
  }

  function setTarget(param, value, at, speed) {
    if (typeof param.cancelAndHoldAtTime === "function") param.cancelAndHoldAtTime(at);
    else param.cancelScheduledValues(at);
    param.setTargetAtTime(value, at, speed);
  }

  function setVolume() {
    if (!graph) return;
    const volume = audibleMix() ? (mix.volume ?? 1) * (foreground ? mix.duckGain : 1) : 0;
    if (volume === graph.volume) return;
    setTarget(graph.master.gain, volume, graph.output.currentTime,
      volume === 0 && !audibleMix() ? OFF_FADE_SECONDS : foreground ? .09 : .38);
    graph.volume = volume;
  }

  function scheduleAlien() {
    if (!audibleMix() || !mix.alien || foreground || alienVoice || alienLoad || alienTimer !== undefined) return;
    const { min, max } = mix.alien;
    alienDue ??= performance.now() + (min + Math.random() * (max - min)) * 1000;
    alienTimer = setTimeout(playAlien, Math.max(1000, alienDue - performance.now()));
  }

  async function playAlien() {
    alienTimer = undefined;
    if (!audibleMix() || !mix.alien || foreground || !graph) return;
    alienDue = undefined;
    const profile = mix.alien;
    const { output, master } = graph;
    const choice = profile.assets.length > 1 ? profile.assets.filter(path => path !== lastAlienSound) : profile.assets;
    const path = choice[Math.floor(Math.random() * choice.length)];
    const load = {};
    alienLoad = load;
    try {
      const [buffer] = await Promise.all([readSound(assetUrl(path), output), wakeOutput(output)]);
      if (alienLoad !== load || !audibleMix() || foreground || !mix.alien || graph?.output !== output) return;
      const source = output.createBufferSource();
      const gain = output.createGain();
      const start = Math.max(output.currentTime + .025, getReadyAt());
      const end = start + buffer.duration;
      const fade = Math.min(.09, buffer.duration / 3);
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(mix.alien.volume, start + fade);
      gain.gain.setValueAtTime(mix.alien.volume, end - fade);
      gain.gain.linearRampToValueAtTime(0, end);
      source.buffer = buffer;
      source.connect(gain);
      gain.connect(master);
      const voice = { source, gain, boardId: profile.boardId, start };
      source.onended = () => {
        source.disconnect();
        gain.disconnect();
        if (alienVoice === voice) alienVoice = undefined;
        scheduleAlien();
      };
      source.start(start);
      alienVoice = voice;
      lastAlienSound = path;
    } catch (error) {
      if (alienLoad === load) logger?.warn?.(`[output-audio] Could not play alien ambience ${path}:`, error.message);
    } finally {
      if (alienLoad === load) alienLoad = undefined;
      scheduleAlien();
    }
  }

  function syncAlien() {
    const profile = audibleMix() ? mix.alien : null;
    const key = JSON.stringify(profile ?? null);
    if (alienKey !== key) {
      alienKey = key;
      clearTimeout(alienTimer);
      alienTimer = undefined;
      alienDue = undefined;
      alienLoad = undefined;
      if (alienVoice && alienVoice.boardId !== profile?.boardId) {
        const now = graph.output.currentTime;
        if (now >= alienVoice.start) setTarget(alienVoice.gain.gain, 0, now, .035);
        alienVoice.source.stop(now < alienVoice.start ? now : now + .24);
        alienVoice = undefined;
      }
    }
    if (foreground) {
      clearTimeout(alienTimer);
      alienTimer = undefined;
    } else scheduleAlien();
  }

  async function prepareLayer(output, path, overlapMs) {
    const buffer = await readSound(path, output);
    const cached = prepared.get(buffer);
    if (cached?.overlapMs === overlapMs) return cached.loop;
    const loop = makeAmbienceLoop(output, buffer, overlapMs);
    prepared.set(buffer, { overlapMs, loop });
    return loop;
  }

  function swapLayers(next) {
    try {
      if (!graph) {
        const output = getOutput();
        const master = output.createGain();
        master.gain.value = 0;
        master.connect(output.destination);
        graph = { output, master, layers: new Map(), volume: 0 };
      }
      const { output, master, layers } = graph;
      const desired = next.layers.map(([path, volume]) => {
        const url = assetUrl(path);
        return { url, volume, key: JSON.stringify([url, next.loopCrossfadeMs]) };
      });
      const pending = Promise.all([
        Promise.all(desired.map(async entry => {
          const current = layers.get(entry.key);
          if (current) {
            clearTimeout(current.timer);
            current.timer = undefined;
            return entry;
          }
          try {
            return { ...entry, buffer: await prepareLayer(output, entry.url, next.loopCrossfadeMs) };
          } catch (error) {
            logger?.warn?.(`[output-audio] Could not load ambience ${entry.url}:`, error.message);
            return null;
          }
        })),
        wakeOutput(output),
      ]);
      request = pending;
      void pending.then(([entries]) => {
        if (request !== pending || output.state === "closed") return;
        const at = Math.max(output.currentTime + .025, getReadyAt());
        const fadeTime = next.fadeMs / 1000;
        const keys = new Set(entries.filter(Boolean).map(entry => entry.key));

        // Start the fading in and fading out at the same audio-clock time.
        for (const [key, layer] of layers) {
          if (keys.has(key) || layer.timer !== undefined) continue;
          setTarget(layer.gain.gain, 0, at, fadeTime / 5);
          layer.volume = 0;
          layer.timer = setTimeout(() => {
            stopLayer(layer);
            layers.delete(key);
          }, Math.max(0, at - output.currentTime) * 1000 + next.fadeMs * 1.5);
        }
        for (const entry of entries.filter(Boolean)) {
          let layer = layers.get(entry.key);
          if (!layer) {
            if (!entry.buffer) continue;
            const source = output.createBufferSource();
            const gain = output.createGain();
            gain.gain.value = 0;
            gain.connect(master);
            source.buffer = entry.buffer;
            source.loop = true;
            source.connect(gain);
            source.start(at);
            layer = { source, gain, volume: 0 };
            layers.set(entry.key, layer);
          }
          clearTimeout(layer.timer);
          layer.timer = undefined;
          if (layer.volume !== entry.volume) {
            setTarget(layer.gain.gain, entry.volume, at, fadeTime / 5);
            layer.volume = entry.volume;
          }
        }
      }).catch(error => logger?.warn?.("[output-audio] Ship ambience unavailable:", error.message))
        .finally(() => { if (request === pending) request = undefined; });
    } catch (error) {
      logger?.warn?.("[output-audio] Ship ambience unavailable:", error.message);
    }
  }

  return {
    refresh(path) {
      assetRevisions.set(path, (assetRevisions.get(path) ?? 0) + 1);
      if (mix?.layers.some(([assetRef]) => assetRef === path)) swapLayers(mix);
    },
    update(next, ducked) {
      mix = next;
      foreground = ducked;
      if (audibleMix()) {
        const key = JSON.stringify([mix.layers, mix.fadeMs, mix.loopCrossfadeMs]);
        clearTimeout(stopTimer);
        stopTimer = undefined;
        if (layerKey !== key || !graph) swapLayers(mix);
        layerKey = key;
      } else {
        request = undefined;
        layerKey = undefined;
        if (graph && stopTimer === undefined) stopTimer = setTimeout(dispose, 450);
      }
      setVolume();
      syncAlien();
    },
    stop() {
      mix = null;
      dispose();
    },
  };
}
