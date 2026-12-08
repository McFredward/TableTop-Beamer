import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import cvModule from "@techstark/opencv-js";
import { createCalibrationSession } from "../src/server/calibration-session.mjs";
import {
  boardRegion, detectDots, gridPoint, initialGrid, localContrast, measureGrid, normalizeGrid, refineProjectionGrid,
} from "../src/app/runtime/calibration/calibration-math.js";
import { refinePrintedBoard } from "../src/app/runtime/calibration/printed-board-detail.js";
import { refineRoomOutlines, perimeterAnchors } from "../src/app/runtime/calibration/calibration-room-outlines.js";
import { measureObjectOutline, measureObjectProjection, refineObjectProjection } from "../src/app/runtime/calibration/calibration-object-outlines.js";
import { matchProjectionObject, projectionObjectSearchRegion } from "../src/app/runtime/vision/projection-object-vision.js";
import { refineBoardPerimeter } from "../src/app/runtime/calibration/calibration-board-perimeter.js";
import { edgeContacts, printedIndicators } from "../src/app/runtime/calibration/calibration-targets.js";

test("a pattern requires a matching projector acknowledgement and fresh frames from the same camera", () => {
  const state = createCalibrationSession();
  const output = { id: "pi", socket: { destroyed: false } };
  const { id } = state.start({ boardId: "nemesis", generation: 4, gridAt: null, output });
  assert.equal(state.start({ boardId: "nemesis", generation: 4, output }), null);
  const { step } = state.pattern(id, [{ x: 0.2, y: 0.5 }]);
  assert.equal(state.frame(id, step, { sequence: 201, generation: 4 }), null);
  assert.equal(state.shown(id, step, "other", 1920, 1080, { sequence: 201, generation: 4 }), false);
  assert.equal(state.shown(id, step, "pi", 1920, 1080, { sequence: 201, generation: 4 }), true);
  assert.equal(state.frame(id, step, { sequence: 202, generation: 4 }), null);
  assert.equal(state.frame(id, step, { sequence: 203, generation: 5 }), false);
  assert.deepEqual(state.frame(id, step, { sequence: 203, generation: 4 }).headers, {
    "X-Projector-Width": 1920, "X-Projector-Height": 1080,
  });
  const outline = [{ x: 0.2, y: 0.5 }, { x: 0.3, y: 0.6 }, { x: 0.2, y: 0.6 }];
  assert.equal(state.pattern(id, [], [outline]), null);
  assert.equal(state.pattern(id, undefined, [[...outline.slice(1), { x: 1.1, y: 0.6 }]]), null);
  assert.deepEqual(state.pattern(id, undefined, [outline]).paths, [outline]);
  assert.equal(state.frame(id, step, { sequence: 205, generation: 4 }), false);
  assert.equal(state.stop(id), output);
  assert.equal(state.frame(id, step, { sequence: 204, generation: 4 }), false);
});

test("the verified preview is available until the calibration is accepted or aborted", () => {
  const state = createCalibrationSession();
  const output = { id: "pi", socket: { destroyed: false } };
  const { id } = state.start({ boardId: "board", generation: 1, output });
  const { step } = state.pattern(id, []);
  assert.equal(state.review(id, { sequence: 4, generation: 1 }), null);
  assert.equal(state.shown(id, step, "pi", 1920, 1080, { sequence: 4, generation: 1 }), true);
  const preview = { id, boardId: "board", grid: { srcXs: [0, 1], srcYs: [0, 1] } };
  assert.equal(state.review(id, { sequence: 6, generation: 1 }, preview), output);
  assert.equal(state.preview(), preview);
  assert.equal(state.isActive(), true);
  assert.equal(state.current(id).reviewing, true);
  assert.equal(state.pattern(id, []), null);
  assert.equal(state.stop(id), output);
  assert.equal(state.preview(), null);
  assert.equal(state.current(id), null);
  assert.ok(state.start({ boardId: "board", generation: 1, output }));
});

test("the projection renderer uses the review grid without changing the saved grid", () => {
  const before = { srcXs: [0, 1], srcYs: [0, 1], points: [
    [{ x: 0, y: 0 }, { x: 1, y: 0 }], [{ x: 0, y: 1 }, { x: 1, y: 1 }],
  ] };
  let renderer;
  const window = {
    TT_BEAMER_RUNTIME_PROJECTION_GRID_STATE: {
      grid: structuredClone(before), init() {}, hasGridDisplacements: () => false,
      getPoint(row, col) { return window.TT_BEAMER_RUNTIME_PROJECTION_GRID_STATE.grid.points[row][col]; },
    },
    TT_BEAMER_RUNTIME_PROJECTION_GL_RENDERER: { init(ctx) { renderer = ctx; } },
    TT_BEAMER_RUNTIME_PROJECTION_2D_FALLBACK_RENDERER: { init() {} },
    TT_BEAMER_RUNTIME_PROJECTION_HANDLE_UI: { init() {} },
    TT_BEAMER_RUNTIME_PROJECTION_PROFILE_PERSISTENCE: { init() {} },
  };
  runInNewContext(readFileSync(new URL("../src/app/runtime/viewport/runtime-projection-mapping.js", import.meta.url), "utf8"), { window });
  const mapping = window.TT_BEAMER_RUNTIME_PROJECTION_MAPPING;
  mapping.init({ getBoardId: () => "board" });
  const preview = { srcXs: [0, .5, 1], srcYs: [0, 1], points: [] };
  for (const [row, y] of preview.srcYs.entries()) {
    for (const [col, x] of preview.srcXs.entries()) {
      preview.points.push({ row, col, x: .1 + .6 * x, y: .1 + .6 * y });
    }
  }
  assert.equal(mapping.setCalibrationPreview({ boardId: "board", grid: preview }), true);
  assert.equal(renderer.grid.srcXs.length, 3);
  assert.equal(renderer.getPoint(0, 1).x, .4);
  assert.ok(Math.abs(mapping.remapPoint(.5, .5).y - .4) < 1e-10);
  assert.deepEqual(window.TT_BEAMER_RUNTIME_PROJECTION_GRID_STATE.grid, before);
  mapping.setCalibrationPreview(null);
  assert.equal(renderer.grid.srcXs.length, 2);
  assert.equal(mapping.remapPoint(.5, .5).y, .5);
});

