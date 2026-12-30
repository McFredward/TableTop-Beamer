// Reusable Tabletop Kit Packages (Step 5).
// Exports and merges partial reusable building blocks (layers, layer presets,
// parametric objects, HUD layouts, marker bindings, state triggers, ambience)
// across ANY board without overwriting the target board's artwork or calibration.

import {
  generateParametricPolygon,
  normalizeBoardLayers,
  normalizePlatformConfig,
} from "../../../src/app/lib/domain/platform-board.js";
import { normalizeHudConfig, normalizeStateTrigger } from "../../../src/app/lib/domain/platform-hud.js";
import { normalizeMarkerBinding } from "../../../src/app/lib/domain/vision-platform.js";
import { normalizeShipAmbience } from "../../../src/app/lib/domain/ship-ambience.js";

export const KIT_PACKAGE_SCHEMA = "tt-beamer.kit-package.v1";

export function exportKitFromBoard(board, {
  name = null,
  description = "",
  include = {
    layers: true,
    objects: true,
    hud: true,
    markerBindings: true,
    stateTriggers: true,
    ambience: true,
  },
} = {}) {
  if (!board || typeof board !== "object") throw new Error("Board is required to export a kit.");
  const platform = normalizePlatformConfig(board.platform) ?? {};
  const kit = {
    schema: KIT_PACKAGE_SCHEMA,
    exportedAt: new Date().toISOString(),
    name: String(name || `${board.metadata?.name || board.boardId} Kit`).trim().slice(0, 80),
    description: String(description || "").trim().slice(0, 320),
    sourceBoardId: board.boardId || null,
    contents: {},
  };
  if (include.layers !== false && (platform.layers?.length || platform.layerPresets?.length)) {
    kit.contents.layers = platform.layers ?? [];
    kit.contents.layerPresets = platform.layerPresets ?? [];
    if (platform.activeLayerPresetId) kit.contents.activeLayerPresetId = platform.activeLayerPresetId;
  }
  if (include.objects !== false && Array.isArray(board.roomCatalog)) {
    const objects = board.roomCatalog.filter(r =>
      r?.meta?.projectionObject || r?.meta?.parametricShape || r?.meta?.elevation || r?.meta?.states?.length,
    );
    if (objects.length) kit.contents.roomTemplates = objects;
  }
  if (include.hud !== false && platform.hud) {
    kit.contents.hud = normalizeHudConfig(platform.hud);
    if (platform.initialBoardState) kit.contents.initialBoardState = platform.initialBoardState;
  }
  if (include.markerBindings !== false && platform.markerBindings?.length) {
    kit.contents.markerBindings = platform.markerBindings;
  }
  if (include.stateTriggers !== false && platform.stateTriggers?.length) {
    kit.contents.stateTriggers = platform.stateTriggers;
  }
  if (include.ambience !== false && board.shipAmbience) {
    kit.contents.shipAmbience = normalizeShipAmbience(board.shipAmbience);
  }
  return kit;
}

export function validateKitPackage(raw) {
  if (!raw || typeof raw !== "object" || raw.schema !== KIT_PACKAGE_SCHEMA) {
    return { valid: false, error: `Invalid kit schema (expected ${KIT_PACKAGE_SCHEMA}).` };
  }
  if (!raw.contents || typeof raw.contents !== "object") {
    return { valid: false, error: "Kit package is missing contents." };
  }
  return { valid: true };
}

