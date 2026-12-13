// Align mode: a line added from the right-click menu must pass through the
// clicked point, also when the grid is keystoned or rotated.
//
// Drives the real context menu of runtime-projection-handle-ui.js against DOM
// stubs: right-click at a screen point, click the menu item, then measure how
// far the inserted grid line is from that point.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const WIDTH = 1920;
const HEIGHT = 1080;
const LINES = [0, 0.5, 1];

function openAlignMode(grid) {
  const noop = () => {};
  const canvasCtx = new Proxy({}, { get: () => noop, set: () => true });
  function makeElement() {
    const listeners = new Map();
    return {
      style: {}, dataset: {}, children: [], listeners, textContent: "",
      classList: { add: noop, remove: noop, toggle: noop },
      addEventListener(type, handler) { listeners.set(type, handler); },
      removeEventListener(type) { listeners.delete(type); },
      appendChild(child) { this.children.push(child); return child; },
      remove: noop, setAttribute: noop, contains: () => false, getContext: () => canvasCtx,
      getBoundingClientRect: () => ({ left: 0, top: 0, right: WIDTH, bottom: HEIGHT, width: WIDTH, height: HEIGHT }),
    };
  }
  const body = makeElement();
  const document = {
    body, createElement: makeElement, getElementById: () => null,
    addEventListener: noop, removeEventListener: noop,
  };
  const window = {
    innerWidth: WIDTH, innerHeight: HEIGHT, devicePixelRatio: 1,
    localStorage: { getItem: () => null, setItem: noop },
  };
  const sandbox = {
    window, document, console: { log: noop, warn: noop, error: noop },
    setTimeout: noop, requestAnimationFrame: noop, fetch: () => Promise.resolve(), HTMLElement: Object,
  };
  vm.createContext(sandbox);
  for (const file of ["runtime-projection-handle-drag.js", "runtime-projection-handle-ui.js"]) {
    const source = readFileSync(new URL(`../src/app/runtime/viewport/${file}`, import.meta.url), "utf8");
    vm.runInContext(source, sandbox, { filename: file });
  }
  const ui = window.TT_BEAMER_RUNTIME_PROJECTION_HANDLE_UI;
  ui.init({
    grid,
    getPoint: (row, col) => grid.points[row][col],
    setPoint: (row, col, x, y) => { grid.points[row][col] = { x, y }; },
    gridState: { setHandlesVisible: noop },
  });
  ui.showHandles();
  const lineCanvas = body.children.find(el => el.id === "projection-grid-line-canvas");

  return function rightClick(point, label) {
    const shown = body.children.length;
    lineCanvas.listeners.get("contextmenu")({
      clientX: point.x * WIDTH, clientY: point.y * HEIGHT, preventDefault: noop, stopPropagation: noop,
    });
    const menu = body.children.slice(shown).find(el => el.className === "board-context-menu");
    const item = menu?.children.find(el => el.textContent === label);
    assert.ok(item, `context menu offers "${label}"`);
    item.listeners.get("click")({ stopPropagation: noop });
  };
}

const lerp = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

function pointInCell(grid, row, col, u, v) {
  const [top, bottom] = [grid.points[row], grid.points[row + 1]];
  return lerp(lerp(top[col], top[col + 1], u), lerp(bottom[col], bottom[col + 1], u), v);
}

// Pixel distance from the clicked point to the grid line that was not there before.
function missOfNewLine(grid, axis, click) {
  const sources = axis === "column" ? grid.srcXs : grid.srcYs;
  const index = sources.findIndex(value => !LINES.includes(value));
  assert.notEqual(index, -1, `a ${axis} was added`);
  const line = (axis === "column" ? grid.points.map(row => row[index]) : grid.points[index])
    .map(p => ({ x: p.x * WIDTH, y: p.y * HEIGHT }));
  const p = { x: click.x * WIDTH, y: click.y * HEIGHT };
  let miss = Infinity;
  for (let i = 0; i + 1 < line.length; i++) {
    const [a, b] = [line[i], line[i + 1]];
    const vx = b.x - a.x, vy = b.y - a.y;
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * vx + (p.y - a.y) * vy) / (vx * vx + vy * vy)));
    miss = Math.min(miss, Math.hypot(p.x - a.x - t * vx, p.y - a.y - t * vy));
  }
  return miss;
}

