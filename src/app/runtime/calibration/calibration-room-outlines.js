import { distance, gridPoint, normalizeGrid, percentile, updateGrid } from "./calibration-math.js";
import { findEdge, tableEdgeSignal } from "./printed-board-detail.js";

const MAX_GRID_LINES = 16;
const CORNERS = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];

function pointOn(a, b, t) {
  return { x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) };
}

export function sample(frame, { x, y }) {
  const col = Math.floor(x);
  const row = Math.floor(y);
  if (col < 0 || row < 0 || col + 1 >= frame.width || row + 1 >= frame.height) return NaN;
  const index = row * frame.width + col;
  const u = x - col;
  const v = y - row;
  const { pixels, width } = frame;
  return (1 - v) * (pixels[index] * (1 - u) + pixels[index + 1] * u) +
    v * (pixels[index + width] * (1 - u) + pixels[index + width + 1] * u);
}

export function sampleRgb(frame, { x, y }) {
  if (!frame.rgba) return null;
  const col = Math.floor(x);
  const row = Math.floor(y);
  if (col < 0 || row < 0 || col + 1 >= frame.width || row + 1 >= frame.height) return null;
  const u = x - col;
  const v = y - row;
  const i00 = 4 * (row * frame.width + col);
  const i10 = i00 + 4;
  const i01 = i00 + 4 * frame.width;
  const i11 = i01 + 4;
  const rgba = frame.rgba;
  return [0, 1, 2].map(c =>
    (1 - v) * (rgba[i00 + c] * (1 - u) + rgba[i10 + c] * u) +
    v * (rgba[i01 + c] * (1 - u) + rgba[i11 + c] * u));
}

function shifted(point, normal, amount, tangent, along = 0) {
  return { x: point.x + normal.x * amount + tangent.x * along, y: point.y + normal.y * amount + tangent.y * along };
}

function stripe(read, offset) {
  return (read(offset, -3) + read(offset, 0) + read(offset, 3)) / 3;
}

function signature(read, offset) {
  const values = Array.from({ length: 11 }, (_, i) => stripe(read, offset + i - 5));
  return values.slice(1).map((value, i) => value - values[i]);
}

function correlation(a, b) {
  const a2 = a.reduce((sum, value) => sum + value * value, 0);
  const b2 = b.reduce((sum, value) => sum + value * value, 0);
  return a.reduce((sum, value, i) => sum + value * b[i], 0) / Math.sqrt(a2 * b2);
}

function peakOffset(values, index) {
  const divisor = values[index - 1] - 2 * values[index] + values[index + 1];
  if (!(divisor < -1e-6)) return 0;
  return Math.max(-0.5, Math.min(0.5, (values[index - 1] - values[index + 1]) / (2 * divisor)));
}

function printedTarget(board, reference, dark, source, start, end) {
  const origin = board.at(source);
  const a = board.at(start);
  const b = board.at(end);
  const length = distance(a, b);
  const tangent = { x: (b.x - a.x) / length, y: (b.y - a.y) / length };
  const normal = { x: -tangent.y, y: tangent.x };
  const nextX = board.at({ x: source.x + 1 / (reference.width - 1), y: source.y });
  const nextY = board.at({ x: source.x, y: source.y + 1 / (reference.height - 1) });
  const dx = { x: nextX.x - origin.x, y: nextX.y - origin.y };
  const dy = { x: nextY.x - origin.x, y: nextY.y - origin.y };
  const determinant = dx.x * dy.y - dx.y * dy.x;
  if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-6) return null;
  const print = { x: source.x * (reference.width - 1), y: source.y * (reference.height - 1) };
  const referenceAt = (across, along) => {
    const offset = shifted({ x: 0, y: 0 }, normal, across, tangent, along);
    return sample(reference, {
      x: print.x + (offset.x * dy.y - dy.x * offset.y) / determinant,
      y: print.y + (dx.x * offset.y - offset.x * dx.y) / determinant,
    });
  };
  const template = signature(referenceAt, 0);
  const strongest = Math.max(...template.map(Math.abs));
  const atContour = Math.max(...template.slice(2, 8).map(Math.abs));
  if (!(atContour >= Math.max(4, strongest * 0.48))) return null;

  const cameraAt = (across, along) => sample(dark, shifted(origin, normal, across, tangent, along));
  const reach = 5;
  const correlationByOffset = Array.from({ length: reach * 2 + 1 }, (_, index) => {
    const offset = index - reach;
    return correlation(template, signature(cameraAt, offset)) - 0.012 * Math.abs(offset);
  });
  const best = correlationByOffset.reduce((previous, score, index) =>
    score > (correlationByOffset[previous] ?? 0.64) ? index : previous, -1);
  if (best < 1 || best >= reach * 2) return null;
  const alternative = Math.max(...correlationByOffset.filter((_, index) => Math.abs(index - best) >= 2));
  if (correlationByOffset[best] - alternative < 0.045) return null;
  const offset = best - reach + peakOffset(correlationByOffset, best);
  return { source, origin, tangent, normal, offset };
}

