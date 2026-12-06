// Polygon precedence and snapshot hydration for the browser.
(() => {
  const {
    PLAY_AREA_LAYOUT_VERSION,
    FULL_PLAY_AREA,
    migratePlayAreaLayout,
    normalizePlayAreaHoles,
    normalizePolygonPoint,
    getNormalizedPolygonArea,
    isRenderableNormalizedPolygon,
    normalizeSpecialPolygon,
    normalizePlayAreasCollection,
    collectValidPlayAreasWithoutImplicitFallback,
  } = window.TT_BEAMER_PLAY_AREA_LAYOUT;

  function mergeSnapshotAndCanonicalPlayAreas(snapshotPlayAreas, canonicalPlayAreas, fallbackPolygon) {
    // A saved empty layout overrides geometry reported by an older live snapshot.
    if (canonicalPlayAreas.length === 0) {
      return { playAreas: [], strictSubsetFromSnapshot: false, preferCanonicalSelection: true };
    }
    const snapshotValid = collectValidPlayAreasWithoutImplicitFallback(snapshotPlayAreas);
    const canonicalValid = collectValidPlayAreasWithoutImplicitFallback(canonicalPlayAreas);

    if (snapshotValid.length === 0 && canonicalValid.length === 0) {
      return {
        playAreas: normalizePlayAreasCollection(null, fallbackPolygon),
        strictSubsetFromSnapshot: false,
        preferCanonicalSelection: false,
      };
    }

    if (snapshotValid.length === 0) {
      return {
        playAreas: canonicalValid,
        strictSubsetFromSnapshot: false,
        preferCanonicalSelection: true,
      };
    }

    if (canonicalValid.length === 0) {
      return {
        playAreas: snapshotValid,
        strictSubsetFromSnapshot: false,
        preferCanonicalSelection: false,
      };
    }

    const snapshotIdSet = new Set(snapshotValid.map((entry) => entry.id));
    const canonicalIdSet = new Set(canonicalValid.map((entry) => entry.id));
    const strictSubsetFromSnapshot =
      snapshotValid.length < canonicalValid.length
      && snapshotValid.every((entry) => canonicalIdSet.has(entry.id));

    const mergedById = new Map(canonicalValid.map((entry) => [entry.id, entry]));
    for (const snapshotArea of snapshotValid) {
      if (strictSubsetFromSnapshot && mergedById.has(snapshotArea.id)) {
        continue;
      }
      mergedById.set(snapshotArea.id, snapshotArea);
    }

    const ordered = [];
    const emitted = new Set();
    for (const entry of canonicalValid) {
      const next = mergedById.get(entry.id);
      if (next && !emitted.has(next.id)) {
        ordered.push(next);
        emitted.add(next.id);
      }
    }
    for (const entry of snapshotValid) {
      const next = mergedById.get(entry.id);
      if (next && !emitted.has(next.id)) {
        ordered.push(next);
        emitted.add(next.id);
      }
    }

    return {
      playAreas: ordered,
      strictSubsetFromSnapshot,
      preferCanonicalSelection: strictSubsetFromSnapshot,
    };
  }

  function extractRenderablePlayAreaPolygons(
    playAreas,
    { fallbackPolygon = [], allowDefaultFallbackWhenEmpty = true } = {},
  ) {
    const source = Array.isArray(playAreas) ? playAreas : [];
    const renderable = source
      .map((entry) => {
        const points = entry?.polygon ?? entry?.points ?? entry;
        if (!Array.isArray(points)) {
          return null;
        }
        const normalized = points.map((point) => normalizePolygonPoint(point));
        return isRenderableNormalizedPolygon(normalized) ? normalized : null;
      })
      .filter((polygon) => Array.isArray(polygon));

    if (renderable.length > 0) {
      return renderable;
    }
    if (source.length > 0) {
      return [];
    }
    if (!allowDefaultFallbackWhenEmpty) {
      return [];
    }
    const fallback = normalizeSpecialPolygon(fallbackPolygon, []);
    return isRenderableNormalizedPolygon(fallback) ? [fallback] : [];
  }

  function resolveProfilePolygonContract(profile = {}, fallbackProfile = {}, shipPolygonDefault = []) {
    const profilePlayAreas = Array.isArray(profile.playAreas) ? profile.playAreas : null;
    const fallbackPlayAreas = Array.isArray(fallbackProfile.playAreas) ? fallbackProfile.playAreas : null;
    const candidatePlayAreas = profilePlayAreas ?? fallbackPlayAreas;
    const candidateFallbackPolygon =
      profile.shipPolygon
      ?? profile.shipMask
      ?? profile.insidePolygon
      ?? profile.outsidePolygon
      ?? profile.inside?.polygon
      ?? profile.outside?.polygon
      ?? fallbackProfile.shipPolygon
      ?? fallbackProfile.shipMask
      ?? fallbackProfile.insidePolygon
      ?? fallbackProfile.outsidePolygon
      ?? fallbackProfile.inside?.polygon
      ?? fallbackProfile.outside?.polygon
      ?? shipPolygonDefault;
    const playAreas = normalizePlayAreasCollection(candidatePlayAreas, candidateFallbackPolygon);
    const preferredSelectedId = String(profile.selectedPlayAreaId || fallbackProfile.selectedPlayAreaId || "").trim();
    const selectedPlayAreaId = playAreas.some((entry) => entry.id === preferredSelectedId)
      ? preferredSelectedId
      : playAreas[0]?.id ?? null;
    return {
      playAreas,
      selectedPlayAreaId,
    };
  }

  function extractBoardProfiles(snapshot, runtime) {
    if (snapshot?.boardProfiles && typeof snapshot.boardProfiles === "object") {
      return snapshot.boardProfiles;
    }
    if (runtime?.boardProfiles && typeof runtime.boardProfiles === "object") {
      return runtime.boardProfiles;
    }
    return null;
  }

  function applySnapshotPolygonState({ state, snapshot, runtime, boardIds = [], shipPolygonDefault = [] }) {
    const snapshotPlayAreasByBoard =
      snapshot?.playAreasByBoard && typeof snapshot.playAreasByBoard === "object"
        ? snapshot.playAreasByBoard
        : runtime?.playAreasByBoard && typeof runtime.playAreasByBoard === "object"
          ? runtime.playAreasByBoard
          : null;
    const snapshotSelectedByBoard =
      snapshot?.selectedPlayAreaIdByBoard && typeof snapshot.selectedPlayAreaIdByBoard === "object"
        ? snapshot.selectedPlayAreaIdByBoard
        : runtime?.selectedPlayAreaIdByBoard && typeof runtime.selectedPlayAreaIdByBoard === "object"
          ? runtime.selectedPlayAreaIdByBoard
          : null;
    const snapshotBoardProfiles = extractBoardProfiles(snapshot, runtime);

    const hasSnapshotPolygonData = Boolean(snapshotPlayAreasByBoard || snapshotSelectedByBoard || snapshotBoardProfiles);
    if (!hasSnapshotPolygonData) {
      return {
        playAreasByBoard: { ...(state?.playAreasByBoard ?? {}) },
        selectedPlayAreaIdByBoard: { ...(state?.selectedPlayAreaIdByBoard ?? {}) },
        appliedFromSnapshot: false,
      };
    }

    const candidateBoardIds = new Set([
      ...boardIds,
      ...Object.keys(state?.playAreasByBoard ?? {}),
      ...Object.keys(snapshotPlayAreasByBoard ?? {}),
      ...Object.keys(snapshotSelectedByBoard ?? {}),
      ...Object.keys(snapshotBoardProfiles ?? {}),
    ]);

    const nextPlayAreasByBoard = {};
    const nextSelectedPlayAreaIdByBoard = {};
    const issues = [];

    for (const boardId of candidateBoardIds) {
      const statePlayAreas = state?.playAreasByBoard?.[boardId];
      const stateSelectedId = String(state?.selectedPlayAreaIdByBoard?.[boardId] || "").trim();
      const profile = snapshotBoardProfiles?.[boardId] ?? null;

      const fallbackPolygon =
        (Array.isArray(statePlayAreas) && statePlayAreas[0]?.polygon)
        ?? profile?.shipPolygon
        ?? profile?.insidePolygon
        ?? profile?.outsidePolygon
        ?? shipPolygonDefault;

      const contracted = resolveProfilePolygonContract(profile ?? {}, { playAreas: statePlayAreas ?? null, selectedPlayAreaId: stateSelectedId }, fallbackPolygon);
      const contractedPlayAreas = contracted.playAreas;
      const snapshotPlayAreas = Array.isArray(snapshotPlayAreasByBoard?.[boardId])
        ? snapshotPlayAreasByBoard[boardId]
        : null;
      const canonicalSourcePlayAreas = Array.isArray(profile?.playAreas) ? profile.playAreas : [];
      const canonicalValid = collectValidPlayAreasWithoutImplicitFallback(canonicalSourcePlayAreas);
      const snapshotValid = collectValidPlayAreasWithoutImplicitFallback(snapshotPlayAreas);
      if (canonicalSourcePlayAreas.length > 0 && canonicalValid.length === 0) {
        issues.push({
          code: "canonical-play-areas-invalid",
          boardId,
          source: "boardProfiles",
          detail: "Canonical board profile playAreas are present but invalid",
        });
      }
      if (Array.isArray(snapshotPlayAreas) && snapshotPlayAreas.length > 0 && snapshotValid.length === 0) {
        issues.push({
          code: "snapshot-play-areas-invalid",
          boardId,
          source: "snapshot",
          detail: "Snapshot playAreas are present but invalid",
        });
      }
      const mergedSource = Array.isArray(profile?.playAreas) && profile.playAreaLayoutVersion === PLAY_AREA_LAYOUT_VERSION
        ? { playAreas: migratePlayAreaLayout(contractedPlayAreas, profile.playAreaLayoutVersion), preferCanonicalSelection: true }
        : mergeSnapshotAndCanonicalPlayAreas(snapshotPlayAreas, contractedPlayAreas, fallbackPolygon);
      const normalizedPlayAreas = normalizePlayAreasCollection(mergedSource.playAreas, fallbackPolygon);

      const snapshotSelected = String(snapshotSelectedByBoard?.[boardId] || "").trim();
      const contractedSelected = String(contracted.selectedPlayAreaId || "").trim();
      const preferredSelected = mergedSource.preferCanonicalSelection
        ? contractedSelected || snapshotSelected || stateSelectedId
        : snapshotSelected || contractedSelected || stateSelectedId;
      const selectedPlayAreaId = normalizedPlayAreas.some((entry) => entry.id === preferredSelected)
        ? preferredSelected
        : normalizedPlayAreas[0]?.id ?? null;

      nextPlayAreasByBoard[boardId] = normalizedPlayAreas;
      nextSelectedPlayAreaIdByBoard[boardId] = selectedPlayAreaId;

      if (
        normalizedPlayAreas.length === 1
        && normalizedPlayAreas[0]?.id === "play-area-1"
        && (canonicalSourcePlayAreas.length > 0 || (Array.isArray(snapshotPlayAreas) && snapshotPlayAreas.length > 0))
      ) {
        const hasAnyValid = canonicalValid.length > 0 || snapshotValid.length > 0;
        if (!hasAnyValid) {
          issues.push({
            code: "canonical-fallback-applied",
            boardId,
            source: canonicalSourcePlayAreas.length > 0 ? "boardProfiles" : "snapshot",
            detail: "Fallback play-area-1 was applied because canonical sources were invalid",
          });
        }
      }
    }

    return {
      playAreasByBoard: nextPlayAreasByBoard,
      selectedPlayAreaIdByBoard: nextSelectedPlayAreaIdByBoard,
      appliedFromSnapshot: true,
      issues,
    };
  }

  const api = {
    PLAY_AREA_LAYOUT_VERSION,
    FULL_PLAY_AREA,
    migratePlayAreaLayout,
    normalizePlayAreaHoles,
    normalizePolygonPoint,
    getNormalizedPolygonArea,
    isRenderableNormalizedPolygon,
    normalizeSpecialPolygon,
    normalizePlayAreasCollection,
    extractRenderablePlayAreaPolygons,
    resolveProfilePolygonContract,
    applySnapshotPolygonState,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }

  if (typeof window !== "undefined") {
    window.TT_BEAMER_POLYGON_CONTRACT = api;
  }
})();
