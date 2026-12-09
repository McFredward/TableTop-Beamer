// Vision observer for the Nemesis AI Xeno Player:
// 1. Maps the beamed rectangular HUD Trigger Pad (and Card Scanner slots) from projector space
//    into camera image coordinates using the calibrated projector surface (or board homography fallback).
// 2. Runs a pure, debounced Trigger Pad occupancy detector with hand-motion rejection so placing a
//    physical marker/miniature starts the AI turn and removing it marks execution complete.
// 3. Maps EdgeCrafter detections onto Nemesis/Lockdown rooms (001..027) & corridors and builds
//    room-labeled board snapshots / card-scanner crops for maximum AI vision accuracy.

import { boardPointAtProjection, projectorPointOnCamera } from "../../lib/domain/projection-objects.js";
import { normalizeRoomNumber } from "../../lib/domain/xeno-ai-topology.js";

// Pure ROI patch comparison & debounce detector (fully unit-testable in Node without DOM/Canvas).
export function createTriggerPadDetector({
  threshold = 0.16,
  motionCeiling = 0.14,
  occupyStableMs = 1200,
  clearStableMs = 1000,
  baselineAlpha = 0.03,
} = {}) {
  let baseline = null;
  let previous = null;
  let stableState = "empty"; // empty | occupied
  let candidateState = null;
  let candidateSince = 0;

  function patchDiff(a, b) {
    if (!a || !b || a.length !== b.length || !a.length) return 0;
    let sum = 0;
    let strongPixels = 0;
    for (let i = 0; i < a.length; i++) {
      const d = Math.abs(a[i] - b[i]) / 255;
      sum += d;
      if (d > 0.14) strongPixels++;
    }
    const mean = sum / a.length;
    const coverage = strongPixels / a.length;
    return mean * 0.55 + coverage * 0.45;
  }

  return {
    resetBaseline(patch = null) {
      baseline = patch ? Float32Array.from(patch) : null;
      previous = patch ? Float32Array.from(patch) : null;
      stableState = "empty";
      candidateState = null;
      candidateSince = 0;
    },

    getState() {
      return stableState;
    },

    observe(patch, nowMs = Date.now(), { onnxOccupied = false } = {}) {
      if (!patch || !patch.length) return { state: stableState, changed: false, score: 0, motion: 0 };
      if (!baseline) {
        baseline = Float32Array.from(patch);
        previous = Float32Array.from(patch);
        return { state: stableState, changed: false, score: 0, motion: 0 };
      }

      const motion = patchDiff(patch, previous);
      previous = Float32Array.from(patch);

      // Moving hand crossing over the pad -> hold state steady until still!
      if (motion > motionCeiling) {
        candidateState = null;
        candidateSince = 0;
        return { state: stableState, changed: false, score: patchDiff(patch, baseline), motion, moving: true };
      }

      const rawDiff = patchDiff(patch, baseline);
      const score = onnxOccupied ? Math.max(rawDiff, threshold + 0.18) : rawDiff;
      const isOccupied = score >= threshold;
      const isClear = score <= threshold * 0.65 && !onnxOccupied;

      // Slowly adapt baseline while confirmed empty so ambient room lighting drift never causes false triggers
      if (stableState === "empty" && isClear) {
        for (let i = 0; i < baseline.length; i++) {
          baseline[i] = baseline[i] * (1 - baselineAlpha) + patch[i] * baselineAlpha;
        }
      }

      let desired = stableState;
      if (stableState === "empty" && isOccupied) desired = "occupied";
      else if (stableState === "occupied" && isClear) desired = "empty";

      if (desired === stableState) {
        candidateState = null;
        candidateSince = 0;
        return { state: stableState, changed: false, score, motion, moving: false };
      }

      if (candidateState !== desired) {
        candidateState = desired;
        candidateSince = nowMs;
        return { state: stableState, changed: false, score, motion, moving: false, pending: desired };
      }

      const requiredMs = desired === "occupied" ? occupyStableMs : clearStableMs;
      if (nowMs - candidateSince >= requiredMs) {
        stableState = desired;
        candidateState = null;
        candidateSince = 0;
        return { state: stableState, changed: true, score, motion, moving: false };
      }

      return { state: stableState, changed: false, score, motion, moving: false, pending: desired };
    },
  };
}

