import { clampProjectionObjectCenter, normalizeProjectionObject, placeProjectionObject, projectionObjectBounds }
  from "../../lib/domain/projection-objects.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const corners = [[0, 0], [1, 0], [1, 1], [0, 1]];
const frames = new Map();
let controls;
let outputOutline;

const points = polygon => polygon.map(([x, y]) => `${1000 * x},${1000 * y}`).join(" ");
const objectRooms = board => board?.rooms?.filter(room => room.meta?.projectionObject && room.polygon?.length >= 3) ?? [];
function centerFor(boardId, room) {
  const centers = frames.get(boardId)?.centers;
  return centers && Object.hasOwn(centers, room.id) ? centers[room.id] : projectionObjectBounds(room.polygon).center;
}

function getPolygon(boardId, room) {
  const drag = frames.get(boardId)?.drag;
  return placeProjectionObject(room.polygon, drag?.roomId === room.id ? drag.center : centerFor(boardId, room));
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
    outputOutline = document.createElementNS(SVG_NS, "svg");
    outputOutline.id = "projection-object-output-outline";
    outputOutline.setAttribute("viewBox", "0 0 1000 1000");
    outputOutline.setAttribute("preserveAspectRatio", "none");
    outputOutline.setAttribute("aria-hidden", "true");
    outputOutline.append(document.createElementNS(SVG_NS, "polygon"));
    document.body.append(outputOutline);
  }
  outputOutline.firstElementChild.setAttribute("points", points(placeProjectionObject(room.polygon, drag.center)));
}

