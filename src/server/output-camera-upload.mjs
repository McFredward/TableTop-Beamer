import { createHash } from "node:crypto";
import { isIP } from "node:net";

const MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_FRAMES_PER_SECOND = 10;
const MIN_FRAMES_PER_SECOND = 1;
const MAX_FRAMES_PER_SECOND = 30;
const DEFAULT_FROZEN_FRAME_COUNT = 15;
const DEFAULT_FROZEN_WINDOW_MS = 20_000;
const JPEG_SIZE_MARKERS = new Set([0xc0, 0xc1, 0xc2]);

function normalizePeerAddress(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed === "::1") return "127.0.0.1";
  const stripped = trimmed.replace(/^::ffff:/i, "");
  return isIP(stripped) === 4 ? stripped : null;
}

export function isLoopbackPeerAddress(raw) {
  return normalizePeerAddress(raw) === "127.0.0.1";
}

export function jpegDimensions(jpeg) {
  if (jpeg.length < 16 || jpeg.readUInt16BE(0) !== 0xffd8 ||
      jpeg.readUInt16BE(jpeg.length - 2) !== 0xffd9) return null;

  // The browser encodes ordinary baseline JPEG. Read its size before the scan.
  for (let offset = 2; offset + 4 <= jpeg.length;) {
    if (jpeg[offset++] !== 0xff) return null;
    while (jpeg[offset] === 0xff) offset++;
    const marker = jpeg[offset++];
    if (marker === 0xda || offset + 2 > jpeg.length) return null;
    const length = jpeg.readUInt16BE(offset);
    if (length < 2 || offset + length > jpeg.length) return null;
    if (JPEG_SIZE_MARKERS.has(marker)) {
      if (length < 8) return null;
      const height = jpeg.readUInt16BE(offset + 3);
      const width = jpeg.readUInt16BE(offset + 5);
      return width && height && width <= 4096 && height <= 4096 &&
        width * height <= 3840 * 2160 ? { width, height } : null;
    }
    offset += length;
  }
  return null;
}

