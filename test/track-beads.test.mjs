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

test("an empty self-destruct rail with slightly wider printed digit strokes still confirms empty without false alarms", () => {
  const scene = renderRails({ light: 0.72, shift: 2, occupied: [] });
  // Thicken the printed glyph stroke on self-destruct slot 5 (simulating digital-vs-print font mismatch).
  const slot5 = layout.find(entry => entry.track === "self-destruct" && entry.value === 5);
  for (let y = -5; y <= 5; y++) {
    for (let x = -6; x <= 6; x++) {
      if (Math.abs(x - slot5.value + 3) === 2 && Math.abs(y) <= 4) {
        scene.pixels[(slot5.cy - 2 + y) * width + slot5.cx + 2 + x] = Math.round(168 * 0.72 + 2);
      }
    }
  }
  const reading = detectTrackBeads(scene, slots);
  assert.deepEqual(reading.objects.filter(item => item.track === "self-destruct"), []);
  assert.equal(reading.emptyDestruction, true);
});

test("a vertical scanner beam or partial hand covering self-destruct slots 1-3 never triggers an alarm or empty state", () => {
  const sdSlots = layout.filter(entry => entry.track === "self-destruct");
  // Case 1: vertical bright scanner beam crossing slot 1 and the board above the rail
  const beamScene = renderRails({ light: 0.65, occupied: [] });
  const slot1 = sdSlots.find(entry => entry.value === 1);
  for (let y = slot1.cy - 30; y <= slot1.cy + 14; y++) {
    for (let x = slot1.cx - 8; x <= slot1.cx + 8; x++) {
      const idx = y * width + x;
      const boost = Math.round(140 * Math.exp(-((x - slot1.cx) ** 2) / 18));
      beamScene.pixels[idx] = Math.min(255, beamScene.pixels[idx] + boost);
    }
  }
  const beamReading = detectTrackBeads(beamScene, slots);
  assert.deepEqual(beamReading.objects.filter(item => item.track === "self-destruct"), []);
  assert.equal(beamReading.emptyDestruction, false);

  // Case 2: a hand partially covering slots 1-2 (leaving >50% of the rail uncovered)
  const handScene = renderRails({ light: 0.65, occupied: [] });
  const slot2 = sdSlots.find(entry => entry.value === 2);
  for (let y = slot2.cy - 28; y <= slot2.cy + 14; y++) {
    for (let x = slot2.cx - 12; x <= slot1.cx + 12; x++) {
      handScene.pixels[y * width + x] = 138;
    }
  }
  const handReading = detectTrackBeads(handScene, slots);
  assert.deepEqual(handReading.objects.filter(item => item.track === "self-destruct"), []);
  assert.equal(handReading.emptyDestruction, false);
});

test("an opaque object encroaching onto zero from the right flank never triggers a false bead", () => {
  for (const track of kinds) {
    const scene = renderRails({ light: 0.72, occupied: [] });
    const zero = layout.find(entry => entry.track === track && entry.value === 0);
    // Simulate an Escape Pod / Startspieler token overlapping the right half of slot 0 and its right flank.
    for (let y = zero.cy - 8; y <= zero.cy + 8; y++) {
      for (let x = zero.cx + 2; x <= zero.cx + 22; x++) {
        scene.pixels[y * width + x] = Math.round(165 * 0.72 + 2);
      }
    }
    const reading = detectTrackBeads(scene, slots);
    assert.deepEqual(reading.objects.filter(item => item.track === track), []);
    if (track === "self-destruct") assert.equal(reading.emptyDestruction, false);
  }
});

test("zero fields detect beads across a lighting gradient even when the dark bead rim hides the thin endpoint border", () => {
  const scene = renderRails({ light: 0.72, shift: 0, occupied: kinds });
  // Simulate ambient lighting falloff toward the right end of the board (e.g. -22 luma near round:0)
  // plus a real glass bead dark bezel obscuring the thin red/orange corner brackets on both zero slots.
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const falloff = Math.round((x / width) * 26);
      scene.pixels[y * width + x] = Math.max(4, scene.pixels[y * width + x] - falloff);
    }
  }
  for (const track of kinds) {
    const zero = layout.find(entry => entry.track === track && entry.value === 0);
    for (let y = -8; y <= 8; y++) {
      for (let x = -10; x <= 10; x++) {
        if (Math.abs(x) >= 8 || Math.abs(y) >= 6) {
          scene.pixels[(zero.cy + y) * width + zero.cx + x] = 16;
        }
      }
    }
  }
  const reading = detectTrackBeads(scene, slots);
  assert.deepEqual(reading.objects.map(({ track, value }) => [track, value]), [["round", 0], ["self-destruct", 0]]);
});

