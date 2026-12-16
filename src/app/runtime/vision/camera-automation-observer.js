import { loadOpenCV, readBitmap } from "../calibration/calibration-images.js";
import { createAnimationCameraBindings, followDetectedCount, registeredAnimationZones } from "./animation-camera-bindings.js";
import { hasAlienAmbienceSounds, normalizeShipAmbience } from "../../lib/domain/ship-ambience.js";
import { cameraAnimationEvents, createCameraEventBindings } from "./animation-camera-events.js";
import { jumpAbortSettings } from "../../lib/domain/effect-sequence.js";
import { checkCameraReading, createCameraTrackReader, readBoardObjects, readCameraBitmap,
  registerCameraBoard } from "./camera-board-readings.js";
import { createGameObserver, makeGameLayout, trackActivation, trackAnimationBindings } from "./game-observer.js";
import { createProjectionObjectFinder, projectionObjectSearchRegion } from "./projection-object-vision.js";

const MODEL_RESPONSE_GRACE_MS = 9_000;
const ARTWORK_STEADY_INTERVAL_MS = 750;
const ARTWORK_STEADY_DELTA = 0.008;

export function isSteadyArtworkReading(previousCenters, found, roomIds, maxDelta = ARTWORK_STEADY_DELTA) {
  if (!Array.isArray(roomIds) || !roomIds.length || !previousCenters || !found) return false;
  if (found.size < roomIds.length) return false;
  for (const roomId of roomIds) {
    const prev = previousCenters.get(roomId);
    const curr = found.get(roomId)?.cameraCenter;
    if (!Array.isArray(prev) || prev.length < 2 || !Array.isArray(curr) || curr.length < 2) return false;
    if (Math.hypot(curr[0] - prev[0], curr[1] - prev[1]) >= maxDelta) return false;
  }
  return true;
}

export function shouldThrottleArtworkObservation(artwork, key, frameId, nowMs, intervalMs = ARTWORK_STEADY_INTERVAL_MS) {
  if (!artwork || artwork.key !== key) return false;
  if (artwork.frameId === frameId) return true;
  return Boolean(
    artwork.steady
    && Number.isFinite(artwork.lastObservedAt)
    && Number.isFinite(nowMs)
    && nowMs - artwork.lastObservedAt < intervalMs,
  );
}

function post(path, payload) {
  return fetch(path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
    signal: AbortSignal.timeout(3500),
  });
}

