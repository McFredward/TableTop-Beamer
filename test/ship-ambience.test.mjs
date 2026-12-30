import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { setImmediate as flush, setTimeout as sleep } from "node:timers/promises";
import { makeEffectSequence, presentationFor } from "../src/app/lib/domain/effect-sequence.js";
import { boardShipAmbience, chooseAlienAmbienceSound, hasAlienAmbienceSounds, shipAmbienceScene } from "../src/app/lib/domain/ship-ambience.js";
import { createOutputShipAmbience, makeAmbienceLoop } from "../src/app/runtime/output-receiver/output-ship-ambience.js";

const fire = "/resources/sounds/ambience/nemesis-cabin-fire.ogg";
const wholeShip = "/resources/sounds/ambience/nemesis-ship-fire.ogg";

async function loadOptionalNemesisBoard(key) {
  try {
    return JSON.parse(await readFile(new URL(`../extensions/nemesis/boards/${key}.json`, import.meta.url), "utf8")).board;
  } catch {
    return null;
  }
}

test("the saved animation mix counts active instances and switches to the configured fire stage", async (t) => {
  const boardId = "nemesis-board-a";
  const now = 10000;
  const boardA = await loadOptionalNemesisBoard(boardId);
  const boardB = await loadOptionalNemesisBoard("nemesis-board-b");
  if (!boardA || !boardB) { t.skip("Requires optional Nemesis add-on in extensions/nemesis"); return; }
  const ambient = boardShipAmbience(boardA);
  assert(boardShipAmbience(boardB));
  const effect = (options = {}) => ({ boardId, scope: "room", type: "feuer", startedAtEpochMs: now - 100, ...options });
  const scene = (effects, winner) => shipAmbienceScene(ambient, boardId, effects, now, winner);
  const layers = (...effects) => new Map(scene(effects).mix.layers);
  const idle = scene([]);
  assert.deepEqual(scene([
    effect({ boardId: "nemesis-board-b" }),
    effect({ scope: "cluster" }),
    effect({ durationMs: 99 }),
    effect({ fadeOutStartedAtEpochMs: now - 1 }),
    effect({ startedAtEpochMs: now + 100 }),
  ]), { ...idle, nextChange: now + 100 });
  assert(layers(effect(), effect(), effect()).get(fire) > layers(effect()).get(fire));
  assert.deepEqual(layers(...Array.from({ length: 5 }, () => effect({ roomId: "engine" }))),
    layers(effect({ roomId: "engine" })));
  const largeFire = layers(effect(), effect(), effect(), effect());
  assert(largeFire.has(wholeShip));
  assert(!largeFire.has(fire));
  assert([...largeFire.values()].reduce((sum, gain) => sum + gain, 0) <= ambient.maxVolume + 1e-10);
  assert.equal(scene([effect({ durationMs: 400 })]).nextChange, now + 300);
  const held = effect({ hold: true, durationMs: 400, fadeOutStartedAtEpochMs: now + 500 });
  assert.equal(scene([held]).nextChange, now + 500);
  assert.deepEqual(scene([effect({ id: "unrelated" })], { id: "winner" }), idle);
});

test("Lockdown uses the original Nemesis machinery with gentle background wind", async (t) => {
  const storm = "/resources/sounds/ambience/lockdown-mars-dust.ogg";
  for (const boardId of ["nemesis-lockdown-a", "nemesis-lockdown-b"]) {
    const board = await loadOptionalNemesisBoard(boardId);
    const original = await loadOptionalNemesisBoard(`nemesis-board-${boardId.at(-1)}`);
    if (!board || !original) { t.skip("Requires optional Nemesis add-on in extensions/nemesis"); return; }
    const config = boardShipAmbience(board);
    assert.equal(config.layers.length, 3);
    assert.deepEqual(config.layers.slice(0, 2), boardShipAmbience(original).layers);
    const at = 10000;
    const layers = (...animations) => new Map(shipAmbienceScene(config, boardId, animations, at, null).mix.layers);
    const running = { boardId, type: "outside-sandstorm", outsideEffect: true, scope: "global", hold: true, startedAtEpochMs: at };
    assert.ok(layers().get(storm) > 0 && layers().get(storm) <= .02);
    assert.deepEqual(layers(running), layers());
    assert.deepEqual(layers({ ...running, fadeOutStartedAtEpochMs: at }), layers());
  }
});

