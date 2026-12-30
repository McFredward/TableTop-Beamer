// Dashboard controls, Settings provider/auth UI, interactive HUD positioning, and
// camera Trigger Pad / Card Scanner loop for the optional Nemesis AI Xeno Player module.

import xenoHud, { getCardScannerSubRect } from "./runtime-xeno-hud.js";
import {
  DEFAULT_XENO_AI_HUD_LAYOUT,
  DEFAULT_XENO_VOICE_PROFILE,
  XENO_VOICE_MODELS,
  XENO_VOICE_PROFILES,
  computeDefaultXenoHudLayoutForMapping,
  computeMovedXenoHudLayout,
  computeResizedXenoHudLayout,
  getXenoTriggerWellSubRect,
} from "./domain/xeno-ai.js";
import { isXenoAiSupportedBoard } from "./domain/xeno-ai-topology.js";
import {
  buildAnnotatedBoardJpeg,
  buildCameraProjectionHomographies,
  buildCardScannerCropJpeg,
  buildOccupiedRoomsCloseUpJpeg,
  createTriggerPadDetector,
  detectCyanCalibrationQuad,
  detectObjectInCameraQuad,
  detectOffBoardPlayerBoardCrops,
  expandOrientedQuad,
  findOffBoardInterestRegions,
  hudRenderedSubRectCorners,
  hudSubRectCorners,
  isCameraSpotPopulated,
  mapProjectorRectToCamera,
  sampleCameraPatchFromBitmap,
  sampleFullCameraRgbGrid,
  selectCloseUpRoomIds,
  shiftCameraQuad,
  summarizeBoardDetections,
} from "./xeno-trigger-observer.js";
import { readBitmap } from "../../../src/app/runtime/calibration/calibration-images.js";
import { isClassicNemesisBoard } from "../../../src/app/runtime/vision/game-observer.js";
import { readBoardObjects, readCameraBitmap, registerCameraBoard } from "../../../src/app/runtime/vision/camera-board-readings.js";
import { playProcessedXenoVoice } from "./output-xeno-audio.js";