export function createOutputCameraUpload({
  address,
  staleMs = 8500,
  defaultFps = DEFAULT_FRAMES_PER_SECOND,
  defaultHighRes = false,
  frozenFrameCount = DEFAULT_FROZEN_FRAME_COUNT,
  frozenWindowMs = DEFAULT_FROZEN_WINDOW_MS,
  nativeUploaderTtlMs = 12_000,
} = {}) {
  let ipv4;
  let addressRevision = 0;
  let targetFps = Math.max(MIN_FRAMES_PER_SECOND, Math.min(MAX_FRAMES_PER_SECOND, Math.round(Number(defaultFps) || DEFAULT_FRAMES_PER_SECOND)));
  let highResMode = Boolean(defaultHighRes);
  let frame = null;
  let detail = null;
  let lastErrorName = null;
  let videoInputCount = null;
  let consecutiveFailures = 0;
  let healing = false;
  let lastHealOutcome = null;
  let lastHealAt = null;
  let framesReceived = 0;
  let generation = 0;
  let pending = false;
  let rate = null;
  let intervalStart = 0;
  let intervalFrames = 0;
  let intervalBytes = 0;
  let lastFrameHash = null;
  let identicalFrameCount = 0;
  let identicalSince = 0;
  let frozen = false;
  let nativeUploaderUntil = 0;

  const isNativeUploaderHeader = (req) => String(req?.headers?.["x-camera-uploader"] || "").toLowerCase() === "native";
  const isNativeUploaderActive = () => nativeUploaderUntil > performance.now();

  function setTargetFps(fps) {
    const n = Math.round(Number(fps));
    if (!Number.isFinite(n)) return targetFps;
    targetFps = Math.max(MIN_FRAMES_PER_SECOND, Math.min(MAX_FRAMES_PER_SECOND, n));
    return targetFps;
  }

  function setHighResMode(enabled) {
    highResMode = Boolean(enabled);
  }

  function setHealingState({ active = false, outcome = null } = {}) {
    healing = Boolean(active);
    if (outcome !== undefined) lastHealOutcome = outcome;
    if (active || outcome) lastHealAt = new Date().toISOString();
  }

  function setAddress(value) {
    const valid = normalizePeerAddress(value);
    if (ipv4 === valid) return;
    ipv4 = valid;
    addressRevision++;
    frame = null;
    detail = null;
    lastErrorName = null;
    videoInputCount = null;
    consecutiveFailures = 0;
    healing = false;
    lastHealOutcome = null;
    rate = null;
    lastFrameHash = null;
    identicalFrameCount = 0;
    identicalSince = 0;
    frozen = false;
    nativeUploaderUntil = 0;
  }
  setAddress(address);

  function isAllowed(req) {
    if (ipv4 === null) return false;
    const peer = normalizePeerAddress(req?.socket?.remoteAddress);
    if (!peer) return false;
    if (ipv4 === "127.0.0.1") {
      if (peer === "127.0.0.1") return true;
      const local = normalizePeerAddress(req?.socket?.localAddress);
      return Boolean(local && local === peer);
    }
    return ipv4 === peer;
  }

  function effectiveStaleMs() {
    // Give full-resolution calibration frames generous headroom so a transient Wi-Fi pause
    // never bumps `generation` and aborts an active auto-calibration run.
    return highResMode ? Math.max(staleMs, 10_000) : staleMs;
  }

  function latestFrame() {
    if (frozen) return null;
    return frame && performance.now() - frame.arrival < effectiveStaleMs() ? frame : null;
  }

  async function upload(req, readRawBody) {
    const origin = req.headers.origin;
    const host = req.headers.host;
    if (!isAllowed(req) || !host || (origin !== "http://" + host && origin !== "https://" + host)) {
      return { code: 403, error: "Camera upload is not allowed for this client" };
    }
    if (req.headers["content-type"] !== "image/jpeg") {
      return { code: 415, error: "Expected image/jpeg" };
    }
    const length = Number(req.headers["content-length"]);
    if (!Number.isSafeInteger(length) || length < 16 || length > MAX_BYTES) {
      return { code: 413, error: "Invalid camera frame size" };
    }
    if (pending) return { code: 429, error: "A camera frame is being received" };

    pending = true;
    const isNative = isNativeUploaderHeader(req);
    const revision = addressRevision;
    const timeout = setTimeout(() => req.destroy(), effectiveStaleMs());
    timeout.unref();
    try {
      const jpeg = await readRawBody(req, { maxBytes: MAX_BYTES });
      if (revision !== addressRevision) return { code: 403, error: "Camera connection changed" };
      const dimensions = jpegDimensions(jpeg);
      if (jpeg.length !== length || !dimensions) return { code: 400, error: "Invalid camera JPEG" };
      const arrival = performance.now();
      let nativeTransition = false;
      if (isNative) {
        const wasNative = isNativeUploaderActive();
        nativeUploaderUntil = arrival + Math.max(effectiveStaleMs(), nativeUploaderTtlMs);
        nativeTransition = !wasNative;
      }
      const digest = createHash("sha1").update(jpeg).digest("hex");
      if (digest === lastFrameHash) {
        identicalFrameCount += 1;
      } else {
        lastFrameHash = digest;
        identicalFrameCount = 1;
        identicalSince = arrival;
      }
      const isFrozenNow = identicalFrameCount >= frozenFrameCount && (arrival - identicalSince) >= frozenWindowMs;
      const wasFresh = Boolean(latestFrame());
      frozen = isFrozenNow;
      if (frozen) {
        detail = "Board camera image is frozen (identical frames repeated) — recovering camera…";
        lastErrorName = "CameraFrozenError";
        rate = null;
        return {
          code: 204,
          frozen: true,
          nativeTransition,
          headers: {
            "X-Camera-Target-Fps": String(highResMode ? Math.min(targetFps, 3) : targetFps),
            "X-Camera-High-Res": highResMode ? "1" : "0",
            "X-Camera-Frozen": "1",
            ...(healing ? { "X-Camera-Healing": "1" } : {}),
            ...(!isNative && isNativeUploaderActive() ? { "X-Camera-Native-Active": "1" } : {}),
          },
        };
      }
      if (!wasFresh) {
        generation++;
        intervalStart = arrival;
        intervalFrames = 0;
        intervalBytes = 0;
        rate = null;
      } else {
        intervalFrames++;
        intervalBytes += jpeg.length;
      }
      frame = { jpeg, ...dimensions, arrival, generation, sequence: ++framesReceived, receivedAt: new Date().toISOString() };
      detail = null;
      lastErrorName = null;
      consecutiveFailures = 0;
      healing = false;
      lastHealOutcome = null;
      const elapsed = arrival - intervalStart;
      if (elapsed >= 1000) {
        rate = {
          fps: Math.round(intervalFrames * 10000 / elapsed) / 10,
          megabitsPerSecond: Math.round(intervalBytes * 8 / elapsed) / 1000,
        };
        intervalStart = arrival;
        intervalFrames = 0;
        intervalBytes = 0;
      }
      return {
        code: 204,
        frozen: false,
        nativeTransition,
        headers: {
          "X-Camera-Target-Fps": String(highResMode ? Math.min(targetFps, 3) : targetFps),
          "X-Camera-High-Res": highResMode ? "1" : "0",
          ...(!isNative && isNativeUploaderActive() ? { "X-Camera-Native-Active": "1" } : {}),
        },
      };
    } catch {
      return { code: 400, error: "Incomplete camera frame" };
    } finally {
      clearTimeout(timeout);
      pending = false;
    }
  }

  async function reportStatus(req, readRawBody) {
    const origin = req.headers.origin;
    const host = req.headers.host;
    if (!isAllowed(req) || !host || (origin !== "http://" + host && origin !== "https://" + host)) {
      return { code: 403, error: "Camera status update is not allowed for this client" };
    }
    try {
      const isNative = isNativeUploaderHeader(req);
      const raw = await readRawBody(req, { maxBytes: 1024 });
      const parsed = JSON.parse(raw.toString("utf8"));
      let nativeTransition = false;
      if (isNative && typeof parsed?.nativeActive === "boolean") {
        const wasNative = isNativeUploaderActive();
        nativeUploaderUntil = parsed.nativeActive
          ? performance.now() + Math.max(effectiveStaleMs(), nativeUploaderTtlMs)
          : 0;
        nativeTransition = parsed.nativeActive !== wasNative;
      }
      const msg = typeof parsed?.detail === "string" ? parsed.detail.trim().slice(0, 240) : "";
      const errName = typeof parsed?.errorName === "string" ? parsed.errorName.trim().slice(0, 64) : null;
      const vidCount = Number.isInteger(parsed?.videoInputCount) && parsed.videoInputCount >= 0 ? parsed.videoInputCount : null;
      const failCount = Number.isInteger(parsed?.consecutiveFailures) && parsed.consecutiveFailures >= 0 ? parsed.consecutiveFailures : 0;
      const healRequested = Boolean(parsed?.healRequested);
      if ("detail" in (parsed || {}) || msg) detail = msg || null;
      if ("errorName" in (parsed || {}) || errName) lastErrorName = errName || null;
      if (vidCount !== null) videoInputCount = vidCount;
      consecutiveFailures = failCount;
      return {
        code: 204,
        nativeTransition,
        headers: {
          "X-Camera-Target-Fps": String(highResMode ? Math.min(targetFps, 3) : targetFps),
          "X-Camera-High-Res": highResMode ? "1" : "0",
          ...(healing ? { "X-Camera-Healing": "1" } : {}),
        },
        report: {
          detail,
          errorName: lastErrorName,
          videoInputCount,
          consecutiveFailures,
          healRequested,
        },
      };
    } catch {
      return { code: 400, error: "Invalid camera status payload" };
    }
  }

  return {
    get enabled() { return ipv4 !== null; },
    isPairedPeer: (req) => isAllowed(req),
    setAddress,
    setTargetFps,
    getTargetFps: () => targetFps,
    setHighResMode,
    getHighResMode: () => highResMode,
    setHealingState,
    config(req) {
      if (!isAllowed(req)) return { enabled: false };
      const fps = highResMode ? Math.min(targetFps, 3) : targetFps;
      if (!isNativeUploaderHeader(req) && isNativeUploaderActive()) {
        return { enabled: false, nativeActive: true, fps, highRes: highResMode };
      }
      return { enabled: true, fps, highRes: highResMode };
    },
    upload,
    reportStatus,
    latestFrame,
    snapshot() {
      const fresh = latestFrame();
      const nowPerf = performance.now();
      const staleDurationMs = !fresh && frame ? Math.max(0, Math.round(nowPerf - frame.arrival)) : 0;
      const frozenDurationMs = frozen && identicalSince > 0 ? Math.max(0, Math.round(nowPerf - identicalSince)) : 0;
      return {
        source: "output-browser",
        nativeUploader: isNativeUploaderActive(),
        status: fresh ? "streaming" : frozen ? "frozen" : frame ? "stale" : "waiting",
        address: ipv4,
        localMode: ipv4 === "127.0.0.1",
        frozen: !fresh && frozen,
        frozenMs: frozenDurationMs,
        staleMs: staleDurationMs,
        detail: fresh ? null : detail,
        healing: !fresh && healing,
        lastHealOutcome: fresh ? null : lastHealOutcome,
        lastHealAt: fresh ? null : lastHealAt,
        lastErrorName: fresh ? null : lastErrorName,
        videoInputCount: fresh ? null : videoInputCount,
        framesReceived,
        targetFps,
        highResMode,
        frame: fresh && {
          sequence: fresh.sequence, width: fresh.width, height: fresh.height,
          receivedAt: fresh.receivedAt, ageMs: Math.round(nowPerf - fresh.arrival),
        },
        rate: fresh ? rate : null,
      };
    },
  };
}
