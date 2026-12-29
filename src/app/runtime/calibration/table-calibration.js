// Automatic Table Calibration & Arbitrary-Shape Fitting (Rect, Rounded-Rect, Oval, Circle, Polygon).
// Pure ES module shared between browser auto-calibration and Node verification tests.
//
// Pipeline:
//   1. Measure the dominant tabletop plane via binary-coded projector dots (camera <-> projector homography).
//   2. Segment the physical tabletop surface in the unlit camera image seeded from the tabletop plane inliers,
//      with color + Sobel edge separation, hole filling, border-leakage fallback, and outer boundary tracing.
//   3. Clip the detected contour cleanly inside the projector's usable beam (handles tables larger than projector FOV).
//   4. Compute the minimum-area oriented bounding box (OBB), classify the table shape
//      (rectangle / rounded-rectangle / oval / circle / polygon), and fit either:
//        - "table-shape": adapt board outline + output clip mask to the exact table contour
//        - "rectangle":   fit the maximum-area rectangle inscribed strictly inside the table contour
//   5. Refine the projection mesh using ONLY interior probe dots that physically land on the tabletop.
//   6. Rectify the unlit camera image into a top-down dashboard reference image matching the real table.

import { normalizeTableShape } from "../../lib/domain/platform-board.js";
import {
  distance,
  gridPoint,
  initialGrid,
  measureGrid,
  normalizeGrid,
  percentile,
  projectPoint,
  updateGrid,
} from "./calibration-math.js";

const TABLE_GRID_LEVELS = Object.freeze([
  { size: 5, target: 4.5 },
  { size: 9, target: 3.0 },
]);

export function shouldUseTableCalibration(board) {
  if (!board || typeof board !== "object") return false;
  const addonCalMode = board.platform?.addon?.board?.calibrationMode;
  if (addonCalMode === "table") return true;
  if (addonCalMode === "board") return false;
  const source = board.metadata?.source;
  const bgMode = board.platform?.surface?.backgroundMode;
  if (source === "platform-blank" || source === "platform-table") return true;
  if (bgMode === "blank" || bgMode === "camera-snapshot") return true;
  if (!board.metadata?.imageSrc) return true;
  return false;
}

// ---------------------------------------------------------------------------
// 1. 2D Polygon Geometry Primitives
// ---------------------------------------------------------------------------

export function polygonArea(poly) {
  if (!Array.isArray(poly) || poly.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum) * 0.5;
}

export function polygonCentroid(poly) {
  if (!Array.isArray(poly) || !poly.length) return { x: 0.5, y: 0.5 };
  let sx = 0;
  let sy = 0;
  for (const p of poly) {
    sx += p.x;
    sy += p.y;
  }
  return { x: sx / poly.length, y: sy / poly.length };
}

export function pointInPolygonXY(point, poly) {
  if (!Array.isArray(poly) || poly.length < 3) return false;
  const { x, y } = point;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x;
    const yi = poly[i].y;
    const xj = poly[j].x;
    const yj = poly[j].y;
    if (((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)) {
      inside = !inside;
    }
  }
  return inside;
}

export function computeConvexHull(points) {
  if (!Array.isArray(points) || points.length <= 3) return (points ?? []).slice();
  const sorted = points
    .map(p => ({ x: p.x, y: p.y }))
    .sort((a, b) => (a.x === b.x ? a.y - b.y : a.x - b.x));
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

// Sutherland-Hodgman polygon clipping against an axis-aligned rectangle.
export function clipPolygonToRect(poly, minX, minY, maxX, maxY) {
  if (!Array.isArray(poly) || poly.length < 3) return [];
  const edges = [
    { inside: p => p.x >= minX, intersect: (a, b) => ({ x: minX, y: a.y + (b.y - a.y) * ((minX - a.x) / (b.x - a.x)) }) },
    { inside: p => p.x <= maxX, intersect: (a, b) => ({ x: maxX, y: a.y + (b.y - a.y) * ((maxX - a.x) / (b.x - a.x)) }) },
    { inside: p => p.y >= minY, intersect: (a, b) => ({ x: a.x + (b.x - a.x) * ((minY - a.y) / (b.y - a.y)), y: minY }) },
    { inside: p => p.y <= maxY, intersect: (a, b) => ({ x: a.x + (b.x - a.x) * ((maxY - a.y) / (b.y - a.y)), y: maxY }) },
  ];
  let output = poly.slice();
  for (const edge of edges) {
    if (!output.length) return [];
    const input = output;
    output = [];
    let prev = input[input.length - 1];
    let prevIn = edge.inside(prev);
    for (const curr of input) {
      const currIn = edge.inside(curr);
      if (currIn) {
        if (!prevIn) output.push(edge.intersect(prev, curr));
        output.push(curr);
      } else if (prevIn) {
        output.push(edge.intersect(prev, curr));
      }
      prev = curr;
      prevIn = currIn;
    }
  }
  return output;
}

function rdpOpen(points, epsilon) {
  if (points.length <= 2) return points.slice();
  const a = points[0];
  const b = points[points.length - 1];
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  let maxDist = -1;
  let index = 0;
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i];
    const d = len > 1e-9
      ? Math.abs(dy * p.x - dx * p.y + b.x * a.y - b.y * a.x) / len
      : Math.hypot(p.x - a.x, p.y - a.y);
    if (d > maxDist) {
      maxDist = d;
      index = i;
    }
  }
  if (maxDist > epsilon) {
    const left = rdpOpen(points.slice(0, index + 1), epsilon);
    const right = rdpOpen(points.slice(index), epsilon);
    return left.slice(0, -1).concat(right);
  }
  return [a, b];
}

export function simplifyClosedPolygon(poly, epsilon) {
  if (!Array.isArray(poly) || poly.length <= 4) return (poly ?? []).slice();
  // Split at the two farthest vertices so closed-loop simplification has no seam bias.
  let idxA = 0;
  let idxB = Math.floor(poly.length / 2);
  let maxD = -1;
  const stride = Math.max(1, Math.floor(poly.length / 64));
  for (let i = 0; i < poly.length; i += stride) {
    for (let j = i + stride; j < poly.length; j += stride) {
      const d = (poly[i].x - poly[j].x) ** 2 + (poly[i].y - poly[j].y) ** 2;
      if (d > maxD) {
        maxD = d;
        idxA = i;
        idxB = j;
      }
    }
  }
  const part1 = poly.slice(idxA, idxB + 1);
  const part2 = poly.slice(idxB).concat(poly.slice(0, idxA + 1));
  const s1 = rdpOpen(part1, epsilon);
  const s2 = rdpOpen(part2, epsilon);
  return s1.slice(0, -1).concat(s2.slice(0, -1));
}

function smoothClosedPolygon(poly, passes = 2) {
  if (!Array.isArray(poly) || poly.length < 5) return (poly ?? []).slice();
  let curr = poly.slice();
  for (let p = 0; p < passes; p++) {
    const n = curr.length;
    const next = new Array(n);
    for (let i = 0; i < n; i++) {
      const prev = curr[(i - 1 + n) % n];
      const self = curr[i];
      const succ = curr[(i + 1) % n];
      next[i] = {
        x: 0.25 * prev.x + 0.5 * self.x + 0.25 * succ.x,
        y: 0.25 * prev.y + 0.5 * self.y + 0.25 * succ.y,
      };
    }
    curr = next;
  }
  return curr;
}

// Solve projective 3x3 homography mapping 4 source points -> 4 destination points.
export function solve4PointHomography(src4, dst4) {
  const A = [];
  const B = [];
  for (let i = 0; i < 4; i++) {
    const { x, y } = src4[i];
    const { x: u, y: v } = dst4[i];
    A.push([x, y, 1, 0, 0, 0, -x * u, -y * u]);
    B.push(u);
    A.push([0, 0, 0, x, y, 1, -x * v, -y * v]);
    B.push(v);
  }
  const n = 8;
  const M = A.map((row, i) => [...row, B[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    }
    if (Math.abs(M[pivot][col]) < 1e-12) throw new Error("Degenerate 4-corner table geometry.");
    [M[col], M[pivot]] = [M[pivot], M[col]];
    const diag = M[col][col];
    for (let c = col; c <= n; c++) M[col][c] /= diag;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      for (let c = col; c <= n; c++) M[r][c] -= factor * M[col][c];
    }
  }
  return [M[0][8], M[1][8], M[2][8], M[3][8], M[4][8], M[5][8], M[6][8], M[7][8], 1];
}

function orderQuadCorners(corners) {
  const c = polygonCentroid(corners);
  // Sort clockwise starting from top-left (smallest angle from -3pi/4).
  const sorted = corners
    .map(p => ({ p, angle: Math.atan2(p.y - c.y, p.x - c.x) }))
    .sort((a, b) => a.angle - b.angle)
    .map(item => item.p);
  // Rotate array so index 0 is top-left (minimum x + y).
  let tlIdx = 0;
  let bestSum = Infinity;
  for (let i = 0; i < sorted.length; i++) {
    const sum = sorted[i].x + sorted[i].y;
    if (sum < bestSum) {
      bestSum = sum;
      tlIdx = i;
    }
  }
  return [0, 1, 2, 3].map(k => sorted[(tlIdx + k) % 4]);
}

// Minimum-area oriented bounding box (OBB) via rotating calipers over the convex hull.
// Axes are canonicalized so +u aligns mostly with +X (right) and +v aligns mostly with +Y (down),
// keeping the dashboard view upright with zero unexpected 90°/180° flips.
export function computeMinimumAreaOBB(poly) {
  const hull = computeConvexHull(poly);
  if (hull.length < 3) throw new Error("Table contour has too few vertices.");
  let best = null;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i];
    const b = hull[(i + 1) % hull.length];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-9) continue;
    const ux = dx / len;
    const uy = dy / len;
    const vx = -uy;
    const vy = ux;
    let minU = Infinity;
    let maxU = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;
    for (const p of hull) {
      const u = p.x * ux + p.y * uy;
      const v = p.x * vx + p.y * vy;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
    const width = maxU - minU;
    const height = maxV - minV;
    const area = width * height;
    if (!best || area < best.area) {
      best = { area, ux, uy, vx, vy, minU, maxU, minV, maxV, width, height };
    }
  }
  // Canonicalize OBB frame so the axis closest to +X becomes +u (left->right) and +v points down.
  const candidates = [
    { ux: best.ux, uy: best.uy },
    { ux: -best.ux, uy: -best.uy },
    { ux: best.vx, uy: best.vy },
    { ux: -best.vx, uy: -best.vy },
  ];
  // Pick axis with largest positive X projection (breaks 45° ties toward +Y=0).
  candidates.sort((a, b) => b.ux - a.ux);
  const { ux, uy } = candidates[0];
  let vx = -uy;
  let vy = ux;
  if (vy < 0) {
    vx = -vx;
    vy = -vy;
  }
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (const p of poly) {
    const u = p.x * ux + p.y * uy;
    const v = p.x * vx + p.y * vy;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  const width = Math.max(1e-6, maxU - minU);
  const height = Math.max(1e-6, maxV - minV);
  const toWorld = (nx, ny) => {
    const u = minU + nx * width;
    const v = minV + ny * height;
    return { x: u * ux + v * vx, y: u * uy + v * vy };
  };
  const toNorm = (p) => {
    const u = p.x * ux + p.y * uy;
    const v = p.x * vx + p.y * vy;
    return { x: (u - minU) / width, y: (v - minV) / height };
  };
  const corners = [toWorld(0, 0), toWorld(1, 0), toWorld(1, 1), toWorld(0, 1)];
  return {
    corners,
    width,
    height,
    aspectRatio: width / height,
    area: width * height,
    toWorld,
    toNorm,
  };
}