async function apiJson(url, body = undefined) {
  const res = await fetch(url, {
    cache: "no-store",
    ...(body !== undefined && {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

const PLAYSTYLE_DETAILS = Object.freeze([
  {
    value: "tactical",
    label: "Tactical (Disciplined pressure)",
    name: "Tactical",
    description: "Competitive, fair-minded strategy: contests objectives and spreads multi-sector pressure across the map without single-player spawn tunneling, keeps balanced pass discipline, and favors high-pressure wounds/crises over early instant-Kill swings when scanning cards.",
  },
  {
    value: "ruthless",
    label: "Ruthless (Maximize crew elimination)",
    name: "Ruthless",
    description: "Unforgiving tournament play: focus-fires the most wounded or isolated character, hard-blocks escape & objective choke points, passes strictly to keep killer combos, retreats/heals wounded Aliens, and always picks the single deadliest Attack or Event card during card scans.",
  },
  {
    value: "cinematic",
    label: "Cinematic Horror",
    name: "Cinematic Horror",
    description: "Atmospheric sci-fi thriller pacing: spreads dread across all players, stalks through dark corridors, breaks doors and cuts power over cold early passing, prefers terrifying Slime/Contamination/Transformation effects early on, and escalates lethally toward the climax.",
  },
]);

function getPlaystyleInfo(value) {
  return PLAYSTYLE_DETAILS.find(p => p.value === value) || PLAYSTYLE_DETAILS[0];
}

const isFinalOutput =
  window.TT_BEAMER_RUNTIME_ENV?.resolveOutputRoleFromLocation?.() === "final-output" ||
  /^\/(output|ssr)(\/|$)/.test(location.pathname);

function ensureXenoDom() {
  if (typeof document === "undefined" || !document.body) return;

  if (!document.getElementById("ttb-addon-nemesis-css")) {
    const link = document.createElement("link");
    link.id = "ttb-addon-nemesis-css";
    link.rel = "stylesheet";
    link.href = "/extensions/nemesis/addon-style.css";
    document.head?.append(link);
  }

  // 1. Audio subgroup inside #dashboard-audio-tools
  const audioTools = document.getElementById("dashboard-audio-tools");
  if (audioTools && !document.getElementById("xeno-audio-tools-group")) {
    const grp = document.createElement("div");
    grp.id = "xeno-audio-tools-group";
    grp.className = "dashboard-audio-subgroup";
    grp.setAttribute("role", "group");
    grp.setAttribute("aria-labelledby", "xeno-audio-tools-heading");
    grp.hidden = true;
    grp.innerHTML = `
      <div class="dashboard-audio-subgroup-head">
        <span id="xeno-audio-tools-heading" class="dashboard-audio-subgroup-title">AI Intruder Player</span>
        <span id="xeno-audio-tools-state" class="dashboard-audio-subgroup-state" data-active="false">AI off</span>
      </div>
      <button id="xeno-sfx-switch" class="dashboard-switch" type="button" role="switch"
        aria-checked="true" title="AI Intruder Player turn sound effects (bio-scanner, shrieks, footsteps, door breach)" hidden>
        <span class="dashboard-switch-label">Sound effects <span id="xeno-sfx-indicator" aria-hidden="true">On</span></span>
        <span class="dashboard-switch-track" aria-hidden="true"></span>
      </button>
      <button id="xeno-voice-switch" class="dashboard-switch" type="button" role="switch"
        aria-checked="false" hidden>
        <span class="dashboard-switch-label">Voice <span id="xeno-voice-indicator" aria-hidden="true">Off</span></span>
        <span class="dashboard-switch-track" aria-hidden="true"></span>
      </button>
      <label id="xeno-voice-profile-row" class="speech-language-control xeno-voice-profile-control" hidden>
        Voice style
        <select id="xeno-voice-profile-select" aria-label="AI Intruder Player voice style">
          <option value="abyss">Abyss (Deep Male)</option>
          <option value="whisper">Hive Whisper</option>
          <option value="apex">Apex (Hunter)</option>
          <option value="mother">Brood Mother (Female)</option>
          <option value="clinical">Ship Log (Clear)</option>
        </select>
      </label>
    `;
    audioTools.append(grp);
  }

  // 2. Dashboard Xeno AI panel inside .dashboard-tools
  const dashTools = document.querySelector(".dashboard-tools");
  if (dashTools && !document.getElementById("xeno-ai-dashboard-panel")) {
    const panel = document.createElement("div");
    panel.id = "xeno-ai-dashboard-panel";
    panel.className = "xeno-ai-dashboard-panel";
    panel.hidden = true;
    panel.innerHTML = `
      <button id="xeno-ai-switch" class="dashboard-switch" type="button" role="switch" aria-checked="false">
        <span class="dashboard-switch-label">AI Intruder Player <span id="xeno-ai-indicator" aria-hidden="true">Off</span></span>
        <span class="dashboard-switch-track" aria-hidden="true"></span>
      </button>
      <div id="xeno-ai-dashboard-body" class="xeno-ai-dashboard-body" hidden>
        <div class="xeno-dash-status-row">
          <span id="xeno-ai-phase-pill" class="xeno-phase-pill" data-phase="standby">Standby</span>
          <span id="xeno-ai-status-line" class="xeno-status-hint" aria-live="polite"></span>
        </div>
        <div id="xeno-ai-stats" class="xeno-kpi-grid" aria-label="Intruder deck telemetry">
          <div class="xeno-kpi-tile"><span class="xeno-kpi-label">Round</span><strong class="xeno-kpi-value" data-xeno-kpi="round">R1</strong></div>
          <div class="xeno-kpi-tile"><span class="xeno-kpi-label">Hand</span><strong class="xeno-kpi-value" data-xeno-kpi="hand">0/4</strong></div>
          <div class="xeno-kpi-tile"><span class="xeno-kpi-label">Deck</span><strong class="xeno-kpi-value" data-xeno-kpi="deck">10</strong></div>
          <div class="xeno-kpi-tile"><span class="xeno-kpi-label">Discard</span><strong class="xeno-kpi-value" data-xeno-kpi="discard">0</strong></div>
        </div>
        <div id="xeno-ai-pad-bar" class="xeno-pad-bar" data-pad-state="manual">
          <canvas id="xeno-ai-pad-preview" class="xeno-pad-preview" width="48" height="48" title="Live Trigger Pad camera ROI" hidden></canvas>
          <span class="xeno-pad-dot" aria-hidden="true"></span>
          <span id="xeno-ai-pad-label" class="xeno-pad-label">Trigger Pad · Manual</span>
          <button type="button" class="xeno-pad-cal-btn" data-xeno-action="recalibrate-pad" title="Re-zero empty Trigger Pad camera baseline">Zero Pad</button>
        </div>
        <div id="xeno-ai-directive" class="xeno-ai-directive" hidden></div>
        <div id="xeno-ai-card-scan-box" class="xeno-ai-card-scan-box" hidden>
          <div class="xeno-scan-head">Physical Card Scanner</div>
          <div id="xeno-ai-scan-warning" class="xeno-scan-warning" hidden></div>
          <button type="button" class="rd-btn rd-btn-primary xeno-primary-cta" data-xeno-action="scan-cards">Scan Cards</button>
          <div class="xeno-manual-scan-picker"></div>
        </div>
        <div class="xeno-primary-action-row">
          <button id="xeno-ai-primary-btn" type="button" class="rd-btn rd-btn-primary xeno-primary-cta" data-xeno-action="trigger-turn">Trigger Intruder Turn</button>
        </div>
        <div class="xeno-ai-undo-row" role="group" aria-label="Turn history">
          <button id="xeno-ai-undo-btn" type="button" class="rd-btn rd-btn-ghost xeno-util-btn" data-xeno-action="undo-step" disabled title="Undo last Intruder step">↩ Undo</button>
          <button id="xeno-ai-redo-btn" type="button" class="rd-btn rd-btn-ghost xeno-util-btn" data-xeno-action="redo-step" disabled title="Redo undone Intruder step">↪ Redo</button>
        </div>
        <div class="xeno-ai-utility-grid">
          <button type="button" class="rd-btn rd-btn-ghost xeno-util-btn" data-xeno-action="open-ai-settings">AI Settings</button>
          <button type="button" class="rd-btn rd-btn-ghost xeno-util-btn is-danger" data-xeno-action="new-match">New Match</button>
        </div>
        <button id="xeno-ai-thoughts-toggle" type="button" class="rd-btn rd-btn-ghost xeno-thoughts-toggle-btn"
          aria-pressed="false" aria-controls="xeno-ai-thoughts-panel">
          <span id="xeno-ai-thoughts-toggle-label">Show AI Thoughts</span>
          <span id="xeno-ai-thoughts-count" class="xeno-thoughts-count" hidden>0</span>
        </button>
        <section id="xeno-ai-thoughts-panel" class="xeno-thoughts-panel" aria-label="AI Intruder thoughts" hidden>
          <div class="xeno-thoughts-toolbar">
            <div class="xeno-thoughts-scope" role="group" aria-label="Thought log scope">
              <button id="xeno-ai-thoughts-scope-match" type="button" class="xeno-thoughts-chip is-active" data-thoughts-scope="match">This Match</button>
              <button id="xeno-ai-thoughts-scope-all" type="button" class="xeno-thoughts-chip" data-thoughts-scope="all">All Logs</button>
            </div>
            <button id="xeno-ai-thoughts-refresh" type="button" class="xeno-thoughts-refresh-btn" title="Refresh thoughts">Refresh</button>
          </div>
          <div id="xeno-ai-thoughts-list" class="xeno-thoughts-list" aria-live="polite"></div>
        </section>
        <details id="xeno-ai-chat-details" class="xeno-chat-details">
          <summary class="xeno-chat-summary">
            <span>Chat with Intruder</span>
            <span id="xeno-ai-chat-badge" class="xeno-chat-badge" hidden>Question</span>
          </summary>
          <div id="xeno-ai-chat-messages" class="xeno-chat-messages" aria-live="polite"></div>
          <form id="xeno-ai-chat-form" class="xeno-chat-form">
            <textarea id="xeno-ai-chat-input" class="xeno-chat-textarea" rows="3"
              placeholder="Correct an Intruder, report a character death, or write a longer note with line breaks…"></textarea>
            <div class="xeno-chat-composer-bar">
              <span class="xeno-chat-hint">Enter = new line · Ctrl+Enter to send</span>
              <button id="xeno-ai-chat-send" type="submit" class="rd-btn rd-btn-primary xeno-chat-send">Send</button>
            </div>
          </form>
        </details>
        <details id="xeno-ai-debug-details" class="xeno-ai-debug-details">
          <summary>GM Debug</summary>
          <div id="xeno-ai-thought-feed" class="xeno-thought-feed"></div>
          <pre id="xeno-ai-debug-output" class="xeno-ai-debug-output"></pre>
        </details>
      </div>
    `;
    dashTools.append(panel);
  }

  // 3. Setup, Session & Voice Install dialogs
  if (!document.getElementById("xeno-ai-setup-dialog")) {
    const dlg = document.createElement("dialog");
    dlg.id = "xeno-ai-setup-dialog";
    dlg.className = "camera-preview xeno-ai-setup-dialog";
    dlg.setAttribute("aria-labelledby", "xeno-ai-setup-dialog-title");
    dlg.innerHTML = `
      <header class="camera-preview-header">
        <h2 id="xeno-ai-setup-dialog-title">AI Intruder Player Not Set Up Yet</h2>
      </header>
      <p class="xeno-ai-setup-dialog-text">
        The <strong>AI Intruder Player</strong> controls the Intruders in Nemesis &amp; Lockdown using an AI model that reads your board camera and plans tactical moves.
      </p>
      <p class="xeno-ai-setup-dialog-sub">
        To turn it on, TT-Beamer needs one-time access via your existing AI subscription (Google Antigravity, Claude Code, or OpenAI Codex) or your own API key. The setup wizard handles everything step by step.
      </p>
      <div class="app-update-actions">
        <button id="xeno-ai-setup-close" class="rd-btn rd-btn-ghost" type="button">Close</button>
        <button id="xeno-ai-setup-goto" class="rd-btn rd-btn-primary" type="button">Open AI Setup →</button>
      </div>
    `;
    document.body.append(dlg);
  }

  if (!document.getElementById("xeno-ai-session-dialog")) {
    const dlg = document.createElement("dialog");
    dlg.id = "xeno-ai-session-dialog";
    dlg.className = "camera-preview xeno-setup-dialog xeno-session-dialog";
    dlg.setAttribute("aria-labelledby", "xeno-ai-session-dialog-title");
    dlg.innerHTML = `
      <header class="camera-preview-header">
        <h2 id="xeno-ai-session-dialog-title">Resume Saved Intruder Session?</h2>
      </header>
      <p class="xeno-ai-setup-dialog-text">
        Saved AI Intruder Player sessions were found for this board. Pick a session to continue where you left off, or start a fresh match.
      </p>
      <div id="xeno-ai-session-list" class="xeno-session-list"></div>
      <div class="app-update-actions">
        <button id="xeno-ai-session-cancel" class="rd-btn rd-btn-ghost" type="button">Cancel</button>
        <button id="xeno-ai-session-new" class="rd-btn rd-btn-primary" type="button">Start New Session</button>
      </div>
    `;
    document.body.append(dlg);
  }

  if (!document.getElementById("xeno-voice-install-dialog")) {
    const dlg = document.createElement("dialog");
    dlg.id = "xeno-voice-install-dialog";
    dlg.className = "camera-preview xeno-setup-dialog xeno-voice-install-dialog";
    dlg.setAttribute("aria-labelledby", "xeno-voice-install-title");
    dlg.innerHTML = `
      <header class="camera-preview-header">
        <h2 id="xeno-voice-install-title">Set Up AI Voice</h2>
      </header>
      <ol id="xeno-voice-install-steps" class="xeno-wizard-steps ai-install-steps" aria-label="Setup steps">
        <li class="xeno-wizard-step is-current" data-install-step="1">1. Ready</li>
        <li class="xeno-wizard-step" data-install-step="2">2. Installing</li>
        <li class="xeno-wizard-step" data-install-step="3">3. Done</li>
      </ol>
      <p id="xeno-voice-install-desc" class="xeno-ai-setup-dialog-text"></p>
      <ul id="xeno-voice-install-checklist" class="ai-wizard-checklist"></ul>
      <div id="xeno-voice-install-progress-box" class="xeno-voice-install-progress-box" hidden>
        <div class="xeno-install-progress-head">
          <span id="xeno-voice-install-stage">Preparing automatic setup…</span>
          <strong id="xeno-voice-install-pct">0%</strong>
        </div>
        <div class="xeno-voice-progress">
          <div id="xeno-voice-install-fill" class="xeno-voice-progress-fill" style="width: 0%"></div>
        </div>
      </div>
      <div id="xeno-voice-install-done" class="ai-wizard-done-box" hidden>
        <span class="ai-wizard-done-icon" aria-hidden="true">✓</span>
        <span><strong>All set!</strong> Your AI voice is installed and ready.</span>
      </div>
      <p id="xeno-voice-install-error" class="xeno-verify-status is-error" hidden></p>
      <div class="app-update-actions">
        <button id="xeno-voice-install-cancel" class="rd-btn rd-btn-ghost" type="button">Cancel</button>
        <button id="xeno-voice-install-confirm" class="rd-btn rd-btn-primary" type="button">Start automatic setup</button>
      </div>
    `;
    document.body.append(dlg);
  }
}

if (!isFinalOutput) {
  ensureXenoDom();
  const dashSection = document.getElementById("xeno-ai-dashboard-panel");
  const toggleBtn = document.getElementById("xeno-ai-switch");
  const toggleIndicator = document.getElementById("xeno-ai-indicator");
  const dashBody = document.getElementById("xeno-ai-dashboard-body");
  const dashPhasePill = document.getElementById("xeno-ai-phase-pill");
  const dashStatus = document.getElementById("xeno-ai-status-line");
  const dashDirective = document.getElementById("xeno-ai-directive");
  const dashStats = document.getElementById("xeno-ai-stats");
  const dashPadBar = document.getElementById("xeno-ai-pad-bar");
  const dashPadLabel = document.getElementById("xeno-ai-pad-label");
  const dashPadPreview = document.getElementById("xeno-ai-pad-preview");
  const dashPadPreviewCtx = dashPadPreview?.getContext?.("2d") || null;
  let dashPadPreviewImg = null;
  let lastPadObs = null;
  const dashPrimaryBtn = document.getElementById("xeno-ai-primary-btn");
  const dashScanBox = document.getElementById("xeno-ai-card-scan-box");
  const dashScanWarning = document.getElementById("xeno-ai-scan-warning");
  const dashChatDetails = document.getElementById("xeno-ai-chat-details");
  const dashChatBadge = document.getElementById("xeno-ai-chat-badge");
  const dashChatMessages = document.getElementById("xeno-ai-chat-messages");
  const dashChatForm = document.getElementById("xeno-ai-chat-form");
  const dashChatInput = document.getElementById("xeno-ai-chat-input");
  const dashChatSend = document.getElementById("xeno-ai-chat-send");
  const dashUndoBtn = document.getElementById("xeno-ai-undo-btn");
  const dashRedoBtn = document.getElementById("xeno-ai-redo-btn");
  const dashThoughtsToggle = document.getElementById("xeno-ai-thoughts-toggle");
  const dashThoughtsToggleLabel = document.getElementById("xeno-ai-thoughts-toggle-label");
  const dashThoughtsCount = document.getElementById("xeno-ai-thoughts-count");
  const dashThoughtsPanel = document.getElementById("xeno-ai-thoughts-panel");
  const dashThoughtsList = document.getElementById("xeno-ai-thoughts-list");
  const dashThoughtsScopeMatch = document.getElementById("xeno-ai-thoughts-scope-match");
  const dashThoughtsScopeAll = document.getElementById("xeno-ai-thoughts-scope-all");
  const dashThoughtsRefresh = document.getElementById("xeno-ai-thoughts-refresh");
  const dashThoughtFeed = document.getElementById("xeno-ai-thought-feed");
  const dashDebugPre = document.getElementById("xeno-ai-debug-output");
  const dashDebugDetails = document.getElementById("xeno-ai-debug-details");
  const aiSettingsPage = document.getElementById("ai-settings-page");
  let settingsHost = document.getElementById("xeno-ai-settings-host");
  let setupBanner = document.getElementById("xeno-ai-setup-banner");
  const setupDialog = document.getElementById("xeno-ai-setup-dialog");
  const setupDialogCloseBtn = document.getElementById("xeno-ai-setup-close");
  const setupDialogGotoBtn = document.getElementById("xeno-ai-setup-goto");
  const sessionDialog = document.getElementById("xeno-ai-session-dialog");
  const sessionListEl = document.getElementById("xeno-ai-session-list");
  const sessionCancelBtn = document.getElementById("xeno-ai-session-cancel");
  const sessionNewBtn = document.getElementById("xeno-ai-session-new");
  const voiceInstallDialog = document.getElementById("xeno-voice-install-dialog");
  const voiceInstallTitle = document.getElementById("xeno-voice-install-title");
  const voiceInstallDesc = document.getElementById("xeno-voice-install-desc");
  const voiceInstallChecklist = document.getElementById("xeno-voice-install-checklist");
  const voiceInstallDone = document.getElementById("xeno-voice-install-done");
  const voiceInstallProgressBox = document.getElementById("xeno-voice-install-progress-box");
  const voiceInstallStage = document.getElementById("xeno-voice-install-stage");
  const voiceInstallPct = document.getElementById("xeno-voice-install-pct");
  const voiceInstallFill = document.getElementById("xeno-voice-install-fill");
  const voiceInstallError = document.getElementById("xeno-voice-install-error");
  const voiceInstallCancelBtn = document.getElementById("xeno-voice-install-cancel");
  const voiceInstallConfirmBtn = document.getElementById("xeno-voice-install-confirm");
  const xenoAudioToolsGroup = document.getElementById("xeno-audio-tools-group");
  const xenoAudioToolsState = document.getElementById("xeno-audio-tools-state");
  const xenoSfxSwitch = document.getElementById("xeno-sfx-switch");
  const xenoSfxIndicator = document.getElementById("xeno-sfx-indicator");
  const xenoVoiceSwitch = document.getElementById("xeno-voice-switch");
  const xenoVoiceIndicator = document.getElementById("xeno-voice-indicator");
  const xenoVoiceProfileRow = document.getElementById("xeno-voice-profile-row");
  const xenoVoiceProfileSelect = document.getElementById("xeno-voice-profile-select");

  let latestSnapshot = null;
  let rulesBoardId = null;
  let rulesBoardSnapshot = null;
  let rulesBoardLoading = false;
  let rulesBoardFailedId = null;
  let rulesBoardError = "";
  let liveCameraConnected = null;
  let liveCameraStatus = null; // { status, frozen, healing, detail } | null
  let localAuditionCtx = null;
  let activeAuditionHandle = null;
  let testingAudioBusy = false;
  let voiceInstallPollTimer = null;
  let voiceInstallCtx = null; // { modelId, previousModelId, selectEl, mode, installing }
  let cardCatalog = null;
  let cardCatalogBoardId = null;
  let positioningActive = false;
  let hudInteractState = null; // { overlay, box, label, layout, dragging, clamped, lastPreviewAt, previewTimer }
  let busyAction = false;
  let activeActionKind = null; // "turn" | "scan" | null
  let activeActionCancelled = false;
  let undoCancelInFlight = false;
  let pendingActivation = false;
  let pendingActivationBoardId = null;
  let xenoProviderSlot = null;

  function isAiPageOpen() {
    return Boolean(window.TT_BEAMER_AI_SETTINGS_VIEW?.isOpen?.());
  }

  function getSharedProviderData() {
    return window.TT_BEAMER_AI_ACCESS?.getProviderData?.() || null;
  }
  let detector = createTriggerPadDetector({
    calibrationFrames: 4,
    threshold: 0.32,
    clearStableMs: 1500,
    minOccupyFrames: 2,
    minClearFrames: 3,
    requireRedMarker: true,
  });
  let prevPadOccupied = false;
  let prevTriggerZoneKey = null;
  let prevHudLayoutKey = null;
  let prevMatchBoardId = null;
  let lastTriggerFrameId = null;
  let holdClearUntilMs = 0;
  let holdPlaceUntilMs = 0;
  let suppressNextClearOnPlayKey = null;
  let lastObservedMatchPhase = null;
  let lastObservedScanStatus = null;
  let lockedPadRoi = null; // { boardId, layoutKey, camCorners, offset, peakCyan }
  let padAutoLock = null;  // { phase: "pending_dark"|"wait_lit"|"wait_dark_clear", boardId, layoutKey, clearServerPad, startedAt, sentAt, darkPatch, searchCorners, geoCorners }
  let prevCameraStreaming = false;
  let autoLockAttemptedKey = null;
  let pendingChatState = null; // { id, text, stage: "capturing"|"thinking", sentAt }
  let chatErrorNotice = null;  // { id, text } | null
  let thoughtsPanelOpen = false;
  let thoughtsScope = "match"; // "match" | "all"
  let lastThoughtsRenderKey = "";
  let thoughtsFetchInFlight = false;

  function renderTriggerPadOfflinePreview(camStatus) {
    if (!dashPadPreview || !dashPadPreviewCtx) return;
    dashPadPreview.hidden = false;
    dashPadPreviewCtx.save();
    dashPadPreviewCtx.fillStyle = camStatus?.healing ? "#2b1d08" : "#2d0b10";
    dashPadPreviewCtx.fillRect(0, 0, 48, 48);
    dashPadPreviewCtx.strokeStyle = camStatus?.healing ? "#f59e0b" : "#ef4444";
    dashPadPreviewCtx.lineWidth = 2;
    dashPadPreviewCtx.strokeRect(1, 1, 46, 46);
    // Diagonal slash icon so a frozen/lost camera is unmistakably NEVER mistaken for a live crop!
    dashPadPreviewCtx.beginPath();
    dashPadPreviewCtx.moveTo(8, 8);
    dashPadPreviewCtx.lineTo(40, 40);
    dashPadPreviewCtx.moveTo(40, 8);
    dashPadPreviewCtx.lineTo(8, 40);
    dashPadPreviewCtx.strokeStyle = camStatus?.healing ? "rgba(245, 158, 11, 0.7)" : "rgba(239, 68, 68, 0.78)";
    dashPadPreviewCtx.lineWidth = 2.5;
    dashPadPreviewCtx.stroke();
    dashPadPreviewCtx.restore();
    dashPadPreview.title = camStatus?.healing
      ? "Board camera recovering on Pi…"
      : camStatus?.frozen
        ? "Board camera frozen — automatic recovery running…"
        : "Board camera offline — waiting for live stream…";
  }

  function formatOfflineCameraLabel(camStatus) {
    if (camStatus?.healing) return "Camera recovering on Pi…";
    if (camStatus?.frozen || camStatus?.status === "frozen") return "Camera FROZEN — auto-recovery running…";
    if (camStatus?.detail) return `Camera offline · ${camStatus.detail}`;
    return "Camera offline — stream interrupted!";
  }

  function renderTriggerPadPreview(patch, obs) {
    if (!dashPadPreview || !dashPadPreviewCtx || !patch || patch.length !== 48 * 48 * 3) return;
    dashPadPreview.hidden = false;
    if (!dashPadPreviewImg) {
      dashPadPreviewImg = dashPadPreviewCtx.createImageData(48, 48);
    }
    const dst = dashPadPreviewImg.data;
    for (let i = 0, s = 0, d = 0; i < 48 * 48; i++, s += 3, d += 4) {
      dst[d] = patch[s];
      dst[d + 1] = patch[s + 1];
      dst[d + 2] = patch[s + 2];
      dst[d + 3] = 255;
    }
    dashPadPreviewCtx.putImageData(dashPadPreviewImg, 0, 0);
    // Draw active interior red-marker ROI frame (matches 10% borderMargin = 5px on 48x48)
    const margin = 5;
    dashPadPreviewCtx.save();
    dashPadPreviewCtx.strokeStyle = obs?.calibrating
      ? "rgba(56, 189, 248, 0.9)"
      : obs?.state === "occupied"
        ? "rgba(245, 158, 11, 0.95)"
        : "rgba(16, 185, 129, 0.85)";
    dashPadPreviewCtx.lineWidth = 1;
    dashPadPreviewCtx.strokeRect(margin + 0.5, margin + 0.5, 48 - margin * 2 - 1, 48 - margin * 2 - 1);
    dashPadPreviewCtx.restore();
    const redPx = Math.max(0, Math.round(Number(obs?.redPixels) || 0));
    const scorePct = Math.round(Math.min(1, Number(obs?.score) || 0) * 100);
    const maskedPx = Math.max(0, Math.round(Number(obs?.maskedPixels) || 0));
    const lockedSuffix = lockedPadRoi ? " · ROI locked" : "";
    dashPadPreview.title = `Live Trigger Pad ROI${lockedSuffix} · Red ${redPx}px · Score ${scorePct}%${maskedPx > 0 ? ` · Masked ${maskedPx}px` : ""}`;
  }

  function computeHudLayoutKey(layout) {
    if (!layout || typeof layout !== "object") return null;
    const r = v => Math.round((Number(v) || 0) * 10000);
    const tp = layout.triggerPad ?? {};
    return JSON.stringify([
      r(layout.x),
      r(layout.y),
      r(layout.width),
      r(layout.height),
      r(layout.rotationDeg),
      r(tp.x),
      r(tp.y),
      r(tp.width),
      r(tp.height),
    ]);
  }

  function sendPadBeaconState(boardId, calibrating, { clearState = false } = {}) {
    if (!boardId || !latestSnapshot?.enabled) return;
    void apiJson("/api/xeno-ai/trigger-pad", {
      boardId,
      pad: "turn",
      state: clearState ? "empty" : (prevPadOccupied ? "occupied" : "empty"),
      score: 0,
      cameraConnected: true,
      detectedKind: null,
      padCalibrating: Boolean(calibrating),
      heartbeat: true,
    }).then(res => {
      if (res?.snapshot) xenoHud.applySnapshot(res.snapshot);
    }).catch(() => {});
  }

  function cancelPadAutoLock({ clearBeacon = true } = {}) {
    const had = Boolean(padAutoLock);
    const boardId = padAutoLock?.boardId || latestSnapshot?.match?.boardId;
    padAutoLock = null;
    if (clearBeacon && (had || latestSnapshot?.match?.triggerPad?.calibrating)) {
      sendPadBeaconState(boardId, false, { clearState: false });
    }
  }

  function schedulePadCalibration({
    delayMs = 1400,
    clearServerPad = true,
    autoLock = true,
    forceSurfaceRefresh = false,
  } = {}) {
    const nowMs = Date.now();
    const boardId = latestSnapshot?.match?.boardId || null;
    const layoutKey = computeHudLayoutKey(xenoHud.getActiveHudLayout());
    lockedPadRoi = null;
    autoLockAttemptedKey = null;
    if (forceSurfaceRefresh) {
      cachedSurface = null;
      cachedSurfaceBoardId = null;
      lastSurfaceAttemptAt = 0;
      cachedRegistration = null;
      lastRegistrationAttemptAt = 0;
    }
    detector.resetBaseline({ settleDelayMs: delayMs, nowMs });
    prevPadOccupied = false;
    lastTriggerFrameId = null;
    lastPadObs = null;

    const cameraPadEnabled = latestSnapshot?.config?.triggerZone?.cameraEnabled !== false;
    const canAutoLock = Boolean(autoLock && boardId && latestSnapshot?.enabled && cameraPadEnabled);
    if (canAutoLock) {
      // Wait cleanly in `pending_dark` until a live streaming camera frame is actually present —
      // never expire before Pi Output finishes connecting, and capture the unlit reference frame
      // FIRST before projecting the white auto-lock beacon!
      padAutoLock = {
        phase: "pending_dark",
        boardId,
        layoutKey,
        clearServerPad: Boolean(clearServerPad),
        startedAt: 0,
        sentAt: 0,
        darkPatch: null,
        searchCorners: null,
        geoCorners: null,
      };
      if (dashPadBar && dashPadLabel) {
        dashPadBar.dataset.padState = "calibrating";
        dashPadLabel.textContent = "Auto-aligning Trigger Pad ROI…";
      }
      if (clearServerPad) {
        sendPadBeaconState(boardId, false, { clearState: true });
      }
      return;
    }

    padAutoLock = null;
    if (dashPadBar && dashPadLabel && latestSnapshot?.enabled) {
      dashPadBar.dataset.padState = "calibrating";
      dashPadLabel.textContent = "Learning empty pad surface…";
    }
    if (clearServerPad && boardId && latestSnapshot?.enabled) {
      sendPadBeaconState(boardId, false, { clearState: true });
    }
  }
  let cachedBoardsList = null;
  let cachedRegistration = null; // { boardId, board, registration, width, height }
  let lastRegistrationAttemptAt = 0;
  let cachedSurface = null;
  let cachedSurfaceBoardId = null;
  let lastSurfaceAttemptAt = 0;
  let padCameraAnnouncedBoardId = null;
  let lastPadHeartbeatAt = 0;

  function isDashboardViewActive() {
    if (isAiPageOpen()) return false;
    const cp = document.getElementById("control-panel");
    const activeView = cp?.dataset?.activeView;
    if (activeView && activeView !== "dashboard") return false;
    const alignBtn = document.getElementById("align-mode-button");
    if (alignBtn?.getAttribute("aria-pressed") === "true") return false;
    return true;
  }

  function getInstalledNemesisBoards() {
    const fromCatalog = Array.isArray(cachedBoardsList)
      ? cachedBoardsList.filter(b => b && isXenoAiSupportedBoard(b.id))
      : [];
    if (fromCatalog.length > 0) {
      return fromCatalog.map(b => ({ id: b.id, name: b.name || b.id }));
    }
    const cfgBoards = window.TT_BEAMER_CONFIG?.BOARDS;
    if (Array.isArray(cfgBoards)) {
      const filtered = cfgBoards.filter(b => b && isXenoAiSupportedBoard(b.id));
      if (filtered.length > 0) {
        return filtered.map(b => ({ id: b.id, name: b.name || b.id }));
      }
    }
    return [
      { id: "nemesis-board-a", name: "Nemesis — Board A" },
      { id: "nemesis-board-b", name: "Nemesis — Board B" },
      { id: "nemesis-lockdown-a", name: "Nemesis: Lockdown — Board A" },
      { id: "nemesis-lockdown-b", name: "Nemesis: Lockdown — Board B" },
    ];
  }

  function getEffectiveRulesBoardId() {
    if (rulesBoardId && isXenoAiSupportedBoard(rulesBoardId)) return rulesBoardId;
    const activeId = latestSnapshot?.boardId || getSelectedBoardId();
    if (latestSnapshot?.supported && isXenoAiSupportedBoard(activeId)) {
      return activeId;
    }
    return getInstalledNemesisBoards()[0]?.id || "nemesis-board-a";
  }

  function getEffectiveRulesSnapshot() {
    const bid = getEffectiveRulesBoardId();
    const activeId = latestSnapshot?.boardId || getSelectedBoardId();
    if (latestSnapshot?.supported && activeId === bid) return latestSnapshot;
    const cachedId = rulesBoardSnapshot?.boardId || rulesBoardId;
    if (rulesBoardSnapshot?.supported && cachedId === bid) return rulesBoardSnapshot;
    return null;
  }

  async function ensureRulesBoardSnapshot(preferredBoardId = null, { force = false } = {}) {
    await ensureBoardsCatalog().catch(() => null);
    const boards = getInstalledNemesisBoards();
    const activeId = latestSnapshot?.boardId || getSelectedBoardId();
    let targetId = preferredBoardId && isXenoAiSupportedBoard(preferredBoardId)
      ? preferredBoardId
      : (rulesBoardId && isXenoAiSupportedBoard(rulesBoardId)
        ? rulesBoardId
        : (latestSnapshot?.supported && isXenoAiSupportedBoard(activeId)
          ? activeId
          : (boards[0]?.id || "nemesis-board-a")));
    rulesBoardId = targetId;

    if (!force && latestSnapshot?.supported && activeId === targetId) {
      rulesBoardSnapshot = { ...latestSnapshot, boardId: targetId };
      if (isAiPageOpen() && !voiceInstallDialog?.open) renderSettingsPanel();
      return rulesBoardSnapshot;
    }
    if (!force && rulesBoardSnapshot?.supported && (rulesBoardSnapshot.boardId || rulesBoardId) === targetId) {
      if (isAiPageOpen() && !voiceInstallDialog?.open) renderSettingsPanel();
      return rulesBoardSnapshot;
    }

    rulesBoardLoading = true;
    rulesBoardError = "";
    try {
      const snap = await apiJson(`/api/xeno-ai/state?boardId=${encodeURIComponent(targetId)}`);
      if (rulesBoardId === targetId) {
        if (snap?.supported) {
          rulesBoardSnapshot = { ...snap, boardId: snap.boardId || targetId };
          rulesBoardFailedId = null;
        } else {
          rulesBoardSnapshot = null;
          rulesBoardFailedId = targetId;
          rulesBoardError = "Rules configuration is unavailable for this board.";
        }
      }
      return rulesBoardSnapshot;
    } catch (err) {
      if (rulesBoardId === targetId) {
        rulesBoardFailedId = targetId;
        rulesBoardError = err?.message || "Could not load Nemesis & Lockdown rules.";
      }
      return null;
    } finally {
      rulesBoardLoading = false;
      if (isAiPageOpen() && !voiceInstallDialog?.open) renderSettingsPanel();
    }
  }

  function renderTopbarStatus() {
    window.TT_BEAMER_AI_ACCESS?.renderTopbarStatus?.();
  }

  function buildXenoReadyCta(card) {
    if (!latestSnapshot?.supported || (latestSnapshot.enabled && !pendingActivation)) return;
    const ctaBtn = document.createElement("button");
    ctaBtn.type = "button";
    ctaBtn.className = "rd-btn rd-btn-primary xeno-wizard-activate-btn";
    ctaBtn.dataset.xenoSetupActivate = "1";
    const camOk = isCameraReady();
    ctaBtn.disabled = !camOk;
    ctaBtn.textContent = camOk
      ? "Activate AI Intruder Player & Open Dashboard"
      : "Connect a Board Camera to Activate AI Intruder Player";
    if (!camOk) ctaBtn.title = "Connect a board camera in Dashboard → Camera first.";
    ctaBtn.addEventListener("click", returnToDashboardAndActivate);
    card.append(ctaBtn);
  }

  function mountXenoProviderSlot() {
    if (!xenoProviderSlot || !xenoProviderSlot.isConnected) return;
    window.TT_BEAMER_AI_ACCESS?.mountProviderSetup?.(xenoProviderSlot, {
      renderReadyCta: buildXenoReadyCta,
      onStatusChanged: () => {
        renderSetupBanner();
      },
    });
  }

  window.TT_BEAMER_AI_ACCESS?.setTopbarExtraRenderer?.((host, { ready }) => {
    const activeMod = window.TT_BEAMER_AI_STUDIO_SETTINGS?.getActiveAiModule?.();
    if (activeMod === "xeno" && ready && latestSnapshot?.supported && (!latestSnapshot.enabled || pendingActivation)) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "rd-btn rd-btn-primary ai-topbar-activate";
      btn.textContent = "Activate & Dashboard";
      const camOk = isCameraReady();
      btn.disabled = !camOk;
      if (!camOk) btn.title = "Connect a board camera first to activate the AI Intruder Player.";
      btn.addEventListener("click", returnToDashboardAndActivate);
      host.append(btn);
    }
  });

  window.TT_BEAMER_XENO_AI = {
    mountSettingsPanel({ bannerEl, settingsHostEl } = {}) {
      setupBanner = bannerEl || null;
      settingsHost = settingsHostEl || null;
      renderSetupBanner();
      renderSettingsPanel();
      void ensureRulesBoardSnapshot();
      void refreshVoiceStatus();
      void refreshCameraStatus();
      return () => {
        if (xenoProviderSlot) {
          window.TT_BEAMER_AI_ACCESS?.restoreDefaultSlot?.();
          xenoProviderSlot = null;
        }
        if (setupBanner === bannerEl) setupBanner = null;
        if (settingsHost === settingsHostEl) settingsHost = null;
      };
    },
  };

  function showSetupRequiredPopup(boardId = null) {
    pendingActivation = true;
    pendingActivationBoardId = boardId || latestSnapshot?.match?.boardId || null;
    if (setupDialog) {
      if (typeof setupDialog.showModal === "function" && !setupDialog.open) {
        setupDialog.showModal();
      } else {
        setupDialog.setAttribute("open", "");
      }
      setupDialogGotoBtn?.focus?.();
    } else {
      openAiSettingsWizard({ fromActivation: true, boardId });
    }
  }

  function openAiSettingsWizard({ fromActivation = false, boardId = null, startStep = 1 } = {}) {
    if (fromActivation) {
      pendingActivation = true;
      pendingActivationBoardId = boardId || latestSnapshot?.match?.boardId || null;
    }
    const openSettingsBtn = document.getElementById("open-settings-view");
    const aiSubtabBtn = document.getElementById("settings-subtab-ai");
    openSettingsBtn?.click();
    aiSubtabBtn?.click();
    window.TT_BEAMER_AI_SETTINGS_VIEW?.open?.({ fromDashboard: fromActivation, moduleId: "xeno", startStep });
    window.TT_BEAMER_AI_STUDIO_SETTINGS?.setActiveAiModule?.("xeno");
  }

  function returnToDashboardAndActivate() {
    window.TT_BEAMER_AI_ACCESS?.stopPolling?.();
    const targetBoard = pendingActivationBoardId || getSelectedBoardId();
    pendingActivation = false;
    pendingActivationBoardId = null;
    renderSetupBanner();
    void runAction(async () => {
      const snap = await apiJson("/api/xeno-ai/enable", {
        ...(targetBoard && { boardId: targetBoard }),
        enabled: true,
      });
      xenoHud.applySnapshot(snap);
      schedulePadCalibration({ delayMs: 1400, clearServerPad: false, autoLock: true });
      window.TT_BEAMER_AI_SETTINGS_VIEW?.close?.({ skipReturn: true });
      document.getElementById("settings-subtab-board")?.click();
      document.getElementById("open-dashboard-view")?.click();
    });
  }

  function renderSetupBanner() {
    if (!setupBanner) return;
    const pd = getSharedProviderData();
    const ready = Boolean(pd?.readiness?.ready);
    const step = window.TT_BEAMER_AI_ACCESS?.getWizardStep?.() || 1;
    if (!pendingActivation || step === 3) {
      setupBanner.hidden = true;
      setupBanner.replaceChildren();
      return;
    }
    setupBanner.hidden = false;
    setupBanner.classList.toggle("is-ready", ready);
    setupBanner.replaceChildren();

    const msg = document.createElement("div");
    if (ready) {
      const activeId = pd?.activeProvider;
      const st = pd?.statuses?.[activeId];
      msg.textContent = `AI access is ready (${st?.accountLabel || activeId}).`;
      const row = document.createElement("div");
      row.className = "xeno-auth-row";
      const activateBtn = document.createElement("button");
      activateBtn.type = "button";
      activateBtn.className = "rd-btn rd-btn-primary";
      activateBtn.dataset.xenoSetupActivate = "1";
      activateBtn.textContent = "Activate AI Intruder Player & Open Dashboard";
      activateBtn.addEventListener("click", returnToDashboardAndActivate);
      row.append(activateBtn);
      setupBanner.append(msg, row);
    } else {
      msg.textContent = "Choose your preferred AI provider below — once connected and verified, you can enable the AI Intruder Player in one click.";
      setupBanner.append(msg);
    }
  }

  // ── 1. Dashboard Rendering ──

  function isCameraReady(snap = latestSnapshot) {
    if (liveCameraConnected !== null) return liveCameraConnected;
    if (snap && typeof snap.cameraConnected === "boolean") return snap.cameraConnected;
    return false;
  }

  function getCameraStatusInfo(snap = latestSnapshot) {
    return liveCameraStatus ?? snap?.cameraStatus ?? null;
  }

  async function refreshCameraStatus() {
    try {
      const st = await fetch("/api/camera/status", { cache: "no-store" })
        .then(r => (r.ok ? r.json() : null))
        .catch(() => null);
      const next = Boolean(st?.status === "streaming" || st?.connected === true || (st?.frame?.sequence && !st?.frozen));
      const nextStatus = st ? {
        status: st.status || (next ? "streaming" : "stale"),
        frozen: Boolean(st.frozen),
        healing: Boolean(st.healing),
        detail: st.detail || null,
      } : null;
      const prev = liveCameraConnected;
      const prevKey = JSON.stringify(liveCameraStatus);
      const nextKey = JSON.stringify(nextStatus);
      liveCameraConnected = next;
      liveCameraStatus = nextStatus;
      if (latestSnapshot) {
        latestSnapshot.cameraConnected = next;
        latestSnapshot.cameraStatus = nextStatus;
      }
      if (!next && latestSnapshot?.enabled) {
        renderTriggerPadOfflinePreview(nextStatus);
      }
      if (prev !== next || prevKey !== nextKey) {
        renderDashboard();
        renderTopbarStatus();
        if (isAiPageOpen() && !voiceInstallDialog?.open) renderSettingsPanel();
      }
    } catch {}
  }

  function isSelectedVoiceModelInstalled(snap = latestSnapshot) {
    const modelId = snap?.config?.audio?.voiceModel || "";
    if (!modelId) return false;
    const vs = snap?.voiceStatus;
    if (!vs) return false;
    if (vs.models && Object.prototype.hasOwnProperty.call(vs.models, modelId)) {
      return Boolean(vs.models[modelId]?.installed);
    }
    return Boolean(vs.selectedModelReady && vs.selectedModel === modelId);
  }

  function stopVoiceInstallPoll() {
    if (voiceInstallPollTimer) {
      clearInterval(voiceInstallPollTimer);
      voiceInstallPollTimer = null;
    }
  }

  async function refreshVoiceStatus() {
    try {
      const boardId = (isAiPageOpen() ? getEffectiveRulesBoardId() : getSelectedBoardId()) || "";
      const qs = boardId ? `?boardId=${encodeURIComponent(boardId)}` : "";
      const res = await apiJson(`/api/xeno-ai/audio/status${qs}`);
      if (res?.voiceStatus) {
        if (latestSnapshot) latestSnapshot.voiceStatus = res.voiceStatus;
        if (rulesBoardSnapshot) rulesBoardSnapshot.voiceStatus = res.voiceStatus;
        syncAudioPanelSwitches();
        if (isAiPageOpen() && !voiceInstallDialog?.open) renderSettingsPanel();
      }
    } catch {}
  }

  function syncAudioPanelSwitches() {
    const supported = Boolean(latestSnapshot?.supported);
    const enabled = Boolean(latestSnapshot?.enabled);
    const visible = supported && (latestSnapshot?.showInDashboard === true || enabled);
    const audioCfg = latestSnapshot?.config?.audio ?? {};
    const sfxOn = audioCfg.soundEffects !== undefined
      ? audioCfg.soundEffects !== false
      : latestSnapshot?.config?.boardHighlights?.soundEffects !== false;
    const modelReady = isSelectedVoiceModelInstalled();
    const voiceOn = modelReady && audioCfg.voiceEnabled === true;
    const voiceProfile = audioCfg.voiceProfile || DEFAULT_XENO_VOICE_PROFILE;

    if (xenoAudioToolsGroup) {
      xenoAudioToolsGroup.hidden = !visible;
    }
    if (xenoAudioToolsState) {
      xenoAudioToolsState.textContent = enabled ? "Active" : "AI off";
      xenoAudioToolsState.dataset.active = String(enabled);
    }
    if (xenoSfxSwitch) {
      xenoSfxSwitch.hidden = !visible;
      xenoSfxSwitch.disabled = busyAction;
      xenoSfxSwitch.setAttribute("aria-checked", String(sfxOn));
      xenoSfxSwitch.classList.toggle("rd-btn-primary", sfxOn);
      xenoSfxSwitch.classList.toggle("rd-btn-ghost", !sfxOn);
      if (xenoSfxIndicator) xenoSfxIndicator.textContent = sfxOn ? "On" : "Off";
    }
    if (xenoVoiceSwitch) {
      xenoVoiceSwitch.hidden = !visible;
      xenoVoiceSwitch.disabled = busyAction || !modelReady;
      xenoVoiceSwitch.classList.toggle("is-disabled-no-model", !modelReady);
      xenoVoiceSwitch.title = modelReady
        ? "Toggle on-the-fly AI Intruder Player voice narration"
        : "Select and install a Voice Model in Settings → AI first";
      xenoVoiceSwitch.setAttribute("aria-checked", String(voiceOn));
      xenoVoiceSwitch.classList.toggle("rd-btn-primary", voiceOn);
      xenoVoiceSwitch.classList.toggle("rd-btn-ghost", !voiceOn);
      if (xenoVoiceIndicator) xenoVoiceIndicator.textContent = !modelReady ? "No model" : (voiceOn ? "On" : "Off");
    }
    if (xenoVoiceProfileRow) {
      xenoVoiceProfileRow.hidden = !visible || !voiceOn;
    }
    if (xenoVoiceProfileSelect) {
      xenoVoiceProfileSelect.disabled = busyAction || !modelReady;
      if (xenoVoiceProfileSelect.value !== voiceProfile) {
        xenoVoiceProfileSelect.value = voiceProfile;
      }
    }
  }

  async function patchXenoAudio(audioPatch, boardIdOverride = null) {
    const boardId = boardIdOverride || getSelectedBoardId();
    if (!boardId) return;
    const snap = await apiJson("/api/xeno-ai/config", {
      boardId,
      audio: audioPatch,
    });
    if (rulesBoardId === boardId) {
      rulesBoardSnapshot = snap;
    }
    if (boardId === getSelectedBoardId()) {
      xenoHud.applySnapshot(snap);
    } else if (isAiPageOpen() && !voiceInstallDialog?.open) {
      renderSettingsPanel();
    }
  }

  async function auditionVoiceClipLocally(cue) {
    if (!cue) return;
    if (activeAuditionHandle) {
      try { activeAuditionHandle.stop(); } catch {}
      activeAuditionHandle = null;
    }
    if (cue.voiceClipUrl) {
      const AudioCtx = globalThis.AudioContext ?? globalThis.webkitAudioContext;
      if (!AudioCtx) return;
      localAuditionCtx ??= new AudioCtx();
      if (localAuditionCtx.state !== "running") await localAuditionCtx.resume();
      const res = await fetch(cue.voiceClipUrl, { cache: "no-store" });
      if (!res.ok) return;
      const buf = await localAuditionCtx.decodeAudioData(await res.arrayBuffer());
      activeAuditionHandle = playProcessedXenoVoice(localAuditionCtx, buf, localAuditionCtx.destination, {
        provider: cue.voiceProvider,
        voiceProfile: cue.voiceProfile,
        volume: 0.92,
      });
      return;
    }
    if (cue.fallback === "browser-speech" && cue.spokenText && window.speechSynthesis) {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(cue.spokenText);
      utter.lang = cue.language === "en" ? "en-US" : "de-DE";
      utter.pitch = 0.62;
      utter.rate = 0.86;
      window.speechSynthesis.speak(utter);
    }
  }

  xenoSfxSwitch?.addEventListener("click", () => {
    void runAction(async () => {
      const audioCfg = latestSnapshot?.config?.audio ?? {};
      const cur = audioCfg.soundEffects !== undefined
        ? audioCfg.soundEffects !== false
        : latestSnapshot?.config?.boardHighlights?.soundEffects !== false;
      await patchXenoAudio({ soundEffects: !cur });
    });
  });

  xenoVoiceSwitch?.addEventListener("click", () => {
    if (!isSelectedVoiceModelInstalled()) return;
    void runAction(async () => {
      const audioCfg = latestSnapshot?.config?.audio ?? {};
      const cur = audioCfg.voiceEnabled === true;
      await patchXenoAudio({ voiceEnabled: !cur });
    });
  });

  xenoVoiceProfileSelect?.addEventListener("change", () => {
    const nextProfile = xenoVoiceProfileSelect.value;
    void runAction(async () => {
      await patchXenoAudio({ voiceProfile: nextProfile });
    });
  });

  function renderDashboard() {
    syncAudioPanelSwitches();
    if (!dashSection || !toggleBtn) return;
    const snap = latestSnapshot;
    const supported = Boolean(snap?.supported);
    const visibleInDash = supported && (snap?.showInDashboard === true || snap?.enabled === true);
    dashSection.hidden = !visibleInDash;
    if (!visibleInDash) {
      stopPositioningOverlay();
      return;
    }
    const enabled = Boolean(snap.enabled);
    const camReady = isCameraReady(snap);
    toggleBtn.disabled = busyAction || (!enabled && !camReady);
    toggleBtn.title = !enabled && !camReady
      ? "Connect a board camera first to enable the AI Intruder Player."
      : "";
    toggleBtn.setAttribute("aria-checked", String(enabled));
    toggleBtn.classList.toggle("rd-btn-primary", enabled);
    toggleBtn.classList.toggle("rd-btn-ghost", !enabled);
    if (toggleIndicator) toggleIndicator.textContent = enabled ? "On" : (!camReady ? "No camera" : "Off");
    if (dashBody) dashBody.hidden = !enabled;
    if (!enabled) {
      stopPositioningOverlay();
      return;
    }
    syncInteractiveHudOverlay();

    const m = snap.match;
    const markerPadEnabled = snap.config?.triggerZone?.cameraEnabled !== false;
    if (m && dashPhasePill) {
      const badgeText = {
        standby: "Standby",
        scanning: "Scanning",
        thinking: "Thinking",
        card_scan: "Card Scan",
        active_play: "Active Play",
        passed: "Passed",
        error: "Error",
      }[m.phase] || m.phase;
      dashPhasePill.dataset.phase = m.phase || "standby";
      dashPhasePill.textContent = badgeText;
    }
    if (m && dashStats) {
      const setKpi = (key, val) => {
        const el = dashStats.querySelector(`[data-xeno-kpi='${key}']`);
        if (el) el.textContent = val;
      };
      setKpi("round", `R${m.round}`);
      setKpi("hand", `${m.handCount}/${m.handLimit}`);
      setKpi("deck", `${m.deckCount}/${m.deckTotalCount ?? 10}`);
      setKpi("discard", String(m.discardCount));
    }
    if (dashPadBar) {
      dashPadBar.hidden = !markerPadEnabled;
    }
    if (m && markerPadEnabled && dashPadBar && dashPadLabel) {
      const camStatus = getCameraStatusInfo(snap);
      const liveRedPx = Number.isFinite(lastPadObs?.redPixels) ? Math.round(lastPadObs.redPixels) : null;
      const redSuffix = liveRedPx !== null ? ` · Red ${liveRedPx}px` : "";
      if (!camReady) {
        dashPadBar.dataset.padState = camStatus?.healing ? "healing" : "offline";
        dashPadLabel.textContent = formatOfflineCameraLabel(camStatus);
        renderTriggerPadOfflinePreview(camStatus);
      } else if (padAutoLock) {
        dashPadBar.dataset.padState = "calibrating";
        dashPadLabel.textContent = padAutoLock.phase === "wait_dark_clear"
          ? "Pad ROI locked · clearing beacon…"
          : padAutoLock.phase === "wait_lit"
            ? "Locking Trigger Pad pixels…"
            : "Auto-aligning Trigger Pad ROI…";
      } else if (detector.isCalibrating?.()) {
        dashPadBar.dataset.padState = "calibrating";
        dashPadLabel.textContent = lockedPadRoi
          ? "Pad ROI locked · learning empty surface…"
          : "Learning empty pad surface…";
      } else if (m.triggerPad?.cameraConnected) {
        const occupied = m.triggerPad.state === "occupied";
        dashPadBar.dataset.padState = occupied ? "occupied" : "ready";
        const scorePct = Math.round(Math.min(1, Number(m.triggerPad.score) || 0) * 100);
        const lockTag = lockedPadRoi ? " · Locked" : "";
        dashPadLabel.textContent = occupied
          ? `Marker Detected${m.triggerPad.detectedKind ? ` (${m.triggerPad.detectedKind})` : ""} · ${scorePct}%${redSuffix}`
          : `Trigger Pad Ready${lockTag} (${scorePct}%${redSuffix})`;
      } else {
        dashPadBar.dataset.padState = "manual";
        dashPadLabel.textContent = "Trigger Pad · Manual Mode";
      }
    }
    if (m && dashStatus) {
      const padOccupied = m.triggerPad?.state === "occupied";
      const hasBoardHighlights = Boolean(
        m.activePlay?.highlights?.rooms?.length || m.activePlay?.highlights?.corridors?.length,
      );
      const scanGate = m.activePlay?.cardScan?.padGate || (padOccupied ? "remove_to_scan" : "ready_to_scan");
      const removeToScan = scanGate === "remove_to_scan" || scanGate === "awaiting_clear";
      const roundDraw = m.phase === "standby" ? m.lastRoundDraw : null;
      const phaseHint = {
        standby: roundDraw
          ? (markerPadEnabled
              ? `Runde ${roundDraw.round}: +${roundDraw.drawn} Karten gezogen (${roundDraw.handCount}/${roundDraw.handLimit}) · roter Würfel für nächsten Zug`
              : `Runde ${roundDraw.round}: +${roundDraw.drawn} Karten gezogen (${roundDraw.handCount}/${roundDraw.handLimit}) · Zug unten starten`)
          : markerPadEnabled
            ? (padOccupied
                ? "Action cleared · lift red cube so pad is ready for next turn"
                : "Drop red cube on pad or trigger below")
            : "Click Trigger Intruder Turn below",
        scanning: "Laser sweeping board…",
        thinking: "Hive Mind deciding…",
        card_scan: markerPadEnabled
          ? (removeToScan
              ? "Place physical cards in scanner slots, then remove red cube to scan"
              : "Place physical cards in scanner slots, then drop red cube on pad to scan")
          : "Place physical cards in scanner slots, then click Scan Cards",
        active_play: markerPadEnabled
          ? (padOccupied
              ? "Execute on board, then remove red cube"
              : hasBoardHighlights
                ? "Execute on board, then drop red cube on pad to clear highlight"
                : "Execute on board · drop red cube when ready for next turn")
          : "Execute on board, then mark executed below",
        passed: markerPadEnabled
          ? (padOccupied
              ? "Passed · remove red cube, then drop cube for next round"
              : (m.lastPassSummary?.autoPassedEmptyHand
                  ? "Passed (0 cards left) · drop red cube on pad to start next round"
                  : "Passed · drop red cube on pad to start next round"))
          : "Passed · ready for next round",
        error: m.lastError || "AI request failed",
      }[m.phase] || m.phase;
      dashStatus.textContent = phaseHint;
    }
    if (dashDirective) {
      if (m?.activePlay?.publicDirective) {
        dashDirective.hidden = false;
        dashDirective.replaceChildren();
        const thumbRef = m.activePlay.cardScan?.status === "chosen"
          ? m.activePlay.cardScan.chosenCardImageRef
          : m.activePlay.card?.imageRef;
        if (thumbRef) {
          const img = document.createElement("img");
          img.className = "xeno-directive-thumb";
          img.src = thumbRef;
          img.alt = "";
          dashDirective.append(img);
        }
        const copy = document.createElement("div");
        copy.className = "xeno-directive-copy";
        const title = document.createElement("div");
        title.className = "xeno-directive-title";
        title.textContent = m.activePlay.cardScan?.status === "chosen"
          ? (m.activePlay.cardScan.chosenCardName || "Chosen Card")
          : m.activePlay.action === "pass"
            ? "Intruder Passes Round"
            : m.activePlay.isLarvaAttack
              ? "INFESTATION · Larva (No Attack Cards)"
              : `${(m.activePlay.mode || "action").toUpperCase()} · ${m.activePlay.card?.specialEffectName || ""}`;
        const body = document.createElement("div");
        body.className = "xeno-directive-text";
        body.textContent = m.activePlay.cardScan?.status === "chosen" && m.activePlay.cardScan.chosenCardText
          ? m.activePlay.cardScan.chosenCardText
          : m.activePlay.publicDirective;
        copy.append(title, body);
        dashDirective.append(copy);
      } else if (m?.phase === "passed") {
        dashDirective.hidden = false;
        dashDirective.replaceChildren();
        const copy = document.createElement("div");
        copy.className = "xeno-directive-copy";
        const title = document.createElement("div");
        title.className = "xeno-directive-title";
        title.textContent = "Intruder Player Passed";
        const body = document.createElement("div");
        body.className = "xeno-directive-text";
        const kept = m.lastPassSummary?.keptCount ?? m.handCount ?? 0;
        const discLen = m.lastPassSummary?.discardedCards?.length ?? 0;
        body.textContent = `Round ${m.round} complete (kept ${kept}, discarded ${discLen}). ${markerPadEnabled ? "Drop red cube on pad to start the next round." : "Start next round below."}`;
        copy.append(title, body);
        dashDirective.append(copy);
      } else if (m?.phase === "standby" && m?.lastRoundDraw) {
        const rd = m.lastRoundDraw;
        dashDirective.hidden = false;
        dashDirective.replaceChildren();
        const copy = document.createElement("div");
        copy.className = "xeno-directive-copy";
        const title = document.createElement("div");
        title.className = "xeno-directive-title";
        title.textContent = `Runde ${rd.round} · +${rd.drawn} Karten gezogen`;
        const body = document.createElement("div");
        body.className = "xeno-directive-text";
        body.textContent = `Neue Runde erkannt — Intruder AI hat ${rd.drawn} Karte(n) gezogen (Hand ${rd.handCount}/${rd.handLimit}${rd.reshuffled ? ", Deck neu gemischt" : ""}). Bereit für den nächsten Zug (noch kein Zug ausgelöst).`;
        copy.append(title, body);
        dashDirective.append(copy);
      } else {
        dashDirective.hidden = true;
        dashDirective.replaceChildren();
      }
    }

    // Context-smart primary CTA button (always highlights the single next step!)
    if (m && dashPrimaryBtn) {
      const isActivePlay = m.phase === "active_play" || (m.phase === "passed" && m.activePlay);
      const isCardScan = m.phase === "card_scan";
      const isBusyPhase = m.phase === "scanning" || m.phase === "thinking" || busyAction;
      dashPrimaryBtn.hidden = isCardScan;
      dashPrimaryBtn.classList.remove("is-execute", "is-turn");
      if (isActivePlay) {
        dashPrimaryBtn.dataset.xenoAction = "mark-executed";
        dashPrimaryBtn.textContent = "✓ Mark Action Executed";
        dashPrimaryBtn.classList.add("is-execute");
        dashPrimaryBtn.disabled = busyAction;
      } else if (m.phase === "passed") {
        dashPrimaryBtn.dataset.xenoAction = "trigger-turn";
        dashPrimaryBtn.textContent = isBusyPhase ? "Hive Mind Thinking…" : "▶ Start Next Round Turn";
        dashPrimaryBtn.classList.add("is-turn");
        dashPrimaryBtn.disabled = isBusyPhase;
      } else {
        dashPrimaryBtn.dataset.xenoAction = "trigger-turn";
        dashPrimaryBtn.textContent = isBusyPhase ? "Hive Mind Thinking…" : "▶ Trigger Intruder Turn";
        dashPrimaryBtn.classList.add("is-turn");
        dashPrimaryBtn.disabled = isBusyPhase;
      }
    }

    // Direct Undo / Redo buttons (always visible in Dashboard panel).
    // While scanning or thinking, Undo stays enabled so pressing it immediately cancels the active scan!
    const isScanningOrThinking = Boolean(
      (m && (
        m.phase === "scanning"
        || m.phase === "thinking"
        || (m.phase === "card_scan" && m.activePlay?.cardScan?.status === "scanning")
      ))
      || (busyAction && (activeActionKind === "turn" || activeActionKind === "scan"))
    );
    if (dashUndoBtn) {
      dashUndoBtn.disabled = isScanningOrThinking
        ? undoCancelInFlight
        : (busyAction || !m?.canUndo);
      dashUndoBtn.textContent = isScanningOrThinking ? "↩ Cancel Scan" : "↩ Undo";
      dashUndoBtn.title = isScanningOrThinking
        ? "Cancel the active Intruder scan / thinking"
        : "Undo last Intruder step";
    }
    if (dashRedoBtn) {
      dashRedoBtn.disabled = busyAction || isScanningOrThinking || !m?.canRedo;
    }

    // Opt-in AI Thoughts toggle button + scrollable thought viewer (enabled in Settings -> AI)
    const thoughtsAllowed = snap?.allowThoughtViewer === true;
    if (!thoughtsAllowed) {
      thoughtsPanelOpen = false;
    }
    if (dashThoughtsToggle) {
      dashThoughtsToggle.hidden = !thoughtsAllowed;
      dashThoughtsToggle.setAttribute("aria-pressed", String(thoughtsAllowed && thoughtsPanelOpen));
    }
    if (dashThoughtsToggleLabel) {
      dashThoughtsToggleLabel.textContent = thoughtsPanelOpen ? "Hide AI Thoughts" : "Show AI Thoughts";
    }
    if (dashThoughtsPanel) {
      dashThoughtsPanel.hidden = !(thoughtsAllowed && thoughtsPanelOpen);
    }
    if (dashThoughtsScopeMatch) {
      dashThoughtsScopeMatch.classList.toggle("is-active", thoughtsScope === "match");
    }
    if (dashThoughtsScopeAll) {
      dashThoughtsScopeAll.classList.toggle("is-active", thoughtsScope === "all");
    }

    // Collapsible Xeno Chat Box + Unread Question Badge + Instant Optimistic Feedback
    if (m && dashChatMessages) {
      if (dashChatBadge) {
        dashChatBadge.hidden = !m.hasUnreadQuestion;
      }
      const chatPending = Boolean(pendingChatState);
      if (dashChatSend) {
        dashChatSend.disabled = busyAction || chatPending;
        dashChatSend.textContent = chatPending
          ? (pendingChatState.stage === "capturing" ? "Sende…" : "Denkt nach…")
          : "Send";
      }
      if (dashChatInput) {
        dashChatInput.disabled = chatPending;
        if (chatPending) {
          dashChatInput.dataset.origPlaceholder ??= dashChatInput.placeholder || "";
          dashChatInput.placeholder = "Nachricht empfangen — Intruder AI analysiert…";
        } else if (dashChatInput.dataset.origPlaceholder !== undefined) {
          dashChatInput.placeholder = dashChatInput.dataset.origPlaceholder;
        }
      }
      const msgs = Array.isArray(m.chatMessages) ? m.chatMessages : [];
      const pendingKey = pendingChatState ? `${pendingChatState.id}:${pendingChatState.stage}` : "";
      const errKey = chatErrorNotice ? chatErrorNotice.id : "";
      const key = `${msgs.map(x => x.id).join("|")}||${pendingKey}||${errKey}`;
      if (dashChatMessages.dataset.msgKey !== key) {
        dashChatMessages.dataset.msgKey = key;
        dashChatMessages.replaceChildren();
        const hasPendingOrErr = Boolean(pendingChatState || chatErrorNotice);
        if (!msgs.length && !hasPendingOrErr) {
          const empty = document.createElement("div");
          empty.className = "xeno-chat-empty";
          empty.textContent = "Tell the Intruder AI if a piece was misread, a character died, or ask it to redo a turn.";
          dashChatMessages.append(empty);
        } else {
          for (const msg of msgs) {
            const bubble = document.createElement("div");
            bubble.className = `xeno-chat-bubble ${msg.role === "player" ? "is-player" : "is-xeno"}${msg.kind === "question" ? " is-question" : ""}`;
            const role = document.createElement("div");
            role.className = "xeno-chat-role";
            role.textContent = msg.role === "player" ? "Players" : (msg.kind === "question" ? "Intruder Question" : "Intruder Hive");
            const body = document.createElement("div");
            body.textContent = msg.text;
            bubble.append(role, body);
            dashChatMessages.append(bubble);
          }
          if (pendingChatState) {
            const lastMsg = msgs.at(-1);
            const serverAlreadyHasUserMsg = lastMsg?.role === "player" && lastMsg.text === pendingChatState.text;
            if (!serverAlreadyHasUserMsg) {
              const optBubble = document.createElement("div");
              optBubble.className = "xeno-chat-bubble is-player is-optimistic";
              const roleRow = document.createElement("div");
              roleRow.className = "xeno-chat-role-row";
              const role = document.createElement("div");
              role.className = "xeno-chat-role";
              role.textContent = "Players";
              const sentTag = document.createElement("span");
              sentTag.className = "xeno-chat-sent-tag";
              sentTag.textContent = "✓ Gesendet";
              roleRow.append(role, sentTag);
              const body = document.createElement("div");
              body.textContent = pendingChatState.text;
              optBubble.append(roleRow, body);
              dashChatMessages.append(optBubble);
            }
            const thinkBubble = document.createElement("div");
            thinkBubble.className = "xeno-chat-bubble is-xeno is-pending";
            const thinkRole = document.createElement("div");
            thinkRole.className = "xeno-chat-role";
            thinkRole.textContent = "Intruder Hive";
            const thinkRow = document.createElement("div");
            thinkRow.className = "xeno-chat-thinking-row";
            const dots = document.createElement("span");
            dots.className = "xeno-chat-dots";
            dots.append(document.createElement("span"), document.createElement("span"), document.createElement("span"));
            const thinkText = document.createElement("span");
            thinkText.textContent = pendingChatState.stage === "capturing"
              ? "Nachricht erhalten — erfasse Spielfeld…"
              : "Intruder AI denkt nach & prüft Korrektur…";
            thinkRow.append(dots, thinkText);
            thinkBubble.append(thinkRole, thinkRow);
            dashChatMessages.append(thinkBubble);
          }
          if (chatErrorNotice) {
            const errBubble = document.createElement("div");
            errBubble.className = "xeno-chat-bubble is-xeno is-error";
            const errRole = document.createElement("div");
            errRole.className = "xeno-chat-role";
            errRole.textContent = "System";
            const errBody = document.createElement("div");
            errBody.textContent = chatErrorNotice.text;
            errBubble.append(errRole, errBody);
            dashChatMessages.append(errBubble);
          }
          dashChatMessages.scrollTop = dashChatMessages.scrollHeight;
        }
      }
    }

    // Card Scanner manual/camera controls
    if (dashScanBox) {
      const scan = m?.activePlay?.cardScan;
      if (m?.phase === "card_scan" && scan) {
        dashScanBox.hidden = false;
        if (dashScanWarning) {
          if (scan.lastWarning) {
            dashScanWarning.hidden = false;
            dashScanWarning.textContent = scan.lastWarning;
          } else {
            dashScanWarning.hidden = true;
            dashScanWarning.textContent = "";
          }
        }
        const scanBtn = dashScanBox.querySelector("[data-xeno-action='scan-cards']");
        if (scanBtn) {
          scanBtn.disabled = busyAction || scan.status === "scanning";
          scanBtn.textContent = scan.status === "scanning"
            ? "Scanning cards…"
            : `Scan ${scan.slotCount} ${scan.kind === "attack" ? "Attack" : "Event"} Cards`;
        }
        renderManualCardPicker(scan);
      } else {
        dashScanBox.hidden = true;
      }
    }
  }

  async function renderManualCardPicker(scan) {
    const pickerHost = dashScanBox?.querySelector(".xeno-manual-scan-picker");
    if (!pickerHost) return;
    const boardId = latestSnapshot?.match?.boardId || "";
    if (!cardCatalog || cardCatalogBoardId !== boardId) {
      const qs = boardId ? `?boardId=${encodeURIComponent(boardId)}` : "";
      cardCatalog = await apiJson(`/api/xeno-ai/catalog${qs}`).catch(() => null);
      cardCatalogBoardId = boardId;
    }
    const list = scan.kind === "attack" ? (cardCatalog?.attackCards ?? []) : (cardCatalog?.eventCards ?? []);
    if (pickerHost.dataset.kind === scan.kind && pickerHost.dataset.boardId === boardId && pickerHost.childElementCount > 0) return;
    pickerHost.dataset.kind = scan.kind;
    pickerHost.dataset.boardId = boardId;
    pickerHost.replaceChildren();
    const select = document.createElement("select");
    select.className = "xeno-select";
    for (const c of list) {
      const extra = scan.kind === "attack" ? `HP:${c.hp} [${c.symbols.join("/")}]` : `#${c.moveCorridor}`;
      select.add(new Option(`${c.name} (${extra})`, c.id));
    }
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "rd-btn rd-btn-ghost";
    btn.textContent = "Pick Manually";
    btn.addEventListener("click", async () => {
      await runAction(async () => {
        const snap = await apiJson("/api/xeno-ai/match/scan-select", {
          boardId: latestSnapshot?.match?.boardId,
          slotIndex: 0,
          cardId: select.value,
        });
        xenoHud.applySnapshot(snap);
      });
    });
    pickerHost.append(select, btn);
  }

  async function runAction(fn) {
    if (busyAction) return;
    busyAction = true;
    renderDashboard();
    try {
      await fn();
    } catch (err) {
      if (dashStatus) dashStatus.textContent = `Error: ${err.message}`;
    } finally {
      busyAction = false;
      renderDashboard();
    }
  }

  // ── 2. Direct Interactive Freely Scalable & Draggable Beamed HUD Overlay ──
  // Always mounted over the Xeno HUD rectangle on Dashboard (pointer-events: none on the
  // outer wrapper so board room clicks remain unaffected). Syncs live to /output & /ssr!

  function stopPositioningOverlay() {
    positioningActive = false;
    xenoHud.setPositionEditMode(false);
    xenoHud.setLocalLayoutOverride(null);
    if (hudInteractState?.previewTimer) clearTimeout(hudInteractState.previewTimer);
    hudInteractState?.overlay?.remove();
    hudInteractState = null;
  }

  function syncInteractiveHudOverlay() {
    const shouldShow = Boolean(latestSnapshot?.enabled && latestSnapshot?.match && isDashboardViewActive());
    if (!shouldShow) {
      if (hudInteractState) {
        if (hudInteractState.previewTimer) clearTimeout(hudInteractState.previewTimer);
        hudInteractState.overlay.remove();
        hudInteractState = null;
        xenoHud.setLocalLayoutOverride(null);
      }
      return;
    }

    if (!hudInteractState) {
      mountInteractiveHudOverlay();
    }
    if (!hudInteractState) return;

    hudInteractState.box.classList.toggle("is-editing", positioningActive);
    xenoHud.setPositionEditMode(positioningActive);
    if (!hudInteractState.dragging) {
      xenoHud.setLocalLayoutOverride(null);
      hudInteractState.layout = { ...xenoHud.getActiveHudLayout() };
      applyHudBoxGeometry(hudInteractState, false, { writeOverride: false });
    }
  }

  function getActiveRemapPoint() {
    const mapping = window.TT_BEAMER_RUNTIME_PROJECTION_MAPPING;
    return typeof mapping?.remapPoint === "function" ? mapping.remapPoint : null;
  }

  function applyHudBoxGeometry(st, clamped = false, { writeOverride = st.dragging } = {}) {
    const l = st.layout;
    const m = xenoHud.getDashboardBoardRect?.();
    if (m) {
      const leftPx = m.boardX + l.x * m.boardW;
      const topPx = m.boardY + l.y * m.boardH;
      const widthPx = l.width * m.boardW;
      const heightPx = l.height * m.boardH;
      st.box.style.left = `${leftPx}px`;
      st.box.style.top = `${topPx}px`;
      st.box.style.width = `${widthPx}px`;
      st.box.style.height = `${heightPx}px`;
      st.box.classList.toggle("is-near-top", topPx < 44);
    } else {
      st.box.style.left = `${l.x * 100}%`;
      st.box.style.top = `${l.y * 100}%`;
      st.box.style.width = `${l.width * 100}%`;
      st.box.style.height = `${l.height * 100}%`;
      st.box.classList.toggle("is-near-top", l.y < 0.06);
    }
    st.box.style.transform = l.rotationDeg ? `rotate(${l.rotationDeg}deg)` : "";
    st.box.classList.toggle("is-clamped", Boolean(clamped));
    const wPct = Math.round(l.width * 100);
    const hPct = Math.round(l.height * 100);
    const rotTag = l.rotationDeg ? ` · ${Math.round(l.rotationDeg)}°` : "";
    st.label.textContent = `${wPct}% × ${hPct}%${rotTag}${clamped ? " (LIMIT)" : ""}`;
    if (writeOverride) {
      xenoHud.setLocalLayoutOverride(l);
    }
    window.TT_BEAMER_RUNTIME_LIFECYCLE_CLUSTER_PADS?.updateClusterPadsRect?.();
  }

  xenoHud.onDashboardBoardMetrics?.(() => {
    if (hudInteractState && !hudInteractState.dragging) {
      applyHudBoxGeometry(hudInteractState, false, { writeOverride: false });
    }
  });

  function mountInteractiveHudOverlay() {
    const area = document.querySelector(".projection-area");
    if (!area) return;

    const overlay = document.createElement("div");
    overlay.className = "xeno-hud-position-overlay";
    const box = document.createElement("div");
    box.className = "xeno-hud-position-box";
    box.title = "Drag to move · Drag corners or edges to scale";

    const toolbar = document.createElement("div");
    toolbar.className = "xeno-hud-toolbar";
    const label = document.createElement("span");
    label.className = "xeno-hud-position-label";
    const actions = document.createElement("div");
    actions.className = "xeno-hud-toolbar-actions";

    const rotBtn = document.createElement("button");
    rotBtn.type = "button";
    rotBtn.className = "xeno-hud-rot-btn";
    rotBtn.title = "Rotate HUD 90°";
    rotBtn.textContent = "↻ 90°";

    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "xeno-hud-rot-btn";
    resetBtn.title = "Reset HUD position & size";
    resetBtn.textContent = "Reset";

    actions.append(rotBtn, resetBtn);
    toolbar.append(label, actions);
    box.append(toolbar);

    const handles = [
      ["nw", "corner"], ["n", "edge"], ["ne", "corner"],
      ["e", "edge"], ["se", "corner"], ["s", "edge"],
      ["sw", "corner"], ["w", "edge"],
    ];
    for (const [dir, kind] of handles) {
      const h = document.createElement("div");
      h.className = `xeno-hud-handle xeno-hud-handle-${kind}`;
      h.dataset.handle = dir;
      box.append(h);
    }

    overlay.append(box);
    area.append(overlay);

    const st = {
      overlay,
      box,
      label,
      layout: { ...xenoHud.getActiveHudLayout() },
      dragging: false,
      lastPreviewAt: 0,
      previewTimer: null,
    };
    hudInteractState = st;
    applyHudBoxGeometry(st, false);

    const pushTransientPreview = () => {
      const boardId = latestSnapshot?.match?.boardId;
      if (!boardId) return;
      const now = Date.now();
      const send = () => {
        st.lastPreviewAt = Date.now();
        void apiJson("/api/xeno-ai/config", {
          boardId,
          hudLayout: st.layout,
          transient: true,
        }).catch(() => {});
      };
      if (now - st.lastPreviewAt >= 100) {
        if (st.previewTimer) { clearTimeout(st.previewTimer); st.previewTimer = null; }
        send();
      } else if (!st.previewTimer) {
        st.previewTimer = setTimeout(() => {
          st.previewTimer = null;
          if (st.dragging) send();
        }, 100 - (now - st.lastPreviewAt));
      }
    };

    const persistLayout = async () => {
      if (st.previewTimer) { clearTimeout(st.previewTimer); st.previewTimer = null; }
      try {
        const snap = await apiJson("/api/xeno-ai/config", {
          boardId: latestSnapshot?.match?.boardId,
          hudLayout: st.layout,
          transient: false,
        });
        prevHudLayoutKey = computeHudLayoutKey(snap?.config?.hudLayout ?? st.layout);
        xenoHud.setLocalLayoutOverride(null);
        xenoHud.applySnapshot(snap);
        // Automatically lock onto the new physical Trigger Pad position & re-learn the empty surface!
        schedulePadCalibration({ delayMs: 1200, clearServerPad: true, autoLock: true });
      } catch (err) {
        if (dashStatus) dashStatus.textContent = `Save HUD layout failed: ${err.message}`;
      }
    };

    for (const btn of [rotBtn, resetBtn]) {
      btn.addEventListener("pointerdown", e => e.stopPropagation());
    }
    rotBtn.addEventListener("click", e => {
      e.stopPropagation();
      st.layout = { ...st.layout, rotationDeg: ((st.layout.rotationDeg || 0) + 90) % 360 };
      applyHudBoxGeometry(st, false, { writeOverride: true });
      void persistLayout();
    });
    resetBtn.addEventListener("click", e => {
      e.stopPropagation();
      const m = xenoHud.getDashboardBoardRect?.();
      st.layout = computeDefaultXenoHudLayoutForMapping(getActiveRemapPoint(), m?.boardAspect || 1);
      applyHudBoxGeometry(st, false, { writeOverride: true });
      void persistLayout();
    });

    box.addEventListener("pointerdown", e => {
      if (e.target.closest(".xeno-hud-rot-btn")) return;
      const handleEl = e.target.closest(".xeno-hud-handle");
      e.preventDefault();
      e.stopPropagation();
      const m = xenoHud.getDashboardBoardRect?.();
      const boardW = m?.boardW || overlay.getBoundingClientRect().width;
      const boardH = m?.boardH || overlay.getBoundingClientRect().height;
      const boardAspect = m?.boardAspect || (boardW / Math.max(1, boardH));
      if (!boardW || !boardH) return;

      const startX = e.clientX;
      const startY = e.clientY;
      const origLayout = { ...st.layout };
      const handleDir = handleEl?.dataset?.handle || null;
      const remapPoint = getActiveRemapPoint();

      st.dragging = true;
      lockedPadRoi = null;
      cancelPadAutoLock({ clearBeacon: true });
      xenoHud.setDragging?.(true);
      box.classList.add("is-dragging");
      const captureTarget = handleEl || box;
      try { captureTarget.setPointerCapture(e.pointerId); } catch {}

      const onMove = ev => {
        const dxPx = ev.clientX - startX;
        const dyPx = ev.clientY - startY;
        if (handleDir) {
          const res = computeResizedXenoHudLayout(origLayout, handleDir, dxPx, dyPx, boardW, boardH, {
            remapPoint,
            boardAspect,
          });
          st.layout = res.layout;
          applyHudBoxGeometry(st, res.hitLimit);
        } else {
          const res = computeMovedXenoHudLayout(origLayout, dxPx / boardW, dyPx / boardH, {
            remapPoint,
            boardAspect,
          });
          st.layout = res.layout;
          applyHudBoxGeometry(st, res.clamped);
        }
        pushTransientPreview();
      };

      const onEnd = () => {
        captureTarget.removeEventListener("pointermove", onMove);
        captureTarget.removeEventListener("pointerup", onEnd);
        captureTarget.removeEventListener("pointercancel", onEnd);
        st.dragging = false;
        xenoHud.setDragging?.(false);
        box.classList.remove("is-dragging", "is-clamped");
        applyHudBoxGeometry(st, false);
        void persistLayout();
      };

      captureTarget.addEventListener("pointermove", onMove);
      captureTarget.addEventListener("pointerup", onEnd);
      captureTarget.addEventListener("pointercancel", onEnd);
    });
  }

  function positionHoverTooltip(wrapEl, tipEl) {
    if (!wrapEl || !tipEl || !wrapEl.isConnected) return;
    const fieldRect = wrapEl.getBoundingClientRect();
    const topbar = aiSettingsPage?.querySelector(".ai-page-topbar");
    const topSafe = Math.max(12, Math.round((topbar?.getBoundingClientRect().bottom || 0) + 10));
    const bottomSafe = window.innerHeight - 12;
    const availH = Math.max(180, bottomSafe - topSafe);
    tipEl.style.maxHeight = `${availH}px`;

    const tipW = tipEl.offsetWidth || (tipEl.classList.contains("xeno-voice-models-tooltip") ? 500 : 372);
    const tipH = Math.min(tipEl.scrollHeight || tipEl.offsetHeight || 260, availH);
    const narrow = window.innerWidth <= 920 || fieldRect.left - tipW - 24 < 12;

    if (!narrow) {
      const left = Math.max(12, Math.round(fieldRect.left - tipW - 14));
      const idealTop = Math.round(fieldRect.top + fieldRect.height / 2 - tipH / 2);
      const top = Math.max(topSafe, Math.min(bottomSafe - tipH, idealTop));
      const arrowY = Math.max(22, Math.min(tipH - 22, Math.round(fieldRect.top + fieldRect.height / 2 - top)));
      tipEl.dataset.tipSide = "left";
      tipEl.style.left = `${left}px`;
      tipEl.style.top = `${top}px`;
      tipEl.style.setProperty("--tip-arrow-y", `${arrowY}px`);
    } else {
      const spaceBelow = bottomSafe - (fieldRect.bottom + 8);
      const spaceAbove = (fieldRect.top - 8) - topSafe;
      const placeAbove = spaceBelow < Math.min(tipH, 240) && spaceAbove > spaceBelow;
      const left = Math.max(12, Math.min(window.innerWidth - tipW - 12, Math.round(fieldRect.left)));
      let top;
      if (placeAbove) {
        tipEl.dataset.tipSide = "above";
        tipEl.style.maxHeight = `${Math.max(160, Math.round(spaceAbove))}px`;
        const clampedH = Math.min(tipH, Math.max(160, Math.round(spaceAbove)));
        top = Math.max(topSafe, Math.round(fieldRect.top - 8 - clampedH));
      } else {
        tipEl.dataset.tipSide = "below";
        tipEl.style.maxHeight = `${Math.max(160, Math.round(spaceBelow))}px`;
        top = Math.min(bottomSafe - 160, Math.round(fieldRect.bottom + 8));
      }
      tipEl.style.left = `${left}px`;
      tipEl.style.top = `${top}px`;
    }
  }

  function repositionAllVisibleHoverTooltips() {
    if (!isAiPageOpen() || !settingsHost) return;
    for (const wrap of settingsHost.querySelectorAll(".xeno-field-with-tip")) {
      const tip = wrap.querySelector(":scope > .xeno-hover-tooltip");
      if (tip) positionHoverTooltip(wrap, tip);
    }
  }

  function renderSettingsPanel() {
    if (!settingsHost) return;
    settingsHost.replaceChildren();

    // Top toggle bar: AI Xeno Player option is enabled on the Dashboard by default (requires camera to turn On);
    // AI Thought Viewer in Dashboard is opt-in & disabled by default for maximum unpredictability.
    const camReady = isCameraReady();
    const isDashShown = Boolean(latestSnapshot?.showInDashboard === true || latestSnapshot?.enabled === true);
    const lockedNoCam = !camReady && !isDashShown;

    const visBar = document.createElement("section");
    visBar.className = "ai-page-panel xeno-visibility-bar";
    const visLabel = document.createElement("label");
    visLabel.className = `inline-checkbox xeno-visibility-toggle${lockedNoCam ? " is-disabled" : ""}`;
    if (lockedNoCam) visLabel.title = "Connect a board camera first to enable the AI Intruder Player option.";
    const visCheck = document.createElement("input");
    visCheck.type = "checkbox";
    visCheck.dataset.xenoShowDashboardToggle = "1";
    visCheck.checked = isDashShown;
    visCheck.disabled = lockedNoCam;
    visCheck.addEventListener("change", async () => {
      if (visCheck.disabled) return;
      const next = visCheck.checked;
      visCheck.disabled = true;
      try {
        const snap = await apiJson("/api/xeno-ai/ui-visibility", {
          boardId: getSelectedBoardId(),
          showInDashboard: next,
        });
        xenoHud.applySnapshot(snap);
      } catch {
        visCheck.checked = !next;
      } finally {
        visCheck.disabled = !isCameraReady() && !visCheck.checked;
      }
    });
    const visText = document.createElement("span");
    visText.className = "xeno-audio-check-text";
    const visStrong = document.createElement("strong");
    visStrong.textContent = "Show AI Intruder Player option on Dashboard";
    const visSmall = document.createElement("small");
    visSmall.textContent = lockedNoCam
      ? "A connected board camera is required to show the AI Intruder Player option. Connect your camera in Dashboard → Camera first."
      : "Shown on Nemesis & Nemesis: Lockdown boards. Turn this off to hide the panel from the Dashboard.";
    visText.append(visStrong, visSmall);
    visLabel.append(visCheck, visText);
    visBar.append(visLabel);

    const thoughtOptAllowed = latestSnapshot?.allowThoughtViewer === true;
    const thoughtLabel = document.createElement("label");
    thoughtLabel.className = "inline-checkbox xeno-visibility-toggle xeno-visibility-divider";
    const thoughtCheck = document.createElement("input");
    thoughtCheck.type = "checkbox";
    thoughtCheck.dataset.xenoAllowThoughtsToggle = "1";
    thoughtCheck.checked = thoughtOptAllowed;
    thoughtCheck.addEventListener("change", async () => {
      const next = thoughtCheck.checked;
      thoughtCheck.disabled = true;
      try {
        const snap = await apiJson("/api/xeno-ai/ui-visibility", {
          boardId: getSelectedBoardId(),
          allowThoughtViewer: next,
        });
        xenoHud.applySnapshot(snap);
      } catch {
        thoughtCheck.checked = !next;
      } finally {
        thoughtCheck.disabled = false;
      }
    });
    const thoughtText = document.createElement("span");
    thoughtText.className = "xeno-audio-check-text";
    const thoughtStrong = document.createElement("strong");
    thoughtStrong.textContent = "Allow viewing AI thoughts in Dashboard";
    const thoughtSmall = document.createElement("small");
    thoughtSmall.textContent = "Adds a toggle in the Dashboard AI Intruder Player panel to inspect and scroll through the AI's reasoning. Note: reading the AI's thoughts makes the game easier, so keeping this off preserves unpredictability.";
    thoughtText.append(thoughtStrong, thoughtSmall);
    thoughtLabel.append(thoughtCheck, thoughtText);
    visBar.append(thoughtLabel);
    settingsHost.append(visBar);

    xenoProviderSlot = document.createElement("div");
    xenoProviderSlot.className = "xeno-provider-access-slot";
    settingsHost.append(xenoProviderSlot);
    mountXenoProviderSlot();

    // B) Board-specific Nemesis & Lockdown Rules & Vision Settings (always editable, even when another board is active!)
    const nemesisBoards = getInstalledNemesisBoards();
    const effectiveRulesBoardId = getEffectiveRulesBoardId();
    const effectiveRulesSnap = getEffectiveRulesSnapshot();
    const cfg = effectiveRulesSnap?.config ?? null;
    const editingDifferentBoard = Boolean(effectiveRulesBoardId && effectiveRulesBoardId !== getSelectedBoardId());
    const rulesBox = document.createElement("section");
    rulesBox.className = "ai-page-panel ai-page-rules-panel";

    const rulesHeader = document.createElement("div");
    rulesHeader.className = "xeno-rules-header";

    const rulesHeading = document.createElement("h2");
    rulesHeading.className = "ai-page-panel-title";
    rulesHeading.textContent = "Nemesis & Lockdown Rules";
    rulesHeader.append(rulesHeading);

    // Always let users pick which Nemesis / Lockdown board they want to configure
    if (nemesisBoards.length > 0) {
      const boardPickerLbl = document.createElement("label");
      boardPickerLbl.className = "xeno-rules-board-picker";
      boardPickerLbl.textContent = "Board";
      const boardPickerSel = document.createElement("select");
      boardPickerSel.id = "xeno-rules-board-select";
      boardPickerSel.dataset.xenoRulesBoardSelect = "1";
      for (const b of nemesisBoards) {
        const isLive = b.id === getSelectedBoardId();
        boardPickerSel.add(new Option(
          isLive ? `${b.name} (Active)` : b.name,
          b.id,
          false,
          b.id === effectiveRulesBoardId,
        ));
      }
      boardPickerSel.addEventListener("change", () => {
        const nextId = boardPickerSel.value;
        if (!nextId || nextId === rulesBoardId) return;
        rulesBoardId = nextId;
        void ensureRulesBoardSnapshot(nextId, { force: true });
      });
      boardPickerLbl.append(boardPickerSel);
      rulesHeader.append(boardPickerLbl);
    }
    rulesBox.append(rulesHeader);

    if (nemesisBoards.length > 0 && editingDifferentBoard) {
      const activeHint = document.createElement("p");
      activeHint.className = "settings-hint xeno-rules-crossboard-hint";
      const targetLabel = nemesisBoards.find(b => b.id === effectiveRulesBoardId)?.name || effectiveRulesBoardId;
      activeHint.textContent = `Editing rules for ${targetLabel} while another board is active. Changes save directly to that board.`;
      rulesBox.append(activeHint);
    }

    if (effectiveRulesSnap?.supported && cfg) {
      const rulesColumns = document.createElement("div");
      rulesColumns.className = "xeno-rules-columns";
      const gameplayCol = document.createElement("div");
      gameplayCol.className = "xeno-rules-col-gameplay";
      const audioCol = document.createElement("div");
      audioCol.className = "xeno-rules-col-audio";

      const patchConfig = async patch => {
        const snap = await apiJson("/api/xeno-ai/config", {
          boardId: effectiveRulesBoardId,
          ...patch,
        });
        rulesBoardId = effectiveRulesBoardId;
        rulesBoardSnapshot = snap ? { ...snap, boardId: snap.boardId || effectiveRulesBoardId } : null;
        if (effectiveRulesBoardId === getSelectedBoardId()) {
          xenoHud.applySnapshot(snap);
        } else if (isAiPageOpen() && !voiceInstallDialog?.open) {
          renderSettingsPanel();
        }
      };

      const makeSelect = (caption, options, current, onChange) => {
        const lbl = document.createElement("label");
        lbl.textContent = caption;
        const sel = document.createElement("select");
        for (const [val, text] of options) sel.add(new Option(text, val, false, val === current));
        sel.addEventListener("change", () => void onChange(sel.value));
        lbl.append(sel);
        gameplayCol.append(lbl);
      };

      makeSelect("Event Phase Rules (Round-1 Mode)", [
        ["official-p27", "Official Page 27 (Time Track + Fire only)"],
        ["bag-until-first-encounter", "Bag Development until 1st Encounter, then Page 27"],
        ["always-bag-dev", "Hardcore (Always run Bag Development)"],
      ], cfg.eventPhaseMode, v => patchConfig({ eventPhaseMode: v }));

      makeSelect("Multi-Card Choice (Attack 2–3 / Planning 3)", [
        ["camera-scan", "Camera Card Scanner + TTS Catalog Overlay (Recommended)"],
        ["player-priority", "Fast Priority Rule (No scanning)"],
        ["virtual-deck", "Virtual Deck Fallback"],
      ], cfg.cardChoiceMode, v => patchConfig({ cardChoiceMode: v }));

      const bindHoverTooltipPosition = (wrapEl, tipEl) => {
        const update = () => positionHoverTooltip(wrapEl, tipEl);
        wrapEl.addEventListener("mouseenter", update);
        wrapEl.addEventListener("focusin", update);
        requestAnimationFrame(update);
      };

      // AI Playstyle selector with rich mouseover / focus explanation popover
      const playstyleWrap = document.createElement("div");
      playstyleWrap.className = "xeno-field-with-tip";

      const playstyleLbl = document.createElement("label");
      const playstyleCaptionRow = document.createElement("span");
      playstyleCaptionRow.className = "xeno-label-with-tip";
      playstyleCaptionRow.append(document.createTextNode("AI Playstyle"));

      const helpBadge = document.createElement("span");
      helpBadge.className = "xeno-help-badge";
      helpBadge.textContent = "?";
      helpBadge.tabIndex = 0;
      helpBadge.setAttribute("role", "button");
      helpBadge.setAttribute("aria-label", "Explain AI Playstyles");
      helpBadge.setAttribute("aria-describedby", "xeno-playstyle-tooltip");
      playstyleCaptionRow.append(helpBadge);

      const playstyleSel = document.createElement("select");
      playstyleSel.dataset.xenoPlaystyleSelect = "1";
      const currentDifficulty = cfg.difficulty || "tactical";
      const activePlaystyle = getPlaystyleInfo(currentDifficulty);
      playstyleSel.title = `${activePlaystyle.name}: ${activePlaystyle.description}`;
      for (const p of PLAYSTYLE_DETAILS) {
        const opt = new Option(p.label, p.value, false, p.value === currentDifficulty);
        opt.title = p.description;
        playstyleSel.add(opt);
      }

      const tooltip = document.createElement("div");
      tooltip.id = "xeno-playstyle-tooltip";
      tooltip.className = "xeno-hover-tooltip";
      tooltip.setAttribute("role", "tooltip");

      const renderPlaystyleTooltip = selectedVal => {
        tooltip.replaceChildren();
        const heading = document.createElement("div");
        heading.className = "xeno-hover-tooltip-title";
        heading.textContent = "AI Playstyles";
        tooltip.append(heading);
        for (const p of PLAYSTYLE_DETAILS) {
          const row = document.createElement("div");
          row.className = "xeno-hover-tooltip-item";
          if (p.value === selectedVal) row.classList.add("is-active");
          const itemHead = document.createElement("div");
          itemHead.className = "xeno-hover-tooltip-item-head";
          const strong = document.createElement("strong");
          strong.textContent = p.name;
          itemHead.append(strong);
          if (p.value === selectedVal) {
            const tag = document.createElement("span");
            tag.className = "xeno-hover-tooltip-active-tag";
            tag.textContent = "Selected";
            itemHead.append(tag);
          }
          const desc = document.createElement("p");
          desc.textContent = p.description;
          row.append(itemHead, desc);
          tooltip.append(row);
        }
      };
      renderPlaystyleTooltip(currentDifficulty);

      playstyleSel.addEventListener("change", () => {
        const nextInfo = getPlaystyleInfo(playstyleSel.value);
        playstyleSel.title = `${nextInfo.name}: ${nextInfo.description}`;
        renderPlaystyleTooltip(playstyleSel.value);
        void patchConfig({ difficulty: playstyleSel.value });
      });

      playstyleLbl.append(playstyleCaptionRow, playstyleSel);
      playstyleWrap.append(playstyleLbl, tooltip);
      gameplayCol.append(playstyleWrap);
      bindHoverTooltipPosition(playstyleWrap, tooltip);

      const metaLabel = document.createElement("label");
      metaLabel.className = "inline-checkbox xeno-audio-check";
      const metaCheck = document.createElement("input");
      metaCheck.type = "checkbox";
      metaCheck.dataset.xenoExcludeMetamorphosisToggle = "1";
      metaCheck.checked = cfg.excludeMetamorphosis === true;
      metaCheck.addEventListener("change", () => {
        void patchConfig({ excludeMetamorphosis: metaCheck.checked });
      });
      const metaText = document.createElement("span");
      metaText.className = "xeno-audio-check-text";
      const metaStrong = document.createElement("strong");
      metaStrong.textContent = "Remove \"Metamorphosis\" card from Intruder deck (optional)";
      const metaSmall = document.createElement("small");
      metaSmall.textContent = "House rule: removes the 1 Metamorphosis action card so the Intruder deck has 9 cards instead of 10, preventing instant Larva kills and whole-crew Contamination scans.";
      metaText.append(metaStrong, metaSmall);
      metaLabel.append(metaCheck, metaText);
      gameplayCol.append(metaLabel);

      const makeCheck = (caption, checked, onChange) => {
        const lbl = document.createElement("label");
        lbl.className = "inline-checkbox";
        const inp = document.createElement("input");
        inp.type = "checkbox";
        inp.checked = checked;
        inp.addEventListener("change", () => void onChange(inp.checked));
        lbl.append(inp, caption);
        gameplayCol.append(lbl);
      };

      makeCheck("Highlight alien moves, attacks & effects on board", cfg.boardHighlights.enabled,
        enabled => patchConfig({ boardHighlights: { enabled } }));

      const scoutLabel = document.createElement("label");
      scoutLabel.className = "inline-checkbox xeno-audio-check";
      const scoutDisabled = cfg.boardHighlights.enabled === false;
      if (scoutDisabled) {
        scoutLabel.classList.add("is-disabled");
        scoutLabel.title = "Enable board & table highlights above first.";
      }
      const scoutCheck = document.createElement("input");
      scoutCheck.type = "checkbox";
      scoutCheck.dataset.xenoLiveScoutToggle = "1";
      scoutCheck.checked = !scoutDisabled && cfg.boardHighlights.liveScoutHighlights === true;
      scoutCheck.disabled = scoutDisabled;
      scoutCheck.addEventListener("change", () => {
        if (scoutCheck.disabled) return;
        void patchConfig({ boardHighlights: { liveScoutHighlights: scoutCheck.checked } });
      });
      const scoutText = document.createElement("span");
      scoutText.className = "xeno-audio-check-text";
      const scoutStrong = document.createElement("strong");
      scoutStrong.textContent = "Live AI Scout Highlights (optional)";
      const scoutSmall = document.createElement("small");
      scoutSmall.textContent = "Runs a tiny fast vision scout in parallel while the Hive Mind thinks (~2–4s, +0s turn time) so AI-selected focus reticles appear live on the board and surrounding player boards during scanning. Uses one extra lightweight AI call per turn. When off, uses instant zero-call local scanning plus AI-learned table memory.";
      scoutText.append(scoutStrong, scoutSmall);
      scoutLabel.append(scoutCheck, scoutText);
      gameplayCol.append(scoutLabel);

      const markerPadLabel = document.createElement("label");
      markerPadLabel.className = "inline-checkbox xeno-audio-check";
      const markerPadCheck = document.createElement("input");
      markerPadCheck.type = "checkbox";
      markerPadCheck.dataset.xenoMarkerPadToggle = "1";
      markerPadCheck.checked = cfg.triggerZone.cameraEnabled !== false;
      markerPadCheck.addEventListener("change", () => {
        void patchConfig({ triggerZone: { cameraEnabled: markerPadCheck.checked } });
      });
      const markerPadText = document.createElement("span");
      markerPadText.className = "xeno-audio-check-text";
      const markerPadStrong = document.createElement("strong");
      markerPadStrong.textContent = "Marker Trigger Pad on HUD (optional)";
      const markerPadSmall = document.createElement("small");
      markerPadSmall.textContent = "Projects the red-cube drop pad on the table for hands-free turns. Turn off to hide the marker pad completely and control turns using Dashboard buttons only.";
      markerPadText.append(markerPadStrong, markerPadSmall);
      markerPadLabel.append(markerPadCheck, markerPadText);
      gameplayCol.append(markerPadLabel);

      if (cfg.triggerZone.cameraEnabled !== false) {
        const rebaseBtn = document.createElement("button");
        rebaseBtn.type = "button";
        rebaseBtn.className = "rd-btn rd-btn-ghost xeno-inline-btn";
        rebaseBtn.textContent = "Re-calibrate Empty Trigger Pad";
        if (editingDifferentBoard) {
          rebaseBtn.disabled = true;
          rebaseBtn.title = "Switch to this Nemesis board in the Dashboard to calibrate its live Trigger Pad.";
        }
        rebaseBtn.addEventListener("click", () => {
          if (rebaseBtn.disabled) return;
          schedulePadCalibration({ delayMs: 2200, clearServerPad: true });
          if (dashStatus) dashStatus.textContent = "Learning empty Trigger Pad surface…";
        });
        gameplayCol.append(rebaseBtn);
      }

      // ── Xeno Audio & Deep Voice Card (synced with Dashboard/Settings → Audio) ──
      const audioBox = document.createElement("div");
      audioBox.className = "xeno-audio-card";
      const audioHeading = document.createElement("h4");
      audioHeading.textContent = "Intruder AI Audio & Voice Narration";
      audioBox.append(audioHeading);

      const audioCfg = cfg.audio ?? {
        soundEffects: cfg.boardHighlights.soundEffects,
        voiceEnabled: false,
        voiceModel: "",
        voiceProfile: DEFAULT_XENO_VOICE_PROFILE,
      };
      const voiceStatus = effectiveRulesSnap?.voiceStatus ?? latestSnapshot?.voiceStatus ?? null;
      const modelsMap = voiceStatus?.models ?? {};
      const selectedVoiceModel = audioCfg.voiceModel || "";
      const selectedModelReady = isSelectedVoiceModelInstalled(effectiveRulesSnap);
      const selectedVoiceProfile = audioCfg.voiceProfile || DEFAULT_XENO_VOICE_PROFILE;

      const makeAudioCheck = (title, desc, checked, onChange, { disabled = false, disabledTitle = "" } = {}) => {
        const lbl = document.createElement("label");
        lbl.className = "inline-checkbox xeno-audio-check";
        if (disabled) {
          lbl.classList.add("is-disabled");
          if (disabledTitle) lbl.title = disabledTitle;
        }
        const inp = document.createElement("input");
        inp.type = "checkbox";
        inp.checked = disabled ? false : checked;
        inp.disabled = disabled;
        inp.addEventListener("change", () => {
          if (inp.disabled) return;
          void onChange(inp.checked);
        });
        const textWrap = document.createElement("span");
        textWrap.className = "xeno-audio-check-text";
        const strong = document.createElement("strong");
        strong.textContent = title;
        const small = document.createElement("small");
        small.textContent = desc;
        textWrap.append(strong, small);
        lbl.append(inp, textWrap);
        audioBox.append(lbl);
        return inp;
      };

      makeAudioCheck(
        "Intruder AI sound effects",
        "Bio-scanner hum while thinking, Intruder shrieks, footsteps, door breach & effect cues (also in Audio menu).",
        audioCfg.soundEffects !== false,
        soundEffects => patchConfig({ audio: { soundEffects } }),
      );

      // Voice Model selector with AI-Playstyle-style mouseover / focus guide + install popup on uninstalled models
      const modelWrap = document.createElement("div");
      modelWrap.className = "xeno-field-with-tip";

      const modelLbl = document.createElement("label");
      modelLbl.className = "xeno-voice-picker-label";
      const modelCaptionRow = document.createElement("span");
      modelCaptionRow.className = "xeno-label-with-tip";
      modelCaptionRow.append(document.createTextNode("Voice Model"));

      const modelHelpBadge = document.createElement("span");
      modelHelpBadge.className = "xeno-help-badge";
      modelHelpBadge.textContent = "?";
      modelHelpBadge.tabIndex = 0;
      modelHelpBadge.setAttribute("role", "button");
      modelHelpBadge.setAttribute("aria-label", "Explain Voice Models");
      modelHelpBadge.setAttribute("aria-describedby", "xeno-voice-model-tooltip");
      modelCaptionRow.append(modelHelpBadge);

      const modelSel = document.createElement("select");
      modelSel.dataset.xenoVoiceModelSelect = "1";
      const placeholderOpt = new Option("— Select a Voice Model —", "", !selectedVoiceModel, !selectedVoiceModel);
      modelSel.add(placeholderOpt);
      for (const m of XENO_VOICE_MODELS) {
        const st = modelsMap[m.id];
        const statusLabel = st?.installed
          ? (m.kind === "cloud-api" ? "✓ Ready" : "✓ Installed")
          : m.requiresApiKey
            ? "API key required"
            : (st && st.canInstall === false)
              ? "GPU required"
              : "Not installed";
        const opt = new Option(`${m.label} — ${m.shortTag} [${statusLabel}]`, m.id, false, m.id === selectedVoiceModel);
        opt.title = `${m.shortTag} · ${m.downloadSize} · ${m.languages} — ${m.description}`;
        modelSel.add(opt);
      }

      const activeModelDef = XENO_VOICE_MODELS.find(m => m.id === selectedVoiceModel) || null;
      modelSel.title = activeModelDef
        ? `${activeModelDef.label}: ${activeModelDef.description}`
        : "Choose a fast local GPU neural voice or cloud voice model to enable Intruder AI voice narration.";

      const modelTooltip = document.createElement("div");
      modelTooltip.id = "xeno-voice-model-tooltip";
      modelTooltip.className = "xeno-hover-tooltip xeno-voice-models-tooltip";
      modelTooltip.setAttribute("role", "tooltip");

      const renderModelTooltip = activeId => {
        modelTooltip.replaceChildren();
        const heading = document.createElement("div");
        heading.className = "xeno-hover-tooltip-title";
        heading.textContent = "Intruder Voice Models";
        modelTooltip.append(heading);
        for (const m of XENO_VOICE_MODELS) {
          const st = modelsMap[m.id];
          const isInstalled = Boolean(st?.installed);
          const isSelected = Boolean(activeId && m.id === activeId);
          const row = document.createElement("div");
          row.className = "xeno-hover-tooltip-item";
          if (isSelected) row.classList.add("is-active");
          const itemHead = document.createElement("div");
          itemHead.className = "xeno-hover-tooltip-item-head";
          const strong = document.createElement("strong");
          strong.textContent = m.label;
          const badge = document.createElement("span");
          if (isSelected && isInstalled) {
            badge.className = "xeno-hover-tooltip-active-tag";
            badge.textContent = "Selected";
          } else {
            badge.className = `xeno-hover-tooltip-status-tag${isInstalled ? " is-installed" : ""}`;
            badge.textContent = isInstalled
              ? (m.kind === "cloud-api" ? "Ready" : "Installed")
              : m.requiresApiKey
                ? "API Key"
                : (st && st.canInstall === false)
                  ? "GPU Only"
                  : "Not Installed";
          }
          itemHead.append(strong, badge);

          const meta = document.createElement("div");
          meta.className = "xeno-hover-tooltip-meta";
          meta.textContent = `${m.shortTag} · ${m.downloadSize} · ${m.vramHint} · ${m.languages}`;

          const desc = document.createElement("p");
          desc.textContent = m.description;
          row.append(itemHead, meta, desc);
          modelTooltip.append(row);
        }
      };
      renderModelTooltip(selectedVoiceModel);

      modelSel.addEventListener("change", () => {
        const chosenId = modelSel.value;
        if (!chosenId) {
          if (voiceInstallCtx?.modalHidden) voiceInstallCtx = null;
          renderModelTooltip("");
          void patchConfig({ audio: { voiceModel: "", voiceEnabled: false } });
          return;
        }
        const st = voiceStatus?.models?.[chosenId];
        if (st?.installed) {
          if (voiceInstallCtx?.modalHidden) voiceInstallCtx = null;
          renderModelTooltip(chosenId);
          void patchConfig({ audio: { voiceModel: chosenId } });
          return;
        }
        openVoiceInstallDialog(chosenId, selectedVoiceModel, modelSel, effectiveRulesBoardId);
      });

      const voiceSetupRow = document.createElement("div");
      voiceSetupRow.className = "ai-setup-action-row";
      const targetVoiceForSetup = selectedVoiceModel || XENO_VOICE_MODELS[0]?.id || "";
      const targetVoiceState = targetVoiceForSetup ? voiceStatus?.models?.[targetVoiceForSetup] : null;
      const voiceInstallingNow = Boolean(voiceStatus?.installing);
      if (targetVoiceForSetup && (!targetVoiceState?.installed || voiceInstallingNow)) {
        const setupVoiceBtn = document.createElement("button");
        setupVoiceBtn.type = "button";
        setupVoiceBtn.className = "rd-btn rd-btn-primary";
        setupVoiceBtn.textContent = voiceInstallingNow
          ? `Downloading Voice (${voiceStatus?.progress || 0}%) — View Progress…`
          : `Setup & Download Voice Model…`;
        setupVoiceBtn.addEventListener("click", () => {
          const idToOpen = (voiceInstallingNow && voiceStatus?.installTarget) || modelSel.value || targetVoiceForSetup;
          openVoiceInstallDialog(idToOpen, selectedVoiceModel, modelSel, effectiveRulesBoardId);
        });
        voiceSetupRow.append(setupVoiceBtn);
      }

      const modelHintEl = document.createElement("small");
      modelHintEl.className = "xeno-voice-profile-desc";
      modelHintEl.textContent = activeModelDef
        ? `${activeModelDef.shortTag} · ${activeModelDef.languages} — ${activeModelDef.description}`
        : "Pick a voice model above. Uninstalled models open a guided setup popup with download progress before downloading anything.";

      modelLbl.append(modelCaptionRow, modelSel, ...(voiceSetupRow.childElementCount ? [voiceSetupRow] : []), modelHintEl);
      modelWrap.append(modelLbl, modelTooltip);
      audioBox.append(modelWrap);
      bindHoverTooltipPosition(modelWrap, modelTooltip);

      const voiceNarrationCheck = makeAudioCheck(
        "Intruder AI voice narration",
        selectedModelReady
          ? "Explains each Intruder action, card effect, and next board step aloud on-the-fly using Audio → Voice language (also in Audio menu)."
          : "Select and install a Voice Model above to enable Intruder AI voice narration.",
        audioCfg.voiceEnabled === true,
        voiceEnabled => patchConfig({ audio: { voiceEnabled } }),
        {
          disabled: !selectedModelReady,
          disabledTitle: "Select and install a Voice Model above first.",
        },
      );
      voiceNarrationCheck.dataset.xenoVoiceNarrationCheck = "1";

      // Selectable Xeno Voice Profile picker
      const voiceSelLbl = document.createElement("label");
      voiceSelLbl.className = "xeno-voice-picker-label";
      const voiceSelTitle = document.createElement("span");
      voiceSelTitle.textContent = "Intruder Voice Style";
      const voiceSel = document.createElement("select");
      voiceSel.dataset.xenoVoiceProfileSelect = "1";
      for (const vp of XENO_VOICE_PROFILES) {
        const opt = new Option(vp.label, vp.id, false, vp.id === selectedVoiceProfile);
        opt.title = vp.description;
        voiceSel.add(opt);
      }
      const activeProfileInfo = XENO_VOICE_PROFILES.find(v => v.id === selectedVoiceProfile) ?? XENO_VOICE_PROFILES[0];
      const voiceDescEl = document.createElement("small");
      voiceDescEl.className = "xeno-voice-profile-desc";
      voiceDescEl.textContent = activeProfileInfo.description;
      voiceSel.addEventListener("change", () => {
        const nextProfile = voiceSel.value;
        const chosen = XENO_VOICE_PROFILES.find(v => v.id === nextProfile) ?? XENO_VOICE_PROFILES[0];
        voiceDescEl.textContent = chosen.description;
        void patchConfig({ audio: { voiceProfile: nextProfile } });
      });
      voiceSelLbl.append(voiceSelTitle, voiceSel, voiceDescEl);
      audioBox.append(voiceSelLbl);

      const statusEl = document.createElement("div");
      statusEl.className = "xeno-voice-status-line";
      if (voiceStatus?.installing) {
        startVoiceInstallPoll(voiceStatus.installTarget || selectedVoiceModel);
        const pct = Math.max(0, Math.min(100, Number(voiceStatus.progress) || 0));
        const targetDef = XENO_VOICE_MODELS.find(m => m.id === voiceStatus.installTarget);
        const txt = document.createElement("div");
        txt.textContent = `${voiceStatus.stage || `Installing ${targetDef?.label || "Voice Model"}…`} (${pct}%)`;
        const bar = document.createElement("div");
        bar.className = "xeno-voice-progress";
        const fill = document.createElement("div");
        fill.className = "xeno-voice-progress-fill";
        fill.style.width = `${pct}%`;
        bar.append(fill);
        statusEl.append(txt, bar);
      } else {
        if (!voiceInstallCtx?.installing) stopVoiceInstallPoll();
        if (selectedModelReady && activeModelDef) {
          const st = modelsMap[selectedVoiceModel];
          const warmTag = activeModelDef.kind === "local-gpu"
            ? (st?.warm ? "Warm in VRAM" : "Auto-warms on use")
            : (activeModelDef.kind === "cloud-api" ? "Cloud API Ready" : "Ready Offline");
          const speedTag = Number.isFinite(st?.lastElapsedMs) && st.lastElapsedMs > 0
            ? ` · last ${(st.lastElapsedMs / 1000).toFixed(1)}s`
            : "";
          const hwTag = activeModelDef.kind === "local-gpu" && voiceStatus?.gpuName
            ? ` (${voiceStatus.gpuName})`
            : "";
          statusEl.textContent = `Active Voice Model: ${activeModelDef.label}${hwTag} · ${warmTag}${speedTag}`;
        } else if (voiceStatus?.gpuSupported && voiceStatus?.gpuName) {
          const vramGb = voiceStatus.gpuVramMb ? ` (${Math.round(voiceStatus.gpuVramMb / 1024)} GB VRAM)` : "";
          statusEl.textContent = `GPU detected: ${voiceStatus.gpuName}${vramGb} — select a fast model above (e.g. Qwen3-TTS 0.6B Fast or Chatterbox Multilingual) to unlock voice narration.`;
        } else {
          statusEl.textContent = "No voice model selected — pick a model in Voice Model above to install or unlock voice narration.";
        }
        if (voiceStatus?.error) {
          const errLine = document.createElement("div");
          errLine.className = "xeno-voice-error";
          errLine.textContent = `Install error: ${voiceStatus.error}`;
          statusEl.append(errLine);
        }
      }
      audioBox.append(statusEl);

      const testRow = document.createElement("div");
      testRow.className = "xeno-audio-test-row";

      const testVoiceBtn = document.createElement("button");
      testVoiceBtn.type = "button";
      testVoiceBtn.dataset.xenoTestVoiceBtn = "1";
      testVoiceBtn.className = selectedModelReady
        ? "rd-btn rd-btn-primary xeno-inline-btn"
        : "rd-btn rd-btn-ghost xeno-inline-btn";
      testVoiceBtn.textContent = testingAudioBusy ? "Generating Voice…" : "Test Selected Voice";
      testVoiceBtn.disabled = !selectedModelReady || testingAudioBusy || Boolean(voiceStatus?.installing);
      if (!selectedModelReady) {
        testVoiceBtn.title = "Select and install a Voice Model above first.";
      }
      testVoiceBtn.addEventListener("click", async () => {
        if (testingAudioBusy || !isSelectedVoiceModelInstalled(effectiveRulesSnap)) return;
        testingAudioBusy = true;
        testVoiceBtn.disabled = true;
        testVoiceBtn.textContent = activeModelDef?.kind === "local-gpu" ? "Generating on GPU…" : "Generating Voice…";
        try {
          const res = await apiJson("/api/xeno-ai/audio/test", {
            boardId: effectiveRulesBoardId,
            mode: "voice",
            voiceModel: selectedVoiceModel,
            voiceProfile: voiceSel.value,
          });
          if (res?.voiceStatus) {
            if (latestSnapshot) latestSnapshot.voiceStatus = res.voiceStatus;
            if (rulesBoardSnapshot) rulesBoardSnapshot.voiceStatus = res.voiceStatus;
          }
          if (res?.cue) {
            await auditionVoiceClipLocally(res.cue);
          }
        } catch (err) {
          statusEl.textContent = `Voice test failed: ${err.message}`;
        } finally {
          testingAudioBusy = false;
          renderSettingsPanel();
        }
      });

      const testSfxBtn = document.createElement("button");
      testSfxBtn.type = "button";
      testSfxBtn.className = "rd-btn rd-btn-ghost xeno-inline-btn";
      testSfxBtn.textContent = "Test Intruder SFX (Output)";
      testSfxBtn.addEventListener("click", async () => {
        testSfxBtn.disabled = true;
        try {
          await apiJson("/api/xeno-ai/audio/test", {
            boardId: effectiveRulesBoardId,
            mode: "sfx",
            kind: "attack",
          });
        } catch {}
        setTimeout(() => { testSfxBtn.disabled = false; }, 600);
      });

      testRow.append(testVoiceBtn, testSfxBtn);
      audioBox.append(testRow);
      audioCol.append(audioBox);
      rulesColumns.append(gameplayCol, audioCol);
      rulesBox.append(rulesColumns);
    } else {
      const note = document.createElement("p");
      note.className = "settings-hint";
      const failed = Boolean(rulesBoardFailedId && rulesBoardFailedId === effectiveRulesBoardId);
      note.textContent = rulesBoardLoading
        ? "Loading Nemesis & Lockdown rules…"
        : (failed
          ? (rulesBoardError || "Could not load Nemesis & Lockdown rules.")
          : "Loading Nemesis & Lockdown board configuration…");
      rulesBox.append(note);
      if (failed && !rulesBoardLoading) {
        const retryBtn = document.createElement("button");
        retryBtn.type = "button";
        retryBtn.className = "rd-btn rd-btn-ghost";
        retryBtn.textContent = "Retry";
        retryBtn.addEventListener("click", () => {
          rulesBoardFailedId = null;
          rulesBoardError = "";
          void ensureRulesBoardSnapshot(effectiveRulesBoardId, { force: true });
        });
        rulesBox.append(retryBtn);
      } else if (!rulesBoardLoading && effectiveRulesBoardId) {
        void ensureRulesBoardSnapshot(effectiveRulesBoardId);
      }
    }

    settingsHost.append(rulesBox);
  }

  // ── 4. Camera Board Capture + Trigger Pad Auto-Observer Loop ──

  async function ensureBoardsCatalog() {
    if (cachedBoardsList) return cachedBoardsList;
    const data = await apiJson("/api/boards").catch(() => null);
    if (Array.isArray(data?.boards)) cachedBoardsList = data.boards;
    return cachedBoardsList;
  }

  async function ensureCalibrationSurface(boardId) {
    if (!boardId) return null;
    if (cachedSurface && cachedSurfaceBoardId === boardId) return cachedSurface;
    if (cachedSurfaceBoardId === boardId && Date.now() - lastSurfaceAttemptAt < 10_000) {
      return cachedSurface;
    }
    cachedSurfaceBoardId = boardId;
    lastSurfaceAttemptAt = Date.now();
    cachedSurface = null;

    // 1. Prefer the live active calibrated surface directly from TT-Beamer's projectionObjects state
    const direct = await fetch(`/api/xeno-ai/calibration-surface?boardId=${encodeURIComponent(boardId)}`, { cache: "no-store" })
      .then(r => r.ok ? r.json() : null).catch(() => null);
    if (Array.isArray(direct?.surface) && direct.surface.length > 0) {
      cachedSurface = direct.surface;
      return cachedSurface;
    }

    // 2. Fallback: inspect saved projection profiles (autocalibrated first)
    const list = await fetch(`/api/projection-profiles?boardId=${encodeURIComponent(boardId)}`, { cache: "no-store" })
      .then(r => r.ok ? r.json() : null).catch(() => null);
    const names = [...(list?.names ?? [])].sort((a, b) => (a === "autocalibrated" ? -1 : b === "autocalibrated" ? 1 : 0));
    for (const name of names) {
      const loaded = await fetch(`/api/projection-profiles/load?boardId=${encodeURIComponent(boardId)}&name=${encodeURIComponent(name)}`, { cache: "no-store" })
        .then(r => r.ok ? r.json() : null).catch(() => null);
      if (Array.isArray(loaded?.data?.objectCalibration?.surface) && loaded.data.objectCalibration.surface.length > 0) {
        cachedSurface = loaded.data.objectCalibration.surface;
        return cachedSurface;
      }
    }
    return null;
  }

  async function ensureBoardRegistration(boardId, bitmap, { force = false } = {}) {
    if (!boardId || !bitmap) return null;
    if (cachedRegistration && cachedRegistration.boardId === boardId) {
      return cachedRegistration;
    }
    if (!force && Date.now() - lastRegistrationAttemptAt < 12_000) {
      return null;
    }
    lastRegistrationAttemptAt = Date.now();
    const boards = await ensureBoardsCatalog();
    const board = boards?.find(b => b.boardId === boardId || b.id === boardId);
    if (!board) return null;
    try {
      const frame = readBitmap(bitmap, isClassicNemesisBoard(board));
      const reg = await registerCameraBoard(board, frame, AbortSignal.timeout(7000));
      cachedRegistration = {
        boardId,
        board,
        registration: reg.registration,
        width: reg.width,
        height: reg.height,
      };
      return cachedRegistration;
    } catch {
      return null;
    }
  }

  async function readLatestCameraFrame(signal) {
    const res = await fetch("/api/camera/latest.jpg", {
      cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(2200)]),
    }).catch(() => null);
    if (!res?.ok) return null;
    const frameId = res.headers.get("X-Camera-Frame-Id") || null;
    const bitmap = await createImageBitmap(await res.blob()).catch(() => null);
    return bitmap ? { bitmap, frameId } : null;
  }

  let prevFullTableRgb = null;
  let prevFullTableKey = "";

  async function captureCameraTurnContext(boardId, { forScanner = false, slotCount = 3 } = {}) {
    const status = await fetch("/api/camera/status", { cache: "no-store" }).then(r => r.ok ? r.json() : null).catch(() => null);
    const streaming = Boolean(status && (status.status === "streaming" || status.connected === true) && !status.frozen);
    const frameKey = status?.frame?.sequence ?? status?.frameId ?? null;
    if (!streaming || !frameKey) return {};
    const fetched = await readLatestCameraFrame(AbortSignal.timeout(2500));
    const bitmap = fetched?.bitmap ?? (status?.frameId ? await readCameraBitmap(status.frameId, AbortSignal.timeout(2500)).catch(() => null) : null);
    if (!bitmap) return {};
    try {
      const [surface, boards] = await Promise.all([
        ensureCalibrationSurface(boardId),
        ensureBoardsCatalog(),
      ]);
      const board = boards?.find(b => b.boardId === boardId || b.id === boardId);

      // For Card Scanner: calibrated surface homography maps directly to 4K without waiting on OpenCV;
      // only run OpenCV board registration if we need room labels or lack a calibrated surface.
      if (!forScanner || !surface) {
        await ensureBoardRegistration(boardId, bitmap, { force: true });
      }

      const layout = xenoHud.getActiveHudLayout();
      const boardAspect = (board?.imageWidth > 0 && board?.imageHeight > 0)
        ? board.imageWidth / board.imageHeight
        : (xenoHud.getDashboardBoardRect?.()?.boardAspect || 16 / 9);
      const remapPoint = getActiveRemapPoint();
      const regWidth = cachedRegistration?.width || bitmap.width;
      const regHeight = cachedRegistration?.height || bitmap.height;

      if (forScanner) {
        const scanCorners = hudRenderedSubRectCorners(layout, getCardScannerSubRect(), boardAspect, remapPoint);
        let camCorners = mapProjectorRectToCamera(scanCorners, {
          surface,
          gridRemap: remapPoint,
          registration: cachedRegistration?.registration,
          camWidth: regWidth,
          camHeight: regHeight,
        });
        const activeLayoutKey = computeHudLayoutKey(layout);
        if (
          camCorners
          && lockedPadRoi
          && lockedPadRoi.boardId === boardId
          && lockedPadRoi.layoutKey === activeLayoutKey
          && Array.isArray(lockedPadRoi.offset)
          && Math.hypot(lockedPadRoi.offset[0], lockedPadRoi.offset[1]) <= 0.16
        ) {
          camCorners = shiftCameraQuad(camCorners, lockedPadRoi.offset);
        }
        const crop = camCorners ? buildCardScannerCropJpeg(bitmap, camCorners, slotCount) : null;
        return {
          imageBase64: crop || await buildAnnotatedBoardJpeg(bitmap, board, cachedRegistration?.registration, {
            regWidth: cachedRegistration?.width,
            regHeight: cachedRegistration?.height,
          }),
          scannerCropUsed: Boolean(crop),
        };
      }

      const detections = await readBoardObjects(AbortSignal.timeout(1500), "nemesis").catch(() => null)
        ?? await readBoardObjects(AbortSignal.timeout(1500)).catch(() => null);
      const boardObservation = cachedRegistration
        ? summarizeBoardDetections(
            board,
            detections,
            cachedRegistration.registration,
            cachedRegistration.width,
            cachedRegistration.height,
          )
        : null;

      // Instant zero-latency off-board tabletop/player-board interest detection + camera->projector projection!
      let cameraProjection = null;
      let localTableSpots = [];
      let playerBoardCrops = [];
      try {
        const fullProj = buildCameraProjectionHomographies({
          surface,
          gridRemap: remapPoint,
          registration: cachedRegistration?.registration,
          camWidth: regWidth,
          camHeight: regHeight,
          boardAspect,
        });
        if (fullProj) {
          cameraProjection = {
            camToProjH: fullProj.camToProjH,
            camToBoardH: fullProj.camToBoardH,
            boardAspect: fullProj.boardAspect,
          };
        }
        const hudProjCorners = hudSubRectCorners(layout, { x: 0, y: 0, width: 1, height: 1 }, boardAspect, remapPoint);
        const hudCamQuad = mapProjectorRectToCamera(hudProjCorners, {
          surface,
          gridRemap: remapPoint,
          registration: cachedRegistration?.registration,
          camWidth: regWidth,
          camHeight: regHeight,
        });
        const currGrid = sampleFullCameraRgbGrid(bitmap, 96, 54);
        if (currGrid?.rgb) {
          const tableKey = `${boardId}:${latestSnapshot?.match?.matchId || ""}`;
          const prevRgb = tableKey === prevFullTableKey ? prevFullTableRgb : null;
          localTableSpots = findOffBoardInterestRegions(currGrid.rgb, prevRgb, currGrid.width, currGrid.height, {
            excludeQuads: [fullProj?.boardCamQuad, hudCamQuad].filter(Boolean),
            maxSpots: 4,
          }).filter(spot => isCameraSpotPopulated(currGrid.rgb, currGrid.width, currGrid.height, spot));
          const boardGrid = sampleFullCameraRgbGrid(bitmap, 160, 90);
          playerBoardCrops = detectOffBoardPlayerBoardCrops(
            boardGrid?.rgb || currGrid.rgb,
            boardGrid?.width || currGrid.width,
            boardGrid?.height || currGrid.height,
            {
              boardQuad: fullProj?.boardCamQuad ?? null,
              hudQuad: hudCamQuad ?? null,
              maxBoards: 6,
              aspect: bitmap.width / Math.max(1, bitmap.height),
            },
          );
          prevFullTableRgb = currGrid.rgb;
          prevFullTableKey = tableKey;
        }
      } catch {
        // Non-critical visual enhancement — turn capture proceeds normally without off-board spots.
      }

      const imageBase64 = await buildAnnotatedBoardJpeg(bitmap, board, cachedRegistration?.registration, {
        regWidth: cachedRegistration?.width,
        regHeight: cachedRegistration?.height,
      });
      // Build native-4K close-up crops of every occupied room (cyan headers) AND upright-rotated
      // off-board Player Character Boards (amber headers) so the VLM reads every ring color,
      // printed Character Name, portrait, Slime/Wound marker, and 3D corpse without guessing!
      let closeUpImageBase64 = null;
      try {
        const closeUpRooms = selectCloseUpRoomIds(boardObservation, { maxRooms: 8 });
        if (closeUpRooms.length || playerBoardCrops.length) {
          closeUpImageBase64 = buildOccupiedRoomsCloseUpJpeg(
            bitmap,
            board,
            cachedRegistration?.registration,
            closeUpRooms,
            {
              tileSize: 300,
              regWidth: cachedRegistration?.width,
              regHeight: cachedRegistration?.height,
              playerBoardCrops,
            },
          );
        }
      } catch {}
      return {
        boardObservation,
        imageBase64,
        ...(closeUpImageBase64 && { closeUpImageBase64 }),
        localTableSpots,
        cameraProjection,
      };
    } finally {
      bitmap.close();
    }
  }

  let padPollInFlight = false;

  async function pollTriggerPadOnce() {
    if (padPollInFlight) return;
    const snap = latestSnapshot;
    if (!snap?.enabled || !snap.config?.triggerZone?.cameraEnabled || !snap.match || busyAction) return;
    if (hudInteractState?.dragging) return;
    padPollInFlight = true;
    try {
      const status = await fetch("/api/camera/status", { cache: "no-store" }).then(r => r.ok ? r.json() : null).catch(() => null);
      const streaming = Boolean(status && (status.status === "streaming" || status.connected === true) && !status.frozen);
      const nextCamStatus = status ? {
        status: status.status || (streaming ? "streaming" : "stale"),
        frozen: Boolean(status.frozen),
        healing: Boolean(status.healing),
        detail: status.detail || null,
      } : { status: "stale", frozen: false, healing: false, detail: "Camera unreachable" };
      const frameKey = status?.frame?.sequence ?? status?.frameId ?? null;
      if (!streaming) {
        const wasConnected = liveCameraConnected !== false || JSON.stringify(liveCameraStatus) !== JSON.stringify(nextCamStatus);
        prevCameraStreaming = false;
        liveCameraConnected = false;
        liveCameraStatus = nextCamStatus;
        if (latestSnapshot) {
          latestSnapshot.cameraConnected = false;
          latestSnapshot.cameraStatus = nextCamStatus;
        }
        renderTriggerPadOfflinePreview(nextCamStatus);
        if (dashPadBar && dashPadLabel) {
          dashPadBar.dataset.padState = nextCamStatus.healing ? "healing" : "offline";
          dashPadLabel.textContent = formatOfflineCameraLabel(nextCamStatus);
        }
        if (wasConnected) renderDashboard();
        return;
      }
      if (liveCameraConnected !== true || liveCameraStatus?.status !== "streaming") {
        liveCameraConnected = true;
        liveCameraStatus = nextCamStatus;
        if (latestSnapshot) {
          latestSnapshot.cameraConnected = true;
          latestSnapshot.cameraStatus = nextCamStatus;
        }
        renderDashboard();
      }
      const justReconnected = !prevCameraStreaming;
      prevCameraStreaming = true;
      if (!frameKey || frameKey === lastTriggerFrameId) return;
      lastTriggerFrameId = frameKey;

      const boardId = snap.match.boardId;
      const surface = await ensureCalibrationSurface(boardId);

      const fetched = await readLatestCameraFrame(AbortSignal.timeout(2000));
      const bitmap = fetched?.bitmap ?? null;
      if (!bitmap) return;
      try {
        if (!surface) {
          await ensureBoardRegistration(boardId, bitmap);
        }

        const layout = xenoHud.getActiveHudLayout();
        const layoutKey = computeHudLayoutKey(layout);
        const boards = await ensureBoardsCatalog();
        const activeBoard = boards?.find(b => b.boardId === boardId || b.id === boardId) || null;
        const boardAspect = (activeBoard?.imageWidth > 0 && activeBoard?.imageHeight > 0)
          ? activeBoard.imageWidth / activeBoard.imageHeight
          : (xenoHud.getDashboardBoardRect?.()?.boardAspect || 16 / 9);
        const remapPoint = getActiveRemapPoint();
        // Sample STRICTLY the inner unlit #000000 drop well using the EXACT same affine HUD
        // parallelogram transform rendered on /ssr (`hudRenderedSubRectCorners`)!
        const wellSubRect = getXenoTriggerWellSubRect(layout);
        const padCorners = hudRenderedSubRectCorners(layout, wellSubRect, boardAspect, remapPoint);
        const geoCamCorners = mapProjectorRectToCamera(padCorners, {
          surface,
          gridRemap: remapPoint,
          registration: cachedRegistration?.registration,
          camWidth: cachedRegistration?.width || bitmap.width,
          camHeight: cachedRegistration?.height || bitmap.height,
        });
        if (!geoCamCorners) return;

        // Auto-arm ROI auto-lock whenever Pi camera connects/reconnects OR on the first live frame
        // for any unlocked (boardId, layoutKey) combination!
        const ctxKey = `${boardId}|${layoutKey}`;
        const hasValidLock = Boolean(lockedPadRoi && lockedPadRoi.boardId === boardId && lockedPadRoi.layoutKey === layoutKey);
        if (!padAutoLock && !hasValidLock && (justReconnected || autoLockAttemptedKey !== ctxKey)) {
          padAutoLock = {
            phase: "pending_dark",
            boardId,
            layoutKey,
            clearServerPad: false,
            startedAt: 0,
            sentAt: 0,
            darkPatch: null,
            searchCorners: null,
            geoCorners: null,
          };
        }

        // Closed-loop multi-frame white-beacon ROI auto-lock:
        // 1. `pending_dark`: captures the unlit reference frame FIRST from the live stream, then
        //    projects a maximum-lumen #ffffff white beacon strictly inside the drop well.
        // 2. `wait_lit`: polls EVERY arriving camera frame (handling 2 FPS + Pi stream latency!)
        //    until the lit well rectangle locks cleanly via AE-compensated diff detection.
        // 3. `wait_dark_clear`: turns beacon OFF immediately and confirms the unlit frame has
        //    returned before resetting the Trigger Pad's empty-surface baseline!
        const nowLockMs = Date.now();
        if (padAutoLock) {
          if (padAutoLock.phase === "pending_dark") {
            const searchCorners = expandOrientedQuad(geoCamCorners, 1.35);
            const darkPatch = searchCorners
              ? sampleCameraPatchFromBitmap(bitmap, searchCorners, 96, { margin: 0 })
              : null;
            if (!darkPatch) {
              cancelPadAutoLock({ clearBeacon: true });
              autoLockAttemptedKey = ctxKey;
              detector.resetBaseline({ settleDelayMs: 350, nowMs: nowLockMs });
            } else {
              padAutoLock = {
                phase: "wait_lit",
                boardId,
                layoutKey,
                clearServerPad: padAutoLock.clearServerPad,
                startedAt: nowLockMs,
                sentAt: nowLockMs,
                darkPatch,
                searchCorners,
                geoCorners: geoCamCorners,
              };
              autoLockAttemptedKey = ctxKey;
              sendPadBeaconState(boardId, true, { clearState: padAutoLock.clearServerPad });
              if (dashPadBar && dashPadLabel) {
                dashPadBar.dataset.padState = "calibrating";
                dashPadLabel.textContent = "Locking Trigger Pad pixels…";
              }
              return;
            }
          } else if (padAutoLock.phase === "wait_lit") {
            const staleCtx = padAutoLock.boardId !== boardId || padAutoLock.layoutKey !== layoutKey;
            if (staleCtx) {
              sendPadBeaconState(padAutoLock.boardId, false, { clearState: false });
              padAutoLock = {
                phase: "pending_dark",
                boardId,
                layoutKey,
                clearServerPad: false,
                startedAt: 0,
                sentAt: 0,
                darkPatch: null,
                searchCorners: null,
                geoCorners: null,
              };
              return;
            }
            if (nowLockMs - padAutoLock.sentAt < 650) {
              if (dashPadBar && dashPadLabel) {
                dashPadBar.dataset.padState = "calibrating";
                dashPadLabel.textContent = "Locking Trigger Pad pixels…";
              }
              return;
            }
            const currPatch = sampleCameraPatchFromBitmap(bitmap, padAutoLock.searchCorners, 96, { margin: 0 });
            const camAspect = bitmap.width > 0 && bitmap.height > 0 ? bitmap.width / bitmap.height : 16 / 9;
            const lock = currPatch
              ? detectCyanCalibrationQuad(
                  currPatch,
                  padAutoLock.darkPatch,
                  96,
                  96,
                  padAutoLock.searchCorners,
                  padAutoLock.geoCorners,
                  { camAspect },
                )
              : null;
            if (lock?.camCorners) {
              lockedPadRoi = {
                boardId,
                layoutKey,
                camCorners: lock.camCorners,
                offset: lock.offset,
                peakCyan: lock.peakCyan,
              };
              sendPadBeaconState(boardId, false, { clearState: false });
              padAutoLock.phase = "wait_dark_clear";
              padAutoLock.sentAt = nowLockMs;
              const previewPatch = sampleCameraPatchFromBitmap(bitmap, lock.camCorners, 48);
              if (previewPatch) {
                renderTriggerPadPreview(previewPatch, { calibrating: true, state: "empty", score: 0, redPixels: 0 });
              }
              if (dashPadBar && dashPadLabel) {
                dashPadBar.dataset.padState = "calibrating";
                dashPadLabel.textContent = "Pad ROI locked · clearing beacon…";
              }
              return;
            }
            if (nowLockMs - padAutoLock.startedAt > 8500) {
              cancelPadAutoLock({ clearBeacon: true });
              detector.resetBaseline({ settleDelayMs: 450, nowMs: nowLockMs });
            } else if (dashPadBar && dashPadLabel) {
              dashPadBar.dataset.padState = "calibrating";
              dashPadLabel.textContent = "Locking Trigger Pad pixels…";
            }
            return;
          } else if (padAutoLock.phase === "wait_dark_clear") {
            const elapsedClear = nowLockMs - padAutoLock.sentAt;
            let stillLit = elapsedClear < 700;
            if (!stillLit && elapsedClear < 2400 && padAutoLock.searchCorners && padAutoLock.darkPatch) {
              const checkPatch = sampleCameraPatchFromBitmap(bitmap, padAutoLock.searchCorners, 96, { margin: 0 });
              if (checkPatch) {
                const camAspect = bitmap.width > 0 && bitmap.height > 0 ? bitmap.width / bitmap.height : 16 / 9;
                const residual = detectCyanCalibrationQuad(
                  checkPatch,
                  padAutoLock.darkPatch,
                  96,
                  96,
                  padAutoLock.searchCorners,
                  padAutoLock.geoCorners,
                  { camAspect },
                );
                stillLit = Boolean(residual?.camCorners);
              }
            }
            if (stillLit) {
              if (dashPadBar && dashPadLabel) {
                dashPadBar.dataset.padState = "calibrating";
                dashPadLabel.textContent = "Pad ROI locked · clearing beacon…";
              }
              return;
            }
            padAutoLock = null;
            detector.resetBaseline({ settleDelayMs: 250, nowMs: nowLockMs });
            const previewCorners = lockedPadRoi?.camCorners || geoCamCorners;
            const previewPatch = sampleCameraPatchFromBitmap(bitmap, previewCorners, 48);
            if (previewPatch) {
              renderTriggerPadPreview(previewPatch, { calibrating: true, state: "empty", score: 0, redPixels: 0 });
            }
            if (dashPadBar && dashPadLabel) {
              dashPadBar.dataset.padState = "calibrating";
              dashPadLabel.textContent = lockedPadRoi
                ? "Pad ROI locked · learning empty surface…"
                : "Learning empty pad surface…";
            }
            return;
          }
        }

        const camCorners = (lockedPadRoi && lockedPadRoi.boardId === boardId && lockedPadRoi.layoutKey === layoutKey)
          ? lockedPadRoi.camCorners
          : geoCamCorners;

        const patch = sampleCameraPatchFromBitmap(bitmap, camCorners, 48);
        if (!patch) return;

        const nowMs = Date.now();
        const latestSnap = latestSnapshot || snap;
        const phase = latestSnap.match?.phase;
        const isCardScanPhase = phase === "card_scan";
        const isActivePlayPhase = phase === "active_play" || (phase === "passed" && Boolean(latestSnap.match?.activePlay));
        const serverBusy = Boolean(latestSnap.busy) || phase === "scanning" || phase === "thinking"
          || (isCardScanPhase && latestSnap.match?.activePlay?.cardScan?.status === "scanning");

        const scanStatus = latestSnap.match?.activePlay?.cardScan?.status || null;
        const activePlayKey = latestSnap.match?.activePlay
          ? `${latestSnap.match.turnNumber}:${latestSnap.match.activePlay.playedAt ?? ""}:${scanStatus ?? ""}`
          : null;

        // Hold clear & accidental post-reveal placement transitions while scanning/thinking AND for
        // 3.5s after entering active_play (especially right after a chosen Attack/Event card appears,
        // while projector auto-exposure settles and players pick up the scanned physical cards!).
        if (serverBusy) {
          holdClearUntilMs = Math.max(holdClearUntilMs, nowMs + 3500);
          holdPlaceUntilMs = Math.max(holdPlaceUntilMs, nowMs + 3500);
        } else if (
          (phase && phase !== lastObservedMatchPhase && (phase === "active_play" || phase === "card_scan"))
          || (scanStatus === "chosen" && lastObservedScanStatus !== "chosen")
        ) {
          holdClearUntilMs = Math.max(holdClearUntilMs, nowMs + 3500);
          if (scanStatus === "chosen") {
            holdPlaceUntilMs = Math.max(holdPlaceUntilMs, nowMs + 4200);
            if (prevPadOccupied && activePlayKey) {
              // If the red cube was still sitting on the pad when the card scan finished,
              // lifting it afterwards must NOT immediately wipe the chosen Attack/Event card!
              suppressNextClearOnPlayKey = activePlayKey;
            }
          }
        }
        if (phase !== "active_play") {
          suppressNextClearOnPlayKey = null;
        }
        lastObservedMatchPhase = phase || null;
        lastObservedScanStatus = scanStatus;

        // Single calibrated Trigger Pad detector handles ALL phases (Turn, Card Scan, and Executed)!
        const obs = detector.observe(patch, nowMs, {
          holdOccupied: serverBusy || nowMs < holdClearUntilMs,
        });
        lastPadObs = obs;
        renderTriggerPadPreview(patch, obs);

        // While learning the empty table/board surface after enable or HUD move, show calibrating status & never trigger!
        if (obs.calibrating) {
          if (dashPadBar && dashPadLabel) {
            dashPadBar.dataset.padState = "calibrating";
            dashPadLabel.textContent = "Learning empty pad surface…";
          }
          return;
        }
        if (dashPadBar && dashPadLabel && !obs.occluded) {
          const occupiedUi = obs.state === "occupied";
          const scorePct = Math.round(Math.min(1, Number(obs.score) || 0) * 100);
          const redPx = Math.max(0, Math.round(Number(obs.redPixels) || 0));
          dashPadBar.dataset.padState = occupiedUi ? "occupied" : "ready";
          dashPadLabel.textContent = occupiedUi
            ? `Marker Detected (red cube) · ${scorePct}% · Red ${redPx}px`
            : `Trigger Pad Ready · Camera (${scorePct}% · Red ${redPx}px)`;
        }

        const isOccupiedNow = obs.state === "occupied";
        const placedNow = isOccupiedNow && (!prevPadOccupied || obs.changed);
        const clearedNow = !isOccupiedNow && (prevPadOccupied || (obs.changed && obs.state === "empty"));
        if (!serverBusy || isOccupiedNow) {
          prevPadOccupied = isOccupiedNow;
        }

        const detectedKindFor = o => (o?.redPixels >= 6 ? "red cube" : o?.state === "occupied" ? "marker" : null);

        // While a hand/arm/sleeve covers the pad, hold state steady — NEVER false-clear or false-trigger!
        if (obs.occluded) {
          if (dashPadBar && dashPadLabel) {
            dashPadBar.dataset.padState = "calibrating";
            dashPadLabel.textContent = "Hand over pad — holding marker state…";
          }
          return;
        }

        // While the server is actively thinking/scanning, keep pad occupancy locked without racing or false-clearing.
        if (serverBusy) {
          if (nowMs - lastPadHeartbeatAt > 8000) {
            const res = await apiJson("/api/xeno-ai/trigger-pad", {
              boardId,
              pad: "turn",
              state: prevPadOccupied || isOccupiedNow ? "occupied" : "empty",
              score: obs.score,
              cameraConnected: true,
              detectedKind: detectedKindFor(obs),
              heartbeat: true,
            }).catch(() => null);
            padCameraAnnouncedBoardId = boardId;
            lastPadHeartbeatAt = nowMs;
            if (res?.snapshot) xenoHud.applySnapshot(res.snapshot);
          }
          return;
        }

        if (isCardScanPhase && clearedNow) {
          // Player laid cards into the scanner slots and removed the red cube -> capture 4K scanner crop & scan immediately!
          const scanGate = latestSnap.match?.activePlay?.cardScan?.padGate;
          const extra = (scanGate === "remove_to_scan" || scanGate === "awaiting_clear")
            ? await captureCameraTurnContext(boardId, {
                forScanner: true,
                slotCount: latestSnap.match?.activePlay?.cardScan?.slotCount ?? 3,
              })
            : {};
          const res = await apiJson("/api/xeno-ai/trigger-pad", {
            boardId,
            pad: "turn",
            state: "cleared",
            transition: "cleared",
            score: obs.score,
            cameraConnected: true,
            detectedKind: null,
            ...extra,
          });
          padCameraAnnouncedBoardId = boardId;
          lastPadHeartbeatAt = nowMs;
          if (res?.snapshot) xenoHud.applySnapshot(res.snapshot);
        } else if (isCardScanPhase && placedNow) {
          // Pad was empty during card_scan (`ready_to_scan`) -> dropping the red cube runs 4K Card Scan!
          const scanGate = latestSnap.match?.activePlay?.cardScan?.padGate;
          if (scanGate === "ready_to_scan") {
            const extra = await captureCameraTurnContext(boardId, {
              forScanner: true,
              slotCount: latestSnap.match?.activePlay?.cardScan?.slotCount ?? 3,
            });
            const res = await apiJson("/api/xeno-ai/trigger-pad", {
              boardId,
              pad: "turn",
              state: "occupied",
              transition: "placed",
              score: obs.score,
              cameraConnected: true,
              detectedKind: detectedKindFor(obs),
              ...extra,
            });
            padCameraAnnouncedBoardId = boardId;
            lastPadHeartbeatAt = nowMs;
            if (res?.snapshot) xenoHud.applySnapshot(res.snapshot);
          }
        } else if (!isCardScanPhase && placedNow) {
          // Ignore transient post-scan placement glitches right after a chosen Attack/Event card
          // appears (e.g. players reaching over the HUD to gather the physical scanned cards!).
          if (phase === "active_play" && nowMs < holdPlaceUntilMs) {
            return;
          }
          // Player dropped the red cube in Trigger Pad:
          // - If a post-scan Attack/highlighted action is active on the board, skip heavy camera capture so
          //   clearing the board highlight happens instantaneously!
          // - Otherwise capture full-table board photo + detections and start Xeno Turn (or Next Round after Pass).
          const hasBoardHighlights = phase === "active_play" && Boolean(
            latestSnap.match?.activePlay?.highlights?.rooms?.length
            || latestSnap.match?.activePlay?.highlights?.corridors?.length,
          );
          const extra = hasBoardHighlights ? {} : await captureCameraTurnContext(boardId, { forScanner: false });
          const res = await apiJson("/api/xeno-ai/trigger-pad", {
            boardId,
            pad: "turn",
            state: "occupied",
            transition: "placed",
            score: obs.score,
            cameraConnected: true,
            detectedKind: detectedKindFor(obs),
            ...extra,
          });
          padCameraAnnouncedBoardId = boardId;
          lastPadHeartbeatAt = nowMs;
          if (res?.snapshot) xenoHud.applySnapshot(res.snapshot);
        } else if (isActivePlayPhase && clearedNow) {
          // If the chosen Attack/Event card was revealed via `ready_to_scan` (cube dropped just to scan),
          // lifting that cube simply frees the pad — NEVER auto-hide the chosen card!
          const cardScanGate = latestSnap.match?.activePlay?.cardScan?.padGate;
          if (
            (scanStatus === "chosen" && cardScanGate === "ready_to_scan")
            || (suppressNextClearOnPlayKey && suppressNextClearOnPlayKey === activePlayKey)
          ) {
            suppressNextClearOnPlayKey = null;
            const res = await apiJson("/api/xeno-ai/trigger-pad", {
              boardId,
              pad: "turn",
              state: "empty",
              score: obs.score,
              cameraConnected: true,
              detectedKind: null,
              heartbeat: true,
            }).catch(() => null);
            padCameraAnnouncedBoardId = boardId;
            lastPadHeartbeatAt = nowMs;
            if (res?.snapshot) xenoHud.applySnapshot(res.snapshot);
            return;
          }
          // Player removed the red cube after executing -> mark action executed!
          const res = await apiJson("/api/xeno-ai/trigger-pad", {
            boardId,
            pad: "turn",
            state: "cleared",
            transition: "cleared",
            score: obs.score,
            cameraConnected: true,
            detectedKind: null,
          });
          padCameraAnnouncedBoardId = boardId;
          lastPadHeartbeatAt = nowMs;
          if (res?.snapshot) xenoHud.applySnapshot(res.snapshot);
        } else if (padCameraAnnouncedBoardId !== boardId || nowMs - lastPadHeartbeatAt > 8000 || obs.changed) {
          // Announce live camera connection so HUD & Dashboard show real-time pad occupancy & score
          const res = await apiJson("/api/xeno-ai/trigger-pad", {
            boardId,
            pad: "turn",
            state: isOccupiedNow ? "occupied" : "empty",
            score: obs.score,
            cameraConnected: true,
            detectedKind: detectedKindFor(obs),
            heartbeat: true,
          }).catch(() => null);
          padCameraAnnouncedBoardId = boardId;
          lastPadHeartbeatAt = nowMs;
          if (res?.snapshot) xenoHud.applySnapshot(res.snapshot);
        }
      } finally {
        bitmap.close();
      }
    } catch {} finally {
      padPollInFlight = false;
    }
  }

  // ── 5. Wire Event Listeners ──

  window.addEventListener("ttb:ai-provider-changed", () => {
    renderSetupBanner();
    void refreshVoiceStatus();
  });

  window.addEventListener("ttb:ai-settings-opened", () => {
    if (latestSnapshot?.supported) {
      const activeId = latestSnapshot.boardId || getSelectedBoardId();
      if (isXenoAiSupportedBoard(activeId)) {
        rulesBoardId = activeId;
        rulesBoardSnapshot = { ...latestSnapshot, boardId: activeId };
        rulesBoardFailedId = null;
        rulesBoardError = "";
      }
    }
    syncInteractiveHudOverlay();
    renderSetupBanner();
    renderSettingsPanel();
    void ensureRulesBoardSnapshot();
    void refreshVoiceStatus();
    void refreshCameraStatus();
  });

  window.addEventListener("ttb:ai-settings-closed", () => {
    syncInteractiveHudOverlay();
  });

  aiSettingsPage?.querySelector(".ai-page-body")?.addEventListener("scroll", repositionAllVisibleHoverTooltips, { passive: true });
  window.addEventListener("resize", repositionAllVisibleHoverTooltips, { passive: true });

  setupDialogCloseBtn?.addEventListener("click", () => {
    pendingActivation = false;
    pendingActivationBoardId = null;
    if (setupDialog?.open) setupDialog.close();
  });

  setupDialogGotoBtn?.addEventListener("click", () => {
    const boardId = pendingActivationBoardId;
    if (setupDialog?.open) setupDialog.close();
    openAiSettingsWizard({ fromActivation: true, boardId, startStep: 1 });
  });

  setupDialog?.addEventListener("cancel", () => {
    pendingActivation = false;
    pendingActivationBoardId = null;
  });

  function revertVoiceModelDropdown() {
    if (!voiceInstallCtx) return;
    const prevVal = voiceInstallCtx.previousModelId || "";
    const activeSel = settingsHost?.querySelector("[data-xeno-voice-model-select='1']") || voiceInstallCtx.selectEl;
    if (activeSel) activeSel.value = prevVal;
  }

  function closeVoiceInstallDialog({ revert = true } = {}) {
    if (revert) revertVoiceModelDropdown();
    if (!voiceInstallCtx?.installing) {
      voiceInstallCtx = null;
    } else {
      voiceInstallCtx = { ...voiceInstallCtx, modalHidden: true };
    }
    if (voiceInstallDialog?.open) voiceInstallDialog.close();
  }

  function setVoiceInstallStep(stepNum) {
    const stepsEl = document.getElementById("xeno-voice-install-steps");
    if (!stepsEl) return;
    for (const li of stepsEl.querySelectorAll("li[data-install-step]")) {
      const n = Number(li.dataset.installStep) || 1;
      li.classList.toggle("is-current", n === stepNum);
      li.classList.toggle("is-done", n < stepNum);
    }
  }

  function makeVoiceCheckRow({ ok, title, detail }) {
    const li = document.createElement("li");
    li.className = `ai-wizard-check${ok ? " is-ok" : " is-warn"}`;
    const icon = document.createElement("span");
    icon.className = "ai-wizard-check-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = ok ? "✓" : "✕";
    const body = document.createElement("div");
    body.className = "ai-wizard-check-body";
    const strong = document.createElement("strong");
    strong.textContent = title;
    body.append(strong);
    if (detail) {
      const sm = document.createElement("span");
      sm.textContent = detail;
      body.append(sm);
    }
    li.append(icon, body);
    return li;
  }

  function updateVoiceInstallModalProgress(vs) {
    if (!vs || !voiceInstallDialog?.open) return;
    const pct = Math.max(0, Math.min(100, Number(vs.progress) || 0));
    if (voiceInstallChecklist) voiceInstallChecklist.hidden = true;
    if (voiceInstallProgressBox) voiceInstallProgressBox.hidden = false;
    if (voiceInstallDone) voiceInstallDone.hidden = true;
    if (voiceInstallStage) voiceInstallStage.textContent = vs.stage || "Installing voice…";
    if (voiceInstallPct) voiceInstallPct.textContent = `${pct}%`;
    if (voiceInstallFill) voiceInstallFill.style.width = `${pct}%`;
    setVoiceInstallStep(pct >= 100 ? 4 : 2);
  }

  function startVoiceInstallPoll(targetModelId) {
    if (voiceInstallPollTimer) return;
    voiceInstallPollTimer = setInterval(async () => {
      try {
        const boardId = voiceInstallCtx?.targetBoardId || (isAiPageOpen() ? getEffectiveRulesBoardId() : getSelectedBoardId()) || "";
        const qs = new URLSearchParams();
        if (boardId) qs.set("boardId", boardId);
        if (targetModelId) qs.set("voiceModel", targetModelId);
        const res = await apiJson(`/api/xeno-ai/audio/status?${qs.toString()}`);
        const vs = res?.voiceStatus;
        if (!vs) return;
        if (latestSnapshot) latestSnapshot.voiceStatus = vs;
        if (rulesBoardSnapshot) rulesBoardSnapshot.voiceStatus = vs;
        updateVoiceInstallModalProgress(vs);

        const activeTarget = voiceInstallCtx?.modelId || targetModelId;
        const targetInstalled = Boolean(activeTarget && vs.models?.[activeTarget]?.installed);
        if (!vs.installing) {
          stopVoiceInstallPoll();
          if (targetInstalled && voiceInstallCtx?.modelId === activeTarget && voiceInstallCtx?.installing) {
            const targetBoardForPatch = voiceInstallCtx.targetBoardId || getEffectiveRulesBoardId();
            voiceInstallCtx = null;
            await patchXenoAudio({ voiceModel: activeTarget }, targetBoardForPatch);
            syncAudioPanelSwitches();
            if (voiceInstallDialog?.open) {
              setVoiceInstallStep(4);
              if (voiceInstallProgressBox) voiceInstallProgressBox.hidden = true;
              if (voiceInstallChecklist) voiceInstallChecklist.hidden = true;
              if (voiceInstallDone) voiceInstallDone.hidden = false;
              if (voiceInstallConfirmBtn) voiceInstallConfirmBtn.hidden = true;
              if (voiceInstallCancelBtn) voiceInstallCancelBtn.textContent = "Done";
            }
            if (isAiPageOpen()) renderSettingsPanel();
            return;
          }
          if (voiceInstallCtx?.installing) {
            voiceInstallCtx.installing = false;
            if (voiceInstallDialog?.open) {
              setVoiceInstallStep(1);
              if (voiceInstallProgressBox) voiceInstallProgressBox.hidden = true;
              if (voiceInstallChecklist) voiceInstallChecklist.hidden = false;
              if (voiceInstallError) {
                voiceInstallError.hidden = false;
                voiceInstallError.textContent = `Setup failed: ${vs.error || "Unknown error"}`;
              }
              if (voiceInstallConfirmBtn) {
                voiceInstallConfirmBtn.disabled = false;
                voiceInstallConfirmBtn.textContent = "Try again";
              }
              if (voiceInstallCancelBtn) {
                voiceInstallCancelBtn.textContent = "Cancel";
              }
            }
          }
        }
        syncAudioPanelSwitches();
        if (isAiPageOpen() && !voiceInstallDialog?.open) renderSettingsPanel();
      } catch {}
    }, 950);
  }

  function openVoiceInstallDialog(modelId, previousModelId, selectEl, targetBoardId = null) {
    const modelDef = XENO_VOICE_MODELS.find(m => m.id === modelId);
    if (!modelDef || !voiceInstallDialog) {
      if (selectEl) selectEl.value = previousModelId || "";
      return;
    }
    const effSnap = getEffectiveRulesSnapshot() || latestSnapshot;
    const st = effSnap?.voiceStatus?.models?.[modelId] ?? latestSnapshot?.voiceStatus?.models?.[modelId] ?? null;
    const isApiKeyModel = Boolean(modelDef.requiresApiKey);
    const isUnsupported = !isApiKeyModel && st && st.canInstall === false;
    const mode = isApiKeyModel ? "api-key" : (isUnsupported ? "unsupported" : "install");

    voiceInstallCtx = {
      modelId,
      previousModelId: previousModelId || "",
      selectEl,
      targetBoardId: targetBoardId || getEffectiveRulesBoardId() || getSelectedBoardId(),
      mode,
      installing: false,
      modalHidden: false,
    };

    if (voiceInstallTitle) {
      voiceInstallTitle.textContent = mode === "api-key"
        ? `Set Up ${modelDef.label}`
        : `Set Up AI Voice (${modelDef.label})`;
    }
    if (voiceInstallDesc) {
      voiceInstallDesc.textContent = mode === "api-key"
        ? "This voice uses your cloud API key — no local download needed."
        : "Automatic one-time setup so the Nemesis AI speaks directly on your table.";
    }
    if (voiceInstallChecklist) {
      voiceInstallChecklist.replaceChildren();
      voiceInstallChecklist.hidden = false;
      if (mode === "api-key") {
        voiceInstallChecklist.append(
          makeVoiceCheckRow({ ok: false, title: "API key required", detail: "Takes 10 seconds to paste in the next step" }),
          makeVoiceCheckRow({ ok: true, title: "No download needed", detail: modelDef.languages || "Multilingual" }),
        );
      } else {
        voiceInstallChecklist.append(
          makeVoiceCheckRow({
            ok: !isUnsupported,
            title: isUnsupported ? "Hardware requirements not met" : "Computer ready",
            detail: isUnsupported ? (st?.reason || modelDef.vramHint) : modelDef.vramHint,
          }),
          makeVoiceCheckRow({
            ok: true,
            title: `${modelDef.label} voice pack`,
            detail: `${modelDef.downloadSize} one-time download · ${modelDef.languages}`,
          }),
          makeVoiceCheckRow({
            ok: true,
            title: "Fully automatic",
            detail: "Everything is installed and activated for you",
          }),
        );
      }
    }
    setVoiceInstallStep(1);
    if (voiceInstallProgressBox) voiceInstallProgressBox.hidden = true;
    if (voiceInstallDone) voiceInstallDone.hidden = true;
    if (voiceInstallFill) voiceInstallFill.style.width = "0%";
    if (voiceInstallPct) voiceInstallPct.textContent = "0%";
    if (voiceInstallError) {
      voiceInstallError.hidden = true;
      voiceInstallError.textContent = "";
    }
    const effVoiceStatus = effSnap?.voiceStatus ?? latestSnapshot?.voiceStatus ?? null;
    const alreadyInstallingThis = Boolean(
      mode === "install"
      && effVoiceStatus?.installing
      && effVoiceStatus.installTarget === modelId,
    );
    if (alreadyInstallingThis) {
      voiceInstallCtx.installing = true;
      if (voiceInstallChecklist) voiceInstallChecklist.hidden = true;
      if (voiceInstallProgressBox) voiceInstallProgressBox.hidden = false;
      updateVoiceInstallModalProgress(effVoiceStatus);
      startVoiceInstallPoll(modelId);
    }
    if (voiceInstallCancelBtn) {
      voiceInstallCancelBtn.disabled = false;
      voiceInstallCancelBtn.textContent = alreadyInstallingThis
        ? "Run in background"
        : mode === "unsupported" ? "Close" : "Cancel";
    }
    if (voiceInstallConfirmBtn) {
      if (mode === "unsupported") {
        voiceInstallConfirmBtn.hidden = true;
      } else if (mode === "api-key") {
        voiceInstallConfirmBtn.hidden = false;
        voiceInstallConfirmBtn.disabled = false;
        voiceInstallConfirmBtn.textContent = "Enter API Key →";
      } else {
        voiceInstallConfirmBtn.hidden = false;
        voiceInstallConfirmBtn.disabled = alreadyInstallingThis;
        voiceInstallConfirmBtn.textContent = alreadyInstallingThis ? "Installing…" : "Start automatic setup";
      }
    }

    if (typeof voiceInstallDialog.showModal === "function" && !voiceInstallDialog.open) {
      voiceInstallDialog.showModal();
    } else {
      voiceInstallDialog.setAttribute("open", "");
    }
  }

  voiceInstallCancelBtn?.addEventListener("click", () => {
    closeVoiceInstallDialog({ revert: true });
  });

  voiceInstallDialog?.addEventListener("cancel", () => {
    closeVoiceInstallDialog({ revert: true });
  });

  voiceInstallConfirmBtn?.addEventListener("click", async () => {
    if (!voiceInstallCtx) return;
    const { modelId, mode } = voiceInstallCtx;
    const modelDef = XENO_VOICE_MODELS.find(m => m.id === modelId);
    if (!modelDef) return;

    if (mode === "api-key") {
      closeVoiceInstallDialog({ revert: true });
      if (modelDef.requiresApiKey) {
        window.TT_BEAMER_AI_ACCESS?.openApiKeyProvider?.(modelDef.requiresApiKey);
      }
      return;
    }

    if (mode !== "install" || voiceInstallCtx.installing) return;
    voiceInstallCtx.installing = true;
    if (voiceInstallConfirmBtn) {
      voiceInstallConfirmBtn.disabled = true;
      voiceInstallConfirmBtn.textContent = "Installing…";
    }
    if (voiceInstallCancelBtn) {
      voiceInstallCancelBtn.textContent = "Run in background";
    }
    if (voiceInstallError) {
      voiceInstallError.hidden = true;
      voiceInstallError.textContent = "";
    }
    setVoiceInstallStep(2);
    if (voiceInstallChecklist) voiceInstallChecklist.hidden = true;
    if (voiceInstallProgressBox) voiceInstallProgressBox.hidden = false;
    if (voiceInstallStage) voiceInstallStage.textContent = "Preparing automatic setup…";
    if (voiceInstallPct) voiceInstallPct.textContent = "5%";
    if (voiceInstallFill) voiceInstallFill.style.width = "5%";

    try {
      const effSnap = getEffectiveRulesSnapshot() || latestSnapshot;
      const profile = effSnap?.config?.audio?.voiceProfile || DEFAULT_XENO_VOICE_PROFILE;
      const res = await apiJson("/api/xeno-ai/audio/install-voice", {
        boardId: voiceInstallCtx?.targetBoardId || getEffectiveRulesBoardId() || getSelectedBoardId(),
        modelId,
        voiceProfile: profile,
      });
      if (res?.voiceStatus) {
        if (latestSnapshot) latestSnapshot.voiceStatus = res.voiceStatus;
        if (rulesBoardSnapshot) rulesBoardSnapshot.voiceStatus = res.voiceStatus;
        updateVoiceInstallModalProgress(res.voiceStatus);
      }
      startVoiceInstallPoll(modelId);
    } catch (err) {
      voiceInstallCtx.installing = false;
      if (voiceInstallError) {
        voiceInstallError.hidden = false;
        voiceInstallError.textContent = `Install failed: ${err.message}`;
      }
      if (voiceInstallConfirmBtn) {
        voiceInstallConfirmBtn.disabled = false;
        voiceInstallConfirmBtn.textContent = "Retry Install";
      }
      if (voiceInstallCancelBtn) {
        voiceInstallCancelBtn.textContent = "Cancel";
      }
    }
  });

  function formatRelativeTime(ts) {
    const ms = typeof ts === "number" ? ts : Date.parse(String(ts ?? ""));
    if (!Number.isFinite(ms) || ms <= 0) return "saved";
    const diffSec = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (diffSec < 90) return "just now";
    if (diffSec < 3600) return `${Math.round(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.round(diffSec / 3600)}h ago`;
    return `${Math.round(diffSec / 86400)}d ago`;
  }

  function getSelectedBoardId() {
    return latestSnapshot?.match?.boardId
      || document.getElementById("board-select")?.value
      || undefined;
  }

  async function enableXenoWithOptions({ boardId = getSelectedBoardId(), sessionId = null, startNew = false } = {}) {
    try {
      const snap = await apiJson("/api/xeno-ai/enable", {
        ...(boardId && { boardId }),
        enabled: true,
        ...(sessionId && { sessionId }),
        ...(startNew && { startNew: true }),
      });
      pendingActivation = false;
      pendingActivationBoardId = null;
      renderSetupBanner();
      xenoHud.applySnapshot(snap);
      schedulePadCalibration({ delayMs: 1400, clearServerPad: false, autoLock: true });
    } catch (err) {
      if (err.data?.needsCamera) {
        liveCameraConnected = false;
        if (latestSnapshot) latestSnapshot.cameraConnected = false;
        renderDashboard();
        renderTopbarStatus();
        if (isAiPageOpen()) renderSettingsPanel();
        if (dashStatus) dashStatus.textContent = err.message || "Connect a board camera first.";
        return;
      }
      if (err.data?.needsSetup || err.status === 412) {
        showSetupRequiredPopup(boardId);
        return;
      }
      throw err;
    }
  }

  function showSessionPickerDialog(sessions, boardId = getSelectedBoardId()) {
    if (!sessionDialog || !sessionListEl) {
      void runAction(() => enableXenoWithOptions({ boardId, startNew: true }));
      return;
    }
    sessionListEl.replaceChildren();
    for (const s of sessions) {
      const card = document.createElement("div");
      card.className = "xeno-session-card";

      const info = document.createElement("div");
      info.className = "xeno-session-info";
      const title = document.createElement("div");
      title.className = "xeno-session-title";
      title.textContent = `Round ${s.round} · Turn ${s.turnNumber} · ${formatRelativeTime(s.updatedAt)}`;
      const meta = document.createElement("div");
      meta.className = "xeno-session-meta";
      meta.textContent = s.lastSummary
        ? s.lastSummary.slice(0, 68)
        : `Hand ${s.handCount}/4 · Discard ${s.discardCount} · ${s.phase}`;
      info.append(title, meta);

      const actions = document.createElement("div");
      actions.className = "xeno-session-actions";
      const resumeBtn = document.createElement("button");
      resumeBtn.type = "button";
      resumeBtn.className = "rd-btn rd-btn-primary";
      resumeBtn.textContent = "Resume";
      resumeBtn.addEventListener("click", () => {
        if (sessionDialog.open) sessionDialog.close();
        void runAction(() => enableXenoWithOptions({ boardId: s.boardId || boardId, sessionId: s.matchId }));
      });
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "rd-btn rd-btn-ghost xeno-session-del";
      delBtn.title = "Delete saved session";
      delBtn.textContent = "×";
      delBtn.addEventListener("click", async () => {
        const res = await apiJson("/api/xeno-ai/sessions/delete", { matchId: s.matchId }).catch(() => null);
        card.remove();
        if (res && sessionListEl.childElementCount === 0) {
          if (sessionDialog.open) sessionDialog.close();
          void runAction(() => enableXenoWithOptions({ boardId, startNew: true }));
        }
      });
      actions.append(resumeBtn, delBtn);
      card.append(info, actions);
      sessionListEl.append(card);
    }

    if (typeof sessionDialog.showModal === "function" && !sessionDialog.open) {
      sessionDialog.showModal();
    } else {
      sessionDialog.setAttribute("open", "");
    }
  }

  sessionCancelBtn?.addEventListener("click", () => {
    if (sessionDialog?.open) sessionDialog.close();
  });

  sessionNewBtn?.addEventListener("click", () => {
    if (sessionDialog?.open) sessionDialog.close();
    void runAction(() => enableXenoWithOptions({ boardId: getSelectedBoardId(), startNew: true }));
  });

  toggleBtn?.addEventListener("click", () => {
    void runAction(async () => {
      const boardId = getSelectedBoardId();
      const next = !latestSnapshot?.enabled;
      if (!next) {
        const snap = await apiJson("/api/xeno-ai/enable", { ...(boardId && { boardId }), enabled: false });
        xenoHud.applySnapshot(snap);
        return;
      }
      // Fast path: if cached readiness already knows no provider is configured, open Setup popup immediately
      const pd = getSharedProviderData();
      if (pd?.readiness && !pd.readiness.ready) {
        showSetupRequiredPopup(boardId);
        return;
      }
      // Check for saved sessions on this board (<5ms RAM lookup) -> show Resume vs Start New Session popup!
      const qs = boardId ? `?boardId=${encodeURIComponent(boardId)}` : "";
      const sessRes = await apiJson(`/api/xeno-ai/sessions${qs}`).catch(() => null);
      const sessions = Array.isArray(sessRes?.sessions)
        ? sessRes.sessions
        : (Array.isArray(latestSnapshot?.savedSessions) ? latestSnapshot.savedSessions : []);
      if (sessions.length > 0) {
        showSessionPickerDialog(sessions, boardId);
        return;
      }
      await enableXenoWithOptions({ boardId, startNew: true });
    });
  });

  dashSection?.addEventListener("click", e => {
    const btn = e.target.closest("[data-xeno-action]");
    if (!btn) return;
    const action = btn.dataset.xenoAction;
    if (action === "recalibrate-pad") {
      padCameraAnnouncedBoardId = null;
      schedulePadCalibration({ delayMs: 1200, clearServerPad: true, autoLock: true, forceSurfaceRefresh: true });
      if (dashStatus) dashStatus.textContent = "Auto-aligning Trigger Pad ROI & learning empty surface…";
      return;
    }
    if (action === "open-ai-settings") {
      openAiSettingsWizard({ fromActivation: false, boardId: latestSnapshot?.match?.boardId, startStep: 1 });
      return;
    }
    if (action === "trigger-turn") {
      void runAction(async () => {
        activeActionKind = "turn";
        activeActionCancelled = false;
        try {
          const boardId = latestSnapshot?.match?.boardId;
          const ctx = await captureCameraTurnContext(boardId);
          if (activeActionCancelled) return;
          const res = await apiJson("/api/xeno-ai/match/turn", { boardId, ...ctx });
          if (res?.snapshot) xenoHud.applySnapshot(res.snapshot);
        } finally {
          activeActionKind = null;
          activeActionCancelled = false;
        }
      });
    } else if (action === "mark-executed") {
      void runAction(async () => {
        const boardId = latestSnapshot?.match?.boardId;
        const snap = await apiJson("/api/xeno-ai/match/executed", { boardId });
        xenoHud.applySnapshot(snap);
      });
    } else if (action === "undo-step") {
      const m = latestSnapshot?.match;
      const isScanningNow = Boolean(
        (m && (
          m.phase === "scanning"
          || m.phase === "thinking"
          || (m.phase === "card_scan" && m.activePlay?.cardScan?.status === "scanning")
        ))
        || (busyAction && (activeActionKind === "turn" || activeActionKind === "scan"))
      );
      if (isScanningNow) {
        if (undoCancelInFlight) return;
        undoCancelInFlight = true;
        activeActionCancelled = true;
        renderDashboard();
        void (async () => {
          try {
            const boardId = latestSnapshot?.match?.boardId;
            const res = await apiJson("/api/xeno-ai/match/undo", { boardId });
            if (res?.snapshot) xenoHud.applySnapshot(res.snapshot);
          } catch (err) {
            if (dashStatus) dashStatus.textContent = `Error: ${err.message}`;
          } finally {
            undoCancelInFlight = false;
            renderDashboard();
          }
        })();
      } else {
        void runAction(async () => {
          const boardId = latestSnapshot?.match?.boardId;
          const res = await apiJson("/api/xeno-ai/match/undo", { boardId });
          if (res?.snapshot) xenoHud.applySnapshot(res.snapshot);
        });
      }
    } else if (action === "redo-step") {
      void runAction(async () => {
        const boardId = latestSnapshot?.match?.boardId;
        const res = await apiJson("/api/xeno-ai/match/redo", { boardId });
        if (res?.snapshot) xenoHud.applySnapshot(res.snapshot);
      });
    } else if (action === "undo-turn") {
      void runAction(async () => {
        const boardId = latestSnapshot?.match?.boardId;
        const ctx = await captureCameraTurnContext(boardId);
        const res = await apiJson("/api/xeno-ai/match/undo-turn", { boardId, ...ctx });
        if (res?.snapshot) xenoHud.applySnapshot(res.snapshot);
      });
    } else if (action === "new-match") {
      void runAction(async () => {
        const boardId = latestSnapshot?.match?.boardId;
        const snap = await apiJson("/api/xeno-ai/match/new", { boardId });
        schedulePadCalibration({ delayMs: 2200, clearServerPad: false });
        xenoHud.applySnapshot(snap);
      });
    } else if (action === "scan-cards") {
      void runAction(async () => {
        activeActionKind = "scan";
        activeActionCancelled = false;
        try {
          const boardId = latestSnapshot?.match?.boardId;
          const slotCount = latestSnapshot?.match?.activePlay?.cardScan?.slotCount ?? 3;
          const ctx = await captureCameraTurnContext(boardId, { forScanner: true, slotCount });
          if (activeActionCancelled) return;
          const res = await apiJson("/api/xeno-ai/match/scan-cards", { boardId, ...ctx });
          if (res?.snapshot) xenoHud.applySnapshot(res.snapshot);
        } finally {
          activeActionKind = null;
          activeActionCancelled = false;
        }
      });
    }
  });

  dashChatDetails?.addEventListener("toggle", () => {
    if (dashChatDetails.open && latestSnapshot?.match?.hasUnreadQuestion) {
      void apiJson("/api/xeno-ai/match/chat-read", { boardId: latestSnapshot.match.boardId })
        .then(snap => xenoHud.applySnapshot(snap))
        .catch(() => {});
    }
    if (dashChatDetails.open) {
      dashChatInput?.focus?.();
    }
  });

  const autoResizeChatInput = () => {
    if (!dashChatInput || dashChatInput.tagName !== "TEXTAREA") return;
    dashChatInput.style.height = "auto";
    dashChatInput.style.height = `${Math.max(78, Math.min(240, dashChatInput.scrollHeight))}px`;
  };

  dashChatInput?.addEventListener("input", autoResizeChatInput);
  dashChatInput?.addEventListener("keydown", e => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      dashChatForm?.requestSubmit?.();
    }
  });

  dashChatForm?.addEventListener("submit", e => {
    e.preventDefault();
    const message = String(dashChatInput?.value || "").trim();
    if (!message || busyAction || pendingChatState) return;
    chatErrorNotice = null;
    pendingChatState = {
      id: `pending-${Date.now()}`,
      text: message,
      stage: "capturing",
      sentAt: Date.now(),
    };
    if (dashChatDetails) dashChatDetails.open = true;
    if (dashChatInput) {
      dashChatInput.value = "";
      autoResizeChatInput();
    }
    renderDashboard();
    void runAction(async () => {
      try {
        const boardId = latestSnapshot?.match?.boardId;
        const ctx = await captureCameraTurnContext(boardId);
        if (pendingChatState) {
          pendingChatState = { ...pendingChatState, stage: "thinking" };
          renderDashboard();
        }
        const res = await apiJson("/api/xeno-ai/match/chat", { boardId, message, ...ctx });
        pendingChatState = null;
        chatErrorNotice = null;
        if (res?.snapshot) xenoHud.applySnapshot(res.snapshot);
      } catch (err) {
        pendingChatState = null;
        chatErrorNotice = {
          id: `err-${Date.now()}`,
          text: `Chat-Übertragung fehlgeschlagen: ${err?.message || "Unbekannter Fehler"}`,
        };
        if (dashChatInput && !dashChatInput.value.trim()) {
          dashChatInput.value = message;
          autoResizeChatInput();
        }
        renderDashboard();
      }
    });
  });

  function formatThoughtEntryTag(entry) {
    const r = Number.isFinite(entry?.round) ? `R${entry.round}` : "";
    const t = Number.isFinite(entry?.turnNumber) ? `T${entry.turnNumber}` : "";
    const prefix = [r, t].filter(Boolean).join(" · ");
    let kind = "";
    if (entry.eventType === "card_scan") {
      kind = `CARD SCAN → ${entry.chosenCardName || entry.chosenCardId || "Card"}`;
    } else if (entry.eventType === "card_scan_empty") {
      kind = "CARD SCAN · No cards seen";
    } else if (entry.eventType === "chat") {
      kind = "CHAT REPLY";
    } else if (entry.eventType === "turn_validation_retry") {
      kind = `RETRY #${entry.attempt || 1}`;
    } else if (entry.eventType === "turn_error" || entry.eventType === "card_scan_error") {
      kind = "ERROR";
    } else {
      const act = String(entry.action || entry.decision?.action || entry.eventType || "TURN").replace(/_/g, " ").toUpperCase();
      kind = entry.mode ? `${act} (${entry.mode})` : act;
    }
    return prefix ? `${prefix} · ${kind}` : kind;
  }

  function formatThoughtTime(iso, elapsedMs) {
    const parts = [];
    if (iso) {
      try {
        const d = new Date(iso);
        if (!Number.isNaN(d.getTime())) {
          parts.push(d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }));
        }
      } catch {}
    }
    if (Number.isFinite(elapsedMs) && elapsedMs > 0) {
      parts.push(`${(elapsedMs / 1000).toFixed(1)}s`);
    }
    return parts.join(" · ");
  }

  function formatTacticalMemory(memory) {
    if (!memory) return "";
    if (typeof memory === "string") return memory.trim();
    if (typeof memory !== "object") return String(memory);
    const lines = [];
    const notes = typeof memory.strategyNotes === "string" ? memory.strategyNotes.trim() : "";
    if (notes) lines.push(`Strategy: ${notes}`);
    if (Array.isArray(memory.suspectedPlayerPlans) && memory.suspectedPlayerPlans.length) {
      const items = memory.suspectedPlayerPlans.map(s => String(s || "").trim()).filter(Boolean);
      if (items.length) lines.push(`Player plans: ${items.join("; ")}`);
    }
    if (Array.isArray(memory.intruderTracking) && memory.intruderTracking.length) {
      const items = memory.intruderTracking.map(s => String(s || "").trim()).filter(Boolean);
      if (items.length) lines.push(`Intruders: ${items.join("; ")}`);
    }
    if (Array.isArray(memory.revealedRooms) && memory.revealedRooms.length) {
      const rooms = memory.revealedRooms
        .map(r => (r && typeof r === "object" ? `${r.room || "?"} ${r.tileName || ""}`.trim() : String(r || "").trim()))
        .filter(Boolean);
      if (rooms.length) lines.push(`Rooms: ${rooms.join(", ")}`);
    } else if (memory.revealedRooms && typeof memory.revealedRooms === "object") {
      const rooms = Object.entries(memory.revealedRooms)
        .filter(([k, v]) => k && v)
        .map(([k, v]) => `${k} ${v}`);
      if (rooms.length) lines.push(`Rooms: ${rooms.join(", ")}`);
    }
    return lines.join("\n");
  }

  async function refreshThoughtsViewer({ force = false } = {}) {
    if (!dashThoughtsList || !latestSnapshot?.allowThoughtViewer) return;
    if (!thoughtsPanelOpen && !force) return;
    if (thoughtsFetchInFlight) return;
    thoughtsFetchInFlight = true;
    try {
      const matchId = thoughtsScope === "match" ? (latestSnapshot?.match?.matchId || "") : "";
      const qs = new URLSearchParams({ limit: "200" });
      if (matchId) qs.set("matchId", matchId);
      const data = await apiJson(`/api/xeno-ai/thoughts?${qs.toString()}`).catch(() => null);
      const rawEntries = Array.isArray(data?.entries) ? data.entries : [];
      const visibleEntries = rawEntries.filter(e => Boolean(e?.thoughtProcess || formatTacticalMemory(e?.tacticalMemory) || e?.error));

      if (dashThoughtsCount) {
        dashThoughtsCount.textContent = String(visibleEntries.length);
        dashThoughtsCount.hidden = visibleEntries.length === 0;
      }

      const renderKey = `${thoughtsScope}|${matchId}|${visibleEntries.length}|${visibleEntries.at(-1)?.timestamp || ""}`;
      if (!force && renderKey === lastThoughtsRenderKey) return;
      lastThoughtsRenderKey = renderKey;

      const wasNearBottom = dashThoughtsList.scrollHeight - dashThoughtsList.scrollTop - dashThoughtsList.clientHeight < 36;
      const prevScrollTop = dashThoughtsList.scrollTop;

      dashThoughtsList.replaceChildren();
      if (!visibleEntries.length) {
        const empty = document.createElement("div");
        empty.className = "xeno-thoughts-empty";
        empty.textContent = thoughtsScope === "match"
          ? "No AI thoughts recorded for this match yet. Trigger an Intruder turn to see its reasoning here."
          : "No AI thought logs recorded yet.";
        dashThoughtsList.append(empty);
        return;
      }

      for (const entry of visibleEntries) {
        const card = document.createElement("article");
        const isErr = entry.eventType === "turn_error" || entry.eventType === "card_scan_error" || Boolean(entry.error);
        card.className = `xeno-thought-card${isErr ? " is-error" : ""}`;

        const head = document.createElement("div");
        head.className = "xeno-thought-card-head";
        const tag = document.createElement("span");
        tag.className = "xeno-thought-card-tag";
        tag.textContent = formatThoughtEntryTag(entry);
        const time = document.createElement("span");
        time.className = "xeno-thought-card-time";
        time.textContent = formatThoughtTime(entry.timestamp, entry.elapsedMs);
        head.append(tag, time);
        card.append(head);

        const body = document.createElement("div");
        body.className = "xeno-thought-card-body";
        body.textContent = entry.thoughtProcess || entry.error || "(No reasoning text)";
        card.append(body);

        const formattedMem = formatTacticalMemory(entry.tacticalMemory);
        if (formattedMem) {
          const mem = document.createElement("div");
          mem.className = "xeno-thought-card-memory";
          mem.textContent = formattedMem;
          card.append(mem);
        }
        dashThoughtsList.append(card);
      }

      if (wasNearBottom || prevScrollTop === 0) {
        dashThoughtsList.scrollTop = dashThoughtsList.scrollHeight;
      } else {
        dashThoughtsList.scrollTop = prevScrollTop;
      }
    } finally {
      thoughtsFetchInFlight = false;
    }
  }

  dashThoughtsToggle?.addEventListener("click", () => {
    if (!latestSnapshot?.allowThoughtViewer) return;
    thoughtsPanelOpen = !thoughtsPanelOpen;
    renderDashboard();
    if (thoughtsPanelOpen) {
      void refreshThoughtsViewer({ force: true });
    }
  });

  dashThoughtsScopeMatch?.addEventListener("click", () => {
    thoughtsScope = "match";
    lastThoughtsRenderKey = "";
    renderDashboard();
    void refreshThoughtsViewer({ force: true });
  });

  dashThoughtsScopeAll?.addEventListener("click", () => {
    thoughtsScope = "all";
    lastThoughtsRenderKey = "";
    renderDashboard();
    void refreshThoughtsViewer({ force: true });
  });

  dashThoughtsRefresh?.addEventListener("click", () => {
    lastThoughtsRenderKey = "";
    void refreshThoughtsViewer({ force: true });
  });

  async function refreshDebugOutput() {
    if (!dashDebugDetails?.open || !dashDebugPre) return;
    try {
      const [dbg, logs] = await Promise.all([
        apiJson("/api/xeno-ai/state?debug=1"),
        latestSnapshot?.allowThoughtViewer ? apiJson("/api/xeno-ai/logs?limit=12").catch(() => null) : Promise.resolve(null),
      ]);
      if (dashThoughtFeed) {
        dashThoughtFeed.replaceChildren();
        dashThoughtFeed.hidden = !latestSnapshot?.allowThoughtViewer;
        if (latestSnapshot?.allowThoughtViewer) {
          const recent = (logs?.entries ?? []).slice(-5).reverse();
          for (const entry of recent) {
            if (!entry?.thoughtProcess) continue;
            const card = document.createElement("div");
            card.className = "xeno-thought-item";
            const meta = document.createElement("div");
            meta.className = "xeno-thought-meta";
            meta.textContent = formatThoughtEntryTag(entry);
            const body = document.createElement("div");
            body.textContent = entry.thoughtProcess;
            card.append(meta, body);
            dashThoughtFeed.append(card);
          }
        }
      }
      const combined = {
        ...(dbg.debug ?? { note: "Debug only available on localhost." }),
        ...(logs?.ok ? { thoughtLogFile: logs.logPath, recentThoughts: logs.entries } : {}),
      };
      dashDebugPre.textContent = JSON.stringify(combined, null, 2);
    } catch (err) {
      dashDebugPre.textContent = err.message;
    }
  }

  dashDebugDetails?.addEventListener("toggle", () => {
    void refreshDebugOutput();
  });

  xenoHud.subscribe(snap => {
    const prevCfgKey = JSON.stringify(latestSnapshot?.config ?? null);
    const prevVoiceKey = JSON.stringify(latestSnapshot?.voiceStatus ?? null);
    const prevVis = Boolean(latestSnapshot?.showInDashboard);
    const prevThoughtAllowed = Boolean(latestSnapshot?.allowThoughtViewer);
    latestSnapshot = snap;
    const snapBoardId = snap?.boardId || getSelectedBoardId();
    if (snap?.supported && isXenoAiSupportedBoard(snapBoardId)) {
      if (!isAiPageOpen() || !rulesBoardId || rulesBoardId === snapBoardId) {
        rulesBoardId = snapBoardId;
        rulesBoardSnapshot = { ...snap, boardId: snapBoardId };
      }
    }

    // Only recreate the Trigger Pad detector when sensitivity/timing config actually changes —
    // never wipe the calibrated baseline on routine state or heartbeat snapshots!
    const tz = snap?.config?.triggerZone;
    const nextTzKey = tz ? JSON.stringify([tz.sensitivity, tz.occupyStableMs, tz.clearStableMs]) : null;
    if (tz && nextTzKey !== prevTriggerZoneKey) {
      prevTriggerZoneKey = nextTzKey;
      const th = Math.max(0.22, 0.44 - tz.sensitivity * 0.26);
      detector = createTriggerPadDetector({
        threshold: th,
        occupyStableMs: tz.occupyStableMs,
        clearStableMs: Math.max(1500, tz.clearStableMs || 1500),
        minOccupyFrames: 2,
        minClearFrames: 3,
        calibrationFrames: 4,
        requireRedMarker: true,
      });
      detector.resetBaseline({ settleDelayMs: 2200 });
    }

    const nextBoardId = snap?.match?.boardId ?? null;
    const nextLayoutKey = computeHudLayoutKey(snap?.config?.hudLayout);
    if (nextBoardId !== prevMatchBoardId) {
      prevMatchBoardId = nextBoardId;
      padCameraAnnouncedBoardId = null;
      schedulePadCalibration({ delayMs: 1400, clearServerPad: false, autoLock: true });
    } else if (nextLayoutKey && prevHudLayoutKey && nextLayoutKey !== prevHudLayoutKey && !hudInteractState?.dragging) {
      schedulePadCalibration({ delayMs: 1200, clearServerPad: true, autoLock: true });
    }
    prevHudLayoutKey = nextLayoutKey;

    renderDashboard();
    if (
      JSON.stringify(snap?.config ?? null) !== prevCfgKey
      || JSON.stringify(snap?.voiceStatus ?? null) !== prevVoiceKey
      || Boolean(snap?.showInDashboard) !== prevVis
      || Boolean(snap?.allowThoughtViewer) !== prevThoughtAllowed
    ) {
      if (!voiceInstallDialog?.open) renderSettingsPanel();
    }
    if (snap?.allowThoughtViewer === true && thoughtsPanelOpen) {
      void refreshThoughtsViewer();
    }
    if (dashDebugDetails?.open) {
      void refreshDebugOutput();
    }
  });

  // Keep Dashboard interactive HUD overlay cleanly synchronized with View & Align mode changes
  const viewObserver = new MutationObserver(() => {
    syncInteractiveHudOverlay();
    if (isDashboardViewActive()) window.TT_BEAMER_AI_ACCESS?.stopPolling?.();
  });
  const cpEl = document.getElementById("control-panel");
  if (cpEl) viewObserver.observe(cpEl, { attributes: true, attributeFilter: ["data-active-view"] });
  const alignBtnEl = document.getElementById("align-mode-button");
  if (alignBtnEl) viewObserver.observe(alignBtnEl, { attributes: true, attributeFilter: ["aria-pressed"] });

  // Initial fetch & camera trigger poll loop (400ms interval, no-ops immediately when disabled or same frame)
  void apiJson("/api/xeno-ai/state").then(snap => xenoHud.applySnapshot(snap)).catch(() => {});
  void refreshCameraStatus();
  setInterval(() => { void pollTriggerPadOnce(); }, 400);
  setInterval(() => {
    if (isAiPageOpen() || latestSnapshot?.supported) void refreshCameraStatus();
  }, 3500);
}
