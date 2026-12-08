import { readImage } from "../calibration/calibration-images.js";
import { projectPoint } from "../calibration/calibration-math.js";

const REFERENCE_WIDTH = 220;
const MIN_MATCHES = 14;

function describe(cv, image, reference = false) {
  const source = cv.matFromArray(image.height, image.width, cv.CV_8UC1, image.pixels);
  const resized = new cv.Mat();
  const keys = new cv.KeyPointVector();
  const descriptors = new cv.Mat();
  const mask = new cv.Mat();
  const orb = new cv.ORB(reference ? 2400 : 5500, 1.2, 8, 15, 0, 2, cv.ORB_HARRIS_SCORE, 31, 9);
  const width = reference ? Math.min(REFERENCE_WIDTH, image.width) : image.width;
  const height = Math.round(image.height * width / image.width);
  try {
    if (width < image.width) cv.resize(source, resized, new cv.Size(width, height), 0, 0, cv.INTER_AREA);
    orb.detectAndCompute(width < image.width ? resized : source, mask, keys, descriptors);
    return { width, height, keys, descriptors, delete() { keys.delete(); descriptors.delete(); } };
  } catch (error) {
    keys.delete();
    descriptors.delete();
    throw error;
  } finally {
    source.delete();
    resized.delete();
    mask.delete();
    orb.delete();
  }
}

