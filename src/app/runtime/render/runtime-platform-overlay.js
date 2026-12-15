// Generic Tabletop Platform Overlay & 3D Occlusion Mask Renderer (Steps 1, 2, 4).
// Zero external dependencies; renders cleanly on both Dashboard preview and /ssr -> /output/.
// Draws:
//   - Physical Grid Overlay (square / hex / ruler in real inches/cm/mm)
//   - Board Layers (floor / surface / overlay) & stateful parametric objects
//   - Spontaneous Tools: Live Rulers (with range bands + 2D LoS check), Stamps, Highlights
//   - 3D Projector Occlusion Masking (clips floor layer cleanly so zero floor FX bleed onto 3D roofs/walls!)
//   - Smart Label Clamping (nudges labels out of projector shadows onto nearest lit floor!)
//   - Dashboard-only previews: Camera Blind-Spot Map & Projector Shadow Preview

import {
  formatDistance,
  generateParametricPolygon,
  MAT_CONTRAST_STYLES,
  measureBoardDistance,
  resolveLayerVisibility,
  unitToBoard,
} from "../../lib/domain/platform-board.js";
import {
  check2dLineOfSight,
  findNearestLitPosition,
  isPointInProjectorShadow,
} from "../../lib/domain/occlusion-geometry.js";

let snapshot = null;
let clientRole = "player-a";
let previewRuler = null; // local drag-in-progress ruler before mouseup
let scaleCalibrationBox = false; // shows exact 12"x12" (or 30x30cm) calibration square when toggled
let calibrationPreview = null; // live table calibration preview during auto-calibration review
let floorOffscreen = null;

function contrastStyle() {
  const key = snapshot?.config?.surface?.matContrast ?? "dark";
  return MAT_CONTRAST_STYLES[key] ?? MAT_CONTRAST_STYLES.dark;
}

function getOcclusionMasks() {
  if (!snapshot?.occlusion) return null;
  const occ = snapshot.occlusion;
  return {
    projectorVolumes: (occ.projectorOcclusionPolygons ?? []).map(poly => {
      const xs = poly.map(p => p[0]), ys = poly.map(p => p[1]);
      return {
        allPolygons: [poly],
        bounds: { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) },
      };
    }),
    losBlockers: occ.losBlockers ?? [],
    scannedMask: occ.scannedMask ?? null,
    projectorOcclusionPolygons: occ.projectorOcclusionPolygons ?? [],
    cameraBlindSpotPolygons: occ.cameraBlindSpotPolygons ?? [],
  };
}

function drawPolygonPath(c, polygon, width, height) {
  if (!Array.isArray(polygon) || polygon.length < 3) return;
  c.beginPath();
  c.moveTo(polygon[0][0] * width, polygon[0][1] * height);
  for (let i = 1; i < polygon.length; i++) {
    c.lineTo(polygon[i][0] * width, polygon[i][1] * height);
  }
  c.closePath();
}

function drawPillLabel(c, text, normPoint, width, height, {
  color = "#e2e8f0",
  borderColor = "#38bdf8",
  masks = null,
  smartClamp = true,
  fontSize = 13,
} = {}) {
  if (!text) return;
  const pt = smartClamp && masks ? findNearestLitPosition(normPoint, masks).point : normPoint;
  const x = pt[0] * width;
  const y = pt[1] * height;
  const style = contrastStyle();
  c.save();
  c.font = `700 ${fontSize}px system-ui, -apple-system, sans-serif`;
  const padX = 8;
  const padY = 4;
  const metrics = c.measureText(text);
  const w = metrics.width + padX * 2;
  const h = fontSize + padY * 2;
  const rx = Math.max(4, Math.min(width - w - 4, x - w / 2));
  const ry = Math.max(4, Math.min(height - h - 4, y - h / 2));
  c.fillStyle = `rgba(3, 7, 18, ${style.labelBgAlpha})`;
  c.strokeStyle = borderColor;
  c.lineWidth = 1.5;
  c.beginPath();
  if (typeof c.roundRect === "function") c.roundRect(rx, ry, w, h, 5);
  else c.rect(rx, ry, w, h);
  c.fill();
  c.stroke();
  c.fillStyle = color;
  c.textAlign = "center";
  c.textBaseline = "middle";
  c.fillText(text, rx + w / 2, ry + h / 2 + 0.5);
  c.restore();
}