// Merge a validated kit into a target board without touching imageSrc, physicalSize, or alignment profiles.
export function mergeKitIntoBoard(targetBoard, kit, { overwriteExistingIds = false } = {}) {
  const check = validateKitPackage(kit);
  if (!check.valid) throw new Error(check.error);

  const nextBoard = structuredClone(targetBoard);
  const currentPlatform = normalizePlatformConfig(nextBoard.platform) ?? {
    layers: [],
    layerPresets: [],
  };
  const physicalSize = currentPlatform.physicalSize ?? null;
  const c = kit.contents;
  const summary = {
    addedLayers: 0,
    addedPresets: 0,
    addedTemplates: 0,
    addedMarkerBindings: 0,
    addedTriggers: 0,
    hudUpdated: false,
    ambienceUpdated: false,
  };

  if (Array.isArray(c.layers) || Array.isArray(c.layerPresets)) {
    const incoming = normalizeBoardLayers(c.layers ?? [], c.layerPresets ?? []);
    const existingLayers = new Map((currentPlatform.layers ?? []).map(l => [l.id, l]));
    for (const layer of incoming.layers) {
      if (!existingLayers.has(layer.id) || overwriteExistingIds) {
        if (!existingLayers.has(layer.id)) summary.addedLayers++;
        existingLayers.set(layer.id, layer);
      }
    }
    const existingPresets = new Map((currentPlatform.layerPresets ?? []).map(p => [p.id, p]));
    for (const preset of incoming.layerPresets) {
      if (!existingPresets.has(preset.id) || overwriteExistingIds) {
        if (!existingPresets.has(preset.id)) summary.addedPresets++;
        existingPresets.set(preset.id, preset);
      }
    }
    currentPlatform.layers = [...existingLayers.values()];
    currentPlatform.layerPresets = [...existingPresets.values()];
    if (c.activeLayerPresetId && !currentPlatform.activeLayerPresetId) {
      currentPlatform.activeLayerPresetId = c.activeLayerPresetId;
    }
  }

  if (Array.isArray(c.roomTemplates)) {
    const rooms = Array.isArray(nextBoard.roomCatalog) ? [...nextBoard.roomCatalog] : [];
    const byId = new Map(rooms.map((r, i) => [r.id, i]));
    for (const tpl of c.roomTemplates) {
      if (!tpl?.id) continue;
      const cloned = structuredClone(tpl);
      // Re-generate polygon to match the target board's physicalSize if it is parametric!
      const parametric = cloned.meta?.parametricShape ?? cloned.meta?.projectionObject?.parametric;
      if (parametric && physicalSize) {
        const center = cloned.meta?.projectionObject?.placement?.center ?? [0.5, 0.5];
        const poly = generateParametricPolygon(parametric, center, physicalSize, cloned.meta?.projectionObject?.placement?.rotationDeg ?? 0);
        if (poly.length >= 3) cloned.polygon = poly;
      }
      if (byId.has(cloned.id)) {
        if (overwriteExistingIds) rooms[byId.get(cloned.id)] = cloned;
      } else {
        rooms.push(cloned);
        byId.set(cloned.id, rooms.length - 1);
        summary.addedTemplates++;
      }
    }
    nextBoard.roomCatalog = rooms;
  }

  if (c.hud) {
    currentPlatform.hud = normalizeHudConfig(c.hud);
    summary.hudUpdated = true;
  }
  if (c.initialBoardState && typeof c.initialBoardState === "object") {
    currentPlatform.initialBoardState = {
      ...(currentPlatform.initialBoardState ?? {}),
      ...c.initialBoardState,
    };
  }

  if (Array.isArray(c.markerBindings)) {
    const existing = new Map((currentPlatform.markerBindings ?? []).map(m => [m.markerId, m]));
    for (let i = 0; i < c.markerBindings.length; i++) {
      const b = normalizeMarkerBinding(c.markerBindings[i], i);
      if (!b) continue;
      if (!existing.has(b.markerId) || overwriteExistingIds) {
        if (!existing.has(b.markerId)) summary.addedMarkerBindings++;
        existing.set(b.markerId, b);
      }
    }
    currentPlatform.markerBindings = [...existing.values()];
  }

  if (Array.isArray(c.stateTriggers)) {
    const existing = new Map((currentPlatform.stateTriggers ?? []).map(t => [t.id, t]));
    for (let i = 0; i < c.stateTriggers.length; i++) {
      const t = normalizeStateTrigger(c.stateTriggers[i], i);
      if (!t) continue;
      if (!existing.has(t.id) || overwriteExistingIds) {
        if (!existing.has(t.id)) summary.addedTriggers++;
        existing.set(t.id, t);
      }
    }
    currentPlatform.stateTriggers = [...existing.values()];
  }

  if (c.shipAmbience) {
    nextBoard.shipAmbience = normalizeShipAmbience(c.shipAmbience);
    summary.ambienceUpdated = true;
  }

  nextBoard.platform = normalizePlatformConfig(currentPlatform);
  return { board: nextBoard, summary };
}

