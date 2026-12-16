import { refinePrintedBoard } from "./printed-board-detail.js";

const DOT_COLUMNS = 9;
const DOT_ROWS = 7;
const DOT_THRESHOLD = 38;
const GRID_LEVELS = [{ size: 5, target: 4.5 }, { size: 9, target: 3 }, { size: 13, target: 2.2 }];

export const projectorDots = Array.from({ length: DOT_COLUMNS * DOT_ROWS }, (_, index) => ({
  id: index + 1,
  x: (index % DOT_COLUMNS + 0.5) / DOT_COLUMNS,
  y: (Math.floor(index / DOT_COLUMNS) + 0.5) / DOT_ROWS,
}));
export const DOT_BITS = Math.ceil(Math.log2(projectorDots.length + 1));

// Perimeter anchor dots right along the physical projector beam borders (margin = 1.4%)
// so wide-angle camera/projector optics near y=0, y=1, x=0, x=1 are measured directly
// instead of extrapolated from the interior 9x7 grid (which stops 7.1% from top/bottom).
const BOUNDARY_DOT_MARGIN = 0.014;
export const PROJECTOR_BOUNDARY_DOTS = Object.freeze([
  ...[0.06, 0.17, 0.28, 0.39, 0.50, 0.61, 0.72, 0.83, 0.94].map((x, i) => ({ id: 1001 + i, side: "top", x, y: BOUNDARY_DOT_MARGIN })),
  ...[0.06, 0.17, 0.28, 0.39, 0.50, 0.61, 0.72, 0.83, 0.94].map((x, i) => ({ id: 1011 + i, side: "bottom", x, y: 1 - BOUNDARY_DOT_MARGIN })),
  ...[0.16, 0.33, 0.50, 0.67, 0.84].map((y, i) => ({ id: 1021 + i, side: "left", x: BOUNDARY_DOT_MARGIN, y })),
  ...[0.16, 0.33, 0.50, 0.67, 0.84].map((y, i) => ({ id: 1031 + i, side: "right", x: 1 - BOUNDARY_DOT_MARGIN, y })),
]);

// Crisp full-beam perimeter frame (2px inside [0..1]x[0..1] on 1080p) used during table
// calibration to directly observe all 4 physical projector edges in camera space.
export const BEAM_BORDER_MARGIN = 0.002;
export const PROJECTOR_BEAM_BORDER_PATH = Object.freeze([
  { x: BEAM_BORDER_MARGIN, y: BEAM_BORDER_MARGIN },
  { x: 1 - BEAM_BORDER_MARGIN, y: BEAM_BORDER_MARGIN },
  { x: 1 - BEAM_BORDER_MARGIN, y: 1 - BEAM_BORDER_MARGIN },
  { x: BEAM_BORDER_MARGIN, y: 1 - BEAM_BORDER_MARGIN },
]);

export function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function percentile(values, p) {
  return values.toSorted((a, b) => a - b)[Math.max(0, Math.ceil(values.length * p) - 1)];
}

export function projectPoint(matrix, point) {
  const [a, b, c, d, e, f, g, h, i] = matrix;
  const z = g * point.x + h * point.y + i;
  return { x: (a * point.x + b * point.y + c) / z, y: (d * point.x + e * point.y + f) / z };
}

function invert([a, b, c, d, e, f, g, h, i]) {
  const complement = [e*i-f*h, c*h-b*i, b*f-c*e, f*g-d*i, a*i-c*g, c*d-a*f, d*h-e*g, b*g-a*h, a*e-b*d];
  const det = a*complement[0] + b*complement[3] + c*complement[6];
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) throw new Error("The measured geometry is singular.");
  return complement.map(value => value / det);
}

function span(points) {
  const xs = points.map(p => p.x);
  const ys = points.map(p => p.y);
  return { x: Math.max(...xs) - Math.min(...xs), y: Math.max(...ys) - Math.min(...ys) };
}

export function fitMap(cv, pairs, tolerance, minimum, radius) {
  if (pairs.length < minimum) throw new Error("Too few matching points were visible.");
  const points = side => cv.matFromArray(pairs.length, 1, cv.CV_32FC2, pairs.flatMap(pair => [pair[side].x, pair[side].y]));
  const src = points("src");
  const dst = points("dst");
  const mask = new cv.Mat();
  let transform;
  try {
    transform = cv.findHomography(src, dst, cv.USAC_MAGSAC, tolerance, mask, 3000, 0.995);
    const inliers = pairs.filter((_, index) => mask.data[index]);
    if (transform.empty() || inliers.length < minimum) throw new Error("The visible points do not agree on a flat surface.");
    const matrix = Array.from(transform.data64F);
    const residuals = inliers.map(({ src, dst }) => {
      const estimate = projectPoint(matrix, src);
      return { src, x: dst.x - estimate.x, y: dst.y - estimate.y };
    });
    function at(point) {
      const position = projectPoint(matrix, point);
      let weight = 0;
      let dx = 0;
      let dy = 0;
      for (const residual of residuals) {
        const ratio = distance(point, residual.src) / radius;
        if (ratio >= 2) continue;
        const w = Math.exp(-2 * ratio ** 2);
        weight += w;
        dx += w * residual.x;
        dy += w * residual.y;
      }
      return { x: position.x + dx / Math.max(1, weight), y: position.y + dy / Math.max(1, weight) };
    }
    return { at, matrix, inverse: invert(matrix), inliers };
  } finally {
    src.delete();
    dst.delete();
    mask.delete();
    transform?.delete();
  }
}

export function boardRegion(at) {
  const steps = Array.from({ length: 12 }, (_, i) => i / 12);
  const outline = [
    ...steps.map(t => ({ x: t, y: 0 })), ...steps.map(t => ({ x: 1, y: t })),
    ...steps.map(t => ({ x: 1 - t, y: 1 })), ...steps.map(t => ({ x: 0, y: 1 - t })),
  ].map(at);
  return ({ x, y }, margin = 0) => {
    let inside = false;
    for (const [i, a] of outline.entries()) {
      const b = outline[(i + 1) % outline.length];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      if ((a.y > y) !== (b.y > y) && x < a.x + (y - a.y) * dx / dy) inside = !inside;
      if (margin <= 0) continue;
      const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy)));
      if (Math.hypot(x - a.x - t * dx, y - a.y - t * dy) <= margin) return true;
    }
    return inside;
  };
}

