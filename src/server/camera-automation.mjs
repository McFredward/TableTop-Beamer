import { randomUUID } from "node:crypto";

const LEASE_MS = 15_000;
const phases = new Set(["board", "bindings", "camera", "model", "registering", "active", "paused", "error"]);
const CAMERA_STOP_HISTORY = 64;

export function createCameraAutomation(now = Date.now) {
  let enabled = false;
  let since = 0;
  let lease;

  function reset() {
    if (enabled) since = now();
    lease = null;
  }

  return {
    setEnabled(next) {
      if (next === enabled) return false;
      enabled = next;
      reset();
      return true;
    },
    reset,
    status() {
      if (!enabled) return { enabled, phase: "off" };
      return { enabled, phase: lease?.expiresAt > now() ? lease.phase : "host" };
    },
    heartbeat(owner, phase, targets) {
      const time = now();
      if (!enabled || (lease?.expiresAt > time && lease.owner !== owner)) return null;
      if (!(lease?.expiresAt > time)) lease = { owner, token: randomUUID(), phase: "board" };
      lease.expiresAt = time + LEASE_MS;
      if (phases.has(phase)) lease.phase = phase;
      if (targets) lease.targets = targets;
      return { token: lease.token, since };
    },
    modelIds(boardId) {
      return lease?.expiresAt > now() && lease.targets?.boardId === boardId ? lease.targets.modelIds : [];
    },
    accepts(token, observedAt) {
      return enabled && Boolean(lease && lease.token === token && lease.expiresAt > now() && observedAt >= since);
    },
  };
}

export function rememberCameraStops(runtime, ids) {
  const recent = Array.isArray(runtime.stoppedCameraAnimationIds) ? runtime.stoppedCameraAnimationIds : [];
  return { ...runtime, stoppedCameraAnimationIds: [...recent, ...ids].slice(-CAMERA_STOP_HISTORY) };
}

export function resolveCameraSlotCluster(board, definition, roomId) {
  const slotClusters = definition?.cameraTrigger?.slotClusters;
  if (!board || !slotClusters || typeof slotClusters !== "object" || Array.isArray(slotClusters)) return null;
  const room = board.roomCatalog?.find(entry => entry?.id === roomId);
  if (!room?.name || !Object.hasOwn(slotClusters, room.name)) return null;
  const target = slotClusters[room.name];
  if (typeof target !== "string" || !target) return null;
  const cluster = board.roomClusters?.find(entry => entry?.name === target || entry?.clusterId === target);
  if (!cluster || !Array.isArray(cluster.roomIds)) return null;
  const validRoomIds = new Set((board.roomCatalog ?? []).map(entry => entry?.id).filter(Boolean));
  const roomIds = [...new Set(cluster.roomIds.filter(id => validRoomIds.has(id)))];
  return roomIds.length ? { cluster, roomIds } : null;
}

export function buildClusterStaggerSchedule(roomIds, windowMs, random = Math.random) {
  const unique = [...new Set((Array.isArray(roomIds) ? roomIds : []).map(id => String(id || "").trim()).filter(Boolean))];
  if (windowMs > 0 && unique.length > 1) {
    const shuffled = [...unique];
    for (let index = shuffled.length - 1; index > 0; index--) {
      const other = Math.floor(random() * (index + 1));
      [shuffled[index], shuffled[other]] = [shuffled[other], shuffled[index]];
    }
    const last = shuffled.length - 1;
    return shuffled.map((roomId, index) => {
      const jitter = index > 0 && index < last ? (random() - 0.5) * 0.68 : 0;
      return { roomId, delayMs: Math.round(windowMs * (index + jitter) / last) };
    });
  }
  return unique.map(roomId => ({ roomId, delayMs: 0 }));
}