function drawGridOverlay(c, width, height, output) {
  const cfg = snapshot?.config;
  const grid = cfg?.surface?.gridOverlay;
  const physicalSize = cfg?.physicalSize;
  if (!grid?.enabled || !physicalSize) return;
  if (output && !grid.showOnProjector) return;
  if (!output && !grid.showOnDashboard) return;

  const stepX = unitToBoard(grid.spacing, "x", physicalSize, grid.unit) * width;
  const stepY = unitToBoard(grid.spacing, "y", physicalSize, grid.unit) * height;
  if (!(stepX >= 6 && stepY >= 6)) return;

  c.save();
  c.strokeStyle = grid.color || "#94a3b8";
  c.globalAlpha = grid.opacity ?? 0.22;
  c.lineWidth = 1;

  if (grid.kind === "hex") {
    const rX = stepX / Math.sqrt(3);
    const rY = stepY / Math.sqrt(3);
    const dx = rX * 1.5;
    const dy = rY * Math.sqrt(3);
    for (let col = -1; col * dx < width + rX; col++) {
      for (let row = -1; row * dy < height + rY; row++) {
        const cx = col * dx;
        const cy = row * dy + (col % 2 === 0 ? 0 : dy / 2);
        c.beginPath();
        for (let i = 0; i < 6; i++) {
          const a = (Math.PI / 3) * i;
          const px = cx + Math.cos(a) * rX;
          const py = cy + Math.sin(a) * rY;
          if (i === 0) c.moveTo(px, py);
          else c.lineTo(px, py);
        }
        c.closePath();
        c.stroke();
      }
    }
  } else {
    // square or ruler ticks
    c.beginPath();
    for (let x = stepX; x < width; x += stepX) {
      if (grid.kind === "ruler") {
        c.moveTo(x, 0); c.lineTo(x, 14);
        c.moveTo(x, height - 14); c.lineTo(x, height);
      } else {
        c.moveTo(x, 0); c.lineTo(x, height);
      }
    }
    for (let y = stepY; y < height; y += stepY) {
      if (grid.kind === "ruler") {
        c.moveTo(0, y); c.lineTo(14, y);
        c.moveTo(width - 14, y); c.lineTo(width, y);
      } else {
        c.moveTo(0, y); c.lineTo(width, y);
      }
    }
    c.stroke();
  }
  c.restore();
}

function drawScaleCalibrationReference(c, width, height) {
  if (!scaleCalibrationBox) return;
  const physicalSize = snapshot?.config?.physicalSize;
  if (!physicalSize) return;
  const refSize = physicalSize.unit === "in" ? 12 : physicalSize.unit === "cm" ? 30 : 300;
  const rw = unitToBoard(refSize, "x", physicalSize, physicalSize.unit) * width;
  const rh = unitToBoard(refSize, "y", physicalSize, physicalSize.unit) * height;
  const x = (width - rw) / 2;
  const y = (height - rh) / 2;
  c.save();
  c.strokeStyle = "#22d3ee";
  c.lineWidth = 3;
  c.setLineDash([10, 6]);
  c.strokeRect(x, y, rw, rh);
  // Center crosshairs
  c.beginPath();
  c.moveTo(x, height / 2); c.lineTo(x + rw, height / 2);
  c.moveTo(width / 2, y); c.lineTo(width / 2, y + rh);
  c.stroke();
  c.setLineDash([]);
  const tag = `${formatDistance(refSize, physicalSize.unit, 0)} × ${formatDistance(refSize, physicalSize.unit, 0)} SCALE CHECK`;
  drawPillLabel(c, tag, [0.5, 0.5], width, height, { color: "#ecfeff", borderColor: "#22d3ee", smartClamp: false, fontSize: 14 });
  c.restore();
}

