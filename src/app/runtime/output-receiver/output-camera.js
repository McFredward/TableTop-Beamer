const MAX_UPLOAD_FPS = 30;
const CLASSIC_JPEG_BYTES_PER_MS = 750; // 6 Mbit/s Wi-Fi ceiling so 4K board uploads never starve Pi WebRTC video.
const LIVE_JPEG_BYTES_PER_MS = 1800; // ~14 Mbit/s headroom for 1080p/720p live-track mode without drowning Pi Wi-Fi.
const CAPTURE_TIMEOUT_MS = 5000;
const OPEN_STREAM_TIMEOUT_MS = 15_000;
const ENCODE_TIMEOUT_MS = 15_000;
const INITIAL_RETRY_MS = 2500;
const MAX_RETRY_MS = 10_000;
const V4L2_REOPEN_DELAY_MS = 350;
// Classic board games (Nemesis, etc., <= 3 FPS high-res): try <= 5 FPS first for cameras that
// natively support low-FPS 4K, then fall back to 15-30 FPS 4K (e.g. 32e4:0678 HDMI USB cameras
// that only expose 30/60fps MJPG & 15fps YUYV) before falling back to 1080p.
const classicHighResCameraConstraints = {
  audio: false,
  video: {
    width: { ideal: 3840, max: 3840 },
    height: { ideal: 2160, max: 2160 },
    frameRate: { ideal: 5, max: 5 },
  },
};
const classicHighResRelaxedCameraConstraints = {
  audio: false,
  video: {
    width: { ideal: 3840, max: 3840 },
    height: { ideal: 2160, max: 2160 },
    frameRate: { ideal: 15 },
  },
};
const classicFallbackCameraConstraints = {
  audio: false,
  video: {
    width: { ideal: 1920 },
    height: { ideal: 1080 },
    frameRate: { ideal: 5 },
  },
};
// Wargame / RPG live-track mode: stay at 1080p (4x lighter than 4K on Pi VideoCaptureService)
// since live frames are downscaled to 1280/1600px anyway.
const liveCameraConstraints = {
  audio: false,
  video: {
    width: { ideal: 1920, max: 3840 },
    height: { ideal: 1080, max: 2160 },
    frameRate: { ideal: 15, max: 30 },
  },
};
const liveFallbackCameraConstraints = {
  audio: false,
  video: {
    width: { ideal: 1280 },
    height: { ideal: 720 },
    frameRate: { ideal: 15 },
  },
};

function withTimeout(promise, ms, label, onLateResolve = null) {
  let timer;
  let timedOut = false;
  const wrapped = Promise.resolve(promise).then(
    (value) => {
      if (timedOut && typeof onLateResolve === "function") {
        try { onLateResolve(value); } catch {}
      }
      return value;
    },
    (err) => {
      if (timedOut) return undefined;
      throw err;
    },
  );
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
  });
  return Promise.race([wrapped, timeout]).finally(() => clearTimeout(timer));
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
    // Resolve timeouts as non-fatal upload errors so captureNext() keeps the live USB camera track intact!
    timer = setTimeout(() => finish(resolve, { error: "Camera frame upload timed out", timedOut: true }), ENCODE_TIMEOUT_MS);
    worker.onmessage = ({ data }) => finish(resolve, data);
    worker.onerror = (event) => finish(resolve, { error: event.message || "Camera encoder failed", workerError: true });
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

const VIRTUAL_OR_ISP_CAMERA_RE = /\b(bcm2835|pispbe|rp1-cfe|rpi-hevc|hevc-dec|unicam|v4l2loopback|dummy|obs virtual camera|virtual camera|snap camera|manycam|meta quest)\b/i;

