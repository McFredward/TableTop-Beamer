// Zero-Training Camera Scanner for Wargame Terrain & Miniature Figures + Rotation Estimator.
// Pure ES module usable both in Browser (live camera tracking) and Node tests.
//
// 3-Stage Generic Workflow (zero neural-network training needed — works with ANY army & ANY terrain):
//   1. Empty Table Reference (captured during Auto-Calibrate Table)
//   2. Scan Terrain: diff(emptyTable, tableWithTerrain) -> clickable 3D Building objects (polygon footprints)
//   3. Scan / Track Figures: diff(tableWithTerrain, liveFrame) -> clickable Figure objects
//      + Position, Base Radius, Identity Tracking, Ghost-Memory in 3D blind spots,
//      + Multi-cue Rotation/Facing estimation (Front-Pip on base rim -> PCA elongated shape -> Movement vector).

import { measureBoardDistance, toUnit } from "../../lib/domain/platform-board.js";
import { pointInPolygon } from "../../lib/domain/occlusion-geometry.js";
import {
  appearanceDistance,
  classifyTeamByAppearance,
  learnTeamPrototypes,
  normalizeFigureObject,
  normalizeTerrainObject,
  TEAM_COLORS,
} from "../../lib/domain/table-objects.js";
import {
  pointInPolygonXY,
  simplifyClosedPolygon,
} from "../calibration/table-calibration.js";

function normalizeAngleDeg(deg) {
  const n = Number(deg);
  return Number.isFinite(n) ? ((n % 360) + 360) % 360 : 0;
}

function angularDiffDeg(a, b) {
  const d = Math.abs(normalizeAngleDeg(a) - normalizeAngleDeg(b));
  return d > 180 ? 360 - d : d;
}

function morphOp(src, w, h, radius, isDilate) {
  if (radius <= 0) return src;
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

function downsampleRgba(frame, maxDim = 320) {
  const scale = Math.min(1, maxDim / Math.max(frame.width, frame.height));
  const w = Math.max(16, Math.round(frame.width * scale));
  const h = Math.max(16, Math.round(frame.height * scale));
  const rgba = new Uint8ClampedArray(w * h * 4);
  const src = frame.rgba;
  for (let y = 0; y < h; y++) {
    const sy = Math.min(frame.height - 1, Math.floor((y + 0.5) / scale));
    for (let x = 0; x < w; x++) {
      const sx = Math.min(frame.width - 1, Math.floor((x + 0.5) / scale));
      const si = (sy * frame.width + sx) * 4;
      const di = (y * w + x) * 4;
      rgba[di] = src[si];
      rgba[di + 1] = src[si + 1];
      rgba[di + 2] = src[si + 2];
      rgba[di + 3] = 255;
    }
  }
  return { width: w, height: h, rgba, scale };
}

function perceptualDiff(r1, g1, b1, r2, g2, b2) {
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  const dRG = (r1 - g1) - (r2 - g2);
  const dBG = (b1 - g1) - (b2 - g2);
  return Math.sqrt(0.30 * dr * dr + 0.59 * dg * dg + 0.11 * db * db + 0.35 * (dRG * dRG + dBG * dBG));
}

function buildDiffMask(refSmall, curSmall, { tableContour = null, threshold = null, closeRadius = 2, openRadius = 1 } = {}) {
  const w = refSmall.width;
  const h = refSmall.height;
  const diffs = new Float32Array(w * h);
  const insideMask = new Uint8Array(w * h);
  const contourXY = Array.isArray(tableContour) && tableContour.length >= 3
    ? tableContour.map(([x, y]) => ({ x, y }))
    : null;

  const sampleDiffs = [];
  for (let y = 0; y < h; y++) {
    const ny = (y + 0.5) / h;
    for (let x = 0; x < w; x++) {
      const nx = (x + 0.5) / w;
      const idx = y * w + x;
      if (contourXY && !pointInPolygonXY({ x: nx, y: ny }, contourXY)) continue;
      insideMask[idx] = 1;
      const off = idx * 4;
      const d = perceptualDiff(
        curSmall.rgba[off], curSmall.rgba[off + 1], curSmall.rgba[off + 2],
        refSmall.rgba[off], refSmall.rgba[off + 1], refSmall.rgba[off + 2],
      );
      diffs[idx] = d;
      if ((x & 1) === 0 && (y & 1) === 0) sampleDiffs.push(d);
    }
  }

  let cut = threshold;
  if (!Number.isFinite(cut)) {
    sampleDiffs.sort((a, b) => a - b);
    const p50 = sampleDiffs[Math.floor(sampleDiffs.length * 0.5)] ?? 4;
    const p75 = sampleDiffs[Math.floor(sampleDiffs.length * 0.75)] ?? 8;
    const noiseFloor = Math.max(4, p75 - p50);
    cut = Math.min(44, Math.max(22, p50 + noiseFloor * 3.5));
  }

  const raw = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    raw[i] = insideMask[i] && diffs[i] >= cut ? 1 : 0;
  }
  let clean = raw;
  if (openRadius > 0) {
    clean = morphOp(clean, w, h, openRadius, false);
    clean = morphOp(clean, w, h, openRadius, true);
  }
  if (closeRadius > 0) {
    clean = morphOp(clean, w, h, closeRadius, true);
    clean = morphOp(clean, w, h, closeRadius, false);
  }
  return { mask: clean, threshold: cut };
}

