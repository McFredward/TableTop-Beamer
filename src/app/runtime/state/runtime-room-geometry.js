// room-geometry helpers module.
//
// Owns the pure-ish room/ship polygon geometry helpers the rest of
// the runtime consults: transform computation, stable stretch anchor
// cache (stable-anchor structural fix), hit-area calibration, display-space
// coordinate conversion, and per-room metrics used by the draw loop.
//
// Consumer API is destructured back into runtime-orchestration.js so
// existing call sites read the same as before the extraction.
//
// Shared runtime state + the "get" helpers (getBoard, getRoomGeometry,
// getRoomSourcePoints, getRawRoomCenter, getHitareaCalibration,
// getShipPolygonPoints, getPlayAreas, mapNormalizedPointToPixels)
// and the DOM `canvas` ref + the polygonContract module are injected
// via the init() call made once at startup by runtime-orchestration.js.
(() => {
  let ctx = null;
  const playAreaPixels = new WeakMap();

  function init(dependencies) {
    ctx = dependencies;
  }

  function computeHitareaCalibratedPoint(x, y, calibration) {
    const scaledX = (x - 0.5) * calibration.scale + 0.5 + calibration.offsetX;
    const scaledY = (y - 0.5) * calibration.scale + 0.5 + calibration.offsetY;
    return [Math.max(-0.2, Math.min(1.2, scaledX)), Math.max(-0.2, Math.min(1.2, scaledY))];
  }

  function getRoomCenterFromPoints(points) {
    if (!points.length) {
      return { x: 0.5, y: 0.5 };
    }
    const center = points.reduce(
      (acc, [x, y]) => ({ x: acc.x + x, y: acc.y + y }),
      { x: 0, y: 0 },
    );
    return {
      x: center.x / points.length,
      y: center.y / points.length,
    };
  }

  // Stable stretch-anchor getter. The anchor is the
  // polygon's centroid at the moment the room first enters the
  // session, and it does not update on vertex edits. This keeps the
  // transform (and therefore every consumer of getRoomPoints: full
  // rebuild, incremental drag renderer, hit testing, zoom centering,
  // polygon editor handle renderer, …) stable when a single vertex
  // is edited on a room with stretch != 1. See planning docs in .planning/phases/phase-13/.
  function getStableRoomStretchAnchor(room, boardId) {
    const state = ctx.state;
    const effectiveBoardId = boardId ?? state.boardId;
    const key = `${effectiveBoardId}::${room.id}`;
    const cached = state.roomStretchAnchorCache.get(key);
    if (cached) return cached;
    const sourcePoints = ctx.getRoomSourcePoints(room, effectiveBoardId);
    const center = sourcePoints.length >= 3
      ? getRoomCenterFromPoints(sourcePoints)
      : ctx.getRawRoomCenter(room, effectiveBoardId);
    const anchor = { x: center.x, y: center.y };
    state.roomStretchAnchorCache.set(key, anchor);
    return anchor;
  }

  // Geometry offsets + stretch have been
  // baked into the stored polygon coordinates. The transform is now
  // identity — center equals the polygon centroid, stretch is 1:1.
  // Shape preserved for callers that destructure the return value
  // (projectDisplayNormalizedToRoomRaw, polygon drag pipeline, etc.).
  function getRoomTransform(room, boardId) {
    const baseCenter = getStableRoomStretchAnchor(room, boardId);
    return {
      centerX: baseCenter.x,
      centerY: baseCenter.y,
      stretchX: 1,
      stretchY: 1,
      baseCenterX: baseCenter.x,
      baseCenterY: baseCenter.y,
    };
  }

  // Hitarea calibration + room geometry
  // transforms have been baked into the stored polygon coordinates
  // by the p15-migrate-bake-transforms.mjs migration script. The
  // pipeline is now identity: source points map 1:1 to display
  // points (scaled ×1000 for the SVG overlay coordinate space).
  function getRoomPoints(room, boardId) {
    const effectiveBoardId = boardId ?? ctx.state.boardId;
    const sourcePoints = ctx.getRoomSourcePoints(room, effectiveBoardId);
    if (sourcePoints.length >= 3) {
      return sourcePoints.map(([x, y]) => [x * 1000, y * 1000]);
    }
    const center = getRoomCenterFromPoints(sourcePoints.length ? sourcePoints : [[0.5, 0.5]]);
    const r = room.radius ?? 0.08;
    const points = [];
    for (let i = 0; i < 6; i += 1) {
      const angle = (Math.PI / 3) * i;
      points.push([(center.x + Math.cos(angle) * r) * 1000, (center.y + Math.sin(angle) * r) * 1000]);
    }
    return points;
  }

  function getRoomLabelPosition(room, boardId) {
    const points = getRoomPoints(room, boardId);
    if (points.length === 0) {
      return { x: 0.5, y: 0.5 };
    }
    const center = points.reduce(
      (acc, [x, y]) => ({ x: acc.x + x, y: acc.y + y }),
      { x: 0, y: 0 },
    );
    return {
      x: center.x / points.length / 1000,
      y: center.y / points.length / 1000,
    };
  }

  function getRoomPolygonPixels(room, width, height, boardId) {
    return getRoomPoints(room, boardId).map(([x, y]) =>
      ctx.mapNormalizedPointToPixels(x / 1000, y / 1000, width, height),
    );
  }

  function getShipPolygonPixels(width, height, boardId) {
    const canvas = ctx.canvas;
    const effectiveWidth = width ?? canvas?.width ?? 0;
    const effectiveHeight = height ?? canvas?.height ?? 0;
    const effectiveBoardId = boardId ?? ctx.state.boardId;
    return ctx.getShipPolygonPoints(effectiveBoardId).map(([x, y]) =>
      ctx.mapNormalizedPointToPixels(x, y, effectiveWidth, effectiveHeight),
    );
  }

  function getPlayAreaPolygonsPixels(width, height, boardId, kind = "inside") {
    const canvas = ctx.canvas;
    const effectiveWidth = width ?? canvas?.width ?? 0;
    const effectiveHeight = height ?? canvas?.height ?? 0;
    const effectiveBoardId = boardId ?? ctx.state.boardId;
    const stored = ctx.state.playAreasByBoard?.[effectiveBoardId];
    const areas = Array.isArray(stored) ? stored : ctx.getPlayAreas(effectiveBoardId);
    let cached = playAreaPixels.get(areas);
    if (cached?.width !== effectiveWidth || cached?.height !== effectiveHeight) {
      cached = { width: effectiveWidth, height: effectiveHeight };
      playAreaPixels.set(areas, cached);
    }
    if (cached[kind]) return cached[kind];
    const sourceAreas = areas.filter(area => (area?.kind === "outside" ? "outside" : "inside") === kind);
    if (!sourceAreas.length && (areas.length || kind === "outside")) return (cached[kind] = []);
    const polygonContract = ctx.polygonContract;
    const normalizedPolygons = polygonContract?.extractRenderablePlayAreaPolygons
      ? polygonContract.extractRenderablePlayAreaPolygons(sourceAreas, {
        fallbackPolygon: ctx.SHIP_POLYGON_DEFAULT,
        allowDefaultFallbackWhenEmpty: true,
      })
      : sourceAreas
        .map((area) => (Array.isArray(area?.polygon) ? area.polygon.map((point) => ctx.normalizePolygonPoint(point)) : []))
        .filter((polygon) => ctx.isRenderableNormalizedPolygon(polygon));

    cached[kind] = normalizedPolygons.map((polygon) => polygon.map(([x, y]) =>
      ctx.mapNormalizedPointToPixels(x, y, effectiveWidth, effectiveHeight),
    ));
    return cached[kind];
  }

  function getRoomRenderMetrics(room, boardId, polygon = getRoomPolygonPixels(room, ctx.canvas.width, ctx.canvas.height, boardId)) {
    const canvas = ctx.canvas;
    if (polygon.length === 0) {
      return {
        polygon,
        centerX: canvas.width * 0.5,
        centerY: canvas.height * 0.5,
        minX: canvas.width * 0.4,
        maxX: canvas.width * 0.6,
        minY: canvas.height * 0.4,
        maxY: canvas.height * 0.6,
        width: Math.max(20, canvas.width * 0.2),
        height: Math.max(20, canvas.height * 0.2),
        radius: Math.max(10, Math.min(canvas.width, canvas.height) * 0.08),
      };
    }

    const center = polygon.reduce(
      (acc, [x, y]) => ({ x: acc.x + x, y: acc.y + y }),
      { x: 0, y: 0 },
    );
    const centerX = center.x / polygon.length;
    const centerY = center.y / polygon.length;

    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    let radius = 0;
    for (const [x, y] of polygon) {
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
      radius = Math.max(radius, Math.hypot(x - centerX, y - centerY));
    }

    return {
      polygon,
      centerX,
      centerY,
      minX,
      maxX,
      minY,
      maxY,
      width: Math.max(12, maxX - minX),
      height: Math.max(12, maxY - minY),
      radius: Math.max(8, radius),
    };
  }

  // Phase 58-w3.8p — region metrics for the inside-ship and outside
  // scopes, mirroring the {centerX, centerY, minX/maxX/minY/maxY,
  // width, height, radius} contract getRoomRenderMetrics produces for
  // a single room polygon. Coded effects (heat glow, city-workers
  // bounds, special-slime bands, …) read these fields, so feeding the
  // scope's region here makes the SAME room renderer paint correctly
  // for inside/outside without forking drawEffectVisual per scope.
  function metricsFromPixelPolygons(polygons, fallback) {
    const points = [];
    for (const polygon of Array.isArray(polygons) ? polygons : []) {
      if (!Array.isArray(polygon)) {
        continue;
      }
      for (const point of polygon) {
        if (Array.isArray(point) && Number.isFinite(Number(point[0])) && Number.isFinite(Number(point[1]))) {
          points.push([Number(point[0]), Number(point[1])]);
        }
      }
    }
    if (points.length === 0) {
      return fallback;
    }
    const center = points.reduce((acc, [x, y]) => ({ x: acc.x + x, y: acc.y + y }), { x: 0, y: 0 });
    const centerX = center.x / points.length;
    const centerY = center.y / points.length;
    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    let radius = 0;
    for (const [x, y] of points) {
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
      radius = Math.max(radius, Math.hypot(x - centerX, y - centerY));
    }
    return {
      polygon: points,
      centerX,
      centerY,
      minX,
      maxX,
      minY,
      maxY,
      width: Math.max(12, maxX - minX),
      height: Math.max(12, maxY - minY),
      radius: Math.max(8, radius),
    };
  }

  function getFullCanvasMetrics() {
    const canvas = ctx.canvas;
    const w = canvas?.width ?? 0;
    const h = canvas?.height ?? 0;
    return {
      polygon: [[0, 0], [w, 0], [w, h], [0, h]],
      centerX: w * 0.5,
      centerY: h * 0.5,
      minX: 0,
      maxX: w,
      minY: 0,
      maxY: h,
      width: Math.max(12, w),
      height: Math.max(12, h),
      radius: Math.max(8, Math.hypot(w, h) * 0.5),
    };
  }

  // Inside-ship region = the play-area polygons (same geometry
  // clipToInsideShip masks to). Heat radiates from the ship centroid,
  // city-workers walk inside the ship bounds, hull-flicker fills it.
  function getInsideRegionMetrics(boardId) {
    const canvas = ctx.canvas;
    const polygons = getPlayAreaPolygonsPixels(canvas.width, canvas.height, boardId);
    return metricsFromPixelPolygons(polygons, getFullCanvasMetrics());
  }

  // Outside region = canvas minus the ship (clipToOutsideShip). There
  // is no single closed polygon for it, so coded effects radiate from
  // the full-canvas centroid and span the whole frame; the outside
  // clip restricts the paint to the area surrounding the ship. This is
  // the documented degrade for region-centroid effects (heat/workers)
  // in the outside scope — they centre on the canvas, not on a void
  // around the ship.
  function getOutsideRegionMetrics() {
    return getFullCanvasMetrics();
  }

  window.TT_BEAMER_RUNTIME_ROOM_GEOMETRY = {
    init,
    applyHitareaCalibration: computeHitareaCalibratedPoint,
    getRoomCenterFromPoints,
    getStableRoomStretchAnchor,
    getRoomTransform,
    getRoomPoints,
    getRoomLabelPosition,
    getRoomPolygonPixels,
    getShipPolygonPixels,
    getPlayAreaPolygonsPixels,
    getRoomRenderMetrics,
    getInsideRegionMetrics,
    getOutsideRegionMetrics,
  };
})();
