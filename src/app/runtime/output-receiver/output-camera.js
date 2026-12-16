const MAX_UPLOAD_FPS = 30;
const JPEG_BYTES_PER_MS = 3500; // ~28 Mbit/s LAN JPEG headroom for smooth 10-20 FPS live feed.
const CAPTURE_TIMEOUT_MS = 4000;
const ENCODE_TIMEOUT_MS = 6000;
const INITIAL_RETRY_MS = 2500;
const MAX_RETRY_MS = 10_000;
const cameraConstraints = {
  audio: false,
  video: {
    width: { ideal: 1920, max: 3840 },
    height: { ideal: 1080, max: 2160 },
    frameRate: { ideal: 20, max: 30 },
  },
};
const fallbackCameraConstraints = {
  audio: false,
  video: {
    width: { ideal: 1280 },
    height: { ideal: 720 },
    frameRate: { ideal: 15 },
  },
};

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function sendFrame(worker, frame, options, signal) {
  return new Promise((resolve, reject) => {
    let timer;
    function finish(callback, value) {
      clearTimeout(timer);
      worker.onmessage = null;
      worker.onerror = null;
      signal.removeEventListener("abort", onAbort);
      callback(value);
    }

    const onAbort = () => finish(reject, signal.reason);
    timer = setTimeout(() => finish(reject, new Error("Camera frame upload timed out")), ENCODE_TIMEOUT_MS);
    worker.onmessage = ({ data }) => finish(resolve, data);
    worker.onerror = (event) => finish(reject, new Error(event.message || "Camera encoder failed"));
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const payload = { frame, maxWidth: options?.maxWidth || 0, quality: options?.quality || 0.76 };
      worker.postMessage(payload, frame instanceof Blob ? [] : [frame]);
    } catch (error) {
      frame.close?.();
      finish(reject, error);
    }
  });
}

async function fetchOutputCameraConfig() {
  let delay = 1500;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const response = await fetch("/api/camera/output-config", {
        cache: "no-store",
        signal: AbortSignal.timeout(3000),
      });
      if (response.ok) return await response.json();
    } catch {}
    await new Promise(resolve => setTimeout(resolve, delay));
    delay = Math.min(5000, Math.round(delay * 1.4));
  }
  throw new Error("Camera configuration unavailable");
}