function drawStatefulLayerRooms(c, board, width, height, plane, output, masks, pendingLabels) {
  const cfg = snapshot?.config;
  if (!board?.rooms?.length || !cfg) return;
  const visibility = resolveLayerVisibility(cfg.layers ?? [], {
    activePresetId: snapshot.activeLayerPresetId ?? cfg.activeLayerPresetId,
    layerPresets: cfg.layerPresets ?? [],
    overrides: snapshot.layerOverrides,
    surface: output ? "projector" : "dashboard",
    clientRole,
  });
  const physicalSize = cfg.physicalSize ?? null;
  const style = contrastStyle();

  for (const room of board.rooms) {
    const layerId = room.meta?.layerId ?? room.meta?.projectionObject?.layerId;
    const parametric = room.meta?.parametricShape ?? room.meta?.projectionObject?.parametric;
    const states = room.meta?.states ?? room.meta?.projectionObject?.states;
    const hasCustomPlatformVisual = Boolean(layerId || parametric || (Array.isArray(states) && states.length));
    if (!hasCustomPlatformVisual) continue;

    const layerInfo = layerId ? visibility.get(layerId) : null;
    if (layerInfo && !layerInfo.visible) continue;
    const roomPlane = layerInfo?.renderPlane ?? "floor";
    if (roomPlane !== plane) continue;

    const activeStateId = room.meta?.activeStateId ?? room.meta?.projectionObject?.activeStateId ?? states?.[0]?.id;
    const activeState = Array.isArray(states) ? states.find(s => s.id === activeStateId) : null;
    const color = activeState?.color ?? parametric?.color ?? layerInfo?.layer?.color ?? "#38bdf8";
    const strokeColor = activeState?.strokeColor ?? parametric?.strokeColor ?? color;
    const fillOpacity = (activeState?.fillOpacity ?? parametric?.fillOpacity ?? 0.14) * style.fillAlphaScale * (layerInfo?.opacity ?? 1);

    const center = room.polygon?.length
      ? [
        room.polygon.reduce((s, p) => s + p[0], 0) / room.polygon.length,
        room.polygon.reduce((s, p) => s + p[1], 0) / room.polygon.length,
      ]
      : [0.5, 0.5];

    const poly = parametric && physicalSize
      ? generateParametricPolygon(parametric, center, physicalSize, 0)
      : room.polygon;

    c.save();
    drawPolygonPath(c, poly, width, height);
    c.fillStyle = color;
    c.globalAlpha = fillOpacity;
    c.fill();
    c.globalAlpha = (layerInfo?.opacity ?? 1) * 0.92;
    c.strokeStyle = strokeColor;
    c.lineWidth = (parametric?.strokeWidth ?? 2.2) * style.strokeWidthScale;
    if (parametric?.dashed) c.setLineDash([8, 6]);
    c.stroke();

    // If it's a ring (e.g. 40mm objective base + 3" control radius), draw the inner marker circle crisply too.
    if (parametric?.kind === "ring" && parametric.innerRadius > 0 && physicalSize) {
      const innerPoly = generateParametricPolygon({ ...parametric, kind: "circle", radius: parametric.innerRadius }, center, physicalSize, 0);
      drawPolygonPath(c, innerPoly, width, height);
      c.setLineDash([]);
      c.lineWidth = 2.5 * style.strokeWidthScale;
      c.stroke();
    }
    c.restore();

    const label = activeState
      ? `${parametric?.label || room.name} · ${activeState.label}`
      : (parametric?.label || (layerId ? room.name : ""));
    if (label) {
      pendingLabels.push({ text: label, point: center, borderColor: strokeColor });
    }
  }
}

