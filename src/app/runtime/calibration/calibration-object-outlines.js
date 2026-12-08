import { distance, fitMap, percentile } from "./calibration-math.js";
import { projectedOutlineOffset, sample, sampleRgb } from "./calibration-room-outlines.js";
import { findEdge, tableEdgeSignal } from "./printed-board-detail.js";
import { combineEdgeDisplacements, edgeDisplacement } from "./calibration-board-perimeter.js";
import { placeProjectionObjectPose, validProjectionObjectCorners, validProjectionObjectOutline } from "../../lib/domain/projection-objects.js";

const between = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

// Detect a physical cut edge along a tile side whose normal points OUTWARD
// (+across = outside on the table, -across = inside on the tile).
function detectOutwardEdge(frame, position, span, search, scale = 1) {
  if (frame.rgba) {
    const rgbSignal = tableEdgeSignal((along, inwardAcross) =>
      sampleRgb(frame, position(along / span, -inwardAcross)), span, search, scale);
    const rgbEdge = rgbSignal && findEdge(rgbSignal, span, search, { narrow: true, sign: 1 });
    if (rgbEdge) return t => -rgbEdge(t);
  }
  return findEdge((along, across) => sample(frame, position(along / span, across)), span, search, { narrow: true });
}

function offsetPolygon(vertices, outwardDelta) {
  const sides = contourSides(vertices);
  const limit = Math.abs(outwardDelta) * 2.5;
  return vertices.map((point, i) => {
    const n1 = sides[i].normal;
    const n2 = sides.at(i - 1).normal;
    const denom = 1 + n1.x * n2.x + n1.y * n2.y;
    if (denom <= 0.15) return { x: point.x + n1.x * outwardDelta, y: point.y + n1.y * outwardDelta };
    const x = ((n1.x + n2.x) * outwardDelta) / denom;
    const y = ((n1.y + n2.y) * outwardDelta) / denom;
    const length = Math.hypot(x, y);
    if (!Number.isFinite(length) || length === 0) return point;
    const clamp = length > limit ? limit / length : 1;
    return { x: point.x + x * clamp, y: point.y + y * clamp };
  });
}

function fitEdgeOffsets(cv, constraints, origin, scale) {
  // Edge evidence constrains only the movement perpendicular to that edge.
  // A corner can move along the top edge when the left edge grows outward.
  const rows = constraints.map(({ at, normal }) => {
    const x = (at.x - origin.x) / scale, y = (at.y - origin.y) / scale;
    return [normal.x * x, normal.x * y, normal.x, normal.y * x, normal.y * y, normal.y];
  });
  const prior = Array.from({ length: 6 }, (_, index) => Array.from({ length: 6 }, (_, col) => col === index ? 0.12 : 0));
  const system = cv.matFromArray(rows.length + 6, 6, cv.CV_64F, [...rows, ...prior].flat());
  const values = cv.matFromArray(rows.length + 6, 1, cv.CV_64F, [...constraints.map(item => item.offset), ...Array(6).fill(0)]);
  const coefficients = new cv.Mat();
  try {
    if (!cv.solve(system, values, coefficients, cv.DECOMP_SVD)) return null;
    const [a, b, c, d, e, f] = coefficients.data64F;
    return ({ x, y }) => ({
      x: x + a * (x - origin.x) / scale + b * (y - origin.y) / scale + c,
      y: y + d * (x - origin.x) / scale + e * (y - origin.y) / scale + f,
    });
  } finally {
    system.delete();
    values.delete();
    coefficients.delete();
  }
}

// Artwork establishes identity and orientation. The visible cut edges can
// extend past the print or differ from the reference artwork's crop.
export function measureObjectOutline(cv, frame, polygon, cameraCorners) {
  const toPixel = ([x, y]) => ({ x: x * frame.width, y: y * frame.height });
  const toCamera = ({ x, y }) => [x / frame.width, y / frame.height];
  const corners = cameraCorners.map(toPixel);
  const contour = placeProjectionObjectPose(polygon, { corners: cameraCorners }).map(toPixel);
  const shortSide = Math.min(distance(corners[0], corners[1]), distance(corners[1], corners[2]));
  const search = Math.min(28, Math.max(8, Math.round(shortSide * 0.19)));
  const sides = contour.flatMap((start, index) => {
    const end = contour[(index + 1) % contour.length];
    const span = distance(start, end);
    if (span < 31) return [];
    const normal = { x: (end.y - start.y) / span, y: (start.x - end.x) / span };
    const position = (t, offset) => {
      const { x, y } = between(start, end, t);
      return { x: x + normal.x * offset, y: y + normal.y * offset };
    };
    const edge = detectOutwardEdge(frame, position, span, search, 1);
    if (!edge) return [];
    return [[0.15, 0.38, 0.62, 0.85].map(t => ({ at: position(t, 0), normal, offset: edge(t) }))];
  });
  if (sides.length < 3) return cameraCorners;
  try {
    const fit = fitEdgeOffsets(cv, sides.flat(), between(corners[0], corners[2], 0.5), shortSide);
    if (!fit || sides.some(side => side.filter(({ at, normal, offset }) => {
      const { x, y } = fit(at);
      return Math.abs((x - at.x) * normal.x + (y - at.y) * normal.y - offset) <= 3.5;
    }).length < 2)) return cameraCorners;
    const fitted = corners.map(fit);
    const result = fitted.map(toCamera);
    if (!validProjectionObjectCorners(result) || fitted.some((point, i) => distance(point, corners[i]) > 1.4 * search)) {
      return cameraCorners;
    }
    return result;
  } catch {
    return cameraCorners;
  }
}

