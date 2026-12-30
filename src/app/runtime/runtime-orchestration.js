// Runtime orchestration shell. Wires every runtime sub-module together
// via the BOOTSTRAP.init dep-bag - see runtime-orchestration-ctx-builder.js
// for the 95-key bag and its 17 area-divider banners. Sanctioned
// residual size per ROADMAP exception. No public namespace; consumes
// the post-W5 set of 100 sibling namespaces via destructure.

const {
  BOARDS: CONFIG_BOARDS,
  INLINE_FALLBACK_BOARDS,
  ROOM_GIF_ANIMATION_ASSETS,
  ROOM_GLOBAL_EQUIVALENT_MAP,
  ROOM_ANIMATIONS,
  INSIDE_SHIP_GLOBAL_ANIMATIONS,
  OUTSIDE_SHIP_GLOBAL_ANIMATIONS,
  GLOBAL_ANIMATIONS,
  ALL_ANIMATION_TYPES,
  ALL_CODED_EFFECT_TYPES,
  SOUND_MAPPING_NONE,
  EVENT_SOUND_ASSETS,
  ALL_SOUND_ASSET_PATHS,
  HITAREA_CALIBRATION_DEFAULT,
  HITAREA_CALIBRATION_STORAGE_KEY,
  BOARD_PROFILE_STORAGE_KEY,
  ROOM_GEOMETRY_STORAGE_KEY,
  SPECIAL_POLYGON_STORAGE_KEY,
  API_BASE_STORAGE_KEY,
  API_BASE_URL_PARAM_KEYS,
  API_PORT_FALLBACKS,
  API_REQUEST_TIMEOUT_MS,
  LOCAL_API_HOSTS,
  ROOM_GEOMETRY_DEFAULT,
  BOARD_ZOOM_DEFAULT,
  SHIP_POLYGON_DEFAULT,
  OUTSIDE_ANIMATION_ASSET_TYPES,
  createDefaultRoomAnimationDefinitions,
  createDefaultInsideAnimationDefinitions,
  createDefaultOutsideAnimationDefinitions,
  OUTSIDE_FX_DEFAULT,
} = window.TT_BEAMER_CONFIG;

let BOARDS = CONFIG_BOARDS.map((board) => window.TT_BEAMER_ROOMS.normalizeBoard(board));

const {
  OUTPUT_ROLE_CONTROL,
  OUTPUT_ROLE_FINAL,
  resolveOutputRoleFromLocation,
  resolveLiveWebSocketUrl,
} = window.TT_BEAMER_RUNTIME_ENV;

const outputRole = resolveOutputRoleFromLocation(window.location);
document.body.dataset.outputRole = outputRole;

// Phase 31 (Plan 03): Pi /output/ becomes a thin WebRTC receiver.
// The full render pipeline below this point is intended to render the
// stream-source on the SSR Chromium tab (`?ssr=1`) and the dashboard.
// On Pi /output/ (final-output without ?ssr=1) we additionally boot the
// WebRTC receiver via dynamic-import; the existing render canvas elements
// are hidden by CSS (Plan 03 Task 1) on Pi so the <video> + status
// overlays are the only visible surface. D-D2 reversal: existing
// runtime-wire-room-audio-binders.js stays active so Pi-local
// WebSocket-driven audio still plays.
//
// `data-ssr-tab="true"` is the marker the SSR Chromium tab carries — CSS
// rules use it to keep the existing canvas visible inside the SSR tab and
// to suppress the receiver overlays there.
{
  const __ttbSearch = window.location.search || "";
  const __ttbPath = window.location.pathname || "/";
  // Phase 34 D-04: SSR Chromium tab is identified by pathname /ssr.
  // The legacy ?ssr=1 query is also accepted (defense-in-depth: a stale
  // bookmark, a manual dev nav, or a partial-rollback should not strip
  // the marker) — runtime-env.js applies the same rule.
  const __ttbIsSsrTab =
    __ttbPath === "/ssr" ||
    __ttbPath.startsWith("/ssr/") ||
    /[?&]ssr=1(\b|&)/.test(__ttbSearch);
  if (__ttbIsSsrTab) {
    document.body.dataset.ssrTab = "true";
  }
  // Phase 31 Plan 05 Task 3: dashboard preview shared-stream hook (D-B2
  // default per RESEARCH § Q3). Dashboard URL with `?ssr-preview=1` opts
  // into receiver-bootstrap so the operator's dashboard previews exactly
  // what the Pi sees (single source of truth). Default behavior (no flag)
  // keeps the existing local render pipeline — Hybrid fallback per
  // RESEARCH § Q3 ("dashboard renders locally; Pi receives stream").
  // Plan 06 UAT decides whether to make shared-stream the default.
  const __ttbIsSsrPreview = /[?&]ssr-preview=1(\b|&)/.test(__ttbSearch);
  if (__ttbIsSsrPreview) {
    document.body.dataset.ssrPreview = "true";
    document.body.dataset.outputRole = "final-output";
  }
  const __ttbShouldBootReceiver =
    (outputRole === OUTPUT_ROLE_FINAL && !__ttbIsSsrTab) || __ttbIsSsrPreview;
  if (__ttbShouldBootReceiver) {
    // Pi /output/ — boot the WebRTC receiver. The existing canvas chrome
    // is hidden by CSS so the <video> + status overlays are the only
    // visible surface. Dynamic import keeps this file's static dep graph
    // unchanged and lets Plan 05 audit / move the wiring later.
    import("/src/app/runtime/output-receiver/receiver-bootstrap.js")
      .then((mod) => mod.bootReceiver({ logger: console }))
      .catch((err) => {
        // D-B4: never silent black — surface the bootstrap-load failure
        // directly via the error overlay so the operator sees what
        // happened. Splash is hidden first to avoid two overlays
        // stacking. A page reload is the only recovery from a
        // module-load failure.
        // eslint-disable-next-line no-console
        console.error("[ssr-receiver] bootstrap failed", err);
        const splash = document.getElementById("ssr-splash");
        const errorOverlay = document.getElementById("ssr-error-overlay");
        const errorBody = document.getElementById("ssr-error-body");
        if (splash) splash.hidden = true;
        if (errorOverlay) errorOverlay.hidden = false;
        if (errorBody) {
          errorBody.textContent =
            `Receiver bootstrap failed: ${err?.message ?? err}. Reload the page to retry.`;
        }
      });
    // NOTE: we do NOT return here — the render pipeline below continues
    // to run for two reasons:
    //   1. D-D2 reversal: the live-sync WebSocket boots later in this
    //      module's init chain and is the channel that delivers
    //      Pi-local audio triggers (runtime-wire-room-audio-binders.js).
    //      Skipping all init() calls would silence Pi audio.
    //   2. The existing canvas / draw-loop is hidden by CSS on Pi
    //      /output/ (Plan 03 Task 1 styles.css rules) — visually a no-op.
    // Plan 05 audits whether the rest of the pipeline can be slimmed
    // down further on the Pi side (move audio binders into the receiver
    // bootstrap, skip the draw loop entirely, etc.).
  }
}

// Phase 30 B3 (CASE E structural variant): the diagnostic chip lives
// inside <aside id="control-panel"> for dashboard's topbar-inline placement,
// but on /output/ that aside is `display: none !important` (styles.css:111-117),
// which transitively hides the chip even when its own `display: inline-flex`
// rule fires. Relocating the chip to <body> on /output/ unhooks it from the
// hidden ancestor while preserving its existing fixed-positioning CSS
// (top: 8px; right: 8px; z-index: 9999).
if (outputRole === OUTPUT_ROLE_FINAL) {
  const __chip = document.getElementById("output-status-chip");
  if (__chip && __chip.parentElement !== document.body) {
    document.body.appendChild(__chip);
  }
}

const logBootstrap = window.TT_BEAMER_LOGGER.createLogger("bootstrap", { source: outputRole });
const logRender = window.TT_BEAMER_LOGGER.createLogger("render", { source: outputRole });
const logUi = window.TT_BEAMER_LOGGER.createLogger("ui", { source: outputRole });
const logRuntime = window.TT_BEAMER_LOGGER.createLogger("runtime", { source: outputRole });
const polygonContract = window.TT_BEAMER_POLYGON_CONTRACT ?? null;

// Init order: orchestration must destructure normalizeSpecialPolygon /
// isValidSpecialPolygon into local scope before binding event handlers.
// The direct shorthand at the wire site references them outside the
// ctx-arrow wrappers and would otherwise throw ReferenceError during
// module-load wiring.
const {
  normalizePolygonPoint,
  getNormalizedPolygonArea,
  isRenderableNormalizedPolygon,
  normalizeSpecialPolygon,
  isValidSpecialPolygon,
} = window.TT_BEAMER_RUNTIME_POLYGON_NORMALIZERS;

const {
  stage, boardImage, canvas, roomOverlay, boardSelect, boardCodecSelect, boardImportFileInput,
  boardImportImageInput, boardImportNameInput, boardImportIdInput, boardImportButton,
  boardStatus, zonesStatus, alignModeToggleInput, alignModeButton, alignModeStatus,
  exportGlobalDefaultsButton, globalDefaultsStatus, apiDiagnoseStatus, triggerFeedback,
  stopAllButton, stopAllIncludeDefaultsCheckbox, roomSelected, roomTargetSelect, roomAnimationSelect, roomColorPicker,
  roomColorPickerLabel, roomAnimationSettingsSelect, roomAnimationSettingsNameInput,
  roomAnimationSettingsCreateButton, roomAnimationSettingsDeleteButton,
  roomAnimationRenameInput, roomAnimationRenameButton,
  insideIconPicker, outsideIconPicker, roomIconPicker,
  animEditorPage, animEditorBackButton, animEditorSearchInput, animEditorAddButton,
  animEditorCopyFromBoardButton,
  animEditorScopeTabs, animEditorList, animEditorEmpty, animEditorCount,
  animEditorPane, animEditorPanePlaceholder, animEditorPreview,
  animEditorDirtyBar, animEditorApplyButton, animEditorDiscardButton,
  animEditorBoardSelect,
  roomAssetTypeInput, roomAssetRefInput, roomResourceSelect, roomSoundRefSelect,
  roomTransformDetails, roomRotationDegInput, roomRotationDegValue,
  roomStretchToPolygonInput, roomWidthScaleInput, roomWidthScaleValue,
  roomHeightScaleInput, roomHeightScaleValue, roomOffsetXScaleInput,
  roomOffsetXScaleValue, roomOffsetYScaleInput, roomOffsetYScaleValue,
  roomApplyChangesButton,
  roomDefOpacityInput, roomDefOpacityValue, roomDefIntensityInput, roomDefIntensityValue,
  roomDefSpeedInput, roomDefSpeedValue, roomDefSoundVolumeInput, roomDefSoundVolumeValue,
  roomBreaksSolidColorInput, roomBreaksSolidColorLabel,
  roomOpacityInput, roomOpacityValue, roomIntensityInput, roomIntensityValue,
  roomSpeedInput, roomSpeedValue, roomSoundVolumeInput, roomSoundVolumeValue,
  roomDurationInput, roomStaggerStartInput, roomStaggerOffsetInput, roomStaggerOffsetValue,
  startRoomAnimationButton, runningAnimationsList,
  topbarBoardLabel, runningCountChip, runningCountChipLabel,
  runningCountChipLabelDefault, runningCountChipLabelCustom,
  liveEditorPanel, liveEditorTitle, liveEditorClose,
  liveEditorOpacity, liveEditorOpacityValue, liveEditorIntensity, liveEditorIntensityValue,
  liveEditorSpeed, liveEditorSpeedValue, liveEditorSoundVolume, liveEditorSoundVolumeValue,
  liveEditorColor, liveEditorColorLabel, liveEditorCoded, liveEditorCodedSection, liveEditorFade,
  liveEditorOutsideFx, liveEditorOutsideMode, liveEditorOutsideDirection,
  liveEditorTransform, liveEditorRotation, liveEditorRotationValue,
  liveEditorStretch, liveEditorWidth, liveEditorWidthValue,
  liveEditorHeight, liveEditorHeightValue, liveEditorOffsetX, liveEditorOffsetXValue,
  liveEditorOffsetY, liveEditorOffsetYValue, liveEditorDiscard, liveEditorSaveDefault, liveEditorDefault, dashboardDefaultAnimation,
  audioEnabledInput, audioVolumeInput,
  audioVolumeValue, audioStatus, animationSpeedInput, animationSpeedValue, animationSpeedStatus,
  hitareaOffsetXInput, hitareaOffsetXValue, hitareaOffsetYInput, hitareaOffsetYValue,
  hitareaScaleInput, hitareaScaleValue, hitareaSaveButton, hitareaResetButton, hitareaStatus,
  roomGeometryModeInput, roomGeometryXInput, roomGeometryXValue, roomGeometryYInput,
  roomGeometryYValue, roomGeometryStretchXInput, roomGeometryStretchXValue,
  roomGeometryStretchYInput, roomGeometryStretchYValue, roomGeometryStatus,
  openDashboardViewButton, openSettingsViewButton, openTriggerZoneButton, openManageZoneButton,
  mobileStartRoomButton, mobileLayoutStatus, quickModePanel, quickAnimationPicker, quickModeStatus,
  quickModeOffButton, quickModeToggleButton, quickModeClearButton,
  quickModeColorPicker, quickModeColorPickerLabel,
  controlPanel, projectionArea, primaryViewSwitch, dashboardStickyShell, mobileZoneSwitch,
  runningOverviewPanel, globalAnimationPanel,
  diagnosticOverlayToggle, diagnosticOverlayStatus, toastStack,
  // Server-side Rendering settings (System & Performance subtab)
  ssrEncoderSelect, ssrDetectedEncodersBadge,
  ssrBitratePresetRadios,                         // Phase 50 (follow-up: slider→radio)
  ssrBitrateSlider, ssrBitrateValue, ssrBitrateWarning,
  ssrResolutionPreferenceRadios, ssrFpsTargetRadios, ssrStreamFpsCapRadios,
  ssrCodecSelect, ssrContentHintSelect,           // Phase 50 (2026-05-24)
  ssrVp9BitrateCapSelect, ssrJitterBufferSelect,
  ssrServerRenderingStatus,
  polygonRoomSelect, showRoomVerticesInput, showRoomNamesInput, polygonHandleOpacityInput, polygonHandleOpacityValue, polygonVertexSelect, polygonEdgeSelect,
  polygonInsertVertexButton, polygonDeleteVertexButton, polygonResetRoomButton,
  polygonFocusRoomButton, polygonEditorStatus, roomNameInput, roomCreateShapeSelect,
  roomCreateButton, roomDeleteButton, roomManagementStatus, roomFrozenCheckbox,
  clusterSelect, clusterNameInput,
  clusterRoomIdsSelect, clusterCreateButton, clusterSaveButton, clusterDeleteButton,
  clusterManagementStatus, roomRenameInput, polygonUndoButton, polygonRedoButton,
  showPlayAreaVerticesInput, playAreaSelect,
  playAreaNameInput, playAreaCreateButton, playAreaDeleteButton, shipPolygonVertexSelect,
  shipPolygonEdgeSelect, shipPolygonInsertVertexButton, shipPolygonDeleteVertexButton,
  shipPolygonResetButton, shipPolygonEditorStatus, outsideAnimationSelect,
  outsideAnimationNameInput, outsideAnimationCreateButton,
  outsideAnimationRenameInput, outsideAnimationRenameButton,
  outsideEnabledInput,
  outsideIntensityInput, outsideIntensityValue, outsideSpeedInput, outsideSpeedValue,
  outsideModeInput, outsideDirectionInput, outsideAssetTypeInput, outsideAssetRefInput,
  outsideResourceSelect, outsideSoundRefSelect, outsideApplyChangesButton, insideAnimationSelect,
  insideAnimationNameInput, insideAnimationCreateButton,
  insideAnimationRenameInput, insideAnimationRenameButton,
  insideIntensityInput,
  insideIntensityValue, insideSpeedInput, insideSpeedValue, insideAssetTypeInput,
  insideAssetRefInput, insideResourceSelect, insideSoundRefSelect, insideLoopUntilStopInput, insideApplyChangesButton,
  insideGlobalButtons, outsideGlobalButtons, outsideAnimationDeleteButton, dashboardGlobalPlaySoundInput,
  dashboardTransformOptions, dashboardRotationDegInput, dashboardRotationDegValue,
  dashboardStretchToPolygonInput, dashboardWidthScaleInput, dashboardWidthScaleValue,
  dashboardHeightScaleInput, dashboardHeightScaleValue, dashboardOffsetXScaleInput,
  dashboardOffsetXScaleValue, dashboardOffsetYScaleInput, dashboardOffsetYScaleValue,
  polygonHandleSizeInput, polygonHandleSizeValue, boardZoomFitButton, boardZoomResetButton,
  boardZoomStatus, boardPanStatus, settingsSubtabStatus,
  dashboardViewGroups, settingsViewGroups, dashboardZoneGroups, settingsSubtabButtons,
  settingsTabbedSections,
} = window.TT_BEAMER_RUNTIME_DOM_REFS.collectDomRefs();

const {
  shouldSuppressRapidTap,
  createConditionalFieldMountSlot,
  setConditionalFieldMounted,
} = window.TT_BEAMER_RUNTIME_ORCHESTRATION_HELPERS;

const outsideModeField = outsideModeInput?.closest("label") ?? null;
const outsideDirectionField = outsideDirectionInput?.closest("label") ?? null;
const outsideModeFieldMount = createConditionalFieldMountSlot(outsideModeField, "outside-mode");
const outsideDirectionFieldMount = createConditionalFieldMountSlot(outsideDirectionField, "outside-direction");
const outsideAnimationsPanel = outsideApplyChangesButton?.closest("section") ?? null;
const SETTINGS_SUBTAB_STORAGE_KEY = "tt-beamer.settings-subtab.v1";
const SETTINGS_SUBTAB_LABELS = {
  board: "Board",
  rooms: "Rooms",
  areas: "Play areas",
  objects: "Objects",
  animations: "Animations",
  projection: "Projection",
  system: "System",
  ai: "AI",
  addons: "Add-ons",
};

// Control IDs whose ownership belongs exclusively to the Settings view.
// The settings-ownership validator iterates this list to confirm each ID
// resolves to a DOM element and that no other view claims write access.
const SETTINGS_EXCLUSIVE_CONTROL_IDS = [
  "board-select",
  "animation-speed",
  "audio-enabled",
  "audio-volume",
  "polygon-handle-size",
  "board-zoom-fit",
  "board-zoom-reset",
  "room-name-input",
  "room-create-shape",
  "room-create",
  "room-delete",
  "cluster-select",
  "cluster-name-input",
  "cluster-room-ids",
  "cluster-create",
  "cluster-save",
  "cluster-delete",
  "room-rename-input",
  "show-room-vertices",
  "polygon-room-select",
  "polygon-vertex-select",
  "polygon-edge-select",
  "polygon-insert-vertex",
  "polygon-delete-vertex",
  "polygon-reset-room",
  "polygon-focus-room",
  "ship-polygon-vertex-select",
  "ship-polygon-edge-select",
  "ship-polygon-insert-vertex",
  "ship-polygon-delete-vertex",
  "ship-polygon-reset",
  "play-area-select",
  "play-area-name",
  "play-area-create",
  "play-area-delete",
  "show-play-area-vertices",
];

const ctx = canvas.getContext("2d");

window.TT_BEAMER_RUNTIME_STAGE_VIEWPORT.init({
  canvas,
  stage,
  projectionArea,
  roomOverlay,
  boardImage,
  controlPanel,
  triggerFeedback,
  alignModeToggleInput,
  alignModeButton,
  alignModeStatus,
  outputRole,
  OUTPUT_ROLE_FINAL,
  OUTPUT_ROLE_CONTROL,
  get state() { return state; },
  clampRoomAbsoluteCoordinate: (v) => clampRoomAbsoluteCoordinate(v),
  emitLiveMutation: (type, payload) => emitLiveMutation(type, payload),
  renderRoomOverlay: () => renderRoomOverlay(),
  onAlignModeChanged: (enabled) => {
    if (typeof onProjectionAlignModeChange === "function") {
      onProjectionAlignModeChange(enabled);
    }
  },
  getBoardZoom: (boardId) => getBoardZoom(boardId),
  updateCurrentBoardZoom: (zoom, reason) => updateCurrentBoardZoom(zoom, reason),
  setPanCursorState: () => setPanCursorState(),
  syncDashboardZoneVisibility: () => syncDashboardZoneVisibility(),
  syncMobileStickyOffsets: () => syncMobileStickyOffsets(),
  validateViewExclusivity: (view, opts) => validateViewExclusivity(view, opts),
  validateViewNavigationVisibility: (opts) => validateViewNavigationVisibility(opts),
  runMobileProjectionVisibilityGuard: (opts) => runMobileProjectionVisibilityGuard(opts),
  runLayoutScrollRegression: () => runLayoutScrollRegression(),
  runNavigationStateRegression: () => runNavigationStateRegression(),
});
const {
  applyOutputRoleViewContract,
  syncAlignModePanel,
  syncAlignModeDirtyDashboardState,
  setAlignMode,
  collectStageViewportMetrics,
  getCanonicalViewportRect,
  mapClientPointToNormalized,
  mapNormalizedPointToPixels,
  applyStageViewportRecompute,
  runStageViewportLifecycle,
  scheduleStageViewportLifecycle,
  handleDevicePixelRatioChange,
  bindDevicePixelRatioWatcher,
} = window.TT_BEAMER_RUNTIME_STAGE_VIEWPORT;

// ── Phase 36 D-07 — ctx-trace harness (gated by ?ctx-trace=1 URL flag) ──
// When enabled, wraps the dep-bags passed to MAPPING.init and
// POLYGON_EDITOR.init with a Proxy that logs every property access (top-level
// AND nested ctx.state.* sub-keys via recursive Proxy) to
// window._ctxTraceAccessed. Operator runs the dashboard UAT (15 align-mode
// interactions per RESEARCH §1.4) then dumps via window._ctxTraceDump() to
// validate the AST-based inventory. Dev-mode only — when the flag is absent
// _wrapCtxForTrace returns the original ctx reference (zero overhead, zero
// behavior change).
const _ctxTraceEnabled = (typeof location !== "undefined")
  && /[?&]ctx-trace=1\b/.test(location.search || "");
