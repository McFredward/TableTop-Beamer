// Vision observer for the Nemesis AI Xeno Player:
// 1. Maps the beamed rectangular HUD Trigger Pad (and Card Scanner slots) from projector space
//    into camera image coordinates using the calibrated projector surface (or board homography fallback).
// 2. Runs a pure, debounced Trigger Pad occupancy detector with hand-motion rejection so placing a
//    physical marker/miniature starts the AI turn and removing it marks execution complete.
// 3. Maps EdgeCrafter detections onto Nemesis/Lockdown rooms (001..027) & corridors and builds
//    room-labeled board snapshots / card-scanner crops for maximum AI vision accuracy.

import { boardPointAtProjection, projectorPointOnCamera } from "../../lib/domain/projection-objects.js";
import { computeXenoHudBoardCorners, projectXenoHudCorners } from "../../lib/domain/xeno-ai.js";
import { getVirtualSurfaceNodes, normalizeRoomNumber } from "../../lib/domain/xeno-ai-topology.js";

// Pure ROI patch comparison & debounce detector (fully unit-testable in Node without DOM/Canvas).
// Supports BOTH high-res 2D RGB patches (e.g. 48x48x3 with lighting-compensated connected-blob
// detection so even a small Noise token or red die triggers reliably on a bright white table!)
// and simple 1D grayscale arrays for lightweight unit tests.
export function createTriggerPadDetector({
  threshold = 0.16,
  motionCeiling = 0.14,
  occupyStableMs = 1200,
  clearStableMs = 1000,
  minOccupyFrames = 1,
  minClearFrames = 1,
  baselineAlpha = 0.03,
  occupiedAlpha = 0.025,
  calibrationFrames = 1,
  requireRedMarker = false,
} = {}) {
  let baseline = null;
  let baselineAccum = null;
  let calibMin = null;
  let calibMax = null;
  let calibRedExcessMin = null;
  let calibRedExcessMax = null;
  let pixelNoise = null;
  let pixelRedSpan = null;
  let staticRedMask = null;
  let staticRedCount = 0;
  let occupiedSnapshot = null;
  let occupiedVisual = false;
  let calibCount = 0;
  let maxCalibNoise = 0;
  let noiseFloor = 0;
  let settleUntilMs = 0;
  let previous = null;
  let stableState = "empty"; // empty | occupied
  let candidateState = null;
  let candidateSince = 0;
  let occupyStreak = 0;
  let clearStreak = 0;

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

  // O(N) median channel delta via 511-bin histogram over [-255..+255], restricted to the interior ROI
  // so outer bezel pixels never skew lighting-drift compensation.
  function medianChannelShift(curr, base, channelOffset, side, borderMargin) {
    const hist = new Int32Array(511);
    const innerMax = side - borderMargin;
    let count = 0;
    for (let y = borderMargin; y < innerMax; y++) {
      let p = (y * side + borderMargin) * 3 + channelOffset;
      for (let x = borderMargin; x < innerMax; x++, p += 3) {
        const d = Math.max(-255, Math.min(255, Math.round(curr[p] - base[p])));
        hist[d + 255]++;
        count++;
      }
    }
    const half = count >> 1;
    let acc = 0;
    for (let k = 0; k < 511; k++) {
      acc += hist[k];
      if (acc >= half) return k - 255;
    }
    return 0;
  }

  function largestBlobStats(mask, mag, side) {
    const nPixels = side * side;
    const visited = new Uint8Array(nPixels);
    const queue = new Int32Array(nPixels);
    let maxSize = 0;
    let maxContrast = 0;
    let bestBounds = { minX: 0, maxX: -1, minY: 0, maxY: -1, width: 0, height: 0 };

    for (let i = 0; i < nPixels; i++) {
      if (!mask[i] || visited[i]) continue;
      let head = 0;
      let tail = 0;
      queue[tail++] = i;
      visited[i] = 1;
      let size = 0;
      let magSum = 0;
      let minX = side, maxX = -1, minY = side, maxY = -1;
      while (head < tail) {
        const cur = queue[head++];
        size++;
        magSum += mag[cur];
        const x = cur % side;
        const y = (cur - x) / side;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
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
      if (size > maxSize) {
        maxSize = size;
        maxContrast = magSum / Math.max(1, size);
        bestBounds = {
          minX,
          maxX,
          minY,
          maxY,
          width: maxX >= minX ? maxX - minX + 1 : 0,
          height: maxY >= minY ? maxY - minY + 1 : 0,
        };
      }
    }
    return { size: maxSize, contrast: maxContrast, ...bestBounds };
  }

  function finalizePerPixelCalibrationMasks(baseArr) {
    const side = rgbSideLength(baseArr?.length || 0);
    if (!side) {
      pixelNoise = null;
      pixelRedSpan = null;
      staticRedMask = null;
      staticRedCount = 0;
      return;
    }
    const nPixels = side * side;
    pixelNoise = new Float32Array(nPixels);
    pixelRedSpan = new Float32Array(nPixels);
    staticRedMask = new Uint8Array(nPixels);
    staticRedCount = 0;
    for (let i = 0, p = 0; i < nPixels; i++, p += 3) {
      const br = baseArr[p], bg = baseArr[p + 1], bb = baseArr[p + 2];
      const baseRedExcess = br - Math.max(bg, bb);
      const baseRedRatio = br / Math.max(1, Math.max(bg, bb));
      if (calibMin && calibMax && calibMin.length === baseArr.length) {
        const spanR = (calibMax[p] - calibMin[p]) / 255;
        const spanG = (calibMax[p + 1] - calibMin[p + 1]) / 255;
        const spanB = (calibMax[p + 2] - calibMin[p + 2]) / 255;
        pixelNoise[i] = Math.max(spanR, spanG, spanB);
      }
      if (calibRedExcessMin && calibRedExcessMax && calibRedExcessMin.length === nPixels) {
        pixelRedSpan[i] = Math.max(0, calibRedExcessMax[i] - calibRedExcessMin[i]) / 255;
      }
      // Mask out pixels that are ALREADY strongly saturated red while empty (e.g., red HUD/sticker bleed),
      // while preserving warm/wood tables (moderate redExcess < 75 & ratio < 1.95).
      if (baseRedExcess >= 75 && baseRedRatio >= 1.95) {
        staticRedMask[i] = 1;
        staticRedCount++;
      }
    }
  }

  // Lighting-compensated empty-surface baseline + red-marker chroma-delta detector.
  // Compares each interior pixel against the learned empty table/board surface (or against the
  // captured occupied-cube snapshot when `symmetricChroma` is true) so placing a red cube triggers
  // reliably and an unchanged cube stays locked through projector brightness / auto-exposure shifts.
  function analyzeRgbPatch(curr, base, side, { symmetricChroma = false } = {}) {
    const nPixels = side * side;
    // In strict red-marker mode, exclude a 10% border ring (5px on 48x48) to eliminate bezel/corner bleed.
    // In generic token mode, exclude the outermost ~6% border ring (3px on 48x48).
    const borderMargin = requireRedMarker
      ? Math.max(4, Math.round(side * 0.10))
      : Math.max(2, Math.round(side * 0.06));
    const innerMax = side - borderMargin;
    const medR = medianChannelShift(curr, base, 0, side, borderMargin);
    const medG = medianChannelShift(curr, base, 1, side, borderMargin);
    const medB = medianChannelShift(curr, base, 2, side, borderMargin);

    const mask = new Uint8Array(nPixels);
    const redMask = new Uint8Array(nPixels);
    const holdRedMask = new Uint8Array(nPixels);
    const mag = new Float32Array(nPixels);
    const redMag = new Float32Array(nPixels);
    const holdRedMag = new Float32Array(nPixels);
    let rawSum = 0;
    let rawStrong = 0;
    let rawStrong14 = 0;
    let compSum = 0;
    let fgCount = 0;
    const fgThreshold = Math.max(30 / 255, noiseFloor * 1.65);
    const usePerPixelGuards = !symmetricChroma && pixelNoise && pixelNoise.length === nPixels;

    for (let i = 0, p = 0; i < nPixels; i++, p += 3) {
      const x = i % side;
      const y = (i - x) / side;
      const inInterior = x >= borderMargin && x < innerMax && y >= borderMargin && y < innerMax;
      if (!inInterior) continue;

      const cr = curr[p], cg = curr[p + 1], cb = curr[p + 2];
      const br = base[p], bg = base[p + 1], bb = base[p + 2];

      const drRaw = Math.abs(cr - br) / 255;
      const dgRaw = Math.abs(cg - bg) / 255;
      const dbRaw = Math.abs(cb - bb) / 255;
      const rawMax = Math.max(drRaw, dgRaw, dbRaw);
      rawSum += (drRaw + dgRaw + dbRaw) / 3;
      if (rawMax > 0.14) rawStrong14++;
      if (rawMax > 0.24) rawStrong++;

      const dr = Math.abs((cr - br) - medR) / 255;
      const dg = Math.abs((cg - bg) - medG) / 255;
      const db = Math.abs((cb - bb) - medB) / 255;
      const dMax = Math.max(dr, dg, db);
      const dMean = (dr + dg + db) / 3;
      const dScore = dMax * 0.65 + dMean * 0.35;
      mag[i] = dScore;
      compSum += dScore;

      const localNoise = usePerPixelGuards ? pixelNoise[i] : 0;
      const localRedSpan = usePerPixelGuards && pixelRedSpan ? pixelRedSpan[i] : 0;
      const isStaticRed = usePerPixelGuards && staticRedMask ? staticRedMask[i] === 1 : false;
      const localFgThreshold = Math.max(fgThreshold, localNoise * 1.85);
      const localRedGainFloor = 0.095 + localRedSpan * 1.65 + localNoise * 0.65;

      // Red-cube chroma delta relative to the learned empty surface (immune to global light shift & wood tint!)
      const maxGb = Math.max(cg, cb);
      const currRedExcess = cr - maxGb;
      const baseRedExcess = br - Math.max(bg, bb);
      const redGain = (currRedExcess - baseRedExcess) / 255;
      const redRatio = cr / Math.max(1, maxGb);
      const isRedObjectPixel = !isStaticRed
        && redGain >= localRedGainFloor
        && currRedExcess >= 22
        && cr >= 52
        && redRatio >= 1.32
        && dMax >= Math.max(0.075, localNoise * 1.25);
      const isHoldRedPixel = !isStaticRed
        && redGain >= Math.max(0.055, localRedSpan * 1.1)
        && currRedExcess >= 14
        && cr >= 36
        && redRatio >= 1.22
        && dMax >= 0.05;
      const isSymmetricChromaChange = symmetricChroma
        && Math.abs(currRedExcess - baseRedExcess) / 255 >= 0.075
        && dMax >= 0.06;
      if (isRedObjectPixel) {
        redMask[i] = 1;
        redMag[i] = Math.min(1, redGain * 1.85 + dScore * 0.45);
      }
      if (isHoldRedPixel) {
        holdRedMask[i] = 1;
        holdRedMag[i] = Math.min(1, redGain * 1.85 + dScore * 0.45);
      }

      if (dMax >= localFgThreshold || dScore >= localFgThreshold * 0.92 || isRedObjectPixel || isSymmetricChromaChange) {
        mask[i] = 1;
        fgCount++;
      }
    }

    const genBlob = largestBlobStats(mask, mag, side);
    const redBlob = largestBlobStats(redMask, redMag, side);
    const holdRedBlob = largestBlobStats(holdRedMask, holdRedMag, side);

    const innerSide = Math.max(1, innerMax - borderMargin);
    const innerPixels = innerSide * innerSide;

    // Red cube/marker relative to empty surface:
    // In strict red-marker mode, require >= 12 contiguous red pixels, reject thin 1-2px edge bezel strips,
    // and treat giant red occlusions (> 45% of interior, e.g. red card/sleeve) as occlusion rather than a cube!
    const minRedPixels = requireRedMarker
      ? Math.max(12, Math.round(innerPixels * 0.0085))
      : Math.max(6, Math.round(innerPixels * 0.004));
    const fullRedPixels = requireRedMarker
      ? Math.max(24, Math.round(innerPixels * 0.024))
      : Math.max(20, Math.round(innerPixels * 0.022));
    const touchesEdge = redBlob.size > 0 && (
      redBlob.minX <= borderMargin || redBlob.maxX >= innerMax - 1 ||
      redBlob.minY <= borderMargin || redBlob.maxY >= innerMax - 1
    );
    const minDim = Math.min(redBlob.width, redBlob.height);
    const maxDim = Math.max(redBlob.width, redBlob.height);
    const isThinEdgeStrip = requireRedMarker && redBlob.size > 0 && (
      minDim <= 2 || (touchesEdge && minDim <= 3 && maxDim / Math.max(1, minDim) >= 4.5)
    );
    const giantRedOcclusion = requireRedMarker && redBlob.size > innerPixels * 0.45;
    const validRedSize = (!isThinEdgeStrip && !giantRedOcclusion) ? redBlob.size : 0;
    let redScore = 0;
    if (validRedSize >= minRedPixels) {
      const areaFactor = Math.min(1, validRedSize / fullRedPixels);
      redScore = Math.min(1, areaFactor * 0.45 + Math.min(1, redBlob.contrast * 1.15) * 0.55);
    }

    // General physical token blob (noise token / miniature): requires slightly larger contiguous blob (>= 10 px)
    const minBlobPixels = Math.max(10, Math.round(innerPixels * 0.0065));
    const fullTokenPixels = Math.max(28, Math.round(innerPixels * 0.028));
    let blobScore = 0;
    if (genBlob.size >= minBlobPixels) {
      const areaFactor = Math.min(1, genBlob.size / fullTokenPixels);
      blobScore = Math.min(1, areaFactor * 0.42 + Math.min(1, genBlob.contrast * 1.4) * 0.58);
    }

    // Large dark/colored object covering >45% of pad interior (e.g. a hand/arm/sleeve/card blocking the pad).
    // Detect hand/sleeve occlusion separately from small tokens so covering a placed red cube NEVER clears it
    // and hovering a hand over an empty pad NEVER false-triggers a turn or card scan!
    const rawMean = rawSum / innerPixels;
    const rawCoverage14 = rawStrong14 / innerPixels;
    const rawCoverage24 = rawStrong / innerPixels;
    const chromaShift = Math.max(
      Math.abs(medR - medG),
      Math.abs(medR - medB),
      Math.abs(medG - medB),
    );
    const largeHandOcclusion = (
      giantRedOcclusion
      || (chromaShift >= 16 && rawCoverage14 > 0.35)
      || (rawMean > 0.19 && rawCoverage14 > 0.45)
      || (rawMean > 0.28 && rawCoverage24 > 0.42)
      || (genBlob.size >= innerPixels * 0.48 && validRedSize < minRedPixels)
    );
    const effectiveScore = requireRedMarker
      ? (largeHandOcclusion ? 0 : redScore)
      : (largeHandOcclusion && validRedSize < minRedPixels ? 0 : Math.max(redScore, blobScore));

    return {
      score: effectiveScore,
      redScore,
      blobPixels: Math.max(validRedSize, genBlob.size),
      redPixels: validRedSize,
      holdRedPixels: (!isThinEdgeStrip && !giantRedOcclusion) ? holdRedBlob.size : 0,
      blobContrast: Math.max(redBlob.contrast, genBlob.contrast),
      compMean: compSum / innerPixels,
      fgCount,
      maskedPixels: staticRedCount,
      occluded: giantRedOcclusion || (largeHandOcclusion && validRedSize < minRedPixels),
    };
  }

  function computeMotion(curr, prev) {
    const side = rgbSideLength(curr.length);
    if (!side) return simplePatchDiff(curr, prev);
    const borderMargin = Math.max(2, Math.round(side * 0.08));
    const innerMax = side - borderMargin;
    const medR = medianChannelShift(curr, prev, 0, side, borderMargin);
    const medG = medianChannelShift(curr, prev, 1, side, borderMargin);
    const medB = medianChannelShift(curr, prev, 2, side, borderMargin);
    let sum = 0;
    let strong = 0;
    let count = 0;
    for (let y = borderMargin; y < innerMax; y++) {
      let p = (y * side + borderMargin) * 3;
      for (let x = borderMargin; x < innerMax; x++, p += 3) {
        const dr = Math.abs((curr[p] - prev[p]) - medR) / 255;
        const dg = Math.abs((curr[p + 1] - prev[p + 1]) - medG) / 255;
        const db = Math.abs((curr[p + 2] - prev[p + 2]) - medB) / 255;
        const d = Math.max(dr, dg, db);
        sum += d;
        if (d > 0.14) strong++;
        count++;
      }
    }
    const denom = Math.max(1, count);
    return (sum / denom) * 0.55 + (strong / denom) * 0.45;
  }

  return {
    resetBaseline(patchOrOpts = null, maybeOpts = null) {
      let patch = null;
      let opts = maybeOpts;
      if (patchOrOpts && typeof patchOrOpts === "object" && !ArrayBuffer.isView(patchOrOpts) && !Array.isArray(patchOrOpts)) {
        opts = patchOrOpts;
      } else {
        patch = patchOrOpts;
      }
      const settleDelayMs = Math.max(0, Number(opts?.settleDelayMs) || 0);
      const nowMs = Number.isFinite(opts?.nowMs) ? opts.nowMs : Date.now();
      baseline = patch ? Float32Array.from(patch) : null;
      baselineAccum = null;
      calibMin = null;
      calibMax = null;
      calibRedExcessMin = null;
      calibRedExcessMax = null;
      pixelNoise = null;
      pixelRedSpan = null;
      staticRedMask = null;
      staticRedCount = 0;
      if (baseline) finalizePerPixelCalibrationMasks(baseline);
      occupiedSnapshot = null;
      occupiedVisual = false;
      calibCount = 0;
      maxCalibNoise = 0;
      noiseFloor = 0;
      settleUntilMs = !patch && settleDelayMs > 0 ? nowMs + settleDelayMs : 0;
      previous = patch ? Float32Array.from(patch) : null;
      stableState = "empty";
      candidateState = null;
      candidateSince = 0;
      occupyStreak = 0;
      clearStreak = 0;
    },

    getState() {
      return stableState;
    },

    isCalibrating(nowMs = Date.now()) {
      return !baseline || nowMs < settleUntilMs;
    },

    observe(patch, nowMs = Date.now(), { onnxOccupied = false, holdOccupied = false } = {}) {
      if (!patch || !patch.length) {
        return { state: stableState, calibrating: !baseline, changed: false, score: 0, motion: 0, blobPixels: 0, redPixels: 0 };
      }

      // Wait for projector/camera settle window after enable, HUD drag/resize, or card_scan transition
      if (!baseline && settleUntilMs > 0 && nowMs < settleUntilMs) {
        previous = Float32Array.from(patch);
        return { state: "empty", calibrating: true, changed: false, score: 0, motion: 0, blobPixels: 0, redPixels: 0 };
      }

      // Learn a clean multi-frame empty-surface baseline (ignoring moving hands!)
      if (!baseline || baseline.length !== patch.length) {
        const needed = Math.max(1, Math.round(Number(calibrationFrames) || 1));
        if (needed <= 1) {
          baseline = Float32Array.from(patch);
          previous = Float32Array.from(patch);
          noiseFloor = 0;
          calibMin = null;
          calibMax = null;
          calibRedExcessMin = null;
          calibRedExcessMax = null;
          finalizePerPixelCalibrationMasks(baseline);
          return { state: stableState, calibrating: false, changed: false, score: 0, motion: 0, blobPixels: 0, redPixels: 0, maskedPixels: staticRedCount };
        }
        const motion = previous && previous.length === patch.length ? computeMotion(patch, previous) : 0;
        previous = Float32Array.from(patch);
        if (calibCount > 0 && motion > motionCeiling) {
          // Hand or projector still moving -> restart clean empty-surface sample
          baselineAccum = null;
          calibMin = null;
          calibMax = null;
          calibRedExcessMin = null;
          calibRedExcessMax = null;
          calibCount = 0;
          maxCalibNoise = 0;
          return { state: "empty", calibrating: true, changed: false, score: 0, motion, moving: true, blobPixels: 0, redPixels: 0 };
        }
        const calibSide = rgbSideLength(patch.length);
        const calibPixels = calibSide * calibSide;
        if (!baselineAccum || baselineAccum.length !== patch.length) {
          baselineAccum = new Float32Array(patch.length);
          calibMin = Float32Array.from(patch);
          calibMax = Float32Array.from(patch);
          calibRedExcessMin = calibSide ? new Float32Array(calibPixels).fill(255) : null;
          calibRedExcessMax = calibSide ? new Float32Array(calibPixels).fill(-255) : null;
          calibCount = 0;
          maxCalibNoise = 0;
        }
        for (let i = 0; i < patch.length; i++) {
          const v = patch[i];
          baselineAccum[i] += v;
          if (v < calibMin[i]) calibMin[i] = v;
          if (v > calibMax[i]) calibMax[i] = v;
        }
        if (calibSide && calibRedExcessMin && calibRedExcessMax) {
          for (let i = 0, p = 0; i < calibPixels; i++, p += 3) {
            const redEx = patch[p] - Math.max(patch[p + 1], patch[p + 2]);
            if (redEx < calibRedExcessMin[i]) calibRedExcessMin[i] = redEx;
            if (redEx > calibRedExcessMax[i]) calibRedExcessMax[i] = redEx;
          }
        }
        calibCount++;
        if (calibCount > 1) maxCalibNoise = Math.max(maxCalibNoise, motion);
        if (calibCount < needed) {
          return { state: "empty", calibrating: true, changed: false, score: 0, motion, blobPixels: 0, redPixels: 0 };
        }
        baseline = new Float32Array(patch.length);
        for (let i = 0; i < patch.length; i++) baseline[i] = baselineAccum[i] / calibCount;
        noiseFloor = Math.min(0.14, maxCalibNoise * 1.45);
        finalizePerPixelCalibrationMasks(baseline);
        baselineAccum = null;
        calibMin = null;
        calibMax = null;
        calibRedExcessMin = null;
        calibRedExcessMax = null;
        return { state: "empty", calibrating: false, changed: false, score: 0, motion, blobPixels: 0, redPixels: 0, maskedPixels: staticRedCount };
      }

      const motion = computeMotion(patch, previous);
      previous = Float32Array.from(patch);

      const side = rgbSideLength(patch.length);
      const analysis = side
        ? analyzeRgbPatch(patch, baseline, side)
        : { score: simplePatchDiff(patch, baseline), redScore: 0, blobPixels: 0, redPixels: 0, holdRedPixels: 0, compMean: 0, occluded: false };

      // Moving hand crossing over the pad -> hold state steady until still!
      if (motion > motionCeiling) {
        candidateState = null;
        candidateSince = 0;
        occupyStreak = 0;
        clearStreak = 0;
        return { state: stableState, calibrating: false, changed: false, score: analysis.score, motion, moving: true, occluded: false, blobPixels: analysis.blobPixels, redPixels: analysis.redPixels, maskedPixels: staticRedCount };
      }

      // Stationary hand/arm/sleeve/card covering the pad -> HOLD current state (never clear an occupied red cube,
      // and never trigger an empty pad while a hand is resting over it)!
      if (analysis.occluded && !onnxOccupied) {
        candidateState = null;
        candidateSince = 0;
        occupyStreak = 0;
        clearStreak = 0;
        return { state: stableState, calibrating: false, changed: false, score: analysis.score, motion, moving: false, occluded: true, blobPixels: analysis.blobPixels, redPixels: analysis.redPixels, maskedPixels: staticRedCount };
      }

      // During active scanning/thinking or immediate post-phase auto-exposure settling, hold occupied state
      // so projector lighting transitions can never trigger a false cube removal!
      if (holdOccupied && stableState === "occupied") {
        candidateState = null;
        candidateSince = 0;
        occupyStreak = 0;
        clearStreak = 0;
        return { state: stableState, calibrating: false, changed: false, score: Math.max(analysis.score, threshold), motion, moving: false, holding: true, blobPixels: analysis.blobPixels, redPixels: analysis.redPixels, maskedPixels: staticRedCount };
      }

      // Two-prototype lock while occupied: compare against BOTH the empty baseline AND the confirmed
      // occupied-cube snapshot. An unchanged cube matches `occupiedSnapshot` even under strong dimming /
      // projector spill, whereas actually removing the cube creates a large localized delta vs `occupiedSnapshot`
      // AND drops back to `baseline`.
      let stillMatchesOccupied = false;
      let occDiffScore = 1;
      if (stableState === "occupied" && occupiedVisual && occupiedSnapshot && occupiedSnapshot.length === patch.length) {
        if (side) {
          const occAnalysis = analyzeRgbPatch(patch, occupiedSnapshot, side, { symmetricChroma: true });
          occDiffScore = occAnalysis.score;
          const nothingChangedFromOccupied = occAnalysis.score < Math.max(0.14, threshold * 0.62)
            && occAnalysis.blobPixels < 8
            && occAnalysis.redPixels < 4;
          const closerToOccupiedThanEmpty = occAnalysis.compMean < analysis.compMean * 0.90
            && occAnalysis.score + 0.05 < analysis.score;
          stillMatchesOccupied = nothingChangedFromOccupied || closerToOccupiedThanEmpty;
        } else {
          occDiffScore = simplePatchDiff(patch, occupiedSnapshot);
          stillMatchesOccupied = occDiffScore < Math.max(0.10, threshold * 0.55) && occDiffScore < analysis.score;
        }
      }

      const score = onnxOccupied ? Math.max(analysis.score, threshold + 0.18) : analysis.score;
      const isOccupied = score >= threshold;
      const clearThreshold = threshold * 0.58;
      const isClear = !onnxOccupied
        && !stillMatchesOccupied
        && score <= clearThreshold
        && analysis.redPixels < 4
        && (analysis.holdRedPixels ?? 0) < 4;

      // Slowly adapt empty baseline ONLY while confirmed empty AND no localized blob is present
      if (stableState === "empty" && isClear && analysis.blobPixels < 6 && analysis.redPixels < 4) {
        for (let i = 0; i < baseline.length; i++) {
          baseline[i] = baseline[i] * (1 - baselineAlpha) + patch[i] * baselineAlpha;
        }
      }

      // Slowly adapt occupied prototype ONLY while confirmed occupied & clearly still showing the cube
      // (so slow camera AE / lighting drift over a long turn keeps the prototype tightly locked!)
      if (
        stableState === "occupied"
        && occupiedVisual
        && occupiedSnapshot
        && occupiedSnapshot.length === patch.length
        && !isClear
        && motion <= motionCeiling * 0.5
        && occDiffScore < 0.16
        && (score >= threshold * 0.78 || analysis.redPixels >= 5 || (analysis.holdRedPixels ?? 0) >= 6)
      ) {
        for (let i = 0; i < occupiedSnapshot.length; i++) {
          occupiedSnapshot[i] = occupiedSnapshot[i] * (1 - occupiedAlpha) + patch[i] * occupiedAlpha;
        }
      }

      let desired = stableState;
      if (stableState === "empty" && isOccupied) desired = "occupied";
      else if (stableState === "occupied" && isClear) desired = "empty";

      if (desired === stableState) {
        candidateState = null;
        candidateSince = 0;
        occupyStreak = 0;
        clearStreak = 0;
        return { state: stableState, calibrating: false, changed: false, score, motion, moving: false, blobPixels: analysis.blobPixels, redPixels: analysis.redPixels, maskedPixels: staticRedCount };
      }

      if (candidateState !== desired) {
        candidateState = desired;
        candidateSince = nowMs;
        occupyStreak = desired === "occupied" ? 1 : 0;
        clearStreak = desired === "empty" ? 1 : 0;
        return { state: stableState, calibrating: false, changed: false, score, motion, moving: false, pending: desired, blobPixels: analysis.blobPixels, redPixels: analysis.redPixels, maskedPixels: staticRedCount };
      }

      if (desired === "occupied") occupyStreak += 1;
      if (desired === "empty") clearStreak += 1;

      const requiredMs = desired === "occupied" ? occupyStableMs : clearStableMs;
      const requiredOccupyFrames = Math.max(1, Math.round(Number(minOccupyFrames) || 1));
      const requiredClearFrames = Math.max(1, Math.round(Number(minClearFrames) || 1));
      const framesSatisfied = desired === "occupied"
        ? occupyStreak >= requiredOccupyFrames
        : clearStreak >= requiredClearFrames;
      if (nowMs - candidateSince >= requiredMs && framesSatisfied) {
        stableState = desired;
        candidateState = null;
        candidateSince = 0;
        occupyStreak = 0;
        clearStreak = 0;
        if (desired === "occupied") {
          occupiedSnapshot = Float32Array.from(patch);
          occupiedVisual = analysis.score >= threshold * 0.65 || analysis.redPixels >= 4 || analysis.blobPixels >= 8;
        } else {
          occupiedSnapshot = null;
          occupiedVisual = false;
        }
        return { state: stableState, calibrating: false, changed: true, score, motion, moving: false, blobPixels: analysis.blobPixels, redPixels: analysis.redPixels, maskedPixels: staticRedCount };
      }

      return { state: stableState, calibrating: false, changed: false, score, motion, moving: false, pending: desired, blobPixels: analysis.blobPixels, redPixels: analysis.redPixels, maskedPixels: staticRedCount };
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

// Compute the EXACT 4 projector-space corners [0..1] of a sub-rectangle as actually rendered
// by runtime-xeno-hud.js (`drawProjectorHud`), which projects the 4 outer HUD corners through
// `remapPoint` and draws all inner HUD panels inside that parallelogram via canvas affine transform.
export function hudRenderedSubRectCorners(hudLayout, subRect, aspect = 16 / 9, remapPoint = null) {
  const outerProj = hudSubRectCorners(hudLayout, null, aspect, remapPoint);
  if (!subRect || outerProj.length < 4) return outerProj;
  const [pTL, pTR, pBR, pBL] = outerProj;
  const vx = ((pTR[0] - pTL[0]) + (pBR[0] - pBL[0])) / 2;
  const vy = ((pTR[1] - pTL[1]) + (pBR[1] - pBL[1])) / 2;
  const ux = ((pBL[0] - pTL[0]) + (pBR[0] - pTR[0])) / 2;
  const uy = ((pBL[1] - pTL[1]) + (pBR[1] - pTR[1])) / 2;
  const pcx = (pTL[0] + pTR[0] + pBR[0] + pBL[0]) / 4;
  const pcy = (pTL[1] + pTR[1] + pBR[1] + pBL[1]) / 4;
  const ox = pcx - (vx + ux) / 2;
  const oy = pcy - (vy + uy) / 2;
  const sx = Number(subRect.x) || 0;
  const sy = Number(subRect.y) || 0;
  const sw = Number(subRect.width) || 1;
  const sh = Number(subRect.height) || 1;
  return [
    [ox + vx * sx + ux * sy, oy + vy * sx + uy * sy],
    [ox + vx * (sx + sw) + ux * sy, oy + vy * (sx + sw) + uy * sy],
    [ox + vx * (sx + sw) + ux * (sy + sh), oy + vy * (sx + sw) + uy * (sy + sh)],
    [ox + vx * sx + ux * (sy + sh), oy + vy * sx + uy * (sy + sh)],
  ];
}

// Expand an oriented camera quad [TL, TR, BR, BL] along its own local axes by `margin` on each side
// (e.g. margin = 1.0 triples width & height, keeping the center fixed).
export function expandOrientedQuad(corners, margin = 1.0) {
  if (!Array.isArray(corners) || corners.length < 4) return null;
  const [tl, tr, br, bl] = corners;
  const cx = (tl[0] + tr[0] + br[0] + bl[0]) / 4;
  const cy = (tl[1] + tr[1] + br[1] + bl[1]) / 4;
  const expand = 1 + margin * 2;
  const vx = (((tr[0] - tl[0]) + (br[0] - bl[0])) / 2) * expand;
  const vy = (((tr[1] - tl[1]) + (br[1] - bl[1])) / 2) * expand;
  const ux = (((bl[0] - tl[0]) + (br[0] - tr[0])) / 2) * expand;
  const uy = (((bl[1] - tl[1]) + (br[1] - tr[1])) / 2) * expand;
  const ox = cx - (vx + ux) / 2;
  const oy = cy - (vy + uy) / 2;
  return [
    [ox, oy],
    [ox + vx, oy + vy],
    [ox + vx + ux, oy + vy + uy],
    [ox + ux, oy + uy],
  ];
}

export function shiftCameraQuad(corners, offset) {
  if (!Array.isArray(corners) || corners.length < 4) return corners;
  if (!Array.isArray(offset) || offset.length < 2) return corners;
  const dx = Number(offset[0]) || 0;
  const dy = Number(offset[1]) || 0;
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return corners;
  return corners.map(([x, y]) => [
    Math.min(0.999, Math.max(0.001, x + dx)),
    Math.min(0.999, Math.max(0.001, y + dy)),
  ]);
}

// Pure, Node-testable active beacon Trigger Pad ROI locker.
// Compares a `litRgb` search patch (projected #ffffff maximum-lumen white or #00f0ff cyan well)
// against `darkRgb` (#000000 well) sampled across `searchCamCorners` (typically 96x96 around the
// geometrically predicted Trigger Pad) to locate the exact physical camera coordinates of the
// projected drop well — compensating for camera auto-exposure shifts and ignoring out-of-frame
// edge pixels so bright white tables AND dark wood tables lock pixel-exact!
export function detectCyanCalibrationQuad(
  litRgb,
  darkRgb,
  patchW,
  patchH,
  searchCamCorners,
  geoCamCorners = null,
  { camAspect = 16 / 9 } = {},
) {
  const expectedLen = patchW * patchH * 3;
  if (
    !litRgb || !darkRgb
    || litRgb.length !== expectedLen || darkRgb.length !== expectedLen
    || !Array.isArray(searchCamCorners) || searchCamCorners.length < 4
    || patchW < 16 || patchH < 16
  ) {
    return null;
  }

  const totalPx = patchW * patchH;
  // 1. Estimate global camera auto-exposure shift (bgR, bgG, bgB) from the median delta of
  //    in-frame pixels (the pad well covers only ~7-15% of the expanded search patch, so the
  //    median delta accurately tracks any AE brightness dip caused by the lit beacon!).
  const histR = new Int32Array(511);
  const histG = new Int32Array(511);
  const histB = new Int32Array(511);
  const validMask = new Uint8Array(totalPx);
  let validCount = 0;
  for (let i = 0, p = 0; i < totalPx; i++, p += 3) {
    const lR = litRgb[p], lG = litRgb[p + 1], lB = litRgb[p + 2];
    const dR0 = darkRgb[p], dG0 = darkRgb[p + 1], dB0 = darkRgb[p + 2];
    // Skip transparent/black out-of-frame pixels when search box extends past camera edge
    if (lR + lG + lB === 0 && dR0 + dG0 + dB0 === 0) continue;
    validMask[i] = 1;
    validCount++;
    histR[(lR - dR0) + 255]++;
    histG[(lG - dG0) + 255]++;
    histB[(lB - dB0) + 255]++;
  }
  if (validCount < Math.max(64, totalPx * 0.15)) return null;

  const medianFromHist = (hist, n) => {
    const half = n >> 1;
    let acc = 0;
    for (let k = 0; k < 511; k++) {
      acc += hist[k];
      if (acc >= half) return k - 255;
    }
    return 0;
  };
  const bgR = medianFromHist(histR, validCount);
  const bgG = medianFromHist(histG, validCount);
  const bgB = medianFromHist(histB, validCount);

  // 2. Score AE-compensated positive illumination gain per pixel (supports both #ffffff white
  //    and #00f0ff cyan beacons, even on bright white tables where G/B saturate near 255!).
  const scores = new Float32Array(totalPx);
  const posScores = [];
  let maxScore = 0;
  for (let i = 0, p = 0; i < totalPx; i++, p += 3) {
    if (!validMask[i]) continue;
    const cR = (litRgb[p] - darkRgb[p]) - bgR;
    const cG = (litRgb[p + 1] - darkRgb[p + 1]) - bgG;
    const cB = (litRgb[p + 2] - darkRgb[p + 2]) - bgB;
    const posR = Math.max(0, cR);
    const posG = Math.max(0, cG);
    const posB = Math.max(0, cB);
    const peakCh = Math.max(posR, posG, posB);
    if (peakCh < 12) continue;
    const risingCh = (cR > 7 ? 1 : 0) + (cG > 7 ? 1 : 0) + (cB > 7 ? 1 : 0);
    if (risingCh < 2 && peakCh < 22) continue;
    const lumaBoost = (posR + posG + posB) / 3;
    const cyanBoost = (cG > 10 && cB > 10)
      ? (cG + cB) * 0.5 - Math.max(0, cR - 22) * 0.35
      : 0;
    // Allow clipped bright-white tables where R has +45 headroom while G/B clip at +20..+30
    const score = Math.max(lumaBoost, cyanBoost, peakCh * 0.65);
    if (score > 0) {
      scores[i] = score;
      posScores.push(score);
      if (score > maxScore) maxScore = score;
    }
  }
  if (posScores.length < 24) return null;
  posScores.sort((a, b) => a - b);
  // Use 95th percentile of positive scores as robust peak so 2px bright corner-bracket color
  // transitions never push the segmentation threshold above the flat white interior!
  const robustPeak = posScores[Math.min(posScores.length - 1, Math.floor(posScores.length * 0.95))];
  if (robustPeak < 14) return null;

  const threshold = Math.max(10, robustPeak * 0.48);
  const visited = new Uint8Array(totalPx);
  const queue = new Int32Array(totalPx);
  let bestPixels = null;
  let bestScoreSum = 0;

  for (let i = 0; i < totalPx; i++) {
    if (visited[i] || scores[i] < threshold) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    visited[i] = 1;
    const comp = [];
    let scoreSum = 0;
    while (head < tail) {
      const cur = queue[head++];
      comp.push(cur);
      scoreSum += scores[cur];
      const x = cur % patchW;
      const y = (cur - x) / patchW;
      if (x > 0 && !visited[cur - 1] && scores[cur - 1] >= threshold) {
        visited[cur - 1] = 1;
        queue[tail++] = cur - 1;
      }
      if (x + 1 < patchW && !visited[cur + 1] && scores[cur + 1] >= threshold) {
        visited[cur + 1] = 1;
        queue[tail++] = cur + 1;
      }
      if (y > 0 && !visited[cur - patchW] && scores[cur - patchW] >= threshold) {
        visited[cur - patchW] = 1;
        queue[tail++] = cur - patchW;
      }
      if (y + 1 < patchH && !visited[cur + patchW] && scores[cur + patchW] >= threshold) {
        visited[cur + patchW] = 1;
        queue[tail++] = cur + patchW;
      }
    }
    if (scoreSum > bestScoreSum) {
      bestScoreSum = scoreSum;
      bestPixels = comp;
    }
  }

  if (!bestPixels) return null;
  const areaFrac = bestPixels.length / totalPx;
  if (areaFrac < 0.015 || areaFrac > 0.65) return null;

  const [tl, tr, br, bl] = searchCamCorners;
  const vx = ((tr[0] - tl[0]) + (br[0] - bl[0])) / 2;
  const vy = ((tr[1] - tl[1]) + (br[1] - bl[1])) / 2;
  const ux = ((bl[0] - tl[0]) + (br[0] - tr[0])) / 2;
  const uy = ((bl[1] - tl[1]) + (br[1] - tr[1])) / 2;
  const cx = (tl[0] + tr[0] + br[0] + bl[0]) / 4;
  const cy = (tl[1] + tr[1] + br[1] + bl[1]) / 4;
  const ox = cx - (vx + ux) / 2;
  const oy = cy - (vy + uy) / 2;
  const mapUv = (u, v) => [ox + vx * u + ux * v, oy + vy * u + uy * v];

  // 3. Fit the EXACT 4 physical corners directly in true metric camera space!
  //    Mapping the blob's boundary pixels out of the sheared searchCamCorners UV frame first
  //    eliminates 100% of perspective/homography shear inherited from extrapolated geoCamCorners!
  const inBlob = new Uint8Array(totalPx);
  for (let k = 0; k < bestPixels.length; k++) inBlob[bestPixels[k]] = 1;
  const bndCam = [];
  for (let k = 0; k < bestPixels.length; k++) {
    const idx = bestPixels[k];
    const x = idx % patchW;
    const y = (idx - x) / patchW;
    if (
      x === 0 || x === patchW - 1 || y === 0 || y === patchH - 1
      || !inBlob[idx - 1] || !inBlob[idx + 1]
      || !inBlob[idx - patchW] || !inBlob[idx + patchW]
    ) {
      bndCam.push(mapUv((x + 0.5) / patchW, (y + 0.5) / patchH));
    }
  }
  if (bndCam.length < 12) return null;

  const AR = Number.isFinite(camAspect) && camAspect > 0.2 ? camAspect : 16 / 9;
  const mPts = bndCam.map(([x, y]) => [x * AR, y]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo = [];
  const hi = [];
  for (let i = 0; i < mPts.length; i++) {
    const p = mPts[i];
    while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop();
    lo.push(p);
  }
  for (let i = mPts.length - 1; i >= 0; i--) {
    const p = mPts[i];
    while (hi.length >= 2 && cross(hi[hi.length - 2], hi[hi.length - 1], p) <= 0) hi.pop();
    hi.push(p);
  }
  lo.pop();
  hi.pop();
  const hull = lo.concat(hi);
  if (hull.length < 4) return null;

  // Minimum-area enclosing rectangle (rotating calipers) in metric camera space
  let bestArea = Infinity;
  let bestRectM = null;
  let bestRectW = 0;
  let bestRectH = 0;
  for (let i = 0; i < hull.length; i++) {
    const p1 = hull[i];
    const p2 = hull[(i + 1) % hull.length];
    const ex = p2[0] - p1[0];
    const ey = p2[1] - p1[1];
    const len = Math.hypot(ex, ey);
    if (len < 1e-9) continue;
    const ax = ex / len;
    const ay = ey / len;
    const bx = -ay;
    const by = ax;
    let minA = Infinity, maxA = -Infinity, minB = Infinity, maxB = -Infinity;
    for (let j = 0; j < hull.length; j++) {
      const q = hull[j];
      const pa = q[0] * ax + q[1] * ay;
      const pb = q[0] * bx + q[1] * by;
      if (pa < minA) minA = pa;
      if (pa > maxA) maxA = pa;
      if (pb < minB) minB = pb;
      if (pb > maxB) maxB = pb;
    }
    const rw = maxA - minA;
    const rh = maxB - minB;
    const area = rw * rh;
    if (area < bestArea) {
      bestArea = area;
      bestRectW = rw;
      bestRectH = rh;
      bestRectM = [
        [minA * ax + minB * bx, minA * ay + minB * by],
        [maxA * ax + minB * bx, maxA * ay + minB * by],
        [maxA * ax + maxB * bx, maxA * ay + maxB * by],
        [minA * ax + maxB * bx, minA * ay + maxB * by],
      ];
    }
  }
  if (!bestRectM || !(bestRectW > 1e-4 && bestRectH > 1e-4)) return null;
  const rectAspect = bestRectW / bestRectH;
  if (rectAspect < 0.35 || rectAspect > 2.85) return null;

  // Validate solid rectangular fill against the pixel area in metric space
  const searchAreaM = Math.abs((vx * AR) * uy - vy * (ux * AR));
  const blobAreaM = areaFrac * searchAreaM;
  const fillRatio = blobAreaM / Math.max(1e-9, bestArea);
  if (fillRatio < 0.42) return null;

  // Refine into an EXACT 4-edge perspective quadrilateral by fitting independent straight lines
  // to the interior 72% of each of the 4 boundary sides and intersecting adjacent sides!
  const sidePts = [[], [], [], []];
  for (let i = 0; i < mPts.length; i++) {
    const p = mPts[i];
    let bestE = -1;
    let bestD = Infinity;
    let bestT = 0;
    for (let e = 0; e < 4; e++) {
      const a = bestRectM[e];
      const b = bestRectM[(e + 1) % 4];
      const ex = b[0] - a[0];
      const ey = b[1] - a[1];
      const l2 = ex * ex + ey * ey;
      const t = ((p[0] - a[0]) * ex + (p[1] - a[1]) * ey) / Math.max(1e-12, l2);
      const dist = Math.hypot(p[0] - (a[0] + t * ex), p[1] - (a[1] + t * ey));
      if (dist < bestD) {
        bestD = dist;
        bestE = e;
        bestT = t;
      }
    }
    if (bestE >= 0 && bestT >= 0.14 && bestT <= 0.86) sidePts[bestE].push(p);
  }
  const fitEdgeLine = (pts, fallbackA, fallbackB) => {
    if (pts.length < 4) {
      const dx = fallbackB[0] - fallbackA[0];
      const dy = fallbackB[1] - fallbackA[1];
      const L = Math.max(1e-9, Math.hypot(dx, dy));
      const a = -dy / L;
      const b = dx / L;
      return [a, b, -(a * fallbackA[0] + b * fallbackA[1])];
    }
    let mx = 0, my = 0;
    for (let i = 0; i < pts.length; i++) { mx += pts[i][0]; my += pts[i][1]; }
    mx /= pts.length;
    my /= pts.length;
    let sxx = 0, sxy = 0, syy = 0;
    for (let i = 0; i < pts.length; i++) {
      const dx = pts[i][0] - mx;
      const dy = pts[i][1] - my;
      sxx += dx * dx;
      sxy += dx * dy;
      syy += dy * dy;
    }
    const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    const a = -Math.sin(theta);
    const b = Math.cos(theta);
    return [a, b, -(a * mx + b * my)];
  };
  const intersectLines = (L1, L2) => {
    const det = L1[0] * L2[1] - L2[0] * L1[1];
    if (!Number.isFinite(det) || Math.abs(det) < 1e-10) return null;
    return [(L1[1] * L2[2] - L2[1] * L1[2]) / det, (L1[2] * L2[0] - L2[2] * L1[0]) / det];
  };
  const polyArea = (pts) => {
    let s = 0;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      s += a[0] * b[1] - b[0] * a[1];
    }
    return Math.abs(s) * 0.5;
  };

  let fittedM = bestRectM;
  if (sidePts.every(s => s.length >= 4)) {
    const lines = [0, 1, 2, 3].map(e => fitEdgeLine(sidePts[e], bestRectM[e], bestRectM[(e + 1) % 4]));
    const cand = [0, 1, 2, 3].map(e => intersectLines(lines[(e + 3) % 4], lines[e]));
    if (cand.every(p => p && Number.isFinite(p[0]) && Number.isFinite(p[1]))) {
      const candArea = polyArea(cand);
      if (candArea > bestArea * 0.60 && candArea < bestArea * 1.40) {
        fittedM = cand;
      }
    }
  }

  // Convert back to normalized camera coords & order [TL, TR, BR, BL] matching geoCamCorners orientation
  const rawCam = fittedM.map(([mx, my]) => [mx / AR, my]);
  let signed2 = 0;
  for (let i = 0; i < 4; i++) {
    const a = rawCam[i];
    const b = rawCam[(i + 1) % 4];
    signed2 += (b[0] - a[0]) * (b[1] + a[1]);
  }
  const cw = signed2 < 0 ? rawCam : [rawCam[0], rawCam[3], rawCam[2], rawCam[1]];
  let camCorners = cw;
  if (Array.isArray(geoCamCorners) && geoCamCorners.length >= 4) {
    const rCx = cw.reduce((s, p) => s + p[0], 0) / 4;
    const rCy = cw.reduce((s, p) => s + p[1], 0) / 4;
    const gCx = geoCamCorners.reduce((s, p) => s + p[0], 0) / 4;
    const gCy = geoCamCorners.reduce((s, p) => s + p[1], 0) / 4;
    let bestRot = 0;
    let bestDot = -Infinity;
    for (let rot = 0; rot < 4; rot++) {
      let dotSum = 0;
      for (let k = 0; k < 4; k++) {
        const g = geoCamCorners[k];
        const r = cw[(k + rot) % 4];
        const gx = g[0] - gCx, gy = g[1] - gCy;
        const rx = r[0] - rCx, ry = r[1] - rCy;
        dotSum += (gx * rx + gy * ry) / Math.max(1e-9, Math.hypot(gx, gy) * Math.hypot(rx, ry));
      }
      if (dotSum > bestDot) {
        bestDot = dotSum;
        bestRot = rot;
      }
    }
    camCorners = [0, 1, 2, 3].map(k => cw[(k + bestRot) % 4]);
  }

  let offset = [0, 0];
  if (Array.isArray(geoCamCorners) && geoCamCorners.length >= 4) {
    const gCx = geoCamCorners.reduce((s, p) => s + p[0], 0) / 4;
    const gCy = geoCamCorners.reduce((s, p) => s + p[1], 0) / 4;
    const lCx = camCorners.reduce((s, p) => s + p[0], 0) / 4;
    const lCy = camCorners.reduce((s, p) => s + p[1], 0) / 4;
    offset = [lCx - gCx, lCy - gCy];
  }

  return {
    camCorners,
    offset,
    peakCyan: Math.round(robustPeak),
    areaFrac: Math.round(areaFrac * 1000) / 1000,
    confidence: Math.min(1, robustPeak / 50),
  };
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

// Fit a general 3x3 2D projective homography [h0..h7, 1] mapping (srcX, srcY) -> (dstX, dstY).
export function fitHomography2D(pairs) {
  if (!Array.isArray(pairs) || pairs.length < 4) return null;
  const ATA = Array.from({ length: 8 }, () => new Array(8).fill(0));
  const ATb = new Array(8).fill(0);
  const addEq = (row, rhs) => {
    for (let i = 0; i < 8; i++) {
      ATb[i] += row[i] * rhs;
      for (let j = 0; j < 8; j++) ATA[i][j] += row[i] * row[j];
    }
  };
  let valid = 0;
  for (const p of pairs) {
    if (!p) continue;
    const { srcX, srcY, dstX, dstY } = p;
    if (![srcX, srcY, dstX, dstY].every(Number.isFinite)) continue;
    addEq([srcX, srcY, 1, 0, 0, 0, -srcX * dstX, -srcY * dstX], dstX);
    addEq([0, 0, 0, srcX, srcY, 1, -srcX * dstY, -srcY * dstY], dstY);
    valid++;
  }
  if (valid < 4) return null;
  const h = solveLinear8(ATA, ATb);
  if (!h || !h.every(Number.isFinite)) return null;
  return [...h, 1];
}

// Build compact 3x3 camera->projector and camera->board homographies from the active
// calibration surface and/or OpenCV board registration so the server & /output/ can project
// dynamic off-board camera coordinates (player boards, tabletop changes) with zero extra setup.
export function buildCameraProjectionHomographies({
  surface = null,
  gridRemap = null,
  registration = null,
  camWidth = 1,
  camHeight = 1,
  boardAspect = 16 / 9,
} = {}) {
  let camToProjH = null;
  let camToBoardH = null;
  let boardCamQuad = null;

  // 1. Camera -> Projector directly from calibrated surface mesh triangles (exact across the table!)
  if (Array.isArray(surface) && surface.length) {
    const seen = new Set();
    const pairs = [];
    for (const tri of surface) {
      if (!Array.isArray(tri)) continue;
      for (const v of tri) {
        if (!Array.isArray(v) || v.length < 4) continue;
        const [cx, cy, px, py] = v;
        if (![cx, cy, px, py].every(Number.isFinite)) continue;
        const key = `${cx.toFixed(5)},${cy.toFixed(5)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        pairs.push({ srcX: cx, srcY: cy, dstX: px, dstY: py });
      }
    }
    camToProjH = fitHomography2D(pairs);
  }

  // 2. Camera -> Board directly from OpenCV board registration (9 samples across [0..1]^2)
  if (registration?.at && camWidth > 0 && camHeight > 0) {
    const boardPairs = [];
    const projPairs = [];
    const gridPts = [0, 0.5, 1];
    for (const u of gridPts) {
      for (const v of gridPts) {
        const pt = registration.at({ x: u, y: v });
        if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
        const cx = pt.x / camWidth;
        const cy = pt.y / camHeight;
        boardPairs.push({ srcX: cx, srcY: cy, dstX: u, dstY: v });
        if (!camToProjH && typeof gridRemap === "function") {
          const pp = gridRemap(u, v);
          if (pp && Number.isFinite(pp.x) && Number.isFinite(pp.y)) {
            projPairs.push({ srcX: cx, srcY: cy, dstX: pp.x, dstY: pp.y });
          }
        }
      }
    }
    camToBoardH = fitHomography2D(boardPairs);
    if (!camToProjH && projPairs.length >= 4) {
      camToProjH = fitHomography2D(projPairs);
    }
    const corners = [[0, 0], [1, 0], [1, 1], [0, 1]].map(([u, v]) => {
      const pt = registration.at({ x: u, y: v });
      return pt && Number.isFinite(pt.x) && Number.isFinite(pt.y) ? [pt.x / camWidth, pt.y / camHeight] : null;
    });
    if (corners.every(Boolean)) boardCamQuad = corners;
  }

  // 3. Fallback Camera -> Board via calibrated surface + inverse gridRemap
  if (!camToBoardH && Array.isArray(surface) && surface.length && typeof gridRemap === "function") {
    const seen = new Set();
    const pairs = [];
    for (const tri of surface) {
      if (!Array.isArray(tri)) continue;
      for (const v of tri) {
        if (!Array.isArray(v) || v.length < 4) continue;
        const [cx, cy, px, py] = v;
        if (![cx, cy, px, py].every(Number.isFinite)) continue;
        const key = `${cx.toFixed(5)},${cy.toFixed(5)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const bp = boardPointAtProjection(gridRemap, [px, py]);
        if (bp && Number.isFinite(bp[0]) && Number.isFinite(bp[1])) {
          pairs.push({ srcX: cx, srcY: cy, dstX: bp[0], dstY: bp[1] });
        }
      }
    }
    camToBoardH = fitHomography2D(pairs);
  }

  // 4. Fallback boardCamQuad from gridRemap + mapProjectorRectToCamera
  if (!boardCamQuad && typeof gridRemap === "function") {
    const projBoardCorners = [[0, 0], [1, 0], [1, 1], [0, 1]].map(([u, v]) => {
      const p = gridRemap(u, v);
      return [p.x, p.y];
    });
    const mapped = mapProjectorRectToCamera(projBoardCorners, {
      surface,
      gridRemap,
      registration,
      camWidth,
      camHeight,
    });
    if (mapped && mapped.length === 4) boardCamQuad = mapped;
  }

  if (!camToProjH && !camToBoardH) return null;
  return {
    camToProjH,
    camToBoardH,
    boardCamQuad,
    boardAspect: Number.isFinite(boardAspect) && boardAspect > 0.1 ? boardAspect : 16 / 9,
  };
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

  const boardId = board?.boardId || board?.id || null;
  const virtualNodes = getVirtualSurfaceNodes(boardId);
  const virtualZones = virtualNodes
    ? Object.values(virtualNodes).map(node => {
        const p = registration.at({ x: node.center[0], y: node.center[1] });
        const edge = registration.at({ x: node.center[0] + node.radius * 1.45, y: node.center[1] });
        const cx = p.x / frameWidth;
        const cy = p.y / frameHeight;
        const rNorm = Math.max(0.028, Math.hypot((edge.x - p.x) / frameWidth, (edge.y - p.y) / frameHeight));
        return { id: node.id, cx, cy, rNorm };
      })
    : [];

  for (const item of detections.objects) {
    // Small ~25mm coiled Larva miniatures often score 0.36..0.44 in 4K overhead frames;
    // keep 0.45 for larger classes while catching real Larvae cleanly.
    const minConf = item.kind === "larva" ? 0.36 : 0.45;
    if ((item.confidence ?? 0) < minConf) continue;
    const pt = { x: item.anchor[0], y: item.anchor[1] };
    const hit = zones.find(z => (item.kind === "noise" || item.kind === "door" ? z.corridor : !z.corridor) && contains(z.polygon, pt))
      ?? zones.find(z => contains(z.polygon, pt));
    if (hit) {
      if (hit.roomNum) {
        byRoom[hit.roomNum] ??= {};
        byRoom[hit.roomNum][item.kind] = (byRoom[hit.roomNum][item.kind] ?? 0) + 1;
      } else if (hit.corridor) {
        byCorridor[hit.name] ??= {};
        byCorridor[hit.name][item.kind] = (byCorridor[hit.name][item.kind] ?? 0) + 1;
      }
      continue;
    }
    if (virtualZones.length && item.kind !== "noise" && item.kind !== "door") {
      let bestV = null;
      let bestDist = Infinity;
      for (const vz of virtualZones) {
        const d = Math.hypot(pt.x - vz.cx, pt.y - vz.cy);
        if (d <= vz.rNorm && d < bestDist) {
          bestDist = d;
          bestV = vz;
        }
      }
      if (bestV) {
        byRoom[bestV.id] ??= {};
        byRoom[bestV.id][item.kind] = (byRoom[bestV.id][item.kind] ?? 0) + 1;
      }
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
// `camCorners` already represents `getXenoTriggerWellSubRect` (inner #000000 drop well), so a gentle -0.06
// margin trims only sub-pixel homography bleed from the static corner ticks without cutting off off-center cubes.
export function sampleCameraPatchFromBitmap(bitmap, camCorners, sampleSize = 48, { margin = -0.06 } = {}) {
  if (!bitmap || !camCorners || camCorners.length < 4) return null;
  const pts = camCorners.map(([nx, ny]) => [nx * bitmap.width, ny * bitmap.height]);
  const w = Math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]);
  const h = Math.hypot(pts[3][0] - pts[0][0], pts[3][1] - pts[0][1]);
  if (w < 8 || h < 8) return null;
  const canvas = typeof OffscreenCanvas !== "undefined"
    ? new OffscreenCanvas(sampleSize, sampleSize)
    : Object.assign(document.createElement("canvas"), { width: sampleSize, height: sampleSize });
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const ok = drawOrientedCameraQuad(ctx, bitmap, camCorners, 0, 0, sampleSize, sampleSize, { margin });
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

// Render an annotated full-table snapshot at FULL native camera resolution (uncropped so visible
// player character boards around the game board remain razor-sharp!) with crisp room numbers (001..027).
export async function buildAnnotatedBoardJpeg(
  bitmap,
  board,
  registration,
  { maxWidth = 0, regWidth = null, regHeight = null } = {},
) {
  if (!bitmap) return null;
  const scale = maxWidth > 0 ? Math.min(1, maxWidth / bitmap.width) : 1;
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
    const fontSize = Math.max(12, Math.round(width * 0.0085));
    const badgeLineW = Math.max(1, Math.round(width / 1600));
    const roomBw = Math.round(fontSize * 2.35);
    const roomBh = Math.round(fontSize * 1.38);
    ctx.font = `bold ${fontSize}px monospace`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (const room of board.roomCatalog) {
      const roomNum = normalizeRoomNumber(room.name);
      if (!roomNum || !/^\d{3}$/.test(room.name) || !room.polygon?.length) continue;
      const pts = room.polygon.map(([x, y]) => registration.at({ x, y }));
      const cx = (pts.reduce((s, p) => s + p.x, 0) / pts.length) * regScaleX;
      const cy = (pts.reduce((s, p) => s + p.y, 0) / pts.length) * regScaleY;
      ctx.fillStyle = "rgba(0, 0, 0, 0.74)";
      ctx.fillRect(cx - roomBw / 2, cy - roomBh / 2, roomBw, roomBh);
      ctx.strokeStyle = "rgba(0, 235, 255, 0.85)";
      ctx.lineWidth = badgeLineW;
      ctx.strokeRect(cx - roomBw / 2, cy - roomBh / 2, roomBw, roomBh);
      ctx.fillStyle = "#5ef2ff";
      ctx.fillText(roomNum, cx, cy + 0.5);
    }
    // Also label Mars Surface Crossroads & Bunker on Lockdown Side B in the AI camera snapshot ONLY
    const vNodes = getVirtualSurfaceNodes(board?.boardId || board?.id);
    if (vNodes) {
      for (const node of Object.values(vNodes)) {
        const p = registration.at({ x: node.center[0], y: node.center[1] });
        const cx = p.x * regScaleX;
        const cy = p.y * regScaleY;
        const tag = node.shortTag || node.id;
        const bw = Math.max(Math.round(fontSize * 2.8), Math.round(ctx.measureText(tag).width + fontSize * 0.7));
        const bh = roomBh;
        ctx.fillStyle = "rgba(0, 0, 0, 0.78)";
        ctx.fillRect(cx - bw / 2, cy - bh / 2, bw, bh);
        ctx.strokeStyle = "rgba(255, 175, 65, 0.9)";
        ctx.lineWidth = badgeLineW * 1.2;
        ctx.strokeRect(cx - bw / 2, cy - bh / 2, bw, bh);
        ctx.fillStyle = "#ffc966";
        ctx.fillText(tag, cx, cy + 0.5);
      }
    }
  }
  return canvas.toDataURL("image/jpeg", 0.90);
}

// Select the most critical rooms for high-resolution 4K close-up inspection (pure & Node-testable).
// Prioritizes rooms with detected characters, aliens, larvae, or corpses so the VLM gets 5x-8x
// sharper pixels on every miniature's colored base ring, slumped grey 3D corpse (no ring),
// injury cubes, and tiny coiled Larvae.
export function selectCloseUpRoomIds(boardObservation, { maxRooms = 8, extraRoomIds = [] } = {}) {
  const scored = new Map();
  const byRoom = boardObservation?.byRoom ?? {};
  for (const [rawRoom, counts] of Object.entries(byRoom)) {
    const room = normalizeRoomNumber(rawRoom);
    if (!room || !counts || typeof counts !== "object") continue;
    const chars = Number(counts.character) || 0;
    const aliens = Number(counts.alien) || 0;
    const larvae = Number(counts.larva) || 0;
    const corpses = Number(counts.corpse) || 0;
    const xenoCorpses = Number(counts["xeno-corpse"]) || 0;
    const score = (chars > 0 ? 40 + chars * 12 : 0)
      + (aliens > 0 ? 36 + aliens * 10 : 0)
      + (larvae > 0 ? 34 + larvae * 10 : 0)
      + (corpses > 0 ? 28 + corpses * 6 : 0)
      + (xenoCorpses > 0 ? 12 : 0);
    if (score > 0) scored.set(room, score);
  }
  for (const rawExtra of Array.isArray(extraRoomIds) ? extraRoomIds : []) {
    const room = normalizeRoomNumber(rawExtra);
    if (room && !scored.has(room)) scored.set(room, 18);
  }
  return [...scored.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, Math.max(1, Math.min(12, Number(maxRooms) || 8)))
    .map(([room]) => room);
}

// Compute 2D convex hull of [x, y] points using Andrew's monotone chain (CCW order).
function convexHull2D(points) {
  if (!Array.isArray(points) || points.length < 3) return points || [];
  const pts = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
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

function pointInConvexPolygon(pt, poly, margin = 0) {
  if (!poly || poly.length < 3) return true;
  const [px, py] = pt;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const ex = b[0] - a[0];
    const ey = b[1] - a[1];
    const len = Math.hypot(ex, ey) || 1;
    // Signed distance inside CCW polygon (positive = inside)
    const signedDist = (ex * (py - a[1]) - ey * (px - a[0])) / len;
    if (signedDist < -margin) return false;
  }
  return true;
}

// Detect off-board player Character Boards anywhere in the 360-degree perimeter around
// the registered game board (rectangular, square, oval, or round tables) at ANY continuous
// orientation angle (-180..+180 deg) and ANY camera rotation.
// Pipeline:
//   1. Derive physical scale (cm -> isotropic coords) directly from boardQuad (84x56 cm).
//   2. Estimate dominant tabletop color from smooth off-board pixels and flood-fill outward
//      from boardQuad to compute the convex tabletop hull (works on round & rectangular tables
//      and eliminates off-table floor, clothes, chairs, and game boxes).
//   3. Extract connected foreground blobs inside the tabletop hull, rejecting small single
//      cards (<110 cm^2 vs ~216 cm^2 Character Boards), and fit each blob's continuous angle
//      via PCA principal axis + oriented 18x12 cm rectangle refinement.
//   4. Disambiguate theta vs theta+180 deg via board-inward radial normal (top name banner
//      faces the main game board), yielding exact continuous rotationDeg for upright cropping.
export function detectOffBoardPlayerBoardCrops(currRgb, gridW, gridH, {
  boardQuad = null,
  hudQuad = null,
  maxBoards = 6,
  aspect = null,
} = {}) {
  const expectedLen = gridW * gridH * 3;
  if (!currRgb || currRgb.length !== expectedLen || gridW < 16 || gridH < 12) return [];

  const isoAspect = (Number.isFinite(aspect) && aspect > 0.2 && aspect < 5)
    ? aspect
    : (gridW / gridH);

  let bCxIso = 0.5 * isoAspect;
  let bCyIso = 0.48;
  let cmIso = 0.0117;
  let boardIsoPts = null;
  if (Array.isArray(boardQuad) && boardQuad.length >= 4) {
    boardIsoPts = boardQuad.slice(0, 4).map(([nx, ny]) => [nx * isoAspect, ny]);
    bCxIso = boardIsoPts.reduce((s, p) => s + p[0], 0) / 4;
    bCyIso = boardIsoPts.reduce((s, p) => s + p[1], 0) / 4;
    const e01 = Math.hypot(boardIsoPts[1][0] - boardIsoPts[0][0], boardIsoPts[1][1] - boardIsoPts[0][1]);
    const e23 = Math.hypot(boardIsoPts[2][0] - boardIsoPts[3][0], boardIsoPts[2][1] - boardIsoPts[3][1]);
    const e03 = Math.hypot(boardIsoPts[3][0] - boardIsoPts[0][0], boardIsoPts[3][1] - boardIsoPts[0][1]);
    const e12 = Math.hypot(boardIsoPts[2][0] - boardIsoPts[1][0], boardIsoPts[2][1] - boardIsoPts[1][1]);
    const wAvg = (e01 + e23) / 2;
    const hAvg = (e03 + e12) / 2;
    const boardLong = Math.max(wAvg, hAvg);
    const boardShort = Math.min(wAvg, hAvg);
    if (boardLong > 0.15 && boardShort > 0.1) {
      // Nemesis main board is ~84x56 cm; Character Boards are ~18.0x12.0 cm (~1.50:1)
      cmIso = ((boardLong / 84) + (boardShort / 56)) / 2;
    }
  }
  const coreW = Math.max(0.10, Math.min(0.36, cmIso * 18.0));
  const coreH = Math.max(0.068, Math.min(0.25, cmIso * 12.0));
  const cellW = isoAspect / gridW;
  const cellH = 1 / gridH;
  const cellAreaCm2 = (cellW * cellH) / (cmIso * cmIso);

  const expBoard = Array.isArray(boardQuad) ? expandCameraQuad(boardQuad, 0.015) : null;
  const expHud = Array.isArray(hudQuad) ? expandCameraQuad(hudQuad, 0.03) : null;

  // 1. Precompute masks, luma, and 3x3 Sobel gradients
  const pxCount = gridW * gridH;
  const pxBlocked = new Uint8Array(pxCount);
  const pxGlare = new Uint8Array(pxCount);
  const pxLuma = new Uint8Array(pxCount);
  const pxSobelX = new Float32Array(pxCount);
  const pxSobelY = new Float32Array(pxCount);
  const pxGmag = new Float32Array(pxCount);

  for (let y = 0; y < gridH; y++) {
    const ny = (y + 0.5) / gridH;
    for (let x = 0; x < gridW; x++) {
      const idx = y * gridW + x;
      const nx = (x + 0.5) / gridW;
      const p = idx * 3;
      const r = currRgb[p], g = currRgb[p + 1], b = currRgb[p + 2];
      const luma = (r * 77 + g * 150 + b * 29) >> 8;
      pxLuma[idx] = luma;
      const inBoard = Boolean(expBoard && pointInQuad([nx, ny], expBoard));
      const inHud = Boolean(expHud && pointInQuad([nx, ny], expHud));
      if (inBoard || inHud) {
        pxBlocked[idx] = 1;
        continue;
      }
      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      if ((b >= 218 && (b - r) >= 16) || (luma >= 228 && maxC >= 244 && (maxC - minC) >= 15)) {
        pxGlare[idx] = 1;
      }
    }
  }

  for (let y = 0; y < gridH; y++) {
    const ym = Math.max(0, y - 1);
    const yp = Math.min(gridH - 1, y + 1);
    for (let x = 0; x < gridW; x++) {
      const idx = y * gridW + x;
      const xm = Math.max(0, x - 1);
      const xp = Math.min(gridW - 1, x + 1);
      const l00 = pxLuma[ym * gridW + xm], l01 = pxLuma[ym * gridW + x], l02 = pxLuma[ym * gridW + xp];
      const l10 = pxLuma[y * gridW + xm],                                 l12 = pxLuma[y * gridW + xp];
      const l20 = pxLuma[yp * gridW + xm], l21 = pxLuma[yp * gridW + x], l22 = pxLuma[yp * gridW + xp];
      const gx = (-l00 + l02 - 2 * l10 + 2 * l12 - l20 + l22) * 0.25;
      const gy = (-l00 - 2 * l01 - l02 + l20 + 2 * l21 + l22) * 0.25;
      pxSobelX[idx] = gx;
      pxSobelY[idx] = gy;
      pxGmag[idx] = Math.hypot(gx, gy);
    }
  }

  // 2. Estimate dominant tabletop color from smooth pixels in the off-board annulus around boardQuad
  const annulusPad = Math.max(0.28, coreW * 1.45);
  const binCounts = new Int32Array(8 * 8 * 8);
  const binR = new Float64Array(8 * 8 * 8);
  const binG = new Float64Array(8 * 8 * 8);
  const binB = new Float64Array(8 * 8 * 8);
  let smoothTotal = 0;

  // Compute distance of each pixel to boardQuad bounding region (in isotropic coords)
  let bMinIx = bCxIso - 0.45, bMaxIx = bCxIso + 0.45, bMinIy = bCyIso - 0.30, bMaxIy = bCyIso + 0.30;
  if (boardIsoPts) {
    bMinIx = Math.min(...boardIsoPts.map(p => p[0]));
    bMaxIx = Math.max(...boardIsoPts.map(p => p[0]));
    bMinIy = Math.min(...boardIsoPts.map(p => p[1]));
    bMaxIy = Math.max(...boardIsoPts.map(p => p[1]));
  }

  for (let y = 1; y < gridH - 1; y++) {
    const iy = (y + 0.5) / gridH;
    for (let x = 1; x < gridW - 1; x++) {
      const idx = y * gridW + x;
      if (pxBlocked[idx] || pxGlare[idx] || pxGmag[idx] >= 8.5) continue;
      const ix = ((x + 0.5) / gridW) * isoAspect;
      // Prefer smooth pixels within reach of the main board (inside tabletop, away from outer floor!)
      const nearBoard = ix >= bMinIx - annulusPad && ix <= bMaxIx + annulusPad
        && iy >= bMinIy - annulusPad && iy <= bMaxIy + annulusPad;
      if (!nearBoard) continue;
      const p = idx * 3;
      const r = currRgb[p], g = currRgb[p + 1], b = currRgb[p + 2];
      const bi = ((r >> 5) << 6) | ((g >> 5) << 3) | (b >> 5);
      binCounts[bi]++;
      binR[bi] += r;
      binG[bi] += g;
      binB[bi] += b;
      smoothTotal++;
    }
  }

  let bestBin = -1, bestBinScore = -1;
  for (let bi = 0; bi < binCounts.length; bi++) {
    if (binCounts[bi] <= 0) continue;
    // Aggregate 3x3x3 neighborhood in 32-step RGB cube so colors near bin borders don't split
    const br = (bi >> 6) & 7, bg = (bi >> 3) & 7, bb = bi & 7;
    let sc = 0;
    for (let dr = -1; dr <= 1; dr++) {
      const nr = br + dr; if (nr < 0 || nr > 7) continue;
      for (let dg = -1; dg <= 1; dg++) {
        const ng = bg + dg; if (ng < 0 || ng > 7) continue;
        for (let db = -1; db <= 1; db++) {
          const nb = bb + db; if (nb < 0 || nb > 7) continue;
          const nbi = (nr << 6) | (ng << 3) | nb;
          sc += binCounts[nbi] * ((dr === 0 && dg === 0 && db === 0) ? 1.0 : 0.45);
        }
      }
    }
    if (sc > bestBinScore) { bestBinScore = sc; bestBin = bi; }
  }

  let tR = 212, tG = 212, tB = 212;
  if (bestBin >= 0 && smoothTotal >= 20) {
    const br = (bestBin >> 6) & 7, bg = (bestBin >> 3) & 7, bb = bestBin & 7;
    let cSum = 0, rSum = 0, gSum = 0, bSum = 0;
    for (let dr = -1; dr <= 1; dr++) {
      const nr = br + dr; if (nr < 0 || nr > 7) continue;
      for (let dg = -1; dg <= 1; dg++) {
        const ng = bg + dg; if (ng < 0 || ng > 7) continue;
        for (let db = -1; db <= 1; db++) {
          const nb = bb + db; if (nb < 0 || nb > 7) continue;
          const nbi = (nr << 6) | (ng << 3) | nb;
          cSum += binCounts[nbi];
          rSum += binR[nbi];
          gSum += binG[nbi];
          bSum += binB[nbi];
        }
      }
    }
    if (cSum > 0) { tR = rSum / cSum; tG = gSum / cSum; tB = bSum / cSum; }
  }
  const tableLuma = (tR * 77 + tG * 150 + tB * 29) / 256;
  const isDarkTable = tableLuma < 115;

  // Build an illumination-adaptive coarse 8x5 local tabletop brightness field so uneven
  // overhead lamps / camera vignetting across a large table never eat glossy board artwork
  // on the bright side NOR fail to slice open narrow white gaps between cards on the dim side!
  const lGridW = 8, lGridH = 5;
  const localLuma = new Float32Array(lGridW * lGridH).fill(-1);
  if (!isDarkTable) {
    for (let ty = 0; ty < lGridH; ty++) {
      const y0 = Math.floor((ty * gridH) / lGridH);
      const y1 = Math.floor(((ty + 1) * gridH) / lGridH);
      for (let tx = 0; tx < lGridW; tx++) {
        const x0 = Math.floor((tx * gridW) / lGridW);
        const x1 = Math.floor(((tx + 1) * gridW) / lGridW);
        const vals = [];
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const idx = y * gridW + x;
            if (pxBlocked[idx] || pxGlare[idx] || pxGmag[idx] >= 7.5) continue;
            const luma = pxLuma[idx];
            // Only sample genuine tabletop-brightness pixels (reject dark clothes/sweaters & clipped 255 glare!)
            if (luma < tableLuma * 0.78 || luma > Math.min(242, tableLuma * 1.18)) continue;
            const p = idx * 3;
            const scale = luma / Math.max(1, tableLuma);
            const shadeDist = (Math.abs(currRgb[p] - tR * scale)
              + Math.abs(currRgb[p + 1] - tG * scale)
              + Math.abs(currRgb[p + 2] - tB * scale)) / 3;
            if (shadeDist <= 16) vals.push(luma);
          }
        }
        if (vals.length >= 10) {
          vals.sort((a, b) => a - b);
          const rawLoc = vals[Math.floor(vals.length * 0.55)];
          localLuma[ty * lGridW + tx] = Math.max(tableLuma * 0.80, Math.min(Math.min(240, tableLuma * 1.15), rawLoc));
        }
      }
    }
    // Fill any tile covered entirely by the main board/HUD from nearest populated tile
    for (let ty = 0; ty < lGridH; ty++) {
      for (let tx = 0; tx < lGridW; tx++) {
        if (localLuma[ty * lGridW + tx] >= 0) continue;
        let bestD = Infinity, bestV = tableLuma;
        for (let sy = 0; sy < lGridH; sy++) {
          for (let sx = 0; sx < lGridW; sx++) {
            const v = localLuma[sy * lGridW + sx];
            if (v < 0) continue;
            const d = Math.hypot(sx - tx, sy - ty);
            if (d < bestD) { bestD = d; bestV = v; }
          }
        }
        localLuma[ty * lGridW + tx] = bestV;
      }
    }
  }
  const sampleLocalTableLuma = (x, y) => {
    if (isDarkTable) return tableLuma;
    const fx = Math.max(0, Math.min(lGridW - 1.001, ((x + 0.5) / gridW) * lGridW - 0.5));
    const fy = Math.max(0, Math.min(lGridH - 1.001, ((y + 0.5) / gridH) * lGridH - 0.5));
    const x0 = Math.floor(fx), y0 = Math.floor(fy);
    const x1 = Math.min(lGridW - 1, x0 + 1), y1 = Math.min(lGridH - 1, y0 + 1);
    const ux = fx - x0, uy = fy - y0;
    const top = localLuma[y0 * lGridW + x0] * (1 - ux) + localLuma[y0 * lGridW + x1] * ux;
    const bot = localLuma[y1 * lGridW + x0] * (1 - ux) + localLuma[y1 * lGridW + x1] * ux;
    return top * (1 - uy) + bot * uy;
  };

  // Classify bare tabletop pixels (`pxTable`) vs foreground objects (`pxFg`)
  const pxTable = new Uint8Array(pxCount);
  const pxFg = new Uint8Array(pxCount);
  const pxPrint = new Float32Array(pxCount);

  for (let y = 0; y < gridH; y++) {
    for (let x = 0; x < gridW; x++) {
      const idx = y * gridW + x;
      if (pxBlocked[idx] || pxGlare[idx]) continue;
      const p = idx * 3;
      const r = currRgb[p], g = currRgb[p + 1], b = currRgb[p + 2];
      const luma = pxLuma[idx];
      let isBareTable = false;
      if (!isDarkTable) {
        const locL = sampleLocalTableLuma(x, y);
        const dist = (Math.abs(r - tR) + Math.abs(g - tG) + Math.abs(b - tB)) / 3;
        const scale = luma / Math.max(1, tableLuma);
        const shadeDist = (Math.abs(r - tR * scale) + Math.abs(g - tG * scale) + Math.abs(b - tB * scale)) / 3;
        // 3-tier illumination-adaptive bare tabletop classifier:
        // (a) Direct match to dominant tabletop RGB (tolerates slight cool/warm shadow tint shifts);
        // (b) Tight local-brightness hue match (locL - 14) slices open 1px bare-table gaps even on dim
        //     sides of the table without eating glossy ceiling-lamp reflections on Character Boards;
        // (c) Smooth shadowed tabletop (pxGmag < 8.5) separates shaded cards & holders cleanly.
        if (dist <= 20 && luma >= locL - 28) {
          isBareTable = true;
        } else if (luma >= locL - 16 && shadeDist <= 14) {
          isBareTable = true;
        } else if (pxGmag[idx] < 8.5 && luma >= locL - 34 && shadeDist <= 18) {
          isBareTable = true;
        } else if (pxGmag[idx] < 6.5 && luma >= locL * 0.72 && shadeDist <= 16) {
          isBareTable = true;
        }
      } else {
        const dist = (Math.abs(r - tR) + Math.abs(g - tG) + Math.abs(b - tB)) / 3;
        isBareTable = dist <= 18 || (dist <= 24 && pxGmag[idx] < 9.0);
      }
      if (isBareTable) {
        pxTable[idx] = 1;
      }
    }
  }

  // Flood-fill connected tabletop starting from pixels adjacent to boardQuad -> exact convex tabletop hull!
  // This cleanly bounds round, oval, square, and rectangular tables and rejects off-table floor/clothes/boxes!
  const pxTableReach = new Uint8Array(pxCount);
  const bfsQueue = new Int32Array(pxCount);
  let qHead = 0, qTail = 0;
  for (let y = 0; y < gridH; y++) {
    for (let x = 0; x < gridW; x++) {
      const idx = y * gridW + x;
      if (!pxTable[idx]) continue;
      // Seed flood-fill from table pixels within 8 cm of boardQuad (or inside central 60% if no boardQuad)
      const ix = ((x + 0.5) / gridW) * isoAspect;
      const iy = (y + 0.5) / gridH;
      const isSeed = boardIsoPts
        ? (ix >= bMinIx - cmIso * 10 && ix <= bMaxIx + cmIso * 10 && iy >= bMinIy - cmIso * 10 && iy <= bMaxIy + cmIso * 10)
        : (x > gridW * 0.2 && x < gridW * 0.8 && y > gridH * 0.2 && y < gridH * 0.8);
      if (isSeed) {
        pxTableReach[idx] = 1;
        bfsQueue[qTail++] = idx;
      }
    }
  }
  while (qHead < qTail) {
    const cur = bfsQueue[qHead++];
    const cx = cur % gridW;
    const cy = (cur - cx) / gridW;
    const neighbors = [];
    if (cx > 0) neighbors.push(cur - 1);
    if (cx + 1 < gridW) neighbors.push(cur + 1);
    if (cy > 0) neighbors.push(cur - gridW);
    if (cy + 1 < gridH) neighbors.push(cur + gridW);
    for (let i = 0; i < neighbors.length; i++) {
      const ni = neighbors[i];
      if (!pxTableReach[ni] && (pxTable[ni] || pxGlare[ni])) {
        pxTableReach[ni] = 1;
        bfsQueue[qTail++] = ni;
      }
    }
  }

  // Build convex hull of reachable tabletop + main board corners in isotropic coordinates
  const hullInput = [];
  if (boardIsoPts) {
    for (const p of boardIsoPts) hullInput.push(p);
  }
  for (let y = 0; y < gridH; y++) {
    let leftX = -1, rightX = -1;
    for (let x = 0; x < gridW; x++) {
      if (pxTableReach[y * gridW + x]) {
        if (leftX < 0) leftX = x;
        rightX = x;
      }
    }
    if (leftX >= 0) {
      const iy = (y + 0.5) / gridH;
      hullInput.push([((leftX + 0.5) / gridW) * isoAspect, iy]);
      if (rightX !== leftX) hullInput.push([((rightX + 0.5) / gridW) * isoAspect, iy]);
    }
  }
  const tableHull = hullInput.length >= 12 ? convexHull2D(hullInput) : null;
  // Tight 2.2 cm margin keeps flush corner/rim Character Boards inside while excluding off-table
  // sideboards, game boxes, clothing, and floor outside round or rectangular tables!
  const hullMargin = cmIso * 2.2;

  const pxInTable = new Uint8Array(pxCount);
  for (let y = 0; y < gridH; y++) {
    const iy = (y + 0.5) / gridH;
    for (let x = 0; x < gridW; x++) {
      const idx = y * gridW + x;
      const ix = ((x + 0.5) / gridW) * isoAspect;
      if (!tableHull || pointInConvexPolygon([ix, iy], tableHull, hullMargin)) {
        pxInTable[idx] = 1;
      }
    }
  }

  // Mark foreground pixels inside the tabletop hull
  for (let idx = 0; idx < pxCount; idx++) {
    if (!pxInTable[idx] || pxBlocked[idx] || pxGlare[idx]) continue;
    if (!isDarkTable) {
      if (!pxTable[idx]) pxFg[idx] = 1;
    } else {
      // On dark playmats/tables, foreground boards stand out via color difference OR fine print texture
      if (!pxTable[idx] || pxGmag[idx] >= 8.5) pxFg[idx] = 1;
    }
  }

  // On dark tables, bridge tiny 1px smooth interior pixels inside printed Character Boards
  if (isDarkTable) {
    const closed = Uint8Array.from(pxFg);
    for (let y = 1; y < gridH - 1; y++) {
      for (let x = 1; x < gridW - 1; x++) {
        const idx = y * gridW + x;
        if (pxFg[idx] || !pxInTable[idx] || pxBlocked[idx] || pxGlare[idx]) continue;
        let cnt = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (pxFg[(y + dy) * gridW + (x + dx)]) cnt++;
          }
        }
        if (cnt >= 5) closed[idx] = 1;
      }
    }
    pxFg.set(closed);
  }

  // Compute internal foreground-only print gradient (NEVER crosses bare-tabletop silhouette edges!)
  for (let y = 0; y < gridH; y++) {
    const ym = Math.max(0, y - 1);
    const yp = Math.min(gridH - 1, y + 1);
    for (let x = 0; x < gridW; x++) {
      const idx = y * gridW + x;
      if (!pxFg[idx]) continue;
      const xm = Math.max(0, x - 1);
      const xp = Math.min(gridW - 1, x + 1);
      const p = idx * 3;
      const nIdx = [y * gridW + xm, y * gridW + xp, ym * gridW + x, yp * gridW + x];
      let diffSum = 0, diffCount = 0;
      for (let k = 0; k < 4; k++) {
        const ni = nIdx[k];
        if (!pxFg[ni]) continue;
        const np = ni * 3;
        diffSum += (Math.abs(currRgb[p] - currRgb[np])
          + Math.abs(currRgb[p + 1] - currRgb[np + 1])
          + Math.abs(currRgb[p + 2] - currRgb[np + 2])) / 3;
        diffCount++;
      }
      if (diffCount >= 2) {
        const intGrad = diffSum / diffCount;
        if (intGrad >= 6.0) pxPrint[idx] = Math.min(34, intGrad);
      }
    }
  }

  // 3. Extract 4-connected foreground components inside the tabletop hull.
  // First label un-eroded blobs (preserving boards with specular glare holes like bright portraits/pods).
  // Then ONLY for oversized merged blobs (> 330 cm^2, e.g. a Character Board bridged by 1px to an
  // adjacent card/holder), snap thin 1px bridges via 1px core erosion + label regrowth!
  const pxBlobId = new Int32Array(pxCount);
  const rawBlobs = [];
  let nextBlobId = 1;
  for (let start = 0; start < pxCount; start++) {
    if (!pxFg[start] || pxBlobId[start] !== 0) continue;
    const blobId = nextBlobId++;
    qHead = 0;
    qTail = 0;
    pxBlobId[start] = blobId;
    bfsQueue[qTail++] = start;
    const pixels = [];
    while (qHead < qTail) {
      const cur = bfsQueue[qHead++];
      pixels.push(cur);
      const cx = cur % gridW;
      const cy = (cur - cx) / gridW;
      if (cx > 0 && pxFg[cur - 1] && pxBlobId[cur - 1] === 0) { pxBlobId[cur - 1] = blobId; bfsQueue[qTail++] = cur - 1; }
      if (cx + 1 < gridW && pxFg[cur + 1] && pxBlobId[cur + 1] === 0) { pxBlobId[cur + 1] = blobId; bfsQueue[qTail++] = cur + 1; }
      if (cy > 0 && pxFg[cur - gridW] && pxBlobId[cur - gridW] === 0) { pxBlobId[cur - gridW] = blobId; bfsQueue[qTail++] = cur - gridW; }
      if (cy + 1 < gridH && pxFg[cur + gridW] && pxBlobId[cur + gridW] === 0) { pxBlobId[cur + gridW] = blobId; bfsQueue[qTail++] = cur + gridW; }
    }
    rawBlobs.push({ id: blobId, pixels });
  }

  // Selectively split oversized merged blobs (> 330 cm^2, e.g. a board bridged by 1px to adjacent cards)
  // via 1px bridge opening — ONLY commit the split if genuine Character Board cores (>= 90 cm^2) survive!
  if (!isDarkTable) {
    for (const rb of rawBlobs) {
      if (rb.pixels.length * cellAreaCm2 <= 330) continue;
      // Mark core pixels strictly inside this blob (all 4 cardinal neighbors belong to rb.id)
      const coreSet = new Set();
      for (let i = 0; i < rb.pixels.length; i++) {
        const idx = rb.pixels[i];
        const x = idx % gridW;
        const y = (idx - x) / gridW;
        const lOk = x === 0 || pxBlobId[idx - 1] === rb.id;
        const rOk = x === gridW - 1 || pxBlobId[idx + 1] === rb.id;
        const uOk = y === 0 || pxBlobId[idx - gridW] === rb.id;
        const dOk = y === gridH - 1 || pxBlobId[idx + gridW] === rb.id;
        if (lOk && rOk && uOk && dOk) coreSet.add(idx);
      }
      // Label connected components of coreSet
      const subLabels = new Map();
      const subSizes = [];
      for (const seedIdx of coreSet) {
        if (subLabels.has(seedIdx)) continue;
        const subId = nextBlobId++;
        qHead = 0;
        qTail = 0;
        subLabels.set(seedIdx, subId);
        bfsQueue[qTail++] = seedIdx;
        let sz = 0;
        while (qHead < qTail) {
          const cur = bfsQueue[qHead++];
          sz++;
          const cx = cur % gridW;
          const cy = (cur - cx) / gridW;
          if (cx > 0 && coreSet.has(cur - 1) && !subLabels.has(cur - 1)) { subLabels.set(cur - 1, subId); bfsQueue[qTail++] = cur - 1; }
          if (cx + 1 < gridW && coreSet.has(cur + 1) && !subLabels.has(cur + 1)) { subLabels.set(cur + 1, subId); bfsQueue[qTail++] = cur + 1; }
          if (cy > 0 && coreSet.has(cur - gridW) && !subLabels.has(cur - gridW)) { subLabels.set(cur - gridW, subId); bfsQueue[qTail++] = cur - gridW; }
          if (cy + 1 < gridH && coreSet.has(cur + gridW) && !subLabels.has(cur + gridW)) { subLabels.set(cur + gridW, subId); bfsQueue[qTail++] = cur + gridW; }
        }
        subSizes.push({ subId, sz });
      }
      // Only commit the split if at least 1 substantial board core (>= 90 cm^2) survived erosion!
      if (subSizes.some(s => s.sz * cellAreaCm2 >= 90) && subSizes.length >= 2) {
        // Assign core pixels to their new sub-IDs, clear old rb.id on border pixels, then grow 1px back!
        for (let i = 0; i < rb.pixels.length; i++) {
          const idx = rb.pixels[i];
          pxBlobId[idx] = subLabels.get(idx) || 0;
        }
        // Grow sub-IDs back 1px into unassigned rb pixels
        const regrown = new Map();
        for (let i = 0; i < rb.pixels.length; i++) {
          const idx = rb.pixels[i];
          if (pxBlobId[idx] !== 0) continue;
          const x = idx % gridW;
          const y = (idx - x) / gridW;
          const nb = (x > 0 && subLabels.get(idx - 1))
            || (x + 1 < gridW && subLabels.get(idx + 1))
            || (y > 0 && subLabels.get(idx - gridW))
            || (y + 1 < gridH && subLabels.get(idx + gridW))
            || 0;
          if (nb) regrown.set(idx, nb);
        }
        for (const [idx, id] of regrown) pxBlobId[idx] = id;
      }
    }
  }

  // Gather pixels & PCA statistics per labeled blob
  const blobMap = new Map();
  for (let idx = 0; idx < pxCount; idx++) {
    const id = pxBlobId[idx];
    if (!id) continue;
    let entry = blobMap.get(id);
    if (!entry) {
      entry = { id, pixels: [], sumX: 0, sumY: 0, printHits: 0, printSum: 0 };
      blobMap.set(id, entry);
    }
    entry.pixels.push(idx);
    const cx = idx % gridW;
    const cy = (idx - cx) / gridW;
    entry.sumX += ((cx + 0.5) / gridW) * isoAspect;
    entry.sumY += (cy + 0.5) / gridH;
    const pr = pxPrint[idx];
    if (pr > 0) { entry.printHits++; entry.printSum += pr; }
  }

  const blobs = [];
  for (const entry of blobMap.values()) {
    const pixels = entry.pixels;
    const areaCm2 = pixels.length * cellAreaCm2;
    // Single Nemesis card is ~55 cm^2; a Nemesis Character Board is ~216 cm^2!
    if (areaCm2 < 105) continue;
    const printRatio = entry.printHits / pixels.length;
    if (printRatio < 0.16) continue;
    const mx = entry.sumX / pixels.length;
    const my = entry.sumY / pixels.length;
    let cxx = 0, cyy = 0, cxy = 0;
    for (let i = 0; i < pixels.length; i++) {
      const cur = pixels[i];
      const cx = cur % gridW;
      const cy = (cur - cx) / gridW;
      const dx = ((cx + 0.5) / gridW) * isoAspect - mx;
      const dy = (cy + 0.5) / gridH - my;
      cxx += dx * dx;
      cyy += dy * dy;
      cxy += dx * dy;
    }
    cxx /= pixels.length;
    cyy /= pixels.length;
    cxy /= pixels.length;
    const pcaTheta = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
    blobs.push({
      id: entry.id,
      pixels,
      areaCm2,
      mx,
      my,
      pcaTheta,
      printRatio,
      meanPrint: entry.printHits > 0 ? entry.printSum / entry.printHits : 0,
    });
  }
  if (!blobs.length) return [];

  const isoToGridX = ix => Math.floor((ix / isoAspect) * gridW);
  const isoToGridY = iy => Math.floor(iy * gridH);

  // Precompute normalized sampling points for oriented 18x12 cm rectangle scoring
  const intSamples = [];
  for (let iy = 0; iy < 6; iy++) {
    const v = ((iy + 0.5) / 6 - 0.5) * 0.90;
    const qy = iy < 3 ? 0 : 1;
    for (let ix = 0; ix < 9; ix++) {
      const u = ((ix + 0.5) / 9 - 0.5) * 0.90;
      const qx = ix < 4 ? 0 : (ix > 4 ? 1 : -1);
      intSamples.push([u, v, qx >= 0 ? (qy * 2 + qx) : -1, ix, iy]);
    }
  }
  const haloSamples = [];
  for (let i = 0; i < 9; i++) {
    const u = ((i + 0.5) / 9 - 0.5) * 1.02;
    haloSamples.push([u, -0.58], [u, 0.58]);
  }
  for (let i = 0; i < 5; i++) {
    const v = ((i + 0.5) / 5 - 0.5) * 0.94;
    haloSamples.push([-0.58, v], [0.58, v]);
  }
  const edgeSamples = [];
  for (let i = 0; i < 8; i++) {
    const u = ((i + 0.5) / 8 - 0.5) * 0.86;
    edgeSamples.push([u, -0.50, 0], [u, 0.50, 0]);
  }
  for (let i = 0; i < 4; i++) {
    const v = ((i + 0.5) / 4 - 0.5) * 0.80;
    edgeSamples.push([-0.50, v, 1], [0.50, v, 1]);
  }

  const evalOrientedRect = (cxIso, cyIso, thetaRad, targetBlobId) => {
    const cosT = Math.cos(thetaRad);
    const sinT = Math.sin(thetaRad);
    let inBounds = 0, valid = 0, blocked = 0, glare = 0, fgHits = 0, tableHits = 0;
    let printHits = 0, printSum = 0;
    const qValid = [0, 0, 0, 0];
    const qFg = [0, 0, 0, 0];
    const qPrint = [0, 0, 0, 0];
    const colFg = [0, 0, 0, 0, 0, 0, 0, 0, 0];
    const colValid = [0, 0, 0, 0, 0, 0, 0, 0, 0];
    const rowFg = [0, 0, 0, 0, 0, 0];
    const rowValid = [0, 0, 0, 0, 0, 0];

    for (let i = 0; i < intSamples.length; i++) {
      const u = intSamples[i][0] * coreW;
      const v = intSamples[i][1] * coreH;
      const q = intSamples[i][2];
      const ix = intSamples[i][3];
      const iy = intSamples[i][4];
      const gx = isoToGridX(cxIso + u * cosT - v * sinT);
      const gy = isoToGridY(cyIso + u * sinT + v * cosT);
      if (gx < 0 || gx >= gridW || gy < 0 || gy >= gridH) continue;
      inBounds++;
      const idx = gy * gridW + gx;
      if (pxBlocked[idx]) { blocked++; continue; }
      valid++;
      if (pxGlare[idx]) { glare++; continue; }
      // Strictly score pixels belonging to THIS connected blob so the fitted rectangle can NEVER
      // jump across a white gap onto neighboring loose cards (prevents 90-deg flips & card-cluster FPs!)
      const isFg = pxBlobId[idx] === targetBlobId ? 1 : 0;
      const isTbl = pxTable[idx];
      const pr = isFg ? pxPrint[idx] : 0;
      if (isFg) fgHits++;
      if (isTbl) tableHits++;
      if (pr > 0) { printHits++; printSum += pr; }
      colValid[ix]++;
      rowValid[iy]++;
      if (isFg) { colFg[ix]++; rowFg[iy]++; }
      if (q >= 0) {
        qValid[q]++;
        if (isFg) qFg[q]++;
        if (pr > 0) qPrint[q]++;
      }
    }

    const total = intSamples.length;
    if (inBounds < total * 0.78 || blocked > inBounds * 0.14 || glare > inBounds * 0.16 || valid < inBounds * 0.72) {
      return null;
    }
    const fgRatio = fgHits / valid;
    const tableRatio = tableHits / valid;
    const printRatio = printHits / valid;
    const meanPrint = printHits > 0 ? printSum / printHits : 0;
    if (fgRatio < 0.60 || printRatio < 0.22 || meanPrint < 9.0) return null;
    if (!isDarkTable && tableRatio > 0.30) return null;

    // Reject rows of short 8.8 cm cards (empty outer rows), 90-deg flipped boxes sticking into bare table,
    // and pairs of loose cards with a bare-table gap slicing through the interior!
    let splitPenalty = 1.0;
    if (!isDarkTable) {
      let innerGaps = 0;
      for (let c = 1; c <= 7; c++) {
        if (colValid[c] >= 4 && (colFg[c] / colValid[c]) < 0.48) innerGaps++;
      }
      for (let r = 1; r <= 4; r++) {
        if (rowValid[r] >= 6 && (rowFg[r] / rowValid[r]) < 0.48) innerGaps++;
      }
      if (innerGaps >= 2) return null;
      if (innerGaps === 1) splitPenalty *= 0.50;

      // Outer border rows/cols normally carry board cardboard (soft penalty preserves boards with
      // ceiling-lamp glare on one corner like glossy light banners, while penalizing short card strips!)
      let emptyBorderSides = 0;
      for (const c of [0, 8]) {
        if (colValid[c] >= 4 && (colFg[c] / colValid[c]) < 0.36) emptyBorderSides++;
      }
      for (const r of [0, 5]) {
        if (rowValid[r] >= 6 && (rowFg[r] / rowValid[r]) < 0.36) emptyBorderSides++;
      }
      if (emptyBorderSides >= 3) return null;
      if (emptyBorderSides === 2) splitPenalty *= 0.70;
      else if (emptyBorderSides === 1) splitPenalty *= 0.84;
    }

    let quadsSolid = 0, quadsPrinted = 0, minQuadFg = 1;
    for (let q = 0; q < 4; q++) {
      if (qValid[q] < 4) continue;
      const qf = qFg[q] / qValid[q];
      const qp = qPrint[q] / qValid[q];
      if (qf < minQuadFg) minQuadFg = qf;
      if (qf >= 0.56) quadsSolid++;
      if (qf >= 0.48 && qp >= 0.14) quadsPrinted++;
    }
    if (quadsSolid < 3 || quadsPrinted < 3) return null;

    // Outer halo ring contrast: clean bare tabletop just outside the 4 sides locks angle & center sharply!
    let haloValid = 0, haloFg = 0, haloPrint = 0;
    for (let i = 0; i < haloSamples.length; i++) {
      const u = haloSamples[i][0] * coreW;
      const v = haloSamples[i][1] * coreH;
      const gx = isoToGridX(cxIso + u * cosT - v * sinT);
      const gy = isoToGridY(cyIso + u * sinT + v * cosT);
      if (gx < 0 || gx >= gridW || gy < 0 || gy >= gridH) continue;
      const idx = gy * gridW + gx;
      if (pxBlocked[idx] || pxGlare[idx]) continue;
      haloValid++;
      if (pxBlobId[idx] === targetBlobId) {
        haloFg++;
        if (pxPrint[idx] > 0) haloPrint++;
      }
    }
    const haloFgRatio = haloValid >= 6 ? haloFg / haloValid : 0;
    const haloPrintRatio = haloValid >= 6 ? haloPrint / haloValid : 0;

    // Perimeter border Sobel alignment perpendicular to the 4 sides
    let borderAlign = 0, borderCount = 0;
    for (let i = 0; i < edgeSamples.length; i++) {
      const u = edgeSamples[i][0] * coreW;
      const v = edgeSamples[i][1] * coreH;
      const isVertEdge = edgeSamples[i][2] === 1;
      const gx = isoToGridX(cxIso + u * cosT - v * sinT);
      const gy = isoToGridY(cyIso + u * sinT + v * cosT);
      if (gx < 0 || gx >= gridW || gy < 0 || gy >= gridH) continue;
      const idx = gy * gridW + gx;
      if (pxBlocked[idx] || pxGlare[idx]) continue;
      const sx = pxSobelX[idx], sy = pxSobelY[idx];
      const normComp = isVertEdge ? Math.abs(sx * cosT + sy * sinT) : Math.abs(-sx * sinT + sy * cosT);
      const tangComp = isVertEdge ? Math.abs(-sx * sinT + sy * cosT) : Math.abs(sx * cosT + sy * sinT);
      borderAlign += Math.max(0, normComp - tangComp * 0.45);
      borderCount++;
    }
    const meanBorder = borderCount > 0 ? Math.min(35, borderAlign / borderCount) : 0;

    // Strictly neutral radial facing guard: NEVER biases rectangular corner seats (flat 1.0 for absFacing >= 0.30),
    // only gently penalizes truly sideways 90-deg-flipped orientations (absFacing < 0.30, >72 deg off-facing)!
    const vInX = bCxIso - cxIso;
    const vInY = bCyIso - cyIso;
    const vLen = Math.hypot(vInX, vInY) || 1;
    const absFacing = Math.abs((sinT * vInX - cosT * vInY) / vLen);
    const facingFactor = absFacing < 0.30 ? (0.68 + (absFacing / 0.30) * 0.32) : 1.0;

    const cleanFill = fgRatio * fgRatio * Math.pow(Math.max(0, 1 - tableRatio), 1.8);
    const compactness = Math.max(0.35, 1.0 + (fgRatio - haloFgRatio) * 1.20 + (printRatio - haloPrintRatio) * 0.55);
    const quadBonus = 0.65 + 0.08 * quadsSolid + 0.07 * quadsPrinted + 0.18 * minQuadFg;
    const edgeBonus = 1.0 + (meanBorder / 35) * 0.45;
    const baseSignal = (printRatio * meanPrint * 12.0 + fgRatio * 55.0) * cleanFill;
    const score = baseSignal * compactness * quadBonus * edgeBonus * splitPenalty * facingFactor;

    return { cxIso, cyIso, thetaRad, score, fgRatio, printRatio };
  };

  // 4. Fit exact oriented Character Board(s) to every surviving foreground blob!
  const DEG = Math.PI / 180;
  const candidates = [];

  const fitFromSeed = (seedCxIso, seedCyIso, targetBlobId, preferredTheta = null) => {
    const testAngles = [];
    for (let deg = 0; deg < 180; deg += 10) testAngles.push(deg * DEG);
    if (preferredTheta !== null) {
      testAngles.push(preferredTheta, preferredTheta + Math.PI * 0.5);
    }
    let bestCoarse = null;
    for (const ang of testAngles) {
      const r = evalOrientedRect(seedCxIso, seedCyIso, ang, targetBlobId);
      if (r && (!bestCoarse || r.score > bestCoarse.score)) bestCoarse = r;
    }
    if (!bestCoarse) return null;

    let bestMed = bestCoarse;
    const stepPos1 = coreH * 0.18;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const tx = bestCoarse.cxIso + dx * stepPos1;
        const ty = bestCoarse.cyIso + dy * stepPos1;
        for (let dDeg = -9; dDeg <= 9; dDeg += 3) {
          const r = evalOrientedRect(tx, ty, bestCoarse.thetaRad + dDeg * DEG, targetBlobId);
          if (r && r.score > bestMed.score) bestMed = r;
        }
      }
    }

    let bestFine = bestMed;
    const stepPos2 = coreH * 0.07;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const tx = bestMed.cxIso + dx * stepPos2;
        const ty = bestMed.cyIso + dy * stepPos2;
        for (let dDeg = -3; dDeg <= 3; dDeg += 1) {
          const r = evalOrientedRect(tx, ty, bestMed.thetaRad + dDeg * DEG, targetBlobId);
          if (r && r.score > bestFine.score) bestFine = r;
        }
      }
    }
    return bestFine;
  };

  for (const blob of blobs) {
    const blobSeeds = [];
    if (blob.areaCm2 <= 245) {
      // Pure isolated Character Board: test PCA centroid + small offsets in case specular glare shifted centroid
      blobSeeds.push({ cxIso: blob.mx, cyIso: blob.my, theta: blob.pcaTheta });
      const off = coreH * 0.22;
      blobSeeds.push(
        { cxIso: blob.mx - off, cyIso: blob.my, theta: blob.pcaTheta },
        { cxIso: blob.mx + off, cyIso: blob.my, theta: blob.pcaTheta },
        { cxIso: blob.mx, cyIso: blob.my - off, theta: blob.pcaTheta },
        { cxIso: blob.mx, cyIso: blob.my + off, theta: blob.pcaTheta },
      );
    } else {
      // Character Board touching 1+ adjacent cards or merged cluster:
      // sub-sample interior grid centers across the blob so the true board center is ALWAYS tested!
      blobSeeds.push({ cxIso: blob.mx, cyIso: blob.my, theta: blob.pcaTheta });
      const step = Math.max(2, Math.round((coreH * 0.38) * gridH));
      const seen = new Set();
      for (let i = 0; i < blob.pixels.length; i++) {
        const cur = blob.pixels[i];
        const x = cur % gridW;
        const y = (cur - x) / gridW;
        const key = `${Math.floor(x / step)},${Math.floor(y / step)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        blobSeeds.push({
          cxIso: ((x + 0.5) / gridW) * isoAspect,
          cyIso: (y + 0.5) / gridH,
          theta: blob.pcaTheta,
        });
      }
    }

    for (const s of blobSeeds) {
      const fit = fitFromSeed(s.cxIso, s.cyIso, blob.id, s.theta);
      if (!fit || fit.score < 110) continue;

      // 5. Continuous 180-deg upright disambiguation via board-inward radial normal:
      // eUp(theta) = (+sin(theta), -cos(theta)) faces the main game board center (bCxIso, bCyIso)!
      let theta = fit.thetaRad;
      const vInX = bCxIso - fit.cxIso;
      const vInY = bCyIso - fit.cyIso;
      const dotIn = Math.sin(theta) * vInX + (-Math.cos(theta)) * vInY;
      if (dotIn < 0) theta += Math.PI;

      let rotDeg = ((-theta) * 180) / Math.PI;
      while (rotDeg <= -180) rotDeg += 360;
      while (rotDeg > 180) rotDeg -= 360;
      rotDeg = Math.round(rotDeg * 10) / 10;
      if (Object.is(rotDeg, -0)) rotDeg = 0;

      const bwIso = coreW * 1.24;
      const bhIso = coreH * 1.24;
      const cx = Math.max(0.01, Math.min(0.99, fit.cxIso / isoAspect));
      const cy = Math.max(0.01, Math.min(0.99, fit.cyIso));

      const cosR = Math.abs(Math.cos(theta));
      const sinR = Math.abs(Math.sin(theta));
      const aabbW = (bwIso * cosR + bhIso * sinR) / isoAspect;
      const aabbH = bwIso * sinR + bhIso * cosR;
      const x0 = Math.max(0, cx - aabbW / 2);
      const y0 = Math.max(0, cy - aabbH / 2);
      const cw = Math.min(1 - x0, Math.min(1, cx + aabbW / 2) - x0);
      const ch = Math.min(1 - y0, Math.min(1, cy + aabbH / 2) - y0);

      const azDeg = (Math.atan2(fit.cyIso - bCyIso, fit.cxIso - bCxIso) * 180) / Math.PI;
      let compass = "LEFT";
      if (azDeg >= -112.5 && azDeg < -67.5) compass = "TOP";
      else if (azDeg >= -67.5 && azDeg < -22.5) compass = "TOP-RIGHT";
      else if (azDeg >= -22.5 && azDeg < 22.5) compass = "RIGHT";
      else if (azDeg >= 22.5 && azDeg < 67.5) compass = "BOTTOM-RIGHT";
      else if (azDeg >= 67.5 && azDeg < 112.5) compass = "BOTTOM";
      else if (azDeg >= 112.5 && azDeg < 157.5) compass = "BOTTOM-LEFT";
      else if (azDeg >= -157.5 && azDeg < -112.5) compass = "TOP-LEFT";

      candidates.push({
        label: compass,
        compass,
        azDeg,
        theta,
        cx,
        cy,
        cxIso: fit.cxIso,
        cyIso: fit.cyIso,
        bwIso,
        bhIso,
        x0,
        y0,
        cw,
        ch,
        rotationDeg: rotDeg,
        score: fit.score,
      });
    }
  }

  // Exact oriented-rectangle overlap deduplication
  const orientedOverlapRatio = (a, b) => {
    const cosA = Math.cos(a.theta), sinA = Math.sin(a.theta);
    const cosB = Math.cos(b.theta), sinB = Math.sin(b.theta);
    const halfW = coreW * 0.54;
    const halfH = coreH * 0.54;
    let hits = 0;
    for (let iy = 0; iy < 5; iy++) {
      const v = ((iy + 0.5) / 5 - 0.5) * coreH;
      for (let ix = 0; ix < 5; ix++) {
        const u = ((ix + 0.5) / 5 - 0.5) * coreW;
        const px = a.cxIso + u * cosA - v * sinA;
        const py = a.cyIso + u * sinA + v * cosA;
        const dx = px - b.cxIso;
        const dy = py - b.cyIso;
        const bu = dx * cosB + dy * sinB;
        const bv = -dx * sinB + dy * cosB;
        if (Math.abs(bu) <= halfW && Math.abs(bv) <= halfH) hits++;
      }
    }
    return hits / 25;
  };

  candidates.sort((a, b) => b.score - a.score);
  const topScore = candidates[0]?.score || 0;
  const minAcceptedScore = Math.max(110, topScore * 0.36);
  const kept = [];
  const minCenterDist = coreH * 1.02;
  for (const cand of candidates) {
    if (cand.score < minAcceptedScore) break;
    const dup = kept.some(k =>
      Math.hypot(cand.cxIso - k.cxIso, cand.cyIso - k.cyIso) < minCenterDist
      || orientedOverlapRatio(cand, k) >= 0.18
      || orientedOverlapRatio(k, cand) >= 0.18
    );
    if (!dup) kept.push(cand);
    if (kept.length >= maxBoards) break;
  }

  const cwOrder = az => ((az + 157.5 + 360) % 360);
  kept.sort((a, b) => cwOrder(a.azDeg) - cwOrder(b.azDeg));

  const labelTotals = new Map();
  for (const k of kept) labelTotals.set(k.compass, (labelTotals.get(k.compass) || 0) + 1);
  const labelSeen = new Map();
  return kept.map(k => {
    const total = labelTotals.get(k.compass) || 1;
    const idx = (labelSeen.get(k.compass) || 0) + 1;
    labelSeen.set(k.compass, idx);
    return {
      label: total > 1 ? `${k.compass} #${idx}` : k.compass,
      cx: k.cx,
      cy: k.cy,
      bwIso: k.bwIso,
      bhIso: k.bhIso,
      x0: k.x0,
      y0: k.y0,
      cw: k.cw,
      ch: k.ch,
      rotationDeg: k.rotationDeg,
      score: Math.round(k.score * 10) / 10,
    };
  });
}

