// Transparent counters distort the glyph below them and add bright
// highlights in areas where the bare artwork is dark.
function gray(frame, x, y) {
  const col = Math.floor(x), row = Math.floor(y);
  if (col < 0 || row < 0 || col + 1 >= frame.width || row + 1 >= frame.height) return NaN;
  const index = row * frame.width + col;
  const u = x - col, v = y - row;
  const a = frame.pixels[index] * (1 - u) + frame.pixels[index + 1] * u;
  const b = frame.pixels[index + frame.width] * (1 - u) + frame.pixels[index + frame.width + 1] * u;
  return a * (1 - v) + b * v;
}

function localStep(board, x, y, center, axis) {
  const probe = axis === "x"
    ? board.at({ x: x + 0.001, y })
    : board.at({ x, y: y + 0.001 });
  const local = { x: probe.x - center.x, y: probe.y - center.y };
  // Near the board perimeter (e.g. bottom/right track slots inside refinePrintedBoard's
  // edge-inset fade band), edge blending compresses the local finite-difference Jacobian
  // even though the physical board is flat. Fall back to a nearby interior chord when distorted.
  const coord = axis === "x" ? x : y;
  if (coord > 0.08 && coord < 0.92) return local;
  const start = coord >= 0.92 ? Math.max(0.08, coord - 0.10) : Math.min(0.88, coord + 0.06);
  const end = start + 0.04;
  const a = axis === "x" ? board.at({ x: start, y }) : board.at({ x, y: start });
  const b = axis === "x" ? board.at({ x: end, y }) : board.at({ x, y: end });
  const interior = { x: (b.x - a.x) / 40, y: (b.y - a.y) / 40 };
  const localMag = Math.hypot(local.x, local.y);
  const interiorMag = Math.hypot(interior.x, interior.y);
  if (Number.isFinite(interiorMag) && interiorMag > 1e-6 &&
      (localMag < interiorMag * 0.92 || localMag > interiorMag * 1.15)) {
    return interior;
  }
  return local;
}