// Rasterize normalized [0..1]x[0..1] polygon onto an R x R binary mask.
function rasterizeNormalizedPolygon(normPoly, R = 96) {
  const mask = new Uint8Array(R * R);
  for (let row = 0; row < R; row++) {
    const y = (row + 0.5) / R;
    // Scanline intersections with polygon edges
    const xs = [];
    for (let i = 0, j = normPoly.length - 1; i < normPoly.length; j = i++) {
      const a = normPoly[j];
      const b = normPoly[i];
      if ((a.y > y) !== (b.y > y)) {
        xs.push(a.x + ((y - a.y) * (b.x - a.x)) / (b.y - a.y));
      }
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const c0 = Math.max(0, Math.floor(xs[k] * R));
      const c1 = Math.min(R - 1, Math.floor(xs[k + 1] * R));
      for (let col = c0; col <= c1; col++) mask[row * R + col] = 1;
    }
  }
  return mask;
}

// Compute the exact maximum-area axis-aligned rectangle strictly inscribed inside a normalized polygon.
export function computeMaxInscribedRectangle(normPoly, resolution = 128) {
  const R = resolution;
  const mask = rasterizeNormalizedPolygon(normPoly, R);
  const heights = new Int32Array(R);
  let bestArea = 0;
  let best = { c0: Math.floor(R * 0.15), r0: Math.floor(R * 0.15), c1: Math.floor(R * 0.85), r1: Math.floor(R * 0.85) };

  for (let row = 0; row < R; row++) {
    const rowOff = row * R;
    for (let col = 0; col < R; col++) {
      heights[col] = mask[rowOff + col] ? heights[col] + 1 : 0;
    }
    // Largest rectangle in histogram
    const stack = [];
    for (let col = 0; col <= R; col++) {
      const h = col < R ? heights[col] : 0;
      let start = col;
      while (stack.length && stack[stack.length - 1].h > h) {
        const top = stack.pop();
        const width = col - top.start;
        const area = top.h * width;
        if (area > bestArea) {
          bestArea = area;
          best = { c0: top.start, r0: row - top.h + 1, c1: col, r1: row + 1 };
        }
        start = top.start;
      }
      if (!stack.length || stack[stack.length - 1].h < h) {
        stack.push({ start, h });
      }
    }
  }
  // Apply a 1-cell inward safety inset so all 4 corners lie strictly inside curved rims.
  const inset = 1 / R;
  const minX = Math.min(0.45, Math.max(0, best.c0 / R + inset));
  const minY = Math.min(0.45, Math.max(0, best.r0 / R + inset));
  const maxX = Math.max(minX + 0.1, Math.min(1, best.c1 / R - inset));
  const maxY = Math.max(minY + 0.1, Math.min(1, best.r1 / R - inset));
  return {
    minX,
    minY,
    maxX,
    maxY,
    areaRatio: (maxX - minX) * (maxY - minY),
  };
}

// Resample a closed polygon evenly by arc length so long straight sides have uniform point weight.
function resampleClosedPolygon(poly, count = 240) {
  if (!Array.isArray(poly) || poly.length < 3) return [];
  const segs = [];
  let total = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    segs.push({ a, b, len });
    total += len;
  }
  if (total < 1e-9) return poly.slice();
  const out = [];
  const step = total / count;
  let si = 0;
  let acc = 0;
  for (let k = 0; k < count; k++) {
    const target = k * step;
    while (si < segs.length - 1 && acc + segs[si].len < target) {
      acc += segs[si].len;
      si++;
    }
    const s = segs[si];
    const t = s.len > 1e-9 ? Math.max(0, Math.min(1, (target - acc) / s.len)) : 0;
    out.push({ x: s.a.x + (s.b.x - s.a.x) * t, y: s.a.y + (s.b.y - s.a.y) * t });
  }
  return out;
}

// Robust 2D line fit (RANSAC pair consensus + Total Least Squares refit on inliers).
// Returns unit-normal line { a, b, c, inliers, total } where a*x + b*y + c = 0.
function fitRobustLine2D(pts, tol) {
  if (!Array.isArray(pts) || pts.length < 3) return null;
  let bestLine = null;
  let bestScore = -1;
  const n = pts.length;
  const stride = Math.max(1, Math.floor(n / 20));
  for (let i = 0; i < n; i += stride) {
    for (let j = i + stride; j < n; j += stride) {
      const dx = pts[j].x - pts[i].x;
      const dy = pts[j].y - pts[i].y;
      const len = Math.hypot(dx, dy);
      if (len < 1e-6) continue;
      const a = -dy / len;
      const b = dx / len;
      const c = -(a * pts[i].x + b * pts[i].y);
      let score = 0;
      for (const p of pts) {
        const d = Math.abs(a * p.x + b * p.y + c);
        if (d <= tol) score += 1 - (d / tol) * 0.5;
      }
      if (score > bestScore) {
        bestScore = score;
        bestLine = { a, b, c };
      }
    }
  }
  if (!bestLine) return null;
  const inliers = pts.filter(p => Math.abs(bestLine.a * p.x + bestLine.b * p.y + bestLine.c) <= tol * 1.25);
  if (inliers.length < 3) return { ...bestLine, inliers: inliers.length, total: pts.length };
  let mx = 0;
  let my = 0;
  for (const p of inliers) {
    mx += p.x;
    my += p.y;
  }
  mx /= inliers.length;
  my /= inliers.length;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (const p of inliers) {
    const dx = p.x - mx;
    const dy = p.y - my;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }
  const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const ux = Math.cos(ang);
  const uy = Math.sin(ang);
  const a = -uy;
  const b = ux;
  const c = -(a * mx + b * my);
  return { a, b, c, inliers: inliers.length, total: pts.length };
}

function intersectLines2D(l1, l2) {
  if (!l1 || !l2) return null;
  const det = l1.a * l2.b - l2.a * l1.b;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-9) return null;
  return {
    x: (l1.b * l2.c - l2.b * l1.c) / det,
    y: (l2.a * l1.c - l1.a * l2.c) / det,
  };
}

// Fit a sharp 4-corner quadrilateral by intersecting robust straight lines fitted to the 4 OBB sides.
// Unlike RDP vertex simplification, this recovers exact physical corners even if one corner is shadowed,
// chamfered, or affected by lens aberration along the rim.
function fitQuadFromStraightSides(normPoly) {
  const dense = resampleClosedPolygon(normPoly, 240);
  if (dense.length < 24) return null;
  const topPts = dense.filter(p => p.y <= 0.16 && p.x >= 0.08 && p.x <= 0.92);
  const botPts = dense.filter(p => p.y >= 0.84 && p.x >= 0.08 && p.x <= 0.92);
  const leftPts = dense.filter(p => p.x <= 0.16 && p.y >= 0.08 && p.y <= 0.92);
  const rightPts = dense.filter(p => p.x >= 0.84 && p.y >= 0.08 && p.y <= 0.92);
  if (topPts.length < 6 || botPts.length < 6 || leftPts.length < 6 || rightPts.length < 6) return null;

  const lTop = fitRobustLine2D(topPts, 0.022);
  const lRight = fitRobustLine2D(rightPts, 0.022);
  const lBot = fitRobustLine2D(botPts, 0.022);
  const lLeft = fitRobustLine2D(leftPts, 0.022);
  const sides = [lTop, lRight, lBot, lLeft];
  if (sides.some(s => !s || s.inliers < Math.max(5, s.total * 0.58))) return null;

  const tl = intersectLines2D(lLeft, lTop);
  const tr = intersectLines2D(lTop, lRight);
  const br = intersectLines2D(lRight, lBot);
  const bl = intersectLines2D(lBot, lLeft);
  const corners = [tl, tr, br, bl];
  if (corners.some(p => !p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || p.x < -0.15 || p.x > 1.15 || p.y < -0.15 || p.y > 1.15)) {
    return null;
  }
  return orderQuadCorners(corners);
}

// Attempt to simplify a polygon cleanly to 4 corners (for perspective rectangles).
function tryFitQuad(poly) {
  const hull = computeConvexHull(poly);
  if (hull.length < 4) return null;
  let perim = 0;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i];
    const b = hull[(i + 1) % hull.length];
    perim += Math.hypot(b.x - a.x, b.y - a.y);
  }
  let lo = perim * 0.005;
  let hi = perim * 0.15;
  let quad = null;
  for (let iter = 0; iter < 18; iter++) {
    const mid = (lo + hi) * 0.5;
    const simp = simplifyClosedPolygon(hull, mid);
    if (simp.length === 4) {
      quad = simp;
      break;
    }
    if (simp.length > 4) lo = mid;
    else hi = mid;
  }
  if (!quad || quad.length !== 4) return null;
  return orderQuadCorners(quad);
}

export function classifyTableShape(normPoly, aspectRatio) {
  const R = 64;
  const polyMask = rasterizeNormalizedPolygon(normPoly, R);
  let polyCount = 0;
  let ellipseInter = 0;
  let ellipseUnion = 0;
  let rectInter = 0;
  for (let row = 0; row < R; row++) {
    const ny = (row + 0.5) / R * 2 - 1;
    for (let col = 0; col < R; col++) {
      const nx = (col + 0.5) / R * 2 - 1;
      const inPoly = polyMask[row * R + col] === 1;
      const inEllipse = nx * nx + ny * ny <= 1.0;
      if (inPoly) {
        polyCount++;
        rectInter++;
      }
      if (inPoly && inEllipse) ellipseInter++;
      if (inPoly || inEllipse) ellipseUnion++;
    }
  }
  const rectFill = rectInter / (R * R);
  const ellipseIoU = ellipseUnion > 0 ? ellipseInter / ellipseUnion : 0;

  let quadIoU = 0;
  let maxCornerDist = 1;
  let quad = null;

  const evalQuad = (cand) => {
    if (!cand) return null;
    const qMask = rasterizeNormalizedPolygon(cand, R);
    let qInter = 0;
    let qUnion = 0;
    for (let i = 0; i < R * R; i++) {
      if (polyMask[i] && qMask[i]) qInter++;
      if (polyMask[i] || qMask[i]) qUnion++;
    }
    const iou = qUnion > 0 ? qInter / qUnion : 0;
    let mcd = 0;
    for (const qv of cand) {
      let bestD = Infinity;
      for (const pv of normPoly) {
        const d = Math.hypot(pv.x - qv.x, pv.y - qv.y);
        if (d < bestD) bestD = d;
      }
      if (bestD > mcd) mcd = bestD;
    }
    return { cand, iou, mcd };
  };

  const lineQuadEval = evalQuad(fitQuadFromStraightSides(normPoly));
  const rdpQuadEval = evalQuad(tryFitQuad(normPoly));
  let chosenQuadEval = rdpQuadEval;
  if (lineQuadEval) {
    // Prefer straight-side line intersection when it matches the mask well (recovers true sharp corners
    // instead of RDP picking an inner chamfer vertex!).
    const lineBonus = rectFill >= 0.88 ? 0.015 : 0;
    if (!rdpQuadEval || lineQuadEval.iou + lineBonus >= rdpQuadEval.iou) {
      chosenQuadEval = lineQuadEval;
    }
  }
  if (chosenQuadEval) {
    quad = chosenQuadEval.cand;
    quadIoU = chosenQuadEval.iou;
    maxCornerDist = chosenQuadEval.mcd;
  }

  let detectedKind = "polygon";
  const isSharpPerspectiveQuad = quadIoU >= 0.945 && maxCornerDist <= 0.065 && rectFill >= 0.76;
  const isBarrelDistortedRect = rectFill >= 0.91 && quadIoU >= 0.90 && maxCornerDist <= 0.045;
  if ((rectFill >= 0.91 && quadIoU >= 0.93) || isSharpPerspectiveQuad || isBarrelDistortedRect) {
    detectedKind = "rectangle";
  } else if (ellipseIoU >= 0.90) {
    const ratio = Math.min(aspectRatio, 1 / Math.max(1e-6, aspectRatio));
    detectedKind = ratio >= 0.90 ? "circle" : "oval";
  } else if (rectFill >= 0.82 && quadIoU >= 0.87) {
    detectedKind = "rounded-rectangle";
  }
  return { detectedKind, rectFill, ellipseIoU, quadIoU, maxCornerDist, quad };
}

function buildSmoothEllipseContour(segments = 64) {
  const pts = [];
  for (let i = 0; i < segments; i++) {
    const a = (2 * Math.PI * i) / segments;
    pts.push([
      Number((0.5 + 0.5 * Math.cos(a)).toFixed(5)),
      Number((0.5 + 0.5 * Math.sin(a)).toFixed(5)),
    ]);
  }
  return pts;
}

