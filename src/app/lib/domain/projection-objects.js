export function isProjectionObjectPoint(point, space) {
  const [min, max] = space === "board" ? [-0.5, 1.5] : [0, 1];
  return Array.isArray(point) && point.length === 2 &&
    point.every(value => Number.isFinite(value) && value >= min && value <= max);
}

export function validProjectionObjectCorners(corners, space) {
  return Array.isArray(corners) && corners.length === 4 && corners.every(point => isProjectionObjectPoint(point, space)) &&
    corners.every(([x, y], i) => {
      const [a, b] = corners[(i + 1) % 4];
      const [c, d] = corners[(i + 2) % 4];
      return (a - x) * (d - b) - (b - y) * (c - a) > 1e-8;
    });
}

export function validProjectionObjectOutline(outline, space) {
  if (!Array.isArray(outline) || outline.length < 3 || outline.length > 256 ||
      !outline.every(point => isProjectionObjectPoint(point, space))) return false;
  const cross = ([x, y], [a, b], [c, d]) => (a - x) * (d - y) - (b - y) * (c - x);
  let area = 0;
  for (let i = 0; i < outline.length; i++) {
    const a = outline[i], b = outline[(i + 1) % outline.length];
    if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-5) return false;
    area += a[0] * b[1] - a[1] * b[0];
    for (let j = i + 2; j < outline.length; j++) {
      if (i === 0 && j === outline.length - 1) continue;
      const c = outline[j], d = outline[(j + 1) % outline.length];
      if (cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0) return false;
    }
  }
  return Math.abs(area) > 1e-8;
}

export function projectionObjectRotation(degrees, aspect) {
  if (!Number.isFinite(degrees) || !Number.isFinite(aspect) || aspect < 0.2 || aspect > 5) return {};
  return { rotationDeg: wrapAngle(degrees), aspect };
}

const wrapAngle = degrees => ((degrees % 360 + 540) % 360) - 180;

