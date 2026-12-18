// ARCHIVED SNAPSHOT (v2.3.0) — RPG / Wargame Automatic Figure Detection & Mask Controls
// Extracted from src/app/runtime/ui/platform-controls.js & index.html prior to v2.3.0 shelving.
// Nemesis & Nemesis: Lockdown camera vision/automation are completely separate and untouched.

/* === 1. index.html (.dashboard-camera-row) === */
/*
          <button id="platform-live-track" class="dashboard-switch" type="button" role="switch"
            aria-checked="false" hidden>
            <span class="dashboard-switch-label">Figure detection <span id="platform-live-track-indicator" aria-hidden="true">Off</span></span>
            <span class="dashboard-switch-track" aria-hidden="true"></span>
          </button>
*/

/* === 2. Client scan loop, stabilization & API helpers (platform-controls.js) === */
// ---------------------------------------------------------------------------
// Optional Anonymous Base Detection (Snap-to-Bases & Battlemap Blackout)
// Zero persistent identities, zero "Unit 1" labels, zero jitter (0.25" hysteresis)
// ---------------------------------------------------------------------------

function stabilizeAnonymousBases(prevBases = [], rawDetections = [], physicalSize = null) {
  const size = physicalSize ?? { width: 44, height: 30, unit: "in" };
  const wIn = toUnit(Number(size.width) || 44, size.unit || "in", "in");
  const hIn = toUnit(Number(size.height) || 30, size.unit || "in", "in");

  const usedPrev = new Set();
  const next = [];
  for (let i = 0; i < rawDetections.length; i++) {
    const det = rawDetections[i];
    const rx = Number(det?.cx ?? det?.x ?? det?.position?.[0]);
    const ry = Number(det?.cy ?? det?.y ?? det?.position?.[1]);
    if (!Number.isFinite(rx) || !Number.isFinite(ry)) continue;
    const rawRad = Number.isFinite(Number(det?.radiusIn))
      ? Number(det.radiusIn)
      : (Number.isFinite(Number(det?.rxIn)) && Number.isFinite(Number(det?.ryIn))
        ? (Number(det.rxIn) + Number(det.ryIn)) * 0.5
        : 0.63);
    const radiusIn = Math.max(0.28, Math.min(4.5, rawRad));
    const conf = Number.isFinite(Number(det?.conf)) ? Number(det.conf) : 0.8;

    // Match nearest previous anonymous base within 0.85" to prevent jitter while stationary
    let bestIdx = -1;
    let bestDistIn = 0.85;
    for (let j = 0; j < prevBases.length; j++) {
      if (usedPrev.has(j)) continue;
      const p = prevBases[j];
      const dIn = Math.hypot((rx - p.x) * wIn, (ry - p.y) * hIn);
      if (dIn < bestDistIn) {
        bestDistIn = dIn;
        bestIdx = j;
      }
    }

    const polyNorm = Array.isArray(det?.polyNorm) && det.polyNorm.length >= 4
      ? det.polyNorm.slice(0, 220).map(p => [Number(Number(p[0]).toFixed(5)), Number(Number(p[1]).toFixed(5))])
      : null;
    const holesNorm = Array.isArray(det?.holesNorm) && det.holesNorm.length
      ? det.holesNorm
        .slice(0, 8)
        .map(h => Array.isArray(h) ? h.slice(0, 64).map(p => [Number(Number(p[0]).toFixed(5)), Number(Number(p[1]).toFixed(5))]) : null)
        .filter(h => Array.isArray(h) && h.length >= 3)
      : null;

    if (bestIdx >= 0) {
      usedPrev.add(bestIdx);
      const p = prevBases[bestIdx];
      // 0.25" stillness hysteresis + calmer contour updates for small minis (prevents rim jitter!)
      const moved = bestDistIn >= 0.25;
      const radChanged = Math.abs(radiusIn - p.radiusIn) >= 0.12;
      const holesChanged = (holesNorm?.length ?? 0) !== (p.holesNorm?.length ?? 0);
      const isSmall = Math.min(radiusIn, p.radiusIn || radiusIn) < 0.85;
      const polyLenDelta = p.polyNorm && polyNorm ? Math.abs(polyNorm.length - p.polyNorm.length) : 99;
      const polyUpdated = Boolean(polyNorm && (!p.polyNorm || moved || holesChanged || radChanged || polyLenDelta >= (isSmall ? 6 : 4)));
      next.push({
        id: p.id,
        x: moved ? Number(rx.toFixed(4)) : p.x,
        y: moved ? Number(ry.toFixed(4)) : p.y,
        radiusIn: radChanged ? Number(radiusIn.toFixed(3)) : p.radiusIn,
        conf: Number(conf.toFixed(2)),
        _hits: Math.min(10, (p._hits || 1) + 1),
        _missed: 0,
        ...(polyUpdated ? { polyNorm } : (p.polyNorm ? { polyNorm: p.polyNorm } : {})),
        ...(polyUpdated ? (holesNorm?.length ? { holesNorm } : {}) : (p.holesNorm?.length ? { holesNorm: p.holesNorm } : {})),
      });
    } else {
      next.push({
        id: `base-${Date.now().toString(36)}-${i}`,
        x: Number(rx.toFixed(4)),
        y: Number(ry.toFixed(4)),
        radiusIn: Number(radiusIn.toFixed(3)),
        conf: Number(conf.toFixed(2)),
        _hits: 1,
        _missed: 0,
        ...(polyNorm ? { polyNorm } : {}),
        ...(holesNorm?.length ? { holesNorm } : {}),
      });
    }
  }

  // 2-frame miss-grace for previously established figures (especially small 20-32mm minis!)
  // Eliminates single-frame dropout flicker from camera/DLP banding while still unmasking cleanly on removal.
  for (let j = 0; j < prevBases.length; j++) {
    if (usedPrev.has(j)) continue;
    const p = prevBases[j];
    const hits = Number(p._hits) || 1;
    const missed = (Number(p._missed) || 0) + 1;
    if (hits >= 2 && missed <= 2) {
      next.push({ ...p, _missed: missed });
    }
  }
  return next;
}