export async function openBoardCameraStream(mediaDevices = navigator.mediaDevices, { highResMode = false } = {}) {
  if (!mediaDevices?.getUserMedia) {
    throw new Error("getUserMedia unavailable");
  }
  const attempts = highResMode
    ? [classicHighResCameraConstraints, classicHighResRelaxedCameraConstraints, classicFallbackCameraConstraints]
    : [liveCameraConstraints, liveFallbackCameraConstraints];
  let firstError = null;
  for (const constraints of attempts) {
    try {
      const stream = await mediaDevices.getUserMedia(constraints);
      return { stream, videoInputCount: null, deviceLabel: stream?.getVideoTracks?.()[0]?.label || "" };
    } catch (err) {
      if (!firstError) firstError = err;
      if (err?.name === "NotAllowedError" || err?.name === "PermissionDeniedError" || err?.name === "SecurityError") {
        throw err;
      }
    }
  }

  let videoInputs = [];
  if (typeof mediaDevices.enumerateDevices === "function") {
    try {
      const all = await mediaDevices.enumerateDevices();
      videoInputs = (Array.isArray(all) ? all : []).filter(d => d?.kind === "videoinput");
      // Prefer physical USB cameras ahead of Pi internal ISP/codec V4L2 nodes.
      videoInputs.sort((a, b) => {
        const aVirt = VIRTUAL_OR_ISP_CAMERA_RE.test(a.label || "") ? 1 : 0;
        const bVirt = VIRTUAL_OR_ISP_CAMERA_RE.test(b.label || "") ? 1 : 0;
        return aVirt - bVirt;
      });
    } catch {}
  }

  for (const dev of videoInputs) {
    if (!dev?.deviceId) continue;
    const perDeviceAttempts = highResMode
      ? [
          { deviceId: { exact: dev.deviceId }, width: { ideal: 3840, max: 3840 }, height: { ideal: 2160, max: 2160 } },
          { deviceId: { exact: dev.deviceId }, width: { ideal: 1920 }, height: { ideal: 1080 } },
          { deviceId: { exact: dev.deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } },
          { deviceId: { exact: dev.deviceId } },
        ]
      : [
          { deviceId: { exact: dev.deviceId }, width: { ideal: 1920 }, height: { ideal: 1080 } },
          { deviceId: { exact: dev.deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } },
          { deviceId: { exact: dev.deviceId } },
        ];
    for (const video of perDeviceAttempts) {
      try {
        const stream = await mediaDevices.getUserMedia({ audio: false, video });
        return {
          stream,
          videoInputCount: videoInputs.length,
          deviceLabel: stream?.getVideoTracks?.()[0]?.label || dev.label || "",
        };
      } catch (err) {
        if (err?.name === "NotAllowedError" || err?.name === "PermissionDeniedError" || err?.name === "SecurityError") {
          throw err;
        }
        if (err?.name === "NotReadableError" || err?.name === "NotFoundError" || err?.name === "DevicesNotFoundError") {
          break;
        }
      }
    }
  }

  try {
    const stream = await mediaDevices.getUserMedia({ audio: false, video: true });
    return {
      stream,
      videoInputCount: videoInputs.length,
      deviceLabel: stream?.getVideoTracks?.()[0]?.label || "",
    };
  } catch (err) {
    const finalErr = firstError || err;
    try {
      finalErr.videoInputCount = videoInputs.length;
      finalErr.deviceLabels = videoInputs.map(d => d.label || d.deviceId).slice(0, 6);
    } catch {}
    throw finalErr;
  }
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
  let configEnabled = false;
  let currentFps = 10;
  let serverHighRes = false;
  let calibratingHighRes = false;
  const isHighResEffective = () => serverHighRes || calibratingHighRes;
  const isLocalHost = ["localhost", "127.0.0.1", "[::1]"].includes(window.location?.hostname || "");
  window.addEventListener("tt-beamer:camera-high-res", (ev) => {
    if (typeof ev?.detail?.highRes === "boolean") {
      calibratingHighRes = ev.detail.highRes;
    }
  });

  const status = document.getElementById("output-camera-status");
  const message = document.getElementById("output-camera-message");
  const retry = document.getElementById("output-camera-retry");
  let lastReportedKey = null;
  let consecutiveOpenFailures = 0;
  function reportStatus(detail, meta = {}) {
    if (!configEnabled) return;
    const cleaned = detail ? String(detail).trim().slice(0, 240) : "";
    const errorName = typeof meta.errorName === "string" ? meta.errorName.slice(0, 64) : "";
    const videoInputCount = Number.isInteger(meta.videoInputCount) ? meta.videoInputCount : null;
    const consecutiveFailures = Number.isInteger(meta.consecutiveFailures) ? meta.consecutiveFailures : 0;
    const healRequested = Boolean(meta.healRequested);
    const reportKey = `${cleaned}|${errorName}|${videoInputCount}|${healRequested ? 1 : 0}`;
    if (reportKey === lastReportedKey) return;
    lastReportedKey = reportKey;
    void fetch("/api/camera/output-status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        detail: cleaned,
        ...(errorName ? { errorName } : {}),
        ...(videoInputCount !== null ? { videoInputCount } : {}),
        ...(consecutiveFailures > 0 ? { consecutiveFailures } : {}),
        ...(healRequested ? { healRequested: true } : {}),
      }),
      signal: AbortSignal.timeout(2500),
    }).then((res) => {
      const nextFps = Number(res.headers.get("X-Camera-Target-Fps"));
      if (Number.isFinite(nextFps) && nextFps >= 1 && nextFps <= MAX_UPLOAD_FPS) currentFps = nextFps;
      const nextHighRes = res.headers.get("X-Camera-High-Res");
      if (nextHighRes !== null) serverHighRes = nextHighRes === "1";
      if (res.headers.get("X-Camera-Healing") === "1" && !status.hidden) {
        message.textContent = "Board camera unavailable — auto-healing camera on output host…";
      }
    }).catch(() => {});
  }
  function show(text, canRetry = false, serverDetail = text, meta = {}) {
    message.textContent = text;
    retry.hidden = !canRetry;
    status.hidden = !text;
    reportStatus(serverDetail, meta);
  }

  let active;
  let timer;
  let retryTimer;
  let nativeFallbackTimer;
  let retryDelayMs = INITIAL_RETRY_MS;
  let restartOnShow = false;
  let waitingForDevice = false;

  function clearRetryTimer() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function clearNativeFallbackTimer() {
    if (nativeFallbackTimer) {
      clearTimeout(nativeFallbackTimer);
      nativeFallbackTimer = null;
    }
  }

  function scheduleNativeFallbackCheck() {
    clearNativeFallbackTimer();
    if (document.hidden) return;
    nativeFallbackTimer = setTimeout(() => {
      nativeFallbackTimer = null;
      if (!document.hidden && !configEnabled) void syncOutputCameraConfig();
    }, 15_000);
  }

  function stopCameraCapture() {
    clearRetryTimer();
    clearNativeFallbackTimer();
    clearTimeout(timer);
    if (active) {
      active.abort();
      active = null;
    }
    waitingForDevice = false;
    message.textContent = "";
    retry.hidden = true;
    status.hidden = true;
  }

  function scheduleAutoRetry(delay = retryDelayMs) {
    clearRetryTimer();
    if (document.hidden || !configEnabled) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (configEnabled && !active && !document.hidden) start();
    }, delay);
    retryDelayMs = Math.min(MAX_RETRY_MS, Math.round(retryDelayMs * 1.5));
  }

  function isHardwareCameraError(error) {
    const name = String(error?.name || "");
    const msg = String(error?.message || "");
    if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") return false;
    if (error?.videoInputCount === 0) return true;
    return /^(NotFoundError|DevicesNotFoundError|NotReadableError|TrackStartError|OverconstrainedError|CameraFrozenError|CameraCaptureTimeoutError|CameraOpenTimeoutError|CameraTrackMutedError)$/.test(name) ||
      /No USB board camera|Camera disconnected|device busy|grabFrame timed out|takePhoto timed out|getUserMedia timed out|openBoardCameraStream timed out|track stayed muted|camera image frozen/i.test(msg);
  }

  function describeCameraError(error) {
    const name = error?.name || "";
    const msg = String(error?.message || "");
    if (name === "NotAllowedError" || name === "PermissionDeniedError") {
      return "Camera permission denied in the /output/ browser.";
    }
    if (name === "NotFoundError" || name === "DevicesNotFoundError") {
      return "No USB board camera detected (retrying automatically…).";
    }
    if (name === "NotReadableError" || name === "TrackStartError" || name === "AbortError") {
      return "Board camera device busy (retrying automatically…).";
    }
    if (name === "CameraFrozenError" || /camera image frozen/i.test(msg)) {
      return "Board camera image frozen — restarting USB capture…";
    }
    if (name === "CameraCaptureTimeoutError" || /grabFrame timed out|takePhoto timed out/i.test(msg)) {
      return `Board camera capture hung (${msg || name}) — restarting USB capture…`;
    }
    if (name === "CameraTrackMutedError" || /track stayed muted/i.test(msg)) {
      return "Board camera video track stayed muted — restarting USB capture…";
    }
    if (/timed out|timeout|upload|Failed to fetch|NetworkError/i.test(msg)) {
      return `Camera stream slowed (${msg || name || "timeout"}, retrying automatically…).`;
    }
    return `Camera stream interrupted (${name || msg || "error"}, retrying automatically…).`;
  }

  function checkBrowserCameraSupport() {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      const port = window.location?.port ? `:${window.location.port}` : "";
      show(`The board camera needs a trusted connection (on this PC, open http://localhost${port}/output/).`);
      return false;
    }
    if (!window.ImageCapture || !window.OffscreenCanvas) {
      show("This browser cannot capture the board camera. Open /output/ in Chrome, Edge, or Chromium.");
      return false;
    }
    return true;
  }

  function start() {
    if (!configEnabled || active) return;
    if (!checkBrowserCameraSupport()) return;
    clearRetryTimer();
    const controller = new AbortController();
    const { signal } = controller;
    active = controller;
    waitingForDevice = false;
    show("Allow access to the board camera in this browser.");

    void (async () => {
      let stream;
      let worker;
      try {
        const openedHighRes = serverHighRes || currentFps <= 3;
        const opened = await withTimeout(
          openBoardCameraStream(navigator.mediaDevices, { highResMode: openedHighRes }),
          OPEN_STREAM_TIMEOUT_MS,
          "openBoardCameraStream",
          (late) => { late?.stream?.getTracks?.().forEach((t) => t.stop()); },
        ).catch((err) => {
          if (/timed out/i.test(String(err?.message || ""))) {
            err.name = "CameraOpenTimeoutError";
          }
          throw err;
        });
        stream = opened.stream;
        if (signal.aborted) return;
        const track = stream.getVideoTracks()[0];
        const capture = new ImageCapture(track);
        // Always use grabFrame() from the already-running V4L2 video ring buffer instead of
        // calling takePhoto() thousands of times per match: USB 3.0 HDMI/UVC cameras without
        // hardware still capture (bStillCaptureMethod=0, e.g. 32e4:0678) trigger EP0 UVC control
        // queries (GET_DEF/SET_CUR/commit) on takePhoto/reopen which can deadlock with USB 3.0 LPM!
        let consecutiveErrors = 0;
        let consecutiveGrabTimeouts = 0;
        let mutedSince = 0;
        let lastFingerprint = null;
        let identicalFingerprintCount = 0;
        let identicalFingerprintSince = 0;
        // Cache-bust worker URL so Pi Chromium always runs the matching encoder worker after updates!
        const spawnEncoderWorker = () => new Worker(new URL("./output-camera-encode.worker.js?v=7", import.meta.url), { type: "module" });
        worker = spawnEncoderWorker();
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
          const hwErr = disconnected || isHardwareCameraError(error);
          if (hwErr) consecutiveOpenFailures += 1;
          else consecutiveOpenFailures = 0;
          console.warn("[output-camera]", error);
          const errName = error?.name || "CameraStreamError";
          const healRequested = !isLocalHost && hwErr && consecutiveOpenFailures >= 2;
          show(
            healRequested
              ? "Board camera unavailable — requesting automatic camera recovery…"
              : (hwErr ? "Board camera unavailable. Check the USB connection and browser camera permission." : "Camera stream reconnecting…"),
            true,
            describeCameraError(error),
            {
              errorName: errName,
              videoInputCount: Number.isInteger(error?.videoInputCount) ? error.videoInputCount : null,
              consecutiveFailures: consecutiveOpenFailures,
              healRequested,
            },
          );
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
                const mutedErr = new Error("Camera track stayed muted for >6s — restarting capture");
                mutedErr.name = "CameraTrackMutedError";
                fail(mutedErr, true);
                return;
              }
            } else {
              mutedSince = 0;
              let frame = null;
              const classicLowFps = isHighResEffective() || currentFps <= 3;
              if (signal.aborted) return;
              try {
                // Close any late-resolving ImageBitmap after timeout so V4L2/shared-memory buffers never leak!
                frame = await withTimeout(
                  capture.grabFrame(),
                  CAPTURE_TIMEOUT_MS,
                  "grabFrame",
                  (lateBitmap) => { lateBitmap?.close?.(); },
                );
                consecutiveGrabTimeouts = 0;
              } catch (grabErr) {
                if (signal.aborted) return;
                consecutiveGrabTimeouts += 1;
                if (track.readyState === "live" && consecutiveGrabTimeouts < 3) {
                  delay = Math.max(delay, 1200);
                  if (!signal.aborted) {
                    timer = setTimeout(captureNext, delay);
                  }
                  return;
                }
                const timeoutErr = new Error(grabErr?.message || "grabFrame timed out repeatedly");
                timeoutErr.name = "CameraCaptureTimeoutError";
                throw timeoutErr;
              }
              if (signal.aborted) {
                frame.close?.();
                return;
              }
              const encodeOpts = classicLowFps
                ? { maxWidth: 0, quality: 0.76 }
                : (currentFps >= 12 ? { maxWidth: 1280, quality: 0.70 } : { maxWidth: 1600, quality: 0.74 });
              const { bytes, status: httpStatus, fingerprint, serverFrozen, nativeActive, error, nextFps, nextHighRes, timedOut, workerError } = await sendFrame(worker, frame, encodeOpts, signal);
              if (nativeActive) {
                // Native Linux V4L2 MJPG uploader took over: yield /dev/video0 immediately so
                // Chromium's VideoCaptureService shuts down and stops decoding 4K@30fps!
                configEnabled = false;
                stopCameraCapture();
                scheduleNativeFallbackCheck();
                return;
              }
              if (timedOut || workerError) {
                // Recycle the stalled encoder worker cleanly without touching the live USB camera track!
                try { worker.terminate(); } catch {}
                if (!signal.aborted) worker = spawnEncoderWorker();
              }
              // Detect wedged Linux UVC/V4L2 streams that keep yielding the exact same frozen frame forever!
              if (!error && fingerprint) {
                if (fingerprint === lastFingerprint) {
                  identicalFingerprintCount += 1;
                } else {
                  lastFingerprint = fingerprint;
                  identicalFingerprintCount = 1;
                  identicalFingerprintSince = performance.now();
                }
                const frozenLocally = identicalFingerprintCount >= 15 && (performance.now() - identicalFingerprintSince) >= 20_000;
                if (serverFrozen || frozenLocally) {
                  const frozenErr = new Error("Board camera image frozen (identical frames repeated) — restarting capture");
                  frozenErr.name = "CameraFrozenError";
                  fail(frozenErr, true);
                  return;
                }
              }
              if (Number.isFinite(nextFps) && nextFps >= 1 && nextFps <= MAX_UPLOAD_FPS) {
                currentFps = nextFps;
                delay = 1000 / currentFps;
              }
              if (typeof nextHighRes === "boolean") {
                serverHighRes = nextHighRes;
              }
              if (httpStatus === 403) {
                configEnabled = false;
                stopCameraCapture();
                return;
              }
              // When switching between classic board (4K low-FPS) and wargame live-track (1080p fast)
              // outside an active calibration run, wait briefly for Linux V4L2 to release /dev/video0
              // before reopening with the matching profile so we never trigger a false NotReadableError.
              if (!calibratingHighRes && serverHighRes !== openedHighRes) {
                controller.abort();
                active = null;
                retryDelayMs = INITIAL_RETRY_MS;
                scheduleAutoRetry(V4L2_REOPEN_DELAY_MS);
                return;
              }
              const bytesPerMs = (isHighResEffective() || currentFps <= 3)
                ? CLASSIC_JPEG_BYTES_PER_MS
                : LIVE_JPEG_BYTES_PER_MS;
              delay = Math.max(delay, (bytes || 0) / bytesPerMs);
              if (error) {
                consecutiveErrors++;
                // Network / HTTP upload stalls (e.g. during large local AI model downloads on the PC)
                // do NOT mean the Pi USB camera hardware failed — NEVER tear down a live USB track or
                // trigger Pi `--heal-camera` (which kills USB & restarts Chromium!) on transient upload errors!
                const isUploadNetworkError = /Camera upload|timed out|timeout|aborted|Failed to fetch|NetworkError|HTTP 5|HTTP 429/i.test(String(error));
                if (isUploadNetworkError && track.readyState === "live") {
                  show("Camera upload slowed — retrying…", false);
                  delay = Math.max(delay, Math.min(3000, 900 * Math.min(4, consecutiveErrors)));
                } else {
                  show("Camera upload interrupted. Retrying…", false, `Camera upload error: ${error}`);
                  if (consecutiveErrors >= 5) {
                    fail(new Error(`Camera upload failed ${consecutiveErrors}x (${error}) — restarting stream`));
                    return;
                  }
                  delay = Math.max(delay, 900);
                }
              } else {
                consecutiveErrors = 0;
                consecutiveOpenFailures = 0;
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
        consecutiveOpenFailures += 1;
        console.warn("[output-camera]", error);
        const errName = error?.name || "CameraOpenError";
        const hwErr = isHardwareCameraError(error);
        const healRequested = !isLocalHost && hwErr && consecutiveOpenFailures >= 2;
        show(
          healRequested
            ? "Board camera unavailable — requesting automatic camera recovery…"
            : "Board camera unavailable. Check the USB connection and browser camera permission.",
          true,
          describeCameraError(error),
          {
            errorName: errName,
            videoInputCount: Number.isInteger(error?.videoInputCount) ? error.videoInputCount : null,
            consecutiveFailures: consecutiveOpenFailures,
            healRequested,
          },
        );
        scheduleAutoRetry(error?.name === "NotAllowedError" ? MAX_RETRY_MS : retryDelayMs);
      } finally {
        if (signal.aborted) stream?.getTracks().forEach((track) => track.stop());
      }
    })();
  }

  async function syncOutputCameraConfig() {
    try {
      const cfg = await fetchOutputCameraConfig();
      const nextEnabled = Boolean(cfg?.enabled);
      const nativeActive = Boolean(cfg?.nativeActive);
      if (nextEnabled) {
        currentFps = Math.max(1, Math.min(MAX_UPLOAD_FPS, Number(cfg.fps) || currentFps || 10));
        serverHighRes = Boolean(cfg.highRes);
      }
      if (nextEnabled && !configEnabled) {
        clearNativeFallbackTimer();
        configEnabled = true;
        retryDelayMs = INITIAL_RETRY_MS;
        lastReportedKey = null;
        if (!document.hidden) start();
      } else if (!nextEnabled && configEnabled) {
        configEnabled = false;
        stopCameraCapture();
        if (nativeActive) scheduleNativeFallbackCheck();
      } else if (!nextEnabled && nativeActive) {
        scheduleNativeFallbackCheck();
      } else {
        clearNativeFallbackTimer();
      }
    } catch {}
  }

  retry.addEventListener("click", () => {
    retryDelayMs = INITIAL_RETRY_MS;
    if (configEnabled) start();
    else void syncOutputCameraConfig();
  });
  navigator.mediaDevices?.addEventListener?.("devicechange", () => {
    if (configEnabled && (waitingForDevice || !active) && !document.hidden) {
      retryDelayMs = INITIAL_RETRY_MS;
      start();
    }
  });
  window.addEventListener("tt-beamer:camera-config-changed", () => {
    void syncOutputCameraConfig();
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && configEnabled && !active) {
      retryDelayMs = INITIAL_RETRY_MS;
      start();
    }
  });
  window.addEventListener("pagehide", () => {
    clearRetryTimer();
    clearNativeFallbackTimer();
    restartOnShow = Boolean(active);
    active?.abort();
    active = null;
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted && restartOnShow && configEnabled) start();
  });
  await syncOutputCameraConfig();
}