function extractComponents(mask, w, h) {
  const visited = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  const components = [];

  for (let start = 0; start < w * h; start++) {
    if (!mask[start] || visited[start]) continue;
    let qHead = 0;
    let qTail = 0;
    visited[start] = 1;
    queue[qTail++] = start;
    let minX = w;
    let maxX = 0;
    let minY = h;
    let maxY = 0;
    let sumX = 0;
    let sumY = 0;
    const pixels = [];

    while (qHead < qTail) {
      const idx = queue[qHead++];
      const x = idx % w;
      const y = (idx - x) / w;
      pixels.push(idx);
      sumX += x;
      sumY += y;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;

      if (x > 0 && mask[idx - 1] && !visited[idx - 1]) { visited[idx - 1] = 1; queue[qTail++] = idx - 1; }
      if (x + 1 < w && mask[idx + 1] && !visited[idx + 1]) { visited[idx + 1] = 1; queue[qTail++] = idx + 1; }
      if (y > 0 && mask[idx - w] && !visited[idx - w]) { visited[idx - w] = 1; queue[qTail++] = idx - w; }
      if (y + 1 < h && mask[idx + w] && !visited[idx + w]) { visited[idx + w] = 1; queue[qTail++] = idx + w; }
    }

    components.push({
      pixels,
      area: pixels.length,
      minX,
      maxX,
      minY,
      maxY,
      cx: sumX / pixels.length,
      cy: sumY / pixels.length,
    });
  }
  return components;
}

