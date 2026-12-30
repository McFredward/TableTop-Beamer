// Shared pure-geometry helper for projecting board-normalized bounds onto the
// active projector warp mesh (used by Core HUDs and add-ons).

function clamp(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function boardPointAtProjection(remapPoint, target) {
  if (typeof remapPoint !== "function" || !Array.isArray(target)) return null;
  let u = target[0];
  let v = target[1];
  const eps = 1e-4;
  for (let i = 0; i < 10; i++) {
    const p = remapPoint(u, v);
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return null;
    const fx = p.x - target[0];
    const fy = p.y - target[1];
    if (Math.hypot(fx, fy) < 1e-4) break;
    const pu = remapPoint(u + eps, v);
    const pv = remapPoint(u, v + eps);
    if (!pu || !pv) return null;
    const j11 = (pu.x - p.x) / eps;
    const j21 = (pu.y - p.y) / eps;
    const j12 = (pv.x - p.x) / eps;
    const j22 = (pv.y - p.y) / eps;
    const det = j11 * j22 - j12 * j21;
    if (Math.abs(det) < 1e-9) break;
    const du = (j22 * fx - j12 * fy) / det;
    const dv = (-j21 * fx + j11 * fy) / det;
    u -= clamp(du, -0.45, 0.45, 0);
    v -= clamp(dv, -0.45, 0.45, 0);
    if (Math.abs(u) > 3 || Math.abs(v) > 3) return null;
  }
  return [u, v];
}

// Compute the projector screen's physical throw area expressed in board-normalized coordinates
// by inverting the active projection mapping at the 4 projector corners + edge midpoints.
export function computeProjectorBoardBounds(remapPoint) {
  if (typeof remapPoint !== "function") {
    return {
      polygon: [[0, 0], [1, 0], [1, 1], [0, 1]],
      margins: { left: 0, right: 0, top: 0, bottom: 0 },
    };
  }
  const corners = [[0, 0], [1, 0], [1, 1], [0, 1]].map(pt => boardPointAtProjection(remapPoint, pt));
  const samples = [
    ...corners,
    boardPointAtProjection(remapPoint, [0.5, 0]),
    boardPointAtProjection(remapPoint, [1, 0.5]),
    boardPointAtProjection(remapPoint, [0.5, 1]),
    boardPointAtProjection(remapPoint, [0, 0.5]),
  ].filter(pt => Array.isArray(pt) && Number.isFinite(pt[0]) && Number.isFinite(pt[1]));
  if (samples.length < 4) {
    return {
      polygon: [[0, 0], [1, 0], [1, 1], [0, 1]],
      margins: { left: 0, right: 0, top: 0, bottom: 0 },
    };
  }
  const xs = samples.map(p => p[0]);
  const ys = samples.map(p => p[1]);
  return {
    polygon: corners,
    margins: {
      left: clamp(-Math.min(...xs), 0, 0.75, 0),
      right: clamp(Math.max(...xs) - 1, 0, 0.75, 0),
      top: clamp(-Math.min(...ys), 0, 0.65, 0),
      bottom: clamp(Math.max(...ys) - 1, 0, 0.65, 0),
    },
  };
}
