// Shared coded-effect option controls (Phase 58-w3.9g). Single source of
// truth for the per-coded-effect field set (heat / city-workers /
// solid-color / hull-flicker / power-outage), their labels, clamps,
// number formats and intra-card gating. BOTH the full animation editor
// (animation-editor-edit-pane.js → buildColorCard) and the LIVE editor
// for running instances (runtime-lifecycle-live-editor.js) build their
// coded controls from here so the two never drift.
//
// The caller injects a tiny IO bridge:
//   get(key)        → read the current value (full editor: def[key];
//                     live editor: runningInstance[key] ?? def[key]).
//   set(key, value) → write the change (full editor: patchAnimation to
//                     the DEFINITION; live editor: applyLiveEditorValue
//                     on the RUNNING instance + a live /output broadcast).
// The builder is agnostic to where values come from / go; it only owns
// WHICH controls exist for a resolved coded effect and how they gate.
//
// The row markup intentionally reuses the full editor's `anim-editor-*`
// classes (loaded globally via animation-editor.css) so the controls
// render identically in the full editor card AND the live editor panel.
// Sliders bind setPointerCapture on pointerdown (the v1.2.44 drag fix)
// so the first drag never releases when the dirty bar reflows.
(() => {
  function makeSliderRow(io, field) {
    const row = document.createElement("div");
    row.className = "anim-editor-slider-row";
    const head = document.createElement("div");
    head.className = "anim-editor-slider-row-head";
    const lab = document.createElement("span");
    lab.textContent = field.label;
    const val = document.createElement("span");
    val.className = "rd-num";
    const initial = Number(io.get(field.key));
    val.textContent = Number.isFinite(initial) ? field.format(initial) : "—";
    head.append(lab, val);
    const input = document.createElement("input");
    input.type = "range";
    input.min = String(field.min);
    input.max = String(field.max);
    input.step = String(field.step);
    input.value = String(Number.isFinite(initial) ? initial : field.min);
    // v1.2.44 drag fix — capture the pointer for the whole gesture so
    // the first input (which flips the dirty flag and may reflow the
    // layout / blur focus) doesn't detach the native range drag.
    input.addEventListener("pointerdown", (e) => {
      try { input.setPointerCapture(e.pointerId); } catch { /* unsupported — ignore */ }
    });
    input.addEventListener("input", () => {
      const v = Number(input.value);
      val.textContent = field.format(v);
      io.set(field.key, v);
    });
    row.append(head, input);
    return row;
  }

  function makeToggleRow(io, field, opts = {}) {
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
    // Optional value mapping: when field.trueValue / field.falseValue are
    // set, the toggle drives a non-boolean field (e.g. workerStyle
    // "lit"/"dark") — checked maps to trueValue, unchecked to falseValue.
    const hasMap = field.trueValue !== undefined || field.falseValue !== undefined;
    const initial = hasMap ? io.get(field.key) === field.trueValue : Boolean(io.get(field.key));
    toggle.setAttribute("aria-checked", initial ? "true" : "false");
    toggle.addEventListener("click", () => {
      const next = toggle.getAttribute("aria-checked") !== "true";
      toggle.setAttribute("aria-checked", next ? "true" : "false");
      io.set(field.key, hasMap ? (next ? field.trueValue : field.falseValue) : next);
      if (typeof opts.onChange === "function") {
        try { opts.onChange(next); } catch (err) { console.error(err); }
      }
    });
    row.append(text, toggle);
    return row;
  }

  function makeSelectRow(io, field) {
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
    select.value = String(io.get(field.key) ?? field.options[0]?.value ?? "");
    select.addEventListener("change", () => {
      io.set(field.key, select.value);
    });
    label.append(cap, select);
    return label;
  }

  function makeColorRow(io, field) {
    const label = document.createElement("label");
    label.className = "anim-editor-field-label";
    const cap = document.createElement("span");
    cap.textContent = field.label;
    const picker = document.createElement("input");
    picker.type = "color";
    const cur = String(io.get(field.key) ?? "");
    picker.value = /^#[0-9a-f]{6}$/i.test(cur) ? cur : field.fallbackHex;
    picker.addEventListener("input", () => {
      io.set(field.key, picker.value);
    });
    label.append(cap, picker);
    return label;
  }

  // Resolve the family flags for a coded effect key. `scope` gates the
  // room-only break-solid-color toggle (hull-flicker / power-outage).
  function classifyCodedType(codedType, scope) {
    const coded = String(codedType || "").trim().toLowerCase();
    return {
      coded,
      isSolidColor: coded === "solid-color",
      isColoredLight: ["mechanical-docking", "warning-beacons", "console-lighting", "generator-status", "generator-standby"].includes(coded),
      isHeat: coded === "heat",
      // resolveRoomCodedEffectType maps the legacy "city-workers-lit"
      // alias to "city-workers", but un-normalized callers can still
      // pass the lit key — treat both as city-workers.
      isCityWorkers: coded === "city-workers" || coded === "city-workers-lit",
      isHullFlicker: coded === "hull-flicker" && scope === "room",
      isPowerOutage: coded === "power-outage" && scope === "room",
      isSnow: coded === "snow",
    };
  }

  // True when the resolved coded effect exposes ANY option controls.
  // Callers use this to decide whether to render the card / panel.
  function hasCodedOptions(codedType, scope) {
    const c = classifyCodedType(codedType, scope);
    return c.isSolidColor || c.isColoredLight || c.isHeat || c.isCityWorkers
      || c.isHullFlicker || c.isPowerOutage || c.isSnow;
  }

  // Build the ordered list of coded option rows for a resolved effect.
  // Returns [] when the effect has no options (caller renders nothing).
  function buildCodedOptionRows({ scope, codedType, get, set, roomAnimations = [] }) {
    const io = { get, set };
    const rows = [];
    const {
      coded, isSolidColor, isColoredLight, isHeat, isCityWorkers, isHullFlicker, isPowerOutage, isSnow,
    } = classifyCodedType(codedType, scope);
    if (!isSolidColor && !isColoredLight && !isHeat && !isCityWorkers && !isHullFlicker && !isPowerOutage && !isSnow) {
      return rows;
    }

    if (isSolidColor || isColoredLight || isHeat || isCityWorkers) {
      const defaultLightColor = {
        "mechanical-docking": "#79caff", "console-lighting": "#ff982e",
        "generator-status": "#7edcff", "generator-standby": "#ff8240",
      }[coded] ?? "#ff382d";
      rows.push(makeColorRow(io, {
        key: "colorHex",
        label: isHeat ? "Heat tint" : isCityWorkers ? "Lantern color" : "Color",
        fallbackHex: isHeat ? "#ff7a1a" : isCityWorkers ? "#c98a4b" : isColoredLight ? defaultLightColor : "#ff0000",
      }));
    }

    if (isHeat) {
      // The sync toggle only matters while the source is hidden, so it
      // greys out (.is-disabled) while "Show heat source" is ON
      // without losing its stored value.
      const syncRow = makeToggleRow(io, {
        key: "heatSyncNearestSource",
        label: "Sync with nearest heat source",
        sub: "Pulses in sync with the nearest running Heat animation with a visible source (only applies when source is hidden).",
      });
      const applyHeatSourceGate = (showSource) => {
        syncRow.classList.toggle("is-disabled", showSource);
        const toggle = syncRow.querySelector("button.rd-toggle");
        if (toggle) toggle.disabled = showSource;
      };
      rows.push(makeToggleRow(io, {
        key: "heatShowSource",
        label: "Show heat source",
        sub: "On: bright breathing core. Off: red pulsing glow without a visible hotspot.",
      }, { onChange: (next) => applyHeatSourceGate(next) }));
      rows.push(syncRow);
      applyHeatSourceGate(io.get("heatShowSource") !== false);
      rows.push(makeToggleRow(io, {
        key: "heatIrregularPulse",
        label: "Irregular pulse",
        sub: "On: varied breathing cadence (organic, deterministic period). Off: steady pulsing.",
      }));
    }

    if (isCityWorkers) {
      rows.push(makeToggleRow(io, {
        key: "workerStyle",
        label: "Stronger lighting",
        sub: "On: brighter, lit workers (better on the beamer). Off: dark silhouettes.",
        trueValue: "lit",
        falseValue: "dark",
      }));
      rows.push(makeSliderRow(io, {
        key: "workerCount",
        label: "Worker count",
        min: 1, max: 24, step: 1,
        format: (v) => `${Math.round(v)}`,
      }));
      rows.push(makeSliderRow(io, {
        key: "workerSize",
        label: "Worker size",
        min: 0.5, max: 2, step: 0.1,
        format: (v) => `${Math.round(v * 100)}%`,
      }));
      rows.push(makeSliderRow(io, {
        key: "workerSwayAmount",
        label: "Walk sway",
        min: 0, max: 150, step: 5,
        format: (v) => `${Math.round(v)}%`,
      }));
      rows.push(makeSelectRow(io, {
        key: "workerGroups",
        label: "Groups",
        options: [
          { value: "off", label: "Off" },
          { value: "rare", label: "Rare" },
          { value: "normal", label: "Normal" },
          { value: "frequent", label: "Frequent" },
        ],
      }));
      rows.push(makeSliderRow(io, {
        key: "workerLanternShare",
        label: "Lantern share",
        min: 0, max: 100, step: 5,
        format: (v) => `${Math.round(v)}%`,
      }));
      rows.push(makeSliderRow(io, {
        key: "workerClothingBrightness",
        label: "Clothing brightness",
        min: 0.3, max: 2, step: 0.05,
        format: (v) => `${Math.round(v * 100)}%`,
      }));
      const trailIntensityRow = makeSliderRow(io, {
        key: "workerTrailIntensity",
        label: "Trail intensity",
        min: 0, max: 300, step: 5,
        format: (v) => `${Math.round(v)}%`,
      });
      const applyTrailGate = (trailsOn) => {
        trailIntensityRow.classList.toggle("is-disabled", !trailsOn);
        const input = trailIntensityRow.querySelector("input[type=range]");
        if (input) input.disabled = !trailsOn;
      };
      rows.push(makeToggleRow(io, {
        key: "workerTrails",
        label: "Snow trails",
        sub: "Workers leave slowly fading footprints in the snow.",
      }, { onChange: (next) => applyTrailGate(next) }));
      rows.push(trailIntensityRow);
      applyTrailGate(io.get("workerTrails") !== false);
      const exclusionRadiusRow = makeSliderRow(io, {
        key: "workerCenterExclusionRadius",
        label: "Exclusion radius",
        min: 0, max: 60, step: 5,
        format: (v) => `${Math.round(v)}%`,
      });
      const exclusionOffsetXRow = makeSliderRow(io, {
        key: "workerExclusionOffsetX",
        label: "Exclusion X offset",
        min: -50, max: 50, step: 5,
        format: (v) => `${Math.round(v)}%`,
      });
      const exclusionOffsetYRow = makeSliderRow(io, {
        key: "workerExclusionOffsetY",
        label: "Exclusion Y offset",
        min: -50, max: 50, step: 5,
        format: (v) => `${Math.round(v)}%`,
      });
      const exclusionRingRow = makeToggleRow(io, {
        key: "workerExclusionRingVisible",
        label: "Show exclusion ring",
        sub: "Draws a visible worn snow ring around the exclusion zone. Off: hides the ring while workers still avoid the zone.",
      });
      const gatedExclusionRows = [
        exclusionRadiusRow,
        exclusionOffsetXRow,
        exclusionOffsetYRow,
        exclusionRingRow,
      ];
      const applyExclusionGate = (on) => {
        for (const row of gatedExclusionRows) {
          row.classList.toggle("is-disabled", !on);
          const input = row.querySelector("input[type=range], .rd-toggle");
          if (input) input.disabled = !on;
        }
      };
      rows.push(makeToggleRow(io, {
        key: "workerCenterExclusion",
        label: "Exclude center",
        sub: "Workers and trails avoid a circular area around the center (e.g. the generator).",
      }, { onChange: (next) => applyExclusionGate(next) }));
      rows.push(exclusionRadiusRow, exclusionOffsetXRow, exclusionOffsetYRow, exclusionRingRow);
      applyExclusionGate(io.get("workerCenterExclusion") === true);
    }

    if (isSnow) {
      rows.push(makeSliderRow(io, {
        key: "snowDensity",
        label: "Density",
        min: 0, max: 100, step: 5,
        format: (v) => `${Math.round(v)}%`,
      }));
      rows.push(makeSliderRow(io, {
        key: "snowSpeed",
        label: "Speed",
        min: 0, max: 100, step: 5,
        format: (v) => `${Math.round(v)}%`,
      }));
      rows.push(makeSliderRow(io, {
        key: "snowFlakeSize",
        label: "Mean flake size",
        min: 0, max: 100, step: 5,
        format: (v) => `${Math.round(v)}%`,
      }));
      rows.push(makeToggleRow(io, {
        key: "snowStorm",
        label: "Storm",
        sub: "On: wind-driven, denser, faster snow with diagonal streaks. Off: calm snowfall.",
      }));
    }

    if (isHullFlicker) {
      rows.push(makeToggleRow(io, {
        key: "breaksSolidColor",
        label: "Break solid color",
        sub: "Cuts any solid-color animation in the same room during the flicker’s off-gate.",
      }));
      const currentLink = String(io.get("inactiveColorAnimationId") ?? "");
      const choices = [{ value: "", label: "Off (always default white)" }];
      for (const anim of roomAnimations) {
        if (anim?.id) choices.push({ value: anim.id, label: anim.name || anim.id });
      }
      if (currentLink && !choices.some(opt => opt.value === currentLink)) {
        choices.push({ value: currentLink, label: `${currentLink} (saved)` });
      }
      const fallbackColorRow = makeColorRow(io, {
        key: "inactiveColorHex",
        label: "Fallback color",
        fallbackHex: "#ff2620",
      });
      const transitionRow = makeSliderRow(io, {
        key: "inactiveColorTransitionMs",
        label: "Color transition",
        min: 0,
        max: 5000,
        step: 100,
        format: (v) => (v <= 0 ? "Instant" : `${(v / 1000).toFixed(1)} s`),
      });
      const linkRow = makeSelectRow({
        get: key => io.get(key) ?? "",
        set: (key, value) => {
          io.set(key, value || null);
          fallbackColorRow.hidden = !value;
          transitionRow.hidden = !value;
        },
      }, {
        key: "inactiveColorAnimationId",
        label: "Fallback color when room animation is off",
        options: choices,
      });
      fallbackColorRow.hidden = !currentLink;
      transitionRow.hidden = !currentLink;
      rows.push(linkRow, fallbackColorRow, transitionRow);
    }
    if (isPowerOutage) {
      rows.push(makeToggleRow(io, {
        key: "breaksSolidColor",
        label: "Break solid color",
        sub: "Cuts any solid-color animation in the same room except during the brief blue-flash flickers.",
      }));
    }

    return rows;
  }

  // Phase 58-w3.9h: optional fade-in/fade-out controls. NOT coded-specific
  // — fade applies to every animation (mp4/gif/coded, all scopes) — but
  // lives here so the full editor AND the live editor build the toggle +
  // conditional slider from one place (same IO-bridge contract). The
  // "Fade-Dauer" slider is hidden until the "Ein-/Ausblenden" toggle is ON
  // (visibility dependency, mirroring the coded gating pattern above).
  function buildFadeOptionRows({ get, set }) {
    const io = { get, set };
    const rows = [];
    const durationRow = makeSliderRow(io, {
      key: "fadeDurationMs",
      label: "Fade duration",
      min: 100, max: 5000, step: 50,
      format: (v) => `${(Math.round(v) / 1000).toFixed(2)} s`,
    });
    const applyFadeGate = (on) => {
      durationRow.hidden = !on;
    };
    rows.push(makeToggleRow(io, {
      key: "fadeEnabled",
      label: "Fade in / out",
      sub: "Smoothly fade in and out when starting and stopping instead of an abrupt cut.",
    }, { onChange: (next) => applyFadeGate(next) }));
    rows.push(durationRow);
    applyFadeGate(io.get("fadeEnabled") === true);
    return rows;
  }

  // The set of definition/instance keys this builder can read/write.
  // The live editor uses it to snapshot (for Discard) + persist
  // (Save as default) the full coded field set without hard-coding the
  // list in two places.
  const CODED_OPTION_KEYS = [
    "colorHex",
    "inactiveColorAnimationId",
    "inactiveColorHex",
    "inactiveColorTransitionMs",
    "heatShowSource",
    "heatSyncNearestSource",
    "heatIrregularPulse",
    "workerStyle",
    "workerCount",
    "workerSize",
    "workerSwayAmount",
    "workerGroups",
    "workerLanternShare",
    "workerClothingBrightness",
    "workerTrails",
    "workerTrailIntensity",
    "workerCenterExclusion",
    "workerCenterExclusionRadius",
    "workerExclusionOffsetX",
    "workerExclusionOffsetY",
    "workerExclusionRingVisible",
    "snowDensity",
    "snowSpeed",
    "snowStorm",
    "snowFlakeSize",
    "breaksSolidColor",
  ];

  window.TT_BEAMER_RUNTIME_ANIMATION_CODED_OPTIONS = {
    buildCodedOptionRows,
    buildFadeOptionRows,
    classifyCodedType,
    hasCodedOptions,
    CODED_OPTION_KEYS,
  };
})();
