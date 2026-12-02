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

export function prepareTrackBeads(slots, board, reference, frameSize) {
  return slots.map(slot => {
    const x = slot.x / 1600, y = slot.y;
    const center = board.at({ x, y });
    const vx = board.at({ x: x + 0.001, y });
    const vy = board.at({ x, y: y + 0.001 });
    const samples = [], border = [];
    let sum = 0, square = 0, borderSum = 0, borderSquare = 0;
    for (let row = -15; row <= 15; row++) {
      for (let col = -15; col <= 15; col++) {
        const radius = col * col + row * row;
        if (radius > 225) continue;
        const dx = col * 0.96, dy = row * 1.63;
        const value = gray(reference, (x + dx * 0.001) * (reference.width - 1),
          (y + dy * 0.001) * (reference.height - 1));
        const point = {
          x: center.x + dx * (vx.x - center.x) + dy * (vy.x - center.x),
          y: center.y + dx * (vx.y - center.y) + dy * (vy.y - center.y),
          value, dark: value < 70 && (Math.abs(col) >= 3 || Math.abs(row) >= 5),
        };
        if (radius <= 111) {
          samples.push(point);
          sum += value;
          square += value * value;
        } else {
          border.push(point);
          borderSum += value;
          borderSquare += value * value;
        }
      }
    }
    const xs = slot.polygon.map(point => point.x), ys = slot.polygon.map(point => point.y);
    const left = Math.min(...xs), top = Math.min(...ys);
    return {
      ...slot, samples, sum, variance: square * samples.length - sum * sum,
      border, borderSum, borderVariance: borderSquare * border.length - borderSum * borderSum,
      anchor: [center.x / frameSize.width, center.y / frameSize.height],
      box: [left, top, Math.max(...xs) - left, Math.max(...ys) - top],
    };
  });
}

function showsPrintedBorder(frame, { border, borderSum, borderVariance }) {
  const n = border.length;
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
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

function intensityFit(frame, slot) {
  const { samples, sum, variance } = slot;
  const n = samples.length;
  const values = new Float32Array(n);
  let best;
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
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
      let highlights = 0, faintHighlights = 0;
      for (const [i, sample] of samples.entries()) {
        if (!sample.dark) continue;
        const residual = values[i] - (gain * sample.value + bias);
        if (residual > 36) highlights++;
        if (residual > faintThreshold) faintHighlights++;
      }
      best = { correlation, highlights, faintHighlights };
    }
  }
  return best;
}