// Trace outer contour of a single component in normalized [0..1]x[0..1] board space.
function traceComponentPolygon(comp, w, h) {
  const bw = comp.maxX - comp.minX + 3;
  const bh = comp.maxY - comp.minY + 3;
  const local = new Uint8Array(bw * bh);
  for (const idx of comp.pixels) {
    const x = (idx % w) - comp.minX + 1;
    const y = Math.floor(idx / w) - comp.minY + 1;
    local[y * bw + x] = 1;
  }
  // Fill interior holes inside this single building footprint
  const ext = new Uint8Array(bw * bh);
  const q = new Int32Array(bw * bh);
  let qh = 0;
  let qt = 0;
  ext[0] = 1;
  q[qt++] = 0;
  while (qh < qt) {
    const i = q[qh++];
    const x = i % bw;
    const y = (i - x) / bw;
    if (x > 0 && !local[i - 1] && !ext[i - 1]) { ext[i - 1] = 1; q[qt++] = i - 1; }
    if (x + 1 < bw && !local[i + 1] && !ext[i + 1]) { ext[i + 1] = 1; q[qt++] = i + 1; }
    if (y > 0 && !local[i - bw] && !ext[i - bw]) { ext[i - bw] = 1; q[qt++] = i - bw; }
    if (y + 1 < bh && !local[i + bw] && !ext[i + bw]) { ext[i + bw] = 1; q[qt++] = i + bw; }
  }
  for (let i = 0; i < bw * bh; i++) {
    if (!ext[i]) local[i] = 1;
  }

  let sx = -1;
  let sy = -1;
  outer: for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      if (local[y * bw + x]) { sx = x; sy = y; break outer; }
    }
  }
  if (sx < 0) return [];
  const dx = [-1, -1, 0, 1, 1, 1, 0, -1];
  const dy = [0, -1, -1, -1, 0, 1, 1, 1];
  const boundary = [{ x: sx, y: sy }];
  let cx = sx;
  let cy = sy;
  let backDir = 0;
  for (let step = 0; step < bw * bh * 2; step++) {
    let moved = false;
    for (let k = 0; k < 8; k++) {
      const dir = (backDir + k) % 8;
      const nx = cx + dx[dir];
      const ny = cy + dy[dir];
      if (nx >= 0 && nx < bw && ny >= 0 && ny < bh && local[ny * bw + nx]) {
        if (nx === sx && ny === sy && boundary.length > 2) {
          moved = false;
          break;
        }
        boundary.push({ x: nx, y: ny });
        cx = nx;
        cy = ny;
        backDir = (dir + 5) % 8;
        moved = true;
        break;
      }
    }
    if (!moved) break;
  }

  const worldPts = boundary.map(p => ({
    x: (p.x - 1 + comp.minX + 0.5) / w,
    y: (p.y - 1 + comp.minY + 0.5) / h,
  }));
  const simplified = simplifyClosedPolygon(worldPts, 0.008);
  const chosen = simplified.length >= 3 ? simplified : worldPts;
  return chosen.map(p => [
    Number(Math.min(1, Math.max(0, p.x)).toFixed(5)),
    Number(Math.min(1, Math.max(0, p.y)).toFixed(5)),
  ]);
}

// ---------------------------------------------------------------------------
// 1. Zero-Training Terrain Scanner: diff(emptyTable, tableWithBuildings)
// ---------------------------------------------------------------------------

export function scanTerrainFromFrames(emptyFrame, terrainFrame, {
  tableContour = null,
  physicalSize = { width: 44, height: 30, unit: "in" },
  minSpanIn = 2.2,
  maxAreaFraction = 0.5,
  threshold = null,
} = {}) {
  if (!emptyFrame?.rgba || !terrainFrame?.rgba) {
    throw new Error("Both empty table reference and current table frame are required to scan terrain.");
  }
  const refSmall = downsampleRgba(emptyFrame, 320);
  const curSmall = downsampleRgba(terrainFrame, 320);
  if (refSmall.width !== curSmall.width || refSmall.height !== curSmall.height) {
    throw new Error("Reference and current frames must have matching aspect ratio.");
  }
  const w = refSmall.width;
  const h = refSmall.height;
  const { mask } = buildDiffMask(refSmall, curSmall, { tableContour, threshold, closeRadius: 2, openRadius: 1 });
  const components = extractComponents(mask, w, h);

  const boardWIn = toUnit(physicalSize.width, physicalSize.unit, "in");
  const boardHIn = toUnit(physicalSize.height, physicalSize.unit, "in");
  const terrainObjects = [];

  components.sort((a, b) => b.area - a.area);
  for (const comp of components) {
    const areaFrac = comp.area / (w * h);
    if (areaFrac > maxAreaFraction) continue;
    const spanWIn = ((comp.maxX - comp.minX + 1) / w) * boardWIn;
    const spanHIn = ((comp.maxY - comp.minY + 1) / h) * boardHIn;
    if (Math.max(spanWIn, spanHIn) < minSpanIn) continue;
    const polygon = traceComponentPolygon(comp, w, h);
    if (polygon.length < 3) continue;
    const idx = terrainObjects.length;
    const kind = Math.min(spanWIn, spanHIn) >= 2.5 ? "blocking" : "cover";
    const obj = normalizeTerrainObject({
      id: `scan-terrain-${idx + 1}`,
      name: kind === "blocking" ? `Building ${idx + 1}` : `Cover ${idx + 1}`,
      kind,
      polygon,
      height: kind === "blocking" ? (physicalSize.unit === "cm" ? 12 : 4.5) : (physicalSize.unit === "cm" ? 5 : 2),
      unit: physicalSize.unit,
      source: "camera-scan",
    }, idx);
    if (obj) terrainObjects.push(obj);
  }
  return terrainObjects;
}