// Built-in generic starter kits users can drop onto ANY board (no game rules hardcoded into core!).
export const BUILTIN_KITS = Object.freeze({
  "tactical-battlefield": Object.freeze({
    schema: KIT_PACKAGE_SCHEMA,
    name: "Tactical Battlefield Starter Kit",
    description: "Generic deployment zones, 3\"/6\"/9\" marker bindings, 3-state objective templates, and Match HUD for any miniature wargame.",
    contents: {
      layers: [
        { id: "deployment", name: "Deployment Zones", visibleOnProjector: true, visibleOnDashboard: true, renderPlane: "floor", color: "#38bdf8" },
        { id: "terrain", name: "Terrain Footprints", visibleOnProjector: true, visibleOnDashboard: true, renderPlane: "floor", color: "#f59e0b" },
        { id: "objectives", name: "Objectives", visibleOnProjector: true, visibleOnDashboard: true, renderPlane: "floor", color: "#22c55e" },
        { id: "tactical-fx", name: "Tactical & Roof Overlays", visibleOnProjector: true, visibleOnDashboard: true, renderPlane: "surface", color: "#ef4444" },
      ],
      layerPresets: [
        { id: "setup", name: "Deployment & Setup", visibleLayerIds: ["deployment", "terrain", "objectives"] },
        { id: "battle", name: "Active Battle", visibleLayerIds: ["terrain", "objectives", "tactical-fx"] },
        { id: "clean", name: "Minimal Table", visibleLayerIds: ["objectives", "tactical-fx"] },
      ],
      activeLayerPresetId: "setup",
      roomTemplates: [
        {
          id: "deploy-north",
          name: "Deployment Zone A",
          polygon: [[0, 0], [1, 0], [1, 0.27], [0, 0.27]],
          meta: { schema: "tt-beamer.room.v2", spawnShape: "custom", layerId: "deployment" },
        },
        {
          id: "deploy-south",
          name: "Deployment Zone B",
          polygon: [[0, 0.73], [1, 0.73], [1, 1], [0, 1]],
          meta: { schema: "tt-beamer.room.v2", spawnShape: "custom", layerId: "deployment" },
        },
        {
          id: "obj-center",
          name: "Center Objective",
          polygon: [[0.46, 0.44], [0.54, 0.44], [0.54, 0.56], [0.46, 0.56]],
          meta: {
            schema: "tt-beamer.room.v2",
            spawnShape: "custom",
            layerId: "objectives",
            parametricShape: { kind: "ring", innerRadius: 0.79, outerRadius: 3.79, unit: "in", label: "OBJ C", color: "#94a3b8" },
            states: [
              { id: "neutral", label: "Neutral", color: "#94a3b8", fillOpacity: 0.14 },
              { id: "player-a", label: "Player A", color: "#38bdf8", fillOpacity: 0.22 },
              { id: "player-b", label: "Player B", color: "#f43f5e", fillOpacity: 0.22 },
              { id: "contested", label: "Contested", color: "#f59e0b", fillOpacity: 0.24 },
            ],
            activeStateId: "neutral",
          },
        },
      ],
      markerBindings: [
        { id: "corner-tl", markerId: 0, mode: "scale-corner", corner: "tl", label: "Mat Corner TL" },
        { id: "corner-tr", markerId: 1, mode: "scale-corner", corner: "tr", label: "Mat Corner TR" },
        { id: "corner-br", markerId: 2, mode: "scale-corner", corner: "br", label: "Mat Corner BR" },
        { id: "corner-bl", markerId: 3, mode: "scale-corner", corner: "bl", label: "Mat Corner BL" },
        {
          id: "screen-9in-chip",
          markerId: 10,
          mode: "spawn-stamp",
          label: '9" Reserve Screen Chip',
          stampTemplate: { kind: "circle", radius: 9, unit: "in", color: "#f59e0b", dashed: true, label: '9" SCREEN' },
        },
        {
          id: "range-dial-chip",
          markerId: 11,
          mode: "spawn-stamp",
          label: "Rotating Range Dial Chip",
          stampTemplate: { kind: "circle", radius: 6, unit: "in", color: "#38bdf8", dashed: true, label: '6" MOVE' },
          rotationPresets: [
            { label: '6" MOVE', radius: 6, color: "#38bdf8" },
            { label: '12" SHORT', radius: 12, color: "#22c55e" },
            { label: '18" MID', radius: 18, color: "#f59e0b" },
            { label: '24" LONG', radius: 24, color: "#ef4444" },
          ],
        },
        {
          id: "smoke-chip",
          markerId: 12,
          mode: "spawn-stamp",
          label: "Smoke / Obscure Chip",
          stampTemplate: { kind: "circle", radius: 3, unit: "in", color: "#94a3b8", fillOpacity: 0.35, label: "SMOKE", renderPlane: "surface" },
        },
      ],
    },
  }),
  "rpg-encounter": Object.freeze({
    schema: KIT_PACKAGE_SCHEMA,
    name: "RPG Encounter & Fog-of-War Kit",
    description: "GM-only Fog of War layer, spell aura/cone ArUco chips, and encounter tracker HUD.",
    contents: {
      layers: [
        { id: "map", name: "Map Features", visibleOnProjector: true, visibleOnDashboard: true, renderPlane: "floor", color: "#38bdf8" },
        { id: "gm-secrets", name: "GM Traps & Hidden Notes", visibleOnProjector: false, visibleOnDashboard: true, renderPlane: "overlay", color: "#a855f7", roles: ["gm"] },
        { id: "fog-of-war", name: "Fog of War", visibleOnProjector: true, visibleOnDashboard: true, renderPlane: "overlay", color: "#020617" },
      ],
      layerPresets: [
        { id: "hidden", name: "Fog Active", visibleLayerIds: ["map", "fog-of-war"] },
        { id: "revealed", name: "Full Reveal", visibleLayerIds: ["map"] },
      ],
      activeLayerPresetId: "hidden",
      markerBindings: [
        {
          id: "torch-chip",
          markerId: 20,
          mode: "spawn-stamp",
          label: "Torch / Light Radius",
          stampTemplate: { kind: "circle", radius: 4, unit: "in", color: "#f59e0b", fillOpacity: 0.22, label: "LIGHT 20ft" },
        },
        {
          id: "cone-spell-chip",
          markerId: 21,
          mode: "spawn-stamp",
          label: "Cone Spell Template",
          stampTemplate: { kind: "cone", length: 3, angleDeg: 53, unit: "in", color: "#ef4444", fillOpacity: 0.28, label: "CONE 15ft" },
        },
      ],
    },
  }),
});