// Render a crisp native-4K "Occupied Rooms + Upright Player Boards Close-Up Contact Sheet" JPEG!
// Top section: 5x-8x zoomed crops of every room containing characters, intruders, larvae, or corpses
//   -> crystal-clear colored base rings (Blue/Purple/Red/Green/Orange/Grey/Pink) & 3D corpses.
// Bottom section (optional): upright-rotated 4K crops of every detected off-board Player Character Board
//   -> crystal-clear printed Character Name banner, portrait, board color, Slime vs Signal & wounds!
export function buildOccupiedRoomsCloseUpJpeg(
  bitmap,
  board,
  registration,
  roomIds,
  { tileSize = 300, regWidth = null, regHeight = null, playerBoardCrops = [] } = {},
) {
  if (!bitmap || !board?.roomCatalog || !registration?.at) {
    return null;
  }
  const safeRoomIds = Array.isArray(roomIds) ? roomIds : [];
  const safeBoards = Array.isArray(playerBoardCrops)
    ? playerBoardCrops.filter(b => b && ((b.bwIso > 0.04 && b.bhIso > 0.04) || (b.cw > 0.04 && b.ch > 0.05))).slice(0, 6)
    : [];
  if (!safeRoomIds.length && !safeBoards.length) {
    return null;
  }
  const scaleX = bitmap.width / (regWidth || bitmap.width);
  const scaleY = bitmap.height / (regHeight || bitmap.height);
  const vNodes = getVirtualSurfaceNodes(board?.boardId || board?.id);
  const tiles = [];

  for (const roomId of safeRoomIds) {
    const room = board.roomCatalog.find(r => r.name === roomId && Array.isArray(r.polygon) && r.polygon.length >= 3);
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    if (room) {
      for (const [x, y] of room.polygon) {
        const pt = registration.at({ x, y });
        if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
        const px = pt.x * scaleX;
        const py = pt.y * scaleY;
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
      }
    } else if (vNodes?.[roomId]) {
      const node = vNodes[roomId];
      const c = registration.at({ x: node.center[0], y: node.center[1] });
      const e = registration.at({ x: node.center[0] + node.radius * 1.35, y: node.center[1] });
      if (c && e) {
        const cx = c.x * scaleX;
        const cy = c.y * scaleY;
        const rad = Math.max(80, Math.hypot((e.x - c.x) * scaleX, (e.y - c.y) * scaleY));
        minX = cx - rad; maxX = cx + rad; minY = cy - rad; maxY = cy + rad;
      }
    }
    if (!Number.isFinite(minX) || maxX <= minX || maxY <= minY) continue;
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    // Pad ~28% around the room polygon into a square crop so minis & colored rings near borders stay intact
    const side = Math.max(96, Math.max(maxX - minX, maxY - minY) * 1.28);
    const sx = Math.max(0, Math.min(bitmap.width - side, cx - side / 2));
    const sy = Math.max(0, Math.min(bitmap.height - side, cy - side / 2));
    const sw = Math.min(side, bitmap.width - sx);
    const sh = Math.min(side, bitmap.height - sy);
    if (sw >= 32 && sh >= 32) {
      tiles.push({ roomId, sx, sy, sw, sh });
    }
  }
  if (!tiles.length && !safeBoards.length) return null;

  const headerH = 28;
  const pad = 6;
  const roomCols = tiles.length ? (tiles.length <= 2 ? tiles.length : (tiles.length <= 4 ? 2 : (tiles.length <= 6 ? 3 : 4))) : 0;
  const roomRows = roomCols ? Math.ceil(tiles.length / roomCols) : 0;
  const roomsW = roomCols ? (roomCols * tileSize + (roomCols + 1) * pad) : 0;
  const roomsH = roomRows ? (roomRows * (tileSize + headerH) + (roomRows + 1) * pad) : 0;

  const boardTileW = 420;
  const boardTileH = 260;
  const boardCols = safeBoards.length ? Math.min(safeBoards.length <= 2 ? safeBoards.length : (safeBoards.length <= 4 ? 2 : 3), 3) : 0;
  const boardRows = boardCols ? Math.ceil(safeBoards.length / boardCols) : 0;
  const boardsW = boardCols ? (boardCols * boardTileW + (boardCols + 1) * pad) : 0;
  const boardsH = boardRows ? (boardRows * (boardTileH + headerH) + (boardRows + 1) * pad) : 0;

  const outW = Math.max(roomsW, boardsW);
  const outH = roomsH + boardsH;

  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#090d14";
  ctx.fillRect(0, 0, outW, outH);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  tiles.forEach((tile, idx) => {
    const col = idx % roomCols;
    const row = Math.floor(idx / roomCols);
    const dx = pad + col * (tileSize + pad);
    const dy = pad + row * (tileSize + headerH + pad);
    ctx.fillStyle = "#111a28";
    ctx.fillRect(dx, dy, tileSize, headerH);
    ctx.drawImage(bitmap, tile.sx, tile.sy, tile.sw, tile.sh, dx, dy + headerH, tileSize, tileSize);
    ctx.strokeStyle = "rgba(0, 235, 255, 0.85)";
    ctx.lineWidth = 2;
    ctx.strokeRect(dx + 1, dy + 1, tileSize - 2, tileSize + headerH - 2);
    ctx.fillStyle = "#5ef2ff";
    ctx.font = "bold 16px monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(`ROOM ${tile.roomId}`, dx + tileSize / 2, dy + headerH / 2 + 0.5);
  });

  safeBoards.forEach((bCrop, idx) => {
    const col = idx % boardCols;
    const row = Math.floor(idx / boardCols);
    const dx = pad + col * (boardTileW + pad);
    const dy = roomsH + pad + row * (boardTileH + headerH + pad);
    const rotRad = ((Number(bCrop.rotationDeg) || 0) * Math.PI) / 180;

    ctx.fillStyle = "#1c1528";
    ctx.fillRect(dx, dy, boardTileW, headerH);
    ctx.save();
    ctx.beginPath();
    ctx.rect(dx, dy + headerH, boardTileW, boardTileH);
    ctx.clip();
    ctx.fillStyle = "#0b0e14";
    ctx.fillRect(dx, dy + headerH, boardTileW, boardTileH);

    if (Number.isFinite(bCrop.cx) && Number.isFinite(bCrop.cy) && Number.isFinite(bCrop.bwIso) && Number.isFinite(bCrop.bhIso)) {
      // Exact continuous arbitrary-angle affine crop: works at ANY angle (-180..+180 deg) with zero clipped corners!
      const cxPx = bCrop.cx * bitmap.width;
      const cyPx = bCrop.cy * bitmap.height;
      const bwPx = Math.max(32, bCrop.bwIso * bitmap.height);
      const bhPx = Math.max(32, bCrop.bhIso * bitmap.height);
      const fitScale = Math.min(boardTileW / bwPx, boardTileH / bhPx);
      const cosA = Math.abs(Math.cos(rotRad));
      const sinA = Math.abs(Math.sin(rotRad));
      const halfSrcW = (bwPx * cosA + bhPx * sinA) * 0.54;
      const halfSrcH = (bwPx * sinA + bhPx * cosA) * 0.54;
      const srcX0 = Math.max(0, Math.floor(cxPx - halfSrcW));
      const srcY0 = Math.max(0, Math.floor(cyPx - halfSrcH));
      const srcX1 = Math.min(bitmap.width, Math.ceil(cxPx + halfSrcW));
      const srcY1 = Math.min(bitmap.height, Math.ceil(cyPx + halfSrcH));
      const srcW = Math.max(1, srcX1 - srcX0);
      const srcH = Math.max(1, srcY1 - srcY0);

      ctx.translate(dx + boardTileW / 2, dy + headerH + boardTileH / 2);
      ctx.scale(fitScale, fitScale);
      if (rotRad) ctx.rotate(rotRad);
      ctx.drawImage(bitmap, srcX0, srcY0, srcW, srcH, srcX0 - cxPx, srcY0 - cyPx, srcW, srcH);
    } else {
      const sx = Math.max(0, Math.round(bCrop.x0 * bitmap.width));
      const sy = Math.max(0, Math.round(bCrop.y0 * bitmap.height));
      const sw = Math.max(32, Math.min(bitmap.width - sx, Math.round(bCrop.cw * bitmap.width)));
      const sh = Math.max(32, Math.min(bitmap.height - sy, Math.round(bCrop.ch * bitmap.height)));
      const cosA = Math.abs(Math.cos(rotRad));
      const sinA = Math.abs(Math.sin(rotRad));
      const effW = sw * cosA + sh * sinA;
      const effH = sw * sinA + sh * cosA;
      const fitScale = Math.min(boardTileW / effW, boardTileH / effH);
      const drawW = sw * fitScale;
      const drawH = sh * fitScale;
      ctx.translate(dx + boardTileW / 2, dy + headerH + boardTileH / 2);
      if (rotRad) ctx.rotate(rotRad);
      ctx.drawImage(bitmap, sx, sy, sw, sh, -drawW / 2, -drawH / 2, drawW, drawH);
    }
    ctx.restore();

    ctx.strokeStyle = "rgba(255, 196, 70, 0.9)";
    ctx.lineWidth = 2;
    ctx.strokeRect(dx + 1, dy + 1, boardTileW - 2, boardTileH + headerH - 2);
    ctx.fillStyle = "#ffd875";
    ctx.font = "bold 15px monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(`PLAYER BOARD · ${bCrop.label}`, dx + boardTileW / 2, dy + headerH / 2 + 0.5);
  });

  return canvas.toDataURL("image/jpeg", 0.92);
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

// Fast browser helper: downsample the full-table camera frame to a small 96x54 RGB buffer (~2 ms)
// for instant off-board player-board & tabletop-change detection at t = 0 ms.
export function sampleFullCameraRgbGrid(bitmap, gridW = 96, gridH = 54) {
  if (!bitmap || !(bitmap.width > 0 && bitmap.height > 0)) return null;
  const canvas = typeof OffscreenCanvas !== "undefined"
    ? new OffscreenCanvas(gridW, gridH)
    : Object.assign(document.createElement("canvas"), { width: gridW, height: gridH });
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(bitmap, 0, 0, gridW, gridH);
  const { data } = ctx.getImageData(0, 0, gridW, gridH);
  const rgb = new Uint8Array(gridW * gridH * 3);
  for (let i = 0, j = 0; i < data.length; i += 4) {
    rgb[j++] = data[i];
    rgb[j++] = data[i + 1];
    rgb[j++] = data[i + 2];
  }
  return { rgb, width: gridW, height: gridH };
}

function expandCameraQuad(quad, pad = 0.04) {
  if (!Array.isArray(quad) || quad.length < 3) return null;
  const cx = quad.reduce((s, p) => s + p[0], 0) / quad.length;
  const cy = quad.reduce((s, p) => s + p[1], 0) / quad.length;
  const sc = 1 + pad * 2;
  return quad.map(([x, y]) => [cx + (x - cx) * sc, cy + (y - cy) * sc]);
}

// Pure, Node-testable off-board tabletop interest detector (~5 ms).
// Inspects the full-table camera grid OUTSIDE the game board and OUTSIDE the Xeno Hive HUD to find:
//   1. Printed player character boards / card tableaus (high structured print gradient & color variety),
//   2. Turn-over-turn physical changes on player boards (new wounds, Larva tokens, played items/cards).
// Returns up to `maxSpots` normalized camera bounding boxes [{ cx, cy, cw, ch, weight, changed }].
export function findOffBoardInterestRegions(currRgb, prevRgb, gridW, gridH, {
  excludeQuads = [],
  maxSpots = 4,
  tilesX = 16,
  tilesY = 9,
} = {}) {
  const expectedLen = gridW * gridH * 3;
  if (!currRgb || currRgb.length !== expectedLen || gridW < 16 || gridH < 12) return [];
  const hasPrev = Boolean(prevRgb && prevRgb.length === expectedLen);
  const expandedExcludes = (Array.isArray(excludeQuads) ? excludeQuads : [])
    .map(q => expandCameraQuad(q, 0.04))
    .filter(Boolean);

  const isExcluded = (nx, ny) => {
    if (nx < 0.015 || nx > 0.985 || ny < 0.015 || ny > 0.985) return true;
    for (const q of expandedExcludes) {
      if (pointInQuad([nx, ny], q)) return true;
    }
    return false;
  };

  // Global exposure drift compensation (median luma shift across non-excluded off-board pixels)
  let lumaShift = 0;
  if (hasPrev) {
    const hist = new Int32Array(511);
    let count = 0;
    for (let y = 1; y < gridH - 1; y += 2) {
      const ny = (y + 0.5) / gridH;
      for (let x = 1; x < gridW - 1; x += 2) {
        const nx = (x + 0.5) / gridW;
        if (isExcluded(nx, ny)) continue;
        const p = (y * gridW + x) * 3;
        const lCur = (currRgb[p] * 77 + currRgb[p + 1] * 150 + currRgb[p + 2] * 29) >> 8;
        const lPrv = (prevRgb[p] * 77 + prevRgb[p + 1] * 150 + prevRgb[p + 2] * 29) >> 8;
        const d = Math.max(-255, Math.min(255, lCur - lPrv));
        hist[d + 255]++;
        count++;
      }
    }
    if (count > 16) {
      const half = count >> 1;
      let acc = 0;
      for (let k = 0; k < 511; k++) {
        acc += hist[k];
        if (acc >= half) {
          lumaShift = k - 255;
          break;
        }
      }
    }
  }

  const tileCount = tilesX * tilesY;
  const tileValid = new Uint8Array(tileCount);
  const tileStruct = new Float32Array(tileCount);
  const tileChange = new Float32Array(tileCount);

  for (let ty = 0; ty < tilesY; ty++) {
    const y0 = Math.floor((ty * gridH) / tilesY);
    const y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * gridH) / tilesY));
    for (let tx = 0; tx < tilesX; tx++) {
      const x0 = Math.floor((tx * gridW) / tilesX);
      const x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * gridW) / tilesX));
      const idx = ty * tilesX + tx;
      let validPx = 0;
      let totalPx = 0;
      let gradSum = 0;
      let chromaSum = 0;
      let changeSum = 0;
      let lumaSum = 0;
      let lumaSqSum = 0;

      for (let y = y0; y < y1; y++) {
        const ny = (y + 0.5) / gridH;
        const yn = Math.min(gridH - 1, y + 1);
        for (let x = x0; x < x1; x++) {
          totalPx++;
          const nx = (x + 0.5) / gridW;
          if (isExcluded(nx, ny)) continue;
          validPx++;
          const p = (y * gridW + x) * 3;
          const r = currRgb[p];
          const g = currRgb[p + 1];
          const b = currRgb[p + 2];
          const luma = (r * 77 + g * 150 + b * 29) / 256;
          lumaSum += luma;
          lumaSqSum += luma * luma;
          chromaSum += Math.max(r, g, b) - Math.min(r, g, b);

          const xr = Math.min(gridW - 1, x + 1);
          const pr = (y * gridW + xr) * 3;
          const pd = (yn * gridW + x) * 3;
          const gx = (Math.abs(r - currRgb[pr]) + Math.abs(g - currRgb[pr + 1]) + Math.abs(b - currRgb[pr + 2])) / 3;
          const gy = (Math.abs(r - currRgb[pd]) + Math.abs(g - currRgb[pd + 1]) + Math.abs(b - currRgb[pd + 2])) / 3;
          gradSum += gx + gy;

          if (hasPrev) {
            const dr = Math.abs(r - prevRgb[p] - lumaShift);
            const dg = Math.abs(g - prevRgb[p + 1] - lumaShift);
            const db = Math.abs(b - prevRgb[p + 2] - lumaShift);
            changeSum += (dr + dg + db) / 3;
          }
        }
      }

      if (validPx < Math.max(4, totalPx * 0.45)) continue;
      tileValid[idx] = 1;
      const meanGrad = gradSum / validPx;
      const meanChroma = chromaSum / validPx;
      const meanLuma = lumaSum / validPx;
      const stdLuma = Math.sqrt(Math.max(0, lumaSqSum / validPx - meanLuma * meanLuma));
      tileStruct[idx] = meanGrad * 0.58 + stdLuma * 0.28 + meanChroma * 0.14;
      tileChange[idx] = hasPrev ? (changeSum / validPx) : 0;
    }
  }

  // Estimate blank-tabletop baseline structure from lower quartile of valid off-board tiles
  const validStructVals = [];
  for (let i = 0; i < tileCount; i++) {
    if (tileValid[i]) validStructVals.push(tileStruct[i]);
  }
  if (!validStructVals.length) return [];
  validStructVals.sort((a, b) => a - b);
  const baselineStruct = validStructVals[Math.floor(validStructVals.length * 0.35)] ?? 0;

  const tileScore = new Float32Array(tileCount);
  const activeMask = new Uint8Array(tileCount);
  const changedMask = new Uint8Array(tileCount);
  // Require meaningful printed-cardboard texture above blank tabletop baseline so empty white
  // table glare or shadows NEVER generate bogus empty off-board highlight spots!
  const structThreshold = Math.max(16.5, baselineStruct * 1.55 + 6.0);
  const changeThreshold = 16.5;

  for (let i = 0; i < tileCount; i++) {
    if (!tileValid[i]) continue;
    const s = tileStruct[i];
    const ch = tileChange[i];
    const isChanged = hasPrev && ch >= changeThreshold;
    const isPrinted = s >= structThreshold;
    if (!isChanged && !isPrinted) continue;
    activeMask[i] = 1;
    if (isChanged) changedMask[i] = 1;
    tileScore[i] = (isPrinted ? (s - baselineStruct) : 0) + (isChanged ? ch * 2.1 : 0);
  }

  // 4-connected component clustering of active tiles -> crisp tabletop bounding boxes
  const visited = new Uint8Array(tileCount);
  const clusters = [];
  const queue = new Int32Array(tileCount);

  for (let i = 0; i < tileCount; i++) {
    if (!activeMask[i] || visited[i]) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    visited[i] = 1;

    let minTx = tilesX;
    let maxTx = -1;
    let minTy = tilesY;
    let maxTy = -1;
    let chMinTx = tilesX;
    let chMaxTx = -1;
    let chMinTy = tilesY;
    let chMaxTy = -1;
    let scoreSum = 0;
    let peakScore = 0;
    let size = 0;
    let changedCount = 0;

    while (head < tail) {
      const cur = queue[head++];
      const tx = cur % tilesX;
      const ty = (cur - tx) / tilesX;
      minTx = Math.min(minTx, tx);
      maxTx = Math.max(maxTx, tx);
      minTy = Math.min(minTy, ty);
      maxTy = Math.max(maxTy, ty);
      scoreSum += tileScore[cur];
      if (tileScore[cur] > peakScore) peakScore = tileScore[cur];
      if (changedMask[cur]) {
        changedCount++;
        chMinTx = Math.min(chMinTx, tx);
        chMaxTx = Math.max(chMaxTx, tx);
        chMinTy = Math.min(chMinTy, ty);
        chMaxTy = Math.max(chMaxTy, ty);
      }
      size++;

      const neighbors = [
        tx > 0 ? cur - 1 : -1,
        tx + 1 < tilesX ? cur + 1 : -1,
        ty > 0 ? cur - tilesX : -1,
        ty + 1 < tilesY ? cur + tilesX : -1,
      ];
      for (const n of neighbors) {
        if (n >= 0 && activeMask[n] && !visited[n]) {
          visited[n] = 1;
          queue[tail++] = n;
        }
      }
    }

    const hasChange = changedCount > 0;
    // Require at least 2 tiles for static tabletop structure (single-tile noise rejected unless clearly changed!)
    if (size < 2 && !hasChange) continue;
    // Reject near-blank low-texture areas even if lighting shifted slightly on empty tabletop
    let meanClusterStruct = 0;
    for (let ty = minTy; ty <= maxTy; ty++) {
      for (let tx = minTx; tx <= maxTx; tx++) {
        const idx2 = ty * tilesX + tx;
        if (activeMask[idx2]) meanClusterStruct += tileStruct[idx2];
      }
    }
    meanClusterStruct /= Math.max(1, size);
    if (meanClusterStruct < Math.max(11.5, baselineStruct * 1.25 + 3.0)) continue;
    // When a broad printed cluster has a localized fresh change (e.g. new wound/Larva on one board),
    // tighten the reticle smoothly around the changed sub-area!
    const useChangedBounds = hasChange && size >= 4 && changedCount < size;
    const x0 = (useChangedBounds ? chMinTx : minTx) / tilesX;
    const x1 = ((useChangedBounds ? chMaxTx : maxTx) + 1) / tilesX;
    const y0 = (useChangedBounds ? chMinTy : minTy) / tilesY;
    const y1 = ((useChangedBounds ? chMaxTy : maxTy) + 1) / tilesY;
    const cw = Math.min(0.36, Math.max(0.08, x1 - x0));
    const ch = Math.min(0.36, Math.max(0.09, y1 - y0));
    const cx = (x0 + x1) / 2;
    const cy = (y0 + y1) / 2;
    if (isExcluded(cx, cy)) continue;

    clusters.push({
      cx: Math.round(cx * 10000) / 10000,
      cy: Math.round(cy * 10000) / 10000,
      cw: Math.round(cw * 10000) / 10000,
      ch: Math.round(ch * 10000) / 10000,
      rawScore: peakScore * 0.65 + (scoreSum / size) * 0.35 + (hasChange ? 25 : 0),
      changed: hasChange,
    });
  }

  if (!clusters.length) return [];
  clusters.sort((a, b) => b.rawScore - a.rawScore);
  const topScore = Math.max(1, clusters[0].rawScore);
  return clusters.slice(0, maxSpots).map(c => ({
    cx: c.cx,
    cy: c.cy,
    cw: c.cw,
    ch: c.ch,
    changed: c.changed,
    category: c.changed ? "player" : "player",
    label: c.changed ? "TABLETOP ACTIVITY" : "CREW BOARD",
    weight: Math.round(Math.min(1, Math.max(0.45, 0.45 + 0.55 * (c.rawScore / topScore))) * 1000) / 1000,
  }));
}