// ---------------------------------------------------------------------------
// 2. Camera-Space Table Surface Detection (Color + Edge + Plane Inlier Seed)
// ---------------------------------------------------------------------------

function medianOf(arr) {
  if (!arr.length) return 0;
  const sorted = arr.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function morphOp(src, w, h, radius, isDilate) {
  const tmp = new Uint8Array(w * h);
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let val = isDilate ? 0 : 1;
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(w - 1, x + radius);
      for (let xx = x0; xx <= x1; xx++) {
        const v = src[row + xx];
        if (isDilate ? v : !v) {
          val = isDilate ? 1 : 0;
          break;
        }
      }
      tmp[row + x] = val;
    }
  }
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(h - 1, y + radius);
    for (let x = 0; x < w; x++) {
      let val = isDilate ? 0 : 1;
      for (let yy = y0; yy <= y1; yy++) {
        const v = tmp[yy * w + x];
        if (isDilate ? v : !v) {
          val = isDilate ? 1 : 0;
          break;
        }
      }
      out[y * w + x] = val;
    }
  }
  return out;
}

// Moore-Neighbor outer boundary tracer on a binary 2D mask.
function traceOuterBoundary(mask, w, h) {
  let startX = -1;
  let startY = -1;
  outer: for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (mask[y * w + x]) {
        startX = x;
        startY = y;
        break outer;
      }
    }
  }
  if (startX < 0) return [];
  // 8-connected clockwise neighbors starting from West (-1, 0)
  const dx = [-1, -1, 0, 1, 1, 1, 0, -1];
  const dy = [0, -1, -1, -1, 0, 1, 1, 1];
  const contour = [{ x: startX, y: startY }];
  let cx = startX;
  let cy = startY;
  let backDir = 0; // entered from left (West)
  const maxSteps = w * h * 2;
  for (let step = 0; step < maxSteps; step++) {
    let found = false;
    for (let k = 0; k < 8; k++) {
      const dir = (backDir + k) % 8;
      const nx = cx + dx[dir];
      const ny = cy + dy[dir];
      if (nx >= 0 && nx < w && ny >= 0 && ny < h && mask[ny * w + nx]) {
        if (nx === startX && ny === startY && contour.length > 2) return contour;
        contour.push({ x: nx, y: ny });
        cx = nx;
        cy = ny;
        // Next search starts clockwise from the empty neighbor just before the step we took.
        backDir = (dir + 5) % 8;
        found = true;
        break;
      }
    }
    if (!found) break;
  }
  return contour;
}