test("feedback passes through coarse, intermediate and fine grids", async () => {
  const size = { width: 1920, height: 1080 };
  const board = { at: ({x,y}) => ({ x: 400 + 950*x, y: 210 + 690*y }) };
  const projector = {
    cameraToProjector: point => point,
    correction: (_, target, observed) => ({ x: target.x - observed.x, y: target.y - observed.y }),
  };
  const observedLevels = new Set();
  const result = await refineProjectionGrid({
    board, projector, size,
    async verify(probes, { level }) {
      observedLevels.add(level);
      const markers = probes.map(({ projector: point }) => ({ x: point.x + 8, y: point.y - 5 }));
      return measureGrid(probes, markers, projector);
    },
  });
  assert.deepEqual([...observedLevels], [5, 9, 13]);
  assert.ok(result.error < 3);
  assert.equal(normalizeGrid(result.grid, size).points.length, 169);
  const folded = initialGrid(board, projector);
  folded.points[0][0] = { x: 1000, y: 1000 };
  assert.throws(() => normalizeGrid(folded, size), /folded/);
});

test("cell centres use the same triangle diagonal as the projection renderer", () => {
  const grid = {
    srcXs: [0, 1], srcYs: [0, 1],
    points: [[{ x: 0, y: 0 }, { x: 12, y: 0 }], [{ x: 0, y: 8 }, { x: 10, y: 10 }]],
  };
  assert.deepEqual(gridPoint(grid, 0.5, 0.5), { x: 5, y: 5 });
});

test("the cut edge restores the full size of a loose tile with a smaller artwork match", async () => {
  const { cv } = await new Promise(resolve => {
    if (cvModule.Mat) resolve({ cv: cvModule });
    else cvModule.onRuntimeInitialized = () => resolve({ cv: cvModule });
  });
  const width = 576, height = 432;
  const pixels = new Uint8Array(width * height).fill(170);
  for (let y = 247; y < 361; y++) pixels.fill(37, y * width + 142, y * width + 331);
  const normalize = ([x, y]) => [x / width, y / height];
  const artwork = [[151, 255], [320, 255], [320, 352], [151, 352]].map(normalize);
  const tile = [[142, 247], [331, 247], [331, 361], [142, 361]];
  const result = measureObjectOutline(cv, { width, height, pixels }, [[0, 0], [1, 0], [1, 1], [0, 1]], artwork);
  for (const [[x, y], [a, b]] of result.map((point, i) => [point, tile[i]])) {
    assert.ok(Math.hypot(x * width - a, y * height - b) < 2, JSON.stringify(result));
  }
});

test("dedicated dots correct the projector mapping outside the board and verify the result", async () => {
  const { cv } = await new Promise(resolve => {
    if (cvModule.Mat) resolve({ cv: cvModule });
    else cvModule.onRuntimeInitialized = () => resolve({ cv: cvModule });
  });
  const size = { width: 640, height: 480 };
  const center = { x: 220, y: 391 };
  const contour = [[170, 348], [273, 355], [268, 440], [162, 434]].map(([x, y]) => ({ x, y }));
  const passes = [];
  const project = await measureObjectProjection(cv, {
    size, contour, toProjector: point => point,
    captureDots(points, pass) {
      passes.push(pass);
      return [...points.map(({ x, y }) => ({ x: x * size.width + 7, y: y * size.height - 5 })), { x: 33, y: 29 }];
    },
  });
  assert.deepEqual(passes, [1, 2, 3]);
  const mapped = project(center);
  assert.ok(Math.hypot(mapped.x - 213, mapped.y - 396) < 0.05);
});

