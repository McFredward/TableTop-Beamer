import { distance, gridPoint, normalizeGrid, percentile } from "./calibration-math.js";
import { perimeterAnchors, projectedOutlineOffset } from "./calibration-room-outlines.js";

const SAMPLES = [0.025, 0.036, ...Array.from({ length: 47 }, (_, i) => (i + 2) / 50), 0.964, 0.975];

function insetPerimeterPath({ srcXs, srcYs }, uInset, vInset) {
  const xs = [uInset, ...srcXs.filter(x => x > uInset + 1e-4 && x < 1 - uInset - 1e-4), 1 - uInset];
  const ys = [vInset, ...srcYs.filter(y => y > vInset + 1e-4 && y < 1 - vInset - 1e-4), 1 - vInset];
  return [
    ...xs.slice(0, -1).map(x => ({ x, y: vInset })),
    ...ys.slice(0, -1).map(y => ({ x: 1 - uInset, y })),
    ...xs.slice(1).reverse().map(x => ({ x, y: 1 - vInset })),
    ...ys.slice(1).reverse().map(y => ({ x: uInset, y })),
  ];
}

export function edgeDisplacement(side, t, scale, radius = 0.16) {
  const near = side.flatMap(({ anchor, delta }) => {
    const dx = (anchor.t - t) / radius;
    return Math.abs(dx) <= 1.35 ? [{ anchor, delta, dx, weight: Math.exp(-2.6 * dx ** 2) }] : [];
  });
  if (near.length < 3 || !near.some(sample => Math.abs(sample.dx) < 0.75)) return null;
  const median = percentile(near.map(sample => sample.delta), 0.5);
  const clean = near.filter(sample => Math.abs(sample.delta - median) < 2.6 * scale);
  if (clean.length < 3) return null;
  const closest = clean.reduce((a, b) => Math.abs(a.dx) < Math.abs(b.dx) ? a : b);
  const weight = clean.reduce((sum, item) => sum + item.weight, 0);
  const x = clean.reduce((sum, item) => sum + item.dx * item.weight, 0) / weight;
  const y = clean.reduce((sum, item) => sum + item.delta * item.weight, 0) / weight;
  const covariance = clean.reduce((sum, item) => sum + item.weight * (item.dx - x) * (item.delta - y), 0);
  const variance = clean.reduce((sum, item) => sum + item.weight * (item.dx - x) ** 2, 0);
  const rawDelta = y - x * covariance / (variance + 0.08);
  let minD = Infinity;
  let maxD = -Infinity;
  for (const item of clean) {
    if (item.delta < minD) minD = item.delta;
    if (item.delta > maxD) maxD = item.delta;
  }
  const pad = 1.5 * scale;
  const delta = Math.max(minD - pad, Math.min(maxD + pad, rawDelta));
  return { ...closest.anchor.normal, delta };
}

export function combineEdgeDisplacements(a, b) {
  if (!a) return b ? { x: b.x * b.delta, y: b.y * b.delta } : { x: 0, y: 0 };
  if (b) {
    const determinant = a.x * b.y - a.y * b.x;
    if (Math.abs(determinant) > 0.35) {
      return { x: (a.delta * b.y - b.delta * a.y) / determinant,
        y: (b.delta * a.x - a.delta * b.x) / determinant };
    }
    const dot = a.x * b.x + a.y * b.y;
    if (dot > 0.5) {
      const avg = (a.delta + b.delta) / (2 * (1 + dot));
      return { x: (a.x + b.x) * avg, y: (a.y + b.y) * avg };
    }
  }
  return { x: a.x * a.delta, y: a.y * a.delta };
}

