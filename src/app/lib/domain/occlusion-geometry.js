// 2.5D / 3D Tabletop Occlusion Geometry (Step 2).
// Pure ES module shared by server.mjs, browser render/vision, and tests.
// Solves both:
//   1. Projector-angle 3D building shadows -> projectorOcclusionMask (prevents floor FX bleeding onto roofs/walls)
//   2. Camera-angle 3D building blind spots -> cameraBlindSpotMask (enables occlusion-aware Ghost Memory tracking)
// Also provides 2-point rig pose calibration, 2D-footprint LoS checks, smart label clamping, and shadow advisor.

import {
  boardPointToPhysical,
  physicalPointToBoard,
  toUnit,
} from "./platform-board.js";

function toPoseInUnit(pose, targetUnit) {
  if (!pose || typeof pose !== "object") return null;
  const srcUnit = pose.unit ?? targetUnit;
  const x = toUnit(pose.x, srcUnit, targetUnit);
  const y = toUnit(pose.y, srcUnit, targetUnit);
  const z = toUnit(pose.z, srcUnit, targetUnit);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) || z <= 0.1) return null;
  return { x, y, z, unit: targetUnit };
}

// Project a single elevated 3D point (x, y, h) from sourcePose (Xp, Yp, Zp) onto the table plane z = 0.
// Uses exact ray-plane intersection: S = (x + h/(Zp - h) * (x - Xp), y + h/(Zp - h) * (y - Yp)).
export function projectPointShadow(boardPoint, height, heightUnit, sourcePose, physicalSize) {
  if (!physicalSize || !sourcePose || !Array.isArray(boardPoint) || boardPoint.length < 2) return null;
  const unit = physicalSize.unit;
  const pose = toPoseInUnit(sourcePose, unit);
  if (!pose) return null;
  const h = toUnit(height, heightUnit ?? unit, unit);
  if (!Number.isFinite(h) || h <= 0) return [boardPoint[0], boardPoint[1]];
  // Clamp height safely below lens height so rays never divide by zero.
  const effectiveH = Math.min(h, pose.z * 0.95);
  const scale = effectiveH / (pose.z - effectiveH);
  const [px, py] = boardPointToPhysical(boardPoint, physicalSize, unit);
  const sx = px + scale * (px - pose.x);
  const sy = py + scale * (py - pose.y);
  return physicalPointToBoard([sx, sy], physicalSize, unit);
}

// Compute the inverse: project a floor point back up to height h along the ray to sourcePose
// (used for mapping roof/surface overlays cleanly onto an elevated plane z = h).
export function projectFloorPointToElevation(boardPoint, height, heightUnit, sourcePose, physicalSize) {
  if (!physicalSize || !sourcePose || !Array.isArray(boardPoint) || boardPoint.length < 2) return null;
  const unit = physicalSize.unit;
  const pose = toPoseInUnit(sourcePose, unit);
  if (!pose) return null;
  const h = toUnit(height, heightUnit ?? unit, unit);
  if (!Number.isFinite(h) || h <= 0) return [boardPoint[0], boardPoint[1]];
  const t = Math.min(0.95, h / pose.z);
  const [px, py] = boardPointToPhysical(boardPoint, physicalSize, unit);
  const ex = px + t * (pose.x - px);
  const ey = py + t * (pose.y - py);
  return physicalPointToBoard([ex, ey], physicalSize, unit);
}

