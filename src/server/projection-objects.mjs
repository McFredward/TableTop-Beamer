import { readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { cameraPointOnProjector, clampProjectionObjectCenter, isProjectionObjectPoint, placeProjectionObject,
  projectionObjectDock, projectionObjectRotation, snapProjectionObject, validProjectionObjectCorners } from "../app/lib/domain/projection-objects.js";

const DRAG_TIMEOUT_MS = 2500;

export function validProjectionSurface(surface) {
  return Array.isArray(surface) && surface.length > 0 && surface.length <= 96 &&
    surface.every(triangle => Array.isArray(triangle) && triangle.length === 3 &&
      triangle.every(point => Array.isArray(point) && point.length === 4 &&
        point.every(value => Number.isFinite(value) && value >= 0 && value <= 1)));
}

export function createProjectionObjects({ file, getRooms, publish, now = Date.now }) {
  const saved = new Map();
  try {
    for (const [boardId, data] of Object.entries(JSON.parse(readFileSync(file, "utf8")))) {
      saved.set(boardId, {
        centers: new Map(Object.entries(data.centers ?? {}).filter(([, point]) => isProjectionObjectPoint(point))),
        boardPlacements: new Map(Object.entries(data.boardPlacements ?? {}).filter(([, placement]) =>
          isProjectionObjectPoint(placement?.center, "board"))),
        surface: validProjectionSurface(data.surface) ? data.surface : null,
      });
    }
  } catch (error) {
    if (error.code !== "ENOENT") console.warn("[projection-objects]", error.message);
  }
  let pendingWrite = Promise.resolve();
  let activeDrag;
  const tracking = new Map();
  let bindingRevision = 0;

  function savedBoard(boardId) {
    if (!saved.has(boardId)) saved.set(boardId, { centers: new Map(), boardPlacements: new Map(), surface: null });
    return saved.get(boardId);
  }

  function save() {
    const json = JSON.stringify(Object.fromEntries([...saved].map(([id, { centers, boardPlacements, surface }]) =>
      [id, { centers: Object.fromEntries(centers), boardPlacements: Object.fromEntries(boardPlacements), ...(surface && { surface }) }])));
    pendingWrite = pendingWrite.then(async () => {
      await writeFile(file + ".tmp", json + "\n");
      await rename(file + ".tmp", file);
    }).catch(error => console.warn("[projection-objects] Could not save positions:", error.message));
  }

  function frame(boardId) {
    const centers = Object.assign(Object.create(null), Object.fromEntries(saved.get(boardId)?.centers ?? []));
    const boardPlacements = Object.fromEntries(saved.get(boardId)?.boardPlacements ?? []);
    const boardCenters = Object.create(null);
    const poses = Object.create(null);
    const automations = [];
    const tracked = [];
    for (const [roomId, state] of tracking) {
      if (state.boardId !== boardId) continue;
      if (state.center) {
        (state.centerSpace === "board" ? boardCenters : centers)[roomId] = state.center;
        if (state.corners) poses[roomId] = { center: state.center, corners: state.corners, space: state.centerSpace };
        tracked.push(roomId);
      }
      automations.push(roomId);
    }
    const drag = activeDrag?.boardId === boardId ? {
      roomId: activeDrag.room.id, ...activeDrag.placement, owner: activeDrag.owner,
    } : null;
    return { boardId, centers, boardCenters, boardPlacements, poses, drag, automations, tracked, calibrated: Boolean(saved.get(boardId)?.surface) };
  }

  const update = boardId => publish(frame(boardId));

  function clearDrag() {
    if (!activeDrag) return;
    const { boardId, timer } = activeDrag;
    clearTimeout(timer);
    activeDrag = undefined;
    update(boardId);
  }

  function armDragTimeout() {
    clearTimeout(activeDrag.timer);
    activeDrag.timer = setTimeout(clearDrag, DRAG_TIMEOUT_MS).unref();
  }

  function recordPosition(state, candidate, space, frameId, corners) {
    const frameTime = Number(frameId?.split("-")[0]);
    if (!Number.isFinite(frameTime) || frameTime <= state.lastFrame || now() - frameTime > 8000 ||
        activeDrag?.room.id === state.room.id) return false;
    state.lastFrame = frameTime;
    const pending = state.pending;
    state.pending = candidate ? { center: candidate, space, corners } : null;
    if (!candidate || pending?.space !== space || Math.hypot(candidate[0] - pending.center[0],
        candidate[1] - pending.center[1]) >= 0.024) return false;
    function cornerDistance(previous) {
      if (!corners || !previous) return corners === previous ? 0 : Infinity;
      return Math.max(...corners.map(([x, y], i) => Math.hypot(x - previous[i][0], y - previous[i][1])));
    }
    if (corners && pending.corners && cornerDistance(pending.corners) > 0.035) return false;
    if (state.centerSpace === space && state.center &&
        Math.hypot(candidate[0] - state.center[0], candidate[1] - state.center[1]) < 0.002 &&
        cornerDistance(state.corners) < 0.002) return false;
    state.center = candidate;
    state.centerSpace = space;
    state.corners = corners;
    return true;
  }

  return {
    frame,
    get bindingRevision() { return bindingRevision; },
    bindings(boardId) {
      return [...tracking.values()].filter(state => state.boardId === boardId).map(state => ({
        roomId: state.room.id, ...state.room.meta.projectionObject.camera,
      }));
    },
    syncCamera(boardId) {
      if (!boardId) return;
      const calibrated = Boolean(saved.get(boardId)?.surface);
      const rooms = getRooms(boardId).filter(({ meta: { projectionObject: object } }) =>
        object.camera && (calibrated || (object.space === "board" && object.camera.artwork)));
      const expected = new Set(rooms.map(room => room.id));
      let changed = false;
      for (const [id, state] of tracking) {
        if (state.boardId !== boardId || expected.has(id)) continue;
        tracking.delete(id);
        changed = true;
      }
      for (const room of rooms) {
        const key = JSON.stringify([room.meta.projectionObject.camera, room.meta.projectionObject.imageSrc, calibrated]);
        const existing = tracking.get(room.id);
        if (existing?.boardId === boardId && existing.key === key) {
          existing.room = room;
          continue;
        }
        tracking.set(room.id, { boardId, room, key, lastFrame: 0 });
        changed = true;
      }
      if (changed) {
        bindingRevision++;
        update(boardId);
      }
    },
    cancelDrag(owner) {
      if (owner === activeDrag?.owner) clearDrag();
    },
    cancelPlacement() {
      clearDrag();
    },
    changeBoard() {
      const boards = new Set([...tracking.values()].map(item => item.boardId));
      tracking.clear();
      clearDrag();
      for (const boardId of boards) update(boardId);
    },
    disableCamera() {
      const boards = new Set([...tracking.values()].map(item => item.boardId));
      tracking.clear();
      for (const boardId of boards) update(boardId);
    },
    drag(owner, activeBoard, { boardId, roomId, phase, center, rotationDeg, aspect, rotate } = {}) {
      if (activeBoard !== boardId || typeof roomId !== "string") return;
      if (phase === "start") {
        if (activeDrag) return;
        const room = getRooms(boardId).find(item => item.id === roomId);
        if (!room || !isProjectionObjectPoint(center, room.meta.projectionObject.space)) return;
        const rotation = projectionObjectRotation(rotationDeg, aspect);
        activeDrag = { boardId, room, owner, rotate: rotate === true,
          placement: snapProjectionObject(room, center, rotation, rotate !== true) };
      } else {
        if (activeDrag?.owner !== owner || activeDrag.room.id !== roomId) return;
        if (phase === "cancel") return clearDrag();
        const { room } = activeDrag;
        const { space } = room.meta.projectionObject;
        if (!["move", "end"].includes(phase) || !isProjectionObjectPoint(center, space)) return;
        const rotation = projectionObjectRotation(rotationDeg, aspect);
        activeDrag.placement = snapProjectionObject(room, center, rotation, !activeDrag.rotate);
        if (phase === "end") {
          const tracked = tracking.get(roomId);
          if (tracked?.key) {
            tracked.center = null;
            tracked.pending = null;
          } else {
            tracking.delete(roomId);
          }
          const target = savedBoard(boardId);
          target.boardPlacements.set(roomId, activeDrag.placement);
          if (space !== "board") target.centers.set(roomId, activeDrag.placement.center);
          save();
          return clearDrag();
        }
      }
      armDragTimeout();
      update(boardId);
    },
    follow(boardId, roomId, enabled) {
      if (!enabled) {
        tracking.delete(roomId);
        update(boardId);
        return;
      }
      const room = getRooms(boardId).find(item => item.id === roomId);
      if (!room?.meta.projectionObject.camera || !saved.get(boardId)?.surface || activeDrag?.room.id === roomId) return;
      tracking.set(roomId, { boardId, room, lastFrame: 0 });
      update(boardId);
    },
    rememberSurface(boardId, surface, placements = []) {
      const target = savedBoard(boardId);
      target.surface = validProjectionSurface(surface) ? surface : null;
      for (const state of tracking.values()) {
        if (state.boardId !== boardId) continue;
        state.center = null;
        state.corners = undefined;
        state.pending = null;
      }
      const rooms = getRooms(boardId);
      for (const item of Array.isArray(placements) ? placements.slice(0, 32) : []) {
        const { roomId, center, corners } = item ?? {};
        const room = rooms.find(room => room.id === roomId);
        const object = room?.meta.projectionObject;
        if (!object?.camera?.artwork || !isProjectionObjectPoint(center, object.space)) continue;
        const fitted = clampProjectionObjectCenter(room.polygon, center, object.space);
        target.boardPlacements.set(roomId, { center: fitted, dockId: null,
          ...(validProjectionObjectCorners(corners, object.space) && { corners }) });
        if (object.space !== "board") target.centers.set(roomId, fitted);
      }
      save();
      update(boardId);
    },
    observeArtwork(boardId, frameId, readings) {
      const surface = saved.get(boardId)?.surface;
      let changed = false;
      for (const reading of readings) {
        const state = tracking.get(reading?.roomId);
        const object = state?.room.meta.projectionObject;
        if (state?.boardId !== boardId || !object.camera?.artwork) continue;
        if (frameId !== state.cameraFrameId) {
          state.cameraFrameId = frameId;
          if (validProjectionObjectCorners(reading.cameraCorners)) {
            state.cameraReading = { roomId: reading.roomId, corners: reading.cameraCorners, frameId };
          }
        }
        const projected = surface && isProjectionObjectPoint(reading.cameraCenter)
          ? cameraPointOnProjector(surface, reading.cameraCenter) : null;
        const projectedCorners = projected && validProjectionObjectCorners(reading.cameraCorners)
          ? reading.cameraCorners.map(point => cameraPointOnProjector(surface, point)) : null;
        const inBoardSpace = object.space === "board" && isProjectionObjectPoint(reading.boardCenter, "board") &&
          (!projected || (projectedCorners && !validProjectionObjectCorners(projectedCorners) &&
            validProjectionObjectCorners(reading.boardCorners, "board")));
        const candidate = inBoardSpace ? clampProjectionObjectCenter(state.room.polygon, reading.boardCenter, "board") : projected;
        const space = inBoardSpace ? "board" : "projector";
        const corners = inBoardSpace ? reading.boardCorners : projectedCorners;
        const validCorners = validProjectionObjectCorners(corners, space);
        changed = recordPosition(state, validCorners || !state.corners ? candidate : null, space, frameId,
          validCorners ? corners : undefined) || changed;
      }
      if (changed) update(boardId);
    },
    artworkObservations(boardId, frameId) {
      const [, generation] = frameId.split("-");
      const at = Number(frameId.split("-")[0]);
      const states = [...tracking.values()].filter(state => state.boardId === boardId && state.room.meta.projectionObject.camera.artwork &&
        state.cameraFrameId?.split("-")[1] === generation && Math.abs(at - Number(state.cameraFrameId.split("-")[0])) < 2000);
      if (!states.length) return null;
      return states.flatMap(({ cameraReading }) => {
        const age = cameraReading ? Math.abs(at - Number(cameraReading.frameId.split("-")[0])) : Infinity;
        return age < 1800 ? [{ ...cameraReading, held: age > 900 }] : [];
      });
    },
    observe(boardId, model) {
      const surface = saved.get(boardId)?.surface;
      if (!surface) return;
      let changed = false;
      for (const state of tracking.values()) {
        const { room } = state;
        const binding = room.meta.projectionObject.camera;
        if (state.boardId !== boardId || binding.modelId !== model.modelId || !model.classes.includes(binding.className)) continue;
        const candidates = model.objects.filter(item => item.kind === binding.className &&
          item.confidence >= binding.minConfidence).map(item => {
          const [x, y, w, h] = item.box;
          return cameraPointOnProjector(surface, [x + w / 2, y + h / 2]);
        }).filter(Boolean);
        const candidate = candidates.length === 1 ? candidates[0] : null;
        const center = candidate && (room.meta.projectionObject.space === "board" ? candidate
          : clampProjectionObjectCenter(room.polygon, candidate, "projector"));
        changed = recordPosition(state, center, "projector", model.frameId) || changed;
      }
      if (changed) update(boardId);
    },
    exportRoom(boardId, room) {
      if (!room.meta?.projectionObject || !room.polygon) return room;
      const { space } = room.meta.projectionObject;
      const board = saved.get(boardId);
      const placement = board?.boardPlacements.get(room.id);
      if (!placement) return space === "board" ? room : {
        ...room, polygon: placeProjectionObject(room.polygon, board?.centers.get(room.id)),
      };
      const dock = projectionObjectDock(room, placement.dockId);
      const object = { ...room.meta.projectionObject, placement: { ...placement, center: dock?.at ?? placement.center, dockId: dock?.id ?? null } };
      return { ...room, meta: { ...room.meta, projectionObject: object },
        polygon: placeProjectionObject(room.polygon, dock?.at ?? placement.center, space) };
    },
  };
}