function dotTargets(contour) {
  const xs = contour.map(point => point.x), ys = contour.map(point => point.y);
  const left = Math.min(...xs), top = Math.min(...ys);
  const width = Math.max(...xs) - left, height = Math.max(...ys) - top;
  const padding = Math.max(12, Math.min(width, height) * 0.08);
  const ysAt = [-padding, height / 3, 2 * height / 3, height + padding];
  const xsAt = [-padding, width / 3, 2 * width / 3, width + padding];
  return ysAt.flatMap((y, row) => xsAt.map((x, col) => ({ x: left + x, y: top + y, row, col })));
}

function matchDots(probes, dots) {
  const matches = [];
  const remaining = new Set(probes);
  const available = new Set(dots);
  const pairs = probes.flatMap(probe => dots.map(dot => ({ probe, dot, error: distance(probe.target, dot) })))
    .filter(({ error }) => error < 44).sort((a, b) => a.error - b.error);
  for (const pair of pairs) {
    if (remaining.has(pair.probe) && available.has(pair.dot)) {
      matches.push(pair);
      remaining.delete(pair.probe);
      available.delete(pair.dot);
    }
  }
  return matches;
}

export async function measureObjectProjection(cv, { toProjector, contour, size, captureDots }) {
  const targets = dotTargets(contour);
  async function measure(targets, project, pass) {
    const probes = targets.map(target => ({ target, output: project(target) }))
      .filter(({ output }) => output.x >= 0 && output.y >= 0 && output.x <= size.width && output.y <= size.height);
    if (probes.length < 3) return [];
    const detections = await captureDots(probes.map(({ output }) => ({ x: output.x / size.width, y: output.y / size.height })), pass);
    return matchDots(probes, detections);
  }
  // Alternate a sparse checkerboard so close spots and tile edges do not
  // merge into a single component. Fit the local surface from real centroids.
  const first = await measure(targets.filter(({ row, col }) => (row + col) % 2 === 0), toProjector, 1);
  const second = await measure(targets.filter(({ row, col }) => (row + col) % 2 === 1), toProjector, 2);
  const matches = [...first, ...second];
  let fit;
  try {
    const pairs = matches.map(({ probe, dot }) => ({ src: dot, dst: probe.output, target: probe.target }));
    const spread = distance(targets[0], targets.at(-1));
    fit = fitMap(cv, pairs, 3.5, 6, spread / 3);
  } catch {
    return toProjector;
  }
  const quadrants = new Set(fit.inliers.map(({ target }) => Math.floor(target.row / 2) * 2 + Math.floor(target.col / 2)));
  if (quadrants.size < 4) return toProjector;
  const anchors = targets.filter(({ row, col }) => [0, 3].includes(row) && [0, 3].includes(col));
  anchors.push(between(targets[0], targets.at(-1), 0.5));
  const verified = await measure(anchors, fit.at, 3);
  if (verified.length < 3 || percentile(verified.map(match => match.error), 0.9) > 5) return toProjector;
  return fit.at;
}

function contourSides(contour) {
  return contour.map((start, index) => {
    const end = contour[(index + 1) % contour.length];
    const span = distance(start, end);
    const tangent = { x: (end.x - start.x) / span, y: (end.y - start.y) / span };
    const normal = { x: tangent.y, y: -tangent.x };
    return { span, normal, tangent, at: t => between(start, end, t) };
  });
}

function cutContour(frame, contour, scale) {
  const search = Math.round(9 * scale);
  const sides = contourSides(contour).map(({ span, at, normal }) => {
    if (span < 13 * scale) return null;
    const edge = detectOutwardEdge(frame, (t, across) => {
      const { x, y } = at(t);
      return { x: x + normal.x * across, y: y + normal.y * across };
    }, span, search, scale);
    return edge && (t => ({ ...normal, delta: edge(t) }));
  });
  if (sides.filter(Boolean).length < 3) return contour;
  return contour.map((point, i) => {
    const { x, y } = combineEdgeDisplacements(sides[i]?.(0), sides.at(i - 1)?.(1));
    return Math.hypot(x, y) <= search * 1.25 ? { x: point.x + x, y: point.y + y } : point;
  });
}