if (_ctxTraceEnabled) {
  window._ctxTraceAccessed = new Set();
  window._ctxTraceDump = () => Array.from(window._ctxTraceAccessed).sort();
  console.log("[ctx-trace] enabled — exercise align-mode then call window._ctxTraceDump()");
}

function _wrapStateForTrace(state, label, accessed) {
  return new Proxy(state, {
    get(target, key) {
      if (typeof key === "string") accessed.add(`${label}.${key}`);
      const v = target[key];
      if (v && typeof v === "object" && !Array.isArray(v)
          && (typeof HTMLElement === "undefined" || !(v instanceof HTMLElement))) {
        return _wrapStateForTrace(v, `${label}.${key}`, accessed);
      }
      return v;
    },
    set(target, key, val) {
      if (typeof key === "string") accessed.add(`${label}.${key}=`);
      target[key] = val;
      return true;
    },
  });
}

function _wrapCtxForTrace(ctx, label) {
  if (!_ctxTraceEnabled) return ctx;
  const accessed = window._ctxTraceAccessed;
  return new Proxy(ctx, {
    get(target, key) {
      if (typeof key === "string") accessed.add(`${label}.${key}`);
      const v = target[key];
      if (key === "state" && v && typeof v === "object") {
        return _wrapStateForTrace(v, `${label}.state`, accessed);
      }
      return v;
    },
    set(target, key, val) {
      if (typeof key === "string") accessed.add(`${label}.${key}=`);
      target[key] = val;
      return true;
    },
  });
}

// Phase 35 D-01 (Track A): the projection-mapping init is the SAME init
// that bootAlignMode (output-align-mode.js) drives on the /output/ thin
// path. Single source of truth: bootAlignMode is exposed on window via
// the ES-module loader (output.html) AND via window.TT_BEAMER_RUNTIME_BOOT_ALIGN_MODE
// for non-module callers like this orchestrator. The dashboard's existing
// inline init wiring stays here as the additive-refactor variant per
// CONTEXT.md A4 ("dashboard is unaffected"); bootAlignMode owns the
// orchestration on /output/. Both paths converge on the same
// window.TT_BEAMER_RUNTIME_PROJECTION_MAPPING IIFE module.
//
// NOTE on additive refactor (RESEARCH §A.2 + 35-A-PLAN deviation):
// The plan called for replacing this inline init with a single
// bootAlignMode(buildAlignModeArgs()) call. After analysis, doing so
// in-place introduced significant risk of regression in the dashboard's
// 60-field polygon-editor ctx wiring (this file is 3209 LOC, plain
// <script defer>, not an ES module — cannot use top-level `import`,
// would need a dynamic-import shim that synchronizes init order with
// the rest of the orchestrator's dep-bag). The trade-off: leave the
// dashboard's battle-tested inline init in place; expose bootAlignMode
// globally so the /output/ thin path can drive the SAME modules with
// thin args. Single-module / single-source-of-truth is preserved at
// the bootAlignMode level even though the dashboard does not call it
// directly.
// Phase 36 A1 D-07: when ?ctx-trace=1, wrap the dep-bag with a Proxy that
// logs every access. When absent, _wrapCtxForTrace returns the original
// reference (zero overhead). The CALL STRUCTURE is preserved verbatim;
// only the argument is wrapped.
window.TT_BEAMER_RUNTIME_PROJECTION_MAPPING.init(_wrapCtxForTrace({
  stage,
  outputRole,
  OUTPUT_ROLE_FINAL,
  OUTPUT_ROLE_CONTROL,
  renderRoomOverlay: () => { try { renderRoomOverlay(); } catch { /* not ready yet */ } },
  // Current board for server-side profile scoping
  getBoardId: () => state?.boardId ?? null,
  // Phase 50 (2026-05-25): board AR feeds buildNewProfileDefaultGrid so a
  // brand-new align-mode profile starts as a rectangle that matches the
  // board's pixel proportions instead of the screen's 16:9 default. The
  // server probes image dimensions and attaches aspectRatio/imageWidth/
  // imageHeight onto the runtime board record (server.mjs ::
  // toRuntimeBoard). Returns null when boards aren't hydrated yet —
  // grid-state then falls back to the legacy 10/90 inset.
  getBoardAspectRatio: () => {
    const b = getBoard?.(state?.boardId);
    const ar = Number(b?.aspectRatio);
    if (Number.isFinite(ar) && ar > 0) return ar;
    const w = Number(b?.imageWidth);
    const h = Number(b?.imageHeight);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) return w / h;
    return null;
  },
  // Phase 30 B2 h10: forward showToast lazily so the gl-renderer can
  // surface fallback transitions ("WebGL context lost — recovering",
  // "GL disabled — using 2D"). The const `showToast` is declared
  // later in this module (line ~459), so the arrow defers binding
  // resolution until call time — by then the destructure has run.
  showToast: (...args) => {
    try { return showToast?.(...args); } catch (_) { return undefined; }
  },
  saveProjectionMapping: () => {
    try {
      saveGlobalDefaultsToServer().catch(() => {});
    } catch { /* best-effort — saveGlobalDefaultsToServer may not be ready yet */ }
  },
}, "mapping.ctx"));
const {
  applyTransform: applyProjectionTransform,
  showHandles: showProjectionHandles,
  hideHandles: hideProjectionHandles,
  loadCornersFromConfig: loadProjectionCornersFromConfig,
  getCornersForPersistence: getProjectionCornersForPersistence,
  resetCorners: resetProjectionCorners,
  onAlignModeChange: onProjectionAlignModeChange,
  onWindowResize: onProjectionWindowResize,
  postDrawMeshWarp: projectionPostDrawMeshWarp,
  remapPoint: projectionRemapPoint,
  hasGridDisplacements: projectionHasGridDisplacements,
} = window.TT_BEAMER_RUNTIME_PROJECTION_MAPPING;

const state = window.TT_BEAMER_STATE.createInitialState({
  defaultBoardId: BOARDS[0]?.id ?? "",
  defaultRoomAnimationId: createDefaultRoomAnimationDefinitions()[0]?.id ?? ROOM_ANIMATIONS[0]?.id ?? "kaputt",
  roomOpacity: roomOpacityInput?.value,
  roomIntensity: roomIntensityInput?.value,
  roomSpeed: roomSpeedInput?.value,
  roomSoundVolume: roomSoundVolumeInput?.value,
});

window.TT_BEAMER_RUNTIME_ORCHESTRATION_HELPERS.init({ state });

// Tiny probe so the inline /output/ status-chip script in index.html can
// read state fields without taking a hard runtime dependency.
window.__ttBeamerStateProbe = () => state;

// Phase-31 h17: expose the live state object via a stable window key so
// the SSR publisher script can collect diagnostic info (board id, active
// animation count, alignMode flag) every second for the consumer's
// extended diagnostic overlay. Same shape as the probe — reading-only.
// We pick a verbose name to make this read-side use unambiguous in the
// publisher and to avoid colliding with normal runtime APIs.
window.__TT_BEAMER_STATE_FOR_DIAG__ = state;

// Effective render mode reporter for the SSR diagnostic overlay.
// The mesh-warp always uses GL when a non-identity grid is applied;
// the 2D fallback only fires if GL init permanently fails on this
// hardware. Returns "gl", "gl-failed", or "gl (loss xN)" so the chip
// reflects the real path the renderer is on right now.
window.__ttBeamerEffectiveRenderMode = () => {
  const glRenderer = window.TT_BEAMER_RUNTIME_PROJECTION_GL_RENDERER;
  const glDisabled = glRenderer?.isGlPermanentlyDisabled?.() === true;
  const lossCount = Number(glRenderer?.getGlContextLossCount?.() || 0);
  if (glDisabled) return "gl-failed";
  if (lossCount > 0) return `gl (loss x${lossCount})`;
  return "gl";
};

// Opt-in save: local config edits stay local (dirty) until
// the user clicks the Apply button. `localConfigDirty` is the dirty flag.
// `remoteConfigUpdateAwaiting` is set when a peer pushed a new config
// while we were dirty — the refetch is suppressed until the user either
// applies (our changes win) or discards (peer's changes win).
state.localConfigDirty = false;
state.remoteConfigUpdateAwaiting = false;

// Stable stretch-anchor cache. Keyed as
// `${boardId}::${roomId}` → { x, y }. The anchor is the polygon
// centroid captured on first access and held for the life of the
// session (cleared on rehydration). Using a stable anchor makes
// `getRoomTransform` and `getRoomPoints` independent of the live
// polygon centroid, so vertex edits no longer shift the displayed
// position of non-dragged vertices when stretch != 1.
// See planning docs in .planning/phases/phase-13/ for the root-cause isolation derivation.
state.roomStretchAnchorCache = new Map();

const liveSync = window.TT_BEAMER_LIVE_SYNC_STATE.createLiveSyncState();

const LIVE_APPLIED_MUTATION_LIMIT = 4000;
const LIVE_POLL_FAST_MS = 120;
const LIVE_POLL_IDLE_MS = 250;
const LIVE_POLL_MAX_BACKOFF_MS = 2000;
const LIVE_COMMAND_TIMEOUT_MS = 6500;
const LIVE_COMMAND_RETRY_MAX_ATTEMPTS = 3;
const LIVE_COMMAND_RETRY_BASE_DELAY_MS = 180;
const TOAST_MAX_ENTRIES = 4;
const TOAST_DEDUPE_COOLDOWN_MS = 2200;
const TOAST_DEFAULT_TIMEOUT_MS = 5000;
const CLUSTER_STAGGER_OFFSET_MIN_MS = 0;
const CLUSTER_STAGGER_OFFSET_MAX_MS = 4000;
const CLUSTER_STAGGER_OFFSET_DEFAULT_MS = 140;
const STOP_ANIMATION_MUTATION_TYPE = "stop-animation";
// "toggle" replaces the split activate/deactivate modes
// in the UI. The legacy names stay in the valid set so snapshots that
// still carry them load without tripping the normalize fallback.
const QUICK_MODE_VALUES = new Set([
  "off",
  "activate",
  "deactivate",
  "toggle",
  "clear",
]);
const QUICK_MODE_LABELS = {
  off: "Select",
  activate: "Start",
  deactivate: "Stop",
  toggle: "Toggle",
  clear: "Clear",
};
const GLOBAL_ONE_SHOT_DURATION_SEC = 4;

const {
  rememberAppliedMutationId,
  recordMutationTrace,
  getLiveTraceSnapshot,
} = window.TT_BEAMER_LIVE_SYNC_STATE.createLiveSyncHelpers({
  liveSync,
  mutationLimit: LIVE_APPLIED_MUTATION_LIMIT,
});

const {
  getAnimationStartedAtEpochMs,
  getGlobalTriggerKey,
  buildAnimationSnapshotForLiveSync,
} = window.TT_BEAMER_LIVE_SYNC_DOMAIN;

const {
  reconcileHydratedRunningAnimations,
} = window.TT_BEAMER_EVENT_LIFECYCLE;

window.TT_BEAMER_RUNTIME_GLOBAL_TRIGGER_TRACKER.init({
  liveSync,
  isFiniteDurationGlobalAnimation: (a) => isFiniteDurationGlobalAnimation(a),
  shouldSuppressTerminalOneShotReplay: (a) => shouldSuppressTerminalOneShotReplay(a),
  getGlobalTriggerKey: (a) => getGlobalTriggerKey(a),
  getAnimationStartedAtEpochMs: (a) => getAnimationStartedAtEpochMs(a),
});
const {
  replayPendingLiveMutations,
  getGlobalTriggerRevision,
  observeGlobalStopRevisions,
  observeGlobalClearRevision,
  buildSeenOneShotRunRevisionKey,
  rememberSeenOneShotRun,
  retainActiveSeenOneShotRuns,
  primeGlobalTriggerRuntimeTimestamps,
} = window.TT_BEAMER_RUNTIME_GLOBAL_TRIGGER_TRACKER;

window.TT_BEAMER_RUNTIME_SNAPSHOT_HELPERS.init({
  state,
  liveSync,
  polygonContract,
  triggerFeedback,
  toastStack,
  outputRole,
  OUTPUT_ROLE_FINAL,
  SHIP_POLYGON_DEFAULT,
  TOAST_DEFAULT_TIMEOUT_MS,
  TOAST_DEDUPE_COOLDOWN_MS,
  TOAST_MAX_ENTRIES,
  LIVE_POLL_FAST_MS,
  LIVE_POLL_IDLE_MS,
  getBoards: () => BOARDS,
  normalizeInsideFxProfile: (profile) => normalizeInsideFxProfile(profile),
  normalizeOutsideFxProfile: (profile) => normalizeOutsideFxProfile(profile),
  normalizeRoomFxProfile: (profile) => normalizeRoomFxProfile(profile),
  getAnimationStartedAtEpochMs: (a) => getAnimationStartedAtEpochMs(a),
  getMp4PerformanceControls: () => getMp4PerformanceControls(),
  isHeavyInteractionActive: () => isHeavyInteractionActive(),
  pollLiveSnapshotOnce: () => pollLiveSnapshotOnce(),
  recordMutationTrace: (id, stage) => recordMutationTrace(id, stage),
});
const {
  buildRuntimeSnapshotForLiveSync,
  getAdaptivePollingIntervalMs,
  scheduleNextLiveSnapshotPoll,
  showToast,
  reportActionError,
  collectCanonicalPlayAreaIssuesFromProfiles,
  reportCanonicalPolygonIssues,
  normalizeSnapshotEnvelope,
  resolvePendingMutationsByVersion,
} = window.TT_BEAMER_RUNTIME_SNAPSHOT_HELPERS;

window.TT_BEAMER_RUNTIME_LIVE_SYNC_CORE.init({
  state,
  liveSync,
  polygonContract,
  triggerFeedback,
  globalDefaultsStatus,
  OUTPUT_ROLE_CONTROL,
  OUTPUT_ROLE_FINAL,
  STOP_ANIMATION_MUTATION_TYPE,
  SHIP_POLYGON_DEFAULT,
  LIVE_POLL_MAX_BACKOFF_MS,
  LIVE_COMMAND_TIMEOUT_MS,
  LIVE_COMMAND_RETRY_MAX_ATTEMPTS,
  LIVE_COMMAND_RETRY_BASE_DELAY_MS,
  getOutputRole: () => outputRole,
  getBoards: () => BOARDS,
  normalizeSnapshotEnvelope: (payload) => normalizeSnapshotEnvelope(payload),
  normalizeLiveMutationPayload: (type, payload) => normalizeLiveMutationPayload(type, payload),
  resolvePendingMutationsByVersion: (version) => resolvePendingMutationsByVersion(version),
  scheduleNextLiveSnapshotPoll: (delay) => scheduleNextLiveSnapshotPoll(delay),
  recordMutationTrace: (mutationId, event) => recordMutationTrace(mutationId, event),
  reportActionError: (text, opts) => reportActionError(text, opts),
  shouldApplyMutationEnvelope: (version, envelope) => shouldApplyMutationEnvelope(version, envelope),
  reportCanonicalPolygonIssues: (issues, opts) => reportCanonicalPolygonIssues(issues, opts),
  normalizeShipPolygon: (polygon) => normalizeShipPolygon(polygon),
  getSelectedPlayArea: (boardId) => getSelectedPlayArea(boardId),
  normalizeOutsideFxProfile: (profile) => normalizeOutsideFxProfile(profile),
  normalizeInsideFxProfile: (profile) => normalizeInsideFxProfile(profile),
  normalizeRoomFxProfile: (profile) => normalizeRoomFxProfile(profile),
  observeGlobalStopRevisions: (runtime) => observeGlobalStopRevisions(runtime),
  observeGlobalClearRevision: (runtime) => observeGlobalClearRevision(runtime),
  filterRunningAnimationsForBoard: (running, boardId) => filterRunningAnimationsForBoard(running, boardId),
  // Phase 58 Wave 3.7r: re-trigger re-stamp detection in the snapshot
  // preservation block needs the previous animation's epoch.
  getAnimationStartedAtEpochMs: (a) => getAnimationStartedAtEpochMs(a),
  primeGlobalTriggerRuntimeTimestamps: (running, prev) => primeGlobalTriggerRuntimeTimestamps(running, prev),
  reconcileHydratedAnimations: (running) => reconcileHydratedAnimations(running),
  retainActiveSeenOneShotRuns: (running) => retainActiveSeenOneShotRuns(running),
  hydrateRunningAnimationStartTimestamps: (running) => hydrateRunningAnimationStartTimestamps(running),
  reconcileStopPendingFromSnapshot: () => reconcileStopPendingFromSnapshot(),
  clampAnimationSpeed: (value) => clampAnimationSpeed(value),
  clampAudioVolumePercent: (value) => clampAudioVolumePercent(value),
  hardStopRuntimeEffects: (opts) => hardStopRuntimeEffects(opts),
  isControlCriticalMutationEnvelope: (envelope) => isControlCriticalMutationEnvelope(envelope),
  enforceAudioLifecycleGuard: () => enforceAudioLifecycleGuard(),
  stopSoundsForInactiveAnimations: () => stopSoundsForInactiveAnimations(),
  playSoundForAnimation: (animation) => playSoundForAnimation(animation),
  syncAlignModePanel: () => syncAlignModePanel(),
  syncAlignModeDirtyDashboardState: () => syncAlignModeDirtyDashboardState(),
  syncRuntimePanelsFromState: () => syncRuntimePanelsFromState(),
  // Phase 30 B3 (Plan 30-01 Task 3 CASE D): expose syncDiagnosticOverlayPanel
  // into the live-sync ctx so the /output/-role apply branch can invoke it
  // explicitly after applyGlobalDefaultsPayloadToState. Without this entry,
  // the fallback call inside runtime-live-sync-core.js would silently no-op
  // (typeof undefined !== "function") and the chip would never appear on
  // /output/ even though state.diagnosticOverlay flipped correctly.
  syncDiagnosticOverlayPanel: () => syncDiagnosticOverlayPanel(),
  renderRunningAnimationsList: () => renderRunningAnimationsList(),
  refreshGlobalButtons: () => refreshGlobalButtons(),
  renderRoomOverlay: () => renderRoomOverlay(),
  rememberAppliedMutationId: (id) => rememberAppliedMutationId(id),
  sendLiveMutationApplyAck: (envelope) => sendLiveMutationApplyAck(envelope),
  resolveLiveWebSocketUrl: () => resolveLiveWebSocketUrl({ projectionRenderer: document.body.dataset.ssrTab === "true" }),
  refreshApplyDiscardButtonsUi: () => refreshApplyDiscardButtonsUi(),
  fetchGlobalDefaultsPayload: () => fetchGlobalDefaultsPayload(),
  applyGlobalDefaultsPayloadToState: (payload, runtimeExtras) => applyGlobalDefaultsPayloadToState(payload, runtimeExtras),
  shouldSuppressBroadcastReapply: () => shouldSuppressBroadcastReapply(),
  warmGifAssetPath: (path, opts) => warmGifAssetPath(path, opts),
  // Phase 58-w3.8k: snapshot-apply prewarm of the active board's GIF
  // definitions (live-hello / board activation on the projector role).
  warmBoardGifDefinitions: (boardId, opts) => warmBoardGifDefinitions(boardId, opts),
  // 28-h3: explicitly inject syncOutsideRuntimeMirror so the post-snapshot
  // mirror-rebuild guard at runtime-live-sync-core.js evaluates true on
  // /output/. Without this, the typeof check fails silently and the mirror
  // stays missing, causing pickInstance("speed", def.speed) to fall back
  // from the mirror's hardcoded speed=1 to the user's slider value.
  syncOutsideRuntimeMirror: (boardId) => syncOutsideRuntimeMirror(boardId),
});
const {
  shouldApplySnapshotVersion,
  pollLiveSnapshotOnce,
  emitLiveMutation,
  applyLiveRuntimeSnapshot,
  connectLiveSyncSocket,
} = window.TT_BEAMER_RUNTIME_LIVE_SYNC_CORE;

const { getBoard, getSelectedRoom } = window.TT_BEAMER_STATE.createStateSelectors({
  getBoards: () => BOARDS,
  getState: () => state,
});

const ashParticles = [];
let lastListRenderAt = 0;
const audioAssetCursorByEffect = {};
let outsideResourceAssets = [];
const outsideEditorDraftByBoard = {};
const insideEditorDraftByBoard = {};
const roomEditorDraftByBoard = {};

const {
  getAnimationLabel,
  getGlobalAnimationCategory: getGlobalAnimationCategoryFromModule,
  getGlobalCategoryRuntimeLabel: getGlobalCategoryRuntimeLabelFromModule,
  normalizeAnimationSoundPath,
  isFiniteUnitValue,
  clampHitareaOffset,
  clampHitareaScale,
  normalizeHitareaCalibration,
  clampRoomRelativeOffset,
  clampRoomAbsoluteCoordinate,
} = window.TT_BEAMER_NORMALIZERS;

const {
  cloneBoard: cloneRoomBoard,
  createHexagonPolygon,
  normalizePoint: normalizeRoomPoint,
  normalizeRoomName,
  roomToCatalogEntry,
  applyRoomCatalog,
  createRoomId,
} = window.TT_BEAMER_ROOMS;

const { syncRoomSelect } = window.TT_BEAMER_UI_SETTINGS_ROOMS;

const {
  extractBoardProfilesCandidate: extractBoardProfilesCandidateFromPersistence,
  buildMigratedBoardProfiles: buildMigratedBoardProfilesFromPersistence,
} = window.TT_BEAMER_PERSISTENCE;

window.TT_BEAMER_RUNTIME_POLYGON_METRICS.init({
  state,
  GLOBAL_ANIMATIONS,
  getGlobalAnimationCategoryFromModule,
  getGlobalCategoryRuntimeLabelFromModule,
  cloneRoomBoard,
});
const {
  getGlobalAnimationCategory,
  getGlobalCategoryRuntimeLabel,
  cloneBoardEntry,
  clampRoomStretch,
  clampPolygonHandleScale,
  getCurrentPolygonHandleScale,
  getCoarsePointerHitMultiplier,
  getPolygonEditorHandleMetrics,
} = window.TT_BEAMER_RUNTIME_POLYGON_METRICS;

