import { boardPointAtProjection, calibrateProjectionObjectShape, clampProjectionObjectCenter, isProjectionObjectPoint, normalizeProjectionObject,
  placeProjectionObject, placeProjectionObjectPose, projectionObjectBounds, projectionObjectCorners,
  projectionObjectDock, projectionObjectRotation, resolveProjectionObjectDock, snapProjectionObject } from "../../lib/domain/projection-objects.js";
import { createProjectionObjectAlignEditor } from "./projection-object-align-editor.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const frames = new Map();
let calibrationPreview;
const points = polygon => polygon.map(([x, y]) => `${1000 * x},${1000 * y}`).join(" ");
const objectRooms = board => board?.rooms?.filter(room => room.meta?.projectionObject && room.polygon?.length >= 3) ?? [];
const hasAlignmentEdits = boardId => frames.get(boardId)?.alignmentDirty === true;
let controls;
let outputOutline;
let outputEditor;
let dashboardPlacement = getPlacement;
let getBoardAspect = () => 1;
let mapToProjector = (x, y) => ({ x, y });
const project = ([x, y]) => {
  const point = mapToProjector(x, y);
  return [point.x, point.y];
};
const unproject = point => boardPointAtProjection(mapToProjector, point);

function svgElement(name, attributes = {}) {
  const node = document.createElementNS(SVG_NS, name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
}

function profileShape(frame, room) {
  return frame?.shapes && Object.hasOwn(frame.shapes, room.id) ? frame.shapes[room.id] : undefined;
}

function savedPlacement(boardId, room, frame = frames.get(boardId)) {
  const object = room.meta.projectionObject;
  const alignment = frame?.alignmentPlacements && Object.hasOwn(frame.alignmentPlacements, room.id)
    ? frame.alignmentPlacements[room.id] : null;
  if (alignment) return withProfileShape(frame, room, alignment);
  const center = frame?.centers && Object.hasOwn(frame.centers, room.id) ? frame.centers[room.id] : null;
  const pose = frame?.poses && Object.hasOwn(frame.poses, room.id) ? frame.poses[room.id] : null;
  const saved = frame?.boardPlacements && Object.hasOwn(frame.boardPlacements, room.id)
    ? frame.boardPlacements[room.id] : object.placement;
  const shape = profileShape(frame, room);
  const aspect = shape?.aspect ?? saved?.aspect ??
    (object.space === "board" ? getBoardAspect() : window.innerWidth / window.innerHeight);
  const dock = resolveProjectionObjectDock(room, projectionObjectDock(room, saved ? saved.dockId : object.defaultDock), shape, aspect);
  const placed = dock ? { ...saved, center: dock.at, dockId: dock.id, corners: undefined,
    ...projectionObjectRotation(dock.rotationDeg ?? 0, aspect) }
    : saved ?? { center: object.space !== "board" && center ? center : projectionObjectBounds(room.polygon).center };
  if (pose) {
    const position = object.space === "board" && pose.space !== "board" ? unproject(pose.center) : pose.center;
    return withProfileShape(frame, room, { ...pose, center: position });
  }
  const withCenter = position => withProfileShape(frame, room, { ...placed, center: position, dockId: null, corners: undefined });
  if (object.space !== "board") {
    if (center && frame.tracked.includes(room.id)) return withCenter(center);
  } else {
    if (frame?.boardCenters && Object.hasOwn(frame.boardCenters, room.id)) return withCenter(frame.boardCenters[room.id]);
    if (center && frame.tracked.includes(room.id)) return withCenter(unproject(center));
  }
  return withProfileShape(frame, room, placed);
}

function withProfileShape(frame, room, pose) {
  const shape = profileShape(frame, room);
  if (shape) return { ...pose, corners: undefined, localCorners: shape.localCorners, aspect: shape.aspect,
    localOutline: shape.localOutline,
    localTrackingCorners: shape.localTrackingCorners,
    rotationDeg: pose.rotationDeg ?? (pose.corners ? shape.rotationDeg : 0) };
  return frame?.legacyCalibration === false && pose.corners ? { ...pose, corners: undefined } : pose;
}

function getPlacement(boardId, room) {
  const frame = calibrationPreview?.boardId === boardId ? calibrationPreview : frames.get(boardId);
  const drag = frame?.drag;
  return drag?.roomId === room.id && !drag.previewOnly ? withProfileShape(frame, room, drag) : savedPlacement(boardId, room, frame);
}

function getGeometry(boardId, room, output, placement) {
  const { space } = room.meta.projectionObject;
  const pose = placement ?? (output ? getPlacement(boardId, room) : dashboardPlacement(boardId, room));
  const map = output ? (space === "board" ? project : null) : (space === "board" ? null : unproject);
  const polygon = placeProjectionObjectPose(room.polygon, pose, space);
  const corners = projectionObjectCorners(room.polygon, pose, space);
  return map ? { polygon: polygon.map(map), corners: corners.map(map) } : { polygon, corners };
}

function getPolygon(boardId, room) {
  return getGeometry(boardId, room, true).polygon;
}

function showOutputOutline(board, aligning, showDrag, commit) {
  const drag = frames.get(board?.id)?.drag;
  const rooms = objectRooms(board).filter(room => aligning || (showDrag && room.id === drag?.roomId));
  if (!rooms.length) {
    outputOutline?.remove();
    outputOutline = null;
    outputEditor = null;
    return;
  }
  if (!outputOutline) {
    outputOutline = svgElement("svg", {
      id: "projection-object-output-outline", viewBox: "0 0 1000 1000", preserveAspectRatio: "none",
    });
    document.body.append(outputOutline);
  }
  if (aligning && commit) {
    if (!outputEditor) {
      outputOutline.replaceChildren();
      outputOutline.removeAttribute("aria-hidden");
      outputEditor = createProjectionObjectAlignEditor(outputOutline, {
        geometry: (boardId, room) => getGeometry(boardId, room, true), commit,
      });
    }
    outputEditor.render(board, rooms);
    return;
  }
  outputEditor = null;
  outputOutline.setAttribute("aria-hidden", "true");
  outputOutline.replaceChildren(...rooms.map(room => svgElement("polygon", {
    "data-room-id": room.id, points: points(getGeometry(board.id, room, true,
      drag?.previewOnly && drag.roomId === room.id ? withProfileShape(frames.get(board.id), room, drag) : undefined).polygon),
  })));
}

function init({ output, board, active, editing = () => false, aligning = () => false, showDrag = true,
  handleScale = () => 1, selectedId, remap, send,
  selectTarget, quickToggle, saveRoom }) {
  mapToProjector = remap;
  getBoardAspect = () => {
    const { imageWidth, imageHeight } = board() ?? {};
    return imageWidth > 0 && imageHeight > 0 ? imageWidth / imageHeight : 1;
  };
  function commitAlignment(boardId, room, geometry) {
    const { space } = room.meta.projectionObject;
    const pose = getPlacement(boardId, room);
    const aspect = pose.aspect ?? (space === "board" ? getBoardAspect() : window.innerWidth / window.innerHeight);
    const toRoom = output && space === "board" ? unproject
      : !output && space !== "board" ? project : point => point;
    const trackingCorners = projectionObjectCorners(room.polygon, pose.localTrackingCorners
      ? { ...pose, localCorners: pose.localTrackingCorners } : pose, space);
    return send?.({ type: "projection-object-align", boardId, roomId: room.id, center: pose.center,
      aspect, rotationDeg: pose.rotationDeg ?? 0, trackingCorners,
      corners: geometry.corners.map(toRoom), outline: geometry.polygon.map(toRoom),
    });
  }
  if (output) {
    controls = () => showOutputOutline(board(), aligning(), showDrag, send && commitAlignment);
    return;
  }

  const byId = id => document.getElementById(id);
  const svg = byId("projection-object-layout");
  const alignSave = byId("projection-object-align-save");
  const alignDiscard = byId("projection-object-align-discard");
  const alignEditor = createProjectionObjectAlignEditor(svg, {
    geometry: (boardId, room) => getGeometry(boardId, room, false), commit: commitAlignment,
  });
  const stage = svg.parentElement;
  const shapes = svg.querySelector(".projection-object-shapes");
  const docksLayer = svg.querySelector(".projection-object-docks");
  const feedback = byId("projection-object-feedback");
  const settings = byId("projection-object-settings");
  const settingsHost = byId("projection-object-settings-host");
  const settingsEmpty = byId("projection-object-settings-empty");
  const settingsTarget = byId("projection-object-settings-target");
  const settingsAnchor = document.createComment("Dashboard object placement");
  settings.before(settingsAnchor);
  const cameraStatus = byId("projection-object-camera-status");
  const status = byId("projection-object-status");
  const modelSelect = byId("projection-object-model");
  const classSelect = byId("projection-object-class");
  const cameraSnap = byId("projection-object-camera-snap");
  const positionDeadband = byId("projection-object-position-deadband");
  const rotationDeadband = byId("projection-object-rotation-deadband");
  const size = [byId("projection-object-width"), byId("projection-object-height")];
  const imageInput = byId("projection-object-image");
  const snapEnabled = byId("projection-object-snap-enabled");
  const dockSelect = byId("projection-object-dock");
  const moveDock = byId("projection-object-move-dock");
  const defaultDock = byId("projection-object-default-dock");
  const dockLabel = byId("projection-object-dock-label");
  const dockAt = [byId("projection-object-dock-x"), byId("projection-object-dock-y")];
  const dockRadius = [byId("projection-object-dock-rx"), byId("projection-object-dock-ry")];
  const dockAngle = byId("projection-object-dock-angle");
  const dockContact = byId("projection-object-dock-contact");
  const dockHelp = byId("projection-object-dock-help");
  const cameraSwitch = byId("camera-automation-switch");
  const cameraLocked = () => cameraSwitch.getAttribute("aria-checked") === "true";

  let drag;
  let dockDrag;
  dashboardPlacement = (boardId, room) => drag?.started && drag.boardId === boardId && drag.room.id === room.id
    ? drag.placement : getPlacement(boardId, room);
  let keepDrag;
  let pendingMove;
  let feedbackTimer;
  let signature;
  let definitions = [];
  let tileNumber = 0;
  const tiles = new Map();
  let editorRoom;
  let editorBoard;
  let draft;
  let models;
  const selectedRoom = () => {
    const rooms = objectRooms(board());
    return editing() ? rooms.find(room => room.id === settingsTarget.value) ?? rooms[0]
      : rooms.find(room => room.id === selectedId());
  };

  function showFeedback(message, transient = false) {
    clearTimeout(feedbackTimer);
    if (feedback.textContent !== message) feedback.textContent = message;
    feedback.hidden = !message;
    if (transient) feedbackTimer = setTimeout(() => { feedback.hidden = true; }, 2500);
  }

  function showClasses(value) {
    const classes = new Set((models ?? []).find(model => model.id === modelSelect.value)?.classes ?? []);
    if (value) classes.add(value);
    classSelect.replaceChildren(new Option("Select class", ""), ...[...classes].sort().map(kind => new Option(kind, kind)));
    classSelect.value = value ?? "";
    classSelect.disabled = !modelSelect.value || modelSelect.value === "artwork:";
  }

  function showModels(binding) {
    const list = [...(models ?? [])];
    if (binding?.modelId && !list.some(model => model.id === binding.modelId)) list.push({ id: binding.modelId, name: binding.modelId });
    modelSelect.replaceChildren(new Option("None", ""), new Option("Match object artwork", "artwork:"),
      ...list.map(model => new Option(model.name, model.id)));
    modelSelect.value = binding?.artwork ? "artwork:" : binding?.modelId ?? "";
    showClasses(binding?.className);
  }

  function showDockFields() {
    const dock = draft?.docks.find(point => point.id === dockSelect.value);
    dockLabel.value = dock?.label ?? "";
    [...dockAt, ...dockRadius].forEach((input, i) => {
      input.disabled = !dock;
      input.value = dock ? Number((100 * [...dock.at, ...dock.radius][i]).toFixed(3)) : "";
    });
    for (const input of dockAt) {
      input.min = draft?.space === "board" ? -50 : 0;
      input.max = draft?.space === "board" ? 150 : 100;
    }
    dockLabel.disabled = !dock;
    dockAngle.disabled = !dock;
    dockAngle.value = dock ? Number((dock.rotationDeg ?? 0).toFixed(3)) : "";
    dockContact.disabled = !dock;
    dockContact.value = dock?.alignEdge ?? "";
    moveDock.disabled = !dock;
    byId("projection-object-remove-dock").disabled = !dock;
  }

  function showDocks(id = dockSelect.value) {
    const options = () => draft.docks.map(dock => new Option(dock.label, dock.id));
    dockSelect.replaceChildren(...options());
    if (draft.docks.some(dock => dock.id === id)) dockSelect.value = id;
    defaultDock.replaceChildren(new Option("Object position", ""), ...options());
    defaultDock.value = draft.defaultDock ?? "";
    showDockFields();
  }

  function saveDockFields() {
    const dock = draft?.docks.find(point => point.id === dockSelect.value);
    if (!dock) return true;
    if ([...dockAt, ...dockRadius, dockAngle].some(input => !input.reportValidity() || !Number.isFinite(input.valueAsNumber))) return false;
    dock.label = dockLabel.value.trim() || dock.id;
    dock.at = dockAt.map(input => input.valueAsNumber / 100);
    dock.radius = dockRadius.map(input => input.valueAsNumber / 100);
    dock.rotationDeg = dockAngle.valueAsNumber;
    dock.alignEdge = dockContact.value || undefined;
    return true;
  }

  function setEditor(boardId, room) {
    if (editorRoom === room && editorBoard === boardId) return;
    editorRoom = room;
    editorBoard = boardId;
    settings.hidden = !room;
    if (!room) return;
    const object = room.meta.projectionObject;
    draft = { ...structuredClone(object), docks: structuredClone(object.docks ?? []) };
    snapEnabled.checked = object.snapEnabled !== false;
    const { left, right, top, bottom } = projectionObjectBounds(room.polygon);
    size[0].value = Number(((right - left) * 100).toFixed(3));
    size[1].value = Number(((bottom - top) * 100).toFixed(3));
    imageInput.value = "";
    showModels(object.camera);
    if (cameraSnap) cameraSnap.checked = object.camera?.snapToDocks === true;
    if (positionDeadband) {
      positionDeadband.value = Number.isFinite(object.camera?.positionDeadband)
        ? Number((object.camera.positionDeadband * 100).toFixed(2)) : "";
    }
    if (rotationDeadband) {
      rotationDeadband.value = Number.isFinite(object.camera?.rotationDeadbandDeg)
        ? Number(object.camera.rotationDeadbandDeg.toFixed(2)) : "";
    }
    showDocks();
    status.textContent = "";
  }

  function renderTile(room, placement, selected, showOutline) {
    const object = room.meta.projectionObject;
    const shape = placeProjectionObjectPose(room.polygon, placement, object.space);
    const polygon = object.space === "board" ? shape : shape.map(unproject);
    const path = points(polygon);
    const dock = projectionObjectDock(room, placement.dockId);
    const name = dock ? `${room.name} · ${dock.label}` : room.name;
    let tile = tiles.get(room.id);
    if (!tile || tile.imageSrc !== object.imageSrc) {
      tile?.group.remove();
      const group = svgElement("g", { class: "projection-object-tile", "data-room-id": room.id, role: "button", tabindex: 0 });
      const title = svgElement("title");
      const outline = svgElement("polygon");
      const handle = svgElement("g", { class: "projection-object-rotate", "aria-label": "Rotate object" });
      handle.append(svgElement("ellipse"), svgElement("text"));
      handle.lastElementChild.textContent = "↻";
      const tip = svgElement("title");
      tip.textContent = "Drag to rotate";
      handle.append(tip);
      group.append(title);
      tile = { group, title, outline, handle, imageSrc: object.imageSrc };
      if (object.imageSrc) {
        const clipId = `projection-object-clip-${++tileNumber}`;
        const clip = svgElement("clipPath", { id: clipId });
        tile.mask = svgElement("polygon");
        clip.append(tile.mask);
        const art = svgElement("g", { "clip-path": `url(#${clipId})` });
        tile.image = svgElement("image", { href: object.imageSrc, width: 1000, height: 1000, preserveAspectRatio: "none" });
        art.append(tile.image);
        group.classList.add("has-artwork");
        group.append(clip, art, outline);
      } else {
        tile.label = svgElement("text");
        group.append(outline, tile.label);
      }
      group.append(handle);
      shapes.append(group);
      tiles.set(room.id, tile);
    }
    tile.group.classList.toggle("selected", selected);
    tile.group.classList.toggle("snapping", Boolean(drag?.started && drag.room.id === room.id && dock));
    tile.group.dataset.dockId = dock?.id ?? "";
    tile.group.setAttribute("tabindex", showOutline || editing() ? "-1" : "0");
    tile.group.setAttribute("aria-label", name);
    tile.title.textContent = name;
    tile.outline.setAttribute("points", path);
    const bounds = projectionObjectBounds(polygon);
    const showHandle = selected && !editing() && !cameraLocked() && (!drag?.started || drag.rotate);
    tile.handle.toggleAttribute("hidden", !showHandle);
    if (showHandle) {
      const rect = svg.getBoundingClientRect();
      const rx = 10000 / Math.max(1, rect.width), ry = 10000 / Math.max(1, rect.height);
      tile.handle.setAttribute("transform", `translate(${bounds.right * 1000 + rx * 1.3} ${bounds.top * 1000 + ry})`);
      tile.handle.firstElementChild.setAttribute("rx", rx);
      tile.handle.firstElementChild.setAttribute("ry", ry);
    }
    if (tile.image) {
      tile.mask.setAttribute("points", path);
      const corners = projectionObjectCorners(room.polygon, placement, object.space);
      const [[x, y], [a, b], , [c, d]] = object.space === "board" ? corners : corners.map(unproject);
      tile.image.setAttribute("transform", `matrix(${a - x} ${b - y} ${c - x} ${d - y} ${x * 1000} ${y * 1000})`);
    } else {
      const [x, y] = projectionObjectBounds(polygon).center;
      tile.label.setAttribute("x", x * 1000);
      tile.label.setAttribute("y", y * 1000);
      tile.label.textContent = room.name;
    }
  }

  function reserveTableSpace(rooms) {
    const margins = { left: 0, top: 0, right: 0, bottom: 0 };
    for (const room of rooms) {
      const { space, placement, docks = [] } = room.meta.projectionObject;
      const shape = profileShape(frames.get(board()?.id), room);
      // Fitting the board to a live pose resizes the animation canvas on drop.
      const dockPoses = docks.map(authored => {
        const dock = resolveProjectionObjectDock(room, authored, shape);
        return { ...shape, center: dock.at, rotationDeg: dock.rotationDeg ?? 0,
          aspect: shape?.aspect ?? (space === "board" ? getBoardAspect() : window.innerWidth / window.innerHeight) };
      });
      const boardPolygons = [placement, ...dockPoses].map(pose => {
        const polygon = placeProjectionObjectPose(room.polygon, pose, space);
        return space === "board" ? polygon : polygon.map(unproject);
      });
      for (const polygon of boardPolygons) {
        const bounds = projectionObjectBounds(polygon);
        margins.left = Math.max(margins.left, -bounds.left);
        margins.top = Math.max(margins.top, -bounds.top);
        margins.right = Math.max(margins.right, bounds.right - 1);
        margins.bottom = Math.max(margins.bottom, bounds.bottom - 1);
      }
    }
    const xenoMargins = window.TT_BEAMER_XENO_HUD?.getTableMarginRequirement?.(board()?.id);
    if (xenoMargins) {
      margins.left = Math.max(margins.left, Number(xenoMargins.left) || 0);
      margins.top = Math.max(margins.top, Number(xenoMargins.top) || 0);
      margins.right = Math.max(margins.right, Number(xenoMargins.right) || 0);
      margins.bottom = Math.max(margins.bottom, Number(xenoMargins.bottom) || 0);
    }
    stage.classList.toggle("has-projection-margin", Object.values(margins).some(value => value > 0.001));
    for (const [side, value] of Object.entries(margins)) stage.style.setProperty(`--projection-margin-${side}`, value.toFixed(5));
  }

  function render() {
    const current = board();
    const showOutline = aligning();
    const editObjects = editing();
    const showActions = showOutline && hasAlignmentEdits(current?.id);
    if (alignSave) alignSave.hidden = !showActions;
    if (alignDiscard) alignDiscard.hidden = !showActions;
    const rooms = active() || showOutline || editObjects ? objectRooms(current) : [];
    if (drag && (!active() || showOutline || !rooms.length || drag.boardId !== current.id || (drag.started && cameraLocked()))) {
      finish("cancel");
      return;
    }
    const visible = rooms.length > 0;
    svg.toggleAttribute("hidden", !visible);
    svg.classList.toggle("show-align-outlines", showOutline);
    stage.classList.toggle("has-projection-objects", visible);
    if (editObjects && settings.parentElement !== settingsHost) settingsHost.append(settings);
    if (!editObjects && settings.parentElement === settingsHost) settingsAnchor.after(settings);
    settingsHost.hidden = !editObjects || !visible;
    settingsEmpty.hidden = !editObjects || visible;
    const selected = visible && !showOutline ? selectedRoom() : null;
    if (editObjects) {
      if (settingsTarget.length !== rooms.length ||
          rooms.some((room, i) => settingsTarget.options[i]?.value !== room.id || settingsTarget.options[i].text !== room.name)) {
        settingsTarget.replaceChildren(...rooms.map(room => new Option(room.name, room.id)));
      }
      if (selected) settingsTarget.value = selected.id;
    }
    setEditor(current?.id, selected);
    const frame = frames.get(current?.id);
    cameraStatus.hidden = !selected?.meta.projectionObject.camera;
    if (!cameraStatus.hidden) {
      const state = cameraSwitch.getAttribute("aria-checked") !== "true" ? "Camera Effects off"
        : frame?.tracked.includes(selected.id) ? "Camera position confirmed"
        : frame?.automations.includes(selected.id) ? "Looking for the object"
        : "Run Auto calibrate to map this object";
      if (cameraStatus.textContent !== state) cameraStatus.textContent = state;
    }
    if (!visible) feedback.hidden = true;
    const placements = rooms.map(room => dashboardPlacement(current.id, room));
    alignEditor.render(current, showOutline ? rooms : []);
    const editDocks = editObjects && settings.open && selected && draft?.docks.length > 0;
    dockHelp.hidden = !editDocks;
    if (dockDrag && (!editDocks || dockDrag.room !== selected)) endDockDrag();
    const guideRoom = editDocks ? selected : drag?.started && !drag.rotate ? drag.room : null;
    const guideObject = guideRoom?.meta.projectionObject;
    const guideShape = editDocks ? profileShape(frame, selected) : drag?.shape;
    const guideAspect = editDocks ? savedPlacement(current.id, selected).aspect ??
      (guideObject.space === "board" ? getBoardAspect() : window.innerWidth / window.innerHeight) : drag?.aspect;
    const guides = (editDocks ? draft.docks : guideObject?.snapEnabled !== false ? guideObject?.docks ?? [] : [])
      .map(dock => resolveProjectionObjectDock(guideRoom, dock, guideShape, guideAspect));
    const highlightedDock = editDocks ? dockSelect.value : drag?.placement.dockId;
    const locked = cameraLocked();
    svg.classList.toggle("is-camera-locked", locked);
    const frameRect = editDocks && svg.getBoundingClientRect();
    const handleRadius = editDocks ? 8500 * handleScale() : 0;
    const xenoMargins = window.TT_BEAMER_XENO_HUD?.getTableMarginRequirement?.(current?.id) ?? null;
    const key = JSON.stringify([current?.id, selected?.id, showOutline, placements,
      drag?.started ? drag.room.id : null, guides, highlightedDock, frameRect && [frameRect.width, frameRect.height],
      handleRadius, locked, project([0, 0]), project([1, 1]), xenoMargins]);
    const nextDefinitions = rooms.flatMap(room => [room.id, room.name, room.polygon, room.meta.projectionObject]);
    if (signature === key && definitions.length === nextDefinitions.length &&
        definitions.every((value, i) => value === nextDefinitions[i])) return;
    signature = key;
    definitions = nextDefinitions;
    if (!drag) reserveTableSpace(rooms);
    const visibleIds = new Set(rooms.map(room => room.id));
    for (const [id, tile] of tiles) {
      if (visibleIds.has(id)) continue;
      tile.group.remove();
      tiles.delete(id);
    }
    rooms.forEach((room, i) => renderTile(room, placements[i], selected === room, showOutline));
    const overlays = guides.map(dock => {
      const boardSpace = guideObject.space === "board";
      const [x, y] = boardSpace ? dock.at : unproject(dock.at);
      const ready = highlightedDock === dock.id;
      const anchor = svgElement("g", { class: ready ? "projection-dock ready" : "projection-dock", "data-dock-id": dock.id });
      const [rx, ry] = dock.radius;
      if (!editDocks && (x < 0 || x > 1 || y < 0 || y > 1)) anchor.setAttribute("clip-path", "url(#projection-dock-board-exterior)");
      if (boardSpace) {
        anchor.append(svgElement("ellipse", { cx: x * 1000, cy: y * 1000, rx: rx * 1000, ry: ry * 1000 }));
      } else {
        const boundary = Array.from({ length: 32 }, (_, i) => {
          const angle = i * Math.PI / 16;
          return unproject([dock.at[0] + rx * Math.cos(angle), dock.at[1] + ry * Math.sin(angle)]);
        });
        anchor.append(svgElement("polygon", { points: points(boundary) }));
      }
      const label = svgElement("text", { x: x * 1000, y: y * 1000 - (editDocks ? 20 : 0) });
      label.textContent = dock.label;
      anchor.append(label);
      return anchor;
    });
    if (editDocks) {
      const selectedDock = guides.find(dock => dock.id === highlightedDock);
      if (selectedDock) {
        const polygon = placeProjectionObjectPose(selected.polygon, { ...guideShape, center: selectedDock.at,
          rotationDeg: selectedDock.rotationDeg ?? 0, aspect: guideAspect }, guideObject.space);
        overlays.unshift(svgElement("polygon", { class: "projection-dock-object-outline",
          points: points(guideObject.space === "board" ? polygon : polygon.map(unproject)) }));
      }
      for (const dock of guides) {
        const [x, y] = dock.at;
        const handle = (name, title, at) => {
          const [u, v] = guideObject.space === "board" ? at : unproject(at);
          const element = svgElement("ellipse", { class: "projection-dock-handle", "data-dock-id": dock.id,
            "data-dock-handle": name, "aria-label": `${title} ${dock.label}`, tabindex: "0",
            cx: u * 1000, cy: v * 1000, rx: handleRadius / Math.max(1, frameRect.width),
            ry: handleRadius / Math.max(1, frameRect.height) });
          const tooltip = svgElement("title");
          tooltip.textContent = `${title} ${dock.label}`;
          element.append(tooltip);
          return element;
        };
        overlays.push(handle("move", "Move", dock.at));
        if (dock !== selectedDock) continue;
        overlays.push(handle("x", "Change horizontal snap radius for", [x + dock.radius[0], y]));
        overlays.push(handle("y", "Change vertical snap radius for", [x, y + dock.radius[1]]));
        const angle = (dock.rotationDeg ?? 0) * Math.PI / 180;
        const arm = Math.max(.035, dock.radius[1] + .018);
        overlays.push(handle("rotate", "Rotate", [x + Math.sin(angle) * arm / guideAspect, y - Math.cos(angle) * arm]));
      }
    }
    docksLayer.replaceChildren(...overlays);
  }

  function setEffectiveDock(room, dock, center, aspect) {
    const shape = profileShape(frames.get(board().id), room);
    const trial = resolveProjectionObjectDock(room, { ...dock, at: center }, shape, aspect);
    const authored = center.map((value, i) => 2 * value - trial.at[i]);
    if (isProjectionObjectPoint(authored, room.meta.projectionObject.space)) dock.at = authored;
  }

  function tellServer(phase) {
    const { rotationDeg, aspect } = drag.rotation;
    return send({ type: "projection-object-drag", phase, boardId: drag.boardId, roomId: drag.room.id,
      center: drag.raw, rotate: drag.rotate, rotationDeg, aspect });
  }

  function applyHistoryPose(boardId, room, pose, label) {
    if (!send || !pose?.center) return;
    const payload = {
      type: "projection-object-drag",
      boardId,
      roomId: room.id,
      center: pose.center,
      rotate: true,
      rotationDeg: pose.rotationDeg ?? 0,
      aspect: pose.aspect,
    };
    send({ ...payload, phase: "start" });
    const ok = send({ ...payload, phase: "end" });
    if (ok && label) showFeedback(label, true);
  }

  function finish(phase) {
    if (!drag) return;
    const { room, placement, boardId, before, raw, rotation } = drag;
    const sent = drag.started && tellServer(phase);
    clearInterval(keepDrag);
    clearTimeout(pendingMove);
    pendingMove = undefined;
    drag = null;
    svg.classList.remove("is-dragging");
    const dock = projectionObjectDock(room, placement.dockId);
    if (phase === "end" && sent && before && window.TT_BEAMER_DASHBOARD_UNDO?.push) {
      const after = {
        center: [...(placement.center ?? raw)],
        rotationDeg: placement.rotationDeg ?? rotation.rotationDeg ?? 0,
        aspect: rotation.aspect,
      };
      const moved = Math.hypot(after.center[0] - before.center[0], after.center[1] - before.center[1]) > 1e-4;
      const rotated = Math.abs((after.rotationDeg ?? 0) - (before.rotationDeg ?? 0)) > 0.25;
      if (moved || rotated) {
        window.TT_BEAMER_DASHBOARD_UNDO.setActiveBoardId(boardId);
        window.TT_BEAMER_DASHBOARD_UNDO.push({
          boardId,
          label: `Move ${room.name}`,
          undo: () => applyHistoryPose(boardId, room, before, `Undid: ${room.name}`),
          redo: () => applyHistoryPose(boardId, room, after, `Redid: ${room.name}`),
        });
      }
    }
    showFeedback(phase === "end" ? (sent ? (dock ? `${room.name} docked at ${dock.label}` : `${room.name} placed`)
      : "Projector connection interrupted.") : "", true);
    render();
  }

  function pointer(event) {
    const rect = svg.getBoundingClientRect();
    return [(event.clientX - rect.left) / rect.width, (event.clientY - rect.top) / rect.height];
  }

  function dockPointer(event, space) {
    const point = pointer(event);
    return space === "board" ? point : project(point);
  }

  function moveDockHandle(event) {
    const { room, dock, mode, start, center, aspect, radius, rotation } = dockDrag;
    const p = dockPointer(event, room.meta.projectionObject.space);
    const offset = p.map((value, i) => value - start[i]);
    if (mode === "move") {
      setEffectiveDock(room, dock, center.map((value, i) => value + offset[i]), aspect);
    } else if (mode === "rotate") {
      const direction = ([x, y]) => Math.atan2(y - center[1], (x - center[0]) * aspect);
      dock.rotationDeg = projectionObjectRotation(rotation + (direction(p) - direction(start)) * 180 / Math.PI, aspect).rotationDeg;
      setEffectiveDock(room, dock, center, aspect);
    } else {
      const axis = mode === "x" ? 0 : 1;
      dock.radius[axis] = Math.min(.25, Math.max(.005, radius[axis] + offset[axis]));
    }
    showDockFields();
    render();
    if (dockDrag?.keepPreview && dockDrag.previewTimer === undefined) {
      dockDrag.previewTimer = setTimeout(() => {
        dockDrag.previewTimer = undefined;
        previewDock("move");
      }, 50);
    }
  }

  function previewDock(phase) {
    const { boardId, room, dock, aspect } = dockDrag;
    const shape = profileShape(frames.get(boardId), room);
    const target = resolveProjectionObjectDock(room, dock, shape, aspect);
    return send?.({ type: "projection-object-drag", phase, boardId, roomId: room.id, center: target.at,
      aspect, rotationDeg: target.rotationDeg ?? 0, rotate: true, previewOnly: true });
  }

  function endDockDrag() {
    clearTimeout(dockDrag.previewTimer);
    clearInterval(dockDrag.keepPreview);
    if (dockDrag.keepPreview) previewDock("cancel");
    dockDrag = null;
  }

  function move(event) {
    const p = pointer(event);
    const boardCenter = p.map((value, i) => drag.origin[i] + value - drag.pointer[i]);
    const space = drag.room.meta.projectionObject.space;
    if (drag.rotate) {
      const angle = pointerAngle(p, drag);
      drag.rotation = projectionObjectRotation(drag.initialRotation + angle - drag.initialPointerAngle, drag.aspect);
      drag.placement = { ...snapProjectionObject(drag.room, drag.raw, drag.rotation, false), ...drag.shape };
    } else {
      drag.raw = clampProjectionObjectCenter(drag.room.polygon, space === "board" ? boardCenter : project(boardCenter), space);
      drag.placement = { ...drag.shape, ...snapProjectionObject(drag.room, drag.raw, drag.rotation, true, drag.shape) };
    }
    const dock = projectionObjectDock(drag.room, drag.placement.dockId);
    showFeedback(drag.rotate ? `${Math.round(drag.placement.rotationDeg ?? 0)}°`
      : dock ? `Release to dock at ${dock.label}` : "Release to place");
    render();
  }

  function pointerAngle(point, action) {
    const [x, y] = action.room.meta.projectionObject.space === "board" ? point : project(point);
    return Math.atan2(y - action.raw[1], (x - action.raw[0]) * action.aspect) * 180 / Math.PI;
  }

  settings.addEventListener("toggle", async () => {
    render();
    if (!settings.open || models) return;
    try {
      const response = await fetch("/api/camera/models", { cache: "no-store" });
      if (response.ok) {
        models = (await response.json()).models;
        showModels(selectedRoom()?.meta.projectionObject.camera);
      }
    } catch { /* The other object controls are usable without a model catalog. */ }
  });
  byId("room-target-select").addEventListener("change", () => queueMicrotask(render));
  settingsTarget.addEventListener("change", render);
  modelSelect.addEventListener("change", () => showClasses());
  new MutationObserver(render).observe(cameraSwitch, { attributes: true, attributeFilter: ["aria-checked"] });
  imageInput.addEventListener("change", async () => {
    const file = imageInput.files[0];
    const currentDraft = draft;
    if (!currentDraft || !file) return;
    if (file.size > 256000 || !["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
      status.textContent = "Choose a PNG, JPEG or WebP under 256 KB.";
      imageInput.value = "";
      return;
    }
    const reader = new FileReader();
    reader.addEventListener("load", () => {
      if (currentDraft === draft) {
        draft.imageSrc = reader.result;
        status.textContent = "Artwork ready to apply.";
      }
    }, { once: true });
    reader.readAsDataURL(file);
  });
  byId("projection-object-clear-image").addEventListener("click", () => {
    if (!draft) return;
    delete draft.imageSrc;
    imageInput.value = "";
    status.textContent = "Artwork will be cleared when you apply changes.";
  });
  dockSelect.addEventListener("change", () => {
    showDockFields();
    render();
  });
  defaultDock.addEventListener("change", () => { draft.defaultDock = defaultDock.value; });
  for (const input of [dockLabel, ...dockAt, ...dockRadius, dockAngle, dockContact]) input.addEventListener("change", () => {
    if (!saveDockFields()) return;
    showDocks();
    render();
  });
  byId("projection-object-add-dock").addEventListener("click", () => {
    if (!draft || draft.docks.length >= 32 || !saveDockFields()) return;
    let index = 1;
    while (draft.docks.some(point => point.id === `point-${index}`)) index++;
    const room = selectedRoom();
    if (!room) return;
    const id = `point-${index}`;
    const { center, rotationDeg } = getPlacement(board().id, room);
    draft.docks.push({ id, label: `Point ${index}`, at: center, rotationDeg, radius: [0.04, 0.055] });
    showDocks(id);
    render();
  });
  moveDock.addEventListener("click", () => {
    const room = selectedRoom();
    const dock = draft?.docks.find(point => point.id === dockSelect.value);
    if (!room || !dock || !saveDockFields()) return;
    const { center, rotationDeg, aspect } = getPlacement(board().id, room);
    dock.rotationDeg = rotationDeg;
    setEffectiveDock(room, dock, center, aspect);
    showDockFields();
    render();
  });
  byId("projection-object-remove-dock").addEventListener("click", () => {
    const id = dockSelect.value;
    draft.docks = draft.docks.filter(point => point.id !== id);
    if (draft.defaultDock === id) delete draft.defaultDock;
    showDocks();
    render();
  });
  byId("projection-object-save").addEventListener("click", () => {
    const room = selectedRoom();
    if (!room || !saveDockFields() || size.some(input => !input.reportValidity() || !Number.isFinite(input.valueAsNumber))) return;
    const [w, h] = size.map(input => input.valueAsNumber / 100);
    const bounds = projectionObjectBounds(room.polygon);
    if (!(bounds.right > bounds.left && bounds.bottom > bounds.top)) return;
    const polygon = room.polygon.map(([x, y]) => [
      ((x - bounds.left) / (bounds.right - bounds.left) - 0.5) * w + 0.5,
      ((y - bounds.top) / (bounds.bottom - bounds.top) - 0.5) * h + 0.5,
    ]);
    if (modelSelect.value === "artwork:" && !draft.imageSrc) {
      status.textContent = "Choose artwork for camera tracking.";
      return;
    }
    const stability = {
      ...(cameraSnap?.checked && { snapToDocks: true }),
      ...(positionDeadband?.value !== "" && Number.isFinite(positionDeadband?.valueAsNumber) && {
        positionDeadband: positionDeadband.valueAsNumber / 100,
      }),
      ...(rotationDeadband?.value !== "" && Number.isFinite(rotationDeadband?.valueAsNumber) && {
        rotationDeadbandDeg: rotationDeadband.valueAsNumber,
      }),
    };
    const camera = modelSelect.value === "artwork:" ? { artwork: true, ...stability } : {
      modelId: modelSelect.value, className: classSelect.value, minConfidence: draft.camera?.minConfidence, ...stability,
    };
    const binding = normalizeProjectionObject({ ...draft, snapEnabled: snapEnabled.checked, camera });
    saveRoom(room, placeProjectionObject(polygon, bounds.center, binding.space), binding);
    render();
    status.textContent = "Apply changes in the dashboard to save these settings.";
  });

  svg.addEventListener("pointerdown", event => {
    if (aligning()) return;
    const handle = event.target.closest("[data-dock-handle]");
    if (editing() && handle && event.button === 0 && !dockDrag && saveDockFields()) {
      const room = selectedRoom();
      const dock = draft.docks.find(item => item.id === handle.dataset.dockId);
      if (!room || !dock) return;
      const space = room.meta.projectionObject.space;
      const shape = profileShape(frames.get(board().id), room);
      const aspect = shape?.aspect ?? (space === "board" ? getBoardAspect() : window.innerWidth / window.innerHeight);
      const center = resolveProjectionObjectDock(room, dock, shape, aspect).at;
      dockDrag = { boardId: board().id, room, dock, center, aspect, mode: handle.dataset.dockHandle,
        start: dockPointer(event, space), id: event.pointerId, radius: [...dock.radius],
        rotation: dock.rotationDeg ?? 0, original: structuredClone(dock) };
      dockSelect.value = dock.id;
      showDockFields();
      event.preventDefault();
      event.stopPropagation();
      svg.setPointerCapture(event.pointerId);
      render();
      if (dockDrag && (dockDrag.mode === "move" || dockDrag.mode === "rotate") && previewDock("start")) {
        dockDrag.keepPreview = setInterval(() => previewDock("move"), 750);
      }
      return;
    }
    if (editing()) return;
    const tile = event.target.closest("[data-room-id]");
    if (drag || event.button !== 0 || !tile) return;
    const current = board();
    const room = objectRooms(current).find(item => item.id === tile.dataset.roomId);
    if (!room) return;
    const placement = getPlacement(current.id, room);
    const { center, corners } = placement;
    const rect = svg.getBoundingClientRect();
    const aspect = placement.aspect ?? rect.width / rect.height;
    const fixedShape = corners ? calibrateProjectionObjectShape(room.polygon, placement, aspect) : placement;
    const initialRotation = fixedShape.rotationDeg ?? 0;
    const rotate = event.shiftKey || Boolean(event.target.closest(".projection-object-rotate"));
    drag = { id: event.pointerId, boardId: current.id, room, raw: center,
      before: { center: [...center], rotationDeg: initialRotation, aspect },
      placement: { ...placement, ...projectionObjectRotation(initialRotation, aspect) },
      rotation: projectionObjectRotation(initialRotation, aspect),
      pointer: pointer(event), lastSent: 0, rotate, aspect, initialRotation,
      shape: { localCorners: fixedShape.localCorners, localOutline: fixedShape.localOutline, aspect },
      origin: room.meta.projectionObject.space === "board" ? center : unproject(center),
      client: [event.clientX, event.clientY], moved: false };
    drag.initialPointerAngle = pointerAngle(drag.pointer, drag);
    selectTarget(room.id);
    event.preventDefault();
    event.stopPropagation();
    svg.setPointerCapture(event.pointerId);
    render();
  });
  alignSave?.addEventListener("click", () => window.TT_BEAMER_RUNTIME_PROJECTION_PROFILE_PERSISTENCE?.saveLoadedProfileFlow());
  alignDiscard?.addEventListener("click", () => window.TT_BEAMER_RUNTIME_PROJECTION_PROFILE_PERSISTENCE?.discardChanges());

  function startPlacement() {
    if (drag.started) return true;
    if (!drag.moved || cameraLocked()) return false;
    drag.started = true;
    if (!tellServer("start")) {
      finish("cancel");
      showFeedback("Waiting for the projector connection.", true);
      return false;
    }
    svg.classList.add("is-dragging");
    keepDrag = setInterval(() => tellServer("move"), 750);
    return true;
  }

  svg.addEventListener("pointermove", event => {
    if (event.pointerId === dockDrag?.id) {
      event.stopPropagation();
      moveDockHandle(event);
      return;
    }
    if (event.pointerId !== drag?.id) return;
    event.stopPropagation();
    drag.moved ||= Math.hypot(event.clientX - drag.client[0], event.clientY - drag.client[1]) >= 5;
    if (!startPlacement()) return;
    move(event);
    if (pendingMove === undefined) {
      pendingMove = setTimeout(() => {
        pendingMove = undefined;
        tellServer("move");
        drag.lastSent = performance.now();
      }, Math.max(0, 45 - (performance.now() - drag.lastSent)));
    }
  });
  svg.addEventListener("pointerup", event => {
    if (event.pointerId === dockDrag?.id) {
      event.stopPropagation();
      moveDockHandle(event);
      if (dockDrag) endDockDrag();
      return;
    }
    if (event.pointerId !== drag?.id) return;
    event.stopPropagation();
    drag.moved ||= Math.hypot(event.clientX - drag.client[0], event.clientY - drag.client[1]) >= 5;
    if (!drag.moved) {
      const { room, rotate } = drag;
      finish("cancel");
      if (!rotate) quickToggle(room.id);
      return;
    }
    if (!startPlacement()) {
      if (drag) finish("cancel");
      return;
    }
    move(event);
    finish("end");
  });
  function cancelDockDrag() {
    if (!dockDrag) return;
    Object.assign(dockDrag.dock, dockDrag.original);
    endDockDrag();
    showDockFields();
    render();
  }
  svg.addEventListener("pointercancel", event => {
    if (event.pointerId === drag?.id) finish("cancel");
    if (event.pointerId === dockDrag?.id) cancelDockDrag();
  });
  svg.addEventListener("lostpointercapture", event => {
    if (event.target === svg && event.pointerId === drag?.id) finish("cancel");
    if (event.target === svg && event.pointerId === dockDrag?.id) cancelDockDrag();
  });
  svg.addEventListener("keydown", event => {
    if (aligning()) return;
    const dock = event.target.closest("[data-dock-handle]");
    if (editing() && dock && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      dockSelect.value = dock.dataset.dockId;
      showDockFields();
      render();
      dockSelect.focus();
      return;
    }
    if (editing()) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    const id = event.target.closest("[data-room-id]")?.dataset.roomId;
    if (id) {
      event.preventDefault();
      selectTarget(id);
      quickToggle(id);
      render();
    }
  });
  function cancelInteractions() {
    cancelDockDrag();
    finish("cancel");
  }
  window.addEventListener("pagehide", cancelInteractions);
  window.addEventListener("blur", cancelInteractions);
  window.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    cancelInteractions();
  });
  controls = render;
  render();
}

window.TT_BEAMER_PROJECTION_OBJECTS = {
  init,
  setCalibrationPreview(frame) { calibrationPreview = frame; },
  apply(frame) {
    if (frame?.boardId) {
      const dirtyChanged = Boolean(frames.get(frame.boardId)?.alignmentDirty) !== Boolean(frame.alignmentDirty);
      frames.set(frame.boardId, frame);
      if (dirtyChanged) window.TT_BEAMER_RUNTIME_PROJECTION_PROFILE_PERSISTENCE?.recomputeDirtyOnly();
    }
    controls?.();
  },
  update: () => controls?.(),
  getPolygon,
  getGeometry,
  hasAlignmentEdits,
};
