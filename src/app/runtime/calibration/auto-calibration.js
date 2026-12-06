import {
  DOT_BITS, projectorDots, registerBoard, registerProjector, localContrast,
  detectDots, measureGrid, refineProjectionGrid, normalizeGrid,
  gridPoint,
} from "./calibration-math.js";
import { refineRoomOutlines } from "./calibration-room-outlines.js";
import { edgeContacts, printedIndicators } from "./calibration-targets.js";

import { loadOpenCV, readImage } from "./calibration-images.js";
import { createProjectionObjectFinder } from "../vision/projection-object-vision.js";
import { alignProjectionObjectToDock, boardPointAtProjection, cameraPointOnProjector, isProjectionObjectPoint,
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

async function capture(id, pattern, signal, keepColor = false) {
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
        gray: await readImage(blob, keepColor),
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

async function calibrateProjectionObjects(cv, rooms, unlit, grid, projector, boardAspect, id, progress, signal) {
  if (!rooms.some(room => room.meta?.projectionObject?.camera?.artwork)) return [];
  progress("Locating movable objects in the camera image…");
  const finder = await createProjectionObjectFinder(cv, rooms, signal);
  try {
    const normalize = point => ({ x: point.x / unlit.size.width, y: point.y / unlit.size.height });
    const project = (x, y) => normalize(gridPoint(grid, x, y));
    const projectCamera = point => {
      const measured = projector.surface && cameraPointOnProjector(projector.surface, point);
      if (measured) return measured;
      const approximate = normalize(projector.cameraToProjector({
        x: point[0] * unlit.gray.width, y: point[1] * unlit.gray.height,
      }));
      return [approximate.x, approximate.y];
    };
    const candidates = finder.read(unlit.gray).map(({ roomId, cameraCenter, cameraCorners }) => {
      const room = rooms.find(room => room.id === roomId);
      const { space } = room.meta.projectionObject;
      const fromCamera = point => {
        const projected = projectCamera(point);
        return space === "board" ? boardPointAtProjection(project, projected) : projected;
      };
      const center = fromCamera(cameraCenter);
      const corners = cameraCorners.map(fromCamera);
      if (!isProjectionObjectPoint(center, space) || !validProjectionObjectCorners(corners, space)) return null;
      const pose = space === "board" ? alignProjectionObjectToDock(room, { center, corners }) : { center, corners };
      const polygon = placeProjectionObjectPose(room.polygon, pose, space);
      const path = polygon.map(([x, y]) => space === "board" ? project(x, y) : { x, y });
      if (path.some(({ x, y }) => !isProjectionObjectPoint([x, y]))) return null;
      const aspect = space === "board" ? boardAspect : unlit.size.width / unlit.size.height;
      return { roomId, pose, cameraCorners, path, aspect };
    }).filter(Boolean);
    if (!candidates.length) return [];
    progress("Checking the projected outlines of movable objects…");
    const verified = finder.read((await capture(id, { paths: candidates.map(item => item.path) }, signal)).gray);
    return candidates.filter(item => verified.some(other => other.roomId === item.roomId &&
      item.cameraCorners.every(([x, y], i) => Math.hypot(x - other.cameraCorners[i][0], y - other.cameraCorners[i][1]) < 0.012)))
      .map(({ roomId, pose, aspect }) => ({ roomId, ...pose, aspect }));
  } finally { finder.delete(); }
}

async function runCalibration(signal, progress) {
  progress("Checking the projector and camera…");
  signal.throwIfAborted();
  const session = await jsonRequest("/api/calibration", { action: "start" });
  try {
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
    signal.throwIfAborted();
    const objectPlacements = await calibrateProjectionObjects(cv, catalogRooms, unlit, refined.grid,
      registeredProjector, reference.width / reference.height, session.id, progress, signal);
    progress("Applying the verified calibration…");
    const grid = normalizeGrid(refined.grid, unlit.size);
    const { profileId } = await jsonRequest("/api/calibration", { action: "apply", id: session.id, grid,
      surface: registeredProjector.surface, objectPlacements });
    const profiles = window.TT_BEAMER_RUNTIME_PROJECTION_PROFILE_PERSISTENCE;
    if (profiles?.getCurrentBoardId() === session.boardId) {
      profiles.applyAndCaptureSnapshot(grid, profileId, { broadcast: false, remember: true });
    }
    return { profileId, grid, error: measured.error, verified: measured.matches.length,
      outline: refined.outline, indicators: refined.indicators, perimeter: refined.perimeter, objects: objectPlacements.length };
  } finally {
    await jsonRequest("/api/calibration", { action: "stop", id: session.id }).catch(() => {});
  }
}

export function bindAutoCalibration() {
  const dialog = document.getElementById("auto-calibration-dialog");
  const start = document.getElementById("auto-calibration-start");
  const cancel = document.getElementById("auto-calibration-cancel");
  const close = document.getElementById("auto-calibration-close");
  const progress = document.getElementById("auto-calibration-progress");
  const status = document.getElementById("auto-calibration-status");
  let controller;

  start.addEventListener("click", async () => {
    if (controller) return;
    const operation = new AbortController();
    controller = operation;
    start.disabled = true;
    close.hidden = true;
    progress.hidden = false;
    cancel.disabled = false;
    cancel.hidden = false;
    dialog.showModal();
    try {
      const result = await runCalibration(operation.signal, message => {
        status.textContent = message;
      });
      const dots = `${result.verified} points checked · ${result.error.toFixed(1)} px at P90`;
      const outlines = result.outline ? ` · ${result.outline.count} outline samples · ${result.outline.error.toFixed(1)} px at P90` : "";
      const edges = result.perimeter ? ` · ${result.perimeter.sides}/4 board edges checked · ${result.perimeter.error.toFixed(1)} px at P90` : "";
      const marks = result.indicators ? ` · ${result.indicators.count} printed indicators · ${result.indicators.error.toFixed(1)} px at P90` : "";
      const objects = result.objects ? ` · ${result.objects} movable objects verified` : "";
      status.textContent = `${result.profileId} active · ${result.grid.srcXs.length} × ${result.grid.srcYs.length} grid · ${dots}${outlines}${edges}${marks}${objects}.`;
    } catch (error) {
      status.textContent = operation.signal.aborted ? "Calibration cancelled." : error.message;
    } finally {
      start.disabled = false;
      cancel.hidden = true;
      progress.hidden = true;
      close.hidden = false;
      controller = null;
      if (dialog.open) close.querySelector("button").focus();
    }
  });
  function requestCancel() {
    if (!controller || controller.signal.aborted) return;
    cancel.disabled = true;
    status.textContent = "Cancelling calibration…";
    controller.abort();
  }
  cancel.addEventListener("click", requestCancel);
  dialog.addEventListener("cancel", event => {
    if (!controller) return;
    event.preventDefault();
    requestCancel();
  });
  dialog.addEventListener("close", () => controller?.abort());
  start.hidden = false;
}