// ---------------------------------------------------------------------------
// 2. Multi-Cue Zero-Training Rotation Estimator (Front-Pip -> PCA Shape -> Movement)
// ---------------------------------------------------------------------------

export function estimateMiniatureRotation(comp, curFrame, scale, {
  previousFigure = null,
  newNormPos = null,
  physicalSize = { width: 44, height: 30, unit: "in" },
} = {}) {
  const fw = curFrame.width;
  const fh = curFrame.height;
  const rgba = curFrame.rgba;

  // Map component bounding box to full-res frame for crisp front-pip & shape detail!
  const cxFull = (comp.cx + 0.5) / scale;
  const cyFull = (comp.cy + 0.5) / scale;
  const radXFull = Math.max(4, ((comp.maxX - comp.minX + 1) * 0.5) / scale);
  const radYFull = Math.max(4, ((comp.maxY - comp.minY + 1) * 0.5) / scale);
  const meanRad = (radXFull + radYFull) * 0.5;

  // Compute 2D covariance first so elongated vehicles/tanks cleanly use PCA+barrel skewness,
  // while round bases inspect their circular base rim for a painted directional front pip!
  let cxx = 0;
  let cyy = 0;
  let cxy = 0;
  const wSmall = Math.max(16, Math.round(fw * scale));
  for (const idx of comp.pixels) {
    const dx = (idx % wSmall) - comp.cx;
    const dy = Math.floor(idx / wSmall) - comp.cy;
    cxx += dx * dx;
    cyy += dy * dy;
    cxy += dx * dy;
  }
  cxx /= comp.area;
  cyy /= comp.area;
  cxy /= comp.area;
  const trace = cxx + cyy;
  const det = Math.sqrt(Math.max(0, (cxx - cyy) ** 2 + 4 * cxy * cxy));
  const lam1 = (trace + det) * 0.5;
  const lam2 = Math.max(1e-6, (trace - det) * 0.5);

  let moveHeading = null;
  if (previousFigure && newNormPos) {
    const moveDistIn = measureBoardDistance(previousFigure.position, newNormPos, physicalSize, "in").distance;
    if (moveDistIn >= 0.45) {
      moveHeading = normalizeAngleDeg(
        (Math.atan2(newNormPos[1] - previousFigure.position[1], newNormPos[0] - previousFigure.position[0]) * 180) / Math.PI,
      );
    }
  }

  // Cue 1 (for compact/round bases): Directional Front-Pip on the outer base rim
  if (lam1 / lam2 < 1.65) {
    const rInner = meanRad * 0.48;
    const rOuter = meanRad * 0.96;
    const x0 = Math.max(0, Math.floor(cxFull - rOuter));
    const x1 = Math.min(fw - 1, Math.ceil(cxFull + rOuter));
    const y0 = Math.max(0, Math.floor(cyFull - rOuter));
    const y1 = Math.min(fh - 1, Math.ceil(cyFull + rOuter));

    const rimSamples = [];
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dist = Math.hypot(x - cxFull, y - cyFull);
        if (dist < rInner || dist > rOuter) continue;
        const off = (y * fw + x) * 4;
        const r = rgba[off];
        const g = rgba[off + 1];
        const b = rgba[off + 2];
        sumR += r;
        sumG += g;
        sumB += b;
        rimSamples.push({ x, y, r, g, b });
      }
    }
    if (rimSamples.length >= 16) {
      const avgR = sumR / rimSamples.length;
      const avgG = sumG / rimSamples.length;
      const avgB = sumB / rimSamples.length;
      const scored = rimSamples.map(s => ({
        ...s,
        contrast: perceptualDiff(s.r, s.g, s.b, avgR, avgG, avgB),
      }));
      scored.sort((a, b) => b.contrast - a.contrast);
      const topCount = Math.max(3, Math.min(24, Math.floor(scored.length * 0.08)));
      const top = scored.slice(0, topCount);
      const medianContrast = scored[Math.floor(scored.length * 0.5)].contrast;
      const topMean = top.reduce((s, p) => s + p.contrast, 0) / top.length;

      if (topMean - medianContrast >= 42) {
        let vx = 0;
        let vy = 0;
        let wSum = 0;
        for (const p of top) {
          const ang = Math.atan2(p.y - cyFull, p.x - cxFull);
          const weight = p.contrast;
          vx += Math.cos(ang) * weight;
          vy += Math.sin(ang) * weight;
          wSum += weight;
        }
        const resultant = wSum > 0 ? Math.hypot(vx, vy) / wSum : 0;
        if (resultant >= 0.78) {
          return {
            facingDeg: Number(normalizeAngleDeg((Math.atan2(vy, vx) * 180) / Math.PI).toFixed(1)),
            facingSource: "front-pip",
          };
        }
      }
    }
  }

  // Cue 2: Elongated Shape PCA + Tip Skewness (tanks, bikes, cavalry, protruding gun barrels)
  if (lam1 / lam2 >= 1.65) {
    let angleRad = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
    const ux = Math.cos(angleRad);
    const uy = Math.sin(angleRad);
    // Compute 3rd central moment (skewness) along major axis to detect forward-protruding tip/gun barrel
    let skew = 0;
    const sigma = Math.sqrt(lam1);
    for (const idx of comp.pixels) {
      const dx = (idx % wSmall) - comp.cx;
      const dy = Math.floor(idx / wSmall) - comp.cy;
      const proj = dx * ux + dy * uy;
      skew += proj * proj * proj;
    }
    skew /= comp.area * Math.max(1e-6, sigma ** 3);
    let deg = normalizeAngleDeg((angleRad * 180) / Math.PI);
    if (Math.abs(skew) >= 0.25) {
      if (skew < 0) deg = normalizeAngleDeg(deg + 180);
    } else if (moveHeading !== null && angularDiffDeg(deg, moveHeading) > 90) {
      deg = normalizeAngleDeg(deg + 180);
    } else if (previousFigure && angularDiffDeg(deg, previousFigure.facingDeg) > 90) {
      deg = normalizeAngleDeg(deg + 180);
    }
    return { facingDeg: Number(deg.toFixed(1)), facingSource: "shape" };
  }

  // Cue 3: Movement-vector heading for round infantry bases
  if (moveHeading !== null) {
    return { facingDeg: Number(moveHeading.toFixed(1)), facingSource: "movement" };
  }

  // Preserve previous heading when stationary
  if (previousFigure) {
    return {
      facingDeg: previousFigure.facingDeg ?? 0,
      facingSource: previousFigure.facingSource ?? "manual",
    };
  }
  return { facingDeg: 0, facingSource: "movement" };
}