export function prepareTrackBeads(slots, board, reference, frameSize) {
  return slots.map(slot => {
    const x = slot.x / 1600, y = slot.y;
    const center = board.at({ x, y });
    const stepX = localStep(board, x, y, center, "x");
    const stepY = localStep(board, x, y, center, "y");
    const vx = { x: center.x + stepX.x, y: center.y + stepX.y };
    const vy = { x: center.x + stepY.x, y: center.y + stepY.y };
    const grid = new Map();
    for (let row = -17; row <= 17; row++) {
      for (let col = -17; col <= 17; col++) {
        const dx = col * 0.96, dy = row * 1.63;
        grid.set(`${col},${row}`, gray(reference, (x + dx * 0.001) * (reference.width - 1),
          (y + dy * 0.001) * (reference.height - 1)));
      }
    }
    const samples = [], border = [], outer = [];
    const flanks = { left: [], right: [] };
    let sum = 0, square = 0, borderSum = 0, borderSquare = 0, darkCoreCount = 0;
    for (let row = -15; row <= 15; row++) {
      for (let col = -15; col <= 15; col++) {
        const radius = col * col + row * row;
        if (radius > 225) continue;
        const dx = col * 0.96, dy = row * 1.63;
        const value = grid.get(`${col},${row}`);
        // Erode the dark background mask away from printed glyph strokes so minor
        // font-width differences between digital artwork and physical boards do not
        // produce false highlight counts on empty fields.
        let maxNear = value, maxWide = value;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const neighbor = grid.get(`${col + dc},${row + dr}`);
            if (neighbor === undefined) continue;
            if (Math.abs(dr) <= 1 && Math.abs(dc) <= 1) maxNear = Math.max(maxNear, neighbor);
            maxWide = Math.max(maxWide, neighbor);
          }
        }
        const darkCore = maxNear < 80;
        const point = {
          x: center.x + dx * (vx.x - center.x) + dy * (vy.x - center.x),
          y: center.y + dx * (vx.y - center.y) + dy * (vy.y - center.y),
          value,
          dark: value < 70 && (Math.abs(col) >= 3 || Math.abs(row) >= 5),
          darkCore,
          darkDeep: maxWide < 85,
        };
        if (radius <= 111) {
          samples.push(point);
          if (darkCore) darkCoreCount++;
          sum += value;
          square += value * value;
        } else {
          border.push(point);
          borderSum += value;
          borderSquare += value * value;
        }
      }
    }
    // Sample strictly above the rail (never past the bottom board edge onto the table)
    // to detect hands or projected vertical scanner beams crossing individual fields.
    for (let row = -26; row <= -18; row += 2) {
      for (let col = -8; col <= 8; col += 2) {
        const dx = col * 0.96, dy = row * 1.63;
        const refValue = gray(reference, (x + dx * 0.001) * (reference.width - 1),
          (y + dy * 0.001) * (reference.height - 1));
        if (!Number.isFinite(refValue)) continue;
        outer.push({
          x: center.x + dx * (vx.x - center.x) + dy * (vy.x - center.x),
          y: center.y + dx * (vx.y - center.y) + dy * (vy.y - center.y),
          value: refValue,
        });
      }
    }
    if (slot.value === 0) {
      // Sample dark-board pixels on the left/right flanks immediately outside endpoint slots
      // (Skull / Round 0) so side-encroaching opaque objects (Escape Pods, Startspieler markers)
      // mark the slot occluded without false-triggering on printed white arrows (`>`).
      for (const [side, minCol, maxCol] of [["left", -21, -17], ["right", 17, 25]]) {
        for (let row = -10; row <= 10; row += 2) {
          for (let col = minCol; col <= maxCol; col += 2) {
            const dx = col * 0.96, dy = row * 1.63;
            const refX = (x + dx * 0.001) * (reference.width - 1);
            const refY = (y + dy * 0.001) * (reference.height - 1);
            const refValue = gray(reference, refX, refY);
            if (!Number.isFinite(refValue) || refValue >= 60) continue;
            flanks[side].push({
              x: center.x + dx * (vx.x - center.x) + dy * (vy.x - center.x),
              y: center.y + dx * (vx.y - center.y) + dy * (vy.y - center.y),
              value: refValue,
            });
          }
        }
      }
    }
    const xs = slot.polygon.map(point => point.x), ys = slot.polygon.map(point => point.y);
    const left = Math.min(...xs), top = Math.min(...ys);
    return {
      ...slot, samples, sum, variance: square * samples.length - sum * sum, darkCoreCount,
      border, borderSum, borderVariance: borderSquare * border.length - borderSum * borderSum,
      outer, flanks,
      anchor: [center.x / frameSize.width, center.y / frameSize.height],
      box: [left, top, Math.max(...xs) - left, Math.max(...ys) - top],
    };
  });
}

function showsPrintedBorder(frame, { border, borderSum, borderVariance }, baseDx = 0, baseDy = 0) {
  const n = border.length;
  for (let dy = baseDy - 2; dy <= baseDy + 2; dy++) {
    for (let dx = baseDx - 2; dx <= baseDx + 2; dx++) {
      let total = 0, square = 0, product = 0;
      for (const sample of border) {
        const value = gray(frame, sample.x + dx, sample.y + dy);
        total += value;
        square += value * value;
        product += value * sample.value;
      }
      const correlation = (product * n - borderSum * total) /
        Math.sqrt(borderVariance * (square * n - total * total));
      if (correlation >= 0.25) return true;
    }
  }
  return false;
}

function sampleOuterLevel(frame, slot, dx = 0, dy = 0) {
  if (!slot.outer?.length) return NaN;
  let total = 0, refTotal = 0, count = 0;
  for (const sample of slot.outer) {
    const value = gray(frame, sample.x + dx, sample.y + dy);
    if (Number.isFinite(value)) {
      total += value;
      refTotal += sample.value;
      count++;
    }
  }
  return count ? (total - refTotal * 0.5) / count : NaN;
}

