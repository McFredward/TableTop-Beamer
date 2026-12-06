(() => {
  const NS = "http://www.w3.org/2000/svg";
  let ctx;
  let fields;
  let draft;
  let moveMode = false;
  let drag;
  let pointerFrame;
  let latestPointer;

  const editing = () => ctx?.state.uiView === "settings" && ctx.state.settingsSubtab === "areas" && !ctx.state.alignMode;
  function pointer(event) {
    return ctx.mapClientPointToNormalized(event.clientX, event.clientY).map(value => Math.max(0, Math.min(1, value)));
  }

  function path(points) {
    return points.map(([x, y]) => `${1000 * x},${1000 * y}`).join(" ");
  }

  function node(tag, attributes) {
    const element = document.createElementNS(NS, tag);
    for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
    return element;
  }

  function refreshTools() {
    fields.drawTools.hidden = !draft;
    fields.draw.disabled = Boolean(draft);
    fields.draw.setAttribute("aria-expanded", String(Boolean(draft)));
    fields.finish.disabled = !draft || !ctx.isRenderableNormalizedPolygon(draft.points);
    fields.move.setAttribute("aria-pressed", String(moveMode));
    fields.transformTools.hidden = !moveMode;
    const selected = editing() && ctx.getSelectedPlayArea(ctx.state.boardId);
    fields.move.disabled = Boolean(draft) || !selected;
    fields.duplicate.disabled = fields.move.disabled;
    const editor = ctx.state.shipPolygonEditor;
    const outlineIndex = Math.min(editor.selectedOutlineIndex ?? 0, selected?.holes?.length ?? 0);
    editor.selectedOutlineIndex = outlineIndex;
    fields.outline.replaceChildren();
    if (selected) {
      fields.outline.add(new Option("Boundary", "0"));
      selected.holes?.forEach((_, index) => fields.outline.add(new Option(`Cutout ${index + 1}`, String(index + 1))));
    }
    fields.outline.value = String(outlineIndex);
    fields.outline.disabled = !selected || Boolean(draft);
    fields.drawCutout.disabled = fields.outline.disabled;
    fields.deleteCutout.disabled = fields.outline.disabled || outlineIndex === 0;
    ctx.overlay.classList.toggle("is-drawing-area", Boolean(draft));
    ctx.overlay.classList.toggle("is-moving-area", moveMode);
    fields.hint.textContent = draft
      ? `${draft.points.length} vertices. Click along the ${draft.areaId ? "cutout" : "outline"}. Enter finishes, Esc cancels, Backspace removes the last point.`
      : !fields.select.options.length ? "No areas in this mode. Draw an area to add coverage."
        : moveMode ? "Click an area to select it or drag to transform it. Shift rotates and Alt resizes."
          : "Click an area or cutout to select its outline. Drag a vertex to adjust it.";
  }

  function paintPreview() {
    let layer = ctx.overlay.querySelector(".play-area-edit-preview");
    if (layer) layer.remove();
    const rings = draft ? [draft.points] : drag?.preview;
    if (!rings?.[0]?.length) return;
    layer = node("g", { class: "play-area-edit-preview", "aria-hidden": "true" });
    layer.append(...rings.map(points => node(points.length > 2 ? "polygon" : "polyline", { points: path(points) })));
    if (draft) for (const [x, y] of draft.points) layer.append(node("circle", { cx: x * 1000, cy: y * 1000, r: 3 }));
    ctx.overlay.append(layer);
  }

  function render() {
    if (!fields) return;
    if (!editing()) {
      draft = undefined;
      moveMode = false;
      clearDrag();
      refreshTools();
      return;
    }
    const boardId = ctx.state.boardId;
    if (draft?.boardId !== boardId) draft = undefined;
    if (drag?.boardId !== boardId) clearDrag();
    refreshTools();
    const show = !draft && !moveMode && ctx.state.polygonEditor.playAreaVerticesVisible !== false;
    syncVertexInputs(show ? ctx.getShipPolygonPoints(boardId)[ctx.state.shipPolygonEditor.selectedVertexIndex ?? 0] : null);
    paintPreview();
  }

  function newArea(polygon, name, holes) {
    const boardId = ctx.state.boardId;
    const areas = ctx.getPlayAreas(boardId);
    const used = new Set(areas.map(area => area.id));
    let index = 1;
    while (used.has(`outside-area-${index}`)) index++;
    const id = `outside-area-${index}`;
    const area = { id, kind: "outside", name: name ?? `Outside area ${index}`,
      ...(holes?.length && { holes }), polygon };
    ctx.pushUndoState("Add Play Area");
    ctx.setPlayAreas(boardId, [...areas, area], { selectedPlayAreaId: id });
    updateOutline(0);
  }

  function updateOutline(index) {
    ctx.state.shipPolygonEditor.selectedOutlineIndex = index;
    ctx.state.shipPolygonEditor.selectedVertexIndex = 0;
    ctx.state.shipPolygonEditor.selectedEdgeIndex = 0;
    ctx.state.lastPolygonFocus = "ship";
    ctx.persistBoardProfiles();
    ctx.syncPanel();
    ctx.renderRoomOverlay();
  }

  function finishDrawing() {
    if (!draft || fields.finish.disabled) return;
    const { boardId, areaId, points } = draft;
    draft = undefined;
    if (areaId) {
      const areas = ctx.getPlayAreas(boardId);
      const area = areas.find(item => item.id === areaId);
      if (!area) return ctx.renderRoomOverlay();
      const holes = [...(area.holes ?? []), points];
      ctx.pushUndoState("Add Outside cutout");
      ctx.setPlayAreas(boardId, areas.map(item => item === area ? { ...area, holes } : item), { selectedPlayAreaId: areaId });
      updateOutline(holes.length);
    } else {
      newArea(points);
    }
    fields.select.focus();
  }

  function select(area, outlineIndex = 0) {
    if (!area) return;
    if (area.id !== fields.select.value) {
      fields.select.value = area.id;
      fields.select.dispatchEvent(new Event("change", { bubbles: true }));
    }
    if (outlineIndex !== ctx.state.shipPolygonEditor.selectedOutlineIndex) {
      fields.outline.value = String(outlineIndex);
      fields.outline.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }

  function contains([x, y], polygon) {
    let inside = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
      const [a, b] = polygon[j], [c, d] = polygon[i];
      if ((b > y) !== (d > y) && x < a + (y - b) * (c - a) / (d - b)) inside = !inside;
    }
    return inside;
  }

  function distanceToOutline([x, y], ring, width, height) {
    let best = Infinity;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [ax, ay] = ring[j], [bx, by] = ring[i];
      const dx = (bx - ax) * width, dy = (by - ay) * height;
      const rx = (x - ax) * width, ry = (y - ay) * height;
      const t = Math.max(0, Math.min(1, (rx * dx + ry * dy) / (dx * dx + dy * dy || 1)));
      best = Math.min(best, Math.hypot(rx - dx * t, ry - dy * t));
    }
    return best;
  }

  function outlineAt(point, target) {
    const hit = target.closest("[data-play-area-id]")?.dataset;
    const areas = ctx.getPlayAreas(ctx.state.boardId);
    const hitArea = areas.find(area => area.id === hit?.playAreaId);
    const hitOutline = Number(hit?.playAreaOutline);
    if (hitArea?.holes?.[hitOutline - 1]) return { area: hitArea, index: hitOutline };
    const filledArea = areas.filter(area => !area.holes?.some(hole => contains(point, hole)) &&
      (area.id === hit?.playAreaId || contains(point, area.polygon)))
      .sort((a, b) => ctx.polygonArea(a.polygon) - ctx.polygonArea(b.polygon))[0];
    if (filledArea && !filledArea.holes?.length) return { area: filledArea, index: 0 };
    const { width, height } = ctx.overlay.getBoundingClientRect();
    const distance = ring => distanceToOutline(point, ring, width || 1, height || 1);
    if (filledArea && distance(filledArea.polygon) <= 6) return { area: filledArea, index: 0 };
    let nearest;
    let best = Infinity;
    for (const area of filledArea ? [filledArea] : areas) {
      (area.holes ?? []).forEach((hole, index) => {
        if (!filledArea && (!contains(point, area.polygon) || !contains(point, hole))) return;
        const score = distance(hole);
        if (score >= best) return;
        nearest = { area, index: index + 1 };
        best = score;
      });
    }
    return nearest ?? (filledArea && { area: filledArea, index: 0 });
  }

  function clearDrag() {
    if (!drag) return;
    const id = drag.id;
    drag = undefined;
    if (pointerFrame !== undefined) cancelAnimationFrame(pointerFrame);
    latestPointer = undefined;
    pointerFrame = undefined;
    if (ctx.overlay.hasPointerCapture(id)) ctx.overlay.releasePointerCapture(id);
  }

  function transform(event) {
    const { points, start, center, bounds, aspect, mode } = drag;
    const p = pointer(event);
    if (mode === "move") {
      const dx = Math.max(-bounds[0][0], Math.min(1 - bounds[0][1], p[0] - start[0]));
      const dy = Math.max(-bounds[1][0], Math.min(1 - bounds[1][1], p[1] - start[1]));
      return points.map(ring => ring.map(([x, y]) => [x + dx, y + dy]));
    }
    const relative = ([x, y]) => [(x - center[0]) * aspect, y - center[1]];
    const [a, b] = relative(start), [c, d] = relative(p);
    const angle = mode === "rotate" ? Math.atan2(d, c) - Math.atan2(b, a) : 0;
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const ratio = mode === "scale" ? Math.max(.02, Math.hypot(c, d) / Math.max(.001, Math.hypot(a, b))) : 1;
    const next = points.map(ring => ring.map(point => {
      const [x, y] = relative(point);
      return [center[0] + (x * cos - y * sin) * ratio / aspect, center[1] + (x * sin + y * cos) * ratio];
    }));
    return next.every(ring => ctx.isRenderableNormalizedPolygon(ring)
      && ring.every(point => point.every(value => value >= 0 && value <= 1)))
      ? next : drag.preview;
  }

  function startMove(event) {
    if (!editing() || !moveMode || drag || event.button !== 0 || ctx.isPanArbitrating()) return;
    const start = pointer(event);
    const outline = outlineAt(start, event.target);
    if (!outline) return;
    const { area, index } = outline;
    select(area, index);
    const points = [area.polygon, ...(area.holes ?? [])];
    const bounds = [0, 1].map(axis => {
      const values = points.flat().map(point => point[axis]);
      return [Math.min(...values), Math.max(...values)];
    });
    const center = bounds.map(([min, max]) => (min + max) / 2);
    const rect = ctx.overlay.getBoundingClientRect();
    drag = { area, points, start, center, bounds, aspect: rect.width / rect.height || 1,
      mode: event.shiftKey ? "rotate" : event.altKey ? "scale" : fields.transformMode.value,
      id: event.pointerId, boardId: ctx.state.boardId, preview: points };
    event.preventDefault();
    event.stopImmediatePropagation();
    ctx.overlay.setPointerCapture(event.pointerId);
  }

  function endMove(event, save) {
    if (event.pointerId !== drag?.id) return;
    const { area, boardId, points } = drag;
    const [polygon, ...holes] = save ? transform(event) : points;
    clearDrag();
    if ([polygon, ...holes].some((ring, r) =>
      ring.some((point, i) => point.some((value, axis) => Math.abs(value - points[r][i][axis]) > .0001)))) {
      ctx.pushUndoState("Transform Play Area");
      const areas = ctx.getPlayAreas(boardId).map(item => item.id === area.id ? { ...item, polygon, holes } : item);
      ctx.setPlayAreas(boardId, areas, { selectedPlayAreaId: area.id });
      ctx.persistBoardProfiles();
      ctx.syncPanel();
    }
    ctx.renderRoomOverlay();
  }

  function syncVertexInputs(point) {
    if (!fields) return;
    fields.coordinates.forEach((field, axis) => {
      field.disabled = !point;
      field.value = point ? Number((point[axis] * 100).toFixed(4)) : "";
    });
  }

  function init(dependencies) {
    ctx = dependencies;
    const get = name => document.getElementById("play-area-" + name);
    fields = {
      draw: get("draw"), drawTools: get("draw-tools"), move: get("transform"),
      hint: get("edit-hint"), finish: get("draw-finish"), cancel: get("draw-cancel"), select: get("select"),
      duplicate: get("duplicate"),
      transformMode: get("transform-mode"), transformTools: get("transform-tools"),
      coordinates: [get("vertex-x"), get("vertex-y")],
      outline: get("outline"), drawCutout: get("draw-cutout"), deleteCutout: get("delete-cutout"),
    };
    function startDrawing(areaId = null) {
      moveMode = false;
      draft = { boardId: ctx.state.boardId, areaId, points: [] };
      ctx.renderRoomOverlay();
    }
    fields.draw.addEventListener("click", () => startDrawing());
    fields.drawCutout.addEventListener("click", () => {
      const selected = ctx.getSelectedPlayArea(ctx.state.boardId);
      if (selected) startDrawing(selected.id);
    });
    fields.cancel.addEventListener("click", () => {
      draft = undefined;
      ctx.renderRoomOverlay();
      fields.draw.focus();
    });
    fields.finish.addEventListener("click", finishDrawing);
    fields.move.addEventListener("click", () => {
      moveMode = !moveMode;
      ctx.renderRoomOverlay();
    });
    fields.duplicate.addEventListener("click", () => {
      const area = ctx.getSelectedPlayArea(ctx.state.boardId);
      if (area) newArea(area.polygon, `${area.name} copy`, area.holes);
    });
    fields.outline.addEventListener("change", () => {
      ctx.state.shipPolygonEditor.selectedOutlineIndex = Number(fields.outline.value);
      ctx.state.shipPolygonEditor.selectedVertexIndex = 0;
      ctx.state.shipPolygonEditor.selectedEdgeIndex = 0;
      ctx.state.lastPolygonFocus = "ship";
      ctx.syncPanel();
      ctx.renderRoomOverlay();
    });
    fields.deleteCutout.addEventListener("click", () => {
      const { boardId, shipPolygonEditor } = ctx.state;
      const area = ctx.getSelectedPlayArea(boardId);
      const index = shipPolygonEditor.selectedOutlineIndex - 1;
      if (!area?.holes?.[index]) return;
      ctx.pushUndoState("Delete Outside cutout");
      const holes = area.holes.filter((_, i) => i !== index);
      const next = ctx.getPlayAreas(boardId).map(item => item === area ? { ...item, holes } : item);
      ctx.setPlayAreas(boardId, next, { selectedPlayAreaId: area.id });
      updateOutline(Math.min(index + 1, holes.length));
    });
    for (const field of fields.coordinates) field.addEventListener("change", () => {
      const boardId = ctx.state.boardId;
      const points = ctx.getShipPolygonPoints(boardId);
      const index = ctx.state.shipPolygonEditor.selectedVertexIndex ?? 0;
      const next = fields.coordinates.map(item => item.valueAsNumber / 100);
      if (!points[index] || !next.every(value => Number.isFinite(value) && value >= 0 && value <= 1)) return ctx.syncPanel();
      const polygon = points.map((point, i) => i === index ? next : point);
      if (!ctx.isRenderableNormalizedPolygon(polygon)) return ctx.syncPanel();
      ctx.pushUndoState("Position Play Area vertex");
      ctx.setShipPolygonPoints(boardId, polygon);
      ctx.persistBoardProfiles();
      ctx.syncPanel();
      ctx.renderRoomOverlay();
    });

    ctx.overlay.addEventListener("click", (event) => {
      if (!editing() || ctx.isPanArbitrating() || event.target.closest(".ship-polygon-vertex-marker,.ship-polygon-edge-marker")) return;
      if (moveMode) return;
      const p = pointer(event);
      if (draft) {
        const previous = draft.points.at(-1);
        if (!previous || Math.hypot(p[0] - previous[0], p[1] - previous[1]) > .0005) draft.points.push(p);
        paintPreview();
        refreshTools();
      } else {
        const outline = outlineAt(p, event.target);
        if (outline) select(outline.area, outline.index);
      }
    });
    ctx.overlay.addEventListener("pointerdown", startMove, { capture: true });
    ctx.overlay.addEventListener("pointermove", (event) => {
      if (event.pointerId !== drag?.id) return;
      latestPointer = event;
      if (pointerFrame !== undefined) return;
      pointerFrame = requestAnimationFrame(() => {
        pointerFrame = undefined;
        if (!drag) return;
        drag.preview = transform(latestPointer);
        paintPreview();
      });
    });
    ctx.overlay.addEventListener("pointerup", event => endMove(event, true));
    ctx.overlay.addEventListener("pointercancel", event => endMove(event, false));
    ctx.overlay.addEventListener("lostpointercapture", event => endMove(event, false));
    document.addEventListener("keydown", event => {
      if (!editing()) return;
      if (event.key === "Escape" && (draft || drag || moveMode)) {
        draft = undefined;
        clearDrag();
        moveMode = false;
        ctx.renderRoomOverlay();
        event.preventDefault();
        event.stopImmediatePropagation();
      } else if (draft && !event.target.matches?.("input,textarea,select,button,[contenteditable]")) {
        if (event.key === "Enter") finishDrawing();
        else if (event.key === "Backspace") {
          draft.points.pop();
          paintPreview();
          refreshTools();
        } else return;
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }, { capture: true });
  }

  window.TT_BEAMER_PLAY_AREA_EDITOR = { init, render, syncVertexInputs,
    showsHandles: () => !draft && !moveMode };
})();