export async function bootOutputCamera() {
  const initialCfg = await fetchOutputCameraConfig();
  if (!initialCfg?.enabled) return;

  let currentFps = Math.max(1, Math.min(MAX_UPLOAD_FPS, Number(initialCfg.fps) || 10));
  let highResMode = Boolean(initialCfg.highRes);

  const status = document.getElementById("output-camera-status");
  const message = document.getElementById("output-camera-message");
  const retry = document.getElementById("output-camera-retry");
  let lastReportedDetail = null;
  function reportStatus(detail) {
    const cleaned = detail ? String(detail).trim().slice(0, 240) : "";
    if (cleaned === lastReportedDetail) return;
    lastReportedDetail = cleaned;
    void fetch("/api/camera/output-status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ detail: cleaned }),
      signal: AbortSignal.timeout(2500),
    }).then((res) => {
      const nextFps = Number(res.headers.get("X-Camera-Target-Fps"));
      if (Number.isFinite(nextFps) && nextFps >= 1 && nextFps <= MAX_UPLOAD_FPS) currentFps = nextFps;
      const nextHighRes = res.headers.get("X-Camera-High-Res");
      if (nextHighRes !== null) highResMode = nextHighRes === "1";
    }).catch(() => {});
  }
  function show(text, canRetry = false, serverDetail = text) {
    message.textContent = text;
    retry.hidden = !canRetry;
    status.hidden = !text;
    reportStatus(serverDetail);
  }

  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    show("The board camera needs a trusted connection in Chromium.");
    return;
  }
  if (!window.ImageCapture || !window.OffscreenCanvas) {
    show("This browser cannot capture the board camera. Open this page in Chromium.");
    return;
  }

  let active;
  let timer;
  let retryTimer;
  let retryDelayMs = INITIAL_RETRY_MS;
  let restartOnShow = false;
  let waitingForDevice = false;

  function clearRetryTimer() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function scheduleAutoRetry(delay = retryDelayMs) {
    clearRetryTimer();
    if (document.hidden) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!active && !document.hidden) start();
    }, delay);
    retryDelayMs = Math.min(MAX_RETRY_MS, Math.round(retryDelayMs * 1.5));
  }

  function describeCameraError(error) {
    const name = error?.name || "";
    if (name === "NotAllowedError" || name === "PermissionDeniedError") {
      return "Camera permission denied in Chromium on the Pi.";
    }
    if (name === "NotFoundError" || name === "DevicesNotFoundError") {
      return "No USB board camera detected on the Pi (retrying automatically…).";
    }
    if (name === "NotReadableError" || name === "TrackStartError" || name === "AbortError") {
      return "Board camera device busy on the Pi (retrying automatically…).";
    }
    return `Board camera unavailable (${name || error?.message || "error"}, retrying automatically…).`;
  }

  function start() {
    if (active) return;
    clearRetryTimer();
    const controller = new AbortController();
    const { signal } = controller;
    active = controller;
    waitingForDevice = false;
    show("Allow access to the board camera in Chromium.");

    void (async () => {
      let stream;
      let worker;
      try {
        try {
          stream = await navigator.mediaDevices.getUserMedia(cameraConstraints);
        } catch (err) {
          if (err?.name === "OverconstrainedError") {
            stream = await navigator.mediaDevices.getUserMedia(fallbackCameraConstraints);
          } else {
            throw err;
          }
        }
        if (signal.aborted) return;
        const track = stream.getVideoTracks()[0];
        const capture = new ImageCapture(track);
        let usePhoto = typeof capture.takePhoto === "function";
        let consecutiveErrors = 0;
        let mutedSince = 0;
        // Cache-bust worker URL so Pi Chromium always runs the matching encoder worker after updates!
        worker = new Worker(new URL("./output-camera-encode.worker.js?v=2", import.meta.url), { type: "module" });
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          worker.terminate();
          track.stop();
        }, { once: true });
        const fail = (error, disconnected = false) => {
          if (signal.aborted) return;
          controller.abort();
          active = null;
          waitingForDevice = disconnected;
          console.warn("[output-camera]", error);
          show("Board camera unavailable. Check the USB connection and Chromium camera permission.", true, describeCameraError(error));
          scheduleAutoRetry();
        };
        track.addEventListener("ended", () => fail(new Error("Camera disconnected"), true), { once: true });

        async function captureNext() {
          const started = performance.now();
          const periodMs = 1000 / Math.max(1, Math.min(MAX_UPLOAD_FPS, currentFps));
          let delay = periodMs;
          try {
            if (track.muted) {
              if (!mutedSince) mutedSince = performance.now();
              if (performance.now() - mutedSince > 6000) {
                fail(new Error("Camera track stayed muted for >6s — restarting capture"));
                return;
              }
            } else {
              mutedSince = 0;
              let frame;
              // Use full-res still shutter (takePhoto -> 4K) ONLY during calibration (highResMode)
              // or low-FPS quality mode (<= 3 FPS). For high-FPS live camera streaming, grabFrame()
              // + worker downscaling achieves smooth 10-20+ FPS over LAN/Wi-Fi!
              const wantStillPhoto = usePhoto && (highResMode || currentFps <= 3);
              if (wantStillPhoto) {
                const photo = await withTimeout(capture.takePhoto(), CAPTURE_TIMEOUT_MS, "takePhoto").catch(() => null);
                if (photo?.type === "image/jpeg") frame = photo;
                else usePhoto = false;
              }
              if (signal.aborted) return;
              if (!frame) frame = await withTimeout(capture.grabFrame(), CAPTURE_TIMEOUT_MS, "grabFrame");
              if (signal.aborted) {
                frame.close?.();
                return;
              }
              const encodeOpts = highResMode || currentFps <= 3
                ? { maxWidth: 0, quality: 0.80 }
                : (currentFps >= 12 ? { maxWidth: 1280, quality: 0.70 } : { maxWidth: 1600, quality: 0.74 });
              const { bytes, status: httpStatus, error, nextFps, nextHighRes } = await sendFrame(worker, frame, encodeOpts, signal);
              if (Number.isFinite(nextFps) && nextFps >= 1 && nextFps <= MAX_UPLOAD_FPS) {
                currentFps = nextFps;
                delay = 1000 / currentFps;
              }
              if (typeof nextHighRes === "boolean") {
                highResMode = nextHighRes;
              }
              if (httpStatus === 403) {
                controller.abort();
                active = null;
                show("", false, "Pi IP is not paired for camera uploads.");
                scheduleAutoRetry(8000);
                return;
              }
              delay = Math.max(delay, (bytes || 0) / JPEG_BYTES_PER_MS);
              if (error) {
                consecutiveErrors++;
                if (httpStatus === 400 && usePhoto) usePhoto = false;
                show("Camera upload interrupted. Retrying…", false, `Camera upload error: ${error}`);
                if (consecutiveErrors >= 5) {
                  fail(new Error(`Camera upload failed ${consecutiveErrors}x (${error}) — restarting stream`));
                  return;
                }
                delay = Math.max(delay, 900);
              } else {
                consecutiveErrors = 0;
                retryDelayMs = INITIAL_RETRY_MS;
                show("");
              }
            }
            if (!signal.aborted) {
              timer = setTimeout(captureNext, Math.max(0, delay - (performance.now() - started)));
            }
          } catch (error) {
            fail(error);
          }
        }
        void captureNext();
      } catch (error) {
        stream?.getTracks().forEach((track) => track.stop());
        if (signal.aborted) return;
        active = null;
        waitingForDevice = error?.name === "NotFoundError" || error?.name === "NotReadableError";
        console.warn("[output-camera]", error);
        show("Board camera unavailable. Check the USB connection and Chromium camera permission.", true, describeCameraError(error));
        scheduleAutoRetry(error?.name === "NotAllowedError" ? MAX_RETRY_MS : retryDelayMs);
      } finally {
        if (signal.aborted) stream?.getTracks().forEach((track) => track.stop());
      }
    })();
  }

  retry.addEventListener("click", () => {
    retryDelayMs = INITIAL_RETRY_MS;
    start();
  });
  navigator.mediaDevices.addEventListener("devicechange", () => {
    if ((waitingForDevice || !active) && !document.hidden) {
      retryDelayMs = INITIAL_RETRY_MS;
      start();
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !active) {
      retryDelayMs = INITIAL_RETRY_MS;
      start();
    }
  });
  window.addEventListener("pagehide", () => {
    clearRetryTimer();
    restartOnShow = Boolean(active);
    active?.abort();
    active = null;
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted && restartOnShow) start();
  });
  start();
}