// Calibrate 3D source position (Xp, Yp, Zp) from 2+ observations of reference objects of known height.
// Each sample: { floorPoint: [bx, by], shadowPoint: [sx, sy], height, heightUnit? }
// where `shadowPoint` is the board-space floor coordinate where the projector/camera ray through the
// roof vertex (floorPoint, z = height) hits z = 0.
// Solving linear least-squares over all 3D rays recovers (Xp, Yp, Zp) without measuring the ceiling!
export function calibratePoseFromReferenceHeights(samples, physicalSize) {
  if (!physicalSize || !Array.isArray(samples) || samples.length < 2) return null;
  const unit = physicalSize.unit;
  const rays = [];
  for (const sample of samples) {
    if (!sample || !Array.isArray(sample.floorPoint) || !Array.isArray(sample.shadowPoint)) continue;
    const h = toUnit(sample.height, sample.heightUnit ?? unit, unit);
    if (!Number.isFinite(h) || h <= 0) continue;
    const [fx, fy] = boardPointToPhysical(sample.floorPoint, physicalSize, unit);
    const [sx, sy] = boardPointToPhysical(sample.shadowPoint, physicalSize, unit);
    // Ray origin at shadowPoint on z=0, passing through roof point (fx, fy, h).
    const dx = fx - sx;
    const dy = fy - sy;
    const dz = h;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-6) continue;
    rays.push({
      o: [sx, sy, 0],
      d: [dx / len, dy / len, dz / len],
    });
  }
  if (rays.length < 2) return null;

  // Minimize sum_i ||(I - d_i d_i^T)(P - o_i)||^2 => A * P = b
  const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  const b = [0, 0, 0];
  for (const { o, d } of rays) {
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        const m = (r === c ? 1 : 0) - d[r] * d[c];
        A[r][c] += m;
        b[r] += m * o[c];
      }
    }
  }

  const solved = solve3x3(A, b);
  if (!solved || !Number.isFinite(solved[2]) || solved[2] <= 1) return null;

  // Compute RMS residual in physical units so UI can show calibration quality.
  let errSq = 0;
  for (const { o, d } of rays) {
    const v = [solved[0] - o[0], solved[1] - o[1], solved[2] - o[2]];
    const proj = v[0] * d[0] + v[1] * d[1] + v[2] * d[2];
    const px = v[0] - proj * d[0];
    const py = v[1] - proj * d[1];
    const pz = v[2] - proj * d[2];
    errSq += px * px + py * py + pz * pz;
  }
  return {
    x: Number(solved[0].toFixed(3)),
    y: Number(solved[1].toFixed(3)),
    z: Number(solved[2].toFixed(3)),
    unit,
    rmsError: Number(Math.sqrt(errSq / rays.length).toFixed(4)),
    sampleCount: rays.length,
  };
}

function solve3x3(A, b) {
  const m = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < 3; col++) {
    let pivot = col;
    for (let r = col + 1; r < 3; r++) {
      if (Math.abs(m[r][col]) > Math.abs(m[pivot][col])) pivot = r;
    }
    if (Math.abs(m[pivot][col]) < 1e-10) return null;
    if (pivot !== col) [m[col], m[pivot]] = [m[pivot], m[col]];
    const div = m[col][col];
    for (let c = col; c < 4; c++) m[col][c] /= div;
    for (let r = 0; r < 3; r++) {
      if (r === col) continue;
      const factor = m[r][col];
      for (let c = col; c < 4; c++) m[r][c] -= factor * m[col][c];
    }
  }
  return [m[0][3], m[1][3], m[2][3]];
}

// Compute exact 2D floor shadow decomposition of a vertical prism (works for non-convex shapes like L-ruins!).
// Any floor ray passing through the prism intersects either:
//   - basePolygon (z = 0 footprint)
//   - roofShadowPolygon (z = h projected to z = 0)
//   - one of the vertical wall shadow quads swept between base[i]->base[i+1] and topShadow[i]->topShadow[i+1].
export function computeTerrainShadowVolume(polygon, height, heightUnit, sourcePose, physicalSize) {
  if (!Array.isArray(polygon) || polygon.length < 3 || !physicalSize || !sourcePose) return null;
  const roofShadowPolygon = polygon.map(pt => projectPointShadow(pt, height, heightUnit, sourcePose, physicalSize));
  if (roofShadowPolygon.some(pt => !pt)) return null;
  const sideQuads = [];
  for (let i = 0; i < polygon.length; i++) {
    const j = (i + 1) % polygon.length;
    const b0 = polygon[i], b1 = polygon[j];
    const t0 = roofShadowPolygon[i], t1 = roofShadowPolygon[j];
    if (Math.hypot(t0[0] - b0[0], t0[1] - b0[1]) < 1e-6 && Math.hypot(t1[0] - b1[0], t1[1] - b1[1]) < 1e-6) continue;
    sideQuads.push([b0, b1, t1, t0]);
  }
  const allPolygons = [polygon, roofShadowPolygon, ...sideQuads];
  const xs = allPolygons.flat().map(p => p[0]);
  const ys = allPolygons.flat().map(p => p[1]);
  return {
    basePolygon: polygon,
    roofShadowPolygon,
    sideQuads,
    allPolygons,
    height: toUnit(height, heightUnit ?? physicalSize.unit, physicalSize.unit),
    unit: physicalSize.unit,
    bounds: {
      minX: Math.min(...xs),
      maxX: Math.max(...xs),
      minY: Math.min(...ys),
      maxY: Math.max(...ys),
    },
  };
}