// Compute the 4 projector-space corners [0..1] of a sub-rectangle inside the rotated HUD layout.
export function hudSubRectCorners(hudLayout, subRect, aspect = 16 / 9) {
  const cx = hudLayout.x + hudLayout.width / 2;
  const cy = hudLayout.y + hudLayout.height / 2;
  const rad = ((hudLayout.rotationDeg || 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  const localCorners = [
    [subRect.x, subRect.y],
    [subRect.x + subRect.width, subRect.y],
    [subRect.x + subRect.width, subRect.y + subRect.height],
    [subRect.x, subRect.y + subRect.height],
  ];

  return localCorners.map(([lx, ly]) => {
    const px = hudLayout.x + lx * hudLayout.width - cx;
    const py = hudLayout.y + ly * hudLayout.height - cy;
    // Aspect-compensated rotation matching projection-objects.js
    const rx = px * cos - (py * sin) / aspect;
    const ry = px * sin * aspect + py * cos;
    return [cx + rx, cy + ry];
  });
}

// Map projector-space corners [0..1] into normalized camera coordinates [0..1].
export function mapProjectorRectToCamera(projectorCorners, { surface = null, gridRemap = null, registration = null, camWidth = 1, camHeight = 1 } = {}) {
  const mapped = [];
  for (const pt of projectorCorners) {
    let cam = surface ? projectorPointOnCamera(surface, pt) : null;
    if (!cam && gridRemap && registration?.at) {
      const boardPt = boardPointAtProjection(gridRemap, pt);
      if (boardPt) {
        const px = registration.at({ x: boardPt[0], y: boardPt[1] });
        if (px && Number.isFinite(px.x) && Number.isFinite(px.y)) {
          cam = [px.x / camWidth, px.y / camHeight];
        }
      }
    }
    if (!cam) return null;
    mapped.push(cam);
  }
  return mapped;
}

// Assign EdgeCrafter detections to Nemesis/Lockdown rooms (001..027) and corridors.
export function summarizeBoardDetections(board, detections, registration, frameWidth, frameHeight) {
  const byRoom = Object.create(null);
  const byCorridor = Object.create(null);
  if (!board?.roomCatalog || !detections?.objects?.length || !registration?.at) {
    return { byRoom, byCorridor };
  }

  const zones = board.roomCatalog
    .filter(r => !r.meta?.projectionObject && Array.isArray(r.polygon) && r.polygon.length >= 3)
    .map(r => {
      const poly = r.polygon.map(([x, y]) => {
        const p = registration.at({ x, y });
        return { x: p.x / frameWidth, y: p.y / frameHeight };
      });
      return {
        id: r.id,
        name: r.name,
        roomNum: /^\d{3}$/.test(r.name) ? r.name : null,
        corridor: /^\d{3}-\d{3}/.test(r.name) || /^TC/.test(r.name),
        polygon: poly,
      };
    })
    .filter(z => z.roomNum || z.corridor);

  const contains = (poly, pt) => {
    let inside = false;
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length];
      if ((a.y > pt.y) !== (b.y > pt.y) && pt.x < a.x + ((pt.y - a.y) * (b.x - a.x)) / (b.y - a.y)) {
        inside = !inside;
      }
    }
    return inside;
  };

  for (const item of detections.objects) {
    if ((item.confidence ?? 0) < 0.45) continue;
    const pt = { x: item.anchor[0], y: item.anchor[1] };
    const hit = zones.find(z => (item.kind === "noise" || item.kind === "door" ? z.corridor : !z.corridor) && contains(z.polygon, pt))
      ?? zones.find(z => contains(z.polygon, pt));
    if (!hit) continue;
    if (hit.roomNum) {
      byRoom[hit.roomNum] ??= {};
      byRoom[hit.roomNum][item.kind] = (byRoom[hit.roomNum][item.kind] ?? 0) + 1;
    } else if (hit.corridor) {
      byCorridor[hit.name] ??= {};
      byCorridor[hit.name][item.kind] = (byCorridor[hit.name][item.kind] ?? 0) + 1;
    }
  }
  return { byRoom, byCorridor };
}