function medianOf(values) {
  if (!values.length) return 0;
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function sampleLocalDarkBaseline(frame, slot, dx = 0, dy = 0) {
  if (!slot.outer?.length) return null;
  const obs = [];
  const refs = [];
  for (const sample of slot.outer) {
    if (sample.value >= 60) continue;
    const value = gray(frame, sample.x + dx, sample.y + dy);
    if (Number.isFinite(value)) {
      obs.push(value);
      refs.push(sample.value);
    }
  }
  if (obs.length < 4) return null;
  return { obs: medianOf(obs), ref: medianOf(refs) };
}

function isFlankDisturbed(frame, slot, railModel, baseDx = 0, baseDy = 0) {
  if (!slot.flanks || !railModel || !Number.isFinite(railModel.gain) || railModel.gain <= 0.05) return false;
  const { gain, bias } = railModel;
  // Compare dark flank pixels against the slot's OWN local dark cardboard level right above it
  // so natural lighting gradients across the table never trigger false occlusion on clean rails.
  const localDark = sampleLocalDarkBaseline(frame, slot, baseDx, baseDy);
  const pixelThreshold = Math.max(20, 36 * gain);
  const meanThreshold = Math.max(22, 38 * gain);
  for (const samples of [slot.flanks.left, slot.flanks.right]) {
    if (!samples?.length || samples.length < 6) continue;
    let bestMean = Infinity;
    let bestRatio = 1;
    let validEnough = false;
    for (let oy = -2; oy <= 2; oy++) {
      for (let ox = -2; ox <= 2; ox++) {
        let sumDiff = 0;
        let disturbed = 0;
        let count = 0;
        for (const sample of samples) {
          const observed = gray(frame, sample.x + baseDx + ox, sample.y + baseDy + oy);
          if (!Number.isFinite(observed)) continue;
          const expected = localDark
            ? localDark.obs + gain * (sample.value - localDark.ref)
            : gain * sample.value + bias;
          const diff = Math.abs(observed - expected);
          sumDiff += diff;
          if (diff > pixelThreshold) disturbed++;
          count++;
        }
        if (count < 6) continue;
        validEnough = true;
        const mean = sumDiff / count;
        const ratio = disturbed / count;
        if (mean < bestMean) {
          bestMean = mean;
          bestRatio = ratio;
        }
      }
    }
    if (validEnough && bestMean > meanThreshold && bestRatio >= 0.45) return true;
  }
  return false;
}

function intensityFit(frame, slot, range = 2, baseDx = 0, baseDy = 0) {
  const { samples, sum, variance } = slot;
  const n = samples.length;
  const values = new Float32Array(n);
  let best;
  for (let dy = baseDy - range; dy <= baseDy + range; dy++) {
    for (let dx = baseDx - range; dx <= baseDx + range; dx++) {
      let total = 0, square = 0, product = 0;
      for (const [i, sample] of samples.entries()) {
        const value = gray(frame, sample.x + dx, sample.y + dy);
        values[i] = value;
        total += value;
        square += value * value;
        product += value * sample.value;
      }
      const adjustment = product * n - sum * total;
      const observedVariance = square * n - total * total;
      const correlation = adjustment / Math.sqrt(variance * observedVariance);
      if (!Number.isFinite(correlation) || (best && correlation <= best.correlation)) continue;
      const gain = adjustment / variance;
      const bias = (total - gain * sum) / n;
      // A dim round field can still have a distorted digit with faint highlights.
      const contrast = Math.sqrt(observedVariance) / n;
      const faintThreshold = Math.max(20, Math.min(36, contrast * 0.82));
      const relativeThreshold = Math.max(7, contrast * 0.82);
      const coreThreshold = Math.max(18, Math.min(28, contrast * 0.72));
      const deepThreshold = Math.max(16, Math.min(24, contrast * 0.65));
      let highlights = 0, faintHighlights = 0, relativeHighlights = 0;
      let coreHighlights = 0, deepHighlights = 0, relativeCoreHighlights = 0;
      for (const [i, sample] of samples.entries()) {
        const residual = values[i] - (gain * sample.value + bias);
        if (sample.dark) {
          if (residual > 36) highlights++;
          if (residual > faintThreshold) faintHighlights++;
          if (slot.value === 0 && residual > relativeThreshold) relativeHighlights++;
        }
        if (sample.darkCore) {
          if (residual > coreThreshold) coreHighlights++;
          if (slot.value === 0 && residual > relativeThreshold) relativeCoreHighlights++;
        }
        if (sample.darkDeep && residual > deepThreshold) deepHighlights++;
      }
      best = { correlation, gain, bias, highlights, faintHighlights, relativeHighlights,
        coreHighlights, deepHighlights, relativeCoreHighlights, dx, dy };
    }
  }
  return best;
}

function separatesFromNumberedFields(end, numbered) {
  if (numbered.length < 3) return false;
  const sorted = numbered.toSorted((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const separation = sorted[0] - end.fit.correlation;
  return end.slot.track === "round"
    ? median >= 0.55 && median - end.fit.correlation >= 0.27 && separation >= 0.13
    : median >= 0.60 && median - end.fit.correlation >= 0.14 && separation >= 0.04;
}

function recoverZero(frame, endpoint, numbered, occluded, railModel) {
  if (!endpoint || numbered.length < 3 || occluded.has(endpoint.slot)) return null;
  // Give the bare end symbol a wider alignment search before treating
  // a mismatch as a bead. The smaller window is enough for the digits.
  const { slot } = endpoint;
  const round = slot.track === "round";
  const maxCorrelation = round ? 0.52 : 0.65;
  if (endpoint.fit.correlation > maxCorrelation) return null;
  let fit = intensityFit(frame, slot, 7);
  // If the immediate neighbor (slot 1) drifted off the initial window due to board-corner warp
  // or shift, also check slot 0 centered on the neighbor's offset (and extrapolated corner trend)
  // so a displaced bare endpoint symbol never looks like a bead.
  const neighbor = numbered.find(item => item.slot.value === 1);
  if (neighbor) {
    const neighborFit = neighbor.fit.correlation >= 0.55 ? neighbor.fit : intensityFit(frame, neighbor.slot, 7);
    if (neighborFit && (Math.abs(neighborFit.dx) >= 3 || Math.abs(neighborFit.dy) >= 3)) {
      const candidates = [[neighborFit.dx, neighborFit.dy]];
      const prevNeighbor = numbered.find(item => item.slot.value === 2);
      const prevFit = prevNeighbor
        ? (prevNeighbor.fit.correlation >= 0.55 ? prevNeighbor.fit : intensityFit(frame, prevNeighbor.slot, 7))
        : null;
      if (prevFit) {
        const extrapDx = Math.round(neighborFit.dx + (neighborFit.dx - prevFit.dx) * 1.5);
        const extrapDy = Math.round(neighborFit.dy + (neighborFit.dy - prevFit.dy) * 1.5);
        if (Math.abs(extrapDx - neighborFit.dx) >= 2 || Math.abs(extrapDy - neighborFit.dy) >= 2) {
          candidates.push([extrapDx, extrapDy]);
        }
      }
      for (const [cx, cy] of candidates) {
        const shiftedFit = intensityFit(frame, slot, 6, cx, cy);
        if (shiftedFit && (!fit || shiftedFit.correlation > fit.correlation)) fit = shiftedFit;
      }
      // Reject weak corner-warp proposals when the immediate neighbor itself warped >= 4px away
      // from the rest of the rail and failed its local registration.
      if (railModel && neighbor.fit.correlation < 0.45 &&
          Math.hypot(neighborFit.dx - railModel.dx, neighborFit.dy - railModel.dy) >= 4 &&
          (!fit || fit.highlights < 16)) {
        return null;
      }
    }
  }
  if (!fit || fit.correlation > maxCorrelation || fit.relativeHighlights < 16) return null;
  if (!round && slot.darkCoreCount >= 20 && fit.relativeCoreHighlights < 8 && fit.coreHighlights < 10) return null;
  // Guard against empty dark-red round:0 icons whose low contrast produces small residual counts
  // only by shifting leftward into the adjacent printed white arrow (`>`).
  if (round && railModel && fit.dx <= railModel.dx - 3 && fit.highlights < 8 && fit.faintHighlights < 12) return null;
  // Opaque side-overlapping pieces (Escape Pods, Startspieler tokens) disturb the dark flank.
  if (isFlankDisturbed(frame, slot, railModel, fit.dx, fit.dy)) return null;
  const end = { slot, fit };
  const correlations = numbered.map(item => item.fit.correlation);
  if (separatesFromNumberedFields(end, correlations)) return { slot };

  // A shift (or wide-angle corner lens distortion) can lower the fit of neighboring digits together.
  // Use a wider alignment rematch to validate the endpoint and refresh its rail alignment.
  const rematched = numbered.map(({ slot, fit }) => intensityFit(frame, slot, 6)?.correlation ?? fit.correlation);
  return separatesFromNumberedFields(end, rematched) ? { slot, alignment: [...rematched, fit.correlation] } : null;
}

export function detectTrackBeads(frame, slots) {
  const ranked = new Map();
  const fits = new Map();
  const faintRounds = [];
  const destructionReads = [];
  const numberedByTrack = new Map();
  const endpoints = new Map();
  const slotReadings = new Map();

  for (const slot of slots) {
    let fit = intensityFit(frame, slot);
    // Corner endpoint slots (especially Round 0 / Hyperspace Jump at x=0.95) can experience
    // 3-6px lens/fold shift relative to the global homography; refine alignment when weak so
    // an empty shifted corner doesn't look occluded and a real bead measures true highlights.
    if (slot.value === 0 && fit && fit.correlation < 0.65) {
      const wideFit = intensityFit(frame, slot, 6);
      if (wideFit && wideFit.correlation > fit.correlation + 0.08) fit = wideFit;
    }
    const outerLevel = fit ? sampleOuterLevel(frame, slot, fit.dx, fit.dy) : NaN;
    const list = slotReadings.get(slot.track) ?? [];
    list.push({ slot, fit, outerLevel });
    slotReadings.set(slot.track, list);
  }

  // Detect localized hand or scanner-beam occlusion on individual slots even when
  // fewer than half the rail is covered and the rail median stays high.
  const occludedSlots = new Set();
  const occludedTracks = new Set();
  const railModels = new Map();
  for (const [track, readings] of slotReadings) {
    const cleanNumbered = readings.filter(item => item.slot.value > 0 && item.fit && item.fit.correlation >= 0.55);
    const railModel = cleanNumbered.length >= 2
      ? {
          gain: medianOf(cleanNumbered.map(item => item.fit.gain)),
          bias: medianOf(cleanNumbered.map(item => item.fit.bias)),
          dx: Math.round(medianOf(cleanNumbered.map(item => item.fit.dx))),
          dy: Math.round(medianOf(cleanNumbered.map(item => item.fit.dy))),
        }
      : null;
    if (railModel) railModels.set(track, railModel);
    const validOuter = readings.map(item => item.outerLevel).filter(Number.isFinite);
    const medianOuter = validOuter.length >= 3 ? medianOf(validOuter) : NaN;
    const directlyOccluded = new Set();
    for (const reading of readings) {
      const { slot, fit, outerLevel } = reading;
      const outDiff = Number.isFinite(medianOuter) && Number.isFinite(outerLevel)
        ? Math.abs(outerLevel - medianOuter) : 0;
      reading.medianOuter = medianOuter;
      const outerDisturbed = outDiff > 28;
      const flankDisturbed = slot.value === 0 && railModel &&
        isFlankDisturbed(frame, slot, railModel, fit?.dx ?? railModel.dx, fit?.dy ?? railModel.dy);
      const flatOcclusion = fit && fit.correlation < 0.35 && fit.highlights < 12 &&
        (slot.value > 0 || (fit.faintHighlights < 12 && fit.relativeHighlights < 14)) &&
        !showsPrintedBorder(frame, slot, fit.dx, fit.dy);
      if (outerDisturbed || flankDisturbed || flatOcclusion) {
        directlyOccluded.add(slot);
        occludedSlots.add(slot);
      }
    }
    if (directlyOccluded.size > 0) occludedTracks.add(track);
    if (directlyOccluded.size >= 2) {
      const occludedValues = new Set([...directlyOccluded].map(slot => slot.value));
      for (const { slot } of readings) {
        if (occludedValues.has(slot.value - 1) || occludedValues.has(slot.value + 1)) occludedSlots.add(slot);
      }
    }
  }

  for (const [track, readings] of slotReadings) {
    for (const { slot, fit, medianOuter } of readings) {
      if (fit) {
        const correlations = fits.get(track) ?? [];
        correlations.push(fit.correlation);
        fits.set(track, correlations);
        const reading = { slot, fit };
        if (slot.value === 0) {
          endpoints.set(track, reading);
        } else {
          const numbered = numberedByTrack.get(track) ?? [];
          numbered.push(reading);
          numberedByTrack.set(track, numbered);
        }
      }
      if (track === "self-destruct") destructionReads.push({ slot, fit });
      if (occludedSlots.has(slot)) continue;
      if (!fit || fit.correlation > 0.65) continue;

      let activeFit = fit;
      let coreVerified = false;
      let borderOffset = [0, 0];
      if (track === "self-destruct") {
        const fit4 = intensityFit(frame, slot, 4);
        if (!fit4) continue;
        const outer4 = sampleOuterLevel(frame, slot, fit4.dx, fit4.dy);
        if (Number.isFinite(medianOuter) && Number.isFinite(outer4) && Math.abs(outer4 - medianOuter) > 28) {
          occludedSlots.add(slot);
          occludedTracks.add(track);
          continue;
        }
        // Reject bare printed digits that merely shifted by 3-4 pixels.
        if (fit4.correlation > 0.70) continue;
        const shifted = fit4.correlation > fit.correlation + 0.04;
        const checkFit = shifted ? fit4 : fit;
        if (shifted) borderOffset = [fit4.dx, fit4.dy];
        if (slot.darkCoreCount >= 20) {
          const otherCorrs = readings.filter(item => item.slot !== slot && item.fit).map(item => item.fit.correlation);
          const drop = medianOf(otherCorrs) - fit4.correlation;
          const strongCore = fit4.coreHighlights >= 12 &&
            (fit4.deepHighlights >= 1 || (fit4.coreHighlights >= 13 && fit4.correlation <= 0.56 && checkFit.highlights >= 26));
          const distinctDrop = slot.value > 0
            ? (fit4.correlation <= 0.56 && drop >= 0.15 && fit4.coreHighlights >= 7 && checkFit.highlights >= 20)
            : (fit4.correlation <= 0.62 && drop >= 0.20 && fit4.coreHighlights >= 10 &&
                (fit4.deepHighlights >= 1 || fit4.coreHighlights >= 12) && checkFit.highlights >= 16);
          if (!strongCore && !distinctDrop) continue;
          coreVerified = distinctDrop;
        }
        activeFit = checkFit;
      } else if (slot.value === 0) {
        const fit4 = intensityFit(frame, slot, 6);
        if (!fit4 || fit4.correlation > 0.70) continue;
        if (fit4.correlation > fit.correlation + 0.04) {
          activeFit = fit4;
          borderOffset = [fit4.dx, fit4.dy];
        }
      }

      // An occluding object distorts the digit and its surrounding print.
      // Only check the border on numbered slots for unusually broad or strong changes;
      // on value === 0 (dark-red Skull / Hyperspace brackets), a real glass bead covers the
      // thin brackets while flank & outer occlusion checks guard against opaque encroachers.
      if (slot.value > 0 && (activeFit.correlation < 0.28 || activeFit.highlights > slot.samples.length * 0.20) &&
          !showsPrintedBorder(frame, slot, borderOffset[0] || activeFit.dx, borderOffset[1] || activeFit.dy)) continue;
      // A visibly distorted digit requires fewer independent highlights.
      const requiredHighlights = activeFit.correlation <= 0.52 && slot.value > 0 ? 12 : 24;
      const score = count => 1 - activeFit.correlation + Math.min(count / slot.samples.length, 0.2) * 1.6;
      if (activeFit.highlights >= requiredHighlights || coreVerified) {
        const proposals = ranked.get(track) ?? [];
        proposals.push({ slot, fit: activeFit, score: score(activeFit.highlights) });
        ranked.set(track, proposals);
      } else if (track === "round" && activeFit.faintHighlights >= requiredHighlights) {
        faintRounds.push({ slot, fit: activeFit, score: score(activeFit.faintHighlights) });
      }
    }
  }
  if (!ranked.has("round") && faintRounds.length) ranked.set("round", faintRounds);
  // The bead can distort the dark end symbol and its rim without many bright highlights.
  // Require a registered row and a clear separation from every numbered field.
  const roundEnd = endpoints.get("round");
  const numberedReads = (numberedByTrack.get("round") ?? []).map(({ fit }) => fit.correlation).sort((a, b) => a - b);
  const roundAlignment = numberedReads[Math.floor(numberedReads.length / 2)];
  const endFit = roundEnd?.fit;
  const endSeparation = endFit ? Math.min(...numberedReads) - endFit.correlation : 0;
  // A faint reflection can still be corroborated by the distortion of the printed symbol.
  const faintEnd = endFit && endFit.correlation >= 0.19 && endFit.correlation <= 0.35 && endSeparation >= 0.27;
  if (endFit && !occludedSlots.has(roundEnd.slot) && roundAlignment >= 0.60 && endFit.correlation <= 0.42 &&
      endSeparation >= 0.21 && endFit.faintHighlights >= (faintEnd ? 12 : 24)) {
    const proposals = (ranked.get("round") ?? []).filter(({ slot }) => slot.value !== 0);
    const score = 1 - roundEnd.fit.correlation +
      Math.min(roundEnd.fit.faintHighlights / roundEnd.slot.samples.length, 0.2) * 1.6;
    ranked.set("round", [...proposals, { ...roundEnd, score }]);
  }
  const objects = [...fits.keys()].flatMap(track => {
    const proposals = ranked.get(track) ?? [];
    proposals.sort((a, b) => b.score - a.score);
    const [first, next] = proposals;
    let slot = first?.slot;
    if (next && first.score - next.score < 0.09) {
      // In daylight the bare printed digits can also produce bright residues.
      // A complete bead still distorts its digit more than the other slots.
      const distinctRoundBead = first.slot.track === "round" && first.slot.value > 0 &&
        first.fit.highlights >= 24 && first.fit.correlation <= 0.60 &&
        first.score - next.score >= 0.035 &&
        (next.fit.correlation - first.fit.correlation >= 0.052 ||
          (first.fit.highlights >= 30 && first.fit.highlights - next.fit.highlights >= 14));
      if (!distinctRoundBead) slot = undefined;
    }
    if (track === "self-destruct" && slot) {
      let sdMedian = medianOf(fits.get(track) ?? []);
      if (sdMedian < 0.54) {
        const realigned = destructionReads.map(({ slot: item, fit }) =>
          intensityFit(frame, item, 4)?.correlation ?? fit?.correlation ?? 0);
        sdMedian = medianOf(realigned);
        if (sdMedian >= 0.58) fits.set(track, realigned);
      }
      if (sdMedian < 0.56) slot = undefined;
    }
    const allowRecoverZero = track === "self-destruct" ? !slot && !proposals.length : slot?.value !== 0;
    if (allowRecoverZero) {
      const recovered = recoverZero(frame, endpoints.get(track), numberedByTrack.get(track) ?? [], occludedSlots, railModels.get(track));
      if (recovered) slot = recovered.slot;
      if (recovered?.alignment) fits.set(track, recovered.alignment);
    }
    return slot ? [{ kind: "track-marker", confidence: 0.8, anchor: slot.anchor, box: slot.box,
      track: slot.track, value: slot.value }] : [];
  });
  let emptyDestruction = false;
  if (destructionReads.length > 0 && !occludedTracks.has("self-destruct") &&
      !objects.some(item => item.track === "self-destruct") && !ranked.has("self-destruct")) {
    const isCleanSlot = (slot, fit, minCorrelation, trackMedian) => {
      if (!fit || fit.correlation < minCorrelation) return false;
      // Near-exact correlation confirms an unobstructed printed field even if print-vs-artwork
      // differences (e.g. thick strokes or adjacent printed arrows) create residual highlights.
      if (fit.correlation >= 0.80 && trackMedian - fit.correlation < 0.12) return true;
      if (trackMedian - fit.correlation >= 0.14 && fit.coreHighlights >= 6) return false;
      if (slot.darkCoreCount >= 20) return fit.coreHighlights <= 10 && fit.deepHighlights <= 1;
      return fit.highlights < 24;
    };
    const initialCorrs = destructionReads.map(({ fit }) => fit?.correlation ?? 0);
    const initialMedian = medianOf(initialCorrs);
    emptyDestruction = initialMedian >= 0.62 &&
      destructionReads.every(({ slot, fit }) => isCleanSlot(slot, fit, 0.58, initialMedian));
    if (!emptyDestruction) {
      // Round zero can start the jump if this rail is clearly empty.
      // Realign shifted slots and use eroded dark-core highlights so bare printed
      // digits with slight font differences still confirm an empty rail.
      const realigned = destructionReads.map(({ slot, fit }) =>
        isCleanSlot(slot, fit, 0.64, initialMedian) ? { slot, fit } : { slot, fit: intensityFit(frame, slot, 4) });
      const corrs = realigned.map(({ fit }) => fit?.correlation ?? 0);
      const median = medianOf(corrs);
      if (median >= 0.60 && realigned.every(({ slot, fit }) => isCleanSlot(slot, fit, 0.49, median))) {
        emptyDestruction = true;
        fits.set("self-destruct", corrs);
      }
    }
  }
  const trackAlignment = Object.fromEntries([...fits].map(([track, correlations]) => [track,
    medianOf(correlations)]));
  const alignment = Object.values(trackAlignment);
  return { objects, emptyDestruction, trackAlignment, alignment: alignment.length ? Math.min(...alignment) : 0 };
}

export function followTrackBeads(initialSlots, remap) {
  let slots = initialSlots;
  let referenceAlignment = {};
  let weakFrames = 0;
  let lastAttempt = -Infinity;
  let pending = false;

  return {
    get slots() { return slots; },
    read(frame, timestamp) {
      if (!slots.length) return { objects: [], emptyDestruction: false };
      const reading = detectTrackBeads(frame, slots);
      const tracks = [...new Set([...Object.keys(referenceAlignment), ...Object.keys(reading.trackAlignment)])];
      const readingFor = track => reading.trackAlignment[track] ?? 0;
      const weak = new Set(tracks.filter(track => readingFor(track) < (referenceAlignment[track] ?? 0) - 0.085));
      for (const track of tracks) {
        if (!weak.has(track)) referenceAlignment[track] = Math.max(readingFor(track), (referenceAlignment[track] ?? 0) - 0.002);
      }
      if (!weak.size) {
        weakFrames = 0;
        return reading;
      }
      // A hand or a flash can hide a rail briefly. Wait for another frame and
      // keep the confirmed counters while the printed board is located again.
      if (++weakFrames >= 2 && !pending && timestamp - lastAttempt >= 1700) {
        lastAttempt = timestamp;
        const accept = updatedSlots => {
          const updated = detectTrackBeads(frame, updatedSlots);
          if (tracks.some(track => {
            const alignment = updated.trackAlignment[track] ?? 0;
            return weak.has(track) ? alignment < readingFor(track) + 0.055 || alignment < referenceAlignment[track] - 0.12
              : alignment < readingFor(track) - 0.04;
          })) return;
          slots = updatedSlots;
          referenceAlignment = updated.trackAlignment;
          weakFrames = 0;
          return updated;
        };
        try {
          const update = remap(frame);
          if (update?.then) {
            pending = true;
            update.then(accept).catch(() => {}).finally(() => { pending = false; });
          } else {
            const updated = accept(update);
            if (updated) return updated;
          }
        } catch {
          // A physical obstruction may also prevent finding the board.
        }
      }
      // Occlusion or glare on one rail should leave a readable rail usable.
      return { ...reading, objects: reading.objects.filter(item => !weak.has(item.track)),
        emptyDestruction: reading.emptyDestruction && !weak.has("self-destruct") };
    },
  };
}