window.TT_BEAMER_RUNTIME_ANIMATION_FACTORY.init({
  state,
  hitareaStatus,
  triggerFeedback,
  clampRoomSpeed: (v) => clampRoomSpeed(v),
  clampRoomOpacity: (v) => clampRoomOpacity(v),
  clampRoomSoundVolume: (v) => clampRoomSoundVolume(v),
  setHitareaCalibration: (boardId, calibration) => setHitareaCalibration(boardId, calibration),
  getHitareaCalibration: (boardId) => getHitareaCalibration(boardId),
  syncHitareaCalibrationPanel: () => syncHitareaCalibrationPanel(),
  renderRoomOverlay: () => renderRoomOverlay(),
  getSelectedRoom: () => getSelectedRoom(),
  updateRoomGeometry: (boardId, roomId, partial) => updateRoomGeometry(boardId, roomId, partial),
  persistBoardProfiles: () => persistBoardProfiles(),
  syncRoomGeometryPanel: () => syncRoomGeometryPanel(),
});
const {
  createAnimation,
  flickerNoise,
  updateActiveBoardHitareaCalibration,
  updateSelectedRoomGeometry,
} = window.TT_BEAMER_RUNTIME_ANIMATION_FACTORY;

// BOARDS is reassigned via the setBoards callback since the
// runtime-zone-loader module cannot mutate the outer let directly.
window.TT_BEAMER_RUNTIME_ZONE_LOADER.init({
  state,
  zonesStatus,
  boardSelect,
  boardCodecSelect,
  INLINE_FALLBACK_BOARDS,
  getBoards: () => BOARDS,
  setBoards: (next) => { BOARDS = next; },
  fetchWithTimeout: (url, options) => fetchWithTimeout(url, options),
  cloneBoardEntry: (board) => cloneBoardEntry(board),
  switchBoard: (boardId, opts) => switchBoard(boardId, opts),
});
const {
  syncZoneLoaderStatus,
  loadExternalBoardZones,
  importBoardFromFile,
  normalizeImportedBoardFromResponse,
  ensureImportedBoardInCatalog,
  activateImportedBoard,
  importBoardFromImage,
  syncBoardSelectOptions,
} = window.TT_BEAMER_RUNTIME_ZONE_LOADER;

// Zoom range extended to [0.25, 4.0]. Wheel + pinch gestures
// replace the zoom slider; pan clamping still keeps the board visible at
// extreme zoom-outs.
const BOARD_ZOOM_SCALE_MIN = 0.25;
const BOARD_ZOOM_SCALE_MAX = 24.0;

// Init + destructure for the viewport-zoom module is placed later in the
// file (after touchGestureActive and polygon-drag-support are initialized,
// since the zoom module needs getCachedStageGeometry and getTouchGestureActive at call time).


// Shared guard for polygon vertex/edge pointerdown handlers.
// Accepts touch pointers (which may report button === -1 on some browsers)
// while still rejecting right-click / middle-click mouse events.
window.TT_BEAMER_RUNTIME_PLAY_AREA_GEOMETRY.init({
  state,
  SHIP_POLYGON_DEFAULT,
  ROOM_GEOMETRY_DEFAULT,
  polygonContract,
  getBoard: (boardId) => getBoard(boardId),
  getBoards: () => BOARDS,
  getRoomSourcePoints: (room, boardId) => getRoomSourcePoints(room, boardId),
  getSpecialRooms: (boardId) => getSpecialRooms(boardId),
  clampRoomAbsoluteCoordinate: (v) => clampRoomAbsoluteCoordinate(v),
  clampRoomRelativeOffset: (v) => clampRoomRelativeOffset(v),
  clampRoomStretch: (v) => clampRoomStretch(v),
  normalizeSpecialPolygon: (points, fallback) => normalizeSpecialPolygon(points, fallback),
  isValidSpecialPolygon: (points) => isValidSpecialPolygon(points),
  normalizeRoomFxProfile: (profile) => normalizeRoomFxProfile(profile),
  normalizeInsideFxProfile: (profile) => normalizeInsideFxProfile(profile),
  normalizeOutsideFxProfile: (profile) => normalizeOutsideFxProfile(profile),
});
const {
  isAcceptablePolygonPointerEvent,
  normalizeRoomGeometryMode,
  getRawRoomCenter,
  normalizeRoomGeometry,
  createDefaultRoomGeometryMap,
  createDefaultRoomGeometryByBoard,
  mergeBoardProfilesForGlobalExport,
  resolveProfilePolygonContract,
  applyPolygonPrecedence,
  normalizeShipPolygon,
  buildAspectAwareDefaultPolygon,
  getDefaultShipPolygonForBoard,
  normalizePlayAreaId,
  normalizePlayAreaEntry,
  normalizePlayAreasCollection,
  createDefaultPlayAreasByBoard,
  createDefaultSelectedPlayAreaIdByBoard,
  getPlayAreas,
  getSelectedPlayAreaId,
  setSelectedPlayAreaId,
  setPlayAreas,
  getSelectedPlayArea,
  getShipPolygonPoints,
  setShipPolygonPoints,
  normalizeRoomGeometryMap,
} = window.TT_BEAMER_RUNTIME_PLAY_AREA_GEOMETRY;

// fx-normalizers and perf controls are injected via ctx arrows
// because their destructures sit below this position in
// orchestration.
window.TT_BEAMER_RUNTIME_BOARD_PROFILES.init({
  state,
  HITAREA_CALIBRATION_DEFAULT,
  SHIP_POLYGON_DEFAULT,
  OUTSIDE_FX_DEFAULT,
  getBoards: () => BOARDS,
  setBoards: (next) => { BOARDS = next; },
  roomToCatalogEntry,
  applyRoomCatalog,
  normalizeHitareaCalibration,
  extractBoardProfilesCandidateFromPersistence,
  buildMigratedBoardProfilesFromPersistence,
  createDefaultRoomGeometryMap,
  createDefaultRoomAnimationDefinitions,
  createDefaultInsideAnimationDefinitions,
  normalizePlayAreasCollection,
  normalizeShipPolygon,
  normalizeRoomGeometryMap,
  normalizeFrozenRoomsMap: (raw, boardId) => normalizeFrozenRoomsMap(raw, boardId),
  getPlayAreas,
  getSelectedPlayAreaId,
  getSelectedPlayArea,
  clampAnimationSpeed: (v) => clampAnimationSpeed(v),
  normalizeRoomFxProfile: (profile) => normalizeRoomFxProfile(profile),
  normalizeInsideFxProfile: (profile) => normalizeInsideFxProfile(profile),
  normalizeOutsideFxProfile: (profile) => normalizeOutsideFxProfile(profile),
});
const {
  createDefaultBoardProfiles,
  buildBoardProfilesFromState,
  buildPersistedRuntimeSettingsFromState,
  buildBoardProfileStoragePayload,
  applyPersistedRuntimeSettings,
  applyBoardProfilesToState,
  extractBoardProfilesCandidate,
  buildMigratedBoardProfiles,
  loadBoardProfiles,
} = window.TT_BEAMER_RUNTIME_BOARD_PROFILES;

window.TT_BEAMER_RUNTIME_CONFIG_SYNC.init({
  state,
  globalDefaultsStatus,
  saveGlobalDefaultsToServer: () => saveGlobalDefaultsToServer(),
  fetchGlobalDefaultsPayload: () => fetchGlobalDefaultsPayload(),
  applyGlobalDefaultsPayloadToState: (payload, runtimeExtras) => applyGlobalDefaultsPayloadToState(payload, runtimeExtras),
  syncRuntimePanelsFromState: () => syncRuntimePanelsFromState(),
  renderRunningAnimationsList: () => renderRunningAnimationsList(),
  refreshGlobalButtons: () => refreshGlobalButtons(),
  buildBoardProfilesFromState: () => buildBoardProfilesFromState(),
  buildPersistedRuntimeSettingsFromState: () => buildPersistedRuntimeSettingsFromState(),
});
const {
  persistBoardProfiles,
  markLocalConfigDirty,
  clearLocalConfigDirty,
  refreshApplyDiscardButtonsUi,
  applyLocalConfigToServer,
  discardLocalConfigAndReloadFromServer,
  renderServerUnreachableOverlay,
  captureCleanBaseline,
  recomputeDirtyFromBaseline,
  saveAndCaptureCleanBaseline,
  shouldSuppressBroadcastReapply,
} = window.TT_BEAMER_RUNTIME_CONFIG_SYNC;

// board-profiles helpers are injected as direct refs (already
// destructured above). fx/config-sync helpers used only by
// loadAndApplyGlobalDefaults come from ctx arrows so downstream
// destructures can resolve later.
window.TT_BEAMER_RUNTIME_GLOBAL_DEFAULTS.init({
  applyDashboardPreviewSettings: () => applyDashboardPreviewSettings(),
  state,
  globalDefaultsStatus,
  apiDiagnoseStatus,
  triggerFeedback,
  API_REQUEST_TIMEOUT_MS,
  API_BASE_URL_PARAM_KEYS,
  API_PORT_FALLBACKS,
  LOCAL_API_HOSTS,
  buildBoardProfilesFromState,
  buildPersistedRuntimeSettingsFromState,
  extractBoardProfilesCandidate,
  buildMigratedBoardProfiles,
  applyBoardProfilesToState,
  collectCanonicalPlayAreaIssuesFromProfiles: (p, o) => collectCanonicalPlayAreaIssuesFromProfiles(p, o),
  reportCanonicalPolygonIssues: (issues, o) => reportCanonicalPolygonIssues(issues, o),
  clampAnimationSpeed: (v) => clampAnimationSpeed(v),
  persistBoardProfiles: () => persistBoardProfiles(),
  syncRuntimePanelsFromState: () => syncRuntimePanelsFromState(),
  renderRunningAnimationsList: () => renderRunningAnimationsList(),
  refreshGlobalButtons: () => refreshGlobalButtons(),
  // Phase 27 (B5/h3): wire the dashboard-side dirty-disable sync so
  // applyGlobalDefaultsPayloadToState can re-render the align-mode
  // toggle's disabled state whenever the broadcast updates state.alignModeDirtyOnOutput.
  syncAlignModeDirtyDashboardState: () => syncAlignModeDirtyDashboardState(),
});
const {
  buildGlobalDefaultsPayload,
  saveGlobalDefaultsToServer,
  fetchWithTimeout,
  getGlobalDefaultsApiFacade,
  runApiPreflight,
  classifyHttpStatus,
  getApiBaseFromSaveEndpoint,
  resolveGlobalDefaultsApiCandidates,
  readConfiguredApiBase,
  readApiBaseFromQuery,
  normalizeApiBase,
  getUiHostName,
  getUiProtocol,
  isLocalApiHost,
  classifyFailedSaveResponse,
  classifyFailedHealthResponse,
  isStaticOnlyHealthResponse,
  buildGlobalDefaultsSaveError,
  getApiHostName,
  formatGlobalDefaultsSaveError,
  formatResolverSourceLabel,
  buildResolveSnapshot,
  formatResolveSnapshot,
  formatHostFlow,
  getRemoteMismatchHint,
  buildGuidedFixHint,
  getEndpointPort,
  downloadGlobalDefaultsFallback,
  hasStoredBoardProfilesInLocalStorage,
  listGlobalDefaultsLoadCandidates,
  fetchGlobalDefaultsPayload,
  applyGlobalDefaultsPayloadToState,
  autoLoadGlobalDefaultsForFreshDevice,
  loadAndApplyGlobalDefaults,
} = window.TT_BEAMER_RUNTIME_GLOBAL_DEFAULTS;

window.TT_BEAMER_RUNTIME_BOARD_STATE_ACCESSORS.init({
  state,
  HITAREA_CALIBRATION_DEFAULT,
  INLINE_FALLBACK_BOARDS,
  ROOM_GLOBAL_EQUIVALENT_MAP,
  ROOM_GIF_ANIMATION_ASSETS,
  getBoard: (boardId) => getBoard(boardId),
  getBoards: () => BOARDS,
  normalizeHitareaCalibration,
  normalizeRoomGeometry: (geometry, room, boardId) => normalizeRoomGeometry(geometry, room, boardId),
  normalizeSpecialPolygon,
  createDefaultRoomGeometryMap: (boardId) => createDefaultRoomGeometryMap(boardId),
  getRoomAnimationDefinitionById: (id, boardId) => getRoomAnimationDefinitionById(id, boardId),
  normalizeRoomAssetType: (v) => normalizeRoomAssetType(v),
  resolveRoomCodedEffectType: (ref) => resolveRoomCodedEffectType(ref),
});
const {
  createDefaultHitareaCalibrationMap,
  getHitareaCalibration,
  setHitareaCalibration,
  getRoomGeometry,
  setRoomGeometry,
  updateRoomGeometry,
  getRoomPolygonPoints,
  setRoomPolygonPoints,
  getDefaultRoomPolygon,
  getRoomSourcePoints,
  getSpecialRooms,
  getActivePolygonRoomId,
  resolvePolygonEditingRoomId,
  syncSelectedRoomStateForBoard,
  setActivePolygonRoomId,
  clampRoomIntensity,
  clampRoomOpacity,
  clampGifPlaybackSpeed,
  clampRoomDurationSec,
  clampAlienCount,
  isRoomAnimationType,
  isRoomGlobalEquivalent,
  resolveRoomAnimationEffectType,
  getRoomEquivalentType,
  getRoomGifAssetFileName,
  isRoomFrozen,
  setRoomFrozen,
  normalizeFrozenRoomsMap,
} = window.TT_BEAMER_RUNTIME_BOARD_STATE_ACCESSORS;

// Init order: must follow BOARD_STATE_ACCESSORS — ROOM_GEOMETRY
// destructures getHitareaCalibration / getRoomGeometry from it.
window.TT_BEAMER_RUNTIME_AUDIO.init({
  state,
  liveSync,
  outputRole,
  OUTPUT_ROLE_FINAL,
  audioStatus,
  triggerFeedback,
  animationSpeedInput,
  animationSpeedValue,
  animationSpeedStatus,
  ALL_SOUND_ASSET_PATHS,
  SOUND_MAPPING_NONE,
  persistBoardProfiles: () => persistBoardProfiles(),
  clampAnimationSpeed: (v) => clampAnimationSpeed(v),
  clampRoomSoundVolume: (v) => clampRoomSoundVolume(v),
  getGlobalTriggerRevision: (a) => getGlobalTriggerRevision(a),
  getGlobalTriggerKey: (a) => getGlobalTriggerKey(a),
  getAnimationStartedAtEpochMs: (a) => getAnimationStartedAtEpochMs(a),
  isOutsideAnimationType: (type, boardId) => isOutsideAnimationType(type, boardId),
});
const {
  syncAudioStatus,
  isOutputAudibleRole,
  isAudioPlaybackAllowed,
  persistRuntimeSoundSettingsChange,
  syncAnimationSpeedPanel,
  createAudioAssetVoice,
  getAudioAssetPool,
  warmEventSoundAssets,
  applyAudioGain: syncAudioGain,
  stopAllAudioVoices,
  stopAnimationSound,
  getAnimationAudioLifecycleKey,
  stopSoundsForInactiveAnimations,
  enforceAudioLifecycleGuard,
  playSoundForAnimation,
  clearAllActiveAnimationAudio,
} = window.TT_BEAMER_RUNTIME_AUDIO;

// Diagnostic overlay toggle. Server-persisted via global-defaults so a
// dashboard toggle propagates to /output/ via the global-config-update
// broadcast. Uses a body data-attribute so the chip's visibility is
// purely CSS-driven (no per-frame JS guard needed).
function syncDiagnosticOverlayPanel() {
  const enabled = Boolean(state.diagnosticOverlay);
  state.diagnosticOverlay = enabled;
  if (diagnosticOverlayToggle && diagnosticOverlayToggle.checked !== enabled) {
    diagnosticOverlayToggle.checked = enabled;
  }
  if (diagnosticOverlayStatus) {
    diagnosticOverlayStatus.textContent = enabled ? "Diagnostic overlay: visible" : "Diagnostic overlay: hidden";
  }
  document.body.dataset.diagnosticOverlay = enabled ? "true" : "false";
  applyDashboardPreviewSettings();
}

// Dashboard preview budget (Settings -> System). Server-persisted in
// global-defaults.json#dashboardPreview; only the control dashboard applies it.
function applyDashboardPreviewSettings() {
  const dashboardPreviewFpsSelect = document.getElementById("dashboard-preview-fps");
  const dashboardPreviewPixelRatioSelect = document.getElementById("dashboard-preview-pixel-ratio");
  state.dashboardPreview = window.TT_BEAMER_STATE.normalizeDashboardPreview(state.dashboardPreview);
  const { maxFps, maxPixelRatio } = state.dashboardPreview;
  if (dashboardPreviewFpsSelect && dashboardPreviewFpsSelect.value !== String(maxFps)) {
    dashboardPreviewFpsSelect.value = String(maxFps);
  }
  if (dashboardPreviewPixelRatioSelect && dashboardPreviewPixelRatioSelect.value !== String(maxPixelRatio)) {
    dashboardPreviewPixelRatioSelect.value = String(maxPixelRatio);
  }
  if (outputRole !== OUTPUT_ROLE_FINAL && typeof applyStageViewportRecompute === "function") {
    applyStageViewportRecompute("dashboard-preview");
  }
}
function setDashboardPreview(patch) {
  state.dashboardPreview = window.TT_BEAMER_STATE.normalizeDashboardPreview({ ...state.dashboardPreview, ...patch });
  applyDashboardPreviewSettings();
  saveGlobalDefaultsToServer().catch((error) => {
    console.warn("[dashboard-preview] save failed:", error?.message || error);
  });
}
document.getElementById("dashboard-preview-fps")?.addEventListener("change", (event) =>
  setDashboardPreview({ maxFps: Number(event.target.value) }));
document.getElementById("dashboard-preview-pixel-ratio")?.addEventListener("change", (event) =>
  setDashboardPreview({ maxPixelRatio: Number(event.target.value) }));
function setDiagnosticOverlay(nextEnabled) {
  state.diagnosticOverlay = Boolean(nextEnabled);
  syncDiagnosticOverlayPanel();
  saveGlobalDefaultsToServer().catch((error) => {
    triggerFeedback.textContent = "Status: diagnostic overlay save failed (see console)";
    console.warn("[diagnostic-overlay] save failed:", error?.message || error);
  });
}

window.TT_BEAMER_RUNTIME_ROOM_GEOMETRY.init({
  state,
  canvas,
  polygonContract,
  SHIP_POLYGON_DEFAULT,
  getRoomSourcePoints: (room, boardId) => getRoomSourcePoints(room, boardId),
  getRawRoomCenter: (room, boardId) => getRawRoomCenter(room, boardId),
  getRoomGeometry: (boardId, roomId) => getRoomGeometry(boardId, roomId),
  getHitareaCalibration: (boardId) => getHitareaCalibration(boardId),
  getShipPolygonPoints: (boardId) => getShipPolygonPoints(boardId),
  getPlayAreas: (boardId) => getPlayAreas(boardId),
  mapNormalizedPointToPixels: (x, y, w, h) => mapNormalizedPointToPixels(x, y, w, h),
  normalizePolygonPoint: (p) => normalizePolygonPoint(p),
  isRenderableNormalizedPolygon: (p) => isRenderableNormalizedPolygon(p),
});
const {
  applyHitareaCalibration,
  getRoomCenterFromPoints,
  getStableRoomStretchAnchor,
  getRoomTransform,
  getRoomPoints,
  getRoomLabelPosition,
  getRoomPolygonPixels,
  getShipPolygonPixels,
  getPlayAreaPolygonsPixels,
  getRoomRenderMetrics,
  getInsideRegionMetrics,
  getOutsideRegionMetrics,
} = window.TT_BEAMER_RUNTIME_ROOM_GEOMETRY;

window.TT_BEAMER_RUNTIME_LIVE_SYNC_HELPERS.init({
  state,
  liveSync,
  OUTPUT_ROLE_CONTROL,
  getOutputRole: () => outputRole,
  emitLiveMutation: (type, payload) => emitLiveMutation(type, payload),
  normalizeOutsideFxProfile: (profile) => normalizeOutsideFxProfile(profile),
  clampClusterStaggerOffsetMs: (value) => clampClusterStaggerOffsetMs(value),
  getAnimationStartedAtEpochMs: (animation) => getAnimationStartedAtEpochMs(animation),
  getClusterTargetById: (id, boardId) => getClusterTargetById(id, boardId),
  reconcileHydratedRunningAnimations: (runningAnimations, now) => reconcileHydratedRunningAnimations(runningAnimations, now),
  logRuntime,
  getGlobalTriggerKey: (animation) => getGlobalTriggerKey(animation),
});
const {
  normalizeLiveMutationPayload,
  emitOutsideFxMutation,
  emitRoomDraftSyncMutation,
  scheduleRoomDraftSync,
  hydrateRunningAnimationStartTimestamps,
  reconcileHydratedAnimations,
  isFiniteDurationGlobalAnimation,
  buildTerminalOneShotFingerprint,
  rememberTerminalOneShotReplay,
  shouldSuppressTerminalOneShotReplay,
  filterRunningAnimationsForBoard,
  isControlCriticalMutationEnvelope,
  sendLiveMutationReceiveAck,
  sendLiveMutationApplyAck,
  shouldApplyMutationEnvelope,
} = window.TT_BEAMER_RUNTIME_LIVE_SYNC_HELPERS;

const {
  canDecodeGifFramesWithImageDecoder,
  decodeGifPlaybackFramesWithParser,
} = window.TT_BEAMER_RUNTIME_GIF_DECODER;

window.TT_BEAMER_RUNTIME_GIF_PLAYBACK.init({
  state,
  logRender,
  gifDecoder: window.TT_BEAMER_RUNTIME_GIF_DECODER,
  ROOM_GIF_ANIMATION_ASSETS,
  outputRole,
  OUTPUT_ROLE_FINAL,
  // Phase 58-w3.8k (2026-06-07): was `() => getBoards()` — but no
  // `getBoards` binding exists in this file's scope (every other ctx
  // literal uses `() => BOARDS`). Calling it threw ReferenceError,
  // which warmRoomGifAssets' bare catch swallowed — so per-board GIF
  // definitions were NEVER prewarmed on any client since 26-h9. The
  // first trigger of a board-defined GIF then cold-decoded on the SSR
  // tab's main thread (~3.5 s rAF stall, measured) and froze the
  // projected stream. Operator UAT 2026-06-07.
  getBoards: () => BOARDS,
  clampGifPlaybackSpeed: (value) => clampGifPlaybackSpeed(value),
  clampRoomOpacity: (value) => clampRoomOpacity(value),
});
const {
  getGifPlaybackCacheEntry,
  ensureGifPlaybackReady,
  getGifPlaybackFrame,
  getGifPlaybackTotalDurationSec,
  resolveRoomGifRenderConfig,
  warmGifAssetPath,
  warmCompactGifFrames,
  warmRoomGifAssets,
  warmBoardGifDefinitions,
} = window.TT_BEAMER_RUNTIME_GIF_PLAYBACK;