test("a loose tile uses native-resolution feedback for each cut edge", async () => {
  const { cv } = await new Promise(resolve => {
    if (cvModule.Mat) resolve({ cv: cvModule });
    else cvModule.onRuntimeInitialized = () => resolve({ cv: cvModule });
  });
  const size = { width: 400, height: 320 };
  const scale = 2, width = size.width * scale, height = size.height * scale;
  const tile = [[182, 308], [445, 311], [457, 562], [184, 556]].map(([x, y]) => ({ x, y }));
  function render(vertices, value, filled) {
    const image = new cv.Mat(height, width, cv.CV_8UC1, new cv.Scalar(0));
    const vector = new cv.MatVector();
    const points = cv.matFromArray(vertices.length, 1, cv.CV_32SC2,
      vertices.flatMap(({ x, y }) => [Math.round(x), Math.round(y)]));
    try {
      vector.push_back(points);
      if (filled) cv.fillPoly(image, vector, new cv.Scalar(value));
      else cv.polylines(image, vector, true, new cv.Scalar(value), 7, cv.LINE_AA);
      return Uint8Array.from(image.data);
    } finally { points.delete(); vector.delete(); image.delete(); }
  }
  const pixels = Uint8Array.from(render(tile, 166, true), value => 212 - value);
  const contour = tile.map(({ x, y }, i) => ({ x: x + (i === 1 || i === 2 ? 8 : -3), y: y + (i >= 2 ? 4 : -3) }));
  const result = await refineObjectProjection({
    size, contour, dark: { width, height, pixels }, scale,
    project: ({ x, y }) => ({ x: x / scale + 2.5, y: y / scale - 2 }),
    captureOutline(path) {
      const light = render(path.map(({ x, y }) => ({ x: x * width, y: y * height })), 80, false);
      return { width, height, pixels: Uint8Array.from(light, (value, i) =>
        pixels[i] + Math.round((255 - pixels[i]) * value / 100)) };
    },
  });
  assert.ok(result?.length === 4);
  const inputOffset = (i) => Math.hypot(contour[i].x + 5 - tile[i].x, contour[i].y - 4 - tile[i].y);
  const outputOffset = (i) => Math.hypot(result[i].x * width - tile[i].x, result[i].y * height - tile[i].y);
  assert.ok(outputOffset(1) < inputOffset(1) * 0.4, JSON.stringify(result));
  assert.ok(outputOffset(2) < inputOffset(2) * 0.4, JSON.stringify(result));
});

test("printed detail and physical edges correct different parts of a coarse board fit", async () => {
  const { cv } = await new Promise(resolve => {
    if (cvModule.Mat) resolve({ cv: cvModule });
    else cvModule.onRuntimeInitialized = () => resolve({ cv: cvModule });
  });
  const width = 660;
  const height = 470;
  const border = 42;
  const reference = new cv.Mat(height, width, cv.CV_8UC1, new cv.Scalar(24));
  const scene = new cv.Mat(height + 2 * border, width + 2 * border, cv.CV_8UC1, new cv.Scalar(130));
  const camera = new cv.Mat();
  const cameraWidth = scene.cols;
  const cameraHeight = scene.rows;
  const mapX = new cv.Mat(cameraHeight, cameraWidth, cv.CV_32FC1);
  const mapY = new cv.Mat(cameraHeight, cameraWidth, cv.CV_32FC1);
  try {
    let random = 29738;
    const next = variation => {
      random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
      return random % variation;
    };
    for (let i = 0; i < 720; i++) {
      cv.circle(reference, new cv.Point(10 + next(width - 20), 10 + next(height - 20)),
        2 + next(7), new cv.Scalar(40 + next(90)), -1);
    }
    const inside = scene.roi(new cv.Rect(border, border, width, height));
    reference.copyTo(inside);
    inside.delete();
    const xs = mapX.data32F;
    const ys = mapY.data32F;
    for (let y = 0; y < cameraHeight; y++) {
      for (let x = 0; x < cameraWidth; x++) {
        const index = y * cameraWidth + x;
        xs[index] = x + 7 * Math.cos(x / cameraWidth * Math.PI);
        ys[index] = y - 9 * Math.sin(x / cameraWidth * Math.PI);
      }
    }
    cv.remap(scene, camera, mapX, mapY, cv.INTER_LINEAR);
    const detail = refinePrintedBoard(cv, reference, camera, [1, 0, -border, 0, 1, -border, 0, 0, 1]);
    assert.ok(detail.count > 100);
    assert.equal(detail.edges, 4);
    const left = detail.at({ x: 0, y: 215 });
    const right = detail.at({ x: width - 1, y: 215 });
    const middle = detail.at({ x: 336, y: 215 });
    assert.ok(left.x > -3 && left.x < 0 && right.x > width - 1 && right.x < width + 3);
    assert.ok(middle.y > 222 && middle.y < 226);
    const contacts = edgeContacts([{ polygon: [[0.90, 0.39], [1, 0.39], [1, 0.54], [0.9, 0.54]] }]);
    assert.deepEqual(contacts.right, [[0.39, 0.54]]);
    const engine = refinePrintedBoard(cv, reference, camera, [1, 0, -border, 0, 1, -border, 0, 0, 1], contacts);
    assert.ok(engine.at({ x: width - 1, y: 215 }).x > right.x + 4);
    assert.deepEqual(engine.at({ x: width - 1, y: 65 }), detail.at({ x: width - 1, y: 65 }));
    const perimeter = refinePrintedBoard(cv, reference, camera, [1, 0, -border, 0, 1, -border, 0, 0, 1],
      contacts, { fitPerimeter: true });
    for (const [x, y] of [[0, 0], [width - 1, 0], [width - 1, height - 1], [0, height - 1]]) {
      const before = detail.at({ x, y });
      const after = perimeter.at({ x, y });
      assert.ok((after.x - before.x) * (x === 0 ? -1 : 1) > 4);
      assert.ok((after.y - before.y) * (y === 0 ? -1 : 1) > 4);
    }

    // A bright object obscures part of the left edge, while a second object
    // alongside the top casts a competing straight edge on the table.
    const covered = scene.clone();
    try {
      cv.rectangle(covered, new cv.Point(border - 19, border + 112), new cv.Point(border + 22, border + 267),
        new cv.Scalar(245), -1);
      cv.rectangle(covered, new cv.Point(border + 120, border - 20), new cv.Point(border + 475, border - 4),
        new cv.Scalar(220), -1);
      cv.remap(covered, camera, mapX, mapY, cv.INTER_LINEAR);
      const recovered = refinePrintedBoard(cv, reference, camera, [1, 0, -border, 0, 1, -border, 0, 0, 1]);
      assert.equal(recovered.edges, 4);
      assert.ok(Math.abs(recovered.at({ x: 0, y: 215 }).x - left.x) < 2.75);
      assert.ok(Math.abs(recovered.at({ x: 315, y: 0 }).y - detail.at({ x: 315, y: 0 }).y) < 2.75);
    } finally { covered.delete(); }

    // The reference artwork can extend past the printed edge on one side.
    cv.rectangle(scene, new cv.Point(border, border), new cv.Point(border + 28, border + height - 1),
      new cv.Scalar(130), -1);
    cv.remap(scene, camera, mapX, mapY, cv.INTER_LINEAR);
    const trimmed = refinePrintedBoard(cv, reference, camera, [1, 0, -border, 0, 1, -border, 0, 0, 1]);
    assert.equal(trimmed.edges, 4);
    assert.ok(trimmed.at({ x: 0, y: 215 }).x > 24);
  } finally {
    for (const mat of [reference, scene, camera, mapX, mapY]) mat.delete();
  }
});