function roomPolygons(rooms, board, reference, dark, includePerimeter) {
  let remaining = 4000 - (includePerimeter ? 4 * (MAX_GRID_LINES - 1) : 0);
  return rooms.slice(0, includePerimeter ? 99 : 100).flatMap(room => {
    if (!Array.isArray(room.polygon) || room.polygon.length < 3 || room.polygon.some(point => !Array.isArray(point) ||
      !point.slice(0, 2).every(value => Number.isFinite(value) && value >= 0 && value <= 1) || point.length < 2)) return [];
    const polygon = room.polygon.map(([x, y]) => ({ x, y }));
    const path = [];
    const anchors = [];
    for (const [i, start] of polygon.entries()) {
      const end = polygon[(i + 1) % polygon.length];
      const length = distance(board.at(start), board.at(end));
      const segments = Math.max(1, Math.ceil(length / 9));
      for (let k = 0; k < segments; k++) path.push(pointOn(start, end, k / segments));
      const count = Math.floor(length / 14);
      for (let k = 0; k < count; k++) {
        const source = pointOn(start, end, (k + 0.5) / count);
        if (Math.min(source.x, source.y, 1 - source.x, 1 - source.y) < 0.035) continue;
        const anchor = printedTarget(board, reference, dark, source, start, end);
        if (anchor) anchors.push(anchor);
      }
    }
    if (anchors.length < 3 || path.length > remaining) return [];
    remaining -= path.length;
    return [{ path, anchors }];
  });
}

export function perimeterPath({ srcXs, srcYs }) {
  // Follow the actual mesh vertices so the line shows the rendered edge,
  // including any non-uniform lines inserted near printed indicators.
  return [
    ...srcXs.slice(0, -1).map(x => ({ x, y: 0 })),
    ...srcYs.slice(0, -1).map(y => ({ x: 1, y })),
    ...srcXs.slice(1).reverse().map(x => ({ x, y: 1 })),
    ...srcYs.slice(1).reverse().map(y => ({ x: 0, y })),
  ];
}

const perimeterSamples = Array.from({ length: 24 }, (_, i) => (i + 1) / 25);