function drawStamp(c, stamp, width, height, masks, pendingLabels) {
  const physicalSize = snapshot?.config?.physicalSize ?? null;
  const style = contrastStyle();
  const color = stamp.color || "#38bdf8";
  const strokeColor = stamp.strokeColor || color;

  c.save();
  if (stamp.kind === "arrow" && stamp.target) {
    const [x1, y1] = [stamp.center[0] * width, stamp.center[1] * height];
    const [x2, y2] = [stamp.target[0] * width, stamp.target[1] * height];
    const angle = Math.atan2(y2 - y1, x2 - x1);
    c.strokeStyle = strokeColor;
    c.fillStyle = strokeColor;
    c.lineWidth = 3.5 * style.strokeWidthScale;
    c.beginPath();
    c.moveTo(x1, y1);
    c.lineTo(x2, y2);
    c.stroke();
    const head = 16;
    c.beginPath();
    c.moveTo(x2, y2);
    c.lineTo(x2 - head * Math.cos(angle - 0.45), y2 - head * Math.sin(angle - 0.45));
    c.lineTo(x2 - head * Math.cos(angle + 0.45), y2 - head * Math.sin(angle + 0.45));
    c.closePath();
    c.fill();
  } else {
    const shapeKind = stamp.kind === "effect" ? "circle" : stamp.kind;
    const poly = generateParametricPolygon({ ...stamp, kind: shapeKind }, stamp.center, physicalSize, stamp.rotationDeg ?? 0);
    if (poly.length >= 3) {
      drawPolygonPath(c, poly, width, height);
      c.fillStyle = color;
      c.globalAlpha = (stamp.fillOpacity ?? 0.18) * style.fillAlphaScale;
      c.fill();
      c.globalAlpha = 0.94;
      c.strokeStyle = strokeColor;
      c.lineWidth = (stamp.strokeWidth ?? 2.5) * style.strokeWidthScale;
      if (stamp.dashed) c.setLineDash([9, 6]);
      c.stroke();

      if (stamp.kind === "ring" && stamp.innerRadius > 0 && physicalSize) {
        const innerPoly = generateParametricPolygon({ ...stamp, kind: "circle", radius: stamp.innerRadius }, stamp.center, physicalSize, 0);
        drawPolygonPath(c, innerPoly, width, height);
        c.setLineDash([]);
        c.stroke();
      }
    }
  }
  c.restore();

  const label = stamp.trackingStatus === "occluded"
    ? `${stamp.label || "Marker"} (Occluded)`
    : stamp.label;
  if (label) {
    pendingLabels.push({ text: label, point: stamp.center, borderColor: strokeColor });
  }
}

function drawRuler(c, ruler, width, height, masks, pendingLabels) {
  const physicalSize = snapshot?.config?.physicalSize ?? null;
  const style = contrastStyle();
  const [x1, y1] = [ruler.start[0] * width, ruler.start[1] * height];
  const [x2, y2] = [ruler.end[0] * width, ruler.end[1] * height];
  const dist = measureBoardDistance(ruler.start, ruler.end, physicalSize, ruler.unit);
  const los = ruler.checkLoS && masks?.losBlockers?.length
    ? check2dLineOfSight(ruler.start, ruler.end, masks.losBlockers)
    : null;

  let lineColor = ruler.color || "#38bdf8";
  if (los && !los.clear) lineColor = "#ef4444";

  c.save();
  c.strokeStyle = lineColor;
  c.lineWidth = 3 * style.strokeWidthScale;
  c.beginPath();
  c.moveTo(x1, y1);
  c.lineTo(x2, y2);
  c.stroke();

  // Endpoints
  c.fillStyle = lineColor;
  for (const [px, py] of [[x1, y1], [x2, y2]]) {
    c.beginPath();
    c.arc(px, py, 5, 0, Math.PI * 2);
    c.fill();
  }

  // Optional range band tick marks along the line (e.g. 6", 12", 18", 24")
  if (physicalSize && dist.distance > 0.01 && Array.isArray(ruler.rangeBands)) {
    const angle = Math.atan2(y2 - y1, x2 - x1);
    const nx = -Math.sin(angle) * 7;
    const ny = Math.cos(angle) * 7;
    c.lineWidth = 2;
    for (const band of ruler.rangeBands) {
      if (band >= dist.distance) break;
      const t = band / dist.distance;
      const bx = x1 + (x2 - x1) * t;
      const by = y1 + (y2 - y1) * t;
      c.beginPath();
      c.moveTo(bx - nx, by - ny);
      c.lineTo(bx + nx, by + ny);
      c.stroke();
    }
  }
  c.restore();

  const mid = [(ruler.start[0] + ruler.end[0]) / 2, (ruler.start[1] + ruler.end[1]) / 2];
  const distText = formatDistance(dist.distance, dist.unit, 1);
  const losTag = los ? (los.clear ? " · LoS CLEAR" : " · LoS BLOCKED") : "";
  const fullLabel = `${ruler.label ? `${ruler.label} · ` : ""}${distText}${losTag}`;
  pendingLabels.push({ text: fullLabel, point: mid, borderColor: lineColor });
}