function basesChangedSignificantly(prevList = [], nextList = []) {
  if (prevList.length !== nextList.length) return true;
  for (let i = 0; i < nextList.length; i++) {
    const a = prevList[i];
    const b = nextList[i];
    if (!a || !b || a.id !== b.id) return true;
    if (Math.abs(a.x - b.x) > 0.0008 || Math.abs(a.y - b.y) > 0.0008 || Math.abs(a.radiusIn - b.radiusIn) > 0.02) {
      return true;
    }
    if ((a.polyNorm?.length ?? 0) !== (b.polyNorm?.length ?? 0)) {
      return true;
    }
  }
  return false;
}

function computeProjectedSceneKey() {
  const bm = snapshot?.battlemap ?? null;
  const grid = snapshot?.config?.surface?.gridOverlay ?? {};
  const fog = snapshot?.fogOfWar ?? {};
  const dep = snapshot?.deploymentPreset || "none";
  const rulersKey = (snapshot?.rulers ?? []).map(r => `${r.id}:${r.start[0].toFixed(3)},${r.start[1].toFixed(3)},${r.end[0].toFixed(3)},${r.end[1].toFixed(3)},${r.color}`).join("|");
  const stampsKey = (snapshot?.stamps ?? []).map(s => `${s.id}:${s.kind}:${s.center[0].toFixed(3)},${s.center[1].toFixed(3)}:${s.radius}:${s.width}:${s.height}:${s.rotationDeg}:${s.color}:${s.label || ""}:${s.points?.length || 0}`).join("|");
  const bmKey = bm?.src ? `${bm.src}|${bm.fit || "stretch"}|${bm.rotationDeg || 0}|${bm.brightness ?? 1}` : "none";
  const gridKey = grid.enabled ? `${grid.kind}|${grid.spacing}|${grid.opacity}|${grid.offsetX}|${grid.offsetY}|${grid.color}` : "off";
  const fogKey = fog.enabled ? `${fog.effect || "solid"}|${fog.softEdge !== false ? 1 : 0}|${(fog.operations ?? []).length}` : "off";
  return `${bmKey}#${gridKey}#${fogKey}#${dep}#${rulersKey}#${stampsKey}`;
}