test("projected flashes on objects outside the board are rejected", async () => {
  const { cv } = await new Promise(resolve => {
    if (cvModule.Mat) resolve({ cv: cvModule });
    else cvModule.onRuntimeInitialized = () => resolve({ cv: cvModule });
  });
  const shape = { width: 160, height: 120 };
  const contains = boardRegion(({ x, y }) => ({ x: 35 + 78 * x + 9 * y, y: 20 + 79 * y - 5 * x }));
  const pixels = new Uint8Array(shape.width * shape.height);
  const dark = localContrast(cv, { ...shape, pixels });
  for (const [x, y, intensity] of [[70, 51, 190], [130, 49, 255]]) {
    for (let row = y - 3; row <= y + 3; row++) {
      for (let col = x - 3; col <= x + 3; col++) pixels[row * shape.width + col] = intensity;
    }
  }
  const lit = localContrast(cv, { ...shape, pixels });
  assert.equal(detectDots(cv, dark, lit).length, 2);
  const dots = detectDots(cv, dark, lit, contains);
  assert.equal(dots.length, 1);
  assert.ok(Math.abs(dots[0].x - 70) < 0.2);
});

test("the room-outline pass verifies a mesh correction and preserves its outside edges", async () => {
  const { cv } = await new Promise(resolve => {
    if (cvModule.Mat) resolve({ cv: cvModule });
    else cvModule.onRuntimeInitialized = () => resolve({ cv: cvModule });
  });
  const size = { width: 480, height: 400 };
  const board = { at: ({ x, y }) => ({ x: 40 + 400 * x, y: 40 + 320 * y }) };
  const rectangle = (x, y) => [[x, y], [x + 0.20, y], [x + 0.20, y + 0.20], [x, y + 0.20]];
  const rooms = [[0.20, 0.20], [0.55, 0.25], [0.35, 0.60]].map(([x, y]) => ({ polygon: rectangle(x, y) }));
  function render(width, height, paths, value, translation = 0) {
    const image = new cv.Mat(height, width, cv.CV_8UC1, new cv.Scalar(0));
    const shapes = new cv.MatVector();
    try {
      for (const path of paths) {
        const line = cv.matFromArray(path.length, 1, cv.CV_32SC2,
          path.flatMap(({ x, y }) => [Math.round(x + translation), Math.round(y)]));
        shapes.push_back(line);
        line.delete();
      }
      cv.polylines(image, shapes, true, new cv.Scalar(value), 3, cv.LINE_AA);
      return Uint8Array.from(image.data);
    } finally { image.delete(); shapes.delete(); }
  }
  const printed = rooms.map(({ polygon }) => polygon.map(([x, y]) => ({ x, y })));
  const reference = { width: 401, height: 321, pixels: render(401, 321,
    printed.map(path => path.map(({ x, y }) => ({ x: x * 400, y: y * 320 }))), 105) };
  const dark = { ...size, pixels: render(size.width, size.height, printed.map(path => path.map(board.at)), 85) };
  const projector = {
    cameraToProjector: point => point,
    correction: (_, target, observed) => ({ x: target.x - observed.x, y: target.y - observed.y }),
  };
  const grid = initialGrid(board, projector);
  let first;
  async function refine(makeWorse) {
    return refineRoomOutlines({
      measured: { grid }, board, projector, reference, dark, rooms, size,
      capture(paths, pass) {
        first ??= paths;
        const overlaid = render(size.width, size.height,
          paths.map(path => path.map(({ x, y }) => ({ x: x * size.width, y: y * size.height }))),
          130, makeWorse && pass === 2 ? 7 : 4);
        return { ...size, pixels: Uint8Array.from(overlaid, (value, i) => Math.min(255, value + dark.pixels[i])) };
      },
    });
  }
  const improved = await refine(false);
  const rejected = await refine(true);
  assert.equal(first.length, rooms.length);
  assert.ok(improved.outline.count > 12);
  assert.ok(improved.outline.error < rejected.outline.error);
  assert.notEqual(improved.grid, grid);
  assert.equal(rejected.grid, grid);
  assert.deepEqual(improved.grid.points[0], grid.points[0]);
  assert.deepEqual(improved.grid.points.at(-1), grid.points.at(-1));

  const biased = { ...grid, points: grid.points.map((row, y) => row.map((point, x) => ({
    x: point.x + (x === 0 ? 4 : x === row.length - 1 ? -5 : 0),
    y: point.y + (y === 0 ? 4 : y === grid.points.length - 1 ? -5 : 0),
  }))) };
  const withPerimeter = await refineRoomOutlines({
    measured: { grid: biased }, board: { ...board, edges: 4 }, projector, reference, dark, rooms, size,
    includePerimeter: true,
    capture(paths) {
      assert.equal(paths.length, rooms.length + 1);
      const overlaid = render(size.width, size.height,
        paths.map(path => path.map(({ x, y }) => ({ x: x * size.width, y: y * size.height }))), 130);
      return { ...size, pixels: Uint8Array.from(overlaid, (value, i) => Math.min(255, value + dark.pixels[i])) };
    },
  });
  assert.equal(withPerimeter.perimeter.sides, 4);
  assert.ok(withPerimeter.perimeter.error < 2);
  for (const [x, y] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
    const printed = board.at({ x, y });
    const before = gridPoint(biased, x, y);
    const after = gridPoint(withPerimeter.grid, x, y);
    assert.ok(Math.hypot(after.x - printed.x, after.y - printed.y) <
      Math.hypot(before.x - printed.x, before.y - printed.y) * 0.6);
  }

  // Both artwork limits were four pixels too low even though the room
  // contours and the projected guides looked consistent with that fit.
  const cut = new Uint8Array(size.width * size.height).fill(150);
  for (let y = 36; y < 356; y++) cut.fill(35, y * size.width + 40, y * size.width + 441);
  const physical = await refineRoomOutlines({
    measured: { grid }, board: { ...board, edges: 4 }, projector, reference,
    dark: { ...size, pixels: cut }, rooms: [], size, includePerimeter: true,
    capture(paths) {
      const overlaid = render(size.width, size.height,
        paths.map(path => path.map(({ x, y }) => ({ x: x * size.width, y: y * size.height }))), 100);
      return { ...size, pixels: Uint8Array.from(overlaid, (value, i) => value + cut[i]) };
    },
  });
  assert.equal(physical.perimeter.sides, 4);
  assert.ok(Math.abs(gridPoint(physical.grid, 0.5, 0).y - 36) < 1.5);
  assert.ok(Math.abs(gridPoint(physical.grid, 0.5, 1).y - 356) < 1.5);
});