export function registerBoard(cv, reference, camera, contacts, options) {
  const a = cv.matFromArray(reference.height, reference.width, cv.CV_8UC1, reference.pixels);
  const b = cv.matFromArray(camera.height, camera.width, cv.CV_8UC1, camera.pixels);
  const orb = new cv.ORB(8000, 1.2, 8, 31, 0, 2, cv.ORB_HARRIS_SCORE, 31, 10);
  const matcher = new cv.BFMatcher(cv.NORM_HAMMING, false);
  const aKeys = new cv.KeyPointVector();
  const bKeys = new cv.KeyPointVector();
  const aDesc = new cv.Mat();
  const bDesc = new cv.Mat();
  const mask = new cv.Mat();
  const matches = new cv.DMatchVectorVector();
  try {
    orb.detectAndCompute(a, mask, aKeys, aDesc);
    orb.detectAndCompute(b, mask, bKeys, bDesc);
    if (aDesc.empty() || bDesc.empty()) throw new Error("The printed board is too dark or out of focus.");
    matcher.knnMatch(aDesc, bDesc, matches, 2);
    const pairs = [];
    for (let i = 0; i < matches.size(); i++) {
      const pair = matches.get(i);
      try {
        if (pair.size() < 2) continue;
        const closest = pair.get(0);
        if (closest.distance >= 0.75 * pair.get(1).distance) continue;
        pairs.push({ src: aKeys.get(closest.queryIdx).pt, dst: bKeys.get(closest.trainIdx).pt });
      } finally {
        pair.delete();
      }
    }
    const fit = fitMap(cv, pairs, 4, 20, Math.min(reference.width, reference.height) * 0.16);
    const spread = span(fit.inliers.map(pair => pair.src));
    const occupied = new Set(fit.inliers.map(({ src }) =>
      Math.floor(4 * src.x / reference.width) + 4 * Math.floor(4 * src.y / reference.height)));
    if (spread.x < reference.width * 0.35 || spread.y < reference.height * 0.35 || occupied.size < 5) {
      throw new Error("Too little of the printed board could be matched.");
    }
    const detail = refinePrintedBoard(cv, a, b, fit.inverse, contacts, { ...options, cameraRgba: camera.rgba ? camera : null });
    const at = point => {
      const pixel = { x: point.x * (reference.width - 1), y: point.y * (reference.height - 1) };
      return detail.count || detail.edges ? projectPoint(fit.matrix, detail.at(pixel)) : fit.at(pixel);
    };
    const normalize = ({ x, y }) => ({ x: x / (reference.width - 1), y: y / (reference.height - 1) });
    const referenceAt = point => {
      const target = projectPoint(fit.inverse, point);
      let guess = target;
      // Invert the small local correction as well as the coarse perspective.
      for (let i = 0; i < 3; i++) {
        const predicted = projectPoint(fit.inverse, at(normalize(guess)));
        guess = { x: guess.x + target.x - predicted.x, y: guess.y + target.y - predicted.y };
      }
      return normalize(guess);
    };
    for (const point of [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }]) {
      const position = at(point);
      if (!(position.x >= 0 && position.x < camera.width && position.y >= 0 && position.y < camera.height)) {
        throw new Error("The camera must see all four corners of the board.");
      }
    }
    return {
      at,
      referenceAt,
      contains: boardRegion(at),
      count: fit.inliers.length,
      detailCount: detail.count,
      edges: detail.edges,
    };
  } finally {
    for (const item of [a, b, orb, matcher, aKeys, bKeys, aDesc, bDesc, mask, matches]) item.delete();
  }
}

export function localContrast(cv, frame) {
  const gray = cv.matFromArray(frame.height, frame.width, cv.CV_32FC1, frame.pixels);
  const background = new cv.Mat();
  try {
    // Scale Gaussian neighborhood with camera resolution so close-up tabletop dots at 1080p/1440p
    // (radius ~16-22px) are never hollowed out below DOT_THRESHOLD while distant floor dots remain bright.
    const sigma = Math.max(8, Math.round(Math.max(frame.width, frame.height) / 72));
    cv.GaussianBlur(gray, background, new cv.Size(0, 0), sigma);
    const blurred = background.data32F;
    return { ...frame, pixels: Float32Array.from(gray.data32F, (value, index) => value - blurred[index]) };
  } finally {
    gray.delete();
    background.delete();
  }
}

function patchMean(frame, point) {
  const x = Math.round(point.x);
  const y = Math.round(point.y);
  let sum = 0;
  let count = 0;
  for (let row = Math.max(y - 2, 0); row < Math.min(y + 3, frame.height); row++) {
    for (let col = Math.max(x - 2, 0); col < Math.min(x + 3, frame.width); col++) {
      sum += frame.pixels[row * frame.width + col];
      count++;
    }
  }
  return sum / count;
}

export function detectDots(cv, dark, lit, contains, { threshold = DOT_THRESHOLD, unweighted = false } = {}) {
  if (dark.width !== lit.width || dark.height !== lit.height) throw new Error("Camera size changed during calibration.");
  const mask = new cv.Mat(lit.height, lit.width, cv.CV_8UC1);
  const labels = new cv.Mat();
  const stats = new cv.Mat();
  const centers = new cv.Mat();
  try {
    const data = mask.data;
    for (let i = 0; i < data.length; i++) {
      data[i] = Math.min(lit.pixels[i], lit.pixels[i] - dark.pixels[i]) > threshold ? 255 : 0;
    }
    const components = cv.connectedComponentsWithStats(mask, labels, stats, centers, 8, cv.CV_32S);
    const maxDotDim = Math.max(45, Math.round(Math.max(lit.width, lit.height) * 0.055));
    const maxDotArea = Math.max(1600, Math.round(maxDotDim * maxDotDim * 0.9));
    const result = [];
    for (let i = 1; i < components; i++) {
      const [left, top, w, h, area] = stats.intPtr(i);
      if (area < 5 || area > maxDotArea || Math.min(w, h) < 2 || Math.max(w, h) > maxDotDim) continue;
      let x = 0;
      let y = 0;
      let weight = 0;
      const componentsByPixel = labels.data32S;
      for (let row = top; row < top + h; row++) {
        for (let col = left; col < left + w; col++) {
          const pixel = row * lit.width + col;
          if (componentsByPixel[pixel] !== i) continue;
          // Soft-clamped weight keeps smooth sub-pixel anti-aliasing on dot borders while preventing
          // high-contrast printed battlemats (e.g. bright rubble next to dark soot inside one dot)
          // from pulling the geometric dot centroid toward higher-albedo print patches.
          const excess = Math.max(0.5, Math.min(lit.pixels[pixel], lit.pixels[pixel] - dark.pixels[pixel]) - threshold);
          const value = unweighted ? 1 : Math.min(28, excess);
          x += col * value;
          y += row * value;
          weight += value;
        }
      }
      const point = { x: x / weight, y: y / weight };
      if (contains && !contains(point)) continue;
      const off = patchMean(dark, point);
      const contrast = patchMean(lit, point) - off;
      if (contrast >= threshold) result.push({ ...point, off, contrast });
    }
    return result;
  } finally {
    mask.delete();
    labels.delete();
    stats.delete();
    centers.delete();
  }
}

function interpolateProjector(fit, camera) {
  const result = fit.inverseAt ? { ...fit.inverseAt(camera) } : projectPoint(fit.inverse, camera);
  for (let i = 0; i < 4; i++) {
    const delta = toProjectorDelta(fit, result, camera, fit.at(result));
    result.x += delta.x;
    result.y += delta.y;
    if (Math.hypot(delta.x, delta.y) < 0.05) break;
  }
  return result;
}

function toProjectorDelta(fit, position, target, observed) {
  const a = fit.at(position);
  const b = fit.at({ x: position.x + 1, y: position.y });
  const c = fit.at({ x: position.x, y: position.y + 1 });
  const m00 = b.x - a.x;
  const m01 = c.x - a.x;
  const m10 = b.y - a.y;
  const m11 = c.y - a.y;
  const determinant = m00*m11 - m01*m10;
  if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-8) return { x: 0, y: 0 };
  const dx = target.x - observed.x;
  const dy = target.y - observed.y;
  return { x: (dx*m11 - dy*m01) / determinant, y: (dy*m00 - dx*m10) / determinant };
}

