import { boardPointAtProjection, pointInProjectionObjectQuad, projectionObjectBounds,
  validProjectionObjectCorners, validProjectionObjectOutline } from "../../lib/domain/projection-objects.js";

const svgNode = (tag, attrs = {}) => {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
};
const points = vertices => vertices.map(([x, y]) => `${1000 * x},${1000 * y}`).join(" ");

function reshape({ corners, polygon }, handle, dx, dy, angle, aspect) {
  if (handle === "move" || handle === "rotate") {
    const [cx, cy] = projectionObjectBounds(corners).center;
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const map = ([x, y]) => handle === "move" ? [x + dx, y + dy] : [
      cx + (x - cx) * cos - (y - cy) * sin / aspect,
      cy + (x - cx) * sin * aspect + (y - cy) * cos,
    ];
    return { corners: corners.map(map), polygon: polygon.map(map) };
  }
  const [kind, index] = handle.split(":");
  const movePoint = ([x, y], i) => i === Number(index) ? [x + dx, y + dy] : [x, y];
  if (kind === "edge") return { corners, polygon: polygon.map(movePoint) };
  const shape = corners.map(movePoint);
  if (!validProjectionObjectCorners(shape, "board")) return null;
  const map = (u, v) => {
    const [x, y] = pointInProjectionObjectQuad(corners, u, v);
    return { x, y };
  };
  return { corners: shape,
    polygon: polygon.map(point => pointInProjectionObjectQuad(shape, ...boardPointAtProjection(map, point))) };
}