export async function refineObjectProjection({ contour, size, dark, project, scale, captureOutline }) {
  const physical = cutContour(dark, contour, scale);
  const sides = contourSides(physical);
  const majorSpans = sides.map(side => side.span).filter(span => span >= 12 * scale);
  const shortSpan = majorSpans.length ? Math.min(...majorSpans) : 0;
  // Project the calibration guide slightly inside the flat top of the tile so
  // bright/saturated white tables and cardboard edge thickness cannot bias it.
  let guidePx = shortSpan >= 30 * scale ? Math.min(3.5 * scale, shortSpan * 0.08) : 0;
  const edgeInset = shortSpan >= 30 * scale ? Math.min(1.4 * scale, shortSpan * 0.01) : 0;
  const projectorPath = vertices => vertices.map(point => {
    const { x, y } = project(point);
    return { x: x / size.width, y: y / size.height };
  });
  const inside = path => validProjectionObjectOutline(path.map(({ x, y }) => [x, y]));
  if (guidePx > 0 && !inside(projectorPath(offsetPolygon(physical, -(edgeInset + guidePx))))) guidePx = 0;
  const targetOffset = -(edgeInset + guidePx);

  const anchors = sides.map(({ span, at, normal, tangent }) => {
    if (span < 12 * scale) return [];
    const count = Math.max(6, Math.min(20, Math.floor(span / (4 * scale))));
    const marginT = Math.min(0.22, Math.max(0.08, (guidePx + 2.5 * scale) / span));
    return Array.from({ length: count }, (_, index) => {
      const t = marginT + (1 - 2 * marginT) * (count > 1 ? index / (count - 1) : 0.5);
      return { t, origin: at(t), normal, tangent, perimeter: true };
    });
  });

  async function measure(outlineVertices, pass) {
    const guideVertices = guidePx > 0 ? offsetPolygon(outlineVertices, -guidePx) : outlineVertices;
    const guidePath = projectorPath(guideVertices);
    if (!inside(guidePath)) return null;
    const frame = await captureOutline(guidePath, pass);
    if (dark.width !== frame.width || dark.height !== frame.height) throw new Error("Camera size changed during calibration.");
    return anchors.map(side => side.flatMap(anchor => {
      const value = projectedOutlineOffset(frame, dark, anchor, {
        reach: Math.round(12 * scale), center: targetOffset, normalizeLight: true,
      });
      return value === null ? [] : [{ anchor, delta: targetOffset - value }];
    }));
  }
  let vertices = edgeInset > 0 ? offsetPolygon(physical, -edgeInset) : physical;
  let path = projectorPath(vertices);
  if (!inside(path)) {
    vertices = physical;
    path = projectorPath(vertices);
    if (!inside(path)) return null;
  }
  let readings = await measure(vertices, 1);
  if (!readings) return path;
  for (let pass = 2; pass <= 5; pass++) {
    if (readings.filter(side => side.length >= 4).length < 3 ||
        percentile(readings.flat().map(item => Math.abs(item.delta)), 0.90) <= 0.65 * scale) break;
    const edgeAt = (index, step) => {
      const count = readings.length;
      const direct = readings[(index + count) % count];
      const t = step > 0 ? 0 : 1;
      if (direct.length) return edgeDisplacement(direct, t, scale, 0.45);
      const neighbor = readings[(index + step + count) % count];
      return neighbor.length ? edgeDisplacement(neighbor, t, scale, 0.45) : null;
    };
    const candidate = vertices.map((point, i) => {
      const { x, y } = combineEdgeDisplacements(edgeAt(i, 1), edgeAt(i - 1, -1));
      const limit = Math.max(1, Math.hypot(x, y) / (5 * scale));
      return { x: point.x + x / limit, y: point.y + y / limit };
    });
    const nextPath = projectorPath(candidate);
    if (!inside(nextPath)) break;
    const next = await measure(candidate, pass);
    if (!next) break;
    const before = new Map(readings.flat().map(item => [item.anchor, Math.abs(item.delta)]));
    const retained = next.flat().filter(item => before.has(item.anchor));
    if (retained.length < 0.85 * before.size) break;
    const previousError = percentile(retained.map(item => before.get(item.anchor)), 0.90);
    const nextError = percentile(retained.map(item => Math.abs(item.delta)), 0.90);
    const improvement = retained.reduce((sum, item) => sum + before.get(item.anchor) - Math.abs(item.delta), 0);
    if (nextError > previousError + 0.2 * scale ||
        (nextError > previousError - 0.15 * scale && improvement < retained.length * 0.1 * scale)) break;
    vertices = candidate;
    path = nextPath;
    readings = next;
  }
  return path;
}