export function createCameraClusterAnimations({
  boardId, definition, cluster, roomIds, owner, observedAt, now = Date.now(),
  idFactory = () => `camera-${randomUUID()}`, random = Math.random, soundPlaybackRate,
}) {
  const startWindowMs = Math.max(0, Math.min(10000, Number(definition.clusterStartWindowMs) || 0));
  const shutdownWindowMs = Math.max(0, Math.min(10000, Number(definition.clusterShutdownWindowMs) || 0));
  const schedule = buildClusterStaggerSchedule(roomIds, startWindowMs, random);
  const clusterSoundOnce = definition.clusterSoundMode === "once";
  const clusterSoundRef = definition.clusterSoundAssetRef;
  const resolvedClusterSound = clusterSoundOnce
    ? (clusterSoundRef && clusterSoundRef !== "none" ? clusterSoundRef : definition.soundAssetRef ?? "none")
    : "none";
  const clusterRunId = idFactory();
  const base = {
    ...definition,
    boardId,
    type: definition.id,
    animationName: definition.name,
    hold: true,
    durationMs: null,
    roomAssetType: definition.assetType,
    roomAssetRef: definition.assetRef,
    soundLoop: definition.soundLoop !== false,
    ...(soundPlaybackRate !== undefined && { soundPlaybackRate }),
  };
  const memberAnimations = schedule.map(({ roomId, delayMs }) => ({
    ...base,
    id: idFactory(),
    scope: "room",
    roomId,
    parentClusterRunId: clusterRunId,
    startedAtEpochMs: now + delayMs,
    soundAssetRef: clusterSoundOnce ? "none" : (definition.soundAssetRef ?? "none"),
  }));
  const clusterAnimation = {
    ...base,
    id: clusterRunId,
    scope: "cluster",
    roomId: null,
    clusterId: cluster.clusterId,
    clusterName: cluster.name ?? "Cluster",
    clusterSoundMode: clusterSoundOnce ? "once" : null,
    soundAssetRef: resolvedClusterSound,
    clusterStartMode: startWindowMs > 0 ? "staggered" : "synchronous",
    clusterStartOffsetMs: 0,
    clusterShutdownWindowMs: shutdownWindowMs,
    memberRoomIds: schedule.map(entry => entry.roomId),
    memberAnimationIds: memberAnimations.map(entry => entry.id),
    memberStartDelays: Object.fromEntries(schedule.map(({ roomId, delayMs }) => [roomId, delayMs])),
    startedAtEpochMs: now,
    cameraTriggerOwner: owner,
    cameraTriggerObservedAt: observedAt,
  };
  return { clusterAnimation, memberAnimations };
}

export function removeCameraAnimations(runtime, outsideFxByBoard, fading = new Set()) {
  const running = runtime.runningAnimations ?? [];
  const isOwned = animation => !animation.cameraEventLatched &&
    typeof animation.cameraTriggerOwner === "string" && animation.cameraTriggerOwner.length > 0;
  const owned = running.filter(animation => isOwned(animation) && !fading.has(animation.id));
  const removedClusterIds = new Set(owned.filter(animation => animation.scope === "cluster").map(animation => animation.id));
  const linkedMembers = removedClusterIds.size
    ? running.filter(animation => animation.scope === "room" && animation.parentClusterRunId &&
      removedClusterIds.has(animation.parentClusterRunId) && !fading.has(animation.id))
    : [];
  const removed = [...owned, ...linkedMembers];
  if (!removed.length) return { runtime };
  const removedIds = new Set(removed.map(animation => animation.id));

  for (const animation of owned) {
    const profile = outsideFxByBoard[animation.boardId];
    if (animation.cameraTriggerOwner.startsWith('["outside",') && profile?.selectedAnimationId === animation.type) {
      outsideFxByBoard[animation.boardId] = { ...profile, enabled: false };
    }
  }
  return {
    runtime: rememberCameraStops({ ...runtime, runningAnimations: running.filter(animation => !removedIds.has(animation.id)), outsideFxByBoard },
      removed.map(animation => animation.id)),
    outsideFxByBoard,
  };
}
