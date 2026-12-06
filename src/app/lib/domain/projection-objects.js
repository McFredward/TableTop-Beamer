export function isProjectionObjectPoint(point, space) {
  const [min, max] = space === "board" ? [-0.5, 1.5] : [0, 1];
  return Array.isArray(point) && point.length === 2 &&
    point.every(value => Number.isFinite(value) && value >= min && value <= max);
}

export function normalizeProjectionObject(value) {
  if (!value || typeof value !== "object") return null;
  const space = value.space === "board" ? "board" : "projector";
  const { modelId, className, minConfidence } = value.camera ?? {};
  const modelCamera = typeof modelId === "string" && /^[a-zA-Z0-9][\w.-]{0,79}$/.test(modelId) &&
    typeof className === "string" && className.trim() === className && className.length > 0 && className.length <= 80
    ? { modelId, className, minConfidence: Number.isFinite(minConfidence) ? Math.min(1, Math.max(0.25, minConfidence)) : 0.65 }
    : null;
  const ids = new Set();
  const docks = (Array.isArray(value.docks) ? value.docks.slice(0, 32) : []).flatMap(dock => {
    if (typeof dock?.id !== "string" || !/^[\w-]{1,48}$/.test(dock.id) || ids.has(dock.id) ||
        !isProjectionObjectPoint(dock.at, space)) return [];
    ids.add(dock.id);
    const radius = Array.isArray(dock.radius) && dock.radius.length === 2 &&
      dock.radius.every(distance => Number.isFinite(distance) && distance >= 0.005 && distance <= 0.25)
      ? dock.radius : [0.04, 0.055];
    return [{ id: dock.id, label: String(dock.label || dock.id).slice(0, 48), at: dock.at, radius }];
  });
  const image = value.imageSrc;
  const imageSrc = typeof image === "string" && image.length <= 350_000 &&
    (/^\/resources\/(?:[\w-]+\/)*[\w.-]+\.(?:png|jpe?g|webp)$/i.test(image) ||
      /^data:image\/(?:png|jpeg|webp);base64,[a-zA-Z0-9+/]+={0,2}$/.test(image)) ? image : null;
  const camera = value.camera?.artwork === true && imageSrc ? { artwork: true } : modelCamera;
  const placement = isProjectionObjectPoint(value.placement?.center, space) ? {
    center: value.placement.center,
    dockId: ids.has(value.placement.dockId) ? value.placement.dockId : null,
  } : null;
  return { ...(space === "board" && { space }), ...(imageSrc && { imageSrc }),
    ...(value.snapEnabled === false && { snapEnabled: false }),
    ...(docks.length && { docks }), ...(ids.has(value.defaultDock) && { defaultDock: value.defaultDock }),
    ...(placement && { placement }), ...(camera && { camera }) };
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

export function clampProjectionObjectCenter(polygon, center, space, bounds = projectionObjectBounds(polygon)) {
  const [min, max] = space === "board" ? [-0.5, 1.5] : [0, 1];
  return [
    Math.min(max - bounds.right + bounds.center[0], Math.max(min + bounds.center[0] - bounds.left, center[0])),
    Math.min(max - bounds.bottom + bounds.center[1], Math.max(min + bounds.center[1] - bounds.top, center[1])),
  ];
}

export function placeProjectionObject(polygon, center, space) {
  if (!center) return polygon;
  const bounds = projectionObjectBounds(polygon);
  const [x, y] = clampProjectionObjectCenter(polygon, center, space, bounds);
  return polygon.map(([px, py]) => [px + x - bounds.center[0], py + y - bounds.center[1]]);
}

export function projectionObjectDock(room, id) {
  return room.meta?.projectionObject?.docks?.find(dock => dock.id === id);
}

export function snapProjectionObject(room, center) {
  const { space, docks = [], snapEnabled } = room.meta.projectionObject;
  let position = clampProjectionObjectCenter(room.polygon, center, space);
  if (snapEnabled === false) return { center: position, dockId: null };
  let dockId = null;
  let distance = 1;
  for (const dock of docks) {
    const candidate = Math.hypot((position[0] - dock.at[0]) / dock.radius[0], (position[1] - dock.at[1]) / dock.radius[1]);
    if (candidate < distance) {
      distance = candidate;
      dockId = dock.id;
    }
  }
  if (dockId) position = clampProjectionObjectCenter(room.polygon, projectionObjectDock(room, dockId).at, space);
  return { center: position, dockId };
}

// Manually placed, projector-space objects and camera poses need an inverse
// of the dashboard's mesh. Evaluate the same piecewise affine mapping,
// including its extension just past the printed edge.
export function boardPointAtProjection(remap, [x, y]) {
  let u = x;
  let v = y;
  for (let i = 0; i < 10; i++) {
    const p = remap(u, v);
    const dx = x - p.x, dy = y - p.y;
    if (Math.hypot(dx, dy) < 1e-6) return [u, v];
    const px = remap(u + 0.001, v), py = remap(u, v + 0.001);
    const a = px.x - p.x, b = py.x - p.x, c = px.y - p.y, d = py.y - p.y;
    const det = a * d - b * c;
    if (!Number.isFinite(det) || Math.abs(det) < 1e-12) break;
    const du = 0.001 * (d * dx - b * dy) / det;
    const dv = 0.001 * (a * dy - c * dx) / det;
    const step = Math.max(1, Math.hypot(du, dv) / 0.4);
    u += du / step;
    v += dv / step;
  }
  return [u, v];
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
