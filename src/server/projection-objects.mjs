import { readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { cameraPointOnProjector, clampProjectionObjectCenter, isProjectionObjectPoint, placeProjectionObject,
  projectionObjectDock, snapProjectionObject } from "../app/lib/domain/projection-objects.js";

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
    const automations = [];
    const tracked = [];
    for (const [roomId, state] of tracking) {
      if (state.boardId !== boardId) continue;
      if (state.center) {
        centers[roomId] = state.center;
        tracked.push(roomId);
      }
      automations.push(roomId);
    }
    const drag = activeDrag?.boardId === boardId ? {
      roomId: activeDrag.room.id, ...activeDrag.placement, owner: activeDrag.owner,
    } : null;
    return { boardId, centers, boardPlacements, drag, automations, tracked, calibrated: Boolean(saved.get(boardId)?.surface) };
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

  return {
    frame,
    bindings(boardId) {
      return [...tracking.values()].filter(state => state.boardId === boardId).map(state => state.room.meta.projectionObject.camera);
    },
    cancelDrag(owner) {
      if (owner === activeDrag?.owner) clearDrag();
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
    drag(owner, activeBoard, { boardId, roomId, phase, center } = {}) {
      if (activeBoard !== boardId || typeof roomId !== "string") return;
      if (phase === "start") {
        if (activeDrag) return;
        const room = getRooms(boardId).find(item => item.id === roomId);
        if (!room || !isProjectionObjectPoint(center, room.meta.projectionObject.space)) return;
        activeDrag = { boardId, room, owner, placement: snapProjectionObject(room, center) };
      } else {
        if (activeDrag?.owner !== owner || activeDrag.room.id !== roomId) return;
        if (phase === "cancel") return clearDrag();
        const { room } = activeDrag;
        const { space } = room.meta.projectionObject;
        if (!["move", "end"].includes(phase) || !isProjectionObjectPoint(center, space)) return;
        activeDrag.placement = snapProjectionObject(room, center);
        if (phase === "end") {
          tracking.delete(roomId);
          const target = savedBoard(boardId);
          if (space === "board") target.boardPlacements.set(roomId, activeDrag.placement);
          else target.centers.set(roomId, activeDrag.placement.center);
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
    rememberSurface(boardId, surface) {
      savedBoard(boardId).surface = validProjectionSurface(surface) ? surface : null;
      save();
      update(boardId);
    },
    observe(boardId, model) {
      const surface = saved.get(boardId)?.surface;
      if (!surface) return;
      let changed = false;
      const frameTime = Number(model.frameId.split("-")[0]);
      for (const state of tracking.values()) {
        const { room } = state;
        const binding = room.meta.projectionObject.camera;
        if (activeDrag?.room.id === room.id || state.boardId !== boardId || binding.modelId !== model.modelId || frameTime <= state.lastFrame ||
            now() - frameTime > 8000 || !model.classes.includes(binding.className)) continue;
        state.lastFrame = frameTime;
        const candidates = model.objects.filter(item => item.kind === binding.className &&
          item.confidence >= binding.minConfidence).map(item => {
          const [x, y, w, h] = item.box;
          return cameraPointOnProjector(surface, [x + w / 2, y + h / 2]);
        }).filter(Boolean);
        if (candidates.length !== 1) { state.pending = null; continue; }
        const [x, y] = candidates[0];
        if (state.pending && Math.hypot(x - state.pending[0], y - state.pending[1]) < 0.024) {
          const center = room.meta.projectionObject.space === "board" ? [x, y] : clampProjectionObjectCenter(room.polygon, [x, y]);
          if (!state.center || Math.hypot(center[0] - state.center[0], center[1] - state.center[1]) >= 0.001) {
            state.center = center;
            changed = true;
          }
        }
        state.pending = [x, y];
      }
      if (changed) update(boardId);
    },
    exportRoom(boardId, room) {
      if (!room.meta?.projectionObject || !room.polygon) return room;
      const { space } = room.meta.projectionObject;
      const board = saved.get(boardId);
      if (space !== "board") return { ...room, polygon: placeProjectionObject(room.polygon, board?.centers.get(room.id)) };
      const placement = board?.boardPlacements.get(room.id);
      if (!placement) return room;
      const dock = projectionObjectDock(room, placement.dockId);
      const object = { ...room.meta.projectionObject, placement: { center: dock?.at ?? placement.center, dockId: dock?.id ?? null } };
      return { ...room, meta: { ...room.meta, projectionObject: object },
        polygon: placeProjectionObject(room.polygon, dock?.at ?? placement.center, space) };
    },
  };
}