test("bottom-edge registration compression and an adjacent white arrow never trigger false round 0 on an empty board", () => {
  // Place rails near y = 0.9632 (inside refinePrintedBoard's edgeFade band) and add a bright white '>'
  // arrow immediately left of slot 0, matching physical Nemesis Board B geometry.
  const bottomY = 0.9632;
  const edgeHeight = 600;
  const edgeWidth = 900;
  const edgeLayout = kinds.flatMap((track, idx) => Array.from({ length: 6 }, (_, i) => {
    const cx = (idx === 0 ? 520 : 120) + 55 * i;
    const cy = Math.round(bottomY * (edgeHeight - 1));
    const x = cx / (edgeWidth - 1);
    return {
      track,
      value: 5 - i,
      cx,
      cy,
      x: x * 1600,
      y: bottomY,
      polygon: [{ x: x - 0.014, y: bottomY - 0.017 }, { x: x + 0.014, y: bottomY + 0.017 }],
    };
  }));
  const renderEdgeBoard = ({ light = 0.72, occupied = [] } = {}) => {
    const pixels = new Uint8Array(edgeWidth * edgeHeight).fill(Math.round(light * 30 + 38));
    for (const { track, value, cx, cy } of edgeLayout) {
      if (value === 0) {
        // Printed bright white '>' arrow immediately to the left of endpoint slot 0.
        for (let y = -6; y <= 6; y++) {
          const tip = -13 - Math.abs(y) * 0.6;
          for (let x = -18; x <= Math.round(tip); x++) {
            pixels[(cy + y) * edgeWidth + cx + x] = Math.round(230 * light + 20);
          }
        }
      }
      for (let y = -11; y <= 11; y++) {
        for (let x = -10; x <= 10; x++) {
          const border = Math.abs(x) === 9 || Math.abs(y) === 10;
          const glyph = Math.abs(x) <= 5 && Math.abs(y) <= 6 &&
            (value === 0 ? Math.abs(x - y * 0.7) <= 1.2 : Math.abs(x - value + 3) <= 1 || Math.abs(y + 1) <= 1);
          // Dark-red endpoint icon has lower grayscale intensity than white numbered digits.
          const ink = value === 0 ? 110 : 185;
          let level = glyph ? ink : border ? (value === 0 ? 105 : 145) : 30;
          const radius = (x / 7.8) ** 2 + (y / 8.5) ** 2;
          if (value === 0 && occupied.includes(track) && radius <= 1) {
            level = radius > 0.76 ? 12 : 45 + 5 * (x - y) + (x < -1 && Math.abs(y) < 4 ? 115 : 0);
          }
          pixels[(cy + y) * edgeWidth + cx + x] = Math.round(level * light + 38);
        }
      }
    }
    return { width: edgeWidth, height: edgeHeight, pixels };
  };
  const edgeRef = renderEdgeBoard({ light: 1, occupied: [] });
  // Simulate refinePrintedBoard's edgeFade/edgeInset smoothly compressing y by ~35% for y > 0.952.
  const compressedReg = {
    at({ x, y }) {
      const fade = Math.max(0, 1 - Math.max(0, 1 - y) / 0.048);
      const inset = 0.015 * fade * fade * (3 - 2 * fade);
      return { x: x * (edgeWidth - 1), y: (y - inset) * (edgeHeight - 1) };
    },
  };
  const edgeSlots = prepareTrackBeads(edgeLayout, compressedReg, edgeRef, edgeRef);
  const emptyReading = detectTrackBeads(renderEdgeBoard({ light: 0.72, occupied: [] }), edgeSlots);
  assert.deepEqual(emptyReading.objects, []);
  assert.equal(emptyReading.emptyDestruction, true);

  const occupiedReading = detectTrackBeads(renderEdgeBoard({ light: 0.72, occupied: ["round"] }), edgeSlots);
  assert.deepEqual(occupiedReading.objects.map(({ track, value }) => [track, value]), [["round", 0]]);
});

test("progressive corner homography drift at slot 1 and slot 0 never triggers a false round 0 on an empty board", () => {
  const scene = renderRails({ light: 0.72, shift: 0, occupied: [] });
  // Shift slots 2, 1, and 0 progressively leftward (simulating corner homography warp) and add
  // a bright white '>' arrow left of slot 0 so an unshifted search around (0,0) would land on it.
  const roundZero = layout.find(e => e.track === "round" && e.value === 0);
  const warpedSlots = slots.map(slot => {
    if (slot.track !== "round") return slot;
    const driftX = slot.value === 0 ? 10 : slot.value === 1 ? 6 : slot.value === 2 ? 5 : 0;
    if (!driftX) return slot;
    return {
      ...slot,
      samples: slot.samples.map(pt => ({ ...pt, x: pt.x + driftX })),
      border: slot.border.map(pt => ({ ...pt, x: pt.x + driftX })),
      outer: slot.outer.map(pt => ({ ...pt, x: pt.x + driftX })),
      flanks: {
        left: slot.flanks.left.map(pt => ({ ...pt, x: pt.x + driftX })),
        right: slot.flanks.right.map(pt => ({ ...pt, x: pt.x + driftX })),
      },
    };
  });
  for (let y = -5; y <= 5; y++) {
    for (let x = -16; x <= -12; x++) {
      scene.pixels[(roundZero.cy + y) * width + roundZero.cx + x] = 210;
    }
  }
  const reading = detectTrackBeads(scene, warpedSlots);
  assert.deepEqual(reading.objects.filter(item => item.track === "round" && item.value === 0), []);
});