export function registerProjector(cv, board, dark, lit, bitFrames, size, { measureSurface = false } = {}) {
  if (bitFrames.length !== DOT_BITS || bitFrames.some(frame => frame.width !== dark.width || frame.height !== dark.height)) {
    throw new Error("Camera size changed during calibration.");
  }
  const decoded = new Map();
  const surfaceDots = [];
  for (const dot of detectDots(cv, dark, lit, measureSurface ? undefined : board.contains)) {
    const scores = bitFrames.map(frame => (patchMean(frame, dot) - dot.off) / dot.contrast);
    if (scores.some(score => Math.abs(score - 0.5) < 0.1)) continue;
    const id = scores.reduce((sum, value, bit) => sum + (value > 0.5 ? 2 ** bit : 0), 0);
    const pattern = projectorDots[id - 1];
    if (!pattern) continue;
    const pair = { id, src: { x: pattern.x * size.width, y: pattern.y * size.height }, dst: dot };
    if (measureSurface) surfaceDots.push(pair);
    if ((!measureSurface || board.contains(dot)) && !(decoded.get(id)?.dst.contrast >= dot.contrast)) {
      decoded.set(id, pair);
    }
  }
  const fit = fitMap(cv, [...decoded.values()], 16, 8, Math.min(size.width, size.height) * 0.18);
  const spread = span(fit.inliers.map(pair => pair.src));
  if (spread.x < size.width * 0.22 || spread.y < size.height * 0.22) {
    throw new Error("Too few projected points were seen across the board.");
  }
  return {
    count: fit.inliers.length,
    cameraToProjector: position => interpolateProjector(fit, position),
    correction: (projector, target, observed) => toProjectorDelta(fit, projector, target, observed),
    ...(measureSurface && { surface: projectionSurface(surfaceDots, fit, dark, size) }),
  };
}

function convexHull2D(points) {
  if (!points || points.length < 3) return points ? points.slice() : [];
  const pts = points.slice().sort((a, b) => (a.x === b.x ? a.y - b.y : a.x - b.x));
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

function pointInPoly2D(pt, poly) {
  if (!poly || poly.length < 3) return false;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[j];
    const b = poly[i];
    if ((a.y > pt.y) !== (b.y > pt.y) && pt.x < a.x + ((pt.y - a.y) * (b.x - a.x)) / (b.y - a.y)) {
      inside = !inside;
    }
  }
  return inside;
}

function solveNormalizedHomographyLS(srcPts, dstPts) {
  if (srcPts.length < 4) return null;
  const A = Array.from({ length: 8 }, () => new Float64Array(8));
  const b = new Float64Array(8);
  for (let i = 0; i < srcPts.length; i++) {
    const { x, y } = srcPts[i];
    const { x: u, y: v } = dstPts[i];
    const rows = [
      [x, y, 1, 0, 0, 0, -x * u, -y * u, u],
      [0, 0, 0, x, y, 1, -x * v, -y * v, v],
    ];
    for (const r of rows) {
      for (let j = 0; j < 8; j++) {
        b[j] += r[j] * r[8];
        for (let k = 0; k < 8; k++) A[j][k] += r[j] * r[k];
      }
    }
  }
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < 8; c++) {
    let piv = c;
    for (let r = c + 1; r < 8; r++) {
      if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    }
    if (Math.abs(M[piv][c]) < 1e-12) return null;
    [M[c], M[piv]] = [M[piv], M[c]];
    const d = M[c][c];
    for (let k = c; k <= 8; k++) M[c][k] /= d;
    for (let r = 0; r < 8; r++) {
      if (r === c) continue;
      const f = M[r][c];
      for (let k = c; k <= 8; k++) M[r][k] -= f * M[c][k];
    }
  }
  return [...M.map(r => r[8]), 1];
}