window.TT_BEAMER_RUNTIME_OUTSIDE_MP4.init({
  state,
  canvas,
  canvasCtx: ctx,
  getSelectedOutsideAnimationDefinition: (boardId) => getSelectedOutsideAnimationDefinition(boardId),
  isOutsideAnimationType: (type, boardId) => isOutsideAnimationType(type, boardId),
  getMp4PerformanceControls: () => getMp4PerformanceControls(),
  // Phase 58 Wave 2.5: render-driven cleanup for play-once-disappear
  // calls stopAnimation when video.ended fires. Wired lazily so the
  // lifecycle stop pipeline is initialised before reference.
  stopAnimation: (animationId) => {
    const fn = window.TT_BEAMER_RUNTIME_ANIMATION_LIFECYCLE?.stopAnimation
      ?? window.TT_BEAMER_RUNTIME_LIFECYCLE_STOP_PIPELINE?.stopAnimation;
    if (typeof fn === "function") fn(animationId);
  },
});
const {
  getOutsideVideoElement,
  getRoomVideoElement,
  prewarmBoardOutsideMp4Asset,
  clearOutsideMp4PlaybackState,
  clearOutsideTimelineState,
  buildOutsideLifecycleKey,
  resolveOutsideElapsedSeconds,
  getOutsideMp4LoopStartTime,
  ensureOutsideMp4FallbackCanvas,
  captureOutsideMp4FallbackFrame,
  drawOutsideMp4FallbackFrame,
  maybeWrapOutsideMp4Loop,
  bindOutsideMp4FrameCallback,
  shouldDrawOutsideMp4Now,
  ensureOutsideMp4Playback,
  maybeDispatchPlaybackCleanup,
  maybeTransitionPlaybackPhase,
  maybeTransitionGifPlaybackPhase,
  resolveMp4AssetUrlForDirection,
  // Phase 58 Wave 3.7n — applied-tier probe for frozen-instance pinning
  getAppliedVideoQualityTier,
  releaseMp4VideoElementsForInstance,
  ensureRoomMp4Playback,
  maybeWrapRoomMp4Loop,
  captureRoomMp4FallbackFrame,
  getRoomMp4FallbackSource,
  getFrozenScaledBitmap,
  recordMp4PaintDiag,
  hasNewDecodedFrame,
  markMp4FramePainted,
  isRvfcFresh,
} = window.TT_BEAMER_RUNTIME_OUTSIDE_MP4;

window.TT_BEAMER_RUNTIME_CLAMP_SYNC_PANELS.init({
  state,
  OUTSIDE_FX_DEFAULT,
  CLUSTER_STAGGER_OFFSET_MIN_MS,
  CLUSTER_STAGGER_OFFSET_MAX_MS,
  CLUSTER_STAGGER_OFFSET_DEFAULT_MS,
  hitareaOffsetXInput,
  hitareaOffsetYInput,
  hitareaScaleInput,
  hitareaOffsetXValue,
  hitareaOffsetYValue,
  hitareaScaleValue,
  hitareaStatus,
  roomStaggerOffsetInput,
  roomStaggerOffsetValue,
  roomGeometryModeInput,
  roomGeometryXInput,
  roomGeometryYInput,
  roomGeometryXValue,
  roomGeometryYValue,
  roomGeometryStretchXInput,
  roomGeometryStretchYInput,
  roomGeometryStretchXValue,
  roomGeometryStretchYValue,
  roomGeometryStatus,
  getHitareaCalibration: (boardId) => getHitareaCalibration(boardId),
  getSelectedRoom: () => getSelectedRoom(),
  getRoomGeometry: (boardId, roomId) => getRoomGeometry(boardId, roomId),
});
const {
  clampRoomSpeed,
  clampRoomSoundVolume,
  clampClusterStaggerOffsetMs,
  syncRoomStaggerOffsetControl,
  clampAudioVolumePercent,
  clampAnimationSpeed,
  clampOutsideIntensity,
  clampOutsideSpeed,
  normalizeOutsideMode,
  normalizeOutsideDirection,
  formatHitareaValue,
  syncHitareaStatus,
  syncHitareaCalibrationPanel,
  formatRoomGeometryValue,
  syncRoomGeometryStatus,
  syncRoomGeometryPanel,
} = window.TT_BEAMER_RUNTIME_CLAMP_SYNC_PANELS;

window.TT_BEAMER_RUNTIME_MOBILE_LAYOUT.init({
  state,
  controlPanel,
  primaryViewSwitch,
  dashboardStickyShell,
  projectionArea,
  mobileLayoutStatus,
  dashboardZoneGroups,
  openTriggerZoneButton,
  openManageZoneButton,
  mobileStartRoomButton,
  mobileZoneSwitch,
  runningOverviewPanel,
  openDashboardViewButton,
  openSettingsViewButton,
  triggerFeedback,
  logUi,
  getSelectedRoom: () => getSelectedRoom(),
  resetClearAllGuard: () => resetClearAllGuard(),
});
const {
  isMobileViewport,
  isMobilePortraitViewport,
  getMobileOrientationLabel,
  isElementRendered,
  measureRenderedHeight,
  syncMobileStickyOffsets,
  preserveMobileBoardOverview,
  ensurePrimaryNavigationVisible,
  syncMobileLayoutStatus,
  syncDashboardZoneVisibility,
  validateViewNavigationVisibility,
  runMobileProjectionVisibilityGuard,
  setDashboardZone,
} = window.TT_BEAMER_RUNTIME_MOBILE_LAYOUT;

window.TT_BEAMER_RUNTIME_PERF.init({
  state,
  normalizeRoomAssetType: (assetType) => normalizeRoomAssetType(assetType),
});
const {
  percentile,
  getRuntimeQualityScale,
  getMp4TierDefaults,
  getMp4PerformanceControls,
  computeAnimationCoalesceSeed,
  isRenderCriticalAnimation,
  shouldCoalesceNonCriticalAnimation,
  shouldSkipRoomMp4Frame,
  getRuntimeVisualCaps,
  recordRuntimeFrameCost,
  // Phase 58 Wave 3.7n — adaptive video quality controller (the
  // settings toggle is wired directly against TT_BEAMER_RUNTIME_PERF
  // in runtime-wire-room-audio-binders.js)
  getAdaptiveVideoQualityTier,
} = window.TT_BEAMER_RUNTIME_PERF;

window.TT_BEAMER_RUNTIME_RUNTIME_CONTROLS.init({
  state,
  ashParticles,
  stopAllButton,
  stopAllIncludeDefaultsCheckbox,
  settingsSubtabButtons,
  settingsTabbedSections,
  settingsSubtabStatus,
  triggerFeedback,
  OUTPUT_ROLE_CONTROL,
  SETTINGS_SUBTAB_STORAGE_KEY,
  SETTINGS_SUBTAB_LABELS,
  renderRoomOverlay: () => renderRoomOverlay(),
  getOutputRole: () => outputRole,
  getBoards: () => BOARDS,
  stopAnimationSound: (animationId) => stopAnimationSound(animationId),
  clearAllActiveAnimationAudio: () => clearAllActiveAnimationAudio(),
  emitLiveMutation: (type, payload) => emitLiveMutation(type, payload),
  updateOutsideFxProfile: (boardId, partial) => updateOutsideFxProfile(boardId, partial),
  persistBoardProfiles: () => persistBoardProfiles(),
  clearRoomDraftEditTarget: () => clearRoomDraftEditTarget(),
  syncOutsideFxPanel: () => syncOutsideFxPanel(),
  renderRunningAnimationsList: () => renderRunningAnimationsList(),
  refreshGlobalButtons: () => refreshGlobalButtons(),
  getGlobalAnimationCategory: (type) => getGlobalAnimationCategory(type),
  stopAnimation: (animationId) => stopAnimation(animationId),
  createAnimation: (opts) => createAnimation(opts),
  buildAnimationSnapshotForLiveSync: (animation) => buildAnimationSnapshotForLiveSync(animation),
  getAnimationLabel: (type) => getAnimationLabel(type),
  emitStopAnimationCommand: (animationId, opts) => emitStopAnimationCommand(animationId, opts),
  getInsideFxProfile: (boardId) => getInsideFxProfile(boardId),
  getOutsideFxProfile: (boardId) => getOutsideFxProfile(boardId),
  isOutsideAnimationType: (type, boardId) => isOutsideAnimationType(type, boardId),
});
const {
  recordTriggerIntent,
  hardStopRuntimeEffects,
  executeClearAll,
  resetClearAllGuard,
  armClearAllGuard,
  normalizeSettingsSubtab,
  persistSettingsSubtab,
  syncSettingsSubtabVisibility,
  setSettingsSubtab,
  restoreSettingsSubtabPreference,
  upsertGlobalAnimation,
} = window.TT_BEAMER_RUNTIME_RUNTIME_CONTROLS;

window.TT_BEAMER_RUNTIME_QUICK_MODE.init({
  state,
  QUICK_MODE_VALUES,
  QUICK_MODE_LABELS,
  quickModeOffButton,
  quickModeToggleButton,
  quickModeClearButton,
  quickModeStatus,
  quickModePanel,
  quickAnimationPicker,
  quickModeColorPicker,
  quickModeColorPickerLabel,
  roomColorPickerLabel,
  triggerFeedback,
  roomAnimationSelect,
  showToast: (message, options) => showToast(message, options),
  startRoomAnimationFromDraft: () => startRoomAnimationFromDraft(),
  syncRoomTargetSelect: () => syncRoomTargetSelect(),
  stopAnimation: (animationId) => stopAnimation(animationId),
  getBoard: (boardId) => getBoard(boardId),
  getRoomFxProfile: (boardId) => getRoomFxProfile(boardId),
  getRoomAnimationLabelById: (type, boardId) => getRoomAnimationLabelById(type, boardId),
  preserveMobileBoardOverview: (reason) => preserveMobileBoardOverview(reason),
  isRoomFrozen: (boardId, roomId) => isRoomFrozen(boardId, roomId),
});
const {
  normalizeQuickMode,
  getQuickModeInflightMap,
  getQuickModeInflightCount,
  markQuickModeRoomInflight,
  clearQuickModeRoomInflight,
  clearAllQuickModeInflight,
  syncQuickModePanel,
  setQuickMode,
  isQuickModeActive,
  getQuickModeRoomLabel,
  activateRoomAnimationByQuickTap,
  collectQuickTapRoomAnimationIds,
  deactivateRoomAnimationByQuickTap,
  clearRoomAnimationsByQuickTap,
  reportQuickModeTapOutcome,
  handleQuickModeRoomTap,
} = window.TT_BEAMER_RUNTIME_QUICK_MODE;

window.TT_BEAMER_RUNTIME_VIEW_VISIBILITY.init({
  state,
  controlPanel,
  triggerFeedback,
  settingsViewGroups,
  dashboardViewGroups,
  openDashboardViewButton,
  openSettingsViewButton,
  SETTINGS_EXCLUSIVE_CONTROL_IDS,
  logUi,
  getSelectedOutsideAnimationDefinition: (boardId) => getSelectedOutsideAnimationDefinition(boardId),
  isOutsideAnimationType: (type, boardId) => isOutsideAnimationType(type, boardId),
  isOutsideModeDirectionApplicable: (def) => isOutsideModeDirectionApplicable(def),
  applyLocalConfigToServer: () => applyLocalConfigToServer(),
  endPanMode: (e, o) => endPanMode(e, o),
  ensurePrimaryNavigationVisible: () => ensurePrimaryNavigationVisible(),
  syncSettingsSubtabVisibility: () => syncSettingsSubtabVisibility(),
  resetClearAllGuard: () => resetClearAllGuard(),
  syncPolygonEditorPanel: () => syncPolygonEditorPanel(),
  syncShipPolygonEditorPanel: () => syncShipPolygonEditorPanel(),
  syncDashboardZoneVisibility: () => syncDashboardZoneVisibility(),
  syncMobileStickyOffsets: () => syncMobileStickyOffsets(),
  syncStageZoomTransform: () => syncStageZoomTransform(),
  setPanCursorState: () => setPanCursorState(),
  renderRoomOverlay: () => renderRoomOverlay(),
  validateViewNavigationVisibility: (opts) => validateViewNavigationVisibility(opts),
  runMobileProjectionVisibilityGuard: (opts) => runMobileProjectionVisibilityGuard(opts),
});
const {
  setViewGroupVisibility,
  isViewGroupVisible,
  validateSettingsControlOwnership,
  validateViewExclusivity,
  setActiveView,
} = window.TT_BEAMER_RUNTIME_VIEW_VISIBILITY;

window.TT_BEAMER_RUNTIME_REGRESSION_TESTS.init({
  state,
  canvasCtx: ctx,
  controlPanel,
  projectionArea,
  dashboardStickyShell,
  primaryViewSwitch,
  runningOverviewPanel,
  globalAnimationPanel,
  runningAnimationsList,
  mobileZoneSwitch,
  mobileStartRoomButton,
  boardZoomResetButton,
  isMobileViewport: () => isMobileViewport(),
  isElementRendered: (element) => isElementRendered(element),
  syncMobileStickyOffsets: () => syncMobileStickyOffsets(),
  syncMobileLayoutStatus: () => syncMobileLayoutStatus(),
  syncDashboardZoneVisibility: () => syncDashboardZoneVisibility(),
  setActiveView: (view, opts) => setActiveView(view, opts),
  setDashboardZone: (zone) => setDashboardZone(zone),
  validateViewExclusivity: (view, opts) => validateViewExclusivity(view, opts),
  validateViewNavigationVisibility: (opts) => validateViewNavigationVisibility(opts),
  validateSettingsControlOwnership: (opts) => validateSettingsControlOwnership(opts),
  runMobileProjectionVisibilityGuard: (opts) => runMobileProjectionVisibilityGuard(opts),
  computePanForZoomFocus: (scale, focus) => computePanForZoomFocus(scale, focus),
  getRoomCenterForZoom: (boardId, roomId) => getRoomCenterForZoom(boardId, roomId),
  getBoardZoom: (boardId) => getBoardZoom(boardId),
  updateCurrentBoardZoom: (partial, statusText) => updateCurrentBoardZoom(partial, statusText),
  getStagePanBounds: (scale) => getStagePanBounds(scale),
  canStartPanModeFromEvent: (event) => canStartPanModeFromEvent(event),
  fitZoomToActiveSpecialRoom: () => fitZoomToActiveSpecialRoom(),
  setPanCursorState: () => setPanCursorState(),
  startPanMode: (event, trigger) => startPanMode(event, trigger),
  endPanMode: (event, opts) => endPanMode(event, opts),
  getOutsideFxProfile: (boardId) => getOutsideFxProfile(boardId),
  setOutsideFxProfile: (boardId, profile) => setOutsideFxProfile(boardId, profile),
  updateOutsideFxProfile: (boardId, partial) => updateOutsideFxProfile(boardId, partial),
  syncOutsideRuntimeMirror: (boardId) => syncOutsideRuntimeMirror(boardId),
  // Phase 58-w3.8p — the outside-isolation guard must recognise ANY
  // outside type the board profile knows about (the unified catalog
  // lets outside host heat / city-workers / hull-flicker, not just
  // outside-space), mirroring findOutsideGlobalAnimation.
  isOutsideAnimationType: (type, boardId) => isOutsideAnimationType(type, boardId),
  syncOutsideFxPanel: () => syncOutsideFxPanel(),
  refreshGlobalButtons: () => refreshGlobalButtons(),
  getPlayAreaClipPolygons: (boardId, kind) => getPlayAreaClipPolygons(boardId, kind),
  clipToInsideShip: (boardId) => clipToInsideShip(boardId),
  clipToOutsideShip: (boardId) => clipToOutsideShip(boardId),
  logUi,
  logRuntime,
  logRender,
});
const {
  runViewVisibilityRegression,
  runLayoutScrollRegression,
  runStartupDefaultsGuardRegression,
  runZoomPanEditRegression,
  runPanPointerCaptureRegression,
  runOrientationStateRegression,
  runNavigationStateRegression,
  runOutsideIsolationRegression,
  runShipClipRegression,
} = window.TT_BEAMER_RUNTIME_REGRESSION_TESTS;

window.TT_BEAMER_RUNTIME_POLYGON_EDITOR_PANELS.init({
  state,
  polygonEditorStatus,
  polygonVertexSelect,
  polygonEdgeSelect,
  polygonDeleteVertexButton,
  polygonRoomSelect,
  polygonInsertVertexButton,
  polygonResetRoomButton,
  polygonFocusRoomButton,
  roomRenameInput,
  showRoomVerticesInput,
  showRoomNamesInput,
  shipPolygonEditorStatus,
  shipPolygonVertexSelect,
  shipPolygonEdgeSelect,
  shipPolygonDeleteVertexButton,
  shipPolygonInsertVertexButton,
  shipPolygonResetButton,
  playAreaSelect,
  playAreaNameInput,
  playAreaDeleteButton,
  playAreaCreateButton,
  showPlayAreaVerticesInput,
  getBoard: (boardId) => getBoard(boardId),
  getRoomPolygonPoints: (boardId, roomId) => getRoomPolygonPoints(boardId, roomId),
  getSpecialRooms: (boardId) => getSpecialRooms(boardId),
  getActivePolygonRoomId: (boardId) => getActivePolygonRoomId(boardId),
  setActivePolygonRoomId: (boardId, roomId) => setActivePolygonRoomId(boardId, roomId),
  getShipPolygonPoints: (boardId) => getShipPolygonPoints(boardId),
  getPlayAreas: (boardId) => getPlayAreas(boardId),
  getSelectedPlayArea: (boardId) => getSelectedPlayArea(boardId),
  getSelectedPlayAreaId: (boardId) => getSelectedPlayAreaId(boardId),
  getCurrentPolygonHandleScale: () => getCurrentPolygonHandleScale(),
  syncSelectedRoomStateForBoard: (boardId) => syncSelectedRoomStateForBoard(boardId),
  syncRoomSelect: (select, rooms, activeRoomId) => syncRoomSelect(select, rooms, activeRoomId),
});
const {
  areRoomVerticesEditable,
  arePlayAreaVerticesEditable,
  syncPolygonEditorStatus,
  syncPolygonVertexSelect,
  syncPolygonEdgeSelect,
  syncPolygonEditorPanel,
  syncShipPolygonEditorStatus,
  syncShipPolygonVertexSelect,
  syncShipPolygonEdgeSelect,
  syncShipPolygonEditorPanel,
} = window.TT_BEAMER_RUNTIME_POLYGON_EDITOR_PANELS;

window.TT_BEAMER_RUNTIME_ASSET_REFS.init({
  OUTSIDE_SHIP_GLOBAL_ANIMATIONS,
  ALL_CODED_EFFECT_TYPES,
  normalizeOutsideAnimationId: (id, fallback) => normalizeOutsideAnimationId(id, fallback),
  normalizeInsideAnimationId: (id, fallback) => normalizeInsideAnimationId(id, fallback),
  createDefaultInsideAnimationDefinitions: () => createDefaultInsideAnimationDefinitions(),
  createDefaultRoomAnimationDefinitions: () => createDefaultRoomAnimationDefinitions(),
  normalizeRoomAssetType: (v) => normalizeRoomAssetType(v),
  normalizeInsideAssetType: (v) => normalizeInsideAssetType(v),
  normalizeOutsideAssetType: (v) => normalizeOutsideAssetType(v),
  getOutsideResourceAssets: () => outsideResourceAssets,
});
const {
  getOutsideCodedAssetKeys,
  getInsideCodedAssetKeys,
  getRoomCodedAssetKeys,
  normalizeRoomCodedAssetRef,
  getRoomAssetCandidates,
  normalizeRoomAssetRefForType,
  resolveRoomCodedEffectType,
  normalizeInsideCodedAssetRef,
  getInsideAssetCandidates,
  normalizeInsideAssetRefForType,
  resolveInsideCodedEffectType,
  normalizeOutsideCodedAssetRef,
  getOutsideAssetCandidates,
  normalizeOutsideAssetRefForType,
  resolveOutsideCodedEffectType,
  isOutsideModeDirectionApplicable,
} = window.TT_BEAMER_RUNTIME_ASSET_REFS;


// fx-normalizers' asset-ref normalizer dependencies are injected via
// ctx arrows because the asset-refs destructure above supplies them
// as top-level consts.
window.TT_BEAMER_RUNTIME_FX_NORMALIZERS.init({
  state,
  OUTSIDE_ANIMATION_ASSET_TYPES,
  OUTSIDE_FX_DEFAULT,
  ALL_SOUND_ASSET_PATHS,
  SOUND_MAPPING_NONE,
  getBoards: () => BOARDS,
  createDefaultInsideAnimationDefinitions: () => createDefaultInsideAnimationDefinitions(),
  createDefaultOutsideAnimationDefinitions: () => createDefaultOutsideAnimationDefinitions(),
  createDefaultRoomAnimationDefinitions: () => createDefaultRoomAnimationDefinitions(),
  normalizeInsideAssetRefForType: (type, ref, fallback) => normalizeInsideAssetRefForType(type, ref, fallback),
  normalizeOutsideAssetRefForType: (type, ref, fallback) => normalizeOutsideAssetRefForType(type, ref, fallback),
  normalizeRoomAssetRefForType: (type, ref, fallback) => normalizeRoomAssetRefForType(type, ref, fallback),
  clampOutsideIntensity: (v) => clampOutsideIntensity(v),
  clampOutsideSpeed: (v) => clampOutsideSpeed(v),
  normalizeOutsideMode: (v) => normalizeOutsideMode(v),
  normalizeOutsideDirection: (v) => normalizeOutsideDirection(v),
});
const {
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
} = window.TT_BEAMER_RUNTIME_FX_NORMALIZERS;

