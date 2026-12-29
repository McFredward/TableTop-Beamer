import {
  DOT_BITS, projectorDots, PROJECTOR_BOUNDARY_DOTS, PROJECTOR_BEAM_BORDER_PATH,
  registerBoard, registerProjector, registerProjectorPlane, localContrast,
  detectDots, matchProjectorBoundaryDots, measureBeamBorderLine, refineRegisteredProjectorWithBoundary,
  measureGrid, refineProjectionGrid, normalizeGrid,
  gridPoint, distance,
} from "./calibration-math.js";
import {
  shouldUseTableCalibration,
  detectTableContourFromFrame,
  fitTableCalibrationGeometry,
  refineTableProjectionGrid,
  rectifyTableSnapshotToDataUrl,
  computeTablePhysicalSizeFromRigScale,
  deriveRigScaleFromBarMeasurement,
  deriveRigScaleFromTableSize,
} from "./table-calibration.js";
import { refineRoomOutlines } from "./calibration-room-outlines.js";
import { refineBoardPerimeter } from "./calibration-board-perimeter.js";
import { measureObjectOutline, measureObjectProjection, refineObjectProjection } from "./calibration-object-outlines.js";
import { edgeContacts, printedIndicators } from "./calibration-targets.js";

import { loadOpenCV, readImage } from "./calibration-images.js";
import { createProjectionObjectFinder, projectionObjectSearchRegion } from "../vision/projection-object-vision.js";
import { boardPointAtProjection, cameraPointOnProjector, isProjectionObjectPoint,
  placeProjectionObjectPose, validProjectionObjectCorners } from "../../lib/domain/projection-objects.js";