function init({ output, board, remap, send, selectTarget, saveRoom }) {
  if (output) {
    controls = () => showOutputOutline(board());
    return;
  }
  const byId = id => document.getElementById(id);
  const openButton = byId("projection-objects-open");
  const dialog = byId("projection-objects");
  const svg = byId("projection-object-layout");
  const roomSelect = byId("projection-object-select");
  const camera = byId("projection-object-camera");
  const cameraOption = byId("projection-object-camera-option");
  const target = byId("projection-object-target");
  const status = byId("projection-object-status");
  const modelSelect = byId("projection-object-model");
  const classSelect = byId("projection-object-class");
  const width = byId("projection-object-width");
  const height = byId("projection-object-height");
  const settings = byId("projection-object-settings");
  const saveButton = byId("projection-object-save");
  const shapes = svg.querySelector(".projection-object-shapes");
  let drag;
  let models = [];
  let keepDrag;
  let pendingMove;
  let selectedBoard;

  const selectedRoom = () => objectRooms(board()).find(room => room.id === roomSelect.value);
  const cameraEnabled = () => byId("camera-automation-switch").getAttribute("aria-checked") === "true";

  function cameraSelectors(binding = null) {
    const list = [...models];
    if (binding && !list.some(model => model.id === binding.modelId)) {
      list.push({ id: binding.modelId, name: binding.modelId, classes: [binding.className] });
    }
    modelSelect.replaceChildren(new Option("None", ""), ...list.map(model => new Option(model.name, model.id)));
    modelSelect.value = binding?.modelId ?? "";
    showClasses(binding?.className);
  }

  function showClasses(selected) {
    const classes = new Set(models.find(model => model.id === modelSelect.value)?.classes ?? []);
    if (selected) classes.add(selected);
    classSelect.replaceChildren(new Option("Select class", ""), ...[...classes].sort().map(kind => new Option(kind, kind)));
    classSelect.value = selected ?? "";
    classSelect.disabled = !modelSelect.value;
  }

  function showSettings() {
    const room = selectedRoom();
    settings.hidden = !room;
    if (!room) return;
    const bounds = projectionObjectBounds(room.polygon);
    width.value = ((bounds.right - bounds.left) * 100).toFixed(1);
    height.value = ((bounds.bottom - bounds.top) * 100).toFixed(1);
    cameraSelectors(room.meta.projectionObject.camera);
  }

  function render() {
    if (!dialog.open) return;
    const currentBoard = board();
    const rooms = objectRooms(currentBoard);
    if (selectedBoard !== currentBoard?.id || rooms.some((room, i) => roomSelect.options[i]?.value !== room.id) ||
        roomSelect.options.length !== rooms.length) {
      cancelDrag();
      selectedBoard = currentBoard?.id;
      const previous = roomSelect.value;
      roomSelect.replaceChildren(...rooms.map(room => new Option(room.name, room.id)));
      if (rooms.some(room => room.id === previous)) roomSelect.value = previous;
      showSettings();
    }
    const frame = frames.get(currentBoard?.id);
    const room = selectedRoom();
    target.disabled = !room;
    cameraOption.hidden = !room?.meta.projectionObject.camera;
    camera.disabled = !cameraEnabled() || !frame?.calibrated;
    camera.checked = frame?.automations.includes(room?.id) ?? false;
    status.textContent = !room ? "Add a movable projection object under Settings → Board."
      : drag ? "Align the projected outline, then release to place."
      : !cameraOption.hidden && !frame?.calibrated ? "Drag to place. Auto calibrate to enable camera positioning."
      : camera.checked ? (frame.tracked.includes(room.id) ? "Camera positioned this object. Drag to take manual control."
        : "Waiting for a confirmed camera detection. Drag to place the object manually.")
      : "Drag the object to its physical position on the table.";
    svg.querySelector(".projection-object-board").setAttribute("points", points(corners.map(([x, y]) => {
      const mapped = remap(x, y);
      return [mapped.x, mapped.y];
    })));
    shapes.replaceChildren(...rooms.map(item => {
      const polygon = document.createElementNS(SVG_NS, "polygon");
      const shape = drag?.room.id === item.id ? placeProjectionObject(item.polygon, drag.center) : getPolygon(currentBoard.id, item);
      polygon.setAttribute("points", points(shape));
      polygon.dataset.roomId = item.id;
      polygon.classList.toggle("selected", item.id === room?.id);
      const label = document.createElementNS(SVG_NS, "title");
      label.textContent = item.name;
      polygon.append(label);
      return polygon;
    }));
  }

  function tellServer(phase) {
    return send({ type: "projection-object-drag", phase, boardId: drag.boardId, roomId: drag.room.id, center: drag.center });
  }

  function concludeDrag(phase) {
    if (!drag) return;
    tellServer(phase);
    clearInterval(keepDrag);
    clearTimeout(pendingMove);
    pendingMove = undefined;
    drag = null;
    render();
  }

  function cancelDrag() { concludeDrag("cancel"); }

  function pointer(event) {
    const rect = svg.getBoundingClientRect();
    return [(event.clientX - rect.left) / rect.width, (event.clientY - rect.top) / rect.height];
  }

  openButton.hidden = false;
  openButton.addEventListener("click", async () => {
    dialog.showModal();
    render();
    showSettings();
    try {
      const response = await fetch("/api/camera/models", { cache: "no-store" });
      if (response.ok) models = (await response.json()).models;
    } catch { /* Positioning works with the local board catalog. */ }
    if (dialog.open) cameraSelectors(selectedRoom()?.meta.projectionObject.camera);
  });
  roomSelect.addEventListener("change", () => { showSettings(); render(); });
  modelSelect.addEventListener("change", () => showClasses());
  dialog.addEventListener("close", cancelDrag);
  window.addEventListener("pagehide", cancelDrag);
  window.addEventListener("blur", cancelDrag);
  new MutationObserver(render).observe(byId("camera-automation-switch"), { attributes: true, attributeFilter: ["aria-checked"] });
  target.addEventListener("click", () => {
    if (selectedRoom()) selectTarget(roomSelect.value);
    dialog.close();
  });
  camera.addEventListener("change", () => {
    send({ type: "projection-object-camera", boardId: board()?.id, roomId: roomSelect.value, enabled: camera.checked });
    render();
  });
  saveButton.addEventListener("click", () => {
    const room = selectedRoom();
    if (!room || !width.reportValidity() || !height.reportValidity()) return;
    const w = width.valueAsNumber / 100, h = height.valueAsNumber / 100;
    if (!(w >= 0.01 && w <= 1 && h >= 0.01 && h <= 1)) return;
    const bounds = projectionObjectBounds(room.polygon);
    if (!(bounds.right > bounds.left && bounds.bottom > bounds.top)) return;
    const polygon = room.polygon.map(([x, y]) => [
      ((x - bounds.left) / (bounds.right - bounds.left) - 0.5) * w + 0.5,
      ((y - bounds.top) / (bounds.bottom - bounds.top) - 0.5) * h + 0.5,
    ]);
    const binding = normalizeProjectionObject({ camera: {
      modelId: modelSelect.value, className: classSelect.value, minConfidence: room.meta.projectionObject.camera?.minConfidence,
    } });
    send({ type: "projection-object-camera", boardId: board().id, roomId: room.id, enabled: false });
    saveRoom(room, placeProjectionObject(polygon, bounds.center), binding);
    render();
    status.textContent = "Close this dialog and apply changes in the dashboard.";
  });

  svg.addEventListener("pointerdown", event => {
    if (drag || event.button !== 0 || !event.target.dataset.roomId) return;
    roomSelect.value = event.target.dataset.roomId;
    const room = selectedRoom();
    if (!room) return;
    showSettings();
    const boardId = board().id;
    const center = centerFor(boardId, room);
    drag = { id: event.pointerId, boardId, room, center, origin: center, pointer: pointer(event), lastSent: 0 };
    if (!tellServer("start")) {
      drag = null;
      status.textContent = "Waiting for the projector connection.";
      return;
    }
    event.preventDefault();
    svg.setPointerCapture(event.pointerId);
    keepDrag = setInterval(() => tellServer("move"), 750);
    render();
  });
  svg.addEventListener("pointermove", event => {
    if (event.pointerId !== drag?.id) return;
    const next = pointer(event);
    drag.center = clampProjectionObjectCenter(drag.room.polygon, next.map((value, i) => drag.origin[i] + value - drag.pointer[i]));
    if (pendingMove === undefined) {
      pendingMove = setTimeout(() => {
        pendingMove = undefined;
        tellServer("move");
        drag.lastSent = performance.now();
      }, Math.max(0, 45 - (performance.now() - drag.lastSent)));
    }
    const polygon = [...shapes.children].find(shape => shape.dataset.roomId === drag.room.id);
    polygon?.setAttribute("points", points(placeProjectionObject(drag.room.polygon, drag.center)));
  });
  svg.addEventListener("pointerup", event => {
    if (event.pointerId === drag?.id) concludeDrag("end");
  });
  for (const type of ["pointercancel", "lostpointercapture"]) {
    svg.addEventListener(type, event => {
      if (event.pointerId === drag?.id) cancelDrag();
    });
  }
  controls = render;
}

window.TT_BEAMER_PROJECTION_OBJECTS = {
  init,
  apply(frame) {
    if (frame?.boardId) frames.set(frame.boardId, frame);
    controls?.();
  },
  update: () => controls?.(),
  getPolygon,
};
