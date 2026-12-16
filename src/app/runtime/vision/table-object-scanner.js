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

function downsampleRgba(frame, maxDim = 320, targetWidth = null, targetHeight = null) {
  const scale = (targetWidth && targetHeight)
    ? targetWidth / Math.max(1, frame.width)
    : Math.min(1, maxDim / Math.max(frame.width, frame.height));
  const w = targetWidth ? Math.max(16, Math.round(targetWidth)) : Math.max(16, Math.round(frame.width * scale));
  const h = targetHeight ? Math.max(16, Math.round(targetHeight)) : Math.max(16, Math.round(frame.height * scale));
  const rgba = new Uint8ClampedArray(w * h * 4);
  const src = frame.rgba;
  const sxStep = frame.width / w;
  const syStep = frame.height / h;
  for (let y = 0; y < h; y++) {
    const sy = Math.min(frame.height - 1, Math.floor((y + 0.5) * syStep));
    for (let x = 0; x < w; x++) {
      const sx = Math.min(frame.width - 1, Math.floor((x + 0.5) * sxStep));
      const si = (sy * frame.width + sx) * 4;
      const di = (y * w + x) * 4;
      rgba[di] = src[si];
      rgba[di + 1] = src[si + 1];
      rgba[di + 2] = src[si + 2];
      rgba[di + 3] = 255;
    }
  }
  return { width: w, height: h, rgba, scale: w / Math.max(1, frame.width) };
}

// Structured-light 3D cue extractor from an active projector pattern pair (F_dark, F_pattern).
// On the flat tabletop z=0, projected checker/stripe cells align with their expected phase.
// Any raised 3D object (building or miniature, even unpainted grey/white on a white table!)
// shifts the projected light across cell boundaries (lighting up expected-dark cells!) AND
// casts a hard projector shadow in expected-bright cells.
function computeActivePattern3dCue(darkSmall, patternSmall, patternSpec = {}, insideMask = null) {
  const w = darkSmall.width;
  const h = darkSmall.height;
  const mode = patternSpec?.mode || "checker";
  const cols = Math.max(4, Math.min(32, Number(patternSpec?.cols) || 16));
  const rows = Math.max(4, Math.min(24, Number(patternSpec?.rows) || 10));
  const total = w * h;
  const deltaLum = new Float32Array(total);
  const expectedState = new Int8Array(total); // 1 = bright cell interior, -1 = dark cell interior, 0 = border/outside

  const brightSamples = [];
  const darkSamples = [];
  for (let y = 0; y < h; y++) {
    const v = (y + 0.5) / h;
    const fy = v * rows;
    const ry = fy - Math.floor(fy);
    const cellR = Math.floor(fy);
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      if (insideMask && !insideMask[idx]) continue;
      const off = idx * 4;
      const yDark = 0.299 * darkSmall.rgba[off] + 0.587 * darkSmall.rgba[off + 1] + 0.114 * darkSmall.rgba[off + 2];
      const yPat = 0.299 * patternSmall.rgba[off] + 0.587 * patternSmall.rgba[off + 1] + 0.114 * patternSmall.rgba[off + 2];
      const dl = yPat - yDark;
      deltaLum[idx] = dl;

      if (mode === "bright") {
        expectedState[idx] = 1;
        if ((x & 1) === 0 && (y & 1) === 0) brightSamples.push(dl);
        continue;
      }
      const u = (x + 0.5) / w;
      const fx = u * cols;
      const rx = fx - Math.floor(fx);
      const cellC = Math.floor(fx);
      const margin = mode === "stripes"
        ? Math.min(rx, 1 - rx)
        : Math.min(rx, 1 - rx, ry, 1 - ry);
      if (margin < 0.14) continue;
      const isBright = mode === "stripes" ? (cellC % 2 === 0) : ((cellR + cellC) % 2 === 0);
      expectedState[idx] = isBright ? 1 : -1;
      if ((x & 1) === 0 && (y & 1) === 0) {
        if (isBright) brightSamples.push(dl);
        else darkSamples.push(dl);
      }
    }
  }

  // Per-row median bright/dark lift cancels DLP color-wheel horizontal banding!
  const rowBright = new Float32Array(h);
  const rowDark = new Float32Array(h);
  const rowContrast = new Float32Array(h);
  const allBright = [];
  const allDark = [];
  for (let y = 0; y < h; y++) {
    const rb = [];
    const rd = [];
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      const st = expectedState[idx];
      if (st === 1) { rb.push(deltaLum[idx]); if ((x & 1) === 0 && (y & 1) === 0) allBright.push(deltaLum[idx]); }
      else if (st === -1) { rd.push(deltaLum[idx]); if ((x & 1) === 0 && (y & 1) === 0) allDark.push(deltaLum[idx]); }
    }
    rb.sort((a, b) => a - b);
    rd.sort((a, b) => a - b);
    rowBright[y] = rb.length ? rb[Math.floor(rb.length * 0.5)] : 0;
    rowDark[y] = rd.length ? rd[Math.floor(rd.length * 0.5)] : 0;
    rowContrast[y] = rowBright[y] - rowDark[y];
  }

  allBright.sort((a, b) => a - b);
  allDark.sort((a, b) => a - b);
  const medBright = allBright[Math.floor(allBright.length * 0.5)] ?? 0;
  const medDark = allDark.length ? (allDark[Math.floor(allDark.length * 0.5)] ?? 0) : 0;
  const contrast = medBright - medDark;
  if (contrast < 14) {
    return { valid: false, contrast, phaseShiftMask: null, occludedBrightMask: null };
  }

  // phaseShiftMask: expected-dark cells that jumped bright -> pure 3D elevated geometry (NEVER cast shadow!)
  // occludedBrightMask: expected-bright cells that stayed dark -> 3D object body OR cast shadow (confirms real 3D height!)
  const phaseShiftMask = new Uint8Array(total);
  const occludedBrightMask = new Uint8Array(total);

  for (let y = 0; y < h; y++) {
    const rDark = rowContrast[y] >= 14 ? rowDark[y] : medDark;
    const rCont = rowContrast[y] >= 14 ? rowContrast[y] : contrast;
    const phaseCut = rDark + rCont * 0.42;
    const shadowCut = rDark + rCont * 0.30;
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      const i = rowOff + x;
      const st = expectedState[i];
      if (st === -1 && deltaLum[i] >= phaseCut) {
        phaseShiftMask[i] = 1;
      } else if (st === 1 && deltaLum[i] <= shadowCut) {
        occludedBrightMask[i] = 1;
      }
    }
  }

  return { valid: true, contrast, phaseShiftMask, occludedBrightMask };
}

function perceptualDiff(r1, g1, b1, r2, g2, b2) {
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  const dRG = (r1 - g1) - (r2 - g2);
  const dBG = (b1 - g1) - (b2 - g2);
  return Math.sqrt(0.30 * dr * dr + 0.59 * dg * dg + 0.11 * db * db + 0.48 * (dRG * dRG + dBG * dBG));
}

function buildDilatedProjectorBinaryMask(projectorMask, w, h, dilateRadius = 4) {
  if (!projectorMask) return null;
  const bin = new Uint8Array(w * h);
  if (projectorMask instanceof Uint8Array && projectorMask.length === w * h) {
    for (let i = 0; i < w * h; i++) bin[i] = projectorMask[i] ? 1 : 0;
  } else if (projectorMask.rgba && projectorMask.width > 0 && projectorMask.height > 0) {
    const pw = projectorMask.width;
    const ph = projectorMask.height;
    const src = projectorMask.rgba;
    const sxStep = pw / w;
    const syStep = ph / h;
    for (let y = 0; y < h; y++) {
      const sy = Math.min(ph - 1, Math.floor((y + 0.5) * syStep));
      for (let x = 0; x < w; x++) {
        const sx = Math.min(pw - 1, Math.floor((x + 0.5) * sxStep));
        const off = (sy * pw + sx) * 4;
        const a = src[off + 3];
        const lum = src[off] + src[off + 1] + src[off + 2];
        if (a > 12 && lum > 28) bin[y * w + x] = 1;
      }
    }
  } else {
    return null;
  }
  return dilateRadius > 0 ? morphOp(bin, w, h, dilateRadius, true) : bin;
}