async function jsonRequest(path, body, signal, timeoutMs = 15000) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const response = await fetch(path, {
    cache: "no-store", signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    ...(body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (response.status === 204) return null;
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Calibration request failed.");
  return result;
}

async function capture(id, pattern, signal, keepColor = false, maxWidth, targetSize = null) {
  const { step } = await jsonRequest("/api/calibration", { action: "pattern", id, ...pattern }, signal);
  const timeout = AbortSignal.timeout(16000);
  const combined = AbortSignal.any([signal, timeout]);
  while (!combined.aborted) {
    let response;
    try {
      response = await fetch("/api/calibration?" + new URLSearchParams({ id, step }), {
        cache: "no-store", signal: combined,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      if (timeout.aborted || err?.name === "TimeoutError") break;
      throw err;
    }
    if (response.status === 200) {
      const blob = await response.blob();
      return {
        gray: await readImage(blob, keepColor, maxWidth, targetSize),
        size: { width: Number(response.headers.get("X-Projector-Width")), height: Number(response.headers.get("X-Projector-Height")) },
      };
    }
    if (response.status !== 204) {
      const { error } = await response.json();
      throw new Error(error || "Camera measurement failed.");
    }
    await new Promise(resolve => setTimeout(resolve, 220));
  }
  if (signal?.aborted) signal.throwIfAborted();
  throw new Error("The projector did not confirm a fresh camera image. Keep its Output window in the foreground.");
}

async function calibrateProjectionObjects(cv, rooms, unlit, native, grid, projector, boardAspect, id, progress, signal, boardRegistration = null) {
  if (!rooms.some(room => room.meta?.projectionObject?.camera?.artwork)) return [];
  progress("Locating movable objects in the camera image…");
  const finder = await createProjectionObjectFinder(cv, rooms, signal);
  try {
    const { gray, size } = unlit;
    const searchRegions = new Map();
    for (const room of rooms) {
      const region = projectionObjectSearchRegion(room, boardRegistration, gray.width, gray.height);
      if (region) searchRegions.set(room.id, region);
    }
    const normalize = point => ({ x: point.x / size.width, y: point.y / size.height });
    const inCameraPixels = ([x, y]) => ({ x: x * gray.width, y: y * gray.height });
    const project = (x, y) => normalize(gridPoint(grid, x, y));
    const projectCamera = ({ x, y }) => {
      const measured = projector.surface && cameraPointOnProjector(projector.surface, [x / gray.width, y / gray.height]);
      return measured ? { x: measured[0] * size.width, y: measured[1] * size.height }
        : projector.cameraToProjector({ x, y });
    };
    const candidates = [];
    for (const { roomId, cameraCenter, cameraCorners } of finder.read(gray, { searchRegions })) {
      const room = rooms.find(room => room.id === roomId);
      const { space } = room.meta.projectionObject;
      const outlineCorners = measureObjectOutline(cv, gray, room.polygon, cameraCorners);
      const cameraContour = placeProjectionObjectPose(room.polygon, { corners: outlineCorners });
      const contour = cameraContour.map(inCameraPixels);
      const measurement = await measureObjectProjection(cv, {
        toProjector: projectCamera, size, contour,
        async captureDots(points, pass) {
          progress(`Measuring movable object edges · ${room.name || roomId} · pass ${pass}`);
          const photo = await capture(id, { points }, signal, false, 1920, { width: gray.width, height: gray.height });
          return detectDots(cv, gray, photo.gray, undefined, { threshold: 15, unweighted: true });
        },
      });
      const scale = native.width / gray.width;
      const path = await refineObjectProjection({
        contour: contour.map(({ x, y }) => ({ x: x * scale, y: y * scale })),
        size, dark: native, scale,
        project: ({ x, y }) => measurement({ x: x / scale, y: y / scale }),
        async captureOutline(path, pass) {
          progress(`Fine alignment of movable object edges · ${room.name || roomId} · pass ${pass}`);
          return (await capture(id, { paths: [path] }, signal, false, 4096, { width: native.width, height: native.height })).gray;
        },
      });
      if (!path) continue;
      const fromProjection = ({ x, y }) => {
        return space === "board" ? boardPointAtProjection(project, [x, y]) : [x, y];
      };
      const fromCamera = (point, map = measurement) => fromProjection(normalize(map(inCameraPixels(point))));
      const center = fromCamera(cameraCenter);
      const corners = outlineCorners.map(point => fromCamera(point));
      const trackingCorners = cameraCorners.map(point => fromCamera(point, projectCamera));
      if (!isProjectionObjectPoint(center, space) || !validProjectionObjectCorners(corners, space)) continue;
      const aspect = space === "board" ? boardAspect : size.width / size.height;
      const outline = path.map(fromProjection);
      candidates.push({ roomId, center, corners, aspect, cameraCorners, trackingCorners, outline });
    }
    if (!candidates.length) return [];
    // At the cut edge the bright outline may hide artwork features. Compare
    // against another dark frame before accepting anything that could move.
    const readings = finder.read((await capture(id, { points: [] }, signal)).gray, { searchRegions });
    return candidates.filter(item => readings.some(other => other.roomId === item.roomId &&
      item.cameraCorners.every(([x, y], i) => Math.hypot(x - other.cameraCorners[i][0], y - other.cameraCorners[i][1]) < 0.012)))
      .map(({ cameraCorners, ...item }) => item);
  } finally { finder.delete(); }
}

const TABLE_SHAPE_LABELS = Object.freeze({
  rectangle: "Rectangle",
  "rounded-rectangle": "Rounded rectangle",
  oval: "Oval",
  circle: "Round",
  polygon: "Custom polygon",
  unknown: "Table",
});

const TABLE_SCALE_BAR_SPAN = 0.30;

function formatTableCalibrationStatus(result) {
  const shapeLabel = TABLE_SHAPE_LABELS[result.tableShape?.detectedKind] || "Table";
  const ratio = result.tableShape?.aspectRatio ? ` (${result.tableShape.aspectRatio.toFixed(2)}:1)` : "";
  const modeLabel = result.tableShape?.fitMode === "rectangle" ? "Force rectangular" : "Adapt to table shape";
  const dots = result.verified
    ? ` · ${result.verified} points checked · ${result.error.toFixed(1)} px at P90`
    : ` · ${result.planePoints ?? 0} plane points measured`;
  const edges = result.perimeter
    ? ` · ${result.perimeter.sides}/4 table edges refined · ${result.perimeter.error.toFixed(1)} px at P90`
    : "";
  const clippedSides = result.clippedEdges
    ? Object.entries(result.clippedEdges).filter(([, v]) => v).map(([k]) => k)
    : [];
  const clipped = result.clippedToProjector
    ? (clippedSides.length
      ? ` · Note: ${clippedSides.join("/")} table edge extends past projector beam (100% reach used — aim projector slightly further if you want full edge coverage)`
      : " · trimmed to projector beam limit")
    : "";
  return `Preview on Output · ${shapeLabel}${ratio} · Mode: ${modeLabel}${dots}${edges}${clipped}.`;
}

function buildInitialTablePhysicalSize(board, aspectRatio) {
  const prev = board?.platform?.physicalSize;
  const unit = prev?.unit === "cm" ? "cm" : "in";
  const width = Number(prev?.width) >= 4 ? Number(prev.width) : (unit === "cm" ? 112 : 44);
  const ratio = aspectRatio > 0.2 ? aspectRatio : 1.5;
  const height = Number(Math.max(4, width / ratio).toFixed(1));
  return { width: Number(width.toFixed(1)), height, unit };
}

async function runTableCalibration(cv, board, session, signal, progress) {
  const initialFitMode = board?.platform?.surface?.tableShape?.fitMode === "rectangle"
    ? "rectangle"
    : "table-shape";

  progress("Capturing the table surface in the camera image…");
  const unlit = await capture(session.id, { points: [] }, signal, true);
  // Lock frame dimensions to `unlit` so live-FPS -> high-res transitions on the Pi
  // NEVER cause "Camera size changed during calibration." mid-run!
  const lockedSize = { width: unlit.gray.width, height: unlit.gray.height };
  const dark = localContrast(cv, unlit.gray);
  const lit = localContrast(cv, (await capture(session.id, { points: projectorDots }, signal, false, 1920, lockedSize)).gray);
  const bits = [];
  for (let bit = 0; bit < DOT_BITS; bit++) {
    progress(`Measuring the table & projector · pattern ${bit + 1} of ${DOT_BITS}`);
    const pattern = projectorDots.filter(dot => dot.id & (1 << bit));
    bits.push(localContrast(cv, (await capture(session.id, { points: pattern }, signal, false, 1920, lockedSize)).gray));
  }

  let registeredProjector = registerProjectorPlane(cv, dark, lit, bits, unlit.size);

  // Measure the physical projector boundaries directly via two dedicated low-AE test patterns:
  // 1) 28 perimeter anchor dots at 1.4% inset along all 4 projector edges
  // 2) A crisp 4-edge beam border line right at 0.2%..99.8% of the projector framebuffer
  // This replaces interior-to-border extrapolation with direct measured ground truth on the table!
  let beamBorderInfo = null;
  try {
    progress("Measuring projector beam boundaries on the table…");
    const boundaryPoints = PROJECTOR_BOUNDARY_DOTS.map(({ x, y }) => ({ x, y }));
    const boundaryFrame = (await capture(session.id, { points: boundaryPoints }, signal, false, 1920, lockedSize)).gray;
    const detectedBoundary = detectDots(cv, dark, localContrast(cv, boundaryFrame));
    const boundaryDotPairs = matchProjectorBoundaryDots(detectedBoundary, registeredProjector, unlit.size, lockedSize);

    progress("Verifying full projector frame border…");
    const borderFrame = (await capture(session.id, { paths: [PROJECTOR_BEAM_BORDER_PATH] }, signal, false, 1920, lockedSize)).gray;
    const borderMeasured = measureBeamBorderLine(unlit.gray, borderFrame, registeredProjector, unlit.size);
    beamBorderInfo = borderMeasured.edges;

    const allBoundaryPairs = [...boundaryDotPairs, ...borderMeasured.pairs];
    if (allBoundaryPairs.length >= 2) {
      registeredProjector = refineRegisteredProjectorWithBoundary(
        registeredProjector,
        allBoundaryPairs,
        lockedSize.width,
        lockedSize.height,
        unlit.size,
      );
    }
    console.info("[auto-calibration] beam boundary test:", {
      boundaryDots: boundaryDotPairs.length,
      borderLinePts: borderMeasured.pairs.length,
      borderSides: Object.fromEntries(
        Object.entries(borderMeasured.edges).map(([k, v]) => [k, v ? { count: v.count, medOffPx: v.medianOffsetPx } : null]),
      ),
      lens: {
        k1: Number((registeredProjector.lensK1 ?? 0).toFixed(4)),
        k2: Number((registeredProjector.lensK2 ?? 0).toFixed(4)),
        cx0: Number((registeredProjector.lensCenter?.x ?? 0.5).toFixed(3)),
        cy0: Number((registeredProjector.lensCenter?.y ?? 0.5).toFixed(3)),
      },
    });
  } catch (error) {
    signal.throwIfAborted();
    console.warn("[auto-calibration] Projector beam-boundary test pattern skipped:", error?.message || error);
  }

  progress("Detecting table boundary and shape…");
  const projectorQuadInCam = [
    { x: 0, y: 0 },
    { x: unlit.size.width, y: 0 },
    { x: unlit.size.width, y: unlit.size.height },
    { x: 0, y: unlit.size.height },
  ].map(pt => registeredProjector.projectorToCamera(pt));
  const detected = detectTableContourFromFrame(unlit.gray, {
    inlierCamPoints: registeredProjector.inlierCamPoints,
    projectorQuadInCam,
  });

  const buildVariant = (mode) => {
    const fitted = fitTableCalibrationGeometry({
      cameraContour: detected.contour,
      cameraToProjector: registeredProjector.cameraToProjector,
      projectorToCamera: registeredProjector.projectorToCamera,
      projectorSize: unlit.size,
      fitMode: mode,
      frame: unlit.gray,
    });
    const grid = normalizeGrid(fitted.initialGrid, unlit.size);
    const rectified = rectifyTableSnapshotToDataUrl(unlit.gray, fitted.boardMapper, fitted.tableShape);
    return { fitted, grid, rectified };
  };

  const primary = buildVariant(initialFitMode);
  const nearTable = point => primary.fitted.boardMapper.contains(point, 8);
  const refined = await refineTableProjectionGrid({
    boardMapper: primary.fitted.boardMapper,
    initial: primary.fitted.initialGrid,
    projector: registeredProjector,
    size: unlit.size,
    async verify(probes, { level, pass, index, groups }) {
      progress(`Refining the ${level} × ${level} table grid · pass ${pass} · pattern ${index + 1} of ${groups}`);
      const points = probes.map(({ projector }) => ({
        x: projector.x / unlit.size.width,
        y: projector.y / unlit.size.height,
      }));
      const photo = await capture(session.id, { points }, signal, false, 1920, lockedSize);
      const dots = detectDots(cv, dark, localContrast(cv, photo.gray), nearTable);
      return measureGrid(probes, dots, registeredProjector);
    },
  });
  signal.throwIfAborted();

  let finalGridPx = refined.grid;
  let finalTableShape = primary.fitted.tableShape;
  let finalRectified = primary.rectified;
  let perimeterSummary = null;

  // Closed-loop 4K physical perimeter refinement (matching printed board-game edge accuracy!):
  // Projects bright measurement guides slightly inside each of the 4 physical table edges and walks
  // the 9x9 boundary directly onto the sub-pixel physical table lip over up to 5 feedback passes.
  if (primary.fitted.detectedKind === "rectangle" && !primary.fitted.massivelyClipped) {
    try {
      progress("Reading the physical table edges and corners at full camera resolution…");
      const native = (await capture(session.id, { points: [] }, signal, true, 4096)).gray;
      const nativeSize = { width: native.width, height: native.height };
      signal.throwIfAborted();
      const gridCameraMapper = {
        at(source) {
          return registeredProjector.projectorToCamera(gridPoint(finalGridPx, source.x, source.y));
        },
      };
      const rim = await refineBoardPerimeter({
        grid: finalGridPx,
        board: gridCameraMapper,
        projector: registeredProjector,
        size: unlit.size,
        dark: native,
        scale: native.width / unlit.gray.width,
        searchPx: 26,
        maxStepPx: 12,
        maxPasses: 6,
        clampToBounds: true,
        edgeInsetPx: 0,
        allowPartialSides: true,
        async capture(path, pass) {
          progress(`Fine alignment of the table edges and corners · pass ${pass}`);
          return (await capture(session.id, { paths: [path] }, signal, false, 4096, nativeSize)).gray;
        },
      });
      signal.throwIfAborted();
      if (rim?.grid) {
        normalizeGrid(rim.grid, unlit.size);
        finalGridPx = rim.grid;
        perimeterSummary = rim.perimeter ?? null;
        // Recompute exact table aspect ratio & dashboard snapshot directly from the rim-refined 9x9 mesh!
        const rows = finalGridPx.points.length;
        const cols = finalGridPx.points[0].length;
        const gTL = finalGridPx.points[0][0];
        const gTR = finalGridPx.points[0][cols - 1];
        const gBL = finalGridPx.points[rows - 1][0];
        const gBR = finalGridPx.points[rows - 1][cols - 1];
        const refinedAspect = ((distance(gTL, gTR) + distance(gBL, gBR)) * 0.5)
          / Math.max(1e-6, (distance(gTL, gBL) + distance(gTR, gBR)) * 0.5);
        if (Number.isFinite(refinedAspect) && refinedAspect > 0.25 && refinedAspect < 4.5) {
          finalTableShape = { ...finalTableShape, aspectRatio: Number(refinedAspect.toFixed(4)) };
        }
        const finalMapper = {
          at(source) {
            return registeredProjector.projectorToCamera(gridPoint(finalGridPx, source.x, source.y));
          },
        };
        finalRectified = rectifyTableSnapshotToDataUrl(unlit.gray, finalMapper, finalTableShape) ?? finalRectified;
      }
    } catch (error) {
      signal.throwIfAborted();
      console.warn("[auto-calibration] Table perimeter refinement skipped:", error?.message || error);
    }
  }

  const refinedGrid = normalizeGrid(finalGridPx, unlit.size);
  const gridRows = finalGridPx.points.length;
  const gridCols = finalGridPx.points[0].length;
  const finalClippedEdges = {
    top: finalGridPx.points[0].some(pt => pt.y <= 0.75),
    bottom: finalGridPx.points[gridRows - 1].some(pt => pt.y >= unlit.size.height - 0.75),
    left: finalGridPx.points.some(row => row[0].x <= 0.75),
    right: finalGridPx.points.some(row => row[gridCols - 1].x >= unlit.size.width - 0.75),
  };
  const finalClippedToProjector = Object.values(finalClippedEdges).some(Boolean);
  let savedGlobalRigScale = null;
  try {
    const rs = await jsonRequest("/api/platform/rig-scale", null, signal);
    if (rs?.rigScale && Number(rs.rigScale.projectorWidthIn) > 0) {
      savedGlobalRigScale = rs.rigScale;
    }
  } catch {
    // Non-fatal: fall back to wizard first-time scale calibration step.
  }

  const preferredUnit = board?.platform?.physicalSize?.unit === "cm"
    ? "cm"
    : (savedGlobalRigScale?.unit === "cm" ? "cm" : "in");
  const autoSized = savedGlobalRigScale
    ? computeTablePhysicalSizeFromRigScale(refinedGrid, savedGlobalRigScale, preferredUnit)
    : null;
  const initialPhysicalSize = autoSized ?? buildInitialTablePhysicalSize(board, finalTableShape?.aspectRatio);
  const initialDerived = savedGlobalRigScale
    ? savedGlobalRigScale
    : deriveRigScaleFromTableSize(refinedGrid, {
      width: initialPhysicalSize.width,
      height: initialPhysicalSize.height,
      unit: initialPhysicalSize.unit,
      projectorSize: unlit.size,
    })?.rigScale ?? null;

  const baseResult = {
    isTableCalibration: true,
    grid: refinedGrid,
    projectorSize: unlit.size,
    surface: registeredProjector.surface,
    objectPlacements: [],
    defaults: [],
    tableShape: finalTableShape,
    rectified: finalRectified,
    clippedToProjector: finalClippedToProjector,
    clippedEdges: finalClippedEdges,
    boundaryAnchors: registeredProjector.boundaryCount ?? 0,
    planePoints: registeredProjector.count,
    verified: refined.matches.length,
    error: refined.error,
    perimeter: perimeterSummary,
    barSpan: TABLE_SCALE_BAR_SPAN,
    hasSavedGlobalScale: Boolean(savedGlobalRigScale),
    savedGlobalRigScale,
    pendingRigScale: initialDerived,
    physicalSize: initialPhysicalSize,
    rebuildForMode(nextMode) {
      const mode = nextMode === "rectangle" ? "rectangle" : "table-shape";
      if (mode === initialFitMode) {
        const autoModeSize = savedGlobalRigScale
          ? computeTablePhysicalSizeFromRigScale(refinedGrid, savedGlobalRigScale, preferredUnit)
          : null;
        return {
          ...baseResult,
          grid: refinedGrid,
          tableShape: finalTableShape,
          rectified: finalRectified,
          clippedToProjector: finalClippedToProjector,
          clippedEdges: finalClippedEdges,
          verified: refined.matches.length,
          error: refined.error,
          perimeter: perimeterSummary,
          ...(autoModeSize ? { physicalSize: autoModeSize } : {}),
        };
      }
      const alt = buildVariant(mode);
      const autoAltSize = savedGlobalRigScale
        ? computeTablePhysicalSizeFromRigScale(alt.grid, savedGlobalRigScale, preferredUnit)
        : null;
      return {
        ...baseResult,
        grid: alt.grid,
        tableShape: alt.fitted.tableShape,
        rectified: alt.rectified,
        clippedToProjector: alt.fitted.clippedToProjector,
        clippedEdges: alt.fitted.clippedEdges ?? null,
        verified: 0,
        error: 0,
        perimeter: null,
        ...(autoAltSize ? { physicalSize: autoAltSize } : {}),
      };
    },
  };
  return baseResult;
}

async function runCalibration(session, signal, progress) {
  signal.throwIfAborted();
  progress("Loading the board and calibration tools…");
  const [{ cv }, catalog] = await Promise.all([loadOpenCV(), jsonRequest("/api/boards", null, signal)]);
  signal.throwIfAborted();
  const board = catalog.boards.find(board => board.boardId === session.boardId);
  if (shouldUseTableCalibration(board)) {
    return runTableCalibration(cv, board, session, signal, progress);
  }
  const referenceSrc = board?.metadata?.calibrationImageSrc ?? board?.metadata?.imageSrc;
  if (!referenceSrc) throw new Error("The selected board needs a reference image.");
  const url = new URL(referenceSrc, location.origin);
  if (url.origin !== location.origin) throw new Error("Import the board reference image into TT-Beamer first.");
  const image = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]) });
  if (!image.ok) throw new Error("The selected board's reference image is unavailable.");
  const reference = await readImage(await image.blob(), true);
  const catalogRooms = board.roomCatalog ?? [];
  const rooms = catalogRooms.filter(room => !room.meta?.projectionObject);
  const measureSurface = catalogRooms.some(room => room.meta?.projectionObject);

  progress("Finding the printed board in the camera image…");
  const unlit = await capture(session.id, { points: [] }, signal, true);
  const lockedSize = { width: unlit.gray.width, height: unlit.gray.height };
  const registeredBoard = registerBoard(cv, reference, unlit.gray, edgeContacts(rooms), { fitPerimeter: true });
  const nearBoard = point => registeredBoard.contains(point, 6);
  const indicators = printedIndicators(rooms, registeredBoard, reference, unlit.gray);
  const dark = localContrast(cv, unlit.gray);
  const lit = localContrast(cv, (await capture(session.id, { points: projectorDots }, signal, false, 1920, lockedSize)).gray);
  const bits = [];
  for (let bit = 0; bit < DOT_BITS; bit++) {
    progress(`Measuring the projector · pattern ${bit + 1} of ${DOT_BITS}`);
    const pattern = projectorDots.filter(dot => dot.id & (1 << bit));
    bits.push(localContrast(cv, (await capture(session.id, { points: pattern }, signal, false, 1920, lockedSize)).gray));
  }

  const registeredProjector = registerProjector(cv, registeredBoard, dark, lit, bits, unlit.size, { measureSurface });
  const measured = await refineProjectionGrid({
    board: registeredBoard,
    projector: registeredProjector,
    size: unlit.size,
    rooms,
    async verify(probes, { level, pass, index, groups }) {
      progress(`Refining the ${level} × ${level} grid · pass ${pass} · pattern ${index + 1} of ${groups}`);
      const points = probes.map(({ projector }) => ({
        x: projector.x / unlit.size.width, y: projector.y / unlit.size.height,
      }));
      const photo = await capture(session.id, { points }, signal, false, 1920, lockedSize);
      const dots = detectDots(cv, dark, localContrast(cv, photo.gray), nearBoard);
      return measureGrid(probes, dots, registeredProjector);
    },
  });
  const refined = await refineRoomOutlines({
    measured, board: registeredBoard, projector: registeredProjector, reference, dark: unlit.gray,
    rooms, indicators, includePerimeter: true, size: unlit.size,
    async capture(paths, pass) {
      progress(pass === 1 ? "Checking projected room outlines and board edges…"
        : "Verifying the room and board edge correction…");
      return (await capture(session.id, { paths }, signal, false, 1920, lockedSize)).gray;
    },
    async captureIndicators(points) {
      progress("Measuring the small printed indicators…");
      const photo = await capture(session.id, { points }, signal, false, 1920, lockedSize);
      return detectDots(cv, dark, localContrast(cv, photo.gray), nearBoard);
    },
  });
  let rim = refined;
  let native;
  if (registeredBoard.edges === 4 || measureSurface) {
    progress("Reading the physical board edges and corners…");
    native = (await capture(session.id, { points: [] }, signal, true, 4096)).gray;
  }
  const nativeSize = native ? { width: native.width, height: native.height } : null;
  if (registeredBoard.edges === 4) {
    rim = await refineBoardPerimeter({
      grid: refined.grid, board: registeredBoard, projector: registeredProjector, size: unlit.size,
      dark: native, scale: native.width / unlit.gray.width,
      async capture(path, pass) {
        progress(`Fine alignment of the board edges and corners · pass ${pass}`);
        return (await capture(session.id, { paths: [path] }, signal, false, 4096, nativeSize)).gray;
      },
    });
  }
  signal.throwIfAborted();
  const movable = catalogRooms.filter(room => room.meta?.projectionObject?.camera?.artwork);
  let objectPlacements = [];
  if (movable.length) {
    try {
      objectPlacements = await calibrateProjectionObjects(cv, movable, unlit, native, rim.grid,
        registeredProjector, reference.width / reference.height, session.id, progress, signal, registeredBoard);
    } catch (error) {
      signal.throwIfAborted();
      console.warn("[auto-calibration] Could not verify movable objects:", error);
      await capture(session.id, { points: [] }, signal);
    }
  }
  const grid = normalizeGrid(rim.grid, unlit.size);
  const measuredIds = new Set(objectPlacements.map(item => item.roomId));
  const defaults = movable.filter(room => !measuredIds.has(room.id)).map(room => room.name || room.id);
  return { grid, surface: registeredProjector.surface, objectPlacements, defaults,
    error: measured.error, verified: measured.matches.length,
    outline: refined.outline, indicators: refined.indicators, perimeter: rim.perimeter ?? refined.perimeter,
    objects: objectPlacements.length };
}