export function normalizeProjectionObject(value) {
  if (!value || typeof value !== "object") return null;
  const space = value.space === "board" ? "board" : "projector";
  const { modelId, className, minConfidence, snapToDocks, positionDeadband, rotationDeadbandDeg, arucoId, arucoDictionary } = value.camera ?? {};
  const cameraStability = {
    ...(snapToDocks === true && { snapToDocks: true }),
    ...(Number.isFinite(positionDeadband) && { positionDeadband: Math.min(0.1, Math.max(0.002, positionDeadband)) }),
    ...(Number.isFinite(rotationDeadbandDeg) && { rotationDeadbandDeg: Math.min(25, Math.max(0.5, rotationDeadbandDeg)) }),
  };
  const arucoCamera = Number.isInteger(arucoId) && arucoId >= 0 && arucoId <= 9999
    ? {
      arucoId,
      ...(typeof arucoDictionary === "string" && /^[\w-]{2,32}$/.test(arucoDictionary) ? { arucoDictionary } : {}),
      ...cameraStability,
    }
    : null;
  const modelCamera = typeof modelId === "string" && /^[a-zA-Z0-9][\w.-]{0,79}$/.test(modelId) &&
    typeof className === "string" && className.trim() === className && className.length > 0 && className.length <= 80
    ? { modelId, className, minConfidence: Number.isFinite(minConfidence) ? Math.min(1, Math.max(0.25, minConfidence)) : 0.65,
      ...cameraStability }
    : null;
  const ids = new Set();
  const docks = (Array.isArray(value.docks) ? value.docks.slice(0, 32) : []).flatMap(dock => {
    if (typeof dock?.id !== "string" || !/^[\w-]{1,48}$/.test(dock.id) || ids.has(dock.id) ||
        !isProjectionObjectPoint(dock.at, space)) return [];
    ids.add(dock.id);
    const radius = Array.isArray(dock.radius) && dock.radius.length === 2 &&
      dock.radius.every(distance => Number.isFinite(distance) && distance >= 0.005 && distance <= 0.25)
      ? dock.radius : [0.04, 0.055];
    const alignEdge = ["top", "bottom", "left", "right"].includes(dock.alignEdge) ? dock.alignEdge : null;
    return [{ id: dock.id, label: String(dock.label || dock.id).slice(0, 48), at: dock.at, radius,
      ...(Number.isFinite(dock.rotationDeg) && dock.rotationDeg !== 0 && { rotationDeg: wrapAngle(dock.rotationDeg) }),
      ...(alignEdge && { alignEdge }) }];
  });
  const image = value.imageSrc;
  const imageSrc = typeof image === "string" && image.length <= 350_000 &&
    (/^\/resources\/(?:[\w-]+\/)*[\w.-]+\.(?:png|jpe?g|webp)$/i.test(image) ||
      /^data:image\/(?:png|jpeg|webp);base64,[a-zA-Z0-9+/]+={0,2}$/.test(image)) ? image : null;
  const camera = value.camera?.artwork === true && imageSrc
    ? { artwork: true, ...cameraStability }
    : (arucoCamera ?? modelCamera);
  const placement = isProjectionObjectPoint(value.placement?.center, space) ? {
    center: value.placement.center,
    dockId: ids.has(value.placement.dockId) ? value.placement.dockId : null,
    ...projectionObjectRotation(value.placement.rotationDeg, value.placement.aspect),
    ...(validProjectionObjectCorners(value.placement.corners, space) && { corners: value.placement.corners }),
  } : null;
  const layerId = typeof value.layerId === "string" && /^[\w.-]{1,64}$/.test(value.layerId.trim()) ? value.layerId.trim() : null;
  const parametric = value.parametric && typeof value.parametric === "object" && typeof value.parametric.kind === "string"
    ? value.parametric : null;
  const states = Array.isArray(value.states) && value.states.length ? value.states.slice(0, 16) : null;
  const activeStateId = typeof value.activeStateId === "string" && value.activeStateId.trim() ? value.activeStateId.trim() : null;
  const elevation = value.elevation && typeof value.elevation === "object" && Number.isFinite(Number(value.elevation.height))
    ? value.elevation : null;
  return { ...(space === "board" && { space }), ...(imageSrc && { imageSrc }),
    ...(value.snapEnabled === false && { snapEnabled: false }),
    ...(docks.length && { docks }), ...(ids.has(value.defaultDock) && { defaultDock: value.defaultDock }),
    ...(placement && { placement }), ...(camera && { camera }),
    ...(layerId && { layerId }), ...(parametric && { parametric }),
    ...(states && { states }), ...(activeStateId && { activeStateId }), ...(elevation && { elevation }) };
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

export function projectionObjectCorners(polygon, pose, space) {
  if (pose?.corners) return pose.corners;
  const { left, top, right, bottom, center: [x, y] } = projectionObjectBounds(polygon);
  const rotate = rotationOf(pose?.rotationDeg ?? 0, pose?.aspect ?? 1);
  const local = pose?.localCorners ?? [[left - x, top - y], [right - x, top - y],
    [right - x, bottom - y], [left - x, bottom - y]];
  const corners = local.map(rotate).map(([dx, dy]) => [x + dx, y + dy]);
  if (!pose?.center) return corners;
  const bounds = { ...projectionObjectBounds(corners), center: [x, y] };
  const [cx, cy] = clampProjectionObjectCenter(corners, pose.center, space, bounds);
  return corners.map(([u, v]) => [u + cx - x, v + cy - y]);
}

function rotationOf(degrees, aspect) {
  const angle = degrees * Math.PI / 180;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  return ([x, y]) => [x * cos - y * sin / aspect, x * sin * aspect + y * cos];
}

function averagePoint(points) {
  return [0, 1].map(axis => points.reduce((sum, point) => sum + point[axis], 0) / points.length);
}

// Fit translation and rotation in physical units. Observed scale and shear never enter the pose.
export function fitProjectionObjectPose(localCorners, observedCorners, aspect) {
  const [a, b] = averagePoint(localCorners);
  const [c, d] = averagePoint(observedCorners);
  let dot = 0, cross = 0;
  localCorners.forEach(([x, y], i) => {
    const [u, v] = observedCorners[i];
    const px = (x - a) * aspect, py = y - b;
    const qx = (u - c) * aspect, qy = v - d;
    dot += px * qx + py * qy;
    cross += px * qy - py * qx;
  });
  const rotationDeg = Math.atan2(cross, dot) * 180 / Math.PI;
  const [dx, dy] = rotationOf(rotationDeg, aspect)([a, b]);
  return { center: [c - dx, d - dy], rotationDeg, aspect };
}

export function calibrateProjectionObjectShape(polygon, { center, corners, trackingCorners, outline, rotationDeg }, aspect) {
  const [x, y] = projectionObjectBounds(polygon).center;
  const authored = projectionObjectCorners(polygon).map(([u, v]) => [u - x, v - y]);
  rotationDeg ??= fitProjectionObjectPose(authored, corners, aspect).rotationDeg;
  const rotateBack = rotationOf(-rotationDeg, aspect);
  const toLocal = ([u, v]) => rotateBack([u - center[0], v - center[1]]);
  return { localCorners: corners.map(toLocal), rotationDeg, aspect,
    ...(outline && { localOutline: outline.map(toLocal) }),
    ...(trackingCorners && { localTrackingCorners: trackingCorners.map(toLocal) }) };
}

export function pointInProjectionObjectQuad(corners, u, v) {
  const weights = [(1 - u) * (1 - v), u * (1 - v), u * v, (1 - u) * v];
  return [0, 1].map(axis => corners.reduce((sum, point, i) => sum + weights[i] * point[axis], 0));
}

export function placeProjectionObjectPose(polygon, pose, space) {
  if (pose?.localOutline && pose.localCorners) {
    const rotate = rotationOf(pose.rotationDeg ?? 0, pose.aspect ?? 1);
    const [[left, top]] = projectionObjectCorners(polygon, pose, space);
    const [dx, dy] = rotate(pose.localCorners[0]);
    return pose.localOutline.map(rotate).map(([x, y]) => [x + left - dx, y + top - dy]);
  }
  if (!pose?.corners && !pose?.localCorners && !pose?.rotationDeg) return placeProjectionObject(polygon, pose?.center, space);
  const { left, top, right, bottom } = projectionObjectBounds(polygon);
  if (!(right > left && bottom > top)) return polygon;
  const corners = projectionObjectCorners(polygon, pose, space);
  return polygon.map(([x, y]) => pointInProjectionObjectQuad(corners, (x - left) / (right - left), (y - top) / (bottom - top)));
}

function projectionObjectContact(room, pose, corners, confirmedDock) {
  const object = room.meta.projectionObject;
  const upright = projectionObjectBounds(room.polygon);
  const aspect = pose.aspect ?? 1;
  const edges = { top: [0, 1], bottom: [3, 2], left: [0, 3], right: [1, 2] };
  const candidates = (object.docks ?? []).flatMap(dock => {
    if (!dock.alignEdge) return [];
    const angle = dock.rotationDeg ?? 0;
    const relativeToDock = (point, rotate) => rotate(point.map((value, i) => value - dock.at[i]))
      .map((value, i) => value + dock.at[i]);
    const toDock = point => relativeToDock(point, rotationOf(-angle, aspect));
    const fromDock = point => relativeToDock(point, rotationOf(angle, aspect));
    const axis = ["left", "right"].includes(dock.alignEdge) ? 0 : 1;
    const tangent = 1 - axis;
    const edge = edges[dock.alignEdge];
    const [a, b] = edge.map(index => toDock(corners[index]));
    const span = b[tangent] - a[tangent];
    const held = dock.id === confirmedDock;
    if (span <= 0 || Math.abs(b[axis] - a[axis]) > span * (held ? 0.22 : 0.08)) return [];
    const along = Math.abs(toDock(pose.center)[tangent] - dock.at[tangent]) / dock.radius[tangent];
    const boundary = upright[dock.alignEdge] + dock.at[axis] - upright.center[axis];
    const offset = Math.max(Math.abs(boundary - a[axis]), Math.abs(boundary - b[axis])) / dock.radius[axis];
    if (along > (held ? 1.2 : 1) || offset > (held ? 0.54 : 0.32)) return [];
    return [{ id: dock.id, distance: along + offset, axis, boundary, edge, a,
      slope: (b[axis] - a[axis]) / span, toDock, fromDock }];
  });
  return candidates.find(dock => dock.id === confirmedDock) ?? candidates.sort((a, b) => a.distance - b.distance)[0];
}

// Calibration may correct the measured shape once. A live dock correction is rigid.
export function alignProjectionObjectToDock(room, pose) {
  if (!pose.corners) return pose;
  const contact = projectionObjectContact(room, pose, pose.corners);
  if (!contact) return pose;
  const { axis, boundary, a, slope, toDock, fromDock } = contact;
  const align = point => {
    const local = toDock(point);
    local[axis] += boundary - a[axis] - slope * (local[1 - axis] - a[1 - axis]);
    return fromDock(local);
  };
  return { ...pose, center: align(pose.center), corners: pose.corners.map(align) };
}

export function alignRigidProjectionObjectToDock(room, pose, localCorners, confirmedDock) {
  const shape = { ...pose, localCorners };
  const { polygon, meta: { projectionObject: { space } } } = room;
  const contact = projectionObjectContact(room, pose, projectionObjectCorners(polygon, shape, space), confirmedDock);
  if (!contact) return pose;
  const { axis, boundary, edge, slope, toDock, fromDock } = contact;
  const aspect = pose.aspect ?? 1;
  const tilt = axis === 1 ? Math.atan(slope / aspect) : -Math.atan(slope * aspect);
  const rotationDeg = (pose.rotationDeg ?? 0) - tilt * 180 / Math.PI;
  const corners = projectionObjectCorners(polygon, { ...shape, rotationDeg }, space);
  const shift = boundary - (toDock(corners[edge[0]])[axis] + toDock(corners[edge[1]])[axis]) / 2;
  const center = toDock(pose.center);
  center[axis] += shift;
  return { ...pose, rotationDeg, contactDock: contact.id, center: fromDock(center) };
}

export function projectionObjectDock(room, id) {
  return room.meta?.projectionObject?.docks?.find(dock => dock.id === id);
}

export function resolveProjectionObjectDock(room, dock, shape, aspect = 1) {
  if (!dock?.alignEdge || !shape?.localCorners) return dock;
  const { polygon, meta: { projectionObject: { space } } } = room;
  const { left, right, top, bottom, center } = projectionObjectBounds(polygon);
  if (left === right || top === bottom) return dock;
  const authored = polygon.map(point => point.map((value, i) => value - center[i]));
  const measured = shape.localOutline?.length === polygon.length ? shape.localOutline
    : polygon.map(([x, y]) => pointInProjectionObjectQuad(shape.localCorners, (x - left) / (right - left), (y - top) / (bottom - top)));
  const axis = dock.alignEdge === "left" || dock.alignEdge === "right" ? 0 : 1;
  const tangent = 1 - axis;
  const extent = dock.alignEdge === "top" || dock.alignEdge === "left" ? Math.min : Math.max;
  const boundary = extent(...authored.map(point => point[axis]));
  const edge = authored.flatMap((point, i) => Math.abs(point[axis] - boundary) < 1e-6 ? [i] : []);
  const offset = [0, 0];
  // Keep the entire calibrated contour on its side of the authored contact plane.
  offset[axis] = boundary - extent(...measured.map(point => point[axis]));
  offset[tangent] = edge.reduce((sum, i) => sum + authored[i][tangent] - measured[i][tangent], 0) / edge.length;
  const at = rotationOf(dock.rotationDeg ?? 0, shape.aspect ?? aspect)(offset).map((value, i) => value + dock.at[i]);
  return isProjectionObjectPoint(at, space) ? { ...dock, at } : dock;
}

export function snapProjectionObject(room, center, rotation = {}, snap = true, shape) {
  const { space, docks = [], snapEnabled } = room.meta.projectionObject;
  let position = clampProjectionObjectCenter(room.polygon, center, space);
  if (!snap || snapEnabled === false) return { center: position, dockId: null, ...rotation };
  let closest;
  let distance = 1;
  for (const authored of docks) {
    const dock = resolveProjectionObjectDock(room, authored, shape, rotation.aspect);
    const candidate = Math.hypot((position[0] - dock.at[0]) / dock.radius[0], (position[1] - dock.at[1]) / dock.radius[1]);
    if (candidate < distance) {
      distance = candidate;
      closest = dock;
    }
  }
  if (closest) {
    position = clampProjectionObjectCenter(room.polygon, closest.at, space);
    if (rotation.aspect || closest.rotationDeg || shape?.aspect) {
      rotation = projectionObjectRotation(closest.rotationDeg ?? 0, shape?.aspect ?? rotation.aspect ?? 1);
    }
  }
  return { center: position, dockId: closest?.id ?? null, ...rotation };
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

// Forward-invert calibrated triangles from projector space [px, py] into camera space [cx, cy].
export function projectorPointOnCamera(triangles, [px, py]) {
  if (!Array.isArray(triangles)) return null;
  for (const [a, b, c] of triangles) {
    const bx = b[2] - a[2], by = b[3] - a[3];
    const cx = c[2] - a[2], cy = c[3] - a[3];
    const determinant = bx * cy - by * cx;
    if (Math.abs(determinant) < 1e-8) continue;
    const u = ((px - a[2]) * cy - (py - a[3]) * cx) / determinant;
    const v = (bx * (py - a[3]) - by * (px - a[2])) / determinant;
    if (u >= -1e-7 && v >= -1e-7 && u + v <= 1 + 1e-7) {
      return [0, 1].map(i => (1 - u - v) * a[i] + u * b[i] + v * c[i]);
    }
  }
  return null;
}