// ---------------------------------------------------------------------------
// 2b. Per-Figure Visual Appearance Fingerprint (Color Histogram + Interior + Base Rim)
//     Distinguishes teams & units permanently across moves, melee pile-ins, and crossing paths!
// ---------------------------------------------------------------------------

function rgbToHsv(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d > 1e-6) {
    if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6;
    else if (max === gn) h = ((bn - rn) / d + 2) / 6;
    else h = ((rn - gn) / d + 4) / 6;
  }
  const s = max > 1e-6 ? d / max : 0;
  return { h, s, v: max };
}

export function extractFigureAppearance(comp, curFrame, scale) {
  const fw = curFrame.width;
  const fh = curFrame.height;
  const rgba = curFrame.rgba;
  const cx = (comp.cx + 0.5) / scale;
  const cy = (comp.cy + 0.5) / scale;
  const radX = Math.max(3, ((comp.maxX - comp.minX + 1) * 0.5) / scale);
  const radY = Math.max(3, ((comp.maxY - comp.minY + 1) * 0.5) / scale);
  const rOuter = (radX + radY) * 0.5;
  const rInner = rOuter * 0.62;

  const x0 = Math.max(0, Math.floor(cx - rOuter));
  const x1 = Math.min(fw - 1, Math.ceil(cx + rOuter));
  const y0 = Math.max(0, Math.floor(cy - rOuter));
  const y1 = Math.min(fh - 1, Math.ceil(cy + rOuter));

  // 12-bin descriptor: 8 chromatic hue bins (when S >= 0.20) + 4 achromatic brightness bins (dark/mid-dark/mid-light/bright)
  const hist = new Float64Array(12);
  let total = 0;
  let inR = 0, inG = 0, inB = 0, inN = 0;
  let rimR = 0, rimG = 0, rimB = 0, rimN = 0;

  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dist = Math.hypot(x - cx, y - cy);
      if (dist > rOuter * 1.05) continue;
      const off = (y * fw + x) * 4;
      const r = rgba[off];
      const g = rgba[off + 1];
      const b = rgba[off + 2];
      const { h, s, v } = rgbToHsv(r, g, b);
      if (s >= 0.20 && v >= 0.12) {
        hist[Math.min(7, Math.floor(h * 8))] += 1;
      } else {
        hist[8 + Math.min(3, Math.floor(v * 4))] += 1;
      }
      total++;
      if (dist <= rInner) {
        inR += r; inG += g; inB += b; inN++;
      } else {
        rimR += r; rimG += g; rimB += b; rimN++;
      }
    }
  }
  if (!total) return null;
  const normHist = Array.from(hist, count => Number((count / total).toFixed(4)));
  const meanRgb = inN > 0
    ? [Math.round(inR / inN), Math.round(inG / inN), Math.round(inB / inN)]
    : [Math.round(rimR / Math.max(1, rimN)), Math.round(rimG / Math.max(1, rimN)), Math.round(rimB / Math.max(1, rimN))];
  const rimRgb = rimN > 0
    ? [Math.round(rimR / rimN), Math.round(rimG / rimN), Math.round(rimB / rimN)]
    : meanRgb;
  return { meanRgb, rimRgb, hist: normHist };
}

