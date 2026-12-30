// live-sync core module.
//
// Owns the live-sync command/snapshot pipeline:
//   - shouldApplySnapshotVersion (monotonic version gate)
//   - pollLiveSnapshotOnce (HTTP polling loop with backoff)
//   - emitLiveMutation (command POST with retry + trace)
//   - applyLiveRuntimeSnapshot (full snapshot apply with polygon
//     hydration, audio/visual side effects, version bookkeeping)
//   - connectLiveSyncSocket (WebSocket lifecycle + message routing)
//
// Dependencies injected via ctx.
(() => {
  let ctx = null;

  // Phase-31 h22 (2026-05-06): page-load timestamp. Drags older than
  // this are by definition stale (they were sent BEFORE this page
  // loaded) and must not be replayed. The 5 s wall-clock check we had
  // in h21b can fail when the server's clock is slightly ahead, or
  // when a slow page load means the snapshot's drag-at is technically
  // within 5 s of "now" but predates the page mount.
  const _pageLoadAtMs = Date.now();
  // h31 diagnostic counter for align-grid-snapshot receive logs.
  let _gridSnapApplyLogCount = 0;

  // Phase 58 Wave 3.7h (2026-06-05): absence tracking for the snapshot
  // in-flight merge. Snapshot apply wholesale-replaces
  // state.runningAnimations, which made TRANSIENT snapshot omission
  // indistinguishable from removal — the root design flaw behind 8
  // narrow patches (v1.2.6-1.2.13). The model is now: a running
  // animation is removed only by (1) an explicit remove mutation
  // (stop-animation / clear-all), (2) board mismatch, or (3) SUSTAINED
  // absence from snapshots (> ABSENCE_REMOVAL_GRACE_MS). Map keyed by
  // animation id → epoch ms of the FIRST snapshot that omitted it.
  const absentSinceMsById = new Map();
  const ABSENCE_REMOVAL_GRACE_MS = 2000;

  // Phase-31 h29 (2026-05-06): after applying align-corner-drag, the
  // grid changes via gridState.setPoint — but neither projection
  // mapping's applyTransform (intentionally a no-op since Phase 30) nor
  // setPoint itself trigger handle/line redraw. The local handle-drag
  // module calls positionHandles + drawLines + positionRotateHandles
  // after every drag step (handle-drag.js:124-127, 232-235, 317-320,
  // 481-484, 545-548) — when a drag arrives via WS we need the same
  // post-step redraw on this side, otherwise the streamed video shows
  // the warped board updating but the handle/line overlay frozen at
  // the pre-drag positions. Critical on the SSR Chromium tab: its
  // handles + lines are encoded into the streamed frame the user sees.
  //
  // h37 (2026-05-06): also re-render the room polygon overlay after a
  // grid change. Both the SSR Chromium tab (whose polygons get encoded
  // into the streamed frame) and Pi /output/ (whose polygons overlay
  // the streamed video) need this — without it, the polygons stay at
  // pre-drag positions while the warped board reflects the drag, so
  // the user sees a desync between the streamed board and the room
  // outlines until something else triggers a re-render.
  function _redrawHandlesAfterCornerDrag() {
    try {
      const hUi = window.TT_BEAMER_RUNTIME_PROJECTION_HANDLE_UI;
      if (hUi) {
        if (typeof hUi.getHandlesVisible !== "function" || hUi.getHandlesVisible()) {
          if (typeof hUi.positionHandles === "function") hUi.positionHandles();
          if (typeof hUi.positionRotateHandles === "function") hUi.positionRotateHandles();
          if (typeof hUi.drawLines === "function") hUi.drawLines();
        }
      }
      // h37: refresh the room polygon overlay so the streamed frame
      // (SSR tab) and the local /output/ overlay (Pi) both reflect
      // the new grid warp on the same frame as the handles.
      if (ctx && typeof ctx.renderRoomOverlay === "function") {
        try { ctx.renderRoomOverlay(); } catch (_) {}
      }
    } catch (err) {
      console.warn("[align-corner-drag] handle redraw failed:", err?.message || err);
    }
  }

  function init(dependencies) {
    ctx = dependencies;
  }

  function shouldApplySnapshotVersion(incomingVersion) {
    const liveSync = ctx.liveSync;
    if (!Number.isFinite(Number(incomingVersion))) {
      return false;
    }
    const normalizedIncomingVersion = Number(incomingVersion);
    if (normalizedIncomingVersion <= liveSync.lastAppliedVersion) {
      liveSync.applyRejectCounters.staleVersion += 1;
      return false;
    }
    return true;
  }

  async function pollLiveSnapshotOnce() {
    const liveSync = ctx.liveSync;
    if (!liveSync.pollingEnabled || liveSync.pollInFlight) {
      return;
    }
    liveSync.pollInFlight = true;
    try {
      const params = new URLSearchParams({
        sinceVersion: String(Math.max(0, Number(liveSync.lastAppliedVersion) || 0)),
      });
      const response = await fetch(`/api/live/snapshot?${params.toString()}`, {
        method: "GET",
        headers: {
          accept: "application/json",
        },
      });
      if (!response.ok) {
        throw new Error(`snapshot fetch failed (${response.status})`);
      }
      const payload = await response.json();
      const envelope = ctx.normalizeSnapshotEnvelope(payload);
      const incomingVersion = envelope.version;
      if (incomingVersion !== null) {
        liveSync.lastSessionVersion = Math.max(liveSync.lastSessionVersion, incomingVersion);
      }
      if (shouldApplySnapshotVersion(incomingVersion) && envelope.snapshot) {
        // Phase-31 h43 (2026-05-06): eager grid apply BEFORE
        // applyLiveRuntimeSnapshot — see live-hello handler for why
        // (silent throw in 200+ lines of pre-grid apply code can hide
        // the grid apply at line ~490). The eager apply is idempotent
        // (gated by _lastAppliedAlignGridSnapshotKey).
        try {
          const pollRuntime = envelope.snapshot?.runtime;
          const pollGridSnap = pollRuntime?.lastAlignGridSnapshot;
          if (
            ctx.getOutputRole?.() === ctx.OUTPUT_ROLE_FINAL
            && pollGridSnap
            && typeof pollGridSnap === "object"
            && Array.isArray(pollGridSnap.srcXs)
            && Array.isArray(pollGridSnap.srcYs)
            && Array.isArray(pollGridSnap.points)
          ) {
            const localClientId = liveSync.clientId;
            const isOriginator =
              !!localClientId
              && pollGridSnap.originatorClientId === localClientId;
            if (!isOriginator) {
              const snapKey =
                `${pollGridSnap.at || ""}:`
                + `${pollGridSnap.profileId || ""}:`
                + `${pollGridSnap.points?.length || 0}`;
              if (ctx.state._lastAppliedAlignGridSnapshotKey !== snapKey) {
                const gridState = window.TT_BEAMER_RUNTIME_PROJECTION_GRID_STATE;
                if (gridState && typeof gridState.restoreGridSnapshot === "function") {
                  const points2D = [];
                  for (let r = 0; r < pollGridSnap.srcYs.length; r++) {
                    points2D[r] = [];
                    for (let c = 0; c < pollGridSnap.srcXs.length; c++) {
                      points2D[r][c] = {
                        x: pollGridSnap.srcXs[c],
                        y: pollGridSnap.srcYs[r],
                      };
                    }
                  }
                  for (const pt of pollGridSnap.points) {
                    if (
                      Number.isInteger(pt.row) && Number.isInteger(pt.col)
                      && points2D[pt.row] && points2D[pt.row][pt.col]
                    ) {
                      points2D[pt.row][pt.col] = { x: pt.x, y: pt.y };
                    }
                  }
                  gridState.restoreGridSnapshot({
                    srcXs: pollGridSnap.srcXs.slice(),
                    srcYs: pollGridSnap.srcYs.slice(),
                    points: points2D,
                  });
                  ctx.state._lastAppliedAlignGridSnapshotKey = snapKey;
                  ctx.state._lastAppliedAlignGridBoardId = pollGridSnap.boardId || null;
                  if (pollGridSnap.isBaseline || pollGridSnap.originatorClientId === "server-board-switch" || pollGridSnap.originatorClientId === "server-disk-restore") {
                    try { window.TT_BEAMER_RUNTIME_PROJECTION_PROFILE_PERSISTENCE?.captureRemoteBaseline?.(pollGridSnap.profileId ?? null); } catch (_) {}
                  }
                  _redrawHandlesAfterCornerDrag();
                  console.log(
                    `[align-grid-snapshot] poll eager-apply OK `
                    + `profile=${pollGridSnap.profileId} `
                    + `points=${pollGridSnap.points.length}`,
                  );
                }
              }
            }
          }
        } catch (err) {
          console.warn(
            "[align-grid-snapshot] poll eager-apply failed:",
            err?.message || err,
          );
        }
        // Phase-31 h44 (2026-05-06): eager alignMode apply, same shape
        // as the h43 eager grid apply. The 200-line normalizer trap
        // inside applyLiveRuntimeSnapshot CAN throw after state.alignMode
        // is set but BEFORE syncAlignModePanel runs — leaving the body
        // class `.align-mode-active` un-toggled, so renderRoomOverlay
        // never fires (overlay starts empty after replaceChildren and
        // CSS keeps display:none). Visible to the user as: align-mode
        // toggle on → polygons don't appear; align-mode toggle off →
        // polygons that DID appear (via drag re-renders) stay visible.
        // Eagerly applying alignMode + syncAlignModePanel guarantees
        // the class toggle + renderRoomOverlay regardless of whether
        // the slow-path completes.
        try {
          const pollSnap = envelope.snapshot;
          const pollRuntime = pollSnap?.runtime;
          let nextAlign = null;
          if (typeof pollSnap?.alignMode === "boolean") {
            nextAlign = pollSnap.alignMode;
          } else if (typeof pollRuntime?.alignMode === "boolean") {
            nextAlign = pollRuntime.alignMode;
          }
          if (nextAlign !== null && ctx.state) {
            ctx.state.alignMode = nextAlign;
            if (typeof ctx.syncAlignModePanel === "function") {
              ctx.syncAlignModePanel();
            }
          }
        } catch (err) {
          console.warn("[align-toggle] poll eager-apply failed:", err?.message || err);
        }
        const applied = applyLiveRuntimeSnapshot(envelope.snapshot, {
          version: incomingVersion,
          mutationEnvelope: null,
          mutationType: "snapshot-poll",
        });
        if (applied) {
          // Mark that the first server-driven snapshot has been applied
          ctx.liveSync.firstServerSnapshotApplied = true;
          ctx.resolvePendingMutationsByVersion(incomingVersion);
        }
      }
      liveSync.pollBackoffMs = 0;
      const hasPending = liveSync.pendingMutations.size > 0;
      if (!hasPending && ctx.triggerFeedback && ctx.getOutputRole() === ctx.OUTPUT_ROLE_CONTROL) {
        if (ctx.triggerFeedback.textContent?.includes("Pending:")) {
          ctx.triggerFeedback.textContent = "Status: snapshot synchronized";
        }
      }
      ctx.scheduleNextLiveSnapshotPoll();
    } catch {
      const nextBackoff = liveSync.pollBackoffMs > 0 ? Math.min(ctx.LIVE_POLL_MAX_BACKOFF_MS, Math.floor(liveSync.pollBackoffMs * 2)) : 400;
      const jitter = Math.floor(Math.random() * 120);
      liveSync.pollBackoffMs = Math.min(ctx.LIVE_POLL_MAX_BACKOFF_MS, nextBackoff + jitter);
      ctx.scheduleNextLiveSnapshotPoll(liveSync.pollBackoffMs);
    } finally {
      liveSync.pollInFlight = false;
    }
  }

  async function emitLiveMutation(mutationType, payload = {}) {
    const liveSync = ctx.liveSync;
    const normalizedPayload = ctx.normalizeLiveMutationPayload(mutationType, payload);
    const mutationId = `cmd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const queuedAt = Date.now();
    if (mutationType === "context-update") {
      for (const [pendingMutationId, entry] of liveSync.pendingMutations.entries()) {
        if (entry?.mutationType === "context-update") {
          liveSync.pendingMutations.delete(pendingMutationId);
        }
      }
    }
    liveSync.pendingMutations.set(mutationId, {
      mutationId,
      mutationType,
      queuedAt,
      acceptedVersion: null,
    });
    ctx.recordMutationTrace(mutationId, "command_emit");
    try {
      let ack = null;
      for (let attempt = 1; attempt <= ctx.LIVE_COMMAND_RETRY_MAX_ATTEMPTS; attempt += 1) {
        const controller = new AbortController();
        const timeoutId = window.setTimeout(() => {
          controller.abort();
        }, ctx.LIVE_COMMAND_TIMEOUT_MS);
        try {
          const response = await fetch("/api/live/command", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json",
            },
            signal: controller.signal,
            body: JSON.stringify({
              mutationId,
              mutationType,
              role: ctx.getOutputRole(),
              clientId: liveSync.clientId ?? undefined,
              payload: {
                ...normalizedPayload,
                retryAttempt: attempt,
                retryMaxAttempts: ctx.LIVE_COMMAND_RETRY_MAX_ATTEMPTS,
              },
            }),
          });
          if (!response.ok) {
            const serverError = new Error(`command rejected (${response.status})`);
            serverError.status = response.status;
            throw serverError;
          }
          ack = await response.json();
          break;
        } catch (error) {
          const timeoutLike = error instanceof DOMException && error.name === "AbortError";
          const status = Number(error?.status);
          const retryable = timeoutLike || (Number.isFinite(status) && status >= 500);
          if (!retryable || attempt >= ctx.LIVE_COMMAND_RETRY_MAX_ATTEMPTS) {
            throw error;
          }
          const backoffMs = Math.min(1200, Math.round(ctx.LIVE_COMMAND_RETRY_BASE_DELAY_MS * (2 ** (attempt - 1))));
          ctx.recordMutationTrace(mutationId, `command_retry_${attempt}`);
          await new Promise((resolve) => {
            window.setTimeout(resolve, backoffMs);
          });
        } finally {
          window.clearTimeout(timeoutId);
        }
      }
      if (!ack) {
        throw new Error("command acknowledgement missing");
      }
      liveSync.lastCommandAcceptedAt = Date.now();
      if (Number.isFinite(Number(ack?.version))) {
        const version = Number(ack.version);
        liveSync.lastCommandAcceptedVersion = Math.max(liveSync.lastCommandAcceptedVersion, version);
        liveSync.lastSessionVersion = Math.max(liveSync.lastSessionVersion, version);
        const pendingEntry = liveSync.pendingMutations.get(mutationId);
        if (pendingEntry) {
          pendingEntry.acceptedVersion = version;
          liveSync.pendingMutations.set(mutationId, pendingEntry);
        }
      }
      ctx.recordMutationTrace(mutationId, "command_accepted");
      liveSync.preferFastPollingUntil = Date.now() + 2000;
      ctx.scheduleNextLiveSnapshotPoll(0);
      return ack;
    } catch (error) {
      const timeoutLike = error instanceof DOMException && error.name === "AbortError";
      const statusDetail = timeoutLike
        ? `Status: ${mutationType} command timed out after ${ctx.LIVE_COMMAND_TIMEOUT_MS}ms`
        : `Status: ${mutationType} command failed`;
      const backgroundContextSync = mutationType === "context-update"
        && String(payload?.reason || "").includes("room-draft-sync");
      if (ctx.getOutputRole() === ctx.OUTPUT_ROLE_CONTROL && !backgroundContextSync) {
        ctx.reportActionError(statusDetail, {
          toastText: timeoutLike
            ? `Command timeout: ${mutationType} did not respond`
            : `Command failed: ${mutationType}`,
          dedupeKey: `command-${mutationType}-${timeoutLike ? "timeout" : "failed"}`,
        });
      }
      liveSync.pendingMutations.delete(mutationId);
      throw error;
    }
  }

  function applyLiveRuntimeSnapshot(snapshot, { version = null, mutationEnvelope = null, mutationType = null } = {}) {
    const state = ctx.state;
    const liveSync = ctx.liveSync;
    const numericVersion = Number.isFinite(version) ? Number(version) : null;
    const envelopeVersion = Number.isFinite(Number(mutationEnvelope?.serverVersion))
      ? Number(mutationEnvelope.serverVersion)
      : null;
    const effectiveVersion = envelopeVersion ?? numericVersion;
    if (!ctx.shouldApplyMutationEnvelope(version, mutationEnvelope)) {
      return false;
    }
    if (ctx.getOutputRole?.() === ctx.OUTPUT_ROLE_CONTROL) {
      window.TT_BEAMER_SHIP_AMBIENCE_CONTROLS?.apply(snapshot, effectiveVersion, emitLiveMutation);
    }
    const runtime = snapshot?.runtime;
    if (!runtime || typeof runtime !== "object") {
      return false;
    }
    // Phase-31 h44 (2026-05-06): hoist alignMode + syncAlignModePanel to
    // the TOP of applyLiveRuntimeSnapshot, BEFORE the throw-prone 200-line
    // normalizer block. Same root cause as h43's eager grid apply: any
    // throw in the normalizers (polygons, FX, runningAnimations, audio)
    // is silently swallowed by the outer message-handler try/catch, so
    // syncAlignModePanel down the line never runs — the body class
    // `.align-mode-active` never toggles, renderRoomOverlay never fires,
    // and align-mode UI looks broken on /output/. Three user-visible
    // symptoms collapse to this single bug: align-toggle ON without
    // polygons appearing, polygons appearing only after the first
    // transformation (the drag's broadcast fires renderRoomOverlay via
    // h37), and align-toggle OFF leaving polygons stuck visible. The
    // hoisted block is wrapped in its own try/catch so any throw here
    // doesn't block the rest of the function. syncAlignModePanel is
    // idempotent (its `_lastAlignModeState` gate fires onAlignModeChanged
    // only on real transitions), so a no-op call when state already
    // matched is harmless.
    const previousAlignMode = Boolean(state.alignMode);
    const previousSelectedRoomId = state.selectedRoomId;
    const previousAnimationSpeed = state.animationSpeed;
    const previousAudioEnabled = Boolean(state.audio?.enabled);
    const previousAudioVolume = state.audio?.volume;
    try {
      let nextAlign = null;
      if (typeof snapshot?.alignMode === "boolean") {
        nextAlign = snapshot.alignMode;
      } else if (typeof runtime.alignMode === "boolean") {
        nextAlign = runtime.alignMode;
      }
      if (nextAlign !== null) {
        state.alignMode = nextAlign;
        if (typeof ctx.syncAlignModePanel === "function") {
          ctx.syncAlignModePanel();
        }
      }
    } catch (err) {
      console.warn("[align-toggle] hoisted apply failed:", err?.message || err);
    }
    const sharedOutsideFxByBoard =
      snapshot?.outsideFxByBoard && typeof snapshot.outsideFxByBoard === "object"
        ? snapshot.outsideFxByBoard
        : runtime?.outsideFxByBoard && typeof runtime.outsideFxByBoard === "object"
          ? runtime.outsideFxByBoard
          : null;
    const sharedInsideFxByBoard =
      snapshot?.insideFxByBoard && typeof snapshot.insideFxByBoard === "object"
        ? snapshot.insideFxByBoard
        : runtime?.insideFxByBoard && typeof runtime.insideFxByBoard === "object"
          ? runtime.insideFxByBoard
          : null;
    const sharedRoomFxByBoard =
      snapshot?.roomFxByBoard && typeof snapshot.roomFxByBoard === "object"
        ? snapshot.roomFxByBoard
        : runtime?.roomFxByBoard && typeof runtime.roomFxByBoard === "object"
          ? runtime.roomFxByBoard
          : null;
    const selectedBoard =
      (typeof snapshot?.selectedBoard === "string" && snapshot.selectedBoard) ||
      (typeof snapshot?.selectedLayout === "string" && snapshot.selectedLayout) ||
      (typeof runtime.selectedBoard === "string" && runtime.selectedBoard) ||
      (typeof runtime.selectedLayout === "string" && runtime.selectedLayout) ||
      (typeof runtime.boardId === "string" && runtime.boardId) ||
      (Array.isArray(runtime.runningAnimations)
        ? runtime.runningAnimations.reduce((first, animation) => {
          if (first) {
            return first;
          }
          const animationBoardId = typeof animation?.boardId === "string" ? animation.boardId.trim() : "";
          return animationBoardId || "";
        }, "")
        : "") ||
      state.boardId;
    // Phase 58 Wave 3.7h (2026-06-05): board switch invalidates the
    // absence-grace bookkeeping — previous-board animations are removed
    // by the board-bound filter below, not by sustained absence.
    const previousBoardId = state.boardId;
    const boardChanged = Boolean(selectedBoard && selectedBoard !== previousBoardId);
    if (boardChanged) {
      absentSinceMsById.clear();
    }
    state.boardId = selectedBoard;
    state.selectedBoard = selectedBoard;
    if (boardChanged) {
      window.TT_BEAMER_PLATFORM_CONTROLS?.syncActiveBoard?.(selectedBoard);
    }
    state.selectedLayout =
      (typeof snapshot?.selectedLayout === "string" && snapshot.selectedLayout) ||
      (typeof runtime.selectedLayout === "string" && runtime.selectedLayout) ||
      selectedBoard;
    state.selectedRoomId = runtime.selectedRoomId ?? state.selectedRoomId;
    state.selectedRoomByBoard =
      runtime.selectedRoomByBoard && typeof runtime.selectedRoomByBoard === "object"
        ? runtime.selectedRoomByBoard
        : state.selectedRoomByBoard;
    const polygonContract = ctx.polygonContract;
    const BOARDS = ctx.getBoards();
    // If a peer (or Dashboard) switched to a board that was created/updated after this
    // client (e.g. headless /ssr tab) booted, refresh the board catalog dynamically so
    // ctx.getBoard(selectedBoard) resolves cleanly without requiring a server restart!
    if (
      selectedBoard
      && !BOARDS.some((board) => board.id === selectedBoard)
      && state._reloadingMissingBoardId !== selectedBoard
    ) {
      state._reloadingMissingBoardId = selectedBoard;
      const zl = window.TT_BEAMER_RUNTIME_ZONE_LOADER;
      if (typeof zl?.loadExternalBoardZones === "function") {
        void zl.loadExternalBoardZones().then(() => {
          zl.syncBoardSelectOptions?.();
          if (ctx.getBoards().some((board) => board.id === selectedBoard)) {
            state._reloadingMissingBoardId = null;
            ctx.renderRoomOverlay?.();
            window.TT_BEAMER_PLATFORM_CONTROLS?.syncActiveBoard?.(selectedBoard);
          }
        }).catch(() => {});
      }
    }
    const incomingConfigRevision = Number(snapshot?.configRevision);
    const boardIdsSignature = BOARDS.map((board) => board.id).join("\0");
    const canSkipConfigRehydrate =
      Number.isFinite(incomingConfigRevision)
      && state._appliedConfigRevision === incomingConfigRevision
      && state._appliedConfigBoardsSig === boardIdsSignature
      && selectedBoard === previousBoardId
      && (!sharedOutsideFxByBoard || state._appliedHasOutsideFx === true)
      && (!sharedInsideFxByBoard || state._appliedHasInsideFx === true)
      && (!sharedRoomFxByBoard || state._appliedHasRoomFx === true);
    if (!canSkipConfigRehydrate) {
      if (polygonContract?.applySnapshotPolygonState) {
        const polygonHydration = polygonContract.applySnapshotPolygonState({
          state,
          snapshot,
          runtime,
          boardIds: BOARDS.map((board) => board.id),
          shipPolygonDefault: ctx.SHIP_POLYGON_DEFAULT,
        });
        if (polygonHydration && typeof polygonHydration === "object") {
          const areasByBoard = polygonHydration.playAreasByBoard ?? state.playAreasByBoard;
          const prevPlayAreasByBoard = state.playAreasByBoard ?? {};
          const prevPlayAreaSigByBoard = state._playAreaSignatureByBoard ??= {};
          state.playAreasByBoard = Object.fromEntries(Object.entries(areasByBoard).map(([id, areas]) => {
            const resolved = areas.every(area => area.kind === "outside")
              ? areas
              : (prevPlayAreasByBoard[id] ?? polygonContract.migratePlayAreaLayout(areas));
            if (prevPlayAreasByBoard[id] === resolved) return [id, resolved];
            const sig = JSON.stringify(resolved);
            if (prevPlayAreasByBoard[id] && prevPlayAreaSigByBoard[id] === sig) {
              return [id, prevPlayAreasByBoard[id]];
            }
            prevPlayAreaSigByBoard[id] = sig;
            return [id, resolved];
          }));
          state.selectedPlayAreaIdByBoard = polygonHydration.selectedPlayAreaIdByBoard ?? state.selectedPlayAreaIdByBoard;
          ctx.reportCanonicalPolygonIssues(polygonHydration.issues, {
            sourceLabel: "live-snapshot",
          });
          state.shipPolygonsByBoard = Object.fromEntries(
            BOARDS.map((board) => [board.id, ctx.getSelectedPlayArea(board.id)?.polygon ?? []]),
          );
        }
      }
      if (sharedOutsideFxByBoard) {
        // The server's snapshot patch for an outside-related
        // mutation sometimes only carries a partial profile (e.g., just
        // { enabled, selectedAnimationId }). If we normalized that as-is,
        // normalizeOutsideFxProfile would repopulate the `animations` array
        // from the hard-coded defaults — silently discarding any edits
        // the user made (speed/intensity/direction/etc). Preserve the
        // local `animations` when the incoming profile is missing them.
        state.outsideFxByBoard = {
          ...state.outsideFxByBoard,
          ...Object.fromEntries(
            BOARDS.map((board) => {
              const incoming = sharedOutsideFxByBoard[board.id];
              const local = state.outsideFxByBoard[board.id];
              const hasIncomingAnimations = incoming
                && Array.isArray(incoming.animations)
                && incoming.animations.length > 0;
              const hasLocalAnimations = local
                && Array.isArray(local.animations)
                && local.animations.length > 0;
              const effective =
                incoming
                  ? (hasIncomingAnimations || !hasLocalAnimations
                    ? incoming
                    : { ...incoming, animations: local.animations })
                  : local;
              return [board.id, ctx.normalizeOutsideFxProfile(effective)];
            }),
          ),
        };
      }
      if (sharedInsideFxByBoard) {
        state.insideFxByBoard = {
          ...state.insideFxByBoard,
          ...Object.fromEntries(
            BOARDS.map((board) => [
              board.id,
              ctx.normalizeInsideFxProfile(sharedInsideFxByBoard[board.id] ?? state.insideFxByBoard[board.id]),
            ]),
          ),
        };
      }
      if (sharedRoomFxByBoard) {
        state.roomFxByBoard = {
          ...state.roomFxByBoard,
          ...Object.fromEntries(
            BOARDS.map((board) => [
              board.id,
              ctx.normalizeRoomFxProfile(sharedRoomFxByBoard[board.id] ?? state.roomFxByBoard?.[board.id]),
            ]),
          ),
        };
      }
      if (Number.isFinite(incomingConfigRevision)) {
        state._appliedConfigRevision = incomingConfigRevision;
        state._appliedConfigBoardsSig = boardIdsSignature;
        state._appliedHasOutsideFx = Boolean(sharedOutsideFxByBoard);
        state._appliedHasInsideFx = Boolean(sharedInsideFxByBoard);
        state._appliedHasRoomFx = Boolean(sharedRoomFxByBoard);
      } else {
        state._appliedConfigRevision = null;
        state._appliedConfigBoardsSig = null;
        state._appliedHasOutsideFx = false;
        state._appliedHasInsideFx = false;
        state._appliedHasRoomFx = false;
      }
    }
    ctx.observeGlobalStopRevisions(runtime);
    ctx.observeGlobalClearRevision(runtime);
    if (mutationType === "clear-all") {
      liveSync.activeSeenOneShotRunByTriggerRevision.clear();
      liveSync.lastObservedGlobalClearRevision = Math.max(
        Number(liveSync.lastObservedGlobalClearRevision) || 0,
        1,
      );
    }
    const previousAnimationsById = new Map(
      state.runningAnimations
        .filter((animation) => animation && typeof animation.id === "string")
        .map((animation) => [animation.id, animation]),
    );
    const boardBoundRunningAnimations = ctx.filterRunningAnimationsForBoard(runtime.runningAnimations, selectedBoard);
    // Phase 58 Wave 3.8v (2026-06-08): capture the RAW incoming
    // startedAtEpochMs per id BEFORE primeGlobalTriggerRuntimeTimestamps
    // runs. prime (runtime-global-trigger-tracker.js:261,270) OVERWRITES
    // a scope="global" animation's incoming epoch with the PREVIOUS local
    // epoch to keep the one-shot timeline stable across snapshots. That
    // clobber also hides a genuine inside re-trigger's re-stamped epoch
    // (Date.now()) from the re-stamp-acceptance check below (line ~809) —
    // so on the FINAL/projector role the epoch delta collapsed to ~0,
    // isReTriggerReStamp never fired, and the v1.2.45 RENDER_PLAYBACK_FIELDS
    // preservation kept FINAL's client-derived frozen-last phase: FINAL
    // never adopted playbackPhase="reverse" and stayed frozen until
    // CONTROL's reverse-complete stop removed it (operator bug 2026-06-08:
    // "inside reverse leg never plays on /output"). The raw map lets the
    // re-stamp check see the TRUE broadcast epoch while prime still owns
    // the render timeline base. Rooms (non-global) are unaffected: prime
    // returns them unchanged so raw == current.
    const incomingEpochByIdRaw = new Map();
    for (const incomingAnimation of boardBoundRunningAnimations) {
      if (incomingAnimation && typeof incomingAnimation.id === "string") {
        const rawEpoch = Number(incomingAnimation.startedAtEpochMs);
        if (Number.isFinite(rawEpoch)) {
          incomingEpochByIdRaw.set(incomingAnimation.id, rawEpoch);
        }
      }
    }
    // Phase 58 Wave 3.7h (2026-06-05): absence-grace in-flight merge.
    // Snapshot apply wholesale-replaces state.runningAnimations, so a
    // TRANSIENT snapshot omission (interleaved mutation broadcast,
    // reconnect live-hello, server processing rapid triggers one at a
    // time) used to equal removal. The previous patches (v1.2.10-13)
    // protected only <500ms-old instances + frozen/reverse phases —
    // phase "forward" instances older than 500ms (initial trigger AND
    // frozen-first→forward re-trigger, 11s+ of playback) had NO
    // protection. Evidence: operator's 10× Firefox "Ungültige URI"
    // console lines = 10 per-instance <video> elements released via
    // src="" after exactly such a wholesale wipe (debug file
    // phase-58-bugA-firefox.md, 12:30Z + 14:05Z entries).
    //
    // The model now: an animation is removed only by
    //   (1) explicit remove mutation (stop-animation / clear-all),
    //   (2) board mismatch (board-bound filter), or
    //   (3) SUSTAINED absence (> ABSENCE_REMOVAL_GRACE_MS = 2s) from
    //       snapshots — covers genuine server-side expiry without
    //       letting one omitted snapshot kill a playing instance.
    // Frozen/reverse playback phases (frozen-last / frozen-first /
    // reverse) are CLIENT-derived (maybeTransitionPlaybackPhase sets
    // them in the render layer; the server never originates them) and
    // never expire by absence — only an explicit remove mutation or a
    // board switch clears them.
    //
    // Runs on EVERY role (CONTROL and FINAL/projector — v1.2.11 lesson:
    // a CONTROL-only gate made the beamer drop animations the dashboard
    // kept).
    const isExplicitRemoveMutation =
      mutationType === "clear-all"
      || mutationType === "stop-animation";
    // Camera stop IDs travel with snapshots so polling and reconnects also apply the stop immediately.
    const stoppedCameraIds = new Set(Array.isArray(runtime.stoppedCameraAnimationIds) ? runtime.stoppedCameraAnimationIds : []);
    let preMergeAnimations = boardBoundRunningAnimations;
    if (isExplicitRemoveMutation) {
      // Explicit stop-animation / clear-all must remove immediately;
      // reset the absence bookkeeping so a later re-trigger of the same
      // id starts with a clean slate.
      // Phase 58 Wave 3.7i: PERMANENT diagnostic (operator request) —
      // log every removal of a previously-present animation with its
      // reason, so a disappearing instance is explainable from console
      // output. Fires only on anomalies/user actions, never per frame.
      const explicitSnapshotIds = new Set(
        boardBoundRunningAnimations.map((a) => a?.id).filter((id) => typeof id === "string"),
      );
      for (const [id, prev] of previousAnimationsById) {
        if (!explicitSnapshotIds.has(id)) {
          console.warn("[58] anim-removed", JSON.stringify({
            id,
            phase: prev?.playbackPhase ?? null,
            reason: "explicit-remove",
            mutationType,
          }));
        }
      }
      absentSinceMsById.clear();
    } else {
      const snapshotIds = new Set(
        boardBoundRunningAnimations
          .map((a) => a?.id)
          .filter((id) => typeof id === "string"),
      );
      const nowEpochMs = Date.now();
      const inFlight = [];
      for (const [id, prev] of previousAnimationsById) {
        if (snapshotIds.has(id)) {
          // Present in the snapshot again → no longer absent.
          if (absentSinceMsById.has(id)) {
            // Phase 58 Wave 3.7i: permanent diagnostic — transient
            // omission recovered (this is the case the grace window
            // exists for).
            console.warn("[58] anim-absent-recovered", JSON.stringify({
              id,
              absentMs: Math.round(nowEpochMs - Number(absentSinceMsById.get(id))),
            }));
          }
          absentSinceMsById.delete(id);
          continue;
        }
        if (stoppedCameraIds.has(id)) {
          absentSinceMsById.delete(id);
          continue;
        }
        // Only preserve animations bound to the currently selected
        // board; cross-board leftovers are dropped immediately.
        const isBoardBound = ctx.filterRunningAnimationsForBoard([prev], selectedBoard).length > 0;
        if (!isBoardBound) {
          console.warn("[58] anim-removed", JSON.stringify({
            id,
            phase: prev?.playbackPhase ?? null,
            reason: "board-mismatch",
            mutationType,
          }));
          absentSinceMsById.delete(id);
          continue;
        }
        // Client-held playback phases are preserved unconditionally
        // (never expire by absence — see model comment above).
        const prevPhase = prev?.playbackPhase;
        const isClientHeldPlaybackPhase =
          prevPhase === "frozen-last" || prevPhase === "frozen-first" || prevPhase === "reverse";
        if (isClientHeldPlaybackPhase) {
          inFlight.push(prev);
          continue;
        }
        const firstAbsentAtMs = Number(absentSinceMsById.get(id));
        if (!Number.isFinite(firstAbsentAtMs)) {
          // First snapshot that omits this id → stamp and preserve.
          // Phase 58 Wave 3.7i: permanent diagnostic — first omission.
          console.warn("[58] anim-absent-start", JSON.stringify({
            id,
            phase: prevPhase ?? null,
            mutationType,
          }));
          absentSinceMsById.set(id, nowEpochMs);
          inFlight.push(prev);
          continue;
        }
        if (nowEpochMs - firstAbsentAtMs < ABSENCE_REMOVAL_GRACE_MS) {
          // Still within the grace window → preserve.
          inFlight.push(prev);
          continue;
        }
        // Sustained absence → genuinely gone; drop it.
        console.warn("[58] anim-removed", JSON.stringify({
          id,
          phase: prevPhase ?? null,
          reason: "sustained-absence",
          absentMs: Math.round(nowEpochMs - firstAbsentAtMs),
          mutationType,
        }));
        absentSinceMsById.delete(id);
      }
      // Hygiene: forget absence stamps for ids that are no longer
      // tracked locally at all (e.g. removed by pruneFinishedAnimations).
      for (const id of Array.from(absentSinceMsById.keys())) {
        if (!previousAnimationsById.has(id) && !snapshotIds.has(id)) {
          absentSinceMsById.delete(id);
        }
      }
      if (inFlight.length > 0) {
        preMergeAnimations = [...boardBoundRunningAnimations, ...inFlight];
      }
    }
    const primedRunningAnimations = ctx.primeGlobalTriggerRuntimeTimestamps(preMergeAnimations, previousAnimationsById);
    const reconciledRunningAnimations = ctx.reconcileHydratedAnimations(primedRunningAnimations);
    const retainedRunningAnimations = ctx.retainActiveSeenOneShotRuns(reconciledRunningAnimations);
    state.runningAnimations = ctx.hydrateRunningAnimationStartTimestamps(retainedRunningAnimations);
    // The outside-fx running mirror is created locally by
    // syncOutsideRuntimeMirror and never round-tripped through the
    // server (the mirror is a per-client placeholder for Live-Editor
    // edits, not a real broadcast trigger). Snapshot apply just wiped
    // it. On CONTROL the next syncRuntimePanelsFromState rebuilds it
    // (gated below at line ~411), but on /output/ that path is skipped,
    // so the mirror stays missing — and drawOutsideFxLayer's
    // pickInstance("speed", def.speed) falls back from the mirror's
    // hardcoded speed=1 to the user's slider value, which then enters
    // the outside-space velocity formula twice (in `age` and in
    // `speedFactor`) producing a roughly quadratic speedup. Rebuild
    // the mirror inline on every role so /output/ stays in sync.
    if (typeof ctx.syncOutsideRuntimeMirror === "function") {
      ctx.syncOutsideRuntimeMirror(state.boardId);
    }
    // Eagerly warm any GIF asset referenced by an incoming animation so
    // /output/ on a Pi doesn't have to lazy-decode after the first frame
    // request (which routinely missed short animations entirely because
    // decode latency exceeded the animation's lifetime).
    if (typeof ctx.warmGifAssetPath === "function") {
      for (const animation of state.runningAnimations) {
        if (animation?.roomAssetType === "gif" && typeof animation.roomAssetRef === "string" && animation.roomAssetRef) {
          ctx.warmGifAssetPath(animation.roomAssetRef, { reason: "trigger" });
        }
      }
    }
    // Phase 58-w3.8k (2026-06-07): prewarm the active board's GIF
    // DEFINITIONS (not just running animations) on every snapshot
    // apply. On the projector role syncRuntimePanelsFromState →
    // switchBoard → warmRoomGifAssets is CONTROL-gated and never runs,
    // so live-hello / board activation previously left board-defined
    // GIFs cold — the first trigger then fetch+decoded ~18 MB on the
    // SSR tab's main thread and froze the projected stream for ~3.5 s
    // (operator UAT 2026-06-07). warmGifAssetPath dedupes decoded /
    // queued paths, so steady-state applies are no-ops; cold paths
    // decode staggered (serialized queue on final-output, idle queue
    // elsewhere) instead of at trigger time.
    if (typeof ctx.warmBoardGifDefinitions === "function") {
      ctx.warmBoardGifDefinitions(state.boardId, { reason: "board-activate" });
    }
    // Preserve local-only edits (live editor) for animations that already
    // existed before this snapshot.
    //
    // Phase 58 Wave 3.7d (2026-06-05): playbackPhase added to the
    // preservation list. The phase-advance dispatcher mutates phase
    // locally and broadcasts via edit-room async. A periodic /
    // non-edit-room snapshot arriving DURING the round-trip window
    // would otherwise revert the local mutation to the server's
    // pre-edit value (e.g. "frozen-last" instead of "reverse"),
    // making the draw loop swap video.src forward<->reverse on
    // alternating rAFs -> video stuck in load() loop -> operator UAT
    // "trotz reverse on re-trigger verschwindet das Bild".
    // _endedDispatched and _phaseChangedAt are render-layer
    // bookkeeping never set by the server; preserve them too.
    //
    // Phase 58 Wave 3.7e (2026-06-05): split by role. The projector
    // (FINAL) runs its own draw loop and locally DERIVES the playback
    // phase (forward -> frozen-last -> reverse -> frozen-first) via
    // maybeTransitionPlaybackPhase, so it needs the same phase/render
    // bookkeeping preserved across non-edit-room snapshots — otherwise
    // a stale-phase snapshot mid-reverse can thrash the src on the
    // beamer. But the live-editor fields (opacity/speed/scale/...) are
    // only ever locally edited on CONTROL; on the projector they are
    // server-authoritative, so preserving the projector's stale copies
    // would mask legitimate server updates. Hence: phase/render fields
    // on BOTH roles, live-editor fields on CONTROL only.
    //
    // Phase 58 Wave 3.8u (2026-06-08): SPLIT the mutationType gate.
    // RENDER_PLAYBACK_FIELDS are CLIENT-derived render bookkeeping the
    // server never originates (frozen-last/frozen-first/reverse +
    // gif leg-clock markers — see runtime-draw-loop.js leg-local
    // timeline, runtime-outside-mp4.js maybeTransition* setters). They
    // MUST be preserved for non-re-triggered animations regardless of
    // mutationType. Previously the whole preservation block was gated
    // behind `mutationType !== "edit-room"`, so an edit-room snapshot
    // for an UNRELATED animation stripped EVERY other animation's
    // client-held playbackPhase + leg markers, reverting them to the
    // server's stale "forward"/undefined. For a frozen inside
    // play-then-freeze instance that meant: phase -> "forward", leg
    // markers dropped -> the leg clock re-initialized to 0 on the next
    // frame -> the frozen animation REPLAYED forward (operator bug,
    // 2026-06-08: "editing a room animation restarts a frozen inside
    // one"). The re-stamp guard still distinguishes a genuine
    // re-trigger (epoch jump >250ms) from an unrelated mutation
    // (identical epoch), so legitimate forward→freeze→reverse→freeze
    // re-triggers are unaffected. Only LIVE_EDIT_FIELDS remain
    // server-authoritative on edit-room (they carry the edit for all
    // clients), so their preservation stays gated on non-edit-room +
    // CONTROL.
    const RENDER_PLAYBACK_FIELDS = ["playbackPhase", "_endedDispatched", "_phaseChangedAt",
      "_gifLegPhase", "_gifLegStartPerfMs"];
    const LIVE_EDIT_FIELDS = ["opacity", "intensity", "speed", "playbackSpeed", "soundVolume",
      "rotationDeg", "stretchToPolygon", "widthScale", "heightScale", "offsetXScale", "offsetYScale", "colorHex"];
    const liveEditFieldsToPreserve =
      mutationType !== "edit-room" && ctx.getOutputRole() === ctx.OUTPUT_ROLE_CONTROL
        ? LIVE_EDIT_FIELDS
        : [];
    {
      for (const animation of state.runningAnimations) {
        const previous = previousAnimationsById.get(animation.id);
        if (!previous) continue;
        // Phase 58 Wave 3.7r (2026-06-06): re-trigger re-stamp detection
        // — symmetric on ALL roles. The dispatch-side phase flip
        // (runtime-room-dispatch.js) re-stamps startedAtEpochMs together
        // with the new playbackPhase and emits edit-room. When that flip
        // reaches a client through a NON-edit-room snapshot (e.g. the
        // HTTP poll a WS broadcast scheduled — measured on FINAL: the
        // poll response, carrying versions v70/v71, applied BEFORE the
        // edit-room WS frames arrived; the broadcasts were then
        // version-rejected as stale), the unconditional preservation
        // below used to revert the incoming phase to the local stale
        // value while the hydrated timeline base accepted the NEW epoch
        // — gif members stuck mid-cluster-flip ("some rooms untouched",
        // compounding into opposite-direction desync; debug file
        // phase-58-gif-final-desync.md). Rule: an incoming
        // startedAtEpochMs MEANINGFULLY newer (>250 ms) than the
        // previously known epoch for the same id is a re-trigger — the
        // incoming phase/render bookkeeping is authoritative; skip the
        // preservation. Identical/older epoch keeps the preservation
        // (the original anti-revert purpose: client-derived transitions
        // like forward→frozen-last and mid-reverse states must not be
        // clobbered by stale snapshots). A bare phase-difference is NOT
        // used as the trigger because the frozen-* phases are
        // client-derived and legitimately differ from the server's
        // stale copy.
        // Phase 58 Wave 3.8v (2026-06-08): use the RAW incoming epoch
        // (captured before prime's global clobber) for the re-stamp
        // delta, falling back to the post-prime value when the id was not
        // in this snapshot (in-flight grace preservation, where adopting
        // nothing is correct). Without this, a genuine inside re-trigger's
        // re-stamped epoch was clobbered to the previous local value for
        // scope="global" instances, so the delta never exceeded 250 and
        // FINAL never adopted the reverse phase.
        const incomingEpochMs = incomingEpochByIdRaw.has(animation.id)
          ? incomingEpochByIdRaw.get(animation.id)
          : Number(animation.startedAtEpochMs);
        const previousEpochMs = ctx.getAnimationStartedAtEpochMs(previous);
        const isReTriggerReStamp =
          Number.isFinite(incomingEpochMs)
          && Number.isFinite(previousEpochMs)
          && incomingEpochMs - previousEpochMs > 250;
        if (isReTriggerReStamp) {
          // Phase 58 Wave 3.7r: PERMANENT diagnostic (mirrors the [58]
          // family) — fires once per re-trigger per animation.
          console.warn("[58] re-stamp-accepted", JSON.stringify({
            id: animation.id,
            prevPhase: previous.playbackPhase ?? null,
            nextPhase: animation.playbackPhase ?? null,
            epochDeltaMs: Math.round(incomingEpochMs - previousEpochMs),
            mutationType,
          }));
          // Phase 58 Wave 3.8v: PERSIST the adopted re-stamp epoch onto
          // the animation (prime clobbered it back to the previous local
          // value). Otherwise every later snapshot would still carry the
          // server's stored reverse+T2 while the local epoch stayed at the
          // previous value, so the delta would keep exceeding 250 and the
          // re-stamp would re-fire on EVERY poll — re-replaying reverse
          // over a client-derived frozen-first terminal state
          // (reverse-then-freeze-first). Persisting T2 makes subsequent
          // deltas 0 -> later snapshots correctly preserve the terminal
          // phase. The gif reverse leg is leg-local (v1.2.42) and mp4 uses
          // video.currentTime, so neither depends on this epoch for
          // playback timing.
          animation.startedAtEpochMs = incomingEpochMs;
        } else {
          for (const field of RENDER_PLAYBACK_FIELDS) {
            if (previous[field] !== undefined) {
              animation[field] = previous[field];
            }
          }
        }
        for (const field of liveEditFieldsToPreserve) {
          if (previous[field] !== undefined) {
            animation[field] = previous[field];
          }
        }
      }
    }
    ctx.reconcileStopPendingFromSnapshot();
    if (ctx.getOutputRole() !== ctx.OUTPUT_ROLE_CONTROL && runtime.roomDraft && typeof runtime.roomDraft === "object") {
      state.roomDraft = {
        ...state.roomDraft,
        ...runtime.roomDraft,
      };
    }
    state.animationSpeed = ctx.clampAnimationSpeed(runtime.animationSpeed ?? state.animationSpeed);
    if (runtime.audio && typeof runtime.audio === "object") {
      state.audio.enabled = Boolean(runtime.audio.enabled);
      state.audio.volume = ctx.clampAudioVolumePercent(Math.round(Number(runtime.audio.volume ?? state.audio.volume) * 100)) / 100;
    }
    if (typeof snapshot?.alignMode === "boolean") {
      state.alignMode = snapshot.alignMode;
    } else if (typeof runtime.alignMode === "boolean") {
      state.alignMode = runtime.alignMode;
    }

    // Phase-31 h40 (2026-05-06): apply runtime.lastAlignGridSnapshot from
    // the snapshot envelope. This is the server-recorded latest broadcast
    // grid (from any client). On a fresh client connect / live-hello,
    // we receive the latest known grid and snap to it — even if the
    // broadcast originally fanout'd while we were offline. Without this,
    // a SSR Chromium tab that boots AFTER Pi has loaded its profile
    // misses Pi's broadcast (WS not yet connected) and renders the
    // streamed warped board against its own default grid, while Pi
    // shows lines at the profile's grid → user-reported entry-time
    // desync where lines + warped board don't match. Idempotent: the
    // _lastAppliedAlignGridSnapshotKey gate prevents repeated apply
    // of the same snapshot during regular polls.
    // Phase 46 (2026-05-16): same role-gate removal as the live-hello
    // eager-apply above — slow-path needs to fire on the SSR Chromium tab
    // + dashboard too so they pick up the server-disk-restored grid on
    // cold boot. Originator + snapKey gates below remain.
    if (
      runtime.lastAlignGridSnapshot
      && typeof runtime.lastAlignGridSnapshot === "object"
    ) {
      try {
        const snap = runtime.lastAlignGridSnapshot;
        const snapAt = snap.at ? Date.parse(snap.at) : 0;
        const snapKey = `${snap.at || ""}:${snap.profileId || ""}:${snap.points?.length || 0}`;
        const localClientId = ctx?.liveSync?.clientId ?? null;
        const isOriginator = !!localClientId && snap.originatorClientId === localClientId;
        const acceptable =
          Array.isArray(snap.srcXs) && Array.isArray(snap.srcYs)
          && Array.isArray(snap.points)
          && Number.isFinite(snapAt)
          && !isOriginator;
        if (acceptable && state._lastAppliedAlignGridSnapshotKey !== snapKey) {
          // Phase 38 W9 (2026-05-11): set the snap-key gate AFTER the apply,
          // not before. The previous (pre-W9) order set the key before the
          // gridState-readiness check — so when gridState was null (window
          // global not yet attached during very-early boot, or a transient
          // module-reset window), the key was marked applied even though
          // restoreGridSnapshot never ran. Subsequent broadcasts/polls
          // carrying the SAME `at` snap (e.g. the 1Hz poll repeating the
          // same lastAlignGridSnapshot until a new mutation lands) would
          // see the key matching and SKIP — leaving the grid stuck at the
          // earlier state. The fast-path at L986 doesn't use this gate so
          // it still applies new broadcasts; but the slow-path + poll
          // cooperate via the key, and the bug could create a window
          // where the only authoritative server snapshot doesn't reach
          // the grid until a NEW broadcast (new `at`) arrives.
          const gridState = window.TT_BEAMER_RUNTIME_PROJECTION_GRID_STATE;
          if (gridState && typeof gridState.restoreGridSnapshot === "function") {
            const points2D = [];
            for (let r = 0; r < snap.srcYs.length; r++) {
              points2D[r] = [];
              for (let c = 0; c < snap.srcXs.length; c++) {
                points2D[r][c] = { x: snap.srcXs[c], y: snap.srcYs[r] };
              }
            }
            for (const pt of snap.points) {
              if (
                Number.isInteger(pt.row) && Number.isInteger(pt.col)
                && points2D[pt.row] && points2D[pt.row][pt.col]
              ) {
                points2D[pt.row][pt.col] = { x: pt.x, y: pt.y };
              }
            }
            gridState.restoreGridSnapshot({
              srcXs: snap.srcXs.slice(),
              srcYs: snap.srcYs.slice(),
              points: points2D,
            });
            state._lastAppliedAlignGridSnapshotKey = snapKey;
            state._lastAppliedAlignGridBoardId = snap.boardId || null;
            if (snap.isBaseline || snap.originatorClientId === "server-board-switch" || snap.originatorClientId === "server-disk-restore") {
              try { window.TT_BEAMER_RUNTIME_PROJECTION_PROFILE_PERSISTENCE?.captureRemoteBaseline?.(snap.profileId ?? null); } catch (_) {}
            }
            _redrawHandlesAfterCornerDrag();
            console.log(
              `[align-grid-snapshot] slow-path apply OK `
              + `dims=${snap.srcYs.length}×${snap.srcXs.length} `
              + `profile=${snap.profileId} `
              + `at=${snap.at}`,
            );
          } else {
            // Phase 38 W9: gridState not yet attached. Do NOT set the key —
            // the next poll/broadcast carrying the same `at` must be allowed
            // to retry the apply once gridState becomes available.
            console.warn(
              `[align-grid-snapshot] slow-path skipped: gridState not ready `
              + `(profile=${snap.profileId} at=${snap.at}) — key NOT set, will retry`,
            );
          }
        }
      } catch (err) {
        console.warn("[align-grid-snapshot] snapshot apply failed:", err?.message || err);
      }
    }

    // Phase-31 h18 (2026-05-06): apply align-corner-drag from the live
    // mutation envelope. The Pi receiver forwards pointer events as
    // align-corner-drag mutations; server records them on
    // runtime.lastAlignCornerDrag and broadcasts. The SSR tab is the
    // ONLY renderer that needs to act — when alignMode is on AND the
    // drag carries a fresher timestamp than what we last applied, we
    // map vertexId 0/1/2/3 to the four grid corners and update the
    // mesh-warp profile. The result flows back to the Pi via the next
    // streamed frame, completing the round-trip the user expects to
    // feel like local rendering.
    if (
      ctx.getOutputRole?.() === ctx.OUTPUT_ROLE_FINAL
      && runtime.lastAlignCornerDrag
      && typeof runtime.lastAlignCornerDrag === "object"
    ) {
      try {
        const drag = runtime.lastAlignCornerDrag;
        const dragKey = `${drag.at || ""}:${drag.vertexId}:${drag.phase}`;
        // h21b: gate against stale-drag replay on boot. Without these,
        // the server's persisted runtime.lastAlignCornerDrag from the
        // PREVIOUS session is applied to the freshly-loaded profile,
        // mutating its grid → "Unsaved" badge → align mode blocked.
        const dragAt = drag.at ? Date.parse(drag.at) : 0;
        const ageMs = Number.isFinite(dragAt) ? Date.now() - dragAt : Infinity;
        const alignActive = Boolean(state.alignMode);
        // h22: also reject drags that predate the page load. A server-
        // persisted alignMode=true + lastAlignCornerDrag from a prior
        // session would otherwise pass the alignActive+age gates and
        // silently mutate the freshly-loaded profile → dirty flag.
        const dragArrivedAfterLoad = Number.isFinite(dragAt) && dragAt >= _pageLoadAtMs;
        const acceptable = ageMs <= 5000 && alignActive && dragArrivedAfterLoad;
        if (acceptable && state._lastAppliedAlignCornerDragKey !== dragKey) {
          state._lastAppliedAlignCornerDragKey = dragKey;
          const gridState = window.TT_BEAMER_RUNTIME_PROJECTION_GRID_STATE;
          if (gridState) {
            const grid = gridState.getGrid?.();
            if (grid && Array.isArray(grid.srcXs) && Array.isArray(grid.srcYs)) {
              const lastRow = Math.max(0, grid.srcYs.length - 1);
              const lastCol = Math.max(0, grid.srcXs.length - 1);
              // Vertex IDs match receiver-bootstrap.js:hitTestVertex —
              // 0=TL, 1=TR, 2=BR, 3=BL.
              const cornerByVertex = [
                { row: 0, col: 0 },
                { row: 0, col: lastCol },
                { row: lastRow, col: lastCol },
                { row: lastRow, col: 0 },
              ];
              const corner = cornerByVertex[drag.vertexId];
              const x = Number(drag.normalizedX);
              const y = Number(drag.normalizedY);
              if (
                corner
                && Number.isFinite(x) && Number.isFinite(y)
                && x >= 0 && x <= 1 && y >= 0 && y <= 1
              ) {
                gridState.setPoint(corner.row, corner.col, x, y);
                // applyTransform is the existing hot-path redraw —
                // grid-state owns it, so trigger via the projection
                // mapping module's exposed API.
                const proj = window.TT_BEAMER_RUNTIME_PROJECTION_MAPPING;
                if (proj && typeof proj.applyTransform === "function") {
                  proj.applyTransform();
                }
                // Phase-31 h29: refresh handles + lines so the SSR
                // tab's encoded frame shows the corners at the new
                // positions (without this, the streamed video shows
                // the warp updating while the line overlay stays
                // frozen at pre-drag positions until the next manual
                // redraw — looks broken to the operator).
                _redrawHandlesAfterCornerDrag();
                // Persist on `end` phase so the new corner survives
                // reload. `start`/`move` phases are transient.
                if (drag.phase === "end") {
                  try { gridState.saveToLocalStorage?.(); } catch {}
                }
              }
            }
          }
        }
      } catch (err) {
        // never let a malformed drag break live-sync apply
        console.warn("[align-corner-drag] apply failed:", err?.message || err);
      }
    }

    if (mutationType === "clear-all" || mutationType === "stop-animation") {
      ctx.hardStopRuntimeEffects({ clearVisuals: true });
    }

    const isFastFinalApply = ctx.getOutputRole() === ctx.OUTPUT_ROLE_FINAL && ctx.isControlCriticalMutationEnvelope(mutationEnvelope);

    ctx.enforceAudioLifecycleGuard();
    ctx.stopSoundsForInactiveAnimations();
    for (const animation of state.runningAnimations) {
      ctx.playSoundForAnimation(animation);
    }

    const alignModeChanged = Boolean(state.alignMode) !== previousAlignMode;
    const uiConfigChanged =
      !canSkipConfigRehydrate
      || boardChanged
      || alignModeChanged
      || state.selectedRoomId !== previousSelectedRoomId
      || state.animationSpeed !== previousAnimationSpeed
      || Boolean(state.audio?.enabled) !== previousAudioEnabled
      || state.audio?.volume !== previousAudioVolume;

    if (alignModeChanged || !canSkipConfigRehydrate) {
      ctx.syncAlignModePanel();
    }

    if (!isFastFinalApply && ctx.getOutputRole() !== ctx.OUTPUT_ROLE_FINAL) {
      if (uiConfigChanged) {
        ctx.syncRuntimePanelsFromState();
      }
      ctx.renderRunningAnimationsList();
      ctx.refreshGlobalButtons();
      if (boardChanged || uiConfigChanged) {
        window.TT_BEAMER_PLATFORM_CONTROLS?.syncActiveBoard?.(state.boardId);
      }
    }
    if (uiConfigChanged || (ctx.getOutputRole() !== ctx.OUTPUT_ROLE_FINAL && mutationType === "context-update")) {
      ctx.renderRoomOverlay();
    }
    if (numericVersion !== null) {
      liveSync.lastSessionVersion = Math.max(liveSync.lastSessionVersion, numericVersion);
    }
    if (effectiveVersion !== null) {
      liveSync.lastAppliedVersion = Math.max(liveSync.lastAppliedVersion, effectiveVersion);
    }
    if (mutationEnvelope?.mutationId) {
      ctx.rememberAppliedMutationId(mutationEnvelope.mutationId);
      ctx.recordMutationTrace(mutationEnvelope.mutationId, "client_apply");
      if (mutationType === "stop-animation" || mutationType === "clear-all") {
        ctx.recordMutationTrace(mutationEnvelope.mutationId, "client_visual_clear");
        ctx.recordMutationTrace(mutationEnvelope.mutationId, "client_audio_stop");
      }
      ctx.sendLiveMutationApplyAck(mutationEnvelope);
    }
    return true;
  }

  function connectLiveSyncSocket() {
    const liveSync = ctx.liveSync;
    try {
      const socket = new WebSocket(ctx.resolveLiveWebSocketUrl());
      let renderedPreview;
      const socketGeneration = liveSync.socketGeneration + 1;
      liveSync.socketGeneration = socketGeneration;
      liveSync.socket = socket;
      socket.addEventListener("open", () => {
        if (liveSync.socket !== socket || liveSync.socketGeneration !== socketGeneration) {
          return;
        }
        liveSync.wsConnected = true;
      });
      socket.addEventListener("message", (event) => {
        if (liveSync.socket !== socket || liveSync.socketGeneration !== socketGeneration) {
          return;
        }
        try {
          const payload = JSON.parse(event.data);
          if (payload?.type === "calibration-preview" && document.body.dataset.ssrTab === "true") {
            const mapping = window.TT_BEAMER_RUNTIME_PROJECTION_MAPPING;
            if (!mapping?.setCalibrationPreview(payload.preview)) return;
            window.TT_BEAMER_PROJECTION_OBJECTS?.setCalibrationPreview(payload.preview?.objects);
            window.TT_BEAMER_PLATFORM_OVERLAY?.setCalibrationPreview?.(
              payload.preview?.tableShape || payload.preview?.scaleCheck
                ? {
                  boardId: payload.preview.boardId,
                  tableShape: payload.preview.tableShape ?? null,
                  scaleCheck: payload.preview.scaleCheck ?? null,
                }
                : null,
            );
            document.body?.classList?.toggle("ssr-calibration-preview-active", Boolean(payload.preview));
            renderedPreview = payload.preview?.id;
            if (renderedPreview) {
              const id = renderedPreview;
              requestAnimationFrame(() => requestAnimationFrame(() => {
                if (renderedPreview === id && socket.readyState === WebSocket.OPEN) {
                  socket.send(JSON.stringify({ type: "calibration-preview-shown", id }));
                }
              }));
            }
            return;
          }
          if (payload?.type === "projection-objects") {
            window.TT_BEAMER_PROJECTION_OBJECTS?.apply(payload.objects);
            return;
          }
          if (payload?.type === "xeno-ai") {
            try { window.TT_BEAMER_XENO_AI?.applySnapshot?.(payload.xenoAi); } catch {}
            return;
          }
          if (payload?.type === "platform-state") {
            window.TT_BEAMER_PLATFORM_OVERLAY?.setSnapshot(payload.platform);
            window.TT_BEAMER_PLATFORM_HUD?.setSnapshot(payload.platform);
            window.TT_BEAMER_PLATFORM_CONTROLS?.applySnapshot(payload.platform);
            return;
          }
          if (payload?.type === "platform-ruler-preview") {
            // Never let a delayed server echo clobber this Dashboard's active 60 FPS local preview!
            if (ctx.outputRole !== ctx.OUTPUT_ROLE_FINAL && window.TT_BEAMER_PLATFORM_CONTROLS?.isLocallyMeasuring?.()) {
              return;
            }
            const activeId = state.boardId || state.selectedBoard;
            const preview = payload.ruler && (!payload.boardId || payload.boardId === activeId)
              ? payload.ruler
              : null;
            window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewRuler?.(preview);
            return;
          }
          if (payload?.type === "platform-stamp-preview") {
            if (ctx.outputRole !== ctx.OUTPUT_ROLE_FINAL && window.TT_BEAMER_PLATFORM_CONTROLS?.isLocallyMeasuring?.()) {
              return;
            }
            const activeId = state.boardId || state.selectedBoard;
            const preview = payload.stamp && (!payload.boardId || payload.boardId === activeId)
              ? payload.stamp
              : null;
            window.TT_BEAMER_PLATFORM_OVERLAY?.setPreviewStamp?.(preview);
            return;
          }
          if (payload?.type === "platform-scale-preview") {
            const activeId = state.boardId || state.selectedBoard;
            const sc = payload.scaleCheck && (!payload.boardId || payload.boardId === activeId)
              ? { boardId: payload.boardId || activeId, ...payload.scaleCheck }
              : null;
            window.TT_BEAMER_PLATFORM_OVERLAY?.setScalePreview?.(sc);
            if (document.body?.dataset?.ssrTab === "true") {
              document.body.classList.toggle("ssr-scale-preview-active", Boolean(sc));
            }
            return;
          }
          if (payload?.type === "live-hello") {
            try { window.TT_BEAMER_PROJECTION_OBJECTS?.apply?.(payload.projectionObjects); } catch {}
            if (payload.xenoAi !== undefined) {
              try { window.TT_BEAMER_XENO_AI?.applySnapshot?.(payload.xenoAi); } catch {}
            }
            if (payload.platform !== undefined) {
              try {
                window.TT_BEAMER_PLATFORM_OVERLAY?.setSnapshot?.(payload.platform);
                window.TT_BEAMER_PLATFORM_HUD?.setSnapshot?.(payload.platform);
                window.TT_BEAMER_PLATFORM_CONTROLS?.applySnapshot?.(payload.platform);
              } catch {}
            }
            try {
              window.TT_BEAMER_PLATFORM_CONTROLS?.setSender?.(msg => {
                if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
              });
            } catch {}
          }
          if (payload?.type === "speech-language-update" || payload?.type === "live-hello") {
            window.TT_BEAMER_SPEECH_LANGUAGE?.apply(payload.speechLanguage);
          }
          if (payload?.type === "live-hello") {
            liveSync.clientId = payload.clientId ?? null;
            liveSync.dirtyHintUntil = Date.now() + 1200;
            // Phase-31 h43 (2026-05-06): apply runtime.lastAlignGridSnapshot
            // EAGERLY here — BEFORE applyLiveRuntimeSnapshot — so the grid
            // is restored even if applyLiveRuntimeSnapshot throws inside
            // its 200+ lines of pre-grid-apply code (polygon hydration,
            // FX normalizers, animations reconciliation). The outer
            // try/catch around this whole message handler silently
            // swallows any such throw ("ignore malformed live-sync
            // payloads"), which is why h40+h41+h42 alone weren't enough
            // — the grid apply at line ~490 is unreachable when an
            // earlier line throws on the freshly-booted SSR tab whose
            // state.* maps are still default-initialized. Guarding the
            // grid apply with its OWN try/catch and running it before
            // applyLiveRuntimeSnapshot decouples grid sync from the
            // success/failure of the rest of the snapshot apply.
            try {
              const helloRuntime = payload?.session?.snapshot?.runtime;
              const helloGridSnap = helloRuntime?.lastAlignGridSnapshot;
              // Phase 46 (2026-05-16): removed the OUTPUT_ROLE_FINAL gate.
              // Pre-fix, the eager-apply only fired on Pi /output/, so the
              // SSR Chromium tab + dashboard never picked up the W5 server-
              // disk-restored grid via live-hello → SSR rendered at identity
              // while /output/ showed the W5 profile geometry. The originator
              // check + snapKey gate below already prevent re-applying our
              // own broadcasts; the role gate was redundant and harmful on
              // cold boot when projection-profiles.json exists but runtime-
              // active-grid.json does not. (Operator UAT screenshot
              // .planning/debug/desync/one_more_desync_bug.png.)
              if (
                helloGridSnap
                && typeof helloGridSnap === "object"
                && Array.isArray(helloGridSnap.srcXs)
                && Array.isArray(helloGridSnap.srcYs)
                && Array.isArray(helloGridSnap.points)
              ) {
                const localClientId = liveSync.clientId;
                const isOriginator =
                  !!localClientId
                  && helloGridSnap.originatorClientId === localClientId;
                if (!isOriginator) {
                  const snapKey =
                    `${helloGridSnap.at || ""}:`
                    + `${helloGridSnap.profileId || ""}:`
                    + `${helloGridSnap.points?.length || 0}`;
                  if (ctx.state._lastAppliedAlignGridSnapshotKey !== snapKey) {
                    const gridState = window.TT_BEAMER_RUNTIME_PROJECTION_GRID_STATE;
                    if (gridState && typeof gridState.restoreGridSnapshot === "function") {
                      const points2D = [];
                      for (let r = 0; r < helloGridSnap.srcYs.length; r++) {
                        points2D[r] = [];
                        for (let c = 0; c < helloGridSnap.srcXs.length; c++) {
                          points2D[r][c] = {
                            x: helloGridSnap.srcXs[c],
                            y: helloGridSnap.srcYs[r],
                          };
                        }
                      }
                      for (const pt of helloGridSnap.points) {
                        if (
                          Number.isInteger(pt.row) && Number.isInteger(pt.col)
                          && points2D[pt.row] && points2D[pt.row][pt.col]
                        ) {
                          points2D[pt.row][pt.col] = { x: pt.x, y: pt.y };
                        }
                      }
                      gridState.restoreGridSnapshot({
                        srcXs: helloGridSnap.srcXs.slice(),
                        srcYs: helloGridSnap.srcYs.slice(),
                        points: points2D,
                      });
                      ctx.state._lastAppliedAlignGridSnapshotKey = snapKey;
                      ctx.state._lastAppliedAlignGridBoardId = helloGridSnap.boardId || null;
                      if (helloGridSnap.isBaseline || helloGridSnap.originatorClientId === "server-board-switch" || helloGridSnap.originatorClientId === "server-disk-restore") {
                        try { window.TT_BEAMER_RUNTIME_PROJECTION_PROFILE_PERSISTENCE?.captureRemoteBaseline?.(helloGridSnap.profileId ?? null); } catch (_) {}
                      }
                      _redrawHandlesAfterCornerDrag();
                      console.log(
                        `[align-grid-snapshot] live-hello eager-apply OK `
                        + `profile=${helloGridSnap.profileId} `
                        + `points=${helloGridSnap.points.length}`,
                      );
                      ctx.state._lastAppliedAlignGridBoardId = helloGridSnap.boardId || null;
                    }
                  }
                }
              }
            } catch (err) {
              console.warn(
                "[align-grid-snapshot] live-hello eager-apply failed:",
                err?.message || err,
              );
            }
            // Phase-31 h44: eager alignMode apply (mirrors poll path).
            // See poll handler for rationale — silent throws in the
            // 200-line normalizer trap can bypass state.alignMode +
            // syncAlignModePanel handling and leave the body class
            // un-toggled, so renderRoomOverlay never runs and the
            // align-mode UI looks broken from /output/.
            try {
              const helloSnap = payload?.session?.snapshot;
              const helloRuntime = helloSnap?.runtime;
              let nextAlign = null;
              if (typeof helloSnap?.alignMode === "boolean") {
                nextAlign = helloSnap.alignMode;
              } else if (typeof helloRuntime?.alignMode === "boolean") {
                nextAlign = helloRuntime.alignMode;
              }
              if (nextAlign !== null && ctx.state) {
                ctx.state.alignMode = nextAlign;
                if (typeof ctx.syncAlignModePanel === "function") {
                  ctx.syncAlignModePanel();
                }
              }
            } catch (err) {
              console.warn("[align-toggle] live-hello eager-apply failed:", err?.message || err);
            }
            if (Number.isFinite(payload?.session?.version)) {
              const helloVersion = Number(payload.session.version);
              const incomingBootId = typeof payload?.serverBootId === "string" ? payload.serverBootId : null;
              const serverRestarted =
                (Boolean(incomingBootId) && Boolean(liveSync.serverBootId) && incomingBootId !== liveSync.serverBootId)
                || helloVersion < Number(liveSync.lastAppliedVersion || 0);
              if (incomingBootId) {
                liveSync.serverBootId = incomingBootId;
              }
              if (serverRestarted) {
                liveSync.lastAppliedVersion = Math.min(0, helloVersion - 1);
                liveSync.lastSessionVersion = 0;
                liveSync.lastCommandAcceptedVersion = 0;
                liveSync.appliedMutationIds?.clear?.();
                absentSinceMsById.clear();
                if (ctx.state) {
                  ctx.state.runningAnimations = [];
                  ctx.state._appliedConfigRevision = null;
                  ctx.state._appliedConfigBoardsSig = null;
                }
              }
              liveSync.lastSessionVersion = Math.max(liveSync.lastSessionVersion, helloVersion);
              const helloSnapshot = payload?.session?.snapshot;
              if (helloSnapshot && shouldApplySnapshotVersion(helloVersion)) {
                applyLiveRuntimeSnapshot(helloSnapshot, {
                  version: helloVersion,
                  mutationEnvelope: null,
                  mutationType: "live-hello",
                });
              }
              // live-hello is a server snapshot — mark as applied
              ctx.liveSync.firstServerSnapshotApplied = true;
            }
            // Phase 27 (B5): seed alignModeDirtyOnOutput from the hello envelope so the
            // dashboard reflects the current dirty state immediately on connect.
            const helloSnapshotForDirty = payload?.session?.snapshot;
            if (helloSnapshotForDirty && Object.prototype.hasOwnProperty.call(helloSnapshotForDirty, "alignModeDirtyOnOutput")) {
              ctx.state.alignModeDirtyOnOutput = Boolean(helloSnapshotForDirty.alignModeDirtyOnOutput);
              if (typeof ctx.syncAlignModeDirtyDashboardState === "function") {
                ctx.syncAlignModeDirtyDashboardState();
              }
            }
            ctx.scheduleNextLiveSnapshotPoll(0);
          }
          if (payload?.type === "live-session-update") {
            const sessionVersion = Number(payload?.session?.version ?? 0);
            const mutationType = typeof payload?.mutationType === "string" ? payload.mutationType : null;
            // Phase 49 gap-closure-27 (2026-05-18): the align mutations
            // (`align-corner-drag` + `align-grid-snapshot`) are pure
            // renderer concerns — the SSR Chromium tab consumes them to
            // update its mesh-warp; nobody else needs to react. Pre-fix,
            // dashboard ran the full applyLiveRuntimeSnapshot (200+ lines
            // of polygon hydration / FX normalizers / animation
            // reconciliation) at 30–120 Hz during the operator's /output/
            // drag, pegging dashboard CPU and starving the local
            // animation render loop. Operator UAT: "Wenn ich im align
            // mode in /output/ auf dem pi das board transformiere, hängt
            // das dashboard bzw. die animationen dort und mein Rechner
            // … fängt mit dem Lüfter extrem an. Aber für was? Das
            // Dashboard hat zwischen dem Zusammenspiel von SSR und
            // /output/ nichts zu tun und sollte daher hier auch
            // überhaupt nicht beeinflusst werden."
            //
            // Fix: gate the align-mutation immediate-apply to FINAL role
            // (SSR Chromium tab). Dashboard (CONTROL) skips both the
            // heavy applyLiveRuntimeSnapshot AND the cascading poll
            // schedule. The dashboard's grid stays out of sync during
            // remote drag — that's fine because the dashboard isn't the
            // renderer; when the dashboard later enters align-mode
            // itself, its grid resyncs from the next snapshot apply
            // (poll-driven via state-dirty / other mutations).
            const isFinalRole = ctx.getOutputRole?.() === ctx.OUTPUT_ROLE_FINAL;
            const isAlignMutation =
              mutationType === "align-corner-drag"
              || mutationType === "align-grid-snapshot";
            const shouldApplyImmediateStopSnapshot =
              mutationType === ctx.STOP_ANIMATION_MUTATION_TYPE
              || mutationType === "clear-all"
              || mutationType === "edit-room"
              || mutationType === "camera-animation"
              || mutationType === "camera-automation"
              || mutationType === "ship-ambience"
              || mutationType === "trigger-room"
              // align mutations apply ONLY on the SSR renderer tab.
              || (isAlignMutation && isFinalRole)
              // Phase-31 h46 (2026-05-06): context-update carries the
              // alignMode toggle (and other context fields). Without
              // it in this fast-path, align-toggle DISABLE goes via
              // the deferred snapshot poll — which on the SSR tab
              // races with in-flight broadcastGridSnapshot POSTs and
              // can be killed by the AbortError at line ~259. End
              // result: SSR tab never applies enabled=false, so its
              // #room-overlay polygons stay visible in the stream
              // even after the user toggled align-mode off.
              || mutationType === "context-update";
            let appliedImmediateSnapshot = false;
            if (
              shouldApplyImmediateStopSnapshot
              && Number.isFinite(sessionVersion)
              && shouldApplySnapshotVersion(sessionVersion)
              && payload?.session?.snapshot
            ) {
              appliedImmediateSnapshot = Boolean(applyLiveRuntimeSnapshot(payload.session.snapshot, {
                version: sessionVersion,
                mutationEnvelope: payload?.mutationEnvelope ?? null,
                mutationType,
              }));
              // Mark that the first server-driven snapshot has been applied
              ctx.liveSync.firstServerSnapshotApplied = true;
            }
            // gap-closure-27: only re-poll for non-align mutations on
            // non-FINAL roles. Re-polling on every align-corner-drag
            // would just re-trigger the heavy apply through the polling
            // path — same CPU hit, slightly delayed.
            // Also skip the immediate follow-up HTTP poll when this WS
            // update already applied the exact sessionVersion.
            const versionAlreadyApplied =
              appliedImmediateSnapshot
              || (Number.isFinite(sessionVersion) && sessionVersion <= Number(liveSync.lastAppliedVersion || 0));
            if ((!isAlignMutation || isFinalRole) && !versionAlreadyApplied) {
              ctx.scheduleNextLiveSnapshotPoll(0);
            }
          }
          // Phase-31 h30 (2026-05-06): direct fast-path for align-grid-snapshot.
          // Mirrors the align-corner-drag fast-path but operates on the
          // FULL grid. The originator (the client whose handle-drag fired
          // the broadcast) MUST skip applying its own broadcast back —
          // otherwise the stale server-roundtripped grid clobbers a fresh
          // local mid-drag state, producing visual judder. We compare
          // the snapshot's originatorClientId against the local
          // liveSync.clientId.
          //
          // h31 (2026-05-06): NO alignMode gate. The grid is just data;
          // applying it when alignMode is off is harmless (handles are
          // hidden, mesh-warp still renders correctly into the canvas).
          // The previous gate caused the very-first broadcast on align-
          // mode entry to be dropped because alignMode hadn't propagated
          // to the receiver yet.
          if (
            payload?.type === "live-session-update"
            && payload?.mutationType === "align-grid-snapshot"
            && ctx.getOutputRole?.() === ctx.OUTPUT_ROLE_FINAL
          ) {
            try {
              const snap = payload?.session?.snapshot?.runtime?.lastAlignGridSnapshot;
              const snapAt = snap?.at ? Date.parse(snap.at) : 0;
              const ageMs = Number.isFinite(snapAt) ? Date.now() - snapAt : Infinity;
              const arrivedAfterLoad = Number.isFinite(snapAt) && snapAt >= _pageLoadAtMs;
              const localClientId = ctx?.liveSync?.clientId ?? null;
              const isOriginator = !!localClientId
                && snap?.originatorClientId === localClientId;
              const accepts =
                snap && typeof snap === "object"
                && Array.isArray(snap.srcXs) && Array.isArray(snap.srcYs)
                && Array.isArray(snap.points)
                && ageMs <= 5000
                && arrivedAfterLoad
                && !isOriginator;
              // Phase 38 (2026-05-11): log EVERY align-grid-snapshot receive
              // unconditionally during diagnosis. Previous rate-limit (first 5
              // + every 30th) masked whether the SSR tab was actually applying
              // single-shot mutations after a burst of drag broadcasts. With
              // unconditional logging, operator/test can deterministically
              // verify the apply path for every broadcast.
              console.log(
                `[align-grid-snapshot] RECV `
                + `ageMs=${Math.round(ageMs)} `
                + `arrivedAfterLoad=${arrivedAfterLoad} `
                + `originator=${snap?.originatorClientId} local=${localClientId} `
                + `isOriginator=${isOriginator} accept=${accepts} `
                + `profile=${snap?.profileId} points=${snap?.points?.length}`,
              );
              _gridSnapApplyLogCount = (_gridSnapApplyLogCount || 0) + 1;
              if (accepts) {
                const gridState = window.TT_BEAMER_RUNTIME_PROJECTION_GRID_STATE;
                if (gridState && typeof gridState.restoreGridSnapshot === "function") {
                  const points2D = [];
                  for (let r = 0; r < snap.srcYs.length; r++) {
                    points2D[r] = [];
                    for (let c = 0; c < snap.srcXs.length; c++) {
                      points2D[r][c] = { x: snap.srcXs[c], y: snap.srcYs[r] };
                    }
                  }
                  for (const pt of snap.points) {
                    if (
                      Number.isInteger(pt.row) && Number.isInteger(pt.col)
                      && points2D[pt.row] && points2D[pt.row][pt.col]
                    ) {
                      points2D[pt.row][pt.col] = { x: pt.x, y: pt.y };
                    }
                  }
                  gridState.restoreGridSnapshot({
                    srcXs: snap.srcXs.slice(),
                    srcYs: snap.srcYs.slice(),
                    points: points2D,
                  });
                  _redrawHandlesAfterCornerDrag();
                  // 2026-05-15 fix: branch on snap.isBaseline.
                  //
                  // Baseline broadcast (profile-load / discard / new-profile
                  // / silent auto-load) — the dashboard set a fresh baseline
                  // and broadcast it. /output/ should NOT relay dirty=true.
                  // The server-side handler already cleared the dirty flag
                  // on this mutation; here we just recompute the local
                  // _dirty against the new grid (against /output/'s own
                  // _loadedProfileSnapshot which is usually null → false).
                  //
                  // Non-baseline (drag) — the dashboard mutated the grid
                  // via a gesture. /output/ relays dirty=true to the server
                  // via the existing notifyDirtyChanged path; the server
                  // broadcasts alignModeDirtyOnOutput=true to all clients
                  // so the dashboard chip shows "Unsaved on /output/".
                  try {
                    const profilePersist =
                      window.TT_BEAMER_RUNTIME_PROJECTION_PROFILE_PERSISTENCE;
                    if (snap?.isBaseline) {
                      // 2026-05-15 fix: capture this baseline as the LOCAL
                      // loaded profile snapshot. Without this, /output/'s
                      // _loadedProfileSnapshot stayed null after server
                      // restart (or any dashboard-only profile load) and
                      // isDirty() always returned false → Save/Discard
                      // buttons never activated on drag (operator UAT
                      // 2026-05-15). captureRemoteBaseline records the
                      // just-applied grid + profileId so subsequent drags
                      // correctly flip _dirty=true.
                      profilePersist?.captureRemoteBaseline?.(snap?.profileId);
                    } else {
                      profilePersist?.notifyDirtyChanged?.();
                    }
                  } catch (_) {}
                }
              }
            } catch (err) {
              console.warn("[align-grid-snapshot fast-path] apply failed:", err?.message || err);
            }
          }
          // Phase-31 h20 (2026-05-06): direct fast-path for align-corner-drag.
          // The applyLiveRuntimeSnapshot gate has version-tracking and
          // suppression guards that can drop a single drag mid-stream
          // (the pi sends 60+ drags per second; one suppression skip and
          // the user sees no movement). Bypass those gates entirely:
          // align-corner-drag is fire-and-forget and idempotent — applying
          // a stale one is harmless because the next one overwrites.
          if (
            payload?.type === "live-session-update"
            && payload?.mutationType === "align-corner-drag"
            && ctx.getOutputRole?.() === ctx.OUTPUT_ROLE_FINAL
          ) {
            try {
              const drag = payload?.session?.snapshot?.runtime?.lastAlignCornerDrag;
              const dragAt = drag?.at ? Date.parse(drag.at) : 0;
              const ageMs = Number.isFinite(dragAt) ? Date.now() - dragAt : Infinity;
              const alignActive = Boolean(ctx.state?.alignMode);
              const dragArrivedAfterLoad = Number.isFinite(dragAt) && dragAt >= _pageLoadAtMs;
              const accepts = drag && typeof drag === "object" && ageMs <= 5000 && alignActive && dragArrivedAfterLoad;
              // Phase-31 h24 (2026-05-06): one-line probe so the operator
              // can see in the SSR-tab console exactly why a drag was
              // accepted or rejected. Logs only on phase=start/end so
              // we don't spam during a continuous drag (move events fire
              // 60+ Hz).
              if (drag?.phase === "start" || drag?.phase === "end" || !accepts) {
                console.log(
                  `[align-fast-path] phase=${drag?.phase} v=${drag?.vertexId} `
                  + `xy=(${drag?.normalizedX?.toFixed(3)},${drag?.normalizedY?.toFixed(3)}) `
                  + `ageMs=${Math.round(ageMs)} alignActive=${alignActive} `
                  + `arrivedAfterLoad=${dragArrivedAfterLoad} accept=${accepts}`,
                );
              }
              if (accepts) {
                const gridState = window.TT_BEAMER_RUNTIME_PROJECTION_GRID_STATE;
                const grid = gridState?.getGrid?.();
                if (grid && Array.isArray(grid.srcXs) && Array.isArray(grid.srcYs)) {
                  const lastRow = Math.max(0, grid.srcYs.length - 1);
                  const lastCol = Math.max(0, grid.srcXs.length - 1);
                  const cornerByVertex = [
                    { row: 0, col: 0 },
                    { row: 0, col: lastCol },
                    { row: lastRow, col: lastCol },
                    { row: lastRow, col: 0 },
                  ];
                  const corner = cornerByVertex[drag.vertexId];
                  const x = Number(drag.normalizedX);
                  const y = Number(drag.normalizedY);
                  if (
                    corner
                    && Number.isFinite(x) && Number.isFinite(y)
                    && x >= 0 && x <= 1 && y >= 0 && y <= 1
                  ) {
                    gridState.setPoint(corner.row, corner.col, x, y);
                    // Phase-31 h29: also refresh the handle/line overlay
                    // so the streamed encoded frame on the SSR tab shows
                    // the corner under the user's drag in real time.
                    // The fast-path reaches here ahead of the slow-path's
                    // applyLiveRuntimeSnapshot redraw, so doing it here
                    // ensures even high-rate drag (60 Hz) feels live.
                    _redrawHandlesAfterCornerDrag();
                    if (drag.phase === "end") {
                      try { gridState.saveToLocalStorage?.(); } catch {}
                    }
                  }
                }
              }
            } catch (err) {
              console.warn("[align-corner-drag fast-path] apply failed:", err?.message || err);
            }
          }
          if (payload?.type === "state-dirty" || payload?.wake === true) {
            // Phase 49 gap-closure-29 (2026-05-18): mirror gap-closure-27
            // gate. Server fires `state-dirty` alongside `live-session-update`
            // for every mutation (server.mjs ~1726). gap-closure-27 stopped
            // the `live-session-update` heavy-apply on dashboard during align
            // drags, but the `state-dirty` branch ran `scheduleNextLiveSnapshotPoll(0)`
            // ungated — back-dooring `applyLiveRuntimeSnapshot` (with full
            // polygon hydration, FX normalizers, runningAnimations
            // reconcile, control-role panel rebuilds) via the polling path.
            //
            // Phase 49 gap-closure-32 (2026-05-18): the dirtyHintUntil
            // bump ALSO had to move inside the role gate. gap-closure-29
            // only skipped the immediate setTimeout(0) re-arm; the
            // `dirtyHintUntil = now + 1500` line still fired ungated, so
            // every state-dirty during a 30-Hz Pi /output/ drag extended
            // the dirty-hint window 1.5s into the future. That, combined
            // with the pre-fix `documentVisible` fast-mode trigger,
            // kept the dashboard pinned at LIVE_POLL_FAST_MS = 120 ms
            // for the entire drag. gap-closure-32 (companion in
            // runtime-snapshot-helpers.js getAdaptivePollingIntervalMs)
            // gated `documentVisible` to FINAL, but `dirtyHintUntil` is
            // a separate fast-mode trigger that's still ungated. Move
            // the bump inside the same `(!isAlign || isFinal)` gate so
            // remote align bursts no longer accelerate the dashboard's
            // poll cadence at all. Together with the helper-side gate,
            // a foreground dashboard now sits at the idle 250 ms cadence
            // (4 Hz) regardless of remote drags, and only escalates to
            // fast-mode when LOCAL state actually justifies it
            // (pendingMutations / preferFastPollingUntil for tab-back-in
            // catchup).
            const dirtyMutationType =
              typeof payload?.mutationType === "string" ? payload.mutationType : null;
            const dirtyIsAlignMutation =
              dirtyMutationType === "align-corner-drag"
              || dirtyMutationType === "align-grid-snapshot";
            const dirtyIsFinalRole = ctx.getOutputRole?.() === ctx.OUTPUT_ROLE_FINAL;
            const dirtyVersion = Number(payload?.version ?? payload?.session?.version);
            const dirtyAlreadyApplied =
              Number.isFinite(dirtyVersion)
              && dirtyVersion <= Number(liveSync.lastAppliedVersion || 0);
            if ((!dirtyIsAlignMutation || dirtyIsFinalRole) && !dirtyAlreadyApplied) {
              liveSync.dirtyHintUntil = Date.now() + 1500;
              ctx.scheduleNextLiveSnapshotPoll(0);
            }
          }
          if (payload?.type === "global-config-update") {
            // Phase 28 B5: when the broadcast target is the asset manifest,
            // refetch /api/resources and update the client manifest mirror
            // independently of the localConfigDirty / suppress gates above —
            // those gates protect global-defaults user state, not asset URLs.
            if (payload.target === "config/asset-manifest.json") {
              void (async () => {
                try {
                  const resp = await fetch("/api/resources");
                  if (!resp.ok) return;
                  const body = await resp.json();
                  const m = window.TT_BEAMER_RUNTIME_ASSET_MANIFEST;
                  const gifPlayback = window.TT_BEAMER_RUNTIME_GIF_PLAYBACK;
                  if (m && typeof m.setManifest === "function" && body && typeof body.hashByPath === "object") {
                    // Phase 30 B2 Candidate C: capture pre-update hashes for
                    // every GIF cache entry so we can invalidate after the
                    // manifest swap. Symmetric to the MP4 path which checks
                    // currentAbs vs desiredAbs at runtime-outside-mp4.js:75-94.
                    const preUpdateHashes = new Map();
                    if (gifPlayback && typeof gifPlayback.getGifPlaybackCacheEntry === "function") {
                      for (const path of Object.keys(body.hashByPath)) {
                        const priorResolve = m.resolveAssetUrlWithHash?.(path) ?? path;
                        preUpdateHashes.set(path, priorResolve);
                      }
                    }
                    m.setManifest(body.hashByPath);
                    if (gifPlayback && typeof gifPlayback.invalidateGifCacheForPath === "function") {
                      for (const [path, priorUrl] of preUpdateHashes) {
                        const newUrl = m.resolveAssetUrlWithHash?.(path) ?? path;
                        if (priorUrl !== newUrl) {
                          gifPlayback.invalidateGifCacheForPath(path);
                        }
                      }
                    }
                  }
                } catch (err) {
                  console.warn(
                    "[asset-manifest] sync after broadcast failed:",
                    err?.message || err,
                  );
                }
              })();
            }
            if (ctx.state.localConfigDirty) {
              ctx.state.remoteConfigUpdateAwaiting = true;
              ctx.refreshApplyDiscardButtonsUi();
            } else if (ctx.shouldSuppressBroadcastReapply()) {
              // Our own save just broadcast this — skip re-fetch to
              // avoid overwriting local state changes in progress.
            } else if (
              // Phase-31 h24 (2026-05-06): on the SSR Chromium tab, skip
              // the cross-port API_UNREACHABLE-ridden refetch entirely.
              // The broadcast envelope already carries the full updated
              // snapshot; the SSR tab can apply directly from
              // payload.session.snapshot without HTTP round-tripping
              // through the port-fallback gauntlet (which under heavy
              // GIF decoding reliably times out → spammy
              // [global-config] broadcast refetch failed errors).
              //
              // Phase 49 gap-closure-23 (2026-05-18): the h24 assumption
              // is WRONG for the `config/global-defaults.json` target.
              // The session.snapshot envelope only carries the runtime
              // session state (alignMode, runningAnimations, runtime.*) —
              // it does NOT carry board configs (room polygons, ship
              // polygon, play areas). Those live in global-defaults.json
              // and are only available via /api/global-defaults. When the
              // operator edits a room polygon on the dashboard and saves,
              // SSR was applying the snapshot (no board fields) and
              // silently dropping the polygon update. Even a page reload
              // didn't help because the SSR tab kept rendering against
              // its stale boards state until something else triggered a
              // refetch. Operator UAT 2026-05-18: "Wenn im dashboard ein
              // polygon (room oder play area) geändert wird und gespeichert
              // wird, soll es nach dem Speichern SOFORT in /output/
              // sichtbar sein. Aktuell ist sogar nach einer Seiten-
              // aktualisierung noch nicht im SSR sichtbar."
              //
              // Fix: for the `config/global-defaults.json` target, fall
              // through to the regular refetch path (same as dashboard).
              // SSR is on the same origin as the server, so the first
              // fetch attempt resolves on `/api/global-defaults` directly
              // — the port-fallback gauntlet only kicks in if that
              // primary attempt fails. The h24 GIF-decoding-timeout
              // concern remains real but is the lesser evil compared to
              // permanently silent polygon drops. For non-global-defaults
              // targets (e.g. asset-manifest, handled above already) the
              // h24 short-circuit still applies.
              ctx.getOutputRole?.() === ctx.OUTPUT_ROLE_FINAL
              && payload?.session?.snapshot
              && payload?.target !== "config/global-defaults.json"
            ) {
              try {
                const runtimeExtras = payload.session.snapshot;
                if (typeof ctx.applyGlobalDefaultsPayloadToState === "function") {
                  // Use the snapshot itself as the payload; runtime fields
                  // ride on session.snapshot in the same shape applyGlobalDefaults
                  // expects (Phase 27 B5).
                  ctx.applyGlobalDefaultsPayloadToState(runtimeExtras, runtimeExtras);
                }
                if (typeof ctx.syncDiagnosticOverlayPanel === "function") {
                  ctx.syncDiagnosticOverlayPanel();
                }
              } catch (err) {
                console.warn("[global-config] in-envelope apply failed:", err?.message || err);
              }
            } else {
              void (async () => {
                try {
                  if (payload?.target === "extensions") {
                    try { window.dispatchEvent(new CustomEvent("ttb:extensions-changed", { detail: payload })); } catch {}
                    await window.TT_BEAMER_RUNTIME_ZONE_LOADER?.loadExternalBoardZones?.();
                    await (window.TT_BEAMER_RUNTIME_FX_PANELS_INSIDE_OUTSIDE?.loadOutsideResourceAssets
                      || window.TT_BEAMER_RUNTIME_FX_PANELS?.loadOutsideResourceAssets)?.();
                  }
                  const loaded = await ctx.fetchGlobalDefaultsPayload();
                  // Phase 27 (B5): also propagate runtime-session fields from the envelope
                  // (alignModeDirtyOnOutput rides on session.snapshot, not global-defaults.json).
                  const runtimeExtras = payload?.session?.snapshot || null;
                  if (loaded?.payload) {
                    window.__TT_BEAMER_BOOTSTRAP_CONFIG__ = loaded.payload;
                  }
                  ctx.applyGlobalDefaultsPayloadToState(loaded.payload, runtimeExtras);
                  if (payload?.target === "extensions") {
                    window.TT_BEAMER_RUNTIME_ZONE_LOADER?.syncBoardSelectOptions?.();
                    if (ctx.state?.boardId && typeof ctx.syncOutsideRuntimeMirror === "function") {
                      ctx.syncOutsideRuntimeMirror(ctx.state.boardId);
                    }
                  }
                  // Phase 30 B3 (Plan 30-01 Task 3 CASE D): explicit /output/-role
                  // fallback panel-sync. Probe-trace UAT (Task 2) confirmed that on
                  // /output/, hop5a fires (state.diagnosticOverlay flips) but hop5c
                  // (syncDiagnosticOverlayPanel → document.body.dataset write) never
                  // fires through the syncRuntimePanelsFromState() path, so the chip
                  // never updates. Calling it directly here for the final-output role
                  // closes the gap. Dashboard role keeps the existing path untouched.
                  if (
                    ctx.getOutputRole?.() === ctx.OUTPUT_ROLE_FINAL
                    && typeof ctx.syncDiagnosticOverlayPanel === "function"
                  ) {
                    ctx.syncDiagnosticOverlayPanel();
                  }
                  ctx.syncRuntimePanelsFromState();
                  ctx.renderRunningAnimationsList();
                  ctx.refreshGlobalButtons();
                  if (ctx.globalDefaultsStatus) {
                    ctx.globalDefaultsStatus.textContent =
                      `Global config: updated from peer (${loaded.endpoint || "server"})`;
                  }
                } catch (refetchError) {
                  console.warn(
                    "[global-config] broadcast refetch failed:",
                    refetchError?.message || refetchError,
                  );
                }
              })();
            }
          }
        } catch {
          // ignore malformed live-sync payloads
        }
      });
      socket.addEventListener("close", () => {
        if (liveSync.socket !== socket || liveSync.socketGeneration !== socketGeneration) {
          return;
        }
        if (renderedPreview) {
          renderedPreview = null;
          window.TT_BEAMER_RUNTIME_PROJECTION_MAPPING?.setCalibrationPreview(null);
          window.TT_BEAMER_PROJECTION_OBJECTS?.setCalibrationPreview(null);
          window.TT_BEAMER_PLATFORM_OVERLAY?.setCalibrationPreview?.(null);
        }
        document.body?.classList?.remove("ssr-calibration-preview-active", "ssr-scale-preview-active");
        liveSync.wsConnected = false;
        window.setTimeout(connectLiveSyncSocket, 1200);
      });
      socket.addEventListener("error", () => {
        if (liveSync.socket !== socket || liveSync.socketGeneration !== socketGeneration) {
          return;
        }
        liveSync.wsConnected = false;
      });
    } catch {
      liveSync.wsConnected = false;
    }
  }

  window.TT_BEAMER_RUNTIME_LIVE_SYNC_CORE = {
    init,
    shouldApplySnapshotVersion,
    pollLiveSnapshotOnce,
    emitLiveMutation,
    applyLiveRuntimeSnapshot,
    connectLiveSyncSocket,
  };
})();