export function perimeterAnchors(board, dark, { samples = perimeterSamples, scale = 1, fine = false, searchPx = 9 } = {}) {
  return CORNERS.map((start, side) => {
    const end = CORNERS[(side + 1) % CORNERS.length];
    const span = distance(board.at(start), board.at(end));
    const anchorAt = t => {
      const source = pointOn(start, end, t);
      const a = board.at(pointOn(start, end, t - 0.015));
      const b = board.at(pointOn(start, end, t + 0.015));
      const length = distance(a, b);
      const tangent = { x: (b.x - a.x) / length, y: (b.y - a.y) / length };
      return { t, source, origin: board.at(source), tangent, normal: { x: -tangent.y, y: tangent.x }, perimeter: true };
    };
    // Work in the camera's native image. The coarse artwork fit and the
    // rectified image can put the edge a few pixels inside the actual cut.
    const strips = new Map();
    const stripAt = along => {
      if (!strips.has(along)) strips.set(along, anchorAt(along / span));
      return strips.get(along);
    };
    const search = Math.round(searchPx * scale);
    const readGray = (along, across) => {
      const { origin, normal, tangent } = stripAt(along);
      return sample(dark, shifted(origin, normal, across, tangent));
    };
    const rgbSignal = dark.rgba ? tableEdgeSignal((along, across) => {
      const { origin, normal, tangent } = stripAt(along);
      return sampleRgb(dark, shifted(origin, normal, across, tangent));
    }, span, search, scale) : null;
    const rgbEdge = rgbSignal && findEdge(rgbSignal, span, search, { narrow: true, sign: 1 });
    const edge = rgbEdge ?? findEdge(readGray, span, search, { narrow: true });
    const useRgb = Boolean(rgbEdge);
    let sideSign = 1;
    if (fine && edge && !useRgb) {
      const diffs = samples.map(t => {
        const anchor = anchorAt(t);
        const o = edge(t);
        const read = across => stripe((amount, along) =>
          sample(dark, shifted(anchor.origin, anchor.normal, amount, anchor.tangent, along)), across);
        return read(o - 3 * scale) - read(o + 3 * scale);
      }).filter(Number.isFinite);
      sideSign = diffs.length ? Math.sign(percentile(diffs, 0.5)) || 1 : 1;
    }
    const raw = samples.map(t => {
      const anchor = anchorAt(t);
      const offset = edge?.(t) ?? 0;
      if (!fine || !edge) return { ...anchor, offset };
      const atAlong = Math.round(t * span);
      const read = across => useRgb
        ? (rgbSignal(atAlong - 3, across) + rgbSignal(atAlong, across) + rgbSignal(atAlong + 3, across)) / 3
        : stripe((amount, along) =>
          sample(dark, shifted(anchor.origin, anchor.normal, amount, anchor.tangent, along)), across);
      const reach = Math.ceil(2 * scale);
      const gradients = Array.from({ length: 2 * reach + 1 }, (_, index) => {
        const across = offset + index - reach;
        return sideSign * (read(across - 1) - read(across + 1)) - 1.8 * Math.abs(index - reach);
      });
      const peak = gradients.indexOf(Math.max(...gradients));
      const snap = peak > 0 && peak < gradients.length - 1 && gradients[peak] > 13
        ? offset + peak - reach + peakOffset(gradients, peak) : offset;
      const limit = 1.25 * scale;
      const measured = Math.max(offset - limit, Math.min(offset + limit, snap));
      return { ...anchor, offset: measured };
    });
    if (!fine || raw.length < 3) return raw;
    return raw.map((item, i) => {
      if (i === 0 || i === raw.length - 1) return item;
      return { ...item, offset: percentile([raw[i - 1].offset, item.offset, raw[i + 1].offset], 0.5) };
    });
  });
}

function lineCenter(profile, peak, normalizeLight) {
  const finite = profile.filter(Number.isFinite);
  const baseline = percentile(finite, 0.25);
  const range = profile[peak] - baseline;
  const threshold = baseline + (normalizeLight ? range * 0.45 : Math.max(14, Math.min(32, range * 0.21)));
  let left = peak, right = peak;
  while (left > 0 && Number.isFinite(profile[left]) && profile[left] > threshold) left--;
  while (right < profile.length - 1 && Number.isFinite(profile[right]) && profile[right] > threshold) right++;
  if (
    left === 0 || right === profile.length - 1 || right - left < 2
    || !Number.isFinite(profile[left]) || !Number.isFinite(profile[right])
  ) return peak + peakOffset(profile, peak);
  const a = left + (threshold - profile[left]) / (profile[left + 1] - profile[left]);
  const b = right - (threshold - profile[right]) / (profile[right - 1] - profile[right]);
  return (a + b) / 2;
}