test("the native-resolution pass brings inset corners and an overshooting edge onto the physical cut", async () => {
  const { cv } = await new Promise(resolve => {
    if (cvModule.Mat) resolve({ cv: cvModule });
    else cvModule.onRuntimeInitialized = () => resolve({ cv: cvModule });
  });
  const size = { width: 480, height: 400 };
  const scale = 2, width = size.width * scale, height = size.height * scale;
  const board = { at: ({ x, y }) => ({ x: 40 + 400 * x, y: 40 + 320 * y }) };
  const projector = {
    cameraToProjector: point => point,
    correction: (_, target, observed) => ({ x: target.x - observed.x, y: target.y - observed.y }),
  };
  const grid = initialGrid(board, projector);
  grid.points[0][0] = { x: 45, y: 44 };
  grid.points[0][4] = { x: 435, y: 44 };
  grid.points[4] = grid.points[4].map(point => ({ ...point, y: point.y + 6 }));
  const pixels = new Uint8Array(width * height).fill(160);
  for (let y = 80; y < 720; y++) pixels.fill(40, y * width + 80, y * width + 880);
  const result = await refineBoardPerimeter({
    grid, board, projector, size, dark: { width, height, pixels }, scale,
    capture(path) {
      const light = new cv.Mat(height, width, cv.CV_8UC1, new cv.Scalar(0));
      const paths = new cv.MatVector();
      const points = cv.matFromArray(path.length, 1, cv.CV_32SC2,
        path.flatMap(({ x, y }) => [Math.round(x * width), Math.round(y * height)]));
      try {
        paths.push_back(points);
        cv.polylines(light, paths, true, new cv.Scalar(87), 7, cv.LINE_AA);
        return { width, height, pixels: Uint8Array.from(light.data, (value, i) =>
          pixels[i] + Math.round((255 - pixels[i]) * value / 100)) };
      } finally {
        light.delete();
        paths.delete();
        points.delete();
      }
    },
  });
  assert.equal(result.perimeter.sides, 4);
  assert.ok(result.perimeter.error < 1.4);
  for (const [x, y] of [[0, 0], [1, 0], [0.5, 1]]) {
    const target = board.at({ x, y });
    const actual = gridPoint(result.grid, x, y);
    assert.ok(Math.hypot(actual.x - target.x, actual.y - target.y) < 1.8, JSON.stringify(actual));
  }
  assert.deepEqual(result.grid.points[2].slice(1, -1), grid.points[2].slice(1, -1));
});