export async function runCameraAutomation() {
  const owner = crypto.randomUUID();
  let phase = "board";
  let setup;
  let selection;
  let artwork;

  const heartbeat = () => post("/api/camera/automation/lease", {
    owner,
    phase,
    ...selection?.targets,
    alienReading: setup?.alienReading,
    roundTrackReading: setup?.roundTrackReading,
  });

  function clearArtwork() {
    artwork?.finder.delete();
    artwork = null;
  }

  async function observeArtwork(lease, key, signal) {
    const rooms = selection.artworkRooms;
    if (!rooms.length || !lease.frameId) return false;
    if (lease.presentationActive) return Boolean(artwork);
    if (shouldThrottleArtworkObservation(artwork, key, lease.frameId, performance.now())) return true;
    const bitmap = await readCameraBitmap(lease.frameId, signal);
    if (!bitmap) return false;
    let frame;
    try { frame = readBitmap(bitmap); }
    finally { bitmap.close(); }
    if (artwork?.key !== key) {
      clearArtwork();
      const { cv } = await loadOpenCV();
      const registered = rooms.some(room => room.meta.projectionObject.space === "board")
        ? await registerCameraBoard(selection.board, frame, signal).catch(() => null) : null;
      artwork = {
        key,
        registered,
        liveCorners: new Map(),
        lastCenters: new Map(),
        steady: false,
        lastObservedAt: -Infinity,
        finder: await createProjectionObjectFinder(cv, rooms, signal),
      };
    }
    const searchRegions = new Map();
    const registration = artwork.registered?.registration;
    for (const room of rooms) {
      const live = artwork.liveCorners.get(room.id);
      const region = projectionObjectSearchRegion(room, registration, frame.width, frame.height, {
        liveCorners: live && performance.now() - live.at < 15000 ? live.corners : null,
      });
      if (region) searchRegions.set(room.id, region);
    }
    const found = new Map(artwork.finder.read(frame, { searchRegions }).map(reading => [reading.roomId, reading]));
    const observedAt = performance.now();
    const steady = isSteadyArtworkReading(artwork.lastCenters, found, rooms.map(room => room.id));
    artwork.lastCenters.clear();
    for (const [roomId, reading] of found) {
      if (reading.cameraCorners?.length >= 3) artwork.liveCorners.set(roomId, { corners: reading.cameraCorners, at: observedAt });
      if (Array.isArray(reading.cameraCenter) && reading.cameraCenter.length >= 2) {
        artwork.lastCenters.set(roomId, reading.cameraCenter);
      }
    }
    const positions = rooms.map(room => {
      const position = found.get(room.id);
      if (!position) return { roomId: room.id };
      const registered = artwork.registered;
      if (!registered) return position;
      const boardAt = ([x, y]) => {
        const point = registered.registration.referenceAt({ x: x * registered.width, y: y * registered.height });
        return [point.x, point.y];
      };
      return { ...position, boardCenter: boardAt(position.cameraCenter), boardCorners: position.cameraCorners.map(boardAt),
        boardAspect: registered.reference.width / registered.reference.height };
    });
    const response = await post("/api/camera/projection-objects", {
      token: lease.token, boardId: lease.boardId, frameId: lease.frameId, positions,
    });
    artwork.frameId = lease.frameId;
    artwork.lastObservedAt = observedAt;
    artwork.steady = Boolean(response.ok && steady);
    return response.ok;
  }

  async function sendEvents(events, actions, lease, frameId, modelId) {
    await Promise.all(actions.map(async action => {
      try {
        const result = await post("/api/camera/animation", { ...action, boardId: lease.boardId,
          token: lease.token, frameId, modelId });
        events.acknowledge(action, result.ok);
        if (!result.ok && result.status !== 409) throw new Error(`Camera event returned ${result.status}`);
      } catch (error) {
        events.acknowledge(action, false);
        throw error;
      }
    }));
  }

  async function observeTracks(lease, signal, frame) {
    const { frameId, boardId, token, since } = lease;
    if (!setup.tracks || Number(frameId.split("-")[0]) < since) return;
    if (lease.xenoOverlayActive) return;
    if (setup.lastTrackFrame === frameId) return;
    if (!frame) {
      const bitmap = await readCameraBitmap(frameId, signal);
      if (!bitmap) return;
      try { frame = readBitmap(bitmap); }
      finally { bitmap.close(); }
    }
    if (frame.width !== setup.width || frame.height !== setup.height) {
      // Frame resolution changed (e.g. switching between live-track & 4K classic board):
      // drop stale registration so the next tick cleanly re-registers at the new size!
      setup = undefined;
      return;
    }
    setup.lastTrackFrame = frameId;
    const trackReading = setup.beads.read(frame, Number(frameId.split("-")[0]));
    const nowMs = performance.now();
    const recentHands = setup.lastHands && nowMs - setup.lastHands.at <= 1500 ? setup.lastHands.hands : [];
    const trackOccluders = [];
    const modelTrackMarkers = [];
    const modelTrackCoverage = [];
    let hasFreshTrackModel = false;
    if (setup.lastModelTrackContext) {
      for (const entry of setup.lastModelTrackContext.values()) {
        if (nowMs - entry.at > 3500) continue;
        if (entry.occluders.length) trackOccluders.push(...entry.occluders);
        if (entry.hasTrackMarkerClass) {
          hasFreshTrackModel = true;
          if (entry.trackMarkers.length) modelTrackMarkers.push(...entry.trackMarkers);
          if (entry.coverage) modelTrackCoverage.push(entry.coverage);
        }
      }
    }
    const { tracks } = setup.tracks.observe({
      ...trackReading,
      objects: recentHands.length ? [...trackReading.objects, ...recentHands] : trackReading.objects,
      trackOccluders,
      ...(hasFreshTrackModel ? { modelTrackMarkers, modelTrackCoverage } : {}),
      frameId,
      classes: recentHands.length ? ["track-marker", "hand"] : ["track-marker"],
      coverage: [0, 0, 1, 1],
    });
    const roundReading = tracks.find(item => item.kind === "round");
    if (roundReading?.status === "confirmed" && Number.isInteger(roundReading.value) && roundReading.value !== setup.lastReportedRoundValue) {
      setup.lastReportedRoundValue = roundReading.value;
      setup.roundTrackReading = { value: roundReading.value, frameId, token };
      void heartbeat().catch(() => {});
    }
    const detectedEvents = setup.events.observeTracks(tracks, frameId);
    const dispatchTrackEvents = async () => {
      const starts = detectedEvents.filter(action => action.action === "start");
      const aborts = starts.filter(action => setup.jumpAbortingIds.has(action.animationId));
      // Capture the active jump before its track rule sends the ordinary stop.
      for (const actions of [aborts, detectedEvents.filter(action => action.action === "stop"),
        starts.filter(action => !setup.jumpAbortingIds.has(action.animationId))]) {
        await sendEvents(setup.events, actions, lease, frameId);
      }
    };
    await Promise.all([dispatchTrackEvents(), ...setup.trackBindings.map(async ({ track, scope, roomId, definition }) => {
      const reading = tracks.find(item => item.kind === track);
      if (!["confirmed", "inactive"].includes(reading?.status)) return;
      const soundAt = definition.trackSoundValue;
      if (Number.isInteger(soundAt) && reading.value > soundAt) setup.trackSounds.delete(track);
      if (Number.isInteger(soundAt) && reading.value === soundAt && !setup.trackSounds.has(track)) {
        const announcement = await post("/api/camera/animation", { boardId, token, frameId, scope, roomId,
          animationId: definition.id, track, value: reading.value, action: "announce" });
        if (announcement.ok) setup.trackSounds.add(track);
      }
      const active = trackActivation(track, reading.value);
      if (setup.trackTargets.get(track) === active) return;
      const result = await post("/api/camera/animation", { boardId, token, frameId, scope, roomId,
        animationId: definition.id, track, value: reading.value, action: active ? "start" : "stop" });
      if (!result.ok && result.status !== 409) throw new Error(`Camera track returned ${result.status}`);
      if (result.ok) setup.trackTargets.set(track, active);
    })]);
  }

  function observeModels(current, lease, signal, generation) {
    if (current.modelBatch || !current.modelIds.length) return;
    // Keep polling the native rails while frame verification waits on the model.
    current.modelBatch = Promise.allSettled(current.modelIds.map(async modelId => {
      const model = await readBoardObjects(signal, modelId);
      const [time, modelGeneration] = model?.frameId.split("-") ?? [];
      if (setup !== current || modelGeneration !== generation || Number(time) < lease.since ||
          current.last.get(modelId) === model.frameId) return;

      const presentationActive = Boolean(lease.presentationActive);
      const reading = await checkCameraReading(model, current, signal, undefined, undefined, {
        skipVisibility: presentationActive,
      });
      if (setup !== current) return;
      if (reading?.dimensionMismatch) {
        setup = undefined;
        return;
      }
      current.last.set(modelId, model.frameId);
      current.lastModelResultAt = performance.now();
      if (reading.classes.includes("hand")) {
        current.lastHands = {
          hands: reading.objects.filter(item => item.kind === "hand" && item.confidence >= 0.35),
          at: current.lastModelResultAt,
        };
      }
      current.lastModelTrackContext ??= new Map();
      current.lastModelTrackContext.set(modelId, {
        at: current.lastModelResultAt,
        occluders: reading.objects.filter(item => item.kind !== "track-marker" && item.kind !== "hand" && item.confidence >= 0.35),
        hasTrackMarkerClass: reading.classes.includes("track-marker"),
        trackMarkers: reading.objects.filter(item => item.kind === "track-marker" && item.confidence >= 0.32),
        coverage: Array.isArray(reading.coverage) && reading.coverage.length === 4 ? reading.coverage : null,
      });
      const { actions } = presentationActive ? { actions: [] } : current.bindings.observe(modelId, reading);
      if (!presentationActive && current.alien?.modelId === modelId && reading.classes.includes(current.alien.className)) {
        current.alien.follow(reading);
        const count = current.alien.follow.count();
        if (count !== undefined) current.alienReading = { count, frameId: reading.frameId, modelId, token: lease.token };
      }
      const detectedEvents = current.events.observeModel(modelId, reading, {
        suppressingPresentationOnly: presentationActive,
      });
      await Promise.all([sendEvents(current.events, detectedEvents, lease, model.frameId, modelId), ...actions.map(async action => {
        const stopKey = action.action === "stop"
          ? JSON.stringify([action.scope, action.animationId, action.roomId ?? null]) : null;
        if (stopKey) current.pendingStops.add(stopKey);
        try {
          const result = await post("/api/camera/animation", { ...action, boardId: lease.boardId, token: lease.token,
            frameId: model.frameId, modelId });
          if (result.headers.get("X-Camera-Reading-Expired")) current.bindings.retry(modelId, action);
          if (!result.ok && result.status !== 409) throw new Error(`Camera animation returned ${result.status}`);
        } catch (error) {
          current.bindings.retry(modelId, action);
          throw error;
        } finally {
          if (stopKey) current.pendingStops.delete(stopKey);
        }
      })]);
    })).then(reports => {
      current.modelError = reports.every(report => report.status === "rejected");
    }).finally(() => { current.modelBatch = null; });
  }

  async function observe() {
    const response = await heartbeat();
    if (response.status === 204) {
      setup = undefined;
      clearArtwork();
      return;
    }
    if (!response.ok) throw new Error(`Camera automation lease returned ${response.status}`);
    const lease = await response.json();
    if (lease.paused) {
      setup = undefined;
      clearArtwork();
      phase = "paused";
      return;
    }
    if (!lease.boardId) { selection = undefined; phase = "board"; return; }

    const boardKey = `${lease.token}:${lease.boardId}:${lease.projectionObjectRevision ?? 0}`;
    const signal = AbortSignal.timeout(12_000);
    if (selection?.key !== boardKey) {
      const catalog = await fetch("/api/boards", { cache: "no-store", signal });
      if (!catalog.ok) throw new Error("The board catalog is unavailable");
      const board = (await catalog.json()).boards.find(entry => entry.boardId === lease.boardId);
      if (!board) { phase = "board"; return; }
      const cameraEvents = cameraAnimationEvents(board);
      const eventConditions = cameraEvents.flatMap(({ rule }) => rule.conditions);
      const triggers = ["roomFx", "insideFx", "outsideFx"].flatMap(scope =>
        (board[scope]?.animations ?? []).map(animation => animation.cameraTrigger?.modelId).filter(Boolean));
      const ambience = normalizeShipAmbience(board.shipAmbience);
      const alien = ambience.enabled && hasAlienAmbienceSounds(ambience.alienSounds) ? ambience.alienSounds : null;
      const modelIds = [...new Set([...triggers, ...eventConditions.flatMap(condition => condition.modelId || []),
        ...(alien?.modelId && alien.className ? [alien.modelId] : [])])];
      const objectBindings = lease.projectionObjectBindings ?? [];
      const artworkIds = new Set(objectBindings.filter(binding => binding.artwork).map(binding => binding.roomId));
      selection = { key: boardKey, board, modelIds, trackBindings: trackAnimationBindings(board),
        artworkRooms: board.roomCatalog.filter(room => artworkIds.has(room.id)),
        alien,
        jumpAbortingIds: new Set(cameraEvents.filter(({ definition }) => jumpAbortSettings(definition.sequence))
          .map(({ definition }) => definition.id)),
        readsEventTracks: eventConditions.some(condition => condition.kind === "track"),
        targets: { boardId: lease.boardId, modelIds: [...new Set([...modelIds, ...objectBindings.flatMap(binding => binding.modelId || [])])] } };
    }
    const generation = lease.frameId?.split("-")[1];
    const key = `${boardKey}:${generation}`;
    const objectActive = await observeArtwork(lease, key, signal).catch(() => false);
    if (!selection.modelIds.length && !selection.trackBindings.length && !selection.readsEventTracks) {
      const objectBindings = (lease.projectionObjectBindings ?? []).filter(binding => binding.modelId);
      if (objectActive) {
        phase = "active";
      } else if (!lease.frameId && selection.artworkRooms.length) {
        phase = "camera";
      } else if (!objectBindings.length) {
        phase = "bindings";
      } else if (!lease.frameId) {
        phase = "camera";
      } else {
        const feeds = new Map(await Promise.all([...new Set(objectBindings.map(binding => binding.modelId))]
          .map(async id => [id, await readBoardObjects(signal, id).catch(() => null)])));
        phase = objectBindings.every(binding => {
          const reading = feeds.get(binding.modelId);
          return reading?.frameId.split("-")[1] === generation && reading.classes.includes(binding.className);
        }) ? "active" : "model";
      }
      return;
    }
    if (!lease.frameId) { phase = "camera"; return; }

    let frame;
    if (setup?.key !== key) {
      phase = "registering";
      await heartbeat();
      const bitmap = await readCameraBitmap(lease.frameId, signal);
      if (!bitmap) { phase = "camera"; return; }
      try { frame = readBitmap(bitmap, true); }
      finally { bitmap.close(); }
      const { cv, registration, geometry, reference, width, height } = await registerCameraBoard(selection.board, frame, signal);
      const bindings = createAnimationCameraBindings(selection.board, registration, width, height);
      const zones = registeredAnimationZones(selection.board, registration, width, height);
      const boardAt = registration?.referenceAt
        ? ([x, y]) => registration.referenceAt({ x: x * width, y: y * height })
        : null;
      const events = createCameraEventBindings(selection.board, zones.rooms, lease.activeEventTargets, { boardAt });
      setup = { key, cv, geometry, registration, width, height, bindings, events, modelIds: selection.modelIds, last: new Map(), checkedModels: new Map(),
        pendingStops: new Set(), trackBindings: selection.trackBindings, jumpAbortingIds: selection.jumpAbortingIds, trackTargets: new Map(), trackSounds: new Set() };
      if (selection.alien?.modelId && selection.alien.className) setup.alien = { ...selection.alien,
        follow: followDetectedCount(selection.alien.className, selection.alien.minConfidence) };
      if (setup.trackBindings.length || selection.readsEventTracks) {
        const layout = makeGameLayout(selection.board, registration, width, height);
        setup.tracks = createGameObserver(layout, {
          kinds: [],
          trackConfirmation: { frames: 3, duration: 900, activationFrames: 4, activationDuration: 1600, maxGapFrames: 1 },
        });
        setup.beads = createCameraTrackReader(selection.board, layout, cv, registration, reference, frame);
      }
    }

    setup.events.syncStartedAnimations(lease.startedAnimations ?? []);
    if (Array.isArray(lease.activeEventTargets)) setup.events.syncTrackTargets(lease.activeEventTargets);
    const nowPerf = performance.now();
    for (const [roomId, boardPolygon] of Object.entries(lease.projectionObjectZones ?? {})) {
      const live = artwork?.liveCorners?.get(roomId);
      if (live && nowPerf - live.at < 3000) setup.bindings.setZonePolygon(roomId, live.corners);
      else setup.bindings.setBoardZonePolygon(roomId, boardPolygon);
    }
    for (const [roomId, live] of artwork?.liveCorners ?? []) {
      if (nowPerf - live.at < 3000 && !Object.hasOwn(lease.projectionObjectZones ?? {}, roomId)) {
        setup.bindings.setZonePolygon(roomId, live.corners);
      }
    }
    if (Array.isArray(lease.activeTriggerTargets)) {
      setup.bindings.syncActiveTargets(lease.activeTriggerTargets, { pendingStops: setup.pendingStops });
    }
    observeModels(setup, lease, signal, generation);
    await observeTracks(lease, signal, frame);
    const hasRecentModel = performance.now() - (setup.lastModelResultAt ?? -Infinity) < MODEL_RESPONSE_GRACE_MS;
    if (objectActive || (hasRecentModel && !setup.modelError) || (!setup.modelIds.length && setup.tracks)) {
      phase = "active";
    } else {
      phase = setup.modelError ? "error" : "model";
    }
  }

  while (true) {
    try { await observe(); }
    catch { phase = "error"; }
    const tracking = phase === "active" || (phase === "model" && (setup?.last.size > 0 || setup?.tracks));
    const trackingWithoutModel = phase === "error" && setup?.modelError && setup.tracks;
    await new Promise(resolve => setTimeout(resolve, tracking || trackingWithoutModel ? 250 : phase === "error" ? 2500 : 1100));
  }
}
