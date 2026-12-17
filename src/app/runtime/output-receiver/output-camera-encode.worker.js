const MAX_DIRECT_JPEG_BYTES = 1_500_000;
let canvas;
let context;

async function encode(bitmap, maxWidth = 0, quality = 0.76) {
  try {
    const scale = maxWidth > 0 && bitmap.width > maxWidth ? (maxWidth / bitmap.width) : 1;
    const w = Math.max(64, Math.round(bitmap.width * scale));
    const h = Math.max(64, Math.round(bitmap.height * scale));
    // Recreate OffscreenCanvas when dimensions change so Pi Chromium GPU/Skia 2D context never corrupts!
    if (!canvas || !context || canvas.width !== w || canvas.height !== h) {
      canvas = new OffscreenCanvas(w, h);
      context = canvas.getContext("2d", { alpha: false });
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
    const response = await fetch("/api/camera/frame", {
      method: "POST",
      headers: { "Content-Type": "image/jpeg" },
      body: jpeg,
      priority: "low",
      signal: AbortSignal.timeout(13_000),
    });
    const rawFps = response.headers.get("X-Camera-Target-Fps");
    const rawHighRes = response.headers.get("X-Camera-High-Res");
    self.postMessage({
      bytes: jpeg.size,
      status: response.status,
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