function moveBoundary(grid, sides, board, projector, scale, { uInset = 0, vInset = 0, maxStepPx = 6, clampToBounds = false, size = null } = {}) {
  const { srcXs, srcYs } = grid;
  const bottom = srcYs.length - 1, right = srcXs.length - 1;
  // Moving a boundary vertex shifts an inset guide at `inset` by (1 - inset / cellStep).
  const gainTop = Math.max(0.65, 1 - vInset / (srcYs[1] - srcYs[0]));
  const gainBottom = Math.max(0.65, 1 - vInset / (srcYs[bottom] - srcYs[bottom - 1]));
  const gainLeft = Math.max(0.65, 1 - uInset / (srcXs[1] - srcXs[0]));
  const gainRight = Math.max(0.65, 1 - uInset / (srcXs[right] - srcXs[right - 1]));
  const scaled = (disp, gain) => disp && { ...disp, delta: disp.delta / gain };
  const points = grid.points.map((row, r) => row.map((position, c) => {
    const x = srcXs[c], y = srcYs[r];
    const horiz = r === 0
      ? scaled(edgeDisplacement(sides[0], x, scale), gainTop)
      : r === bottom
        ? scaled(edgeDisplacement(sides[2], 1 - x, scale), gainBottom)
        : null;
    const vert = c === right
      ? scaled(edgeDisplacement(sides[1], y, scale), gainRight)
      : c === 0
        ? scaled(edgeDisplacement(sides[3], 1 - y, scale), gainLeft)
        : null;
    if (!horiz && !vert) return position;
    const applyDisp = (dispA, dispB) => {
      const { x: dx, y: dy } = combineEdgeDisplacements(dispA, dispB);
      const observed = board.at({ x, y });
      const target = { x: observed.x + dx / scale, y: observed.y + dy / scale };
      const shift = projector.correction(position, target, observed);
      const limit = Math.max(1, Math.hypot(shift.x, shift.y) / maxStepPx);
      return { x: position.x + shift.x / limit, y: position.y + shift.y / limit };
    };
    let { x: nx, y: ny } = applyDisp(horiz, vert);
    if (clampToBounds && size) {
      const clampY = (ny < 0 && ny > -32) ? 0 : (ny > size.height && ny < size.height + 32) ? size.height : null;
      const clampX = (nx < 0 && nx > -32) ? 0 : (nx > size.width && nx < size.width + 32) ? size.width : null;
      // When a corner hits one projector beam boundary (e.g. top-right clamped at y=0),
      // solve the perpendicular side independently so the unreachable clipped edge cannot kick
      // the corner sideways off the physical table lip!
      if (clampY !== null && horiz && vert) {
        const onlyVert = applyDisp(vert, null);
        nx = onlyVert.x;
        ny = clampY;
      } else if (clampX !== null && horiz && vert) {
        const onlyHoriz = applyDisp(horiz, null);
        nx = clampX;
        ny = onlyHoriz.y;
      } else {
        if (clampX !== null) nx = clampX;
        if (clampY !== null) ny = clampY;
      }
      if (nx < 0 && nx > -32) nx = 0;
      else if (nx > size.width && nx < size.width + 32) nx = size.width;
      if (ny < 0 && ny > -32) ny = 0;
      else if (ny > size.height && ny < size.height + 32) ny = size.height;
    }
    return { x: nx, y: ny };
  }));
  return { srcXs, srcYs, points };
}

function isBeamClampedReading(grid, board, projector, size, scale, anchor, delta) {
  if (!size) return false;
  const pos = gridPoint(grid, anchor.source.x, anchor.source.y);
  const nearLeft = pos.x <= 1.5;
  const nearRight = pos.x >= size.width - 1.5;
  const nearTop = pos.y <= 1.5;
  const nearBottom = pos.y >= size.height - 1.5;
  if (!nearLeft && !nearRight && !nearTop && !nearBottom) return false;
  const observed = board.at(anchor.source);
  const target = {
    x: observed.x + (anchor.normal.x * delta) / scale,
    y: observed.y + (anchor.normal.y * delta) / scale,
  };
  const shift = projector.correction(pos, target, observed);
  if (nearTop && shift.y < -0.25) return true;
  if (nearBottom && shift.y > 0.25) return true;
  if (nearLeft && shift.x < -0.25) return true;
  if (nearRight && shift.x > 0.25) return true;
  return false;
}

function accuracy(sides) {
  const allReadings = sides.flat();
  const reachable = allReadings.filter(item => !item.beamClamped);
  const readings = reachable.length >= 12 ? reachable : allReadings;
  const errors = readings.map(({ delta }) => Math.abs(delta));
  const cornerErrors = readings.filter(({ anchor }) => anchor.t < 0.085 || anchor.t > 0.915)
    .map(({ delta }) => Math.abs(delta));
  return errors.length ? {
    count: errors.length,
    sides: sides.filter(side => side.length).length,
    error: percentile(errors, 0.90),
    mean: errors.reduce((sum, error) => sum + error, 0) / errors.length,
    corners: percentile(cornerErrors, 0.90) ?? 0,
  } : null;
}

