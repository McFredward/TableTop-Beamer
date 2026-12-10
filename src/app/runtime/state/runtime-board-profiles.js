// board profile hydration module.
//
// Owns the board-profile shape: create defaults, build snapshots from
// runtime state, serialize to storage, apply hydrated profiles back to
// state, extract candidates from persistence, migrate legacy profiles,
// and the top-level loadBoardProfiles bootstrap.
//
// BOARDS is reassigned via the injected setBoards callback.
(() => {
  let ctx = null;

  function init(dependencies) {
    ctx = dependencies;
  }

  // Phase 28 B1 (T-28-01-01): path-traversal-safe profile-name validator.
  // Accepts trimmed strings matching /^[a-zA-Z0-9 _.-]{1,80}$/, returns the
  // trimmed string. Anything else (non-string, empty, traversal chars,
  // overlength, etc.) is silently coerced to null. Used both when building
  // outbound profiles and when applying inbound profiles, so the field is
  // always normalized at trust-boundary entry.
  const PROFILE_NAME_PATTERN = /^[a-zA-Z0-9 _.-]{1,80}$/;
  function validateProfileName(raw) {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    return PROFILE_NAME_PATTERN.test(trimmed) ? trimmed : null;
  }

  function createDefaultBoardProfiles() {
    return Object.fromEntries(
      ctx.getBoards().map((board) => [
        board.id,
        {
          roomCatalog: board.rooms.map((room) => ctx.roomToCatalogEntry(room)),
          roomClusters: Array.isArray(board.roomClusters) ? board.roomClusters.map((cluster) => ({ ...cluster })) : [],
          // Phase 29 h1: room polygons live in roomCatalog[*].polygon —
          // no separate per-room map on the profile shape.
          playAreas: ctx.normalizePlayAreasCollection(null, ctx.SHIP_POLYGON_DEFAULT),
          selectedPlayAreaId: "play-area-1",
          roomFx: ctx.normalizeRoomFxProfile({ animations: ctx.createDefaultRoomAnimationDefinitions() }),
          insideFx: ctx.normalizeInsideFxProfile({ animations: ctx.createDefaultInsideAnimationDefinitions() }),
          outsideFx: ctx.normalizeOutsideFxProfile(ctx.OUTSIDE_FX_DEFAULT),
          ...(board.cameraTracks && { cameraTracks: board.cameraTracks }),
          videoCodec: window.TT_BEAMER_CONFIG?.defaultVideoCodecForBoard?.(board.id) ?? "vp9",
        },
      ]),
    );
  }

  function buildBoardProfilesFromState() {
    const state = ctx.state;
    return Object.fromEntries(
      ctx.getBoards().map((board) => [
        board.id,
        {
          roomCatalog: board.rooms.map((room) => ctx.roomToCatalogEntry(room)),
          roomClusters: Array.isArray(board.roomClusters) ? board.roomClusters.map((cluster) => ({ ...cluster })) : [],
          // Phase 29 h1: per-room polygons travel via roomCatalog
          // entries (roomToCatalogEntry serializes room.polygon) — no
          // separate top-level map.
          playAreas: ctx.getPlayAreas(board.id).map((area) => ({
            id: area.id,
            name: area.name,
            ...(area.kind === "outside" && { kind: "outside" }),
            ...(area.holes?.length && { holes: area.holes }),
            polygon: ctx.normalizeShipPolygon(area.polygon),
          })),
          playAreaLayoutVersion: window.TT_BEAMER_POLYGON_CONTRACT.PLAY_AREA_LAYOUT_VERSION,
          selectedPlayAreaId: ctx.getSelectedPlayAreaId(board.id),
          roomFx: ctx.normalizeRoomFxProfile(state.roomFxByBoard?.[board.id]),
          insideFx: ctx.normalizeInsideFxProfile(state.insideFxByBoard[board.id]),
          outsideFx: ctx.normalizeOutsideFxProfile(state.outsideFxByBoard[board.id]),
          defaultAnimations: state.defaultAnimationsByBoard[board.id] || [],
          frozenRooms: state.frozenRoomsByBoard[board.id] || {},
          ...(state.shipAmbienceByBoard?.[board.id] && { shipAmbience: state.shipAmbienceByBoard[board.id] }),
          ...(board.cameraTracks && { cameraTracks: board.cameraTracks }),
          // Phase 58 hotfix (2026-06-28): per-board video codec.
          videoCodec: state.videoCodecByBoard?.[board.id]
            || (window.TT_BEAMER_CONFIG?.defaultVideoCodecForBoard?.(board.id) ?? "vp9"),
          // Phase 28 B1 (D-02): emit explicit null when invalid OR absent so
          // the round-trip is bit-exact for boards that have never had a
          // profile loaded. The server's BOARD_PROFILE_FIELDS iterator
          // skips `undefined` but persists `null`.
          lastUsedProfileName: validateProfileName(state.lastUsedProfileNameByBoard?.[board.id]),
        },
      ]),
    );
  }

  function buildPersistedRuntimeSettingsFromState() {
    const state = ctx.state;
    return {
      audio: {
        enabled: Boolean(state.audio.enabled),
        volume: window.TT_BEAMER_RUNTIME_UTILS.clamp01(Number(state.audio.volume) || 0),
      },
      animationSpeed: ctx.clampAnimationSpeed(state.animationSpeed),
      diagnosticOverlay: Boolean(state.diagnosticOverlay),
      dashboardPreview: window.TT_BEAMER_STATE.normalizeDashboardPreview(state.dashboardPreview),
      ...(window.TT_BEAMER_RUNTIME_PROJECTION_MAPPING
        ? { projectionMapping: { corners: window.TT_BEAMER_RUNTIME_PROJECTION_MAPPING.getCornersForPersistence() } }
        : {}),
    };
  }

  function buildBoardProfileStoragePayload() {
    return {
      schema: "tt-beamer.board-profiles.v3",
      savedAt: new Date().toISOString(),
      boards: buildBoardProfilesFromState(),
      ...buildPersistedRuntimeSettingsFromState(),
    };
  }

  function applyPersistedRuntimeSettings(payload) {
    if (!payload || typeof payload !== "object") {
      return;
    }
    const state = ctx.state;

    if (payload.audio && typeof payload.audio === "object") {
      state.audio.enabled = Boolean(payload.audio.enabled);
      const nextVolume = Number(payload.audio.volume);
      if (Number.isFinite(nextVolume)) {
        state.audio.volume = window.TT_BEAMER_RUNTIME_UTILS.clamp01(nextVolume);
      }
    }

    if (Object.prototype.hasOwnProperty.call(payload, "animationSpeed")) {
      state.animationSpeed = ctx.clampAnimationSpeed(payload.animationSpeed);
    }

    if (Object.prototype.hasOwnProperty.call(payload, "diagnosticOverlay")) {
      state.diagnosticOverlay = Boolean(payload.diagnosticOverlay);
    }

    if (payload.dashboardPreview && typeof payload.dashboardPreview === "object") {
      state.dashboardPreview = window.TT_BEAMER_STATE.normalizeDashboardPreview(payload.dashboardPreview);
    }
  }

  function applyBoardProfilesToState(profiles) {
    const state = ctx.state;
    const nextBoards = ctx.getBoards().map((board) => {
      const roomCatalog = profiles?.[board.id]?.roomCatalog ?? profiles?.[board.id]?.rooms ?? null;
      const nextBoard = ctx.applyRoomCatalog(board, roomCatalog);
      nextBoard.roomClusters = Array.isArray(profiles?.[board.id]?.roomClusters)
        ? profiles[board.id].roomClusters.map((cluster) => ({ ...cluster }))
        : Array.isArray(nextBoard.roomClusters)
          ? nextBoard.roomClusters.map((cluster) => ({ ...cluster }))
          : [];
      if (profiles?.[board.id]?.cameraTracks && typeof profiles[board.id].cameraTracks === "object") {
        nextBoard.cameraTracks = structuredClone(profiles[board.id].cameraTracks);
      }
      return nextBoard;
    });
    ctx.setBoards(nextBoards);
    const BOARDS = ctx.getBoards();
    // Phase 29 h1: state.specialPolygonsByBoard is gone — room.polygon
    // (populated by applyRoomCatalog above from profiles[boardId].roomCatalog)
    // is the single source of truth for room polygons.
    state.defaultAnimationsByBoard = Object.fromEntries(
      BOARDS.map((board) => [board.id, Array.isArray(profiles?.[board.id]?.defaultAnimations) ? profiles[board.id].defaultAnimations : []]),
    );
    state.frozenRoomsByBoard = Object.fromEntries(
      BOARDS.map((board) => [board.id, ctx.normalizeFrozenRoomsMap(profiles?.[board.id]?.frozenRooms, board.id)]),
    );
    state.shipAmbienceByBoard = Object.fromEntries(
      BOARDS.map(board => [board.id, profiles?.[board.id]?.shipAmbience]),
    );
    // The incoming config may carry polygons with a
    // different centroid than whatever we had cached. Clear every
    // anchor so each room reseats its stable stretch origin from the
    // freshly-hydrated polygon on next access.
    if (state.roomStretchAnchorCache) {
      state.roomStretchAnchorCache.clear();
    }
    state.playAreasByBoard = Object.fromEntries(
      BOARDS.map((board) => {
        const profile = profiles?.[board.id] ?? {};
        const migratedPlayAreas = ctx.normalizePlayAreasCollection(
          profile.playAreas,
          profile.shipPolygon ?? profile.shipMask ?? ctx.SHIP_POLYGON_DEFAULT,
        );
        return [board.id, migratedPlayAreas];
      }),
    );
    state.selectedPlayAreaIdByBoard = Object.fromEntries(
      BOARDS.map((board) => {
        const profile = profiles?.[board.id] ?? {};
        const areas = state.playAreasByBoard[board.id] ?? ctx.normalizePlayAreasCollection(null, ctx.SHIP_POLYGON_DEFAULT);
        const preferred = String(profile.selectedPlayAreaId || "").trim();
        const selected = areas.some((area) => area.id === preferred) ? preferred : areas[0]?.id ?? null;
        return [board.id, selected];
      }),
    );
    state.shipPolygonsByBoard = Object.fromEntries(
      BOARDS.map((board) => {
        const selected = ctx.getSelectedPlayArea(board.id);
        return [board.id, selected ? ctx.normalizeShipPolygon(selected.polygon) : []];
      }),
    );
    state.outsideFxByBoard = Object.fromEntries(
      BOARDS.map((board) => [board.id, ctx.normalizeOutsideFxProfile(profiles?.[board.id]?.outsideFx)]),
    );
    state.roomFxByBoard = Object.fromEntries(
      BOARDS.map((board) => [board.id, ctx.normalizeRoomFxProfile(profiles?.[board.id]?.roomFx)]),
    );
    state.insideFxByBoard = Object.fromEntries(
      BOARDS.map((board) => [board.id, ctx.normalizeInsideFxProfile(profiles?.[board.id]?.insideFx)]),
    );
    // Phase 28 B1 (D-02): hydrate per-board last-used projection profile name.
    // Validator rejects path-traversal characters (T-28-01-01) and clamps
    // invalid/absent values to null so legacy boards (no field on disk) cleanly
    // fall through to the auto-load default-geometry branch (D-03 fallback).
    state.lastUsedProfileNameByBoard = Object.fromEntries(
      BOARDS.map((board) => [
        board.id,
        validateProfileName(profiles?.[board.id]?.lastUsedProfileName),
      ]),
    );
    // Phase 58 hotfix (2026-06-28): per-board video codec. Hydrate to the
    // saved value when valid, else the per-board default (Frostpunk → h264,
    // everything else → vp9) so the Board-settings select always shows a
    // concrete codec.
    const defaultCodecFor = window.TT_BEAMER_CONFIG?.defaultVideoCodecForBoard
      || ((id) => (id === "frostpunk" ? "h264" : "vp9"));
    state.videoCodecByBoard = Object.fromEntries(
      BOARDS.map((board) => {
        const vc = profiles?.[board.id]?.videoCodec;
        return [board.id, (vc === "h264" || vc === "vp9") ? vc : defaultCodecFor(board.id)];
      }),
    );
  }

  function extractBoardProfilesCandidate(raw) {
    return ctx.extractBoardProfilesCandidateFromPersistence(raw, ctx.getBoards());
  }

  function buildMigratedBoardProfiles(candidate) {
    return ctx.buildMigratedBoardProfilesFromPersistence({
      boards: ctx.getBoards(),
      candidate,
      createDefaultBoardProfiles,
      HITAREA_CALIBRATION_DEFAULT: ctx.HITAREA_CALIBRATION_DEFAULT,
      createDefaultRoomAnimationDefinitions: ctx.createDefaultRoomAnimationDefinitions,
      createDefaultInsideAnimationDefinitions: ctx.createDefaultInsideAnimationDefinitions,
      OUTSIDE_FX_DEFAULT: ctx.OUTSIDE_FX_DEFAULT,
    });
  }

  // Hydrate from the server-supplied bootstrap payload. If none
  // is available, apply defaults so the runtime still has valid state (the
  // blocking error overlay handles user-visible messaging separately).
  function loadBoardProfiles() {
    const bootstrapPayload = window.__TT_BEAMER_BOOTSTRAP_CONFIG__ || null;
    if (bootstrapPayload && typeof bootstrapPayload === "object") {
      const candidate = extractBoardProfilesCandidate(bootstrapPayload);
      if (candidate) {
        applyBoardProfilesToState(buildMigratedBoardProfiles(candidate));
        applyPersistedRuntimeSettings(bootstrapPayload);
        return;
      }
    }
    applyBoardProfilesToState(buildMigratedBoardProfiles(null));
  }

  window.TT_BEAMER_RUNTIME_BOARD_PROFILES = {
    init,
    createDefaultBoardProfiles,
    buildBoardProfilesFromState,
    buildPersistedRuntimeSettingsFromState,
    buildBoardProfileStoragePayload,
    applyPersistedRuntimeSettings,
    applyBoardProfilesToState,
    extractBoardProfilesCandidate,
    buildMigratedBoardProfiles,
    loadBoardProfiles,
    // Phase 28 B1: exported for cross-module consumers (e.g. defensive
    // re-validation at write sites in runtime-projection-profile-persistence).
    validateProfileName,
  };
})();