function buildDiffMask(refSmall, curSmall, {
  tableContour = null,
  threshold = null,
  closeRadius = 2,
  openRadius = 1,
  suppressShadows = true,
  suppressProjectedOverlays = false,
  projectorMask = null,
  patternSmall = null,
  patternSpec = null,
  noiseMultiplier = 3.5,
  minCut = 22,
} = {}) {
  const w = refSmall.width;
  const h = refSmall.height;
  const diffs = new Float32Array(w * h);
  const insideMask = new Uint8Array(w * h);
  const contourXY = Array.isArray(tableContour) && tableContour.length >= 3
    ? tableContour.map(([x, y]) => ({ x, y }))
    : null;
  const projBin = buildDilatedProjectorBinaryMask(projectorMask, w, h, 3);

  // Per-channel median tabletop white-balance & auto-exposure normalization:
  // Neutralizes day-vs-night room lighting shifts & USB webcam auto-exposure drift
  // (e.g. calibrated at night under cool LEDs, played during daytime under warm daylight!)
  // without ever hiding dark or colored physical miniatures (<15% of tabletop area).
  let gainR = 1;
  let gainG = 1;
  let gainB = 1;
  if (!patternSmall) {
    const ratR = [];
    const ratG = [];
    const ratB = [];
    for (let y = 2; y < h - 2; y += 3) {
      const ny = (y + 0.5) / h;
      for (let x = 2; x < w - 2; x += 3) {
        const idx = y * w + x;
        if (projBin && projBin[idx]) continue;
        if (contourXY && !pointInPolygonXY({ x: (x + 0.5) / w, y: ny }, contourXY)) continue;
        const off = idx * 4;
        const cr = curSmall.rgba[off];
        const cg = curSmall.rgba[off + 1];
        const cb = curSmall.rgba[off + 2];
        const rr = refSmall.rgba[off];
        const rg = refSmall.rgba[off + 1];
        const rb = refSmall.rgba[off + 2];
        // Skip near-black unlit borders/mats and strong foreground/shadow changes (>45/255)
        // so dark terrain buildings & harsh cast shadows never bias tabletop white-balance!
        if (
          cr >= 35 && cg >= 35 && cb >= 35 && rr >= 35 && rg >= 35 && rb >= 35 &&
          Math.abs(cr - rr) < 45 && Math.abs(cg - rg) < 45 && Math.abs(cb - rb) < 45
        ) {
          ratR.push(rr / cr);
          ratG.push(rg / cg);
          ratB.push(rb / cb);
        }
      }
    }
    if (ratR.length >= 40) {
      ratR.sort((a, b) => a - b);
      ratG.sort((a, b) => a - b);
      ratB.sort((a, b) => a - b);
      const mid = Math.floor(ratR.length * 0.5);
      gainR = Math.min(1.45, Math.max(0.68, ratR[mid]));
      gainG = Math.min(1.45, Math.max(0.68, ratG[mid]));
      gainB = Math.min(1.45, Math.max(0.68, ratB[mid]));
    }
  }

  const sampleDiffs = [];
  for (let y = 0; y < h; y++) {
    const ny = (y + 0.5) / h;
    for (let x = 0; x < w; x++) {
      const nx = (x + 0.5) / w;
      const idx = y * w + x;
      if (contourXY && !pointInPolygonXY({ x: nx, y: ny }, contourXY)) continue;
      insideMask[idx] = 1;
      const off = idx * 4;
      const r1 = Math.min(255, curSmall.rgba[off] * gainR);
      const g1 = Math.min(255, curSmall.rgba[off + 1] * gainG);
      const b1 = Math.min(255, curSmall.rgba[off + 2] * gainB);
      const r2 = refSmall.rgba[off];
      const g2 = refSmall.rgba[off + 1];
      const b2 = refSmall.rgba[off + 2];
      let d = perceptualDiff(r1, g1, b1, r2, g2, b2);

      // 1. Exact Known-Projector Self-Illumination Subtraction (objectives, move rings, rulers, labels!):
      //    Projector light is purely additive (plus DLP color-wheel rolling-shutter tinting).
      //    Inside any pixel currently projected by TT-Beamer, reject pixels that did not genuinely
      //    darken/occlude the tabletop (physical opaque miniatures drop luminance/channels strongly!).
      if (projBin && projBin[idx] && d > 8) {
        const yRef = 0.299 * r2 + 0.587 * g2 + 0.114 * b2;
        const yCur = 0.299 * r1 + 0.587 * g1 + 0.114 * b1;
        const minDelta = Math.min(r1 - r2, g1 - g2, b1 - b2);
        const maxDelta = Math.max(r1 - r2, g1 - g2, b1 - b2);
        // Any additive brightening, white/blue ring stroke, or DLP color-wheel tint where luminance
        // does not drop substantially below the empty table is projector self-illumination!
        // Preserve solid dark miniature cores (yCur < 58% of bright table) even when a white base
        // ring overlaps the rim, breaking the ring-eats-base oscillation feedback loop!
        const isDarkPhysicalCore = yRef >= 85 && yCur < yRef * 0.58 && maxDelta <= 12;
        const isPureProjectorLight = !isDarkPhysicalCore && (
          yCur >= yRef - 16 ||
          (minDelta >= -24 && maxDelta >= 6) ||
          (yRef >= 95 && yCur >= yRef * 0.78 && maxDelta >= -4)
        );
        if (isPureProjectorLight) {
          d *= 0.04;
        }
      }

      // 2. Fallback Continuous Live-Track Additive Projector Guard (even without explicit mask):
      //    On light/bright tables (yRef >= 95), physical opaque miniatures darken/color the table;
      //    only the beamer makes a bright tabletop glow brighter without channels dropping!
      if (suppressProjectedOverlays && d > 10) {
        const yRef = 0.299 * r2 + 0.587 * g2 + 0.114 * b2;
        const yCur = 0.299 * r1 + 0.587 * g1 + 0.114 * b1;
        const minDelta = Math.min(r1 - r2, g1 - g2, b1 - b2);
        const maxDelta = Math.max(r1 - r2, g1 - g2, b1 - b2);
        const maxCur = Math.max(r1, g1, b1);
        const minCur = Math.min(r1, g1, b1);
        const satCur = maxCur > 15 ? (maxCur - minCur) / maxCur : 0;
        const maxRef = Math.max(r2, g2, b2);
        const minRef = Math.min(r2, g2, b2);
        const satRef = maxRef > 15 ? (maxRef - minRef) / maxRef : 0;
        const isBrightAdditiveGlow = yRef >= 95 && yCur > yRef + 4 && minDelta >= -20 && maxDelta >= 10;
        const isSaturatedAdditiveGlow = yRef >= 95 && yCur > yRef - 4 && maxDelta >= 14 && minDelta >= -26 && satCur > satRef + 0.10;
        let isFlatTranslucentWash = false;
        if (yRef >= 95 && yCur >= yRef * 0.80 && minDelta >= -36 && maxDelta >= -10) {
          let addedTex = false;
          if (x > 0 && x + 1 < w && y > 0 && y + 1 < h) {
            const lumAt = (buf, px, py) => {
              const o = (py * w + px) * 4;
              return 0.299 * buf[o] + 0.587 * buf[o + 1] + 0.114 * buf[o + 2];
            };
            const gCur = Math.abs(lumAt(curSmall.rgba, x + 1, y) - lumAt(curSmall.rgba, x - 1, y))
              + Math.abs(lumAt(curSmall.rgba, x, y + 1) - lumAt(curSmall.rgba, x, y - 1));
            const gRef = Math.abs(lumAt(refSmall.rgba, x + 1, y) - lumAt(refSmall.rgba, x - 1, y))
              + Math.abs(lumAt(refSmall.rgba, x, y + 1) - lumAt(refSmall.rgba, x, y - 1));
            if (gCur > gRef + 14) addedTex = true;
          }
          isFlatTranslucentWash = !addedTex;
        }
        if (isBrightAdditiveGlow || isSaturatedAdditiveGlow || isFlatTranslucentWash) {
          d *= 0.06;
        }
      }

      // Physics-based cast shadow suppression: a 3D shadow is multiplicative attenuation
      // I_cur = alpha * I_ref (0 < alpha < 1), which keeps channel ratios clustered AND
      // strictly REDUCES local spatial gradients (|grad(cur)| <= |grad(ref)|). Physical 3D
      // objects (weathered khaki bunker roofs, dark crimson tank hulls, stone masonry) add new
      // local texture/edges (|grad(cur)| > |grad(ref)|) and are NEVER erased as shadows!
      if (suppressShadows && d > 10) {
        const yRef = 0.299 * r2 + 0.587 * g2 + 0.114 * b2;
        const yCur = 0.299 * r1 + 0.587 * g1 + 0.114 * b1;
        if (yRef >= 65 && yCur < yRef * 0.92 && r1 <= r2 + 4 && g1 <= g2 + 4 && b1 <= b2 + 6) {
          const rRat = (r1 + 10) / (r2 + 10);
          const gRat = (g1 + 10) / (g2 + 10);
          const bRat = (b1 + 10) / (b2 + 10);
          const maxRat = Math.max(rRat, gRat, bRat);
          const minRat = Math.min(rRat, gRat, bRat);
          const ratioSpread = maxRat - minRat;
          const meanRat = (rRat + gRat + bRat) / 3;
          const maxRef = Math.max(r2, g2, b2);
          const minRef = Math.min(r2, g2, b2);
          const satRef = maxRef > 0 ? (maxRef - minRef) / maxRef : 0;
          const isColoredMatShadow = satRef >= 0.08 && minRat >= 0.40 && meanRat <= 0.92 && ratioSpread <= 0.080;
          const isSoftNeutralShadow = meanRat >= 0.56 && meanRat <= 0.92 && ratioSpread <= 0.055;
          if (isColoredMatShadow || isSoftNeutralShadow) {
            // Check 4-neighbor luminance gradient: cast shadows attenuate texture, never add new detail!
            let addedTexture = false;
            if (x > 0 && x + 1 < w && y > 0 && y + 1 < h) {
              const lumAt = (buf, px, py) => {
                const o = (py * w + px) * 4;
                return 0.299 * buf[o] + 0.587 * buf[o + 1] + 0.114 * buf[o + 2];
              };
              const gCur = Math.abs(lumAt(curSmall.rgba, x + 1, y) - lumAt(curSmall.rgba, x - 1, y))
                + Math.abs(lumAt(curSmall.rgba, x, y + 1) - lumAt(curSmall.rgba, x, y - 1));
              const gRef = Math.abs(lumAt(refSmall.rgba, x + 1, y) - lumAt(refSmall.rgba, x - 1, y))
                + Math.abs(lumAt(refSmall.rgba, x, y + 1) - lumAt(refSmall.rgba, x, y - 1));
              if (gCur > gRef + 14) addedTexture = true;
            }
            if (!addedTexture) {
              d *= 0.05;
            }
          }
        }
      }

      diffs[idx] = d;
      if ((x & 1) === 0 && (y & 1) === 0) sampleDiffs.push(d);
    }
  }

  let cut = threshold;
  if (!Number.isFinite(cut)) {
    sampleDiffs.sort((a, b) => a - b);
    const p50 = sampleDiffs[Math.floor(sampleDiffs.length * 0.5)] ?? 4;
    const p75 = sampleDiffs[Math.floor(sampleDiffs.length * 0.75)] ?? 8;
    const noiseFloor = Math.max(3.5, p75 - p50);
    cut = Math.min(44, Math.max(minCut, p50 + noiseFloor * noiseMultiplier));
  }

  const raw = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    raw[i] = insideMask[i] && diffs[i] >= cut ? 1 : 0;
  }

  // Fuse active projector structured-light 3D cue when available (dark + checker/stripes/bright pair):
  // Promotes low-contrast 3D objects (e.g. unpainted grey/white minis on white tables!) without ever
  // adding flat cast shadows or surface stains.
  let activePatternUsed = false;
  if (patternSmall && patternSmall.width === w && patternSmall.height === h) {
    const cue = computeActivePattern3dCue(curSmall, patternSmall, patternSpec, insideMask);
    if (cue.valid) {
      activePatternUsed = true;
      const softCut = Math.max(9, cut * 0.52);
      const dilatedShadow = cue.occludedBrightMask ? morphOp(cue.occludedBrightMask, w, h, 2, true) : null;
      const cleanPhase = cue.phaseShiftMask ? morphOp(morphOp(cue.phaseShiftMask, w, h, 1, false), w, h, 1, true) : null;
      for (let i = 0; i < w * h; i++) {
        if (!insideMask[i] || raw[i]) continue;
        if (cleanPhase?.[i]) {
          raw[i] = 1;
        } else if (dilatedShadow?.[i] && diffs[i] >= softCut) {
          raw[i] = 1;
        }
      }
    }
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
  return { mask: clean, threshold: cut, activePatternUsed, gainR, gainG, gainB };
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

// Resolve camera 3D position in inches from optional rigPose (for 3D perspective parallax correction).
function resolveCameraPoseIn(rigPose) {
  const cam = rigPose?.camera;
  if (!cam) return null;
  const x = Number(cam.x);
  const y = Number(cam.y);
  const z = Number(cam.z);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) || z <= 8) return null;
  const unit = cam.unit || "in";
  return {
    x: toUnit(x, unit, "in"),
    y: toUnit(y, unit, "in"),
    z: toUnit(z, unit, "in"),
  };
}

// Recover true ground footprint from a 3D building's camera silhouette by trimming the away-from-camera
// roof overhang: for a prism B extruded along camera-parallax lean vector L, B = { q in M : q + L in M }.
function trimTerrainParallaxOverhang(comp, w, h, camPoseIn, boardWIn, boardHIn, heightEstIn) {
  if (!camPoseIn || camPoseIn.z <= heightEstIn + 10) return comp;
  const cxIn = ((comp.cx + 0.5) / w) * boardWIn;
  const cyIn = ((comp.cy + 0.5) / h) * boardHIn;
  const factor = heightEstIn / Math.max(10, camPoseIn.z - heightEstIn);
  const leanXpx = ((cxIn - camPoseIn.x) * factor) * (w / boardWIn);
  const leanYpx = ((cyIn - camPoseIn.y) * factor) * (h / boardHIn);
  const leanLen = Math.hypot(leanXpx, leanYpx);
  if (leanLen < 1.5) return comp;

  // Measure component extent along the lean axis so thin walls are never over-eroded
  const ux = leanXpx / leanLen;
  const uy = leanYpx / leanLen;
  let minP = Infinity;
  let maxP = -Infinity;
  for (const idx of comp.pixels) {
    const px = idx % w;
    const py = (idx - px) / w;
    const p = px * ux + py * uy;
    if (p < minP) minP = p;
    if (p > maxP) maxP = p;
  }
  const extentPx = Math.max(1, maxP - minP);
  const cappedLen = Math.min(leanLen * 0.85, extentPx * 0.42);
  if (cappedLen < 1.2) return comp;

  const bw = comp.maxX - comp.minX + 3;
  const bh = comp.maxY - comp.minY + 3;
  const local = new Uint8Array(bw * bh);
  for (const idx of comp.pixels) {
    const lx = (idx % w) - comp.minX + 1;
    const ly = Math.floor(idx / w) - comp.minY + 1;
    local[ly * bw + lx] = 1;
  }

  const tryStep = (scaleFrac) => {
    const sx = Math.round(ux * cappedLen * scaleFrac);
    const sy = Math.round(uy * cappedLen * scaleFrac);
    if (sx === 0 && sy === 0) return null;
    const kept = [];
    let minX = w, maxX = 0, minY = h, maxY = 0, sumX = 0, sumY = 0;
    for (const idx of comp.pixels) {
      const gx = idx % w;
      const gy = (idx - gx) / w;
      const nx = gx - comp.minX + 1 + sx;
      const ny = gy - comp.minY + 1 + sy;
      if (nx >= 0 && nx < bw && ny >= 0 && ny < bh && local[ny * bw + nx]) {
        kept.push(idx);
        sumX += gx;
        sumY += gy;
        if (gx < minX) minX = gx;
        if (gx > maxX) maxX = gx;
        if (gy < minY) minY = gy;
        if (gy > maxY) maxY = gy;
      }
    }
    if (kept.length < comp.pixels.length * 0.42 || kept.length < 16) return null;
    return {
      pixels: kept,
      area: kept.length,
      minX,
      maxX,
      minY,
      maxY,
      cx: sumX / kept.length,
      cy: sumY / kept.length,
    };
  };

  return tryStep(1.0) || tryStep(0.55) || comp;
}