// Browser-side runtime helper to sample a 24x24 RGB patch from a camera ImageBitmap inside normalized camera corners.
export function sampleCameraPatchFromBitmap(bitmap, camCorners, sampleSize = 24) {
  if (!bitmap || !camCorners?.length) return null;
  const xs = camCorners.map(p => p[0] * bitmap.width);
  const ys = camCorners.map(p => p[1] * bitmap.height);
  const minX = Math.max(0, Math.min(...xs));
  const maxX = Math.min(bitmap.width, Math.max(...xs));
  const minY = Math.max(0, Math.min(...ys));
  const maxY = Math.min(bitmap.height, Math.max(...ys));
  const w = maxX - minX;
  const h = maxY - minY;
  if (w < 8 || h < 8) return null;
  // Shrink 12% inward to exclude animated Trigger Pad border
  const padX = w * 0.12;
  const padY = h * 0.12;
  const canvas = typeof OffscreenCanvas !== "undefined"
    ? new OffscreenCanvas(sampleSize, sampleSize)
    : Object.assign(document.createElement("canvas"), { width: sampleSize, height: sampleSize });
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(bitmap, minX + padX, minY + padY, Math.max(4, w - 2 * padX), Math.max(4, h - 2 * padY), 0, 0, sampleSize, sampleSize);
  const { data } = ctx.getImageData(0, 0, sampleSize, sampleSize);
  const out = new Uint8Array(sampleSize * sampleSize * 3);
  for (let i = 0, j = 0; i < data.length; i += 4) {
    out[j++] = data[i];
    out[j++] = data[i + 1];
    out[j++] = data[i + 2];
  }
  return out;
}

// Render an annotated board snapshot (JPEG base64) with crisp room numbers (001..027) overlaid
// so multimodal LLMs identify every room & piece with near-100% accuracy.
export async function buildAnnotatedBoardJpeg(bitmap, board, registration, { maxWidth = 1400 } = {}) {
  if (!bitmap) return null;
  const scale = Math.min(1, maxWidth / bitmap.width);
  const width = Math.round(bitmap.width * scale);
  const height = Math.round(bitmap.height * scale);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0, width, height);

  if (board?.roomCatalog && registration?.at) {
    ctx.font = `bold ${Math.max(11, Math.round(width * 0.012))}px monospace`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (const room of board.roomCatalog) {
      const roomNum = normalizeRoomNumber(room.name);
      if (!roomNum || !/^\d{3}$/.test(room.name) || !room.polygon?.length) continue;
      const pts = room.polygon.map(([x, y]) => registration.at({ x, y }));
      const cx = (pts.reduce((s, p) => s + p.x, 0) / pts.length) * scale;
      const cy = (pts.reduce((s, p) => s + p.y, 0) / pts.length) * scale;
      const bw = 32;
      const bh = 16;
      ctx.fillStyle = "rgba(0, 0, 0, 0.72)";
      ctx.fillRect(cx - bw / 2, cy - bh / 2, bw, bh);
      ctx.strokeStyle = "rgba(0, 235, 255, 0.85)";
      ctx.lineWidth = 1;
      ctx.strokeRect(cx - bw / 2, cy - bh / 2, bw, bh);
      ctx.fillStyle = "#5ef2ff";
      ctx.fillText(roomNum, cx, cy + 0.5);
    }
  }
  return canvas.toDataURL("image/jpeg", 0.86);
}

// Crop the beamed Card Scanner area from the camera bitmap with SLOT 0/1/2 headers burned in.
export function buildCardScannerCropJpeg(bitmap, camCorners, slotCount = 3) {
  if (!bitmap || !camCorners?.length) return null;
  const xs = camCorners.map(p => p[0] * bitmap.width);
  const ys = camCorners.map(p => p[1] * bitmap.height);
  const minX = Math.max(0, Math.min(...xs) - 16);
  const maxX = Math.min(bitmap.width, Math.max(...xs) + 16);
  const minY = Math.max(0, Math.min(...ys) - 16);
  const maxY = Math.min(bitmap.height, Math.max(...ys) + 16);
  const srcW = Math.max(32, maxX - minX);
  const srcH = Math.max(32, maxY - minY);
  const outW = Math.min(1200, Math.max(480, Math.round(srcW)));
  const outH = Math.round((outW / srcW) * srcH) + 34;

  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#0b0e14";
  ctx.fillRect(0, 0, outW, outH);
  ctx.drawImage(bitmap, minX, minY, srcW, srcH, 0, 34, outW, outH - 34);

  const slotW = outW / slotCount;
  ctx.font = "bold 16px monospace";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (let i = 0; i < slotCount; i++) {
    ctx.strokeStyle = "rgba(255, 70, 90, 0.85)";
    ctx.lineWidth = 2;
    ctx.strokeRect(i * slotW + 2, 2, slotW - 4, outH - 4);
    ctx.fillStyle = "#ff6b7a";
    ctx.fillText(`SLOT ${i}`, i * slotW + slotW / 2, 17);
  }
  return canvas.toDataURL("image/jpeg", 0.9);
}