// Editor draft storage and outsideResourceAssets remain in
// orchestration scope (passed by reference) — mutations to the
// objects propagate naturally to runtime-fx-panels.
window.TT_BEAMER_RUNTIME_FX_PANELS.init({
  state,
  ROOM_ANIMATIONS,
  insideEditorDraftByBoard,
  roomEditorDraftByBoard,
  outsideEditorDraftByBoard,
  setOutsideResourceAssets: (files) => { outsideResourceAssets = files; },
  insideResourceSelect,
  insideSoundRefSelect,
  insideAssetTypeInput,
  insideAssetRefInput,
  insideAnimationSelect,
  insideIntensityInput,
  insideSpeedInput,
  insideIntensityValue,
  insideSpeedValue,
  insideLoopUntilStopInput,
  insideGlobalButtons,
  outsideGlobalButtons,
  outsideAnimationDeleteButton,
  roomResourceSelect,
  roomSoundRefSelect,
  roomTransformDetails,
  roomRotationDegInput,
  roomRotationDegValue,
  roomStretchToPolygonInput,
  roomWidthScaleInput,
  roomWidthScaleValue,
  roomHeightScaleInput,
  roomHeightScaleValue,
  roomOffsetXScaleInput,
  roomOffsetXScaleValue,
  roomOffsetYScaleInput,
  roomOffsetYScaleValue,
  roomAssetTypeInput,
  roomAssetRefInput,
  roomAnimationSelect,
  roomAnimationSettingsSelect,
  roomDefOpacityInput,
  roomDefOpacityValue,
  roomDefIntensityInput,
  roomDefIntensityValue,
  roomDefSpeedInput,
  roomDefSpeedValue,
  roomDefSoundVolumeInput,
  roomDefSoundVolumeValue,
  roomBreaksSolidColorInput,
  roomBreaksSolidColorLabel,
  roomAnimationSettingsDeleteButton,
  roomAnimationRenameInput,
  roomAnimationRenameButton,
  insideIconPicker,
  outsideIconPicker,
  roomIconPicker,
  outsideResourceSelect,
  outsideSoundRefSelect,
  outsideAssetTypeInput,
  outsideAssetRefInput,
  outsideAnimationSelect,
  outsideAnimationRenameInput,
  outsideAnimationRenameButton,
  insideAnimationRenameInput,
  insideAnimationRenameButton,
  outsideEnabledInput,
  outsideIntensityInput,
  outsideSpeedInput,
  outsideIntensityValue,
  outsideSpeedValue,
  outsideModeFieldMount,
  outsideDirectionFieldMount,
  outsideAnimationsPanel,
  outsideModeField,
  outsideDirectionField,
  outsideModeInput,
  outsideDirectionInput,
  isOutsideModeDirectionApplicable: (definition) => isOutsideModeDirectionApplicable(definition),
  setConditionalFieldMounted: (mount, visible) => setConditionalFieldMounted(mount, visible),
  normalizeInsideFxProfile: (profile) => normalizeInsideFxProfile(profile),
  normalizeInsideAnimationDefinition: (entry) => normalizeInsideAnimationDefinition(entry),
  normalizeInsideAssetType: (assetType) => normalizeInsideAssetType(assetType),
  normalizeInsideAssetRefForType: (assetType, ref, fallback) => normalizeInsideAssetRefForType(assetType, ref, fallback),
  getInsideFxProfile: (boardId) => getInsideFxProfile(boardId),
  getInsideAssetCandidates: (assetType) => getInsideAssetCandidates(assetType),
  getSelectedInsideAnimationDefinition: (boardId) => getSelectedInsideAnimationDefinition(boardId),
  normalizeRoomAssetType: (assetType) => normalizeRoomAssetType(assetType),
  normalizeRoomAssetRefForType: (assetType, ref, fallback) => normalizeRoomAssetRefForType(assetType, ref, fallback),
  normalizeRoomAnimationId: (id, fallback) => normalizeRoomAnimationId(id, fallback),
  getRoomFxProfile: (boardId) => getRoomFxProfile(boardId),
  getRoomAssetCandidates: (assetType) => getRoomAssetCandidates(assetType),
  getSelectedRoomAnimationDefinition: (boardId) => getSelectedRoomAnimationDefinition(boardId),
  getRoomAnimationDefinitionById: (type, boardId) => getRoomAnimationDefinitionById(type, boardId),
  resolveRoomCodedEffectType: (assetRef) => resolveRoomCodedEffectType(assetRef),
  normalizeOutsideFxProfile: (profile) => normalizeOutsideFxProfile(profile),
  normalizeOutsideAnimationDefinition: (entry) => normalizeOutsideAnimationDefinition(entry),
  normalizeOutsideAssetType: (assetType) => normalizeOutsideAssetType(assetType),
  normalizeOutsideAssetRefForType: (assetType, ref, fallback) => normalizeOutsideAssetRefForType(assetType, ref, fallback),
  normalizeOutsideMode: (mode) => normalizeOutsideMode(mode),
  normalizeOutsideDirection: (direction) => normalizeOutsideDirection(direction),
  getOutsideFxProfile: (boardId) => getOutsideFxProfile(boardId),
  getOutsideAssetCandidates: (assetType) => getOutsideAssetCandidates(assetType),
  getSelectedOutsideAnimationDefinition: (boardId) => getSelectedOutsideAnimationDefinition(boardId),
  isOutsideAnimationType: (type, boardId) => isOutsideAnimationType(type, boardId),
  clampOutsideIntensity: (value) => clampOutsideIntensity(value),
  clampOutsideSpeed: (value) => clampOutsideSpeed(value),
  createAnimation: (opts) => createAnimation(opts),
  playSoundForAnimation: (animation) => playSoundForAnimation(animation),
  stopAnimationSound: (animationId) => stopAnimationSound(animationId),
  clearOutsideMp4PlaybackState: (boardId) => clearOutsideMp4PlaybackState(boardId),
  clearOutsideTimelineState: (boardId) => clearOutsideTimelineState(boardId),
  ALL_SOUND_ASSET_PATHS,
  SOUND_MAPPING_NONE,
  getAnimationLabel: (type) => getAnimationLabel(type),
});
const {
  syncOutsideModeDirectionVisibility,
  buildInsideProfileWithSelectedAnimationPatch,
  syncInsideResourcePicker,
  getInsideEditorDraft,
  setInsideEditorDraft,
  collectInsideEditorDraftFromInputs,
  syncInsideFxPanel,
  renderInsideGlobalButtons,
  getRoomAnimationLabelById,
  syncRoomResourcePicker,
  getRoomEditorDraft,
  setRoomEditorDraft,
  collectRoomEditorDraftFromInputs,
  syncRoomFxPanel,
  buildOutsideProfileWithSelectedAnimationPatch,
  syncOutsideResourcePicker,
  loadOutsideResourceAssets,
  getOutsideEditorDraft,
  setOutsideEditorDraft,
  collectOutsideEditorDraftFromInputs,
  syncOutsideDraftVisibilityFromInputs,
  syncOutsideFxPanel,
  findOutsideGlobalAnimation,
  syncOutsideRuntimeMirror,
  getOutsideEditingAnimationId,
  setOutsideEditingAnimationId,
  renderOutsideGlobalButtons,
} = window.TT_BEAMER_RUNTIME_FX_PANELS;

// All cross-module deps for the polygon editor are injected via ctx
// arrows so downstream destructures (room-geometry, room-management,
// room-draft, viewport-zoom) can land later without TDZ.
//
// Phase 35 D-01 (Track A): bootAlignMode (output-align-mode.js) drives
// this SAME POLYGON_EDITOR.init({...}) call on the /output/ thin path
// with thin no-op stubs for the ~40 dashboard-only ctx fields (per
// RESEARCH §A.1). The dashboard's full 60-field ctx remains here as
// the additive-refactor variant. Both paths target the same IIFE
// module (window.TT_BEAMER_RUNTIME_POLYGON_EDITOR) — bootAlignMode is
// the single function-level source of truth; this inline call is the
// dashboard's battle-tested wiring preserved per CONTEXT.md A4
// ("pure-extract is additive, dashboard is unaffected").
//
// Phase 36 A1 D-07: when ?ctx-trace=1, wrap with the recursive Proxy harness.
// CALL STRUCTURE preserved verbatim — only the argument is wrapped.
window.TT_BEAMER_RUNTIME_POLYGON_EDITOR.init(_wrapCtxForTrace({
  state,
  roomOverlay,
  triggerFeedback,
  shipPolygonEdgeSelect,
  polygonEdgeSelect,
  outputRole,
  OUTPUT_ROLE_FINAL,
  OUTPUT_ROLE_CONTROL,
  mapClientPointToNormalized: (x, y) => mapClientPointToNormalized(x, y),
  getShipPolygonPoints: (boardId) => getShipPolygonPoints(boardId),
  setShipPolygonPoints: (boardId, points) => setShipPolygonPoints(boardId, points),
  getSelectedPlayAreaId: (boardId) => getSelectedPlayAreaId(boardId),
  getPlayAreas: (boardId) => getPlayAreas(boardId),
  normalizeShipPolygon: (points) => normalizeShipPolygon(points),
  getBoardZoom: (boardId) => getBoardZoom(boardId),
  getPolygonEditorHandleMetrics: (scale, handleScale) => getPolygonEditorHandleMetrics(scale, handleScale),
  getCurrentPolygonHandleScale: () => getCurrentPolygonHandleScale(),
  syncShipPolygonEditorStatus: () => syncShipPolygonEditorStatus(),
  syncShipPolygonVertexSelect: () => syncShipPolygonVertexSelect(),
  isPanArbitrating: () => isPanArbitrating(),
  isAcceptablePolygonPointerEvent: (event) => isAcceptablePolygonPointerEvent(event),
  arePlayAreaVerticesEditable: () => arePlayAreaVerticesEditable(),
  areRoomVerticesEditable: () => areRoomVerticesEditable(),
  cacheShipPolygonDragDomRefs: () => cacheShipPolygonDragDomRefs(),
  cacheRoomPolygonDragDomRefs: (roomId) => cacheRoomPolygonDragDomRefs(roomId),
  beginPolygonDragInteraction: () => beginPolygonDragInteraction(),
  endPolygonDragInteraction: () => endPolygonDragInteraction(),
  persistBoardProfiles: () => persistBoardProfiles(),
  getRoomPolygonPoints: (boardId, roomId) => getRoomPolygonPoints(boardId, roomId),
  setRoomPolygonPoints: (boardId, roomId, points) => setRoomPolygonPoints(boardId, roomId, points),
  getBoard: (boardId) => getBoard(boardId),
  getRoomPoints: (room, boardId) => getRoomPoints(room, boardId),
  getRoomLabelPosition: (room, boardId) => getRoomLabelPosition(room, boardId),
  getSpecialRooms: (boardId) => getSpecialRooms(boardId),
  getActivePolygonRoomId: (boardId) => getActivePolygonRoomId(boardId),
  setActivePolygonRoomId: (boardId, roomId) => setActivePolygonRoomId(boardId, roomId),
  refreshPersistentRoomSelectionVisualState: () => refreshPersistentRoomSelectionVisualState(),
  syncPolygonVertexSelect: (roomId) => syncPolygonVertexSelect(roomId),
  syncPolygonEdgeSelect: (roomId) => syncPolygonEdgeSelect(roomId),
  syncPolygonEditorStatus: () => syncPolygonEditorStatus(),
  syncPolygonEditorPanel: () => syncPolygonEditorPanel(),
  syncRoomPanelFromSelection: (opts) => syncRoomPanelFromSelection(opts),
  syncSelectedRoomStateForBoard: (boardId) => syncSelectedRoomStateForBoard(boardId),
  isQuickModeActive: () => isQuickModeActive(),
  handleQuickModeRoomTap: (roomId) => handleQuickModeRoomTap(roomId),
  applyRoomDraftTargetFromRoomClick: (roomId) => applyRoomDraftTargetFromRoomClick(roomId),
  isRoomFrozen: (boardId, roomId) => isRoomFrozen(boardId, roomId),
  pushUndoState: (desc) => pushUndoState(desc),
  normalizePolygonPoint: (p) => normalizePolygonPoint(p),
  remapGridPoint: (nx, ny) => projectionRemapPoint(nx, ny),
  hasGridDisplacements: () => projectionHasGridDisplacements(),
  getPlayAreas: (boardId) => getPlayAreas(boardId),
}, "polygon.ctx"));
const {
  getNormalizedOverlayPoint,
  beginShipPolygonVertexDrag,
  clearShipPolygonDragSession,
  commitShipPolygonDrag,
  cancelShipPolygonDrag,
  finishShipPolygonVertexDrag,
  renderShipPolygonEditorHandles,
  syncPolygonRoomSelection,
  renderPolygonEditorHandles,
  beginPolygonVertexDrag,
  beginPendingPolygonAreaDrag,
  clearPendingPolygonAreaDragSession,
  preserveRoomSelectionAfterPointerLifecycle,
  beginPolygonAreaDrag,
  clearPolygonAreaDragSession,
  maybePromotePendingPolygonAreaDrag,
  clearPolygonDragSession,
  commitPolygonDrag,
  cancelPolygonDrag,
  cancelPolygonAreaDrag,
  finishPolygonVertexDrag,
  finishPolygonAreaDrag,
  renderRoomOverlay,
} = window.TT_BEAMER_RUNTIME_POLYGON_EDITOR;

window.TT_BEAMER_RUNTIME_BOARD_SWITCH.init({
  state,
  persistBoardProfiles: () => persistBoardProfiles(),
  ROOM_GEOMETRY_DEFAULT,
  canvas,
  canvasCtx: ctx,
  // Phase 50 (2026-05-21): stage element passed so the aspect-ratio
  // handler in runtime-board-switch.js can write CSS custom properties
  // (--board-aspect, --board-aspect-num) from the loaded board image's
  // naturalWidth/naturalHeight.
  stage,
  boardImage,
  boardSelect,
  boardCodecSelect,
  boardStatus,
  topbarBoardLabel,
  triggerFeedback,
  getBoard: (boardId) => getBoard(boardId),
  emitLiveMutation: (type, payload) => emitLiveMutation(type, payload),
  clearOutsideMp4PlaybackState: (boardId) => clearOutsideMp4PlaybackState(boardId),
  clearOutsideTimelineState: (boardId) => clearOutsideTimelineState(boardId),
  warmRoomGifAssets: (opts) => warmRoomGifAssets(opts),
  prewarmBoardOutsideMp4Asset: (boardId, opts) => prewarmBoardOutsideMp4Asset(boardId, opts),
  syncRoomPanelFromSelection: (opts) => syncRoomPanelFromSelection(opts),
  syncHitareaCalibrationPanel: () => syncHitareaCalibrationPanel(),
  syncRoomGeometryPanel: () => syncRoomGeometryPanel(),
  syncPolygonEditorPanel: () => syncPolygonEditorPanel(),
  syncShipPolygonEditorPanel: () => syncShipPolygonEditorPanel(),
  syncRoomFxPanel: () => syncRoomFxPanel(),
  syncInsideFxPanel: () => syncInsideFxPanel(),
  syncOutsideFxPanel: () => syncOutsideFxPanel(),
  syncOutsideRuntimeMirror: (boardId) => syncOutsideRuntimeMirror(boardId),
  syncBoardZoomPanel: () => syncBoardZoomPanel(),
  setPanCursorState: () => setPanCursorState(),
  renderRoomOverlay: () => renderRoomOverlay(),
  refreshGlobalButtons: () => refreshGlobalButtons(),
  normalizeRoomGeometry: (geometry, room, boardId) => normalizeRoomGeometry(geometry, room, boardId),
  clearUndoStack: () => { if (typeof clearUndoStack === "function") clearUndoStack(); },
});
const {
  emitBoardLayoutContextMutation,
  shouldPreserveLifecycleStatusFeedback,
  switchBoard,
  ensureBoardRoomStateMaps,
} = window.TT_BEAMER_RUNTIME_BOARD_SWITCH;

window.TT_BEAMER_RUNTIME_ROOM_MANAGEMENT.init({
  state,
  clusterSelect,
  clusterNameInput,
  clusterRoomIdsSelect,
  clusterSaveButton,
  clusterDeleteButton,
  clusterManagementStatus,
  roomCreateShapeSelect,
  roomDeleteButton,
  roomNameInput,
  roomManagementStatus,
  getBoard: (boardId) => getBoard(boardId),
  getSelectedRoom: () => getSelectedRoom(),
  syncSelectedRoomStateForBoard: (boardId) => syncSelectedRoomStateForBoard(boardId),
  syncRoomTargetSelect: () => syncRoomTargetSelect(),
  syncRoomPanelFromSelection: (opts) => syncRoomPanelFromSelection(opts),
  syncPolygonEditorPanel: () => syncPolygonEditorPanel(),
  syncPolygonRoomSelection: (roomId) => syncPolygonRoomSelection(roomId),
  persistBoardProfiles: () => persistBoardProfiles(),
  renderRoomOverlay: () => renderRoomOverlay(),
  renderRunningAnimationsList: () => renderRunningAnimationsList(),
  clampRoomAbsoluteCoordinate: (value) => clampRoomAbsoluteCoordinate(value),
  normalizeRoomPoint: (point) => normalizeRoomPoint(point),
  normalizeRoomName: (value, fallback) => normalizeRoomName(value, fallback),
  createHexagonPolygon: (opts) => createHexagonPolygon(opts),
  getRoomPolygonPoints: (boardId, roomId) => getRoomPolygonPoints(boardId, roomId),
  setRoomPolygonPoints: (boardId, roomId, points) => setRoomPolygonPoints(boardId, roomId, points),
  getShipPolygonPoints: (boardId) => getShipPolygonPoints(boardId),
  createRoomId: (board) => createRoomId(board),
  getRawRoomCenter: (room) => getRawRoomCenter(room),
  getRoomGeometry: (boardId, roomId) => getRoomGeometry(boardId, roomId),
  setRoomGeometry: (boardId, roomId, geometry) => setRoomGeometry(boardId, roomId, geometry),
  ensureBoardRoomStateMaps: (boardId) => ensureBoardRoomStateMaps(boardId),
  setActivePolygonRoomId: (boardId, roomId) => setActivePolygonRoomId(boardId, roomId),
  clearRoomDraftEditTarget: () => clearRoomDraftEditTarget(),
  stopAnimationSound: (animationId) => stopAnimationSound(animationId),
  isRoomFrozen: (boardId, roomId) => isRoomFrozen(boardId, roomId),
  setRoomFrozen: (boardId, roomId, frozen) => setRoomFrozen(boardId, roomId, frozen),
  roomFrozenCheckbox,
});
const {
  syncRoomManagementPanel,
  syncRoomCreateShapeOptions,
  getSelectedOptionValues,
  createClusterId,
  normalizeClusterRoomIds,
  getSelectedClusterForBoard,
  syncClusterRoomMultiSelect,
  syncClusterManagementPanel,
  createClusterFromSettings,
  updateClusterFromSettings,
  deleteSelectedClusterFromSettings,
  calculatePolygonCenterAndRadius,
  cloneRoomSnapshot,
  buildCopiedRoomName,
  copySelectedRoomToClipboard,
  pasteRoomFromClipboard,
  clearSelectedRoomSelection,
  isTypingShortcutTarget,
  isPlayAreaShortcutContext,
  createRoomFromSettings,
  deleteSelectedRoom,
  refreshPersistentRoomSelectionVisualState,
  renameSelectedRoom,
  getBoardRoomClusters,
  getRoomTargetOptions,
  parseRoomTargetValue,
  syncRoomFrozenCheckbox,
} = window.TT_BEAMER_RUNTIME_ROOM_MANAGEMENT;

// Board context menu for right-click / long-press room creation.
window.TT_BEAMER_RUNTIME_POLYGON_CONTEXT_MENU.init({
  state,
  roomOverlay,
  triggerFeedback,
  mapClientPointToNormalized: (x, y) => mapClientPointToNormalized(x, y),
  isPanArbitrating: () => isPanArbitrating(),
  getBoard: (boardId) => getBoard(boardId),
  createRoomId: (board) => createRoomId(board),
  createHexagonPolygon: (opts) => createHexagonPolygon(opts),
  ensureBoardRoomStateMaps: (boardId) => ensureBoardRoomStateMaps(boardId),
  setRoomPolygonPoints: (boardId, roomId, points) => setRoomPolygonPoints(boardId, roomId, points),
  setActivePolygonRoomId: (boardId, roomId) => setActivePolygonRoomId(boardId, roomId),
  persistBoardProfiles: () => persistBoardProfiles(),
  syncRoomPanelFromSelection: (opts) => syncRoomPanelFromSelection(opts),
  syncPolygonEditorPanel: () => syncPolygonEditorPanel(),
  renderRoomOverlay: () => renderRoomOverlay(),
  pushUndoState: (desc) => pushUndoState(desc),
  // Delegate rotate/exit menu actions to the rotation
  // module. These are populated lazily once the rotation module
  // finishes its own init a few lines below.
  enterRotationMode: (roomId) => window.TT_BEAMER_RUNTIME_POLYGON_ROTATION?.enterRotationMode?.(roomId),
  exitRotationMode: () => window.TT_BEAMER_RUNTIME_POLYGON_ROTATION?.exitRotationMode?.(),
  deleteSelectedRoom: () => deleteSelectedRoom(),
});

// Polygon rotation mode (right-click → Rotate / Exit).
window.TT_BEAMER_RUNTIME_POLYGON_ROTATION.init({
  state,
  canvas,
  roomOverlay,
  triggerFeedback,
  getNormalizedOverlayPoint: (event) => getNormalizedOverlayPoint(event),
  getRoomPolygonPoints: (boardId, roomId) => getRoomPolygonPoints(boardId, roomId),
  setRoomPolygonPoints: (boardId, roomId, points) => setRoomPolygonPoints(boardId, roomId, points),
  pushUndoState: (desc) => pushUndoState(desc),
  persistBoardProfiles: () => persistBoardProfiles(),
  renderRoomOverlay: () => renderRoomOverlay(),
});