// ---------------------------------------------------------------------------
// 1. Zero-Training Terrain Scanner: diff(emptyTable, tableWithBuildings)
// ---------------------------------------------------------------------------

export function scanTerrainFromFrames(emptyFrame, terrainFrame, {
  tableContour = null,
  physicalSize = { width: 44, height: 30, unit: "in" },
  rigPose = null,
  patternFrame = null,
  patternSpec = null,
  minSpanIn = 2.2,
  maxAreaFraction = 0.5,
  threshold = null,
} = {}) {
  if (!emptyFrame?.rgba || !terrainFrame?.rgba) {
    throw new Error("Both empty table reference and current table frame are required to scan terrain.");
  }
  const refSmall = downsampleRgba(emptyFrame, 320);
  const curSmall = downsampleRgba(terrainFrame, 320, refSmall.width, refSmall.height);
  const patSmall = patternFrame?.rgba ? downsampleRgba(patternFrame, 320, refSmall.width, refSmall.height) : null;
  const w = refSmall.width;
  const h = refSmall.height;
  // Slightly more sensitive diff for shaded vertical building walls while suppressing cast shadows
  const { mask } = buildDiffMask(refSmall, curSmall, {
    tableContour,
    threshold,
    closeRadius: 3,
    openRadius: 1,
    suppressShadows: true,
    patternSmall: patSmall,
    patternSpec,
    noiseMultiplier: 2.6,
    minCut: 14,
  });
  const components = extractComponents(mask, w, h);

  const boardWIn = toUnit(physicalSize.width, physicalSize.unit, "in");
  const boardHIn = toUnit(physicalSize.height, physicalSize.unit, "in");
  const camPoseIn = resolveCameraPoseIn(rigPose);
  const terrainObjects = [];

  components.sort((a, b) => b.area - a.area);
  for (const rawComp of components) {
    const areaFrac = rawComp.area / (w * h);
    if (areaFrac > maxAreaFraction) continue;
    const rawSpanWIn = ((rawComp.maxX - rawComp.minX + 1) / w) * boardWIn;
    const rawSpanHIn = ((rawComp.maxY - rawComp.minY + 1) / h) * boardHIn;
    if (Math.max(rawSpanWIn, rawSpanHIn) < minSpanIn) continue;

    const kind = Math.min(rawSpanWIn, rawSpanHIn) >= 2.5 ? "blocking" : "cover";
    const heightEstIn = kind === "blocking" ? 4.0 : 2.0;
    const comp = camPoseIn
      ? trimTerrainParallaxOverhang(rawComp, w, h, camPoseIn, boardWIn, boardHIn, heightEstIn)
      : rawComp;

    const spanWIn = ((comp.maxX - comp.minX + 1) / w) * boardWIn;
    const spanHIn = ((comp.maxY - comp.minY + 1) / h) * boardHIn;
    if (Math.max(spanWIn, spanHIn) < minSpanIn * 0.85) continue;

    const polygon = traceComponentPolygon(comp, w, h);
    if (polygon.length < 3) continue;
    const idx = terrainObjects.length;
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

// ---------------------------------------------------------------------------
// 2a. Polar Visual Orientation Descriptor (36 bins x 10 deg) for User-Set "Front" ("Vorne")
//     Captures the visual silhouette & color/luma asymmetry around a figure's base relative to
//     the user's chosen facingDeg, so auto-tracking respects AND tracks physical rotation!
// ---------------------------------------------------------------------------

export function extractPolarOrientationSignature(curFrame, normPos, baseRadiusPx, refFacingDeg = 0, {
  refFrame = null,
} = {}) {
  if (!curFrame?.rgba || !Array.isArray(normPos) || !(baseRadiusPx >= 3)) return null;
  const fw = curFrame.width;
  const fh = curFrame.height;
  const rgba = curFrame.rgba;
  const refRgba = refFrame?.width === fw && refFrame?.height === fh ? refFrame.rgba : null;
  const cx = normPos[0] * fw;
  const cy = normPos[1] * fh;
  const rInner = Math.max(2, baseRadiusPx * 0.25);
  const rOuter = Math.max(rInner + 3, baseRadiusPx * 1.85); // includes protruding wings/weapons/barrels!

  const BINS = 36;
  const sums = new Float64Array(BINS);
  const counts = new Float64Array(BINS);
  const x0 = Math.max(0, Math.floor(cx - rOuter));
  const x1 = Math.min(fw - 1, Math.ceil(cx + rOuter));
  const y0 = Math.max(0, Math.floor(cy - rOuter));
  const y1 = Math.min(fh - 1, Math.ceil(cy + rOuter));

  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const r = Math.hypot(dx, dy);
      if (r < rInner || r > rOuter) continue;
      const off = (y * fw + x) * 4;
      let weight;
      if (refRgba) {
        const diff = perceptualDiff(rgba[off], rgba[off + 1], rgba[off + 2], refRgba[off], refRgba[off + 1], refRgba[off + 2]);
        weight = diff > 14 ? (diff / 100) * (r / Math.max(1, baseRadiusPx)) : 0;
      } else {
        const lum = (0.299 * rgba[off] + 0.587 * rgba[off + 1] + 0.114 * rgba[off + 2]) / 255;
        weight = (1 - lum) * (r / Math.max(1, baseRadiusPx));
      }
      const absDeg = normalizeAngleDeg((Math.atan2(dy, dx) * 180) / Math.PI);
      const relDeg = normalizeAngleDeg(absDeg - refFacingDeg);
      const bin = Math.min(BINS - 1, Math.floor((relDeg / 360) * BINS));
      sums[bin] += weight;
      counts[bin] += 1;
    }
  }

  const raw = new Float64Array(BINS);
  let mean = 0;
  for (let i = 0; i < BINS; i++) {
    raw[i] = counts[i] > 0 ? sums[i] / counts[i] : 0;
    mean += raw[i];
  }
  mean /= BINS;
  let variance = 0;
  for (let i = 0; i < BINS; i++) variance += (raw[i] - mean) ** 2;
  const std = Math.sqrt(variance / BINS);
  const anisotropy = mean > 1e-4 ? Math.min(1, std / (mean + 0.08)) : 0;

  // Smooth lightly [0.25, 0.5, 0.25] & z-normalize for illumination-invariant correlation
  const smoothed = new Float64Array(BINS);
  for (let i = 0; i < BINS; i++) {
    smoothed[i] = 0.25 * raw[(i + BINS - 1) % BINS] + 0.5 * raw[i] + 0.25 * raw[(i + 1) % BINS];
  }
  let sMean = 0;
  for (let i = 0; i < BINS; i++) sMean += smoothed[i];
  sMean /= BINS;
  let normSq = 0;
  for (let i = 0; i < BINS; i++) {
    smoothed[i] -= sMean;
    normSq += smoothed[i] * smoothed[i];
  }
  const norm = Math.sqrt(normSq);
  const bins = Array.from(smoothed, v => Number((norm > 1e-6 ? v / norm : 0).toFixed(4)));
  return {
    refFacingDeg: Number(normalizeAngleDeg(refFacingDeg).toFixed(1)),
    anisotropy: Number(anisotropy.toFixed(4)),
    bins,
  };
}

// Match current 36-bin polar signature (captured at 0 deg) against user's reference signature
// (captured at prevSig.refFacingDeg) to recover exact physical rotation delta!
export function estimateRotationFromSignature(prevSig, curSigZero) {
  if (!prevSig?.bins || !curSigZero?.bins || prevSig.bins.length !== 36 || curSigZero.bins.length !== 36) {
    return null;
  }
  if ((prevSig.anisotropy ?? 0) < 0.08 || (curSigZero.anisotropy ?? 0) < 0.08) {
    return null;
  }
  const BINS = 36;
  const scores = new Float64Array(BINS);
  let bestIdx = 0;
  let bestScore = -Infinity;
  for (let shift = 0; shift < BINS; shift++) {
    let dot = 0;
    for (let i = 0; i < BINS; i++) {
      // curSigZero bin ((i + shift) % 36) corresponds to prevSig bin i when figure faces shift*10 deg!
      dot += prevSig.bins[i] * curSigZero.bins[(i + shift) % BINS];
    }
    scores[shift] = dot;
    if (dot > bestScore) {
      bestScore = dot;
      bestIdx = shift;
    }
  }
  // Find best non-adjacent peak (at least 40 deg away) to check confidence margin
  let secondBest = -Infinity;
  for (let k = 0; k < BINS; k++) {
    const dist = Math.min(Math.abs(k - bestIdx), BINS - Math.abs(k - bestIdx));
    if (dist >= 4 && scores[k] > secondBest) secondBest = scores[k];
  }
  const margin = bestScore - (Number.isFinite(secondBest) ? secondBest : 0);
  if (bestScore < 0.56 || margin < 0.08) return null;

  // Parabolic sub-bin interpolation (~2 deg angular resolution)
  const sPrev = scores[(bestIdx + BINS - 1) % BINS];
  const sCurr = scores[bestIdx];
  const sNext = scores[(bestIdx + 1) % BINS];
  const denom = sPrev - 2 * sCurr + sNext;
  const frac = Math.abs(denom) > 1e-6 ? Math.max(-0.5, Math.min(0.5, 0.5 * (sPrev - sNext) / denom)) : 0;
  const facingDeg = normalizeAngleDeg((bestIdx + frac) * (360 / BINS));
  return { facingDeg: Number(facingDeg.toFixed(1)), confidence: Number(bestScore.toFixed(3)), margin: Number(margin.toFixed(3)) };
}

// Find the maximum inscribed solid circle inside a detected miniature silhouette via Chamfer DT.
// Protruding wings, weapons, claws, and banners have thin DT (1-2px), while the solid circular
// base forms the global maximum inscribed disk — placing base center & radius DEAD-ON the base!
function findInscribedBaseCircle(comp, w, h) {
  if (!comp?.pixels?.length || comp.pixels.length < 6) {
    return { cx: comp.cx, cy: comp.cy, radiusPx: Math.sqrt(Math.max(1, comp.area) / Math.PI) };
  }
  const bw = comp.maxX - comp.minX + 3;
  const bh = comp.maxY - comp.minY + 3;
  const mask = new Uint8Array(bw * bh);
  for (const idx of comp.pixels) {
    const lx = (idx % w) - comp.minX + 1;
    const ly = Math.floor(idx / w) - comp.minY + 1;
    mask[ly * bw + lx] = 1;
  }
  const dt = new Float32Array(bw * bh);
  const INF = 1e6;
  for (let i = 0; i < bw * bh; i++) dt[i] = mask[i] ? INF : 0;
  for (let y = 1; y < bh - 1; y++) {
    for (let x = 1; x < bw - 1; x++) {
      const i = y * bw + x;
      if (!mask[i]) continue;
      dt[i] = Math.min(dt[i], dt[i - 1] + 1, dt[i - bw] + 1, dt[i - bw - 1] + 1.414, dt[i - bw + 1] + 1.414);
    }
  }
  let maxDt = 0;
  for (let y = bh - 2; y >= 1; y--) {
    for (let x = bw - 2; x >= 1; x--) {
      const i = y * bw + x;
      if (!mask[i]) continue;
      dt[i] = Math.min(dt[i], dt[i + 1] + 1, dt[i + bw] + 1, dt[i + bw + 1] + 1.414, dt[i + bw - 1] + 1.414);
      if (dt[i] > maxDt) maxDt = dt[i];
    }
  }
  if (maxDt < 1.2) {
    return { cx: comp.cx, cy: comp.cy, radiusPx: Math.sqrt(comp.area / Math.PI) };
  }
  // Sub-pixel weighted centroid of the core plateau (>= 88% of maxDt)
  const cut = maxDt * 0.88;
  let sumX = 0, sumY = 0, wSum = 0;
  for (let y = 1; y < bh - 1; y++) {
    for (let x = 1; x < bw - 1; x++) {
      const v = dt[y * bw + x];
      if (v >= cut) {
        const wt = (v - cut + 0.15) * (v - cut + 0.15);
        sumX += (x - 1 + comp.minX) * wt;
        sumY += (y - 1 + comp.minY) * wt;
        wSum += wt;
      }
    }
  }
  return {
    cx: wSum > 0 ? sumX / wSum : comp.cx,
    cy: wSum > 0 ? sumY / wSum : comp.cy,
    radiusPx: maxDt,
  };
}

