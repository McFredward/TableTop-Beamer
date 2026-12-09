// Dashboard controls, Settings provider/auth UI, interactive HUD positioning, and
// camera Trigger Pad / Card Scanner loop for the optional Nemesis AI Xeno Player module.

import xenoHud, { getCardScannerSubRect } from "../render/runtime-xeno-hud.js";
import {
  DEFAULT_XENO_AI_HUD_LAYOUT,
  computeMovedXenoHudLayout,
  computeResizedXenoHudLayout,
} from "../../lib/domain/xeno-ai.js";
import {
  buildAnnotatedBoardJpeg,
  buildCardScannerCropJpeg,
  createTriggerPadDetector,
  hudSubRectCorners,
  mapProjectorRectToCamera,
  sampleCameraPatchFromBitmap,
  summarizeBoardDetections,
} from "../vision/xeno-trigger-observer.js";
import { readBoardObjects, readCameraBitmap, registerCameraBoard } from "../vision/camera-board-readings.js";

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

const isFinalOutput =
  window.TT_BEAMER_RUNTIME_ENV?.resolveOutputRoleFromLocation?.() === "final-output" ||
  /^\/(output|ssr)(\/|$)/.test(location.pathname);

if (!isFinalOutput) {
  const dashSection = document.getElementById("xeno-ai-dashboard-panel");
  const toggleBtn = document.getElementById("xeno-ai-switch");
  const toggleIndicator = document.getElementById("xeno-ai-indicator");
  const dashBody = document.getElementById("xeno-ai-dashboard-body");
  const dashStatus = document.getElementById("xeno-ai-status-line");
  const dashDirective = document.getElementById("xeno-ai-directive");
  const dashStats = document.getElementById("xeno-ai-stats");
  const dashScanBox = document.getElementById("xeno-ai-card-scan-box");
  const dashDebugPre = document.getElementById("xeno-ai-debug-output");
  const dashDebugDetails = document.getElementById("xeno-ai-debug-details");
  const settingsHost = document.getElementById("xeno-ai-settings-host");
  const setupBanner = document.getElementById("xeno-ai-setup-banner");

  let latestSnapshot = null;
  let providerData = null;
  let cardCatalog = null;
  let positioningActive = false;
  let hudInteractState = null; // { overlay, box, label, layout, dragging, clamped, lastPreviewAt, previewTimer }
  let busyAction = false;
  let verifyBusy = false;
  let verifyFeedback = null; // { providerId, tone: "ok"|"checking"|"error", message }
  let pendingActivation = false;
  let pendingActivationBoardId = null;
  let setupRedirectReason = null;
  let draftApiKeyByProvider = Object.create(null);
  let detector = createTriggerPadDetector();
  let lastTriggerFrameId = null;
  let cachedRegistration = null; // { boardId, board, registration, width, height }
  let cachedSurface = null;
  let cachedSurfaceBoardId = null;

  function isDashboardViewActive() {
    const cp = document.getElementById("control-panel");
    const activeView = cp?.dataset?.activeView;
    if (activeView && activeView !== "dashboard") return false;
    const alignBtn = document.getElementById("align-mode-button");
    if (alignBtn?.getAttribute("aria-pressed") === "true") return false;
    return true;
  }

  function openAiSettingsTab({ fromActivation = false, boardId = null, reason = null } = {}) {
    if (fromActivation) {
      pendingActivation = true;
      pendingActivationBoardId = boardId || latestSnapshot?.match?.boardId || null;
      setupRedirectReason = reason || "Zum Aktivieren des AI Xeno Players wird ein geprüfter API-Key oder ein angemeldeter Abo-Account (Claude Code, Codex oder Antigravity) benötigt.";
    }
    const openSettingsBtn = document.getElementById("open-settings-view");
    const aiSubtabBtn = document.getElementById("settings-subtab-ai");
    openSettingsBtn?.click();
    aiSubtabBtn?.click();
    renderSetupBanner();
    void refreshProviderData().then(() => {
      const focusTarget = settingsHost?.querySelector("input[type='password'], button[data-xeno-auth-primary]");
      focusTarget?.focus?.();
    });
  }

  function returnToDashboardAndActivate() {
    const targetBoard = pendingActivationBoardId;
    pendingActivation = false;
    pendingActivationBoardId = null;
    setupRedirectReason = null;
    renderSetupBanner();
    void runAction(async () => {
      const snap = await apiJson("/api/xeno-ai/enable", {
        ...(targetBoard && { boardId: targetBoard }),
        enabled: true,
      });
      xenoHud.applySnapshot(snap);
      document.getElementById("open-dashboard-view")?.click();
    });
  }

  function renderSetupBanner() {
    if (!setupBanner) return;
    const ready = Boolean(providerData?.readiness?.ready);
    if (!pendingActivation && !setupRedirectReason) {
      setupBanner.hidden = true;
      setupBanner.replaceChildren();
      return;
    }
    setupBanner.hidden = false;
    setupBanner.classList.toggle("is-ready", ready);
    setupBanner.replaceChildren();

    const msg = document.createElement("div");
    if (ready) {
      const activeId = providerData?.activeProvider;
      const st = providerData?.statuses?.[activeId];
      msg.textContent = `✓ KI-Zugang bereit (${st?.accountLabel || activeId}). Du kannst den AI Xeno Player jetzt direkt aktivieren.`;
      const row = document.createElement("div");
      row.className = "xeno-auth-row";
      const activateBtn = document.createElement("button");
      activateBtn.type = "button";
      activateBtn.className = "rd-btn rd-btn-primary";
      activateBtn.dataset.xenoSetupActivate = "1";
      activateBtn.textContent = "AI Xeno Player aktivieren & zum Dashboard";
      activateBtn.addEventListener("click", returnToDashboardAndActivate);
      row.append(activateBtn);
      setupBanner.append(msg, row);
    } else {
      msg.textContent = setupRedirectReason || "Bitte hinterlege zuerst einen API-Key oder melde dich mit deinem Claude Code, Codex oder Antigravity Abo an.";
      setupBanner.append(msg);
    }
  }

  // ── 1. Dashboard Rendering ──

  function renderDashboard() {
    if (!dashSection || !toggleBtn) return;
    const snap = latestSnapshot;
    const supported = Boolean(snap?.supported);
    dashSection.hidden = !supported;
    if (!supported) {
      stopPositioningOverlay();
      return;
    }
    const enabled = Boolean(snap.enabled);
    toggleBtn.disabled = busyAction;
    toggleBtn.setAttribute("aria-checked", String(enabled));
    toggleBtn.classList.toggle("rd-btn-primary", enabled);
    toggleBtn.classList.toggle("rd-btn-ghost", !enabled);
    if (toggleIndicator) toggleIndicator.textContent = enabled ? "On" : "Off";
    if (dashBody) dashBody.hidden = !enabled;
    if (!enabled) {
      stopPositioningOverlay();
      return;
    }
    syncInteractiveHudOverlay();

    const m = snap.match;
    if (m && dashStats) {
      const padTag = m.triggerPad?.cameraConnected
        ? `Pad: ${m.triggerPad.state}`
        : "Pad: Manual";
      dashStats.textContent = `Round ${m.round} · Hand ${m.handCount}/${m.handLimit} · Deck ${m.deckCount}/10 · Discard ${m.discardCount} · ${padTag}`;
    }
    if (m && dashStatus) {
      const phaseLabel = {
        standby: "Standby — place marker or click Trigger Turn",
        scanning: "Scanning board image…",
        thinking: "Hive Mind is deciding its move…",
        card_scan: "Waiting for physical cards in scanner slots…",
        active_play: "Action active — execute on board, then remove marker",
        passed: "Passed this round",
        error: `Error: ${m.lastError || "AI request failed"}`,
      }[m.phase] || m.phase;
      dashStatus.textContent = phaseLabel;
    }
    if (dashDirective) {
      if (m?.activePlay?.publicDirective) {
        dashDirective.hidden = false;
        dashDirective.textContent = m.activePlay.publicDirective;
      } else {
        dashDirective.hidden = true;
        dashDirective.textContent = "";
      }
    }

    // Card Scanner manual/camera controls
    if (dashScanBox) {
      const scan = m?.activePlay?.cardScan;
      if (m?.phase === "card_scan" && scan) {
        dashScanBox.hidden = false;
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

    const posBtn = dashSection.querySelector("[data-xeno-action='position-hud']");
    if (posBtn) {
      posBtn.classList.toggle("rd-btn-primary", positioningActive);
      posBtn.textContent = positioningActive ? "Done Positioning" : "Position HUD";
    }
  }

  async function renderManualCardPicker(scan) {
    const pickerHost = dashScanBox?.querySelector(".xeno-manual-scan-picker");
    if (!pickerHost) return;
    if (!cardCatalog) {
      cardCatalog = await apiJson("/api/xeno-ai/catalog").catch(() => null);
    }
    const list = scan.kind === "attack" ? (cardCatalog?.attackCards ?? []) : (cardCatalog?.eventCards ?? []);
    if (pickerHost.dataset.kind === scan.kind && pickerHost.childElementCount > 0) return;
    pickerHost.dataset.kind = scan.kind;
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
      hudInteractState.layout = { ...xenoHud.getActiveHudLayout() };
      applyHudBoxGeometry(hudInteractState, false);
    }
  }

  function applyHudBoxGeometry(st, clamped = false) {
    const l = st.layout;
    st.box.style.left = `${l.x * 100}%`;
    st.box.style.top = `${l.y * 100}%`;
    st.box.style.width = `${l.width * 100}%`;
    st.box.style.height = `${l.height * 100}%`;
    st.box.style.transform = l.rotationDeg ? `rotate(${l.rotationDeg}deg)` : "";
    st.box.classList.toggle("is-clamped", Boolean(clamped));
    st.box.classList.toggle("is-near-top", l.y < 0.06);
    const wPct = Math.round(l.width * 100);
    const hPct = Math.round(l.height * 100);
    const rotTag = l.rotationDeg ? ` · ${Math.round(l.rotationDeg)}°` : "";
    st.label.textContent = `${wPct}% × ${hPct}%${rotTag}${clamped ? " (LIMIT)" : ""}`;
    xenoHud.setLocalLayoutOverride(l);
  }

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
        xenoHud.setLocalLayoutOverride(null);
        xenoHud.applySnapshot(snap);
        detector.resetBaseline();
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
      applyHudBoxGeometry(st, false);
      void persistLayout();
    });
    resetBtn.addEventListener("click", e => {
      e.stopPropagation();
      st.layout = { ...DEFAULT_XENO_AI_HUD_LAYOUT, triggerPad: { ...DEFAULT_XENO_AI_HUD_LAYOUT.triggerPad } };
      applyHudBoxGeometry(st, false);
      void persistLayout();
    });

    box.addEventListener("pointerdown", e => {
      if (e.target.closest(".xeno-hud-rot-btn")) return;
      const handleEl = e.target.closest(".xeno-hud-handle");
      e.preventDefault();
      e.stopPropagation();
      const rect = overlay.getBoundingClientRect();
      if (!rect.width || !rect.height) return;

      const startX = e.clientX;
      const startY = e.clientY;
      const origLayout = { ...st.layout };
      const handleDir = handleEl?.dataset?.handle || null;

      st.dragging = true;
      box.classList.add("is-dragging");
      const captureTarget = handleEl || box;
      try { captureTarget.setPointerCapture(e.pointerId); } catch {}

      const onMove = ev => {
        const dxPx = ev.clientX - startX;
        const dyPx = ev.clientY - startY;
        if (handleDir) {
          const res = computeResizedXenoHudLayout(origLayout, handleDir, dxPx, dyPx, rect.width, rect.height);
          st.layout = res.layout;
          applyHudBoxGeometry(st, res.hitLimit);
        } else {
          const res = computeMovedXenoHudLayout(origLayout, dxPx / rect.width, dyPx / rect.height);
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
        box.classList.remove("is-dragging", "is-clamped");
        applyHudBoxGeometry(st, false);
        void persistLayout();
      };

      captureTarget.addEventListener("pointermove", onMove);
      captureTarget.addEventListener("pointerup", onEnd);
      captureTarget.addEventListener("pointercancel", onEnd);
    });
  }

  // ── 3. Settings UI (Dedicated AI Tab: Providers, Subscriptions, Auto-Verify, Rules) ──

  async function refreshProviderData() {
    try {
      providerData = await apiJson("/api/xeno-ai/providers");
    } catch (err) {
      providerData = { remoteBlocked: true, error: err.message };
    }
    renderSetupBanner();
    renderSettingsPanel();
  }

  async function verifyProviderNow(providerId, { activate = true } = {}) {
    if (verifyBusy) return;
    verifyBusy = true;
    verifyFeedback = {
      providerId,
      tone: "checking",
      message: "⟳ Prüfe Account & Modellzugriff…",
    };
    renderSettingsPanel();
    try {
      const res = await apiJson("/api/xeno-ai/providers/verify", { providerId, activate });
      providerData = res;
      const v = res.verification;
      verifyFeedback = {
        providerId,
        tone: "ok",
        message: `✓ Verbindung erfolgreich geprüft (${v?.model || res.activeModel}, ${v?.elapsedMs ?? "?"} ms)`,
      };
    } catch (err) {
      if (err.data?.statuses) providerData = err.data;
      verifyFeedback = {
        providerId,
        tone: "error",
        message: `✕ Prüfung fehlgeschlagen: ${err.message}`,
      };
    } finally {
      verifyBusy = false;
      renderSetupBanner();
      renderSettingsPanel();
    }
  }

  function renderSettingsPanel() {
    if (!settingsHost) return;
    settingsHost.replaceChildren();

    // A) AI Provider & Auth section
    const provBox = document.createElement("div");
    provBox.className = "xeno-settings-group";

    if (providerData?.remoteBlocked) {
      const p = document.createElement("p");
      p.className = "settings-hint";
      p.textContent = "AI provider credentials & subscription logins can only be configured locally on the TT-Beamer server host (127.0.0.1).";
      provBox.append(p);
    } else if (providerData?.statuses) {
      const activeId = providerData.activeProvider;
      const activeStatus = providerData.statuses[activeId];

      const provLabel = document.createElement("label");
      provLabel.textContent = "AI Provider (API Key or Subscription)";
      const provSelect = document.createElement("select");
      const subGroup = document.createElement("optgroup");
      subGroup.label = "Subscriptions (CLI Login)";
      const apiGroup = document.createElement("optgroup");
      apiGroup.label = "Direct API Keys";
      for (const item of providerData.summary.catalog) {
        const st = providerData.statuses[item.id];
        const mark = st?.verified ? "✓ " : st?.authenticated ? "• " : "";
        const opt = new Option(`${mark}${item.label}`, item.id, false, item.id === activeId);
        (item.kind === "subscription" ? subGroup : apiGroup).append(opt);
      }
      provSelect.append(subGroup, apiGroup);
      provSelect.disabled = verifyBusy;
      provSelect.addEventListener("change", async () => {
        const chosen = provSelect.value;
        verifyFeedback = null;
        providerData = await apiJson("/api/xeno-ai/providers/settings", { provider: chosen });
        renderSetupBanner();
        renderSettingsPanel();
        // First-time selection of an authenticated but unverified provider -> verify automatically!
        const nextSt = providerData?.statuses?.[chosen];
        if (nextSt?.authenticated && !nextSt?.verified) {
          void verifyProviderNow(chosen, { activate: true });
        }
      });
      provLabel.append(provSelect);
      provBox.append(provLabel);

      // Verification / connection status banner
      const statusP = document.createElement("p");
      const fb = verifyFeedback && verifyFeedback.providerId === activeId ? verifyFeedback : null;
      if (fb) {
        statusP.className = `xeno-verify-status is-${fb.tone}`;
        statusP.textContent = fb.message;
      } else if (activeStatus?.verified) {
        statusP.className = "xeno-verify-status is-ok";
        const ms = activeStatus.verification?.elapsedMs ? ` (${activeStatus.verification.elapsedMs} ms)` : "";
        statusP.textContent = `✓ Geprüft & verbunden · ${activeStatus.accountLabel || activeStatus.detail || ""}${ms}`;
      } else if (activeStatus?.authenticated) {
        statusP.className = "xeno-verify-status";
        statusP.textContent = `● Hinterlegt (noch nicht geprüft) · ${activeStatus.detail || ""}`;
      } else {
        statusP.className = "xeno-verify-status";
        statusP.textContent = `○ Nicht verbunden · ${activeStatus?.detail || ""}`;
      }
      provBox.append(statusP);

      // Auth controls for chosen provider
      const authRow = document.createElement("div");
      authRow.className = "xeno-auth-row";
      if (activeStatus?.kind === "api-key") {
        const keyInput = document.createElement("input");
        keyInput.type = "password";
        keyInput.autocomplete = "off";
        keyInput.value = draftApiKeyByProvider[activeId] ?? "";
        keyInput.disabled = verifyBusy;
        keyInput.placeholder = activeStatus.authenticated
          ? `Gespeichert (${activeStatus.accountLabel}) — neuen Key zum Ersetzen eingeben`
          : "API-Key einfügen (wird beim Speichern automatisch geprüft)";
        keyInput.addEventListener("input", () => {
          draftApiKeyByProvider[activeId] = keyInput.value;
        });

        const saveAndVerify = async () => {
          const candidate = keyInput.value.trim();
          if (!candidate || verifyBusy) return;
          verifyBusy = true;
          verifyFeedback = {
            providerId: activeId,
            tone: "checking",
            message: "⟳ Prüfe API-Key & Modellzugriff…",
          };
          renderSettingsPanel();
          try {
            const res = await apiJson("/api/xeno-ai/providers/api-key", {
              providerId: activeId,
              apiKey: candidate,
              verify: true,
              activate: true,
            });
            providerData = res;
            delete draftApiKeyByProvider[activeId];
            const v = res.verification;
            verifyFeedback = {
              providerId: activeId,
              tone: "ok",
              message: `✓ API-Key gültig & gespeichert (${v?.model || res.activeModel}, ${v?.elapsedMs ?? "?"} ms)`,
            };
          } catch (err) {
            verifyFeedback = {
              providerId: activeId,
              tone: "error",
              message: `✕ Ungültiger API-Key / Prüfung fehlgeschlagen: ${err.message}`,
            };
          } finally {
            verifyBusy = false;
            renderSetupBanner();
            renderSettingsPanel();
            if (verifyFeedback?.tone === "error") {
              settingsHost?.querySelector("input[type='password']")?.focus?.();
            }
          }
        };

        keyInput.addEventListener("keydown", e => {
          if (e.key === "Enter") {
            e.preventDefault();
            void saveAndVerify();
          }
        });

        const saveBtn = document.createElement("button");
        saveBtn.type = "button";
        saveBtn.className = "rd-btn rd-btn-primary";
        saveBtn.dataset.xenoAuthPrimary = "1";
        saveBtn.disabled = verifyBusy;
        saveBtn.textContent = verifyBusy ? "Prüfe…" : "Prüfen & Speichern";
        saveBtn.addEventListener("click", () => void saveAndVerify());

        const clearBtn = document.createElement("button");
        clearBtn.type = "button";
        clearBtn.className = "rd-btn rd-btn-ghost";
        clearBtn.disabled = verifyBusy;
        clearBtn.textContent = "Clear";
        clearBtn.addEventListener("click", async () => {
          delete draftApiKeyByProvider[activeId];
          verifyFeedback = null;
          providerData = await apiJson("/api/xeno-ai/providers/api-key", {
            providerId: activeId,
            clear: true,
          });
          renderSetupBanner();
          renderSettingsPanel();
        });
        authRow.append(keyInput, saveBtn, clearBtn);
      } else {
        const loginBtn = document.createElement("button");
        loginBtn.type = "button";
        loginBtn.className = "rd-btn rd-btn-primary";
        loginBtn.dataset.xenoAuthPrimary = "1";
        loginBtn.disabled = verifyBusy;
        loginBtn.textContent = activeStatus?.authenticated ? "Re-authenticate" : "Sign In";
        const loginOut = document.createElement("p");
        loginOut.className = "settings-hint";
        loginBtn.addEventListener("click", async () => {
          loginBtn.disabled = true;
          loginOut.textContent = "Starte offiziellen CLI-Login…";
          try {
            const res = await apiJson("/api/xeno-ai/providers/login", { providerId: activeId });
            loginOut.replaceChildren();
            if (res.url) {
              const a = document.createElement("a");
              a.href = res.url;
              a.target = "_blank";
              a.rel = "noopener noreferrer";
              a.textContent = "Open Sign-In Page";
              loginOut.append(a);
              if (res.code) loginOut.append(` · Code: ${res.code}`);
            } else {
              loginOut.textContent = res.message || res.output || "Login gestartet — im Browser/Terminal abschließen, danach auf 'Prüfen & Aktualisieren' klicken.";
            }
            if (res.status === "authenticated") {
              void verifyProviderNow(activeId, { activate: true });
            }
          } catch (err) {
            loginOut.textContent = `Login error: ${err.message}`;
          } finally {
            loginBtn.disabled = false;
          }
        });
        const refreshBtn = document.createElement("button");
        refreshBtn.type = "button";
        refreshBtn.className = "rd-btn rd-btn-ghost";
        refreshBtn.disabled = verifyBusy;
        refreshBtn.textContent = "Prüfen & Aktualisieren";
        refreshBtn.addEventListener("click", async () => {
          await refreshProviderData();
          const st = providerData?.statuses?.[activeId];
          if (st?.authenticated) {
            await verifyProviderNow(activeId, { activate: true });
          } else {
            verifyFeedback = {
              providerId: activeId,
              tone: "error",
              message: `✕ Noch nicht angemeldet: ${st?.detail || "Bitte zuerst anmelden."}`,
            };
            renderSettingsPanel();
          }
        });
        const logoutBtn = document.createElement("button");
        logoutBtn.type = "button";
        logoutBtn.className = "rd-btn rd-btn-ghost";
        logoutBtn.disabled = verifyBusy;
        logoutBtn.textContent = "Sign Out";
        logoutBtn.addEventListener("click", async () => {
          verifyFeedback = null;
          await apiJson("/api/xeno-ai/providers/logout", { providerId: activeId });
          await refreshProviderData();
        });
        authRow.append(loginBtn, refreshBtn, logoutBtn);
        provBox.append(authRow, loginOut);
      }
      if (activeStatus?.kind === "api-key") provBox.append(authRow);

      // Model & Effort selectors + Test Connection
      const modelLabel = document.createElement("label");
      modelLabel.textContent = "Model";
      const modelSelect = document.createElement("select");
      const models = activeStatus?.models ?? [];
      const curModel = providerData.activeModel;
      if (curModel && !models.includes(curModel)) modelSelect.add(new Option(curModel, curModel, true, true));
      for (const m of models) modelSelect.add(new Option(m, m, false, m === curModel));
      modelSelect.addEventListener("change", async () => {
        providerData = await apiJson("/api/xeno-ai/providers/settings", { model: modelSelect.value });
        renderSettingsPanel();
      });
      modelLabel.append(modelSelect);
      provBox.append(modelLabel);

      const effortLabel = document.createElement("label");
      effortLabel.textContent = "Reasoning Effort";
      const effortSelect = document.createElement("select");
      for (const e of ["low", "medium", "high"]) {
        effortSelect.add(new Option(e, e, false, e === providerData.effort));
      }
      effortSelect.addEventListener("change", async () => {
        providerData = await apiJson("/api/xeno-ai/providers/settings", { effort: effortSelect.value });
        renderSettingsPanel();
      });
      effortLabel.append(effortSelect);
      provBox.append(effortLabel);

      const testRow = document.createElement("div");
      testRow.className = "xeno-auth-row";
      const testBtn = document.createElement("button");
      testBtn.type = "button";
      testBtn.className = "rd-btn rd-btn-ghost";
      testBtn.disabled = verifyBusy;
      testBtn.textContent = "Test AI Connection";
      const testStatus = document.createElement("span");
      testStatus.className = "settings-hint";
      testBtn.addEventListener("click", async () => {
        testBtn.disabled = true;
        testStatus.textContent = "Pinging Hive Mind…";
        try {
          const r = await apiJson("/api/xeno-ai/providers/test", { providerId: activeId });
          if (r?.statuses) providerData = r;
          testStatus.textContent = `✓ ${r.reply} (${r.elapsedMs} ms)`;
          verifyFeedback = {
            providerId: activeId,
            tone: "ok",
            message: `✓ Verbindung erfolgreich geprüft (${r.model || activeId}, ${r.elapsedMs} ms)`,
          };
          renderSetupBanner();
          renderSettingsPanel();
        } catch (err) {
          testStatus.textContent = `✗ ${err.message}`;
        } finally {
          testBtn.disabled = false;
        }
      });
      testRow.append(testBtn, testStatus);
      provBox.append(testRow);
    }
    settingsHost.append(provBox);

    // B) Board-specific Nemesis Rules & Vision Settings (when on classic Nemesis board)
    const cfg = latestSnapshot?.config;
    if (latestSnapshot?.supported && cfg) {
      const rulesBox = document.createElement("div");
      rulesBox.className = "xeno-settings-group";

      const patchConfig = async patch => {
        const snap = await apiJson("/api/xeno-ai/config", {
          boardId: latestSnapshot.match?.boardId,
          ...patch,
        });
        xenoHud.applySnapshot(snap);
      };

      const makeSelect = (caption, options, current, onChange) => {
        const lbl = document.createElement("label");
        lbl.textContent = caption;
        const sel = document.createElement("select");
        for (const [val, text] of options) sel.add(new Option(text, val, false, val === current));
        sel.addEventListener("change", () => void onChange(sel.value));
        lbl.append(sel);
        rulesBox.append(lbl);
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

      makeSelect("AI Playstyle", [
        ["ruthless", "Ruthless (Maximize crew elimination)"],
        ["tactical", "Tactical (Disciplined pressure)"],
        ["cinematic", "Cinematic Horror"],
      ], cfg.difficulty, v => patchConfig({ difficulty: v }));

      const makeCheck = (caption, checked, onChange) => {
        const lbl = document.createElement("label");
        lbl.className = "inline-checkbox";
        const inp = document.createElement("input");
        inp.type = "checkbox";
        inp.checked = checked;
        inp.addEventListener("change", () => void onChange(inp.checked));
        lbl.append(inp, caption);
        rulesBox.append(lbl);
      };

      makeCheck("Highlight alien moves, attacks & effects on board", cfg.boardHighlights.enabled,
        enabled => patchConfig({ boardHighlights: { enabled } }));
      makeCheck("Play alien audio cues on Xeno turn", cfg.boardHighlights.soundEffects,
        soundEffects => patchConfig({ boardHighlights: { soundEffects } }));
      makeCheck("Camera Trigger Pad auto-detection", cfg.triggerZone.cameraEnabled,
        cameraEnabled => patchConfig({ triggerZone: { cameraEnabled } }));

      const rebaseBtn = document.createElement("button");
      rebaseBtn.type = "button";
      rebaseBtn.className = "rd-btn rd-btn-ghost";
      rebaseBtn.textContent = "Re-calibrate Empty Trigger Pad";
      rebaseBtn.addEventListener("click", () => {
        detector.resetBaseline();
        if (dashStatus) dashStatus.textContent = "Trigger Pad baseline reset (ensure pad is empty).";
      });
      rulesBox.append(rebaseBtn);

      settingsHost.append(rulesBox);
    }
  }

  // ── 4. Camera Board Capture + Trigger Pad Auto-Observer Loop ──

  async function captureCameraTurnContext(boardId, { forScanner = false, slotCount = 3 } = {}) {
    const status = await fetch("/api/camera/status", { cache: "no-store" }).then(r => r.ok ? r.json() : null).catch(() => null);
    if (!status?.connected || !status.frameId) return {};
    const bitmap = await readCameraBitmap(status.frameId, AbortSignal.timeout(2500)).catch(() => null);
    if (!bitmap) return {};
    try {
      const boards = await apiJson("/api/boards").catch(() => null);
      const board = boards?.boards?.find(b => b.boardId === boardId);
      if (board && (!cachedRegistration || cachedRegistration.boardId !== boardId || cachedRegistration.width !== bitmap.width)) {
        try {
          const reg = await registerCameraBoard(board, bitmap, AbortSignal.timeout(6000));
          cachedRegistration = { boardId, board, registration: reg.registration, width: bitmap.width, height: bitmap.height };
        } catch {}
      }

      if (forScanner) {
        const layout = xenoHud.getActiveHudLayout();
        const scanCorners = hudSubRectCorners(layout, getCardScannerSubRect());
        const camCorners = mapProjectorRectToCamera(scanCorners, {
          surface: cachedSurface,
          registration: cachedRegistration?.registration,
          camWidth: bitmap.width,
          camHeight: bitmap.height,
        });
        const crop = camCorners ? buildCardScannerCropJpeg(bitmap, camCorners, slotCount) : null;
        return { imageBase64: crop || await buildAnnotatedBoardJpeg(bitmap, board, cachedRegistration?.registration) };
      }

      const detections = await readBoardObjects(AbortSignal.timeout(1500), "nemesis").catch(() => null)
        ?? await readBoardObjects(AbortSignal.timeout(1500)).catch(() => null);
      const boardObservation = cachedRegistration
        ? summarizeBoardDetections(board, detections, cachedRegistration.registration, bitmap.width, bitmap.height)
        : null;
      const imageBase64 = await buildAnnotatedBoardJpeg(bitmap, board, cachedRegistration?.registration);
      return { boardObservation, imageBase64 };
    } finally {
      bitmap.close();
    }
  }

  async function pollTriggerPadOnce() {
    const snap = latestSnapshot;
    if (!snap?.enabled || !snap.config?.triggerZone?.cameraEnabled || !snap.match || busyAction) return;
    const status = await fetch("/api/camera/status", { cache: "no-store" }).then(r => r.ok ? r.json() : null).catch(() => null);
    if (!status?.connected || !status.frameId || status.frameId === lastTriggerFrameId) return;
    lastTriggerFrameId = status.frameId;

    // Fetch latest calibrated projector surface if we don't have it for this board yet
    if (!cachedSurface || cachedSurfaceBoardId !== snap.match.boardId) {
      cachedSurface = null;
      cachedSurfaceBoardId = snap.match.boardId;
      const prof = await fetch("/api/projection-profiles", { cache: "no-store" }).then(r => r.ok ? r.json() : null).catch(() => null);
      const boardProfiles = prof?.profiles?.[snap.match.boardId];
      if (boardProfiles) {
        const firstWithSurface = Object.values(boardProfiles).find(p => Array.isArray(p?.objectCalibration?.surface));
        if (firstWithSurface) cachedSurface = firstWithSurface.objectCalibration.surface;
      }
    }

    const bitmap = await readCameraBitmap(status.frameId, AbortSignal.timeout(2000)).catch(() => null);
    if (!bitmap) return;
    try {
      const layout = xenoHud.getActiveHudLayout();
      const padCorners = hudSubRectCorners(layout, layout.triggerPad);
      const camCorners = mapProjectorRectToCamera(padCorners, {
        surface: cachedSurface,
        registration: cachedRegistration?.registration,
        camWidth: bitmap.width,
        camHeight: bitmap.height,
      });
      if (!camCorners) return;

      const patch = sampleCameraPatchFromBitmap(bitmap, camCorners, 24);
      if (!patch) return;
      const obs = detector.observe(patch, Date.now());
      if (obs.changed) {
        const stateName = obs.state === "occupied" ? "occupied" : "cleared";
        const isCardScan = stateName === "occupied" && snap.match.phase === "card_scan";
        const extra = stateName === "occupied"
          ? await captureCameraTurnContext(snap.match.boardId, {
              forScanner: isCardScan,
              slotCount: snap.match.activePlay?.cardScan?.slotCount ?? 3,
            })
          : {};
        const res = await apiJson("/api/xeno-ai/trigger-pad", {
          boardId: snap.match.boardId,
          state: stateName,
          score: obs.score,
          cameraConnected: true,
          ...extra,
        });
        if (res?.snapshot) xenoHud.applySnapshot(res.snapshot);
      }
    } catch {} finally {
      bitmap.close();
    }
  }

  // ── 5. Wire Event Listeners ──

  toggleBtn?.addEventListener("click", () => {
    void runAction(async () => {
      const next = !latestSnapshot?.enabled;
      try {
        const snap = await apiJson("/api/xeno-ai/enable", { enabled: next });
        pendingActivation = false;
        pendingActivationBoardId = null;
        setupRedirectReason = null;
        renderSetupBanner();
        xenoHud.applySnapshot(snap);
      } catch (err) {
        if (next && (err.status === 412 || err.data?.needsSetup)) {
          openAiSettingsTab({
            fromActivation: true,
            boardId: latestSnapshot?.match?.boardId,
            reason: err.data?.error || err.message,
          });
          return;
        }
        throw err;
      }
    });
  });

  dashSection?.addEventListener("click", e => {
    const btn = e.target.closest("[data-xeno-action]");
    if (!btn) return;
    const action = btn.dataset.xenoAction;
    if (action === "position-hud") {
      positioningActive = !positioningActive;
      syncInteractiveHudOverlay();
      renderDashboard();
      return;
    }
    if (action === "trigger-turn") {
      void runAction(async () => {
        const boardId = latestSnapshot?.match?.boardId;
        const ctx = await captureCameraTurnContext(boardId);
        const res = await apiJson("/api/xeno-ai/match/turn", { boardId, ...ctx });
        if (res?.snapshot) xenoHud.applySnapshot(res.snapshot);
      });
    } else if (action === "mark-executed") {
      void runAction(async () => {
        const boardId = latestSnapshot?.match?.boardId;
        const snap = await apiJson("/api/xeno-ai/match/executed", { boardId });
        xenoHud.applySnapshot(snap);
      });
    } else if (action === "next-round") {
      void runAction(async () => {
        const boardId = latestSnapshot?.match?.boardId;
        const snap = await apiJson("/api/xeno-ai/match/next-round", { boardId });
        xenoHud.applySnapshot(snap);
      });
    } else if (action === "new-match") {
      void runAction(async () => {
        const boardId = latestSnapshot?.match?.boardId;
        const snap = await apiJson("/api/xeno-ai/match/new", { boardId });
        detector.resetBaseline();
        xenoHud.applySnapshot(snap);
      });
    } else if (action === "scan-cards") {
      void runAction(async () => {
        const boardId = latestSnapshot?.match?.boardId;
        const slotCount = latestSnapshot?.match?.activePlay?.cardScan?.slotCount ?? 3;
        const ctx = await captureCameraTurnContext(boardId, { forScanner: true, slotCount });
        const res = await apiJson("/api/xeno-ai/match/scan-cards", { boardId, ...ctx });
        if (res?.snapshot) xenoHud.applySnapshot(res.snapshot);
      });
    }
  });

  dashDebugDetails?.addEventListener("toggle", async () => {
    if (!dashDebugDetails.open || !dashDebugPre) return;
    try {
      const dbg = await apiJson("/api/xeno-ai/state?debug=1");
      dashDebugPre.textContent = JSON.stringify(dbg.debug ?? { note: "Debug only available on localhost." }, null, 2);
    } catch (err) {
      dashDebugPre.textContent = err.message;
    }
  });

  xenoHud.subscribe(snap => {
    const prevCfgKey = JSON.stringify(latestSnapshot?.config ?? null);
    latestSnapshot = snap;
    if (snap?.config?.triggerZone) {
      const tz = snap.config.triggerZone;
      detector = createTriggerPadDetector({
        threshold: Math.max(0.08, 0.34 - tz.sensitivity * 0.28),
        occupyStableMs: tz.occupyStableMs,
        clearStableMs: tz.clearStableMs,
      });
    }
    renderDashboard();
    if (JSON.stringify(snap?.config ?? null) !== prevCfgKey) {
      renderSettingsPanel();
    }
    if (dashDebugDetails?.open) {
      apiJson("/api/xeno-ai/state?debug=1")
        .then(dbg => { if (dashDebugPre) dashDebugPre.textContent = JSON.stringify(dbg.debug ?? {}, null, 2); })
        .catch(() => {});
    }
  });

  // Keep Dashboard interactive HUD overlay cleanly synchronized with View & Align mode changes
  const viewObserver = new MutationObserver(() => syncInteractiveHudOverlay());
  const cpEl = document.getElementById("control-panel");
  if (cpEl) viewObserver.observe(cpEl, { attributes: true, attributeFilter: ["data-active-view"] });
  const alignBtnEl = document.getElementById("align-mode-button");
  if (alignBtnEl) viewObserver.observe(alignBtnEl, { attributes: true, attributeFilter: ["aria-pressed"] });

  // Initial fetch & camera trigger poll loop (550ms interval, no-ops immediately when disabled)
  void apiJson("/api/xeno-ai/state").then(snap => xenoHud.applySnapshot(snap)).catch(() => {});
  void refreshProviderData();
  setInterval(() => { void pollTriggerPadOnce(); }, 550);
}
