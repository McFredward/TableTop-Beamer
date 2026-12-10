// Vision observer for the Nemesis AI Xeno Player:
// 1. Maps the beamed rectangular HUD Trigger Pad (and Card Scanner slots) from projector space
//    into camera image coordinates using the calibrated projector surface (or board homography fallback).
// 2. Runs a pure, debounced Trigger Pad occupancy detector with hand-motion rejection so placing a
//    physical marker/miniature starts the AI turn and removing it marks execution complete.
// 3. Maps EdgeCrafter detections onto Nemesis/Lockdown rooms (001..027) & corridors and builds
//    room-labeled board snapshots / card-scanner crops for maximum AI vision accuracy.

import { boardPointAtProjection, projectorPointOnCamera } from "../../lib/domain/projection-objects.js";
import { computeXenoHudBoardCorners, projectXenoHudCorners } from "../../lib/domain/xeno-ai.js";
import { normalizeRoomNumber } from "../../lib/domain/xeno-ai-topology.js";

// Pure ROI patch comparison & debounce detector (fully unit-testable in Node without DOM/Canvas).
// Supports BOTH high-res 2D RGB patches (e.g. 48x48x3 with lighting-compensated connected-blob
// detection so even a small Noise token or red die triggers reliably on a bright white table!)
// and simple 1D grayscale arrays for lightweight unit tests.
export function createTriggerPadDetector({
  threshold = 0.16,
  motionCeiling = 0.14,
  occupyStableMs = 1200,
  clearStableMs = 1000,
  baselineAlpha = 0.03,
} = {}) {
  let baseline = null;
  let previous = null;
  let stableState = "empty"; // empty | occupied
  let candidateState = null;
  let candidateSince = 0;

  function rgbSideLength(len) {
    if (len < 12 * 12 * 3 || len % 3 !== 0) return 0;
    const pixels = len / 3;
    const side = Math.round(Math.sqrt(pixels));
    return side * side === pixels ? side : 0;
  }

  function simplePatchDiff(a, b) {
    if (!a || !b || a.length !== b.length || !a.length) return 0;
    let sum = 0;
    let strongPixels = 0;
    for (let i = 0; i < a.length; i++) {
      const d = Math.abs(a[i] - b[i]) / 255;
      sum += d;
      if (d > 0.14) strongPixels++;
    }
    const mean = sum / a.length;
    const coverage = strongPixels / a.length;
    return mean * 0.55 + coverage * 0.45;
  }

  // O(N) median channel delta via 511-bin histogram over [-255..+255].
  function medianChannelShift(curr, base, channelOffset, nPixels) {
    const hist = new Int32Array(511);
    for (let i = 0, p = channelOffset; i < nPixels; i++, p += 3) {
      const d = Math.max(-255, Math.min(255, Math.round(curr[p] - base[p])));
      hist[d + 255]++;
    }
    const half = nPixels >> 1;
    let acc = 0;
    for (let k = 0; k < 511; k++) {
      acc += hist[k];
      if (acc >= half) return k - 255;
    }
    return 0;
  }

  // Lighting-compensated connected-blob detector for small & large physical tokens
  // (Noise token, red cube/die, miniature, marker) on white OR dark tables.
  function analyzeRgbPatch(curr, base, side) {
    const nPixels = side * side;
    const medR = medianChannelShift(curr, base, 0, nPixels);
    const medG = medianChannelShift(curr, base, 1, nPixels);
    const medB = medianChannelShift(curr, base, 2, nPixels);

    const mask = new Uint8Array(nPixels);
    const mag = new Float32Array(nPixels);
    let rawSum = 0;
    let rawStrong = 0;
    let compSum = 0;
    let fgCount = 0;
    const fgThreshold = 26 / 255; // ~10% per-channel contrast after removing ambient lighting drift
    // Ignore the outermost 3-pixel border ring so slight projector bezel bleed or homography offset
    // along the edges of the cube pad can NEVER keep the pad stuck in "occupied" after removing the cube!
    const borderMargin = Math.max(2, Math.round(side * 0.07));
    const innerMax = side - borderMargin;

    for (let i = 0, p = 0; i < nPixels; i++, p += 3) {
      const x = i % side;
      const y = (i - x) / side;
      const inInterior = x >= borderMargin && x < innerMax && y >= borderMargin && y < innerMax;

      const drRaw = Math.abs(curr[p] - base[p]) / 255;
      const dgRaw = Math.abs(curr[p + 1] - base[p + 1]) / 255;
      const dbRaw = Math.abs(curr[p + 2] - base[p + 2]) / 255;
      const rawMax = Math.max(drRaw, dgRaw, dbRaw);
      if (inInterior) {
        rawSum += (drRaw + dgRaw + dbRaw) / 3;
        if (rawMax > 0.24) rawStrong++;
      }

      const dr = Math.abs((curr[p] - base[p]) - medR) / 255;
      const dg = Math.abs((curr[p + 1] - base[p + 1]) - medG) / 255;
      const db = Math.abs((curr[p + 2] - base[p + 2]) - medB) / 255;
      const dMax = Math.max(dr, dg, db);
      const dMean = (dr + dg + db) / 3;
      const dScore = dMax * 0.65 + dMean * 0.35;
      mag[i] = inInterior ? dScore : 0;
      if (inInterior) {
        compSum += dScore;
        if (dMax >= fgThreshold || dScore >= fgThreshold * 0.9) {
          mask[i] = 1;
          fgCount++;
        }
      }
    }

    // BFS to find the largest contiguous foreground object blob (rejects 1-3px camera noise!)
    const visited = new Uint8Array(nPixels);
    const queue = new Int32Array(nPixels);
    let maxBlobSize = 0;
    let maxBlobContrast = 0;

    for (let i = 0; i < nPixels; i++) {
      if (!mask[i] || visited[i]) continue;
      let head = 0;
      let tail = 0;
      queue[tail++] = i;
      visited[i] = 1;
      let size = 0;
      let magSum = 0;
      while (head < tail) {
        const cur = queue[head++];
        size++;
        magSum += mag[cur];
        const x = cur % side;
        const y = (cur - x) / side;
        if (x > 0) {
          const n = cur - 1;
          if (mask[n] && !visited[n]) { visited[n] = 1; queue[tail++] = n; }
        }
        if (x + 1 < side) {
          const n = cur + 1;
          if (mask[n] && !visited[n]) { visited[n] = 1; queue[tail++] = n; }
        }
        if (y > 0) {
          const n = cur - side;
          if (mask[n] && !visited[n]) { visited[n] = 1; queue[tail++] = n; }
        }
        if (y + 1 < side) {
          const n = cur + side;
          if (mask[n] && !visited[n]) { visited[n] = 1; queue[tail++] = n; }
        }
      }
      if (size > maxBlobSize) {
        maxBlobSize = size;
        maxBlobContrast = magSum / Math.max(1, size);
      }
    }

    // Minimum meaningful physical token blob (~0.45% of pad area, e.g. >= 10 px on 48x48 = ~10mm red cube / Noise token)
    const minBlobPixels = Math.max(6, Math.round(nPixels * 0.0042));
    const fullTokenPixels = Math.max(24, Math.round(nPixels * 0.022));
    let blobScore = 0;
    if (maxBlobSize >= minBlobPixels) {
      const areaFactor = Math.min(1, maxBlobSize / fullTokenPixels);
      blobScore = Math.min(1, areaFactor * 0.42 + Math.min(1, maxBlobContrast * 1.45) * 0.58);
    }

    // Large dark/colored object covering >50% of pad interior (where median shifts onto the object itself!):
    // Only trust raw full-pad diff when raw delta is substantial (>0.30) so modest room light drift never false-triggers.
    const innerSide = Math.max(1, innerMax - borderMargin);
    const innerPixels = innerSide * innerSide;
    const rawMean = rawSum / innerPixels;
    const rawCoverage = rawStrong / innerPixels;
    const rawLargeObjectScore = rawMean > 0.28 && rawCoverage > 0.45
      ? Math.min(1, rawMean * 0.6 + rawCoverage * 0.4)
      : 0;

    return {
      score: Math.max(blobScore, rawLargeObjectScore),
      blobPixels: maxBlobSize,
      blobContrast: maxBlobContrast,
      compMean: compSum / innerPixels,
      fgCount,
    };
  }

  function computeMotion(curr, prev) {
    const side = rgbSideLength(curr.length);
    if (!side) return simplePatchDiff(curr, prev);
    const nPixels = side * side;
    const medR = medianChannelShift(curr, prev, 0, nPixels);
    const medG = medianChannelShift(curr, prev, 1, nPixels);
    const medB = medianChannelShift(curr, prev, 2, nPixels);
    let sum = 0;
    let strong = 0;
    for (let i = 0, p = 0; i < nPixels; i++, p += 3) {
      const dr = Math.abs((curr[p] - prev[p]) - medR) / 255;
      const dg = Math.abs((curr[p + 1] - prev[p + 1]) - medG) / 255;
      const db = Math.abs((curr[p + 2] - prev[p + 2]) - medB) / 255;
      const d = Math.max(dr, dg, db);
      sum += d;
      if (d > 0.14) strong++;
    }
    return (sum / nPixels) * 0.55 + (strong / nPixels) * 0.45;
  }

  return {
    resetBaseline(patch = null) {
      baseline = patch ? Float32Array.from(patch) : null;
      previous = patch ? Float32Array.from(patch) : null;
      stableState = "empty";
      candidateState = null;
      candidateSince = 0;
    },

    getState() {
      return stableState;
    },

    observe(patch, nowMs = Date.now(), { onnxOccupied = false } = {}) {
      if (!patch || !patch.length) return { state: stableState, changed: false, score: 0, motion: 0, blobPixels: 0 };
      if (!baseline || baseline.length !== patch.length) {
        baseline = Float32Array.from(patch);
        previous = Float32Array.from(patch);
        return { state: stableState, changed: false, score: 0, motion: 0, blobPixels: 0 };
      }

      const motion = computeMotion(patch, previous);
      previous = Float32Array.from(patch);

      const side = rgbSideLength(patch.length);
      const analysis = side
        ? analyzeRgbPatch(patch, baseline, side)
        : { score: simplePatchDiff(patch, baseline), blobPixels: 0 };

      // Moving hand crossing over the pad -> hold state steady until still!
      if (motion > motionCeiling) {
        candidateState = null;
        candidateSince = 0;
        return { state: stableState, changed: false, score: analysis.score, motion, moving: true, blobPixels: analysis.blobPixels };
      }

      const score = onnxOccupied ? Math.max(analysis.score, threshold + 0.18) : analysis.score;
      const isOccupied = score >= threshold;
      const isClear = score <= threshold * 0.65 && !onnxOccupied;

      // Slowly adapt baseline ONLY while confirmed empty AND no localized object blob is present
      // (so a small placed Noise token or red cube is NEVER absorbed into the empty baseline!)
      if (stableState === "empty" && isClear && analysis.blobPixels < 6) {
        for (let i = 0; i < baseline.length; i++) {
          baseline[i] = baseline[i] * (1 - baselineAlpha) + patch[i] * baselineAlpha;
        }
      }

      let desired = stableState;
      if (stableState === "empty" && isOccupied) desired = "occupied";
      else if (stableState === "occupied" && isClear) desired = "empty";

      if (desired === stableState) {
        candidateState = null;
        candidateSince = 0;
        return { state: stableState, changed: false, score, motion, moving: false, blobPixels: analysis.blobPixels };
      }

      if (candidateState !== desired) {
        candidateState = desired;
        candidateSince = nowMs;
        return { state: stableState, changed: false, score, motion, moving: false, pending: desired, blobPixels: analysis.blobPixels };
      }

      const requiredMs = desired === "occupied" ? occupyStableMs : clearStableMs;
      if (nowMs - candidateSince >= requiredMs) {
        stableState = desired;
        candidateState = null;
        candidateSince = 0;
        return { state: stableState, changed: true, score, motion, moving: false, blobPixels: analysis.blobPixels };
      }

      return { state: stableState, changed: false, score, motion, moving: false, pending: desired, blobPixels: analysis.blobPixels };
    },
  };
}