export function estimateMiniatureRotation(comp, curFrame, scale, {
  previousFigure = null,
  newNormPos = null,
  physicalSize = { width: 44, height: 30, unit: "in" },
  refFrame = null,
  baseCenterFull = null,
  baseRadiusFull = null,
  maxSpanIn = null,
} = {}) {
  // Priority 0: Respect user-defined "Front" ("Vorne")!
  // Never let noisy movement vectors overwrite a user-calibrated figure front.
  // If we have a visual polar orientation signature, track real physical turns smoothly!
  if (previousFigure?.facingLockedByUser === true) {
    if (previousFigure.orientationSignature && newNormPos && baseRadiusFull >= 4) {
      const curSigZero = extractPolarOrientationSignature(curFrame, newNormPos, baseRadiusFull, 0, { refFrame });
      const matched = estimateRotationFromSignature(previousFigure.orientationSignature, curSigZero);
      if (matched) {
        return { facingDeg: matched.facingDeg, facingSource: "user-tracked" };
      }
    }
    return {
      facingDeg: previousFigure.facingDeg ?? 0,
      facingSource: previousFigure.facingSource === "user-tracked" ? "user-tracked" : "manual",
    };
  }
  const fw = curFrame.width;
  const fh = curFrame.height;
  const rgba = curFrame.rgba;
  const refRgba = refFrame?.width === fw && refFrame?.height === fh ? refFrame.rgba : null;

  // Map component bounding box to full-res frame for crisp front-pip & shape detail!
  const cxFull = baseCenterFull ? baseCenterFull.x : (comp.cx + 0.5) / scale;
  const cyFull = baseCenterFull ? baseCenterFull.y : (comp.cy + 0.5) / scale;
  const radXFull = Math.max(4, ((comp.maxX - comp.minX + 1) * 0.5) / scale);
  const radYFull = Math.max(4, ((comp.maxY - comp.minY + 1) * 0.5) / scale);
  const meanRad = (radXFull + radYFull) * 0.5;
  const baseRad = Math.min(radXFull, radYFull) * 0.55 + meanRad * 0.45;

  // Compute 2D covariance for elongated vehicles/tanks vs compact round infantry bases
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
  const elong = lam1 / lam2;

  const boardWIn = toUnit(physicalSize.width, physicalSize.unit, "in");
  const boardHIn = toUnit(physicalSize.height, physicalSize.unit, "in");
  const hSmall = Math.max(16, Math.round(fh * scale));
  const pxPerInX = wSmall / Math.max(1, boardWIn);
  const pxPerInY = hSmall / Math.max(1, boardHIn);

  // Measure rotation-invariant extent along the PCA major axis (so diagonal 35°-45° tanks keep full length!)
  const majorRad = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
  const mux = Math.cos(majorRad);
  const muy = Math.sin(majorRad);
  let minMajorIn = Infinity;
  let maxMajorIn = -Infinity;
  for (const idx of comp.pixels) {
    const dxIn = ((idx % wSmall) - comp.cx) / pxPerInX;
    const dyIn = (Math.floor(idx / wSmall) - comp.cy) / pxPerInY;
    const pIn = dxIn * mux + dyIn * muy;
    if (pIn < minMajorIn) minMajorIn = pIn;
    if (pIn > maxMajorIn) maxMajorIn = pIn;
  }
  const majorSpanIn = Number.isFinite(maxMajorIn - minMajorIn) ? (maxMajorIn - minMajorIn) : 0;
  const estSpanIn = Number.isFinite(maxSpanIn)
    ? Math.max(maxSpanIn, majorSpanIn)
    : majorSpanIn;

  // Large elongated vehicles/tanks skip front-pip (so protruding pale barrels aren't mistaken for a base pip).
  // Compact elongated vehicles/bikes/light tanks without a front-pip still fall through to PCA "shape"!
  const isLargeVehicle = elong >= 1.58 && majorSpanIn >= 2.65;
  const isElongatedVehicle = isLargeVehicle || (elong >= 2.12 && majorSpanIn >= 1.70) || (elong >= 1.62 && majorSpanIn >= 2.25);

  let moveHeading = null;
  if (previousFigure && newNormPos) {
    const moveDistIn = measureBoardDistance(previousFigure.position, newNormPos, physicalSize, "in").distance;
    if (moveDistIn >= 0.45) {
      moveHeading = normalizeAngleDeg(
        (Math.atan2(newNormPos[1] - previousFigure.position[1], newNormPos[0] - previousFigure.position[0]) * 180) / Math.PI,
      );
    }
  }

  // Cue 1 (for compact round infantry/character bases): Directional Front-Pip on base rim
  if (!isLargeVehicle && estSpanIn <= 2.75) {
    const rInner = baseRad * 0.50;
    const rOuter = baseRad * 1.22;
    const x0 = Math.max(0, Math.floor(cxFull - rOuter));
    const x1 = Math.min(fw - 1, Math.ceil(cxFull + rOuter));
    const y0 = Math.max(0, Math.floor(cyFull - rOuter));
    const y1 = Math.min(fh - 1, Math.ceil(cyFull + rOuter));

    // Build fast foreground lookup for this component so tabletop mat pixels NEVER masquerade as a pip
    const fgSet = new Set(comp.pixels);
    const rimSamples = [];
    let sumR = 0, sumG = 0, sumB = 0;
    for (let y = y0; y <= y1; y++) {
      const sy = Math.min(Math.max(0, Math.floor(y * scale)), Math.max(16, Math.round(fh * scale)) - 1);
      for (let x = x0; x <= x1; x++) {
        const dist = Math.hypot(x - cxFull, y - cyFull);
        if (dist < rInner || dist > rOuter) continue;
        const off = (y * fw + x) * 4;
        const r = rgba[off];
        const g = rgba[off + 1];
        const b = rgba[off + 2];
        const refDiff = refRgba
          ? perceptualDiff(r, g, b, refRgba[off], refRgba[off + 1], refRgba[off + 2])
          : 50;
        // Include pixels inside the foreground mask OR clearly different from the tabletop right on the rim
        const sx = Math.min(Math.max(0, Math.floor(x * scale)), wSmall - 1);
        const onFg = fgSet.has(sy * wSmall + sx) || refDiff >= 24;
        if (!onFg) continue;
        const luma = 0.299 * r + 0.587 * g + 0.114 * b;
        const maxC = Math.max(r, g, b);
        const minC = Math.min(r, g, b);
        const sat = maxC > 0 ? (maxC - minC) / maxC : 0;
        sumR += r; sumG += g; sumB += b;
        rimSamples.push({ x, y, r, g, b, luma, sat, refDiff });
      }
    }

    if (rimSamples.length >= 14) {
      const avgR = sumR / rimSamples.length;
      const avgG = sumG / rimSamples.length;
      const avgB = sumB / rimSamples.length;
      const lumas = rimSamples.map(s => s.luma).sort((a, b) => a - b);
      const medLuma = lumas[Math.floor(lumas.length * 0.5)];

      // Pass A: Bright white / pale front-arc dot painted on the base rim (most reliable in 3D lighting!)
      const whiteScored = rimSamples
        .map(s => ({
          ...s,
          score: (s.luma - medLuma) * Math.max(0, 1 - s.sat * 1.4),
        }))
        .sort((a, b) => b.score - a.score);
      const topWhiteN = Math.max(3, Math.min(10, Math.floor(whiteScored.length * 0.04)));
      const topWhite = whiteScored.slice(0, topWhiteN);
      const topWhiteLuma = topWhite.reduce((sum, p) => sum + p.luma, 0) / topWhite.length;
      const topWhiteSat = topWhite.reduce((sum, p) => sum + p.sat, 0) / topWhite.length;
      const topWhiteScore = topWhite.reduce((sum, p) => sum + p.score, 0) / topWhite.length;
      const medWhiteScore = whiteScored[Math.floor(whiteScored.length * 0.5)].score;

      if (topWhiteLuma >= 182 && topWhiteSat <= 0.24 && topWhiteScore - medWhiteScore >= 36) {
        let vx = 0, vy = 0, wSum = 0;
        for (const p of topWhite) {
          const ang = Math.atan2(p.y - cyFull, p.x - cxFull);
          const wt = Math.max(1, p.score);
          vx += Math.cos(ang) * wt;
          vy += Math.sin(ang) * wt;
          wSum += wt;
        }
        const resultant = wSum > 0 ? Math.hypot(vx, vy) / wSum : 0;
        if (resultant >= 0.78) {
          return {
            facingDeg: Number(normalizeAngleDeg((Math.atan2(vy, vx) * 180) / Math.PI).toFixed(1)),
            facingSource: "front-pip",
          };
        }
      }

      // Pass B: General high-contrast colored pip (e.g., yellow/green pip on dark base)
      const contrastScored = rimSamples
        .map(s => ({
          ...s,
          contrast: perceptualDiff(s.r, s.g, s.b, avgR, avgG, avgB),
        }))
        .sort((a, b) => b.contrast - a.contrast);
      const topCount = Math.max(3, Math.min(12, Math.floor(contrastScored.length * 0.05)));
      const top = contrastScored.slice(0, topCount);
      const medianContrast = contrastScored[Math.floor(contrastScored.length * 0.5)].contrast;
      const topMean = top.reduce((s, p) => s + p.contrast, 0) / top.length;
      if (topMean - medianContrast >= 58) {
        let vx = 0, vy = 0, wSum = 0;
        for (const p of top) {
          const ang = Math.atan2(p.y - cyFull, p.x - cxFull);
          vx += Math.cos(ang) * p.contrast;
          vy += Math.sin(ang) * p.contrast;
          wSum += p.contrast;
        }
        const resultant = wSum > 0 ? Math.hypot(vx, vy) / wSum : 0;
        if (resultant >= 0.84) {
          return {
            facingDeg: Number(normalizeAngleDeg((Math.atan2(vy, vx) * 180) / Math.PI).toFixed(1)),
            facingSource: "front-pip",
          };
        }
      }
    }
  }

  // Cue 2: Elongated Shape PCA + Tip Skewness & Barrel Reach (tanks, bikes, cavalry, gun barrels)
  if (isElongatedVehicle) {
    let angleRad = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
    const ux = Math.cos(angleRad);
    const uy = Math.sin(angleRad);
    // Compute 3rd central moment (skewness) AND forward-barrel extreme reach along major axis
    let skew = 0;
    let maxPos = 0;
    let maxNeg = 0;
    const sigma = Math.sqrt(lam1);
    for (const idx of comp.pixels) {
      const dx = (idx % wSmall) - comp.cx;
      const dy = Math.floor(idx / wSmall) - comp.cy;
      const proj = dx * ux + dy * uy;
      skew += proj * proj * proj;
      if (proj > maxPos) maxPos = proj;
      if (-proj > maxNeg) maxNeg = -proj;
    }
    skew /= comp.area * Math.max(1e-6, sigma ** 3);
    const tipBias = (maxPos - maxNeg) / Math.max(1e-6, maxPos + maxNeg);
    let deg = normalizeAngleDeg((angleRad * 180) / Math.PI);
    const combinedTip = skew * 0.7 + tipBias * 1.4;
    if (Math.abs(combinedTip) >= 0.16) {
      if (combinedTip < 0) deg = normalizeAngleDeg(deg + 180);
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
// 2b. Per-Figure Visual Appearance Fingerprint (Foreground-Isolated Color + Base Rim)
//     Distinguishes painted armies AND unpainted grey minis with colored base rims!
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

export function extractFigureAppearance(comp, curFrame, scale, { refFrame = null, baseCenterFull = null } = {}) {
  const fw = curFrame.width;
  const fh = curFrame.height;
  const rgba = curFrame.rgba;
  const refRgba = refFrame?.width === fw && refFrame?.height === fh ? refFrame.rgba : null;
  const wSmall = Math.max(16, Math.round(fw * scale));
  const hSmall = Math.max(16, Math.round(fh * scale));
  const fgSet = new Set(comp.pixels);

  const cx = baseCenterFull ? baseCenterFull.x : (comp.cx + 0.5) / scale;
  const cy = baseCenterFull ? baseCenterFull.y : (comp.cy + 0.5) / scale;
  const radX = Math.max(3, ((comp.maxX - comp.minX + 1) * 0.5) / scale);
  const radY = Math.max(3, ((comp.maxY - comp.minY + 1) * 0.5) / scale);
  const rOuter = (radX + radY) * 0.5;
  const rInner = rOuter * 0.58;

  const x0 = Math.max(0, Math.floor(cx - rOuter * 1.28));
  const x1 = Math.min(fw - 1, Math.ceil(cx + rOuter * 1.28));
  const y0 = Math.max(0, Math.floor(cy - rOuter * 1.28));
  const y1 = Math.min(fh - 1, Math.ceil(cy + rOuter * 1.28));

  // 12-bin descriptor: 8 chromatic hue bins (when S >= 0.20) + 4 achromatic brightness bins
  const hist = new Float64Array(12);
  let total = 0;
  let inR = 0, inG = 0, inB = 0, inN = 0;
  let rimR = 0, rimG = 0, rimB = 0, rimN = 0;
  let cRimR = 0, cRimG = 0, cRimB = 0, cRimN = 0;

  for (let y = y0; y <= y1; y++) {
    const sy = Math.min(hSmall - 1, Math.max(0, Math.floor(y * scale)));
    for (let x = x0; x <= x1; x++) {
      const dist = Math.hypot(x - cx, y - cy);
      if (dist > rOuter * 1.28) continue;
      const sx = Math.min(wSmall - 1, Math.max(0, Math.floor(x * scale)));
      const off = (y * fw + x) * 4;
      const r = rgba[off];
      const g = rgba[off + 1];
      const b = rgba[off + 2];
      const { h, s, v } = rgbToHsv(r, g, b);
      const inFg = fgSet.has(sy * wSmall + sx);
      if (!inFg) {
        if (!refRgba) continue;
        const bgDiff = perceptualDiff(r, g, b, refRgba[off], refRgba[off + 1], refRgba[off + 2]);
        // Outside eroded core mask, capture crisp painted team bevel rims (even thin 2-3px rims on
        // unpainted sprue-grey miniatures) while strictly ignoring bare tabletop mat pixels!
        if (dist > rOuter * 1.05) {
          if (bgDiff < 18 || s < 0.22 || v < 0.14) continue;
        } else if (bgDiff < 22) {
          continue;
        }
      }
      // Skip pure-white front-pip / specular glare highlights when averaging team paint & rim color
      const isGlareOrPip = s < 0.16 && v > 0.80;
      if (s >= 0.20 && v >= 0.12) {
        hist[Math.min(7, Math.floor(h * 8))] += 1;
      } else {
        hist[8 + Math.min(3, Math.floor(v * 4))] += 1;
      }
      total++;
      if (!isGlareOrPip) {
        if (dist <= rInner) {
          inR += r; inG += g; inB += b; inN++;
        } else {
          rimR += r; rimG += g; rimB += b; rimN++;
          if (s >= 0.22 && v >= 0.14) {
            cRimR += r; cRimG += g; cRimB += b; cRimN++;
          }
        }
      }
    }
  }
  if (!total) return null;
  const normHist = Array.from(hist, count => Number((count / total).toFixed(4)));
  const meanRgb = inN > 0
    ? [Math.round(inR / inN), Math.round(inG / inN), Math.round(inB / inN)]
    : [Math.round(rimR / Math.max(1, rimN)), Math.round(rimG / Math.max(1, rimN)), Math.round(rimB / Math.max(1, rimN))];
  // Prefer chromatic base-rim pixels when present (unpainted grey minis with painted Blue/Red rings!)
  const rimRgb = cRimN >= 3
    ? [Math.round(cRimR / cRimN), Math.round(cRimG / cRimN), Math.round(cRimB / cRimN)]
    : (rimN > 0 ? [Math.round(rimR / rimN), Math.round(rimG / rimN), Math.round(rimB / rimN)] : meanRgb);
  return { meanRgb, rimRgb, hist: normHist };
}

// ---------------------------------------------------------------------------
// 2c. Touching Melee Cluster Splitter (Distance-Transform Peak Watershed)
//     Splits merged 2+ touching circular bases cleanly without ever splitting a solid tank!
// ---------------------------------------------------------------------------

function splitTouchingFigureComponents(components, w, h, curSmall, boardWIn, boardHIn) {
  const pxPerInX = w / Math.max(1, boardWIn);
  const pxPerInY = h / Math.max(1, boardHIn);
  const pxPerIn = (pxPerInX + pxPerInY) * 0.5;
  const out = [];

  for (const comp of components) {
    const spanWIn = (comp.maxX - comp.minX + 1) / pxPerInX;
    const spanHIn = (comp.maxY - comp.minY + 1) / pxPerInY;
    const maxSpanIn = Math.max(spanWIn, spanHIn);
    const minSpanIn = Math.min(spanWIn, spanHIn);

    // Split blobs big enough to be >=2 close-standing bases (two 25mm bases touch at ~1.55" total span!)
    if (comp.area < 14 || maxSpanIn < 1.45 || minSpanIn > 4.4) {
      out.push(comp);
      continue;
    }

    const bw = comp.maxX - comp.minX + 3;
    const bh = comp.maxY - comp.minY + 3;
    const mask = new Uint8Array(bw * bh);
    for (const idx of comp.pixels) {
      const lx = (idx % w) - comp.minX + 1;
      const ly = Math.floor(idx / w) - comp.minY + 1;
      mask[ly * bw + lx] = 1;
    }

    // Exact 2-pass Chamfer distance transform (3-4 metric / 3 -> pixel radius)
    const dt = new Float32Array(bw * bh);
    const INF = 1e6;
    for (let i = 0; i < bw * bh; i++) dt[i] = mask[i] ? INF : 0;
    for (let y = 1; y < bh - 1; y++) {
      for (let x = 1; x < bw - 1; x++) {
        const i = y * bw + x;
        if (!mask[i]) continue;
        let v = dt[i];
        v = Math.min(v, dt[i - 1] + 1);
        v = Math.min(v, dt[i - bw] + 1);
        v = Math.min(v, dt[i - bw - 1] + 1.414);
        v = Math.min(v, dt[i - bw + 1] + 1.414);
        dt[i] = v;
      }
    }
    for (let y = bh - 2; y >= 1; y--) {
      for (let x = bw - 2; x >= 1; x--) {
        const i = y * bw + x;
        if (!mask[i]) continue;
        let v = dt[i];
        v = Math.min(v, dt[i + 1] + 1);
        v = Math.min(v, dt[i + bw] + 1);
        v = Math.min(v, dt[i + bw + 1] + 1.414);
        v = Math.min(v, dt[i + bw - 1] + 1.414);
        dt[i] = v;
      }
    }

    // Collect local maxima candidates above minimum miniature base radius (~0.24")
    const minPeakDt = Math.max(1.4, 0.24 * pxPerIn);
    const rawPeaks = [];
    for (let y = 1; y < bh - 1; y++) {
      for (let x = 1; x < bw - 1; x++) {
        const i = y * bw + x;
        const v = dt[i];
        if (v < minPeakDt) continue;
        if (
          v >= dt[i - 1] && v >= dt[i + 1] &&
          v >= dt[i - bw] && v >= dt[i + bw] &&
          v >= dt[i - bw - 1] && v >= dt[i - bw + 1] &&
          v >= dt[i + bw - 1] && v >= dt[i + bw + 1]
        ) {
          rawPeaks.push({ lx: x, ly: y, dt: v });
        }
      }
    }
    rawPeaks.sort((a, b) => b.dt - a.dt);

    // Non-maximum suppression: peaks separated by at least 0.78" (~20mm, separates 25mm/32mm bases shoulder-to-shoulder!)
    const minSepPx = Math.max(3, 0.78 * pxPerIn);
    const peaks = [];
    for (const pk of rawPeaks) {
      if (peaks.every(other => Math.hypot(other.lx - pk.lx, other.ly - pk.ly) >= minSepPx)) {
        peaks.push(pk);
      }
    }

    if (peaks.length < 2) {
      out.push(comp);
      continue;
    }

    // Validate genuine waist/saddle dip between primary peaks (prevents splitting solid rectangular tanks
    // or a single winged miniature where the thin wing has tiny dt < 52% of the base peak!)
    const validPeaks = [peaks[0]];
    const minSecondaryDt = Math.max(0.32 * pxPerIn, peaks[0].dt * 0.56);
    for (let k = 1; k < peaks.length; k++) {
      const cand = peaks[k];
      // Reject thin wings, gun barrels, or arm protrusions sticking off a base/hull
      if (cand.dt < minSecondaryDt) continue;
      let hasClearWaist = true;
      for (const existing of validPeaks) {
        const steps = Math.max(6, Math.ceil(Math.hypot(cand.lx - existing.lx, cand.ly - existing.ly) * 2));
        let minLineDt = Infinity;
        for (let s = 1; s < steps; s++) {
          const t = s / steps;
          const sx = Math.round(existing.lx + (cand.lx - existing.lx) * t);
          const sy = Math.round(existing.ly + (cand.ly - existing.ly) * t);
          const val = dt[sy * bw + sx];
          if (val < minLineDt) minLineDt = val;
        }
        const refMin = Math.min(cand.dt, existing.dt);
        // Wide heavy vehicle hulls (tanks >= 1.6" wide) need a deep clear gap (<=0.62) to split so
        // turrets/tracks aren't severed, while close-standing infantry bases split cleanly at <=0.86!
        const waistRatio = peaks[0].dt >= 0.80 * pxPerIn ? 0.62 : 0.86;
        if (minLineDt > refMin * waistRatio) {
          hasClearWaist = false;
          break;
        }
      }
      if (hasClearWaist) validPeaks.push(cand);
    }

    if (validPeaks.length < 2) {
      out.push(comp);
      continue;
    }

    // Voronoi-partition pixels cleanly across the verified base peaks
    const buckets = validPeaks.map(() => ({
      pixels: [],
      minX: w,
      maxX: 0,
      minY: h,
      maxY: 0,
      sumX: 0,
      sumY: 0,
    }));
    for (const idx of comp.pixels) {
      const gx = idx % w;
      const gy = (idx - gx) / w;
      const lx = gx - comp.minX + 1;
      const ly = gy - comp.minY + 1;
      let bestK = 0;
      let bestScore = Infinity;
      for (let k = 0; k < validPeaks.length; k++) {
        const d = Math.hypot(lx - validPeaks[k].lx, ly - validPeaks[k].ly) / Math.max(1, validPeaks[k].dt);
        if (d < bestScore) {
          bestScore = d;
          bestK = k;
        }
      }
      const b = buckets[bestK];
      b.pixels.push(idx);
      b.sumX += gx;
      b.sumY += gy;
      if (gx < b.minX) b.minX = gx;
      if (gx > b.maxX) b.maxX = gx;
      if (gy < b.minY) b.minY = gy;
      if (gy > b.maxY) b.maxY = gy;
    }

    const splitParts = buckets
      .filter(b => b.pixels.length >= 6)
      .map(b => ({
        pixels: b.pixels,
        area: b.pixels.length,
        minX: b.minX,
        maxX: b.maxX,
        minY: b.minY,
        maxY: b.maxY,
        cx: b.sumX / b.pixels.length,
        cy: b.sumY / b.pixels.length,
      }));
    if (splitParts.length >= 2) out.push(...splitParts);
    else out.push(comp);
  }
  return out;
}

function pointToSegmentDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  if (l2 < 1e-12) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function distToPolygonIn(normPt, poly, boardWIn, boardHIn) {
  if (!Array.isArray(poly) || poly.length < 3) return Infinity;
  if (pointInPolygon(normPt, poly)) return 0;
  const px = normPt[0] * boardWIn;
  const py = normPt[1] * boardHIn;
  let best = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const d = pointToSegmentDist(px, py, a[0] * boardWIn, a[1] * boardHIn, b[0] * boardWIn, b[1] * boardHIn);
    if (d < best) best = d;
  }
  return best;
}

// Standard tabletop wargaming round base diameters (Warhammer 40k / AoS / OPR / Kill Team)
export const STANDARD_BASE_DIAMETERS_MM = Object.freeze([25, 28.5, 32, 40, 50, 60, 80, 90, 100]);

export function snapStandardBaseRadiusIn(radiusIn, { tolerance = 0.09 } = {}) {
  const diamMm = radiusIn * 2 * 25.4;
  if (!Number.isFinite(diamMm) || diamMm < 20 || diamMm > 112) return radiusIn;
  let bestMm = null;
  let bestRel = Infinity;
  for (const stdMm of STANDARD_BASE_DIAMETERS_MM) {
    const rel = Math.abs(diamMm - stdMm) / stdMm;
    if (rel < bestRel) {
      bestRel = rel;
      bestMm = stdMm;
    }
  }
  if (bestMm !== null && bestRel <= tolerance) {
    return (bestMm / 25.4) * 0.5;
  }
  return radiusIn;
}

/**
 * Measure frame-to-frame pixel motion (WB-normalized MAD) in the local patch around a tracked
 * miniature, explicitly ignoring bright additive projected overlays.
 * Returns { mad, changedFrac } where mad < 6.5 means the miniature is completely stationary!
 */
export function computeLocalPatchMotionMad(prevLiveFrame, curLiveFrame, refFrame, normPos, radiusIn, physicalSize, {
  gainR = 1,
  gainG = 1,
  gainB = 1,
} = {}) {
  if (
    !prevLiveFrame?.rgba || !curLiveFrame?.rgba ||
    prevLiveFrame.width !== curLiveFrame.width || prevLiveFrame.height !== curLiveFrame.height
  ) {
    return { mad: Infinity, changedFrac: 1 };
  }
  const W = curLiveFrame.width;
  const H = curLiveFrame.height;
  const boardWIn = toUnit(physicalSize.width, physicalSize.unit, "in");
  const boardHIn = toUnit(physicalSize.height, physicalSize.unit, "in");
  const cx = normPos[0] * W;
  const cy = normPos[1] * H;
  const rIn = Math.max(1.4, (Number(radiusIn) || 0.7) * 1.55);
  const rx = Math.max(8, Math.round((rIn / Math.max(1, boardWIn)) * W));
  const ry = Math.max(8, Math.round((rIn / Math.max(1, boardHIn)) * H));
  const x0 = Math.max(0, Math.round(cx - rx));
  const x1 = Math.min(W - 1, Math.round(cx + rx));
  const y0 = Math.max(0, Math.round(cy - ry));
  const y1 = Math.min(H - 1, Math.round(cy + ry));
  const step = Math.max(1, Math.round(Math.max(rx, ry) / 14));
  const hasRef = Boolean(refFrame?.rgba && refFrame.width === W && refFrame.height === H);

  let sumDiff = 0;
  let strongCount = 0;
  let samples = 0;
  for (let y = y0; y <= y1; y += step) {
    for (let x = x0; x <= x1; x += step) {
      const o = (y * W + x) * 4;
      const cr = Math.min(255, curLiveFrame.rgba[o] * gainR);
      const cg = Math.min(255, curLiveFrame.rgba[o + 1] * gainG);
      const cb = Math.min(255, curLiveFrame.rgba[o + 2] * gainB);
      const pr = Math.min(255, prevLiveFrame.rgba[o] * gainR);
      const pg = Math.min(255, prevLiveFrame.rgba[o + 1] * gainG);
      const pb = Math.min(255, prevLiveFrame.rgba[o + 2] * gainB);
      if (hasRef) {
        const yRef = 0.299 * refFrame.rgba[o] + 0.587 * refFrame.rgba[o + 1] + 0.114 * refFrame.rgba[o + 2];
        const yCur = 0.299 * cr + 0.587 * cg + 0.114 * cb;
        const yPrev = 0.299 * pr + 0.587 * pg + 0.114 * pb;
        if (yRef >= 90 && (yCur > yRef + 18 || yPrev > yRef + 18)) continue;
      }
      const d = (Math.abs(cr - pr) + Math.abs(cg - pg) + Math.abs(cb - pb)) / 3;
      sumDiff += d;
      if (d >= 18) strongCount += 1;
      samples += 1;
    }
  }
  if (samples < 12) return { mad: Infinity, changedFrac: 1 };
  return { mad: sumDiff / samples, changedFrac: strongCount / samples };
}

/**
 * High-resolution ROI circular base-rim refiner.
 * Works directly on full-resolution liveFrame (640-1600px) instead of the 320px coarse mask,
 * anchoring onto the sharp dark-base-to-tabletop circular rim weighted toward the lower (+Y)
 * camera-facing arc where the physical base touches z=0 beneath any leaning torso/wings.
 */
function refineBaseCircleHighRes(liveFrame, refFrame, normX, normY, coarseRadiusIn, physicalSize, {
  gainR = 1,
  gainG = 1,
  gainB = 1,
  suppressProjectedOverlays = false,
} = {}) {
  const W = liveFrame?.width ?? 0;
  const H = liveFrame?.height ?? 0;
  if (W < 420 || H < 240 || !liveFrame?.rgba || !refFrame?.rgba) return null;
  const boardWIn = toUnit(physicalSize.width, physicalSize.unit, "in");
  const boardHIn = toUnit(physicalSize.height, physicalSize.unit, "in");
  const pxPerInX = W / Math.max(1, boardWIn);
  const pxPerInY = H / Math.max(1, boardHIn);
  const pxPerIn = (pxPerInX + pxPerInY) * 0.5;
  const r0 = coarseRadiusIn * pxPerIn;
  if (r0 < 6 || r0 > Math.min(W, H) * 0.22) return null;

  const cx0 = normX * W;
  const cy0 = normY * H;
  const pad = Math.round(Math.max(r0 * 2.1, 24));
  const x0 = Math.max(0, Math.floor(cx0 - pad));
  const y0 = Math.max(0, Math.floor(cy0 - pad));
  const x1 = Math.min(W - 1, Math.ceil(cx0 + pad));
  const y1 = Math.min(H - 1, Math.ceil(cy0 + pad));
  const rw = x1 - x0 + 1;
  const rh = y1 - y0 + 1;
  if (rw < 16 || rh < 16) return null;

  const refScaleX = refFrame.width / W;
  const refScaleY = refFrame.height / H;
  const fg = new Uint8Array(rw * rh);
  for (let ly = 0; ly < rh; ly++) {
    const gy = y0 + ly;
    const ry = Math.min(refFrame.height - 1, Math.max(0, Math.round(gy * refScaleY)));
    for (let lx = 0; lx < rw; lx++) {
      const gx = x0 + lx;
      const rx = Math.min(refFrame.width - 1, Math.max(0, Math.round(gx * refScaleX)));
      const co = (gy * W + gx) * 4;
      const ro = (ry * refFrame.width + rx) * 4;
      const r1 = Math.min(255, liveFrame.rgba[co] * gainR);
      const g1 = Math.min(255, liveFrame.rgba[co + 1] * gainG);
      const b1 = Math.min(255, liveFrame.rgba[co + 2] * gainB);
      const r2 = refFrame.rgba[ro];
      const g2 = refFrame.rgba[ro + 1];
      const b2 = refFrame.rgba[ro + 2];
      const yCur = 0.299 * r1 + 0.587 * g1 + 0.114 * b1;
      const yRef = 0.299 * r2 + 0.587 * g2 + 0.114 * b2;
      const d = perceptualDiff(r1, g1, b1, r2, g2, b2);
      if (d < 22) continue;
      if (suppressProjectedOverlays && yRef >= 90 && yCur >= yRef * 0.78) continue;
      if (yRef >= 75 && yCur >= yRef * 0.68 && yCur <= yRef * 0.93 && r1 <= r2 + 5 && g1 <= g2 + 5 && b1 <= b2 + 6) {
        const ratR = r1 / Math.max(1, r2);
        const ratG = g1 / Math.max(1, g2);
        const ratB = b1 / Math.max(1, b2);
        if (Math.max(ratR, ratG, ratB) - Math.min(ratR, ratG, ratB) <= 0.055) continue;
      }
      fg[ly * rw + lx] = 1;
    }
  }

  const N_ANG = 28;
  const cosA = new Float64Array(N_ANG);
  const sinA = new Float64Array(N_ANG);
  const angW = new Float64Array(N_ANG);
  for (let i = 0; i < N_ANG; i++) {
    const a = (i / N_ANG) * Math.PI * 2;
    cosA[i] = Math.cos(a);
    sinA[i] = Math.sin(a);
    angW[i] = sinA[i] > 0.15 ? 1.45 : (sinA[i] < -0.35 ? 0.72 : 1.0);
  }
  const sampleFg = (lx, ly) => {
    const ix = Math.round(lx);
    const iy = Math.round(ly);
    if (ix < 0 || ix >= rw || iy < 0 || iy >= rh) return 0;
    return fg[iy * rw + ix];
  };

  const scoreCircle = (lcx, lcy, lr) => {
    if (lr < 5) return -1e9;
    let edgeScore = 0;
    let weightSum = 0;
    let innerHits = 0;
    let innerTotal = 0;
    const stepIn = Math.max(1.5, lr * 0.14);
    const stepOut = Math.max(2.2, lr * 0.20);
    for (let i = 0; i < N_ANG; i++) {
      const wgt = angW[i];
      weightSum += wgt;
      const insideRim = sampleFg(lcx + cosA[i] * (lr - stepIn), lcy + sinA[i] * (lr - stepIn));
      const outsideRim = sampleFg(lcx + cosA[i] * (lr + stepOut), lcy + sinA[i] * (lr + stepOut));
      if (insideRim && !outsideRim) edgeScore += wgt * 1.0;
      else if (insideRim && outsideRim) edgeScore += wgt * 0.18;
      else if (!insideRim && outsideRim) edgeScore -= wgt * 0.75;
      else edgeScore -= wgt * 0.55;
      if ((i & 1) === 0) {
        innerHits += sampleFg(lcx + cosA[i] * (lr * 0.55), lcy + sinA[i] * (lr * 0.55));
        innerTotal += 1;
      }
    }
    const centerHit = sampleFg(lcx, lcy);
    const innerFill = (innerHits + centerHit * 2) / (innerTotal + 2);
    if (innerFill < 0.72) return -1e6 + innerFill;
    return (edgeScore / Math.max(1e-6, weightSum)) + innerFill * 0.45;
  };

  const lcx0 = cx0 - x0;
  const lcy0 = cy0 - y0;
  const baseScore = scoreCircle(lcx0, lcy0, r0);
  let best = { lcx: lcx0, lcy: lcy0, lr: r0, score: baseScore };

  const shiftLim = Math.max(3, r0 * 0.45);
  const coarseStep = Math.max(1.5, r0 * 0.12);
  for (let dy = -shiftLim * 0.7; dy <= shiftLim; dy += coarseStep) {
    for (let dx = -shiftLim * 0.8; dx <= shiftLim * 0.8; dx += coarseStep) {
      for (let rs = 0.76; rs <= 1.16; rs += 0.08) {
        const sc = scoreCircle(lcx0 + dx, lcy0 + dy, r0 * rs);
        if (sc > best.score) best = { lcx: lcx0 + dx, lcy: lcy0 + dy, lr: r0 * rs, score: sc };
      }
    }
  }
  const fineStep = Math.max(0.75, coarseStep * 0.4);
  const peak = { ...best };
  for (let dy = -coarseStep; dy <= coarseStep; dy += fineStep) {
    for (let dx = -coarseStep; dx <= coarseStep; dx += fineStep) {
      for (let dr = -fineStep * 1.5; dr <= fineStep * 1.5; dr += fineStep) {
        const sc = scoreCircle(peak.lcx + dx, peak.lcy + dy, peak.lr + dr);
        if (sc > best.score) best = { lcx: peak.lcx + dx, lcy: peak.lcy + dy, lr: peak.lr + dr, score: sc };
      }
    }
  }

  if (best.score <= baseScore + 0.03) return null;
  const nextX = Math.min(0.995, Math.max(0.005, (x0 + best.lcx) / W));
  const nextY = Math.min(0.995, Math.max(0.005, (y0 + best.lcy) / H));
  const nextRadIn = Math.max(0.35, Math.min(2.6, best.lr / Math.max(1e-3, pxPerIn)));
  return { normX: nextX, normY: nextY, baseRadiusIn: nextRadIn };
}

// ---------------------------------------------------------------------------
// 3. Zero-Training Miniature Detection + Appearance-Aware Identity Tracking + Ghost-Memory
// ---------------------------------------------------------------------------

function computeFrameMotionFraction(prevFrame, curFrame, { tableContour = null } = {}) {
  if (!prevFrame?.rgba || !curFrame?.rgba) return 0;
  const a = downsampleRgba(prevFrame, 160);
  const b = downsampleRgba(curFrame, 160, a.width, a.height);
  const w = a.width;
  const h = a.height;
  const polyXY = Array.isArray(tableContour) && tableContour.length >= 3
    ? tableContour.map(p => (Array.isArray(p) ? { x: p[0], y: p[1] } : p))
    : null;
  let total = 0;
  let changed = 0;
  for (let y = 0; y < h; y += 2) {
    for (let x = 0; x < w; x += 2) {
      if (polyXY && !pointInPolygonXY({ x: (x + 0.5) / w, y: (y + 0.5) / h }, polyXY)) continue;
      total++;
      const o = (y * w + x) * 4;
      const diff = Math.abs(b.rgba[o] - a.rgba[o]) + Math.abs(b.rgba[o + 1] - a.rgba[o + 1]) + Math.abs(b.rgba[o + 2] - a.rgba[o + 2]);
      if (diff > 72) changed++;
    }
  }
  return total > 0 ? changed / total : 0;
}

export function detectAndTrackFiguresFromFrames(terrainRefFrame, liveFrame, {
  tableContour = null,
  physicalSize = { width: 44, height: 30, unit: "in" },
  rigPose = null,
  previousFigures = [],
  previousLiveFrame = null,
  onnxBaseDetections = null,
  onnxAuthoritative = false,
  blindSpotPolygons = [],
  patternFrame = null,
  patternSpec = null,
  projectorMask = null,
  suppressProjectedOverlays = false,
  freezeOnLargeIntrusion = false,
  lockStationary = false,
  snapStandardBases = false,
  allowSpawnNew = true,
  borderInset = 0.016,
  minDiameterIn = 0.78,
  maxDiameterIn = 6.5,
  maxMatchDistanceIn = 18,
  threshold = null,
  now = Date.now(),
} = {}) {
  if (!liveFrame?.rgba || (!onnxAuthoritative && !terrainRefFrame?.rgba)) {
    throw new Error("Both terrain reference and live camera frames are required to detect figures.");
  }
  const hasSeparateRef = Boolean(terrainRefFrame?.rgba && terrainRefFrame !== liveFrame);
  const effRefFrame = hasSeparateRef ? terrainRefFrame : liveFrame;
  const refSmall = downsampleRgba(effRefFrame, 320);
  const curSmall = downsampleRgba(liveFrame, 320, refSmall.width, refSmall.height);
  const patSmall = patternFrame?.rgba ? downsampleRgba(patternFrame, 320, refSmall.width, refSmall.height) : null;
  const w = refSmall.width;
  const h = refSmall.height;
  const boardWIn = toUnit(physicalSize.width, physicalSize.unit, "in");
  const boardHIn = toUnit(physicalSize.height, physicalSize.unit, "in");
  const pxPerInX = w / Math.max(1, boardWIn);
  const pxPerInY = h / Math.max(1, boardHIn);
  const pxPerIn = (pxPerInX + pxPerInY) * 0.5;
  const camPoseIn = resolveCameraPoseIn(rigPose);

  const candidates = [];
  let gainR = 1;
  let gainG = 1;
  let gainB = 1;

  if (onnxAuthoritative) {
    // Base-Only ONNX AI mode: 100% immune to static cardboard boxes, 3D ruins, hills & terrain!
    // Hand-over-board guard uses frame-to-frame MOTION (previousLiveFrame vs liveFrame) so static
    // buildings/boxes NEVER freeze tracking, while a moving hand crossing the board pauses cleanly.
    if (freezeOnLargeIntrusion && previousLiveFrame?.rgba) {
      const motionFrac = computeFrameMotionFraction(previousLiveFrame, liveFrame, { tableContour });
      if (motionFrac > 0.14) {
        return (Array.isArray(previousFigures) ? previousFigures : []).map((f, i) => normalizeFigureObject(f, i, now)).filter(Boolean);
      }
    }
  } else {
    // Stage 1 fallback (no ONNX model available): background diff + inscribed circle + high-res rim fit
    const diffOut = buildDiffMask(refSmall, curSmall, {
      tableContour,
      threshold,
      closeRadius: 1,
      openRadius: 1,
      suppressShadows: true,
      suppressProjectedOverlays: Boolean(suppressProjectedOverlays && !patSmall),
      projectorMask: patSmall ? null : projectorMask,
      patternSmall: patSmall,
      patternSpec,
      noiseMultiplier: 3.2,
      minCut: 20,
    });
    const mask = diffOut.mask;
    gainR = diffOut.gainR ?? 1;
    gainG = diffOut.gainG ?? 1;
    gainB = diffOut.gainB ?? 1;

    const rawComponents = extractComponents(mask, w, h);

    // Hand-over-board guard during continuous live tracking: if a player's hand/arm reaches over the
    // tabletop, freeze tracking cleanly for this tick. When previousLiveFrame is available, check
    // frame-to-frame motion too so static terrain doesn't permanently deadlock Stage 1.
    if (freezeOnLargeIntrusion) {
      if (previousLiveFrame?.rgba) {
        const motionFrac = computeFrameMotionFraction(previousLiveFrame, liveFrame, { tableContour });
        if (motionFrac > 0.14) {
          return (Array.isArray(previousFigures) ? previousFigures : []).map((f, i) => normalizeFigureObject(f, i, now)).filter(Boolean);
        }
      } else {
        let totalChangedPx = 0;
        let hasHandIntrusion = false;
        for (const c of rawComponents) {
          totalChangedPx += c.area;
          const swIn = (c.maxX - c.minX + 1) / pxPerInX;
          const shIn = (c.maxY - c.minY + 1) / pxPerInY;
          if (Math.max(swIn, shIn) > 7.5 && Math.min(swIn, shIn) > 2.2) {
            hasHandIntrusion = true;
            break;
          }
        }
        if (hasHandIntrusion || totalChangedPx > w * h * 0.22) {
          return (Array.isArray(previousFigures) ? previousFigures : []).map((f, i) => normalizeFigureObject(f, i, now)).filter(Boolean);
        }
      }
    }

    const components = splitTouchingFigureComponents(rawComponents, w, h, curSmall, boardWIn, boardHIn);

    for (const comp of components) {
    if (comp.area < 4) continue;

    // Physical-occlusion check on bright tables when suppressing projected overlays:
    // A projector cannot project darkness — even a dark projected HUD pill or translucent amber
    // ring on a bright table leaves ambient luminance >=65% of reference, whereas real solid
    // miniatures occlude ambient light with a dark base/silhouette (<68% of reference).
    if (suppressProjectedOverlays && !patSmall && Array.isArray(comp.pixels) && comp.pixels.length > 0) {
      let sumRefY = 0;
      let darkCount = 0;
      let brightCount = 0;
      let minRelY = 2;
      for (const pIdx of comp.pixels) {
        const off = pIdx * 4;
        const r1 = Math.min(255, curSmall.rgba[off] * gainR);
        const g1 = Math.min(255, curSmall.rgba[off + 1] * gainG);
        const b1 = Math.min(255, curSmall.rgba[off + 2] * gainB);
        const r2 = refSmall.rgba[off];
        const g2 = refSmall.rgba[off + 1];
        const b2 = refSmall.rgba[off + 2];
        const yCur = 0.299 * r1 + 0.587 * g1 + 0.114 * b1;
        const yRef = 0.299 * r2 + 0.587 * g2 + 0.114 * b2;
        sumRefY += yRef;
        if (yRef > 1) {
          const rel = yCur / yRef;
          if (rel < minRelY) minRelY = rel;
          if (rel < 0.68) darkCount += 1;
        }
        if (yCur > yRef + 14) brightCount += 1;
      }
      const nPx = comp.pixels.length;
      const meanRefY = sumRefY / nPx;
      const darkFrac = darkCount / nPx;
      const brightFrac = brightCount / nPx;
      if (meanRefY >= 95 && darkFrac < 0.06 && (minRelY >= 0.65 || brightFrac >= 0.15)) {
        continue;
      }
    }

    const spanWIn = ((comp.maxX - comp.minX + 1) / w) * boardWIn;
    const spanHIn = ((comp.maxY - comp.minY + 1) / h) * boardHIn;
    const eqDiamIn = 2 * Math.sqrt((comp.area / (w * h)) * (boardWIn * boardHIn) / Math.PI);
    const maxSpan = Math.max(spanWIn, spanHIn);
    if (maxSpan < minDiameterIn || maxSpan > maxDiameterIn) continue;

    // Inscribed solid circle finder: locks onto the physical round miniature base center & radius
    // even when wings, swords, spears, or tails protrude far past the base rim!
    // For genuinely solid wide vehicles/tanks (high fill & large inscribed radius), keep silhouette centroid.
    const inscribed = findInscribedBaseCircle(comp, w, h);
    const inscribedRadIn = inscribed.radiusPx / Math.max(1e-3, pxPerIn);
    const bboxArea = Math.max(1, (comp.maxX - comp.minX + 1) * (comp.maxY - comp.minY + 1));
    const solidity = comp.area / bboxArea;
    const isSolidHullTank = maxSpan >= 2.2 && inscribedRadIn >= 0.72 && solidity >= 0.56;

    const chosenCx = isSolidHullTank ? comp.cx : inscribed.cx;
    const chosenCy = isSolidHullTank ? comp.cy : inscribed.cy;
    let normX = (chosenCx + 0.5) / w;
    let normY = (chosenCy + 0.5) / h;

    // Outer table-rim margin guard: ignores 1.6% border edge-clamp artifacts!
    if (borderInset > 0 && (normX < borderInset || normX > 1 - borderInset || normY < borderInset || normY > 1 - borderInset)) {
      continue;
    }

    let baseRadiusIn = isSolidHullTank
      ? Math.max(0.35, Math.min(3.2, Math.min(spanWIn, spanHIn, eqDiamIn) * 0.5))
      : Math.max(0.35, Math.min(2.6, Math.max(inscribedRadIn * 1.06, Math.min(eqDiamIn * 0.5, inscribedRadIn * 1.32))));

    // High-resolution ROI circular base-rim refinement (works at full 640-1600px live resolution,
    // anchoring to the lower z=0 base rim beneath leaning torsos/wings when rigPose isn't set!)
    if (!isSolidHullTank && !patSmall && liveFrame.width >= 480) {
      const refined = refineBaseCircleHighRes(liveFrame, terrainRefFrame, normX, normY, baseRadiusIn, physicalSize, {
        gainR,
        gainG,
        gainB,
        suppressProjectedOverlays: Boolean(suppressProjectedOverlays),
      });
      if (refined) {
        normX = refined.normX;
        normY = refined.normY;
        baseRadiusIn = refined.baseRadiusIn;
      }
    }

    // Correct subtle 3D camera-angle parallax lean so reported position & rim ring center on the physical base!
    if (camPoseIn) {
      const zMiniIn = baseRadiusIn >= 1.1 ? 0.90 : 0.62;
      if (camPoseIn.z > zMiniIn + 10) {
        const factor = zMiniIn / (camPoseIn.z - zMiniIn);
        const rawDxIn = (normX * boardWIn - camPoseIn.x) * factor;
        const rawDyIn = (normY * boardHIn - camPoseIn.y) * factor;
        const shiftMag = Math.hypot(rawDxIn, rawDyIn);
        const cap = shiftMag > 0.75 ? 0.75 / shiftMag : 1;
        normX = Math.min(0.995, Math.max(0.005, normX - (rawDxIn * cap) / boardWIn));
        normY = Math.min(0.995, Math.max(0.005, normY - (rawDyIn * cap) / boardHIn));
      }
    }

    if (snapStandardBases && !isSolidHullTank) {
      baseRadiusIn = snapStandardBaseRadiusIn(baseRadiusIn);
    }

    const normPos = [Number(normX.toFixed(5)), Number(normY.toFixed(5))];
    const baseCenterFull = { x: normX * liveFrame.width, y: normY * liveFrame.height };
    const baseRadiusFull = (baseRadiusIn / Math.max(1, boardWIn)) * liveFrame.width;
    const baseRadius = toUnit(baseRadiusIn, "in", physicalSize.unit);
    const appearance = extractFigureAppearance(comp, liveFrame, curSmall.scale, {
      refFrame: terrainRefFrame,
      baseCenterFull,
    });
    candidates.push({ comp, normPos, baseCenterFull, baseRadiusFull, baseRadius, baseRadiusIn, maxSpan, appearance, source: "diff" });
    }
  }

  // Stage 2 ONNX Base-Only Detection Fusion:
  // When fine-tuned Base-Only ONNX detections are supplied (each with exact z=0 cx, cy, radiusIn),
  // use them directly as authoritative bases (even when 0 minis are on a terrain-filled table!).
  if (Array.isArray(onnxBaseDetections) && (onnxAuthoritative || onnxBaseDetections.length > 0)) {
    const onnxCandidates = [];
    for (const det of onnxBaseDetections) {
      const nx = Number(det?.cx ?? det?.x);
      const ny = Number(det?.cy ?? det?.y);
      if (!Number.isFinite(nx) || !Number.isFinite(ny)) continue;
      if (borderInset > 0 && (nx < borderInset || nx > 1 - borderInset || ny < borderInset || ny > 1 - borderInset)) continue;
      if (tableContour && Array.isArray(tableContour) && tableContour.length >= 3) {
        const polyXY = tableContour.map(p => (Array.isArray(p) ? { x: p[0], y: p[1] } : p));
        if (!pointInPolygonXY({ x: nx, y: ny }, polyXY)) continue;
      }
      const rxIn = Number(det.rxIn ?? det.radiusIn ?? (Number(det.rx) ? Number(det.rx) * boardWIn : 0.63));
      const ryIn = Number(det.ryIn ?? det.radiusIn ?? (Number(det.ry) ? Number(det.ry) * boardHIn : rxIn));
      let baseRadiusIn = Math.max(0.35, Math.min(3.2, (rxIn + ryIn) * 0.5));
      if (snapStandardBases && baseRadiusIn < 2.2) {
        baseRadiusIn = snapStandardBaseRadiusIn(baseRadiusIn);
      }
      const normPos = [Number(nx.toFixed(5)), Number(ny.toFixed(5))];
      const baseCenterFull = { x: nx * liveFrame.width, y: ny * liveFrame.height };
      const baseRadiusFull = (baseRadiusIn / Math.max(1, boardWIn)) * liveFrame.width;
      const baseRadius = toUnit(baseRadiusIn, "in", physicalSize.unit);

      let matchedComp = null;
      let bestDist = 1.6;
      for (const existing of candidates) {
        const dIn = measureBoardDistance(existing.normPos, normPos, physicalSize, "in").distance;
        if (dIn < bestDist) {
          bestDist = dIn;
          matchedComp = existing.comp;
        }
      }
      if (!matchedComp) {
        const scx = Math.round(nx * w);
        const scy = Math.round(ny * h);
        const sr = Math.max(2, Math.round(baseRadiusIn * pxPerIn));
        const pixels = [];
        for (let py = Math.max(0, scy - sr); py <= Math.min(h - 1, scy + sr); py++) {
          for (let px = Math.max(0, scx - sr); px <= Math.min(w - 1, scx + sr); px++) {
            if ((px - scx) * (px - scx) + (py - scy) * (py - scy) <= sr * sr) {
              pixels.push(py * w + px);
            }
          }
        }
        // Physical-occlusion guard for ONNX detections on projected tabletops:
        // Reject purely projected hollow white base rings / HUD icons on empty table (no physical
        // silhouette darkening vs empty reference frame!).
        if (hasSeparateRef && suppressProjectedOverlays && !patSmall && pixels.length > 0) {
          let sumRefY = 0;
          let darkCount = 0;
          let brightCount = 0;
          let minRelY = 2;
          for (const pIdx of pixels) {
            const off = pIdx * 4;
            const r1 = Math.min(255, curSmall.rgba[off] * gainR);
            const g1 = Math.min(255, curSmall.rgba[off + 1] * gainG);
            const b1 = Math.min(255, curSmall.rgba[off + 2] * gainB);
            const yCur = 0.299 * r1 + 0.587 * g1 + 0.114 * b1;
            const yRef = 0.299 * refSmall.rgba[off] + 0.587 * refSmall.rgba[off + 1] + 0.114 * refSmall.rgba[off + 2];
            sumRefY += yRef;
            if (yRef > 1) {
              const rel = yCur / yRef;
              if (rel < minRelY) minRelY = rel;
              if (rel < 0.68) darkCount += 1;
            }
            if (yCur > yRef + 14) brightCount += 1;
          }
          const meanRefY = sumRefY / pixels.length;
          const darkFrac = darkCount / pixels.length;
          const brightFrac = brightCount / pixels.length;
          if (meanRefY >= 95 && darkFrac < 0.06 && (minRelY >= 0.65 || brightFrac >= 0.15)) {
            continue;
          }
        }
        matchedComp = {
          pixels,
          area: pixels.length,
          minX: Math.max(0, scx - sr),
          maxX: Math.min(w - 1, scx + sr),
          minY: Math.max(0, scy - sr),
          maxY: Math.min(h - 1, scy + sr),
          cx: scx,
          cy: scy,
        };
      }
      const appearance = extractFigureAppearance(matchedComp, liveFrame, curSmall.scale, {
        refFrame: hasSeparateRef ? terrainRefFrame : null,
        baseCenterFull,
      });
      onnxCandidates.push({
        comp: matchedComp,
        normPos,
        baseCenterFull,
        baseRadiusFull,
        baseRadius,
        baseRadiusIn,
        maxSpan: baseRadiusIn * 2,
        appearance,
        source: "onnx-base",
      });
    }
    if (onnxAuthoritative || onnxCandidates.length > 0) {
      candidates.length = 0;
      candidates.push(...onnxCandidates);
    }
  }

  // Learn persistent Team Color/Rim Prototypes from already-assigned figures!
  const prevList = Array.isArray(previousFigures) ? previousFigures : [];
  const teamPrototypes = learnTeamPrototypes(prevList);

  // Joint Appearance + Base-Size + Spatial matching so opposing teams NEVER swap identities
  // even when crossing paths, fighting base-to-base in melee, or moving 12" across the table!
  const costMatrix = Array.from({ length: prevList.length }, () => new Float64Array(candidates.length).fill(Infinity));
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
        ? appDist * 0.58 + sizeDist * 0.16 + spatialNorm * 0.26
        : sizeDist * 0.2 + spatialNorm * 0.8;
      costMatrix[pi][ci] = cost;
      pairs.push({ pi, ci, cost, spatialDistIn, appDist });
    }
  }
  pairs.sort((a, b) => a.cost - b.cost);

  const matchedPrev = new Set();
  const matchedCand = new Set();
  const assignments = [];
  for (const { pi, ci } of pairs) {
    if (matchedPrev.has(pi) || matchedCand.has(ci)) continue;
    matchedPrev.add(pi);
    matchedCand.add(ci);
    assignments.push({ pi, ci });
  }

  // Global 2-opt assignment refinement: eliminates greedy cross-swaps between visually identical same-team units!
  for (let iter = 0; iter < 8; iter++) {
    let improved = false;
    for (let a = 0; a < assignments.length; a++) {
      for (let b = a + 1; b < assignments.length; b++) {
        const A = assignments[a];
        const B = assignments[b];
        const curCost = costMatrix[A.pi][A.ci] + costMatrix[B.pi][B.ci];
        const swapCost = costMatrix[A.pi][B.ci] + costMatrix[B.pi][A.ci];
        if (swapCost + 1e-6 < curCost) {
          const tmp = A.ci;
          A.ci = B.ci;
          B.ci = tmp;
          improved = true;
        }
      }
    }
    if (!improved) break;
  }

  const nextFigures = [];
  for (const { pi, ci } of assignments) {
    const prev = prevList[pi];
    const cand = candidates[ci];
    const prevRadIn = toUnit(prev.baseRadius ?? 0.63, prev.baseUnit ?? physicalSize.unit, "in");
    const moveDistIn = measureBoardDistance(prev.position, cand.normPos, physicalSize, "in").distance;

    // Zero-Jitter Stillness Lock:
    // If local camera patch around this figure shows no real physical movement (MAD < 6.5) OR
    // displacement is inside sub-centimeter camera-noise deadband (< 0.28"), keep position,
    // baseRadius, and facing 100% frozen so stationary miniatures NEVER flicker or drift!
    let isStationary = false;
    if (lockStationary || previousLiveFrame) {
      if (previousLiveFrame) {
        const motion = computeLocalPatchMotionMad(
          previousLiveFrame,
          liveFrame,
          terrainRefFrame,
          prev.position,
          prevRadIn,
          physicalSize,
          { gainR, gainG, gainB },
        );
        if (motion.mad < 6.5 && motion.changedFrac < 0.08 && moveDistIn <= 1.25) {
          isStationary = true;
        } else if (lockStationary && moveDistIn < 0.28 && motion.mad < 9.5) {
          isStationary = true;
        }
      } else if (lockStationary && moveDistIn < 0.28) {
        isStationary = true;
      }
    }

    if (isStationary) {
      nextFigures.push(normalizeFigureObject({
        ...prev,
        trackingStatus: "visible",
        lastSeenAt: now,
      }, nextFigures.length, now));
      continue;
    }

    const rot = estimateMiniatureRotation(cand.comp, liveFrame, curSmall.scale, {
      previousFigure: prev,
      newNormPos: cand.normPos,
      physicalSize,
      refFrame: terrainRefFrame,
      baseCenterFull: cand.baseCenterFull,
      baseRadiusFull: cand.baseRadiusFull,
      maxSpanIn: cand.maxSpan,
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

    // Persistent Base-Radius Stabilization: a miniature's plastic base never changes size as it moves!
    let nextBaseRadius = cand.baseRadius;
    if (prev.source === "manual" || prev.baseRadiusLocked === true) {
      nextBaseRadius = prev.baseRadius;
    } else if (cand.source !== "onnx-base" && prevRadIn > 0.2 && Math.abs(cand.baseRadiusIn - prevRadIn) / prevRadIn < 0.35) {
      const blendedIn = prevRadIn * 0.85 + cand.baseRadiusIn * 0.15;
      nextBaseRadius = toUnit(blendedIn, "in", physicalSize.unit);
    }

    nextFigures.push(normalizeFigureObject({
      ...prev,
      position: cand.normPos,
      baseRadius: nextBaseRadius,
      baseUnit: physicalSize.unit,
      facingDeg: rot.facingDeg,
      facingSource: rot.facingSource,
      appearance: nextAppearance,
      trackingStatus: "visible",
      lastSeenAt: now,
    }, nextFigures.length, now));
  }

  // Preserve unmatched manual figures & Ghost-Memory figures hidden inside (or stepping into) 3D camera blind spots!
  for (let pi = 0; pi < prevList.length; pi++) {
    if (matchedPrev.has(pi)) continue;
    const prev = prevList[pi];
    const nearBlindSpot = (blindSpotPolygons ?? []).some(
      poly => distToPolygonIn(prev.position, poly, boardWIn, boardHIn) <= 4.0,
    );
    if (nearBlindSpot) {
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
  // When allowSpawnNew is an object `{ pendingBuffer, confirmDistIn }`, require a brand-new candidate to
  // appear consistently across 2 consecutive ticks before promoting (eliminates 1-frame flicker/hand phantoms!).
  const confirmMode = allowSpawnNew && typeof allowSpawnNew === "object" && Array.isArray(allowSpawnNew.pendingBuffer);
  const nextPending = [];
  let nextIdx = nextFigures.length + 1;
  for (let ci = 0; ci < candidates.length; ci++) {
    if (matchedCand.has(ci)) continue;
    const cand = candidates[ci];
    if (allowSpawnNew === false) continue;
    if (confirmMode) {
      const confirmDist = Number(allowSpawnNew.confirmDistIn) || 0.85;
      const seenBefore = allowSpawnNew.pendingBuffer.some(
        p => measureBoardDistance(p.position, cand.normPos, physicalSize, "in").distance <= confirmDist,
      );
      if (!seenBefore) {
        nextPending.push({ position: cand.normPos, baseRadiusIn: cand.baseRadiusIn, at: now });
        continue;
      }
    }
    const rot = estimateMiniatureRotation(cand.comp, liveFrame, curSmall.scale, {
      previousFigure: null,
      newNormPos: cand.normPos,
      physicalSize,
      refFrame: terrainRefFrame,
      baseCenterFull: cand.baseCenterFull,
      baseRadiusFull: cand.baseRadiusFull,
      maxSpanIn: cand.maxSpan,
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
  if (confirmMode) {
    allowSpawnNew.pendingBuffer.length = 0;
    allowSpawnNew.pendingBuffer.push(...nextPending);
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