export function pointInPolygon(point, polygon) {
  if (!Array.isArray(point) || !Array.isArray(polygon) || polygon.length < 3) return false;
  const [px, py] = point;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i];
    const [xj, yj] = polygon[j];
    const intersect = ((yi > py) !== (yj > py)) &&
      (px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

export function pointInShadowVolume(point, volume) {
  if (!volume || !Array.isArray(point)) return false;
  const { minX, maxX, minY, maxY } = volume.bounds;
  if (point[0] < minX || point[0] > maxX || point[1] < minY || point[1] > maxY) return false;
  return volume.allPolygons.some(poly => pointInPolygon(point, poly));
}

function collectElevatedPieces(rooms = [], extraOccluders = []) {
  const pieces = [];
  for (const room of rooms) {
    const elev = room?.meta?.elevation ?? room?.meta?.projectionObject?.elevation;
    if (!elev || elev.occludesFloor === false) continue;
    if (Array.isArray(elev.segments) && elev.segments.length > 0) {
      for (let i = 0; i < elev.segments.length; i++) {
        const seg = elev.segments[i];
        pieces.push({
          id: `${room.id}#seg-${i}`,
          sourceId: room.id,
          name: room.name || room.id,
          polygon: seg.polygon,
          height: seg.height,
          unit: seg.unit ?? elev.unit,
          blocksLoS: elev.blocksLoS !== false,
          roofRenderable: elev.roofRenderable === true,
        });
      }
    } else if (Array.isArray(room.polygon) && room.polygon.length >= 3 && Number(elev.height) > 0) {
      pieces.push({
        id: room.id,
        sourceId: room.id,
        name: room.name || room.id,
        polygon: room.polygon,
        height: elev.height,
        unit: elev.unit,
        blocksLoS: elev.blocksLoS !== false,
        roofRenderable: elev.roofRenderable === true,
      });
    }
  }
  for (const extra of extraOccluders) {
    if (Array.isArray(extra?.polygon) && extra.polygon.length >= 3 && Number(extra.height) > 0) {
      pieces.push({
        id: extra.id || `occ-${pieces.length + 1}`,
        sourceId: extra.sourceId || extra.id || `occ-${pieces.length + 1}`,
        name: extra.name || extra.id || "Terrain",
        polygon: extra.polygon,
        height: extra.height,
        unit: extra.unit,
        blocksLoS: extra.blocksLoS !== false,
        roofRenderable: extra.roofRenderable === true,
      });
    }
  }
  return pieces;
}

// Compute complete projector occlusion & camera blind-spot masks for a board.
export function computeBoardOcclusionMasks({
  rooms = [],
  extraOccluders = [],
  rigPose = null,
  physicalSize = null,
  scannedMask = null,
} = {}) {
  const pieces = collectElevatedPieces(rooms, extraOccluders);
  const projectorVolumes = [];
  const cameraVolumes = [];
  const losBlockers = [];

  for (const piece of pieces) {
    if (piece.blocksLoS) {
      losBlockers.push({ id: piece.id, name: piece.name, polygon: piece.polygon, height: piece.height, unit: piece.unit });
    }
    if (rigPose?.projector && physicalSize) {
      const vol = computeTerrainShadowVolume(piece.polygon, piece.height, piece.unit, rigPose.projector, physicalSize);
      if (vol) projectorVolumes.push({ id: piece.id, sourceId: piece.sourceId, name: piece.name, ...vol });
    }
    if (rigPose?.camera && physicalSize) {
      const vol = computeTerrainShadowVolume(piece.polygon, piece.height, piece.unit, rigPose.camera, physicalSize);
      if (vol) cameraVolumes.push({ id: piece.id, sourceId: piece.sourceId, name: piece.name, ...vol });
    }
  }

  return {
    pieceCount: pieces.length,
    projectorVolumes,
    cameraVolumes,
    losBlockers,
    // Flattened polygon lists for fast canvas/WebGL masking
    projectorOcclusionPolygons: projectorVolumes.flatMap(v => v.allPolygons),
    // For camera blind spots, any area behind a building (outside its base or inside shadow) is occluded at floor height.
    cameraBlindSpotPolygons: cameraVolumes.flatMap(v => [v.roofShadowPolygon, ...v.sideQuads]),
    scannedMask: scannedMask ?? null,
    physicalSize: physicalSize ?? null,
    rigPose: rigPose ?? null,
  };
}

function pointInScannedGrid(point, grid) {
  if (!grid || !Array.isArray(grid.cells) || !grid.cols || !grid.rows) return false;
  const col = Math.floor(point[0] * grid.cols);
  const row = Math.floor(point[1] * grid.rows);
  if (col < 0 || row < 0 || col >= grid.cols || row >= grid.rows) return false;
  return Boolean(grid.cells[row * grid.cols + col]);
}

export function isPointInProjectorShadow(point, masks) {
  if (!masks || !Array.isArray(point)) return false;
  if (masks.scannedMask?.projectorGrid && pointInScannedGrid(point, masks.scannedMask.projectorGrid)) {
    return true;
  }
  return (masks.projectorVolumes ?? []).some(vol => pointInShadowVolume(point, vol));
}

// Check whether a point (optionally an object of height `objectHeight` standing on the floor)
// is hidden or partially occluded from the camera.
// Returns { occluded: boolean, partial: boolean, visibleFraction: 0..1, blockerIds: string[] }.
export function evaluateCameraVisibilityAtPoint(point, masks, { objectHeight = 0, objectHeightUnit = null } = {}) {
  if (!masks || !Array.isArray(point)) {
    return { occluded: false, partial: false, visibleFraction: 1, blockerIds: [] };
  }
  const blockerIds = [];
  if (masks.scannedMask?.cameraBlindSpotGrid && pointInScannedGrid(point, masks.scannedMask.cameraBlindSpotGrid)) {
    blockerIds.push("scanned-terrain");
  }
  const unit = masks.physicalSize?.unit ?? "in";
  const objH = objectHeight > 0 ? toUnit(objectHeight, objectHeightUnit ?? unit, unit) : 0;

  let fullyBlocked = false;
  let partialBlocked = false;
  for (const vol of masks.cameraVolumes ?? []) {
    if (!pointInShadowVolume(point, vol)) continue;
    blockerIds.push(vol.id);
    if (objH <= 0 || !masks.rigPose?.camera || !masks.physicalSize) {
      fullyBlocked = true;
    } else if (vol.height <= objH) {
      // Object is taller than the occluding wall → head/top sticks out (partial occlusion).
      partialBlocked = true;
    } else {
      // Check if the top of the miniature (at z = objH) is still behind the wall from camera's perspective.
      const cam = toPoseInUnit(masks.rigPose.camera, unit);
      if (cam && objH < cam.z) {
        // Equivalent check: project object's top down to z=0? Even cleaner: shrink wall height by objH!
        const remainingHeight = vol.height - objH;
        const reducedVol = computeTerrainShadowVolume(vol.basePolygon, remainingHeight, unit, masks.rigPose.camera, masks.physicalSize);
        if (reducedVol && pointInShadowVolume(point, reducedVol)) {
          fullyBlocked = true;
        } else {
          partialBlocked = true;
        }
      } else {
        fullyBlocked = true;
      }
    }
  }
  if (blockerIds.includes("scanned-terrain") && !fullyBlocked && !partialBlocked) {
    fullyBlocked = true;
  }
  return {
    occluded: fullyBlocked,
    partial: !fullyBlocked && partialBlocked,
    visibleFraction: fullyBlocked ? 0 : partialBlocked ? 0.45 : 1,
    blockerIds: [...new Set(blockerIds)],
  };
}

export function isPointInCameraBlindSpot(point, masks, options) {
  const res = evaluateCameraVisibilityAtPoint(point, masks, options);
  return res.occluded || res.partial;
}

// Smart Label Placement: if a label (e.g. '9.0"' or 'OBJ 2') would fall inside a projector shadow,
// search concentric rings around it for the closest lit floor position.
export function findNearestLitPosition(point, masks, { maxRadius = 0.14, rings = 7, angles = 16 } = {}) {
  if (!Array.isArray(point) || point.length < 2) return { point: [0.5, 0.5], shifted: false };
  if (!masks || !isPointInProjectorShadow(point, masks)) {
    return { point: [point[0], point[1]], shifted: false };
  }
  for (let r = 1; r <= rings; r++) {
    const radius = (maxRadius * r) / rings;
    for (let a = 0; a < angles; a++) {
      const theta = (Math.PI * 2 * a) / angles;
      const candidate = [
        Math.min(0.98, Math.max(0.02, point[0] + Math.cos(theta) * radius)),
        Math.min(0.98, Math.max(0.02, point[1] + Math.sin(theta) * radius)),
      ];
      if (!isPointInProjectorShadow(candidate, masks)) {
        return { point: candidate, shifted: true, offsetDistance: radius };
      }
    }
  }
  return { point: [point[0], point[1]], shifted: false, shadowed: true };
}

// Shadow Advisor: checks whether placed 3D terrain casts projector shadows or camera blind spots
// onto important tactical points (like objectives or deployment markers).
export function evaluateShadowImpact(masks, pointsOfInterest = []) {
  const warnings = [];
  for (const poi of pointsOfInterest) {
    if (!Array.isArray(poi?.point)) continue;
    const inProjShadow = isPointInProjectorShadow(poi.point, masks);
    const camVis = evaluateCameraVisibilityAtPoint(poi.point, masks, { objectHeight: poi.objectHeight ?? 0 });
    if (inProjShadow || camVis.occluded || camVis.partial) {
      const projBlockers = (masks?.projectorVolumes ?? [])
        .filter(v => pointInShadowVolume(poi.point, v))
        .map(v => v.name);
      warnings.push({
        id: poi.id || poi.label || "point",
        label: poi.label || poi.id || "Point",
        point: poi.point,
        projectorShadowed: inProjShadow,
        cameraOccluded: camVis.occluded,
        cameraPartial: camVis.partial,
        projectorBlockers: [...new Set(projBlockers)],
        cameraBlockers: camVis.blockerIds,
      });
    }
  }
  return {
    hasWarnings: warnings.length > 0,
    warningCount: warnings.length,
    warnings,
  };
}

// 2D Footprint Line-of-Sight check (e.g. Obscuring ruins / Blocking terrain).
function segmentsIntersect(a, b, c, d) {
  const orient = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const onSeg = (p, q, r) =>
    Math.min(p[0], r[0]) - 1e-9 <= q[0] && q[0] <= Math.max(p[0], r[0]) + 1e-9 &&
    Math.min(p[1], r[1]) - 1e-9 <= q[1] && q[1] <= Math.max(p[1], r[1]) + 1e-9;
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) return true;
  if (Math.abs(o1) < 1e-9 && onSeg(a, c, b)) return true;
  if (Math.abs(o2) < 1e-9 && onSeg(a, d, b)) return true;
  if (Math.abs(o3) < 1e-9 && onSeg(c, a, d)) return true;
  if (Math.abs(o4) < 1e-9 && onSeg(c, b, d)) return true;
  return false;
}