function drawHighlight(c, hl, width, height, now, pendingLabels) {
  const physicalSize = snapshot?.config?.physicalSize ?? null;
  const pulse = hl.pulse !== false ? (0.65 + 0.35 * Math.sin(now / 260)) : 1;
  c.save();
  c.strokeStyle = hl.color || "#f59e0b";
  c.fillStyle = hl.color || "#f59e0b";
  c.lineWidth = 3.5;

  if (hl.kind === "polygon" && hl.polygon?.length >= 3) {
    drawPolygonPath(c, hl.polygon, width, height);
    c.globalAlpha = 0.2 * pulse;
    c.fill();
    c.globalAlpha = 0.95 * pulse;
    c.stroke();
    if (hl.label) {
      const cx = hl.polygon.reduce((s, p) => s + p[0], 0) / hl.polygon.length;
      const cy = hl.polygon.reduce((s, p) => s + p[1], 0) / hl.polygon.length;
      pendingLabels.push({ text: hl.label, point: [cx, cy], borderColor: hl.color });
    }
  } else if (hl.kind === "arrow" && hl.from && hl.to) {
    const [x1, y1] = [hl.from[0] * width, hl.from[1] * height];
    const [x2, y2] = [hl.to[0] * width, hl.to[1] * height];
    const angle = Math.atan2(y2 - y1, x2 - x1);
    c.globalAlpha = 0.95 * pulse;
    c.lineWidth = 4;
    c.beginPath();
    c.moveTo(x1, y1);
    c.lineTo(x2, y2);
    c.stroke();
    const head = 18;
    c.beginPath();
    c.moveTo(x2, y2);
    c.lineTo(x2 - head * Math.cos(angle - 0.45), y2 - head * Math.sin(angle - 0.45));
    c.lineTo(x2 - head * Math.cos(angle + 0.45), y2 - head * Math.sin(angle + 0.45));
    c.closePath();
    c.fill();
    if (hl.label) {
      pendingLabels.push({ text: hl.label, point: [(hl.from[0] + hl.to[0]) / 2, (hl.from[1] + hl.to[1]) / 2], borderColor: hl.color });
    }
  } else if (hl.center) {
    const poly = generateParametricPolygon({ kind: "circle", radius: hl.radius ?? 2, unit: hl.unit ?? "in" }, hl.center, physicalSize, 0);
    drawPolygonPath(c, poly, width, height);
    c.globalAlpha = (hl.kind === "ring" ? 0.08 : 0.2) * pulse;
    c.fill();
    c.globalAlpha = 0.95 * pulse;
    c.stroke();
    if (hl.label) pendingLabels.push({ text: hl.label, point: hl.center, borderColor: hl.color });
  }
  c.restore();
}

// Punch out 3D projector-occluded regions (from 2.5D terrain shadows AND/OR Structured-Light scan)
// so floor-plane animations/grids/auras NEVER bleed onto 3D building walls or roofs!
function applyProjectorOcclusionMask(targetCtx, width, height, masks, output) {
  const opts = snapshot?.config?.occlusionOptions;
  if (opts && opts.maskFloorBy3dTerrain === false) return;
  const polys = masks?.projectorOcclusionPolygons ?? [];
  const scannedGrid = masks?.scannedMask?.projectorGrid;
  if (!polys.length && !scannedGrid?.cells?.length) return;

  targetCtx.save();
  // On projector output, punch out occluded pixels to pure black (#000000); on dashboard preview,
  // darken gently only if shadow preview is turned on so the operator still sees the full table.
  if (output) {
    targetCtx.globalCompositeOperation = "destination-out";
    targetCtx.fillStyle = "#000000";
  } else if (opts?.showShadowsOnDashboard) {
    targetCtx.fillStyle = "rgba(15, 23, 42, 0.45)";
  } else {
    targetCtx.restore();
    return;
  }

  for (const poly of polys) {
    drawPolygonPath(targetCtx, poly, width, height);
    targetCtx.fill();
  }
  if (scannedGrid?.cells?.length && scannedGrid.cols > 0 && scannedGrid.rows > 0) {
    const cw = width / scannedGrid.cols;
    const ch = height / scannedGrid.rows;
    for (let i = 0; i < scannedGrid.cells.length; i++) {
      if (!scannedGrid.cells[i]) continue;
      const col = i % scannedGrid.cols;
      const row = Math.floor(i / scannedGrid.cols);
      targetCtx.fillRect(col * cw, row * ch, cw + 0.5, ch + 0.5);
    }
  }
  targetCtx.restore();
}

