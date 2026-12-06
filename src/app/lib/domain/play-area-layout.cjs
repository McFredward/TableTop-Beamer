// Shared geometry and layout migration for board imports and the browser.
(() => {
  function clampNormalizedCoordinate(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) {
      return 0.5;
    }
    return Math.max(0, Math.min(1, numeric));
  }

  function normalizePolygonPoint(point) {
    const objectLikePoint = point && typeof point === "object" && !Array.isArray(point)
      ? point
      : null;
    const rawX = Array.isArray(point)
      ? point[0]
      : objectLikePoint?.x ?? objectLikePoint?.[0];
    const rawY = Array.isArray(point)
      ? point[1]
      : objectLikePoint?.y ?? objectLikePoint?.[1];
    return [
      clampNormalizedCoordinate(rawX),
      clampNormalizedCoordinate(rawY),
    ];
  }

  function getNormalizedPolygonArea(points) {
    if (!Array.isArray(points) || points.length < 3) {
      return 0;
    }
    let area = 0;
    for (let index = 0; index < points.length; index += 1) {
      const current = points[index];
      const next = points[(index + 1) % points.length];
      if (!Array.isArray(current) || !Array.isArray(next)) {
        return 0;
      }
      area += Number(current[0]) * Number(next[1]) - Number(next[0]) * Number(current[1]);
    }
    return Math.abs(area / 2);
  }

  function isRenderableNormalizedPolygon(points, { minArea = 0.00003 } = {}) {
    if (!Array.isArray(points) || points.length < 3) {
      return false;
    }
    return getNormalizedPolygonArea(points) >= minArea;
  }

  function normalizeSpecialPolygon(points, fallbackPoints = []) {
    const source = Array.isArray(points) && points.length >= 3 ? points : fallbackPoints;
    const normalized = source.map((entry) => normalizePolygonPoint(entry));
    if (isRenderableNormalizedPolygon(normalized)) {
      return normalized;
    }
    const normalizedFallback = (Array.isArray(fallbackPoints) ? fallbackPoints : [])
      .map((entry) => normalizePolygonPoint(entry));
    if (isRenderableNormalizedPolygon(normalizedFallback)) {
      return normalizedFallback;
    }
    return [
      [0.45, 0.45],
      [0.55, 0.45],
      [0.5, 0.55],
    ];
  }

  function normalizePlayAreaId(value, fallbackIndex = 0) {
    const raw = String(value || "").trim().toLowerCase();
    const sanitized = raw
      .replace(/[^a-z0-9-]/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "");
    return sanitized || `play-area-${fallbackIndex + 1}`;
  }

  function normalizePlayAreaEntry(entry, fallbackIndex = 0) {
    const points = entry?.polygon ?? entry?.points ?? entry;
    const normalizedPolygon = Array.isArray(points)
      ? points.map((point) => normalizePolygonPoint(point))
      : null;
    if (!isRenderableNormalizedPolygon(normalizedPolygon)) {
      return null;
    }
    const id = normalizePlayAreaId(entry?.id, fallbackIndex);
    const fallbackName = `Play Area ${fallbackIndex + 1}`;
    const name = String(entry?.name || "").trim() || fallbackName;
    const holes = normalizePlayAreaHoles(entry?.holes);
    return {
      id,
      name,
      ...(entry?.kind === "outside" && { kind: "outside" }),
      ...(holes.length && { holes }),
      polygon: normalizedPolygon,
    };
  }

  function normalizePlayAreasCollection(playAreas, fallbackPolygon) {
    if (Array.isArray(playAreas) && playAreas.length === 0) return [];
    const normalized = collectValidPlayAreasWithoutImplicitFallback(playAreas);
    return normalized.length ? normalized : [{
      id: "play-area-1",
      name: "Play Area 1",
      polygon: normalizeSpecialPolygon(fallbackPolygon),
    }];
  }

  function collectValidPlayAreasWithoutImplicitFallback(playAreas) {
    const source = Array.isArray(playAreas) ? playAreas : [];
    const normalized = [];
    const seenIds = new Set();
    for (let index = 0; index < source.length; index += 1) {
      const area = normalizePlayAreaEntry(source[index], index);
      if (!area) {
        continue;
      }
      let uniqueId = area.id;
      let suffix = 2;
      while (seenIds.has(uniqueId)) {
        uniqueId = `${area.id}-${suffix}`;
        suffix += 1;
      }
      seenIds.add(uniqueId);
      normalized.push({
        ...area,
        id: uniqueId,
      });
    }
    return normalized;
  }

  const PLAY_AREA_LAYOUT_VERSION = 2;
  const FULL_PLAY_AREA = [[0, 0], [1, 0], [1, 1], [0, 1]];
  const DEFAULT_SHIP_POLYGON = [
    [0.06, 0.08],
    [0.94, 0.08],
    [0.97, 0.5],
    [0.94, 0.92],
    [0.06, 0.92],
    [0.03, 0.5],
  ];

  function normalizePlayAreaHoles(holes) {
    return Array.isArray(holes) ? holes.filter(Array.isArray)
      .map(hole => hole.map(normalizePolygonPoint))
      .filter(hole => isRenderableNormalizedPolygon(hole)) : [];
  }

  function migratePlayAreaLayout(playAreas, version) {
    if (version === PLAY_AREA_LAYOUT_VERSION) {
      return playAreas.map(area => area.kind === "outside" ? area : { ...area, kind: "outside" });
    }
    const outside = playAreas.filter(area => area.kind === "outside");
    const inside = playAreas.filter(area => area.kind !== "outside");
    if (!inside.length) return outside;
    const ids = new Set(outside.map(area => area.id));
    let id = "outside-surroundings";
    for (let suffix = 2; ids.has(id); suffix++) id = `outside-surroundings-${suffix}`;
    return [{
      id,
      name: "Surroundings",
      kind: "outside",
      polygon: FULL_PLAY_AREA,
      holes: inside.map(area => area.polygon),
    }, ...outside];
  }

  function getLegacyPlayAreaPolygon(profile) {
    return profile.playArea ?? profile.shipPolygon ?? profile.shipMask
      ?? profile.insidePolygon ?? profile.outsidePolygon ?? profile.inside?.polygon ?? profile.outside?.polygon;
  }

  function migratePlayAreaProfile(profile, fallbackPolygon = DEFAULT_SHIP_POLYGON) {
    const playAreas = migratePlayAreaLayout(
      normalizePlayAreasCollection(profile.playAreas, getLegacyPlayAreaPolygon(profile) ?? fallbackPolygon),
      profile.playAreaLayoutVersion,
    );
    const selected = profile.selectedPlayAreaId ? normalizePlayAreaId(profile.selectedPlayAreaId) : null;
    return {
      playAreaLayoutVersion: PLAY_AREA_LAYOUT_VERSION,
      playAreas,
      selectedPlayAreaId: playAreas.find(area => area.id === selected)?.id ?? playAreas[0]?.id ?? null,
    };
  }

  const api = {
    PLAY_AREA_LAYOUT_VERSION,
    FULL_PLAY_AREA,
    DEFAULT_SHIP_POLYGON,
    normalizePolygonPoint,
    getNormalizedPolygonArea,
    isRenderableNormalizedPolygon,
    normalizeSpecialPolygon,
    normalizePlayAreasCollection,
    normalizePlayAreaHoles,
    collectValidPlayAreasWithoutImplicitFallback,
    migratePlayAreaLayout,
    migratePlayAreaProfile,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (typeof window !== "undefined") window.TT_BEAMER_PLAY_AREA_LAYOUT = api;
})();
