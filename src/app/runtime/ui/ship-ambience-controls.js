import { normalizeAlienAmbience, normalizeAmbienceSound, normalizeShipAmbience } from "../../lib/domain/ship-ambience.js";

const button = document.getElementById("ship-ambience-switch");
const indicator = document.getElementById("ship-ambience-indicator");
const status = document.getElementById("ship-ambience-status");
let boardId;
let enabled = false;
let available = false;
let changing = false;
let version = -1;
let send;
let settingsKey;

function render() {
  button.hidden = !available;
  button.disabled = changing;
  button.setAttribute("aria-checked", String(enabled));
  indicator.textContent = enabled ? "On" : "Off";
  button.classList.toggle("rd-btn-primary", enabled);
  button.classList.toggle("rd-btn-ghost", !enabled);
}

function boardSettings(id, value, save) {
  const container = document.getElementById("ship-ambience-settings-fields");
  if (!container) return;
  const settings = normalizeShipAmbience(value);
  const key = JSON.stringify([id, settings]);
  if (key === settingsKey) return;
  settingsKey = key;
  const alienSettingsOpen = container.querySelector("details")?.open ?? false;
  container.replaceChildren();
  const patch = change => {
    const updated = normalizeShipAmbience({ ...settings, ...change });
    save(updated);
    boardSettings(id, updated, save);
  };
  function field(caption, input, parent = container) {
    const label = document.createElement("label");
    label.append(caption, input);
    parent.append(label);
  }
  function number(caption, value, min, max, step, update, parent) {
    const input = document.createElement("input");
    Object.assign(input, { type: "number", value, min, max, step });
    input.addEventListener("change", () => {
      if (Number.isFinite(input.valueAsNumber)) update(input.valueAsNumber);
      else input.value = value;
    });
    field(caption, input, parent);
  }
  const checked = document.createElement("input");
  checked.type = "checkbox";
  checked.checked = settings.enabled;
  checked.addEventListener("change", () => patch({ enabled: checked.checked }));
  field("Enable ambience on this board", checked);
  const volume = document.createElement("input");
  Object.assign(volume, { type: "range", min: 0, max: 100, step: 1, value: Math.round(settings.volume * 100) });
  const volumeValue = document.createElement("span");
  const syncVolume = () => { volumeValue.textContent = `Background volume · ${volume.value}%`; };
  syncVolume();
  let volumeSyncTimer = null;
  let lastVolumeSentAt = 0;
  const pushVolumeLive = (immediate = false) => {
    const val = volume.valueAsNumber / 100;
    if (volumeSyncTimer) { clearTimeout(volumeSyncTimer); volumeSyncTimer = null; }
    const now = performance.now();
    if (immediate || now - lastVolumeSentAt >= 60) {
      lastVolumeSentAt = now;
      patch({ volume: val });
      return;
    }
    volumeSyncTimer = setTimeout(() => {
      volumeSyncTimer = null;
      lastVolumeSentAt = performance.now();
      patch({ volume: volume.valueAsNumber / 100 });
    }, Math.max(10, 60 - (now - lastVolumeSentAt)));
  };
  volume.addEventListener("pointerdown", (e) => {
    try { volume.setPointerCapture(e.pointerId); } catch {}
  });
  volume.addEventListener("input", () => {
    syncVolume();
    pushVolumeLive(false);
  });
  volume.addEventListener("change", () => pushVolumeLive(true));
  field(volumeValue, volume);
  number("Overall volume limit (%)", Math.round(settings.maxVolume * 100), 0, 100, 1, max => patch({ maxVolume: max / 100 }));
  number("Layer transition (seconds)", settings.fadeMs / 1000, .15, 6, .05, time => patch({ fadeMs: time * 1000 }));
  number("Loop overlap (ms)", settings.loopCrossfadeMs, 40, 2000, 10, time => patch({ loopCrossfadeMs: time }));

  const assets = fetch("/api/resources").then(async response => {
    if (!response.ok) return [];
    return ((await response.json()).files ?? []).filter(normalizeAmbienceSound);
  }).catch(() => []);
  function sound(caption, assetRef, selected, parent) {
    const select = document.createElement("select");
    const label = path => path.split("/").pop();
    select.add(new Option(assetRef ? label(assetRef) : "Select a sound…", assetRef));
    void assets.then(paths => {
      if (!select.isConnected) return;
      for (const path of paths) {
        if (path !== assetRef) select.add(new Option(label(path), path));
      }
    });
    select.addEventListener("change", () => { if (select.value) selected(select.value); });
    field(caption, select, parent);
  }
  settings.layers.forEach((layer, index) => {
    const group = document.createElement("fieldset");
    container.append(group);
    const edit = changes => patch({
      layers: settings.layers.map((entry, pos) => pos === index ? { ...entry, ...changes } : entry),
    });
    sound(`Base layer ${index + 1}`, layer.assetRef, assetRef => edit({ assetRef }), group);
    number("Layer volume (%)", Math.round(layer.volume * 100), 0, 100, 1,
      volume => edit({ volume: volume / 100 }), group);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "Remove layer";
    remove.addEventListener("click", () => patch({ layers: settings.layers.filter((_, pos) => pos !== index) }));
    group.append(remove);
  });
  if (settings.layers.length < 8) {
    sound("Add base layer", "", assetRef => patch({ layers: [...settings.layers, { assetRef, volume: .15 }] }));
  }

  const alien = settings.alienSounds ?? normalizeAlienAmbience();
  const details = document.createElement("details");
  details.open = alienSettingsOpen;
  const summary = document.createElement("summary");
  summary.textContent = "Camera-reactive ambient cues";
  details.append(summary);
  container.append(details);
  const patchAlien = change => patch({ alienSounds: { ...alien, ...change } });
  for (const [label, key] of [["Camera model ID", "modelId"], ["Detection class", "className"]]) {
    const text = document.createElement("input");
    text.type = "text";
    text.value = alien[key];
    text.addEventListener("change", () => patchAlien({ [key]: text.value.trim() }));
    field(label, text, details);
  }
  number("Detection confidence (%)", Math.round(alien.minConfidence * 100), 0, 100, 1,
    minConfidence => patchAlien({ minConfidence: minConfidence / 100 }), details);
  number("Alien volume (%)", Math.round(alien.volume * 100), 0, 100, 1,
    volume => patchAlien({ volume: volume / 100 }), details);
  for (const [label, key] of [
    ["One alien · minimum pause (s)", "sparseMin"], ["One alien · maximum pause (s)", "sparseMax"],
    ["Many aliens · minimum pause (s)", "denseMin"], ["Many aliens · maximum pause (s)", "denseMax"],
  ]) {
    number(label, alien[key], 5, 600, 1, value => patchAlien({ [key]: value }), details);
  }
  number("Shortest pauses from this count", alien.denseCount, 2, 100, 1,
    denseCount => patchAlien({ denseCount }), details);
  number("Chance of a call or growl (%)", Math.round(alien.rareChance * 100), 0, 100, 1,
    chance => patchAlien({ rareChance: chance / 100 }), details);
  function soundList(key, title, addText) {
    const list = alien[key];
    list.forEach((assetRef, index) => {
      const group = document.createElement("fieldset");
      details.append(group);
      sound(`${title} ${index + 1}`, assetRef, selected => patchAlien({
        [key]: list.map((path, pos) => pos === index ? selected : path),
      }), group);
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "Remove sound";
      remove.addEventListener("click", () => patchAlien({ [key]: list.filter((_, pos) => pos !== index) }));
      group.append(remove);
    });
    if (list.length < 12) sound(addText, "", assetRef => patchAlien({ [key]: [...list, assetRef] }), details);
  }
  soundList("assets", "Alien sound", "Add alien sound");
  soundList("rareAssets", "Call or growl", "Add call or growl");
}