// Full-page animation editor controller.
if (window.TT_BEAMER_ANIMATION_EDITOR_VIEW) {
  window.TT_BEAMER_ANIMATION_EDITOR_VIEW.init({
    state,
    triggerFeedback,
    animEditorPage,
    animEditorBackButton,
    animEditorSearchInput,
    animEditorAddButton,
    animEditorCopyFromBoardButton,
    animEditorScopeTabs,
    animEditorList,
    animEditorEmpty,
    animEditorCount,
    animEditorPane,
    animEditorPanePlaceholder,
    animEditorPreview,
    animEditorDirtyBar,
    animEditorApplyButton,
    animEditorDiscardButton,
    animEditorBoardSelect,
    // List of available boards + dashboard's active board id,
    // used by the editor-scoped board picker. It intentionally does
    // NOT expose switchBoard() — switching the editor's board must
    // never move the dashboard's stage.
    getBoards: () => BOARDS,
    getBoard: (boardId) => getBoard(boardId),
    getInsideFxProfile: (boardId) => getInsideFxProfile(boardId),
    getOutsideFxProfile: (boardId) => getOutsideFxProfile(boardId),
    getRoomFxProfile: (boardId) => getRoomFxProfile(boardId),
    // Use raw setters (not the update* wrappers): the wrappers re-derive
    // intensity/speed/mode/direction from the profile root and clobber
    // per-definition patches, leaving sliders stuck.
    setInsideFxProfile: (boardId, profile) => setInsideFxProfile(boardId, profile),
    setOutsideFxProfile: (boardId, profile) => setOutsideFxProfile(boardId, profile),
    setRoomFxProfile: (boardId, profile) => setRoomFxProfile(boardId, profile),
    persistBoardProfiles: () => persistBoardProfiles(),
    recomputeDirtyFromBaseline: () => recomputeDirtyFromBaseline(),
    refreshGlobalButtons: () => refreshGlobalButtons(),
    resolveRoomCodedEffectType: (assetRef) => resolveRoomCodedEffectType(assetRef),
    // Phase 58-w3.8p — inside/outside resolvers for the Coded-effect
    // card (tint / heat / city-workers) now surfaced in those scopes.
    resolveInsideCodedEffectType: (assetRef) => resolveInsideCodedEffectType(assetRef),
    resolveOutsideCodedEffectType: (assetRef) => resolveOutsideCodedEffectType(assetRef),
    getRoomCodedAssetKeys: () => getRoomCodedAssetKeys(),
    getInsideCodedAssetKeys: () => getInsideCodedAssetKeys(),
    getOutsideCodedAssetKeys: () => getOutsideCodedAssetKeys(),
    setSettingsSubtab: (subtab) => setSettingsSubtab(subtab),
    // Editor-scoped Apply / Discard + Back
    // guard. Back uses window.confirm to block the exit when the user
    // has unsaved edits.
    applyLocalConfigToServer: () => applyLocalConfigToServer(),
    discardLocalConfigAndReloadFromServer: () => discardLocalConfigAndReloadFromServer(),
    // Phase 58 Wave 3.7q: rebuild the dashboard FX panels (room/inside/
    // outside <select> options + pickers) when the editor closes, so
    // definitions created/renamed/deleted in the editor are reflected
    // BEFORE the operator's next dashboard selection. Without this the
    // room dropdown kept its pre-editor options: the quick-pill click
    // then set select.value to a missing option ("" per HTML spec) and
    // the change handler "validated" "" back to animations[0] —
    // overwriting the just-selected draft id (operator UAT: first
    // selection after editor return triggered the FIRST animation).
    syncDashboardFxPanels: () => {
      syncRoomFxPanel();
      syncInsideFxPanel();
      syncOutsideFxPanel();
    },
  });
}

// Undo/redo system for polygon editing operations.
window.TT_BEAMER_RUNTIME_POLYGON_UNDO.init({
  state,
  triggerFeedback,
  undoButton: polygonUndoButton,
  redoButton: polygonRedoButton,
  getBoard: (boardId) => getBoard(boardId),
  getRoomPolygonPoints: (boardId, roomId) => getRoomPolygonPoints(boardId, roomId),
  setRoomPolygonPoints: (boardId, roomId, points) => setRoomPolygonPoints(boardId, roomId, points),
  ensureBoardRoomStateMaps: (boardId) => ensureBoardRoomStateMaps(boardId),
  persistBoardProfiles: () => persistBoardProfiles(),
  syncPolygonEditorPanel: () => syncPolygonEditorPanel(),
  syncShipPolygonEditorPanel: () => syncShipPolygonEditorPanel(),
  syncRoomPanelFromSelection: (opts) => syncRoomPanelFromSelection(opts),
  renderRoomOverlay: () => renderRoomOverlay(),
  getPlayAreas: (boardId) => getPlayAreas(boardId),
  getSelectedPlayAreaId: (boardId) => getSelectedPlayAreaId(boardId),
  setPlayAreas: (boardId, areas, opts) => setPlayAreas(boardId, areas, opts),
});
const {
  pushUndoState,
  undo: polygonUndo,
  redo: polygonRedo,
  clearUndoStack,
  syncUndoRedoButtons,
} = window.TT_BEAMER_RUNTIME_POLYGON_UNDO;

// Wire undo/redo button clicks
polygonUndoButton?.addEventListener("click", () => polygonUndo());
polygonRedoButton?.addEventListener("click", () => polygonRedo());

window.TT_BEAMER_PLAY_AREA_EDITOR.init({
  state,
  overlay: roomOverlay,
  getPlayAreas,
  getSelectedPlayArea,
  getShipPolygonPoints,
  setPlayAreas,
  setShipPolygonPoints,
  mapClientPointToNormalized,
  isPanArbitrating: () => isPanArbitrating(),
  polygonArea: polygonContract.getNormalizedPolygonArea,
  isRenderableNormalizedPolygon: polygonContract.isRenderableNormalizedPolygon,
  pushUndoState,
  persistBoardProfiles: () => persistBoardProfiles(),
  syncPanel: syncShipPolygonEditorPanel,
  renderRoomOverlay,
});

window.TT_BEAMER_RUNTIME_ROOM_DRAFT.init({
  state,
  CLUSTER_STAGGER_OFFSET_DEFAULT_MS,
  roomTargetSelect,
  roomSelected,
  startRoomAnimationButton,
  roomOpacityInput,
  roomOpacityValue,
  roomAnimationSelect,
  roomIntensityInput,
  roomIntensityValue,
  roomSpeedInput,
  roomSpeedValue,
  roomSoundVolumeInput,
  roomSoundVolumeValue,
  roomDurationInput,
  roomStaggerStartInput,
  roomStaggerOffsetInput,
  roomRenameInput,
  roomNameInput,
  logRuntime,
  getBoard: (boardId) => getBoard(boardId),
  getSelectedRoom: () => getSelectedRoom(),
  getBoardRoomClusters: (boardId) => getBoardRoomClusters(boardId),
  getRoomTargetOptions: (boardId) => getRoomTargetOptions(boardId),
  parseRoomTargetValue: (value) => parseRoomTargetValue(value),
  getRoomFxProfile: (boardId) => getRoomFxProfile(boardId),
  clampClusterStaggerOffsetMs: (value) => clampClusterStaggerOffsetMs(value),
  clampRoomOpacity: (value) => clampRoomOpacity(value),
  clampRoomIntensity: (value) => clampRoomIntensity(value),
  clampRoomSpeed: (value) => clampRoomSpeed(value),
  clampRoomSoundVolume: (value) => clampRoomSoundVolume(value),
  clampRoomDurationSec: (value) => clampRoomDurationSec(value),
  syncRoomStaggerOffsetControl: () => syncRoomStaggerOffsetControl(),
  syncRoomGeometryPanel: () => syncRoomGeometryPanel(),
  syncDashboardZoneVisibility: () => syncDashboardZoneVisibility(),
  syncRoomManagementPanel: (statusText) => syncRoomManagementPanel(statusText),
  isRoomFrozen: (boardId, roomId) => isRoomFrozen(boardId, roomId),
  roomColorPickerLabel,
  getRoomAnimationDefinitionById: (id, boardId) => getRoomAnimationDefinitionById(id, boardId),
  normalizeRoomAssetType: (v) => normalizeRoomAssetType(v),
});
const {
  resolveRoomDraftTargets,
  buildClusterDispatchPlan,
  getClusterTargetById,
  getClusterMemberAnimationIds,
  getRunningAnimationsForList,
  resolveClusterMemberFallbackDelayMs,
  buildClusterMemberRuntimeViews,
  syncRoomTargetSelect,
  syncRoomPanelFromSelection,
  syncRoomDraftActionButton,
  clearRoomDraftEditTarget,
  applyRoomDraftTargetFromRoomClick,
  normalizeRoomDraftUiField,
  captureRoomDraftUiSnapshot,
  restoreRoomDraftUiSnapshot,
} = window.TT_BEAMER_RUNTIME_ROOM_DRAFT;


// drawRoomComposition's init + destructure is deferred until after
// all upstream helpers (drawEffectVisual, clipToRoom, etc.) have
// been destructured — see the init block after flickerNoise below.

window.TT_BEAMER_RUNTIME_ROOM_DISPATCH.init({
  state,
  triggerFeedback,
  OUTPUT_ROLE_CONTROL,
  getOutputRole: () => outputRole,
  captureRoomDraftUiSnapshot: () => captureRoomDraftUiSnapshot(),
  restoreRoomDraftUiSnapshot: (snapshot, reason) => restoreRoomDraftUiSnapshot(snapshot, reason),
  getBoard: (boardId) => getBoard(boardId),
  getRoomAnimationDefinitionById: (type, boardId) => getRoomAnimationDefinitionById(type, boardId),
  normalizeRoomAssetType: (assetType) => normalizeRoomAssetType(assetType),
  normalizeRoomAssetRefForType: (assetType, ref, fallback) => normalizeRoomAssetRefForType(assetType, ref, fallback),
  clampRoomIntensity: (value) => clampRoomIntensity(value),
  clampRoomSpeed: (value) => clampRoomSpeed(value),
  clampRoomOpacity: (value) => clampRoomOpacity(value),
  clampRoomSoundVolume: (value) => clampRoomSoundVolume(value),
  clampClusterStaggerOffsetMs: (value) => clampClusterStaggerOffsetMs(value),
  warmGifAssetPath: (path, opts) => warmGifAssetPath(path, opts),
  resolveRoomDraftTargets: () => resolveRoomDraftTargets(),
  getClusterTargetById: (id, boardId) => getClusterTargetById(id, boardId),
  buildClusterDispatchPlan: (roomIds, opts) => buildClusterDispatchPlan(roomIds, opts),
  createAnimation: (opts) => createAnimation(opts),
  emitLiveMutation: (type, payload) => emitLiveMutation(type, payload),
  buildAnimationSnapshotForLiveSync: (animation) => buildAnimationSnapshotForLiveSync(animation),
  clearRoomDraftEditTarget: () => clearRoomDraftEditTarget(),
  playSoundForAnimation: (animation) => playSoundForAnimation(animation),
  stopAnimationSound: (animationId) => stopAnimationSound(animationId),
  renderRunningAnimationsList: () => renderRunningAnimationsList(),
  getRoomAnimationLabelById: (type, boardId) => getRoomAnimationLabelById(type, boardId),
  getBoardRoomClusters: (boardId) => getBoardRoomClusters(boardId),
  dashboardDefaultAnimation,
  saveAndCaptureCleanBaseline: () => saveAndCaptureCleanBaseline(),
  syncRoomPanelFromSelection: (opts) => syncRoomPanelFromSelection(opts),
});
const { startRoomAnimationFromDraft } = window.TT_BEAMER_RUNTIME_ROOM_DISPATCH;

window.TT_BEAMER_PROJECTION_OBJECTS?.init({
  output: outputRole === OUTPUT_ROLE_FINAL,
  board: () => getBoard(state.boardId),
  active: () => state.uiView === "dashboard" && !state.alignMode,
  editing: () => state.uiView === "settings" && state.settingsSubtab === "objects" && !state.alignMode,
  handleScale: getCurrentPolygonHandleScale,
  aligning: () => outputRole === OUTPUT_ROLE_CONTROL && state.alignMode,
  selectedId: () => state.roomDraft.targetType === "room" ? state.roomDraft.targetId : null,
  remap: projectionRemapPoint,
  send(message) {
    if (liveSync.socket?.readyState !== WebSocket.OPEN) return false;
    liveSync.socket.send(JSON.stringify(message));
    return true;
  },
  selectTarget(roomId) {
    state.selectedRoomId = roomId;
    state.selectedRoomByBoard[state.boardId] = roomId;
    applyRoomDraftTargetFromRoomClick(roomId);
    syncRoomPanelFromSelection();
  },
  quickToggle(roomId) {
    if (isQuickModeActive() && !isRoomFrozen(state.boardId, roomId)) handleQuickModeRoomTap(roomId);
  },
  saveRoom(room, polygon, binding) {
    room.meta.projectionObject = binding;
    room.polygon = polygon;
    room.points = polygon.map(point => [...point]);
    persistBoardProfiles();
  },
});

document.getElementById("projection-object-create")?.addEventListener("click", () => {
  setSettingsSubtab("rooms");
  document.getElementById("settings-create-room").open = true;
  roomCreateShapeSelect.value = "projection-object";
  roomNameInput.focus();
});

window.TT_BEAMER_RUNTIME_ANIMATION_LIFECYCLE.init({
  buildClusterDispatchPlan: (roomIds, options) => buildClusterDispatchPlan(roomIds, options),
  state,
  liveSync,
  triggerFeedback,
  runningAnimationsList,
  runningCountChip,
  runningCountChipLabel,
  runningCountChipLabelDefault,
  runningCountChipLabelCustom,
  liveEditorPanel,
  liveEditorTitle,
  liveEditorClose,
  liveEditorOpacity,
  liveEditorOpacityValue,
  liveEditorIntensity,
  liveEditorIntensityValue,
  liveEditorSpeed,
  liveEditorSpeedValue,
  liveEditorSoundVolume,
  liveEditorSoundVolumeValue,
  liveEditorColor,
  liveEditorColorLabel,
  liveEditorCoded,
  liveEditorCodedSection,
  liveEditorFade,
  liveEditorOutsideFx,
  liveEditorOutsideMode,
  liveEditorOutsideDirection,
  liveEditorTransform,
  liveEditorRotation,
  liveEditorRotationValue,
  liveEditorStretch,
  liveEditorWidth,
  liveEditorWidthValue,
  liveEditorHeight,
  liveEditorHeightValue,
  liveEditorOffsetX,
  liveEditorOffsetXValue,
  liveEditorOffsetY,
  liveEditorOffsetYValue, liveEditorDiscard, liveEditorSaveDefault, liveEditorDefault,
  roomAnimationSelect,
  roomOpacityInput,
  roomOpacityValue,
  roomIntensityInput,
  roomIntensityValue,
  roomSpeedInput,
  roomSpeedValue,
  roomSoundVolumeInput,
  roomSoundVolumeValue,
  roomDurationInput,
  roomStaggerStartInput,
  STOP_ANIMATION_MUTATION_TYPE,
  OUTPUT_ROLE_CONTROL,
  getOutputRole: () => outputRole,
  getClusterMemberAnimationIds: (animation) => getClusterMemberAnimationIds(animation),
  emitLiveMutation: (type, payload) => emitLiveMutation(type, payload),
  buildAnimationSnapshotForLiveSync: (animation) => buildAnimationSnapshotForLiveSync(animation),
  stopAnimationSound: (animationId) => stopAnimationSound(animationId),
  clearRoomDraftEditTarget: () => clearRoomDraftEditTarget(),
  updateOutsideFxProfile: (boardId, partial) => updateOutsideFxProfile(boardId, partial),
  persistBoardProfiles: () => persistBoardProfiles(),
  syncOutsideFxPanel: () => syncOutsideFxPanel(),
  switchBoard: (boardId, opts) => switchBoard(boardId, opts),
  getClusterTargetById: (clusterId, boardId) => getClusterTargetById(clusterId, boardId),
  getRoomAnimationDefinitionById: (type, boardId) => getRoomAnimationDefinitionById(type, boardId),
  normalizeRoomAssetType: (assetType) => normalizeRoomAssetType(assetType),
  normalizeRoomAssetRefForType: (assetType, ref, fallback) => normalizeRoomAssetRefForType(assetType, ref, fallback),
  resolveRoomCodedEffectType: (assetRef) => resolveRoomCodedEffectType(assetRef),
  // Phase 58-w3.9g: the Live Editor resolves the coded-effect type of a
  // running coded animation across all three scopes so it can surface
  // the full coded option set (heat / city-workers) for inside / outside
  // globals too, not only room/cluster.
  resolveInsideCodedEffectType: (assetRef) => resolveInsideCodedEffectType(assetRef),
  resolveOutsideCodedEffectType: (assetRef) => resolveOutsideCodedEffectType(assetRef),
  clampRoomOpacity: (value) => clampRoomOpacity(value),
  clampRoomIntensity: (value) => clampRoomIntensity(value),
  clampRoomSpeed: (value) => clampRoomSpeed(value),
  clampRoomSoundVolume: (value) => clampRoomSoundVolume(value),
  clampRoomDurationSec: (value) => clampRoomDurationSec(value),
  clampClusterStaggerOffsetMs: (value) => clampClusterStaggerOffsetMs(value),
  isRoomAnimationType: (type) => isRoomAnimationType(type),
  isOutsideAnimationType: (type, boardId) => isOutsideAnimationType(type, boardId),
  // Needed by the Live Editor to resolve outside definition
  // fallbacks (mode/direction) when the running instance doesn't carry
  // those fields yet (legacy snapshots that predate per-instance mode/direction).
  getOutsideFxProfile: (boardId) => getOutsideFxProfile(boardId),
  syncRoomStaggerOffsetControl: () => syncRoomStaggerOffsetControl(),
  syncRoomDraftActionButton: () => syncRoomDraftActionButton(),
  syncRoomPanelFromSelection: (opts) => syncRoomPanelFromSelection(opts),
  renderRoomOverlay: () => renderRoomOverlay(),
  getRunningAnimationsForList: () => getRunningAnimationsForList(),
  getRoomAnimationLabelById: (type, boardId) => getRoomAnimationLabelById(type, boardId),
  getAnimationLabel: (type) => getAnimationLabel(type),
  getBoard: (boardId) => getBoard(boardId),
  getGlobalCategoryRuntimeLabel: (type) => getGlobalCategoryRuntimeLabel(type),
  getRoomGifAssetFileName: (type, boardId) => getRoomGifAssetFileName(type, boardId),
  getRoomEquivalentType: (type, boardId) => getRoomEquivalentType(type, boardId),
  shouldSuppressRapidTap: (key, threshold) => shouldSuppressRapidTap(key, threshold),
  setDashboardZone: (zone) => setDashboardZone(zone),
  buildAnimationSnapshotForLiveSync: (animation) => buildAnimationSnapshotForLiveSync(animation),
  getRoomFxProfile: (boardId) => getRoomFxProfile(boardId),
  setRoomFxProfile: (boardId, profile) => setRoomFxProfile(boardId, profile),
  normalizeRoomFxProfile: (profile) => normalizeRoomFxProfile(profile),
  // Phase 50: inside/outside profile setters needed by the live editor's
  // new "Save as default" button (saveLiveEditorAsDefault) which
  // persists tweaks for any scope.
  getInsideFxProfile: (boardId) => getInsideFxProfile(boardId),
  setInsideFxProfile: (boardId, profile) => setInsideFxProfile(boardId, profile),
  normalizeInsideFxProfile: (profile) => normalizeInsideFxProfile(profile),
  setOutsideFxProfile: (boardId, profile) => setOutsideFxProfile(boardId, profile),
  normalizeOutsideFxProfile: (profile) => normalizeOutsideFxProfile(profile),
  saveAndCaptureCleanBaseline: () => saveAndCaptureCleanBaseline(),
  isRoomFrozen: (boardId, roomId) => isRoomFrozen(boardId, roomId),
  getBoardRoomClusters: (boardId) => getBoardRoomClusters(boardId),
  startRoomAnimationFromDraft: () => startRoomAnimationFromDraft?.(),
  syncRoomTargetSelect: () => syncRoomTargetSelect?.(),
  syncQuickModePanel: () => syncQuickModePanel?.(),
  // Phase 26: refreshGlobalButtons rebuilds the inside/outside
  // dashboard button rows from the current FX profile so adds /
  // deletes / renames in the animation editor surface immediately
  // on the dashboard without a page reload.
  renderInsideGlobalButtons: () => renderInsideGlobalButtons(),
  renderOutsideGlobalButtons: () => renderOutsideGlobalButtons(),
});
const {
  collectAnimationStopIds,
  isStopPendingForAnimationId,
  markStopPending,
  clearStopPending,
  reconcileStopPendingFromSnapshot,
  buildStopCommandTargetMeta,
  emitStopAnimationCommand,
  stopAnimation,
  editAnimation,
  renderRunningAnimationsList,
  isRunningListInteractionActive,
  validateRunningListParity,
  refreshGlobalButtons,
  renderClusterPads,
  closeLiveEditor,
} = window.TT_BEAMER_RUNTIME_ANIMATION_LIFECYCLE;

window.TT_BEAMER_RUNTIME_CANVAS_CLIP.init({
  state,
  canvas,
  canvasCtx: ctx,
  getRoomPolygonPixels: (room, w, h, boardId) => getRoomPolygonPixels(room, w, h, boardId),
  getShipPolygonPixels: (w, h, boardId) => getShipPolygonPixels(w, h, boardId),
  getPlayAreaPolygonsPixels: (w, h, boardId, kind) => getPlayAreaPolygonsPixels(w, h, boardId, kind),
});
const {
  clipToPolygon,
  isFiniteCanvasPoint,
  getPolygonSignedArea,
  isRenderableCanvasPolygon,
  clipToRoom,
  getShipClipPolygon,
  getPlayAreaClipPolygons,
  appendPolygonPath,
  clipToOutsideShip,
  clipToInsideShip,
} = window.TT_BEAMER_RUNTIME_CANVAS_CLIP;


window.TT_BEAMER_RUNTIME_EFFECT_VISUALS.init({
  state,
  canvas,
  canvasCtx: ctx,
  getBoard: (boardId) => getBoard(boardId),
  getRoomLabelPosition: (room, boardId) => getRoomLabelPosition(room, boardId),
  getRoomRenderMetrics: (room, boardId) => getRoomRenderMetrics(room, boardId),
  getPlayAreaClipPolygons: (boardId) => getPlayAreaClipPolygons(boardId),
  clipToInsideShip: (boardId) => clipToInsideShip(boardId),
  clipToPolygon: (polygon) => clipToPolygon(polygon),
  appendPolygonPath,
  resolveRoomGifRenderConfig: (type, age, intensity, options) => resolveRoomGifRenderConfig(type, age, intensity, options),
  warmCompactGifFrames: (path) => warmCompactGifFrames(path),
  getRuntimeVisualCaps: () => getRuntimeVisualCaps(),
  clampOutsideSpeed: (value) => clampOutsideSpeed(value),
  flickerNoise: (seed) => flickerNoise(seed),
});
const { drawEffectVisual, isHullFlickerLampOff, isPowerOutageLampOff } = window.TT_BEAMER_RUNTIME_EFFECT_VISUALS;

