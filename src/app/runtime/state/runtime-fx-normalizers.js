// inside/outside/room FX profile normalizer module.
//
// Owns the normalize/create/get/set helpers for FX profiles across
// the three scopes (inside, outside, room). All cross-dependencies
// (BOARDS, state, asset-ref normalizers, clamp helpers) are injected
// via ctx.
(() => {
  let ctx = null;
  const codedColorDefaults = { "mechanical-docking": "#79caff", "warning-beacons": "#ff382d",
    "console-lighting": "#ff982e", "generator-status": "#7edcff", "generator-standby": "#ff8240" };

  function init(dependencies) {
    ctx = dependencies;
  }

  // Shared sound-asset-ref normalizer used by all three
  // animation definition normalizers. Accepts an explicit path from
  // ALL_SOUND_ASSET_PATHS, the sentinel "none" (SOUND_MAPPING_NONE),
  // or falls back to "none" for empty/unknown input. Default per
  // user request: animations start with no sound.
  function normalizeSoundAssetRef(value) {
    const sentinelNone = ctx?.SOUND_MAPPING_NONE ?? "none";
    const allPaths = Array.isArray(ctx?.ALL_SOUND_ASSET_PATHS) ? ctx.ALL_SOUND_ASSET_PATHS : [];
    if (value == null || value === "" || value === sentinelNone) {
      return sentinelNone;
    }
    const trimmed = String(value).trim();
    if (trimmed === sentinelNone || !trimmed) {
      return sentinelNone;
    }
    if (allPaths.includes(trimmed)) return trimmed;
    // Allow user-uploaded sound files in /resources/sounds/.
    // Accept any path under that folder with a known audio extension —
    // the server's upload endpoint only writes files matching this
    // pattern, so accepting them here closes the round-trip.
    if (/^\/resources\/sounds\/.+\.(mp3|wav|ogg|m4a)$/i.test(trimmed)) {
      return trimmed;
    }
    if (/^\/extensions\/[a-z0-9][a-z0-9-]{0,63}\/[^\s\\\0]+\.(mp3|wav|ogg|m4a)$/i.test(trimmed) && !trimmed.includes("..")) {
      return trimmed;
    }
    return sentinelNone;
  }

  // Phase 58: per-animation playback mode.
  // Valid modes: loop (default, legacy behavior),
  // play-once-disappear, play-then-freeze, boomerang.
  // Backwards-compat: if neither playbackMode nor loopUntilStopped is
  // present, default = "loop" (preserves existing behavior). If
  // loopUntilStopped === false (legacy explicit non-loop), infer
  // play-once-disappear so the operator's intent is preserved.
  const VALID_PLAYBACK_MODES = new Set([
    "loop",
    "play-once-disappear",
    "play-then-freeze",
    "boomerang",
  ]);
  const VALID_ON_RETRIGGER = new Set([
    "instant-disappear",
    "reverse-then-freeze-first",
    "reverse-then-disappear",
  ]);
  // Phase 58 Wave 2.5: per-animation direction. Independent of
  // playbackMode — applies as the INITIAL direction. Loop+reverse
  // = reverse-loop. Boomerang+reverse = start reverse, alternate.
  const VALID_PLAYBACK_DIRECTION = new Set(["forward", "reverse"]);
  function normalizePlaybackDirection(definition) {
    const raw = definition?.playbackDirection;
    if (typeof raw === "string" && VALID_PLAYBACK_DIRECTION.has(raw)) return raw;
    return "forward";
  }
  function normalizePlaybackMode(definition) {
    const raw = definition?.playbackMode;
    if (typeof raw === "string" && VALID_PLAYBACK_MODES.has(raw)) return raw;
    if (raw != null) return "loop";
    if (Object.prototype.hasOwnProperty.call(definition || {}, "loopUntilStopped")
        && definition.loopUntilStopped === false) {
      return "play-once-disappear";
    }
    return "loop";
  }
  function normalizeOnRetrigger(definition) {
    const raw = definition?.onRetrigger;
    if (typeof raw === "string" && VALID_ON_RETRIGGER.has(raw)) return raw;
    return "instant-disappear";
  }

  // Accept a design-system icon key if it exists in
  // ICON_DEFS (loaded by icons.js), otherwise return null. null is
  // the "no user override" sentinel — resolveAnimationIcon falls back
  // to its heuristic (coded-effect type / name keywords) in that case.
  // If icons.js hasn't loaded yet (server-side snapshot parse, boot
  // ordering quirks) we just round-trip whatever string came in, so
  // we never lose the field; a later re-normalize with icons loaded
  // will validate it.
  function normalizeIconKey(value) {
    if (value == null) return null;
    const trimmed = String(value).trim();
    if (!trimmed) return null;
    const defs = window.TT_BEAMER_UI_ICONS?.ICON_DEFS;
    if (!defs) return trimmed;
    return Object.prototype.hasOwnProperty.call(defs, trimmed) ? trimmed : null;
  }

  // Phase 58-w3.8p — SHARED coded-effect per-definition fields. The
  // coded catalog is now unified across room/inside/outside (every
  // effect is selectable in every scope), so the colour / heat-source /
  // city-workers options that used to live only on room definitions
  // must SURVIVE normalization for inside + outside too — otherwise
  // this normalizer's explicit-allowlist rebuild (the "Phase 50 mask
  // trap": each scope returns a brand-new object, so any field not
  // re-listed is silently dropped on every getProfile / setProfile /
  // live-sync pass) would strip the operator's colour / worker edits.
  // Defaults reproduce each effect's standalone look, so non-coded
  // (gif/mp4) and overlay (hull-flicker/intruder-alert/power-outage)
  // definitions are unaffected — they ignore these fields at render.
  function clampNumber(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  }
  function normalizeCodedEffectFields(definition, rawAssetRef = "") {
    const ref = String(rawAssetRef || "").trim().toLowerCase();
    const defaultColor = codedColorDefaults[ref] ?? "#ff0000";
    return {
      colorHex: typeof definition?.colorHex === "string" && /^#[0-9a-f]{6}$/i.test(definition.colorHex)
        ? definition.colorHex
        : defaultColor,
      inactiveColorAnimationId: typeof definition?.inactiveColorAnimationId === "string" &&
        definition.inactiveColorAnimationId.trim().length > 0 && definition.inactiveColorAnimationId.trim().length <= 80
        ? definition.inactiveColorAnimationId.trim()
        : null,
      inactiveColorHex: typeof definition?.inactiveColorHex === "string" && /^#[0-9a-f]{6}$/i.test(definition.inactiveColorHex)
        ? definition.inactiveColorHex
        : "#ff2620",
      inactiveColorTransitionMs: Math.round(clampNumber(definition?.inactiveColorTransitionMs, 0, 10000, 0)),
      breaksSolidColor: Boolean(definition?.breaksSolidColor),
      heatShowSource: definition?.heatShowSource !== false,
      heatSyncNearestSource: Boolean(definition?.heatSyncNearestSource),
      workerStyle: definition?.workerStyle === "lit" || definition?.workerStyle === "dark"
        ? definition.workerStyle
        : (ref === "city-workers-lit" ? "lit" : "dark"),
      workerCount: clampNumber(
        definition?.workerCount,
        1, 24,
        clampNumber(4.5 * clampNumber(definition?.intensity, 0.2, 1.5, 0.8), 1, 24, 4),
      ),
      workerGroups: ["off", "rare", "normal", "frequent"].includes(definition?.workerGroups)
        ? definition.workerGroups
        : "normal",
      workerLanternShare: clampNumber(definition?.workerLanternShare, 0, 100, 30),
      workerTrails: definition?.workerTrails !== false,
      // Phase 58-w3.8s: "Größe der Bewohner" figure-size multiplier
      // (0.5–2.0, default 1.0 = historical size).
      workerSize: clampNumber(definition?.workerSize, 0.5, 2, 1),
      // Phase 58-w3.9l: "Gehbewegung" walk-sway amount (0–150 % of the
      // original gait-swing amplitude). Default 55 — the operator found the
      // prior look "schwingt zu viel"; an omitted/legacy field therefore
      // normalizes to the calmer 55 % (NOT byte-identical to the old walk),
      // so existing definitions get the calmer gait while staying dialable.
      workerSwayAmount: clampNumber(definition?.workerSwayAmount, 0, 150, 55),
      // Phase 58-w3.8w: clothing-brightness multiplier (0.3–2.0, default
      // 1.0 = current coat luminance), snow-trail intensity (0–100,
      // default 100 = current peak alpha), and center-exclusion toggle +
      // radius (0–60% of region radius, default 25). All default to the
      // historical look.
      workerClothingBrightness: clampNumber(definition?.workerClothingBrightness, 0.3, 2, 1),
      // Phase 58-w3.9b: max raised 100 → 300 so trails can read much
      // stronger; default 100 unchanged.
      workerTrailIntensity: clampNumber(definition?.workerTrailIntensity, 0, 300, 100),
      workerCenterExclusion: definition?.workerCenterExclusion === true,
      workerCenterExclusionRadius: clampNumber(definition?.workerCenterExclusionRadius, 0, 60, 25),
      // Phase 58-w3.9b: exclusion-zone centre offset (−50..+50% of the
      // region half-extent, default 0 = centroid) + visible-ring toggle
      // (default true = the current trampled-ring look). All default to
      // the historical render.
      workerExclusionOffsetX: clampNumber(definition?.workerExclusionOffsetX, -50, 50, 0),
      workerExclusionOffsetY: clampNumber(definition?.workerExclusionOffsetY, -50, 50, 0),
      workerExclusionRingVisible: definition?.workerExclusionRingVisible !== false,
      // Phase 58-w3.8x: optional irregular (seeded) heat pulse, default off.
      heatIrregularPulse: definition?.heatIrregularPulse === true,
      // Phase 58-w3.9m: coded snow — "Dichte" (0–100, default 55),
      // "Geschwindigkeit" (0–100, default 50) and "Sturm" (bool, default off).
      // Defaults approximate the calm snow.mp4 density / fall rate.
      snowDensity: clampNumber(definition?.snowDensity, 0, 100, 55),
      snowSpeed: clampNumber(definition?.snowSpeed, 0, 100, 50),
      snowStorm: definition?.snowStorm === true,
      // Phase 58-w3.9s: mean flake size (0–100, default 50).
      snowFlakeSize: clampNumber(definition?.snowFlakeSize, 0, 100, 50),
      // Phase 58-w3.9h: optional fade-in/fade-out. Per-definition, shared
      // across room/inside/outside (this helper is spread into all three
      // normalizers) and across asset types (mp4/gif/coded). fadeEnabled
      // default false ⇒ byte-identical legacy (abrupt) start/stop;
      // fadeDurationMs clamps to 100..5000 (default 800). A whole-animation
      // opacity ramp applied at render (see runtime-animation-fade.js) and a
      // deferred, wedge-safe fade-out stop (see runtime-lifecycle-stop-pipeline).
      fadeEnabled: definition?.fadeEnabled === true,
      fadeDurationMs: clampNumber(definition?.fadeDurationMs, 100, 5000, 800),
    };
  }

  // ========= INSIDE =========

  function normalizeInsideAssetType(value) {
    return ctx.OUTSIDE_ANIMATION_ASSET_TYPES.includes(value) ? value : "coded";
  }

  function normalizeInsideAnimationId(value, fallback = "hull-flicker") {
    const trimmed = String(value || "").trim();
    return trimmed || fallback;
  }

  function normalizeCameraTrigger(binding) {
    if (binding?.kind === "projection-object-move") {
      const roomIds = Array.isArray(binding.roomIds)
        ? [...new Set(binding.roomIds.map(id => String(id || "").trim()).filter(id => id && id.length <= 80))].slice(0, 64)
        : [];
      const minMoveDistance = Number.isFinite(binding.minMoveDistance)
        ? Math.max(0.005, Math.min(1, binding.minMoveDistance))
        : 0.08;
      return {
        kind: "projection-object-move",
        minMoveDistance,
        ...(roomIds.length && { roomIds }),
        ...(binding.dockChangeOnly === true && { dockChangeOnly: true }),
      };
    }
    const modelId = typeof binding?.modelId === "string" ? binding.modelId.trim() : "";
    const className = typeof binding?.className === "string" ? binding.className.trim() : "";
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(modelId) || !className || className.length > 80) return null;
    const minConfidence = Number.isFinite(binding.minConfidence) ? Math.max(0.25, Math.min(1, binding.minConfidence)) : 0.62;
    const verificationOpacity = Number.isFinite(binding.verificationOpacity)
      ? Math.max(0.1, Math.min(1, binding.verificationOpacity)) : null;
    const rawClear = typeof binding.clearClassName === "string" ? binding.clearClassName.trim() : "";
    const clearClassName = rawClear && rawClear !== className && rawClear.length <= 80 ? rawClear : null;
    const slotEntries = binding.slotClusters && typeof binding.slotClusters === "object" && !Array.isArray(binding.slotClusters)
      ? Object.entries(binding.slotClusters)
        .map(([slot, cluster]) => [String(slot || "").trim(), String(cluster || "").trim()])
        .filter(([slot, cluster]) => slot && cluster && slot.length <= 80 && cluster.length <= 80)
        .slice(0, 32)
      : [];
    const slotClusters = slotEntries.length ? Object.fromEntries(slotEntries) : null;
    const roomIds = Array.isArray(binding.roomIds)
      ? [...new Set(binding.roomIds.map(id => String(id || "").trim()).filter(id => id && id.length <= 80))].slice(0, 64)
      : [];
    return { modelId, className, minConfidence, verificationOpacity,
      ...(binding.soundRule === "count-increase" && { soundRule: binding.soundRule }),
      ...(clearClassName && { clearClassName }),
      ...(slotClusters && { slotClusters }),
      ...(roomIds.length && { roomIds }) };
  }

  function cameraEventFields(definition) {
    return Array.isArray(definition?.cameraEvent?.conditions)
      ? { cameraEvent: structuredClone(definition.cameraEvent) }
      : {};
  }

  function backgroundSoundFields(definition) {
    const config = {};
    for (const key of ["backgroundSoundAssetRef", "escalationSoundAssetRef"]) {
      if (definition?.[key] !== undefined) config[key] = normalizeSoundAssetRef(definition[key]);
    }
    for (const key of ["backgroundSoundVolume", "escalationSoundVolume"]) {
      if (Number.isFinite(definition?.[key])) config[key] = Math.min(1, Math.max(0, definition[key]));
    }
    if (Number.isFinite(definition?.escalationSoundCount)) {
      config.escalationSoundCount = Math.min(100, Math.max(2, Math.round(definition.escalationSoundCount)));
    }
    return config;
  }

  function normalizeInsideAnimationDefinition(definition, fallbackIndex = 0) {
    const fallbackDefaults = ctx.createDefaultInsideAnimationDefinitions()[0] ?? {
      id: `inside-${fallbackIndex + 1}`,
      name: `Inside Animation ${fallbackIndex + 1}`,
      assetType: "coded",
      assetRef: "hull-flicker",
      intensity: 1,
      speed: 1,
    };
    const id = normalizeInsideAnimationId(definition?.id, fallbackDefaults.id);
    const name = String(definition?.name || "").trim() || fallbackDefaults.name;
    const assetType = normalizeInsideAssetType(definition?.assetType);
    const rawAssetRef = String(definition?.assetRef || "").trim();
    const fallbackAssetRef = assetType === "coded" ? id : "";
    const assetRef = ctx.normalizeInsideAssetRefForType(assetType, rawAssetRef, fallbackAssetRef);
    // Phase 58 Wave 3.8n: per-definition transform for mp4/gif inside
    // animations — same fields + clamps as normalizeRoomAnimationDefinition
    // so the editor Transform card, live-editor sliders and render path
    // are 1:1 with rooms. Defaults preserve the pre-transform behaviour
    // (stretch to the inside area, no rotation / scale / offset).
    const clamp = (value, min, max, fallback) => {
      const n = Number(value);
      if (!Number.isFinite(n)) return fallback;
      return Math.max(min, Math.min(max, n));
    };
    return {
      id,
      name,
      assetType,
      assetRef,
      ...(definition?.cameraTrigger ? { cameraTrigger: normalizeCameraTrigger(definition.cameraTrigger) } : {}),
      ...cameraEventFields(definition),
      ...(definition?.sequence && typeof definition.sequence === "object" && {
        sequence: structuredClone(definition.sequence),
      }),
      intensity: ctx.clampOutsideIntensity(definition?.intensity),
      speed: ctx.clampOutsideSpeed(definition?.speed),
      ...(assetType === "coded" && Number.isInteger(definition?.manualDurationMs) && definition.manualDurationMs > 0 && {
        manualDurationMs: Math.max(1000, Math.min(60000, definition.manualDurationMs)),
      }),
      loopUntilStopped: Boolean(definition?.loopUntilStopped ?? definition?.hold),
      // Phase 58 Wave 3.8n: transform (mp4/gif only; harmless no-ops for
      // coded inside effects).
      rotationDeg: clamp(definition?.rotationDeg, -360, 360, 0),
      stretchToPolygon: definition?.stretchToPolygon !== false,
      widthScale: clamp(definition?.widthScale, 0.05, 10, 1),
      heightScale: clamp(definition?.heightScale, 0.05, 10, 1),
      offsetXScale: clamp(definition?.offsetXScale, -2, 2, 0),
      offsetYScale: clamp(definition?.offsetYScale, -2, 2, 0),
      // Phase 58-w3.8p — unified coded-effect catalog: inside can now
      // host any coded effect, so preserve the colour / heat / city-
      // workers options (no-ops for overlay + gif/mp4 inside defs).
      ...normalizeCodedEffectFields(definition, rawAssetRef),
      // Phase 58: per-animation playback mode + on-retrigger sub-option.
      // See 58-CONTEXT.md for the state machine and decisions.
      playbackMode: normalizePlaybackMode(definition),
      onRetrigger: normalizeOnRetrigger(definition),
      playbackDirection: normalizePlaybackDirection(definition),
      // Per-definition sound selector. Default = none.
      soundAssetRef: normalizeSoundAssetRef(definition?.soundAssetRef),
      ...backgroundSoundFields(definition),
      soundLoop: definition?.soundLoop !== false,
      // User-assigned icon key from the design-system set.
      // Empty string / missing → null so resolveAnimationIcon falls back
      // to its heuristic (coded-effect type / name keywords).
      icon: normalizeIconKey(definition?.icon),
    };
  }

  function normalizeInsideAnimationDefinitions(definitions, { allowEmpty = false } = {}) {
    // allowEmpty=true: caller passed an explicit array (possibly
    // empty) and wants the result respected verbatim. Used for
    // newly-imported boards which start with no animations so the
    // user can populate them via "copy from board".
    const isExplicitArray = Array.isArray(definitions);
    const incoming = isExplicitArray ? definitions : [];
    const normalized = incoming
      .map((entry, index) => normalizeInsideAnimationDefinition(entry, index))
      .filter((entry) => entry && typeof entry === "object");
    const uniqueById = [];
    const seen = new Set();
    for (const entry of normalized) {
      if (seen.has(entry.id)) {
        continue;
      }
      seen.add(entry.id);
      uniqueById.push(entry);
    }
    if (uniqueById.length > 0 || (allowEmpty && isExplicitArray)) {
      return uniqueById;
    }
    return ctx.createDefaultInsideAnimationDefinitions().map((entry, index) => normalizeInsideAnimationDefinition(entry, index));
  }

  function normalizeInsideFxProfile(profile) {
    const legacyProfile = profile && typeof profile === "object" ? profile : {};
    const rawAnimations = legacyProfile?.animations ?? legacyProfile?.insideAnimations;
    const animations = normalizeInsideAnimationDefinitions(rawAnimations, {
      allowEmpty: Array.isArray(rawAnimations),
    });
    if (animations.length === 0) {
      // Empty animations on purpose (new board). Return a profile
      // shape that downstream renderers can read without crashing —
      // selected ids/refs are blank, gating booleans default to off.
      return {
        selectedAnimationId: "",
        animations,
        intensity: 1,
        speed: 1,
        assetType: "coded",
        assetRef: "",
        loopUntilStopped: false,
      };
    }
    const preferredId = normalizeInsideAnimationId(
      legacyProfile?.selectedAnimationId ?? legacyProfile?.selectedInsideAnimationId,
      animations[0]?.id ?? "hull-flicker",
    );
    const selectedAnimation = animations.find((entry) => entry.id === preferredId) ?? animations[0];
    return {
      selectedAnimationId: selectedAnimation.id,
      animations,
      intensity: selectedAnimation.intensity,
      speed: selectedAnimation.speed,
      assetType: selectedAnimation.assetType,
      assetRef: selectedAnimation.assetRef,
      loopUntilStopped: Boolean(selectedAnimation.loopUntilStopped),
    };
  }

  function createDefaultInsideFxByBoard() {
    return Object.fromEntries(
      ctx.getBoards().map((board) => [board.id, normalizeInsideFxProfile({ animations: ctx.createDefaultInsideAnimationDefinitions() })]),
    );
  }

  function getInsideFxProfile(boardId = ctx.state.boardId) {
    return normalizeInsideFxProfile(ctx.state.insideFxByBoard?.[boardId]);
  }

  function setInsideFxProfile(boardId, profile) {
    ctx.state.insideFxByBoard[boardId] = normalizeInsideFxProfile(profile);
  }

  function getSelectedInsideAnimationDefinition(boardId = ctx.state.boardId) {
    const profile = getInsideFxProfile(boardId);
    const selectedId = normalizeInsideAnimationId(profile.selectedAnimationId, profile.animations[0]?.id);
    return profile.animations.find((entry) => entry.id === selectedId) ?? profile.animations[0] ?? null;
  }

  function createInsideAnimationDefinition(name, existingDefinitions = [], initialValues = null) {
    const baseName = String(name || "").trim() || "Inside Animation";
    const slug = baseName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "inside-animation";
    let candidateId = slug;
    const existingIds = new Set(existingDefinitions.map((entry) => String(entry.id || "").trim()));
    let suffix = 2;
    while (existingIds.has(candidateId)) {
      candidateId = `${slug}-${suffix}`;
      suffix += 1;
    }
    // Seed the new definition with the user's current
    // editor-panel values when provided, so "Create" captures what
    // the user has already been configuring instead of forcing a
    // follow-up edit step.
    const seeded = initialValues && typeof initialValues === "object" ? initialValues : {};
    return normalizeInsideAnimationDefinition({
      id: candidateId,
      name: baseName,
      assetType: seeded.assetType ?? "coded",
      assetRef: seeded.assetRef ?? "hull-flicker",
      intensity: seeded.intensity ?? 1,
      speed: seeded.speed ?? 1,
      soundAssetRef: seeded.soundAssetRef,
      soundLoop: seeded.soundLoop,
    });
  }

  // ========= OUTSIDE =========

  function normalizeOutsideAssetType(value) {
    return ctx.OUTSIDE_ANIMATION_ASSET_TYPES.includes(value) ? value : "coded";
  }

  function normalizeOutsideAnimationId(value, fallback = "outside-space") {
    const trimmed = String(value || "").trim();
    return trimmed || fallback;
  }

  function normalizeOutsideAnimationDefinition(definition, fallbackIndex = 0) {
    const fallbackDefaults = ctx.createDefaultOutsideAnimationDefinitions()[0] ?? {
      id: `outside-${fallbackIndex + 1}`,
      name: `Outside Animation ${fallbackIndex + 1}`,
      assetType: "coded",
      assetRef: "outside-space",
      intensity: 0.7,
      speed: 1,
      mode: "standard",
      direction: "forward",
      soundEnabled: false,
    };
    const id = normalizeOutsideAnimationId(definition?.id, fallbackDefaults.id);
    const name = String(definition?.name || "").trim() || fallbackDefaults.name;
    const assetType = normalizeOutsideAssetType(definition?.assetType);
    const rawAssetRef = String(definition?.assetRef || "").trim();
    const fallbackAssetRef =
      assetType === "coded"
        ? "outside-space"
        : ctx.normalizeOutsideAssetRefForType(assetType, fallbackDefaults.assetRef, "");
    const assetRef = ctx.normalizeOutsideAssetRefForType(assetType, rawAssetRef, fallbackAssetRef);
    return {
      id,
      name,
      assetType,
      assetRef,
      ...(definition?.cameraTrigger ? { cameraTrigger: normalizeCameraTrigger(definition.cameraTrigger) } : {}),
      ...cameraEventFields(definition),
      intensity: ctx.clampOutsideIntensity(definition?.intensity),
      speed: ctx.clampOutsideSpeed(definition?.speed),
      mode: ctx.normalizeOutsideMode(definition?.mode),
      direction: ctx.normalizeOutsideDirection(definition?.direction),
      soundEnabled: Boolean(definition?.soundEnabled),
      // Phase 58-w3.8p — unified coded-effect catalog: outside can now
      // host any coded effect (heat, city-workers, …), so preserve the
      // colour / heat / city-workers options (no-ops for outside-space
      // and gif/mp4 outside defs).
      ...normalizeCodedEffectFields(definition, rawAssetRef),
      // Phase 58: per-animation playback mode + on-retrigger sub-option
      // (gif/mp4 only; coded outside effects keep their forever-loop
      // semantics regardless of this field).
      playbackMode: normalizePlaybackMode(definition),
      onRetrigger: normalizeOnRetrigger(definition),
      playbackDirection: normalizePlaybackDirection(definition),
      // Per-definition sound selector. Default = none.
      soundAssetRef: normalizeSoundAssetRef(definition?.soundAssetRef),
      ...backgroundSoundFields(definition),
      soundLoop: definition?.soundLoop !== false,
      // User-assigned icon key (see Inside normalizer).
      icon: normalizeIconKey(definition?.icon),
    };
  }

  function normalizeOutsideAnimationDefinitions(definitions, legacyProfile = null, { allowEmpty = false } = {}) {
    const isExplicitArray = Array.isArray(definitions);
    const incoming = isExplicitArray ? definitions : [];
    const normalized = incoming
      .map((entry, index) => normalizeOutsideAnimationDefinition(entry, index))
      .filter((entry) => entry && typeof entry === "object");
    const uniqueById = [];
    const seen = new Set();
    for (const entry of normalized) {
      if (seen.has(entry.id)) {
        continue;
      }
      seen.add(entry.id);
      uniqueById.push(entry);
    }
    if (uniqueById.length > 0 || (allowEmpty && isExplicitArray)) {
      return uniqueById;
    }
    const defaults = ctx.createDefaultOutsideAnimationDefinitions();
    if (!legacyProfile || typeof legacyProfile !== "object") {
      return defaults.map((entry, index) => normalizeOutsideAnimationDefinition(entry, index));
    }
    return defaults.map((entry, index) => {
      if (index !== 0) {
        return normalizeOutsideAnimationDefinition(entry, index);
      }
      return normalizeOutsideAnimationDefinition(
        {
          ...entry,
          intensity: legacyProfile?.intensity,
          speed: legacyProfile?.speed,
          mode: legacyProfile?.mode,
          direction: legacyProfile?.direction,
        },
        index,
      );
    });
  }

  function normalizeOutsideFxProfile(profile) {
    const legacyProfile = profile && typeof profile === "object" ? profile : ctx.OUTSIDE_FX_DEFAULT;
    const rawAnimations = legacyProfile?.animations ?? legacyProfile?.outsideAnimations;
    const animations = normalizeOutsideAnimationDefinitions(
      rawAnimations,
      legacyProfile,
      { allowEmpty: Array.isArray(rawAnimations) },
    );
    if (animations.length === 0) {
      return {
        enabled: Boolean(legacyProfile?.enabled),
        selectedAnimationId: "",
        animations,
        intensity: 1,
        speed: 1,
        mode: "standard",
        direction: "forward",
        assetType: "coded",
        assetRef: "",
      };
    }
    const preferredId = normalizeOutsideAnimationId(
      legacyProfile?.selectedAnimationId ?? legacyProfile?.selectedOutsideAnimationId,
      animations[0]?.id ?? "outside-space",
    );
    const selectedAnimation = animations.find((entry) => entry.id === preferredId) ?? animations[0];
    return {
      enabled: Boolean(legacyProfile?.enabled),
      selectedAnimationId: selectedAnimation.id,
      animations,
      intensity: selectedAnimation.intensity,
      speed: selectedAnimation.speed,
      mode: selectedAnimation.mode,
      direction: selectedAnimation.direction,
      assetType: selectedAnimation.assetType,
      assetRef: selectedAnimation.assetRef,
    };
  }

  function createDefaultOutsideFxByBoard() {
    return Object.fromEntries(
      ctx.getBoards().map((board) => [board.id, normalizeOutsideFxProfile(ctx.OUTSIDE_FX_DEFAULT)]),
    );
  }

  function getOutsideFxProfile(boardId = ctx.state.boardId) {
    return normalizeOutsideFxProfile(ctx.state.outsideFxByBoard[boardId]);
  }

  function setOutsideFxProfile(boardId, profile) {
    ctx.state.outsideFxByBoard[boardId] = normalizeOutsideFxProfile(profile);
  }

  function updateOutsideFxProfile(boardId, partial) {
    const current = getOutsideFxProfile(boardId);
    const merged = { ...current, ...partial };
    const definitions = normalizeOutsideAnimationDefinitions(merged.animations, merged);
    const selectedId = normalizeOutsideAnimationId(merged.selectedAnimationId, definitions[0]?.id);
    const selectedDefinition = definitions.find((entry) => entry.id === selectedId) ?? definitions[0];
    const updatedDefinitions = definitions.map((entry) => (entry.id === selectedDefinition.id
      ? {
        ...entry,
        intensity: ctx.clampOutsideIntensity(merged.intensity),
        speed: ctx.clampOutsideSpeed(merged.speed),
        mode: ctx.normalizeOutsideMode(merged.mode),
        direction: ctx.normalizeOutsideDirection(merged.direction),
        assetType: normalizeOutsideAssetType(merged.assetType),
        assetRef: String(merged.assetRef || "").trim() || entry.assetRef,
      }
      : entry));
    setOutsideFxProfile(boardId, {
      ...merged,
      selectedAnimationId: selectedDefinition.id,
      animations: updatedDefinitions,
    });
  }

  function getSelectedOutsideAnimationDefinition(boardId = ctx.state.boardId) {
    const profile = getOutsideFxProfile(boardId);
    const selectedId = normalizeOutsideAnimationId(profile.selectedAnimationId, profile.animations[0]?.id);
    return profile.animations.find((entry) => entry.id === selectedId) ?? profile.animations[0] ?? null;
  }

  // "Is this animation type an outside animation?" — driven
  // purely by the board's outside profile, so custom outside animations
  // are recognized just like built-in ones. Used by the render path to
  // decide whether an animation belongs to the outside (masked) layer
  // instead of the inside-ship layer.
  function isOutsideAnimationType(type, boardId = ctx.state.boardId) {
    if (!type) return false;
    const profile = getOutsideFxProfile(boardId);
    return Array.isArray(profile?.animations)
      && profile.animations.some((entry) => entry?.id === type);
  }

  function resolveOutsideTimeline(elapsedSeconds, speed) {
    const normalizedElapsed = Math.max(0, Number(elapsedSeconds) || 0);
    const normalizedSpeed = ctx.clampOutsideSpeed(speed);
    return {
      timeline: normalizedElapsed * normalizedSpeed,
    };
  }

  function createOutsideAnimationDefinition(name, existingDefinitions = [], initialValues = null) {
    const baseName = String(name || "").trim() || "Outside Animation";
    const slug = baseName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "outside-animation";
    let candidateId = slug;
    const existingIds = new Set(existingDefinitions.map((entry) => String(entry.id || "").trim()));
    let suffix = 2;
    while (existingIds.has(candidateId)) {
      candidateId = `${slug}-${suffix}`;
      suffix += 1;
    }
    // Inherit the user's current editor values so the
    // newly-created entry matches what the user has been configuring.
    const seeded = initialValues && typeof initialValues === "object" ? initialValues : {};
    return normalizeOutsideAnimationDefinition({
      id: candidateId,
      name: baseName,
      assetType: seeded.assetType ?? "coded",
      assetRef: seeded.assetRef ?? "outside-space",
      intensity: seeded.intensity ?? 0.7,
      speed: seeded.speed ?? 1,
      mode: seeded.mode ?? "standard",
      direction: seeded.direction ?? "forward",
      soundEnabled: seeded.soundEnabled ?? false,
      soundAssetRef: seeded.soundAssetRef,
      soundLoop: seeded.soundLoop,
    });
  }

  // ========= ROOM =========

  function normalizeRoomAssetType(value) {
    return ctx.OUTSIDE_ANIMATION_ASSET_TYPES.includes(value) ? value : "coded";
  }

  function normalizeRoomAnimationId(value, fallback = "kaputt") {
    const trimmed = String(value || "").trim();
    return trimmed || fallback;
  }

  function normalizeRoomAnimationDefinition(definition, fallbackIndex = 0) {
    const fallbackDefaults = ctx.createDefaultRoomAnimationDefinitions()[0] ?? {
      id: `room-animation-${fallbackIndex + 1}`,
      name: `Room Animation ${fallbackIndex + 1}`,
      assetType: "coded",
      assetRef: "intruder-alert",
    };
    const id = normalizeRoomAnimationId(definition?.id, fallbackDefaults.id);
    const name = String(definition?.name || "").trim() || fallbackDefaults.name;
    const assetType = normalizeRoomAssetType(definition?.assetType);
    const rawAssetRef = String(definition?.assetRef || "").trim();
    const fallbackAssetRef = ctx.normalizeRoomAssetRefForType(assetType, fallbackDefaults.assetRef, "");
    const assetRef = ctx.normalizeRoomAssetRefForType(assetType, rawAssetRef, fallbackAssetRef);
    // mp4/gif room animations now support per-definition
    // transform options. Defaults preserve the pre-phase behaviour
    // (stretch to polygon, no rotation, no offset).
    const clamp = (value, min, max, fallback) => {
      const n = Number(value);
      if (!Number.isFinite(n)) return fallback;
      return Math.max(min, Math.min(max, n));
    };
    return {
      id,
      name,
      assetType,
      assetRef,
      ...(definition?.cameraTrigger ? { cameraTrigger: normalizeCameraTrigger(definition.cameraTrigger) } : {}),
      ...cameraEventFields(definition),
      ...(Array.isArray(definition?.defaultRoomIds) && {
        defaultRoomIds: [...new Set(definition.defaultRoomIds.filter(id => typeof id === "string"))].slice(0, 64),
      }),
      ...(assetRef === "console-lighting" && Array.isArray(definition?.consoleLights) && {
        consoleLights: definition.consoleLights.filter(light => light && typeof light === "object").map(light => ({
          x: clamp(light.x, 0, 1, .5), y: clamp(light.y, 0, 1, .5),
          radiusX: clamp(light.radiusX, .01, 1, .12), radiusY: clamp(light.radiusY, .01, 1, .12),
          angle: clamp(light.angle, -180, 180, 0), level: clamp(light.level, 0, 1, .65),
          color: /^#[0-9a-f]{6}$/i.test(light.color) ? light.color : "",
          pattern: ["steady", "pulse", "screen", "chase", "chase-inward", "flash"].includes(light.pattern) ? light.pattern : "pulse",
        })),
      }),
      // Per-definition sound selector. Default = none.
      soundAssetRef: normalizeSoundAssetRef(definition?.soundAssetRef),
      ...(definition?.shutdownSoundAssetRef && { shutdownSoundAssetRef: normalizeSoundAssetRef(definition.shutdownSoundAssetRef) }),
      ...(Number(definition?.soundRateVariation) > 0 && {
        soundRateVariation: clamp(definition.soundRateVariation, 0, .20, 0),
      }),
      ...(definition?.clusterSoundAssetRef && { clusterSoundAssetRef: normalizeSoundAssetRef(definition.clusterSoundAssetRef) }),
      ...(definition?.clusterShutdownSoundAssetRef && {
        clusterShutdownSoundAssetRef: normalizeSoundAssetRef(definition.clusterShutdownSoundAssetRef),
      }),
      ...(definition?.clusterSoundMode === "once" && { clusterSoundMode: "once" }),
      ...(Number(definition?.clusterStartWindowMs) > 0 && {
        clusterStartWindowMs: Math.round(clamp(definition.clusterStartWindowMs, 0, 10000, 0)),
      }),
      ...(Number(definition?.clusterShutdownWindowMs) > 0 && {
        clusterShutdownWindowMs: Math.round(clamp(definition.clusterShutdownWindowMs, 0, 10000, 0)),
      }),
      ...(assetRef === "power-light" && {
        powerWarmupMinMs: Math.round(clamp(definition?.powerWarmupMinMs, 200, 6000, 650)),
        powerWarmupMaxMs: Math.round(clamp(definition?.powerWarmupMaxMs, 200, 6000, 1150)),
      }),
      ...(typeof definition?.replacesAnimationId === "string" && definition.replacesAnimationId &&
        definition.replacesAnimationId !== id &&
        { replacesAnimationId: definition.replacesAnimationId }),
      ...backgroundSoundFields(definition),
      soundLoop: definition?.soundLoop !== false,
      ...(Number.isInteger(definition?.trackSoundValue) && definition.trackSoundValue >= 0 &&
          definition.trackSoundValue <= 15 && { trackSoundValue: definition.trackSoundValue }),
      rotationDeg: clamp(definition?.rotationDeg, -360, 360, 0),
      stretchToPolygon: definition?.stretchToPolygon !== false,
      widthScale: clamp(definition?.widthScale, 0.05, 10, 1),
      heightScale: clamp(definition?.heightScale, 0.05, 10, 1),
      offsetXScale: clamp(definition?.offsetXScale, -2, 2, 0),
      offsetYScale: clamp(definition?.offsetYScale, -2, 2, 0),
      opacity: clamp(definition?.opacity, 0.1, 1, 0.9),
      intensity: clamp(definition?.intensity, 0.2, 1.5, 0.8),
      speed: clamp(definition?.speed, 0.1, 2.5, 1),
      soundVolume: clamp(definition?.soundVolume, 0, 1, 1),
      // Phase 58-w3.8p — coded-effect options moved to the shared
      // normalizeCodedEffectFields helper so room / inside / outside
      // stay byte-identical (the catalog is unified). It covers:
      //   colorHex            solid-color / heat tint / lantern tint.
      //   breaksSolidColor    hull-flicker / power-outage off-gate cut.
      //   heatShowSource      bright breathing core ON (w3.8g).
      //   heatSyncNearestSource pulse phase-lock to nearest source.
      //   workerStyle         dark (Silhouette) | lit (Beleuchtet); the
      //                       default derives from the RAW assetRef so
      //                       legacy "city-workers-lit" defs stay lit.
      //   workerCount         base population 1..24, decoupled from
      //                       intensity (missing → 4.5 × intensity).
      //   workerGroups / workerLanternShare / workerTrails (w3.8i).
      //   workerSize          figure-size multiplier 0.5..2.0 (w3.8s).
      //   workerSwayAmount    walk-sway 0..150 %, default 55 (w3.9l).
      ...normalizeCodedEffectFields(definition, rawAssetRef),
      // Phase 58: per-animation playback mode + on-retrigger sub-option
      // (gif/mp4 only; coded room effects keep their own lifecycle).
      playbackMode: normalizePlaybackMode(definition),
      onRetrigger: normalizeOnRetrigger(definition),
      playbackDirection: normalizePlaybackDirection(definition),
      // User-assigned icon key (see Inside normalizer).
      icon: normalizeIconKey(definition?.icon),
    };
  }

  function normalizeRoomAnimationDefinitions(definitions, { allowEmpty = false } = {}) {
    const isExplicitArray = Array.isArray(definitions);
    const incoming = isExplicitArray ? definitions : [];
    const normalized = incoming
      .map((entry, index) => normalizeRoomAnimationDefinition(entry, index))
      .filter((entry) => entry && typeof entry === "object");
    const uniqueById = [];
    const seen = new Set();
    for (const entry of normalized) {
      if (seen.has(entry.id)) {
        continue;
      }
      seen.add(entry.id);
      uniqueById.push(entry);
    }
    if (uniqueById.length > 0 || (allowEmpty && isExplicitArray)) {
      return uniqueById;
    }
    return ctx.createDefaultRoomAnimationDefinitions().map((entry, index) => normalizeRoomAnimationDefinition(entry, index));
  }

  function normalizeRoomFxProfile(profile) {
    const legacyProfile = profile && typeof profile === "object" ? profile : {};
    const rawAnimations = legacyProfile?.animations ?? legacyProfile?.roomAnimations;
    const animations = normalizeRoomAnimationDefinitions(rawAnimations, {
      allowEmpty: Array.isArray(rawAnimations),
    });
    if (animations.length === 0) {
      return {
        selectedAnimationId: "",
        animations,
      };
    }
    const preferredId = normalizeRoomAnimationId(
      legacyProfile?.selectedAnimationId ?? legacyProfile?.selectedRoomAnimationId,
      animations[0]?.id ?? "kaputt",
    );
    const selectedAnimation = animations.find((entry) => entry.id === preferredId) ?? animations[0];
    return {
      selectedAnimationId: selectedAnimation.id,
      animations,
    };
  }

  function createDefaultRoomFxByBoard() {
    return Object.fromEntries(
      ctx.getBoards().map((board) => [board.id, normalizeRoomFxProfile({ animations: ctx.createDefaultRoomAnimationDefinitions() })]),
    );
  }

  function getRoomFxProfile(boardId = ctx.state.boardId) {
    return normalizeRoomFxProfile(ctx.state.roomFxByBoard?.[boardId]);
  }

  function setRoomFxProfile(boardId, profile) {
    ctx.state.roomFxByBoard[boardId] = normalizeRoomFxProfile(profile);
    roomLookupCache = null;
  }

  // The draw loop resolves room definitions many times per frame (per room,
  // per breaking-gate check, per cluster). Normalizing the whole profile on
  // every lookup dominated the render thread, so lookups share one normalized
  // profile for the current task only. The cache is dropped in a microtask,
  // i.e. right after the frame (or event handler) finishes, and whenever the
  // stored profile object is replaced, so it never serves stale definitions.
  let roomLookupCache = null;
  function cachedRoomDefinitions(boardId) {
    const raw = ctx.state.roomFxByBoard?.[boardId];
    if (!roomLookupCache) {
      roomLookupCache = new Map();
      queueMicrotask(() => { roomLookupCache = null; });
    }
    let entry = roomLookupCache.get(boardId);
    if (!entry || entry.raw !== raw) {
      const profile = normalizeRoomFxProfile(raw);
      const byId = new Map();
      for (const def of profile.animations) if (!byId.has(def.id)) byId.set(def.id, def);
      entry = { raw, profile, byId };
      roomLookupCache.set(boardId, entry);
    }
    return entry;
  }

  function getSelectedRoomAnimationDefinition(boardId = ctx.state.boardId) {
    const profile = getRoomFxProfile(boardId);
    const selectedId = normalizeRoomAnimationId(profile.selectedAnimationId, profile.animations[0]?.id);
    return profile.animations.find((entry) => entry.id === selectedId) ?? profile.animations[0] ?? null;
  }

  function getRoomAnimationDefinitionById(animationId, boardId = ctx.state.boardId) {
    const { profile, byId } = cachedRoomDefinitions(boardId);
    const normalizedId = normalizeRoomAnimationId(animationId, profile.animations[0]?.id ?? "kaputt");
    return byId.get(normalizedId) ?? null;
  }

  function createRoomAnimationDefinition(name, existingDefinitions = [], initialValues = null) {
    const baseName = String(name || "").trim() || "Room Animation";
    const slug = baseName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "room-animation";
    let candidateId = slug;
    const existingIds = new Set(existingDefinitions.map((entry) => String(entry.id || "").trim()));
    let suffix = 2;
    while (existingIds.has(candidateId)) {
      candidateId = `${slug}-${suffix}`;
      suffix += 1;
    }
    // Inherit the user's current asset-type/asset-ref
    // editor values so creating a new animation doesn't discard
    // whatever was already selected in the dropdowns.
    const seeded = initialValues && typeof initialValues === "object" ? initialValues : {};
    return normalizeRoomAnimationDefinition({
      id: candidateId,
      name: baseName,
      assetType: seeded.assetType ?? "coded",
      assetRef: seeded.assetRef ?? "intruder-alert",
      soundAssetRef: seeded.soundAssetRef,
      soundLoop: seeded.soundLoop,
      ...(Number.isInteger(seeded.trackSoundValue) && { trackSoundValue: seeded.trackSoundValue }),
      rotationDeg: seeded.rotationDeg,
      stretchToPolygon: seeded.stretchToPolygon,
      widthScale: seeded.widthScale,
      heightScale: seeded.heightScale,
      offsetXScale: seeded.offsetXScale,
      offsetYScale: seeded.offsetYScale,
    });
  }

  window.TT_BEAMER_RUNTIME_FX_NORMALIZERS = {
    init,
    normalizeInsideAssetType,
    normalizeInsideAnimationId,
    normalizeInsideAnimationDefinition,
    normalizeInsideAnimationDefinitions,
    normalizeInsideFxProfile,
    createDefaultInsideFxByBoard,
    getInsideFxProfile,
    setInsideFxProfile,
    getSelectedInsideAnimationDefinition,
    createInsideAnimationDefinition,
    normalizeOutsideAssetType,
    normalizeOutsideAnimationId,
    normalizeOutsideAnimationDefinition,
    normalizeOutsideAnimationDefinitions,
    normalizeOutsideFxProfile,
    createDefaultOutsideFxByBoard,
    getOutsideFxProfile,
    setOutsideFxProfile,
    updateOutsideFxProfile,
    getSelectedOutsideAnimationDefinition,
    isOutsideAnimationType,
    resolveOutsideTimeline,
    createOutsideAnimationDefinition,
    normalizeRoomAssetType,
    normalizeRoomAnimationId,
    normalizeRoomAnimationDefinition,
    normalizeRoomAnimationDefinitions,
    normalizeRoomFxProfile,
    createDefaultRoomFxByBoard,
    getRoomFxProfile,
    setRoomFxProfile,
    getSelectedRoomAnimationDefinition,
    getRoomAnimationDefinitionById,
    createRoomAnimationDefinition,
  };
})();
