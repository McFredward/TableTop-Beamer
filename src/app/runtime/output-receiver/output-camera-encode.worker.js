const MAX_DIRECT_JPEG_BYTES = 1_500_000;
let canvas;
let context;

async function encode(bitmap, maxWidth = 0, quality = 0.76) {
  try {
    const scale = maxWidth > 0 && bitmap.width > maxWidth ? (maxWidth / bitmap.width) : 1;
    const w = Math.max(64, Math.round(bitmap.width * scale));
    const h = Math.max(64, Math.round(bitmap.height * scale));
    // Recreate OffscreenCanvas when dimensions change so Pi Chromium GPU/Skia 2D context never corrupts.
    // willReadFrequently: true keeps the 2D canvas CPU-backed instead of GPU-backed, preventing
    // Chromium's gpu-process from stalling VizCompositor for 67-117 ms on a 33 MB 4K glReadPixels
    // readback during convertToBlob() (which froze HDMI video playback every ~1s on Raspberry Pi 5).
    if (!canvas || !context || canvas.width !== w || canvas.height !== h) {
      canvas = new OffscreenCanvas(w, h);
      context = canvas.getContext("2d", { alpha: false, willReadFrequently: true });
    }
    context.drawImage(bitmap, 0, 0, w, h);
    return await canvas.convertToBlob({ type: "image/jpeg", quality });
  } catch (err) {
    canvas = null;
    context = null;
    throw err;
  } finally {
    bitmap.close();
  }
}

async function fingerprintBlob(blob) {
  try {
    const buf = new Uint8Array(await blob.arrayBuffer());
    const len = buf.length;
    if (!len) return "0";
    // Sample 64 evenly-spaced bytes across the compressed JPEG scan data (fast <0.05ms, catches stuck V4L2 frames).
    let h1 = 2166136261 >>> 0;
    let h2 = len >>> 0;
    const step = Math.max(1, Math.floor(len / 64));
    for (let i = 0; i < len; i += step) {
      h1 = Math.imul(h1 ^ buf[i], 16777619) >>> 0;
      h2 = Math.imul(h2 ^ buf[len - 1 - i], 16777619) >>> 0;
    }
    return `${len}:${h1.toString(16)}:${h2.toString(16)}`;
  } catch {
    return null;
  }
}

self.onmessage = async ({ data }) => {
  try {
    const frame = (data && typeof data === "object" && "frame" in data) ? data.frame : data;
    const maxWidth = Number(data?.maxWidth) || 0;
    const quality = Number(data?.quality) || 0.76;
    let jpeg = frame;
    if (!(frame instanceof Blob)) {
      jpeg = await encode(frame, maxWidth, quality);
    } else if (frame.size > MAX_DIRECT_JPEG_BYTES || maxWidth > 0) {
      jpeg = await encode(await createImageBitmap(frame), maxWidth, quality);
    }
    const fingerprint = await fingerprintBlob(jpeg);
    const response = await fetch("/api/camera/frame", {
      method: "POST",
      headers: { "Content-Type": "image/jpeg" },
      body: jpeg,
      priority: "low",
      signal: AbortSignal.timeout(13_000),
    });
    const rawFps = response.headers.get("X-Camera-Target-Fps");
    const rawHighRes = response.headers.get("X-Camera-High-Res");
    const serverFrozen = response.headers.get("X-Camera-Frozen") === "1";
    const nativeActive = response.headers.get("X-Camera-Native-Active") === "1";
    self.postMessage({
      bytes: jpeg.size,
      status: response.status,
      fingerprint,
      serverFrozen,
      nativeActive,
      error: response.ok ? null : `Camera upload returned HTTP ${response.status}`,
      ...(rawFps !== null ? { nextFps: Number(rawFps) } : {}),
      ...(rawHighRes !== null ? { nextHighRes: rawHighRes === "1" } : {}),
    });
  } catch (error) {
    canvas = null;
    context = null;
    self.postMessage({ error: error?.message || String(error) });
  }
};