export function detectTableContourFromFrame(frame, {
  inlierCamPoints = [],
  projectorQuadInCam = null,
  workingMaxWidth = 480,
} = {}) {
  if (!frame || !(frame.width >= 16) || !(frame.height >= 16)) {
    throw new Error("Invalid camera frame for table detection.");
  }
  const scale = Math.min(1, workingMaxWidth / frame.width);
  const w = Math.max(16, Math.round(frame.width * scale));
  const h = Math.max(16, Math.round(frame.height * scale));
  const hasRgba = Boolean(frame.rgba && frame.rgba.length >= frame.width * frame.height * 4);
  const R = new Float32Array(w * h);
  const G = new Float32Array(w * h);
  const B = new Float32Array(w * h);
  const L = new Float32Array(w * h);

  for (let y = 0; y < h; y++) {
    const sy = Math.min(frame.height - 1, Math.floor((y + 0.5) / scale));
    for (let x = 0; x < w; x++) {
      const sx = Math.min(frame.width - 1, Math.floor((x + 0.5) / scale));
      const idx = y * w + x;
      if (hasRgba) {
        const off = (sy * frame.width + sx) * 4;
        const r = frame.rgba[off];
        const g = frame.rgba[off + 1];
        const b = frame.rgba[off + 2];
        R[idx] = r;
        G[idx] = g;
        B[idx] = b;
        L[idx] = 0.299 * r + 0.587 * g + 0.114 * b;
      } else {
        const v = frame.pixels[sy * frame.width + sx];
        R[idx] = v;
        G[idx] = v;
        B[idx] = v;
        L[idx] = v;
      }
    }
  }

  // 1. Determine interior tabletop seed region from tabletop plane inliers (or image center).
  const scaledInliers = inlierCamPoints
    .filter(p => p && Number.isFinite(p.x) && Number.isFinite(p.y))
    .map(p => ({ x: p.x * scale, y: p.y * scale }));
  const seedCenter = scaledInliers.length >= 4
    ? polygonCentroid(scaledInliers)
    : { x: w * 0.5, y: h * 0.5 };
  const inlierHull = scaledInliers.length >= 4 ? computeConvexHull(scaledInliers) : null;
  const shrunkHull = inlierHull
    ? inlierHull.map(p => ({
      x: seedCenter.x + (p.x - seedCenter.x) * 0.84,
      y: seedCenter.y + (p.y - seedCenter.y) * 0.84,
    }))
    : null;

  const seedPts = [];
  const seedR = [];
  const seedG = [];
  const seedB = [];
  const boxRx = Math.max(4, Math.round(w * 0.12));
  const boxRy = Math.max(4, Math.round(h * 0.12));
  for (let y = 0; y < h; y += 2) {
    for (let x = 0; x < w; x += 2) {
      const inSeed = shrunkHull
        ? pointInPolygonXY({ x, y }, shrunkHull)
        : (Math.abs(x - seedCenter.x) <= boxRx && Math.abs(y - seedCenter.y) <= boxRy);
      if (!inSeed) continue;
      const idx = y * w + x;
      seedPts.push({ x, y, idx });
      seedR.push(R[idx]);
      seedG.push(G[idx]);
      seedB.push(B[idx]);
    }
  }
  // Also sample a small 3x3 patch around each verified tabletop plane inlier so lighting gradients
  // near the table corners are accurately represented in the tabletop color model.
  for (const pt of scaledInliers) {
    const cx = Math.round(pt.x);
    const cy = Math.round(pt.y);
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const sx = cx + dx;
        const sy = cy + dy;
        if (sx < 0 || sx >= w || sy < 0 || sy >= h) continue;
        const idx = sy * w + sx;
        seedPts.push({ x: sx, y: sy, idx });
        seedR.push(R[idx]);
        seedG.push(G[idx]);
        seedB.push(B[idx]);
      }
    }
  }
  if (seedR.length < 12) {
    for (let y = Math.max(0, Math.round(seedCenter.y) - 6); y <= Math.min(h - 1, Math.round(seedCenter.y) + 6); y++) {
      for (let x = Math.max(0, Math.round(seedCenter.x) - 6); x <= Math.min(w - 1, Math.round(seedCenter.x) + 6); x++) {
        const idx = y * w + x;
        seedPts.push({ x, y, idx });
        seedR.push(R[idx]);
        seedG.push(G[idx]);
        seedB.push(B[idx]);
      }
    }
  }

  const mR = medianOf(seedR);
  const mG = medianOf(seedG);
  const mB = medianOf(seedB);
  const mRG = mR - mG;
  const mBG = mB - mG;

  // Fit a gentle 2D linear illumination ramp over a set of sample points so directional spotlights
  // or window light gradients never split bright & shaded corners from the same surface.
  function fitLinearChannelOn(pts, vals, cx, cy, outlierCap = 55) {
    if (pts.length < 24) return { a: medianOf(vals), bx: 0, by: 0 };
    const med = medianOf(vals);
    let s00 = 0, s01 = 0, s02 = 0, s11 = 0, s12 = 0, s22 = 0;
    let b0 = 0, b1 = 0, b2 = 0;
    for (let i = 0; i < pts.length; i++) {
      const v = vals[i];
      if (Math.abs(v - med) > outlierCap) continue; // ignore outlier props/glints/plank mortar
      const nx = (pts[i].x - cx) / w;
      const ny = (pts[i].y - cy) / h;
      s00 += 1; s01 += nx; s02 += ny;
      s11 += nx * nx; s12 += nx * ny; s22 += ny * ny;
      b0 += v; b1 += nx * v; b2 += ny * v;
    }
    if (s00 < 16) return { a: med, bx: 0, by: 0 };
    const A = [
      [s00, s01, s02],
      [s01, s11 + 1e-4, s12],
      [s02, s12, s22 + 1e-4],
    ];
    const rhs = [b0, b1, b2];
    const det3 = (m) =>
      m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
      - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
      + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
    const D = det3(A);
    if (!Number.isFinite(D) || Math.abs(D) < 1e-9) return { a: med, bx: 0, by: 0 };
    const rep = (col) => A.map((row, r) => row.map((val, c) => (c === col ? rhs[r] : val)));
    const a = det3(rep(0)) / D;
    const bx = Math.max(-130, Math.min(130, det3(rep(1)) / D));
    const by = Math.max(-130, Math.min(130, det3(rep(2)) / D));
    return { a, bx, by };
  }

  const rampR = fitLinearChannelOn(seedPts, seedR, seedCenter.x, seedCenter.y, 55);
  const rampG = fitLinearChannelOn(seedPts, seedG, seedCenter.x, seedCenter.y, 55);
  const rampB = fitLinearChannelOn(seedPts, seedB, seedCenter.x, seedCenter.y, 55);

  const colorDistAt = (idx) => {
    const x = idx % w;
    const y = (idx - x) / w;
    const nx = (x - seedCenter.x) / w;
    const ny = (y - seedCenter.y) / h;
    // Clamp ramp extrapolation gently beyond the table so distant floor pixels aren't falsely pulled in
    const cnx = Math.max(-0.55, Math.min(0.55, nx));
    const cny = Math.max(-0.55, Math.min(0.55, ny));
    const predR = Math.max(0, Math.min(255, rampR.a + rampR.bx * cnx + rampR.by * cny));
    const predG = Math.max(0, Math.min(255, rampG.a + rampG.bx * cnx + rampG.by * cny));
    const predB = Math.max(0, Math.min(255, rampB.a + rampB.bx * cnx + rampB.by * cny));
    const dr = R[idx] - predR;
    const dg = G[idx] - predG;
    const db = B[idx] - predB;
    const dRG = (R[idx] - G[idx]) - (predR - predG);
    const dBG = (B[idx] - G[idx]) - (predB - predG);
    const rampDist = Math.sqrt(0.30 * dr * dr + 0.59 * dg * dg + 0.11 * db * db + 0.95 * (dRG * dRG + dBG * dBG));
    // Also check flat distance to median (prevents ramp extrapolation from accidentally matching a floor hue)
    const fr = R[idx] - mR;
    const fg = G[idx] - mG;
    const fb = B[idx] - mB;
    const fRG = (R[idx] - G[idx]) - mRG;
    const fBG = (B[idx] - G[idx]) - mBG;
    const flatDist = Math.sqrt(0.30 * fr * fr + 0.59 * fg * fg + 0.11 * fb * fb + 0.95 * (fRG * fRG + fBG * fBG));
    // Require chromaticity consistency with the flat tabletop median when using the ramp
    const chromaDiff = Math.hypot(fRG, fBG);
    return chromaDiff <= 30 ? Math.min(rampDist, flatDist) : flatDist;
  };

  const seedDists = seedPts.map(pt => colorDistAt(pt.idx));
  const outerDists = [];
  const marginX = Math.max(2, Math.round(w * 0.04));
  const marginY = Math.max(2, Math.round(h * 0.04));
  for (let y = 0; y < h; y += 2) {
    for (let x = 0; x < w; x += 2) {
      if (x < marginX || x >= w - marginX || y < marginY || y >= h - marginY) {
        outerDists.push(colorDistAt(y * w + x));
      }
    }
  }
  const seedMed = seedDists.length ? medianOf(seedDists) : 4;
  const seedP85 = seedDists.length ? percentile(seedDists, 0.85) : 10;
  const seedP95 = seedDists.length ? percentile(seedDists, 0.95) : 14;
  const outerMed = outerDists.length ? medianOf(outerDists) : 40;
  const seedSpread = Math.max(6.5, seedP85 * 1.40, seedP95 * 1.12);
  const minThresh = seedP85 <= 9 ? 12.5 : 17.5;
  let threshold = Math.min(52, Math.max(minThresh, seedSpread * 1.80));
  if (outerMed > seedMed + 12) {
    const valley = seedMed + (outerMed - seedMed) * 0.45;
    const upperCap = outerMed > seedP95 * 2.4 ? Math.min(64, valley) : Math.max(seedSpread * 1.60, minThresh);
    threshold = Math.min(upperCap, Math.max(minThresh, valley));
  }

  // 2. Build foreground similarity mask + morphological cleanup (closes small props/dice on table).
  const rawMask = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    rawMask[i] = colorDistAt(i) <= threshold ? 1 : 0;
  }
  let clean = morphOp(rawMask, w, h, 2, true);   // dilate
  clean = morphOp(clean, w, h, 2, false);        // erode (closing)
  clean = morphOp(clean, w, h, 1, false);        // erode
  clean = morphOp(clean, w, h, 1, true);         // dilate (opening)

  // Helper: extract seeded connected component & fill interior holes from any binary candidate mask.
  function extractSeededFilled(binaryMask) {
    const comp = new Uint8Array(w * h);
    const q = new Int32Array(w * h);
    let qh = 0;
    let qt = 0;
    const pushS = (x, y) => {
      if (x < 0 || x >= w || y < 0 || y >= h) return;
      const idx = y * w + x;
      if (binaryMask[idx] && !comp[idx]) {
        comp[idx] = 1;
        q[qt++] = idx;
      }
    };
    pushS(Math.round(seedCenter.x), Math.round(seedCenter.y));
    for (const pt of scaledInliers) pushS(Math.round(pt.x), Math.round(pt.y));
    if (qt === 0) {
      for (let rad = 1; rad <= Math.max(w, h) * 0.25 && qt === 0; rad++) {
        for (let a = 0; a < 16; a++) {
          const ang = (Math.PI * 2 * a) / 16;
          pushS(Math.round(seedCenter.x + Math.cos(ang) * rad), Math.round(seedCenter.y + Math.sin(ang) * rad));
        }
      }
    }
    while (qh < qt) {
      const idx = q[qh++];
      const x = idx % w;
      const y = (idx - x) / w;
      if (x > 0 && binaryMask[idx - 1] && !comp[idx - 1]) { comp[idx - 1] = 1; q[qt++] = idx - 1; }
      if (x + 1 < w && binaryMask[idx + 1] && !comp[idx + 1]) { comp[idx + 1] = 1; q[qt++] = idx + 1; }
      if (y > 0 && binaryMask[idx - w] && !comp[idx - w]) { comp[idx - w] = 1; q[qt++] = idx - w; }
      if (y + 1 < h && binaryMask[idx + w] && !comp[idx + w]) { comp[idx + w] = 1; q[qt++] = idx + w; }
    }

    const ext = new Uint8Array(w * h);
    qh = 0;
    qt = 0;
    const pushE = (x, y) => {
      const idx = y * w + x;
      if (!comp[idx] && !ext[idx]) {
        ext[idx] = 1;
        q[qt++] = idx;
      }
    };
    for (let x = 0; x < w; x++) { pushE(x, 0); pushE(x, h - 1); }
    for (let y = 0; y < h; y++) { pushE(0, y); pushE(w - 1, y); }
    while (qh < qt) {
      const idx = q[qh++];
      const x = idx % w;
      const y = (idx - x) / w;
      if (x > 0 && !comp[idx - 1] && !ext[idx - 1]) { ext[idx - 1] = 1; q[qt++] = idx - 1; }
      if (x + 1 < w && !comp[idx + 1] && !ext[idx + 1]) { ext[idx + 1] = 1; q[qt++] = idx + 1; }
      if (y > 0 && !comp[idx - w] && !ext[idx - w]) { ext[idx - w] = 1; q[qt++] = idx - w; }
      if (y + 1 < h && !comp[idx + w] && !ext[idx + w]) { ext[idx + w] = 1; q[qt++] = idx + w; }
    }

    const res = new Uint8Array(w * h);
    let area = 0;
    let borderTouches = 0;
    const borderTotal = 2 * w + 2 * h - 4;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = y * w + x;
        if (!ext[idx]) {
          res[idx] = 1;
          area++;
          if (x === 0 || x === w - 1 || y === 0 || y === h - 1) borderTouches++;
        }
      }
    }
    const aFrac = area / (w * h);
    const bFrac = borderTouches / Math.max(1, borderTotal);
    const leaked = aFrac > 0.88 || bFrac > 0.65 || aFrac < 0.03;
    let inliersInside = 0;
    for (const pt of scaledInliers) {
      const ix = Math.max(0, Math.min(w - 1, Math.round(pt.x)));
      const iy = Math.max(0, Math.min(h - 1, Math.round(pt.y)));
      if (res[iy * w + ix]) inliersInside++;
    }
    return { mask: res, areaFrac: aFrac, borderFrac: bFrac, leaked, inliersInside };
  }

  // 3. Candidate A: interior-similarity tabletop segmentation (best for uniform wood/felt/slate tables).
  let primaryRes = extractSeededFilled(clean);

  // 3b. Smooth edge-stopped chromatic region growth: real dining tables under side window light,
  //     ceiling glare, or wide-angle lens vignetting often have non-linear (curved) brightness
  //     gradients across the same surface (e.g. L=140 center -> L=196 bright left edge). Expanding
  //     outward ONLY across smooth neighbor steps (never jumping a physical edge cliff!) with
  //     matching tabletop chromaticity recovers all bright/shaded corners cleanly without leaking.
  if (!primaryRes.leaked && seedMed <= 18 && seedP85 <= 35) {
    const mL = 0.299 * mR + 0.587 * mG + 0.114 * mB;
    const seedChromas = seedPts.map(pt => Math.hypot((R[pt.idx] - G[pt.idx]) - mRG, (B[pt.idx] - G[pt.idx]) - mBG));
    const seedChromaP95 = seedChromas.length ? percentile(seedChromas, 0.95) : 8;
    const maxChroma = Math.min(26, Math.max(15, seedChromaP95 * 1.65));

    const outerLs = [];
    for (let y = 0; y < h; y += 2) {
      for (let x = 0; x < w; x += 2) {
        if (x < marginX || x >= w - marginX || y < marginY || y >= h - marginY) {
          outerLs.push(L[y * w + x]);
        }
      }
    }
    const outerMedL = outerLs.length ? medianOf(outerLs) : mL;
    let minL = Math.max(10, mL * 0.58);
    let maxL = Math.min(255, mL * 1.65 + 15);
    if (outerMedL < mL - 30) minL = Math.max(minL, outerMedL + (mL - outerMedL) * 0.42);
    if (outerMedL > mL + 30) maxL = Math.min(maxL, mL + (outerMedL - mL) * 0.42);

    const grown = primaryRes.mask.slice();
    const gq = new Int32Array(w * h);
    let gqh = 0;
    let gqt = 0;
    for (let i = 0; i < w * h; i++) {
      if (grown[i]) gq[gqt++] = i;
    }
    const tryGrow = (fromIdx, toIdx) => {
      if (grown[toIdx]) return;
      const stepDiff = Math.hypot(R[toIdx] - R[fromIdx], G[toIdx] - G[fromIdx], B[toIdx] - B[fromIdx]);
      if (stepDiff > 18) return;
      const cDist = Math.hypot((R[toIdx] - G[toIdx]) - mRG, (B[toIdx] - G[toIdx]) - mBG);
      if (cDist > maxChroma) return;
      if (L[toIdx] < minL || L[toIdx] > maxL) return;
      grown[toIdx] = 1;
      gq[gqt++] = toIdx;
    };
    while (gqh < gqt) {
      const idx = gq[gqh++];
      const x = idx % w;
      const y = (idx - x) / w;
      if (x > 0) tryGrow(idx, idx - 1);
      if (x + 1 < w) tryGrow(idx, idx + 1);
      if (y > 0) tryGrow(idx, idx - w);
      if (y + 1 < h) tryGrow(idx, idx + w);
    }
    const grownRes = extractSeededFilled(grown);
    if (!grownRes.leaked && grownRes.borderFrac <= primaryRes.borderFrac + 0.16 && grownRes.inliersInside >= primaryRes.inliersInside) {
      primaryRes = grownRes;
    }
  }

  // 4. Candidate B: exterior floor-exclusion segmentation (essential for richly printed Warhammer
  //    battlemats or textured boards whose internal print variance is high while the surrounding
  //    room floor is consistent hardwood/carpet/tile!).
  let chosen = primaryRes;
  const shouldTryFloorExclusion = primaryRes.leaked || primaryRes.borderFrac > 0.12 || seedP85 > 20 || (scaledInliers.length >= 4 && primaryRes.inliersInside < scaledInliers.length);
  if (shouldTryFloorExclusion) {
    const fMarginX = Math.max(3, Math.round(w * 0.055));
    const fMarginY = Math.max(3, Math.round(h * 0.055));
    const fPts = [];
    const fR = [];
    const fG = [];
    const fB = [];
    for (let y = 0; y < h; y += 2) {
      for (let x = 0; x < w; x += 2) {
        if (x >= fMarginX && x < w - fMarginX && y >= fMarginY && y < h - fMarginY) continue;
        if (inlierHull && pointInPolygonXY({ x, y }, inlierHull)) continue;
        const idx = y * w + x;
        fPts.push({ x, y, idx });
        fR.push(R[idx]);
        fG.push(G[idx]);
        fB.push(B[idx]);
      }
    }
    if (fPts.length >= 24) {
      const fmR = medianOf(fR);
      const fmG = medianOf(fG);
      const fmB = medianOf(fB);
      const fmRG = fmR - fmG;
      const fmBG = fmB - fmG;
      const fRampR = fitLinearChannelOn(fPts, fR, w * 0.5, h * 0.5, 42);
      const fRampG = fitLinearChannelOn(fPts, fG, w * 0.5, h * 0.5, 42);
      const fRampB = fitLinearChannelOn(fPts, fB, w * 0.5, h * 0.5, 42);
      const floorDistAt = (idx) => {
        const x = idx % w;
        const y = (idx - x) / w;
        const nx = (x - w * 0.5) / w;
        const ny = (y - h * 0.5) / h;
        const predR = Math.max(0, Math.min(255, fRampR.a + fRampR.bx * nx + fRampR.by * ny));
        const predG = Math.max(0, Math.min(255, fRampG.a + fRampG.bx * nx + fRampG.by * ny));
        const predB = Math.max(0, Math.min(255, fRampB.a + fRampB.bx * nx + fRampB.by * ny));
        const dr = R[idx] - predR;
        const dg = G[idx] - predG;
        const db = B[idx] - predB;
        const dRG = (R[idx] - G[idx]) - (predR - predG);
        const dBG = (B[idx] - G[idx]) - (predB - predG);
        const rDist = Math.sqrt(0.30 * dr * dr + 0.59 * dg * dg + 0.11 * db * db + 0.45 * (dRG * dRG + dBG * dBG));
        const fr = R[idx] - fmR;
        const fg = G[idx] - fmG;
        const fb = B[idx] - fmB;
        const fRG = (R[idx] - G[idx]) - fmRG;
        const fBG = (B[idx] - G[idx]) - fmBG;
        const fDist = Math.sqrt(0.30 * fr * fr + 0.59 * fg * fg + 0.11 * fb * fb + 0.45 * (fRG * fRG + fBG * fBG));
        return Math.hypot(fRG, fBG) <= 34 ? Math.min(rDist, fDist) : fDist;
      };
      const fDists = fPts.map(pt => floorDistAt(pt.idx));
      const fP85 = percentile(fDists, 0.85);
      const fP88 = percentile(fDists, 0.88);
      const fThresh = Math.min(28, Math.max(14, fP88 * 1.25));

      const floorRaw = new Uint8Array(w * h);
      const fmSum = Math.max(1, fmR + fmG + fmB);
      const fmCr = fmR / fmSum;
      const fmCg = fmG / fmSum;
      const fmCb = fmB / fmSum;
      const floorChromaMag = Math.hypot(fmRG, fmBG);
      const fcUx = floorChromaMag > 1e-4 ? fmRG / floorChromaMag : 0;
      const fcUy = floorChromaMag > 1e-4 ? fmBG / floorChromaMag : 0;
      for (let i = 0; i < w * h; i++) {
        if (floorDistAt(i) <= fThresh) {
          floorRaw[i] = 1;
          continue;
        }
        // Physical dichromatic floor invariance (Shafer reflection model):
        //  1) Cast table shadows on the floor darken luminance (0.44..1.03x) while preserving
        //     both normalized chromaticity and specular-invariant chroma (R-G, B-G).
        //  2) Overhead ceiling-lamp specular highlights on lacquered parquet/tile brighten
        //     luminance (0.98..1.50x) while scaling chroma collinearly toward white!
        const x = i % w;
        const y = (i - x) / w;
        const nx = (x - w * 0.5) / w;
        const ny = (y - h * 0.5) / h;
        const pR = Math.max(1, fRampR.a + fRampR.bx * nx + fRampR.by * ny);
        const pG = Math.max(1, fRampG.a + fRampG.bx * nx + fRampG.by * ny);
        const pB = Math.max(1, fRampB.a + fRampB.bx * nx + fRampB.by * ny);
        const pL = 0.299 * pR + 0.587 * pG + 0.114 * pB;
        if (pL >= 45) {
          const ratio = L[i] / pL;
          const rg = R[i] - G[i];
          const bg = B[i] - G[i];
          if (ratio >= 0.44 && ratio <= 1.03) {
            const pSum = Math.max(1, R[i] + G[i] + B[i]);
            const cDiff = Math.abs(R[i] / pSum - fmCr) + Math.abs(G[i] / pSum - fmCg) + Math.abs(B[i] / pSum - fmCb);
            const specInvChroma = Math.hypot(rg - fmRG, bg - fmBG);
            if (cDiff <= 0.045 || (floorChromaMag >= 8 && specInvChroma <= 10.5)) {
              floorRaw[i] = 1;
              continue;
            }
          }
          if (ratio >= 0.98 && ratio <= 1.50) {
            if (floorChromaMag >= 8) {
              const proj = rg * fcUx + bg * fcUy;
              const perp = Math.abs(rg * (-fcUy) + bg * fcUx);
              if (perp <= 8.0 && proj >= 0.20 * floorChromaMag && proj <= 1.35 * floorChromaMag) {
                floorRaw[i] = 1;
              }
            } else if (Math.hypot(rg, bg) <= 10.0) {
              floorRaw[i] = 1;
            }
          }
        }
      }
      // Bridge ONLY thin 1-2px floor plank mortar / tile grout lines whose opposite sides are BOTH
      // verified floor pixels — NEVER dilates outward across a real tabletop edge!
      const floorClean = floorRaw.slice();
      for (let y = 2; y < h - 2; y++) {
        const row = y * w;
        for (let x = 2; x < w - 2; x++) {
          const idx = row + x;
          if (floorClean[idx]) continue;
          if (
            (floorRaw[idx - 1] && floorRaw[idx + 1])
            || (floorRaw[idx - w] && floorRaw[idx + w])
            || (floorRaw[idx - 2] && floorRaw[idx + 2])
            || (floorRaw[idx - 2 * w] && floorRaw[idx + 2 * w])
          ) {
            floorClean[idx] = 1;
          }
        }
      }

      // Flood-fill surrounding room floor inward from all 4 image edges (never breaching shrunk tabletop hull)
      const floorExt = new Uint8Array(w * h);
      const fq = new Int32Array(w * h);
      let fqh = 0;
      let fqt = 0;
      const pushF = (x, y) => {
        const idx = y * w + x;
        if (floorClean[idx] && !floorExt[idx]) { floorExt[idx] = 1; fq[fqt++] = idx; }
      };
      for (let x = 0; x < w; x++) { pushF(x, 0); pushF(x, h - 1); }
      for (let y = 0; y < h; y++) { pushF(0, y); pushF(w - 1, y); }
      while (fqh < fqt) {
        const idx = fq[fqh++];
        const x = idx % w;
        const y = (idx - x) / w;
        if (x > 0 && floorClean[idx - 1] && !floorExt[idx - 1]) { floorExt[idx - 1] = 1; fq[fqt++] = idx - 1; }
        if (x + 1 < w && floorClean[idx + 1] && !floorExt[idx + 1]) { floorExt[idx + 1] = 1; fq[fqt++] = idx + 1; }
        if (y > 0 && floorClean[idx - w] && !floorExt[idx - w]) { floorExt[idx - w] = 1; fq[fqt++] = idx - w; }
        if (y + 1 < h && floorClean[idx + w] && !floorExt[idx + w]) { floorExt[idx + w] = 1; fq[fqt++] = idx + w; }
      }

      const nonFloorRaw = new Uint8Array(w * h);
      for (let i = 0; i < w * h; i++) nonFloorRaw[i] = floorExt[i] ? 0 : 1;
      // Shave tiny table legs / narrow edge shadows sticking out beneath the tabletop
      let nonFloorClean = morphOp(nonFloorRaw, w, h, 2, false);
      nonFloorClean = morphOp(nonFloorClean, w, h, 2, true);
      const bgRes = extractSeededFilled(nonFloorClean);

      const minInliersReq = scaledInliers.length ? Math.ceil(scaledInliers.length * 0.6) : 0;
      if (!bgRes.leaked && bgRes.inliersInside >= minInliersReq) {
        const floorIsMuchCleaner = fP85 < seedP85 * 0.65;
        const primaryBorderBleed = primaryRes.borderFrac > 0.12 && bgRes.borderFrac < 0.05 && bgRes.inliersInside >= primaryRes.inliersInside;
        if (
          primaryRes.leaked
          || primaryBorderBleed
          || bgRes.inliersInside > primaryRes.inliersInside
          || (seedP85 > 22 && floorIsMuchCleaner && bgRes.inliersInside >= primaryRes.inliersInside && bgRes.borderFrac < 0.25)
        ) {
          chosen = bgRes;
        }
      }
    }
  }

  const filled = chosen.mask;
  const areaFrac = chosen.areaFrac;
  const leakedToBorder = chosen.leaked;

  if (leakedToBorder) {
    const fallback = (inlierCamPoints.length >= 4 && polygonArea(computeConvexHull(inlierCamPoints)) > frame.width * frame.height * 0.03)
      ? computeConvexHull(inlierCamPoints)
      : (Array.isArray(projectorQuadInCam) && projectorQuadInCam.length >= 4
        ? projectorQuadInCam.map(p => ({ x: p.x, y: p.y }))
        : [
          { x: frame.width * 0.1, y: frame.height * 0.1 },
          { x: frame.width * 0.9, y: frame.height * 0.1 },
          { x: frame.width * 0.9, y: frame.height * 0.9 },
          { x: frame.width * 0.1, y: frame.height * 0.9 },
        ]);
    return { contour: fallback, usedPlaneFallback: true, areaFraction: areaFrac };
  }

  // 5. Trace outer boundary, smooth staircase noise, scale back to camera pixels, and simplify cleanly.
  const rawBoundary = traceOuterBoundary(filled, w, h);
  if (rawBoundary.length < 8) {
    throw new Error("Could not find a clear tabletop boundary in the camera image.");
  }
  const smoothed = smoothClosedPolygon(rawBoundary, 2).map(p => ({
    x: (p.x + 0.5) / scale,
    y: (p.y + 0.5) / scale,
  }));
  let perim = 0;
  for (let i = 0; i < smoothed.length; i++) {
    const a = smoothed[i];
    const b = smoothed[(i + 1) % smoothed.length];
    perim += Math.hypot(b.x - a.x, b.y - a.y);
  }
  const contour = simplifyClosedPolygon(smoothed, Math.max(1.5, perim * 0.002));
  return {
    contour: contour.length >= 4 ? contour : smoothed,
    usedPlaneFallback: false,
    areaFraction: areaFrac,
  };
}

