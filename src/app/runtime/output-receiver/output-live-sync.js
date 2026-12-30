// Phase 35 D-02 (Track B) — Thin live-sync subscriber for /output/.
//
// NEW, parallel module to runtime-live-sync-core.js — NOT an extraction.
// Per 35-RESEARCH.md §B.1, the dashboard's live-sync core is entangled
// with ~30 ctx callbacks (playSoundForAnimation, persistGridState,
// applyTransform, ...). Pulling the subscription primitive out cleanly
// would break those closures — high regression risk. The thin /output/
// needs none of that; we model a small focused subscriber on the proven
// output-audio-binder.js WS reconnect pattern instead.
//
// Contract — bootOutputLiveSync({ logger, role, url }) returns:
//   7 callback registrars (each: handler → unsubscribe):
//     onAnimationStart, onAnimationStop, onClearAll,
//     onAlignModeChange, onProjectionProfileChange,
//     onConnect, onDisconnect
//   3 getters: getAlignMode, getActiveProjectionProfileId, getCurrentClientId
//   1 teardown: stop()
//
// Behaviour:
//   1. Open WS to /api/live/ws?role=final-output (overridable via url).
//   2. Reconnect on close with exponential backoff
//      [500,1000,2000,5000,10000,30000]ms (T-35-B-01 mitigation).
//   3. Parse envelopes:
//        live-hello             → seed clientId + initial snapshot, emit "connect".
//        live-session-update with mutationType:
//          context-update       → reconcile alignMode + projectionProfileId
//          start-animation      → emit "animationStart", animation
//          stop-animation       → emit "animationStop", animationId
//          clear-all            → emit "clearAll"
//   4. Cold-start fallback: 1Hz GET /api/live/snapshot (covers the gap
//      between page load and live-hello, replaces the inline poll loop
//      receiver-bootstrap.js used to run at lines 968-987).
//   5. Malformed JSON envelopes silently dropped (T-35-B-03 mitigation).
//
// @typedef {Object} LiveSyncSubscription
// @property {(handler: (animation: any) => void) => () => void} onAnimationStart
// @property {(handler: (animationId: string) => void) => () => void} onAnimationStop
// @property {(handler: () => void) => () => void} onClearAll
// @property {(handler: (alignMode: boolean) => void) => () => void} onAlignModeChange
// @property {(handler: (profileId: string|null) => void) => () => void} onProjectionProfileChange
// @property {(handler: () => void) => () => void} onConnect
// @property {(handler: () => void) => () => void} onDisconnect
// @property {() => boolean} getAlignMode
// @property {() => string|null} getActiveProjectionProfileId
// @property {() => string|null} getCurrentClientId
// @property {() => void} stop

import { audioStopTransition, presentationFor, sequenceAudio } from "../../lib/domain/effect-sequence.js";
import { normalizeSpeechLanguage } from "../../lib/domain/speech-language.js";
import { shipAmbienceScene } from "../../lib/domain/ship-ambience.js";

const RECONNECT_BACKOFF_MS = [500, 1000, 2000, 3000, 5000];
export const AMBIENCE_SNAPSHOT_EXPIRY_MS = 12_000;
const STALE_WS_SILENCE_MS = 35_000;
const STALE_WS_CONNECTING_MS = 12_000;

/**
 * Boot a thin live-sync subscriber for the /output/ thin path.
 *
 * @param {{ logger?: Console, role?: string, url?: string }} [opts]
 * @returns {LiveSyncSubscription}
 */