export function projectedOutlineOffset(frame, dark, { origin, normal, tangent, perimeter },
  { reach = 10, center = 0, normalizeLight = false } = {}) {
  const profile = Array.from({ length: reach * 2 + 1 }, (_, index) => stripe((across, along) => {
    const position = shifted(origin, normal, across, tangent, along);
    const unlit = sample(dark, position);
    const lit = sample(frame, position);
    const difference = lit - unlit;
    // At a physical rim the unlit table may already be much brighter than
    // the board (or even near 255 in bright room light). Compare the fraction
    // of available brightness and treat sensor-clipped table pixels as hits so
    // the measured line is never pulled inward and pushed off the board.
    if (!normalizeLight) return difference;
    const headroom = 255 - unlit;
    if (unlit >= 215 && lit >= 247 && difference >= Math.max(3, headroom * 0.5)) return 220;
    return difference * 255 / Math.max(35, headroom);
  }, center + index - reach));
  const finiteValues = profile.filter(Number.isFinite);
  if (finiteValues.length < Math.max(7, reach)) return null;
  let peak = -1;
  let peakVal = -Infinity;
  for (let i = 1; i < profile.length - 1; i++) {
    if (Number.isFinite(profile[i]) && profile[i] > peakVal) {
      peakVal = profile[i];
      peak = i;
    }
  }
  if (
    peak < 1 || peak >= reach * 2
    || !Number.isFinite(profile[peak - 1]) || !Number.isFinite(profile[peak + 1])
    || peakVal - percentile(finiteValues, 0.50) < 18
  ) return null;
  return (perimeter ? lineCenter(profile, peak, normalizeLight) : peak + peakOffset(profile, peak)) - reach + center;
}

function observeOutline(frame, dark, anchor, grid, projector) {
  const { origin, normal, tangent, offset, source, perimeter } = anchor;
  const observedOffset = projectedOutlineOffset(frame, dark, anchor, { normalizeLight: Boolean(perimeter) });
  if (observedOffset === null) return null;
  const error = Math.abs(offset - observedOffset);
  if (error > 10) return null;
  const at = gridPoint(grid, source.x, source.y);
  const target = shifted(origin, normal, offset, tangent);
  const observed = shifted(origin, normal, observedOffset, tangent);
  const correction = projector.correction(at, target, observed);
  const step = Math.max(1, Math.hypot(correction.x, correction.y) / 6);
  return { anchor, source, error, delta: { x: correction.x / step, y: correction.y / step } };
}

function addIndicatorLines(grid, matches) {
  const srcXs = [...grid.srcXs];
  const srcYs = [...grid.srcYs];
  for (const { source, error } of matches.toSorted((a, b) => b.error - a.error)) {
    if (error < 0.8) break;
    for (const [coordinate, lines] of [[source.x, srcXs], [source.y, srcYs]]) {
      if (lines.length < MAX_GRID_LINES && lines.every(line => Math.abs(line - coordinate) >= 0.016)) {
        lines.push(coordinate);
      }
    }
  }
  srcXs.sort((a, b) => a - b);
  srcYs.sort((a, b) => a - b);
  return { srcXs, srcYs, points: srcYs.map(y => srcXs.map(x => gridPoint(grid, x, y))) };
}

function observeIndicators(grid, indicators, detected, projector) {
  const remaining = new Set(detected);
  return indicators.flatMap(anchor => {
    let best;
    let error = 14;
    for (const dot of remaining) {
      const d = distance(anchor.target, dot);
      if (d < error) { best = dot; error = d; }
    }
    if (!best) return [];
    remaining.delete(best);
    const { source, target } = anchor;
    const delta = projector.correction(gridPoint(grid, source.x, source.y), target, best);
    const limit = Math.max(1, Math.hypot(delta.x, delta.y) / 7);
    return [{ anchor, source, error, delta: { x: delta.x / limit, y: delta.y / limit }, weight: 18, radius: 0.052 }];
  });
}

function compare(before, after, minimum) {
  if (!before.length) return { gain: 0, p90: 0, worst: 0 };
  const previous = new Map(before.map(match => [match.anchor, match.error]));
  const paired = after.filter(match => previous.has(match.anchor));
  if (paired.length < Math.min(minimum, before.length) || paired.length < before.length * 0.85) return null;
  const errors = paired.map(match => match.error);
  const changes = paired.map(match => previous.get(match.anchor) - match.error);
  return {
    gain: changes.reduce((sum, change) => sum + change, 0) / changes.length,
    p90: percentile(paired.map(match => previous.get(match.anchor)), 0.90) - percentile(errors, 0.90),
    worst: Math.min(...changes),
  };
}