// Full-resolution 1D scanline edge refinement for rectangular tables directly on the active camera frame.
// Samples 40 perpendicular profiles per side in full RGB resolution, finds each side's sharpest physical
// tabletop -> floor transition using local interior color adaptation, maps hits into undistorted projector
// space, runs RANSAC + TLS straight-line fitting per side, and intersects the 4 lines to get exact corners.
function refineRectCornersOnFullFrame(roughCornersProj, {
  frame,
  cameraToProjector,
  projectorToCamera,
  projectorSize,
}) {
  if (!frame || !(frame.width >= 64) || !(frame.height >= 64) || roughCornersProj?.length !== 4) {
    return roughCornersProj;
  }
  const cw = frame.width;
  const ch = frame.height;
  const hasRgba = Boolean(frame.rgba && frame.rgba.length >= cw * ch * 4);
  if (!hasRgba && !frame.pixels) return roughCornersProj;

  const sampleColor = (x, y) => {
    const ix = Math.max(0, Math.min(cw - 1, Math.round(x)));
    const iy = Math.max(0, Math.min(ch - 1, Math.round(y)));
    if (hasRgba) {
      const o = (iy * cw + ix) * 4;
      return [frame.rgba[o], frame.rgba[o + 1], frame.rgba[o + 2]];
    }
    const v = frame.pixels[iy * cw + ix];
    return [v, v, v];
  };

  const W = projectorSize.width;
  const H = projectorSize.height;
  const searchScale = Math.max(0.5, Math.min(2.0, cw / 1920));
  const dMin = -Math.round(36 * searchScale);
  const dMax = Math.round(48 * searchScale);
  const inStart = -Math.round(32 * searchScale);
  const inEnd = -Math.round(14 * searchScale);
  const scanLo = -Math.round(20 * searchScale);
  const scanHi = Math.round(38 * searchScale);
  const stepGrad = Math.max(2, Math.round(4 * searchScale));
  const stepFar = Math.max(4, Math.round(8 * searchScale));
  const lineTol = Math.max(3.0, Math.min(W, H) * 0.004);
  const maxShift = Math.min(W, H) * 0.065;

  const centerProj = polygonCentroid(roughCornersProj);
  const roughArea = polygonArea(roughCornersProj);
  const refinedLines = [];

  for (let s = 0; s < 4; s++) {
    const pA = roughCornersProj[s];
    const pB = roughCornersProj[(s + 1) % 4];
    const dx = pB.x - pA.x;
    const dy = pB.y - pA.y;
    const len = Math.hypot(dx, dy);
    if (len < 10) return roughCornersProj;

    const rA = -dy / len;
    const rB = dx / len;
    const roughLine = { a: rA, b: rB, c: -(rA * pA.x + rB * pA.y) };

    let nx = dy / len;
    let ny = -dx / len;
    const mid = { x: (pA.x + pB.x) * 0.5, y: (pA.y + pB.y) * 0.5 };
    if ((mid.x - centerProj.x) * nx + (mid.y - centerProj.y) * ny < 0) {
      nx = -nx;
      ny = -ny;
    }

    const sideHitsProj = [];
    const N = 40;
    for (let k = 0; k < N; k++) {
      const t = 0.06 + (0.88 * k) / (N - 1);
      const pBase = { x: pA.x + dx * t, y: pA.y + dy * t };
      const cBase = projectorToCamera(pBase);
      const cOut = projectorToCamera({ x: pBase.x + nx * 12, y: pBase.y + ny * 12 });
      const odx = cOut.x - cBase.x;
      const ody = cOut.y - cBase.y;
      const olen = Math.hypot(odx, ody);
      if (!Number.isFinite(olen) || olen < 1e-6) continue;
      const ux = odx / olen;
      const uy = ody / olen;

      const profLen = dMax - dMin + 1;
      const prof = new Array(profLen);
      for (let d = dMin; d <= dMax; d++) {
        const sx = cBase.x + ux * d;
        const sy = cBase.y + uy * d;
        if (sx < 0 || sx >= cw || sy < 0 || sy >= ch) {
          prof[d - dMin] = null;
        } else {
          prof[d - dMin] = sampleColor(sx, sy);
        }
      }

      const inRs = [];
      const inGs = [];
      const inBs = [];
      for (let d = inStart; d <= inEnd; d++) {
        const c = prof[d - dMin];
        if (c) {
          inRs.push(c[0]);
          inGs.push(c[1]);
          inBs.push(c[2]);
        }
      }
      if (inRs.length < 6) continue;
      const ir = medianOf(inRs);
      const ig = medianOf(inGs);
      const ib = medianOf(inBs);
      const inDists = [];
      for (let d = inStart; d <= inEnd; d++) {
        const c = prof[d - dMin];
        if (c) inDists.push(Math.hypot(c[0] - ir, c[1] - ig, c[2] - ib));
      }
      const inNoise = Math.max(4, medianOf(inDists) * 2.5);

      let bestScore = -1;
      let bestD = null;
      for (let d = scanLo; d <= scanHi; d++) {
        const idxIn = d - stepGrad - dMin;
        const idxAt = d - dMin;
        const idxOut1 = d + stepGrad - dMin;
        const idxOut2 = d + stepFar - dMin;
        if (idxIn < 0 || idxOut2 >= profLen) continue;
        const cIn = prof[idxIn];
        const cAt = prof[idxAt];
        const idxOutNear = d + Math.max(1, Math.min(2, stepGrad)) - dMin;
        const cOut1 = prof[idxOut1] ?? (idxOutNear < profLen ? prof[idxOutNear] : null);
        const cOut2 = prof[idxOut2] ?? cOut1;
        if (!cIn || !cAt || !cOut1 || !cOut2) continue;
        const distIn = Math.hypot(cIn[0] - ir, cIn[1] - ig, cIn[2] - ib);
        const distOut1 = Math.hypot(cOut1[0] - ir, cOut1[1] - ig, cOut1[2] - ib);
        const distOut2 = Math.hypot(cOut2[0] - ir, cOut2[1] - ig, cOut2[2] - ib);
        if (distIn > Math.max(28, inNoise * 3.5)) continue;
        if (distOut1 < Math.max(24, inNoise * 2.5) || distOut2 < Math.max(24, inNoise * 2.5)) continue;
        const localGrad = Math.hypot(cOut1[0] - cIn[0], cOut1[1] - cIn[1], cOut1[2] - cIn[2]);
        const score = localGrad + Math.min(distOut1, distOut2) * 0.35 - distIn * 0.5;
        if (score > bestScore) {
          bestScore = score;
          bestD = d;
        }
      }

      if (bestD !== null) {
        const peakWin = Math.max(2, Math.round(3 * searchScale));
        let peakG = -1;
        let peakD = bestD;
        for (let dd = bestD - peakWin; dd <= bestD + peakWin; dd++) {
          const iA = dd - 1 - dMin;
          const iB = dd + 1 - dMin;
          if (iA < 0 || iB >= profLen || !prof[iA] || !prof[iB]) continue;
          const g = Math.hypot(prof[iB][0] - prof[iA][0], prof[iB][1] - prof[iA][1], prof[iB][2] - prof[iA][2]);
          if (g > peakG) {
            peakG = g;
            peakD = dd;
          }
        }
        // Parabolic sub-pixel peak refinement when neighbors exist
        let subD = peakD;
        const gAt = (dd) => {
          const iA = dd - 1 - dMin;
          const iB = dd + 1 - dMin;
          if (iA < 0 || iB >= profLen || !prof[iA] || !prof[iB]) return -1;
          return Math.hypot(prof[iB][0] - prof[iA][0], prof[iB][1] - prof[iA][1], prof[iB][2] - prof[iA][2]);
        };
        const gPrev = gAt(peakD - 1);
        const gCurr = gAt(peakD);
        const gNext = gAt(peakD + 1);
        if (gPrev >= 0 && gCurr >= 0 && gNext >= 0) {
          const denom = gPrev - 2 * gCurr + gNext;
          if (Math.abs(denom) > 1e-6) {
            subD += Math.max(-0.5, Math.min(0.5, 0.5 * (gPrev - gNext) / denom));
          }
        }
        const hitCam = { x: cBase.x + ux * subD, y: cBase.y + uy * subD };
        const hitProj = cameraToProjector(hitCam);
        if (Number.isFinite(hitProj.x) && Number.isFinite(hitProj.y)) {
          sideHitsProj.push(hitProj);
        }
      }
    }

    const fitted = fitRobustLine2D(sideHitsProj, lineTol);
    const shiftAtMid = fitted ? Math.abs(fitted.a * mid.x + fitted.b * mid.y + fitted.c) : Infinity;
    const accepted = fitted
      && sideHitsProj.length >= 14
      && fitted.inliers >= 12
      && fitted.inliers >= sideHitsProj.length * 0.55
      && shiftAtMid <= maxShift;
    refinedLines.push(accepted ? fitted : roughLine);
  }

  const refined = [
    intersectLines2D(refinedLines[3], refinedLines[0]), // TL
    intersectLines2D(refinedLines[0], refinedLines[1]), // TR
    intersectLines2D(refinedLines[1], refinedLines[2]), // BR
    intersectLines2D(refinedLines[2], refinedLines[3]), // BL
  ];
  if (refined.some(p => !p || !Number.isFinite(p.x) || !Number.isFinite(p.y))) {
    return roughCornersProj;
  }
  const refArea = polygonArea(refined);
  if (!(refArea > roughArea * 0.72 && refArea < roughArea * 1.38)) {
    return roughCornersProj;
  }
  return refined;
}

