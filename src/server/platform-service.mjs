// Server-side generic tabletop platform state & orchestration service (Steps 1-5).
// Manages per-board runtime state: boardState, spontaneous tools (rulers/stamps/highlights),
// layer overrides, 2.5D/3D occlusion masks, occlusion-aware marker tracking, multi-cam fusion,
// state triggers, and multi-client roles.

import { readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import {
  normalizePlatformConfig,
  resolveLayerVisibility,
} from "../app/lib/domain/platform-board.js";
import {
  calibratePoseFromReferenceHeights,
  check2dLineOfSight,
  computeBoardOcclusionMasks,
  evaluateShadowImpact,
} from "../app/lib/domain/occlusion-geometry.js";
import {
  cycleStateId,
  normalizeClientRole,
  normalizeFogOfWar,
  normalizeHighlight,
  normalizeRuler,
  normalizeStamp,
  pruneExpiredTools,
} from "../app/lib/domain/spontaneous-tools.js";
import {
  applyBoardStatePatch,
  evaluateStateTriggers,
  normalizeBoardState,
  normalizeHudConfig,
} from "../app/lib/domain/platform-hud.js";
import {
  computeStructuredLightTerrainMasks,
  createOcclusionAwareTracker,
  decodeGrayCodeCaptures,
  fuseMultiCameraObservations,
  resolveMarkerEffects,
  resolveScaleCornersFromMarkers,
} from "../app/lib/domain/vision-platform.js";
import {
  classifyTeamByAppearance,
  evaluateFigureLineOfSight,
  learnTeamPrototypes,
  normalizeFigureObject,
  normalizeTacticalFx,
  normalizeTerrainObject,
  TEAM_COLORS,
  terrainObjectsToOcclusionRooms,
} from "../app/lib/domain/table-objects.js";

export function createPlatformService({
  stateFile = null,
  getBoard,
  persistBoardPlatform,
  persistBoardRooms = null,
  publishUpdate = () => {},
  onTriggerAction = null,
  now = Date.now,
}) {
  const runtimeByBoard = new Map();
  const clientRoles = new Map(); // clientId -> { id, label, color }
  let globalRigScale = null;
  let pendingWrite = Promise.resolve();

  function normalizeRigScale(raw) {
    if (!raw || typeof raw !== "object") return null;
    const wIn = Number(raw.projectorWidthIn);
    const hIn = Number(raw.projectorHeightIn);
    if (!Number.isFinite(wIn) || wIn < 4 || wIn > 600 || !Number.isFinite(hIn) || hIn < 4 || hIn > 600) {
      return null;
    }
    return {
      schema: "tt-beamer.rig-scale.v1",
      projectorWidthIn: Number(wIn.toFixed(3)),
      projectorHeightIn: Number(hIn.toFixed(3)),
      unit: raw.unit === "cm" ? "cm" : "in",
      source: typeof raw.source === "string" && raw.source.trim() ? raw.source.trim().slice(0, 48) : "scale-wizard",
      sourceBoardId: typeof raw.sourceBoardId === "string" && raw.sourceBoardId.trim() ? raw.sourceBoardId.trim().slice(0, 80) : null,
      sourceLabel: typeof raw.sourceLabel === "string" && raw.sourceLabel.trim() ? raw.sourceLabel.trim().slice(0, 120) : null,
      calibratedAt: typeof raw.calibratedAt === "string" && raw.calibratedAt.trim() ? raw.calibratedAt : new Date(now()).toISOString(),
    };
  }

  const VALID_DEPLOYMENT_PRESETS = new Set(["none", "halves-h", "halves-v", "quarters", "zones-12", "zones-9"]);

  function normalizeBattlemap(raw) {
    if (!raw || typeof raw !== "object" || !raw.src) return null;
    const src = String(raw.src).trim();
    if (!/^\/config\/(?:battlemaps|boards\/assets)\/[\w .@()+-]+\.(?:png|jpe?g|webp|mp4|webm|mov)$/i.test(src)) {
      return null;
    }
    const isVideo = /\.(?:mp4|webm|mov)$/i.test(src) || raw.mediaType === "video";
    const fit = raw.fit === "cover" || raw.fit === "contain" ? raw.fit : "stretch";
    const brightness = Number.isFinite(Number(raw.brightness)) ? Math.max(0.15, Math.min(1.35, Number(raw.brightness))) : 0.78;
    const rot = [0, 90, 180, 270].includes(Number(raw.rotationDeg)) ? Number(raw.rotationDeg) : 0;
    const blackoutPaddingMm = Number.isFinite(Number(raw.blackoutPaddingMm))
      ? Math.max(0, Math.min(20, Number(raw.blackoutPaddingMm)))
      : 0.8;
    return {
      src,
      mediaType: isVideo ? "video" : "image",
      name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 120) : src.split("/").pop(),
      fit,
      brightness: Number(brightness.toFixed(2)),
      playing: raw.playing !== false,
      rotationDeg: rot,
      blackoutBases: raw.blackoutBases !== false,
      blackoutPaddingMm: Number(blackoutPaddingMm.toFixed(1)),
    };
  }

  function normalizeBaseDetectionOptions(raw) {
    const o = raw && typeof raw === "object" ? raw : {};
    return {
      enabled: o.enabled === true,
      snapToBases: o.snapToBases !== false,
      blackoutBases: o.blackoutBases !== false,
      blackoutPaddingMm: Number.isFinite(Number(o.blackoutPaddingMm))
        ? Number(Math.max(0, Math.min(20, Number(o.blackoutPaddingMm))).toFixed(1))
        : 0.8,
      showBaseRingsOnProjector: o.showBaseRingsOnProjector === true,
    };
  }

  function normalizeDetectedBase(raw, idx = 0) {
    if (!raw || typeof raw !== "object") return null;
    const x = Number(raw.x ?? raw.cx ?? raw.position?.[0]);
    const y = Number(raw.y ?? raw.cy ?? raw.position?.[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) return null;
    const radiusIn = Number.isFinite(Number(raw.radiusIn ?? raw.baseRadius))
      ? Math.max(0.25, Math.min(4.0, Number(raw.radiusIn ?? raw.baseRadius)))
      : 0.63;
    const polyNorm = Array.isArray(raw.polyNorm) && raw.polyNorm.length >= 4
      ? raw.polyNorm
        .filter(p => Array.isArray(p) && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1])))
        .slice(0, 220)
        .map(p => [Number(Number(p[0]).toFixed(5)), Number(Number(p[1]).toFixed(5))])
      : null;
    const holesNorm = Array.isArray(raw.holesNorm) && raw.holesNorm.length
      ? raw.holesNorm
        .slice(0, 8)
        .map(hole => Array.isArray(hole)
          ? hole
            .filter(p => Array.isArray(p) && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1])))
            .slice(0, 64)
            .map(p => [Number(Number(p[0]).toFixed(5)), Number(Number(p[1]).toFixed(5))])
          : null)
        .filter(h => Array.isArray(h) && h.length >= 3)
      : null;
    return {
      id: typeof raw.id === "string" && raw.id.trim() ? raw.id.trim().slice(0, 48) : `base-${idx + 1}`,
      x: Number(x.toFixed(5)),
      y: Number(y.toFixed(5)),
      radiusIn: Number(radiusIn.toFixed(3)),
      ...(polyNorm ? { polyNorm } : {}),
      ...(holesNorm?.length ? { holesNorm } : {}),
    };
  }

  function loadPersisted() {
    if (!stateFile) return;
    try {
      const parsed = JSON.parse(readFileSync(stateFile, "utf8"));
      if (!parsed || typeof parsed !== "object") return;
      if (parsed.__globalRigScale) {
        globalRigScale = normalizeRigScale(parsed.__globalRigScale);
      }
      for (const [boardId, data] of Object.entries(parsed)) {
        if (boardId === "__globalRigScale" || !data || typeof data !== "object") continue;
        runtimeByBoard.set(boardId, createEmptyRuntime(boardId, {
          boardState: normalizeBoardState(data.boardState),
          stamps: (Array.isArray(data.stamps) ? data.stamps : []).map(s => normalizeStamp(s, now())).filter(Boolean),
          rulers: (Array.isArray(data.rulers) ? data.rulers : []).map(r => normalizeRuler(r, now())).filter(Boolean),
          layerOverrides: data.layerOverrides && typeof data.layerOverrides === "object" ? data.layerOverrides : {},
          activeLayerPresetId: typeof data.activeLayerPresetId === "string" ? data.activeLayerPresetId : null,
          scannedMask: data.scannedMask ?? null,
          terrainObjects: (Array.isArray(data.terrainObjects) ? data.terrainObjects : []).map((t, i) => normalizeTerrainObject(t, i)).filter(Boolean),
          figureObjects: (Array.isArray(data.figureObjects) ? data.figureObjects : []).map((f, i) => normalizeFigureObject(f, i, now())).filter(Boolean),
          terrainRefSrc: typeof data.terrainRefSrc === "string" ? data.terrainRefSrc : null,
          battlemap: normalizeBattlemap(data.battlemap),
          fogOfWar: normalizeFogOfWar(data.fogOfWar),
          deploymentPreset: VALID_DEPLOYMENT_PRESETS.has(data.deploymentPreset) ? data.deploymentPreset : "none",
          baseDetectionOptions: normalizeBaseDetectionOptions(data.baseDetectionOptions),
          configOverride: data.configOverride && typeof data.configOverride === "object" ? normalizePlatformConfig(data.configOverride) : null,
        }));
      }
    } catch (err) {
      if (err?.code !== "ENOENT") console.warn("[platform-service] Could not load runtime state:", err?.message || err);
    }
  }

  function scheduleSave() {
    if (!stateFile) return;
    const payload = {};
    if (globalRigScale) {
      payload.__globalRigScale = globalRigScale;
    }
    for (const [boardId, rt] of runtimeByBoard) {
      const pruned = pruneExpiredTools(rt, now());
      payload[boardId] = {
        boardState: rt.boardState,
        stamps: pruned.stamps.filter(s => !s.sourceTag?.startsWith("aruco:")),
        rulers: pruned.rulers.filter(r => r.persistent),
        layerOverrides: rt.layerOverrides,
        activeLayerPresetId: rt.activeLayerPresetId,
        ...(rt.scannedMask ? { scannedMask: rt.scannedMask } : {}),
        ...(rt.terrainObjects?.length ? { terrainObjects: rt.terrainObjects } : {}),
        ...(rt.figureObjects?.length ? { figureObjects: rt.figureObjects } : {}),
        ...(rt.terrainRefSrc ? { terrainRefSrc: rt.terrainRefSrc } : {}),
        ...(rt.battlemap ? { battlemap: rt.battlemap } : {}),
        ...(rt.fogOfWar && (rt.fogOfWar.enabled || rt.fogOfWar.operations?.length) ? { fogOfWar: rt.fogOfWar } : {}),
        ...(rt.deploymentPreset && rt.deploymentPreset !== "none" ? { deploymentPreset: rt.deploymentPreset } : {}),
        ...(rt.baseDetectionOptions ? { baseDetectionOptions: rt.baseDetectionOptions } : {}),
        ...(rt.configOverride ? { configOverride: rt.configOverride } : {}),
      };
    }
    const json = JSON.stringify(payload, null, 2) + "\n";
    pendingWrite = pendingWrite.then(async () => {
      await writeFile(stateFile + ".tmp", json, "utf8");
      await rename(stateFile + ".tmp", stateFile);
    }).catch(err => console.warn("[platform-service] Could not save runtime state:", err?.message || err));
  }

  function createEmptyRuntime(boardId, seed = {}) {
    const board = getBoard?.(boardId);
    const cfg = normalizePlatformConfig(board?.platform) ?? null;
    return {
      boardId,
      boardState: {
        ...normalizeBoardState(cfg?.initialBoardState),
        ...normalizeBoardState(seed.boardState),
      },
      rulers: seed.rulers ?? [],
      stamps: seed.stamps ?? [],
      highlights: seed.highlights ?? [],
      layerOverrides: seed.layerOverrides ?? {},
      activeLayerPresetId: seed.activeLayerPresetId ?? cfg?.activeLayerPresetId ?? null,
      scannedMask: seed.scannedMask ?? null,
      terrainObjects: seed.terrainObjects ?? [],
      figureObjects: seed.figureObjects ?? [],
      terrainRefSrc: seed.terrainRefSrc ?? null,
      battlemap: seed.battlemap ?? null,
      fogOfWar: seed.fogOfWar ?? normalizeFogOfWar(),
      deploymentPreset: seed.deploymentPreset ?? "none",
      detectedBases: [],
      baseDetectionOptions: seed.baseDetectionOptions ?? normalizeBaseDetectionOptions(),
      configOverride: seed.configOverride ?? null,
      pings: [],
      activeLosCheck: null,
      teamScreenActive: null,
      tacticalFx: [],
      occlusionMasks: null,
      tracker: createOcclusionAwareTracker({ now }),
      cameraFeeds: new Map(), // cameraId -> { observations, masks, updatedAt }
      firedOnceTriggers: new Set(),
      lastMarkerTriggersAt: new Map(),
      lastTriggerEvent: null,
    };
  }

  function ensureRuntime(boardId) {
    if (!boardId) return null;
    if (!runtimeByBoard.has(boardId)) {
      runtimeByBoard.set(boardId, createEmptyRuntime(boardId));
    }
    const rt = runtimeByBoard.get(boardId);
    const pruned = pruneExpiredTools(rt, now());
    rt.rulers = pruned.rulers;
    rt.stamps = pruned.stamps;
    rt.highlights = pruned.highlights;
    const tNow = now();
    if (rt.tacticalFx?.length) {
      rt.tacticalFx = rt.tacticalFx.filter(fx => fx.expiresAt > tNow);
    }
    if (rt.pings?.length) {
      rt.pings = rt.pings.filter(p => p.expiresAt > tNow);
    }
    if (!rt.occlusionMasks) {
      rt.occlusionMasks = recomputeMasksInternal(boardId, rt);
    }
    return rt;
  }

  function getPlatformConfig(boardId) {
    const board = getBoard?.(boardId);
    const rt = runtimeByBoard.get(boardId) || null;
    if (!board?.platform && !rt?.configOverride) return null;
    const base = board?.platform ? normalizePlatformConfig(board.platform) : null;
    let normalized = base;
    if (rt?.configOverride) {
      normalized = normalizePlatformConfig({
        ...(base ?? {}),
        ...rt.configOverride,
        ...(base?.surface || rt.configOverride.surface ? { surface: { ...(base?.surface ?? {}), ...(rt.configOverride.surface ?? {}) } } : {}),
      });
      // Always keep live add-on metadata fresh from the loaded extension manifest
      if (board?.platform?.addon) {
        normalized = { ...normalized, addon: board.platform.addon };
      }
    } else if (board?.platform?.addon && normalized) {
      normalized = { ...normalized, addon: board.platform.addon };
    }
    if (normalized?.hud) normalized.hud = normalizeHudConfig(normalized.hud);
    return normalized;
  }

  function recomputeMasksInternal(boardId, rt) {
    const board = getBoard?.(boardId);
    const cfg = getPlatformConfig(boardId);
    const rooms = [
      ...(Array.isArray(board?.roomCatalog) ? board.roomCatalog : []),
      ...terrainObjectsToOcclusionRooms(rt?.terrainObjects ?? []),
    ];
    return computeBoardOcclusionMasks({
      rooms,
      rigPose: cfg?.rigPose ?? null,
      physicalSize: cfg?.physicalSize ?? null,
      scannedMask: rt?.scannedMask ?? null,
    });
  }

  function emit(boardId) {
    const snap = getSnapshot(boardId);
    if (snap) publishUpdate(snap);
    return snap;
  }

  function getSnapshot(boardId) {
    if (!boardId) return null;
    const rt = ensureRuntime(boardId);
    const cfg = getPlatformConfig(boardId);
    const board = getBoard?.(boardId);
    const rawRooms = Array.isArray(board?.roomCatalog) ? board.roomCatalog : [];
    const boardRoomIds = rawRooms.map(r => r.id).filter(Boolean);
    const boardOverlayRooms = rawRooms
      .filter(r => r?.meta?.parametricShape || r?.meta?.projectionObject?.parametric || (Array.isArray(r?.meta?.states) && r.meta.states.length))
      .map(r => ({
        id: r.id,
        name: r.meta?.parametricShape?.label || r.name || r.id,
        color: r.meta?.parametricShape?.color || r.meta?.states?.[0]?.color || "#94a3b8",
      }));
    const masks = rt.occlusionMasks;
    return {
      boardId,
      config: cfg,
      boardRoomIds,
      boardOverlayRooms,
      boardState: rt.boardState,
      rulers: rt.rulers,
      stamps: rt.stamps,
      highlights: rt.highlights,
      layerOverrides: rt.layerOverrides,
      activeLayerPresetId: rt.activeLayerPresetId,
      occlusion: masks ? {
        pieceCount: masks.pieceCount,
        projectorOcclusionPolygons: masks.projectorOcclusionPolygons,
        cameraBlindSpotPolygons: masks.cameraBlindSpotPolygons,
        losBlockers: masks.losBlockers,
        hasScannedMask: Boolean(masks.scannedMask),
        scannedMask: masks.scannedMask,
      } : null,
      trackedMarkers: rt.tracker.snapshot(),
      terrainObjects: rt.terrainObjects,
      figureObjects: rt.figureObjects,
      terrainRefSrc: rt.terrainRefSrc,
      battlemap: rt.battlemap,
      fogOfWar: rt.fogOfWar ?? normalizeFogOfWar(),
      deploymentPreset: rt.deploymentPreset || "none",
      detectedBases: rt.detectedBases ?? [],
      baseDetectionOptions: rt.baseDetectionOptions ?? normalizeBaseDetectionOptions(),
      pings: rt.pings ?? [],
      activeLosCheck: rt.activeLosCheck,
      teamScreenActive: rt.teamScreenActive,
      tacticalFx: rt.tacticalFx,
      globalRigScale,
      clientRoles: Object.fromEntries(clientRoles),
      lastTriggerEvent: rt.lastTriggerEvent,
      updatedAt: new Date(now()).toISOString(),
    };
  }

  async function updateConfig(boardId, patch, { replace = false } = {}) {
    if (!boardId) throw new Error("boardId is required.");
    const current = replace ? {} : (getPlatformConfig(boardId) ?? {});
    const merged = {
      ...current,
      ...patch,
      ...(patch?.features ? { features: { ...(current.features ?? {}), ...patch.features } } : {}),
      ...(patch?.surface ? { surface: { ...(current.surface ?? {}), ...patch.surface } } : {}),
      ...(patch?.occlusionOptions ? { occlusionOptions: { ...(current.occlusionOptions ?? {}), ...patch.occlusionOptions } } : {}),
      ...(patch?.rigPose ? { rigPose: { ...(current.rigPose ?? {}), ...patch.rigPose } } : {}),
    };
    const normalized = normalizePlatformConfig(merged);
    if (normalized.hud) normalized.hud = normalizeHudConfig(normalized.hud);
    const persistedToFile = await persistBoardPlatform(boardId, normalized);
    const rt = ensureRuntime(boardId);
    if (persistedToFile === false) {
      rt.configOverride = normalized;
    } else {
      rt.configOverride = null;
    }
    if (normalized.activeLayerPresetId && !rt.activeLayerPresetId) {
      rt.activeLayerPresetId = normalized.activeLayerPresetId;
    }
    if (normalized.initialBoardState) {
      for (const [k, v] of Object.entries(normalized.initialBoardState)) {
        if (rt.boardState[k] === undefined) rt.boardState[k] = v;
      }
    }
    rt.occlusionMasks = recomputeMasksInternal(boardId, rt);
    scheduleSave();
    return emit(boardId);
  }

  function patchBoardState(boardId, patch, { reset = false } = {}) {
    const rt = ensureRuntime(boardId);
    const cfg = getPlatformConfig(boardId);
    const prev = { ...rt.boardState };
    rt.boardState = reset
      ? normalizeBoardState(patch)
      : applyBoardStatePatch(rt.boardState, patch);
    if (reset) rt.firedOnceTriggers.clear();

    const fired = evaluateStateTriggers(prev, rt.boardState, cfg?.stateTriggers ?? [], rt.firedOnceTriggers);
    for (const trigger of fired) {
      rt.lastTriggerEvent = { id: trigger.id, stateKey: trigger.stateKey, action: trigger.action, at: now() };
      if (trigger.action.kind === "set-layer-preset" && trigger.action.presetId) {
        rt.activeLayerPresetId = trigger.action.presetId;
      }
      if (typeof onTriggerAction === "function") {
        void Promise.resolve(onTriggerAction({ boardId, trigger, boardState: rt.boardState })).catch(err => {
          console.warn("[platform-service] Trigger action failed:", err?.message || err);
        });
      }
    }
    scheduleSave();
    return { snapshot: emit(boardId), firedTriggers: fired };
  }

  function setLayerState(boardId, { activeLayerPresetId, layerOverrides } = {}) {
    const rt = ensureRuntime(boardId);
    if (activeLayerPresetId !== undefined) {
      rt.activeLayerPresetId = typeof activeLayerPresetId === "string" && activeLayerPresetId.trim()
        ? activeLayerPresetId.trim() : null;
    }
    if (layerOverrides && typeof layerOverrides === "object") {
      rt.layerOverrides = { ...rt.layerOverrides, ...layerOverrides };
    }
    scheduleSave();
    return emit(boardId);
  }

  function upsertRuler(boardId, rawRuler) {
    const rt = ensureRuntime(boardId);
    const ruler = normalizeRuler(rawRuler, now());
    if (!ruler) return null;
    const idx = rt.rulers.findIndex(r => r.id === ruler.id || (ruler.ownerClientId && !ruler.persistent && r.ownerClientId === ruler.ownerClientId && !r.persistent));
    if (idx >= 0) rt.rulers[idx] = ruler;
    else rt.rulers.push(ruler);
    if (rt.rulers.length > 32) rt.rulers = rt.rulers.slice(-32);
    if (ruler.persistent) scheduleSave();
    emit(boardId);
    return ruler;
  }

  function removeRuler(boardId, { id = null, ownerClientId = null, all = false } = {}) {
    const rt = ensureRuntime(boardId);
    if (all) rt.rulers = [];
    else if (id) rt.rulers = rt.rulers.filter(r => r.id !== id);
    else if (ownerClientId) rt.rulers = rt.rulers.filter(r => r.ownerClientId !== ownerClientId || r.persistent);
    scheduleSave();
    return emit(boardId);
  }

  function upsertStamp(boardId, rawStamp) {
    const rt = ensureRuntime(boardId);
    const stamp = normalizeStamp(rawStamp, now());
    if (!stamp) return null;
    const idx = rt.stamps.findIndex(s => s.id === stamp.id);
    if (idx >= 0) rt.stamps[idx] = stamp;
    else rt.stamps.push(stamp);
    if (rt.stamps.length > 128) rt.stamps = rt.stamps.slice(-128);
    scheduleSave();
    emit(boardId);
    return stamp;
  }

  function removeStamp(boardId, { id = null, sourceTag = null, all = false } = {}) {
    const rt = ensureRuntime(boardId);
    if (all) rt.stamps = [];
    else if (id) rt.stamps = rt.stamps.filter(s => s.id !== id);
    else if (sourceTag) rt.stamps = rt.stamps.filter(s => s.sourceTag !== sourceTag);
    scheduleSave();
    return emit(boardId);
  }

  function clearTransientTools(boardId) {
    if (!boardId) return null;
    const rt = ensureRuntime(boardId);
    const hasFigureOverlays = (rt.figureObjects ?? []).some(f => f.showMoveRing || f.showScreenRing || f.showWeaponRing || f.showAuraRing || f.showFacingArc);
    const hasDeployment = Boolean(rt.deploymentPreset && rt.deploymentPreset !== "none");
    if (!rt.stamps.length && !rt.rulers.length && !rt.highlights.length && !rt.activeLosCheck && !rt.teamScreenActive && !rt.tacticalFx.length && !rt.pings?.length && !hasDeployment && !hasFigureOverlays) {
      return getSnapshot(boardId);
    }
    rt.stamps = [];
    rt.rulers = [];
    rt.highlights = [];
    rt.pings = [];
    rt.deploymentPreset = "none";
    rt.activeLosCheck = null;
    rt.teamScreenActive = null;
    rt.tacticalFx = [];
    if (hasFigureOverlays) {
      rt.figureObjects = rt.figureObjects.map(f => ({
        ...f,
        showMoveRing: false,
        showScreenRing: false,
        showWeaponRing: false,
        showAuraRing: false,
        showFacingArc: false,
      }));
    }
    scheduleSave();
    return emit(boardId);
  }

  function refreshActiveLos(boardId, rt) {
    if (!rt.activeLosCheck) return;
    const figA = rt.figureObjects.find(f => f.id === rt.activeLosCheck.fromFigureId);
    const figB = rt.figureObjects.find(f => f.id === rt.activeLosCheck.toFigureId);
    if (!figA || !figB) {
      rt.activeLosCheck = null;
      return;
    }
    const cfg = getPlatformConfig(boardId);
    rt.activeLosCheck = evaluateFigureLineOfSight(figA, figB, rt.terrainObjects, cfg?.physicalSize ?? null);
  }

  function setTerrainObjects(boardId, rawList = [], { replaceScanned = true, terrainRefSrc = undefined } = {}) {
    const rt = ensureRuntime(boardId);
    const normalized = (Array.isArray(rawList) ? rawList : [])
      .map((item, idx) => normalizeTerrainObject(item, idx))
      .filter(Boolean)
      .slice(0, 64);
    rt.terrainObjects = replaceScanned
      ? [...rt.terrainObjects.filter(t => t.source !== "camera-scan"), ...normalized]
      : normalized;
    if (terrainRefSrc !== undefined) rt.terrainRefSrc = typeof terrainRefSrc === "string" ? terrainRefSrc : null;
    rt.occlusionMasks = recomputeMasksInternal(boardId, rt);
    refreshActiveLos(boardId, rt);
    scheduleSave();
    return emit(boardId);
  }

  function upsertTerrainObject(boardId, raw) {
    const rt = ensureRuntime(boardId);
    const existingIdx = raw?.id ? rt.terrainObjects.findIndex(t => t.id === raw.id) : -1;
    const base = existingIdx >= 0 ? rt.terrainObjects[existingIdx] : {};
    const next = normalizeTerrainObject({ ...base, ...raw }, existingIdx >= 0 ? existingIdx : rt.terrainObjects.length);
    if (!next) return null;
    if (existingIdx >= 0) rt.terrainObjects[existingIdx] = next;
    else rt.terrainObjects.push(next);
    if (rt.terrainObjects.length > 64) rt.terrainObjects = rt.terrainObjects.slice(-64);
    rt.occlusionMasks = recomputeMasksInternal(boardId, rt);
    refreshActiveLos(boardId, rt);
    scheduleSave();
    emit(boardId);
    return next;
  }

  function removeTerrainObject(boardId, { id = null, all = false } = {}) {
    const rt = ensureRuntime(boardId);
    if (all) rt.terrainObjects = [];
    else if (id) rt.terrainObjects = rt.terrainObjects.filter(t => t.id !== id);
    rt.occlusionMasks = recomputeMasksInternal(boardId, rt);
    refreshActiveLos(boardId, rt);
    scheduleSave();
    return emit(boardId);
  }

  function syncFigureObjects(boardId, rawList = []) {
    const rt = ensureRuntime(boardId);
    rt.figureObjects = (Array.isArray(rawList) ? rawList : [])
      .map((item, idx) => normalizeFigureObject(item, idx, now()))
      .filter(Boolean)
      .slice(0, 128);
    refreshActiveLos(boardId, rt);
    scheduleSave();
    return emit(boardId);
  }

  function upsertFigureObject(boardId, raw) {
    const rt = ensureRuntime(boardId);
    const existingIdx = raw?.id ? rt.figureObjects.findIndex(f => f.id === raw.id) : -1;
    const base = existingIdx >= 0 ? rt.figureObjects[existingIdx] : {};
    const merged = { ...base, ...raw };
    // Sync team color automatically when team changes without explicit custom color
    if (raw?.team && raw.team !== base.team && !raw.color) {
      merged.color = TEAM_COLORS[raw.team] ?? merged.color;
    }
    const next = normalizeFigureObject(merged, existingIdx >= 0 ? existingIdx : rt.figureObjects.length, now());
    if (!next) return null;
    if (existingIdx >= 0) rt.figureObjects[existingIdx] = next;
    else rt.figureObjects.push(next);
    if (rt.figureObjects.length > 128) rt.figureObjects = rt.figureObjects.slice(-128);
    refreshActiveLos(boardId, rt);
    scheduleSave();
    emit(boardId);
    return next;
  }

  function removeFigureObject(boardId, { id = null, all = false } = {}) {
    const rt = ensureRuntime(boardId);
    if (all) rt.figureObjects = [];
    else if (id) rt.figureObjects = rt.figureObjects.filter(f => f.id !== id);
    refreshActiveLos(boardId, rt);
    scheduleSave();
    return emit(boardId);
  }

  function autoTagSimilarFigures(boardId) {
    const rt = ensureRuntime(boardId);
    const prototypes = learnTeamPrototypes(rt.figureObjects);
    let taggedCount = 0;
    rt.figureObjects = rt.figureObjects.map(fig => {
      if (fig.team !== "neutral" || !fig.appearance) return fig;
      const match = classifyTeamByAppearance(fig.appearance, prototypes);
      if (!match) return fig;
      taggedCount++;
      return { ...fig, team: match.team, color: match.color };
    });
    if (taggedCount > 0) scheduleSave();
    return { taggedCount, snapshot: emit(boardId) };
  }

  function setFigureLineOfSight(boardId, { fromFigureId = null, toFigureId = null, clear = false } = {}) {
    const rt = ensureRuntime(boardId);
    if (clear || !fromFigureId || !toFigureId) {
      rt.activeLosCheck = null;
      return { los: null, snapshot: emit(boardId) };
    }
    const figA = rt.figureObjects.find(f => f.id === fromFigureId);
    const figB = rt.figureObjects.find(f => f.id === toFigureId);
    if (!figA || !figB) return { los: null, snapshot: getSnapshot(boardId) };
    const cfg = getPlatformConfig(boardId);
    const los = evaluateFigureLineOfSight(figA, figB, rt.terrainObjects, cfg?.physicalSize ?? null);
    rt.activeLosCheck = los;
    if (los) {
      figA.facingDeg = los.facingDeg;
      figA.facingSource = "target";
    }
    return { los, snapshot: emit(boardId) };
  }

  function setTeamScreen(boardId, { team = null, radius = 9, unit = "in", clear = false } = {}) {
    const rt = ensureRuntime(boardId);
    if (clear || !team) {
      rt.teamScreenActive = null;
      return emit(boardId);
    }
    const cfg = getPlatformConfig(boardId);
    const u = unit || cfg?.physicalSize?.unit || "in";
    const r = Number(radius) || (u === "cm" ? 23 : 9);
    rt.teamScreenActive = { team, radius: r, unit: u };
    return emit(boardId);
  }

  function triggerTacticalFx(boardId, raw = {}) {
    const rt = ensureRuntime(boardId);
    const cfg = getPlatformConfig(boardId);
    const figA = raw.fromFigureId ? rt.figureObjects.find(f => f.id === raw.fromFigureId) : null;
    const figB = raw.toFigureId ? rt.figureObjects.find(f => f.id === raw.toFigureId) : null;
    const from = raw.from ?? figA?.position;
    if (!from) return null;

    let to = raw.to ?? figB?.position ?? null;
    let facingDeg = raw.facingDeg ?? figA?.facingDeg ?? 0;
    let hitPoint = null;
    let blocked = false;
    if (figA && figB) {
      const los = evaluateFigureLineOfSight(figA, figB, rt.terrainObjects, cfg?.physicalSize ?? null);
      if (los) {
        facingDeg = los.facingDeg;
        figA.facingDeg = los.facingDeg;
        figA.facingSource = "target";
        if (los.status === "blocked" && los.hitPoint) {
          blocked = true;
          hitPoint = los.hitPoint;
        }
      }
    } else if (to) {
      facingDeg = ((Math.atan2(to[1] - from[1], to[0] - from[0]) * 180) / Math.PI + 360) % 360;
    }

    const fx = normalizeTacticalFx({
      ...raw,
      from,
      to,
      hitPoint,
      blocked,
      facingDeg,
      unit: raw.unit ?? cfg?.physicalSize?.unit ?? "in",
      color: raw.color ?? figA?.color,
    }, now());
    if (!fx) return null;
    rt.tacticalFx.push(fx);
    if (rt.tacticalFx.length > 24) rt.tacticalFx = rt.tacticalFx.slice(-24);
    emit(boardId);
    return fx;
  }

  async function setObjectState(boardId, { roomId = null, stampId = null, stateId = null, cycle = false } = {}) {
    const rt = ensureRuntime(boardId);
    if (stampId) {
      const stamp = rt.stamps.find(s => s.id === stampId);
      if (!stamp || !Array.isArray(stamp.states) || !stamp.states.length) return null;
      const nextId = cycle ? cycleStateId(stamp.states, stamp.activeStateId) : stateId;
      const chosen = stamp.states.find(s => s.id === nextId);
      if (!chosen) return null;
      stamp.activeStateId = chosen.id;
      stamp.color = chosen.color;
      stamp.strokeColor = chosen.strokeColor ?? chosen.color;
      stamp.fillOpacity = chosen.fillOpacity ?? stamp.fillOpacity;
      scheduleSave();
      emit(boardId);
      return { stamp, state: chosen };
    }
    if (roomId) {
      const board = getBoard?.(boardId);
      const room = board?.roomCatalog?.find(r => r.id === roomId);
      const states = room?.meta?.states ?? room?.meta?.projectionObject?.states;
      if (!room || !Array.isArray(states) || !states.length) return null;
      const current = room.meta.activeStateId ?? room.meta.projectionObject?.activeStateId ?? states[0].id;
      const nextId = cycle ? cycleStateId(states, current) : stateId;
      const chosen = states.find(s => s.id === nextId);
      if (!chosen) return null;
      room.meta.activeStateId = chosen.id;
      if (room.meta.projectionObject) room.meta.projectionObject.activeStateId = chosen.id;
      if (typeof persistBoardRooms === "function") {
        await persistBoardRooms(boardId, board.roomCatalog);
      }
      // Mirror objective/object state into boardState so HUD status-grids & triggers react!
      rt.boardState[`objectState.${roomId}`] = chosen.id;
      scheduleSave();
      emit(boardId);
      return { roomId, state: chosen };
    }
    return null;
  }

  async function removeBoardRoom(boardId, roomId) {
    const board = getBoard?.(boardId);
    if (!board || !Array.isArray(board.roomCatalog) || !roomId) return false;
    const idx = board.roomCatalog.findIndex(r => r.id === roomId);
    if (idx < 0) return false;
    board.roomCatalog.splice(idx, 1);
    if (typeof persistBoardRooms === "function") {
      await persistBoardRooms(boardId, board.roomCatalog);
    }
    const rt = ensureRuntime(boardId);
    delete rt.boardState[`objectState.${roomId}`];
    rt.occlusionMasks = recomputeMasksInternal(boardId, rt);
    scheduleSave();
    emit(boardId);
    return true;
  }

  function setBattlemap(boardId, patch) {
    const rt = ensureRuntime(boardId);
    if (patch === null || patch?.clear === true || patch?.src === null) {
      rt.battlemap = null;
    } else {
      const merged = { ...(rt.battlemap ?? {}), ...(patch ?? {}) };
      rt.battlemap = normalizeBattlemap(merged);
    }
    scheduleSave();
    emit(boardId);
    return rt.battlemap;
  }

  function setFogOfWar(boardId, patch = {}) {
    const rt = ensureRuntime(boardId);
    const current = rt.fogOfWar ?? normalizeFogOfWar();
    let next;
    if (patch?.revealAll === true) {
      next = normalizeFogOfWar({
        ...current,
        enabled: patch.enabled !== undefined ? patch.enabled === true : true,
        ...(patch.dashboardOpacity !== undefined ? { dashboardOpacity: patch.dashboardOpacity } : {}),
        ...(patch.softEdge !== undefined ? { softEdge: patch.softEdge } : {}),
        ...(patch.dmPeekBattlemap !== undefined ? { dmPeekBattlemap: patch.dmPeekBattlemap } : {}),
        ...(patch.effect !== undefined ? { effect: patch.effect } : {}),
        operations: [{ id: "fog-reveal-all", mode: "reveal", shape: "rect", rect: [0, 0, 1, 1] }],
      });
    } else if (patch?.clear === true || patch?.reset === true) {
      next = normalizeFogOfWar({
        ...current,
        enabled: patch.enabled === true,
        ...(patch.dashboardOpacity !== undefined ? { dashboardOpacity: patch.dashboardOpacity } : {}),
        ...(patch.softEdge !== undefined ? { softEdge: patch.softEdge } : {}),
        ...(patch.dmPeekBattlemap !== undefined ? { dmPeekBattlemap: patch.dmPeekBattlemap } : {}),
        ...(patch.effect !== undefined ? { effect: patch.effect } : {}),
        operations: [],
      });
    } else if (patch?.appendOperation) {
      next = normalizeFogOfWar({
        ...current,
        enabled: patch.enabled !== undefined ? patch.enabled === true : true,
        ...(patch.dashboardOpacity !== undefined ? { dashboardOpacity: patch.dashboardOpacity } : {}),
        ...(patch.softEdge !== undefined ? { softEdge: patch.softEdge } : {}),
        ...(patch.dmPeekBattlemap !== undefined ? { dmPeekBattlemap: patch.dmPeekBattlemap } : {}),
        ...(patch.effect !== undefined ? { effect: patch.effect } : {}),
        operations: [...(current.operations ?? []), patch.appendOperation],
      });
    } else if (typeof patch?.removeOperationId === "string" && patch.removeOperationId) {
      next = normalizeFogOfWar({
        ...current,
        operations: (current.operations ?? []).filter(op => op.id !== patch.removeOperationId),
      });
    } else {
      next = normalizeFogOfWar({
        ...current,
        ...patch,
      });
    }
    rt.fogOfWar = next;
    scheduleSave();
    emit(boardId);
    return rt.fogOfWar;
  }

  function setDeploymentPreset(boardId, preset) {
    const rt = ensureRuntime(boardId);
    rt.deploymentPreset = VALID_DEPLOYMENT_PRESETS.has(preset) ? preset : "none";
    scheduleSave();
    emit(boardId);
    return rt.deploymentPreset;
  }

  function setDetectedBases(boardId, rawBases = [], { fromLiveScan = false } = {}) {
    const rt = ensureRuntime(boardId);
    // Reject late in-flight scan results once Figure detection has been turned OFF!
    if (fromLiveScan && rt.baseDetectionOptions?.enabled === false) {
      if (rt.detectedBases?.length) {
        rt.detectedBases = [];
        emit(boardId);
      }
      return rt.detectedBases;
    }
    rt.detectedBases = (Array.isArray(rawBases) ? rawBases : [])
      .map((b, i) => normalizeDetectedBase(b, i))
      .filter(Boolean)
      .slice(0, 80);
    emit(boardId);
    return rt.detectedBases;
  }

  function setBaseDetectionOptions(boardId, patch = {}) {
    const rt = ensureRuntime(boardId);
    rt.baseDetectionOptions = normalizeBaseDetectionOptions({ ...(rt.baseDetectionOptions ?? {}), ...(patch ?? {}) });
    // Turning Figure detection OFF immediately clears all detected figures & blackout masks!
    if (patch?.enabled === false) {
      rt.detectedBases = [];
    }
    if (rt.battlemap && typeof patch?.blackoutBases === "boolean") {
      rt.battlemap = { ...rt.battlemap, blackoutBases: patch.blackoutBases };
    }
    if (rt.battlemap && Number.isFinite(Number(patch?.blackoutPaddingMm))) {
      rt.battlemap = { ...rt.battlemap, blackoutPaddingMm: rt.baseDetectionOptions.blackoutPaddingMm };
    }
    scheduleSave();
    emit(boardId);
    return rt.baseDetectionOptions;
  }

  function triggerPing(boardId, raw = {}) {
    const rt = ensureRuntime(boardId);
    const pos = Array.isArray(raw.position) && raw.position.length === 2
      ? [Number(raw.position[0]), Number(raw.position[1])]
      : null;
    if (!pos || !Number.isFinite(pos[0]) || !Number.isFinite(pos[1])) return null;
    const tNow = now();
    const durationMs = Math.max(800, Math.min(8000, Number(raw.durationMs) || 3000));
    const color = typeof raw.color === "string" && /^#[0-9a-f]{3,8}$/i.test(raw.color.trim()) ? raw.color.trim() : "#38bdf8";
    const ping = {
      id: `ping-${tNow.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      position: [Number(pos[0].toFixed(5)), Number(pos[1].toFixed(5))],
      color,
      createdAt: tNow,
      expiresAt: tNow + durationMs,
    };
    rt.pings = [...(rt.pings ?? []).filter(p => p.expiresAt > tNow), ping].slice(-8);
    emit(boardId);
    return ping;
  }

  function setHighlights(boardId, rawHighlights = [], { append = false } = {}) {
    const rt = ensureRuntime(boardId);
    const items = (Array.isArray(rawHighlights) ? rawHighlights : [])
      .map(h => normalizeHighlight(h, now()))
      .filter(Boolean);
    rt.highlights = append ? [...rt.highlights, ...items].slice(-64) : items.slice(0, 64);
    emit(boardId);
    return rt.highlights;
  }

  function computeOcclusion(boardId, { extraOccluders = [], pointsOfInterest = [] } = {}) {
    const rt = ensureRuntime(boardId);
    const board = getBoard?.(boardId);
    const cfg = getPlatformConfig(boardId);
    rt.occlusionMasks = computeBoardOcclusionMasks({
      rooms: board?.roomCatalog ?? [],
      extraOccluders,
      rigPose: cfg?.rigPose ?? null,
      physicalSize: cfg?.physicalSize ?? null,
      scannedMask: rt.scannedMask,
    });
    const impact = pointsOfInterest.length
      ? evaluateShadowImpact(rt.occlusionMasks, pointsOfInterest)
      : null;
    emit(boardId);
    return { masks: rt.occlusionMasks, impact };
  }

  async function calibrateRigPose(boardId, { role = "projector", samples = [] } = {}) {
    const cfg = getPlatformConfig(boardId);
    if (!cfg?.physicalSize) throw new Error("Physical board size must be configured before 3D pose calibration.");
    const solved = calibratePoseFromReferenceHeights(samples, cfg.physicalSize);
    if (!solved) throw new Error("Need at least 2 valid height reference samples.");
    const rigPatch = role === "camera"
      ? { camera: { x: solved.x, y: solved.y, z: solved.z, unit: solved.unit } }
      : { projector: { x: solved.x, y: solved.y, z: solved.z, unit: solved.unit } };
    const snapshot = await updateConfig(boardId, { rigPose: rigPatch });
    return { solved, snapshot };
  }

  function applyStructuredLightScan(boardId, {
    width,
    height,
    cols = 64,
    rows = 36,
    captures = null,
    decoded = null,
    flatProjectorToCamera = ([u, v]) => [u, v],
    disparityThresholdNorm = 0.008,
    scannedMask = null,
  } = {}) {
    const rt = ensureRuntime(boardId);
    let mask = scannedMask;
    if (!mask) {
      const dec = decoded ?? decodeGrayCodeCaptures({ width, height, cols, rows, captures });
      mask = computeStructuredLightTerrainMasks({
        decoded: dec,
        flatProjectorToCamera,
        gridCols: cols,
        gridRows: rows,
        disparityThresholdNorm,
      });
    }
    rt.scannedMask = mask;
    rt.occlusionMasks = recomputeMasksInternal(boardId, rt);
    scheduleSave();
    emit(boardId);
    return mask;
  }

  function clearScannedMask(boardId) {
    const rt = ensureRuntime(boardId);
    rt.scannedMask = null;
    rt.occlusionMasks = recomputeMasksInternal(boardId, rt);
    scheduleSave();
    return emit(boardId);
  }

  // Feed zero-training ArUco / fiducial marker detections (single or multi-camera!) into Ghost-Memory tracker.
  function ingestMarkerObservations(boardId, {
    cameraId = "primary",
    observations = [],
    cameraMasks = null,
    timestamp = now(),
  } = {}) {
    const rt = ensureRuntime(boardId);
    const cfg = getPlatformConfig(boardId);
    const bindings = cfg?.markerBindings ?? [];
    const effectiveMasks = cameraMasks ?? rt.occlusionMasks;

    rt.cameraFeeds.set(cameraId, {
      cameraId,
      masks: effectiveMasks,
      observations: Array.isArray(observations) ? observations : [],
      updatedAt: timestamp,
    });

    // Drop stale secondary camera feeds (> 5s old)
    for (const [cid, feed] of rt.cameraFeeds) {
      if (cid !== cameraId && timestamp - feed.updatedAt > 5000) {
        rt.cameraFeeds.delete(cid);
      }
    }

    const fused = rt.cameraFeeds.size > 1
      ? fuseMultiCameraObservations([...rt.cameraFeeds.values()])
      : (Array.isArray(observations) ? observations.map(o => ({ ...o, cameraId })) : []);

    const scaleCorners = resolveScaleCornersFromMarkers(fused, bindings);
    const tracked = rt.tracker.update(fused, { masks: rt.occlusionMasks, timestamp });
    const effects = resolveMarkerEffects(tracked, bindings, timestamp);

    // Sync marker-driven stamps while leaving manually placed stamps intact.
    const manualStamps = rt.stamps.filter(s => !s.sourceTag?.startsWith("aruco:"));
    rt.stamps = [...manualStamps, ...effects.stamps];

    // Respect per-binding trigger cooldowns.
    const firedTriggers = [];
    for (const trig of effects.triggers) {
      const binding = bindings.find(b => b.id === trig.bindingId || b.markerId === trig.markerId);
      const cooldown = Number(binding?.cooldownMs) || 2000;
      const lastAt = rt.lastMarkerTriggersAt.get(trig.bindingId) ?? -Infinity;
      if (timestamp - lastAt < cooldown) continue;
      rt.lastMarkerTriggersAt.set(trig.bindingId, timestamp);
      firedTriggers.push(trig);
      if (trig.action?.kind === "patch-state" && trig.action.patch) {
        patchBoardState(boardId, trig.action.patch);
      } else if (trig.action?.kind === "set-layer-preset" && trig.action.presetId) {
        setLayerState(boardId, { activeLayerPresetId: trig.action.presetId });
      } else if (typeof onTriggerAction === "function") {
        void Promise.resolve(onTriggerAction({ boardId, trigger: trig, boardState: rt.boardState })).catch(() => {});
      }
    }

    emit(boardId);
    return {
      tracked,
      scaleCorners,
      stamps: effects.stamps,
      objectMoves: effects.objectMoves,
      firedTriggers,
    };
  }

  function manualOverrideMarker(boardId, { key, center, rotationDeg, remove = false } = {}) {
    const rt = ensureRuntime(boardId);
    if (remove) rt.tracker.confirmRemoved(key);
    else if (Array.isArray(center)) rt.tracker.manualMove(key, center, rotationDeg);
    const cfg = getPlatformConfig(boardId);
    const effects = resolveMarkerEffects(rt.tracker.snapshot(), cfg?.markerBindings ?? [], now());
    rt.stamps = [...rt.stamps.filter(s => !s.sourceTag?.startsWith("aruco:")), ...effects.stamps];
    emit(boardId);
    return rt.tracker.snapshot();
  }

  function checkLineOfSight(boardId, p1, p2) {
    const rt = ensureRuntime(boardId);
    return check2dLineOfSight(p1, p2, rt.occlusionMasks?.losBlockers ?? []);
  }

  function setClientRole(clientId, role) {
    if (!clientId) return null;
    const normalized = normalizeClientRole(role);
    clientRoles.set(clientId, normalized);
    return normalized;
  }

  function removeClientRole(clientId) {
    clientRoles.delete(clientId);
  }

  function getLayerVisibility(boardId, { surface = "projector", clientRole = null } = {}) {
    const rt = ensureRuntime(boardId);
    const cfg = getPlatformConfig(boardId);
    return resolveLayerVisibility(cfg?.layers ?? [], {
      activePresetId: rt.activeLayerPresetId,
      layerPresets: cfg?.layerPresets ?? [],
      overrides: rt.layerOverrides,
      surface,
      clientRole,
    });
  }

  function getGlobalRigScale() {
    return globalRigScale;
  }

  function setGlobalRigScale(raw, emitBoardId = null) {
    globalRigScale = raw === null ? null : normalizeRigScale(raw);
    scheduleSave();
    if (emitBoardId) emit(emitBoardId);
    return globalRigScale;
  }

  function onBoardRoomsChanged(boardId) {
    if (!boardId || !runtimeByBoard.has(boardId)) return;
    const rt = runtimeByBoard.get(boardId);
    rt.occlusionMasks = recomputeMasksInternal(boardId, rt);
    emit(boardId);
  }

  loadPersisted();

  return {
    getSnapshot,
    getPlatformConfig,
    getConfigOverride: (boardId) => runtimeByBoard.get(boardId)?.configOverride ?? null,
    updateConfig,
    patchBoardState,
    setLayerState,
    getLayerVisibility,
    upsertRuler,
    removeRuler,
    upsertStamp,
    removeStamp,
    clearTransientTools,
    setTerrainObjects,
    upsertTerrainObject,
    removeTerrainObject,
    syncFigureObjects,
    upsertFigureObject,
    removeFigureObject,
    autoTagSimilarFigures,
    setFigureLineOfSight,
    setTeamScreen,
    triggerTacticalFx,
    setObjectState,
    removeBoardRoom,
    setBattlemap,
    setFogOfWar,
    setDeploymentPreset,
    setDetectedBases,
    setBaseDetectionOptions,
    triggerPing,
    setHighlights,
    computeOcclusion,
    calibrateRigPose,
    applyStructuredLightScan,
    clearScannedMask,
    ingestMarkerObservations,
    manualOverrideMarker,
    checkLineOfSight,
    setClientRole,
    removeClientRole,
    getGlobalRigScale,
    setGlobalRigScale,
    onBoardRoomsChanged,
    getOcclusionMasks: (boardId) => ensureRuntime(boardId)?.occlusionMasks ?? null,
    getTrackedMarkers: (boardId) => ensureRuntime(boardId)?.tracker.snapshot() ?? [],
    getBoardState: (boardId) => ensureRuntime(boardId)?.boardState ?? {},
    flush: () => pendingWrite,
  };
}
