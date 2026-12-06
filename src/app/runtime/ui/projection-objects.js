import { boardPointAtProjection, clampProjectionObjectCenter, normalizeProjectionObject, placeProjectionObject,
  projectionObjectBounds, projectionObjectDock, snapProjectionObject } from "../../lib/domain/projection-objects.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const frames = new Map();
const points = polygon => polygon.map(([x, y]) => `${1000 * x},${1000 * y}`).join(" ");
const objectRooms = board => board?.rooms?.filter(room => room.meta?.projectionObject && room.polygon?.length >= 3) ?? [];
let controls;
let outputOutline;
let dashboardPlacement = getPlacement;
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

function savedPlacement(boardId, room) {
  const frame = frames.get(boardId);
  const object = room.meta.projectionObject;
  const center = frame?.centers && Object.hasOwn(frame.centers, room.id) ? frame.centers[room.id] : null;
  if (object.space !== "board") return { center: center ?? projectionObjectBounds(room.polygon).center };
  if (frame?.boardCenters && Object.hasOwn(frame.boardCenters, room.id)) return { center: frame.boardCenters[room.id] };
  if (center && frame.tracked.includes(room.id)) return { center: unproject(center) };
  const saved = frame?.boardPlacements && Object.hasOwn(frame.boardPlacements, room.id)
    ? frame.boardPlacements[room.id] : object.placement;
  const dock = projectionObjectDock(room, saved ? saved.dockId : object.defaultDock);
  return dock ? { center: dock.at, dockId: dock.id } : saved ?? { center: projectionObjectBounds(room.polygon).center };
}

function getPlacement(boardId, room) {
  const drag = frames.get(boardId)?.drag;
  return drag?.roomId === room.id ? drag : savedPlacement(boardId, room);
}

function getPolygon(boardId, room) {
  const { space } = room.meta.projectionObject;
  const polygon = placeProjectionObject(room.polygon, getPlacement(boardId, room).center, space);
  return space === "board" ? polygon.map(project) : polygon;
}

function getDashboardPolygon(boardId, room) {
  const { space } = room.meta.projectionObject;
  const polygon = placeProjectionObject(room.polygon, dashboardPlacement(boardId, room).center, space);
  return space === "board" ? polygon : polygon.map(unproject);
}

function showOutputOutline(board) {
  const drag = frames.get(board?.id)?.drag;
  const room = drag && objectRooms(board).find(item => item.id === drag.roomId);
  if (!room) {
    outputOutline?.remove();
    outputOutline = null;
    return;
  }
  if (!outputOutline) {
    outputOutline = svgElement("svg", {
      id: "projection-object-output-outline", viewBox: "0 0 1000 1000", preserveAspectRatio: "none", "aria-hidden": "true",
    });
    outputOutline.append(svgElement("polygon"));
    document.body.append(outputOutline);
  }
  outputOutline.firstElementChild.setAttribute("points", points(getPolygon(board.id, room)));
}