// Fit a 4-parameter radial lens distortion model (principal point cx0, cy0 + Brown-Conrady k1, k2)
// on top of the tabletop homography. Essential for wide-angle Raspberry Pi cameras whose radial
// barrel distortion & off-center optical axis bow straight table edges near the sensor borders.
// Activates ONLY when radial undistortion genuinely reduces reprojection error (flat lenses stay k1=k2=0).
export function fitRadialDistortedPlane(allPairs, baseFit, camWidth, camHeight, projSize, planeTol, radius) {
  const seedPairs = baseFit?.inliers ?? [];
  if (seedPairs.length < 8 || !(camWidth > 0) || !(camHeight > 0)) return baseFit;

  const aspect = camWidth / camHeight;
  const W = projSize.width;
  const H = projSize.height;

  const isMonotonic = (k1, k2) => {
    // Ensure d/dr [r * (1 + k1*r^2 + k2*r^4)] = 1 + 3*k1*r^2 + 5*k2*r^4 stays > 0.2 over sensor radius.
    for (const r2 of [0.25, 0.5, 0.8, 1.15]) {
      if (1 + 3 * k1 * r2 + 5 * k2 * r2 * r2 <= 0.2) return false;
    }
    return true;
  };

  const undistortNorm = (cx, cy, cx0, cy0, k1, k2) => {
    const nx = cx - cx0;
    const ny = cy - cy0;
    const r2 = (nx * aspect) * (nx * aspect) + ny * ny;
    const f = Math.max(0.25, 1 + k1 * r2 + k2 * r2 * r2);
    return { x: cx0 + nx * f, y: cy0 + ny * f };
  };

  const distortNorm = (ux, uy, cx0, cy0, k1, k2) => {
    if (Math.abs(k1) < 1e-7 && Math.abs(k2) < 1e-7) return { x: ux, y: uy };
    const nx = ux - cx0;
    const ny = uy - cy0;
    const ru = Math.hypot(nx * aspect, ny);
    if (ru < 1e-9) return { x: ux, y: uy };
    let rd = ru;
    for (let iter = 0; iter < 10; iter++) {
      const r2 = rd * rd;
      const f = rd * (1 + k1 * r2 + k2 * r2 * r2) - ru;
      const df = 1 + 3 * k1 * r2 + 5 * k2 * r2 * r2;
      if (df <= 0.1) break;
      rd = Math.max(0, rd - f / df);
    }
    const s = rd / ru;
    return { x: cx0 + nx * s, y: cy0 + ny * s };
  };

  const evaluateOn = (pairs, cx0, cy0, k1, k2) => {
    if (!isMonotonic(k1, k2)) return null;
    const pNorm = pairs.map(p => ({ x: p.src.x / W, y: p.src.y / H }));
    const uNorm = pairs.map(p => undistortNorm(p.dst.x / camWidth, p.dst.y / camHeight, cx0, cy0, k1, k2));
    const Hp2u = solveNormalizedHomographyLS(pNorm, uNorm);
    if (!Hp2u) return null;
    let sumErr = 0;
    let maxErr = 0;
    for (let i = 0; i < pairs.length; i++) {
      const uPred = projectPoint(Hp2u, pNorm[i]);
      const dPred = distortNorm(uPred.x, uPred.y, cx0, cy0, k1, k2);
      const err = Math.hypot(dPred.x * camWidth - pairs[i].dst.x, dPred.y * camHeight - pairs[i].dst.y);
      sumErr += err;
      if (err > maxErr) maxErr = err;
    }
    return { cx0, cy0, k1, k2, Hp2u, meanErr: sumErr / pairs.length, maxErr };
  };

  const findBest1D = (pairs) => {
    const base = evaluateOn(pairs, 0.5, 0.5, 0, 0);
    if (!base) return null;
    let best = base;
    for (let k = -0.12; k <= 0.52 + 1e-9; k += 0.02) {
      const cand = evaluateOn(pairs, 0.5, 0.5, k, 0);
      if (cand && cand.meanErr < best.meanErr) best = cand;
    }
    const lo = Math.max(-0.15, best.k1 - 0.024);
    const hi = Math.min(0.58, best.k1 + 0.024);
    for (let k = lo; k <= hi + 1e-9; k += 0.002) {
      const cand = evaluateOn(pairs, 0.5, 0.5, k, 0);
      if (cand && cand.meanErr < best.meanErr) best = cand;
    }
    return { base, best };
  };

  const refine4D = (pairs, start) => {
    if (pairs.length < 16) return start;
    let best = start;
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    for (const step of [0.04, 0.016, 0.006, 0.002]) {
      let improved = true;
      let rounds = 0;
      while (improved && rounds < 14) {
        improved = false;
        rounds++;
        const dirs = [
          [step, 0, 0, 0], [-step, 0, 0, 0],
          [0, step, 0, 0], [0, -step, 0, 0],
          [0, 0, step, 0], [0, 0, -step, 0],
          [0, 0, 0, step], [0, 0, 0, -step],
          [0, 0, step, -step * 0.6], [0, 0, -step, step * 0.6],
        ];
        for (const [dcx, dcy, dk1, dk2] of dirs) {
          const ncx = clamp(best.cx0 + dcx, 0.38, 0.62);
          const ncy = clamp(best.cy0 + dcy, 0.32, 0.68);
          const nk1 = clamp(best.k1 + dk1, -0.20, 0.60);
          const nk2 = clamp(best.k2 + dk2, -0.20, 0.35);
          if (ncx === best.cx0 && ncy === best.cy0 && nk1 === best.k1 && nk2 === best.k2) continue;
          const cand = evaluateOn(pairs, ncx, ncy, nk1, nk2);
          if (cand && cand.meanErr < best.meanErr - 1e-3) {
            best = cand;
            improved = true;
          }
        }
      }
    }
    return best;
  };

  const initial = findBest1D(seedPairs);
  if (!initial) return baseFit;
  const improved = initial.best.meanErr < initial.base.meanErr * 0.78
    && (initial.base.meanErr - initial.best.meanErr) >= 0.75
    && Math.abs(initial.best.k1) >= 0.015;
  if (!improved) return baseFit;

  const initial4D = refine4D(seedPairs, initial.best);
  const expandModel = initial4D.meanErr < initial.best.meanErr * 0.92 ? initial4D : initial.best;

  // Recover outer tabletop dots that linear RANSAC previously dropped solely due to barrel distortion!
  // Floor dots at Z = -75cm still fail the tight tolerance because of 3D height parallax.
  const tightTol = Math.max(5.0, Math.min(8.5, planeTol * 0.70));
  const seedIds = new Set(seedPairs.map(p => p.id));
  const expanded = allPairs.filter(pair => {
    const uPred = projectPoint(expandModel.Hp2u, { x: pair.src.x / W, y: pair.src.y / H });
    const dPred = distortNorm(uPred.x, uPred.y, expandModel.cx0, expandModel.cy0, expandModel.k1, expandModel.k2);
    const err = Math.hypot(dPred.x * camWidth - pair.dst.x, dPred.y * camHeight - pair.dst.y);
    return err <= tightTol || (seedIds.has(pair.id) && err <= tightTol * 1.45);
  });

  const finalPairs = expanded.length >= seedPairs.length ? expanded : seedPairs;
  const refined1D = findBest1D(finalPairs);
  const refined4D = refined1D ? refine4D(finalPairs, refined1D.best) : null;
  const chosenCandidate = (refined4D && refined4D.meanErr < (refined1D?.best?.meanErr ?? Infinity) * 0.95)
    ? refined4D
    : refined1D?.best;
  const chosen = (chosenCandidate && chosenCandidate.meanErr <= tightTol) ? chosenCandidate : expandModel;
  const { cx0, cy0, k1, k2, Hp2u } = chosen;
  const Hu2p = solveNormalizedHomographyLS(
    finalPairs.map(p => undistortNorm(p.dst.x / camWidth, p.dst.y / camHeight, cx0, cy0, k1, k2)),
    finalPairs.map(p => ({ x: p.src.x / W, y: p.src.y / H })),
  );
  if (!Hu2p) return baseFit;

  const baseAt = (projPt) => {
    const u = projectPoint(Hp2u, { x: projPt.x / W, y: projPt.y / H });
    const d = distortNorm(u.x, u.y, cx0, cy0, k1, k2);
    return { x: d.x * camWidth, y: d.y * camHeight };
  };
  const inverseAt = (camPt) => {
    const u = undistortNorm(camPt.x / camWidth, camPt.y / camHeight, cx0, cy0, k1, k2);
    const p = projectPoint(Hu2p, u);
    return { x: p.x * W, y: p.y * H };
  };

  const residuals = finalPairs.map(({ src, dst }) => {
    const estimate = baseAt(src);
    return { src, x: dst.x - estimate.x, y: dst.y - estimate.y };
  });

  function at(point) {
    const position = baseAt(point);
    let weight = 0;
    let dx = 0;
    let dy = 0;
    for (const residual of residuals) {
      const ratio = distance(point, residual.src) / radius;
      if (ratio >= 2) continue;
      const w = Math.exp(-2 * ratio ** 2);
      weight += w;
      dx += w * residual.x;
      dy += w * residual.y;
    }
    return { x: position.x + dx / Math.max(1, weight), y: position.y + dy / Math.max(1, weight) };
  }

  return {
    at,
    baseAt,
    inverseAt,
    matrix: baseFit.matrix,
    inverse: baseFit.inverse,
    inliers: finalPairs,
    lensK1: k1,
    lensK2: k2,
    lensCenter: { x: cx0, y: cy0 },
  };
}