function validQuad(corners, reference, scene) {
  const range = (points, axis) => Math.max(...points.map(p => p[axis])) - Math.min(...points.map(p => p[axis]));
  const width = range(corners, "x"), height = range(corners, "y");
  const sides = corners.map((a, i) => {
    const b = corners[(i + 1) % 4], c = corners[(i + 2) % 4];
    return (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
  });
  if (width < 18 || height < 18 || width > scene.width * 0.8 || height > scene.height * 0.8 ||
      !sides.every(side => side > width * height * 0.08)) return false;
  if (!corners.every(({ x, y }) => x >= 0 && x <= scene.width && y >= 0 && y <= scene.height)) return false;
  const top = Math.hypot(corners[1].x - corners[0].x, corners[1].y - corners[0].y);
  const bottom = Math.hypot(corners[2].x - corners[3].x, corners[2].y - corners[3].y);
  const left = Math.hypot(corners[3].x - corners[0].x, corners[3].y - corners[0].y);
  const right = Math.hypot(corners[2].x - corners[1].x, corners[2].y - corners[1].y);
  if (Math.max(top, bottom) / Math.max(1, Math.min(top, bottom)) > 1.7 ||
      Math.max(left, right) / Math.max(1, Math.min(left, right)) > 1.7) return false;
  const expectedAspect = reference.width / reference.height;
  const observedAspect = ((top + bottom) / 2) / Math.max(1, (left + right) / 2);
  return observedAspect > expectedAspect * 0.55 && observedAspect < expectedAspect * 1.8;
}

// A 4-DOF similarity fit stays rigid when a game piece covers half the tile and
// leaves all remaining artwork matches clustered on the uncovered half.
function fitSimilarity(from, to, tolerance = 4) {
  let best = [];
  for (let i = 0; i < from.length; i++) {
    for (let j = i + 1; j < from.length; j++) {
      const sx = from[j].x - from[i].x, sy = from[j].y - from[i].y;
      const denom = sx * sx + sy * sy;
      if (denom < 100) continue;
      const dx = to[j].x - to[i].x, dy = to[j].y - to[i].y;
      const a = (sx * dx + sy * dy) / denom;
      const b = (sx * dy - sy * dx) / denom;
      const scale = Math.hypot(a, b);
      if (scale < 0.1 || scale > 6) continue;
      const tx = to[i].x - (a * from[i].x - b * from[i].y);
      const ty = to[i].y - (b * from[i].x + a * from[i].y);
      const inliers = [];
      for (let k = 0; k < from.length; k++) {
        const px = a * from[k].x - b * from[k].y + tx;
        const py = b * from[k].x + a * from[k].y + ty;
        if (Math.hypot(px - to[k].x, py - to[k].y) <= tolerance) inliers.push(k);
      }
      if (inliers.length > best.length) best = inliers;
    }
  }
  if (best.length < 4) return null;
  let mx = 0, my = 0, nx = 0, ny = 0;
  for (const k of best) { mx += from[k].x; my += from[k].y; nx += to[k].x; ny += to[k].y; }
  mx /= best.length; my /= best.length; nx /= best.length; ny /= best.length;
  let numA = 0, numB = 0, den = 0;
  for (const k of best) {
    const sx = from[k].x - mx, sy = from[k].y - my;
    const dx = to[k].x - nx, dy = to[k].y - ny;
    numA += sx * dx + sy * dy;
    numB += sx * dy - sy * dx;
    den += sx * sx + sy * sy;
  }
  if (den < 1e-6) return null;
  const a = numA / den, b = numB / den;
  const tx = nx - (a * mx - b * my), ty = ny - (b * mx + a * my);
  let err2 = 0;
  for (const k of best) {
    const ex = (a * from[k].x - b * from[k].y + tx) - to[k].x;
    const ey = (b * from[k].x + a * from[k].y + ty) - to[k].y;
    err2 += ex * ex + ey * ey;
  }
  return {
    inliers: best.map(k => from[k]),
    rms: Math.sqrt(err2 / best.length),
    at: (x, y) => ({ x: a * x - b * y + tx, y: b * x + a * y + ty }),
  };
}

function match(cv, reference, scene) {
  if (reference.descriptors.empty() || scene.descriptors.rows < 2) return null;
  const matcher = new cv.BFMatcher(cv.NORM_HAMMING, false);
  const pairs = new cv.DMatchVectorVector();
  const mask = new cv.Mat();
  let source, target, transform;
  try {
    matcher.knnMatch(reference.descriptors, scene.descriptors, pairs, 2);
    const matchesByTarget = new Map();
    for (let i = 0; i < pairs.size(); i++) {
      const nearest = pairs.get(i);
      try {
        if (nearest.size() !== 2) continue;
        const best = nearest.get(0);
        if (best.distance >= 0.78 * nearest.get(1).distance) continue;
        const { queryIdx, trainIdx, distance } = best;
        if ((matchesByTarget.get(trainIdx)?.distance ?? Infinity) > distance) matchesByTarget.set(trainIdx, { queryIdx, trainIdx, distance });
      } finally { nearest.delete(); }
    }
    const matches = [...matchesByTarget.values()];
    if (matches.length < 8) return null;
    const from = matches.map(item => reference.keys.get(item.queryIdx).pt);
    const to = matches.map(item => scene.keys.get(item.trainIdx).pt);
    const range = (points, axis) => Math.max(...points.map(p => p[axis])) - Math.min(...points.map(p => p[axis]));
    const normalize = ({ x, y }) => [x / scene.width, y / scene.height];

    if (matches.length >= MIN_MATCHES) {
      const toMat = points => cv.matFromArray(points.length, 1, cv.CV_32FC2, points.flatMap(({ x, y }) => [x, y]));
      source = toMat(from);
      target = toMat(to);
      transform = cv.findHomography(source, target, cv.USAC_MAGSAC, 3, mask, 1500, 0.99);
      const inliers = from.filter((_, i) => mask.data[i]);
      if (!transform.empty() && inliers.length >= Math.max(MIN_MATCHES, matches.length * 0.45) &&
          range(inliers, "x") >= reference.width * 0.3 && range(inliers, "y") >= reference.height * 0.3) {
        const matrix = Array.from(transform.data64F);
        const at = (u, v) => projectPoint(matrix, { x: u * reference.width, y: v * reference.height });
        const corners = [at(0, 0), at(1, 0), at(1, 1), at(0, 1)];
        if (validQuad(corners, reference, scene)) {
          return { cameraCenter: normalize(at(0.5, 0.5)), cameraCorners: corners.map(normalize) };
        }
      }
    }

    const similarity = fitSimilarity(from, to, 4);
    if (!similarity || similarity.inliers.length < Math.max(8, matches.length * 0.25) || similarity.rms > 2.5) return null;
    if (range(similarity.inliers, "x") < reference.width * 0.18 && range(similarity.inliers, "y") < reference.height * 0.18) {
      return null;
    }
    const at = (u, v) => similarity.at(u * reference.width, v * reference.height);
    const corners = [at(0, 0), at(1, 0), at(1, 1), at(0, 1)];
    if (!validQuad(corners, reference, scene)) return null;
    return { cameraCenter: normalize(at(0.5, 0.5)), cameraCorners: corners.map(normalize) };
  } finally {
    matcher.delete();
    pairs.delete();
    mask.delete();
    source?.delete();
    target?.delete();
    transform?.delete();
  }
}

export function projectionObjectSearchRegion(room, registration, width, height, { liveCorners } = {}) {
  if (!room || !Number.isFinite(width) || !Number.isFinite(height) || width < 64 || height < 64) return null;
  const object = room.meta?.projectionObject;
  const points = [];
  if (object?.space === "board" && registration?.at && Array.isArray(object.docks) && object.docks.length) {
    const xs = (room.polygon ?? []).map(([x]) => x);
    const ys = (room.polygon ?? []).map(([, y]) => y);
    const halfW = Math.max(0.11, xs.length ? (Math.max(...xs) - Math.min(...xs)) * 0.95 : 0.14);
    const halfH = Math.max(0.11, ys.length ? (Math.max(...ys) - Math.min(...ys)) * 0.95 : 0.14);
    for (const dock of object.docks) {
      if (!Array.isArray(dock?.at) || dock.at.length !== 2) continue;
      const [u, v] = dock.at;
      for (const du of [-halfW, halfW]) {
        for (const dv of [-halfH, halfH]) {
          const pt = registration.at({ x: u + du, y: v + dv });
          if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) points.push(pt);
        }
      }
    }
  }
  if (Array.isArray(liveCorners) && liveCorners.length >= 3) {
    const lxs = liveCorners.map(([x]) => x * width);
    const lys = liveCorners.map(([, y]) => y * height);
    const padX = Math.max(24, (Math.max(...lxs) - Math.min(...lxs)) * 0.45);
    const padY = Math.max(24, (Math.max(...lys) - Math.min(...lys)) * 0.45);
    points.push(
      { x: Math.min(...lxs) - padX, y: Math.min(...lys) - padY },
      { x: Math.max(...lxs) + padX, y: Math.max(...lys) + padY },
    );
  }
  if (points.length < 2) return null;
  const x0 = Math.max(0, Math.floor(Math.min(...points.map(p => p.x))));
  const y0 = Math.max(0, Math.floor(Math.min(...points.map(p => p.y))));
  const x1 = Math.min(width, Math.ceil(Math.max(...points.map(p => p.x))));
  const y1 = Math.min(height, Math.ceil(Math.max(...points.map(p => p.y))));
  const rw = x1 - x0, rh = y1 - y0;
  if (rw < 64 || rh < 64 || rw * rh >= width * height * 0.72) return null;
  return { x: x0, y: y0, width: rw, height: rh };
}

