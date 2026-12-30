// Animation editor edit-pane — owns the Identity / Source / Coded /
// Defaults cards plus the patchAnimation / createAnimation /
// deleteAnimation / findDefinition profile-mutation helpers.
// Cross-module callbacks (renderList / render / renderPreview /
// updatePreviewDynamicBits / collectAnimations / syncDirtyBar /
// getEditorBoardId / getSelection) are wired at init time so call
// sites stay byte-identical with the pre-W3.3 IIFE.
//
// Phase 24 W3.3-C3: extracted from animation-editor-view.js. The
// module-private `currentPaneKey` cache moves with renderPane —
// shell.bindDom / shell.open clear it via the new `clearPaneCache`
// export.
//
// Phase 24 W3.6-Cextra-edit-pane: the GIF/MP4/sound asset-picker
// cluster (`buildAssetPickerRow` + `fetchAnimationResources` +
// `buildSoundCard` + `buildSoundPickerRow` + `fetchSoundResources`)
// moved out into runtime/ui/animation-editor-edit-pane-asset-picker.js
// (Option B minimal split — shell drops 1006 → ~684 to clear ≤800).
// Bare-identifier call sites in buildSourceCard (buildAssetPickerRow)
// and renderPane (buildSoundCard) stay byte-identical via parse-time
// `let` bindings populated at init from the asset-picker namespace.
(() => {
  let ctx = null;
  let state = null;

  // Cross-sub-module callbacks injected at init time. Local shadow
  // declarations let renderPane / patchAnimation / createAnimation /
  // deleteAnimation / findDefinition / buildSelectRow / buildIdentityCard
  // keep their bare-identifier call sites byte-identical with the
  // pre-W3.3 IIFE.
  let getEditorBoardId = null;
  let getSelection = null;
  let syncDirtyBar = null;
  let collectAnimations = null;
  let render = null;
  let renderList = null;
  let renderPreview = null;
  let updatePreviewDynamicBits = null;

  // W3.6-Cextra-edit-pane: asset-picker-cluster bridge bindings.
  // Populated at init from
  // window.TT_BEAMER_RUNTIME_ANIMATION_EDITOR_EDIT_PANE_ASSET_PICKER so
  // bare-identifier call sites stay byte-identical.
  let buildAssetPickerRow = null;
  let buildSoundCard = null;
  let buildSoundPickerRow = null;

  let currentPaneKey = null;
  let cachedCameraModels = null;
  let cameraModelsRequest = null;

  async function loadCameraModels({ force = false } = {}) {
    if (!force && Array.isArray(cachedCameraModels)) return cachedCameraModels;
    if (!force && cameraModelsRequest) return cameraModelsRequest;
    cameraModelsRequest = fetch("/api/camera/models", { cache: "no-store", signal: AbortSignal.timeout(2500) })
      .then(response => (response.ok ? response.json() : null))
      .then(payload => {
        if (Array.isArray(payload?.models)) cachedCameraModels = payload.models;
        return cachedCameraModels ?? [];
      })
      .catch(() => cachedCameraModels ?? [])
      .finally(() => { cameraModelsRequest = null; });
    return cameraModelsRequest;
  }

  function summarizeCameraEvent(rule) {
    if (!rule || !Array.isArray(rule.conditions) || !rule.conditions.length) return "";
    const parts = [];
    for (const cond of rule.conditions) {
      if (cond.kind === "track") {
        const cmp = cond.comparison === "not-equal" ? "≠" : "=";
        parts.push(`${cond.track} ${cmp} ${cond.value === null ? "inactive" : cond.value}`);
      } else if (cond.kind === "replacement") {
        if (cond.removedClass && cond.addedClass) parts.push(`${cond.removedClass} → ${cond.addedClass}`);
      } else if (cond.kind === "track-meet") {
        const targets = Array.isArray(cond.targetClasses) && cond.targetClasses.length ? cond.targetClasses.join(" / ") : "target";
        parts.push(`${cond.className || "runner"} meets ${targets}`);
      } else if (cond.className) {
        const suffix = cond.kind === "count" && (cond.minCount ?? 1) > 1 ? ` (≥${cond.minCount})` : "";
        parts.push(`${cond.className}${suffix}`);
      }
    }
    return parts.length ? parts.join(", ") : (rule.mode || "configured");
  }

  function describeBuiltinTrackRule(scope, def, boardId) {
    if (!ctx?.getBoard?.(boardId)?.cameraTracks?.trackLayout) return null;
    if (scope === "room" && def.assetType === "coded" && def.assetRef === "special-scanning") {
      return "Round track 8–1";
    }
    if (scope === "inside" && def.assetType === "coded" && def.assetRef === "intruder-alert") {
      return "Self-destruct track 3–1";
    }
    return null;
  }

  function buildMultiChecklist(parent, labelText, chosenIds, onChange, entries = [], { searchThreshold = 9 } = {}) {
    const selected = new Set(Array.isArray(chosenIds) ? chosenIds : []);
    const normalizedEntries = [];
    const seenIds = new Set();
    for (const entry of entries ?? []) {
      const id = typeof entry === "string" ? entry : entry?.id;
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      const name = typeof entry === "string" ? entry : (entry?.name || entry?.label || id);
      normalizedEntries.push({ id, name });
    }
    for (const id of selected) {
      if (id && !seenIds.has(id)) {
        seenIds.add(id);
        normalizedEntries.push({ id, name: `${id} (saved)` });
      }
    }

    const box = document.createElement("div");
    box.className = "anim-editor-checklist-field";

    const head = document.createElement("div");
    head.className = "anim-editor-checklist-head";
    const caption = document.createElement("span");
    caption.className = "anim-editor-checklist-label";
    caption.textContent = labelText;
    const meta = document.createElement("div");
    meta.className = "anim-editor-checklist-meta";
    const countBadge = document.createElement("span");
    countBadge.className = "anim-editor-checklist-count";
    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "anim-editor-checklist-clear";
    clearBtn.textContent = "Clear";
    meta.append(countBadge, clearBtn);
    head.append(caption, meta);
    box.append(head);

    let filterInput = null;
    if (normalizedEntries.length >= searchThreshold) {
      filterInput = document.createElement("input");
      filterInput.type = "search";
      filterInput.className = "anim-editor-checklist-search";
      filterInput.placeholder = `Filter ${normalizedEntries.length} items…`;
      box.append(filterInput);
    }

    const list = document.createElement("div");
    list.className = "anim-editor-checklist";
    list.setAttribute("role", "group");
    list.setAttribute("aria-label", labelText);

    const rows = [];
    const syncBadge = () => {
      const n = selected.size;
      countBadge.textContent = n === 0 ? "None" : `${n} selected`;
      countBadge.classList.toggle("is-active", n > 0);
      clearBtn.hidden = n === 0;
    };
    const emit = () => {
      syncBadge();
      onChange(normalizedEntries.filter(e => selected.has(e.id)).map(e => e.id));
    };

    if (normalizedEntries.length === 0) {
      const empty = document.createElement("div");
      empty.className = "anim-editor-checklist-empty";
      empty.textContent = "No items available";
      list.append(empty);
    } else {
      for (const entry of normalizedEntries) {
        const row = document.createElement("label");
        row.className = "anim-editor-checklist-item";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.value = entry.id;
        cb.checked = selected.has(entry.id);
        row.classList.toggle("is-checked", cb.checked);
        const text = document.createElement("span");
        text.textContent = entry.name;
        cb.addEventListener("change", () => {
          if (cb.checked) selected.add(entry.id);
          else selected.delete(entry.id);
          row.classList.toggle("is-checked", cb.checked);
          emit();
        });
        row.append(cb, text);
        list.append(row);
        rows.push({ row, cb, haystack: `${entry.name} ${entry.id}`.toLowerCase() });
      }
    }

    clearBtn.addEventListener("click", () => {
      selected.clear();
      for (const item of rows) {
        item.cb.checked = false;
        item.row.classList.remove("is-checked");
      }
      emit();
    });

    if (filterInput) {
      filterInput.addEventListener("input", () => {
        const q = filterInput.value.trim().toLowerCase();
        for (const item of rows) {
          item.row.hidden = Boolean(q && !item.haystack.includes(q));
        }
      });
    }

    syncBadge();
    box.append(list);
    parent.append(box);
    return {
      element: box,
      getValues: () => normalizedEntries.filter(e => selected.has(e.id)).map(e => e.id),
      setValues: nextIds => {
        selected.clear();
        for (const id of nextIds ?? []) selected.add(id);
        for (const item of rows) {
          item.cb.checked = selected.has(item.cb.value);
          item.row.classList.toggle("is-checked", item.cb.checked);
        }
        syncBadge();
      },
    };
  }

  function init(deps) {
    ctx = deps;
    state = deps.state ?? deps.shell?.getState?.() ?? null;
    if (deps.shell) {
      getEditorBoardId = deps.shell.getEditorBoardId;
      getSelection = deps.shell.getSelection;
      syncDirtyBar = deps.shell.syncDirtyBar;
    }
    if (typeof deps.getEditorBoardId === "function") getEditorBoardId = deps.getEditorBoardId;
    if (typeof deps.getSelection === "function") getSelection = deps.getSelection;
    if (typeof deps.syncDirtyBar === "function") syncDirtyBar = deps.syncDirtyBar;
    if (typeof deps.collectAnimations === "function") collectAnimations = deps.collectAnimations;
    if (typeof deps.render === "function") render = deps.render;
    if (typeof deps.renderList === "function") renderList = deps.renderList;
    if (typeof deps.renderPreview === "function") renderPreview = deps.renderPreview;
    if (typeof deps.updatePreviewDynamicBits === "function") updatePreviewDynamicBits = deps.updatePreviewDynamicBits;
    // W3.6-Cextra-edit-pane: pull asset-picker cluster refs and
    // forward `patchAnimation` so the sub-module's button handlers
    // can mutate animation state through the same path.
    const assetPicker = window.TT_BEAMER_RUNTIME_ANIMATION_EDITOR_EDIT_PANE_ASSET_PICKER;
    if (assetPicker) {
      buildAssetPickerRow = assetPicker.buildAssetPickerRow;
      buildSoundCard = assetPicker.buildSoundCard;
      buildSoundPickerRow = assetPicker.buildSoundPickerRow;
      assetPicker.init({ patchAnimation });
    }
  }

  function clearPaneCache() {
    currentPaneKey = null;
  }

  function renderPane() {
    const pane = ctx.animEditorPane;
    const placeholder = ctx.animEditorPanePlaceholder;
    if (!pane) return;

    const boardId = getEditorBoardId();
    const sel = getSelection();
    const def = findDefinition(sel.scope, sel.id, boardId);
    const paneKey = def ? `${boardId}:${sel.scope}:${def.id}` : null;
    if (paneKey === currentPaneKey) {
      updatePaneDynamicBits(def);
      return;
    }
    currentPaneKey = paneKey;

    pane.replaceChildren();
    if (!def) {
      if (placeholder) {
        pane.append(placeholder);
        placeholder.hidden = false;
      } else {
        const empty = document.createElement("div");
        empty.className = "anim-editor-placeholder";
        empty.textContent = "Select an animation to edit.";
        pane.append(empty);
      }
      return;
    }
    if (placeholder) placeholder.hidden = true;

    pane.append(buildHeader(sel.scope, def));
    // Card order per user spec —
    //   Identity (Name + Icon)
    //   Source (asset type + path)
    //   Coded effect card (only for Room solid-color / hull-flicker)
    //   Defaults (opacity / intensity / speed / volume / loop;
    //             Outside: + mode + direction inline)
    //   Sound
    pane.append(buildIdentityCard(sel.scope, def, boardId));
    pane.append(buildSourceCard(sel.scope, def, boardId));
    const colorCard = buildColorCard(sel.scope, def, boardId);
    if (colorCard) pane.append(colorCard);
    const effectSettingsCard = buildEffectSettingsCard(sel.scope, def, boardId);
    if (effectSettingsCard) pane.append(effectSettingsCard);
    pane.append(buildDefaultsCard(sel.scope, def, boardId));
    pane.append(buildCameraAutomationCard(sel.scope, def, boardId));
    // Phase 50 (2026-05-22): collapsible Transform card per animation
    // (rotation / stretch / scale / offset). Mirrors the live-editor's
    // transform sliders, but persists to the definition directly so
    // operators can configure transforms WITHOUT having to start the
    // animation first. Returns null for scopes / asset types that
    // don't support transforms (inside, outside, room non-media).
    const transformCard = buildTransformCard(sel.scope, def, boardId);
    if (transformCard) pane.append(transformCard);
    const soundCard = buildSoundCard(sel.scope, def, boardId);
    soundCard.append(buildToggleRow(sel.scope, { ...def, soundLoop: def.soundLoop !== false }, boardId, {
      key: "soundLoop", label: "Loop sound",
    }));
    if (sel.scope === "room") {
      soundCard.append(buildSoundPickerRow(sel.scope, def, boardId, {
        key: "shutdownSoundAssetRef", title: "Sound when switched off",
      }));
      soundCard.append(buildSliderRow(sel.scope, { soundRateVariation: 0, ...def }, boardId, {
        key: "soundRateVariation", label: "One-shot pitch variation", min: 0, max: .20, step: .01,
        format: value => `±${Math.round(value * 100)}%`,
      }));
      const clusterAudio = document.createElement("details");
      const heading = document.createElement("summary");
      heading.textContent = "Cluster sound";
      clusterAudio.append(heading, buildSelectRow(sel.scope, def, boardId, {
        key: "clusterSoundMode", label: "Playback",
        options: [{ value: "", label: "Per room" }, { value: "once", label: "Once for the cluster" }],
      }));
      clusterAudio.append(buildSoundPickerRow(sel.scope, def, boardId, {
        key: "clusterSoundAssetRef", title: "Cluster start sound",
      }), buildSoundPickerRow(sel.scope, def, boardId, {
        key: "clusterShutdownSoundAssetRef", title: "Cluster shutdown sound",
      }));
      soundCard.append(clusterAudio);
    }
    soundCard.append(buildSoundPickerRow(sel.scope, def, boardId, {
      key: "backgroundSoundAssetRef", title: "Background sound",
    }));
    soundCard.append(buildSliderRow(sel.scope, { backgroundSoundVolume: .12, ...def }, boardId, {
      key: "backgroundSoundVolume", label: "Background volume", min: 0, max: 1, step: .01,
      format: value => `${Math.round(value * 100)}%`,
    }));
    const escalation = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = "Background sound for multiple instances";
    escalation.append(summary, buildSoundPickerRow(sel.scope, def, boardId, {
      key: "escalationSoundAssetRef", title: "Escalation sound",
    }));
    const stages = { escalationSoundVolume: .18, escalationSoundCount: 4, ...def };
    escalation.append(buildSliderRow(sel.scope, stages, boardId, {
      key: "escalationSoundCount", label: "Escalation starts at", min: 2, max: 100, step: 1,
      format: value => `${value} active ${sel.scope === "room" ? "rooms" : "instances"}`,
    }));
    escalation.append(buildSliderRow(sel.scope, stages, boardId, {
      key: "escalationSoundVolume", label: "Escalation volume", min: 0, max: 1, step: .01,
      format: value => `${Math.round(value * 100)}%`,
    }));
    if (def.assetRef === "special-scanning") {
      const row = document.createElement("label");
      row.className = "anim-editor-field-label";
      const cap = document.createElement("span");
      cap.textContent = "Sound at exact round";
      const trackSound = document.createElement("input");
      Object.assign(trackSound, { type: "number", min: 0, max: 15, step: 1, placeholder: "When the animation starts", value: def.trackSoundValue ?? "" });
      trackSound.addEventListener("change", () => {
        if (!trackSound.reportValidity()) return;
        patchAnimation(sel.scope, boardId, def.id, {
          trackSoundValue: trackSound.value === "" ? null : trackSound.valueAsNumber,
        });
      });
      row.append(cap, trackSound);
      soundCard.append(row);
    }
    soundCard.append(escalation);
    pane.append(soundCard);
  }

  // Shared labeled control builders used by Effect settings & Camera automation cards.
  function makeEditorField(parent, label, input, { inlineCheckbox = false } = {}) {
    const row = document.createElement("label");
    row.className = inlineCheckbox ? "anim-editor-field-label anim-editor-field-label-checkbox" : "anim-editor-field-label";
    const caption = document.createElement("span");
    caption.textContent = label;
    if (inlineCheckbox) row.append(input, caption);
    else row.append(caption, input);
    parent.append(row);
    return input;
  }

  function makeEditorSelect(parent, label, choices, value, change) {
    const select = document.createElement("select");
    for (const [key, name] of choices) select.add(new Option(name, key));
    const str = String(value ?? "");
    select.value = choices.some(([key]) => String(key) === str)
      ? str
      : String(choices[0]?.[0] ?? "");
    select.addEventListener("change", () => change(select.value));
    return makeEditorField(parent, label, select);
  }

  function makeEditorNumber(parent, label, value, min, max, step, change, placeholder = "") {
    const input = document.createElement("input");
    Object.assign(input, { type: "number", value: value ?? "", min, max, step, placeholder });
    input.addEventListener("change", () => {
      if (input.reportValidity()) change(input.value === "" ? null : input.valueAsNumber);
    });
    return makeEditorField(parent, label, input);
  }

  // Collapsible Effect settings card — cleanly holds coded-effect-specific
  // visual/sequence parameters (sirens, grouped lighting, power outage
  // shutdown, ship breakup / hyperspace jump timelines), completely decoupled
  // from how the animation is triggered by the camera.
  function buildEffectSettingsCard(scope, def, boardId) {
    if (scope !== "inside" || def.assetType !== "coded") return null;
    const hasSirens = def.assetRef === "warning-beacons";
    const hasGroupedLights = ["intruder-alert", "hull-flicker"].includes(def.assetRef);
    const hasOutage = def.assetRef === "power-outage";
    const hasSequence = ["ship-breakup", "hyperspace-jump"].includes(def.assetRef);
    if (!hasSirens && !hasGroupedLights && !hasOutage && !hasSequence) return null;

    const card = document.createElement("details");
    card.className = "anim-editor-card anim-editor-card-collapsible";
    const summary = document.createElement("summary");
    summary.className = "anim-editor-card-summary";
    const summaryTitle = document.createElement("span");
    summaryTitle.textContent = "Effect settings";
    const summaryPill = document.createElement("span");
    summaryPill.className = "anim-editor-card-pill is-off";
    summaryPill.textContent = formatCodedEffectLabel(def.assetRef);
    summary.append(summaryTitle, summaryPill);
    card.append(summary);

    const body = document.createElement("div");
    body.className = "anim-editor-card-body";
    card.append(body);

    const rooms = ctx.getBoard(boardId)?.rooms ?? [];
    const sequence = { ...def.sequence };
    let sounds = [];
    let gifs = [];

    const roomChoices = (parent, label, chosen, change, entries = rooms) =>
      buildMultiChecklist(parent, label, chosen, change, entries);
    const update = (key, value) => {
      sequence[key] = value;
      patchAnimation(scope, boardId, def.id, { sequence: { ...sequence } });
    };

    function drawEffectSettings() {
      body.replaceChildren();
      if (hasGroupedLights) {
        const sources = (ctx.getInsideFxProfile(boardId)?.animations ?? []).filter(animation => animation.assetRef === "ship-breakup");
        makeEditorSelect(body, "Pulse areas from", [["", "Whole board in sync"], ...sources.map(source => [source.id, source.name])],
          sequence.flashGroupsFrom, flashGroupsFrom => update("flashGroupsFrom", flashGroupsFrom));
        return;
      }
      if (hasOutage) {
        const group = document.createElement("fieldset");
        group.className = "anim-editor-event-condition";
        const legend = document.createElement("legend");
        legend.textContent = "Power outage";
        group.append(legend);
        const roomAnimations = ctx.getRoomFxProfile(boardId)?.animations ?? [];
        const usesActiveLights = Array.isArray(sequence.powerLightAnimationIds);
        makeEditorSelect(group, "Shutdown mode", [["", "Board overlay"], ["active", "Shut off active room lights"]],
          usesActiveLights ? "active" : "", value => {
            if (value) {
              const defaults = { fadeWindowMs: 8500, roomFadeMs: 1400, powerFlicker: true, staggerPowerByRoom: true };
              for (const [key, setting] of Object.entries(defaults)) sequence[key] ??= setting;
            }
            update("powerLightAnimationIds", value
              ? roomAnimations.filter(animation => ["power-light", "generator-status"].includes(animation.assetRef))
                .map(animation => animation.id) : null);
            drawEffectSettings();
          });
        if (usesActiveLights) {
          roomChoices(group, "Room animations that supply power lighting", sequence.powerLightAnimationIds,
            value => update("powerLightAnimationIds", value), roomAnimations);
          makeEditorNumber(group, "Staggered shutdown window (ms)", sequence.fadeWindowMs ?? 8500, 0, 15000, 100,
            value => update("fadeWindowMs", value));
          makeEditorNumber(group, "Fade per room (ms)", sequence.roomFadeMs ?? 1400, 0, 3000, 50,
            value => update("roomFadeMs", value));
          makeEditorSelect(group, "Lights", [["true", "Flicker"], ["false", "Steady"]], String(sequence.powerFlicker === true),
            value => update("powerFlicker", value === "true"));
          makeEditorSelect(group, "Shutdown timing and sound", [["true", "Stagger rooms and play each cue"], ["false", "Independent timing and one cue"]],
            String(sequence.staggerPowerByRoom === true), value => update("staggerPowerByRoom", value === "true"));
          const paths = [...new Set([...sounds, ...(sequence.powerLossSound ? [sequence.powerLossSound] : [])])];
          makeEditorSelect(group, "Power loss sound", [["", "No sound"], ...paths.map(path => [path, path.split("/").pop()])],
            sequence.powerLossSound, value => update("powerLossSound", value));
          makeEditorNumber(group, "Power loss volume", sequence.powerLossVolume ?? .45, 0, 1, .01, value => update("powerLossVolume", value));
          makeEditorNumber(group, "Minimum gap between room sounds (ms)", sequence.powerLossMinSpacingMs ?? 0, 0, 4000, 50,
            value => update("powerLossMinSpacingMs", value));
        }
        body.append(group);
        return;
      }
      if (hasSirens) {
        const group = document.createElement("fieldset");
        group.className = "anim-editor-event-condition";
        const legend = document.createElement("legend");
        legend.textContent = "Rotating sirens";
        group.append(legend);
        roomChoices(group, "Siren positions", sequence.beaconRoomIds ?? [], value => {
          update("beaconRoomIds", value);
          drawEffectSettings();
        });
        const beaconRooms = rooms.filter(room => sequence.beaconRoomIds?.includes(room.id));
        if (beaconRooms.length) {
          roomChoices(group, "Siren beams without a separate lamp", sequence.beaconBeamOnlyRoomIds ?? [],
            value => update("beaconBeamOnlyRoomIds", value), beaconRooms);
          const colors = document.createElement("div");
          colors.className = "anim-editor-card-body";
          const colorRow = document.createElement("div");
          colorRow.className = "anim-editor-card-body";
          const color = document.createElement("input");
          color.type = "color";
          const resetColor = document.createElement("button");
          resetColor.type = "button";
          resetColor.className = "rd-btn rd-btn-ghost anim-editor-inline-btn";
          resetColor.textContent = "Use common color";
          let selectedRoomId;
          const updateColor = value => {
            const overrides = { ...sequence.beaconColorsByRoom };
            if (value) overrides[selectedRoomId] = value;
            else delete overrides[selectedRoomId];
            update("beaconColorsByRoom", overrides);
          };
          const selectRoom = id => {
            selectedRoomId = id;
            const tint = sequence.beaconColorsByRoom?.[id];
            color.value = tint ?? def.colorHex ?? "#ff382d";
            resetColor.disabled = !tint;
            strength.value = Math.round((sequence.beaconIntensityByRoom?.[id] ?? 1) * 100);
            colorRow.hidden = !id;
          };
          makeEditorSelect(colors, "Color by siren position", [["", "Choose a position"],
            ...beaconRooms.map(room => [room.id, room.name])], "", selectRoom);
          color.addEventListener("change", () => {
            updateColor(color.value);
            resetColor.disabled = false;
          });
          resetColor.addEventListener("click", () => {
            updateColor(null);
            selectRoom(selectedRoomId);
          });
          makeEditorField(colorRow, "Tint", color);
          colorRow.append(resetColor);
          const strength = makeEditorNumber(colorRow, "Brightness (%)", 100, 0, 100, 1, value =>
            update("beaconIntensityByRoom", { ...sequence.beaconIntensityByRoom, [selectedRoomId]: (value ?? 100) / 100 }));
          selectRoom("");
          colors.append(colorRow);
          group.append(colors);
        }
        makeEditorNumber(group, "Beam reach (% of short board edge)", (sequence.beaconRadius ?? .11) * 100, 3, 30, 1,
          value => update("beaconRadius", value === null ? null : value / 100));
        makeEditorNumber(group, "Beam width (°)", sequence.beaconBeamWidth ?? 41, 10, 100, 1,
          value => update("beaconBeamWidth", value));
        const voices = [...new Set([...sounds, ...(sequence.introVoice ? [sequence.introVoice] : [])])];
        makeEditorSelect(group, "Announcement", [["", "No announcement"], ...voices.map(path => [path, path.split("/").pop()])],
          sequence.introVoice, path => update("introVoice", path));
        makeEditorNumber(group, "Announcement delay (ms)", sequence.announcementDelayMs ?? 950, 0, 10000, 50,
          value => update("announcementDelayMs", value));
        makeEditorNumber(group, "Voice volume", sequence.voiceVolume ?? .95, 0, 1, .01, value => update("voiceVolume", value));
        makeEditorNumber(group, "Alarm volume", sequence.alarmVolume ?? .45, 0, 1, .01, value => update("alarmVolume", value));
        body.append(group);
        return;
      }
      if (hasSequence) {
        const group = document.createElement("fieldset");
        group.className = "anim-editor-event-condition";
        const legend = document.createElement("legend");
        legend.textContent = "Effect sequence";
        group.append(legend);
        const sound = (key, label, emptyLabel = "No sound") => {
          const options = [...new Set([...sounds, ...(sequence[key] ? [sequence[key]] : [])])];
          makeEditorSelect(group, label, [["", emptyLabel], ...options.map(path => [path, path.split("/").pop()])],
            sequence[key], value => update(key, value));
        };
        const toggle = (key, label, enabled, disabled) => {
          makeEditorSelect(group, label, [["true", enabled], ["false", disabled]],
            String(sequence[key] === true), value => update(key, value === "true"));
        };
        toggle("keepOutside", "Outside animation", "Keep playing", "Pause with other effects");
        roomChoices(group, "Keep inside effects visible", sequence.retainAnimationIds ?? [],
          value => update("retainAnimationIds", value),
          (ctx.getInsideFxProfile(boardId)?.animations ?? []).filter(animation => animation.id !== def.id));
        const roomAnimations = ctx.getRoomFxProfile(boardId)?.animations ?? [];
        roomChoices(group, "Keep room effects visible", sequence.retainRoomAnimationIds ?? [],
          value => update("retainRoomAnimationIds", value), roomAnimations);
        makeEditorNumber(group, "Audio preparation time (ms)", sequence.audioLeadMs ?? 1100, 0, 3000, 50,
          value => update("audioLeadMs", value));
        makeEditorNumber(group, "Audio offset (ms)", sequence.audioOffsetMs ?? 0, -450, 450, 10,
          value => update("audioOffsetMs", value));
        makeEditorNumber(group, "Staggered shutdown window (ms)", sequence.fadeWindowMs ?? 0, 0, 15000, 100,
          value => update("fadeWindowMs", value));
        makeEditorNumber(group, "Fade per room (ms)", sequence.roomFadeMs ?? 0, 0, 3000, 50,
          value => update("roomFadeMs", value));
        toggle("powerFlicker", "Lights", "Flicker", "Steady");
        if (def.assetRef === "ship-breakup") {
          const usesActiveLights = Array.isArray(sequence.powerLightAnimationIds);
          makeEditorSelect(group, "Lighting before the outage",
            [["active", "Use active room lights"], ["all", "Light all affected rooms"]],
            usesActiveLights ? "active" : "all", value => {
              update("powerLightAnimationIds", value === "active"
                ? roomAnimations.filter(animation => ["power-light", "generator-status"].includes(animation.assetRef))
                  .map(animation => animation.id)
                : null);
              drawEffectSettings();
            });
          if (usesActiveLights) {
            roomChoices(group, "Room animations that supply power lighting", sequence.powerLightAnimationIds,
              value => update("powerLightAnimationIds", value), roomAnimations);
            toggle("staggerPowerByRoom", "Shutdown timing and sound", "Stagger rooms and play each cue", "Independent timing and one cue");
            sound("powerLossSound", "Power loss sound");
            makeEditorNumber(group, "Power loss volume", sequence.powerLossVolume ?? .45, 0, 1, .01,
              value => update("powerLossVolume", value));
            makeEditorNumber(group, "Minimum gap between room sounds (ms)", sequence.powerLossMinSpacingMs ?? 0, 0, 4000, 50,
              value => update("powerLossMinSpacingMs", value));
          }
          makeEditorNumber(group, "Detonation phase (ms)", sequence.durationMs ?? 18000, 4000, 60000, 100, value => update("durationMs", value));
          const sirens = (ctx.getInsideFxProfile(boardId)?.animations ?? []).filter(animation => animation.assetRef === "warning-beacons");
          makeEditorSelect(group, "Rotating lights during self-destruct", [["", "Off"], ...sirens.map(source => [source.id, source.name])],
            sequence.warningBeaconAnimationId, value => {
              update("warningBeaconAnimationId", value);
              drawEffectSettings();
            });
          const siren = sirens.find(source => source.id === sequence.warningBeaconAnimationId);
          const beaconRooms = rooms.filter(room => siren?.sequence?.beaconRoomIds?.includes(room.id));
          if (beaconRooms.length) {
            let selectedRoomId;
            const strength = makeEditorNumber(group, "Brightness during self-destruct (%)", 100, 0, 100, 1, value =>
              update("warningBeaconIntensityByRoom", {
                ...sequence.warningBeaconIntensityByRoom, [selectedRoomId]: (value ?? 100) / 100,
              }));
            const select = makeEditorSelect(group, "Adjust self-destruct siren brightness", [["", "Choose a position"],
              ...beaconRooms.map(room => [room.id, room.name])], "", id => {
              selectedRoomId = id;
              strength.value = Math.round((sequence.warningBeaconIntensityByRoom?.[id] ?? 1) * 100);
              strength.disabled = !id;
            });
            strength.disabled = true;
            group.insertBefore(select.parentElement, strength.parentElement);
          }
          const abort = sequence.jumpAbort ?? {};
          const jumps = (ctx.getInsideFxProfile(boardId)?.animations ?? []).filter(animation => animation.assetType === "coded" &&
            animation.assetRef === "hyperspace-jump");
          const updateAbort = (key, value) => update("jumpAbort", { ...sequence.jumpAbort, [key]: value });
          makeEditorSelect(group, "Interrupt hyperspace jump", [["", "Off"], ...jumps.map(jump => [jump.id, jump.name])],
            abort.jumpAnimationId, value => { updateAbort("jumpAnimationId", value); drawEffectSettings(); });
          if (abort.jumpAnimationId) {
            makeEditorNumber(group, "Abort on simultaneous round value", abort.roundValue, 0, 15, 1,
              value => updateAbort("roundValue", value), "Only interrupt a running jump");
            const voices = [...new Set([...sounds, ...(abort.voice ? [abort.voice] : [])])];
            makeEditorSelect(group, "Jump abort announcement", [["", "No announcement"], ...voices.map(path => [path, path.split("/").pop()])],
              abort.voice, value => updateAbort("voice", value));
            makeEditorNumber(group, "Jump abort announcement window (ms)", abort.voiceWindowMs ?? 4800, 500, 20000, 50,
              value => updateAbort("voiceWindowMs", value));
            makeEditorSelect(group, "After the jump abort announcement",
              [["true", "Play systems failure announcement"], ["false", "End announcement"]],
              String(abort.continueWithBreakupVoice !== false),
              value => updateAbort("continueWithBreakupVoice", value === "true"));
            makeEditorNumber(group, "Jump power loss (ms)", abort.collapseMs ?? 1750, 600, 60000, 50,
              value => updateAbort("collapseMs", value));
            makeEditorNumber(group, "Jump audio crossfade (ms)", abort.audioFadeMs ?? 900, 100, 2500, 50,
              value => updateAbort("audioFadeMs", value));
          }
          toggle("keepAlarm", "Alarm after the explosion phase", "Keep playing", "Finish current sample");
          const styles = window.TT_BEAMER_EFFECT_SEQUENCE.detonationStyles;
          roomChoices(group, "Explosion styles", sequence.detonationStyles ?? [],
            value => update("detonationStyles", value), styles);
          makeEditorNumber(group, "Detonation variation", sequence.detonationVariation ?? .8, 0, 1, .05,
            value => update("detonationVariation", value));
          for (const style of styles.filter(style => style.soundKey)) {
            sound(style.soundKey, style.name + " sound", "Use default explosion sound");
          }
          sound("alternateImpactSound", "Alternate explosion sound");
          sound("crackSound", "Sharp explosion accent");
          makeEditorNumber(group, "Explosions with a sharp accent", sequence.crackCount ?? 0, 0, 12, 1,
            value => update("crackCount", value));
          makeEditorNumber(group, "Sharp accent volume", sequence.crackVolume ?? .8, 0, 1, .01,
            value => update("crackVolume", value));
          sound("hullSound", "Hull breakup sound");
          makeEditorNumber(group, "Hull volume", sequence.hullVolume ?? .34, 0, 1, .01, value => update("hullVolume", value));
          sound("breakupVoice", "Systems failure announcement");
          makeEditorNumber(group, "Announcement window (ms)", sequence.breakupVoiceWindowMs ?? 6400, 800, 20000, 50,
            value => update("breakupVoiceWindowMs", value));
          makeEditorNumber(group, "Announcement mix window (ms)", sequence.breakupMixMs ?? sequence.breakupVoiceWindowMs ?? 6400,
            0, 20000, 50, value => update("breakupMixMs", value));
          makeEditorNumber(group, "Voice volume", sequence.voiceVolume ?? .9, 0, 1, .01, value => update("voiceVolume", value));
          makeEditorNumber(group, "Number of explosions", sequence.detonationCount ?? 16, 1, 36, 1, value => update("detonationCount", value));
          makeEditorNumber(group, "Explosions per wave (up to)", sequence.maxParallel ?? 3, 1, 4, 1, value => update("maxParallel", value));
          roomChoices(group, "Explosion locations", sequence.explosionRoomIds ?? [],
            value => update("explosionRoomIds", value));
          const sectors = document.createElement("details");
          const sectorTitle = document.createElement("summary");
          sectorTitle.textContent = "Flash and intruder alert areas";
          const sectorList = document.createElement("div");
          sectorList.className = "anim-editor-card-body";
          sectors.append(sectorTitle, sectorList);
          const renderSectors = (opened = -1) => {
            const groups = Array.isArray(sequence.flashGroups) ? sequence.flashGroups : [];
            sectorList.replaceChildren();
            groups.forEach((entry, index) => {
              const details = document.createElement("details");
              details.open = index === opened;
              const heading = document.createElement("summary");
              heading.textContent = entry.name || `Area ${index + 1}`;
              details.append(heading);
              const edit = changes => update("flashGroups", sequence.flashGroups.map((item, pos) =>
                pos === index ? { ...item, ...changes } : item));
              const name = document.createElement("input");
              name.type = "text";
              name.maxLength = 80;
              name.value = entry.name ?? "";
              name.addEventListener("change", () => {
                heading.textContent = name.value.trim() || `Area ${index + 1}`;
                edit({ name: name.value.trim() });
              });
              makeEditorField(details, "Area name", name);
              roomChoices(details, "Rooms and corridors", entry.roomIds ?? [], roomIds => edit({ roomIds }));
              const remove = document.createElement("button");
              remove.type = "button";
              remove.className = "rd-btn rd-btn-ghost anim-editor-inline-btn";
              remove.textContent = "Remove flash area";
              remove.addEventListener("click", () => {
                update("flashGroups", sequence.flashGroups.filter((_, pos) => pos !== index));
                renderSectors();
              });
              details.append(remove);
              sectorList.append(details);
            });
            const add = document.createElement("button");
            add.type = "button";
            add.className = "rd-btn rd-btn-ghost anim-editor-inline-btn";
            add.textContent = "Add flash area";
            add.addEventListener("click", () => {
              update("flashGroups", [...(sequence.flashGroups ?? []), { name: `Area ${groups.length + 1}`, roomIds: [] }]);
              renderSectors(groups.length);
            });
            sectorList.append(add);
          };
          renderSectors();
          makeEditorNumber(sectors, "Intruder alert brightness", sequence.intruderAlertIntensity ?? 0, 0, 1, .01,
            value => update("intruderAlertIntensity", value));
          group.append(sectors);
          roomChoices(group, "Rooms with sparks", sequence.sparkRoomIds ?? [], value => update("sparkRoomIds", value));
          roomChoices(group, "Corridors with sparks", sequence.sparkCorridorIds ?? [], value => update("sparkCorridorIds", value));
          makeEditorNumber(group, "Spark bursts", sequence.sparkBurstCount ?? 0, 0, 40, 1,
            value => update("sparkBurstCount", value));
          makeEditorNumber(group, "Spark brightness", sequence.sparkIntensity ?? .8, 0, 1, .01,
            value => update("sparkIntensity", value));
          makeEditorNumber(group, "Seconds between sparks after the last blast (0 for off)", (sequence.afterSparkIntervalMs ?? 0) / 1000,
            0, 30, .1, value => update("afterSparkIntervalMs", value ? Math.round(value * 1000) : 0));
          makeEditorNumber(group, "Spark brightness after the last blast", sequence.afterSparkIntensity ?? .63, 0, 1, .01,
            value => update("afterSparkIntensity", value));
          roomChoices(group, "Rooms burning after the last wave", sequence.aftermathRoomIds ?? [],
            value => update("aftermathRoomIds", value));
          makeEditorNumber(group, "Ignition window for remaining rooms (ms)", sequence.fireSpreadMs ?? 3000, 500, 8000, 50,
            value => update("fireSpreadMs", value));
          const fireGif = sequence.fireGif || gifs[0] || "";
          const fireGifOptions = [["", "Off (no GIF)"], ...[...new Set([fireGif, ...gifs].filter(Boolean))].map(path => [path, path.split("/").pop()])];
          makeEditorSelect(group, "Fire GIF", fireGifOptions,
            fireGif, value => update("fireGif", value));
          makeEditorSelect(group, "Fire background sound from room animation", [["", "Off"],
            ...roomAnimations.map(animation => [animation.id, animation.name])],
            sequence.fireAmbienceAnimationId ?? "", value => update("fireAmbienceAnimationId", value));
        } else {
          makeEditorNumber(group, "Countdown (seconds)", sequence.countdownSeconds ?? 10, 1, 10, 1, value => update("countdownSeconds", value));
          makeEditorSelect(group, "Countdown on board", [["true", "Show"], ["false", "Hide"]],
            String(sequence.showCountdown !== false), value => update("showCountdown", value === "true"));
          toggle("keepAlarm", "Alarm after the jump", "Keep playing", "Finish current sample");
          makeEditorNumber(group, "Travel speed after jump", sequence.cruiseSpeed ?? 2.2, .25, 6, .05,
            value => update("cruiseSpeed", value));
          makeEditorSelect(group, "Pulse direction", [["right-to-left", "Right to left"], ["left-to-right", "Left to right"]],
            sequence.pulseDirection ?? "right-to-left", value => update("pulseDirection", value));
          makeEditorNumber(group, "First pulse interval (ms)", sequence.earlyPulseMs ?? 3000, 800, 7000, 10,
            value => update("earlyPulseMs", value));
          makeEditorNumber(group, "Final countdown pulse interval (ms)", sequence.latePulseMs ?? 260, 160, 7000, 10,
            value => update("latePulseMs", value));
          makeEditorNumber(group, "First pulse travel time (ms)", sequence.earlyTravelMs ?? 950, 300, 1600, 10,
            value => update("earlyTravelMs", value));
          makeEditorNumber(group, "Final pulse travel time (ms)", sequence.lateTravelMs ?? 280, 140, 1600, 10,
            value => update("lateTravelMs", value));
          makeEditorNumber(group, "Cruise pulse interval (ms)", sequence.cruisePulseMs ?? 1000, 500, 10000, 10,
            value => update("cruisePulseMs", value));
          makeEditorNumber(group, "Outside speed multiplier", sequence.outsideSpeed ?? 1, 1, 4, .05,
            value => update("outsideSpeed", value));
          makeEditorNumber(group, "Outside intensity multiplier", sequence.outsideIntensity ?? 1, 1, 2.5, .01,
            value => update("outsideIntensity", value));
          roomChoices(group, "Flickering rooms and corridors", sequence.lightRoomIds ?? [],
            value => update("lightRoomIds", value));
          makeEditorNumber(group, "Room and corridor flicker intensity", sequence.lightFlickerAmount ?? 0, 0, 1, .01,
            value => update("lightFlickerAmount", value));
          makeEditorNumber(group, "Hull pulse brightness", sequence.hullGlow ?? 0, 0, 1, .01,
            value => update("hullGlow", value));
          makeEditorNumber(group, "Hull pulses per second", sequence.hullPulseHz ?? .50, .2, 3, .05,
            value => update("hullPulseHz", value));
          sound("introVoice", "Announcement before countdown");
          makeEditorNumber(group, "Announcement before countdown (ms)", sequence.introDurationMs ?? 3200, 500, 8000, 50,
            value => update("introDurationMs", value));
          sound("countdownVoice", "Countdown voice (one second per digit, zero first)");
          sound("jumpVoice", "Jump announcement at zero", "Use countdown voice");
          makeEditorNumber(group, "Jump announcement window (ms)", sequence.jumpVoiceWindowMs ?? 2200, 500, 7000, 50,
            value => update("jumpVoiceWindowMs", value));
          makeEditorNumber(group, "Voice volume", sequence.voiceVolume ?? .75, 0, 1, .01, value => update("voiceVolume", value));
        }
        sound("impactSound", def.assetRef === "ship-breakup" ? "Explosion sound" : "Jump sound");
        makeEditorNumber(group, "Impact volume", sequence.impactVolume ?? .5, 0, 1, .01, value => update("impactVolume", value));
        makeEditorNumber(group, "Alarm volume", sequence.alarmVolume ?? .4, 0, 1, .01, value => update("alarmVolume", value));
        body.append(group);
      }
    }

    if (!hasGroupedLights) {
      card.addEventListener("toggle", async () => {
        if (!card.open) return;
        try {
          const assets = window.TT_BEAMER_RUNTIME_ANIMATION_EDITOR_EDIT_PANE_ASSET_PICKER;
          const [paths, firePaths] = await Promise.all([
            assets.fetchSoundResources(["mp3", "wav", "ogg", "m4a"]),
            assets.fetchAnimationResources("gif"),
          ]);
          sounds = paths;
          gifs = firePaths;
          if (card.isConnected) drawEffectSettings();
        } catch { /* Saved sequence settings remain editable while catalogs are unavailable. */ }
      });
    }
    drawEffectSettings();
    return card;
  }

  // Unified Camera automation card — identical structure, title, and full set of
  // trigger options on EVERY animation (Room, Inside, Outside; Coded, GIF, MP4).
  // Maps cleanly onto the existing `cameraTrigger` (simple object / object-move)
  // and `cameraEvent` (multi-condition / track rules) persistence fields.
  function buildCameraAutomationCard(scope, def, boardId) {
    const card = document.createElement("details");
    card.className = "anim-editor-card anim-editor-card-collapsible";
    const summary = document.createElement("summary");
    summary.className = "anim-editor-card-summary";
    const summaryTitle = document.createElement("span");
    summaryTitle.textContent = "Camera automation";
    const summaryPill = document.createElement("span");
    summaryPill.className = "anim-editor-card-pill is-off";
    summary.append(summaryTitle, summaryPill);
    card.append(summary);

    const rooms = ctx.getBoard(boardId)?.rooms ?? [];
    let models = cachedCameraModels ?? [];

    // Resolve initial unified mode from saved `cameraTrigger` or `cameraEvent`.
    let mode = "";
    let triggerDraft = null;
    let eventRule = null;
    if (def.cameraTrigger?.kind === "projection-object-move") {
      mode = "object-move";
      triggerDraft = structuredClone(def.cameraTrigger);
    } else if (def.cameraTrigger?.modelId && def.cameraTrigger?.className) {
      mode = "object";
      triggerDraft = structuredClone(def.cameraTrigger);
    } else if (def.cameraEvent?.conditions?.length) {
      mode = def.cameraEvent.mode || "once";
      eventRule = structuredClone(def.cameraEvent);
    }

    const modeOptions = [
      ["", "Off (manual only)"],
      ["object", "Follow detected object"],
      ...(scope === "room" ? [
        ["object-move", "When movable object moves"],
        ["while", "While an object is in the room (multi-condition)"],
      ] : []),
      ["hold", "While object counts / track-meet match"],
      ["entry", "Each time conditions match"],
      ["once", "Once per game"],
      ["track-hold", "While track conditions match"],
      ["track-entry", "Each time a track reaches a value"],
    ];

    const conditionFor = nextMode => nextMode === "while" || nextMode === "hold" || nextMode === "entry"
      ? {
        kind: nextMode === "while" ? "presence" : "count",
        modelId: models.length === 1 ? models[0].id : "",
        className: "",
        minConfidence: .8,
        ...(nextMode !== "while" && { minCount: 1 }),
      }
      : { kind: "track", track: "round", value: 0 };

    const body = document.createElement("div");
    body.className = "anim-editor-card-body";

    function syncPill() {
      if (mode === "object") {
        if (triggerDraft?.modelId && triggerDraft?.className) {
          const modelLabel = models.find(m => m.id === triggerDraft.modelId)?.name || triggerDraft.modelId;
          summaryPill.textContent = `Active · ${modelLabel} · ${triggerDraft.className}`;
          summaryPill.className = "anim-editor-card-pill is-active";
        } else {
          summaryPill.textContent = "Incomplete · select class";
          summaryPill.className = "anim-editor-card-pill is-delegated";
        }
        return;
      }
      if (mode === "object-move") {
        summaryPill.textContent = "Active · Movable object moved";
        summaryPill.className = "anim-editor-card-pill is-active";
        return;
      }
      if (eventRule) {
        const desc = summarizeCameraEvent(eventRule);
        if (eventRule.enabled === false) {
          summaryPill.textContent = `Paused · ${desc}`;
          summaryPill.className = "anim-editor-card-pill is-delegated";
        } else {
          summaryPill.textContent = `Active · ${desc}`;
          summaryPill.className = "anim-editor-card-pill is-active";
        }
        return;
      }
      const builtinTrack = describeBuiltinTrackRule(scope, def, boardId);
      if (builtinTrack) {
        summaryPill.textContent = "Built-in track rule";
        summaryPill.className = "anim-editor-card-pill is-delegated";
      } else {
        summaryPill.textContent = "Off";
        summaryPill.className = "anim-editor-card-pill is-off";
      }
    }

    function saveTrigger() {
      if (mode === "object-move") {
        const roomIds = Array.isArray(triggerDraft?.roomIds) ? triggerDraft.roomIds : [];
        patchAnimation(scope, boardId, def.id, {
          cameraEvent: null,
          cameraTrigger: {
            kind: "projection-object-move",
            minMoveDistance: Math.max(0.005, Math.min(1, Number(triggerDraft?.minMoveDistance) || 0.08)),
            ...(roomIds.length && { roomIds }),
            ...(triggerDraft?.dockChangeOnly === true && { dockChangeOnly: true }),
          },
        });
        syncPill();
        return;
      }
      const modelId = String(triggerDraft?.modelId || "").trim();
      const className = String(triggerDraft?.className || "").trim();
      const clearClassName = triggerDraft?.clearClassName && triggerDraft.clearClassName !== className
        ? triggerDraft.clearClassName : "";
      const slotClusters = triggerDraft?.slotClusters && Object.keys(triggerDraft.slotClusters).length
        ? triggerDraft.slotClusters : null;
      const roomIds = Array.isArray(triggerDraft?.roomIds) ? triggerDraft.roomIds : [];
      patchAnimation(scope, boardId, def.id, {
        ...(modelId && className && { cameraEvent: null }),
        cameraTrigger: modelId && className ? {
          modelId,
          className,
          minConfidence: Number.isFinite(triggerDraft?.minConfidence) ? triggerDraft.minConfidence : 0.62,
          verificationOpacity: Number.isFinite(triggerDraft?.verificationOpacity) ? triggerDraft.verificationOpacity : null,
          ...(triggerDraft?.soundRule === "count-increase" && { soundRule: "count-increase" }),
          ...(clearClassName && { clearClassName }),
          ...(slotClusters && { slotClusters }),
          ...(roomIds.length && { roomIds }),
        } : null,
      });
      syncPill();
    }

    function saveEvent() {
      patchAnimation(scope, boardId, def.id, {
        cameraEvent: eventRule ? structuredClone(eventRule) : null,
        ...(eventRule && { cameraTrigger: null }),
      });
      syncPill();
    }

    makeEditorSelect(card, "Trigger mode", modeOptions, mode, nextMode => {
      mode = nextMode;
      if (!mode) {
        triggerDraft = null;
        eventRule = null;
        patchAnimation(scope, boardId, def.id, { cameraTrigger: null, cameraEvent: null });
        syncPill();
        drawBody();
      } else if (mode === "object") {
        eventRule = null;
        triggerDraft = {
          modelId: models.length === 1 ? models[0].id : "",
          className: "",
          minConfidence: 0.62,
          verificationOpacity: null,
          soundRule: "start",
          clearClassName: "",
          slotClusters: null,
          roomIds: [],
        };
        saveTrigger();
        drawBody();
      } else if (mode === "object-move") {
        eventRule = null;
        triggerDraft = { kind: "projection-object-move", minMoveDistance: 0.08, roomIds: [], dockChangeOnly: false };
        saveTrigger();
        drawBody();
      } else {
        triggerDraft = null;
        const durationMs = mode === "once" || mode === "entry" || mode === "track-entry" ? 6000 : null;
        eventRule = {
          mode,
          conditions: [conditionFor(mode)],
          logic: "all",
          roomIds: [],
          durationMs,
          frames: 4,
          stableMs: 1400,
          windowMs: 7000,
        };
        saveEvent();
        drawBody();
      }
    });
    card.append(body);

    function drawBody() {
      body.replaceChildren();
      syncPill();

      if (!mode) {
        const builtinTrack = describeBuiltinTrackRule(scope, def, boardId);
        if (builtinTrack) {
          const notice = document.createElement("div");
          notice.className = "anim-editor-trigger-notice";
          const p = document.createElement("p");
          p.textContent = `Triggered automatically by board track rule: ${builtinTrack}. Choose any Trigger mode above to customize or override it.`;
          notice.append(p);
          body.append(notice);
        }
        return;
      }

      if (mode === "object-move") {
        const distPct = Number.isFinite(triggerDraft?.minMoveDistance)
          ? Number((triggerDraft.minMoveDistance * 100).toFixed(1)) : 8;
        makeEditorNumber(body, "Minimum move distance (%)", distPct, 0.5, 100, 0.5, value => {
          triggerDraft.minMoveDistance = Math.max(0.005, Math.min(1, (value ?? 8) / 100));
          saveTrigger();
        });
        const dockCb = document.createElement("input");
        dockCb.type = "checkbox";
        dockCb.checked = triggerDraft?.dockChangeOnly === true;
        dockCb.addEventListener("change", () => {
          triggerDraft.dockChangeOnly = dockCb.checked;
          saveTrigger();
        });
        makeEditorField(body, "Only when dock changes", dockCb, { inlineCheckbox: true });
        buildMultiChecklist(body, "Target rooms / objects (optional)", triggerDraft?.roomIds ?? [], roomIds => {
          triggerDraft.roomIds = roomIds;
          saveTrigger();
        }, rooms);
        return;
      }

      if (mode === "object") {
        const modelOptions = models.map(m => [m.id, m.name]);
        if (triggerDraft?.modelId && !models.some(m => m.id === triggerDraft.modelId)) {
          modelOptions.push([triggerDraft.modelId, `${triggerDraft.modelId} (saved)`]);
        }
        const modelSelect = makeEditorSelect(body, "Trained model", [["", "Select a model"], ...modelOptions],
          triggerDraft?.modelId ?? "", modelId => {
            const nextClasses = models.find(m => m.id === modelId)?.classes ?? [];
            triggerDraft.modelId = modelId;
            if (!nextClasses.includes(triggerDraft.className)) triggerDraft.className = "";
            if (!nextClasses.includes(triggerDraft.clearClassName)) triggerDraft.clearClassName = "";
            saveTrigger();
            drawBody();
          });
        modelSelect.name = "modelId";

        const classes = models.find(m => m.id === triggerDraft?.modelId)?.classes ?? [];
        const classChoices = [...new Set([...classes, ...(triggerDraft?.className ? [triggerDraft.className] : [])])];
        const classSelect = makeEditorSelect(body, "Detected class", [["", "Select a class"], ...classChoices.map(c => [c, c])],
          triggerDraft?.className ?? "", className => {
            triggerDraft.className = className;
            saveTrigger();
          });
        classSelect.name = "className";
        classSelect.disabled = !triggerDraft?.modelId;

        const clearChoices = [...new Set([...classes, ...(triggerDraft?.clearClassName ? [triggerDraft.clearClassName] : [])])];
        const clearSelect = makeEditorSelect(body, "Clear on opposite class (optional)", [["", "None"], ...clearChoices.map(c => [c, c])],
          triggerDraft?.clearClassName ?? "", clearClassName => {
            triggerDraft.clearClassName = clearClassName;
            saveTrigger();
          });
        clearSelect.name = "clearClassName";
        clearSelect.disabled = !triggerDraft?.modelId;

        makeEditorNumber(body, "Minimum confidence", triggerDraft?.minConfidence ?? 0.62, 0.25, 1, 0.01, value => {
          triggerDraft.minConfidence = value ?? 0.62;
          saveTrigger();
        });
        if (scope === "room") {
          makeEditorNumber(body, "Verification opacity (optional)", triggerDraft?.verificationOpacity, 0.1, 1, 0.01, value => {
            triggerDraft.verificationOpacity = value;
            saveTrigger();
          }, "Keep animation opacity");
          buildMultiChecklist(body, "Target rooms (optional)", triggerDraft?.roomIds ?? [], roomIds => {
            triggerDraft.roomIds = roomIds;
            saveTrigger();
          }, rooms);
          const slotInput = document.createElement("input");
          slotInput.type = "text";
          slotInput.placeholder = "e.g. P01=S01, P02=S02, P03=S03";
          slotInput.value = triggerDraft?.slotClusters
            ? Object.entries(triggerDraft.slotClusters).map(([slot, cluster]) => `${slot}=${cluster}`).join(", ")
            : "";
          slotInput.addEventListener("change", () => {
            const parsed = Object.fromEntries(slotInput.value.split(",")
              .map(pair => pair.split("=").map(part => part.trim()))
              .filter(([slot, cluster]) => slot && cluster));
            triggerDraft.slotClusters = Object.keys(parsed).length ? parsed : null;
            saveTrigger();
          });
          makeEditorField(body, "Slot to cluster mapping (optional)", slotInput);
        }
        makeEditorSelect(body, "Play sound when", [
          ["start", "The animation starts"],
          ["count-increase", "The count increases on the board"],
        ], triggerDraft?.soundRule ?? "start", soundRule => {
          triggerDraft.soundRule = soundRule;
          saveTrigger();
        });
        return;
      }

      // Multi-condition / Track / Room-presence Camera Event modes
      if (!eventRule) return;
      const settings = patch => { Object.assign(eventRule, patch); saveEvent(); };
      const oneShot = eventRule.mode === "once" || eventRule.mode === "entry" || eventRule.mode === "track-entry";
      makeEditorSelect(body, "Automation status", [["true", "Enabled"], ["false", "Paused"]],
        eventRule.enabled !== false, value => settings({ enabled: value === "true" }));
      if (eventRule.mode === "once" || eventRule.mode === "entry" || eventRule.mode === "hold" || eventRule.mode === "while") {
        makeEditorSelect(body, "Match", [["all", "All conditions"], ["any", "Any condition"]], eventRule.logic || "all",
          logic => settings({ logic }));
      }
      if (scope === "room") {
        const label = eventRule.mode === "while" ? "Eligible rooms (empty allows any room)" : "Target rooms";
        buildMultiChecklist(body, label, eventRule.roomIds ?? [], roomIds => settings({ roomIds }), rooms);
        if (eventRule.mode !== "while") {
          makeEditorNumber(body, "Start delay (ms)", eventRule.delayMs ?? 0, 0, 60000, 100, delayMs => settings({ delayMs }));
        }
      }
      if (eventRule.mode === "while") {
        const profiles = [
          ["room", "Room", ctx.getRoomFxProfile(boardId)],
          ["inside", "Inside", ctx.getInsideFxProfile(boardId)],
          ["outside", "Outside", ctx.getOutsideFxProfile(boardId)],
        ];
        const choices = profiles.flatMap(([sourceScope, label, profile]) => (profile?.animations ?? [])
          .filter(animation => sourceScope !== scope || animation.id !== def.id)
          .map(animation => [JSON.stringify([sourceScope, animation.id]), `${label} · ${animation.name}`]));
        const gate = eventRule.animationGate;
        const selected = gate ? JSON.stringify([gate.scope, gate.animationId]) : "";
        if (selected && !choices.some(([key]) => key === selected)) choices.push([selected, "Missing animation"]);
        makeEditorSelect(body, "Linked animation", [["", "None"], ...choices], selected, value => {
          const [sourceScope, animationId] = value ? JSON.parse(value) : [];
          settings({ animationGate: value ? { scope: sourceScope, animationId, timing: gate?.timing ?? "after-start" } : null });
          drawBody();
        });
        if (gate) {
          makeEditorSelect(body, "Allow this effect", [["before-start", "Before the linked animation first starts"],
            ["after-start", "After the linked animation first starts"]], gate.timing || "after-start",
          timing => settings({ animationGate: { ...gate, timing } }));
        }
      }
      if (oneShot) {
        makeEditorNumber(body, "Duration (ms)", eventRule.durationMs, 1000, 60000, 100, durationMs => settings({ durationMs }),
          eventRule.mode === "once" ? "Until cleared" : "6000");
        const group = document.createElement("input");
        group.type = "text";
        group.maxLength = 80;
        group.pattern = "[A-Za-z0-9._\\-]*";
        group.value = eventRule.exclusiveGroup ?? "";
        group.addEventListener("change", () => {
          if (group.reportValidity()) settings({ exclusiveGroup: group.value.trim() });
        });
        makeEditorField(body, "Exclusive group (optional)", group);
      }
      if (scope !== "room" && eventRule.mode !== "while") {
        makeEditorSelect(body, "Other animations", [["false", "Keep playing"], ["true", "Suspend while active"]],
          eventRule.suppressOthers === true, value => settings({ suppressOthers: value === "true" }));
      }
      if (oneShot || (scope !== "room" && eventRule.mode !== "while")) {
        makeEditorNumber(body, "Event priority", eventRule.priority ?? 0, 0, 99, 1, priority => settings({ priority }));
      }
      if (scope === "room") {
        const other = (ctx.getRoomFxProfile(boardId)?.animations ?? []).filter(animation => animation.id !== def.id);
        makeEditorSelect(body, "Hide this animation while active", [["", "None"], ...other.map(animation => [animation.id, animation.name])],
          eventRule.replacesAnimationId, replacesAnimationId => settings({ replacesAnimationId }));
      }
      if (eventRule.conditions.some(condition => condition.kind !== "track")) {
        makeEditorNumber(body, "Confirmations in camera frames", eventRule.frames, 2, 20, 1, frames => settings({ frames }));
        makeEditorNumber(body, "Minimum confirmation time (ms)", eventRule.stableMs, 0, 10000, 100, stableMs => settings({ stableMs }));
      }
      if (eventRule.conditions.some(condition => condition.kind === "replacement")) {
        makeEditorNumber(body, "Maximum time between changes (ms)", eventRule.windowMs, 1000, 30000, 100,
          windowMs => settings({ windowMs }));
      }

      eventRule.conditions.forEach((condition, index) => {
        const wrapper = document.createElement("fieldset");
        wrapper.className = "anim-editor-event-condition";
        const update = patch => { Object.assign(condition, patch); saveEvent(); };
        body.append(wrapper);
        if (eventRule.mode === "once" || eventRule.mode === "entry" || eventRule.mode === "hold") {
          const kindOptions = eventRule.mode === "hold"
            ? [["count", "Minimum visible object count"], ["track-meet", "Track marker meets target class"]]
            : [
              ["replacement", "An object appears and another disappears in its room"],
              ["count", "Minimum visible object count"],
              ["track-meet", "Track marker meets target class"],
              ["track", "Track reaches a value"],
            ];
          makeEditorSelect(wrapper, "Condition", kindOptions, condition.kind, kind => {
            eventRule.conditions[index] = kind === "track" ? { kind, track: "round", value: 0 }
              : kind === "track-meet" ? { kind, modelId: condition.modelId || (models.length === 1 ? models[0].id : ""), className: "track-marker", targetClasses: [], minConfidence: .55 }
              : { kind, modelId: condition.modelId || (models.length === 1 ? models[0].id : ""), className: "", minConfidence: .8, ...(kind === "count" && { minCount: 1 }) };
            saveEvent();
            drawBody();
          });
        }
        if (condition.kind === "track") {
          const label = eventRule.mode === "track-entry" ? index === 0 ? "Trigger and reset track" : "Required track" : "Track";
          makeEditorSelect(wrapper, label, [["round", "Round"], ["self-destruct", "Self-destruct"]], condition.track, track => {
            update({ track, value: 0 });
            drawBody();
          });
          const limit = condition.track === "round" ? 15 : 6;
          const values = Array.from({ length: limit + 1 }, (_, value) => [String(value), String(value)]);
          if (condition.track === "self-destruct") values.unshift(["inactive", "Inactive"]);
          makeEditorSelect(wrapper, "Comparison", [["equal", "Equals"], ["not-equal", "Does not equal"]],
            condition.comparison ?? "equal", comparison => update({ comparison }));
          makeEditorSelect(wrapper, "Value", values, condition.value === null ? "inactive" : (condition.value ?? 0),
            value => update({ value: value === "inactive" ? null : Number(value) }));
        } else {
          const modelOptions = models.map(model => [model.id, model.name]);
          if (condition.modelId && !models.some(model => model.id === condition.modelId)) {
            modelOptions.push([condition.modelId, condition.modelId]);
          }
          makeEditorSelect(wrapper, "Trained model", [["", "Select a model"], ...modelOptions], condition.modelId, modelId => {
            update({ modelId, className: "", addedClass: "", removedClass: "" });
            drawBody();
          });
          const classes = models.find(model => model.id === condition.modelId)?.classes ?? [];
          const classField = (label, key) => {
            const current = condition[key];
            const choices = [...new Set([...classes, ...(current ? [current] : [])])];
            makeEditorSelect(wrapper, label, [["", "Select a class"], ...choices.map(name => [name, name])],
              current, name => update({ [key]: name }));
          };
          if (condition.kind === "replacement") {
            classField("Object added", "addedClass");
            classField("Object removed", "removedClass");
          } else if (condition.kind === "track-meet") {
            classField("Runner class", "className");
            const currentTargets = Array.isArray(condition.targetClasses) ? condition.targetClasses : [];
            const targetChoices = [...new Set([...classes, ...currentTargets])];
            buildMultiChecklist(wrapper, "Target classes", currentTargets,
              targetClasses => update({ targetClasses }),
              targetChoices.map(name => ({ id: name, name })));
          } else {
            classField("Detected class", "className");
          }
          makeEditorNumber(wrapper, "Minimum confidence", condition.minConfidence ?? .8, .25, 1, .01,
            minConfidence => update({ minConfidence }));
          if (condition.kind === "count") {
            makeEditorNumber(wrapper, "Minimum object count", condition.minCount ?? 1, 1, 200, 1,
              minCount => update({ minCount }));
            const boardTrack = ctx.getBoard(boardId)?.cameraTracks?.timeTrack;
            const regionChoices = [["", "Anywhere on board"]];
            if (boardTrack || condition.region === "track") {
              regionChoices.push(["track", boardTrack?.label ? `${boardTrack.label} only` : "Board track strip only"]);
            }
            regionChoices.push(["rooms", "Selected rooms / zones only"]);
            makeEditorSelect(wrapper, "Detection area", regionChoices, condition.region ?? "", region => {
              if (region === "track") {
                condition.region = "track";
                delete condition.roomIds;
              } else if (region === "rooms") {
                condition.region = "rooms";
                condition.roomIds = Array.isArray(condition.roomIds) ? condition.roomIds : [];
              } else {
                delete condition.region;
                delete condition.roomIds;
              }
              saveEvent();
              drawBody();
            });
            if (condition.region === "rooms") {
              const detectionZones = rooms.filter(room => !room?.meta?.projectionObject);
              const existingIds = new Set(detectionZones.map(room => room.id));
              const savedIds = Array.isArray(condition.roomIds) ? condition.roomIds : [];
              const missing = savedIds.filter(id => !existingIds.has(id)).map(id => ({ id, name: id }));
              buildMultiChecklist(wrapper, "Detection rooms / zones", savedIds, roomIds => update({ roomIds }),
                [...detectionZones, ...missing]);
            }
          }
        }
        if (eventRule.conditions.length > 1) {
          const remove = document.createElement("button");
          remove.type = "button";
          remove.className = "rd-btn rd-btn-ghost anim-editor-inline-btn";
          remove.textContent = "Remove condition";
          remove.addEventListener("click", () => {
            eventRule.conditions.splice(index, 1);
            saveEvent();
            drawBody();
          });
          wrapper.append(remove);
        }
      });
      if (eventRule.conditions.length < 8) {
        const add = document.createElement("button");
        add.type = "button";
        add.className = "rd-btn rd-btn-ghost anim-editor-inline-btn";
        add.textContent = "Add condition";
        add.addEventListener("click", () => {
          eventRule.conditions.push(conditionFor(eventRule.mode));
          saveEvent();
          drawBody();
        });
        body.append(add);
      }
    }

    void loadCameraModels().then(loaded => {
      if (!card.isConnected || !loaded.length) return;
      models = loaded;
      drawBody();
    });
    card.addEventListener("toggle", async () => {
      if (!card.open) return;
      const loaded = await loadCameraModels({ force: true });
      if (card.isConnected && loaded.length) {
        models = loaded;
        drawBody();
      }
    });
    drawBody();
    return card;
  }

  // Phase 50: per-animation Transform card. Same fields/clamps as the
  // live-editor transform fieldset (HTML #live-editor-transform). Wraps
  // in a <details> element so the card is collapsed by default —
  // transforms are an "advanced" tweak and shouldn't clutter the pane
  // when not in use ("Ausklappmenu" per operator UAT 2026-05-22).
  function buildTransformCard(scope, def, boardId) {
    // Transform applies to mp4/gif animations. Phase 58 Wave 3.8n:
    // extended from room-only to ALSO cover inside animations (operator
    // request: inside transform 1:1 with rooms — default-editable here,
    // live-editable while running, savable). Outside stays excluded.
    if (scope !== "room" && scope !== "inside") return null;
    const assetType = String(def.assetType ?? "").toLowerCase();
    if (assetType !== "mp4" && assetType !== "gif") return null;
    const stretchSub = scope === "inside"
      ? "Fit the media to the inside Play Area."
      : "Fit the media to the room polygon shape.";

    const card = document.createElement("details");
    card.className = "anim-editor-card anim-editor-card-collapsible";
    const summary = document.createElement("summary");
    summary.className = "anim-editor-card-summary";
    summary.textContent = "Transform";
    card.append(summary);

    const fields = [
      { kind: "slider", key: "rotationDeg", label: "Rotation",
        min: -180, max: 180, step: 1,
        format: (v) => `${Math.round(v)}°` },
      { kind: "toggle", key: "stretchToPolygon", label: "Stretch to polygon",
        sub: stretchSub },
      { kind: "slider", key: "widthScale", label: "Width scale",
        min: 0.1, max: 10, step: 0.01,
        format: (v) => v.toFixed(2),
        gatedByStretch: true },
      { kind: "slider", key: "heightScale", label: "Height scale",
        min: 0.1, max: 10, step: 0.01,
        format: (v) => v.toFixed(2),
        gatedByStretch: true },
      { kind: "slider", key: "offsetXScale", label: "X offset",
        min: -1, max: 1, step: 0.01,
        format: (v) => v.toFixed(2),
        gatedByStretch: true },
      { kind: "slider", key: "offsetYScale", label: "Y offset",
        min: -1, max: 1, step: 0.01,
        format: (v) => v.toFixed(2),
        gatedByStretch: true },
    ];
    // Phase 50 (2026-05-25): operator UAT — "der 'Stretch to Polygon'
    // switch verhindert, dass ich die Animation transformiere — so weit
    // so richtig. Nur ist für den User nicht ganz so intuitiv, ich hätte
    // gerne das alle slider unter dem switch etwas ausgegraut sind und
    // das ausgrauen verschwindet wenn der switch ausgeschaltet wird".
    // The slider's `disabled` attribute on its own doesn't read as
    // intentional — the rows look identical until you try to drag the
    // thumb. Apply `.is-disabled` to the gated rows for visible opacity
    // + pointer-events: none on top of `<input disabled>` so the gate
    // is read-only AND looks read-only.
    const gatedRows = [];
    const _applyStretchGate = (stretched) => {
      for (const row of gatedRows) {
        row.classList.toggle("is-disabled", stretched);
        const input = row.querySelector("input[type='range']");
        if (input) input.disabled = stretched;
      }
    };
    for (const f of fields) {
      if (f.kind === "slider") {
        const row = buildSliderRow(scope, def, boardId, f);
        if (f.gatedByStretch) gatedRows.push(row);
        card.append(row);
      } else if (f.kind === "toggle") {
        card.append(buildToggleRow(scope, def, boardId, f, {
          onChange: (next) => {
            if (f.key === "stretchToPolygon") _applyStretchGate(next);
          },
        }));
      }
    }
    _applyStretchGate(Boolean(def.stretchToPolygon));
    return card;
  }

  function buildHeader(scope, def) {
    const header = document.createElement("header");
    header.className = "anim-editor-pane-header";
    const tile = document.createElement("span");
    tile.className = "anim-editor-pane-icon";
    const icons = window.TT_BEAMER_UI_ICONS;
    if (icons?.createIcon) {
      const name = icons.resolveAnimationIcon
        ? icons.resolveAnimationIcon(def)
        : "sparkles";
      tile.append(icons.createIcon(name, { size: 26, strokeWidth: 1.5 }));
    }
    header.append(tile);
    const wrap = document.createElement("div");
    wrap.className = "anim-editor-pane-name";
    const eyebrow = document.createElement("p");
    eyebrow.className = "rd-eyebrow";
    eyebrow.textContent = `Edit ${scopeLabel(scope)} animation`;
    const title = document.createElement("h2");
    title.className = "rd-h1";
    title.textContent = def.name;
    title.dataset.animEditorField = "title";
    wrap.append(eyebrow, title);
    header.append(wrap);
    // Prominent Delete button in the pane header
    // so the option is visible without scrolling the preview column.
    // Delete still routes through persistBoardProfiles() → dirty flag;
    // the row only actually disappears from the server after Apply.
    const del = document.createElement("button");
    del.type = "button";
    del.className = "rd-btn rd-btn-danger anim-editor-pane-delete";
    if (icons?.createIcon) del.append(icons.createIcon("trash", { size: 14 }));
    const delLabel = document.createElement("span");
    delLabel.textContent = "Delete";
    del.append(delLabel);
    del.addEventListener("click", () => {
      deleteAnimation(scope, def.id);
    });
    header.append(del);
    return header;
  }

  function scopeLabel(scope) {
    if (scope === "inside") return "Inside";
    if (scope === "outside") return "Outside";
    if (scope === "room") return "Room";
    return scope;
  }

  // Curated label overrides — keys whose auto-title-case would read
  // wrong in the Effect dropdown. Phase 58-w3.8i: the w3.8e
  // "city-workers-lit" A/B key merged into the configurable
  // city-workers effect (the registry no longer lists it; legacy
  // definitions are alias-normalized to "city-workers" with
  // workerStyle "lit"), so its picker label override is gone —
  // "city-workers" auto-formats to "City Workers".
  const CODED_EFFECT_LABEL_OVERRIDES = {};

  // Pretty-print a coded effect key for the dropdown
  // (e.g. "hull-flicker" → "Hull Flicker").
  function formatCodedEffectLabel(key) {
    const raw = String(key || "").trim();
    if (!raw) return "(none)";
    const override = CODED_EFFECT_LABEL_OVERRIDES[raw.toLowerCase()];
    if (override) return override;
    return raw
      .replace(/[-_]/g, " ")
      .replace(/\s+/g, " ")
      .replace(/\b\w/g, (ch) => ch.toUpperCase());
  }

  // -------- Identity card ------------------------------------------
  function buildIdentityCard(scope, def, boardId) {
    const card = document.createElement("section");
    card.className = "anim-editor-card";
    const eyebrow = document.createElement("p");
    eyebrow.className = "anim-editor-card-eyebrow";
    eyebrow.textContent = "Identity";
    card.append(eyebrow);

    const nameLabel = document.createElement("label");
    nameLabel.className = "anim-editor-field-label";
    const nameCaption = document.createElement("span");
    nameCaption.textContent = "Name";
    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.maxLength = 64;
    nameInput.value = def.name ?? "";
    nameInput.addEventListener("input", () => {
      const next = sanitizeName(nameInput.value, def.name);
      if (next === def.name) return;
      patchAnimation(scope, boardId, def.id, { name: next });
      // Reflect the new name in the library row + pane header without
      // a full rebuild (preserves caret inside the input).
      const headerTitle = ctx.animEditorPane.querySelector("[data-anim-editor-field='title']");
      if (headerTitle) headerTitle.textContent = next;
      const selectedRow = ctx.animEditorList?.querySelector(
        `.anim-editor-row.is-selected .anim-editor-row-name`,
      );
      if (selectedRow) selectedRow.textContent = next;
    });
    nameLabel.append(nameCaption, nameInput);
    card.append(nameLabel);

    const iconField = document.createElement("div");
    iconField.className = "anim-editor-field-label";
    const iconCap = document.createElement("span");
    iconCap.textContent = "Icon";
    const iconRoot = document.createElement("div");
    iconRoot.className = "rd-icon-picker";
    iconRoot.setAttribute("role", "radiogroup");
    iconRoot.setAttribute("aria-label", "Animation icon");
    iconField.append(iconCap, iconRoot);
    card.append(iconField);

    const pickerApi = window.TT_BEAMER_UI_ICON_PICKER?.mount(iconRoot, {
      onChange: (name) => {
        patchAnimation(scope, boardId, def.id, { icon: name });
        // Refresh the library row icon + header icon.
        renderList();
        const tile = ctx.animEditorPane.querySelector(".anim-editor-pane-icon");
        if (tile) {
          tile.replaceChildren();
          const icons = window.TT_BEAMER_UI_ICONS;
          tile.append(icons.createIcon(name, { size: 26, strokeWidth: 1.5 }));
        }
      },
    });
    // Reflect the EFFECTIVE icon (explicit
    // definition.icon if set, else the heuristic fallback) so the
    // user always sees which glyph is rendering in the Dashboard
    // library + Active Animations list. Picking the same tile is a
    // no-op in the icon-picker module, so no accidental writes.
    const icons = window.TT_BEAMER_UI_ICONS;
    const resolved = def.icon
      ?? (icons?.resolveAnimationIcon ? icons.resolveAnimationIcon(def) : null);
    pickerApi?.setValue(resolved ?? null);
    return card;
  }

  // -------- Defaults card ------------------------------------------
  function buildDefaultsCard(scope, def, boardId) {
    const card = document.createElement("section");
    card.className = "anim-editor-card";
    const eyebrow = document.createElement("p");
    eyebrow.className = "anim-editor-card-eyebrow";
    eyebrow.textContent = "Defaults";
    card.append(eyebrow);

    const fields = getDefaultFields(scope, def);
    for (const f of fields) {
      if (f.kind === "slider") {
        card.append(buildSliderRow(scope, def, boardId, f));
      } else if (f.kind === "toggle") {
        card.append(buildToggleRow(scope, def, boardId, f));
      } else if (f.kind === "select") {
        card.append(buildSelectRow(scope, def, boardId, f));
      }
    }
    // Phase 58-w3.9h: optional fade-in/fade-out (toggle + conditional
    // duration slider), built by the shared options builder so the full
    // editor and the live editor never drift. Applies to every scope +
    // asset type. Persists to the definition via patchAnimation.
    const codedOptions = window.TT_BEAMER_RUNTIME_ANIMATION_CODED_OPTIONS;
    if (codedOptions?.buildFadeOptionRows) {
      const fadeRows = codedOptions.buildFadeOptionRows({
        get: (key) => def[key],
        set: (key, value) => patchAnimation(scope, boardId, def.id, { [key]: value }),
      });
      for (const row of fadeRows) card.append(row);
    }
    if (scope === "room") {
      const rooms = ctx.getBoard(boardId)?.rooms ?? [];
      buildMultiChecklist(card, "Start by default in rooms", def.defaultRoomIds ?? [], ids =>
        patchAnimation(scope, boardId, def.id, { defaultRoomIds: ids }), rooms);
      const definitions = ctx.getRoomFxProfile(boardId)?.animations ?? [];
      makeEditorSelect(card, "Replaces this animation in the same room", [["", "None"],
        ...definitions.filter(animation => animation.id !== def.id).map(animation => [animation.id, animation.name])],
      def.replacesAnimationId, replacesAnimationId => patchAnimation(scope, boardId, def.id, { replacesAnimationId }));
    }
    return card;
  }

  function getDefaultFields(scope, def) {
    const fields = [];
    if (scope === "room") {
      // Resolve coded-effect type so we can hide sliders that the
      // chosen renderer ignores. Audit (Phase 25 user feedback):
      //  - room coded "solid-color" never uses age/speed (static
      //    fill) → hide Speed.
      //  - room "gif" passes opacity-from-animation.opacity to the
      //    gif render config and ignores animation.intensity in
      //    that path → hide Intensity.
      //  - room "mp4" sets canvas globalAlpha from animation.opacity
      //    only; intensity is unused in the mp4 branch → hide
      //    Intensity.
      const resolveCoded = ctx.resolveRoomCodedEffectType;
      const codedType = def.assetType === "coded"
        ? (typeof resolveCoded === "function" ? resolveCoded(def.assetRef) || def.assetRef : def.assetRef)
        : null;
      const isSolidColor = codedType === "solid-color";
      const isMedia = def.assetType === "gif" || def.assetType === "mp4";
      // Phase 58-w3.8i: city-workers population is configured via the
      // explicit "Anzahl Bewohner" option (Coded effect card); the
      // intensity knob is decoupled and otherwise unused by that
      // renderer — hide it so it isn't dead UI.
      const isCityWorkers = codedType === "city-workers" || codedType === "city-workers-lit";

      fields.push({
        kind: "slider", key: "opacity", label: "Opacity",
        min: 0.1, max: 1, step: 0.05,
        format: (v) => `${Math.round(v * 100)}%`,
      });
      if (!isMedia && !isCityWorkers) {
        fields.push({
          kind: "slider", key: "intensity", label: "Intensity",
          min: 0.2, max: 1.5, step: 0.05,
          format: (v) => v.toFixed(2),
        });
      }
      if (!isSolidColor) {
        fields.push({
          kind: "slider", key: "speed", label: "Speed",
          min: 0.1, max: 2.5, step: 0.05,
          format: (v) => `${v.toFixed(2)}x`,
        });
      }
      fields.push({
        kind: "slider", key: "soundVolume", label: "Sound volume",
        min: 0, max: 1, step: 0.01,
        format: (v) => `${Math.round(v * 100)}%`,
      });
      for (const [key, label] of [["clusterStartWindowMs", "Randomized cluster start"],
        ["clusterShutdownWindowMs", "Randomized cluster shutdown"]]) {
        fields.push({ kind: "slider", key, label, min: 0, max: 10000, step: 50, defaultValue: 0,
          format: value => `${(value / 1000).toFixed(2)} s` });
      }
      if (codedType === "power-light") {
        fields.push(
          { kind: "slider", key: "powerWarmupMinMs", label: "Shortest lamp warmup", min: 200, max: 6000, step: 50,
            defaultValue: 650, format: value => `${(value / 1000).toFixed(2)} s` },
          { kind: "slider", key: "powerWarmupMaxMs", label: "Longest lamp warmup", min: 200, max: 6000, step: 50,
            defaultValue: 1150, format: value => `${(value / 1000).toFixed(2)} s` },
        );
      }
    } else {
      fields.push({
        kind: "slider", key: "intensity", label: "Intensity",
        min: 0.2, max: 1.5, step: 0.05,
        format: (v) => v.toFixed(2),
      });
      fields.push({
        kind: "slider", key: "speed", label: "Speed",
        min: 0.3, max: 2.5, step: 0.05,
        format: (v) => `${v.toFixed(2)}x`,
      });
      if (scope === "outside") {
        // Mode + direction used to live in
        // a separate Playback card; inlined into Defaults so the user
        // has one consolidated tuning area. Polish update: mode
        // + direction only render for coded outside effects — GIF and
        // MP4 ignore both at runtime, so the controls were dead UI.
        if (def.assetType === "coded") {
          fields.push({
            kind: "select", key: "mode", label: "Mode",
            options: [
              { value: "standard", label: "Standard" },
              { value: "immersive", label: "Immersive" },
            ],
          });
          fields.push({
            kind: "select", key: "direction", label: "Direction",
            options: [
              { value: "forward", label: "Forward" },
              { value: "reverse", label: "Reverse" },
            ],
          });
        }
      }
    }
    // Phase 58: per-animation playback mode for gif/mp4 in all three
    // scopes. Replaces the legacy inside-only `loopUntilStopped` toggle.
    // Stufenweise picker: Mode dropdown, then On-retrigger sub-dropdown
    // appears conditionally when Mode = "play-then-freeze".
    if (scope === "inside" && def.assetType === "coded") {
      fields.push({
        kind: "slider", key: "manualDurationMs", label: "Manual cue duration",
        min: 0, max: 60000, step: 1000, defaultValue: 0,
        format: (v) => v > 0 ? `${v / 1000} s` : "Default",
      });
    }
    const isMedia = def.assetType === "gif" || def.assetType === "mp4";
    if (isMedia) {
      // Phase 58 Wave 3.3: initial direction is a separate per-animation
      // control. Forward (default) plays start→end; Reverse plays
      // end→start. The "When ended" dropdown defines what happens AFTER
      // that initial playthrough (forward OR reverse).
      fields.push({
        kind: "select", key: "playbackDirection", label: "Initial direction",
        options: [
          { value: "forward", label: "Forward (start to end)" },
          { value: "reverse", label: "Reverse (end to start)" },
        ],
      });
      // Phase 58 Wave 3.3: the previous 4-mode + 3-sub-option layout
      // was confusing because "Play once, then freeze" combined with
      // "reverse-then-disappear" said freeze on the surface but
      // actually disappeared after re-trigger (operator UAT
      // 2026-06-04). Restructured into 5 self-explanatory uiMode
      // entries; the sub-dropdown only appears when the uiMode
      // explicitly mentions reverse-on-re-trigger.
      const uiMode = computeUiPlaybackMode(def);
      fields.push({
        kind: "select", key: "_uiPlaybackMode", label: "When ended",
        options: [
          { value: "loop",                       label: "Loop forever" },
          { value: "play-once-disappear",        label: "Disappear" },
          { value: "play-once-freeze",           label: "Freeze (re-trigger removes)" },
          { value: "play-once-freeze-reversible", label: "Freeze, reverse on re-trigger" },
          { value: "boomerang",                  label: "Boomerang (auto forward & reverse)" },
        ],
        // Synthetic field: read/write derives playbackMode + onRetrigger.
        _uiMode: true,
        _currentUiValue: uiMode,
      });
      if (uiMode === "play-once-freeze-reversible") {
        fields.push({
          kind: "select", key: "onRetrigger", label: "After reverse on re-trigger",
          options: [
            { value: "reverse-then-freeze-first", label: "Freeze at first frame (manual ping-pong)" },
            { value: "reverse-then-disappear",    label: "Disappear" },
          ],
        });
      }
    }
    return fields;
  }

  // Phase 58 Wave 3.3: derive the UI-level playback mode from the
  // stored (playbackMode, onRetrigger) pair. See getDefaultFields for
  // the mapping rationale.
  function computeUiPlaybackMode(def) {
    const mode = String(def?.playbackMode || "loop");
    const onRetrigger = String(def?.onRetrigger || "instant-disappear");
    if (mode === "loop") return "loop";
    if (mode === "play-once-disappear") return "play-once-disappear";
    if (mode === "boomerang") return "boomerang";
    if (mode === "play-then-freeze") {
      if (onRetrigger === "instant-disappear") return "play-once-freeze";
      return "play-once-freeze-reversible";
    }
    return "loop";
  }

  // Phase 58 Wave 3.3: inverse mapping. Given a uiMode value picked in
  // the dropdown, return the (playbackMode, onRetrigger) patch the
  // patchAnimation call must apply.
  function uiPlaybackModeToPatch(uiMode, prevOnRetrigger) {
    switch (uiMode) {
      case "loop":
        return { playbackMode: "loop", onRetrigger: "instant-disappear" };
      case "play-once-disappear":
        return { playbackMode: "play-once-disappear", onRetrigger: "instant-disappear" };
      case "play-once-freeze":
        return { playbackMode: "play-then-freeze", onRetrigger: "instant-disappear" };
      case "play-once-freeze-reversible":
        // Default to freeze-first if the previous onRetrigger wasn't a
        // reverse-then-X choice; otherwise preserve the operator's
        // previous selection so toggling in/out of the uiMode doesn't
        // lose state.
        return {
          playbackMode: "play-then-freeze",
          onRetrigger: (prevOnRetrigger === "reverse-then-disappear"
            ? "reverse-then-disappear"
            : "reverse-then-freeze-first"),
        };
      case "boomerang":
        return { playbackMode: "boomerang", onRetrigger: "instant-disappear" };
      default:
        return { playbackMode: "loop", onRetrigger: "instant-disappear" };
    }
  }

  function buildSliderRow(scope, def, boardId, field) {
    const row = document.createElement("div");
    row.className = "anim-editor-slider-row";
    const head = document.createElement("div");
    head.className = "anim-editor-slider-row-head";
    const lab = document.createElement("span");
    lab.textContent = field.label;
    const val = document.createElement("span");
    val.className = "rd-num";
    const initial = Number(def[field.key] ?? field.defaultValue);
    val.textContent = Number.isFinite(initial) ? field.format(initial) : "—";
    head.append(lab, val);
    const input = document.createElement("input");
    input.type = "range";
    input.min = String(field.min);
    input.max = String(field.max);
    input.step = String(field.step);
    input.value = String(Number.isFinite(initial) ? initial : field.min);
    // Phase 58-w3.8t: capture the pointer for the whole drag. The FIRST
    // input on a slider flips localConfigDirty false→true, which reveals
    // the topbar dirty bar (reflowing the layout, nudging the slider out
    // from under the held pointer) and blurs focus — either of which
    // detaches a native <input type=range> drag mid-gesture in real
    // browsers, so the operator could only move ONE tick on the first
    // drag and had to press again (operator UAT: "kann man zu Beginn
    // immer nur einen Tick verschieben"). Binding the pointer to this
    // element until pointerup keeps the slide alive across the dirty-flag
    // activation regardless of focus or layout shift. (Belt-and-braces
    // with the range-input blur exclusion in shell.js syncDirtyBar.)
    input.addEventListener("pointerdown", (e) => {
      try { input.setPointerCapture(e.pointerId); } catch { /* unsupported — ignore */ }
    });
    input.addEventListener("input", () => {
      const v = Number(input.value);
      val.textContent = field.format(v);
      patchAnimation(scope, boardId, def.id, { [field.key]: v });
    });
    row.append(head, input);
    return row;
  }

  function buildToggleRow(scope, def, boardId, field, opts = {}) {
    const row = document.createElement("div");
    row.className = "anim-editor-toggle-row";
    const text = document.createElement("div");
    text.className = "anim-editor-toggle-row-text";
    const title = document.createElement("span");
    title.className = "anim-editor-toggle-row-title";
    title.textContent = field.label;
    text.append(title);
    if (field.sub) {
      const sub = document.createElement("span");
      sub.className = "anim-editor-toggle-row-sub";
      sub.textContent = field.sub;
      text.append(sub);
    }
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "rd-toggle";
    toggle.setAttribute("role", "switch");
    const initial = Boolean(def[field.key]);
    toggle.setAttribute("aria-checked", initial ? "true" : "false");
    toggle.addEventListener("click", () => {
      const next = toggle.getAttribute("aria-checked") !== "true";
      toggle.setAttribute("aria-checked", next ? "true" : "false");
      patchAnimation(scope, boardId, def.id, { [field.key]: next });
      // Phase 50 (2026-05-25): notify callers (buildTransformCard) so
      // dependent rows can re-apply visual gating without a full pane
      // rebuild — preserves the toggle's own focus / pressed state.
      if (typeof opts?.onChange === "function") {
        try { opts.onChange(next); } catch (err) { console.error(err); }
      }
    });
    row.append(text, toggle);
    return row;
  }

  // -------- Scope-specific cards --------------------------

  // Room animations of the `solid-color` coded variant expose a color
  // swatch; hull-flicker and power-outage expose breaksSolidColor.
  // Non-matching variants don't need this card.
  function buildColorCard(scope, def, boardId) {
    // Phase 58-w3.8p — the coded catalog is unified across scopes, so
    // the Coded-effect card (tint / heat source / city-workers) now
    // surfaces for inside + outside too, not only room. The
    // breaksSolidColor toggle stays ROOM-ONLY: solid-color coupling
    // resolves per room polygon (findActiveBreakingGate keys on
    // room.id), so it is a no-op in the inside/outside scopes.
    const resolveCodedType = scope === "inside" ? ctx.resolveInsideCodedEffectType
      : scope === "outside" ? ctx.resolveOutsideCodedEffectType
      : ctx.resolveRoomCodedEffectType;
    const coded = def.assetType === "coded"
      ? (typeof resolveCodedType === "function"
        ? resolveCodedType(def.assetRef) || def.assetRef
        : def.assetRef)
      : null;
    // Phase 58-w3.9g: the coded option controls (color / heat / city-
    // workers / break-solid-color) are built by the SHARED coded-options
    // builder so the full editor and the live editor never drift. This
    // editor's IO bridge reads the DEFINITION and writes via
    // patchAnimation (persists to the def + dirty bar + live preview).
    const codedOptions = window.TT_BEAMER_RUNTIME_ANIMATION_CODED_OPTIONS;
    if (!codedOptions || !codedOptions.hasCodedOptions(coded, scope)) return null;

    const card = document.createElement("section");
    card.className = "anim-editor-card";
    const eyebrow = document.createElement("p");
    eyebrow.className = "anim-editor-card-eyebrow";
    eyebrow.textContent = "Coded effect";
    card.append(eyebrow);

    const roomAnimations = scope === "room"
      ? (ctx.getRoomFxProfile(boardId)?.animations ?? []).filter(anim => anim.id !== def.id)
      : [];
    const rows = codedOptions.buildCodedOptionRows({
      scope,
      codedType: coded,
      roomAnimations,
      get: (key) => def[key],
      set: (key, value) => patchAnimation(scope, boardId, def.id, { [key]: value }),
    });
    for (const row of rows) card.append(row);
    if (scope === "room" && coded === "console-lighting") card.append(buildConsoleLightsEditor(def, boardId));
    return card;
  }

  function buildConsoleLightsEditor(def, boardId) {
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = "Light positions";
    const list = document.createElement("div");
    details.append(summary, list);
    let lights = def.consoleLights ?? [{ x: .5, y: .5, radiusX: .43, radiusY: .43, angle: 0, level: .9, pattern: "pulse" }];
    const save = next => {
      lights = next;
      patchAnimation("room", boardId, def.id, { consoleLights: lights });
    };
    function render() {
      list.replaceChildren();
      lights.forEach((light, index) => {
        const group = document.createElement("fieldset");
        const heading = document.createElement("legend");
        heading.textContent = `Light ${index + 1}`;
        group.append(heading);
        const change = patch => save(lights.map((item, pos) => pos === index ? { ...item, ...patch } : item));
        function field(label, input) {
          const row = document.createElement("label");
          row.className = "anim-editor-field-label";
          row.append(label, input);
          group.append(row);
        }
        for (const [key, label, factor, min, max] of [
          ["x", "X (%)", 100, 0, 100], ["y", "Y (%)", 100, 0, 100],
          ["radiusX", "Horizontal radius (%)", 100, 1, 100], ["radiusY", "Vertical radius (%)", 100, 1, 100],
          ["angle", "Angle (°)", 1, -180, 180], ["level", "Brightness (%)", 100, 0, 100],
        ]) {
          const input = document.createElement("input");
          Object.assign(input, { type: "number", min, max, step: "any", value: Number(((light[key] ?? 0) * factor).toFixed(2)) });
          input.addEventListener("change", () => {
            if (input.value !== "" && input.reportValidity()) change({ [key]: input.valueAsNumber / factor });
          });
          field(label, input);
        }
        const color = document.createElement("input");
        Object.assign(color, { type: "color", value: light.color || def.colorHex || "#ff982e" });
        color.addEventListener("change", () => change({ color: color.value }));
        field("Tint", color);
        const pattern = document.createElement("select");
        for (const [key, name] of [["steady", "Steady"], ["pulse", "Slow pulse"], ["screen", "Screen flicker"],
          ["chase", "Synchronized sweep"], ["chase-inward", "Sweep toward center"], ["flash", "Soft flash"]]) {
          pattern.add(new Option(name, key));
        }
        pattern.value = light.pattern;
        pattern.addEventListener("change", () => change({ pattern: pattern.value }));
        field("Motion", pattern);
        const remove = document.createElement("button");
        remove.type = "button";
        remove.textContent = "Remove light";
        remove.addEventListener("click", () => { save(lights.filter((_, pos) => pos !== index)); render(); });
        group.append(remove);
        list.append(group);
      });
      const add = document.createElement("button");
      add.type = "button";
      add.textContent = "Add light";
      add.addEventListener("click", () => {
        save([...lights, { x: .5, y: .5, radiusX: .12, radiusY: .12, angle: 0, level: .65, pattern: "pulse" }]);
        render();
      });
      list.append(add);
    }
    render();
    return details;
  }

  // -------- Source + Sound cards ----------------------------------

  function buildSourceCard(scope, def, boardId) {
    const card = document.createElement("section");
    card.className = "anim-editor-card";
    const eyebrow = document.createElement("p");
    eyebrow.className = "anim-editor-card-eyebrow";
    eyebrow.textContent = "Source";
    card.append(eyebrow);

    card.append(buildSelectRow(scope, def, boardId, {
      key: "assetType",
      label: "Type",
      options: [
        { value: "coded", label: "Effect (coded)" },
        { value: "gif",   label: "GIF" },
        { value: "mp4",   label: "Video" },
      ],
    }));

    if (def.assetType === "gif" || def.assetType === "mp4") {
      card.append(buildAssetPickerRow(scope, def, boardId));
    } else {
      // Coded effect dropdown — use the scope-specific registry of
      // valid keys so the user can pick an effect from the list
      // instead of typing one and hoping it matches a renderer.
      // (Phase 25 user feedback: "key" text input was unguessable.)
      const label = document.createElement("label");
      label.className = "anim-editor-field-label";
      const cap = document.createElement("span");
      cap.textContent = "Effect";
      const select = document.createElement("select");
      const getKeys = scope === "room" ? ctx.getRoomCodedAssetKeys
        : scope === "inside" ? ctx.getInsideCodedAssetKeys
        : scope === "outside" ? ctx.getOutsideCodedAssetKeys
        : null;
      const codedKeys = (typeof getKeys === "function" ? getKeys() : []) || [];
      const currentRef = String(def.assetRef ?? "").trim().toLowerCase();
      // Make sure the current value is in the list even if the
      // registry doesn't recognise it (legacy / hand-typed values).
      const optionKeys = currentRef && !codedKeys.includes(currentRef)
        ? [currentRef, ...codedKeys]
        : codedKeys;
      for (const key of optionKeys) {
        const option = document.createElement("option");
        option.value = key;
        option.textContent = formatCodedEffectLabel(key);
        if (key === currentRef) option.selected = true;
        select.append(option);
      }
      select.addEventListener("change", () => {
        const patch = { assetRef: select.value };
        if (scope === "inside" && !def.sequence && ["ship-breakup", "hyperspace-jump", "warning-beacons"].includes(select.value)) {
          patch.sequence = {};
        }
        // heat (Phase 58-w3.7w, renamed from "generator-heat" in
        // w3.7x — the alias can still appear as a legacy option) and
        // city-workers (w3.7y) seed their muted default tints when the
        // definition still carries the legacy solid-color red default
        // (every fresh definition does) or no color at all — the
        // operator picked "heat"/"workers", not "alarm". An explicitly
        // chosen non-default color is preserved.
        const tintSeedByEffect = {
          "heat": "#ff7a1a",
          "generator-heat": "#ff7a1a",
          "city-workers": "#c98a4b",
          "city-workers-lit": "#c98a4b",
        };
        const tintSeed = tintSeedByEffect[select.value];
        if (tintSeed) {
          const currentHex = String(def.colorHex ?? "").trim().toLowerCase();
          if (!/^#[0-9a-f]{6}$/.test(currentHex) || currentHex === "#ff0000") {
            patch.colorHex = tintSeed;
          }
        }
        patchAnimation(scope, boardId, def.id, patch);
        // Phase 46 iter6 (2026-05-17): coded-effect change can change the
        // fields shown in the pane — e.g. picking "solid-color" should
        // immediately surface the colour picker; switching FROM solid-color
        // should remove it. Mirror the assetType-change behaviour
        // (line ~570) and force a pane rebuild so the operator doesn't
        // have to round-trip through a different animation to see the
        // new fields. Operator UAT: "der Coded Effect erscheint erst
        // nachdem ich zu einer anderen Animation gewechselt bin und
        // wieder zurück."
        currentPaneKey = null;
        renderPane();
      });
      label.append(cap, select);
      card.append(label);
    }
    return card;
  }

  // GIF/MP4 pickers (`buildAssetPickerRow` + private
  // `fetchAnimationResources`) and the Sound card + sound picker
  // (`buildSoundCard` + `buildSoundPickerRow` + private
  // `fetchSoundResources`) moved to
  // animation-editor-edit-pane-asset-picker.js in W3.6-Cextra-edit-pane.
  // Bare-identifier call sites in `buildSourceCard` (line ~440) and
  // `renderPane` (line ~100) resolve through the parse-time `let`
  // bindings populated at init from the asset-picker namespace, so
  // those call sites stay byte-identical with the pre-W3.6 IIFE.

  function buildSelectRow(scope, def, boardId, field) {
    const label = document.createElement("label");
    label.className = "anim-editor-field-label";
    const cap = document.createElement("span");
    cap.textContent = field.label;
    const select = document.createElement("select");
    for (const opt of field.options) {
      const option = document.createElement("option");
      option.value = opt.value;
      option.textContent = opt.label;
      select.append(option);
    }
    // Phase 58 Wave 3.3: the synthetic uiPlaybackMode field reads its
    // current value from the field metadata (since it doesn't exist on
    // the definition) and writes back as a translated patch.
    if (field._uiMode) {
      select.value = String(field._currentUiValue ?? field.options[0]?.value ?? "");
    } else {
      select.value = String(def[field.key] ?? field.options[0]?.value ?? "");
    }
    select.addEventListener("change", () => {
      if (field._uiMode) {
        const patch = uiPlaybackModeToPatch(select.value, def.onRetrigger);
        patchAnimation(scope, boardId, def.id, patch);
        currentPaneKey = null;
        renderPane();
        return;
      }
      patchAnimation(scope, boardId, def.id, { [field.key]: select.value });
      // Changing assetType in the Source card should rebuild the
      // asset-ref caption ("GIF path" vs "Effect key"); easiest way
      // is a full pane rebuild, losing any in-flight caret — but
      // changing assetType is an infrequent, deliberate action.
      // Phase 58: same treatment for playbackMode + direction — these
      // change the live-preview semantics and the visible subfields.
      if (
        field.key === "assetType"
        || field.key === "playbackMode"
        || field.key === "playbackDirection"
        || field.key === "onRetrigger"
      ) {
        currentPaneKey = null;
        renderPane();
      }
      // Phase 58 W3.7v (2026-06-06): the library row's subtitle shows
      // the animation's assetType (and the row icon is derived from
      // it) — refresh the list so both update immediately instead of
      // only after the editor is closed and reopened. renderList()
      // preserves selection (state.selectedIds) and scrollTop
      // (gap-closure-21), so this is a safe in-place refresh. Name
      // staleness doesn't exist: the Name input patches the selected
      // row's textContent directly (buildIdentityCard).
      if (field.key === "assetType") {
        renderList();
      }
    });
    label.append(cap, select);
    return label;
  }

  // -------- Create + Delete --------------------------------

  function createAnimation(scope) {
    const boardId = getEditorBoardId();
    if (!boardId) return;
    const getter = scope === "inside" ? ctx.getInsideFxProfile
      : scope === "outside" ? ctx.getOutsideFxProfile
      : scope === "room" ? ctx.getRoomFxProfile
      : null;
    const setter = scope === "inside" ? ctx.setInsideFxProfile
      : scope === "outside" ? ctx.setOutsideFxProfile
      : scope === "room" ? ctx.setRoomFxProfile
      : null;
    if (!getter || !setter) return;
    const profile = getter(boardId);
    const existing = profile?.animations ?? [];
    const seeds = {
      inside:  { prefix: "inside",  assetRef: "hull-flicker" },
      outside: { prefix: "outside", assetRef: "outside-space" },
      room:    { prefix: "room",    assetRef: "intruder-alert" },
    };
    const s = seeds[scope] ?? seeds.inside;
    let n = existing.length + 1;
    let id;
    do {
      id = `${s.prefix}-${Date.now().toString(36)}-${n}`;
      n += 1;
    } while (existing.some((d) => d.id === id));
    const label = `${scopeLabel(scope)} animation ${existing.length + 1}`;
    const newDef = {
      id,
      name: label,
      assetType: "coded",
      assetRef: s.assetRef,
    };
    const next = {
      ...profile,
      animations: [...existing, newDef],
    };
    setter(boardId, next);
    if (typeof ctx.persistBoardProfiles === "function") ctx.persistBoardProfiles();
    if (typeof ctx.refreshGlobalButtons === "function") ctx.refreshGlobalButtons();
    state.selectedIds[scope] = id;
    currentPaneKey = null;
    render();
    if (ctx.triggerFeedback) {
      ctx.triggerFeedback.textContent = `Status: Created ${label}`;
    }
  }

  function deleteAnimation(scope, id) {
    const boardId = getEditorBoardId();
    if (!boardId || !id) return;
    const getter = scope === "inside" ? ctx.getInsideFxProfile
      : scope === "outside" ? ctx.getOutsideFxProfile
      : scope === "room" ? ctx.getRoomFxProfile
      : null;
    const setter = scope === "inside" ? ctx.setInsideFxProfile
      : scope === "outside" ? ctx.setOutsideFxProfile
      : scope === "room" ? ctx.setRoomFxProfile
      : null;
    if (!getter || !setter) return;
    const profile = getter(boardId);
    const existing = profile?.animations ?? [];
    if (existing.length === 0) return;
    const nextAnimations = existing.filter((d) => d.id !== id);
    const nextSelectedId = nextAnimations[0]?.id ?? null;
    const next = {
      ...profile,
      animations: nextAnimations,
      selectedAnimationId: nextSelectedId ?? profile.selectedAnimationId,
    };
    setter(boardId, next);
    if (typeof ctx.persistBoardProfiles === "function") ctx.persistBoardProfiles();
    if (typeof ctx.refreshGlobalButtons === "function") ctx.refreshGlobalButtons();
    state.selectedIds[scope] = nextSelectedId;
    currentPaneKey = null;
    render();
    if (ctx.triggerFeedback) {
      ctx.triggerFeedback.textContent = "Status: Animation deleted";
    }
  }

  // -------- Shared helpers -----------------------------------------

  function sanitizeName(value, fallback) {
    const trimmed = String(value ?? "").trim();
    return trimmed || String(fallback ?? "").trim() || "Unnamed animation";
  }

  function findDefinition(scope, id, boardId) {
    if (!scope || !id || !boardId) return null;
    const list = collectAnimations(scope);
    return list.find((def) => def.id === id) ?? null;
  }

  // Patch a single animation in-place by id across any scope and
  // persist via the registered profile setter. Mirrors the legacy
  // Rename / slider handlers in runtime-wire-fx-panel-binders.js
  // without requiring the patched animation to match
  // profile.selectedAnimationId (which belongs to the old sidebar
  // workflow).
  function patchAnimation(scope, boardId, id, patch) {
    if (!ctx || !boardId || !id) return;
    const setter = scope === "inside" ? ctx.setInsideFxProfile
      : scope === "outside" ? ctx.setOutsideFxProfile
      : scope === "room" ? ctx.setRoomFxProfile
      : null;
    const getter = scope === "inside" ? ctx.getInsideFxProfile
      : scope === "outside" ? ctx.getOutsideFxProfile
      : scope === "room" ? ctx.getRoomFxProfile
      : null;
    if (!setter || !getter) return;
    const profile = getter(boardId);
    if (!profile?.animations) return;
    const next = {
      ...profile,
      animations: profile.animations.map((def) =>
        def.id === id ? { ...def, ...patch } : def,
      ),
    };
    setter(boardId, next);
    if (typeof ctx.persistBoardProfiles === "function") {
      ctx.persistBoardProfiles();
    }
    if (typeof ctx.refreshGlobalButtons === "function") {
      ctx.refreshGlobalButtons();
    }
    // Phase 50 (2026-05-25): operator UAT — "Die Transform-Einstellungen
    // einer Animation, die im Animations-Menu eingestellt wurden, werden
    // nicht respektiert. D.h. wenn ich eine Animation starte wird die
    // Animation trotzdem normal gestartet ohne dass die gespeicherten
    // Werte respektiert werden". Root cause: the dashboard trigger reads
    // `state.roomDraft.*` (rotationDeg/widthScale/etc.) — and the draft
    // is only re-seeded from the def when the user switches to a
    // DIFFERENT animation id (room-dispatch.js:65 gate). Editing the
    // same animation in the editor pane leaves the draft pinned to its
    // old seed. Fix: when a room-scope def matching the current draft
    // animation gets patched, clear `lastSyncedAnimationId` so the next
    // trigger re-seeds the draft from the freshly-edited def.
    //
    // NOTE: ctx.state here is the SHELL's local UI state (overridden in
    // animation-editor-view.js so the edit-pane's existing `state.scope
    // /search/selectedIds` refs keep working). The RUNTIME state — which
    // holds roomDraft + boardId — is passed in separately as
    // ctx.runtimeState. v1.0.26 incorrectly read ctx.state and the
    // condition was always false; this is the v1.0.27 retry.
    //
    // Phase 50 (2026-05-25) v1.0.28 retry: drop the gating conditions
    // (animationId / boardId match) — they were correct in theory but
    // brittle in practice. After three failed retries the operator
    // still reported "die gespeicherten Werte werden nicht
    // respektiert". Clearing lastSyncedAnimationId unconditionally on
    // any room-scope patch is safe: the room-dispatch.js:65 gate
    // resets the flag back to selectedDefinition.id at the next
    // trigger; worst case we re-seed an extra time. Idempotent +
    // resilient against stale-board edge cases.
    const runtimeState = ctx.runtimeState ?? ctx.state;
    if (scope === "room" && runtimeState?.roomDraft) {
      runtimeState.roomDraft.lastSyncedAnimationId = null;
    }
    // Every patch may flip localConfigDirty;
    // reflect it in the editor topbar immediately.
    syncDirtyBar();
    // Keep the Live preview in lockstep with the pending
    // edits — even before the user hits Apply. Coded-effect previews
    // already read `findDefinition()` each rAF tick so slider +
    // colour changes animate live; but switching asset type, asset
    // ref, or coded-effect key needs a full rebuild since the preview
    // element swaps (img ↔ video ↔ canvas) or points at a different
    // media file. Patches that only nudge numeric params skip the
    // rebuild to avoid canvas flicker under rapid slider input.
    const selection = getSelection();
    const affectsSelection = selection.scope === scope && selection.id === id;
    if (!affectsSelection) return;
    const touchesPreviewSource = patch && (
      Object.prototype.hasOwnProperty.call(patch, "assetType")
      || Object.prototype.hasOwnProperty.call(patch, "assetRef")
      // Phase 58 Wave 3.1: mode + direction change the preview
      // element's playback semantics (loop attr, initial src for
      // reverse, ended-handler behavior). Force a full rebuild so the
      // <video> element gets the new flags applied.
      || Object.prototype.hasOwnProperty.call(patch, "playbackMode")
      || Object.prototype.hasOwnProperty.call(patch, "playbackDirection")
      || Object.prototype.hasOwnProperty.call(patch, "onRetrigger")
    );
    if (touchesPreviewSource) {
      renderPreview();
      return;
    }
    // Phase 58 Wave 3.3: for non-loop modes, the preview is supposed
    // to fully demo each playthrough — but our numeric-patch fast path
    // would otherwise leave a frozen / disappeared preview untouched
    // when the operator nudges sliders. Force a full rebuild so the
    // operator sees the freshly-tuned playthrough every time. Loop
    // mode keeps the fast path (no visible benefit from rebuilding
    // mid-loop and it would interrupt the continuous animation).
    const freshDef = findDefinition(scope, id, boardId);
    const isNonLoop = freshDef
      && freshDef.playbackMode
      && freshDef.playbackMode !== "loop";
    if (isNonLoop && (freshDef.assetType === "mp4" || freshDef.assetType === "gif")) {
      renderPreview();
      return;
    }
    // Numeric / toggle patches — update opacity / intensity /
    // playbackRate in-place on the existing img or video element.
    // Coded effects already react live via the rAF loop reading
    // findDefinition() each tick; no rebuild needed there.
    const fresh = findDefinition(scope, id, boardId);
    updatePreviewDynamicBits(fresh);
  }

  // Update values without rebuilding — preserves input focus.
  function updatePaneDynamicBits(def) {
    if (!def) return;
    const pane = ctx.animEditorPane;
    if (!pane) return;
    const headerTitle = pane.querySelector("[data-anim-editor-field='title']");
    if (headerTitle && headerTitle.textContent !== def.name) {
      headerTitle.textContent = def.name;
    }
  }

  // W3.6-Cextra-edit-pane: re-export the 3 asset-picker keys from the
  // sub-module so the 22-key namespace contract stays intact for any
  // downstream caller. The asset-picker `<script>` is loaded BEFORE
  // this file in index.html, so its namespace is already populated at
  // parse-time of this IIFE.
  const _assetPickerNs = window.TT_BEAMER_RUNTIME_ANIMATION_EDITOR_EDIT_PANE_ASSET_PICKER || {};
  window.TT_BEAMER_RUNTIME_ANIMATION_EDITOR_EDIT_PANE = {
    init,
    clearPaneCache,
    renderPane,
    buildHeader,
    scopeLabel,
    buildIdentityCard,
    buildDefaultsCard,
    getDefaultFields,
    buildSliderRow,
    buildToggleRow,
    buildColorCard,
    buildSourceCard,
    buildAssetPickerRow: _assetPickerNs.buildAssetPickerRow,
    buildSoundCard: _assetPickerNs.buildSoundCard,
    buildSoundPickerRow: _assetPickerNs.buildSoundPickerRow,
    buildSelectRow,
    createAnimation,
    deleteAnimation,
    sanitizeName,
    findDefinition,
    patchAnimation,
    updatePaneDynamicBits,
  };
})();