// ---------------------------------------------------------------------------
// 3. Zero-Training Miniature Detection + Appearance-Aware Identity Tracking + Ghost-Memory
// ---------------------------------------------------------------------------

export function detectAndTrackFiguresFromFrames(terrainRefFrame, liveFrame, {
  tableContour = null,
  physicalSize = { width: 44, height: 30, unit: "in" },
  previousFigures = [],
  blindSpotPolygons = [],
  minDiameterIn = 0.55,
  maxDiameterIn = 6.5,
  maxMatchDistanceIn = 18,
  threshold = null,
  now = Date.now(),
} = {}) {
  if (!terrainRefFrame?.rgba || !liveFrame?.rgba) {
    throw new Error("Both terrain reference and live camera frames are required to detect figures.");
  }
  const refSmall = downsampleRgba(terrainRefFrame, 320);
  const curSmall = downsampleRgba(liveFrame, 320);
  if (refSmall.width !== curSmall.width || refSmall.height !== curSmall.height) {
    throw new Error("Terrain reference and live camera frames must have matching aspect ratio.");
  }
  const w = refSmall.width;
  const h = refSmall.height;
  const { mask } = buildDiffMask(refSmall, curSmall, { tableContour, threshold, closeRadius: 1, openRadius: 1 });
  const components = extractComponents(mask, w, h);

  const boardWIn = toUnit(physicalSize.width, physicalSize.unit, "in");
  const boardHIn = toUnit(physicalSize.height, physicalSize.unit, "in");
  const candidates = [];

  for (const comp of components) {
    if (comp.area < 4) continue;
    const spanWIn = ((comp.maxX - comp.minX + 1) / w) * boardWIn;
    const spanHIn = ((comp.maxY - comp.minY + 1) / h) * boardHIn;
    const eqDiamIn = 2 * Math.sqrt((comp.area / (w * h)) * (boardWIn * boardHIn) / Math.PI);
    const maxSpan = Math.max(spanWIn, spanHIn);
    if (maxSpan < minDiameterIn || maxSpan > maxDiameterIn) continue;
    const normPos = [
      Number(((comp.cx + 0.5) / w).toFixed(5)),
      Number(((comp.cy + 0.5) / h).toFixed(5)),
    ];
    const baseRadiusIn = Math.max(0.35, Math.min(3.2, Math.min(spanWIn, spanHIn, eqDiamIn) * 0.5));
    const baseRadius = toUnit(baseRadiusIn, "in", physicalSize.unit);
    const appearance = extractFigureAppearance(comp, liveFrame, curSmall.scale);
    candidates.push({ comp, normPos, baseRadius, baseRadiusIn, appearance });
  }

  // Learn persistent Team Color/Rim Prototypes from already-assigned figures!
  const prevList = Array.isArray(previousFigures) ? previousFigures : [];
  const teamPrototypes = learnTeamPrototypes(prevList);

  // Joint Appearance + Base-Size + Spatial matching so opposing teams NEVER swap identities
  // even when crossing paths, fighting base-to-base in melee, or moving 12" across the table!
  const pairs = [];
  for (let pi = 0; pi < prevList.length; pi++) {
    const prev = prevList[pi];
    const prevRadIn = toUnit(prev.baseRadius ?? 0.63, prev.baseUnit ?? physicalSize.unit, "in");
    for (let ci = 0; ci < candidates.length; ci++) {
      const cand = candidates[ci];
      const spatialDistIn = measureBoardDistance(prev.position, cand.normPos, physicalSize, "in").distance;
      if (spatialDistIn > maxMatchDistanceIn) continue;
      const appDist = (prev.appearance && cand.appearance)
        ? appearanceDistance(prev.appearance, cand.appearance)
        : 0.25;
      // Reject clear team mismatch when visual appearance strongly contradicts previous figure's paint/rim!
      if (prev.appearance && cand.appearance && appDist > 0.52) continue;
      const sizeDist = Math.min(1, Math.abs(prevRadIn - cand.baseRadiusIn) / Math.max(0.4, prevRadIn));
      const spatialNorm = Math.min(1, spatialDistIn / Math.max(4, maxMatchDistanceIn));
      const cost = (prev.appearance && cand.appearance)
        ? appDist * 0.62 + sizeDist * 0.16 + spatialNorm * 0.22
        : sizeDist * 0.2 + spatialNorm * 0.8;
      pairs.push({ pi, ci, cost, spatialDistIn, appDist });
    }
  }
  pairs.sort((a, b) => a.cost - b.cost);

  const matchedPrev = new Set();
  const matchedCand = new Set();
  const nextFigures = [];

  for (const { pi, ci } of pairs) {
    if (matchedPrev.has(pi) || matchedCand.has(ci)) continue;
    matchedPrev.add(pi);
    matchedCand.add(ci);
    const prev = prevList[pi];
    const cand = candidates[ci];
    const rot = estimateMiniatureRotation(cand.comp, liveFrame, curSmall.scale, {
      previousFigure: prev,
      newNormPos: cand.normPos,
      physicalSize,
    });
    // Gently EMA-blend appearance when visually consistent so lighting drift stays tracked
    let nextAppearance = cand.appearance ?? prev.appearance;
    if (prev.appearance?.meanRgb && cand.appearance?.meanRgb && prev.appearance?.hist && cand.appearance?.hist) {
      nextAppearance = {
        meanRgb: prev.appearance.meanRgb.map((v, i) => Math.round(v * 0.75 + cand.appearance.meanRgb[i] * 0.25)),
        rimRgb: prev.appearance.rimRgb
          ? prev.appearance.rimRgb.map((v, i) => Math.round(v * 0.75 + cand.appearance.rimRgb[i] * 0.25))
          : cand.appearance.rimRgb,
        hist: prev.appearance.hist.map((v, i) => Number((v * 0.75 + cand.appearance.hist[i] * 0.25).toFixed(4))),
      };
    }
    nextFigures.push(normalizeFigureObject({
      ...prev,
      position: cand.normPos,
      baseRadius: prev.source === "manual" ? prev.baseRadius : cand.baseRadius,
      baseUnit: physicalSize.unit,
      facingDeg: rot.facingDeg,
      facingSource: rot.facingSource,
      appearance: nextAppearance,
      trackingStatus: "visible",
      lastSeenAt: now,
    }, nextFigures.length, now));
  }

  // Preserve unmatched manual figures & Ghost-Memory figures hidden inside 3D camera blind spots!
  for (let pi = 0; pi < prevList.length; pi++) {
    if (matchedPrev.has(pi)) continue;
    const prev = prevList[pi];
    const inBlindSpot = (blindSpotPolygons ?? []).some(poly => pointInPolygon(prev.position, poly));
    if (inBlindSpot) {
      nextFigures.push(normalizeFigureObject({
        ...prev,
        trackingStatus: "occluded",
      }, nextFigures.length, now));
    } else if (prev.source === "manual") {
      nextFigures.push(normalizeFigureObject({
        ...prev,
        trackingStatus: "manual",
      }, nextFigures.length, now));
    }
  }

  // Spawn new figure objects for newly detected miniatures (auto-classifying team from learned Team Prototypes!)
  let nextIdx = nextFigures.length + 1;
  for (let ci = 0; ci < candidates.length; ci++) {
    if (matchedCand.has(ci)) continue;
    const cand = candidates[ci];
    const rot = estimateMiniatureRotation(cand.comp, liveFrame, curSmall.scale, {
      previousFigure: null,
      newNormPos: cand.normPos,
      physicalSize,
    });
    const autoTeam = classifyTeamByAppearance(cand.appearance, teamPrototypes);
    const team = autoTeam?.team ?? "neutral";
    nextFigures.push(normalizeFigureObject({
      id: `fig-${Date.now().toString(36)}-${ci + 1}`,
      name: `Unit ${nextIdx++}`,
      team,
      color: TEAM_COLORS[team] ?? "#94a3b8",
      position: cand.normPos,
      baseRadius: cand.baseRadius,
      baseUnit: physicalSize.unit,
      facingDeg: rot.facingDeg,
      facingSource: rot.facingSource,
      appearance: cand.appearance,
      trackingStatus: "visible",
      lastSeenAt: now,
      source: "camera-track",
    }, nextFigures.length, now));
  }

  return nextFigures.filter(Boolean);
}

// Browser helper: decode an image URL or Blob (camera JPEG / saved table ref) into `{ width, height, rgba }`.
export async function loadRgbaFrameFromSource(srcOrBlob, maxDim = 640) {
  if (typeof document === "undefined") {
    throw new Error("loadRgbaFrameFromSource requires a browser environment.");
  }
  const blob = srcOrBlob instanceof Blob
    ? srcOrBlob
    : await (await fetch(srcOrBlob, { cache: "no-store" })).blob();
  const bitmap = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(16, Math.round(bitmap.width * scale));
    const height = Math.max(16, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0, width, height);
    const { data } = ctx.getImageData(0, 0, width, height);
    return { width, height, rgba: data };
  } finally {
    bitmap.close();
  }
}