export async function refineBoardPerimeter({
  grid, board, projector, size, dark, scale, capture,
  searchPx = 9, maxStepPx = 6, clampToBounds = false,
  edgeInsetPx = 1.4, allowPartialSides = false, maxPasses = 5,
}) {
  const camera = { at(source) {
    const point = board.at(source);
    return { x: point.x * scale, y: point.y * scale };
  } };
  const tl = camera.at({ x: 0, y: 0 }), tr = camera.at({ x: 1, y: 0 });
  const br = camera.at({ x: 1, y: 1 }), bl = camera.at({ x: 0, y: 1 });
  const widthSpan = (distance(tl, tr) + distance(bl, br)) / 2;
  const heightSpan = (distance(tl, bl) + distance(tr, br)) / 2;
  // Project the measurement guide slightly inside the flat top of the board so
  // bright/saturated white tables and 2.5mm cardboard thickness cannot bias it.
  const guidePx = (searchPx > 12 ? 6.0 : 4.5) * scale;
  const uInset = Math.min(0.025, guidePx / Math.max(100, widthSpan));
  const vInset = Math.min(0.025, guidePx / Math.max(100, heightSpan));
  // Keep the projected outer border a hair inside the cut for printed boards so
  // projector blur does not bleed onto a bright table; tabletop calibration uses 0.
  const edgeInset = edgeInsetPx > 0
    ? Math.min(edgeInsetPx * scale, Math.min(widthSpan, heightSpan) * 0.0018)
    : 0;

  const rawAnchors = perimeterAnchors(camera, dark, { samples: SAMPLES, scale, fine: true, searchPx });
  const anchors = rawAnchors.map((side, index) => {
    const minT = Math.max(0.024, (index % 2 === 0 ? uInset : vInset) + 0.014);
    return side.filter(anchor => anchor.t >= minT && anchor.t <= 1 - minT).map(anchor => {
      const inwardSource = index === 0 ? { x: anchor.source.x, y: vInset }
        : index === 1 ? { x: 1 - uInset, y: anchor.source.y }
        : index === 2 ? { x: anchor.source.x, y: 1 - vInset }
        : { x: uInset, y: anchor.source.y };
      const inwardPoint = camera.at(inwardSource);
      const guideShift = (inwardPoint.x - anchor.origin.x) * anchor.normal.x +
        (inwardPoint.y - anchor.origin.y) * anchor.normal.y;
      return { ...anchor, targetOffset: anchor.offset + edgeInset + guideShift };
    });
  });

  const outlineReach = Math.round(Math.max(12, searchPx + 3) * scale);

  async function measure(candidate, pass) {
    const path = insetPerimeterPath(candidate, uInset, vInset).map(({ x, y }) => {
      const point = gridPoint(candidate, x, y);
      return { x: point.x / size.width, y: point.y / size.height };
    });
    const frame = await capture(path, pass);
    if (frame.width !== dark.width || frame.height !== dark.height) throw new Error("Camera size changed during calibration.");
    return anchors.map(side => {
      const readings = side.flatMap(anchor => {
        const observed = projectedOutlineOffset(frame, dark, anchor, {
          reach: outlineReach, center: anchor.targetOffset, normalizeLight: true,
        });
        if (observed === null) return [];
        const delta = anchor.targetOffset - observed;
        const beamClamped = clampToBounds
          ? isBeamClampedReading(candidate, board, projector, size, scale, anchor, delta)
          : false;
        return [{ anchor, delta, beamClamped }];
      });
      if (readings.length < 15) return [];
      const firstT = readings[0].anchor.t;
      const lastT = readings.at(-1).anchor.t;
      if (allowPartialSides) {
        return (lastT - firstT) >= 0.50 ? readings : [];
      }
      return firstT < 0.21 && lastT > 0.79 ? readings : [];
    });
  }
  let best = await measure(grid, 1);
  let summary = accuracy(best);
  for (let pass = 2; pass <= maxPasses && (summary?.error > 0.55 * scale || summary?.corners > 0.70 * scale); pass++) {
    const candidate = moveBoundary(grid, best, board, projector, scale, { uInset, vInset, maxStepPx, clampToBounds, size });
    try {
      normalizeGrid(candidate, size);
    } catch {
      break;
    }
    const next = await measure(candidate, pass);
    const joined = best.map((side, index) => {
      const accepted = new Map(side.map(item => [item.anchor, item]));
      return next[index].flatMap(item => accepted.has(item.anchor) ? [[accepted.get(item.anchor), item]] : []);
    });
    if (joined.some((side, index) => side.length < 0.84 * best[index].length)) break;
    const before = accuracy(joined.map(side => side.map(pair => pair[0])));
    const after = accuracy(joined.map(side => side.map(pair => pair[1])));
    if (!after || after.error > before.error + 0.18 * scale) break;
    const edgesImprove = after.mean < before.mean - 0.065 * scale && after.corners <= before.corners + 0.22 * scale;
    const cornersImprove = after.corners < before.corners - 0.19 * scale && after.mean <= before.mean + 0.08 * scale;
    if (!edgesImprove && !cornersImprove) break;
    best = next;
    summary = accuracy(best);
    grid = candidate;
  }
  return { grid, perimeter: summary && { count: summary.count, sides: summary.sides, error: summary.error / scale } };
}
