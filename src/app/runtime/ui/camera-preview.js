import { bindAutoCalibration } from "../calibration/auto-calibration.js";
import { bindCameraZoom } from "./camera-preview-zoom.js";
import { createGameReview, paintBoxes } from "./game-review.js";

function bootCameraPreview() {
  if (location.pathname.replace(/\/$/, "") === "/ssr" || document.body.dataset.outputRole === "final-output") return;

  const trigger = document.getElementById("camera-preview-open");
  const dialog = document.getElementById("camera-preview");
  const canvas = document.getElementById("camera-preview-image");
  const context = canvas.getContext("2d", { alpha: false });
  const overlay = document.getElementById("camera-preview-overlay");
  const overlayContext = overlay.getContext("2d");
  const status = document.getElementById("camera-preview-status");
  const localActions = document.getElementById("camera-preview-local-actions");
  const enableLocalBtn = document.getElementById("camera-preview-enable-local");
  const openLocalOutputBtn = document.getElementById("camera-preview-open-output");
  const metrics = document.getElementById("camera-preview-metrics");
  const isLocalDashboard = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
  const localOutputUrl = () => isLocalDashboard
    ? `${location.origin}/output/`
    : `http://localhost${location.port ? `:${location.port}` : ""}/output/`;
  const modeButtons = [...dialog.querySelectorAll("[data-camera-mode]")];
  const panel = document.getElementById("camera-view-panel");
  const game = createGameReview();
  const zoom = bindCameraZoom(dialog, canvas, scale => {
    zoomScale = scale;
    paintOverlay();
  });
  let mode = "raw";
  let active;
  let zoomScale = 1;
  let boxes = [];

  function paintOverlay() {
    if (overlay.hidden) return;
    overlayContext.clearRect(0, 0, overlay.width, overlay.height);
    if (boxes.length) paintBoxes(overlayContext, boxes, zoomScale);
  }

  async function getFrame(after, signal) {
    const query = new URLSearchParams();
    if (after) query.set("after", after);
    return fetch("/api/camera/latest.jpg" + (query.size ? "?" + query : ""), {
      cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]),
    });
  }

  function setStatus(message) {
    if (status.textContent !== message) status.textContent = message;
  }

  function showFrame(visible) {
    canvas.hidden = !visible;
    overlay.hidden = !visible || mode === "raw";
    if (localActions && visible) localActions.hidden = true;
    zoom.setAvailable(visible);
  }

  async function refresh(signal) {
    let visibleId;
    while (!signal.aborted) {
      const started = performance.now();
      let delay = 200;
      try {
        const response = await getFrame(visibleId, signal);
        if (signal.aborted) return;

        if (response.status === 200) {
          const blob = await response.blob();
          const id = response.headers.get("X-Camera-Frame-Id");
          const bitmap = await createImageBitmap(blob);
          try {
            if (signal.aborted) return;
            let nextBoxes = [];
            if (mode !== "raw") {
              try {
                nextBoxes = await game.observe(bitmap, id, signal);
              } catch (error) {
                if (signal.aborted) return;
                game.unavailable(error.message);
                delay = 1000;
              }
            }
            if (signal.aborted) return;
            if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
              overlay.width = canvas.width = bitmap.width;
              overlay.height = canvas.height = bitmap.height;
            }
            context.drawImage(bitmap, 0, 0);
            boxes = nextBoxes;
          } finally {
            bitmap.close();
          }
          showFrame(true);
          paintOverlay();
          visibleId = id;
          metrics.textContent = `${canvas.width} × ${canvas.height} px`;
        }
        if (response.status === 200 || response.status === 204) {
          if (response.status === 200 || !visibleId) setStatus("");
        } else {
          showFrame(false);
          metrics.textContent = "";
          visibleId = null;
          if (mode === "game") game.unavailable("Waiting for a fresh camera frame. Observation is paused.");
          if (response.status === 403) {
            setStatus("Open TT-Beamer on the server PC using localhost to view the camera.");
            return;
          }
          if (response.status !== 503) throw new Error(`Camera preview returned HTTP ${response.status}`);
          const camStatus = await fetch("/api/camera/status", {
            cache: "no-store",
            signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]),
          }).then(r => r.ok ? r.json() : null).catch(() => null);
          const healHint = camStatus?.lastHealOutcome && /sign in once/i.test(camStatus.lastHealOutcome)
            ? " Open Projection → Output & camera → Repair camera once to install USB camera healing on the output host."
            : "";
          if (localActions) {
            localActions.hidden = !isLocalDashboard;
            if (enableLocalBtn) {
              enableLocalBtn.hidden = Boolean(camStatus?.localMode);
            }
          }
          setStatus(camStatus?.healing
            ? "Board camera unavailable — auto-healing camera on the output host…"
            : camStatus?.detail
              ? `Waiting for the board camera — ${camStatus.detail}${healHint}`
              : camStatus?.localMode
                ? "Waiting for the board camera on this PC. Open /output/ and allow camera access in the browser."
                : `Waiting for the board camera. Check camera access in /output/ on your Pi, Linux PC, or enable this PC below.${healHint}`);
          delay = 750;
        }
      } catch {
        if (signal.aborted) return;
        showFrame(false);
        metrics.textContent = "";
        visibleId = null;
        if (mode === "game") game.unavailable("Observation paused during the camera interruption.");
        setStatus("Camera connection interrupted. Retrying…");
        delay = 750;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, delay - (performance.now() - started))));
    }
  }

  async function requestObservations(signal) {
    while (!signal.aborted) {
      try {
        const response = await fetch("/api/camera/observations", { method: "POST", cache: "no-store", signal });
        if (response.status === 403) return;
        // The server releases this view's demand when the request is aborted.
        await response.text();
      } catch {
        if (signal.aborted) return;
      }
      if (!signal.aborted) await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }

  function start() {
    active?.abort();
    active = new AbortController();
    game.reset(mode === "game");
    boxes = [];
    showFrame(false);
    metrics.textContent = "";
    setStatus("Connecting to the board camera…");
    for (const button of modeButtons) button.disabled = false;
    if (mode === "game") void requestObservations(active.signal);
    void refresh(active.signal);
  }

  enableLocalBtn?.addEventListener("click", async () => {
    enableLocalBtn.disabled = true;
    setStatus("Enabling board camera on this PC…");
    try {
      const response = await fetch("/api/camera/pair-local", {
        method: "POST",
        signal: AbortSignal.timeout(4000),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) throw new Error(data?.error || `Could not enable local camera (${response.status}).`);
      enableLocalBtn.hidden = true;
      setStatus("Enabled for this PC. Open /output/ and allow camera access in the browser.");
    } catch (error) {
      setStatus(error.message || "Could not enable the camera on this PC.");
    } finally {
      enableLocalBtn.disabled = false;
    }
  });
  openLocalOutputBtn?.addEventListener("click", () => {
    window.open(localOutputUrl(), "_blank", "noopener");
  });

  trigger.addEventListener("click", () => {
    dialog.showModal();
    start();
  });
  dialog.addEventListener("close", () => {
    active?.abort();
    select(modeButtons[0]);
    game.reset(false);
    zoom.reset();
    showFrame(false);
    canvas.width = 1;
    canvas.height = 1;
    overlay.width = 1;
    overlay.height = 1;
  });
  window.addEventListener("pagehide", () => active?.abort());
  window.addEventListener("pageshow", event => {
    if (event.persisted && dialog.open) start();
  });
  function select(button) {
    if (mode === button.dataset.cameraMode) return;
    mode = button.dataset.cameraMode;
    for (const option of modeButtons) {
      option.setAttribute("aria-selected", String(option === button));
      option.tabIndex = option === button ? 0 : -1;
    }
    panel.setAttribute("aria-labelledby", button.id);
    if (dialog.open) start();
  }
  for (const button of modeButtons) {
    button.addEventListener("click", () => select(button));
    button.addEventListener("keydown", event => {
      const next = event.key === "Home" ? modeButtons[0] : event.key === "End" ? modeButtons.at(-1)
        : ["ArrowLeft", "ArrowRight"].includes(event.key) ? modeButtons.find(option => option !== button) : null;
      if (!next) return;
      event.preventDefault();
      select(next);
      next.focus();
    });
  }
  bindAutoCalibration();
  trigger.hidden = false;
}

bootCameraPreview();