// Default 80% rectangle.
function rectangleGrid() {
  return { srcXs: [...LINES], srcYs: [...LINES], points: [0.1, 0.5, 0.9].map(y => [0.1, 0.5, 0.9].map(x => ({ x, y }))) };
}

// Projector tilted towards the table: top edge 0.3..0.7, bottom edge 0.1..0.9.
function keystoneGrid() {
  return {
    srcXs: [...LINES], srcYs: [...LINES],
    points: LINES.map(v => LINES.map(u => ({ x: 0.3 - 0.2 * v + (0.4 + 0.4 * v) * u, y: 0.1 + 0.8 * v }))),
  };
}

// Half-screen rectangle turned by 20 degrees with the rotate handle.
function rotatedGrid() {
  const angle = 20 * Math.PI / 180;
  return {
    srcXs: [...LINES], srcYs: [...LINES],
    points: LINES.map(v => LINES.map(u => {
      const dx = (u - 0.5) * 0.5 * WIDTH, dy = (v - 0.5) * 0.5 * HEIGHT;
      return {
        x: 0.5 + (dx * Math.cos(angle) - dy * Math.sin(angle)) / WIDTH,
        y: 0.5 + (dx * Math.sin(angle) + dy * Math.cos(angle)) / HEIGHT,
      };
    })),
  };
}

test("keystoned grid: 'Add line through this point' on an outer edge goes through the click", () => {
  for (const [row, col, along] of [[0, 0, 0.3], [2, 0, 0.1], [2, 1, 0.85]]) {
    const grid = keystoneGrid();
    const click = lerp(grid.points[row][col], grid.points[row][col + 1], along);
    openAlignMode(grid)(click, "Add line through this point");
    const miss = missOfNewLine(grid, "column", click);
    assert.ok(miss < 0.5, `row ${row}, ${along} along cell ${col}: new line is ${miss.toFixed(1)} px from the click`);
  }
});

test("rotated grid: lines added on a line and inside a cell go through the click", () => {
  const cases = [
    [g => lerp(g.points[0][0], g.points[1][0], 0.4), "Add line through this point", "row"],
    [g => lerp(g.points[0][1], g.points[0][2], 0.6), "Add line through this point", "column"],
    [g => pointInCell(g, 0, 0, 0.3, 0.6), "Add vertical line here", "column"],
    [g => pointInCell(g, 1, 1, 0.7, 0.2), "Add horizontal line here", "row"],
  ];
  for (const [clickOf, label, axis] of cases) {
    const grid = rotatedGrid();
    const click = clickOf(grid);
    openAlignMode(grid)(click, label);
    const miss = missOfNewLine(grid, axis, click);
    assert.ok(miss < 0.5, `${label}: new ${axis} is ${miss.toFixed(1)} px from the click`);
  }
});

test("keystoned grid: 'Add vertical line here' inside a cell goes through the click", () => {
  const grid = keystoneGrid();
  const click = pointInCell(grid, 1, 0, 0.25, 0.5);
  openAlignMode(grid)(click, "Add vertical line here");
  const miss = missOfNewLine(grid, "column", click);
  assert.ok(miss < 0.5, `new column is ${miss.toFixed(1)} px from the click`);
});

