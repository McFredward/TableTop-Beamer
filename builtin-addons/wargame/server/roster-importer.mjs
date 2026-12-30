// Reference Extension #1: Generic Roster Importer (OPR Army Forge + NewRecruit/BattleScribe + Generic JSON).
// Demonstrates how game-specific list parsing lives completely outside the TT-Beamer core
// while driving generic stamps, ranges, templates, and boardState unit cards!

function parseNumericInches(raw, fallback = null) {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  const m = String(raw ?? "").match(/(\d+(?:\.\d+)?)\s*(?:"|in\b)?/i);
  return m ? Number(m[1]) : fallback;
}

function extractSpecialRuleParam(rules, name) {
  const target = name.toLowerCase();
  for (const r of rules ?? []) {
    const label = typeof r === "string" ? r : (r?.name || r?.label || "");
    const m = label.match(new RegExp(`^${target}(?:\\((\\d+)\\))?$`, "i"));
    if (m) {
      return Number(r?.rating ?? m[1] ?? 1);
    }
  }
  return null;
}

function hasRule(rules, name) {
  return extractSpecialRuleParam(rules, name) !== null;
}

// Parse One-Page-Rules Army Forge JSON export
export function parseOprArmyForge(data) {
  if (!data || typeof data !== "object" || !Array.isArray(data.units)) return null;
  const units = data.units.map((u, idx) => {
    const rules = Array.isArray(u.rules) ? u.rules : [];
    const fast = hasRule(rules, "Fast");
    const slow = hasRule(rules, "Slow");
    const moveIn = fast ? 8 : slow ? 4 : 6;
    const tough = extractSpecialRuleParam(rules, "Tough") ?? 1;
    const size = Math.max(1, Number(u.size) || 1);
    const maxWounds = size * tough;
    const weapons = [];
    for (const w of Array.isArray(u.loadout) ? u.loadout : (Array.isArray(u.weapons) ? u.weapons : [])) {
      const rangeIn = parseNumericInches(w.range, 0);
      const wRules = Array.isArray(w.specialRules) ? w.specialRules : [];
      const blast = extractSpecialRuleParam(wRules, "Blast");
      weapons.push({
        name: String(w.name || "Weapon").slice(0, 64),
        rangeIn: rangeIn || 0,
        attacks: Number(w.attacks) || 1,
        blast: blast ?? null,
        rules: wRules.map(r => (typeof r === "string" ? r : (r.rating ? `${r.name}(${r.rating})` : r.name))).filter(Boolean),
      });
    }
    const auras = [];
    if (hasRule(rules, "Ambush")) auras.push({ label: '9" Ambush', radiusIn: 9, color: "#f59e0b", dashed: true });
    if (hasRule(rules, "Scout")) auras.push({ label: '12" Scout', radiusIn: 12, color: "#22c55e", dashed: true });
    const caster = extractSpecialRuleParam(rules, "Caster");
    if (caster) auras.push({ label: '18" Spell Range', radiusIn: 18, color: "#a855f7", dashed: true });

    return {
      id: String(u.selectionId || u.id || `opr-u-${idx + 1}`).slice(0, 64),
      name: String(u.customName || u.name || `Unit ${idx + 1}`).slice(0, 64),
      models: size,
      moveIn,
      rushIn: moveIn * 2,
      quality: Number(u.quality) || 4,
      defense: Number(u.defense) || 4,
      maxWounds,
      woundsRemaining: maxWounds,
      activated: false,
      shaken: false,
      rules: rules.map(r => (typeof r === "string" ? r : (r.rating ? `${r.name}(${r.rating})` : r.name))).filter(Boolean),
      weapons,
      auras,
    };
  });
  return {
    system: "opr",
    rosterName: String(data.name || "OPR Army").slice(0, 80),
    points: Number(data.listPoints ?? data.points) || null,
    units,
  };
}

// Parse NewRecruit / BattleScribe JSON roster export (Warhammer 40k, AoS, Kill Team, Old World, etc.)
export function parseNewRecruitRoster(data) {
  const roster = data?.roster ?? data;
  if (!roster || !Array.isArray(roster.forces)) return null;
  const units = [];

  function collectProfiles(selection, outProfiles = []) {
    if (Array.isArray(selection.profiles)) outProfiles.push(...selection.profiles);
    for (const child of selection.selections ?? []) collectProfiles(child, outProfiles);
    return outProfiles;
  }

  for (const force of roster.forces) {
    for (const sel of force.selections ?? []) {
      if (sel.type !== "unit" && sel.type !== "model") continue;
      const profiles = collectProfiles(sel);
      const unitProfile = profiles.find(p => /unit|model|operative/i.test(p.typeName || ""));
      const getChar = (profile, regex) =>
        profile?.characteristics?.find(c => regex.test(c.name || ""))?.$text ??
        profile?.characteristics?.find(c => regex.test(c.name || ""))?.value ?? null;

      const moveIn = parseNumericInches(getChar(unitProfile, /^m(ove)?$/i), 6);
      const woundsPerModel = Math.max(1, parseNumericInches(getChar(unitProfile, /^w(ounds)?$/i), 1));
      const modelCount = Math.max(1, Number(sel.number) || 1);
      const weapons = [];
      const seenWeapons = new Set();
      for (const p of profiles) {
        if (!/weapon/i.test(p.typeName || "")) continue;
        const wName = String(p.name || "Weapon").slice(0, 64);
        if (seenWeapons.has(wName)) continue;
        seenWeapons.add(wName);
        const rangeText = getChar(p, /^range$/i);
        const rangeIn = /melee/i.test(String(rangeText || "")) ? 0 : (parseNumericInches(rangeText, 0) ?? 0);
        const keywords = String(getChar(p, /keyword|abilit|special/i) || "");
        const hasTorrent = /torrent|flamer/i.test(keywords);
        const hasBlast = /blast/i.test(keywords);
        weapons.push({
          name: wName,
          rangeIn,
          attacks: String(getChar(p, /^a(ttacks)?$/i) ?? "1"),
          blast: hasBlast ? 3 : null,
          cone: hasTorrent,
          rules: keywords ? keywords.split(",").map(s => s.trim()).filter(Boolean) : [],
        });
      }
      const abilityText = profiles
        .filter(p => /abilit/i.test(p.typeName || ""))
        .map(p => `${p.name}: ${getChar(p, /desc/i) || ""}`)
        .join(" ");
      const auras = [];
      if (/deep strike/i.test(abilityText)) auras.push({ label: '9" Deep Strike', radiusIn: 9, color: "#f59e0b", dashed: true });
      const auraMatch = abilityText.match(/within\s+(\d+)"/i);
      if (auraMatch) auras.push({ label: `${auraMatch[1]}" Aura`, radiusIn: Number(auraMatch[1]), color: "#38bdf8", dashed: true });

      units.push({
        id: String(sel.id || `nr-u-${units.length + 1}`).slice(0, 64),
        name: String(sel.customName || sel.name || `Unit ${units.length + 1}`).slice(0, 64),
        models: modelCount,
        moveIn,
        rushIn: moveIn + 6,
        maxWounds: modelCount * woundsPerModel,
        woundsRemaining: modelCount * woundsPerModel,
        activated: false,
        shaken: false,
        rules: [],
        weapons,
        auras,
      });
    }
  }
  return {
    system: String(roster.gameSystemName || "newrecruit").slice(0, 64),
    rosterName: String(roster.name || "Imported Roster").slice(0, 80),
    points: Number(roster.costs?.find(c => /pt|point/i.test(c.name || ""))?.value) || null,
    units,
  };
}

export function parseGenericRoster(data) {
  if (!data || typeof data !== "object") return null;
  if (Array.isArray(data.units) && data.units.some(u => Array.isArray(u.loadout) || u.quality !== undefined)) {
    return parseOprArmyForge(data);
  }
  if (data.roster?.forces || Array.isArray(data.forces)) {
    return parseNewRecruitRoster(data);
  }
  if (Array.isArray(data.units)) {
    return {
      system: String(data.system || "custom").slice(0, 48),
      rosterName: String(data.name || "Custom Roster").slice(0, 80),
      points: Number(data.points) || null,
      units: data.units.map((u, i) => ({
        id: String(u.id || `u-${i + 1}`).slice(0, 64),
        name: String(u.name || `Unit ${i + 1}`).slice(0, 64),
        models: Math.max(1, Number(u.models) || 1),
        moveIn: Number(u.moveIn) || 6,
        rushIn: Number(u.rushIn) || ((Number(u.moveIn) || 6) * 2),
        maxWounds: Math.max(1, Number(u.maxWounds) || 1),
        woundsRemaining: Math.max(0, Number(u.woundsRemaining ?? u.maxWounds) || 1),
        activated: Boolean(u.activated),
        shaken: Boolean(u.shaken),
        rules: Array.isArray(u.rules) ? u.rules.map(String) : [],
        weapons: Array.isArray(u.weapons) ? u.weapons : [],
        auras: Array.isArray(u.auras) ? u.auras : [],
      })),
    };
  }
  return null;
}

export const rosterImporterExtension = {
  id: "roster-importer",
  name: "Universal Roster Importer (OPR / NewRecruit / Custom)",
  version: "1.0.0",
  category: "wargame-companion",
  builtin: true,
  description: "Imports OPR Army Forge, NewRecruit/BattleScribe, or custom JSON unit rosters into synchronized unit cards with one-tap range & template projection.",
  actions: [
    "import-roster",
    "toggle-unit-flag",
    "adjust-wounds",
    "reset-activations",
    "project-unit-range",
  ],

  async handleAction(action, payload, ctx) {
    const state = ctx.getBoardState();
    const rosters = structuredClone(state.rosters ?? {});
    const role = String(payload.role || "player-a").slice(0, 32);

    if (action === "import-roster") {
      const parsed = parseGenericRoster(payload.data ?? payload);
      if (!parsed) throw new Error("Unrecognized roster JSON format. Provide OPR Army Forge, NewRecruit/BattleScribe, or custom { units: [...] } JSON.");
      rosters[role] = parsed;
      ctx.patchBoardState({ rosters });
      return { ok: true, role, roster: parsed };
    }

    const roster = rosters[role];
    if (!roster) throw new Error(`No roster loaded for role '${role}'.`);

    if (action === "reset-activations") {
      for (const u of roster.units) u.activated = false;
      ctx.patchBoardState({ rosters });
      return { ok: true, role, unitCount: roster.units.length };
    }

    const unit = roster.units.find(u => u.id === payload.unitId);
    if (!unit) throw new Error(`Unit '${payload.unitId}' not found in roster '${role}'.`);

    if (action === "toggle-unit-flag") {
      const flag = payload.flag === "shaken" ? "shaken" : "activated";
      unit[flag] = payload.value !== undefined ? Boolean(payload.value) : !unit[flag];
      ctx.patchBoardState({ rosters });
      return { ok: true, unit };
    }

    if (action === "adjust-wounds") {
      const delta = Number(payload.delta) || 0;
      unit.woundsRemaining = Math.min(unit.maxWounds, Math.max(0, unit.woundsRemaining + delta));
      ctx.patchBoardState({ rosters });
      return { ok: true, unit };
    }

    if (action === "project-unit-range") {
      const center = Array.isArray(payload.center) && payload.center.length === 2 ? payload.center : [0.5, 0.5];
      const mode = payload.mode || "move"; // "move" | "rush" | "weapon" | "aura"
      let stamp;
      if (mode === "weapon") {
        const weapon = unit.weapons.find(w => w.name === payload.weaponName) ?? unit.weapons[0];
        if (!weapon) throw new Error(`Unit '${unit.name}' has no weapons.`);
        if (weapon.cone) {
          stamp = ctx.spawnStamp({
            id: `unit-range-${role}-${unit.id}`,
            kind: "cone",
            center,
            length: weapon.rangeIn || 12,
            angleDeg: 45,
            rotationDeg: Number(payload.rotationDeg) || 0,
            unit: "in",
            color: "#fb923c",
            label: `${unit.name}: ${weapon.name} (${weapon.rangeIn}")`,
            ownerRole: role,
          });
        } else {
          stamp = ctx.spawnStamp({
            id: `unit-range-${role}-${unit.id}`,
            kind: "circle",
            center,
            radius: weapon.rangeIn || 12,
            unit: "in",
            color: "#ef4444",
            dashed: true,
            label: `${unit.name}: ${weapon.name} (${weapon.rangeIn}"${weapon.blast ? ` · Blast(${weapon.blast})` : ""})`,
            ownerRole: role,
          });
        }
      } else if (mode === "aura") {
        const aura = unit.auras[Number(payload.auraIndex) || 0] ?? { label: '6" Aura', radiusIn: 6, color: "#38bdf8", dashed: true };
        stamp = ctx.spawnStamp({
          id: `unit-range-${role}-${unit.id}`,
          kind: "circle",
          center,
          radius: aura.radiusIn,
          unit: "in",
          color: aura.color || "#38bdf8",
          dashed: aura.dashed !== false,
          label: `${unit.name}: ${aura.label}`,
          ownerRole: role,
        });
      } else {
        const dist = mode === "rush" ? unit.rushIn : unit.moveIn;
        stamp = ctx.spawnStamp({
          id: `unit-range-${role}-${unit.id}`,
          kind: "circle",
          center,
          radius: dist,
          unit: "in",
          color: mode === "rush" ? "#f59e0b" : "#38bdf8",
          dashed: true,
          label: `${unit.name}: ${mode === "rush" ? "Rush/Advance" : "Move"} ${dist}"`,
          ownerRole: role,
        });
      }
      return { ok: true, stamp };
    }

    throw new Error(`Unsupported action '${action}' for roster-importer.`);
  },
};
