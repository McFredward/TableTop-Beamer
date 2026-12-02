import assert from "node:assert/strict";
import test from "node:test";
import { detectTrackBeads, followTrackBeads, prepareTrackBeads } from "../src/app/runtime/vision/track-beads.js";

const width = 720;
const height = 306;
const kinds = ["round", "self-destruct"];
const layout = kinds.flatMap((track, row) => Array.from({ length: 6 }, (_, index) => {
  const cx = 100 + 50 * index;
  const cy = 100 + 60 * row;
  const x = cx / (width - 1);
  const y = cy / (height - 1);
  return { track, value: 5 - index, cx, cy, x: x * 1600, y,
    polygon: [{ x: x - .014, y: y - .02 }, { x: x + .014, y: y + .02 }] };
}));

function renderRails({ light = 1, shift = 0, occupied = [], covered } = {}) {
  const pixels = new Uint8Array(width * height).fill(Math.round(light * 30 + 2));
  for (const { track, value, cx, cy } of layout) {
    if (track === covered) continue;
    for (let y = -8; y <= 8; y++) {
      for (let x = -10; x <= 10; x++) {
        const border = Math.abs(x) === 9 || Math.abs(y) === 7;
        const glyph = Math.abs(x) <= 5 && Math.abs(y) <= 4 &&
          (value === 0 ? Math.abs(x - y) <= 1 : Math.abs(x - value + 3) <= 1 || Math.abs(y + 1) <= 1);
        let level = glyph ? 172 : border ? 140 : 30;
        const radius = (x / 7.8) ** 2 + (y / 5.8) ** 2;
        if (value === 0 && occupied.includes(track) && radius <= 1) {
          // A dark rim and a weak off-centre reflection distort the print.
          level = radius > .76 ? 14 : 50 + 4 * (x - y) + (x < -2 && Math.abs(y) < 3 ? 36 : 0);
        }
        const pixel = (cy - shift + y) * width + cx + shift + x;
        pixels[pixel] = Math.round(level * light + 2);
      }
    }
  }
  return { width, height, pixels };
}

const reference = renderRails();
const registration = { at: ({ x, y }) => ({ x: x * (width - 1), y: y * (height - 1) }) };
const slots = prepareTrackBeads(layout, registration, reference, reference);

test("both zero fields detect a dim bead after a small shift of the board", () => {
  for (const shift of [0, 3]) {
    const reading = detectTrackBeads(renderRails({ light: .43, shift, occupied: kinds }), slots);
    assert.deepEqual(reading.objects.map(({ track, value }) => [track, value]), [["round", 0], ["self-destruct", 0]]);
  }
});

test("a dim printed zero stays inactive when the other rail has a bead", () => {
  for (const occupied of [[], ["round"], ["self-destruct"]]) {
    const reading = detectTrackBeads(renderRails({ light: .43, shift: 3, occupied }), slots);
    assert.deepEqual(reading.objects.map(({ track, value }) => [track, value]), occupied.map(track => [track, 0]));
    assert.equal(reading.emptyDestruction, !occupied.includes("self-destruct"));
  }
});

test("the clear rail confirms zero while the other rail is occluded", () => {
  for (const covered of kinds) {
    const reader = followTrackBeads(slots, () => slots);
    reader.read(reference, 1000);
    const scene = renderRails({ light: .43, occupied: kinds, covered });
    const reading = reader.read(scene, 1800);
    assert.deepEqual(reading.objects.map(({ track, value }) => [track, value]), [[kinds.find(kind => kind !== covered), 0]]);
    assert.equal(reading.emptyDestruction, false);
  }
});