// Compute the 4 projector-space corners [0..1] of a sub-rectangle inside the board-relative HUD layout.
// When `remapPoint` is supplied (the active board->projector mesh mapping), board-normalized corners
// are mapped 1:1 into projector space; otherwise falls back to identity mapping.
export function hudSubRectCorners(hudLayout, subRect, aspect = 16 / 9, remapPoint = null) {
  const boardCorners = computeXenoHudBoardCorners(hudLayout, aspect, subRect);
  return typeof remapPoint === "function" ? projectXenoHudCorners(boardCorners, remapPoint) : boardCorners;
}

const surfaceHomographyCache = new WeakMap();

function solveLinear8(A, b) {
  const n = 8;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    }
    if (Math.abs(M[pivot][col]) < 1e-12) return null;
    if (pivot !== col) [M[col], M[pivot]] = [M[pivot], M[col]];
    const diag = M[col][col];
    for (let c = col; c <= n; c++) M[col][c] /= diag;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      if (Math.abs(factor) < 1e-15) continue;
      for (let c = col; c <= n; c++) M[r][c] -= factor * M[col][c];
    }
  }
  return M.map(row => row[n]);
}

// Fit a global 2D projective homography (projX, projY) -> (camX, camY) from calibrated
// surface triangles so projector regions beside the board (outside the measured dot mesh,
// e.g. Xeno Hive HUD / Card Scanner / Trigger Pad) still map accurately to 4K camera space!
export function fitSurfaceProjectorToCameraHomography(triangles) {
  if (!Array.isArray(triangles) || !triangles.length) return null;
  if (surfaceHomographyCache.has(triangles)) return surfaceHomographyCache.get(triangles);

  const seen = new Set();
  const pts = [];
  for (const tri of triangles) {
    if (!Array.isArray(tri)) continue;
    for (const v of tri) {
      if (!Array.isArray(v) || v.length < 4) continue;
      const [cx, cy, px, py] = v;
      if (![cx, cy, px, py].every(Number.isFinite)) continue;
      const key = `${px.toFixed(5)},${py.toFixed(5)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      pts.push({ px, py, cx, cy });
    }
  }
  if (pts.length < 4) {
    surfaceHomographyCache.set(triangles, null);
    return null;
  }

  // Normal equations (A^T A) h = A^T b for 8-DOF homography
  const ATA = Array.from({ length: 8 }, () => new Array(8).fill(0));
  const ATb = new Array(8).fill(0);
  const addEq = (row, rhs) => {
    for (let i = 0; i < 8; i++) {
      ATb[i] += row[i] * rhs;
      for (let j = 0; j < 8; j++) ATA[i][j] += row[i] * row[j];
    }
  };
  for (const { px, py, cx, cy } of pts) {
    addEq([px, py, 1, 0, 0, 0, -px * cx, -py * cx], cx);
    addEq([0, 0, 0, px, py, 1, -px * cy, -py * cy], cy);
  }
  const h = solveLinear8(ATA, ATb);
  if (!h || !h.every(Number.isFinite)) {
    surfaceHomographyCache.set(triangles, null);
    return null;
  }
  const mapper = ([px, py]) => {
    const denom = h[6] * px + h[7] * py + 1;
    if (!Number.isFinite(denom) || Math.abs(denom) < 1e-8) return null;
    const cx = (h[0] * px + h[1] * py + h[2]) / denom;
    const cy = (h[3] * px + h[4] * py + h[5]) / denom;
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) return null;
    if (cx < -0.15 || cx > 1.15 || cy < -0.15 || cy > 1.15) return null;
    return [cx, cy];
  };
  surfaceHomographyCache.set(triangles, mapper);
  return mapper;
}

// Map projector-space corners [0..1] into normalized camera coordinates [0..1].
// Uses exact calibrated surface triangles inside the mesh, and smoothly extrapolates via
// the surface's projective homography (or board registration) for table areas beside the board.
export function mapProjectorRectToCamera(projectorCorners, { surface = null, gridRemap = null, registration = null, camWidth = 1, camHeight = 1 } = {}) {
  const surfaceFallback = surface ? fitSurfaceProjectorToCameraHomography(surface) : null;
  const mapped = [];
  for (const pt of projectorCorners) {
    let cam = surface ? projectorPointOnCamera(surface, pt) : null;
    if (!cam && surfaceFallback) {
      cam = surfaceFallback(pt);
    }
    if (!cam && gridRemap && registration?.at) {
      const boardPt = boardPointAtProjection(gridRemap, pt);
      if (boardPt) {
        const px = registration.at({ x: boardPt[0], y: boardPt[1] });
        if (px && Number.isFinite(px.x) && Number.isFinite(px.y)) {
          cam = [px.x / camWidth, px.y / camHeight];
        }
      }
    }
    if (!cam) return null;
    mapped.push(cam);
  }
  return mapped;
}

function pointInQuad(pt, quad) {
  let inside = false;
  for (let i = 0, j = quad.length - 1; i < quad.length; j = i++) {
    const [xi, yi] = quad[i];
    const [xj, yj] = quad[j];
    if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < xi + ((pt[1] - yi) * (xj - xi)) / (yj - yi)) {
      inside = !inside;
    }
  }
  return inside;
}

// Detect whether any EdgeCrafter / ONNX physical game piece (miniature, token, die, marker)
// sits inside the Trigger Pad's camera quad — matching TT-Beamer's board object detection.
export function detectObjectInCameraQuad(detections, camCorners, { minConfidence = 0.32 } = {}) {
  if (!detections?.objects?.length || !Array.isArray(camCorners) || camCorners.length < 4) {
    return { occupied: false, hit: null };
  }
  const cx = camCorners.reduce((s, p) => s + p[0], 0) / camCorners.length;
  const cy = camCorners.reduce((s, p) => s + p[1], 0) / camCorners.length;
  const expanded = camCorners.map(([x, y]) => [cx + (x - cx) * 1.12, cy + (y - cy) * 1.12]);

  let best = null;
  for (const item of detections.objects) {
    const conf = Number(item?.confidence ?? 0);
    if (conf < minConfidence) continue;
    const probes = [];
    if (Array.isArray(item.anchor) && item.anchor.length >= 2) probes.push(item.anchor);
    if (Array.isArray(item.box) && item.box.length >= 4) {
      const [bx, by, bw, bh] = item.box;
      probes.push([bx + bw / 2, by + bh / 2], [bx + bw / 2, by + bh * 0.85]);
    }
    if (probes.some(pt => pointInQuad(pt, expanded))) {
      if (!best || conf > best.confidence) {
        best = { kind: item.kind || "piece", confidence: conf };
      }
    }
  }
  return { occupied: Boolean(best), hit: best };
}

// Assign EdgeCrafter detections to Nemesis/Lockdown rooms (001..027) and corridors.
export function summarizeBoardDetections(board, detections, registration, frameWidth, frameHeight) {
  const byRoom = Object.create(null);
  const byCorridor = Object.create(null);
  if (!board?.roomCatalog || !detections?.objects?.length || !registration?.at) {
    return { byRoom, byCorridor };
  }

  const zones = board.roomCatalog
    .filter(r => !r.meta?.projectionObject && Array.isArray(r.polygon) && r.polygon.length >= 3)
    .map(r => {
      const poly = r.polygon.map(([x, y]) => {
        const p = registration.at({ x, y });
        return { x: p.x / frameWidth, y: p.y / frameHeight };
      });
      return {
        id: r.id,
        name: r.name,
        roomNum: /^\d{3}$/.test(r.name) ? r.name : null,
        corridor: /^\d{3}-\d{3}/.test(r.name) || /^TC/.test(r.name),
        polygon: poly,
      };
    })
    .filter(z => z.roomNum || z.corridor);

  const contains = (poly, pt) => {
    let inside = false;
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length];
      if ((a.y > pt.y) !== (b.y > pt.y) && pt.x < a.x + ((pt.y - a.y) * (b.x - a.x)) / (b.y - a.y)) {
        inside = !inside;
      }
    }
    return inside;
  };

  for (const item of detections.objects) {
    if ((item.confidence ?? 0) < 0.45) continue;
    const pt = { x: item.anchor[0], y: item.anchor[1] };
    const hit = zones.find(z => (item.kind === "noise" || item.kind === "door" ? z.corridor : !z.corridor) && contains(z.polygon, pt))
      ?? zones.find(z => contains(z.polygon, pt));
    if (!hit) continue;
    if (hit.roomNum) {
      byRoom[hit.roomNum] ??= {};
      byRoom[hit.roomNum][item.kind] = (byRoom[hit.roomNum][item.kind] ?? 0) + 1;
    } else if (hit.corridor) {
      byCorridor[hit.name] ??= {};
      byCorridor[hit.name][item.kind] = (byCorridor[hit.name][item.kind] ?? 0) + 1;
    }
  }
  return { byRoom, byCorridor };
}

// Draw an upright affine-unwarped region from the 4K camera bitmap matching oriented quad [TL, TR, BR, BL].
// Works even when the ceiling camera is rotated 90°/180° relative to the projector!
function drawOrientedCameraQuad(ctx, bitmap, camCorners, dstX, dstY, dstW, dstH, { margin = 0 } = {}) {
  const pts = camCorners.map(([nx, ny]) => [nx * bitmap.width, ny * bitmap.height]);
  const [tl, tr, br, bl] = pts;
  const cx = (tl[0] + tr[0] + br[0] + bl[0]) / 4;
  const cy = (tl[1] + tr[1] + br[1] + bl[1]) / 4;
  const expand = 1 + margin * 2;
  const vx = (((tr[0] - tl[0]) + (br[0] - bl[0])) / 2) * expand;
  const vy = (((tr[1] - tl[1]) + (br[1] - bl[1])) / 2) * expand;
  const ux = (((bl[0] - tl[0]) + (br[0] - tr[0])) / 2) * expand;
  const uy = (((bl[1] - tl[1]) + (br[1] - tr[1])) / 2) * expand;
  const ox = cx - (vx + ux) / 2;
  const oy = cy - (vy + uy) / 2;

  // Forward affine maps destination [0..dstW] x [0..dstH] -> source bitmap pixels:
  //   srcX = ox + (vx / dstW) * dx + (ux / dstH) * dy
  //   srcY = oy + (vy / dstW) * dx + (uy / dstH) * dy
  // Invert it so canvas draws source bitmap pixels straight into upright destination rect!
  const a = vx / dstW;
  const b = vy / dstW;
  const c = ux / dstH;
  const d = uy / dstH;
  const det = a * d - b * c;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-8) return false;
  const ia = d / det;
  const ib = -b / det;
  const ic = -c / det;
  const id = a / det;
  const ie = dstX - (ia * ox + ic * oy);
  const if_ = dstY - (ib * ox + id * oy);

  ctx.save();
  ctx.beginPath();
  ctx.rect(dstX, dstY, dstW, dstH);
  ctx.clip();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.transform(ia, ib, ic, id, ie, if_);
  ctx.drawImage(bitmap, 0, 0);
  ctx.restore();
  return true;
}

// Browser-side runtime helper to sample a 48x48 RGB patch strictly inside the oriented Trigger Pad interior.
export function sampleCameraPatchFromBitmap(bitmap, camCorners, sampleSize = 48) {
  if (!bitmap || !camCorners || camCorners.length < 4) return null;
  const pts = camCorners.map(([nx, ny]) => [nx * bitmap.width, ny * bitmap.height]);
  const w = Math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]);
  const h = Math.hypot(pts[3][0] - pts[0][0], pts[3][1] - pts[0][1]);
  if (w < 8 || h < 8) return null;
  const canvas = typeof OffscreenCanvas !== "undefined"
    ? new OffscreenCanvas(sampleSize, sampleSize)
    : Object.assign(document.createElement("canvas"), { width: sampleSize, height: sampleSize });
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  // Negative margin (-0.22) shrinks 22% inward on all sides to exclude the outer corner ticks & labels completely
  const ok = drawOrientedCameraQuad(ctx, bitmap, camCorners, 0, 0, sampleSize, sampleSize, { margin: -0.22 });
  if (!ok) return null;
  const { data } = ctx.getImageData(0, 0, sampleSize, sampleSize);
  const out = new Uint8Array(sampleSize * sampleSize * 3);
  for (let i = 0, j = 0; i < data.length; i += 4) {
    out[j++] = data[i];
    out[j++] = data[i + 1];
    out[j++] = data[i + 2];
  }
  return out;
}

// Render an annotated board snapshot (JPEG base64) with crisp room numbers (001..027) overlaid
// so multimodal LLMs identify every room & piece with near-100% accuracy.
export async function buildAnnotatedBoardJpeg(
  bitmap,
  board,
  registration,
  { maxWidth = 1600, regWidth = null, regHeight = null } = {},
) {
  if (!bitmap) return null;
  const scale = Math.min(1, maxWidth / bitmap.width);
  const width = Math.round(bitmap.width * scale);
  const height = Math.round(bitmap.height * scale);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bitmap, 0, 0, width, height);

  if (board?.roomCatalog && registration?.at) {
    const regScaleX = width / (regWidth || bitmap.width);
    const regScaleY = height / (regHeight || bitmap.height);
    ctx.font = `bold ${Math.max(11, Math.round(width * 0.012))}px monospace`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (const room of board.roomCatalog) {
      const roomNum = normalizeRoomNumber(room.name);
      if (!roomNum || !/^\d{3}$/.test(room.name) || !room.polygon?.length) continue;
      const pts = room.polygon.map(([x, y]) => registration.at({ x, y }));
      const cx = (pts.reduce((s, p) => s + p.x, 0) / pts.length) * regScaleX;
      const cy = (pts.reduce((s, p) => s + p.y, 0) / pts.length) * regScaleY;
      const bw = 32;
      const bh = 16;
      ctx.fillStyle = "rgba(0, 0, 0, 0.72)";
      ctx.fillRect(cx - bw / 2, cy - bh / 2, bw, bh);
      ctx.strokeStyle = "rgba(0, 235, 255, 0.85)";
      ctx.lineWidth = 1;
      ctx.strokeRect(cx - bw / 2, cy - bh / 2, bw, bh);
      ctx.fillStyle = "#5ef2ff";
      ctx.fillText(roomNum, cx, cy + 0.5);
    }
  }
  return canvas.toDataURL("image/jpeg", 0.88);
}

// Crop the beamed Card Scanner area upright directly from full 4K camera resolution
// with SLOT 0/1/2 headers burned in so even rotated ceiling cameras yield crisp upright cards.
export function buildCardScannerCropJpeg(bitmap, camCorners, slotCount = 3) {
  if (!bitmap || !camCorners || camCorners.length < 4) return null;
  const pts = camCorners.map(([nx, ny]) => [nx * bitmap.width, ny * bitmap.height]);
  const srcW = Math.max(32, (Math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]) + Math.hypot(pts[2][0] - pts[3][0], pts[2][1] - pts[3][1])) / 2);
  const srcH = Math.max(32, (Math.hypot(pts[3][0] - pts[0][0], pts[3][1] - pts[0][1]) + Math.hypot(pts[2][0] - pts[1][0], pts[2][1] - pts[1][1])) / 2);
  if (!(srcW >= 32 && srcH >= 32)) return null;

  const headerH = 38;
  let bodyW = Math.max(840, Math.round(srcW * 1.25));
  let bodyH = Math.round(bodyW * (srcH / srcW));
  const scaleDown = Math.min(1, 1800 / bodyW, 1400 / Math.max(1, bodyH));
  bodyW = Math.max(320, Math.round(bodyW * scaleDown));
  bodyH = Math.max(240, Math.round(bodyH * scaleDown));
  const outW = bodyW;
  const outH = bodyH + headerH;

  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#0b0e14";
  ctx.fillRect(0, 0, outW, outH);

  // Add 6% outward margin so card edges/banners never clip even if placed slightly off-center
  const ok = drawOrientedCameraQuad(ctx, bitmap, camCorners, 0, headerH, outW, outH - headerH, { margin: 0.06 });
  if (!ok) return null;

  const slotW = outW / slotCount;
  ctx.font = "bold 18px monospace";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (let i = 0; i < slotCount; i++) {
    ctx.strokeStyle = "rgba(255, 85, 105, 0.85)";
    ctx.lineWidth = 2;
    ctx.strokeRect(i * slotW + 2, 2, slotW - 4, outH - 4);
    ctx.fillStyle = "#ff8599";
    ctx.fillText(`SLOT ${i}`, i * slotW + slotW / 2, headerH / 2);
  }
  return canvas.toDataURL("image/jpeg", 0.94);
}
