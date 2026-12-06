export function normalizeProjectionObject(value) {
  if (!value || typeof value !== "object") return null;
  const { modelId, className, minConfidence } = value.camera ?? {};
  const camera = typeof modelId === "string" && /^[a-zA-Z0-9][\w.-]{0,79}$/.test(modelId) &&
    typeof className === "string" && className.trim() === className && className.length > 0 && className.length <= 80
    ? { modelId, className, minConfidence: Number.isFinite(minConfidence) ? Math.min(1, Math.max(0.25, minConfidence)) : 0.65 }
    : null;
  return camera ? { camera } : {};
}

export function projectionObjectBounds(polygon) {
  const xs = polygon.map(([x]) => x);
  const ys = polygon.map(([, y]) => y);
  const left = Math.min(...xs);
  const right = Math.max(...xs);
  const top = Math.min(...ys);
  const bottom = Math.max(...ys);
  return { left, right, top, bottom, center: [(left + right) / 2, (top + bottom) / 2] };
}

export function clampProjectionObjectCenter(polygon, center, bounds = projectionObjectBounds(polygon)) {
  return [
    Math.min(1 - bounds.right + bounds.center[0], Math.max(bounds.center[0] - bounds.left, center[0])),
    Math.min(1 - bounds.bottom + bounds.center[1], Math.max(bounds.center[1] - bounds.top, center[1])),
  ];
}

export function placeProjectionObject(polygon, center) {
  if (!center) return polygon;
  const bounds = projectionObjectBounds(polygon);
  const [x, y] = clampProjectionObjectCenter(polygon, center, bounds);
  return polygon.map(([px, py]) => [px + x - bounds.center[0], py + y - bounds.center[1]]);
}

// Invert individual measured triangles. Points outside measured coverage have no mapping.
export function cameraPointOnProjector(triangles, [x, y]) {
  for (const [a, b, c] of triangles) {
    const bx = b[0] - a[0], by = b[1] - a[1];
    const cx = c[0] - a[0], cy = c[1] - a[1];
    const determinant = bx * cy - by * cx;
    if (Math.abs(determinant) < 1e-8) continue;
    const u = ((x - a[0]) * cy - (y - a[1]) * cx) / determinant;
    const v = (bx * (y - a[1]) - by * (x - a[0])) / determinant;
    if (u >= -1e-7 && v >= -1e-7 && u + v <= 1 + 1e-7) {
      return [2, 3].map(i => (1 - u - v) * a[i] + u * b[i] + v * c[i]);
    }
  }
  return null;
}