export function detectTrackBeads(frame, slots) {
  const ranked = new Map();
  const fits = new Map();
  const faintRounds = [];
  const destructionReads = [];
  const numberedReads = [];
  let roundEnd;
  for (const slot of slots) {
    const fit = intensityFit(frame, slot);
    if (fit) {
      const correlations = fits.get(slot.track) ?? [];
      correlations.push(fit.correlation);
      fits.set(slot.track, correlations);
    }
    if (slot.track === "self-destruct") destructionReads.push(fit);
    if (slot.track === "round" && fit) {
      if (slot.value === 0) roundEnd = { slot, fit };
      else numberedReads.push(fit.correlation);
    }
    if (!fit || fit.correlation > 0.65) continue;
    // An occluding object distorts the digit and its surrounding print.
    // Only check the border for unusually broad or strong changes.
    if ((fit.correlation < 0.28 || fit.highlights > slot.samples.length * 0.20) &&
        !showsPrintedBorder(frame, slot)) continue;
    // A visibly distorted digit requires fewer independent highlights.
    const requiredHighlights = fit.correlation <= 0.52 && slot.value > 0 ? 12 : 24;
    const score = count => 1 - fit.correlation + Math.min(count / slot.samples.length, 0.2) * 1.6;
    if (fit.highlights >= requiredHighlights) {
      const proposals = ranked.get(slot.track) ?? [];
      proposals.push({ slot, fit, score: score(fit.highlights) });
      ranked.set(slot.track, proposals);
    } else if (slot.track === "round" && fit.faintHighlights >= requiredHighlights) {
      faintRounds.push({ slot, fit, score: score(fit.faintHighlights) });
    }
  }
  if (!ranked.has("round") && faintRounds.length) ranked.set("round", faintRounds);
  // The bead can distort the dark end symbol and its rim without many bright highlights.
  // Require a registered row and a clear separation from every numbered field.
  const roundAlignment = numberedReads.toSorted((a, b) => a - b)[Math.floor(numberedReads.length / 2)];
  const endFit = roundEnd?.fit;
  const endSeparation = endFit ? Math.min(...numberedReads) - endFit.correlation : 0;
  // A faint reflection can still be corroborated by the distortion of the printed symbol.
  const faintEnd = endFit && endFit.correlation >= 0.19 && endFit.correlation <= 0.35 && endSeparation >= 0.27;
  if (endFit && roundAlignment >= 0.60 && endFit.correlation <= 0.42 && endSeparation >= 0.21 &&
      endFit.faintHighlights >= (faintEnd ? 12 : 24)) {
    const proposals = (ranked.get("round") ?? []).filter(({ slot }) => slot.value !== 0);
    const score = 1 - roundEnd.fit.correlation +
      Math.min(roundEnd.fit.faintHighlights / roundEnd.slot.samples.length, 0.2) * 1.6;
    ranked.set("round", [...proposals, { ...roundEnd, score }]);
  }
  const objects = [...ranked.values()].flatMap(proposals => {
    proposals.sort((a, b) => b.score - a.score);
    const [first, next] = proposals;
    if (next && first.score - next.score < 0.09) {
      // In daylight the bare printed digits can also produce bright residues.
      // A complete bead still distorts its digit more than the other slots.
      const distinctRoundBead = first.slot.track === "round" && first.slot.value > 0 &&
        first.fit.highlights >= 24 && first.fit.correlation <= 0.60 &&
        first.score - next.score >= 0.035 &&
        (next.fit.correlation - first.fit.correlation >= 0.052 ||
          (first.fit.highlights >= 30 && first.fit.highlights - next.fit.highlights >= 14));
      if (!distinctRoundBead) return [];
    }
    return [{ kind: "track-marker", confidence: 0.8, anchor: first.slot.anchor, box: first.slot.box,
      track: first.slot.track, value: first.slot.value }];
  });
  const emptyDestruction = destructionReads.length > 0 && !ranked.has("self-destruct") &&
    destructionReads.every(fit => fit && fit.correlation >= 0.67 && fit.highlights < 24);
  const alignment = [...fits.values()].map(correlations =>
    correlations.toSorted((a, b) => a - b)[Math.floor(correlations.length / 2)]);
  return { objects, emptyDestruction, alignment: alignment.length ? Math.min(...alignment) : 0 };
}

export function followTrackBeads(initialSlots, remap) {
  let slots = initialSlots;
  let referenceAlignment;
  let weakFrames = 0;
  let lastAttempt = -Infinity;
  let pending = false;

  return {
    get slots() { return slots; },
    read(frame, timestamp) {
      if (!slots.length) return { objects: [], emptyDestruction: false };
      const reading = detectTrackBeads(frame, slots);
      if (referenceAlignment === undefined || reading.alignment >= referenceAlignment - 0.085) {
        referenceAlignment = Math.max(reading.alignment, (referenceAlignment ?? 0) - 0.002);
        weakFrames = 0;
        return reading;
      }
      // A hand or a flash can hide a rail briefly. Wait for another frame and
      // keep the confirmed counters while the printed board is located again.
      if (++weakFrames >= 2 && !pending && timestamp - lastAttempt >= 1700) {
        lastAttempt = timestamp;
        const accept = updatedSlots => {
          const updated = detectTrackBeads(frame, updatedSlots);
          if (updated.alignment < reading.alignment + 0.055 ||
              updated.alignment < referenceAlignment - 0.12) return;
          slots = updatedSlots;
          referenceAlignment = updated.alignment;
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
      return { objects: [], emptyDestruction: false };
    },
  };
}