async function runAnonymousBaseScan({ silent = false } = {}) {
  if (baseDetectBusy || !activeBoardId || !baseDetectTimer) return;
  if (isTouchDrawingActive()) return;
  baseDetectBusy = true;
  if (!silent) patchDashboardDynamicState();
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  activeBaseScanAbortCtrl = ctrl;
  try {
    await probeBaseModelStatusOnce();
    if (!baseDetectTimer || ctrl?.signal?.aborted) return;
    const timeoutMs = baseModelStatus.running ? 2400 : 8000;
    const to = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;

    // Render the COMPLETE projected scene (Battlemap + Grid + Fog of War + Rulers + Stamps + Labels,
    // EXCLUDING ONLY figure blackout masks!) using non-blocking async toBlob so the Dashboard UI never stalls!
    const bm = snapshot?.battlemap ?? null;
    const fog = snapshot?.fogOfWar ?? null;
    const hasFxBrush = (snapshot?.stamps ?? []).some(s => s.kind === "fx-brush");
    const hasDynamicScene = Boolean(
      bm?.src ||
      snapshot?.config?.surface?.gridOverlay?.enabled ||
      fog?.enabled ||
      (snapshot?.stamps?.length ?? 0) > 0 ||
      (snapshot?.rulers?.length ?? 0) > 0 ||
      (snapshot?.deploymentPreset && snapshot.deploymentPreset !== "none"),
    );
    let battlemapKey = null;
    let sceneStaticKey = null;
    let battlemapBase64 = null;
    let isAnimated = false;
    if (hasDynamicScene) {
      isAnimated = Boolean(bm?.mediaType === "video" || hasFxBrush || (fog?.enabled && fog.effect && fog.effect !== "solid"));
      sceneStaticKey = computeProjectedSceneKey();
      battlemapKey = isAnimated ? `${sceneStaticKey}|t=${Date.now()}` : sceneStaticKey;
      if (isAnimated || battlemapKey !== lastUploadedBattlemapKey) {
        const ps = snapshot?.config?.physicalSize;
        const ar = (ps?.width > 0 && ps?.height > 0) ? (ps.width / ps.height) : 16 / 9;
        const capW = 640;
        const capH = Math.max(180, Math.min(640, Math.round(capW / Math.max(0.4, Math.min(3.5, ar)))));
        const asyncCapture = window.TT_BEAMER_PLATFORM_OVERLAY?.renderProjectedBattlemapDataUrlAsync;
        const dataUrl = typeof asyncCapture === "function"
          ? await asyncCapture(capW, capH)
          : window.TT_BEAMER_PLATFORM_OVERLAY?.renderProjectedBattlemapDataUrl?.(capW, capH);
        if (!baseDetectTimer || ctrl?.signal?.aborted) {
          if (to) clearTimeout(to);
          return;
        }
        if (dataUrl) {
          battlemapBase64 = dataUrl;
          if (!isAnimated) lastUploadedBattlemapKey = battlemapKey;
        }
      }
    } else {
      lastUploadedBattlemapKey = null;
    }

    const r = await fetch(`/api/platform/vision/detect-bases?boardId=${encodeURIComponent(activeBoardId)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        boardId: activeBoardId,
        ...(battlemapKey ? { battlemapKey } : {}),
        ...(sceneStaticKey ? { sceneStaticKey } : {}),
        ...(isAnimated ? { isAnimated: true } : {}),
        ...(battlemapBase64 ? { battlemapBase64 } : {}),
      }),
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
    if (to) clearTimeout(to);
    if (!baseDetectTimer || ctrl?.signal?.aborted || !r.ok) return;
    const body = await r.json().catch(() => ({}));
    if (!baseDetectTimer || ctrl?.signal?.aborted) return;
    if (!body?.ok || !body?.available || body?.disabled) {
      if (!silent && !body?.disabled) setStatus("Object masking worker is not installed on this server.");
      return;
    }
    baseModelStatus.available = true;
    if (body.provider) baseModelStatus.provider = body.provider;
    if (body.reason === "no-camera-frame") {
      if (!silent) setStatus("Figure detection waiting for live camera frame…");
      return;
    }
    baseModelStatus.running = true;
    const rawDetections = Array.isArray(body.detections) ? body.detections : [];
    const stabilized = stabilizeAnonymousBases(lastDetectedBases, rawDetections, snapshot?.config?.physicalSize);
    const changed = !silent || basesChangedSignificantly(lastDetectedBases, stabilized);
    lastDetectedBases = stabilized;
    if (changed && baseDetectTimer) {
      const res = await apiJson("/api/platform/bases/sync", {
        method: "POST",
        body: { boardId: activeBoardId, bases: stabilized, fromLiveScan: true },
      });
      if (baseDetectTimer && res.snapshot) applySnapshot(res.snapshot);
    }
    if (!silent && baseDetectTimer) {
      setStatus(stabilized.length
        ? `Detected ${stabilized.length} figure${stabilized.length === 1 ? "" : "s"} on table.`
        : "Figure detection active — no figures detected on table yet.");
    }
  } catch {
    /* ignore transient camera/timeout/abort errors while polling */
  } finally {
    if (activeBaseScanAbortCtrl === ctrl) activeBaseScanAbortCtrl = null;
    baseDetectBusy = false;
    patchDashboardDynamicState();
  }
}

async function toggleBaseDetection() {
  if (baseDetectTimer) {
    clearInterval(baseDetectTimer);
    baseDetectTimer = null;
    try { activeBaseScanAbortCtrl?.abort(); } catch {}
    activeBaseScanAbortCtrl = null;
    lastDetectedBases = [];
    if (snapshot) {
      snapshot.detectedBases = [];
      if (snapshot.baseDetectionOptions) snapshot.baseDetectionOptions.enabled = false;
      window.TT_BEAMER_PLATFORM_OVERLAY?.setSnapshot(snapshot);
    }
    setStatus("Figure detection off.");
    renderDashboardPanel();
    if (activeBoardId) {
      await updateBaseDetectionOptions({ enabled: false }).catch(() => {});
    }
    return;
  }
  if (!hasConnectedCamera()) {
    setStatus("Requires an active camera to enable Figure detection.");
    return;
  }
  // Persist enabled:true on server BEFORE starting scan so server-side gate unlocks immediately!
  if (snapshot?.baseDetectionOptions) snapshot.baseDetectionOptions.enabled = true;
  baseDetectTimer = setInterval(() => void runAnonymousBaseScan({ silent: true }), 1400);
  renderDashboardPanel();
  setStatus("Figure detection active — tracking miniature positions on table.");
  if (activeBoardId) {
    await updateBaseDetectionOptions({ enabled: true }).catch(() => {});
  }
  if (baseDetectTimer) {
    void runAnonymousBaseScan({ silent: false });
  }
}

async function updateBaseDetectionOptions(patch) {
  if (!activeBoardId) return;
  const res = await apiJson("/api/platform/bases/options", {
    method: "PUT",
    body: { boardId: activeBoardId, options: patch },
  });
  if (res.snapshot) applySnapshot(res.snapshot);
}


/* === 3. Topbar Figure detection switch sync (platform-controls.js) === */
function syncCameraRowLiveTrackSwitch() {
  const liveTrackSwitch = document.getElementById("platform-live-track");
  const liveTrackInd = document.getElementById("platform-live-track-indicator");
  const camEffectsSwitch = document.getElementById("camera-automation-switch");
  const camModelProgress = document.getElementById("camera-model-progress");
  const dockMode = shouldDockModularTools();

  if (dockMode) {
    if (document.body) document.body.dataset.platformCameraMode = "live-track";
    if (camEffectsSwitch) camEffectsSwitch.hidden = true;
    if (camModelProgress) camModelProgress.hidden = true;
    if (liveTrackSwitch) {
      liveTrackSwitch.hidden = false;
      const isOn = Boolean(baseDetectTimer);
      const camReady = hasConnectedCamera();
      const count = snapshot?.detectedBases?.length ?? 0;
      liveTrackSwitch.disabled = !camReady && !isOn;
      liveTrackSwitch.classList.toggle("is-camera-disabled", !camReady && !isOn);
      liveTrackSwitch.setAttribute("aria-checked", isOn ? "true" : "false");
      liveTrackSwitch.title = !camReady && !isOn
        ? CAMERA_REQUIRED_TOOLTIP
        : (isOn
          ? "Figure detection is active (live camera miniature tracking for snapping & optional battlemap cutout) — click to turn off."
          : "Detect miniatures on the table via camera for tool snapping and battlemap figure cutout.");
      if (liveTrackInd) {
        liveTrackInd.textContent = !camReady && !isOn
          ? "No camera"
          : ((baseDetectBusy && !isOn)
            ? "Scanning…"
            : (isOn ? (count > 0 ? `On (${count})` : "On") : "Off"));
      }
    }
  } else {
    if (document.body?.dataset?.platformCameraMode === "live-track") {
      delete document.body.dataset.platformCameraMode;
    }
    if (liveTrackSwitch) liveTrackSwitch.hidden = true;
    if (camEffectsSwitch) camEffectsSwitch.hidden = false;
  }
}

/* === 4. Map display Cut out figures toggle (platform-controls.js) === */
      // Dedicated Map Display toggle: whether detected figures should be cut out (masked black) from the projected battlemap (Default: On)
      // Greyed out & disabled whenever Figure detection above is OFF!
      const bmBaseOpts = snapshot?.baseDetectionOptions ?? { enabled: false, blackoutBases: true };
      const figDetectOn = Boolean(baseDetectTimer || bmBaseOpts.enabled === true);
      const maskFigsOn = bm.blackoutBases !== false && bmBaseOpts.blackoutBases !== false;
      const maskRow = document.createElement("div");
      maskRow.className = "platform-compact-chips";
      const maskWrap = document.createElement("span");
      maskWrap.className = "platform-tooltip-wrap";
      const maskTip = figDetectOn
        ? "Cut out detected physical figures (black silhouette mask) from the projected Battlemap so projector light never hits minis (default: On)"
        : "Requires Figure detection to be enabled above (disabled while Figure detection is Off).";
      maskWrap.title = maskTip;
      const maskSwitch = document.createElement("button");
      maskSwitch.id = "platform-bm-mask-figures-toggle";
      maskSwitch.type = "button";
      maskSwitch.setAttribute("role", "switch");
      maskSwitch.setAttribute("aria-checked", maskFigsOn ? "true" : "false");
      maskSwitch.disabled = !figDetectOn;
      maskSwitch.className = `${maskFigsOn ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost"}${figDetectOn ? "" : " is-camera-disabled"}`;
      maskSwitch.textContent = maskFigsOn ? "Cut out figures: On" : "Cut out figures: Off";
      maskSwitch.title = maskTip;
      maskSwitch.addEventListener("click", async () => {
        if (!figDetectOn) return;
        const nextVal = !maskFigsOn;
        await updateBaseDetectionOptions({ blackoutBases: nextVal });
        await setActiveBattlemap({ blackoutBases: nextVal });
        setStatus(nextVal
          ? "Battlemap figure cutout enabled (detected figures are masked out)."
          : "Battlemap figure cutout disabled (map projects continuously across figures).");
      });
      maskWrap.append(maskSwitch);
      maskRow.append(maskWrap);
      bmBody.append(maskRow);

/* === 5. Table setup Object masking card (platform-controls.js) === */
  // 4d. Optional Object Masking Options (only when base detection is ON or bases exist)
  const baseCount = snapshot?.detectedBases?.length ?? 0;
  const baseOpts = snapshot?.baseDetectionOptions ?? { snapToBases: true, blackoutBases: true, blackoutPaddingMm: 3 };
  if (f.measuringTools && (baseDetectTimer || baseCount > 0)) {
    void probeBaseModelStatusOnce();
    const baseCard = document.createElement("div");
    baseCard.id = "platform-base-detection-card";
    baseCard.className = "platform-subblock platform-tool-options";

    const baseTitle = document.createElement("span");
    baseTitle.className = "platform-field-label";
    const aiTag = snapshot?.battlemap?.src ? " · Pixel-Mask" : (baseModelStatus.available ? " · Auto-Mask" : "");
    baseTitle.textContent = `Object masking (${baseCount} ${baseCount === 1 ? "object" : "objects"})${aiTag}`;

    const toggleRow = document.createElement("div");
    toggleRow.className = "platform-compact-chips";

    const snapBtn = document.createElement("button");
    snapBtn.id = "platform-snap-bases-btn";
    snapBtn.type = "button";
    const snapOn = baseOpts.snapToBases !== false;
    snapBtn.className = snapOn ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
    snapBtn.textContent = snapOn ? "Snap to objects: On" : "Snap to objects: Off";
    snapBtn.title = "Snap Measure, Radius & Cone directly to detected tabletop objects";
    snapBtn.addEventListener("click", () => void updateBaseDetectionOptions({ snapToBases: !snapOn }));

    const blackoutBtn = document.createElement("button");
    blackoutBtn.id = "platform-blackout-bases-btn";
    blackoutBtn.type = "button";
    const blkOn = baseOpts.blackoutBases !== false;
    blackoutBtn.className = blkOn ? "rd-btn rd-btn-primary" : "rd-btn rd-btn-ghost";
    blackoutBtn.textContent = blkOn ? "Blackout on map: On" : "Blackout on map: Off";
    blackoutBtn.title = "Cut out exact physical figure silhouettes on battlemaps so projector light never hits minis";
    blackoutBtn.addEventListener("click", async () => {
      await updateBaseDetectionOptions({ blackoutBases: !blkOn });
      if (snapshot?.battlemap?.src) {
        await setActiveBattlemap({ blackoutBases: !blkOn });
      }
    });

    toggleRow.append(snapBtn, blackoutBtn);
    baseCard.append(baseTitle, toggleRow);
    setupCard.append(baseCard);
  }