test("the Nemesis finales transition from jump ambience to local fire and then ship-wide fire", async (t) => {
  const drive = "/resources/sounds/ambience/nemesis-hyperspace-drive.ogg";
  const driveBytes = await readFile(new URL(`../extensions/nemesis${drive}`, import.meta.url)).catch(() => null);
  if (!driveBytes) { t.skip("Requires optional Nemesis add-on in extensions/nemesis"); return; }
  assert(driveBytes.length > 0);
  for (const boardId of ["nemesis-board-a", "nemesis-board-b"]) {
    const board = await loadOptionalNemesisBoard(boardId);
    if (!board) { t.skip("Requires optional Nemesis add-on in extensions/nemesis"); return; }
    const ambience = boardShipAmbience(board);
    const start = 10_000;
    const instance = (type, startedAtEpochMs, cameraEventPriority) => {
      const { sequence, assetRef } = board.insideFx.animations.find(definition => definition.id === type);
      return { id: type, type, scope: "global", boardId, startedAtEpochMs, hold: true, suppressOthers: true,
        cameraEventPriority, effectSequence: makeEffectSequence(sequence, assetRef, () => .5) };
    };
    const jump = instance("hyperspace-jump", start - 8000, 1);
    const breakup = instance("self-destruct-explosion", start, 3);
    const scene = (now, animations = [jump, breakup]) => {
      const { mix, nextChange } = shipAmbienceScene(ambience, boardId, animations, now, presentationFor(animations, boardId, now));
      return { layers: new Map(mix.layers), nextChange };
    };
    assert(scene(start - 1).layers.has(drive));
    assert.equal(scene(start - 1, [breakup]).nextChange, start);
    assert(!scene(start).layers.has(drive));
    assert(!scene(start).layers.has(fire));
    const firstIgnition = scene(start).nextChange;
    assert(firstIgnition > start);
    assert(scene(Math.ceil(firstIgnition)).layers.has(fire));
    assert(!scene(Math.ceil(firstIgnition)).layers.has(wholeShip));
    const aftermath = start + breakup.effectSequence.durationMs;
    assert(scene(start + 9000).layers.has(wholeShip));
    assert(scene(aftermath + 9000).layers.has(wholeShip));
    assert(!scene(aftermath + 9000).layers.has(fire));
    const stopped = { ...breakup, fadeOutStartedAtEpochMs: aftermath + 1000 };
    assert(!scene(aftermath + 1000, [stopped]).layers.has(wholeShip));
  }
});

function bufferWithChannels(channels, length, sampleRate) {
  const samples = Array.from({ length: channels }, () => new Float32Array(length));
  return { length, sampleRate, numberOfChannels: channels, getChannelData: index => samples[index] };
}

test("loop preparation bridges a hard original seam on both channels", () => {
  const input = bufferWithChannels(2, 32, 8000);
  input.getChannelData(0).set([...Array(16).fill(.7), ...Array(16).fill(-.6)]);
  input.getChannelData(1).set([...Array(16).fill(-.4), ...Array(16).fill(.8)]);
  const result = makeAmbienceLoop({ createBuffer: bufferWithChannels }, input, 250);
  assert.equal(result.length, 24);
  for (const index of [0, 1]) {
    const pcm = result.getChannelData(index);
    assert.equal(pcm[0], pcm.at(-1));
    assert.equal(pcm[15], pcm[16]);
  }
});

test("alien cues are silent at zero, become more frequent, and use the separate master volume", async (t) => {
  const boardId = "nemesis-board-a";
  const board = await loadOptionalNemesisBoard(boardId);
  if (!board) { t.skip("Requires optional Nemesis add-on in extensions/nemesis"); return; }
  board.shipAmbience.volume = .35;
  const config = boardShipAmbience(board);
  const scene = count => shipAmbienceScene(config, boardId, [], 10000, null, count).mix;
  assert.equal(scene(0).alien, null);
  assert.equal(scene(1).volume, .35);
  assert(scene(2).alien.min < scene(1).alien.min);
  assert(scene(4).alien.max < scene(2).alien.max);
  assert.deepEqual(scene(4).alien, scene(70).alien);
  assert.equal(shipAmbienceScene(config, boardId, [], 10000, { id: "finale" }, 4).mix.alien, null);
});