// ---------------------------------------------------------------------------
// 3. Table Shape Fitting ("table-shape" vs "rectangle") & Projector Mapping
// ---------------------------------------------------------------------------

export function fitTableCalibrationGeometry({
  cameraContour,
  cameraToProjector,
  projectorToCamera,
  projectorSize,
  fitMode = "table-shape",
  margin = 0.004,
  frame = null,
}) {
  if (!Array.isArray(cameraContour) || cameraContour.length < 3) {
    throw new Error("Table contour is empty.");
  }
  const mode = fitMode === "rectangle" ? "rectangle" : "table-shape";
  const W = projectorSize.width;
  const H = projectorSize.height;
  const padX = W * margin;
  const padY = H * margin;

  // Map camera-space table contour into projector pixel space (which is aligned to the tabletop plane).
  const projContourRaw = cameraContour.map(pt => cameraToProjector(pt));
  const rawArea = polygonArea(projContourRaw);
  const projContour = clipPolygonToRect(projContourRaw, padX, padY, W - padX, H - padY);
  if (projContour.length < 3 || polygonArea(projContour) < W * H * 0.02) {
    throw new Error("The detected tabletop is outside the projector's usable area.");
  }
  const clippedAreaRatio = rawArea > 1e-6 ? polygonArea(projContour) / rawArea : 1;
  const anyVertexClipped = projContourRaw.some(p => p.x < padX || p.x > W - padX || p.y < padY || p.y > H - padY);
  const clippedToProjector = clippedAreaRatio < 0.985 || anyVertexClipped;
  const massivelyClipped = clippedAreaRatio < 0.90;

  // Compute minimum-area OBB in projector space and classify the physical table shape.
  // When only a thin sliver (<10% area) extends past the projector beam (e.g. a corner just
  // above projY = 0), classify on the unclipped physical contour first so Sutherland-Hodgman
  // clipping does not bevel a crisp rectangular table into a tilted 5-gon!
  let obb = computeMinimumAreaOBB(projContour);
  let normContourPts = projContour.map(p => obb.toNorm(p));
  let shapeInfo = classifyTableShape(normContourPts, obb.aspectRatio);
  let rawRectObb = null;
  let rawRectQuad = null;
  if ((clippedToProjector || anyVertexClipped) && !massivelyClipped && projContourRaw.length >= 4) {
    const rawObb = computeMinimumAreaOBB(projContourRaw);
    const rawNorm = projContourRaw.map(p => rawObb.toNorm(p));
    const rawInfo = classifyTableShape(rawNorm, rawObb.aspectRatio);
    if (rawInfo.detectedKind === "rectangle" && rawInfo.quad) {
      rawRectObb = rawObb;
      rawRectQuad = rawInfo.quad;
      shapeInfo = rawInfo;
    }
  }

  // For symmetric circular tables, align the bounding square axes cleanly with the CAMERA horizontal/vertical
  // axes (mapped into projector space) instead of an arbitrary convex-hull edge angle!
  if (shapeInfo.detectedKind === "circle" && !clippedToProjector) {
    const pCenter = polygonCentroid(projContour);
    const cCenter = projectorToCamera(pCenter);
    const pRight = cameraToProjector({ x: cCenter.x + 25, y: cCenter.y });
    const dx = pRight.x - pCenter.x;
    const dy = pRight.y - pCenter.y;
    const len = Math.hypot(dx, dy);
    if (len > 1e-6) {
      const ux = dx / len;
      const uy = dy / len;
      let vx = -uy;
      let vy = ux;
      // Ensure +v aligns with camera +Y (down)
      const cDown = projectorToCamera({ x: pCenter.x + vx * 25, y: pCenter.y + vy * 25 });
      if (cDown.y < cCenter.y) {
        vx = -vx;
        vy = -vy;
      }
      let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
      for (const p of projContour) {
        const u = p.x * ux + p.y * uy;
        const v = p.x * vx + p.y * vy;
        if (u < minU) minU = u;
        if (u > maxU) maxU = u;
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      }
      const width = Math.max(1e-6, maxU - minU);
      const height = Math.max(1e-6, maxV - minV);
      const toWorld = (nx, ny) => {
        const u = minU + nx * width;
        const v = minV + ny * height;
        return { x: u * ux + v * vx, y: u * uy + v * vy };
      };
      const toNorm = (p) => ({
        x: (p.x * ux + p.y * uy - minU) / width,
        y: (p.x * vx + p.y * vy - minV) / height,
      });
      obb = {
        corners: [toWorld(0, 0), toWorld(1, 0), toWorld(1, 1), toWorld(0, 1)],
        width,
        height,
        aspectRatio: width / height,
        area: width * height,
        toWorld,
        toNorm,
      };
      normContourPts = projContour.map(p => obb.toNorm(p));
    }
  }

  // Canonicalize the 4 board corners so Board (0,0)->(1,0)->(1,1)->(0,1) ALWAYS aligns upright with the
  // user's CAMERA view (TL -> TR -> BR -> BL, clockwise in camera screen coordinates), preventing 90°/180°
  // dashboard flips whenever the ceiling projector is mounted upside-down or opposite the camera!
  function canonicalizeCornersToCamera(projQuad) {
    let pArr = projQuad.slice();
    let cArr = pArr.map(p => projectorToCamera(p));
    // Ensure clockwise winding in camera screen space (+X right, +Y down => signed area > 0)
    let signedArea2 = 0;
    for (let i = 0; i < 4; i++) {
      const a = cArr[i];
      const b = cArr[(i + 1) % 4];
      signedArea2 += a.x * b.y - b.x * a.y;
    }
    if (signedArea2 < 0) {
      pArr = pArr.slice().reverse();
      cArr = cArr.slice().reverse();
    }
    let bestK = 0;
    let bestScore = -Infinity;
    for (let k = 0; k < 4; k++) {
      const c0 = cArr[k];
      const c1 = cArr[(k + 1) % 4];
      const c3 = cArr[(k + 3) % 4];
      const topLen = Math.hypot(c1.x - c0.x, c1.y - c0.y) || 1;
      const leftLen = Math.hypot(c3.x - c0.x, c3.y - c0.y) || 1;
      const score = (c1.x - c0.x) / topLen + (c3.y - c0.y) / leftLen;
      if (score > bestScore) {
        bestScore = score;
        bestK = k;
      }
    }
    return [0, 1, 2, 3].map(i => pArr[(bestK + i) % 4]);
  }

  const clampToProjector = (quad) => {
    // Clamp corners to projector beam [0..W] x [0..H] while sliding along the
    // perpendicular physical side edges whenever one axis exceeds the beam (keeps clipped corners
    // dead-collinear with the physical left/right/top/bottom table lips and uses 100% of the beam!).
    const edgePad = 0;
    let clampedDist = 0;
    const clippedEdges = { top: false, right: false, bottom: false, left: false };
    const out = quad.map((p, idx) => {
      let cx = p.x;
      let cy = p.y;
      const vPartner = quad[idx === 0 ? 3 : idx === 1 ? 2 : idx === 2 ? 1 : 0];
      const hPartner = quad[idx === 0 ? 1 : idx === 1 ? 0 : idx === 2 ? 3 : 2];
      if (cy < edgePad) {
        clippedEdges.top = true;
        const dy = vPartner.y - p.y;
        if (Math.abs(dy) > 1e-3) cx = p.x + ((edgePad - p.y) / dy) * (vPartner.x - p.x);
        cy = edgePad;
      } else if (cy > H - edgePad) {
        clippedEdges.bottom = true;
        const dy = vPartner.y - p.y;
        if (Math.abs(dy) > 1e-3) cx = p.x + ((H - edgePad - p.y) / dy) * (vPartner.x - p.x);
        cy = H - edgePad;
      }
      if (cx < edgePad) {
        clippedEdges.left = true;
        const dx = hPartner.x - p.x;
        if (Math.abs(dx) > 1e-3) cy = p.y + ((edgePad - p.x) / dx) * (hPartner.y - p.y);
        cx = edgePad;
      } else if (cx > W - edgePad) {
        clippedEdges.right = true;
        const dx = hPartner.x - p.x;
        if (Math.abs(dx) > 1e-3) cy = p.y + ((W - edgePad - p.x) / dx) * (hPartner.y - p.y);
        cx = W - edgePad;
      }
      cx = Math.min(W - edgePad, Math.max(edgePad, cx));
      cy = Math.min(H - edgePad, Math.max(edgePad, cy));
      clampedDist = Math.max(clampedDist, Math.hypot(cx - p.x, cy - p.y));
      return { x: cx, y: cy };
    });
    return { corners: out, clampedDist, clippedEdges };
  };

  let projectorCorners;
  let contourNorm = null;
  let aspectRatio = obb.aspectRatio;
  let isClippedToProjector = clippedToProjector;
  let clippedEdges = { top: false, right: false, bottom: false, left: false };
  let maxClippedPx = 0;

  if (shapeInfo.detectedKind === "rectangle" && shapeInfo.quad) {
    // Crisp 4-corner rectangle (in either fitMode!): use exact perspective quad corners
    // (from unclipped physical contour when only slightly overhanging the projector beam)
    // and snap all 4 sides to sub-pixel physical edges on the full camera frame!
    const activeObb = rawRectObb ?? obb;
    const activeQuad = rawRectQuad ?? shapeInfo.quad;
    let rectProj = canonicalizeCornersToCamera(activeQuad.map(p => activeObb.toWorld(p.x, p.y)));
    if (frame && !massivelyClipped) {
      rectProj = canonicalizeCornersToCamera(refineRectCornersOnFullFrame(rectProj, {
        frame,
        cameraToProjector,
        projectorToCamera,
        projectorSize,
      }));
    }
    const clamped = clampToProjector(rectProj);
    projectorCorners = clamped.corners;
    clippedEdges = clamped.clippedEdges;
    maxClippedPx = clamped.clampedDist;
    if (clamped.clampedDist > 6) isClippedToProjector = true;
    const topW = distance(projectorCorners[0], projectorCorners[1]);
    const botW = distance(projectorCorners[3], projectorCorners[2]);
    const leftH = distance(projectorCorners[0], projectorCorners[3]);
    const rightH = distance(projectorCorners[1], projectorCorners[2]);
    aspectRatio = ((topW + botW) * 0.5) / Math.max(1e-6, (leftH + rightH) * 0.5);
    contourNorm = null;
  } else if (mode === "rectangle") {
    // Force rectangular play area inside a non-rectangular table (oval, circle, rounded-rect, polygon):
    // Fit the maximum-area rectangle strictly inscribed inside the detected table contour!
    const inscribed = computeMaxInscribedRectangle(normContourPts, 128);
    const clamped = clampToProjector(canonicalizeCornersToCamera([
      obb.toWorld(inscribed.minX, inscribed.minY),
      obb.toWorld(inscribed.maxX, inscribed.minY),
      obb.toWorld(inscribed.maxX, inscribed.maxY),
      obb.toWorld(inscribed.minX, inscribed.maxY),
    ]));
    projectorCorners = clamped.corners;
    clippedEdges = clamped.clippedEdges;
    maxClippedPx = clamped.clampedDist;
    const rectW = (distance(projectorCorners[0], projectorCorners[1]) + distance(projectorCorners[3], projectorCorners[2])) * 0.5;
    const rectH = (distance(projectorCorners[0], projectorCorners[3]) + distance(projectorCorners[1], projectorCorners[2])) * 0.5;
    aspectRatio = rectW / Math.max(1e-6, rectH);
    contourNorm = null;
  } else {
    // Adapt to table shape ("table-shape"):
    // Use OBB as board coordinate frame, clamped inside projector bounds, and preserve the exact table contour.
    const clampedObb = obb.corners.map(p => ({
      x: Math.min(W - padX, Math.max(padX, p.x)),
      y: Math.min(H - padY, Math.max(padY, p.y)),
    }));
    projectorCorners = canonicalizeCornersToCamera(clampedObb);
    const topW = distance(projectorCorners[0], projectorCorners[1]);
    const botW = distance(projectorCorners[3], projectorCorners[2]);
    const leftH = distance(projectorCorners[0], projectorCorners[3]);
    const rightH = distance(projectorCorners[1], projectorCorners[2]);
    aspectRatio = ((topW + botW) * 0.5) / Math.max(1e-6, (leftH + rightH) * 0.5);

    if ((shapeInfo.detectedKind === "circle" || shapeInfo.detectedKind === "oval") && shapeInfo.ellipseIoU >= 0.93 && !isClippedToProjector) {
      contourNorm = buildSmoothEllipseContour(64);
    } else {
      const HprojToBoard = solve4PointHomography(projectorCorners, [
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 1, y: 1 },
        { x: 0, y: 1 },
      ]);
      const mapped = projContour.map(p => projectPoint(HprojToBoard, p));
      const cleanPts = simplifyClosedPolygon(mapped, 0.004);
      contourNorm = (cleanPts.length >= 3 ? cleanPts : mapped).map(p => [
        Number(Math.min(1, Math.max(0, p.x)).toFixed(5)),
        Number(Math.min(1, Math.max(0, p.y)).toFixed(5)),
      ]);
    }
  }

  // Exact homography from board [0..1]x[0..1] <-> projector pixels, and board -> camera pixels.
  const unitQuad = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];
  const HboardToProj = solve4PointHomography(unitQuad, projectorCorners);
  const HprojToBoard = solve4PointHomography(projectorCorners, unitQuad);
  const cameraCorners = projectorCorners.map(p => projectorToCamera(p));

  const tableShape = normalizeTableShape({
    fitMode: mode,
    detectedKind: shapeInfo.detectedKind,
    contour: contourNorm,
    aspectRatio,
    calibratedAt: new Date().toISOString(),
  });

  const contourXY = tableShape.contour
    ? tableShape.contour.map(([x, y]) => ({ x, y }))
    : unitQuad;

  const boardMapper = {
    at(source) {
      return projectorToCamera(projectPoint(HboardToProj, source));
    },
    projectorAt(source) {
      return projectPoint(HboardToProj, source);
    },
    referenceAt(cameraPoint) {
      return projectPoint(HprojToBoard, cameraToProjector(cameraPoint));
    },
    contains(cameraPoint, marginPx = 0) {
      const bp = projectPoint(HprojToBoard, cameraToProjector(cameraPoint));
      if (marginPx > 0) {
        const tol = marginPx / Math.max(100, Math.min(W, H));
        if (bp.x < -tol || bp.x > 1 + tol || bp.y < -tol || bp.y > 1 + tol) return false;
      }
      if (!tableShape.contour) {
        return bp.x >= -0.02 && bp.x <= 1.02 && bp.y >= -0.02 && bp.y <= 1.02;
      }
      return pointInPolygonXY(bp, contourXY);
    },
    isSourceInsideTable(source, inset = 0.04) {
      if (!tableShape.contour) {
        return source.x >= inset && source.x <= 1 - inset && source.y >= inset && source.y <= 1 - inset;
      }
      const center = polygonCentroid(contourXY);
      const shrunk = contourXY.map(p => ({
        x: center.x + (p.x - center.x) * (1 - inset * 2),
        y: center.y + (p.y - center.y) * (1 - inset * 2),
      }));
      return pointInPolygonXY(source, shrunk);
    },
  };

  const grid = {
    srcXs: [0, 0.25, 0.5, 0.75, 1],
    srcYs: [0, 0.25, 0.5, 0.75, 1],
    points: [0, 0.25, 0.5, 0.75, 1].map(y =>
      [0, 0.25, 0.5, 0.75, 1].map(x => projectPoint(HboardToProj, { x, y })),
    ),
  };

  return {
    boardMapper,
    initialGrid: grid,
    tableShape,
    detectedKind: shapeInfo.detectedKind,
    aspectRatio,
    projectorCorners,
    cameraCorners,
    clippedToProjector: isClippedToProjector,
    clippedEdges,
    maxClippedPx: Number(maxClippedPx.toFixed(1)),
    massivelyClipped,
  };
}