test("axis-aligned grid keeps its line placement, also for clicks beside the grid", () => {
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ≈ ${expected}`);

  let grid = rectangleGrid();
  openAlignMode(grid)({ x: 0.2, y: 0.3 }, "Add horizontal line here");
  near(grid.srcYs[1], 0.25);
  for (const point of grid.points[1]) near(point.y, 0.3);
  assert.deepEqual(Array.from(grid.points[1], point => point.x), [0.1, 0.5, 0.9]);

  grid = rectangleGrid();
  openAlignMode(grid)({ x: 0.8, y: 0.3 }, "Add vertical line here");
  near(grid.srcXs[2], 0.875);
  for (const row of grid.points) near(row[2].x, 0.8);

  // Left of the grid: the horizontal line is still added at the clicked height.
  grid = rectangleGrid();
  openAlignMode(grid)({ x: 0.05, y: 0.6 }, "Add horizontal line here");
  near(grid.srcYs[2], 0.625);
  for (const point of grid.points[2]) near(point.y, 0.6);

  // Above the grid there is no row band to split.
  grid = rectangleGrid();
  openAlignMode(grid)({ x: 0.3, y: 0.05 }, "Add horizontal line here");
  assert.deepEqual(grid.srcYs, LINES);
});

test("barrel-distorted grid: clicking exact outer corners does not add a spurious line", () => {
  const basePoints = [
    [{ x: 0.35, y: 0.30 }, { x: 0.50, y: 0.27 }, { x: 0.65, y: 0.30 }],
    [{ x: 0.32, y: 0.50 }, { x: 0.50, y: 0.50 }, { x: 0.68, y: 0.50 }],
    [{ x: 0.35, y: 0.70 }, { x: 0.50, y: 0.73 }, { x: 0.65, y: 0.70 }],
  ];
  for (const deg of [0, 20, 45, 90, 135, 180, 270]) {
    const a = deg * Math.PI / 180;
    const rotated = basePoints.map(row => row.map(p => {
      const dx = (p.x - 0.5) * WIDTH, dy = (p.y - 0.5) * HEIGHT;
      return {
        x: 0.5 + (dx * Math.cos(a) - dy * Math.sin(a)) / WIDTH,
        y: 0.5 + (dx * Math.sin(a) + dy * Math.cos(a)) / HEIGHT,
      };
    }));
    for (const [r, c] of [[0, 0], [0, 2], [2, 0], [2, 2]]) {
      const grid = { srcXs: [...LINES], srcYs: [...LINES], points: rotated.map(row => row.map(p => ({ ...p }))) };
      openAlignMode(grid)(grid.points[r][c], "Add line through this point");
      assert.deepEqual(grid.srcXs, LINES, `deg=${deg} corner (${r},${c}) must not add column`);
      assert.deepEqual(grid.srcYs, LINES, `deg=${deg} corner (${r},${c}) must not add row`);
    }
  }
});

test("clicks beside a non-uniform deformed grid extend the nearest cell by screen distance", () => {
  // Narrow outer-left column [0.10, 0.15] tilted upward, wide right column [0.15, 0.90] flat.
  const grid = {
    srcXs: [0, 0.0625, 1],
    srcYs: [...LINES],
    points: [
      [{ x: 0.10, y: 0.15 }, { x: 0.15, y: 0.10 }, { x: 0.90, y: 0.10 }],
      [{ x: 0.10, y: 0.55 }, { x: 0.15, y: 0.50 }, { x: 0.90, y: 0.50 }],
      [{ x: 0.10, y: 0.95 }, { x: 0.15, y: 0.90 }, { x: 0.90, y: 0.90 }],
    ],
  };
  // x=0.05 is 0.05 left of col 0 (nearest) and 0.10 left of col 1.
  // Extending col 0 left to x=0.05 maps row-0 band to y in [0.20, 0.60], so y=0.35 -> t=0.375 -> srcY=0.1875.
  openAlignMode(grid)({ x: 0.05, y: 0.35 }, "Add horizontal line here");
  assert.equal(grid.srcYs.length, 4);
  assert.ok(Math.abs(grid.srcYs[1] - 0.1875) < 1e-9, `expected nearest col 0 (srcY=0.1875), got ${grid.srcYs[1]}`);
});