// Measure the dominant tabletop plane directly from binary-coded projector dots (no printed board required).
// Uses multi-plane RANSAC + topological nesting & solidity scoring so a raised tabletop is NEVER confused
// with the surrounding floor plane when the projector throw exceeds the table edges.
export function registerProjectorPlane(cv, dark, lit, bitFrames, size) {
  if (bitFrames.length !== DOT_BITS || bitFrames.some(frame => frame.width !== dark.width || frame.height !== dark.height)) {
    throw new Error("Camera size changed during calibration.");
  }
  const decoded = new Map();
  const surfaceDots = [];
  for (const dot of detectDots(cv, dark, lit)) {
    const scores = bitFrames.map(frame => (patchMean(frame, dot) - dot.off) / dot.contrast);
    if (scores.some(score => Math.abs(score - 0.5) < 0.1)) continue;
    const id = scores.reduce((sum, value, bit) => sum + (value > 0.5 ? 2 ** bit : 0), 0);
    const pattern = projectorDots[id - 1];
    if (!pattern) continue;
    const pair = { id, src: { x: pattern.x * size.width, y: pattern.y * size.height }, dst: dot };
    surfaceDots.push(pair);
    if (!(decoded.get(id)?.dst.contrast >= dot.contrast)) decoded.set(id, pair);
  }

  const allPairs = [...decoded.values()];
  const radius = Math.min(size.width, size.height) * 0.18;

  // 1. Extract up to 3 distinct flat planes cleanly (separating tabletop Z=0 from floor Z=-75cm).
  const planeTol = Math.max(6.5, Math.min(12.0, Math.max(dark.width, dark.height) * 0.0065));
  const candidates = [];
  let remaining = allPairs.slice();
  for (let pass = 0; pass < 3 && remaining.length >= 6; pass++) {
    let candFit = null;
    try {
      candFit = fitMap(cv, remaining, planeTol, 6, radius);
    } catch {
      break;
    }
    const candSpread = span(candFit.inliers.map(pair => pair.src));
    if (candSpread.x >= size.width * 0.14 && candSpread.y >= size.height * 0.14) {
      candidates.push(candFit);
    }
    const usedIds = new Set(candFit.inliers.map(pair => pair.id));
    remaining = remaining.filter(pair => !usedIds.has(pair.id));
  }

  let fit;
  if (candidates.length === 0) {
    fit = fitMap(cv, allPairs, 16, 8, radius);
  } else if (candidates.length === 1) {
    fit = candidates[0];
  } else {
    // 2. Choose the tabletop plane over any surrounding floor plane using pure 3D geometry:
    //    - Topological nesting: tabletop dots sit INSIDE the surrounding floor's convex hull.
    //    - Grid solidity: tabletop forms a solid compact patch; floor forms a hollow ring/U-shape.
    //    - Centrality: tabletop is centered in camera & projector view.
    const camCx = dark.width * 0.5;
    const camCy = dark.height * 0.5;
    const camDiag = Math.hypot(camCx, camCy) || 1;
    const projCx = size.width * 0.5;
    const projCy = size.height * 0.5;
    const projDiag = Math.hypot(projCx, projCy) || 1;

    const meta = candidates.map(cand => {
      const inl = cand.inliers;
      const projHull = convexHull2D(inl.map(p => p.src));
      const camHull = convexHull2D(inl.map(p => p.dst));
      const cols = inl.map(p => (p.id - 1) % DOT_COLUMNS);
      const rows = inl.map(p => Math.floor((p.id - 1) / DOT_COLUMNS));
      const bboxCells = Math.max(1, (Math.max(...cols) - Math.min(...cols) + 1) * (Math.max(...rows) - Math.min(...rows) + 1));
      const gridSolidity = inl.length / bboxCells;
      const camCenterDist = inl.reduce((s, p) => s + Math.hypot(p.dst.x - camCx, p.dst.y - camCy) / camDiag, 0) / inl.length;
      const projCenterDist = inl.reduce((s, p) => s + Math.hypot(p.src.x - projCx, p.src.y - projCy) / projDiag, 0) / inl.length;
      const meanContrast = inl.reduce((s, p) => s + (p.dst.contrast || 0), 0) / inl.length;
      return { cand, inl, projHull, camHull, gridSolidity, camCenterDist, projCenterDist, meanContrast };
    });

    const maxContrast = Math.max(1, ...meta.map(m => m.meanContrast));
    let bestScore = -Infinity;
    let bestCand = candidates[0];
    for (let i = 0; i < meta.length; i++) {
      const mi = meta[i];
      let meInsideOther = 0;
      let otherInsideMe = 0;
      let otherTotal = 0;
      for (let j = 0; j < meta.length; j++) {
        if (i === j) continue;
        const mj = meta[j];
        for (const p of mi.inl) {
          if (pointInPoly2D(p.src, mj.projHull) || pointInPoly2D(p.dst, mj.camHull)) meInsideOther++;
        }
        for (const p of mj.inl) {
          if (pointInPoly2D(p.src, mi.projHull) || pointInPoly2D(p.dst, mi.camHull)) otherInsideMe++;
        }
        otherTotal += mj.inl.length;
      }
      const meInsideFrac = meInsideOther / Math.max(1, mi.inl.length);
      const otherInsideFrac = otherInsideMe / Math.max(1, otherTotal);
      const score =
        meInsideFrac * 4.5
        - otherInsideFrac * 4.5
        + mi.gridSolidity * 2.2
        - mi.camCenterDist * 1.5
        - mi.projCenterDist * 1.0
        + (mi.meanContrast / maxContrast) * 0.25
        + Math.min(0.5, mi.inl.length / 28) * 0.35;
      if (score > bestScore) {
        bestScore = score;
        bestCand = mi.cand;
      }
    }
    // Pull in any consistent pairs from allPairs within planeTol + 1.5px of the chosen tabletop homography and refit cleanly
    const refitTol = planeTol + 1.5;
    const consistent = allPairs.filter(pair => distance(projectPoint(bestCand.matrix, pair.src), pair.dst) <= refitTol);
    fit = consistent.length >= 6 ? fitMap(cv, consistent, refitTol, 6, radius) : bestCand;
  }

  // Compensate wide-angle camera radial barrel distortion (if present) and recover outer tabletop dots.
  fit = fitRadialDistortedPlane(allPairs, fit, dark.width, dark.height, size, planeTol, radius);

  const spread = span(fit.inliers.map(pair => pair.src));
  if (spread.x < size.width * 0.16 || spread.y < size.height * 0.16) {
    throw new Error("Too few projected points were seen on the table. Keep the table clear and within the projector view.");
  }
  return {
    count: fit.inliers.length,
    lensK1: fit.lensK1 ?? 0,
    lensK2: fit.lensK2 ?? 0,
    lensCenter: fit.lensCenter ?? { x: 0.5, y: 0.5 },
    planeTol,
    inlierPairs: fit.inliers,
    fit,
    inlierCamPoints: fit.inliers.map(pair => pair.dst),
    inlierProjPoints: fit.inliers.map(pair => pair.src),
    cameraToProjector: position => interpolateProjector(fit, position),
    projectorToCamera: position => fit.at(position),
    correction: (projector, target, observed) => toProjectorDelta(fit, projector, target, observed),
    surface: projectionSurface(surfaceDots, fit, dark, size),
  };
}

// Match detected dots from the single-frame PROJECTOR_BOUNDARY_DOTS test pattern against the
// tabletop projector model, rejecting any floor-parallax outlier via per-edge residual consensus.
export function matchProjectorBoundaryDots(detectedDots, registeredProjector, size, camSize) {
  if (!Array.isArray(detectedDots) || !detectedDots.length || !registeredProjector?.projectorToCamera) return [];
  const camMax = Math.max(camSize?.width || 1600, camSize?.height || 900);
  const matchRadius = Math.max(26, Math.min(54, camMax * 0.032));
  const rawBySide = { top: [], bottom: [], left: [], right: [] };
  const usedDots = new Set();

  for (const bDot of PROJECTOR_BOUNDARY_DOTS) {
    const src = { x: bDot.x * size.width, y: bDot.y * size.height };
    const pred = registeredProjector.projectorToCamera(src);
    if (!Number.isFinite(pred.x) || !Number.isFinite(pred.y)) continue;
    if (pred.x < -matchRadius || pred.x > camSize.width + matchRadius || pred.y < -matchRadius || pred.y > camSize.height + matchRadius) continue;

    let bestDot = null;
    let bestDist = matchRadius;
    let secondDist = Infinity;
    for (const dot of detectedDots) {
      if (usedDots.has(dot)) continue;
      const d = distance(dot, pred);
      if (d < bestDist) {
        secondDist = bestDist;
        bestDist = d;
        bestDot = dot;
      } else if (d < secondDist) {
        secondDist = d;
      }
    }
    if (!bestDot || secondDist < bestDist * 1.45) continue;
    usedDots.add(bestDot);
    rawBySide[bDot.side].push({
      id: bDot.id,
      side: bDot.side,
      src,
      dst: bestDot,
      dx: bestDot.x - pred.x,
      dy: bestDot.y - pred.y,
      err: bestDist,
    });
  }

  const maxSideShift = Math.max(24, Math.min(44, camMax * 0.025));
  const consensusTol = Math.max(6, Math.min(12, camMax * 0.0065));
  const accepted = [];
  for (const side of ["top", "bottom", "left", "right"]) {
    const list = rawBySide[side];
    if (list.length < 2) continue;
    const medDx = percentile(list.map(m => m.dx), 0.5);
    const medDy = percentile(list.map(m => m.dy), 0.5);
    // Reject an entire side if it jumped off the tabletop onto the lower floor (large 3D parallax!).
    if (Math.hypot(medDx, medDy) > maxSideShift) continue;
    const consistent = list.filter(m => Math.hypot(m.dx - medDx, m.dy - medDy) <= consensusTol);
    if (consistent.length >= 2) {
      for (const m of consistent) accepted.push({ id: m.id, side: m.side, src: m.src, dst: m.dst });
    }
  }
  return accepted;
}

