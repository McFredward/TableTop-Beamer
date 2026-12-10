import { readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { alignRigidProjectionObjectToDock, boardPointAtProjection, calibrateProjectionObjectShape,
  cameraPointOnProjector, clampProjectionObjectCenter, fitProjectionObjectPose, isProjectionObjectPoint,
  placeProjectionObject, placeProjectionObjectPose, projectionObjectBounds, projectionObjectCorners, projectionObjectDock,
  projectionObjectRotation, resolveProjectionObjectDock, snapProjectionObject, validProjectionObjectCorners,
  validProjectionObjectOutline } from "../app/lib/domain/projection-objects.js";
import { gridPoint } from "../app/runtime/calibration/calibration-math.js";

const DRAG_TIMEOUT_MS = 2500;
const DEFAULT_PROJECTOR_ASPECT = 16 / 9;
const validAspect = value => Number.isFinite(value) && value >= 0.2 && value <= 5;
const turn = (a, b) => ((b - a + 540) % 360) - 180;
const delta = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

export function validProjectionSurface(surface) {
  return Array.isArray(surface) && surface.length > 0 && surface.length <= 96 &&
    surface.every(triangle => Array.isArray(triangle) && triangle.length === 3 &&
      triangle.every(point => Array.isArray(point) && point.length === 4 &&
        point.every(value => Number.isFinite(value) && value >= 0 && value <= 1)));
}

export function createProjectionObjects({ file, getRooms, publish, onMove, now = Date.now }) {
  const saved = new Map();
  try {
    for (const [boardId, data] of Object.entries(JSON.parse(readFileSync(file, "utf8")))) {
      const placements = Object.entries(data.boardPlacements ?? {}).filter(([, placement]) =>
        isProjectionObjectPoint(placement?.center, "board"));
      saved.set(boardId, {
        centers: new Map(Object.entries(data.centers ?? {}).filter(([, point]) => isProjectionObjectPoint(point))),
        boardPlacements: new Map(placements),
        legacyGeometry: new Map(Object.entries(data.legacyGeometry ?? Object.fromEntries(placements.filter(([, pose]) => pose.corners)))),
        surface: validProjectionSurface(data.surface) ? data.surface : null,
      });
    }
  } catch (error) {
    if (error.code !== "ENOENT") console.warn("[projection-objects]", error.message);
  }
  let pendingWrite = Promise.resolve();
  let activeDrag;
  const tracking = new Map();
  const profiles = new Map();
  const alignEdits = new Map();
  let bindingRevision = 0;

  function savedBoard(boardId) {
    if (!saved.has(boardId)) saved.set(boardId, { centers: new Map(), boardPlacements: new Map(), surface: null });
    return saved.get(boardId);
  }

  function save() {
    const json = JSON.stringify(Object.fromEntries([...saved].map(([id, { centers, boardPlacements, surface, legacyGeometry }]) =>
      [id, { centers: Object.fromEntries(centers), boardPlacements: Object.fromEntries(boardPlacements),
        ...(surface && { surface }), ...(legacyGeometry?.size && { legacyGeometry: Object.fromEntries(legacyGeometry) }) }])));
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
        if (state.rotationDeg !== undefined) poses[roomId] = { center: state.center, rotationDeg: state.rotationDeg,
          aspect: state.aspect, space: state.centerSpace };
        tracked.push(roomId);
      }
      automations.push(roomId);
    }
    const drag = activeDrag?.boardId === boardId ? {
      roomId: activeDrag.room.id, ...activeDrag.placement, owner: activeDrag.owner,
      ...(activeDrag.previewOnly && { previewOnly: true }),
    } : null;
    const profile = profiles.get(boardId);
    const align = alignEdits.get(boardId);
    const shapes = new Map(profile?.shapes ?? []);
    for (const [roomId, edit] of align ?? []) shapes.set(roomId, edit.shape);
    const alignmentPlacements = Object.fromEntries([...(align ?? [])].map(([roomId, { pose }]) => [roomId,
      { center: pose.center, rotationDeg: pose.rotationDeg, aspect: pose.aspect, dockId: null }]));
    return { boardId, centers, boardCenters, boardPlacements, poses, drag, automations, tracked,
      shapes: Object.fromEntries(shapes), alignmentPlacements, alignmentDirty: Boolean(align?.size),
      legacyCalibration: !profile || profile.legacy,
      calibrated: Boolean(surfaceFor(boardId)) };
  }

  function surfaceFor(boardId) {
    const profile = profiles.get(boardId);
    return profile ? profile.surface : saved.get(boardId)?.surface;
  }

  function profileCalibration(boardId, raw) {
    const rooms = getRooms(boardId);
    const objects = (Array.isArray(raw?.objects) ? raw.objects.slice(0, 32) : []).flatMap(item => {
      const { roomId, center, corners, outline, trackingCorners, aspect, rotationDeg } = item ?? {};
      const room = rooms.find(room => room.id === roomId);
      const object = room?.meta.projectionObject;
      const authoredRotation = projectionObjectRotation(rotationDeg, aspect);
      if (!object || (!object.camera?.artwork && authoredRotation.rotationDeg === undefined) ||
          !isProjectionObjectPoint(center, object.space)) return [];
      const shape = validAspect(aspect) && validProjectionObjectCorners(corners, object.space) ? {
        corners, aspect, ...authoredRotation,
        ...(validProjectionObjectCorners(trackingCorners, object.space) && { trackingCorners }),
        ...(outline?.length === room.polygon.length && validProjectionObjectOutline(outline, object.space) && { outline }),
      } : {};
      return [{ roomId, center, ...shape }];
    });
    return { surface: validProjectionSurface(raw?.surface) ? raw.surface : null, objects };
  }

  function shapeFor(boardId, room, aspect) {
    const profile = profiles.get(boardId);
    const shape = profile?.shapes.get(room.id);
    if (shape) return shape;
    const legacy = profile?.legacy && saved.get(boardId)?.legacyGeometry?.get(room.id);
    if (legacy && validProjectionObjectCorners(legacy.corners, room.meta.projectionObject.space)) {
      const measured = calibrateProjectionObjectShape(room.polygon, legacy, aspect);
      profile.shapes.set(room.id, measured);
      return measured;
    }
    const [x, y] = projectionObjectBounds(room.polygon).center;
    return { aspect, localCorners: projectionObjectCorners(room.polygon).map(([a, b]) => [a - x, b - y]) };
  }

  const update = boardId => publish(frame(boardId));

  function rememberPlacement(boardId, room, pose) {
    const target = savedBoard(boardId);
    target.boardPlacements.set(room.id, pose);
    if (room.meta.projectionObject.space !== "board") target.centers.set(room.id, pose.center);
  }

  function calibratedPlacement(pose, shape) {
    return { center: pose.center, dockId: null,
      ...(shape && { rotationDeg: shape.rotationDeg, aspect: shape.aspect }) };
  }

  function defaultDockPlacement(room) {
    const dock = projectionObjectDock(room, room.meta.projectionObject.defaultDock);
    return dock && { center: dock.at, dockId: dock.id };
  }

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

  function recordPosition(state, candidate, space, frameId) {
    const frameTime = Number(frameId?.split("-")[0]);
    if (!Number.isFinite(frameTime) || frameTime <= state.lastFrame || now() - frameTime > 8000 ||
        (activeDrag?.room.id === state.room.id && !activeDrag.previewOnly)) return false;
    state.lastFrame = frameTime;
    const pending = state.pending;
    state.pending = candidate ? { ...candidate, space } : null;
    if (!candidate || pending?.space !== space || candidate.contactDock !== pending.contactDock ||
        delta(candidate.center, pending.center) >= 0.024) return false;
    const rotating = candidate.rotationDeg !== undefined;
    if (rotating !== (pending.rotationDeg !== undefined)) return false;
    const angleDelta = rotating ? turn(pending.rotationDeg, candidate.rotationDeg) : 0;
    if (Math.abs(angleDelta) >= 10) return false;
    const snappedDock = candidate.dockId && candidate.dockId === pending.dockId ? candidate.dockId : null;
    const center = snappedDock ? candidate.center : candidate.center.map((value, i) => (value + pending.center[i]) / 2);
    const rawAngle = snappedDock ? candidate.rotationDeg : (rotating ? pending.rotationDeg + angleDelta / 2 : undefined);
    const rotationDeg = rotating ? projectionObjectRotation(rawAngle, candidate.aspect).rotationDeg : undefined;
    const camCfg = state.room.meta?.projectionObject?.camera ?? {};
    const posDeadband = Number.isFinite(camCfg.positionDeadband) ? camCfg.positionDeadband : 0.0035;
    const rotDeadband = Number.isFinite(camCfg.rotationDeadbandDeg) ? camCfg.rotationDeadbandDeg : 1.5;
    const sameSpace = state.centerSpace === space && state.center;
    const sameSnappedDock = Boolean(sameSpace && snappedDock && state.dockId === snappedDock);
    const dockSwitched = Boolean(sameSpace && (snappedDock !== (state.dockId ?? null)));
    const steadyPosition = sameSnappedDock || (sameSpace && !dockSwitched && delta(center, state.center) < posDeadband);
    const steadyAngle = sameSnappedDock || (sameSpace && !dockSwitched && (rotating
      ? state.rotationDeg !== undefined && Math.abs(turn(state.rotationDeg, rotationDeg)) < rotDeadband
      : state.rotationDeg === undefined));
    state.contactDock = candidate.contactDock;
    if (steadyPosition && steadyAngle) return false;
    const savedBoardState = saved.get(state.boardId);
    const savedPlacement = space === "board"
      ? (savedBoardState?.boardPlacements?.get(state.room.id) ?? defaultDockPlacement(state.room))
      : null;
    const prevCenter = state.center ?? (space === "board" ? savedPlacement?.center : savedBoardState?.centers?.get(state.room.id)) ?? null;
    const prevDockId = state.dockId ?? savedPlacement?.dockId ?? null;
    const hadTracked = Boolean(state.center);
    if (!steadyPosition) state.center = center;
    if (!steadyAngle) state.rotationDeg = rotationDeg;
    state.dockId = snappedDock;
    state.centerSpace = space;
    state.aspect = candidate.aspect;
    const moveDistance = prevCenter ? delta(center, prevCenter) : 0;
    const dockChanged = Boolean(
      (snappedDock && prevDockId && snappedDock !== prevDockId) ||
      (hadTracked && snappedDock && snappedDock !== prevDockId),
    );
    if (onMove && (moveDistance > 0 || dockChanged)) {
      onMove({
        boardId: state.boardId,
        roomId: state.room.id,
        fromCenter: prevCenter,
        toCenter: center,
        distance: moveDistance,
        fromDockId: prevDockId,
        toDockId: snappedDock,
        dockChanged,
        frameId,
      });
    }
    return true;
  }

  return {
    frame,
    profileCalibration,
    calibrationPreview(boardId, calibration) {
      const current = frame(boardId);
      const measured = new Map(calibration.objects.map(pose => [pose.roomId, pose]));
      current.shapes = Object.create(null);
      current.drag = null;
      current.alignmentPlacements = Object.create(null);
      current.alignmentDirty = false;
      current.legacyCalibration = false;
      current.calibrated = Boolean(calibration.surface);
      for (const room of getRooms(boardId)) {
        const { id, polygon, meta: { projectionObject: object } } = room;
        const pose = measured.get(id);
        delete current.boardCenters[id];
        delete current.poses[id];
        if (pose) {
          const shape = pose.corners ? calibrateProjectionObjectShape(polygon, pose, pose.aspect) : null;
          if (shape) current.shapes[id] = shape;
          current.boardPlacements[id] = calibratedPlacement(pose, shape);
          if (object.space !== "board") current.centers[id] = pose.center;
        } else if (object.camera?.artwork) {
          const placement = defaultDockPlacement(room);
          delete current.centers[id];
          if (placement) current.boardPlacements[id] = placement;
          else delete current.boardPlacements[id];
        }
      }
      current.tracked = [];
      return current;
    },
    editAlignment(boardId, edit) {
      const room = getRooms(boardId).find(item => item.id === edit?.roomId);
      if (!room || typeof edit.rotationDeg !== "number") return false;
      const [pose] = profileCalibration(boardId, { objects: [edit] }).objects;
      if (!pose?.corners || !pose.outline || pose.rotationDeg === undefined) return false;
      let edits = alignEdits.get(boardId);
      if (!edits) alignEdits.set(boardId, edits = new Map());
      edits.set(room.id, { pose, shape: calibrateProjectionObjectShape(room.polygon, pose, pose.aspect) });
      update(boardId);
      return true;
    },
    alignmentDraft(boardId) {
      return [...(alignEdits.get(boardId)?.values() ?? [])].map(edit => edit.pose);
    },
    rememberAlignment(boardId, drafts) {
      if (!drafts.length) return;
      const rooms = getRooms(boardId);
      for (const { roomId, center, rotationDeg, aspect } of drafts) {
        const room = rooms.find(item => item.id === roomId);
        if (room?.meta.projectionObject) rememberPlacement(boardId, room, { center, rotationDeg, aspect, dockId: null });
      }
      save();
      update(boardId);
    },
    discardAlignment(boardId) {
      if (alignEdits.delete(boardId)) update(boardId);
    },
    profileName(boardId) { return profiles.get(boardId)?.name; },
    activateProfile(boardId, name, grid, calibration, { applyPlacement = false } = {}) {
      if (!boardId) return;
      const previous = profiles.get(boardId);
      if (calibration !== undefined || previous?.name !== name) {
        alignEdits.delete(boardId);
        const legacy = name === "autocalibrated" && !calibration;
        const { surface, objects } = profileCalibration(boardId, calibration);
        const shapes = new Map();
        const rooms = getRooms(boardId);
        for (const pose of objects) {
          const room = rooms.find(item => item.id === pose.roomId);
          if (pose.corners) shapes.set(pose.roomId, calibrateProjectionObjectShape(room.polygon, pose, pose.aspect));
          if (applyPlacement) rememberPlacement(boardId, room, calibratedPlacement(pose, shapes.get(pose.roomId)));
        }
        profiles.set(boardId, { name, surface: legacy ? saved.get(boardId)?.surface : surface, shapes, legacy });
        for (const state of tracking.values()) if (state.boardId === boardId) {
          state.center = null;
          state.rotationDeg = undefined;
          state.contactDock = undefined;
          state.dockId = null;
          state.pending = null;
        }
        if (applyPlacement) {
          const measured = new Set(objects.map(pose => pose.roomId));
          for (const room of rooms) {
            const object = room.meta.projectionObject;
            if (!object?.camera?.artwork || measured.has(room.id)) continue;
            const target = savedBoard(boardId);
            target.centers.delete(room.id);
            target.legacyGeometry?.delete(room.id);
            const placement = defaultDockPlacement(room);
            if (placement) target.boardPlacements.set(room.id, placement);
            else target.boardPlacements.delete(room.id);
          }
          save();
        }
        bindingRevision++;
        update(boardId);
      }
      if (!profiles.has(boardId)) profiles.set(boardId, { name, shapes: new Map() });
      const profile = profiles.get(boardId);
      profile.remap = null;
      if (!grid?.srcXs || !grid.srcYs || !grid.points) return;
      const points = grid.srcYs.map(() => Array(grid.srcXs.length).fill(null));
      for (const point of grid.points) if (points[point.row]) points[point.row][point.col] = point;
      if (points.every(row => row.every(Boolean))) {
        profile.remap = (x, y) => gridPoint({ srcXs: grid.srcXs, srcYs: grid.srcYs, points }, x, y);
      }
    },
    get bindingRevision() { return bindingRevision; },
    bindings(boardId) {
      return [...tracking.values()].filter(state => state.boardId === boardId).map(state => ({
        roomId: state.room.id, ...state.room.meta.projectionObject.camera,
      }));
    },
    boardPolygons(boardId) {
      const current = frame(boardId);
      const zones = Object.create(null);
      for (const room of getRooms(boardId)) {
        const object = room?.meta?.projectionObject;
        if (!object || object.space !== "board" || !Array.isArray(room.polygon) || room.polygon.length < 3) continue;
        const shape = current.shapes && Object.hasOwn(current.shapes, room.id) ? current.shapes[room.id] : undefined;
        const trackedPose = current.poses && Object.hasOwn(current.poses, room.id) && current.poses[room.id]?.space === "board"
          ? current.poses[room.id] : null;
        const trackedCenter = current.boardCenters && Object.hasOwn(current.boardCenters, room.id)
          ? current.boardCenters[room.id] : null;
        const placed = current.boardPlacements && Object.hasOwn(current.boardPlacements, room.id)
          ? current.boardPlacements[room.id] : object.placement;
        const dock = resolveProjectionObjectDock(room,
          projectionObjectDock(room, placed ? placed.dockId : object.defaultDock), shape, shape?.aspect ?? placed?.aspect ?? 1);
        let pose = trackedPose ?? (trackedCenter ? { center: trackedCenter } : dock
          ? { center: dock.at, ...projectionObjectRotation(dock.rotationDeg ?? 0, shape?.aspect ?? placed?.aspect ?? 1) }
          : placed ?? { center: projectionObjectBounds(room.polygon).center });
        if (shape) {
          pose = { ...pose, corners: undefined, localCorners: shape.localCorners, aspect: shape.aspect,
            localOutline: shape.localOutline, rotationDeg: pose.rotationDeg ?? shape.rotationDeg ?? 0 };
        }
        zones[room.id] = placeProjectionObjectPose(room.polygon, pose, "board");
      }
      return zones;
    },
    syncCamera(boardId) {
      if (!boardId) return;
      const calibrated = Boolean(surfaceFor(boardId));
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
    drag(owner, activeBoard, { boardId, roomId, phase, center, rotationDeg, aspect, rotate, previewOnly = false } = {}) {
      if (activeBoard !== boardId || typeof roomId !== "string") return;
      if (phase === "start") {
        if (activeDrag) return;
        const room = getRooms(boardId).find(item => item.id === roomId);
        if (!room || !isProjectionObjectPoint(center, room.meta.projectionObject.space)) return;
        const rotation = projectionObjectRotation(rotationDeg, aspect);
        if (rotation.aspect && profiles.get(boardId)?.legacy) shapeFor(boardId, room, rotation.aspect);
        const shape = alignEdits.get(boardId)?.get(roomId)?.shape ?? profiles.get(boardId)?.shapes.get(roomId);
        const freeRotation = rotate === true || previewOnly === true;
        activeDrag = { boardId, room, owner, rotate: freeRotation, shape, previewOnly: previewOnly === true,
          placement: snapProjectionObject(room, center, rotation, !freeRotation, shape) };
      } else {
        if (activeDrag?.owner !== owner || activeDrag.room.id !== roomId) return;
        if (phase === "cancel" || (phase === "end" && activeDrag.previewOnly)) return clearDrag();
        const { room } = activeDrag;
        const { space } = room.meta.projectionObject;
        if (!["move", "end"].includes(phase) || !isProjectionObjectPoint(center, space)) return;
        const rotation = projectionObjectRotation(rotationDeg, aspect);
        activeDrag.placement = snapProjectionObject(room, center, rotation, !activeDrag.rotate, activeDrag.shape);
        if (phase === "end") {
          const tracked = tracking.get(roomId);
          if (tracked?.key) {
            tracked.center = null;
            tracked.pending = null;
          } else {
            tracking.delete(roomId);
          }
          rememberPlacement(boardId, room, activeDrag.placement);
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
      if (!room?.meta.projectionObject.camera || !surfaceFor(boardId) || activeDrag?.room.id === roomId) return;
      tracking.set(roomId, { boardId, room, lastFrame: 0 });
      update(boardId);
    },
    rememberSurface(boardId, surface, placements = []) {
      const target = savedBoard(boardId);
      target.surface = validProjectionSurface(surface) ? surface : null;
      for (const state of tracking.values()) {
        if (state.boardId !== boardId) continue;
        state.center = null;
        state.rotationDeg = undefined;
        state.contactDock = undefined;
        state.dockId = null;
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
      const surface = surfaceFor(boardId);
      const remap = profiles.get(boardId)?.remap;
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
        const boardSpace = object.space === "board";
        const space = boardSpace && (remap || isProjectionObjectPoint(reading.boardCenter, "board")) ? "board" : "projector";
        const center = space === "board" ? (projected && remap
          ? boardPointAtProjection(remap, projected) : reading.boardCenter) : projected;
        let corners = projectedCorners;
        if (space === "board") {
          corners = remap && validProjectionObjectCorners(projectedCorners)
            ? projectedCorners.map(point => boardPointAtProjection(remap, point)) : reading.boardCorners;
        }
        let candidate = isProjectionObjectPoint(center, space) && state.rotationDeg === undefined ? { center } : null;
        if (validProjectionObjectCorners(corners, space)) {
          const aspect = space === "board" && validAspect(reading.boardAspect) ? reading.boardAspect : DEFAULT_PROJECTOR_ASPECT;
          const shape = shapeFor(boardId, state.room, aspect);
          candidate = fitProjectionObjectPose(shape.localTrackingCorners ?? shape.localCorners, corners, shape.aspect);
          if (space === "board" && !shape.localOutline) {
            candidate = alignRigidProjectionObjectToDock(state.room, candidate, shape.localCorners, state.contactDock);
          }
          if (object.camera?.snapToDocks === true && candidate?.center) {
            const snapped = snapProjectionObject(
              state.room,
              candidate.center,
              { rotationDeg: candidate.rotationDeg, aspect: candidate.aspect },
              true,
              shape,
            );
            if (snapped?.dockId) {
              candidate = {
                ...candidate,
                center: snapped.center,
                rotationDeg: snapped.rotationDeg ?? 0,
                aspect: snapped.aspect ?? candidate.aspect,
                dockId: snapped.dockId,
                contactDock: snapped.dockId,
              };
            }
          }
        }
        changed = recordPosition(state, isProjectionObjectPoint(candidate?.center, space) ? candidate : null, space, frameId) || changed;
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
      const surface = surfaceFor(boardId);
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
        changed = recordPosition(state, center && { center }, "projector", model.frameId) || changed;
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
    surfaceFor,
  };
}