function init({ output, board, active, selectedId, remap, send, selectTarget, quickToggle, saveRoom }) {
  mapToProjector = remap;
  if (output) {
    controls = () => showOutputOutline(board());
    return;
  }

  const byId = id => document.getElementById(id);
  const svg = byId("projection-object-layout");
  const stage = svg.parentElement;
  const shapes = svg.querySelector(".projection-object-shapes");
  const docksLayer = svg.querySelector(".projection-object-docks");
  const feedback = byId("projection-object-feedback");
  const settings = byId("projection-object-settings");
  const cameraStatus = byId("projection-object-camera-status");
  const status = byId("projection-object-status");
  const modelSelect = byId("projection-object-model");
  const classSelect = byId("projection-object-class");
  const size = [byId("projection-object-width"), byId("projection-object-height")];
  const imageInput = byId("projection-object-image");
  const snapEnabled = byId("projection-object-snap-enabled");
  const dockSelect = byId("projection-object-dock");
  const moveDock = byId("projection-object-move-dock");
  const defaultDock = byId("projection-object-default-dock");
  const dockLabel = byId("projection-object-dock-label");
  const dockAt = [byId("projection-object-dock-x"), byId("projection-object-dock-y")];
  const dockRadius = [byId("projection-object-dock-rx"), byId("projection-object-dock-ry")];
  const cameraSwitch = byId("camera-automation-switch");

  let drag;
  dashboardPlacement = (boardId, room) => drag?.boardId === boardId && drag.room.id === room.id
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
  const selectedRoom = () => objectRooms(board()).find(room => room.id === selectedId());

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
    if ([...dockAt, ...dockRadius].some(input => !input.reportValidity() || !Number.isFinite(input.valueAsNumber))) return false;
    dock.label = dockLabel.value.trim() || dock.id;
    dock.at = dockAt.map(input => input.valueAsNumber / 100);
    dock.radius = dockRadius.map(input => input.valueAsNumber / 100);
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
    showDocks();
    status.textContent = "";
  }

  function renderTile(room, placement, selected) {
    const object = room.meta.projectionObject;
    const shape = placeProjectionObject(room.polygon, placement.center, object.space);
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
      group.append(title);
      tile = { group, title, outline, imageSrc: object.imageSrc };
      if (object.imageSrc) {
        const clipId = `projection-object-clip-${++tileNumber}`;
        const clip = svgElement("clipPath", { id: clipId });
        tile.mask = svgElement("polygon");
        clip.append(tile.mask);
        tile.image = svgElement("image", {
          href: object.imageSrc, "clip-path": `url(#${clipId})`, preserveAspectRatio: "none",
        });
        group.classList.add("has-artwork");
        group.append(clip, tile.image, outline);
      } else {
        tile.label = svgElement("text");
        group.append(outline, tile.label);
      }
      shapes.append(group);
      tiles.set(room.id, tile);
    }
    tile.group.classList.toggle("selected", selected);
    tile.group.classList.toggle("snapping", Boolean(drag?.room.id === room.id && dock));
    tile.group.dataset.dockId = dock?.id ?? "";
    tile.group.setAttribute("aria-label", name);
    tile.title.textContent = name;
    tile.outline.setAttribute("points", path);
    if (tile.image) {
      const bounds = projectionObjectBounds(polygon);
      tile.mask.setAttribute("points", path);
      tile.image.setAttribute("x", bounds.left * 1000);
      tile.image.setAttribute("y", bounds.top * 1000);
      tile.image.setAttribute("width", (bounds.right - bounds.left) * 1000);
      tile.image.setAttribute("height", (bounds.bottom - bounds.top) * 1000);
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
      // Fitting the board to a live pose resizes the animation canvas on drop.
      const centers = [placement?.center, ...docks.map(dock => dock.at)];
      const boardPolygons = centers.map(center => {
        const polygon = placeProjectionObject(room.polygon, center, space);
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
    stage.classList.toggle("has-projection-margin", Object.values(margins).some(value => value > 0.001));
    for (const [side, value] of Object.entries(margins)) stage.style.setProperty(`--projection-margin-${side}`, value.toFixed(5));
  }

  function render() {
    const current = board();
    const rooms = active() ? objectRooms(current) : [];
    if (drag && (!rooms.length || drag.boardId !== current.id)) {
      finish("cancel");
      return;
    }
    const visible = rooms.length > 0;
    svg.toggleAttribute("hidden", !visible);
    stage.classList.toggle("has-projection-objects", visible);
    const selected = rooms.find(room => room.id === selectedId());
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
    const guideRoom = drag?.room ?? (settings.open ? selected : null);
    const guideObject = guideRoom?.meta.projectionObject;
    const guides = drag ? (guideObject.snapEnabled === false ? [] : guideObject.docks ?? [])
      : guideRoom ? draft.docks : [];
    const highlightedDock = drag ? drag.placement.dockId : dockSelect.value;
    const key = JSON.stringify([current?.id, selected?.id, placements,
      drag?.room.id, guides, highlightedDock, project([0, 0]), project([1, 1])]);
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
    rooms.forEach((room, i) => renderTile(room, placements[i], selected === room));
    docksLayer.replaceChildren(...guides.map(dock => {
      const [x, y] = guideObject.space === "board" ? dock.at : unproject(dock.at);
      const ready = highlightedDock === dock.id;
      const anchor = svgElement("g", { class: ready ? "projection-dock ready" : "projection-dock", "data-dock-id": dock.id });
      const [rx, ry] = dock.radius;
      anchor.append(svgElement("ellipse", { cx: x * 1000, cy: y * 1000, rx: rx * 1000, ry: ry * 1000 }));
      const label = svgElement("text", { x: x * 1000, y: (y - ry) * 1000 - 12 });
      label.textContent = dock.label;
      anchor.append(label);
      return anchor;
    }));
  }

  function tellServer(phase) {
    return send({ type: "projection-object-drag", phase, boardId: drag.boardId, roomId: drag.room.id, center: drag.raw });
  }

  function finish(phase) {
    if (!drag) return;
    const { room, placement } = drag;
    const sent = tellServer(phase);
    clearInterval(keepDrag);
    clearTimeout(pendingMove);
    pendingMove = undefined;
    drag = null;
    svg.classList.remove("is-dragging");
    const dock = projectionObjectDock(room, placement.dockId);
    showFeedback(phase === "end" ? (sent ? (dock ? `${room.name} docked at ${dock.label}` : `${room.name} placed`)
      : "Projector connection interrupted.") : "", true);
    render();
  }

  function pointer(event) {
    const rect = svg.getBoundingClientRect();
    return [(event.clientX - rect.left) / rect.width, (event.clientY - rect.top) / rect.height];
  }

  function move(event) {
    const p = pointer(event);
    const boardCenter = p.map((value, i) => drag.origin[i] + value - drag.pointer[i]);
    const space = drag.room.meta.projectionObject.space;
    drag.raw = clampProjectionObjectCenter(drag.room.polygon, space === "board" ? boardCenter : project(boardCenter), space);
    drag.placement = snapProjectionObject(drag.room, drag.raw);
    const dock = projectionObjectDock(drag.room, drag.placement.dockId);
    showFeedback(dock ? `Release to dock at ${dock.label}` : "Release to place");
    render();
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
  for (const input of [dockLabel, ...dockAt, ...dockRadius]) input.addEventListener("change", () => {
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
    draft.docks.push({ id, label: `Point ${index}`, at: getPlacement(board().id, room).center, radius: [0.04, 0.055] });
    showDocks(id);
    render();
  });
  moveDock.addEventListener("click", () => {
    const room = selectedRoom();
    const dock = draft?.docks.find(point => point.id === dockSelect.value);
    if (!room || !dock || !saveDockFields()) return;
    dock.at = getPlacement(board().id, room).center;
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
    const camera = modelSelect.value === "artwork:" ? { artwork: true } : {
      modelId: modelSelect.value, className: classSelect.value, minConfidence: draft.camera?.minConfidence,
    };
    const binding = normalizeProjectionObject({ ...draft, snapEnabled: snapEnabled.checked, camera });
    saveRoom(room, placeProjectionObject(polygon, bounds.center, binding.space), binding);
    render();
    status.textContent = "Apply changes in the dashboard to save these settings.";
  });

  svg.addEventListener("pointerdown", event => {
    const tile = event.target.closest("[data-room-id]");
    if (drag || event.button !== 0 || !tile) return;
    const current = board();
    const room = objectRooms(current).find(item => item.id === tile.dataset.roomId);
    if (!room) return;
    const center = getPlacement(current.id, room).center;
    drag = { id: event.pointerId, boardId: current.id, room, raw: center,
      placement: snapProjectionObject(room, center), pointer: pointer(event), lastSent: 0,
      origin: room.meta.projectionObject.space === "board" ? center : unproject(center),
      client: [event.clientX, event.clientY], moved: false };
    selectTarget(room.id);
    if (!tellServer("start")) {
      drag = null;
      showFeedback("Waiting for the projector connection.", true);
      render();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    svg.setPointerCapture(event.pointerId);
    svg.classList.add("is-dragging");
    keepDrag = setInterval(() => tellServer("move"), 750);
    move(event);
  });
  svg.addEventListener("pointermove", event => {
    if (event.pointerId !== drag?.id) return;
    event.stopPropagation();
    drag.moved ||= Math.hypot(event.clientX - drag.client[0], event.clientY - drag.client[1]) >= 5;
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
    if (event.pointerId !== drag?.id) return;
    event.stopPropagation();
    if (!drag.moved && Math.hypot(event.clientX - drag.client[0], event.clientY - drag.client[1]) < 5) {
      const id = drag.room.id;
      finish("cancel");
      quickToggle(id);
      return;
    }
    move(event);
    finish("end");
  });
  svg.addEventListener("pointercancel", event => { if (event.pointerId === drag?.id) finish("cancel"); });
  svg.addEventListener("lostpointercapture", event => {
    if (event.target === svg && event.pointerId === drag?.id) finish("cancel");
  });
  svg.addEventListener("keydown", event => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const id = event.target.closest("[data-room-id]")?.dataset.roomId;
    if (id) {
      event.preventDefault();
      selectTarget(id);
      quickToggle(id);
      render();
    }
  });
  window.addEventListener("pagehide", () => finish("cancel"));
  window.addEventListener("blur", () => finish("cancel"));
  window.addEventListener("keydown", event => { if (event.key === "Escape") finish("cancel"); });
  controls = render;
  render();
}

window.TT_BEAMER_PROJECTION_OBJECTS = {
  init,
  apply(frame) {
    if (frame?.boardId) frames.set(frame.boardId, frame);
    controls?.();
  },
  update: () => controls?.(),
  getPolygon,
  getDashboardPolygon,
};
