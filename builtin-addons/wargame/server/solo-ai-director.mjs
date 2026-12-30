// Reference Extension #2: Generic Solo / Co-op AI Tactical Director.
// Works 100% offline with a deterministic OPR/Skirmish decision tree, and optionally
// uses TT-Beamer's shared AI/TTS core for narrative commands and voice narration.
// Explicitly occlusion-aware: respects cameraBlindSpotMask + Ghost Memory so it flags
// uncertain occluded enemy targets instead of hallucinating through 3D ruins!

import {
  measureBoardDistance,
  unitToBoard,
} from "../../../src/app/lib/domain/platform-board.js";
import { evaluateCameraVisibilityAtPoint } from "../../../src/app/lib/domain/occlusion-geometry.js";

function stepTowards(from, to, maxDistInches, physicalSize) {
  const dist = measureBoardDistance(from, to, physicalSize, "in");
  if (!Number.isFinite(dist.inches) || dist.inches <= 0.01) return [...from];
  const travel = Math.min(dist.inches, maxDistInches);
  const ratio = travel / dist.inches;
  return [
    Math.min(0.97, Math.max(0.03, from[0] + (to[0] - from[0]) * ratio)),
    Math.min(0.97, Math.max(0.03, from[1] + (to[1] - from[1]) * ratio)),
  ];
}

export function planDeterministicSoloActivation({
  aiUnits = [],
  playerUnits = [],
  objectives = [],
  physicalSize = { width: 44, height: 30, unit: "in" },
  occlusionMasks = null,
  checkLoS = () => ({ clear: true, blockedBy: [] }),
} = {}) {
  const readyAi = aiUnits.filter(u => !u.activated && (u.woundsRemaining ?? 1) > 0);
  if (!readyAi.length) {
    return { done: true, actionType: "pass", summary: "All AI units have already activated this round." };
  }

  // Pick unactivated AI unit closest to an unheld objective or nearest player unit.
  const activeUnit = readyAi[0];
  const from = activeUnit.position ?? [0.5, 0.15];
  const moveIn = Number(activeUnit.moveIn) || 6;
  const rushIn = Number(activeUnit.rushIn) || (moveIn * 2);
  const maxWeaponRange = Math.max(0, ...(activeUnit.weapons ?? []).map(w => Number(w.rangeIn) || 0));
  const bestWeapon = (activeUnit.weapons ?? []).reduce((best, w) =>
    ((Number(w.rangeIn) || 0) > (Number(best?.rangeIn) || 0) ? w : best), null);

  // Evaluate player units including occlusion / Ghost Memory awareness.
  const evaluatedTargets = playerUnits
    .filter(p => (p.woundsRemaining ?? 1) > 0 && Array.isArray(p.position))
    .map(p => {
      const dist = measureBoardDistance(from, p.position, physicalSize, "in");
      const los = checkLoS(from, p.position);
      const camVis = evaluateCameraVisibilityAtPoint(p.position, occlusionMasks, { objectHeight: p.objectHeight ?? 1.2 });
      const occluded = p.trackingStatus === "occluded" || camVis.occluded;
      return { unit: p, distIn: dist.inches, los, camVis, occluded };
    })
    .sort((a, b) => a.distIn - b.distIn);

  const unheldObjectives = objectives
    .filter(o => o.owner !== "ai" && Array.isArray(o.position))
    .map(o => ({ obj: o, distIn: measureBoardDistance(from, o.position, physicalSize, "in").inches }))
    .sort((a, b) => a.distIn - b.distIn);

  const nearestTarget = evaluatedTargets[0] ?? null;
  const nearestObjective = unheldObjectives[0] ?? null;
  const occludedTargets = evaluatedTargets.filter(t => t.occluded);

  let order;
  // 1. Charge if enemy is within rush/charge range and melee-favorable or very close.
  if (nearestTarget && nearestTarget.distIn <= rushIn && (maxWeaponRange === 0 || nearestTarget.distIn <= moveIn + 2)) {
    const dest = stepTowards(from, nearestTarget.unit.position, Math.max(0.5, nearestTarget.distIn - 1), physicalSize);
    order = {
      actionType: "charge",
      unitId: activeUnit.id,
      unitName: activeUnit.name,
      from,
      to: dest,
      targetUnitId: nearestTarget.unit.id,
      targetUnitName: nearestTarget.unit.name,
      targetPosition: nearestTarget.unit.position,
      requiresConfirmation: nearestTarget.occluded,
      occlusionNote: nearestTarget.occluded
        ? `Target '${nearestTarget.unit.name}' is currently in a camera blind spot (Ghost Memory) — please confirm position before resolving charge.`
        : null,
      summary: `${activeUnit.name} CHARGES ${nearestTarget.unit.name} (${nearestTarget.distIn.toFixed(1)}").`,
    };
  }
  // 2. Advance & Shoot if an enemy is within Move + Weapon Range with clear 2D-LoS (or can move into LoS).
  else if (nearestTarget && maxWeaponRange > 0 && nearestTarget.distIn <= moveIn + maxWeaponRange) {
    const goal = nearestObjective && nearestObjective.distIn <= moveIn + 3 ? nearestObjective.obj.position : nearestTarget.unit.position;
    const dest = nearestTarget.distIn <= maxWeaponRange && nearestTarget.los.clear
      ? from
      : stepTowards(from, goal, moveIn, physicalSize);
    const postLos = checkLoS(dest, nearestTarget.unit.position);
    order = {
      actionType: postLos.clear ? "advance-and-shoot" : "rush",
      unitId: activeUnit.id,
      unitName: activeUnit.name,
      from,
      to: dest,
      weaponName: bestWeapon?.name ?? "Ranged Weapon",
      targetUnitId: nearestTarget.unit.id,
      targetUnitName: nearestTarget.unit.name,
      targetPosition: nearestTarget.unit.position,
      losClear: postLos.clear,
      blockedBy: postLos.blockedBy?.filter(b => b.blocks).map(b => b.name) ?? [],
      requiresConfirmation: nearestTarget.occluded || !postLos.clear,
      occlusionNote: nearestTarget.occluded
        ? `Target '${nearestTarget.unit.name}' is behind terrain in a camera blind spot — confirm visibility.`
        : (!postLos.clear ? `2D terrain footprint blocks direct LoS (${(postLos.blockedBy ?? []).map(b => b.name).join(", ")}); unit rushes toward cover/objective instead.` : null),
      summary: postLos.clear
        ? `${activeUnit.name} ADVANCES and SHOOTS ${nearestTarget.unit.name} with ${bestWeapon?.name ?? "weapons"} (${nearestTarget.distIn.toFixed(1)}").`
        : `${activeUnit.name} RUSHES toward ${nearestObjective?.obj.name ?? nearestTarget.unit.name} (LoS blocked by terrain).`,
    };
  }
  // 3. Rush toward nearest unheld objective (or enemy if no objectives).
  else {
    const goalPos = nearestObjective?.obj.position ?? nearestTarget?.unit.position ?? [0.5, 0.5];
    const goalName = nearestObjective?.obj.name ?? nearestTarget?.unit.name ?? "Center";
    const dest = stepTowards(from, goalPos, rushIn, physicalSize);
    order = {
      actionType: "rush",
      unitId: activeUnit.id,
      unitName: activeUnit.name,
      from,
      to: dest,
      targetPosition: goalPos,
      requiresConfirmation: false,
      occlusionNote: occludedTargets.length > 0
        ? `${occludedTargets.length} player unit(s) currently tracked via Ghost Memory behind 3D terrain.`
        : null,
      summary: `${activeUnit.name} RUSHES ${rushIn}" toward ${goalName}.`,
    };
  }

  return {
    done: false,
    ...order,
    occludedTargetCount: occludedTargets.length,
  };
}