function cropGrayFrame(scene, region) {
  const { x, y, width, height } = region;
  const pixels = new Uint8Array(width * height);
  for (let row = 0; row < height; row++) {
    const offset = (y + row) * scene.width + x;
    pixels.set(scene.pixels.subarray(offset, offset + width), row * width);
  }
  return { pixels, width, height };
}

function remapRegionMatch(result, region, fullWidth, fullHeight) {
  if (!result) return null;
  const mapPoint = ([u, v]) => [
    (region.x + u * region.width) / fullWidth,
    (region.y + v * region.height) / fullHeight,
  ];
  return {
    cameraCenter: mapPoint(result.cameraCenter),
    cameraCorners: result.cameraCorners.map(mapPoint),
  };
}

export function matchProjectionObject(cv, reference, scene, { searchRegion } = {}) {
  const ref = describe(cv, reference, true);
  try {
    if (searchRegion) {
      const sub = describe(cv, cropGrayFrame(scene, searchRegion), false);
      try {
        const hit = remapRegionMatch(match(cv, ref, sub), searchRegion, scene.width, scene.height);
        if (hit) return hit;
      } finally { sub.delete(); }
    }
    const frame = describe(cv, scene, false);
    try {
      return match(cv, ref, frame);
    } finally {
      frame.delete();
    }
  } finally {
    ref.delete();
  }
}

export async function createProjectionObjectFinder(cv, rooms, signal) {
  const templates = new Map();
  for (const room of rooms) {
    const object = room.meta?.projectionObject;
    if (!object?.camera?.artwork || !object.imageSrc) continue;
    try {
      const url = new URL(object.imageSrc, location.origin);
      if (url.protocol !== "data:" && url.origin !== location.origin) continue;
      const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]) });
      if (!response.ok) continue;
      templates.set(room.id, describe(cv, await readImage(await response.blob()), true));
    } catch (error) {
      if (signal.aborted) {
        for (const template of templates.values()) template.delete();
        throw error;
      }
    }
  }
  return {
    read(frame, { searchRegions } = {}) {
      if (!templates.size) return [];
      const results = [];
      const missed = [];
      // Focused region pass: keeps board clutter out of ORB keypoints and Lowe ratio matching.
      for (const [roomId, template] of templates) {
        const region = searchRegions?.get?.(roomId) ?? searchRegions?.[roomId] ?? null;
        if (region) {
          const sub = describe(cv, cropGrayFrame(frame, region), false);
          let hit = null;
          try {
            hit = remapRegionMatch(match(cv, template, sub), region, frame.width, frame.height);
          } finally { sub.delete(); }
          if (hit) {
            results.push({ roomId, ...hit });
            continue;
          }
        }
        missed.push([roomId, template]);
      }
      if (missed.length) {
        const scene = describe(cv, frame);
        try {
          for (const [roomId, template] of missed) {
            const hit = match(cv, template, scene);
            if (hit?.cameraCenter) results.push({ roomId, ...hit });
          }
        } finally { scene.delete(); }
      }
      return results;
    },
    delete() {
      for (const template of templates.values()) template.delete();
      templates.clear();
    },
  };
}