function drawCameraBlindSpotsPreview(c, width, height, masks) {
  if (!snapshot?.config?.occlusionOptions?.showBlindSpotsOnDashboard) return;
  const polys = masks?.cameraBlindSpotPolygons ?? [];
  const scanned = masks?.scannedMask?.cameraBlindSpotGrid;
  if (!polys.length && !scanned?.cells?.length) return;
  c.save();
  c.fillStyle = "rgba(245, 158, 11, 0.16)";
  c.strokeStyle = "rgba(245, 158, 11, 0.55)";
  c.setLineDash([5, 5]);
  c.lineWidth = 1.4;
  for (const poly of polys) {
    drawPolygonPath(c, poly, width, height);
    c.fill();
    c.stroke();
  }
  if (scanned?.cells?.length && scanned.cols > 0 && scanned.rows > 0) {
    const cw = width / scanned.cols;
    const ch = height / scanned.rows;
    for (let i = 0; i < scanned.cells.length; i++) {
      if (!scanned.cells[i]) continue;
      const col = i % scanned.cols;
      const row = Math.floor(i / scanned.cols);
      c.fillRect(col * cw, row * ch, cw, ch);
    }
  }
  c.restore();
}

// Clip all rendered floor/surface/overlay content strictly to the calibrated non-rectangular table contour
// on projector output so zero light spills off round, oval, or polygonal tables onto the floor.
function applyTableShapeMaskAndGuide(c, width, height, output) {
  const tableShape = snapshot?.config?.surface?.tableShape;
  if (!tableShape || tableShape.fitMode !== "table-shape") return;
  const contour = tableShape.contour;
  if (!Array.isArray(contour) || contour.length < 3) return;

  if (output) {
    c.save();
    c.globalCompositeOperation = "destination-in";
    c.fillStyle = "#ffffff";
    drawPolygonPath(c, contour, width, height);
    c.fill();
    c.restore();
    return;
  }

  // Dashboard guide: crisp subtle dashed rim showing the exact calibrated table edge.
  c.save();
  drawPolygonPath(c, contour, width, height);
  c.strokeStyle = "rgba(50, 211, 163, 0.72)";
  c.lineWidth = 2;
  c.setLineDash([8, 6]);
  c.stroke();
  c.restore();
}

function drawTableCalibrationPreview(c, board, width, height, output) {
  if (!calibrationPreview || !board || calibrationPreview.boardId !== board.id) return;
  const ts = calibrationPreview.tableShape;
  if (!ts) return;
  const isCustomContour = ts.fitMode === "table-shape" && Array.isArray(ts.contour) && ts.contour.length >= 3;
  const contour = isCustomContour
    ? ts.contour
    : [[0.004, 0.004], [0.996, 0.004], [0.996, 0.996], [0.004, 0.996]];

  c.save();
  // Subtle interior alignment crosshairs & quarter grid clipped to the candidate table boundary
  drawPolygonPath(c, contour, width, height);
  c.clip();
  c.strokeStyle = "rgba(50, 211, 163, 0.28)";
  c.lineWidth = 1.5;
  c.beginPath();
  for (const t of [0.25, 0.5, 0.75]) {
    c.moveTo(width * t, 0);
    c.lineTo(width * t, height);
    c.moveTo(0, height * t);
    c.lineTo(width, height * t);
  }
  c.stroke();
  c.restore();

  // Bright crisp projected table rim
  c.save();
  drawPolygonPath(c, contour, width, height);
  c.strokeStyle = "#32d3a3";
  c.lineWidth = Math.max(3, Math.min(width, height) * 0.0045);
  c.lineJoin = "round";
  c.stroke();
  c.restore();

  const kindLabel = (ts.detectedKind || "table").replace(/-/g, " ").toUpperCase();
  const modeTag = ts.fitMode === "rectangle" ? "RECTANGULAR FIT" : `${kindLabel} · TABLE SHAPE`;
  drawPillLabel(c, modeTag, [0.5, 0.5], width, height, {
    color: "#ecfdf5",
    borderColor: "#32d3a3",
    smartClamp: false,
    fontSize: 15,
  });

  if (output && isCustomContour) {
    c.save();
    c.globalCompositeOperation = "destination-in";
    c.fillStyle = "#ffffff";
    drawPolygonPath(c, contour, width, height);
    c.fill();
    c.restore();
  }
}