// Measure the actual physical projector beam perimeter directly from a single-frame white border
// (`PROJECTOR_BEAM_BORDER_PATH` at 0.002..0.998). Gives direct camera observations right on the
// 4 physical beam boundaries with zero auto-exposure drop and zero extrapolation!
export function measureBeamBorderLine(dark, borderFrame, registeredProjector, size) {
  const empty = { pairs: [], edges: { top: null, right: null, bottom: null, left: null } };
  if (!dark?.pixels || !borderFrame?.pixels || dark.width !== borderFrame.width || dark.height !== borderFrame.height) {
    return empty;
  }
  const cw = dark.width;
  const ch = dark.height;
  const scale = Math.max(0.5, Math.min(2.0, cw / 1600));
  const reach = Math.round(30 * scale);
  const m = BEAM_BORDER_MARGIN;

  const sampleBilinear = (frame, x, y) => {
    const col = Math.floor(x);
    const row = Math.floor(y);
    if (col < 0 || row < 0 || col + 1 >= cw || row + 1 >= ch) return NaN;
    const u = x - col;
    const v = y - row;
    const i = row * cw + col;
    const p = frame.pixels;
    return (1 - v) * (p[i] * (1 - u) + p[i + 1] * u) + v * (p[i + cw] * (1 - u) + p[i + cw + 1] * u);
  };

  const sideDefs = [
    { name: "top",    ptAt: t => ({ x: (0.06 + 0.88 * t) * size.width, y: m * size.height }),        inAt: t => ({ x: (0.06 + 0.88 * t) * size.width, y: (m + 0.03) * size.height }) },
    { name: "right",  ptAt: t => ({ x: (1 - m) * size.width, y: (0.08 + 0.84 * t) * size.height }),  inAt: t => ({ x: (1 - m - 0.03) * size.width, y: (0.08 + 0.84 * t) * size.height }) },
    { name: "bottom", ptAt: t => ({ x: (0.06 + 0.88 * t) * size.width, y: (1 - m) * size.height }),  inAt: t => ({ x: (0.06 + 0.88 * t) * size.width, y: (1 - m - 0.03) * size.height }) },
    { name: "left",   ptAt: t => ({ x: m * size.width, y: (0.08 + 0.84 * t) * size.height }),        inAt: t => ({ x: (m + 0.03) * size.width, y: (0.08 + 0.84 * t) * size.height }) },
  ];

  const pairs = [];
  const edges = { top: null, right: null, bottom: null, left: null };
  let nextId = 2001;

  for (const side of sideDefs) {
    const samples = [];
    const N = 13;
    for (let k = 0; k < N; k++) {
      const t = k / (N - 1);
      const src = side.ptAt(t);
      const origin = registeredProjector.projectorToCamera(src);
      const inward = registeredProjector.projectorToCamera(side.inAt(t));
      const nxRaw = inward.x - origin.x;
      const nyRaw = inward.y - origin.y;
      const nLen = Math.hypot(nxRaw, nyRaw);
      if (!(nLen > 1e-4)) continue;
      const nx = nxRaw / nLen;
      const ny = nyRaw / nLen;
      const tx = -ny;
      const ty = nx;

      const prof = new Array(reach * 2 + 1);
      const finiteVals = [];
      for (let idx = 0; idx < prof.length; idx++) {
        const across = idx - reach;
        let sum = 0;
        let cnt = 0;
        for (const along of [-3, 0, 3]) {
          const sx = origin.x + nx * across + tx * along;
          const sy = origin.y + ny * across + ty * along;
          const u = sampleBilinear(dark, sx, sy);
          const l = sampleBilinear(borderFrame, sx, sy);
          if (!Number.isFinite(u) || !Number.isFinite(l)) continue;
          const diff = l - u;
          const headroom = 255 - u;
          const norm = (u >= 215 && l >= 247 && diff >= Math.max(3, headroom * 0.5))
            ? 220
            : (diff * 255) / Math.max(35, headroom);
          sum += norm;
          cnt++;
        }
        const val = cnt > 0 ? sum / cnt : NaN;
        prof[idx] = val;
        if (Number.isFinite(val)) finiteVals.push(val);
      }
      if (finiteVals.length < Math.max(9, reach)) continue;
      let peak = -1;
      let peakVal = -Infinity;
      for (let i = 1; i < prof.length - 1; i++) {
        if (Number.isFinite(prof[i]) && prof[i] > peakVal) {
          peakVal = prof[i];
          peak = i;
        }
      }
      const baseline = percentile(finiteVals, 0.5);
      if (
        peak < 1 || peak >= prof.length - 1
        || !Number.isFinite(prof[peak - 1]) || !Number.isFinite(prof[peak + 1])
        || peakVal - baseline < 24
      ) continue;
      const denom = prof[peak - 1] - 2 * prof[peak] + prof[peak + 1];
      const sub = denom < -1e-6 ? Math.max(-0.5, Math.min(0.5, (prof[peak - 1] - prof[peak + 1]) / (2 * denom))) : 0;
      const off = peak - reach + sub;
      samples.push({
        t,
        src,
        origin,
        dst: { x: origin.x + nx * off, y: origin.y + ny * off },
        offset: off,
      });
    }

    if (samples.length < 5) continue;
    const medOff = percentile(samples.map(s => s.offset), 0.5);
    const maxBorderShift = Math.max(24, Math.min(40, cw * 0.022));
    // Ignore a beam border that fell onto the lower floor (large 3D parallax jump).
    if (Math.abs(medOff) > maxBorderShift) continue;
    const inliers = samples.filter(s => Math.abs(s.offset - medOff) <= 6.0 * scale);
    if (inliers.length < 5) continue;
    edges[side.name] = {
      count: inliers.length,
      medianOffsetPx: Number(medOff.toFixed(2)),
      camPoints: inliers.map(s => s.dst),
    };
    for (const item of inliers) {
      pairs.push({ id: nextId++, side: side.name, src: item.src, dst: item.dst });
    }
  }
  return { pairs, edges };
}

