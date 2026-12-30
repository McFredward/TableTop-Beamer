import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { jpegDimensions } from "./output-camera-upload.mjs";
import cameraModelPresets from "../../config/camera-models.json" with { type: "json" };

const MAX_PREVIEW_BYTES = 3 * 1024 * 1024;
const MAX_ANNOTATION_AGE_MS = 6000;
const MAX_INFERENCE_AGE_MS = 8000;
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const MAX_MODELS = 16;
const DEFAULT_MODEL_ID = "default";
const MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const MODEL_HEARTBEAT_MS = 12_000;
const MODEL_RESULT_GAP_MS = 9_000;
const MODEL_ERROR_MS = 300_000;
const modelPhases = new Set(["starting", "loading", "preparing", "waiting-camera", "inference", "running", "reconnecting", "error", "stopped"]);
const modelErrors = new Set(["checkpoint", "dependencies", "device", "frame-size", "server", "worker"]);
const visionVariants = /^(seg-nano|seg-large|seg-2xlarge|large|ecdet-m)$/;
const visionWeights = /^(pretrained|checkpoint)$/;
const visionDevices = /^(cpu|cuda|migraphx|directml|coreml)$/;
const registeredCameraModels = new Map();
const modelEffectAliases = new Map();

export function registerCameraModelPresets(models = []) {
  if (!Array.isArray(models)) return;
  for (const model of models) {
    if (!model || typeof model !== "object" || typeof model.id !== "string" || !model.id.trim()) continue;
    const id = model.id.trim();
    registeredCameraModels.set(id, model);
    if (model.effectAliases && typeof model.effectAliases === "object") {
      modelEffectAliases.set(id, model.effectAliases);
    }
  }
}

export function unregisterCameraModelPresets(modelIds = []) {
  if (!Array.isArray(modelIds)) return;
  for (const rawId of modelIds) {
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (!id) continue;
    registeredCameraModels.delete(id);
    modelEffectAliases.delete(id);
  }
}

export function getCameraModelPresets() {
  return [...registeredCameraModels.values()];
}

function seedCameraModelPresetsFromAddons() {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  for (const folder of ["extensions"]) {
    const dir = path.join(rootDir, folder);
    if (!existsSync(dir)) continue;
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name.endsWith("-data")) continue;
        const modelsPath = path.join(dir, entry.name, "camera-models.json");
        if (!existsSync(modelsPath)) continue;
        const parsed = JSON.parse(readFileSync(modelsPath, "utf8"));
        if (Array.isArray(parsed?.models)) registerCameraModelPresets(parsed.models);
      }
    } catch { /* ignore */ }
  }
}

seedCameraModelPresetsFromAddons();
registerCameraModelPresets(cameraModelPresets?.models ?? []);

function validContours(contours) {
  return Array.isArray(contours) && contours.length <= 2 && contours.every(polygon =>
    Array.isArray(polygon) && polygon.length >= 3 && polygon.length <= 24 && polygon.every(point =>
      Array.isArray(point) && point.length === 2 && point.every(value => Number.isFinite(value) && value >= 0 && value <= 1)));
}

function validPreview(preview) {
  return preview && typeof preview === "object" && ["variant", "weights", "device"].every(key => typeof preview[key] === "string") &&
    visionVariants.test(preview.variant) && visionWeights.test(preview.weights) && visionDevices.test(preview.device) &&
    Number.isFinite(preview.elapsed) && preview.elapsed >= 0;
}

export function isLocalCameraRequest(req) {
  const { host, forwarded, "x-forwarded-for": forwardedFor, "x-forwarded-host": forwardedHost } = req.headers;
  return LOOPBACK.has(req.socket.remoteAddress) && !forwarded && !forwardedFor && !forwardedHost &&
    /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host ?? "");
}

export function cameraFrameId(frame) {
  return `${Date.parse(frame.receivedAt)}-${frame.generation}-${frame.sequence}`;
}

export function sendCameraFrame(res, frame, after) {
  const frameId = frame.id ?? cameraFrameId(frame);
  if (frameId === after) {
    res.writeHead(204).end();
    return;
  }
  res.writeHead(200, {
    "Content-Type": "image/jpeg",
    "Content-Length": frame.jpeg.length,
    "X-Camera-Sequence": frame.sequence,
    "X-Camera-Frame-Id": frameId,
    ...frame.headers,
  }).end(frame.jpeg);
}