window.TT_BEAMER_RUNTIME_DRAW_LOOP.init({
  state,
  canvas,
  canvasCtx: ctx,
  boardImage,
  liveSync,
  logRender,
  triggerFeedback,
  OUTPUT_ROLE_FINAL,
  ROOM_GIF_ANIMATION_ASSETS,
  getOutputRole: () => outputRole,
  isHeavyInteractionActive: () => isHeavyInteractionActive(),
  getRuntimeQualityScale: () => getRuntimeQualityScale(),
  shouldCoalesceNonCriticalAnimation: (animation) => shouldCoalesceNonCriticalAnimation(animation),
  isRenderCriticalAnimation: (animation) => isRenderCriticalAnimation(animation),
  shouldSkipRoomMp4Frame: (animation) => shouldSkipRoomMp4Frame(animation),
  recordRuntimeFrameCost: (ms) => recordRuntimeFrameCost(ms),
  normalizeRoomAssetType: (assetType) => normalizeRoomAssetType(assetType),
  normalizeRoomAssetRefForType: (assetType, ref, fallback) => normalizeRoomAssetRefForType(assetType, ref, fallback),
  resolveRoomCodedEffectType: (assetRef) => resolveRoomCodedEffectType(assetRef),
  resolveInsideCodedEffectType: (assetRef) => resolveInsideCodedEffectType(assetRef),
  resolveOutsideCodedEffectType: (assetRef) => resolveOutsideCodedEffectType(assetRef),
  resolveRoomGifRenderConfig: (type, age, intensity, options) => resolveRoomGifRenderConfig(type, age, intensity, options),
  getGifPlaybackFrame: (path, elapsed, playbackMode, playbackDirection, playbackPhase) =>
    getGifPlaybackFrame(path, elapsed, playbackMode, playbackDirection, playbackPhase),
  getGifPlaybackTotalDurationSec: (path) => getGifPlaybackTotalDurationSec(path),
  getRoomVideoElement: (path, opts) => getRoomVideoElement(path, opts),
  getOutsideVideoElement: (path, opts) => getOutsideVideoElement(path, opts),
  pauseAnimationVideos: options => window.TT_BEAMER_RUNTIME_OUTSIDE_MP4.pauseAnimationVideos(options),
  // Phase 58 Wave 3.2: per-instance video element cleanup
  releaseMp4VideoElementsForInstance: (instanceId) => releaseMp4VideoElementsForInstance(instanceId),
  buildOutsideLifecycleKey: (boardId, definition) => buildOutsideLifecycleKey(boardId, definition),
  resolveOutsideElapsedSeconds: (now, opts) => resolveOutsideElapsedSeconds(now, opts),
  resolveOutsideTimeline: (elapsed, speed) => resolveOutsideTimeline(elapsed, speed),
  clearOutsideMp4PlaybackState: (boardId) => clearOutsideMp4PlaybackState(boardId),
  clearOutsideTimelineState: (boardId) => clearOutsideTimelineState(boardId),
  ensureOutsideMp4Playback: (video, opts) => ensureOutsideMp4Playback(video, opts),
  maybeWrapOutsideMp4Loop: (video, playbackState) => maybeWrapOutsideMp4Loop(video, playbackState),
  // Phase 58 Wave 2.5 — render-driven cleanup for play-once-disappear
  maybeDispatchPlaybackCleanup: (animation, mediaSignals) => maybeDispatchPlaybackCleanup(animation, mediaSignals),
  // Phase 58 Wave 3.4 — playback phase transitions on EOS
  // Phase 58 Wave 3.7p: forward the playbackState third param (Wave
  // 3.7i added it for freeze-frame pinning but this wrapper dropped it).
  maybeTransitionPlaybackPhase: (animation, video, playbackState) => maybeTransitionPlaybackPhase(animation, video, playbackState),
  // Phase 58 Wave 3.7p — gif timeline phase transitions (room gifs)
  maybeTransitionGifPlaybackPhase: (animation, signals) => maybeTransitionGifPlaybackPhase(animation, signals),
  // Phase 58 Wave 3 — pick forward / reverse-cached URL for mp4
  // Phase 58 Wave 3.7n — optional qualityTier ("full" | "proxy480")
  resolveMp4AssetUrlForDirection: (assetPath, direction, qualityTier) => resolveMp4AssetUrlForDirection(assetPath, direction, qualityTier),
  // Phase 58 Wave 3.7n — adaptive video quality
  getAdaptiveVideoQualityTier: () => getAdaptiveVideoQualityTier(),
  getAppliedVideoQualityTier: (video) => getAppliedVideoQualityTier(video),
  // Phase 50 (2026-05-25) — room MP4 seam machinery
  ensureRoomMp4Playback: (video, opts) => ensureRoomMp4Playback(video, opts),
  maybeWrapRoomMp4Loop: (video, state) => maybeWrapRoomMp4Loop(video, state),
  captureRoomMp4FallbackFrame: (state, video) => captureRoomMp4FallbackFrame(state, video),
  getRoomMp4FallbackSource: (state) => getRoomMp4FallbackSource(state),
  getFrozenScaledBitmap: (state, destW, destH) => getFrozenScaledBitmap(state, destW, destH),
  shouldDrawOutsideMp4Now: (playbackState) => shouldDrawOutsideMp4Now(playbackState),
  captureOutsideMp4FallbackFrame: (playbackState, video) => captureOutsideMp4FallbackFrame(playbackState, video),
  drawOutsideMp4FallbackFrame: (playbackState) => drawOutsideMp4FallbackFrame(playbackState),
  // Phase 57 diag (2026-06-02) — gated behind window.TT_MP4_DIAG
  recordMp4PaintDiag: (playbackState, label, outcome) => recordMp4PaintDiag(playbackState, label, outcome),
  // Phase 57 v1.1.5 (2026-06-02) — rVFC-driven mp4 paint gating
  hasNewDecodedFrame: (playbackState) => hasNewDecodedFrame(playbackState),
  markMp4FramePainted: (playbackState) => markMp4FramePainted(playbackState),
  // Phase 58 Wave 3.7h (2026-06-05) — rVFC delivery freshness gate
  isRvfcFresh: (playbackState) => isRvfcFresh(playbackState),
  getInsideFxProfile: (boardId) => getInsideFxProfile(boardId),
  getOutsideFxProfile: (boardId) => getOutsideFxProfile(boardId),
  getSelectedOutsideAnimationDefinition: (boardId) => getSelectedOutsideAnimationDefinition(boardId),
  isOutsideAnimationType: (type, boardId) => isOutsideAnimationType(type, boardId),
  getRoomAnimationDefinitionById: (id, boardId) => getRoomAnimationDefinitionById(id, boardId),
  clipToRoom: (room, boardId) => clipToRoom(room, boardId),
  clipToPolygon: (polygon, options) => clipToPolygon(polygon, options),
  clipToInsideShip: (boardId) => clipToInsideShip(boardId),
  clipToOutsideShip: (boardId) => clipToOutsideShip(boardId),
  getBoard: (boardId) => getBoard(boardId),
  buildClusterMemberRuntimeViews: (clusterAnimation) => buildClusterMemberRuntimeViews(clusterAnimation),
  getRoomRenderMetrics: (room, boardId, polygon) => getRoomRenderMetrics(room, boardId, polygon),
  // Phase 58-w3.8p — region metrics for inside/outside coded effects.
  getInsideRegionMetrics: (boardId) => getInsideRegionMetrics(boardId),
  getOutsideRegionMetrics: (boardId) => getOutsideRegionMetrics(boardId),
  // Phase 58-w3.8g — nearest-heat-source pulse sync needs the
  // normalized (canvas-size-independent) room centroid for
  // deterministic cross-client distance ordering.
  getRoomLabelPosition: (room, boardId) => getRoomLabelPosition(room, boardId),
  clampRoomSpeed: (value) => clampRoomSpeed(value),
  clampRoomOpacity: (value) => clampRoomOpacity(value),
  clampOutsideIntensity: (value) => clampOutsideIntensity(value),
  clampOutsideSpeed: (value) => clampOutsideSpeed(value),
  stopSoundsForInactiveAnimations: () => stopSoundsForInactiveAnimations(),
  renderRunningAnimationsList: () => renderRunningAnimationsList(),
  refreshGlobalButtons: () => refreshGlobalButtons(),
  isRunningListInteractionActive: () => isRunningListInteractionActive(),
  drawEffectVisual: (type, age, intensity, room, roomMetrics, options) => drawEffectVisual(type, age, intensity, room, roomMetrics, options),
  warmHyperspace: (boardId, region) => window.TT_BEAMER_RUNTIME_EFFECT_VISUALS.warmHyperspace(boardId, region),
  warmShipBreakup: (boardId, profile) => window.TT_BEAMER_RUNTIME_EFFECT_VISUALS.warmShipBreakup(boardId, profile),
  isHullFlickerLampOff: (age, speed, intensity, seed) => isHullFlickerLampOff(age, speed, intensity, seed),
  isPowerOutageLampOff: (age, speed, intensity, seed) => isPowerOutageLampOff(age, speed, intensity, seed),
  clearRoomDraftEditTarget: () => clearRoomDraftEditTarget(),
  postDrawMeshWarp: (canvas, canvasCtx, overlayCanvas = null) => projectionPostDrawMeshWarp(canvas, canvasCtx, overlayCanvas),
  getRoomPolygonPixels: (room, w, h, boardId) => getRoomPolygonPixels(room, w, h, boardId),
});
const {
  drawRoomComposition,
  drawInsideGlobalVisual,
  drawAnimation,
  drawAnimationSafely,
  drawOutsideFxLayer,
  pruneFinishedAnimations,
  draw,
  startDrawLoop,
} = window.TT_BEAMER_RUNTIME_DRAW_LOOP;

window.TT_BEAMER_RUNTIME_WIRE_NAVIGATION_BINDERS.wireNavigationBinders({
  state,
  triggerFeedback,
  boardSelect,
  boardCodecSelect,
  boardImportButton,
  boardImportFileInput,
  boardImportImageInput,
  boardImportNameInput,
  boardImportIdInput,
  boardStatus,
  openDashboardViewButton,
  openSettingsViewButton,
  settingsSubtabButtons,
  quickModeOffButton,
  quickModeToggleButton,
  quickModeClearButton,
  openTriggerZoneButton,
  openManageZoneButton,
  SETTINGS_SUBTAB_LABELS,
  switchBoard: (boardId, opts) => switchBoard(boardId, opts),
  importBoardFromFile: (file) => importBoardFromFile(file),
  importBoardFromImage: (file, opts) => importBoardFromImage(file, opts),
  setActiveView: (view, opts) => setActiveView(view, opts),
  syncShipPolygonEditorPanel: () => syncShipPolygonEditorPanel(),
  getBoard: (boardId) => getBoard(boardId),
  reportActionError: (statusText, opts) => reportActionError(statusText, opts),
  normalizeSettingsSubtab: (tab) => normalizeSettingsSubtab(tab),
  setSettingsSubtab: (tab) => setSettingsSubtab(tab),
  setQuickMode: (mode) => setQuickMode(mode),
  setDashboardZone: (zone, opts) => setDashboardZone(zone, opts),
});





// Global "touch gesture in progress" flag: blocks the rAF zoom-pan
// writer's DOM writes during a touch gesture so the writer doesn't
// fight the gesture handler. Set by touch handlers; cleared on touchend.
let touchGestureActive = false;

window.TT_BEAMER_RUNTIME_POLYGON_DRAG_SUPPORT.init({
  state,
  liveSync,
  stage,
  roomOverlay,
  getTouchGestureActive: () => touchGestureActive,
  getRoomTransform: (room, boardId) => getRoomTransform(room, boardId),
  getHitareaCalibration: (boardId) => getHitareaCalibration(boardId),
  renderRoomOverlay: () => renderRoomOverlay(),
  scheduleNextLiveSnapshotPoll: (delay) => scheduleNextLiveSnapshotPoll(delay),
});
const {
  isHeavyInteractionActive,
  scheduleRoomOverlayRender,
  flushPendingRoomOverlayRender,
  cacheRoomPolygonDragDomRefs,
  cacheShipPolygonDragDomRefs,
  applyIncrementalRoomDrag,
  applyIncrementalShipDrag,
  projectDisplayNormalizedToRoomRaw,
  clampDisplayNormalizedCoordinate,
  beginPolygonDragInteraction,
  endPolygonDragInteraction,
  refreshStageGeometryCache,
  getCachedStageGeometry,
} = window.TT_BEAMER_RUNTIME_POLYGON_DRAG_SUPPORT;

// Math derivation lives in runtime-viewport-zoom.js — single source of truth.
window.TT_BEAMER_RUNTIME_VIEWPORT_ZOOM.init({
  state,
  stage,
  roomOverlay,
  boardZoomStatus,
  boardPanStatus,
  polygonHandleSizeInput,
  polygonHandleSizeValue,
  triggerFeedback,
  BOARD_ZOOM_DEFAULT,
  BOARD_ZOOM_SCALE_MIN,
  BOARD_ZOOM_SCALE_MAX,
  getBoards: () => BOARDS,
  getBoard: (boardId) => getBoard(boardId),
  getActivePolygonRoomId: (boardId) => getActivePolygonRoomId(boardId),
  getRoomPoints: (room, boardId) => getRoomPoints(room, boardId),
  getRawRoomCenter: (room, boardId) => getRawRoomCenter(room, boardId),
  getCurrentPolygonHandleScale: () => getCurrentPolygonHandleScale(),
  getCachedStageGeometry: () => getCachedStageGeometry(),
  getTouchGestureActive: () => touchGestureActive,
});
const {
  clampBoardZoomScale,
  normalizeBoardZoomProfile,
  getStagePanBounds,
  clampPanToBounds,
  computePanForZoomFocus,
  createDefaultBoardZoomByBoard,
  getBoardZoom,
  setBoardZoom,
  getRoomCenterForZoom,
  syncStageZoomTransform,
  syncBoardZoomStatus,
  syncBoardZoomPanel,
  syncPolygonHandleSizePanel,
  updateCurrentBoardZoom,
  scheduleZoomUpdate,
  fitZoomToActiveSpecialRoom,
  canStartPanModeFromEvent,
  isPanArbitrating,
  setPanCursorState,
  startPanMode,
  endPanMode,
  applyZoomScaleAroundClientPoint,
} = window.TT_BEAMER_RUNTIME_VIEWPORT_ZOOM;

window.TT_BEAMER_RUNTIME_WIRE_STAGE_GESTURE_BINDERS.wireStageGestureBinders({
  state,
  liveSync,
  stage,
  roomOverlay,
  outputRole,
  OUTPUT_ROLE_FINAL,
  getBoardZoom: (boardId) => getBoardZoom(boardId),
  applyZoomScaleAroundClientPoint: (scale, x, y, label) => applyZoomScaleAroundClientPoint(scale, x, y, label),
  clampBoardZoomScale: (scale) => clampBoardZoomScale(scale),
  canStartPanModeFromEvent: (event) => canStartPanModeFromEvent(event),
  startPanMode: (event, trigger) => startPanMode(event, trigger),
  endPanMode: (event, opts) => endPanMode(event, opts),
  setPanCursorState: () => setPanCursorState(),
  refreshStageGeometryCache: () => refreshStageGeometryCache(),
  scheduleNextLiveSnapshotPoll: (delay) => scheduleNextLiveSnapshotPoll(delay),
  setTouchGestureActive: (v) => { touchGestureActive = v; },
  finishShipPolygonVertexDrag: (event, opts) => finishShipPolygonVertexDrag(event, opts),
  finishPolygonAreaDrag: (event, opts) => finishPolygonAreaDrag(event, opts),
  finishPolygonVertexDrag: (event, opts) => finishPolygonVertexDrag(event, opts),
  beginShipPolygonVertexDrag: (event, index) => beginShipPolygonVertexDrag(event, index),
  beginPolygonVertexDrag: (event, roomId, index) => beginPolygonVertexDrag(event, roomId, index),
  beginPendingPolygonAreaDrag: (event, roomId) => beginPendingPolygonAreaDrag(event, roomId),
  setActivePolygonRoomId: (boardId, roomId) => setActivePolygonRoomId(boardId, roomId),
  syncPolygonRoomSelection: (roomId) => syncPolygonRoomSelection(roomId),
  syncPolygonVertexSelect: (roomId) => syncPolygonVertexSelect(roomId),
  syncPolygonEdgeSelect: (roomId) => syncPolygonEdgeSelect(roomId),
  syncPolygonEditorPanel: () => syncPolygonEditorPanel(),
  syncRoomPanelFromSelection: (opts) => syncRoomPanelFromSelection(opts),
  renderRoomOverlay: () => renderRoomOverlay(),
});

function deleteSelectedPolygonVertex() {
  if (isPanArbitrating()) {
    triggerFeedback.textContent = "Status: Pan active - polygon edit paused";
    return false;
  }
  if (!areRoomVerticesEditable()) {
    triggerFeedback.textContent = "Status: Room vertices hidden - polygon edit paused";
    return false;
  }
  const roomId = getActivePolygonRoomId(state.boardId);
  if (!roomId) {
    return false;
  }
  const points = getRoomPolygonPoints(state.boardId, roomId);
  if (points.length <= 3) {
    triggerFeedback.textContent = "Status: Polygon requires at least 3 vertices";
    return false;
  }
  pushUndoState("Delete vertex");
  const index = Math.max(0, Math.min(points.length - 1, state.polygonEditor.selectedVertexIndex));
  points.splice(index, 1);
  setRoomPolygonPoints(state.boardId, roomId, points);
  const persisted = persistBoardProfiles();
  state.polygonEditor.selectedVertexIndex = Math.max(0, Math.min(index, points.length - 1));
  state.polygonEditor.selectedEdgeIndex = state.polygonEditor.selectedVertexIndex;
  state.polygonEditor.vertexSelectionActive = true;
  syncPolygonEditorPanel();
  renderRoomOverlay();
  triggerFeedback.textContent = persisted
    ? "Status: Polygon vertex deleted"
    : "Status: Polygon vertex deleted (persistence failed)";
  return persisted;
}


window.TT_BEAMER_RUNTIME_WIRE_POLYGON_EDITOR_BINDERS.wirePolygonEditorBinders({
  state,
  polygonHandleSizeInput,
  boardZoomFitButton,
  boardZoomResetButton,
  polygonRoomSelect,
  showRoomVerticesInput,
  showRoomNamesInput,
  polygonHandleOpacityInput,
  polygonHandleOpacityValue,
  showPlayAreaVerticesInput,
  polygonVertexSelect,
  polygonEdgeSelect,
  polygonInsertVertexButton,
  polygonDeleteVertexButton,
  polygonResetRoomButton,
  polygonFocusRoomButton,
  playAreaSelect,
  playAreaNameInput,
  playAreaCreateButton,
  playAreaDeleteButton,
  shipPolygonVertexSelect,
  shipPolygonEdgeSelect,
  shipPolygonInsertVertexButton,
  shipPolygonDeleteVertexButton,
  shipPolygonResetButton,
  SHIP_POLYGON_DEFAULT,
  BOARD_ZOOM_DEFAULT,
  triggerFeedback,
  clampPolygonHandleScale: (v) => clampPolygonHandleScale(v),
  normalizePolygonPoint: (p) => normalizePolygonPoint(p),
  normalizeShipPolygon: (points) => normalizeShipPolygon(points),
  getDefaultShipPolygonForBoard: (boardId) => getDefaultShipPolygonForBoard(boardId),
  normalizePlayAreaId: (id, idx) => normalizePlayAreaId(id, idx),
  syncPolygonHandleSizePanel: () => syncPolygonHandleSizePanel(),
  syncPolygonEditorStatus: () => syncPolygonEditorStatus(),
  syncShipPolygonEditorStatus: () => syncShipPolygonEditorStatus(),
  syncPolygonEditorPanel: () => syncPolygonEditorPanel(),
  syncShipPolygonEditorPanel: () => syncShipPolygonEditorPanel(),
  syncRoomPanelFromSelection: (opts) => syncRoomPanelFromSelection(opts),
  syncPolygonEdgeSelect: (roomId) => syncPolygonEdgeSelect(roomId),
  syncShipPolygonEdgeSelect: () => syncShipPolygonEdgeSelect(),
  renderRoomOverlay: () => renderRoomOverlay(),
  endPanMode: (e, o) => endPanMode(e, o),
  fitZoomToActiveSpecialRoom: (selection) => fitZoomToActiveSpecialRoom(selection),
  setPanCursorState: () => setPanCursorState(),
  updateCurrentBoardZoom: (zoom, reason) => updateCurrentBoardZoom(zoom, reason),
  getBoardZoom: (boardId) => getBoardZoom(boardId),
  getRoomCenterForZoom: (boardId, roomId) => getRoomCenterForZoom(boardId, roomId),
  computePanForZoomFocus: (scale, center) => computePanForZoomFocus(scale, center),
  syncPolygonRoomSelection: (roomId) => syncPolygonRoomSelection(roomId),
  areRoomVerticesEditable: () => areRoomVerticesEditable(),
  arePlayAreaVerticesEditable: () => arePlayAreaVerticesEditable(),
  finishPolygonVertexDrag: (e, o) => finishPolygonVertexDrag(e, o),
  finishPolygonAreaDrag: (e, o) => finishPolygonAreaDrag(e, o),
  finishShipPolygonVertexDrag: (e, o) => finishShipPolygonVertexDrag(e, o),
  getActivePolygonRoomId: (boardId) => getActivePolygonRoomId(boardId),
  isPanArbitrating: () => isPanArbitrating(),
  resolvePolygonEditingRoomId: (boardId) => resolvePolygonEditingRoomId(boardId),
  getRoomPolygonPoints: (boardId, roomId) => getRoomPolygonPoints(boardId, roomId),
  setRoomPolygonPoints: (boardId, roomId, points) => setRoomPolygonPoints(boardId, roomId, points),
  getShipPolygonPoints: (boardId) => getShipPolygonPoints(boardId),
  setShipPolygonPoints: (boardId, points) => setShipPolygonPoints(boardId, points),
  persistBoardProfiles: () => persistBoardProfiles(),
  captureCleanBaseline: () => captureCleanBaseline(),
  getDefaultRoomPolygon: (boardId, roomId) => getDefaultRoomPolygon(boardId, roomId),
  setSelectedPlayAreaId: (boardId, id) => setSelectedPlayAreaId(boardId, id),
  getPlayAreas: (boardId) => getPlayAreas(boardId),
  getSelectedPlayAreaId: (boardId) => getSelectedPlayAreaId(boardId),
  getSelectedPlayArea: (boardId) => getSelectedPlayArea(boardId),
  setPlayAreas: (boardId, areas, opts) => setPlayAreas(boardId, areas, opts),
  deleteSelectedPolygonVertex: () => deleteSelectedPolygonVertex(),
  pushUndoState: (desc) => pushUndoState(desc),
});