// Verify whether a candidate normalized camera spot `{ cx, cy, cw, ch }` actually sits over
// non-empty tabletop content (printed board, tokens, cards) rather than blank empty table surface.
export function isCameraSpotPopulated(currRgb, gridW, gridH, spot, { minGrad = 8.5, minStd = 13.5 } = {}) {
  if (!currRgb || !spot || gridW < 16 || gridH < 12) return true;
  const expectedLen = gridW * gridH * 3;
  if (currRgb.length !== expectedLen) return true;
  const x0 = Math.max(0, Math.floor((spot.cx - spot.cw * 0.5) * gridW));
  const x1 = Math.min(gridW - 1, Math.ceil((spot.cx + spot.cw * 0.5) * gridW));
  const y0 = Math.max(0, Math.floor((spot.cy - spot.ch * 0.5) * gridH));
  const y1 = Math.min(gridH - 1, Math.ceil((spot.cy + spot.ch * 0.5) * gridH));
  if (x1 <= x0 || y1 <= y0) return false;
  let count = 0;
  let gradSum = 0;
  let lumaSum = 0;
  let lumaSqSum = 0;
  for (let y = y0; y < y1; y++) {
    const yn = Math.min(gridH - 1, y + 1);
    for (let x = x0; x < x1; x++) {
      const xr = Math.min(gridW - 1, x + 1);
      const p = (y * gridW + x) * 3;
      const r = currRgb[p], g = currRgb[p + 1], b = currRgb[p + 2];
      const luma = (r * 77 + g * 150 + b * 29) / 256;
      lumaSum += luma;
      lumaSqSum += luma * luma;
      const pr = (y * gridW + xr) * 3;
      const pd = (yn * gridW + x) * 3;
      const gx = (Math.abs(r - currRgb[pr]) + Math.abs(g - currRgb[pr + 1]) + Math.abs(b - currRgb[pr + 2])) / 3;
      const gy = (Math.abs(r - currRgb[pd]) + Math.abs(g - currRgb[pd + 1]) + Math.abs(b - currRgb[pd + 2])) / 3;
      gradSum += gx + gy;
      count++;
    }
  }
  if (count < 4) return false;
  const meanGrad = gradSum / count;
  const meanLuma = lumaSum / count;
  const stdLuma = Math.sqrt(Math.max(0, lumaSqSum / count - meanLuma * meanLuma));
  return meanGrad >= minGrad || stdLuma >= minStd;
}