// ---------------------------------------------------------------------------
// 4. Table-Safe Multi-Pass Grid Refinement (Never Probes Outside Round/Oval Rim!)
// ---------------------------------------------------------------------------

export function buildInteriorTableProbes(grid, boardMapper) {
  const vertices = grid.srcYs.flatMap(y => grid.srcXs.map(x => ({ x, y, cell: false })));
  const cells = grid.srcYs.slice(1).flatMap((bottom, row) =>
    grid.srcXs.slice(1).map((right, col) => ({
      x: (right + grid.srcXs[col]) / 2,
      y: (bottom + grid.srcYs[row]) / 2,
      cell: true,
    })),
  );
  return [...vertices, ...cells]
    .filter(source => boardMapper.isSourceInsideTable(source, 0.04))
    .map(source => ({
      source,
      projector: gridPoint(grid, source.x, source.y),
      target: boardMapper.at(source),
    }));
}

function resizeGrid(grid, size) {
  const lines = Array.from({ length: size }, (_, i) => i / (size - 1));
  return { srcXs: lines, srcYs: lines, points: lines.map(y => lines.map(x => gridPoint(grid, x, y))) };
}

export async function refineTableProjectionGrid({ boardMapper, initial, projector, size, verify }) {
  let grid = initial ?? initialGrid(boardMapper, projector);
  let bestOverall = { grid, matches: [], error: 0 };

  for (const level of TABLE_GRID_LEVELS) {
    if (grid.srcXs.length !== level.size) grid = resizeGrid(grid, level.size);
    let best = null;
    for (let pass = 1; pass <= 2; pass++) {
      normalizeGrid(grid, size);
      const probes = buildInteriorTableProbes(grid, boardMapper);
      if (probes.length < 12) break;
      const groups = probes.length <= 90 ? [probes] : [
        probes.filter(p => !p.source.cell),
        probes.filter(p => p.source.cell),
      ].filter(g => g.length >= 6);
      const observations = [];
      for (const [index, group] of groups.entries()) {
        observations.push(await verify(group, { level: level.size, pass, index, groups: groups.length }));
      }
      const matches = observations.flatMap(o => o.matches);
      if (matches.length < Math.max(8, probes.length * 0.55)) break;
      const error = percentile(matches.map(m => m.error), 0.90);
      if (best && error >= best.error - 0.12) break;
      best = { grid, matches, error };
      if (error <= level.target) break;
      const candidate = updateGrid(grid, best);
      // Keep border vertices cleanly inside the projector frame when a table edge sits right near 0 or W/H.
      const clampedCandidate = {
        srcXs: candidate.srcXs,
        srcYs: candidate.srcYs,
        points: candidate.points.map(row => row.map(pt => ({
          x: pt.x < 0 && pt.x > -28 ? 0 : (pt.x > size.width && pt.x < size.width + 28 ? size.width : pt.x),
          y: pt.y < 0 && pt.y > -28 ? 0 : (pt.y > size.height && pt.y < size.height + 28 ? size.height : pt.y),
        }))),
      };
      try {
        normalizeGrid(clampedCandidate, size);
        grid = clampedCandidate;
      } catch {
        break;
      }
    }
    if (best) {
      grid = best.grid;
      bestOverall = best;
    }
  }
  return bestOverall;
}