export function bindAutoCalibration() {
  const dialog = document.getElementById("auto-calibration-dialog");
  const start = document.getElementById("auto-calibration-start");
  const backBtn = document.getElementById("auto-calibration-back");
  const cancel = document.getElementById("auto-calibration-cancel");
  const nextBtn = document.getElementById("auto-calibration-next");
  const accept = document.getElementById("auto-calibration-accept");
  const progress = document.getElementById("auto-calibration-progress");
  const status = document.getElementById("auto-calibration-status");
  const stepPill = document.getElementById("auto-calibration-step-pill");
  const tableModeBar = document.getElementById("auto-calibration-table-mode");
  const modeShapeBtn = document.getElementById("auto-calibration-mode-shape");
  const modeRectBtn = document.getElementById("auto-calibration-mode-rect");
  const globalScaleBanner = document.getElementById("auto-calibration-global-scale-banner");
  const globalScaleTitle = document.getElementById("auto-calibration-global-scale-title");
  const globalScaleDetail = document.getElementById("auto-calibration-global-scale-detail");
  const recalScaleBtn = document.getElementById("auto-calibration-recalibrate-scale");
  const scaleBox = document.getElementById("auto-calibration-scale-box");
  const barLenInput = document.getElementById("auto-calibration-bar-length");
  const scaleUnitSelect = document.getElementById("auto-calibration-scale-unit");
  const tableWidthInput = document.getElementById("auto-calibration-table-width");
  const tableHeightInput = document.getElementById("auto-calibration-table-height");
  const scaleSummaryEl = document.getElementById("auto-calibration-scale-summary");
  const rigSummaryEl = document.getElementById("auto-calibration-rig-summary");
  const saveGlobalCheck = document.getElementById("auto-calibration-save-global");
  let operation;
  let scalePreviewTimer = null;

  function buildScaleCheckPayload(result, spotlight = false) {
    if (!result?.isTableCalibration || !result.physicalSize) return null;
    return {
      barSpan: result.barSpan ?? TABLE_SCALE_BAR_SPAN,
      width: result.physicalSize.width,
      height: result.physicalSize.height,
      unit: result.physicalSize.unit || "in",
      spotlight: Boolean(spotlight),
    };
  }

  function formatDualDims(width, height, unit) {
    if (unit === "cm") {
      return `${width.toFixed(1)} × ${height.toFixed(1)} cm (${(width / 2.54).toFixed(1)}" × ${(height / 2.54).toFixed(1)}")`;
    }
    return `${width.toFixed(1)}" × ${height.toFixed(1)}" (${(width * 2.54).toFixed(1)} × ${(height * 2.54).toFixed(1)} cm)`;
  }

  function updateScaleSummaryText(result) {
    if (!result?.physicalSize) return;
    const { width, height, unit } = result.physicalSize;
    if (scaleSummaryEl) {
      scaleSummaryEl.textContent = `This table: ${formatDualDims(width, height, unit)}`;
    }
    if (rigSummaryEl) {
      const rs = result.pendingRigScale || result.savedGlobalRigScale;
      if (rs && Number(rs.projectorWidthIn) > 0 && Number(rs.projectorHeightIn) > 0) {
        const pw = unit === "cm" ? rs.projectorWidthIn * 2.54 : rs.projectorWidthIn;
        const ph = unit === "cm" ? rs.projectorHeightIn * 2.54 : rs.projectorHeightIn;
        const uSym = unit === "cm" ? " cm" : '"';
        rigSummaryEl.textContent = `Global projector throw: ${pw.toFixed(1)}${uSym} × ${ph.toFixed(1)}${uSym} — auto-applies to all future tables & mats.`;
      } else {
        rigSummaryEl.textContent = "All rulers, move rings, and 9\" screens will use this exact scale.";
      }
    }
  }

  function syncScaleInputsFromResult(result) {
    if (!result?.isTableCalibration || !result?.physicalSize) return;
    const barSpan = result.barSpan ?? TABLE_SCALE_BAR_SPAN;
    const { width, height, unit } = result.physicalSize;
    if (barLenInput) barLenInput.value = (width * barSpan).toFixed(1);
    if (scaleUnitSelect) scaleUnitSelect.value = unit === "cm" ? "cm" : "in";
    if (tableWidthInput) tableWidthInput.value = width.toFixed(1);
    if (tableHeightInput) tableHeightInput.value = height.toFixed(1);
    updateScaleSummaryText(result);
  }

  function syncGlobalScaleBanner(result) {
    if (!globalScaleBanner) return;
    const show = Boolean(result?.isTableCalibration);
    globalScaleBanner.hidden = !show;
    if (!show) return;
    const hasSaved = Boolean(result.hasSavedGlobalScale);
    globalScaleBanner.classList.toggle("is-needed", !hasSaved);
    if (recalScaleBtn) recalScaleBtn.hidden = !hasSaved;
    if (hasSaved && result.physicalSize) {
      if (globalScaleTitle) globalScaleTitle.textContent = "✓ Global projector scale applied automatically";
      if (globalScaleDetail) {
        globalScaleDetail.textContent = `Table size: ${formatDualDims(result.physicalSize.width, result.physicalSize.height, result.physicalSize.unit)}`;
      }
    } else {
      if (globalScaleTitle) globalScaleTitle.textContent = "Next: 1-time global ruler reference";
      if (globalScaleDetail) {
        globalScaleDetail.textContent = "Measure 1 projected cyan bar once so inches match your tape measure on every future table.";
      }
    }
  }

  function pushLiveScalePreview(run, immediate = false) {
    if (!run?.result?.isTableCalibration) return;
    if (!run.isStandaloneScale && !run?.session?.id) return;
    clearTimeout(scalePreviewTimer);
    const send = () => {
      if (operation !== run || run.applying) return;
      const scaleCheck = buildScaleCheckPayload(run.result, run.wizardStep === 2);
      if (!scaleCheck) return;
      if (run.isStandaloneScale) {
        window.TT_BEAMER_PLATFORM_OVERLAY?.setScalePreview?.({ boardId: run.boardId, ...scaleCheck });
        void jsonRequest("/api/platform/rig-scale/preview", {
          boardId: run.boardId,
          scaleCheck,
        }).catch(() => {});
        return;
      }
      void jsonRequest("/api/calibration", {
        action: "preview-scale",
        id: run.session.id,
        scaleCheck,
      }).catch(() => {});
    };
    if (immediate) send();
    else scalePreviewTimer = setTimeout(send, 70);
  }

  function renderTableWizardStep(run) {
    const result = run?.result;
    if (!result?.isTableCalibration) {
      if (stepPill) stepPill.hidden = true;
      if (tableModeBar) tableModeBar.hidden = true;
      if (scaleBox) scaleBox.hidden = true;
      if (backBtn) backBtn.hidden = true;
      if (nextBtn) nextBtn.hidden = true;
      accept.textContent = "Accept";
      return;
    }
    const step = run.wizardStep === 2 ? 2 : 1;
    const needsFirstTimeScale = !result.hasSavedGlobalScale;
    if (step === 1) {
      if (stepPill) {
        stepPill.hidden = false;
        stepPill.textContent = needsFirstTimeScale ? "Step 1 of 2 · Table edges" : "Auto-scale active";
      }
      if (tableModeBar) tableModeBar.hidden = false;
      if (scaleBox) scaleBox.hidden = true;
      if (backBtn) backBtn.hidden = true;
      if (nextBtn) {
        nextBtn.hidden = !needsFirstTimeScale;
        nextBtn.disabled = false;
      }
      accept.hidden = needsFirstTimeScale;
      accept.textContent = "Accept";
      syncTableModeButtons(result);
      syncGlobalScaleBanner(result);
      status.textContent = formatTableCalibrationStatus(result);
    } else {
      if (stepPill) {
        stepPill.hidden = false;
        stepPill.textContent = run.isStandaloneScale ? "Global scale calibration" : "Step 2 of 2 · Global ruler";
      }
      if (tableModeBar) tableModeBar.hidden = true;
      if (scaleBox) scaleBox.hidden = false;
      if (backBtn) {
        backBtn.hidden = Boolean(run.isStandaloneScale);
        backBtn.disabled = false;
      }
      if (nextBtn) nextBtn.hidden = true;
      accept.hidden = false;
      accept.textContent = run.isStandaloneScale
        ? (saveGlobalCheck?.checked !== false ? "Save global scale" : "Apply to this board")
        : (saveGlobalCheck?.checked !== false ? "Save & Accept" : "Accept");
      syncScaleInputsFromResult(result);
      status.textContent = "Measure the projected cyan bar on your table with a real tape measure.";
    }
  }

  nextBtn?.addEventListener("click", () => {
    const run = operation;
    if (!run?.result?.isTableCalibration || run.applying) return;
    run.wizardStep = 2;
    renderTableWizardStep(run);
    pushLiveScalePreview(run, true);
    barLenInput?.focus();
    barLenInput?.select();
  });

  recalScaleBtn?.addEventListener("click", () => {
    const run = operation;
    if (!run?.result?.isTableCalibration || run.applying) return;
    run.wizardStep = 2;
    renderTableWizardStep(run);
    pushLiveScalePreview(run, true);
    barLenInput?.focus();
    barLenInput?.select();
  });

  backBtn?.addEventListener("click", () => {
    const run = operation;
    if (!run?.result?.isTableCalibration || run.applying) return;
    run.wizardStep = 1;
    renderTableWizardStep(run);
    pushLiveScalePreview(run, true);
  });

  saveGlobalCheck?.addEventListener("change", () => {
    const run = operation;
    if (run?.result?.isTableCalibration && run.wizardStep === 2) {
      accept.textContent = run.isStandaloneScale
        ? (saveGlobalCheck.checked ? "Save global scale" : "Apply to this board")
        : (saveGlobalCheck.checked ? "Save & Accept" : "Accept");
    }
  });

  barLenInput?.addEventListener("input", () => {
    const run = operation;
    if (!run?.result?.isTableCalibration) return;
    const barVal = Number(barLenInput.value);
    if (!Number.isFinite(barVal) || barVal < 0.5) return;
    const unit = run.result.physicalSize?.unit === "cm" ? "cm" : "in";
    const derived = deriveRigScaleFromBarMeasurement(run.result.grid, {
      barLength: barVal,
      unit,
      barSpan: run.result.barSpan ?? TABLE_SCALE_BAR_SPAN,
      projectorSize: run.result.projectorSize,
      existingRigScale: run.result.savedGlobalRigScale,
    });
    if (!derived) return;
    run.result.physicalSize = derived.physicalSize;
    run.result.pendingRigScale = derived.rigScale;
    run.result.scaleEditedInWizard = true;
    if (tableWidthInput) tableWidthInput.value = derived.physicalSize.width.toFixed(1);
    if (tableHeightInput) tableHeightInput.value = derived.physicalSize.height.toFixed(1);
    updateScaleSummaryText(run.result);
    pushLiveScalePreview(run);
  });

  tableWidthInput?.addEventListener("input", () => {
    const run = operation;
    if (!run?.result?.isTableCalibration) return;
    const wVal = Number(tableWidthInput.value);
    if (!Number.isFinite(wVal) || wVal < 2) return;
    const unit = run.result.physicalSize?.unit === "cm" ? "cm" : "in";
    const derived = deriveRigScaleFromTableSize(run.result.grid, {
      width: wVal,
      unit,
      projectorSize: run.result.projectorSize,
    });
    if (!derived) return;
    const barSpan = run.result.barSpan ?? TABLE_SCALE_BAR_SPAN;
    run.result.physicalSize = derived.physicalSize;
    run.result.pendingRigScale = derived.rigScale;
    run.result.scaleEditedInWizard = true;
    if (barLenInput) barLenInput.value = (derived.physicalSize.width * barSpan).toFixed(1);
    if (tableHeightInput) tableHeightInput.value = derived.physicalSize.height.toFixed(1);
    updateScaleSummaryText(run.result);
    pushLiveScalePreview(run);
  });

  tableHeightInput?.addEventListener("input", () => {
    const run = operation;
    if (!run?.result?.isTableCalibration) return;
    const hVal = Number(tableHeightInput.value);
    if (!Number.isFinite(hVal) || hVal < 2) return;
    const unit = run.result.physicalSize?.unit === "cm" ? "cm" : "in";
    const derived = deriveRigScaleFromTableSize(run.result.grid, {
      width: run.result.physicalSize?.width ?? 44,
      height: hVal,
      unit,
      projectorSize: run.result.projectorSize,
    });
    if (!derived) return;
    run.result.physicalSize = derived.physicalSize;
    run.result.pendingRigScale = derived.rigScale;
    run.result.scaleEditedInWizard = true;
    updateScaleSummaryText(run.result);
    pushLiveScalePreview(run);
  });

  scaleUnitSelect?.addEventListener("change", () => {
    const run = operation;
    if (!run?.result?.isTableCalibration || !run.result.physicalSize) return;
    const prevUnit = run.result.physicalSize.unit === "cm" ? "cm" : "in";
    const nextUnit = scaleUnitSelect.value === "cm" ? "cm" : "in";
    if (prevUnit === nextUnit) return;
    const factor = nextUnit === "cm" ? 2.54 : (1 / 2.54);
    run.result.physicalSize = {
      width: Number((run.result.physicalSize.width * factor).toFixed(1)),
      height: Number((run.result.physicalSize.height * factor).toFixed(1)),
      unit: nextUnit,
    };
    if (run.result.pendingRigScale) {
      run.result.pendingRigScale = { ...run.result.pendingRigScale, unit: nextUnit };
    }
    syncScaleInputsFromResult(run.result);
    pushLiveScalePreview(run, true);
  });

  function syncTableModeButtons(result) {
    if (!tableModeBar) return;
    const show = Boolean(result?.isTableCalibration);
    tableModeBar.hidden = !show;
    if (!show) return;
    const isRect = result.tableShape?.fitMode === "rectangle";
    if (modeShapeBtn) {
      modeShapeBtn.className = isRect ? "rd-btn rd-btn-ghost" : "rd-btn rd-btn-primary";
      modeShapeBtn.setAttribute("aria-pressed", String(!isRect));
    }
    if (modeRectBtn) {
      modeRectBtn.className = isRect ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
      modeRectBtn.setAttribute("aria-pressed", String(isRect));
    }
  }

  async function switchLiveTableMode(nextMode) {
    const run = operation;
    if (!run?.result?.isTableCalibration || run.applying || run.switchingMode) return;
    if (run.result.tableShape?.fitMode === nextMode) return;
    run.switchingMode = true;
    if (modeShapeBtn) modeShapeBtn.disabled = true;
    if (modeRectBtn) modeRectBtn.disabled = true;
    accept.disabled = true;
    try {
      const updated = run.result.rebuildForMode(nextMode);
      // Preserve active rig scale or user scale across live shape-mode switch!
      const activeRigScale = run.result.pendingRigScale || run.result.savedGlobalRigScale;
      if (activeRigScale) {
        const unit = run.result.physicalSize?.unit || activeRigScale.unit || "in";
        const autoSize = computeTablePhysicalSizeFromRigScale(updated.grid, activeRigScale, unit);
        if (autoSize) updated.physicalSize = autoSize;
        updated.pendingRigScale = activeRigScale;
      } else if (run.result.physicalSize) {
        const ratio = updated.tableShape?.aspectRatio > 0.2 ? updated.tableShape.aspectRatio : 1.5;
        updated.physicalSize = {
          ...run.result.physicalSize,
          height: Number(Math.max(1, run.result.physicalSize.width / ratio).toFixed(1)),
        };
      }
      status.textContent = "Updating table preview on Output…";
      const scaleCheck = buildScaleCheckPayload(updated, run.wizardStep === 2);
      await jsonRequest("/api/calibration", {
        action: "review",
        id: run.session.id,
        grid: updated.grid,
        surface: updated.surface,
        objectPlacements: updated.objectPlacements,
        tableShape: updated.tableShape,
        ...(scaleCheck ? { scaleCheck } : {}),
      }, run.controller.signal);
      run.result = updated;
      renderTableWizardStep(run);
    } catch (error) {
      status.textContent = error.message || "Could not update table preview.";
    } finally {
      run.switchingMode = false;
      if (modeShapeBtn) modeShapeBtn.disabled = false;
      if (modeRectBtn) modeRectBtn.disabled = false;
      accept.disabled = false;
    }
  }

  modeShapeBtn?.addEventListener("click", () => void switchLiveTableMode("table-shape"));
  modeRectBtn?.addEventListener("click", () => void switchLiveTableMode("rectangle"));

  function setAutoCalibrationActive(active) {
    const on = Boolean(active);
    document.body?.classList?.toggle("auto-calibration-active", on);
    try {
      window.dispatchEvent(new CustomEvent("ttb:calibration-active", { detail: { active: on } }));
    } catch {}
  }

  async function stop(run) {
    clearTimeout(scalePreviewTimer);
    if (run.isStandaloneScale) {
      window.TT_BEAMER_PLATFORM_OVERLAY?.setScalePreview?.(null);
      await jsonRequest("/api/platform/rig-scale/preview", {
        boardId: run.boardId,
        scaleCheck: null,
      }).catch(() => {});
    } else if (run.session) {
      await jsonRequest("/api/calibration", { action: "stop", id: run.session.id }).catch(() => {});
    }
    operation = null;
    setAutoCalibrationActive(false);
    start.disabled = false;
    if (stepPill) stepPill.hidden = true;
    if (tableModeBar) tableModeBar.hidden = true;
    if (scaleBox) scaleBox.hidden = true;
    if (backBtn) backBtn.hidden = true;
    if (nextBtn) nextBtn.hidden = true;
    accept.textContent = "Accept";
  }

  start.addEventListener("click", async () => {
    if (operation) return;
    const run = { controller: new AbortController(), wizardStep: 1 };
    const { signal } = run.controller;
    operation = run;
    setAutoCalibrationActive(true);
    start.disabled = true;
    accept.hidden = true;
    accept.disabled = false;
    accept.textContent = "Accept";
    if (stepPill) stepPill.hidden = true;
    if (tableModeBar) tableModeBar.hidden = true;
    if (scaleBox) scaleBox.hidden = true;
    if (backBtn) backBtn.hidden = true;
    if (nextBtn) nextBtn.hidden = true;
    if (saveGlobalCheck) saveGlobalCheck.checked = true;
    progress.hidden = false;
    cancel.disabled = false;
    cancel.textContent = "Abort";
    status.textContent = "Checking the projector and camera…";
    dialog.showModal();
    try {
      const requestedBoardId =
        window.TT_BEAMER_RUNTIME_PROJECTION_PROFILE_PERSISTENCE?.getCurrentBoardId?.()
        || document.getElementById("board-select")?.value
        || null;
      run.session = await jsonRequest("/api/calibration", {
        action: "start",
        ...(requestedBoardId ? { boardId: requestedBoardId } : {}),
      });
      signal.throwIfAborted();
      const result = await runCalibration(run.session, signal, message => {
        status.textContent = message;
      });
      status.textContent = "Showing the calibration preview on Output…";
      const scaleCheck = buildScaleCheckPayload(result, false);
      await jsonRequest("/api/calibration", {
        action: "review", id: run.session.id, grid: result.grid, surface: result.surface,
        objectPlacements: result.objectPlacements,
        ...(result.tableShape ? { tableShape: result.tableShape } : {}),
        ...(scaleCheck ? { scaleCheck } : {}),
      }, signal);
      signal.throwIfAborted();
      run.result = result;
      if (result.isTableCalibration) {
        run.wizardStep = 1;
        renderTableWizardStep(run);
        if (!result.hasSavedGlobalScale && nextBtn) nextBtn.focus();
        else accept.focus();
      } else {
        const dots = `${result.verified} points checked · ${result.error.toFixed(1)} px at P90`;
        const outlines = result.outline ? ` · ${result.outline.count} outline samples · ${result.outline.error.toFixed(1)} px at P90` : "";
        const edges = result.perimeter ? ` · ${result.perimeter.sides}/4 board edges checked · ${result.perimeter.error.toFixed(1)} px at P90` : "";
        const marks = result.indicators ? ` · ${result.indicators.count} printed indicators · ${result.indicators.error.toFixed(1)} px at P90` : "";
        const objects = result.objects ? ` · ${result.objects} movable objects verified` : "";
        const fallback = result.defaults.length
          ? ` Standard placement will be used for ${result.defaults.join(", ")}. Adjust it in Manual Align.` : "";
        status.textContent = `Preview on Output · ${result.grid.srcXs.length} × ${result.grid.srcYs.length} grid · ${dots}${outlines}${edges}${marks}${objects}.${fallback}`;
        accept.hidden = false;
        accept.focus();
      }
    } catch (error) {
      await stop(run);
      if (signal.aborted) dialog.close();
      else {
        status.textContent = error.message;
        cancel.textContent = "Close";
        cancel.focus();
      }
    } finally {
      progress.hidden = true;
    }
  });

  accept.addEventListener("click", async () => {
    const run = operation;
    if (!run?.result || run.applying) return;
    const { grid } = run.result;
    run.applying = true;
    cancel.disabled = true;
    accept.disabled = true;
    progress.hidden = false;
    status.textContent = "Applying the verified calibration…";
    try {
      if (run.isStandaloneScale) {
        status.textContent = "Saving physical table scale…";
        const sizeRes = await fetch("/api/platform/config", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            boardId: run.boardId,
            config: {
              features: { physicalScale: true },
              physicalSize: run.result.physicalSize,
            },
          }),
        });
        if (!sizeRes.ok) throw new Error("Could not save board physical size.");
        const shouldSaveGlobal = saveGlobalCheck?.checked !== false && Boolean(run.result.pendingRigScale);
        if (shouldSaveGlobal) {
          const rigRes = await fetch("/api/platform/rig-scale", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              boardId: run.boardId,
              rigScale: { ...run.result.pendingRigScale, sourceBoardId: run.boardId },
            }),
          });
          if (!rigRes.ok) throw new Error("Could not save global projector scale.");
        }
        await window.TT_BEAMER_PLATFORM_CONTROLS?.refreshSnapshot?.(run.boardId);
        await stop(run);
        dialog.close();
        return;
      }
      const { profileId } = await jsonRequest("/api/calibration", {
        action: "apply", id: run.session.id,
      });
      if (run.result.isTableCalibration) {
        status.textContent = "Saving captured table image, shape, and scale…";
        const shouldSaveGlobal = (run.wizardStep === 2 || run.result.scaleEditedInWizard)
          && saveGlobalCheck?.checked !== false
          && Boolean(run.result.pendingRigScale);
        const savedTable = await jsonRequest("/api/platform/table-calibration/apply", {
          boardId: run.session.boardId,
          tableShape: run.result.tableShape,
          physicalSize: run.result.physicalSize ?? null,
          ...(shouldSaveGlobal ? { globalRigScale: run.result.pendingRigScale } : {}),
          imageDataUrl: run.result.rectified?.dataUrl ?? null,
          imageWidth: run.result.rectified?.width ?? null,
          imageHeight: run.result.rectified?.height ?? null,
          syncAspectHeight: true,
        });
        const zl = window.TT_BEAMER_RUNTIME_ZONE_LOADER;
        await zl?.loadExternalBoardZones?.().catch(() => {});
        const boardImg = document.getElementById("board-image");
        if (boardImg && savedTable?.image?.imageSrc) {
          boardImg.src = savedTable.image.imageSrc;
        }
        await window.TT_BEAMER_PLATFORM_CONTROLS?.refreshSnapshot?.(run.session.boardId);
      }
      const profiles = window.TT_BEAMER_RUNTIME_PROJECTION_PROFILE_PERSISTENCE;
      if (profiles?.getCurrentBoardId() === run.session.boardId) {
        profiles.applyAndCaptureSnapshot(grid, profileId, { broadcast: false, remember: true });
      }
      window.dispatchEvent(new CustomEvent("ttb:calibration-changed", {
        detail: { boardId: run.session.boardId, profileId },
      }));
      await stop(run);
      dialog.close();
    } catch (error) {
      await stop(run);
      status.textContent = error.message;
      cancel.textContent = "Close";
      cancel.disabled = false;
      accept.hidden = true;
      cancel.focus();
    } finally {
      progress.hidden = true;
    }
  });

  async function requestCancel() {
    const run = operation;
    if (!run) return dialog.close();
    if (run.applying || run.controller.signal.aborted) return;
    cancel.disabled = true;
    accept.disabled = true;
    status.textContent = "Aborting calibration…";
    run.controller.abort();
    if (run.result) {
      await stop(run);
      dialog.close();
    }
  }
  cancel.addEventListener("click", requestCancel);
  dialog.addEventListener("cancel", event => {
    if (!operation) return;
    event.preventDefault();
    requestCancel();
  });
  window.addEventListener("pagehide", () => {
    if (!operation || operation.applying) return;
    if (operation.isStandaloneScale) {
      navigator.sendBeacon("/api/platform/rig-scale/preview", new Blob([
        JSON.stringify({ boardId: operation.boardId, scaleCheck: null }),
      ], { type: "application/json" }));
      return;
    }
    if (!operation.session) return;
    operation.controller.abort();
    navigator.sendBeacon("/api/calibration", new Blob([
      JSON.stringify({ action: "stop", id: operation.session.id }),
    ], { type: "application/json" }));
  });

  async function openStandaloneScaleWizard({ boardId: requestedBoardId = null } = {}) {
    if (operation) return;
    const boardId = requestedBoardId
      || window.TT_BEAMER_RUNTIME_PROJECTION_PROFILE_PERSISTENCE?.getCurrentBoardId?.()
      || document.getElementById("board-select")?.value
      || null;
    if (!boardId) return;

    const run = {
      isStandaloneScale: true,
      boardId,
      wizardStep: 2,
      controller: new AbortController(),
    };
    operation = run;
    start.disabled = true;
    accept.hidden = true;
    accept.disabled = false;
    if (stepPill) stepPill.hidden = true;
    if (tableModeBar) tableModeBar.hidden = true;
    if (scaleBox) scaleBox.hidden = true;
    if (backBtn) backBtn.hidden = true;
    if (nextBtn) nextBtn.hidden = true;
    if (saveGlobalCheck) saveGlobalCheck.checked = true;
    progress.hidden = false;
    cancel.disabled = false;
    cancel.textContent = "Cancel";
    status.textContent = "Projecting cyan measure bar onto your table…";
    dialog.showModal();

    try {
      const [liveState, platState, rigRes] = await Promise.all([
        jsonRequest("/api/live/state", null, run.controller.signal).catch(() => null),
        jsonRequest(`/api/platform/state?boardId=${encodeURIComponent(boardId)}`, null, run.controller.signal).catch(() => null),
        jsonRequest("/api/platform/rig-scale", null, run.controller.signal).catch(() => null),
      ]);
      const snap = platState?.snapshot ?? null;
      const savedRigScale = rigRes?.rigScale && Number(rigRes.rigScale.projectorWidthIn) > 0
        ? rigRes.rigScale
        : (snap?.globalRigScale ?? null);
      const activeGrid = liveState?.session?.snapshot?.runtime?.lastAlignGridSnapshot;
      const grid = activeGrid?.srcXs?.length >= 2 && activeGrid?.srcYs?.length >= 2 && Array.isArray(activeGrid?.points)
        ? { srcXs: activeGrid.srcXs, srcYs: activeGrid.srcYs, points: activeGrid.points }
        : {
          srcXs: [0, 0.5, 1],
          srcYs: [0, 0.5, 1],
          points: [
            { row: 0, col: 0, x: 0, y: 0 }, { row: 0, col: 1, x: 0.5, y: 0 }, { row: 0, col: 2, x: 1, y: 0 },
            { row: 1, col: 0, x: 0, y: 0.5 }, { row: 1, col: 1, x: 0.5, y: 0.5 }, { row: 1, col: 2, x: 1, y: 0.5 },
            { row: 2, col: 0, x: 0, y: 1 }, { row: 2, col: 1, x: 0.5, y: 1 }, { row: 2, col: 2, x: 1, y: 1 },
          ],
        };
      const prevSize = snap?.config?.physicalSize ?? { width: 44, height: 30, unit: "in" };
      const aspect = snap?.config?.surface?.tableShape?.aspectRatio
        || (prevSize.width / Math.max(1, prevSize.height))
        || 1.5;
      const unit = prevSize.unit === "cm" ? "cm" : "in";
      const physicalSize = {
        width: Number(Number(prevSize.width || 44).toFixed(1)),
        height: Number(Number(prevSize.height || (prevSize.width / aspect)).toFixed(1)),
        unit,
      };
      const pendingRigScale = savedRigScale
        || deriveRigScaleFromTableSize(grid, {
          width: physicalSize.width,
          height: physicalSize.height,
          unit: physicalSize.unit,
          projectorSize: { width: 1920, height: 1080 },
        })?.rigScale
        || null;

      run.result = {
        isTableCalibration: true,
        grid,
        projectorSize: { width: 1920, height: 1080 },
        tableShape: snap?.config?.surface?.tableShape ?? { fitMode: "table-shape", detectedKind: "rectangle", aspectRatio: aspect },
        barSpan: TABLE_SCALE_BAR_SPAN,
        hasSavedGlobalScale: Boolean(savedRigScale),
        savedGlobalRigScale: savedRigScale,
        pendingRigScale,
        physicalSize,
        scaleEditedInWizard: true,
      };
      renderTableWizardStep(run);
      pushLiveScalePreview(run, true);
      barLenInput?.focus();
      barLenInput?.select();
    } catch (error) {
      await stop(run);
      status.textContent = error?.message || "Could not open global scale calibration.";
      cancel.textContent = "Close";
      cancel.focus();
    } finally {
      progress.hidden = true;
    }
  }

  window.TT_BEAMER_AUTO_CALIBRATION = { openStandaloneScaleWizard };
  start.hidden = false;
}