// Re-anchor a registeredProjector using verified boundary observations (boundary dots + measured
// physical beam border lines) so edge projections use measured ground truth instead of extrapolation.
export function refineRegisteredProjectorWithBoundary(registeredProjector, boundaryPairs, camWidth, camHeight, size) {
  const basePairs = registeredProjector?.inlierPairs;
  if (!Array.isArray(basePairs) || basePairs.length < 8 || !Array.isArray(boundaryPairs) || boundaryPairs.length < 2) {
    return registeredProjector;
  }
  const radius = Math.min(size.width, size.height) * 0.18;
  const planeTol = registeredProjector.planeTol ?? Math.max(6.5, Math.min(12.0, Math.max(camWidth, camHeight) * 0.0065));
  const combined = [...basePairs, ...boundaryPairs];

  // Evaluate original interior error first as a strict non-regression baseline.
  const oldIntErrs = basePairs.map(p => distance(registeredProjector.projectorToCamera(p.src), p.dst));
  const oldIntP90 = percentile(oldIntErrs, 0.90);

  // Build augmented fit: refit 4-param radial model if curved lens, else augmented homography + local residual field!
  // Use a tighter residual locality radius (10% of min dim) so real projector-side nonlinearity right
  // at y=0 / y=1 / x=0 / x=1 is preserved accurately instead of being smoothed away by interior dots.
  const localRadius = Math.min(size.width, size.height) * 0.10;
  const baseFitObj = registeredProjector.fit;
  const augmentedBase = {
    ...(baseFitObj ?? {}),
    inliers: combined,
    matrix: baseFitObj?.matrix,
    inverse: baseFitObj?.inverse,
  };
  let nextFit = fitRadialDistortedPlane(combined, augmentedBase, camWidth, camHeight, size, Math.max(planeTol, 16), localRadius);

  // Ensure ALL verified boundary pairs stay anchored in the local residual field (even when
  // projector-side edge distortion exceeds the camera-only radial model's global tolerance).
  if (nextFit && nextFit !== augmentedBase && nextFit.baseAt && nextFit.inverseAt) {
    const residuals = combined.map(({ src, dst }) => {
      const est = nextFit.baseAt(src);
      return { src, x: dst.x - est.x, y: dst.y - est.y };
    });
    const at = point => {
      const pos = nextFit.baseAt(point);
      let weight = 0, dx = 0, dy = 0;
      for (const r of residuals) {
        const ratio = distance(point, r.src) / localRadius;
        if (ratio >= 2) continue;
        // Smooth Shepard-Gaussian kernel: stays C-infinity smooth between anchors while
        // tightly honoring direct boundary measurements (y=0.002 / y=0.014) without dilution
        // from interior dots 75px away.
        const w = Math.exp(-2.2 * ratio ** 2) / (ratio ** 2 + 0.04);
        weight += w; dx += w * r.x; dy += w * r.y;
      }
      return { x: pos.x + dx / Math.max(1, weight), y: pos.y + dy / Math.max(1, weight) };
    };
    nextFit = { ...nextFit, at, inliers: combined };
  }

  // Even for low-distortion / flat cameras (where radial distortion didn't trigger),
  // rebuild the residual field directly over `combined` so measured boundary points anchor edge mapping!
  if (nextFit === augmentedBase && baseFitObj?.matrix) {
    const H = solveNormalizedHomographyLS(
      combined.map(p => ({ x: p.src.x / size.width, y: p.src.y / size.height })),
      combined.map(p => ({ x: p.dst.x / camWidth, y: p.dst.y / camHeight })),
    );
    const Hinv = solveNormalizedHomographyLS(
      combined.map(p => ({ x: p.dst.x / camWidth, y: p.dst.y / camHeight })),
      combined.map(p => ({ x: p.src.x / size.width, y: p.src.y / size.height })),
    );
    if (!H || !Hinv) return registeredProjector;
    const baseAt = pt => {
      const n = projectPoint(H, { x: pt.x / size.width, y: pt.y / size.height });
      return { x: n.x * camWidth, y: n.y * camHeight };
    };
    const inverseAt = pt => {
      const n = projectPoint(Hinv, { x: pt.x / camWidth, y: pt.y / camHeight });
      return { x: n.x * size.width, y: n.y * size.height };
    };
    const residuals = combined.map(({ src, dst }) => {
      const est = baseAt(src);
      return { src, x: dst.x - est.x, y: dst.y - est.y };
    });
    const at = point => {
      const pos = baseAt(point);
      let weight = 0, dx = 0, dy = 0;
      for (const r of residuals) {
        const ratio = distance(point, r.src) / localRadius;
        if (ratio >= 2) continue;
        const w = Math.exp(-2.2 * ratio ** 2) / (ratio ** 2 + 0.04);
        weight += w; dx += w * r.x; dy += w * r.y;
      }
      return { x: pos.x + dx / Math.max(1, weight), y: pos.y + dy / Math.max(1, weight) };
    };
    nextFit = {
      at, baseAt, inverseAt,
      matrix: baseFitObj.matrix,
      inverse: baseFitObj.inverse,
      inliers: combined,
      lensK1: 0, lensK2: 0, lensCenter: { x: 0.5, y: 0.5 },
    };
  }

  if (!nextFit?.at) return registeredProjector;
  const newIntP90 = percentile(basePairs.map(p => distance(nextFit.at(p.src), p.dst)), 0.90);
  const newBndP90 = percentile(boundaryPairs.map(p => distance(nextFit.at(p.src), p.dst)), 0.90);
  if (!(newIntP90 <= Math.max(oldIntP90 + 1.5, 3.0) && newBndP90 <= 6.5)) {
    return registeredProjector;
  }

  return {
    ...registeredProjector,
    count: nextFit.inliers.length,
    boundaryCount: boundaryPairs.length,
    lensK1: nextFit.lensK1 ?? registeredProjector.lensK1 ?? 0,
    lensK2: nextFit.lensK2 ?? registeredProjector.lensK2 ?? 0,
    lensCenter: nextFit.lensCenter ?? registeredProjector.lensCenter ?? { x: 0.5, y: 0.5 },
    inlierPairs: nextFit.inliers,
    fit: nextFit,
    inlierCamPoints: nextFit.inliers.map(pair => pair.dst),
    inlierProjPoints: nextFit.inliers.map(pair => pair.src),
    cameraToProjector: position => interpolateProjector(nextFit, position),
    projectorToCamera: position => nextFit.at(position),
    correction: (projector, target, observed) => toProjectorDelta(nextFit, projector, target, observed),
  };
}

function projectionSurface(dots, fit, camera, projector) {
  const nodes = new Map();
  for (const { id, src, dst } of dots) {
    const error = distance(fit.at(src), dst);
    // Keep only measured points consistent with the calibrated surface.
    // A tall object or a reflection on the table is not a calibration target.
    if (error > 12 || (nodes.has(id) && error >= nodes.get(id).error)) continue;
    nodes.set(id, { error, point: [dst.x / camera.width, dst.y / camera.height, src.x / projector.width, src.y / projector.height] });
  }
  const surface = [];
  for (const { id } of projectorDots) {
    if (id % DOT_COLUMNS === 0 || id + DOT_COLUMNS > projectorDots.length) continue;
    const tl = id, tr = id + 1, bl = id + DOT_COLUMNS, br = bl + 1;
    for (const triangle of [[tl, tr, br], [tl, br, bl]]) {
      if (triangle.every(index => nodes.has(index))) surface.push(triangle.map(index => nodes.get(index).point));
    }
  }
  return surface;
}

const START_LINES = [0, 0.25, 0.5, 0.75, 1];

export function initialGrid(board, projector) {
  return {
    srcXs: START_LINES.slice(),
    srcYs: START_LINES.slice(),
    points: START_LINES.map(y => START_LINES.map(x => projector.cameraToProjector(board.at({ x, y })))),
  };
}

// The renderer splits each grid cell into TL/TR/BR and TL/BR/BL triangles.
export function gridPoint(grid, x, y) {
  const col = Math.min(grid.srcXs.length - 2, Math.max(0, grid.srcXs.findLastIndex(value => value <= x)));
  const row = Math.min(grid.srcYs.length - 2, Math.max(0, grid.srcYs.findLastIndex(value => value <= y)));
  const u = (x - grid.srcXs[col]) / (grid.srcXs[col+1] - grid.srcXs[col]);
  const v = (y - grid.srcYs[row]) / (grid.srcYs[row+1] - grid.srcYs[row]);
  const [tl, tr] = grid.points[row].slice(col, col+2);
  const [bl, br] = grid.points[row+1].slice(col, col+2);
  const weights = u >= v ? [1-u, u-v, 0, v] : [1-v, 0, v-u, u];
  return Object.fromEntries(["x", "y"].map(axis => [axis,
    [tl, tr, bl, br].reduce((sum, point, i) => sum + point[axis] * weights[i], 0)
  ]));
}