// Main draw hook invoked by runtime-draw-loop.js after room/inside animations have been painted.
// Note: When projectorOcclusionMask is active on projector output, we ALSO punch out occluded
// regions from the main floor canvas (`c`) so even MP4/coded room & inside animations never bleed
// onto 3D building walls or roofs!
function drawBoardPlatformOverlays(c, board, { width, height, now = performance.now(), output = false } = {}) {
  if (!board || !width || !height) return;
  if (calibrationPreview && calibrationPreview.boardId === board.id && calibrationPreview.tableShape) {
    drawTableCalibrationPreview(c, board, width, height, output);
    return;
  }
  if (!snapshot || snapshot.boardId !== board.id) return;

  const masks = getOcclusionMasks();
  const smartClamp = snapshot.config?.occlusionOptions?.smartLabelClamping !== false;
  const pendingLabels = [];

  // 1. Floor-plane platform content (drawn onto main canvas before projector occlusion clip)
  drawGridOverlay(c, width, height, output);
  drawStatefulLayerRooms(c, board, width, height, "floor", output, masks, pendingLabels);

  for (const stamp of snapshot.stamps ?? []) {
    if ((stamp.renderPlane ?? "floor") === "floor") {
      drawStamp(c, stamp, width, height, masks, pendingLabels);
    }
  }
  for (const hl of snapshot.highlights ?? []) {
    if ((hl.renderPlane ?? "floor") === "floor") {
      drawHighlight(c, hl, width, height, now, pendingLabels);
    }
  }
  for (const ruler of [...(snapshot.rulers ?? []), ...(previewRuler ? [previewRuler] : [])]) {
    drawRuler(c, ruler, width, height, masks, pendingLabels);
  }

  // 2. Apply 3D Projector Occlusion Mask to ALL floor content (animations + tactical overlays!)
  applyProjectorOcclusionMask(c, width, height, masks, output);

  // 3. Surface-plane content (intentionally rendered ON TOP of 3D roofs/elevated terrain, unmasked!)
  drawStatefulLayerRooms(c, board, width, height, "surface", output, masks, pendingLabels);
  for (const stamp of snapshot.stamps ?? []) {
    if (stamp.renderPlane === "surface" || stamp.renderPlane === "overlay") {
      drawStamp(c, stamp, width, height, masks, pendingLabels);
    }
  }
  for (const hl of snapshot.highlights ?? []) {
    if (hl.renderPlane === "surface" || hl.renderPlane === "overlay") {
      drawHighlight(c, hl, width, height, now, pendingLabels);
    }
  }

  // 4. Smart-clamped Labels (automatically shift out of projector shadows to nearest lit floor!)
  for (const lbl of pendingLabels) {
    drawPillLabel(c, lbl.text, lbl.point, width, height, {
      borderColor: lbl.borderColor,
      masks: output ? masks : null,
      smartClamp: output && smartClamp,
    });
  }

  // 5. Scale Calibration reference box & Dashboard-only Blind-Spot visualization
  drawScaleCalibrationReference(c, width, height);
  if (!output) {
    drawCameraBlindSpotsPreview(c, width, height, masks);
  }

  // 6. Calibrated Table Shape Mask (clips /output/ cleanly to round/oval/polygonal table edge!)
  applyTableShapeMaskAndGuide(c, width, height, output);
}

const api = {
  setSnapshot(next) {
    snapshot = next ?? null;
  },
  getSnapshot() {
    return snapshot;
  },
  setClientRole(roleId) {
    if (typeof roleId === "string" && roleId.trim()) clientRole = roleId.trim();
  },
  setPreviewRuler(ruler) {
    previewRuler = ruler ?? null;
  },
  setScaleCalibrationBox(enabled) {
    scaleCalibrationBox = Boolean(enabled);
  },
  setCalibrationPreview(next) {
    calibrationPreview = next && typeof next === "object" ? next : null;
  },
  isPointShadowed(point) {
    return isPointInProjectorShadow(point, getOcclusionMasks());
  },
  drawBoardPlatformOverlays,
};

if (typeof window !== "undefined") {
  window.TT_BEAMER_PLATFORM_OVERLAY = api;
}

export default api;
export { drawBoardPlatformOverlays };