export const soloAiDirectorExtension = {
  id: "solo-ai-director",
  name: "Generic Solo / Co-op AI Director",
  version: "1.0.0",
  category: "ai-opponent",
  builtin: true,
  description: "Offline occlusion-aware tactical AI engine (with optional LLM narrative + TTS narration) that projects movement paths, target rings, and HUD orders onto any tabletop.",
  actions: ["plan-activation", "clear-highlights"],

  async handleAction(action, payload, ctx) {
    if (action === "clear-highlights") {
      ctx.setHighlights([]);
      return { ok: true };
    }
    if (action !== "plan-activation") {
      throw new Error(`Unsupported action '${action}' for solo-ai-director.`);
    }
    const cfg = ctx.getPlatformConfig();
    const physicalSize = cfg?.physicalSize ?? { width: 44, height: 30, unit: "in" };
    const occlusionMasks = ctx.getOcclusionMasks();
    const state = ctx.getBoardState();

    // Allow passing units directly OR reading from imported rosters + tracked markers.
    const aiUnits = Array.isArray(payload.aiUnits) ? payload.aiUnits : (state.rosters?.["player-b"]?.units ?? []);
    const playerUnits = Array.isArray(payload.playerUnits) ? payload.playerUnits : (state.rosters?.["player-a"]?.units ?? []);
    const objectives = Array.isArray(payload.objectives) ? payload.objectives : [];

    const plan = planDeterministicSoloActivation({
      aiUnits,
      playerUnits,
      objectives,
      physicalSize,
      occlusionMasks,
      checkLoS: (a, b) => ctx.checkLineOfSight(a, b),
    });

    const highlights = [];
    if (!plan.done) {
      highlights.push({
        id: "solo-ai-unit",
        kind: "circle",
        center: plan.from,
        radius: 1.25,
        unit: "in",
        color: "#f43f5e",
        label: plan.unitName,
      });
      if (plan.to && Math.hypot(plan.to[0] - plan.from[0], plan.to[1] - plan.from[1]) > 0.005) {
        highlights.push({
          id: "solo-ai-move",
          kind: "arrow",
          from: plan.from,
          to: plan.to,
          color: "#f59e0b",
          label: plan.actionType.toUpperCase(),
        });
      }
      if (plan.targetPosition) {
        highlights.push({
          id: "solo-ai-target",
          kind: "ring",
          center: plan.targetPosition,
          radius: 1.5,
          unit: "in",
          color: plan.requiresConfirmation ? "#f59e0b" : "#ef4444",
          label: plan.requiresConfirmation ? "CONFIRM TARGET" : (plan.targetUnitName || "OBJECTIVE"),
        });
      }
      ctx.setHighlights(highlights);
      ctx.patchBoardState({
        missionText: plan.summary,
        lastAiOrder: plan,
      });
    }

    let narration = null;
    if (payload.speak === true && !plan.done) {
      narration = await ctx.speak(plan.summary);
    }

    return {
      ok: true,
      plan,
      highlights,
      ...(narration ? { narration } : {}),
    };
  },
};