test("small coloured indicators can anchor a local mesh correction independently of room outlines", async () => {
  const size = { width: 480, height: 400 };
  const board = { at: ({ x, y }) => ({ x: 40 + 400 * x, y: 40 + 320 * y }) };
  const projector = {
    cameraToProjector: point => point,
    correction: (_, target, observed) => ({ x: target.x - observed.x, y: target.y - observed.y }),
  };
  const rooms = [{ id: "light", polygon: [[0.461, 0.052], [0.479, 0.052], [0.479, 0.068], [0.461, 0.068]] }];
  function frame(width, height, x, y) {
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let row = y - 2; row <= y + 2; row++) {
      for (let col = x - 2; col <= x + 2; col++) rgba[4 * (row * width + col)] = 160;
    }
    return { width, height, rgba };
  }
  const reference = frame(401, 321, 188, 19);
  const dark = frame(480, 400, 233, 58);
  const indicators = printedIndicators(rooms, board, reference, dark);
  assert.deepEqual(indicators[0]?.target, { x: 233, y: 58 });
  const grid = initialGrid(board, projector);
  const result = await refineRoomOutlines({
    measured: { grid }, board, projector, reference, dark, rooms, indicators, size,
    captureIndicators: points => points.map(point => ({ x: point.x * size.width, y: point.y * size.height })),
  });
  assert.ok(result.indicators.error < 0.9);
  assert.deepEqual(result.grid.points[0][0], grid.points[0][0]);
  assert.deepEqual(result.grid.points.at(-1).at(-1), grid.points.at(-1).at(-1));
});

test("saturated bright tables do not push perimeter calibration outside the physical board", async () => {
  const { cv } = await new Promise(resolve => {
    if (cvModule.Mat) resolve({ cv: cvModule });
    else cvModule.onRuntimeInitialized = () => resolve({ cv: cvModule });
  });
  const size = { width: 480, height: 400 };
  const scale = 2, width = size.width * scale, height = size.height * scale;
  const board = { at: ({ x, y }) => ({ x: 40 + 400 * x, y: 40 + 320 * y }) };
  const projector = {
    cameraToProjector: point => point,
    correction: (_, target, observed) => ({ x: target.x - observed.x, y: target.y - observed.y }),
  };
  // Start with a grid that severely overshoots outward onto a near-255 bright white table.
  const grid = initialGrid(board, projector);
  grid.points[0] = grid.points[0].map(p => ({ ...p, y: p.y - 5 }));
  grid.points[4] = grid.points[4].map(p => ({ ...p, y: p.y + 6 }));
  for (const row of grid.points) {
    row[0] = { ...row[0], x: row[0].x - 6 };
    row[4] = { ...row[4], x: row[4].x + 5 };
  }
  const pixels = new Uint8Array(width * height).fill(246);
  for (let y = 80; y < 720; y++) pixels.fill(52, y * width + 80, y * width + 880);
  const result = await refineBoardPerimeter({
    grid, board, projector, size, dark: { width, height, pixels }, scale,
    capture(path) {
      const light = new cv.Mat(height, width, cv.CV_8UC1, new cv.Scalar(0));
      const paths = new cv.MatVector();
      const points = cv.matFromArray(path.length, 1, cv.CV_32SC2,
        path.flatMap(({ x, y }) => [Math.round(x * width), Math.round(y * height)]));
      try {
        paths.push_back(points);
        cv.polylines(light, paths, true, new cv.Scalar(210), 7, cv.LINE_AA);
        // Simulate real camera saturation: bright table clips at 255 while dark board has full headroom.
        return { width, height, pixels: Uint8Array.from(light.data, (value, i) => {
          if (!value) return pixels[i];
          const albedo = Math.max(0.28, pixels[i] / 220);
          return Math.min(255, pixels[i] + Math.round(value * albedo));
        }) };
      } finally { light.delete(); paths.delete(); points.delete(); }
    },
  });
  assert.equal(result.perimeter.sides, 4);
  assert.ok(result.perimeter.error < 1.2, JSON.stringify(result.perimeter));
  // Every boundary sample must sit safely inside (never spilling outward onto the bright table).
  assert.ok(gridPoint(result.grid, 0.5, 0).y >= 40, `top spilled: ${gridPoint(result.grid, 0.5, 0).y}`);
  assert.ok(gridPoint(result.grid, 0.5, 1).y <= 360, `bottom spilled: ${gridPoint(result.grid, 0.5, 1).y}`);
  assert.ok(gridPoint(result.grid, 0, 0.5).x >= 40, `left spilled: ${gridPoint(result.grid, 0, 0.5).x}`);
  assert.ok(gridPoint(result.grid, 1, 0.5).x <= 440, `right spilled: ${gridPoint(result.grid, 1, 0.5).x}`);
  for (const [x, y] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
    const target = board.at({ x, y });
    const actual = gridPoint(result.grid, x, y);
    assert.ok(Math.hypot(actual.x - target.x, actual.y - target.y) < 1.8, JSON.stringify(actual));
  }
});