export function check2dLineOfSight(p1, p2, blockingPolygons = []) {
  const blockedBy = [];
  for (const blocker of blockingPolygons) {
    const poly = Array.isArray(blocker) ? blocker : blocker?.polygon;
    if (!Array.isArray(poly) || poly.length < 3) continue;
    // If either endpoint is strictly inside a footprint (e.g. model inside a ruin), standard 40k/OPR
    // rules often allow seeing out/in; we report both `crossesFootprint` and `endpointInside`.
    const startInside = pointInPolygon(p1, poly);
    const endInside = pointInPolygon(p2, poly);
    let edgeHits = 0;
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i];
      const b = poly[(i + 1) % poly.length];
      if (segmentsIntersect(p1, p2, a, b)) edgeHits++;
    }
    const blocks = (!startInside && !endInside && edgeHits >= 1);
    if (blocks || startInside || endInside) {
      blockedBy.push({
        id: blocker?.id ?? null,
        name: blocker?.name ?? "Terrain",
        blocks,
        startInside,
        endInside,
        edgeHits,
      });
    }
  }
  return {
    clear: !blockedBy.some(b => b.blocks),
    blockedBy,
  };
}

if (typeof window !== "undefined") {
  window.TT_BEAMER_OCCLUSION_GEOMETRY = {
    projectPointShadow,
    projectFloorPointToElevation,
    calibratePoseFromReferenceHeights,
    computeTerrainShadowVolume,
    pointInPolygon,
    pointInShadowVolume,
    computeBoardOcclusionMasks,
    isPointInProjectorShadow,
    evaluateCameraVisibilityAtPoint,
    isPointInCameraBlindSpot,
    findNearestLitPosition,
    evaluateShadowImpact,
    check2dLineOfSight,
  };
}