export function createProjectionObjectAlignEditor(svg, { geometry, commit }) {
  const layer = svgNode("g", { class: "projection-object-align-layer" });
  svg.append(layer);
  const items = new Map();
  let board;
  let drag;

  function handle(name, title, shape, circle) {
    const el = svgNode(circle ? "ellipse" : "rect", {
      "data-align-handle": name, tabindex: "0", "aria-label": title, class: shape,
    });
    const tip = svgNode("title");
    tip.textContent = title;
    el.append(tip);
    return el;
  }

  function createItem(room) {
    const group = svgNode("g", { "data-room-id": room.id, class: "projection-object-align-window" });
    const quad = svgNode("polygon", { class: "projection-object-align-quad" });
    const outline = svgNode("polygon", { class: "projection-object-align-cut", "data-align-handle": "move",
      tabindex: "0", "aria-label": `Move ${room.name}. Hold Shift to rotate.` });
    const title = svgNode("text", { class: "projection-object-align-name" });
    title.textContent = room.name;
    const tip = svgNode("title");
    tip.textContent = `Drag to move ${room.name}. Shift-drag to rotate. Drag squares to warp and circles to edit the outline.`;
    outline.append(tip);
    const edgeHandles = room.polygon.map((_, i) => handle(`edge:${i}`, `Adjust ${room.name} outline point ${i + 1}`,
      "projection-object-align-edge", true));
    const cornerHandles = ["top left", "top right", "bottom right", "bottom left"].map((corner, i) =>
      handle(`corner:${i}`, `Warp ${room.name} ${corner} corner`, "projection-object-align-corner", false));
    group.append(quad, outline, ...cornerHandles, ...edgeHandles, title);
    layer.append(group);
    return { group, title, quad, outline, edgeHandles, cornerHandles };
  }

  function draw(room, shape, rect = svg.getBoundingClientRect()) {
    const item = items.get(room.id);
    if (!item || !shape) return;
    item.last = shape;
    item.quad.setAttribute("points", points(shape.corners));
    item.outline.setAttribute("points", points(shape.polygon));
    const rx = 1000 / Math.max(1, rect.width), ry = 1000 / Math.max(1, rect.height);
    item.cornerHandles.forEach((node, i) => {
      const [x, y] = shape.corners[i];
      node.setAttribute("x", x * 1000 - 4.5 * rx);
      node.setAttribute("y", y * 1000 - 4.5 * ry);
      node.setAttribute("width", 9 * rx);
      node.setAttribute("height", 9 * ry);
    });
    item.edgeHandles.forEach((node, i) => {
      const [x, y] = shape.polygon[i];
      node.setAttribute("cx", x * 1000);
      node.setAttribute("cy", y * 1000);
      node.setAttribute("rx", 3.25 * rx);
      node.setAttribute("ry", 3.25 * ry);
    });
    const { left, top } = projectionObjectBounds(shape.corners);
    item.title.setAttribute("x", left * 1000);
    item.title.setAttribute("y", top * 1000 - 9 * ry);
    item.title.setAttribute("font-size", 12 * ry);
    item.title.setAttribute("transform", `translate(${left * 1000} 0) scale(${rx / ry} 1) translate(${-left * 1000} 0)`);
  }

  function render(nextBoard, rooms) {
    if (drag && drag.boardId !== nextBoard?.id) drag = null;
    board = nextBoard;
    const roomIds = new Set(rooms.map(room => room.id));
    for (const [id, item] of items) {
      if (roomIds.has(id)) continue;
      item.group.remove();
      items.delete(id);
    }
    if (!rooms.length) return;
    const rect = svg.getBoundingClientRect();
    for (const room of rooms) {
      const item = items.get(room.id);
      if (!item || item.edgeHandles.length !== room.polygon.length) {
        item?.group.remove();
        items.set(room.id, createItem(room));
      }
      draw(room, drag?.room.id === room.id ? drag.preview : geometry(board.id, room), rect);
    }
  }

  function eventHandle(event) {
    const control = event.target.closest("[data-align-handle]");
    if (!control || !layer.contains(control)) return null;
    const id = control.closest("[data-room-id]").dataset.roomId;
    const room = board?.rooms.find(item => item.id === id);
    return room && { room, mode: control.dataset.alignHandle };
  }

  function point(event, rect) {
    return [(event.clientX - rect.left) / rect.width, (event.clientY - rect.top) / rect.height];
  }

  layer.addEventListener("pointerdown", event => {
    if (event.button !== 0 || drag) return;
    const handle = eventHandle(event);
    if (!handle) return;
    event.preventDefault();
    event.stopPropagation();
    const rect = svg.getBoundingClientRect();
    const start = items.get(handle.room.id).last;
    const mode = handle.mode === "move" && event.shiftKey ? "rotate" : handle.mode;
    drag = { ...handle, boardId: board.id, mode, start, rect, preview: start, pointer: point(event, rect), id: event.pointerId };
    layer.setPointerCapture(event.pointerId);
  });

  function update(event) {
    if (event.pointerId !== drag?.id) return;
    const { rect, start, mode, pointer } = drag;
    const [x, y] = point(event, rect);
    const [cx, cy] = projectionObjectBounds(start.corners).center;
    const aspect = rect.width / rect.height;
    const angle = Math.atan2(y - cy, (x - cx) * aspect) -
      Math.atan2(pointer[1] - cy, (pointer[0] - cx) * aspect);
    const shape = reshape(start, mode, x - pointer[0], y - pointer[1], angle, aspect);
    if (!shape || !validProjectionObjectOutline(shape.polygon, "board")) return;
    drag.preview = shape;
    draw(drag.room, shape, rect);
  }

  layer.addEventListener("pointermove", update);
  function finish(event, save) {
    if (!drag || event.pointerId !== drag.id) return;
    event.stopPropagation();
    if (save && Math.hypot((event.clientX - drag.rect.left) - drag.pointer[0] * drag.rect.width,
      (event.clientY - drag.rect.top) - drag.pointer[1] * drag.rect.height) >= 1.5) update(event);
    const { boardId, room, start, preview } = drag;
    drag = null;
    if (!save || start === preview || !commit(boardId, room, preview)) draw(room, geometry(boardId, room));
  }
  layer.addEventListener("pointerup", event => finish(event, true));
  layer.addEventListener("pointercancel", event => finish(event, false));
  layer.addEventListener("lostpointercapture", event => finish(event, false));

  layer.addEventListener("keydown", event => {
    const directions = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const direction = directions[event.key];
    const target = direction && eventHandle(event);
    if (!target || drag) return;
    event.preventDefault();
    event.stopPropagation();
    const { room, mode } = target;
    const rect = svg.getBoundingClientRect();
    const speed = event.shiftKey ? 5 : 1;
    const shape = reshape(items.get(room.id).last, mode, direction[0] * speed / rect.width,
      direction[1] * speed / rect.height, 0, rect.width / rect.height);
    if (shape && validProjectionObjectOutline(shape.polygon, "board") && commit(board.id, room, shape)) draw(room, shape, rect);
  });

  return { render };
}