export function gridProbes(grid, board) {
  const vertices = grid.srcYs.flatMap(y => grid.srcXs.map(x => ({ x, y, cell: false })));
  const cells = grid.srcYs.slice(1).flatMap((bottom, row) => grid.srcXs.slice(1).map((right, col) => ({
    x: (right + grid.srcXs[col]) / 2,
    y: (bottom + grid.srcYs[row]) / 2,
    cell: true,
  })));
  return [...vertices, ...cells].map(source => ({
    source, projector: gridPoint(grid, source.x, source.y), target: board.at(source),
  }));
}

export function measureGrid(probes, detected, projector) {
  const remaining = new Set(detected);
  const matches = [];
  for (const probe of probes) {
    let observed;
    let error = 36;
    for (const dot of remaining) {
      const delta = distance(dot, probe.target);
      if (delta < error) {
        error = delta;
        observed = dot;
      }
    }
    if (!observed) continue;
    remaining.delete(observed);
    matches.push({ ...probe, error, delta: projector.correction(probe.projector, probe.target, observed) });
  }
  const quadrants = new Set(matches.map(({ source }) => (source.x > 0.5 ? 1 : 0) + (source.y > 0.5 ? 2 : 0)));
  if (matches.length < Math.max(12, probes.length * 0.65) || quadrants.size < 4) {
    throw new Error("The projector could not verify enough points in all four parts of the board.");
  }
  return { matches, error: percentile(matches.map(match => match.error), 0.90) };
}

export function updateGrid(grid, measured, { lockEdges = false, edgeMatches = [] } = {}) {
  const { srcXs, srcYs } = grid;
  const radius = 1 / (Math.max(srcXs.length, srcYs.length) - 1);
  const points = srcYs.map(y => srcXs.map(x => {
    const point = gridPoint(grid, x, y);
    const edge = lockEdges && (x === 0 || x === 1 || y === 0 || y === 1);
    const matches = edge ? edgeMatches : measured.matches;
    let weight = 0;
    let dx = 0;
    let dy = 0;
    for (const match of matches) {
      const ratio = distance({ x, y }, match.source) / (match.radius ?? radius);
      if (ratio > 1.5) continue;
      const w = Math.exp(-4 * ratio ** 2) * (match.weight ?? 1);
      weight += w;
      dx += w * match.delta.x;
      dy += w * match.delta.y;
    }
    return {
      x: point.x + 0.85 * dx / Math.max(1, weight),
      y: point.y + 0.85 * dy / Math.max(1, weight),
    };
  }));
  return { srcXs, srcYs, points };
}

function resizeGrid(grid, size) {
  const lines = Array.from({ length: size }, (_, index) => index / (size - 1));
  return { srcXs: lines, srcYs: lines, points: lines.map(y => lines.map(x => gridPoint(grid, x, y))) };
}

function roomProbes(rooms, grid, board) {
  const samples = [];
  const areas = rooms.flatMap(room => {
    if (!Array.isArray(room.polygon)) return [];
    const polygon = room.polygon.filter(point => Array.isArray(point) && point.length >= 2 &&
      point.slice(0, 2).every(value => Number.isFinite(value) && value >= 0 && value <= 1))
      .map(([x, y]) => ({ x, y }));
    if (polygon.length < 3) return [];
    const xs = polygon.toSorted((a, b) => a.x - b.x);
    const ys = polygon.toSorted((a, b) => a.y - b.y);
    const width = xs.at(-1).x - xs[0].x;
    const height = ys.at(-1).y - ys[0].y;
    const center = { x: xs[0].x + width / 2, y: ys[0].y + height / 2 };
    return [{ area: width * height, center, edges: [xs[0], xs.at(-1), ys[0], ys.at(-1)] }];
  }).toSorted((a, b) => a.area - b.area);
  // Small targets such as indicator lights get their own observation
  // before nearby room and corridor outlines can fill that part of the image.
  const sources = [...areas.map(area => area.center), ...areas.flatMap(area => area.edges)];
  for (const source of sources) {
    if (samples.length === 120) break;
    if (!samples.some(sample => distance(sample.source, source) < 0.027)) {
      samples.push({ source, projector: gridPoint(grid, source.x, source.y), target: board.at(source) });
    }
  }
  const quadrants = new Set(samples.map(({ source }) => (source.x > 0.5 ? 1 : 0) + (source.y > 0.5 ? 2 : 0)));
  return samples.length >= 12 && quadrants.size === 4 ? samples : [];
}

export async function refineProjectionGrid({ board, projector, size, rooms = [], verify }) {
  let grid = initialGrid(board, projector);
  let result;
  for (const level of GRID_LEVELS) {
    if (grid.srcXs.length !== level.size) grid = resizeGrid(grid, level.size);
    let best;
    for (let pass = 1; pass <= 3; pass++) {
      normalizeGrid(grid, size);
      const probes = gridProbes(grid, board);
      const groups = probes.length <= 100 ? [probes] : [
        probes.filter(probe => !probe.source.cell), probes.filter(probe => probe.source.cell),
      ];
      if (level === GRID_LEVELS.at(-1)) {
        const roomsToVerify = roomProbes(rooms, grid, board);
        if (roomsToVerify.length) groups.push(roomsToVerify);
      }
      const observations = [];
      for (const [index, group] of groups.entries()) {
        observations.push(await verify(group, { level: level.size, pass, index, groups: groups.length }));
      }
      const matches = observations.flatMap(observation => observation.matches);
      const error = percentile(matches.map(match => match.error), 0.90);
      if (best && error >= best.error - 0.12) break;
      best = { grid, matches, error, expected: groups.reduce((sum, group) => sum + group.length, 0) };
      if (error <= level.target) break;
      grid = updateGrid(grid, best);
    }
    grid = best.grid;
    result = best;
  }
  const worstLocations = percentile(result.matches.map(match => match.error), 0.97);
  if (result.error > 5 || worstLocations > 10 || result.matches.length < result.expected * 0.80) {
    throw new Error("Fine alignment could not be verified across the board. Keep it still and fully within the projected area.");
  }
  return result;
}

export function normalizeGrid(grid, size) {
  const points = grid.points.flatMap((items, row) => items.map((point, col) => ({
    row, col, x: point.x / size.width, y: point.y / size.height,
  })));
  if (points.some(point => !(point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1))) {
    throw new Error("Part of the board is outside the projector's usable picture.");
  }
  const cross = (a, b, c) => (b.x-a.x)*(c.y-a.y) - (b.y-a.y)*(c.x-a.x);
  for (let r = 1; r < grid.points.length; r++) {
    for (let c = 1; c < grid.points[r].length; c++) {
      const [tl, tr, bl, br] = [grid.points[r-1][c-1], grid.points[r-1][c], grid.points[r][c-1], grid.points[r][c]];
      if (cross(tl, tr, br) <= 0 || cross(tl, br, bl) <= 0) throw new Error("The proposed grid contains a folded cell.");
    }
  }
  return { srcXs: grid.srcXs, srcYs: grid.srcYs, points };
}