export function createCameraVision(cameraInput, now = Date.now) {
  let preview;
  let pending = false;
  const objectFrames = new Map();
  const previewFrames = new Map();
  const sourceFrames = new Map();
  const inferenceFrames = new Map();
  const modelActivity = new Map();
  const resultReceivedAt = new WeakMap();

  function isFreshFrame(id) {
    const parts = /^([0-9]{13})-([0-9]+)-([0-9]+)$/.exec(id ?? "");
    if (!parts) return false;
    const [sourceTime, generation, sequence] = parts.slice(1).map(Number);
    const source = cameraInput.latestFrame();
    // A frame reserved explicitly for inference can outlast a slow CPU pass.
    const maxAge = inferenceFrames.has(id) ? MAX_INFERENCE_AGE_MS : MAX_ANNOTATION_AGE_MS;
    return Boolean(source && source.generation === generation && now() - sourceTime <= maxAge &&
      sourceTime <= Date.parse(source.receivedAt) && sequence >= 1 && sequence <= source.sequence);
  }

  function rect(value) {
    return Array.isArray(value) && value.length === 4 && value.every(x => Number.isFinite(x) && x >= 0 && x <= 1)
      && value[2] > 0 && value[3] > 0 && value[0] + value[2] <= 1.000001 && value[1] + value[3] <= 1.000001;
  }

  return {
    rememberSource(frame, { inference = false } = {}) {
      // The dashboard polls independently while the worker processes a frame.
      const frames = inference ? inferenceFrames : sourceFrames;
      frames.set(cameraFrameId(frame), frame);
      if (frames.size > 4) frames.delete(frames.keys().next().value);
    },

    sourceFor(id) {
      if (!isFreshFrame(id)) return null;
      const latest = cameraInput.latestFrame();
      return inferenceFrames.get(id) ?? sourceFrames.get(id) ?? (latest && cameraFrameId(latest) === id ? latest : null);
    },

    objectsFor(id, modelId, { includePreview = false } = {}) {
      if (id && !isFreshFrame(id)) return null;
      const feeds = modelId ? [objectFrames.get(modelId)] : [...objectFrames.values()].reverse();
      if (includePreview && !modelId) feeds.unshift(previewFrames);
      let newest;
      for (const feed of feeds) {
        const reading = id ? feed?.get(id) : [...(feed?.values() ?? [])].reverse().find(item => isFreshFrame(item.frameId));
        if (!reading) continue;
        if (id || !includePreview) return reading;
        if (!newest || Number(reading.frameId.split("-")[0]) > Number(newest.frameId.split("-")[0])) newest = reading;
      }
      return newest ?? null;
    },

    models() {
      return [...objectFrames.keys()].flatMap(id => {
        const latest = this.objectsFor(undefined, id);
        return latest ? [{ id, name: latest.modelName ?? id, classes: latest.classes }] : [];
      });
    },

    resetModel(id) {
      objectFrames.delete(id);
      modelActivity.delete(id);
    },

    reportModelStatus({ modelId, phase, error } = {}) {
      if (typeof modelId !== "string" || !MODEL_ID.test(modelId) || !modelPhases.has(phase) ||
          (error !== undefined && (phase !== "error" || !modelErrors.has(error)))) return 400;
      modelActivity.delete(modelId);
      modelActivity.set(modelId, { phase, ...(error && { error }), at: now() });
      if (modelActivity.size > MAX_MODELS) modelActivity.delete(modelActivity.keys().next().value);
      return 204;
    },

    modelStatus(id) {
      const reading = this.objectsFor(undefined, id);
      if (reading) return { phase: "ready", ...(reading.modelName && { name: reading.modelName }) };
      const activity = modelActivity.get(id);
      const previous = [...(objectFrames.get(id)?.values() ?? [])].at(-1);
      const generation = cameraInput.latestFrame()?.generation;
      if (previous && Number(previous.frameId.split("-")[1]) === generation &&
          (!activity || activity.phase === "running") && now() - resultReceivedAt.get(previous) < MODEL_RESULT_GAP_MS) {
        return { phase: "ready", ...(previous.modelName && { name: previous.modelName }) };
      }
      if (!activity) {
        if (!previous) return { phase: "not-connected" };
        return { phase: now() - Number(previous.frameId.split("-")[0]) > MODEL_HEARTBEAT_MS ? "disconnected" : "stalled" };
      }
      const age = now() - activity.at;
      if (activity.phase === "error" && age < MODEL_ERROR_MS) return { phase: "error", error: activity.error };
      if (age > MODEL_HEARTBEAT_MS || activity.phase === "stopped") return { phase: "disconnected" };
      return { phase: activity.phase === "running" ? "stalled" : activity.phase };
    },

    publishObjects(payload) {
      const { frameId, classes, objects, coverage, modelId = DEFAULT_MODEL_ID, modelName, previewOnly = false } = payload ?? {};
      const info = payload?.preview;
      if (typeof frameId !== "string" || typeof modelId !== "string" || !MODEL_ID.test(modelId) ||
          typeof previewOnly !== "boolean" || ((previewOnly || info !== undefined) && !validPreview(info)) ||
          (modelName !== undefined && (typeof modelName !== "string" || modelName.length > 120)) ||
          !Array.isArray(classes) || (!classes.length && !previewOnly) || classes.length > 128 ||
          new Set(classes).size !== classes.length || !classes.every(kind => typeof kind === "string" && kind.trim() === kind &&
            kind.length > 0 && kind.length <= 80 && !/[\u0000-\u001f]/.test(kind)) ||
          !rect(coverage) || !Array.isArray(objects) || objects.length > 256 || objects.some(item =>
            !item || !classes.includes(item.kind) || !Number.isFinite(item.confidence) ||
            item.confidence < 0 || item.confidence > 1 || !rect(item.box) || !Array.isArray(item.anchor) ||
            item.anchor.length !== 2 || !item.anchor.every((v, i) => Number.isFinite(v) &&
              v >= item.box[i] - 1e-6 && v <= item.box[i] + item.box[i + 2] + 1e-6) ||
            (item.markerVerified !== undefined && (item.kind !== "fire" || typeof item.markerVerified !== "boolean")) ||
            (item.contours !== undefined && !validContours(item.contours)) ||
            (item.reclassifiedFrom !== undefined && (!classes.includes(item.reclassifiedFrom?.kind) ||
              item.reclassifiedFrom.kind === item.kind || !rect(item.reclassifiedFrom.box))))) return 400;
      const feed = previewOnly ? previewFrames : objectFrames.get(modelId) ?? new Map();
      if (!isFreshFrame(frameId) || feed.has(frameId)) return 409;
      const aliases = Object.entries(modelEffectAliases.get(modelId) ?? {}).flatMap(([kind, alternatives]) => {
        const available = alternatives.filter(alternative => classes.includes(alternative));
        return classes.includes(kind) && available.length ? [[kind, available]] : [];
      });
      const result = { frameId, classes, coverage, ...(payload.modelId ? { modelId, modelName } : {}),
        ...(!previewOnly && aliases.length && { effectAliases: Object.fromEntries(aliases) }),
        ...(info && { preview: { variant: info.variant, weights: info.weights, device: info.device, elapsed: info.elapsed } }),
        objects: objects.map(({ kind, confidence, box, anchor, reclassifiedFrom, contours, markerVerified }) => ({ kind, confidence, box, anchor,
          ...(contours && { contours }),
          ...(markerVerified && { markerVerified }),
          ...(reclassifiedFrom && { reclassifiedFrom: { kind: reclassifiedFrom.kind, box: reclassifiedFrom.box } }) })) };
      feed.set(frameId, result);
      if (feed.size > 4) feed.delete(feed.keys().next().value);
      if (previewOnly) return 204;
      resultReceivedAt.set(result, now());
      objectFrames.delete(modelId);
      objectFrames.set(modelId, feed);
      if (objectFrames.size > MAX_MODELS) objectFrames.delete(objectFrames.keys().next().value);
      return 204;
    },

    latestFrame() {
      return preview && isFreshFrame(preview.id) ? preview : null;
    },

    async publish(req, readRawBody) {
      if (req.headers.origin !== undefined) return 403;
      if (req.headers["content-type"] !== "image/jpeg") return 415;
      const size = Number(req.headers["content-length"]);
      if (!Number.isSafeInteger(size) || size < 16 || size > MAX_PREVIEW_BYTES) return 413;
      const id = req.headers["x-camera-frame-id"];
      const parts = /^(\d{13})-(\d+)-(\d+)$/.exec(id ?? "");
      const generation = Number(parts?.[2]);
      const sequence = Number(parts?.[3]);
      const model = req.headers["x-vision-model"];
      const weights = req.headers["x-vision-weights"];
      const device = req.headers["x-vision-device"];
      const count = Number(req.headers["x-vision-count"]);
      const masks = Number(req.headers["x-vision-masks"]);
      const elapsed = Number(req.headers["x-vision-ms"]);
      const coverage = req.headers["x-vision-coverage"]?.split(",").map(Number);
      if (!parts || !Number.isSafeInteger(sequence) || sequence < 1 ||
          !visionVariants.test(model ?? "") || !visionWeights.test(weights ?? "") || !visionDevices.test(device ?? "") ||
          !Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(masks) || masks < 0 || masks > count ||
          !Number.isFinite(elapsed) || elapsed < 0 || (coverage && !rect(coverage))) return 400;
      if (pending) return 429;

      pending = true;
      const timeout = setTimeout(() => req.destroy(), 3000);
      timeout.unref();
      try {
        const jpeg = await readRawBody(req, { maxBytes: MAX_PREVIEW_BYTES });
        if (jpeg.length !== size || !jpegDimensions(jpeg)) return 400;
        if (!isFreshFrame(id) || (preview?.generation === generation && sequence <= preview.sequence)) return 409;
        preview = {
          id, sequence, generation, jpeg,
          headers: {
            "X-Vision-Count": count, "X-Vision-Masks": masks, "X-Vision-MS": elapsed,
            "X-Vision-Model": model, "X-Vision-Weights": weights, "X-Vision-Device": device,
            ...(coverage && { "X-Vision-Coverage": coverage.join(",") }),
          },
        };
        return 204;
      } catch {
        return 400;
      } finally {
        clearTimeout(timeout);
        pending = false;
      }
    },
  };
}
