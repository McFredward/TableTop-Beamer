// canvas clipping helpers module.
//
// Owns the 2D-canvas polygon clipping helpers used by the draw loop
// to mask room animations, ship interiors, and outside-ship
// play-area regions.
//
// Dependencies injected via ctx:
//   state                       — for default boardId
//   canvas                      — HTMLCanvasElement (width/height)
//   canvasCtx                   — CanvasRenderingContext2D
//   getRoomPolygonPixels        — returns room polygon in canvas pixels
//   getShipPolygonPixels        — returns ship polygon in canvas pixels
//   getPlayAreaPolygonsPixels   — returns play area polygons
(() => {
  let ctx = null;
  const renderableAreas = new WeakMap();
  let insideClip;
  let outsideClip;

  function init(dependencies) {
    ctx = dependencies;
    insideClip = null;
    outsideClip = null;
  }

  function clipToPolygon(polygon, { evenodd = false, context = ctx.canvasCtx } = {}) {
    if (!Array.isArray(polygon) || polygon.length < 3) {
      return false;
    }
    const c = context;
    c.beginPath();
    polygon.forEach(([x, y], index) => {
      if (index === 0) {
        c.moveTo(x, y);
      } else {
        c.lineTo(x, y);
      }
    });
    c.closePath();
    if (evenodd) {
      c.clip("evenodd");
    } else {
      c.clip();
    }
    return true;
  }

  function isFiniteCanvasPoint(point) {
    return Array.isArray(point)
      && point.length >= 2
      && Number.isFinite(Number(point[0]))
      && Number.isFinite(Number(point[1]));
  }

  function getPolygonSignedArea(polygon) {
    if (!Array.isArray(polygon) || polygon.length < 3) {
      return 0;
    }
    let area = 0;
    for (let index = 0; index < polygon.length; index += 1) {
      const current = polygon[index];
      const next = polygon[(index + 1) % polygon.length];
      if (!isFiniteCanvasPoint(current) || !isFiniteCanvasPoint(next)) {
        return 0;
      }
      area += Number(current[0]) * Number(next[1]) - Number(next[0]) * Number(current[1]);
    }
    return area / 2;
  }

  function isRenderableCanvasPolygon(polygon, { minArea = 8 } = {}) {
    if (!Array.isArray(polygon) || polygon.length < 3) {
      return false;
    }
    if (!polygon.every((point) => isFiniteCanvasPoint(point))) {
      return false;
    }
    return Math.abs(getPolygonSignedArea(polygon)) >= minArea;
  }

  function clipToRoom(room, boardId) {
    const effectiveBoardId = boardId ?? ctx.state.boardId;
    const polygon = ctx.getRoomPolygonPixels(room, ctx.canvas.width, ctx.canvas.height, effectiveBoardId);
    if (!isRenderableCanvasPolygon(polygon)) {
      return true;
    }
    return clipToPolygon(polygon);
  }

  function getShipClipPolygon(boardId) {
    const effectiveBoardId = boardId ?? ctx.state.boardId;
    const selected = ctx.getShipPolygonPixels(ctx.canvas.width, ctx.canvas.height, effectiveBoardId);
    return selected.length >= 3 ? selected : null;
  }

  function getPlayAreaClipPolygons(boardId, kind = "inside") {
    const effectiveBoardId = boardId ?? ctx.state.boardId;
    const polygons = ctx.getPlayAreaPolygonsPixels(ctx.canvas.width, ctx.canvas.height, effectiveBoardId, kind);
    if (!renderableAreas.has(polygons)) renderableAreas.set(polygons, polygons.filter(polygon => isRenderableCanvasPolygon(polygon)));
    return renderableAreas.get(polygons);
  }

  function appendPolygonPath(polygon, clockwise = true, c = ctx.canvasCtx) {
    const reverse = (getPolygonSignedArea(polygon) > 0) !== clockwise;
    c.moveTo(...polygon[0]);
    for (let i = 1; i < polygon.length; i++) c.lineTo(...polygon[reverse ? polygon.length - i : i]);
    c.closePath();
  }

  function clipToOutsideShip(boardId) {
    const effectiveBoardId = boardId ?? ctx.state.boardId;
    const inside = getPlayAreaClipPolygons(effectiveBoardId);
    const outside = getPlayAreaClipPolygons(effectiveBoardId, "outside");
    if (!inside.length && !outside.length) return false;
    // Intersect one mask per inside polygon. Within each mask, the
    // canvas winds +1, the inside polygon -1 and explicit outside
    // polygons +1. Overlaps always stay visible in the outside layer.
    if (outsideClip?.inside !== inside || outsideClip.outside !== outside) {
      const additions = new Path2D();
      for (const area of outside) appendPolygonPath(area, true, additions);
      const paths = inside.length ? inside.map(polygon => {
        const path = new Path2D(additions);
        path.rect(0, 0, ctx.canvas.width, ctx.canvas.height);
        appendPolygonPath(polygon, false, path);
        return path;
      }) : [additions];
      outsideClip = { inside, outside, paths };
    }
    for (const path of outsideClip.paths) ctx.canvasCtx.clip(path);
    return true;
  }

  function clipToInsideShip(boardId) {
    const effectiveBoardId = boardId ?? ctx.state.boardId;
    const playAreaPolygons = getPlayAreaClipPolygons(effectiveBoardId);
    if (playAreaPolygons.length === 0) {
      return false;
    }
    if (insideClip?.polygons !== playAreaPolygons) {
      const path = new Path2D();
      for (const polygon of playAreaPolygons) appendPolygonPath(polygon, true, path);
      insideClip = { polygons: playAreaPolygons, path };
    }
    ctx.canvasCtx.clip(insideClip.path);
    return true;
  }

  window.TT_BEAMER_RUNTIME_CANVAS_CLIP = {
    init,
    clipToPolygon,
    isFiniteCanvasPoint,
    getPolygonSignedArea,
    isRenderableCanvasPolygon,
    clipToRoom,
    getShipClipPolygon,
    getPlayAreaClipPolygons,
    appendPolygonPath,
    clipToOutsideShip,
    clipToInsideShip,
  };
})();