// ---------------------------------------------------------------------------
// 5. Perspective-Rectified Top-Down Table Snapshot Generator (Browser Canvas)
// ---------------------------------------------------------------------------

export function rectifyTableSnapshotToDataUrl(unlitFrame, boardMapper, tableShape, { maxDim = 1400, quality = 0.88 } = {}) {
  if (typeof document === "undefined" || !unlitFrame?.rgba || !boardMapper) return null;
  const aspect = Math.min(4, Math.max(0.25, tableShape?.aspectRatio || 1.45));
  const outW = aspect >= 1 ? maxDim : Math.max(240, Math.round(maxDim * aspect));
  const outH = aspect >= 1 ? Math.max(240, Math.round(maxDim / aspect)) : maxDim;

  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const imgData = ctx.createImageData(outW, outH);
  const dst = imgData.data;
  const src = unlitFrame.rgba;
  const sw = unlitFrame.width;
  const sh = unlitFrame.height;

  // Precompute optional table contour polygon for crisp exterior masking on the Dashboard preview.
  const contourXY = tableShape?.fitMode === "table-shape" && Array.isArray(tableShape?.contour) && tableShape.contour.length >= 3
    ? tableShape.contour.map(([x, y]) => ({ x, y }))
    : null;

  // Allow seamless edge-clamping when a physical table corner extends slightly past the camera's
  // wide-angle FOV (e.g. 20-50px outside the right sensor edge while the projector still covers it),
  // preventing ugly black corner slivers on the rectified Dashboard background photo.
  const maxOutOfView = Math.max(24, Math.round(Math.max(sw, sh) * 0.08));
  const minSafeX = sw > 6 ? 2 : 0;
  const maxSafeX = sw > 6 ? sw - 3.001 : Math.max(0, sw - 1.001);
  const minSafeY = sh > 6 ? 2 : 0;
  const maxSafeY = sh > 6 ? sh - 3.001 : Math.max(0, sh - 1.001);

  for (let y = 0; y < outH; y++) {
    const ny = (y + 0.5) / outH;
    for (let x = 0; x < outW; x++) {
      const nx = (x + 0.5) / outW;
      const outOff = (y * outW + x) * 4;
      const inside = !contourXY || pointInPolygonXY({ x: nx, y: ny }, contourXY);
      const cam = boardMapper.at({ x: nx, y: ny });
      const rawFx = cam.x;
      const rawFy = cam.y;
      const inSensor = rawFx >= 0 && rawFx < sw - 1 && rawFy >= 0 && rawFy < sh - 1;
      const nearSensor = !inSensor
        && rawFx >= -maxOutOfView && rawFx < sw - 1 + maxOutOfView
        && rawFy >= -maxOutOfView && rawFy < sh - 1 + maxOutOfView;
      if (inSensor || nearSensor) {
        const fx = inSensor ? rawFx : Math.max(minSafeX, Math.min(maxSafeX, rawFx));
        const fy = inSensor ? rawFy : Math.max(minSafeY, Math.min(maxSafeY, rawFy));
        const x0 = Math.floor(fx);
        const y0 = Math.floor(fy);
        const tx = fx - x0;
        const ty = fy - y0;
        const i00 = (y0 * sw + x0) * 4;
        const i10 = i00 + 4;
        const i01 = i00 + sw * 4;
        const i11 = i01 + 4;
        const w00 = (1 - tx) * (1 - ty);
        const w10 = tx * (1 - ty);
        const w01 = (1 - tx) * ty;
        const w11 = tx * ty;
        const dim = inside ? 1 : 0.14;
        dst[outOff] = Math.round((src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11) * dim);
        dst[outOff + 1] = Math.round((src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11) * dim);
        dst[outOff + 2] = Math.round((src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11) * dim);
        dst[outOff + 3] = 255;
      } else {
        dst[outOff] = 6;
        dst[outOff + 1] = 9;
        dst[outOff + 2] = 15;
        dst[outOff + 3] = 255;
      }
    }
  }
  ctx.putImageData(imgData, 0, 0);
  return {
    dataUrl: canvas.toDataURL("image/jpeg", quality),
    width: outW,
    height: outH,
  };
}

// ---------------------------------------------------------------------------
// 6. Global Projector Rig Scale (One-Time Reference -> Automatic Inches/cm Forever!)
// ---------------------------------------------------------------------------

function to2dNormalizedGrid(normGrid) {
  if (!normGrid?.srcXs?.length || !normGrid?.srcYs?.length || !Array.isArray(normGrid.points)) {
    return null;
  }
  const rows = normGrid.srcYs.length;
  const cols = normGrid.srcXs.length;
  if (Array.isArray(normGrid.points[0])) {
    return { srcXs: normGrid.srcXs, srcYs: normGrid.srcYs, points: normGrid.points };
  }
  const matrix = Array.from({ length: rows }, () => new Array(cols));
  for (const pt of normGrid.points) {
    if (Number.isInteger(pt.row) && Number.isInteger(pt.col) && pt.row >= 0 && pt.row < rows && pt.col >= 0 && pt.col < cols) {
      matrix[pt.row][pt.col] = { x: pt.x, y: pt.y };
    }
  }
  if (matrix.some(r => r.some(p => !p))) return null;
  return { srcXs: normGrid.srcXs, srcYs: normGrid.srcYs, points: matrix };
}

function measureNormalizedGridGeometry(normGrid, barSpan = 0.30, barY = 0.64) {
  const g = to2dNormalizedGrid(normGrid);
  if (!g) return null;
  const rows = g.points.length;
  const cols = g.points[0].length;
  const tl = g.points[0][0];
  const tr = g.points[0][cols - 1];
  const bl = g.points[rows - 1][0];
  const br = g.points[rows - 1][cols - 1];
  const x0 = Math.max(0.02, 0.5 - barSpan * 0.5);
  const x1 = Math.min(0.98, 0.5 + barSpan * 0.5);
  const b0 = gridPoint(g, x0, barY);
  const b1 = gridPoint(g, x1, barY);
  return {
    top: { dx: tr.x - tl.x, dy: tr.y - tl.y },
    bot: { dx: br.x - bl.x, dy: br.y - bl.y },
    left: { dx: bl.x - tl.x, dy: bl.y - tl.y },
    right: { dx: br.x - tr.x, dy: br.y - tr.y },
    bar: { dx: b1.x - b0.x, dy: b1.y - b0.y },
  };
}

export function computeTablePhysicalSizeFromRigScale(normGrid, rigScale, preferredUnit = null) {
  if (!rigScale || !(Number(rigScale.projectorWidthIn) > 0) || !(Number(rigScale.projectorHeightIn) > 0)) {
    return null;
  }
  const geom = measureNormalizedGridGeometry(normGrid);
  if (!geom) return null;
  const W = Number(rigScale.projectorWidthIn);
  const H = Number(rigScale.projectorHeightIn);
  const widthIn = 0.5 * (Math.hypot(geom.top.dx * W, geom.top.dy * H) + Math.hypot(geom.bot.dx * W, geom.bot.dy * H));
  const heightIn = 0.5 * (Math.hypot(geom.left.dx * W, geom.left.dy * H) + Math.hypot(geom.right.dx * W, geom.right.dy * H));
  if (!(widthIn >= 1 && heightIn >= 1)) return null;
  const unit = preferredUnit === "cm" || preferredUnit === "in"
    ? preferredUnit
    : (rigScale.unit === "cm" ? "cm" : "in");
  const factor = unit === "cm" ? 2.54 : 1;
  return {
    width: Number((widthIn * factor).toFixed(1)),
    height: Number((heightIn * factor).toFixed(1)),
    unit,
  };
}

export function deriveRigScaleFromBarMeasurement(normGrid, {
  barLength,
  unit = "in",
  barSpan = 0.30,
  barY = 0.64,
  projectorSize = { width: 1920, height: 1080 },
  existingRigScale = null,
} = {}) {
  const val = Number(barLength);
  if (!Number.isFinite(val) || val < 0.5) return null;
  const geom = measureNormalizedGridGeometry(normGrid, barSpan, barY);
  if (!geom) return null;
  const u = unit === "cm" ? "cm" : "in";
  const barLenIn = u === "cm" ? val / 2.54 : val;
  const projAspect = existingRigScale && Number(existingRigScale.projectorWidthIn) > 0 && Number(existingRigScale.projectorHeightIn) > 0
    ? Number(existingRigScale.projectorWidthIn) / Number(existingRigScale.projectorHeightIn)
    : (Number(projectorSize?.width) || 1920) / Math.max(1, Number(projectorSize?.height) || 1080);
  const barSpanProjX = Math.hypot(geom.bar.dx, geom.bar.dy / Math.max(0.25, projAspect));
  if (!(barSpanProjX > 1e-4)) return null;
  const projectorWidthIn = barLenIn / barSpanProjX;
  const projectorHeightIn = projectorWidthIn / Math.max(0.25, projAspect);
  const rigScale = {
    schema: "tt-beamer.rig-scale.v1",
    projectorWidthIn: Number(projectorWidthIn.toFixed(3)),
    projectorHeightIn: Number(projectorHeightIn.toFixed(3)),
    unit: u,
    source: "scale-wizard",
    sourceLabel: `Measured bar (${val.toFixed(1)} ${u === "cm" ? "cm" : '"'})`,
    calibratedAt: new Date().toISOString(),
  };
  const physicalSize = computeTablePhysicalSizeFromRigScale(normGrid, rigScale, u);
  return physicalSize ? { rigScale, physicalSize } : null;
}

export function deriveRigScaleFromTableSize(normGrid, {
  width,
  height = null,
  unit = "in",
  projectorSize = { width: 1920, height: 1080 },
} = {}) {
  const wVal = Number(width);
  if (!Number.isFinite(wVal) || wVal < 2) return null;
  const geom = measureNormalizedGridGeometry(normGrid);
  if (!geom) return null;
  const u = unit === "cm" ? "cm" : "in";
  const widthIn = u === "cm" ? wVal / 2.54 : wVal;
  const projAspect = (Number(projectorSize?.width) || 1920) / Math.max(1, Number(projectorSize?.height) || 1080);
  const spanX = 0.5 * (
    Math.hypot(geom.top.dx, geom.top.dy / Math.max(0.25, projAspect))
    + Math.hypot(geom.bot.dx, geom.bot.dy / Math.max(0.25, projAspect))
  );
  if (!(spanX > 1e-4)) return null;
  const projectorWidthIn = widthIn / spanX;
  let projectorHeightIn = projectorWidthIn / Math.max(0.25, projAspect);

  const hVal = Number(height);
  if (Number.isFinite(hVal) && hVal >= 2) {
    const heightIn = u === "cm" ? hVal / 2.54 : hVal;
    const spanY = 0.5 * (
      Math.hypot(geom.left.dx * projAspect, geom.left.dy)
      + Math.hypot(geom.right.dx * projAspect, geom.right.dy)
    );
    if (spanY > 1e-4) {
      projectorHeightIn = heightIn / spanY;
    }
  }
  const rigScale = {
    schema: "tt-beamer.rig-scale.v1",
    projectorWidthIn: Number(projectorWidthIn.toFixed(3)),
    projectorHeightIn: Number(projectorHeightIn.toFixed(3)),
    unit: u,
    source: "scale-wizard",
    sourceLabel: `Table size (${wVal.toFixed(1)} ${u === "cm" ? "cm" : '"'})`,
    calibratedAt: new Date().toISOString(),
  };
  const physicalSize = computeTablePhysicalSizeFromRigScale(normGrid, rigScale, u);
  return physicalSize ? { rigScale, physicalSize } : null;
}
