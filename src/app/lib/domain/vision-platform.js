// Zero-training tabletop vision primitives (Step 4).
// Pure ES module shared by server.mjs, browser calibration/vision, and tests.
// Provides:
//   1. ArUco / fiducial marker bindings (scale-corner, follow-object, spawn-stamp, trigger-action)
//   2. Gray-code Structured-Light 3D terrain scanner -> projectorOcclusionGrid + cameraBlindSpotGrid + heightGrid
//   3. Occlusion-aware Ghost-Memory tracker (prevents flicker/deletion in camera blind spots)
//   4. Multi-camera visibility fusion (Camera B covers Camera A's behind-building dead zones)

import { evaluateCameraVisibilityAtPoint } from "./occlusion-geometry.js";
import { normalizeStamp } from "./spontaneous-tools.js";

export const MARKER_MODES = Object.freeze([
  "scale-corner",
  "follow-object",
  "spawn-stamp",
  "trigger-action",
]);

export const ARUCO_DICTIONARIES = Object.freeze([
  "DICT_4X4_50",
  "DICT_4X4_100",
  "DICT_5X5_100",
  "DICT_APRILTAG_36h11",
]);

function clamp(v, min, max, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function safeId(v, fallback) {
  const clean = typeof v === "string" ? v.trim() : "";
  return /^[\w.-]{1,64}$/.test(clean) ? clean : fallback;
}

export function normalizeMarkerBinding(raw, index = 0) {
  if (!raw || typeof raw !== "object") return null;
  const markerId = Number(raw.markerId);
  if (!Number.isInteger(markerId) || markerId < 0 || markerId > 9999) return null;
  const mode = MARKER_MODES.includes(raw.mode) ? raw.mode : "spawn-stamp";
  const dictionary = ARUCO_DICTIONARIES.includes(raw.dictionary) ? raw.dictionary : "DICT_4X4_50";
  const out = {
    id: safeId(raw.id, `marker-${markerId}-${index + 1}`),
    markerId,
    dictionary,
    mode,
    label: String(raw.label || `Tag #${markerId}`).trim().slice(0, 64),
    objectHeight: clamp(raw.objectHeight, 0, 50, 0.2),
  };
  if (mode === "scale-corner") {
    const corner = ["tl", "tr", "br", "bl"].includes(raw.corner) ? raw.corner : "tl";
    out.corner = corner;
  } else if (mode === "follow-object") {
    out.roomId = safeId(raw.roomId, "");
    out.followRotation = raw.followRotation !== false;
  } else if (mode === "spawn-stamp") {
    out.stampTemplate = raw.stampTemplate && typeof raw.stampTemplate === "object"
      ? raw.stampTemplate
      : { kind: "circle", radius: 9, unit: "in", color: "#f59e0b", dashed: true, label: `Tag #${markerId}` };
    // Optional rotation-dial presets (e.g. rotating the physical chip switches 6" / 12" / 18" / 24" range rings!)
    if (Array.isArray(raw.rotationPresets) && raw.rotationPresets.length > 0) {
      out.rotationPresets = raw.rotationPresets.slice(0, 8).map(p => ({
        label: String(p?.label || "").slice(0, 48),
        radius: clamp(p?.radius, 0.01, 500, 6),
        ...(p?.color ? { color: p.color } : {}),
      }));
    }
  } else if (mode === "trigger-action") {
    out.action = raw.action && typeof raw.action === "object" ? raw.action : { kind: "patch-state", patch: {} };
    out.cooldownMs = clamp(raw.cooldownMs, 250, 60_000, 2000);
  }
  return out;
}

// Given 4 detected corner markers [tl, tr, br, bl] in normalized camera/projector space,
// return ordered board corners suitable for initializing/auto-scaling the alignment grid.
export function resolveScaleCornersFromMarkers(detections = [], bindings = []) {
  const cornerByMarker = new Map();
  for (const raw of bindings) {
    const b = normalizeMarkerBinding(raw);
    if (b && b.mode === "scale-corner") cornerByMarker.set(b.markerId, b.corner);
  }
  const found = {};
  for (const det of detections) {
    const corner = cornerByMarker.get(Number(det?.markerId));
    if (!corner || !Array.isArray(det?.center) || det.center.length < 2) continue;
    found[corner] = [Number(det.center[0]), Number(det.center[1])];
  }
  const required = ["tl", "tr", "br", "bl"];
  if (!required.every(k => Array.isArray(found[k]))) {
    return { ready: false, missing: required.filter(k => !found[k]), corners: found };
  }
  return {
    ready: true,
    missing: [],
    corners: [found.tl, found.tr, found.br, found.bl],
  };
}

// Resolve rotation-dial preset for a physical marker chip (0..360 deg divided evenly across presets).
export function resolveRotationPreset(rotationDeg, presets = []) {
  if (!Array.isArray(presets) || presets.length === 0) return null;
  const wrapped = ((Number(rotationDeg) || 0) % 360 + 360) % 360;
  const sectorSize = 360 / presets.length;
  const index = Math.floor(((wrapped + sectorSize / 2) % 360) / sectorSize) % presets.length;
  return presets[index];
}

// Map active tracked marker states into concrete board stamps and trigger actions.
export function resolveMarkerEffects(trackedEntries = [], bindings = [], now = Date.now()) {
  const bindingByMarkerId = new Map();
  for (const raw of bindings) {
    const b = normalizeMarkerBinding(raw);
    if (b) bindingByMarkerId.set(b.markerId, b);
  }
  const stamps = [];
  const objectMoves = [];
  const triggers = [];

  for (const entry of trackedEntries) {
    if (!entry || entry.status === "removed") continue;
    const binding = bindingByMarkerId.get(Number(entry.markerId));
    if (!binding) continue;
    const center = entry.center;
    const rotationDeg = entry.rotationDeg ?? 0;

    if (binding.mode === "spawn-stamp") {
      const dialPreset = resolveRotationPreset(rotationDeg, binding.rotationPresets);
      const merged = {
        ...binding.stampTemplate,
        ...(dialPreset ? {
          radius: dialPreset.radius,
          outerRadius: dialPreset.radius,
          ...(dialPreset.label ? { label: dialPreset.label } : {}),
          ...(dialPreset.color ? { color: dialPreset.color, strokeColor: dialPreset.color } : {}),
        } : {}),
        id: `marker-stamp-${binding.markerId}`,
        center,
        rotationDeg,
        sourceTag: `aruco:${binding.markerId}`,
        // Visually signal if the physical chip is currently remembered via Ghost Memory in a blind spot.
        dashed: binding.stampTemplate.dashed === true || entry.status === "occluded",
      };
      const stamp = normalizeStamp(merged, now);
      if (stamp) {
        stamps.push({ ...stamp, trackingStatus: entry.status });
      }
    } else if (binding.mode === "follow-object" && binding.roomId) {
      objectMoves.push({
        roomId: binding.roomId,
        markerId: binding.markerId,
        center,
        rotationDeg: binding.followRotation ? rotationDeg : 0,
        trackingStatus: entry.status,
      });
    } else if (binding.mode === "trigger-action" && entry.status === "visible" && entry.justAppeared) {
      triggers.push({
        bindingId: binding.id,
        markerId: binding.markerId,
        action: binding.action,
        center,
      });
    }
  }
  return { stamps, objectMoves, triggers };
}

// ---------------------------------------------------------------------------
// Gray-Code Structured-Light 3D Terrain Scanner
// ---------------------------------------------------------------------------

export function binaryToGray(n) {
  return n ^ (n >> 1);
}

export function grayToBinary(gray) {
  let num = gray >>> 0;
  for (let shift = 1; shift < 32; shift <<= 1) {
    num ^= num >>> shift;
  }
  return num;
}

// Generate descriptor list of Gray-code stripe patterns for a (cols x rows) projector grid.
// Uses complementary (positive + inverted) pairs so ambient room light cancels out cleanly!
export function generateGrayCodePatterns(cols = 64, rows = 36) {
  const xBits = Math.max(1, Math.ceil(Math.log2(Math.max(2, cols))));
  const yBits = Math.max(1, Math.ceil(Math.log2(Math.max(2, rows))));
  const patterns = [];
  for (let bit = xBits - 1; bit >= 0; bit--) {
    patterns.push({ id: `x-${bit}-pos`, axis: "x", bit, inverted: false, cols, rows });
    patterns.push({ id: `x-${bit}-neg`, axis: "x", bit, inverted: true, cols, rows });
  }
  for (let bit = yBits - 1; bit >= 0; bit--) {
    patterns.push({ id: `y-${bit}-pos`, axis: "y", bit, inverted: false, cols, rows });
    patterns.push({ id: `y-${bit}-neg`, axis: "y", bit, inverted: true, cols, rows });
  }
  return { cols, rows, xBits, yBits, patterns };
}

// Evaluate whether a projector cell (col, row) is lit (1) or dark (0) for a given pattern.
export function sampleGrayCodePattern(pattern, col, row) {
  const index = pattern.axis === "x" ? col : row;
  const bitVal = (binaryToGray(index) >> pattern.bit) & 1;
  return pattern.inverted ? (1 - bitVal) : bitVal;
}

// Decode a set of captured grayscale camera images (each a Uint8Array / number[] of width * height)
// keyed by pattern.id into per-camera-pixel decoded projector coordinates [uProj, vProj] in [0, 1].
export function decodeGrayCodeCaptures({
  width,
  height,
  cols = 64,
  rows = 36,
  captures, // Map<patternId, Uint8Array | number[]> or plain object
  minContrast = 18,
}) {
  const getBuf = id => (captures instanceof Map ? captures.get(id) : captures?.[id]);
  const { xBits, yBits } = generateGrayCodePatterns(cols, rows);
  const pixelCount = width * height;
  const decodedX = new Float32Array(pixelCount).fill(-1);
  const decodedY = new Float32Array(pixelCount).fill(-1);
  let validPixels = 0;

  for (let p = 0; p < pixelCount; p++) {
    let grayX = 0;
    let ok = true;
    for (let bit = xBits - 1; bit >= 0; bit--) {
      const pos = getBuf(`x-${bit}-pos`);
      const neg = getBuf(`x-${bit}-neg`);
      if (!pos || !neg) { ok = false; break; }
      const diff = pos[p] - neg[p];
      if (Math.abs(diff) < minContrast) { ok = false; break; }
      if (diff > 0) grayX |= (1 << bit);
    }
    if (!ok) continue;

    let grayY = 0;
    for (let bit = yBits - 1; bit >= 0; bit--) {
      const pos = getBuf(`y-${bit}-pos`);
      const neg = getBuf(`y-${bit}-neg`);
      if (!pos || !neg) { ok = false; break; }
      const diff = pos[p] - neg[p];
      if (Math.abs(diff) < minContrast) { ok = false; break; }
      if (diff > 0) grayY |= (1 << bit);
    }
    if (!ok) continue;

    const col = grayToBinary(grayX);
    const row = grayToBinary(grayY);
    if (col < 0 || col >= cols || row < 0 || row >= rows) continue;
    decodedX[p] = (col + 0.5) / cols;
    decodedY[p] = (row + 0.5) / rows;
    validPixels++;
  }

  return { width, height, cols, rows, decodedX, decodedY, validPixels };
}

// Compute projectorOcclusionGrid (which projector cells hit 3D terrain instead of flat floor),
// heightGrid (estimated relative disparity/height), and cameraBlindSpotGrid (which board cells
// are occluded from the camera) from decoded structured-light observations vs calibrated flat-table map.
export function computeStructuredLightTerrainMasks({
  decoded,
  flatProjectorToCamera, // ([uProj, vProj]) => [uCam, vCam] | null (in normalized 0..1 coords)
  gridCols = 64,
  gridRows = 36,
  disparityThresholdNorm = 0.008, // ~0.8% of camera width (~30 px in 4K, or ~8 px in 1080p)
  disparityToHeightScale = 1.0,
}) {
  const totalCells = gridCols * gridRows;
  const cellHits = new Uint32Array(totalCells);
  const cellDisparitySum = new Float32Array(totalCells);
  const cellDisparityMax = new Float32Array(totalCells);

  const { width, height, decodedX, decodedY } = decoded;
  for (let cy = 0; cy < height; cy++) {
    const vCam = (cy + 0.5) / height;
    for (let cx = 0; cx < width; cx++) {
      const idx = cy * width + cx;
      const uProj = decodedX[idx];
      const vProj = decodedY[idx];
      if (uProj < 0 || vProj < 0) continue;
      const expectedCam = flatProjectorToCamera([uProj, vProj]);
      if (!expectedCam) continue;
      const uCam = (cx + 0.5) / width;
      const disparity = Math.hypot(uCam - expectedCam[0], vCam - expectedCam[1]);
      const pCol = Math.min(gridCols - 1, Math.max(0, Math.floor(uProj * gridCols)));
      const pRow = Math.min(gridRows - 1, Math.max(0, Math.floor(vProj * gridRows)));
      const cellIdx = pRow * gridCols + pCol;
      cellHits[cellIdx]++;
      cellDisparitySum[cellIdx] += disparity;
      if (disparity > cellDisparityMax[cellIdx]) cellDisparityMax[cellIdx] = disparity;
    }
  }

  // Classify each projector cell:
  //   - Observed with disparity > threshold => ray hit an elevated 3D building surface! (MUST MASK floor FX!)
  //   - Observed with disparity <= threshold => ray hit clear flat floor!
  //   - Never observed at all => either projector ray hit a camera-hidden face OR landed in a camera blind spot.
  const projectorOcclusionCells = new Array(totalCells).fill(0);
  const cameraBlindSpotCells = new Array(totalCells).fill(0);
  const heightCells = new Array(totalCells).fill(0);

  let occludedProjectorCount = 0;
  let blindSpotCount = 0;
  let clearFloorCount = 0;

  for (let i = 0; i < totalCells; i++) {
    const col = i % gridCols;
    const row = Math.floor(i / gridCols);
    const uProj = (col + 0.5) / gridCols;
    const vProj = (row + 0.5) / gridRows;
    const expectedCam = flatProjectorToCamera([uProj, vProj]);
    if (!expectedCam) continue;

    if (cellHits[i] > 0) {
      const meanDisparity = cellDisparitySum[i] / cellHits[i];
      if (meanDisparity > disparityThresholdNorm) {
        projectorOcclusionCells[i] = 1;
        heightCells[i] = Number((meanDisparity * disparityToHeightScale).toFixed(4));
        occludedProjectorCount++;
      } else {
        clearFloorCount++;
      }
    } else {
      // Expected camera pixel for this flat-table point did NOT decode this projector ray:
      // it is in a camera blind spot (blocked from camera by 3D terrain) or in deep shadow.
      cameraBlindSpotCells[i] = 1;
      blindSpotCount++;
    }
  }

  return {
    scannedAt: new Date().toISOString(),
    projectorGrid: { cols: gridCols, rows: gridRows, cells: projectorOcclusionCells },
    cameraBlindSpotGrid: { cols: gridCols, rows: gridRows, cells: cameraBlindSpotCells },
    heightGrid: { cols: gridCols, rows: gridRows, cells: heightCells },
    stats: {
      totalCells,
      clearFloorCount,
      occludedProjectorCount,
      blindSpotCount,
      occludedRatio: Number((occludedProjectorCount / Math.max(1, totalCells)).toFixed(4)),
      blindSpotRatio: Number((blindSpotCount / Math.max(1, totalCells)).toFixed(4)),
    },
  };
}

// ---------------------------------------------------------------------------
// Occlusion-Aware Ghost-Memory Tracker & Multi-Camera Visibility Fusion
// ---------------------------------------------------------------------------

export function createOcclusionAwareTracker({
  clearConfirmFrames = 4,
  clearConfirmMs = 1500,
  positionDeadband = 0.005,
  blindSpotPadding = 0.025,
  now = Date.now,
} = {}) {
  const entries = new Map(); // key (e.g. markerId or objectKey) -> tracked state

  function nearBlindSpot(center, masks, objectHeight) {
    if (!masks) return false;
    if (evaluateCameraVisibilityAtPoint(center, masks, { objectHeight }).visibleFraction < 0.8) return true;
    if (blindSpotPadding <= 0) return false;
    // Check small 8-point ring around last known position so a unit stepping across a wall edge into a
    // blind spot is caught even if its last visible frame was 1-2 cm outside the wall's shadow boundary.
    for (let i = 0; i < 8; i++) {
      const a = (Math.PI * 2 * i) / 8;
      const probe = [center[0] + Math.cos(a) * blindSpotPadding, center[1] + Math.sin(a) * blindSpotPadding];
      if (evaluateCameraVisibilityAtPoint(probe, masks, { objectHeight }).visibleFraction < 0.8) return true;
    }
    return false;
  }

  return {
    update(observations = [], { masks = null, timestamp = now() } = {}) {
      const seenKeys = new Set();
      for (const obs of observations) {
        const key = String(obs.key ?? obs.markerId ?? "");
        if (!key || !Array.isArray(obs.center) || obs.center.length < 2) continue;
        seenKeys.add(key);
        const prev = entries.get(key);
        const cx = Number(obs.center[0]);
        const cy = Number(obs.center[1]);
        const rot = Number.isFinite(Number(obs.rotationDeg)) ? Number(obs.rotationDeg) : (prev?.rotationDeg ?? 0);
        const objectHeight = Number.isFinite(Number(obs.objectHeight)) ? Number(obs.objectHeight) : (prev?.objectHeight ?? 0);
        const moved = !prev || Math.hypot(cx - prev.center[0], cy - prev.center[1]) >= positionDeadband;
        entries.set(key, {
          key,
          markerId: obs.markerId ?? prev?.markerId ?? null,
          label: obs.label ?? prev?.label ?? key,
          center: moved ? [cx, cy] : prev.center,
          rotationDeg: rot,
          objectHeight,
          confidence: Number.isFinite(Number(obs.confidence)) ? Number(obs.confidence) : 1,
          status: "visible",
          justAppeared: !prev || prev.status === "removed",
          missedFrames: 0,
          missedSince: null,
          lastSeenAt: timestamp,
          manualOverride: false,
          sourceCamera: obs.cameraId ?? "primary",
        });
      }

      for (const [key, item] of entries) {
        if (seenKeys.has(key) || item.status === "removed" || item.manualOverride) continue;
        item.justAppeared = false;
        const hiddenByTerrain = nearBlindSpot(item.center, masks, item.objectHeight);
        if (hiddenByTerrain) {
          // Ghost Memory: keep last known pose without flickering or deleting!
          item.status = "occluded";
          item.missedFrames = 0;
          item.missedSince = null;
        } else {
          item.missedFrames += 1;
          item.missedSince ??= timestamp;
          if (item.missedFrames >= clearConfirmFrames && (timestamp - item.missedSince) >= clearConfirmMs) {
            item.status = "removed";
          }
        }
      }
      return this.snapshot();
    },

    manualMove(key, center, rotationDeg) {
      const k = String(key);
      const prev = entries.get(k);
      entries.set(k, {
        key: k,
        markerId: prev?.markerId ?? (Number.isInteger(Number(key)) ? Number(key) : null),
        label: prev?.label ?? k,
        center: [Number(center[0]), Number(center[1])],
        rotationDeg: Number.isFinite(Number(rotationDeg)) ? Number(rotationDeg) : (prev?.rotationDeg ?? 0),
        objectHeight: prev?.objectHeight ?? 0,
        confidence: 1,
        status: "visible",
        justAppeared: false,
        missedFrames: 0,
        missedSince: null,
        lastSeenAt: now(),
        manualOverride: true,
        sourceCamera: "manual",
      });
      return entries.get(k);
    },

    confirmRemoved(key) {
      const item = entries.get(String(key));
      if (item) {
        item.status = "removed";
        item.manualOverride = false;
      }
    },

    clear() {
      entries.clear();
    },

    snapshot() {
      return [...entries.values()].map(e => ({ ...e, center: [...e.center] }));
    },
  };
}

// Merge detections from multiple cameras (e.g. primary overhead + secondary angled cam),
// weighting each observation by its unobstructed camera visibility at that board coordinate.
export function fuseMultiCameraObservations(cameraFeeds = [], { mergeRadius = 0.045 } = {}) {
  // cameraFeeds: [{ cameraId, masks, observations: [{ key?, markerId?, center: [x,y], rotationDeg?, confidence?, objectHeight? }] }]
  const fused = [];
  for (const feed of cameraFeeds) {
    const cameraId = feed?.cameraId || "cam";
    const masks = feed?.masks ?? null;
    for (const obs of feed?.observations ?? []) {
      if (!Array.isArray(obs?.center) || obs.center.length < 2) continue;
      const vis = evaluateCameraVisibilityAtPoint(obs.center, masks, { objectHeight: obs.objectHeight ?? 0 });
      const quality = (Number(obs.confidence) || 1) * (0.2 + 0.8 * vis.visibleFraction);
      const existing = fused.find(item =>
        (obs.key !== undefined && item.key === String(obs.key)) ||
        (obs.markerId !== undefined && item.markerId === obs.markerId) ||
        (obs.key === undefined && obs.markerId === undefined &&
          Math.hypot(item.center[0] - obs.center[0], item.center[1] - obs.center[1]) <= mergeRadius),
      );
      if (!existing) {
        fused.push({
          ...obs,
          key: obs.key !== undefined ? String(obs.key) : (obs.markerId !== undefined ? String(obs.markerId) : `fused-${fused.length + 1}`),
          cameraId,
          visibleFraction: vis.visibleFraction,
          fusedQuality: quality,
          seenByCameras: [cameraId],
        });
      } else {
        existing.seenByCameras.push(cameraId);
        if (quality > existing.fusedQuality) {
          existing.center = [...obs.center];
          if (Number.isFinite(Number(obs.rotationDeg))) existing.rotationDeg = Number(obs.rotationDeg);
          existing.confidence = obs.confidence ?? existing.confidence;
          existing.cameraId = cameraId;
          existing.visibleFraction = vis.visibleFraction;
          existing.fusedQuality = quality;
        }
      }
    }
  }
  return fused;
}

if (typeof window !== "undefined") {
  window.TT_BEAMER_VISION_PLATFORM = {
    MARKER_MODES,
    ARUCO_DICTIONARIES,
    normalizeMarkerBinding,
    resolveScaleCornersFromMarkers,
    resolveRotationPreset,
    resolveMarkerEffects,
    binaryToGray,
    grayToBinary,
    generateGrayCodePatterns,
    sampleGrayCodePattern,
    decodeGrayCodeCaptures,
    computeStructuredLightTerrainMasks,
    createOcclusionAwareTracker,
    fuseMultiCameraObservations,
  };
}