test("alien calls occasionally replace movement sounds and never follow another call in the regular mix", async (t) => {
  const boardId = "nemesis-board-a";
  const board = await loadOptionalNemesisBoard(boardId);
  if (!board) { t.skip("Requires optional Nemesis add-on in extensions/nemesis"); return; }
  const config = boardShipAmbience(board);
  const profile = shipAmbienceScene(config, boardId, [], 10000, null, 2).mix.alien;
  const regular = chooseAlienAmbienceSound(profile, null, () => .5);
  assert(profile.assets.includes(regular));
  const call = chooseAlienAmbienceSound(profile, regular, () => .02);
  assert(profile.rareAssets.includes(call));
  const afterCall = chooseAlienAmbienceSound(profile, call, () => .02);
  assert(profile.assets.includes(afterCall));
  assert.notEqual(chooseAlienAmbienceSound(profile, regular, () => .5), regular);
  assert(!hasAlienAmbienceSounds({ ...profile, assets: [], rareChance: 0 }));
});

test("all Nemesis boards configure distant alien shrieks whose assets exist on disk", async (t) => {
  for (const boardId of ["nemesis-board-a", "nemesis-board-b", "nemesis-lockdown-a", "nemesis-lockdown-b"]) {
    const board = await loadOptionalNemesisBoard(boardId);
    if (!board) { t.skip("Requires optional Nemesis add-on in extensions/nemesis"); return; }
    const alien = boardShipAmbience(board)?.alienSounds;
    assert.ok(alien, `${boardId} should configure alienSounds`);
    assert.ok(alien.rareAssets.length >= 5, `${boardId} should include multiple distant shriek variations`);
    assert.ok(alien.rareAssets.includes("/resources/sounds/ambience/nemesis-alien-corridor-shriek.ogg"));
    assert.ok(alien.rareAssets.includes("/resources/sounds/ambience/nemesis-alien-shaft-shriek.ogg"));
    assert.ok(alien.rareAssets.includes("/resources/sounds/ambience/nemesis-alien-far-call.ogg"));
    assert.ok(alien.rareAssets.includes("/resources/sounds/ambience/nemesis-alien-vent-shriek.ogg"));
    for (const assetRef of [...alien.assets, ...alien.rareAssets]) {
      const bytes = await readFile(new URL(`../extensions/nemesis${assetRef}`, import.meta.url));
      assert.ok(bytes.length > 0, `${boardId} asset ${assetRef} should be non-empty`);
    }
  }
});

test("projector ambience holds its gain through foreground audio and fades between layers", async () => {
  const sources = [];
  const gains = [];
  const output = {
    state: "running",
    currentTime: 1,
    destination: {},
    createBuffer: bufferWithChannels,
    createGain() {
      const gain = {
        gain: {
          value: 0,
          cancelAndHoldAtTime() {},
          setTargetAtTime(value, at) { this.target = value; this.at = at; },
        },
        connect() {},
        disconnect() {},
      };
      gains.push(gain.gain);
      return gain;
    },
    createBufferSource() {
      const source = {
        start(at) { this.started = at; },
        stop() { this.stopped = true; },
        connect() {},
        disconnect() {},
      };
      sources.push(source);
      return source;
    },
  };
  let releaseLoad;
  const delayed = new Promise(resolve => { releaseLoad = resolve; });
  const ambience = createOutputShipAmbience({
    getOutput: () => output,
    readSound: path => delayed.then(() => ({ ...bufferWithChannels(1, 2000, 8000), path })),
    wakeOutput: () => Promise.resolve(),
    getReadyAt: () => 1.5,
  });
  const makeMix = path => ({ layers: [[path, .23]], fadeMs: 200, loopCrossfadeMs: 250 });
  const base = makeMix(fire);
  ambience.update(base, false);
  ambience.update(null, false);
  releaseLoad();
  await flush();
  assert.equal(sources.length, 0);

  ambience.update(base, false);
  await flush();
  assert.equal(sources.length, 1);
  assert(sources[0].loop);
  assert.equal(sources[0].started, 1.5);
  assert.equal(gains[0].target, 1);
  assert.equal(gains[1].target, .23);
  ambience.update(base, true);
  assert.equal(gains[0].target, 1);
  ambience.update({ ...makeMix(wholeShip), volume: .5 }, false);
  await flush();
  assert.equal(gains[0].target, .5);
  assert.equal(gains[1].target, 0);
  assert.equal(gains[2].target, .23);
  assert.equal(gains[1].at, gains[2].at);
  assert.equal(sources[0].stopped, undefined);
  ambience.update(null, false);
  assert.equal(gains[0].target, 0);
  await sleep(480);
  assert(sources.every(source => source.stopped));
});
