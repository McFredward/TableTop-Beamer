import {
  DOT_BITS, projectorDots, registerBoard, registerProjector, localContrast,
  detectDots, measureGrid, refineProjectionGrid, normalizeGrid,
  gridPoint,
} from "./calibration-math.js";
import { refineRoomOutlines } from "./calibration-room-outlines.js";
import { refineBoardPerimeter } from "./calibration-board-perimeter.js";
import { measureObjectOutline, measureObjectProjection, refineObjectProjection } from "./calibration-object-outlines.js";
import { edgeContacts, printedIndicators } from "./calibration-targets.js";

import { loadOpenCV, readImage } from "./calibration-images.js";
import { createProjectionObjectFinder, projectionObjectSearchRegion } from "../vision/projection-object-vision.js";
import { boardPointAtProjection, cameraPointOnProjector, isProjectionObjectPoint,
  placeProjectionObjectPose, validProjectionObjectCorners } from "../../lib/domain/projection-objects.js";

async function jsonRequest(path, body, signal) {
  const deadline = AbortSignal.timeout(5000);
  const response = await fetch(path, {
    cache: "no-store", signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    ...(body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (response.status === 204) return null;
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Calibration request failed.");
  return result;
}

async function capture(id, pattern, signal, keepColor = false, maxWidth) {
  const { step } = await jsonRequest("/api/calibration", { action: "pattern", id, ...pattern }, signal);
  const timeout = AbortSignal.timeout(9500);
  const combined = AbortSignal.any([signal, timeout]);
  while (!combined.aborted) {
    const response = await fetch("/api/calibration?" + new URLSearchParams({ id, step }), {
      cache: "no-store", signal: combined,
    });
    if (response.status === 200) {
      const blob = await response.blob();
      return {
        gray: await readImage(blob, keepColor, maxWidth),
        size: { width: Number(response.headers.get("X-Projector-Width")), height: Number(response.headers.get("X-Projector-Height")) },
      };
    }
    if (response.status !== 204) {
      const { error } = await response.json();
      throw new Error(error || "Camera measurement failed.");
    }
    await new Promise(resolve => setTimeout(resolve, 220));
  }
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
          const photo = await capture(id, { points }, signal);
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
          return (await capture(id, { paths: [path] }, signal, false, 4096)).gray;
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

async function runCalibration(session, signal, progress) {
  signal.throwIfAborted();
  progress("Loading the board and calibration tools…");
  const [{ cv }, catalog] = await Promise.all([loadOpenCV(), jsonRequest("/api/boards", null, signal)]);
  signal.throwIfAborted();
  const board = catalog.boards.find(board => board.boardId === session.boardId);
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
  const registeredBoard = registerBoard(cv, reference, unlit.gray, edgeContacts(rooms), { fitPerimeter: true });
  const nearBoard = point => registeredBoard.contains(point, 6);
  const indicators = printedIndicators(rooms, registeredBoard, reference, unlit.gray);
  const dark = localContrast(cv, unlit.gray);
  const lit = localContrast(cv, (await capture(session.id, { points: projectorDots }, signal)).gray);
  const bits = [];
  for (let bit = 0; bit < DOT_BITS; bit++) {
    progress(`Measuring the projector · pattern ${bit + 1} of ${DOT_BITS}`);
    const pattern = projectorDots.filter(dot => dot.id & (1 << bit));
    bits.push(localContrast(cv, (await capture(session.id, { points: pattern }, signal)).gray));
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
      const photo = await capture(session.id, { points }, signal);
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
      return (await capture(session.id, { paths }, signal)).gray;
    },
    async captureIndicators(points) {
      progress("Measuring the small printed indicators…");
      const photo = await capture(session.id, { points }, signal);
      return detectDots(cv, dark, localContrast(cv, photo.gray), nearBoard);
    },
  });
  let rim = refined;
  let native;
  if (registeredBoard.edges === 4 || measureSurface) {
    progress("Reading the physical board edges and corners…");
    native = (await capture(session.id, { points: [] }, signal, true, 4096)).gray;
  }
  if (registeredBoard.edges === 4) {
    rim = await refineBoardPerimeter({
      grid: refined.grid, board: registeredBoard, projector: registeredProjector, size: unlit.size,
      dark: native, scale: native.width / unlit.gray.width,
      async capture(path, pass) {
        progress(`Fine alignment of the board edges and corners · pass ${pass}`);
        return (await capture(session.id, { paths: [path] }, signal, false, 4096)).gray;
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
  const cancel = document.getElementById("auto-calibration-cancel");
  const accept = document.getElementById("auto-calibration-accept");
  const progress = document.getElementById("auto-calibration-progress");
  const status = document.getElementById("auto-calibration-status");
  let operation;

  async function stop(run) {
    if (run.session) await jsonRequest("/api/calibration", { action: "stop", id: run.session.id }).catch(() => {});
    operation = null;
    start.disabled = false;
  }

  start.addEventListener("click", async () => {
    if (operation) return;
    const run = { controller: new AbortController() };
    const { signal } = run.controller;
    operation = run;
    start.disabled = true;
    accept.hidden = true;
    accept.disabled = false;
    progress.hidden = false;
    cancel.disabled = false;
    cancel.textContent = "Abort";
    status.textContent = "Checking the projector and camera…";
    dialog.showModal();
    try {
      run.session = await jsonRequest("/api/calibration", { action: "start" });
      signal.throwIfAborted();
      const result = await runCalibration(run.session, signal, message => {
        status.textContent = message;
      });
      status.textContent = "Showing the calibration preview on Output…";
      await jsonRequest("/api/calibration", {
        action: "review", id: run.session.id, grid: result.grid, surface: result.surface,
        objectPlacements: result.objectPlacements,
      }, signal);
      signal.throwIfAborted();
      const dots = `${result.verified} points checked · ${result.error.toFixed(1)} px at P90`;
      const outlines = result.outline ? ` · ${result.outline.count} outline samples · ${result.outline.error.toFixed(1)} px at P90` : "";
      const edges = result.perimeter ? ` · ${result.perimeter.sides}/4 board edges checked · ${result.perimeter.error.toFixed(1)} px at P90` : "";
      const marks = result.indicators ? ` · ${result.indicators.count} printed indicators · ${result.indicators.error.toFixed(1)} px at P90` : "";
      const objects = result.objects ? ` · ${result.objects} movable objects verified` : "";
      const fallback = result.defaults.length
        ? ` Standard placement will be used for ${result.defaults.join(", ")}. Adjust it in Manual Align.` : "";
      status.textContent = `Preview on Output · ${result.grid.srcXs.length} × ${result.grid.srcYs.length} grid · ${dots}${outlines}${edges}${marks}${objects}.${fallback}`;
      run.result = result;
      accept.hidden = false;
      accept.focus();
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
      const { profileId } = await jsonRequest("/api/calibration", {
        action: "apply", id: run.session.id,
      });
      const profiles = window.TT_BEAMER_RUNTIME_PROJECTION_PROFILE_PERSISTENCE;
      if (profiles?.getCurrentBoardId() === run.session.boardId) {
        profiles.applyAndCaptureSnapshot(grid, profileId, { broadcast: false, remember: true });
      }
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
    if (!operation?.session || operation.applying) return;
    operation.controller.abort();
    navigator.sendBeacon("/api/calibration", new Blob([
      JSON.stringify({ action: "stop", id: operation.session.id }),
    ], { type: "application/json" }));
  });
  start.hidden = false;
}