test("colour contrast detects board edges even when coloured artwork matches a shaded table in grayscale", async () => {
  const { cv } = await new Promise(resolve => {
    if (cvModule.Mat) resolve({ cv: cvModule });
    else cvModule.onRuntimeInitialized = () => resolve({ cv: cvModule });
  });
  const width = 400, height = 300, border = 40;
  const fullW = width + 2 * border, fullH = height + 2 * border;
  // Cool shaded table (136, 142, 158) and warm Mars orange board (197, 122, 90) both have gray ≈ 141!
  const rgba = new Uint8ClampedArray(fullW * fullH * 4);
  const gray = new Uint8Array(fullW * fullH);
  for (let y = 0; y < fullH; y++) {
    for (let x = 0; x < fullW; x++) {
      const inside = x >= border + 5 && x < border + width - 3 && y >= border + 4 && y < border + height - 6;
      const [r, g, b] = inside ? [197, 122, 90] : [136, 142, 158];
      const p = 4 * (y * fullW + x);
      rgba[p] = r; rgba[p + 1] = g; rgba[p + 2] = b; rgba[p + 3] = 255;
      gray[y * fullW + x] = (77 * r + 150 * g + 29 * b) >> 8;
    }
  }
  const reference = new cv.Mat(height, width, cv.CV_8UC1, new cv.Scalar(141));
  const cameraMat = cv.matFromArray(fullH, fullW, cv.CV_8UC1, gray);
  try {
    const grayOnly = refinePrintedBoard(cv, reference, cameraMat, [1, 0, -border, 0, 1, -border, 0, 0, 1], {}, {
      fitPerimeter: true,
    });
    assert.equal(grayOnly.edges, 0);
    const detail = refinePrintedBoard(cv, reference, cameraMat, [1, 0, -border, 0, 1, -border, 0, 0, 1], {}, {
      fitPerimeter: true,
      cameraRgba: { width: fullW, height: fullH, rgba },
    });
    assert.equal(detail.edges, 4);
    assert.ok(Math.abs(detail.at({ x: 0, y: 150 }).x - 5) < 1.8);
    assert.ok(Math.abs(detail.at({ x: width - 1, y: 150 }).x - (width - 4)) < 1.8);
    assert.ok(Math.abs(detail.at({ x: 200, y: 0 }).y - 4) < 1.8);
    assert.ok(Math.abs(detail.at({ x: 200, y: height - 1 }).y - (height - 7)) < 1.8);
  } finally { reference.delete(); cameraMat.delete(); }

  const board = { at: ({ x, y }) => ({ x: border + width * x, y: border + height * y }) };
  const anchors = perimeterAnchors(board, { width: fullW, height: fullH, pixels: gray, rgba }, { scale: 1, fine: true });
  assert.ok(Math.abs(anchors[0][12].offset - 4) < 1.2, `top offset=${anchors[0][12].offset}`);
  assert.ok(Math.abs(anchors[1][12].offset - 3) < 1.2, `right offset=${anchors[1][12].offset}`);
  assert.ok(Math.abs(anchors[2][12].offset - 6) < 1.2, `bottom offset=${anchors[2][12].offset}`);
  assert.ok(Math.abs(anchors[3][12].offset - 5) < 1.2, `left offset=${anchors[3][12].offset}`);
});