if (button) {
  button.addEventListener("click", async () => {
    if (changing || !available) return;
    const targetBoard = boardId;
    const next = !enabled;
    changing = true;
    status.textContent = "";
    render();
    try {
      const ack = await send("ship-ambience", { boardId: targetBoard, enabled: next });
      if (!ack?.applied && !ack?.duplicate) throw new Error("Ambience change was not applied");
      if (boardId === targetBoard && ack.version > version) {
        version = ack.version;
        enabled = next;
      }
    } catch {
      status.textContent = "Could not change ambience.";
    } finally {
      changing = false;
      render();
    }
  });

  window.TT_BEAMER_SHIP_AMBIENCE_CONTROLS = {
    boardSettings,
    apply(snapshot, snapshotVersion, emitLiveMutation) {
      if (snapshotVersion !== null && snapshotVersion < version) return;
      version = snapshotVersion ?? version;
      const nextBoard = snapshot?.selectedBoard ?? snapshot?.runtime?.selectedBoard;
      const nextEnabled = snapshot?.shipAmbienceEnabled === true;
      const nextAvailable = Boolean(snapshot?.shipAmbienceConfig);
      send = emitLiveMutation;
      if (boardId === nextBoard && enabled === nextEnabled && available === nextAvailable) return;
      boardId = nextBoard;
      enabled = nextEnabled;
      available = nextAvailable;
      render();
    },
  };
}