function summary(matches) {
  return matches.length ? { count: matches.length, error: percentile(matches.map(match => match.error), 0.90) } : null;
}

export async function refineRoomOutlines({ measured, board, projector, reference, dark, rooms, indicators = [],
  includePerimeter = false, size, capture, captureIndicators }) {
  const polygons = roomPolygons(rooms, board, reference, dark, includePerimeter);
  const anchors = polygons.flatMap((polygon, room) => polygon.anchors.map(anchor => ({ ...anchor, room })));
  const sides = includePerimeter && board.edges === 4 ? perimeterAnchors(board, dark) : [];
  async function measure(grid, pass) {
    const project = ({ x, y }) => {
      const point = gridPoint(grid, x, y);
      return { x: point.x / size.width, y: point.y / size.height };
    };
    let outlines = [];
    let markers = [];
    let edges = [];
    if (polygons.length || includePerimeter) {
      const paths = polygons.map(({ path }) => path.map(project));
      if (includePerimeter) paths.push(perimeterPath(grid).map(project));
      const frame = await capture(paths, pass);
      outlines = anchors.map(anchor => observeOutline(frame, dark, anchor, grid, projector)).filter(Boolean);
      if (outlines.length < 12 || new Set(outlines.map(({ anchor }) => anchor.room)).size < 3) outlines = [];
      edges = sides.map(side => {
        const samples = side.map(anchor => observeOutline(frame, dark, anchor, grid, projector)).filter(Boolean);
        // A reflection or a piece next to the board can hide part of a side.
        // Require samples near both ends before trusting that side's correction.
        return samples.length >= 8 && samples[0].anchor.t <= 0.24 && samples.at(-1).anchor.t >= 0.76 ? samples : [];
      });
    }
    if (indicators.length && captureIndicators) {
      const dots = await captureIndicators(indicators.map(({ source }) => project(source)));
      markers = observeIndicators(grid, indicators, dots, projector);
    }
    return { grid, outlines, markers, edges };
  }

  let best = await measure(measured.grid, 1);
  for (let pass = 2; pass <= (sides.length ? 4 : 3); pass++) {
    const { outlines, markers, edges } = best;
    const edgeMatches = edges.flat();
    const upper = outlines.filter(match => match.source.y <= 0.25);
    if ((summary(outlines)?.error ?? 0) < 0.9 && (summary(markers)?.error ?? 0) < 0.7 &&
        (summary(edgeMatches)?.error ?? 0) < 0.9) break;
    const sculpted = addIndicatorLines(best.grid, markers);
    const weighted = outlines.map(match => ({ ...match, weight: match.source.y <= 0.25 ? 1.75 : 1 }));
    const candidate = updateGrid(sculpted, { matches: [...weighted, ...markers] }, { lockEdges: true, edgeMatches });
    try {
      normalizeGrid(candidate, size);
    } catch {
      break;
    }
    const next = await measure(candidate, pass);
    const overall = compare(outlines, next.outlines, 12);
    const top = compare(upper, next.outlines, 8);
    const lights = compare(markers, next.markers, 1);
    const border = compare(edgeMatches, next.edges.flat(), 12);
    const edgeChecks = edges.map((side, index) => compare(side, next.edges[index], 8));
    if (!overall || !top || !lights || overall.p90 < -0.20 || top.p90 < -0.22 ||
        lights.gain < -0.12 || lights.worst < -0.85 || !border ||
        edgeChecks.some(side => !side || side.p90 < -0.5 || side.worst < -2)) break;
    if (!(overall.p90 >= 0.15 && overall.gain >= 0.06) &&
        !(top.p90 >= 0.20 && top.gain >= 0.06) && !(lights.gain >= 0.25) &&
        !(border.p90 >= 0.18 && border.gain >= 0.10)) break;
    best = next;
  }
  const perimeter = summary(best.edges.flat());
  if (perimeter) perimeter.sides = best.edges.filter(side => side.length).length;
  return { ...measured, grid: best.grid, outline: summary(best.outlines), indicators: summary(best.markers), perimeter };
}