test("movable objects keep sharp edges on bright tables and stay detectable when half-covered by a token", async () => {
  const { cv } = await new Promise(resolve => {
    if (cvModule.Mat) resolve({ cv: cvModule });
    else cvModule.onRuntimeInitialized = () => resolve({ cv: cvModule });
  });
  // 1. Saturated bright table (246) + 8-vertex chamfered Elevator polygon with biased projection
  const size = { width: 400, height: 320 };
  const scale = 2, width = size.width * scale, height = size.height * scale;
  const tile = [
    [220, 300], [420, 300], [460, 420], [460, 520],
    [445, 535], [195, 535], [180, 520], [180, 420],
  ].map(([x, y]) => ({ x, y }));
  function render(vertices, value, filled) {
    const image = new cv.Mat(height, width, cv.CV_8UC1, new cv.Scalar(0));
    const vector = new cv.MatVector();
    const points = cv.matFromArray(vertices.length, 1, cv.CV_32SC2,
      vertices.flatMap(({ x, y }) => [Math.round(x), Math.round(y)]));
    try {
      vector.push_back(points);
      if (filled) cv.fillPoly(image, vector, new cv.Scalar(value));
      else cv.polylines(image, vector, true, new cv.Scalar(value), 7, cv.LINE_AA);
      return Uint8Array.from(image.data);
    } finally { points.delete(); vector.delete(); image.delete(); }
  }
  const pixels = Uint8Array.from(render(tile, 196, true), value => 246 - value);
  const result = await refineObjectProjection({
    size, contour: tile, dark: { width, height, pixels }, scale,
    project: ({ x, y }) => ({ x: x / scale + 4, y: y / scale + 4 }),
    captureOutline(path) {
      const light = render(path.map(({ x, y }) => ({ x: x * width, y: y * height })), 210, false);
      return { width, height, pixels: Uint8Array.from(light, (value, i) => {
        if (!value) return pixels[i];
        const albedo = Math.max(0.28, pixels[i] / 220);
        return Math.min(255, pixels[i] + Math.round(value * albedo));
      }) };
    },
  });
  assert.equal(result?.length, 8);
  const ys = result.map(p => p.y * height);
  const xs = result.map(p => p.x * width);
  // Final outline must stay cleanly inside the physical tile (no bright-table outward spill)
  // and keep the two bottom chamfer vertices aligned (no vertical skew on short chamfers).
  assert.ok(Math.min(...ys) >= 299 && Math.min(...ys) <= 305, `top=${Math.min(...ys)}`);
  assert.ok(Math.max(...ys) <= 536 && Math.max(...ys) >= 529, `bottom=${Math.max(...ys)}`);
  assert.ok(Math.min(...xs) >= 179 && Math.min(...xs) <= 185, `left=${Math.min(...xs)}`);
  assert.ok(Math.max(...xs) <= 461 && Math.max(...xs) >= 455, `right=${Math.max(...xs)}`);
  assert.ok(Math.abs(result[5].y - result[4].y) * height < 3, "bottom vertices stay level");
  assert.ok(Math.abs((result[6].y - result[5].y) * height - (-15)) < 4, "short bottom-left chamfer preserves shape");

  // 2. Half-occluded artwork (simulating a power token covering the right half of the Elevator)
  const refW = 220, refH = 160;
  const refMat = new cv.Mat(refH, refW, cv.CV_8UC1, new cv.Scalar(40));
  const sceneMat = new cv.Mat(480, 640, cv.CV_8UC1, new cv.Scalar(235));
  try {
    let seed = 4242;
    const next = n => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
    for (let i = 0; i < 240; i++) {
      cv.circle(refMat, new cv.Point(10 + next(refW - 20), 10 + next(refH - 20)),
        2 + next(5), new cv.Scalar(80 + next(160)), -1);
    }
    const roi = sceneMat.roi(new cv.Rect(190, 260, refW, refH));
    refMat.copyTo(roi);
    roi.delete();
    // Cover the entire right half of the tile in the scene with a solid token block.
    cv.rectangle(sceneMat, new cv.Point(190 + 105, 260 + 8), new cv.Point(190 + refW - 6, 260 + refH - 8),
      new cv.Scalar(115), -1);
    const matched = matchProjectionObject(
      cv,
      { width: refW, height: refH, pixels: Uint8Array.from(refMat.data) },
      { width: 640, height: 480, pixels: Uint8Array.from(sceneMat.data) },
    );
    assert.ok(matched, "expected half-covered movable tile to be detected");
    const [cx, cy] = matched.cameraCenter;
    assert.ok(Math.hypot(cx * 640 - (190 + refW / 2), cy * 480 - (260 + refH / 2)) < 6,
      `bad center: ${(cx * 640).toFixed(1)}, ${(cy * 480).toFixed(1)}`);

    // 3. Dock searchRegion isolates the movable object band from clutter and maps coordinates back to full frame.
    const room = {
      id: "elevator",
      polygon: [[0.2, 1.0], [0.4, 1.0], [0.4, 1.2], [0.2, 1.2]],
      meta: { projectionObject: { space: "board", docks: [{ id: "d1", at: [0.47, 1.1] }] } },
    };
    const registration = { at: ({ x, y }) => ({ x: x * 640, y: 10 + y * 300 }) };
    const searchRegion = projectionObjectSearchRegion(room, registration, 640, 480);
    assert.ok(searchRegion && searchRegion.width < 640 && searchRegion.height < 480, "expected focused dock search region");
    const focused = matchProjectionObject(
      cv,
      { width: refW, height: refH, pixels: Uint8Array.from(refMat.data) },
      { width: 640, height: 480, pixels: Uint8Array.from(sceneMat.data) },
      { searchRegion },
    );
    assert.ok(focused, "expected focused searchRegion match to succeed");
    assert.ok(Math.hypot(focused.cameraCenter[0] * 640 - (190 + refW / 2),
      focused.cameraCenter[1] * 480 - (260 + refH / 2)) < 6);
  } finally { refMat.delete(); sceneMat.delete(); }
});
