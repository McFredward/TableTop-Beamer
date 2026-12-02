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
    if (!graph) return;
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
    const volume = mix?.layers.length ? (foreground ? mix.duckGain : 1) : 0;
    if (volume === graph.volume) return;
    setTarget(graph.master.gain, volume, graph.output.currentTime,
      volume === 0 && !mix?.layers.length ? OFF_FADE_SECONDS : foreground ? .09 : .38);
    graph.volume = volume;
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
        const revision = assetRevisions.get(path);
        const url = revision ? `${path}?ambience=${revision}` : path;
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
      const changed = mix !== next;
      mix = next;
      foreground = ducked;
      if (mix?.layers.length) {
        clearTimeout(stopTimer);
        stopTimer = undefined;
        if (changed || !graph) swapLayers(mix);
      } else {
        request = undefined;
        if (graph && stopTimer === undefined) stopTimer = setTimeout(dispose, 450);
      }
      setVolume();
    },
    stop() {
      mix = null;
      dispose();
    },
  };
}