window.TT_BEAMER_RUNTIME_WIRE_FX_PANEL_BINDERS.wireFxPanelBinders({
  state,
  roomAnimationSettingsCreateButton,
  roomAnimationSettingsSelect,
  roomAnimationSettingsDeleteButton,
  roomAnimationSettingsNameInput,
  roomAnimationRenameInput,
  roomAnimationRenameButton,
  insideIconPicker,
  outsideIconPicker,
  roomIconPicker,
  roomAssetTypeInput,
  roomAssetRefInput,
  roomResourceSelect,
  roomApplyChangesButton,
  roomDefOpacityInput,
  roomDefOpacityValue,
  roomDefIntensityInput,
  roomDefIntensityValue,
  roomDefSpeedInput,
  roomDefSpeedValue,
  roomDefSoundVolumeInput,
  roomDefSoundVolumeValue,
  roomBreaksSolidColorInput,
  roomBreaksSolidColorLabel,
  insideAnimationCreateButton,
  insideAnimationNameInput,
  insideAnimationRenameInput,
  insideAnimationRenameButton,
  insideAnimationSelect,
  insideIntensityInput,
  insideIntensityValue,
  insideSpeedInput,
  insideSpeedValue,
  insideAssetTypeInput,
  insideAssetRefInput,
  insideLoopUntilStopInput,
  insideApplyChangesButton,
  outsideEnabledInput,
  outsideAnimationCreateButton,
  outsideAnimationNameInput,
  outsideAnimationRenameInput,
  outsideAnimationRenameButton,
  outsideAnimationSelect,
  outsideIntensityInput,
  outsideIntensityValue,
  outsideSpeedInput,
  outsideSpeedValue,
  outsideModeInput,
  outsideDirectionInput,
  outsideAssetTypeInput,
  outsideAssetRefInput,
  outsideApplyChangesButton,
  outsideAnimationDeleteButton,
  setOutsideEditingAnimationId,
  getOutsideEditingAnimationId,
  triggerFeedback,
  roomEditorDraftByBoard,
  insideEditorDraftByBoard,
  outputRole,
  OUTPUT_ROLE_CONTROL,
  getRoomFxProfile,
  setRoomFxProfile,
  getInsideFxProfile,
  setInsideFxProfile,
  getOutsideFxProfile,
  setOutsideFxProfile,
  updateOutsideFxProfile,
  createRoomAnimationDefinition,
  createInsideAnimationDefinition,
  createOutsideAnimationDefinition,
  normalizeRoomAnimationId,
  normalizeInsideAnimationId,
  normalizeOutsideAnimationId,
  normalizeRoomAssetType,
  normalizeInsideAssetType,
  normalizeRoomAssetRefForType,
  normalizeInsideAssetRefForType,
  normalizeOutsideMode: (v) => normalizeOutsideMode(v),
  normalizeOutsideDirection: (v) => normalizeOutsideDirection(v),
  normalizeRoomFxProfile,
  clampOutsideIntensity: (v) => clampOutsideIntensity(v),
  clampOutsideSpeed: (v) => clampOutsideSpeed(v),
  clampRoomOpacity: (v) => clampRoomOpacity(v),
  clampRoomIntensity: (v) => clampRoomIntensity(v),
  clampRoomSpeed: (v) => clampRoomSpeed(v),
  setRoomEditorDraft,
  setInsideEditorDraft,
  setOutsideEditorDraft,
  collectRoomEditorDraftFromInputs,
  collectInsideEditorDraftFromInputs,
  collectOutsideEditorDraftFromInputs,
  buildInsideProfileWithSelectedAnimationPatch,
  buildOutsideProfileWithSelectedAnimationPatch,
  syncRoomFxPanel,
  syncInsideFxPanel,
  syncOutsideFxPanel,
  syncRoomResourcePicker,
  syncInsideResourcePicker,
  syncOutsideDraftVisibilityFromInputs,
  syncOutsideRuntimeMirror,
  syncRoomPanelFromSelection: (opts) => syncRoomPanelFromSelection(opts),
  persistBoardProfiles: () => persistBoardProfiles(),
  renderRunningAnimationsList: () => renderRunningAnimationsList(),
  refreshGlobalButtons: () => refreshGlobalButtons(),
  emitLiveMutation: (type, payload) => emitLiveMutation(type, payload),
  emitOutsideFxMutation: (boardId, reason) => emitOutsideFxMutation(boardId, reason),
});

window.TT_BEAMER_RUNTIME_WIRE_OVERLAY_WINDOW_BINDERS.wireOverlayWindowBinders({
  state,
  liveSync,
  roomOverlay,
  triggerFeedback,
  dashboardGlobalPlaySoundInput,
  outputRole,
  OUTPUT_ROLE_CONTROL,
  GLOBAL_ONE_SHOT_DURATION_SEC,
  arePlayAreaVerticesEditable: () => arePlayAreaVerticesEditable(),
  areRoomVerticesEditable: () => areRoomVerticesEditable(),
  getShipPolygonPoints: (boardId) => getShipPolygonPoints(boardId),
  setShipPolygonPoints: (boardId, points) => setShipPolygonPoints(boardId, points),
  getNormalizedOverlayPoint: (event) => getNormalizedOverlayPoint(event),
  clampDisplayNormalizedCoordinate: (v) => clampDisplayNormalizedCoordinate(v),
  applyIncrementalShipDrag: (refs, points) => applyIncrementalShipDrag(refs, points),
  applyIncrementalRoomDrag: (refs, points) => applyIncrementalRoomDrag(refs, points),
  syncShipPolygonEditorStatus: () => syncShipPolygonEditorStatus(),
  syncPolygonEditorStatus: () => syncPolygonEditorStatus(),
  maybePromotePendingPolygonAreaDrag: (event) => maybePromotePendingPolygonAreaDrag(event),
  clampRoomAbsoluteCoordinate: (v) => clampRoomAbsoluteCoordinate(v),
  setRoomPolygonPoints: (boardId, roomId, points) => setRoomPolygonPoints(boardId, roomId, points),
  getRoomPolygonPoints: (boardId, roomId) => getRoomPolygonPoints(boardId, roomId),
  getBoard: (boardId) => getBoard(boardId),
  getRoomPoints: (room, boardId) => getRoomPoints(room, boardId),
  projectDisplayNormalizedToRoomRaw: (x, y, room, boardId) => projectDisplayNormalizedToRoomRaw(x, y, room, boardId),
  finishShipPolygonVertexDrag: (event, opts) => finishShipPolygonVertexDrag(event, opts),
  finishPolygonAreaDrag: (event, opts) => finishPolygonAreaDrag(event, opts),
  finishPolygonVertexDrag: (event, opts) => finishPolygonVertexDrag(event, opts),
  preserveRoomSelectionAfterPointerLifecycle: () => preserveRoomSelectionAfterPointerLifecycle(),
  clearPendingPolygonAreaDragSession: () => clearPendingPolygonAreaDragSession(),
  canStartPanModeFromEvent: (event) => canStartPanModeFromEvent(event),
  startPanMode: (event, trigger) => startPanMode(event, trigger),
  endPanMode: (event, opts) => endPanMode(event, opts),
  isPanArbitrating: () => isPanArbitrating(),
  scheduleZoomUpdate: (update) => scheduleZoomUpdate(update),
  setPanCursorState: () => setPanCursorState(),
  clearSelectedRoomSelection: (reason) => clearSelectedRoomSelection(reason),
  isTypingShortcutTarget: (target) => isTypingShortcutTarget(target),
  isPlayAreaShortcutContext: (target) => isPlayAreaShortcutContext(target),
  copySelectedRoomToClipboard: () => copySelectedRoomToClipboard(),
  pasteRoomFromClipboard: () => pasteRoomFromClipboard(),
  deleteSelectedPolygonVertex: () => deleteSelectedPolygonVertex(),
  deleteSelectedRoom: () => deleteSelectedRoom(),
  getActivePolygonRoomId: (boardId) => getActivePolygonRoomId(boardId),
  polygonUndo: () => polygonUndo(),
  polygonRedo: () => polygonRedo(),
  resetClearAllGuard: () => resetClearAllGuard(),
  clearAllQuickModeInflight: () => clearAllQuickModeInflight(),
  scheduleNextLiveSnapshotPoll: (delay) => scheduleNextLiveSnapshotPoll(delay),
  scheduleStageViewportLifecycle: (reason) => scheduleStageViewportLifecycle(reason),
  syncDashboardZoneVisibility: () => syncDashboardZoneVisibility(),
  syncMobileStickyOffsets: () => syncMobileStickyOffsets(),
  runOrientationStateRegression: () => runOrientationStateRegression(),
  runNavigationStateRegression: () => runNavigationStateRegression(),
  runMobileProjectionVisibilityGuard: (opts) => runMobileProjectionVisibilityGuard(opts),
  validateViewNavigationVisibility: (opts) => validateViewNavigationVisibility(opts),
  shouldSuppressRapidTap: (key) => shouldSuppressRapidTap(key),
  recordTriggerIntent: () => recordTriggerIntent(),
  setDashboardZone: (zone) => setDashboardZone(zone),
  upsertGlobalAnimation: (type, duration, opts) => upsertGlobalAnimation(type, duration, opts),
});

window.TT_BEAMER_RUNTIME_WIRE_ROOM_AUDIO_BINDERS.wireRoomAudioBinders({
  state,
  triggerFeedback,
  globalDefaultsStatus,
  dashboardGlobalPlaySoundInput,
  dashboardTransformOptions,
  dashboardRotationDegInput,
  dashboardRotationDegValue,
  dashboardStretchToPolygonInput,
  dashboardWidthScaleInput,
  dashboardWidthScaleValue,
  dashboardHeightScaleInput,
  dashboardHeightScaleValue,
  dashboardOffsetXScaleInput,
  dashboardOffsetXScaleValue,
  dashboardOffsetYScaleInput,
  dashboardOffsetYScaleValue,
  stopAllButton,
  roomCreateButton,
  roomDeleteButton,
  clusterSelect,
  clusterCreateButton,
  clusterSaveButton,
  clusterDeleteButton,
  roomRenameInput,
  roomAnimationSelect,
  roomTargetSelect,
  roomOpacityInput,
  roomOpacityValue,
  roomIntensityInput,
  roomIntensityValue,
  roomSpeedInput,
  roomSpeedValue,
  roomSoundVolumeInput,
  roomSoundVolumeValue,
  roomDurationInput,
  roomStaggerStartInput,
  roomStaggerOffsetInput,
  audioEnabledInput,
  audioVolumeInput,
  audioVolumeValue,
  animationSpeedInput,
  startRoomAnimationButton,
  mobileStartRoomButton,
  alignModeToggleInput,
  alignModeButton,
  exportGlobalDefaultsButton,
  diagnosticOverlayToggle,
  diagnosticOverlayStatus,
  // Server-side Rendering settings refs for initServerRenderingPanel.
  ssrEncoderSelect,
  ssrDetectedEncodersBadge,
  ssrBitratePresetRadios,                          // Phase 50 (follow-up: slider→radio)
  ssrBitrateSlider, ssrBitrateValue, ssrBitrateWarning,
  ssrResolutionPreferenceRadios,
  ssrFpsTargetRadios,
  ssrStreamFpsCapRadios,
  // Phase 50 (2026-05-24): codec + content-hint operator levers.
  ssrCodecSelect,
  ssrContentHintSelect,
  ssrVp9BitrateCapSelect,
  ssrJitterBufferSelect,
  ssrServerRenderingStatus,
  // Phase 31 Plan 05: live-sync emit so the SSR settings panel can send
  // serverRendering-update mutations directly through the existing
  // pipeline (Plan-04 validate→apply→persist→broadcast).
  emitLiveMutation: (type, payload) => emitLiveMutation(type, payload),
  setDiagnosticOverlay: (enabled) => setDiagnosticOverlay(enabled),
  syncDiagnosticOverlayPanel: () => syncDiagnosticOverlayPanel(),
  armClearAllGuard: () => armClearAllGuard(),
  resetClearAllGuard: () => resetClearAllGuard(),
  setDashboardZone: (zone) => setDashboardZone(zone),
  executeClearAll: () => executeClearAll(),
  createRoomFromSettings: () => createRoomFromSettings(),
  deleteSelectedRoom: () => deleteSelectedRoom(),
  syncClusterManagementPanel: () => syncClusterManagementPanel(),
  createClusterFromSettings: () => createClusterFromSettings(),
  updateClusterFromSettings: () => updateClusterFromSettings(),
  deleteSelectedClusterFromSettings: () => deleteSelectedClusterFromSettings(),
  renameSelectedRoom: (name) => renameSelectedRoom(name),
  getRoomFxProfile: (boardId) => getRoomFxProfile(boardId),
  getRoomAnimationDefinitionById: (id, boardId) => getRoomAnimationDefinitionById(id, boardId),
  normalizeRoomAssetType: (v) => normalizeRoomAssetType(v),
  warmGifAssetPath: (path, opts) => warmGifAssetPath(path, opts),
  parseRoomTargetValue: (value) => parseRoomTargetValue(value),
  syncRoomTargetSelect: () => syncRoomTargetSelect(),
  getSelectedRoom: () => getSelectedRoom(),
  syncRoomPanelFromSelection: (opts) => syncRoomPanelFromSelection(opts),
  clampRoomOpacity: (v) => clampRoomOpacity(v),
  clampRoomIntensity: (v) => clampRoomIntensity(v),
  clampRoomSpeed: (v) => clampRoomSpeed(v),
  clampRoomSoundVolume: (v) => clampRoomSoundVolume(v),
  clampRoomDurationSec: (v) => clampRoomDurationSec(v),
  clampClusterStaggerOffsetMs: (v) => clampClusterStaggerOffsetMs(v),
  clampAnimationSpeed: (v) => clampAnimationSpeed(v),
  clampAudioVolumePercent: (v) => clampAudioVolumePercent(v),
  scheduleRoomDraftSync: (reason, delay) => scheduleRoomDraftSync(reason, delay),
  syncRoomStaggerOffsetControl: () => syncRoomStaggerOffsetControl(),
  stopAnimationSound: (id) => stopAnimationSound(id),
  stopAllAudioVoices: () => stopAllAudioVoices(),
  playSoundForAnimation: (animation) => playSoundForAnimation(animation),
  syncAudioGain: () => syncAudioGain(),
  enforceAudioLifecycleGuard: () => enforceAudioLifecycleGuard(),
  syncAudioStatus: () => syncAudioStatus(),
  persistRuntimeSoundSettingsChange: (msg) => persistRuntimeSoundSettingsChange(msg),
  syncAnimationSpeedPanel: () => syncAnimationSpeedPanel(),
  shouldSuppressRapidTap: (key) => shouldSuppressRapidTap(key),
  recordTriggerIntent: () => recordTriggerIntent(),
  startRoomAnimationFromDraft() {
    const { editTargetId, targetType, targetId } = state.roomDraft;
    if (!editTargetId && targetType === "room" &&
        getBoard()?.rooms?.find(room => room.id === targetId)?.meta?.projectionObject) {
      handleQuickModeRoomTap(targetId, "toggle");
    } else {
      startRoomAnimationFromDraft();
    }
  },
  setAlignMode: (enabled, opts) => setAlignMode(enabled, opts),
  downloadGlobalDefaultsFallback: () => downloadGlobalDefaultsFallback(),
  getGlobalDefaultsApiFacade: () => getGlobalDefaultsApiFacade(),
  applyLocalConfigToServer: () => applyLocalConfigToServer(),
  discardLocalConfigAndReloadFromServer: () => discardLocalConfigAndReloadFromServer(),
  refreshApplyDiscardButtonsUi: () => refreshApplyDiscardButtonsUi(),
  percentile: (samples, p) => percentile(samples, p),
  getMp4TierDefaults: (tier) => getMp4TierDefaults(tier),
  roomFrozenCheckbox,
  roomColorPicker,
  roomColorPickerLabel,
  setRoomFrozen: (boardId, roomId, frozen) => setRoomFrozen(boardId, roomId, frozen),
  syncSelectedRoomStateForBoard: (boardId) => syncSelectedRoomStateForBoard(boardId),
  persistBoardProfiles: () => persistBoardProfiles(),
  renderRoomOverlay: () => renderRoomOverlay(),
  pushUndoState: (desc) => pushUndoState(desc),
});

const resizeObserver = new ResizeObserver((entries) => {
  void entries;
  scheduleStageViewportLifecycle("resize-observer");
  onProjectionWindowResize();
});

resizeObserver.observe(stage);
if (projectionArea) {
  resizeObserver.observe(projectionArea);
}
bindDevicePixelRatioWatcher();
scheduleStageViewportLifecycle("startup-bind");

if (window.TT_BEAMER_RUNTIME_SLIDER_TOUCH_GUARD) {
  window.TT_BEAMER_RUNTIME_SLIDER_TOUCH_GUARD.init();
}

window.TT_BEAMER_RUNTIME_BOOTSTRAP.init(
  window.TT_BEAMER_RUNTIME_ORCHESTRATION_CTX_BUILDER.buildBootstrapCtx({
    state,
    liveSync,
    logBootstrap,
    triggerFeedback,
    globalDefaultsStatus,
    apiDiagnoseStatus,
    animationSpeedInput,
    roomAnimationSelect,
    roomOpacityInput,
    roomOpacityValue,
    roomIntensityValue,
    roomSpeedValue,
    roomSoundVolumeValue,
    roomDurationInput,
    audioEnabledInput,
    audioVolumeInput,
    audioVolumeValue,
    getBoards: () => BOARDS,
    switchBoard,
    clampRoomOpacity,
    clampRoomSpeed,
    clampRoomSoundVolume,
    clampAnimationSpeed,
    syncRoomDraftActionButton,
    syncAudioGain,
    enforceAudioLifecycleGuard,
    syncAudioStatus,
    syncAnimationSpeedPanel,
    syncHitareaCalibrationPanel,
    syncRoomGeometryPanel,
    syncPolygonEditorPanel,
    syncShipPolygonEditorPanel,
    syncRoomFxPanel,
    syncOutsideFxPanel,
    syncAlignModePanel,
    syncAlignModeDirtyDashboardState,
    syncBoardZoomPanel,
    syncDashboardZoneVisibility,
    syncDiagnosticOverlayPanel,
    loadExternalBoardZones,
    loadOutsideResourceAssets,
    syncBoardSelectOptions,
    createDefaultHitareaCalibrationMap,
    createDefaultRoomGeometryByBoard,
    createDefaultPlayAreasByBoard,
    createDefaultSelectedPlayAreaIdByBoard,
    createDefaultInsideFxByBoard,
    createDefaultRoomFxByBoard,
    createDefaultOutsideFxByBoard,
    createDefaultBoardZoomByBoard,
    getShipPolygonPoints,
    normalizeQuickMode,
    fetchGlobalDefaultsPayload,
    loadBoardProfiles,
    captureCleanBaseline,
    buildResolveSnapshot,
    formatResolveSnapshot,
    renderServerUnreachableOverlay,
    restoreSettingsSubtabPreference,
    syncQuickModePanel,
    syncMobileStickyOffsets,
    applyOutputRoleViewContract,
    loadProjectionCornersFromConfig,
    applyProjectionTransform,
    connectLiveSyncSocket,
    scheduleNextLiveSnapshotPoll,
    warmEventSoundAssets,
    warmRoomGifAssets,
    prewarmBoardOutsideMp4Asset,
    setActiveView,
    setPanCursorState,
    runViewVisibilityRegression,
    runLayoutScrollRegression,
    runStartupDefaultsGuardRegression,
    runZoomPanEditRegression,
    runPanPointerCaptureRegression,
    runOrientationStateRegression,
    runNavigationStateRegression,
    runMobileProjectionVisibilityGuard,
    runOutsideIsolationRegression,
    runShipClipRegression,
    renderRunningAnimationsList,
    refreshGlobalButtons,
    getLiveTraceSnapshot,
    draw,
    createAnimation,
    playSoundForAnimation,
    emitLiveMutation,
    buildAnimationSnapshotForLiveSync,
  })
);
const {
  syncRuntimePanelsFromState,
  initializeApplication,
} = window.TT_BEAMER_RUNTIME_BOOTSTRAP;

void window.TT_BEAMER_BOOT_COMPOSITION.runApplicationBootstrap({
  initializer: initializeApplication,
  onError: (error) => {
    triggerFeedback.textContent = "Status: Bootstrap failed (see console diagnostics)";
    logBootstrap.error("init_fail", {
      event: "init-fail",
      error: String(error?.message || error),
    });
    // Phase 50 (2026-05-24): dismiss the loading overlay when
    // bootstrap throws so the user sees the underlying UI (or the
    // server-unreachable overlay if that path was taken) instead of
    // a stuck spinner. Without this, a thrown bootstrap left the
    // loading screen visible until the 12s safety timer fired —
    // which itself only runs if _registerLoadingOverlaySafety()
    // executed before the throw.
    try {
      const overlay = document.getElementById("loading-overlay");
      if (overlay && !overlay.classList.contains("is-hidden")) {
        overlay.classList.add("is-hidden");
        overlay.addEventListener(
          "transitionend",
          () => overlay.remove(),
          { once: true },
        );
      }
    } catch { /* never let cleanup throw */ }
  },
});