export function bootOutputLiveSync({ logger = console, role = "final-output", url, enableCalibration = false } = {}) {
  const proto = (typeof window !== "undefined" && window.location?.protocol === "https:") ? "wss:" : "ws:";
  const host = (typeof window !== "undefined" && window.location?.host) ? window.location.host : "localhost";
  const wsUrl = url ?? `${proto}//${host}/api/live/ws?role=${role}${enableCalibration ? "&calibration=1" : ""}`;

  const handlers = {
    animationStart: new Set(),
    animationStop: new Set(),
    clearAll: new Set(),
    alignModeChange: new Set(),
    projectionProfileChange: new Set(),
    selectedBoardChange: new Set(),
    boardConfigChange: new Set(),
    speechLanguageChange: new Set(),
    soundAssetsChange: new Set(),
    shipAmbienceChange: new Set(),
    connect: new Set(),
    disconnect: new Set(),
    // Phase 38 W2: align-grid-snapshot subscription so consumers can react
    // to remote grid mutations (e.g. force a handle-ui redraw after the
    // local grid is replaced).
    alignGridSnapshot: new Set(),
    calibrationPattern: new Set(),
    projectionObjects: new Set(),
    xenoAiChange: new Set(),
    cameraConfigChanged: new Set(),
  };
  let alignMode = false;
  let profileId = null;
  let selectedBoardId = null;
  const projectionObjectsByBoard = new Map();
  let xenoAiSnapshot = null;
  let speechLanguage = "de";
  let shipAmbience = null;
  let alienAmbienceReading = null;
  let shipAmbienceKey = "null";
  let shipAmbienceExpiryTimer = null;
  let lastSnapshotAt = -Infinity;
  let clientId = null;
  let outputRevision = null;
  // Phase 49 gap-closure-9 (2026-05-17): track currently-running animations
  // by id so reconcileSnapshot can diff and emit animationStart/Stop. The
  // server's broadcast envelope's `mutationEnvelope` field carries only
  // metadata (mutationId, clientId, etc.) — NOT the animation payload.
  // The animation lives in `session.snapshot.runtime.runningAnimations`,
  // so we detect lifecycle transitions from snapshot diffs instead of
  // mutation types. This covers ALL mutation flavors uniformly:
  // start-animation, trigger-global, trigger-room — and any future variant.
  const knownAnimationsById = new Map(); // animationId → animation object
  const suppressedOneShots = new Set();
  let _reconcileShapeLogged = false;
  let _envelopeShapeLogged = false;

  let ws = null;
  let wsOpenedAt = 0;
  let wsCreatedAt = 0;
  let lastWsMessageAt = 0;
  let stopped = false;
  let attempt = 0;
  let reconnectTimer = null;
  let pollTimer = null;
  let effectStartTimer = null;
  let clockOffsetMs = 0;
  let bestClockRtt = Infinity;
  let clockSampleAt = 0;
  const serverNow = () => Date.now() + clockOffsetMs;
  // Phase 36 iter2 h7 (2026-05-10): single-slot per-type queue for
  // mutations attempted while ws is not OPEN. Flushed on next ws.open.
  // Keys are mutation-type strings; values are the LATEST payload
  // attempted (last writer wins — grid-snapshot is idempotent).
  const _pendingLatestByType = new Map();

  function emit(event, ...args) {
    for (const h of handlers[event]) {
      try { h(...args); }
      catch (e) { logger?.warn?.(`[output-live-sync] ${event} handler threw:`, e?.message ?? e); }
    }
  }

  // Pull global-defaults from the server and reflect diagnosticOverlay
  // into body.dataset so the chip's CSS gate updates immediately. Called
  // on live-hello (initial state) and on every global-config-update
  // envelope. Best-effort — a failed fetch leaves the previous value in
  // place; never throws.
  async function _refreshDiagnosticOverlayFromGlobalDefaults() {
    try {
      const r = await fetch("/api/global-defaults");
      if (!r.ok) return;
      const cfg = await r.json();
      if (cfg && typeof cfg === "object" && Object.prototype.hasOwnProperty.call(cfg, "diagnosticOverlay")) {
        document.body.dataset.diagnosticOverlay = cfg.diagnosticOverlay ? "true" : "false";
      }
    } catch (e) {
      logger?.warn?.("[output-live-sync] global-defaults fetch failed:", e?.message ?? e);
    }
  }

  function on(event) {
    return (handler) => {
      handlers[event].add(handler);
      return () => handlers[event].delete(handler);
    };
  }

  function applySpeechLanguage(value) {
    if (value === undefined) return;
    const language = normalizeSpeechLanguage(value);
    if (language === speechLanguage) return;
    speechLanguage = language;
    emit("speechLanguageChange", language);
  }

  function setShipAmbience(mix) {
    const key = JSON.stringify(mix);
    if (key === shipAmbienceKey) return;
    shipAmbienceKey = key;
    shipAmbience = mix;
    emit("shipAmbienceChange", shipAmbience);
  }

  function expireShipAmbience() {
    clearTimeout(shipAmbienceExpiryTimer);
    shipAmbienceExpiryTimer = null;
    lastSnapshotAt = -Infinity;
    setShipAmbience(null);
  }

  function reconcileSnapshot(snap, fromServer = true) {
    if (!snap || typeof snap !== "object") return;
    if (fromServer) lastSnapshotAt = performance.now();
    const boardId = snap.selectedBoard ?? snap.runtime?.selectedBoardId ?? snap.runtime?.selectedBoard;
    if (typeof boardId === "string" && boardId !== selectedBoardId) {
      selectedBoardId = boardId;
      emit("selectedBoardChange", selectedBoardId);
    }
    if (typeof snap.alignMode === "boolean" && snap.alignMode !== alignMode) {
      alignMode = snap.alignMode;
      emit("alignModeChange", alignMode);
    }
    const pid =
      snap?.runtime?.activeProjectionProfileId
      ?? snap?.selectedBoard?.lastUsedProfileName
      ?? (typeof snap?.selectedBoard === "string" ? snap.selectedBoard : null)
      ?? null;
    if (pid !== profileId) {
      profileId = pid;
      emit("projectionProfileChange", profileId);
    }
    // Phase 49 gap-closure-9: diff runningAnimations to emit lifecycle events.
    // Phase 49 gap-closure-11: server nests runningAnimations under
    // `runtime` (applyGlobalMutationPatch writes nextRuntime.runningAnimations).
    // Try both paths defensively (snap.runtime.runningAnimations is canonical;
    // snap.runningAnimations is a legacy/test path). Diagnostic logs surface
    // exactly what arrived so future structural mismatches don't hide.
    const liveAnimsRuntime = Array.isArray(snap?.runtime?.runningAnimations)
      ? snap.runtime.runningAnimations
      : null;
    const liveAnimsTop = Array.isArray(snap?.runningAnimations)
      ? snap.runningAnimations
      : null;
    const now = serverNow();
    const soundRetentionMs = sound => {
      const durationMs = Number(sound?.durationMs);
      return Number.isFinite(durationMs) && durationMs > 0
        ? Math.max(10_000, Math.min(120_000, durationMs + 5_000))
        : 30_000;
    };
    const cameraSounds = (Array.isArray(snap.runtime?.cameraSounds) ? snap.runtime.cameraSounds : []).filter(sound =>
      knownAnimationsById.has(sound.id)
        ? now - sound.startedAtEpochMs < soundRetentionMs(sound)
        : now - sound.startedAtEpochMs < 10_000);
    const roomSounds = Array.isArray(snap.runtime?.roomSounds) ? snap.runtime.roomSounds.filter(sound =>
      knownAnimationsById.has(sound.id)
        ? now - sound.startedAtEpochMs < soundRetentionMs(sound)
        : now - sound.startedAtEpochMs < 900) : [];
    const sounds = [...cameraSounds, ...roomSounds].filter(sound =>
      sound.boardId === selectedBoardId);
    const running = liveAnimsRuntime ?? liveAnimsTop ?? [];
    const clusterAudioOwners = new Set(running.filter(item => item?.scope === "cluster" &&
      item.clusterSoundMode === "once").map(item => item.id));
    const winner = presentationFor(running, selectedBoardId, now);
    const alien = alienAmbienceReading?.boardId === selectedBoardId && alienAmbienceReading.expiresAt > now
      ? alienAmbienceReading : null;
    // Use real visual instances, before sequenceAudio expands finales into
    // multiple cues. A silent room animation still affects the atmosphere.
    const snapshotIsFresh = performance.now() - lastSnapshotAt < AMBIENCE_SNAPSHOT_EXPIRY_MS;
    const ambience = snapshotIsFresh && snap.shipAmbienceEnabled === true && snap.shipAmbienceConfig
      ? shipAmbienceScene(snap.shipAmbienceConfig, selectedBoardId, running, now, winner, snap.alignMode ? 0 : alien?.count)
      : null;
    if (fromServer || !ambience) {
      clearTimeout(shipAmbienceExpiryTimer);
      shipAmbienceExpiryTimer = ambience ? setTimeout(expireShipAmbience, AMBIENCE_SNAPSHOT_EXPIRY_MS) : null;
    }
    setShipAmbience(ambience?.mix ?? null);
    const releases = new Map();
    for (const item of running) {
      if (item?.boardId !== selectedBoardId) continue;
      const sequence = item.effectSequence;
      if (item.fadeOutStartedAtEpochMs > 0) {
        releases.set(item.id, { at: item.fadeOutStartedAtEpochMs, durationMs: item.fadeDurationMs ?? 800 });
      }
      const abort = sequence?.abortedJump;
      if (abort?.sourceId) {
        releases.set(abort.sourceId, { at: item.startedAtEpochMs - abort.leadMs,
          durationMs: sequence.jumpAbort.audioFadeMs, jumpAbort: true });
      }
    }
    if (effectStartTimer) clearTimeout(effectStartTimer);
    const pending = running.filter(item => item?.effectSequence && item.boardId === selectedBoardId &&
      item.startedAtEpochMs > now && !item.fadeOutStartedAtEpochMs);
    const pendingRoomFades = running.filter(item => item?.scope === "room" && item.boardId === selectedBoardId &&
      !clusterAudioOwners.has(item.parentClusterRunId) &&
      item.fadeOutStartedAtEpochMs > now && item.fadeOutStartedAtEpochMs > item.startedAtEpochMs);
    const nextStart = Math.min(ambience?.nextChange ?? Infinity, ambience && alien ? alien.expiresAt : Infinity,
      ...pending.map(item => item.startedAtEpochMs), ...pendingRoomFades.map(item => item.fadeOutStartedAtEpochMs));
    if (nextStart < Infinity) effectStartTimer = setTimeout(() => reconcileSnapshot(snap, false), Math.max(1, nextStart - now));
    const outsideId = (snap.runtime?.outsideFxByBoard ?? snap.outsideFxByBoard)?.[selectedBoardId]?.selectedAnimationId;
    const all = [...running, ...sounds];
    const currentIds = new Set(all.map(item => item?.id));
    for (const id of suppressedOneShots) if (!currentIds.has(id)) suppressedOneShots.delete(id);
    const liveAnims = [];
    for (const item of all) {
      if (!item || clusterAudioOwners.has(item.parentClusterRunId)) continue;
      const keepOutside = winner?.effectSequence?.keepOutside &&
        (item.outsideEffect === true || item.scope === "global" && item.type === outsideId);
      const startsNext = pending.includes(item) && (!winner || (item.cameraEventPriority ?? 0) > (winner.cameraEventPriority ?? 0));
      if (winner && item.id !== winner.id && !keepOutside && !startsNext) {
        if (item.soundLoop === false) suppressedOneShots.add(item.id);
        continue;
      }
      if (!suppressedOneShots.has(item.id)) {
        if (item.scope === "room" && item.fadeOutStartedAtEpochMs > now &&
          item.fadeOutStartedAtEpochMs > item.startedAtEpochMs) liveAnims.push(item);
        else liveAnims.push(...sequenceAudio(item));
      }
    }
    // Aggressive diag — only logs when snapshot actually changed shape vs prev
    // call. Logs snapshot top-level keys + runtime keys + animation count so
    // operators see if the structure differs from what we expect.
    // Phase 49 gap-closure-12: only log once per page session to avoid
    // log flooding. Initial diagnostic confirmed snapshot structure is
    // `snap.runtime.runningAnimations`; we don't need this log on every
    // reconcile after that (each broadcast triggers reconcile = spam).
    if (!_reconcileShapeLogged) {
      _reconcileShapeLogged = true;
      const __ttbSnapKeys = Object.keys(snap || {}).join(",");
      const __ttbRuntimeKeys = snap?.runtime && typeof snap.runtime === "object"
        ? Object.keys(snap.runtime).join(",")
        : "(no runtime)";
      console.info(
        `[output-live-sync] reconcileSnapshot (first-shape): snap keys=[${__ttbSnapKeys}] runtime keys=[${__ttbRuntimeKeys}] `
        + `runningAnimations: runtime.path=${liveAnimsRuntime ? liveAnimsRuntime.length : "n/a"} top.path=${liveAnimsTop ? liveAnimsTop.length : "n/a"} `
        + `→ using ${liveAnimsRuntime ? "runtime" : (liveAnimsTop ? "top" : "empty")}`,
      );
    }
    const seenIds = new Set();
    for (const anim of liveAnims) {
      if (!anim || typeof anim !== "object" || typeof anim.id !== "string") continue;
      seenIds.add(anim.id);
      if (!knownAnimationsById.has(anim.id)) {
        knownAnimationsById.set(anim.id, anim);
        console.info(`[output-live-sync] snapshot-diff → animationStart for id=${anim.id} type=${anim.type ?? "?"} scope=${anim.scope ?? "?"} soundAssetRef=${JSON.stringify(anim.soundAssetRef ?? null)}`);
        emit("animationStart", anim);
      }
    }
    for (const [id, animation] of knownAnimationsById) {
      if (!seenIds.has(id)) {
        knownAnimationsById.delete(id);
        console.info(`[output-live-sync] snapshot-diff → animationStop for id=${id}`);
        const release = releases.get(animation.sequenceSourceId ?? id);
        emit("animationStop", id, audioStopTransition(animation, release, now));
      }
    }
  }

  // Phase 38 W2 (2026-05-11): Pi /output/'s thin live-sync must apply
  // incoming align-grid-snapshot broadcasts to grid-state directly.
  //
  // Background: Pi /output/ does NOT load runtime-live-sync-core.js (full
  // module) — only this thin module + the lazy align-mode-loader bundle.
  // The full module's WS message handler has fast-path apply for
  // align-grid-snapshot; this thin module previously didn't, so Pi's local
  // grid never updated from remote broadcasts. Result (operator UAT
  // 2026-05-11): "linien an einer leicht verschobenen stelle gegenüber dem
  // was der Stream anzeigt" — Pi's overlay lines drawn from stale grid,
  // while SSR-tab's streamed mesh-warp updated correctly.
  //
  // Fix: when an align-grid-snapshot envelope arrives, build the points2D
  // representation and call gridState.restoreGridSnapshot directly (gated
  // by originator-filter so Pi doesn't clobber its own local drag with
  // its own broadcast roundtrip).
  //
  // Phase 38 W3 (2026-05-11): two additional guards address operator-
  // reported regressions:
  //   (a) "Lines snap back to stream after drag-end" — Pi's poll path
  //       was fetching server snapshots that pre-dated Pi's just-finished
  //       drag (round-trip still in-flight) and applying them, clobbering
  //       the optimistic local state. We now track Pi's last local
  //       broadcast time; if a remote snap is older than that (with a
  //       200ms clock-skew tolerance), it's stale → skip apply.
  //   (b) "Complex profile desync" — 9×9 profile broadcasts triggered
  //       large, redundant re-applies at 30Hz (poll + WS). We now dedup
  //       by snap.at; same timestamp → already applied → skip. Also
  //       reduces CPU load during drag bursts.
  let _lastLocalBroadcastAtMs = 0;       // Pi clock — set on every Pi emit
  let _lastAppliedSnapAtMs = 0;           // server clock — last applied snap.at
  // Phase 38 W4 (2026-05-11): cache the LATEST grid snapshot that arrived
  // while window.TT_BEAMER_RUNTIME_PROJECTION_GRID_STATE was not yet defined.
  //
  // Why this matters: Pi /output/ is the thin Phase-34 HTML that does NOT
  // ship runtime-projection-grid-state.js in its initial script set — that
  // module is part of the IIFE bundle lazy-loaded by
  // output-align-mode-loader.js on the FIRST alignMode=true toggle. The
  // W2 fix wired live-hello + 1Hz poll to call _applyAlignGridSnapshot;
  // those paths fire AS SOON AS the WS connects (i.e. immediately on page
  // load, BEFORE align-mode is toggled and BEFORE the bundle is loaded).
  // The pre-W4 silent-return at the !gs guard meant every server-side
  // snapshot was dropped on the floor until SOME post-bundle broadcast
  // arrived.
  //
  // Worse: the loader's iter2-h2 defensive broadcast fires Pi's grid
  // (still at the 3x3 default since live-hello-seed silently failed)
  // immediately after bundle load — server stores Pi's 3x3 identity as
  // the authoritative snapshot, fanning out to SSR + dashboard. The
  // operator's just-loaded 9x9 xrandrv2 profile gets wiped.
  //
  // W4 fix: when grid-state isn't ready, CACHE the latest snap instead
  // of dropping it. Expose applyPendingGridSnapshot() so the align-mode
  // loader can drain the cache after the bundle finishes initializing
  // and BEFORE the iter2-h2 defensive broadcast fires.
  let _pendingGridSnapshot = null;        // server snap, applied on bundle-ready
  function _applyAlignGridSnapshot(snap) {
    if (!snap || typeof snap !== "object") return;
    if (!Array.isArray(snap.srcXs) || !Array.isArray(snap.srcYs)
        || !Array.isArray(snap.points)) return;
    // Skip self-originator (Pi's own broadcast bouncing back). The local
    // drag handler already mutated grid.points; applying the roundtrip
    // would either be a no-op or clobber a fresh in-flight drag.
    const isOriginator = !!clientId && snap.originatorClientId === clientId;
    if (isOriginator) return;
    // (b) Dedup: skip applies of a snap we've already applied. Server's
    // `at` is unique per mutation (millisecond precision), so identical
    // at = same mutation. Cuts CPU during 30Hz drag bursts: WS dispatches
    // each broadcast AND the 1Hz poll, doubling the apply rate without
    // dedup.
    const snapAt = Date.parse(snap.at);
    if (Number.isFinite(snapAt) && _lastAppliedSnapAtMs > 0
        && snapAt === _lastAppliedSnapAtMs) {
      return;
    }
    // (a) Protect Pi's recent local broadcast from stale remote clobbers.
    // If we emitted locally within the last 2s AND this remote snap's
    // server-clock `at` is OLDER than our last local emission (allowing
    // 200ms clock skew), the server hasn't processed our broadcast yet
    // — applying this older state would lose the operator's input.
    if (_lastLocalBroadcastAtMs > 0 && Number.isFinite(snapAt)) {
      const localAgeMs = Date.now() - _lastLocalBroadcastAtMs;
      const remoteAgeMs = Date.now() - snapAt;
      if (localAgeMs < 2000 && remoteAgeMs > localAgeMs + 200) {
        // Remote snap is older than our local emission by more than
        // clock-skew tolerance → server-side race: Pi's broadcast still
        // in-flight. Skip — Pi's local is the latest truth.
        return;
      }
    }
    const gs = window.TT_BEAMER_RUNTIME_PROJECTION_GRID_STATE;
    if (!gs || typeof gs.restoreGridSnapshot !== "function") {
      // Phase 38 W4: grid-state module not loaded yet (this is the thin
      // /output/ before its first alignMode toggle). Cache the snap so
      // the loader can drain it once the bundle initializes. Last-writer-
      // wins (idempotent for grid-snapshot — newer snap subsumes older).
      _pendingGridSnapshot = snap;
      return;
    }
    try {
      const points2D = [];
      for (let r = 0; r < snap.srcYs.length; r++) {
        points2D[r] = [];
        for (let c = 0; c < snap.srcXs.length; c++) {
          points2D[r][c] = { x: snap.srcXs[c], y: snap.srcYs[r] };
        }
      }
      for (const pt of snap.points) {
        if (Number.isInteger(pt.row) && Number.isInteger(pt.col)
            && points2D[pt.row] && points2D[pt.row][pt.col]) {
          points2D[pt.row][pt.col] = { x: pt.x, y: pt.y };
        }
      }
      gs.restoreGridSnapshot({
        srcXs: snap.srcXs.slice(),
        srcYs: snap.srcYs.slice(),
        points: points2D,
      });
      if (snap.isBaseline || snap.originatorClientId === "server-board-switch" || snap.originatorClientId === "server-disk-restore") {
        try {
          window.TT_BEAMER_RUNTIME_PROJECTION_PROFILE_PERSISTENCE?.captureRemoteBaseline?.(snap.profileId ?? null);
        } catch {}
      }
      if (Number.isFinite(snapAt)) _lastAppliedSnapAtMs = snapAt;
      // Trigger handle-ui redraw so overlay lines reflect the new grid
      // immediately (matches runtime-live-sync-core.js's
      // _redrawHandlesAfterCornerDrag). Best-effort — handle-ui may not
      // be loaded if align-mode hasn't been toggled on yet (lazy loader),
      // in which case the redraw is a no-op and lines update on the next
      // align-mode activation.
      //
      // Phase 38 W3: when the grid DIMENSIONS change (e.g. profile-load
      // from 3×3 default to 9×9 xrandrv2), handle-ui's cached handleElements
      // array no longer matches the grid layout. Call rebuildHandleElements
      // if available so the handle count tracks the new grid before
      // positionHandles iterates.
      //
      // v1.1.3 (2026-05-25): gate these calls on `handlesVisible`. The
      // _real_ root cause of the operator's "handles reappear after board
      // switch with align mode OFF" UAT was here, not in the loader.
      // When align mode is ON, handle-ui creates handle DOM nodes (appended
      // to <body>, NOT to #room-overlay) and sets `handlesVisible = true`.
      // When align mode is toggled OFF, hideHandles() removes those nodes
      // and sets `handlesVisible = false`. A subsequent board switch fires
      // an align-grid-snapshot WS message that lands here; calling
      // `rebuildHandleElements()` ungated re-creates the corner+rotate+
      // scale+squish DOM directly on document.body — bypassing the CSS
      // `body.align-mode-active` gate (handles live outside #room-overlay
      // and have inline `position: fixed; z-index: 9999` so they're always
      // visible once in the DOM). Checking `getHandlesVisible()` short-
      // circuits these redraws when align mode is off — the grid state was
      // still updated by `gs.restoreGridSnapshot(...)` above, so the next
      // align-mode activation will rebuild handles against the correct
      // grid. SSR Chromium tab is unaffected (its createHandles is a no-op
      // on `_isSsrChromiumTab()`, so `handlesVisible` is false there too).
      const ui = window.TT_BEAMER_RUNTIME_PROJECTION_HANDLE_UI;
      if (ui && ui.getHandlesVisible?.() === true) {
        try { ui.rebuildHandleElements?.(); } catch {}
        try { ui.positionHandles?.(); } catch {}
        try { ui.positionRotateHandles?.(); } catch {}
        try { ui.drawLines?.(); } catch {}
      }
    } catch (err) {
      logger?.warn?.("[output-live-sync] align-grid-snapshot apply failed:", err?.message || err);
    }
  }

  function dispatch(envelope) {
    if (!envelope || typeof envelope !== "object") return;
    applySpeechLanguage(envelope.speechLanguage);
    if (envelope.type === "calibration-pattern") {
      emit("calibrationPattern", envelope.pattern);
      return;
    }
    if (envelope.type === "projection-objects" || envelope.type === "live-hello") {
      const objects = envelope.objects ?? envelope.projectionObjects;
      if (objects?.boardId) {
        projectionObjectsByBoard.set(objects.boardId, objects);
        emit("projectionObjects", objects);
      }
      if (envelope.xenoAi !== undefined) {
        xenoAiSnapshot = envelope.xenoAi;
        try { window.TT_BEAMER_XENO_AI?.applySnapshot?.(envelope.xenoAi); } catch {}
        emit("xenoAiChange", envelope.xenoAi);
      }
      if (envelope.type === "projection-objects") return;
    }
    if (envelope.type === "xeno-ai") {
      xenoAiSnapshot = envelope.xenoAi;
      try { window.TT_BEAMER_XENO_AI?.applySnapshot?.(envelope.xenoAi); } catch {}
      emit("xenoAiChange", envelope.xenoAi);
      return;
    }
    if (envelope.type === "camera-config-changed") {
      emit("cameraConfigChanged");
      try {
        if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
          window.dispatchEvent(new CustomEvent("tt-beamer:camera-config-changed"));
        }
      } catch {}
      return;
    }
    if (envelope.type === "live-hello") {
      if (enableCalibration && typeof envelope.outputRevision === "string") {
        if (outputRevision && outputRevision !== envelope.outputRevision) {
          stop();
          window.location.reload();
          return;
        }
        outputRevision = envelope.outputRevision;
      }
      clientId = envelope.clientId ?? null;
      const snap = envelope?.session?.snapshot;
      if (snap) reconcileSnapshot(snap);
      // Phase 38 W2: also seed Pi's grid from the hello snapshot's
      // lastAlignGridSnapshot. Without this, Pi's grid stays at its
      // localStorage default while dashboard/SSR are already at the
      // server-persisted state → first-paint desync until next broadcast.
      try {
        const helloGrid = envelope?.session?.snapshot?.runtime?.lastAlignGridSnapshot;
        if (helloGrid) _applyAlignGridSnapshot(helloGrid);
      } catch {}
      // Pull the diagnostic-overlay preference from global-defaults so
      // /output/ reflects the operator's dashboard toggle on first paint.
      _refreshDiagnosticOverlayFromGlobalDefaults();
      emit("connect");
      return;
    }
    // Dashboard toggled a global-defaults field. The only such field
    // visible on /output/ today is diagnosticOverlay — refresh it.
    // Skip asset-manifest broadcasts which use the same envelope type.
    if (envelope.type === "global-config-update") {
      if (envelope.target === "config/global-defaults.json") {
        reconcileSnapshot(envelope.session?.snapshot);
        emit("boardConfigChange");
      }
      if (envelope.target === "config/asset-manifest.json") emit("soundAssetsChange", envelope.assetPath);
      if (envelope.target !== "config/asset-manifest.json") {
        _refreshDiagnosticOverlayFromGlobalDefaults();
      }
      return;
    }
    if (envelope.type !== "live-session-update") return;
    const mt = envelope.mutationType;
    const mutation = envelope.mutation ?? {};
    // Phase 49 gap-closure-6: trace EVERY live-session-update mutationType so
    // operators can confirm which envelopes /output/ actually receives.
    // Phase 49 gap-closure-9: server's mutationEnvelope carries ONLY metadata —
    // the animation payload lives in session.snapshot.runningAnimations.
    // Always reconcile against the broadcast snapshot regardless of mutation
    // type; reconcileSnapshot does the runningAnimations diff and emits the
    // animation lifecycle events. mutation-type-specific branches stay below
    // for backwards compatibility (start-animation/stop-animation/clear-all)
    // but ALL paths now also benefit from the snapshot diff.
    console.info(`[output-live-sync] mutationType=${mt} (mutation keys: ${Object.keys(mutation).join(",")})`);
    // Phase 49 gap-closure-11: diagnostic — what's actually in the envelope?
    // Without this we couldn't tell if the snapshot existed at all.
    const __ttbEnvKeys = Object.keys(envelope || {}).join(",");
    // Phase 49 gap-closure-12: only log the envelope shape once per session
    // (every broadcast triggers this codepath — was spamming the console).
    if (!_envelopeShapeLogged) {
      _envelopeShapeLogged = true;
      const __ttbSessKeys = envelope?.session ? Object.keys(envelope.session).join(",") : "(no session)";
      console.info(`[output-live-sync] envelope (first): keys=[${__ttbEnvKeys}] session keys=[${__ttbSessKeys}]`);
    }
    const liveSessionSnap = envelope?.session?.snapshot;
    if (!liveSessionSnap) {
      console.warn(`[output-live-sync] envelope has NO session.snapshot — reconcileSnapshot skipped`);
    } else {
      reconcileSnapshot(liveSessionSnap);
    }
    if (mt === "context-update") {
      const snap = envelope?.session?.snapshot;
      if (snap) {
        reconcileSnapshot(snap);
        if (snap?.runtime?.lastAlignGridSnapshot) {
          _applyAlignGridSnapshot(snap.runtime.lastAlignGridSnapshot);
        }
      }
    } else if (mt === "start-animation" && !liveSessionSnap) {
      console.info(`[output-live-sync] emit animationStart for id=${mutation.animation?.id ?? "?"} soundAssetRef=${JSON.stringify(mutation.animation?.soundAssetRef ?? null)}`);
      emit("animationStart", mutation.animation);
    } else if (mt === "stop-animation" && !liveSessionSnap) {
      emit("animationStop", mutation.animationId ?? mutation.animation?.id);
    } else if (mt === "trigger-global" || mt === "trigger-room") {
      // Phase 49 gap-closure-8 (2026-05-17): globally-scoped + room-scoped
      // animations are dispatched via `trigger-global` / `trigger-room`
      // mutations from the dashboard, NOT `start-animation`. The dashboard's
      // runtime-runtime-controls.js (line 292) emits these with payload
      // `{animationType, action: "start"|"stop", boardId, playSound, animation}`.
      // /output/'s output-audio-binder needs animationStart events to play
      // sounds — without translating trigger-* → animationStart/Stop the
      // audio path was silent for all non-per-room animations (operator
      // UAT 2026-05-17: "Intruder Alert" scope=global never produced audio).
      const action = mutation?.action;
      const anim = mutation?.animation;
      if (action === "start" && anim && !liveSessionSnap) {
        console.info(`[output-live-sync] ${mt} → animationStart for id=${anim.id ?? "?"} type=${anim.type ?? mutation.animationType} soundAssetRef=${JSON.stringify(anim.soundAssetRef ?? null)}`);
        emit("animationStart", anim);
      } else if (action === "stop" && !liveSessionSnap) {
        const stopId = anim?.id ?? mutation?.animationId ?? null;
        console.info(`[output-live-sync] ${mt} → animationStop for id=${stopId ?? "?"}`);
        if (stopId) emit("animationStop", stopId);
      }
    } else if (mt === "clear-all" && !liveSessionSnap) {
      emit("clearAll");
    } else if (mt === "align-grid-snapshot") {
      // Phase 38 W2: apply the broadcast grid directly to grid-state.
      const snap = envelope?.session?.snapshot?.runtime?.lastAlignGridSnapshot;
      _applyAlignGridSnapshot(snap);
      emit("alignGridSnapshot", snap);
    }
  }

  function delayMs() {
    return RECONNECT_BACKOFF_MS[Math.min(attempt, RECONNECT_BACKOFF_MS.length - 1)];
  }

  function scheduleReconnect() {
    if (stopped) return;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, delayMs());
  }

  function connect() {
    if (stopped) return;
    wsCreatedAt = Date.now();
    try {
      ws = new WebSocket(wsUrl);
    } catch (e) {
      logger?.warn?.(`[output-live-sync] WS construct failed: ${e?.message ?? e}`);
      scheduleReconnect();
      return;
    }
    const activeSocket = ws;
    activeSocket.addEventListener("open", () => {
      if (ws !== activeSocket) return;
      attempt = 0;
      wsOpenedAt = Date.now();
      lastWsMessageAt = wsOpenedAt;
      logger?.log?.("[output-live-sync] WS open");
      // Phase 36 iter2 h7 (2026-05-10): flush any mutations that were
      // queued while ws was not OPEN. Operator UAT root cause: profile-
      // load broadcast fires while ws is mid-close-handshake → silently
      // dropped → SSR tab never receives → stream stays stale until
      // user makes a small drag (which broadcasts again post-reconnect).
      // The queue stores the LATEST mutation per type (idempotent for
      // grid-snapshot — last writer wins) so no broadcast storm even
      // if multiple emits happened during the WS down window.
      try {
        if (_pendingLatestByType.size > 0) {
          for (const [mType, mPayload] of _pendingLatestByType) {
            const mutationId = `${mType}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-flush`;
            try {
              ws.send(JSON.stringify({
                type: "live-mutation",
                mutationId,
                mutationType: mType,
                payload: mPayload,
                clientSentAt: new Date().toISOString(),
              }));
              logger?.log?.(`[output-live-sync] flushed pending mutation type=${mType} on WS reopen`);
            } catch (e) {
              logger?.warn?.(`[output-live-sync] flush send failed type=${mType}:`, e?.message);
            }
          }
          _pendingLatestByType.clear();
        }
      } catch (err) {
        logger?.warn?.("[output-live-sync] flush failed:", err?.message || err);
      }
      // NOTE: emit("connect") is fired from dispatch() on live-hello,
      // not here. Adding it here would double-fire onConnect handlers.
    });
    activeSocket.addEventListener("message", (event) => {
      if (ws !== activeSocket) return;
      lastWsMessageAt = Date.now();
      try { dispatch(JSON.parse(event.data)); }
      catch { /* malformed envelope — silently skip per T-35-B-03 */ }
    });
    activeSocket.addEventListener("close", () => {
      if (ws !== activeSocket) return;
      logger?.log?.(`[output-live-sync] WS close — reconnect in ${delayMs()}ms`);
      attempt += 1;
      expireShipAmbience();
      emit("disconnect");
      scheduleReconnect();
    });
    activeSocket.addEventListener("error", () => {
      // close handler owns the reconnect schedule; error is informational.
    });
  }

  async function pollOnce() {
    if (stopped) return;
    try {
      const sentAt = Date.now();
      const r = await fetch("/api/live/snapshot", { cache: "no-store", signal: AbortSignal.timeout(2500) });
      if (r.ok) {
        const j = await r.json();
        if (stopped) return;
        const receivedAt = Date.now();
        const rtt = receivedAt - sentAt;
        if (Number.isFinite(j.serverNowEpochMs) && rtt >= 0 && rtt < 300 &&
            (rtt <= bestClockRtt * 2 || receivedAt - clockSampleAt > 15000)) {
          clockOffsetMs = j.serverNowEpochMs - (sentAt + receivedAt) / 2;
          bestClockRtt = rtt;
          clockSampleAt = receivedAt;
        }
        if (ws?.readyState !== WebSocket.OPEN) applySpeechLanguage(j.speechLanguage);
        alienAmbienceReading = j.alienAmbienceReading ?? null;
        const snap = j?.snapshot ?? j?.session?.snapshot ?? j ?? {};
        reconcileSnapshot(snap);
        // Phase 38 W2: also reconcile the grid snapshot. This is the
        // safety net for WS-packet-loss — even if a single align-grid-
        // snapshot broadcast was dropped on the wire, the 1Hz poll
        // catches up within ~1s. Idempotent (no-op when grid already
        // matches; gated by originator-filter inside _applyAlignGridSnapshot).
        try {
          const pollGrid = snap?.runtime?.lastAlignGridSnapshot;
          if (pollGrid) _applyAlignGridSnapshot(pollGrid);
        } catch {}
        // Self-heal half-open or wedged WebSockets: if HTTP polling succeeded while WS is
        // stuck CONNECTING (> 12s) or CLOSED without a scheduled reconnect, recycle cleanly.
        const nowMs = Date.now();
        if (ws && ws.readyState === WebSocket.CONNECTING && wsCreatedAt > 0 && nowMs - wsCreatedAt > STALE_WS_CONNECTING_MS) {
          logger?.warn?.("[output-live-sync] WS stuck CONNECTING while HTTP is reachable — recycling");
          const stale = ws;
          ws = null;
          try { stale.close(); } catch {}
          scheduleReconnect();
        } else if (ws && ws.readyState === WebSocket.OPEN && lastWsMessageAt > 0 && nowMs - lastWsMessageAt > STALE_WS_SILENCE_MS) {
          // If server snapshot version moved ahead of anything WS delivered and WS has been quiet > 35s, recycle half-open socket.
          const snapVer = Number(j?.version ?? j?.session?.version ?? 0);
          if (snapVer > 0 && !clientId) {
            logger?.warn?.("[output-live-sync] WS half-open (no hello/messages for >35s) — recycling");
            const stale = ws;
            ws = null;
            try { stale.close(); } catch {}
            scheduleReconnect();
          }
        }
      }
    } catch {
      /* ignore — next tick retries */
    }
  }

  // Cold-start: kick a poll immediately, then run at 1Hz until stopped.
  // The WS will overtake this once live-hello arrives, but the poll
  // remains as a redundancy net (cheap; same payload as Phase 13's existing route).
  pollTimer = setInterval(pollOnce, 1000);
  pollOnce();
  connect();

  // Phase 36 A1 — emitLiveMutation (RESEARCH §1.3 critical fix #1, §1.5).
  // Mirrors runtime-live-sync-core.js's emitLiveMutation envelope shape so the
  // server-side validator accepts mutations from /output/. Used by grid-state's
  // broadcastGridSnapshot when wired through liveSyncCoreOverride. Returns
  // silently if ws is null or not OPEN (caller logs upstream if it cares).
  function emitLiveMutation(mutationType, payload) {
    try {
      // Phase 36 iter2 h7 (2026-05-10): queue-and-flush instead of
      // silently dropping when ws is not OPEN. The previous behavior
      // (drop + warn) lost mutations during WS close handshakes or
      // reconnect windows — including the operator's profile-load
      // broadcast. Now: store LATEST mutation per type and flush on
      // next ws.open. Idempotent for grid-snapshot (last writer wins).
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        _pendingLatestByType.set(mutationType, payload);
        // Phase 38 W3: still mark as "Pi has recent local intent" even
        // when the WS isn't open — protects Pi's local grid from being
        // clobbered by a stale poll snapshot during the WS-closed window.
        if (mutationType === "align-grid-snapshot") {
          _lastLocalBroadcastAtMs = Date.now();
        }
        console.warn(`[output-live-sync] emitLiveMutation queued — ws not OPEN (type=${mutationType}, queue=${_pendingLatestByType.size})`);
        return;
      }
      const mutationId = `${mutationType}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      ws.send(JSON.stringify({
        type: "live-mutation",
        mutationId,
        mutationType,
        payload,
        clientSentAt: new Date().toISOString(),
      }));
      // Phase 38 W3: track Pi's last local broadcast time so the apply
      // path can protect against being clobbered by older remote snapshots
      // during the round-trip window. See _applyAlignGridSnapshot.
      if (mutationType === "align-grid-snapshot") {
        _lastLocalBroadcastAtMs = Date.now();
      }
    } catch (err) {
      // If send threw (e.g., ws transitioned to CLOSING between the
      // readyState check and send), queue the mutation for retry on
      // the next reconnect.
      try {
        _pendingLatestByType.set(mutationType, payload);
        console.warn(`[output-live-sync] emitLiveMutation send threw — queued for retry (type=${mutationType}):`, err?.message || err);
      } catch (e) {
        console.warn("[output-live-sync] emitLiveMutation failed:", err?.message || err);
      }
    }
  }

  function stop() {
    stopped = true;
    expireShipAmbience();
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (effectStartTimer) { clearTimeout(effectStartTimer); effectStartTimer = null; }
    try { ws?.close(); } catch {}
  }

  return {
    onAnimationStart: on("animationStart"),
    onAnimationStop: on("animationStop"),
    onClearAll: on("clearAll"),
    onAlignModeChange: on("alignModeChange"),
    onProjectionProfileChange: on("projectionProfileChange"),
    onSelectedBoardChange: on("selectedBoardChange"),
    onBoardConfigChange: on("boardConfigChange"),
    onSpeechLanguageChange: on("speechLanguageChange"),
    onSoundAssetsChange: on("soundAssetsChange"),
    onShipAmbienceChange: on("shipAmbienceChange"),
    onConnect: on("connect"),
    onDisconnect: on("disconnect"),
    onAlignGridSnapshot: on("alignGridSnapshot"),
    onCalibrationPattern: on("calibrationPattern"),
    onProjectionObjects: on("projectionObjects"),
    onXenoAiChange: on("xenoAiChange"),
    onCameraConfigChange: on("cameraConfigChanged"),
    getXenoAi: () => xenoAiSnapshot,
    getProjectionObjects: boardId => projectionObjectsByBoard.get(boardId),
    sendProjectionObjectAlignment(message) {
      if (ws?.readyState !== WebSocket.OPEN) return false;
      ws.send(JSON.stringify(message));
      return true;
    },
    getAlignMode: () => alignMode,
    getActiveProjectionProfileId: () => profileId,
    getSelectedBoardId: () => selectedBoardId,
    getSpeechLanguage: () => speechLanguage,
    getShipAmbience: () => shipAmbience,
    getServerNow: serverNow,
    getCurrentClientId: () => clientId,
    // Phase 36 iter2 h3 (2026-05-10): expose ws-open state so callers
    // can defer emitLiveMutation until the connection is established.
    // The HTTP-poll-fallback path can fire onAlignModeChange BEFORE the
    // WS handshake completes — in that window emitLiveMutation silently
    // drops the message, breaking h2's defensive grid-resync broadcast.
    isWsOpen: () => ws?.readyState === WebSocket.OPEN,
    emitLiveMutation,
    // Phase 38 W4 (2026-05-11): drain the cached pending grid snapshot
    // and apply it via _applyAlignGridSnapshot. Caller (the align-mode
    // loader) is expected to call this AFTER the IIFE bundle has loaded
    // (so window.TT_BEAMER_RUNTIME_PROJECTION_GRID_STATE is defined) and
    // BEFORE the loader's iter2-h2 defensive broadcast — otherwise Pi
    // would emit its 3x3 default before adopting the server-side state,
    // overwriting the dashboard's loaded profile on the server.
    applyPendingGridSnapshot() {
      if (!_pendingGridSnapshot) return false;
      const snap = _pendingGridSnapshot;
      _pendingGridSnapshot = null;
      // Direct call into the apply path — re-run all the gates (originator,
      // dedup, skew) for safety, even though the cached snap is by
      // definition from before the bundle existed.
      try {
        _applyAlignGridSnapshot(snap);
        return true;
      } catch (err) {
        logger?.warn?.("[output-live-sync] applyPendingGridSnapshot threw:", err?.message || err);
        return false;
      }
    },
    // Phase 38 W4: expose pending-snapshot presence so callers can decide
    // whether to seed via this path vs. fetch /api/live/snapshot.
    hasPendingGridSnapshot: () => !!_pendingGridSnapshot,
    stop,
  };
}
