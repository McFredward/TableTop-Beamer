import { loadOpenCV, readBitmap, readImage } from "../calibration/calibration-images.js";
import { registerBoard } from "../calibration/calibration-math.js";
import { checkTrainedFireShapes, detectFireTokens, firePositionIsOverexposed, makeFireGeometry,
  malfunctionPositionIsOverexposed } from "./fire-observer.js";
import { isClassicNemesisBoard, makeGameLayout } from "./game-observer.js";
import { followTrackBeads, prepareTrackBeads } from "./track-beads.js";

const pieces = new Set(["alien", "character", "corpse", "damage-cube", "dice", "door", "fire", "malfunction", "noise",
  "track-marker", "xeno-corpse", "decompression-token", "escape-pod", "sentry-gun", "sentry-status",
  "power-on", "power-off", "autodestruction-yellow", "autodestruction-red", "alert-marker"]);
const elevatorMarginPieces = new Set(["power-on", "power-off"]);
const edgeMarginPieces = new Set(["escape-pod", "track-marker"]);

export async function readCameraBitmap(id, signal) {
  const response = await fetch("/api/camera/latest.jpg?" + new URLSearchParams({ frameId: id }), {
    cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(1800)]),
  });
  return response.ok ? createImageBitmap(await response.blob()) : null;
}

export async function readBoardObjects(signal, modelId, { preview = false } = {}) {
  const query = new URLSearchParams();
  if (modelId) query.set("modelId", modelId);
  if (preview) query.set("preview", "1");
  const response = await fetch("/api/camera/board-objects" + (query.size ? "?" + query : ""), {
    cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(1400)]),
  });
  return response.status === 200 ? response.json() : null;
}

export function filterCameraObjects(model, { registration, width, height }) {
  if (!registration) return model;
  const inside = ([x, y], kind) => {
    const point = { x: x * width, y: y * height };
    if (registration.contains(point)) return true;
    if (!registration.referenceAt) return false;
    if (elevatorMarginPieces.has(kind)) {
      const reference = registration.referenceAt(point);
      return reference.x >= -0.08 && reference.x <= 1.08 && reference.y >= -0.04 && reference.y <= 1.25;
    }
    if (edgeMarginPieces.has(kind)) {
      const reference = registration.referenceAt(point);
      return reference.x >= -0.04 && reference.x <= 1.04 && reference.y >= -0.06 && reference.y <= 1.08;
    }
    return false;
  };
  function plausible({ kind, box: [x, y, w, h] }) {
    if (!pieces.has(kind) || !registration.referenceAt) return true;
    const corners = [[x, y], [x + w, y], [x, y + h], [x + w, y + h]]
      .map(([u, v]) => registration.referenceAt({ x: u * width, y: v * height }));
    const xs = corners.map(point => point.x);
    const ys = corners.map(point => point.y);
    // The largest alien miniatures can extend beyond their room.
    const [maxWidth, maxHeight] = kind === "alien" ? [0.26, 0.32] : [0.16, 0.20];
    return Math.max(...xs) - Math.min(...xs) <= maxWidth && Math.max(...ys) - Math.min(...ys) <= maxHeight;
  }
  const objects = model.objects.filter(item => inside(item.anchor, item.kind) && plausible(item)).map(item => {
    if (!item.reclassifiedFrom) return item;
    const { kind, box: [x, y, w, h] } = item.reclassifiedFrom;
    const anchor = [x + w / 2, y + h * (kind === "alien" || kind === "character" ? 0.92 : 0.5)];
    if (inside(anchor, kind) && plausible(item.reclassifiedFrom)) return item;
    const { reclassifiedFrom, ...filtered } = item;
    return filtered;
  });
  return { ...model, objects };
}

export async function registerCameraBoard(board, frame, signal) {
  const referenceSrc = board?.metadata?.calibrationImageSrc ?? board?.metadata?.imageSrc;
  if (!referenceSrc) throw new Error("Select a board with a reference image first.");
  const url = new URL(referenceSrc, location.origin);
  if (url.origin !== location.origin) throw new Error("The board artwork must be stored in TT-Beamer.");
  const [{ cv }, response] = await Promise.all([loadOpenCV(), fetch(url, {
    cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(6500)]),
  })]);
  if (!response.ok) throw new Error("The board reference artwork is unavailable.");
  const classic = isClassicNemesisBoard(board.boardId);
  const reference = await readImage(await response.blob(), classic);
  signal.throwIfAborted();
  const registration = registerBoard(cv, reference, frame);
  const geometry = classic ? makeFireGeometry(registration, board.roomCatalog, frame.width, frame.height, reference) : null;
  return { cv, reference, registration, geometry, width: frame.width, height: frame.height };
}

export function createCameraTrackReader(board, layout, cv, registration, reference, frame) {
  return followTrackBeads(prepareTrackBeads(layout.slots, registration, reference, frame), currentFrame => {
    if (typeof Worker === "function") {
      return new Promise((resolve, reject) => {
        const worker = new Worker(new URL("./track-registration.worker.js", import.meta.url));
        const finish = callback => value => {
          clearTimeout(timeout);
          worker.terminate();
          callback(value);
        };
        const failed = finish(reject);
        const succeeded = finish(resolve);
        const timeout = setTimeout(() => failed(new Error("The track registration timed out.")), 15000);
        worker.onmessage = ({ data }) => data.error ? failed(new Error(data.error)) : succeeded(data.slots);
        worker.onerror = failed;
        const { pixels, width, height } = currentFrame;
        worker.postMessage({ board, reference, frame: { pixels, width, height } });
      });
    }
    const updated = registerBoard(cv, reference, currentFrame);
    const { slots } = makeGameLayout(board, updated, currentFrame.width, currentFrame.height);
    return prepareTrackBeads(slots, updated, reference, currentFrame);
  });
}

export async function checkCameraReading(model, setup, signal, currentFrame, currentId, options = {}) {
  const skipVisibility = options?.skipVisibility === true;
  const modelId = model.modelId ?? "default";
  const cached = setup.checkedModels.get(modelId);
  if (cached?.frameId === model.frameId) return cached;
  model = filterCameraObjects(model, setup);
  const checksFire = setup.geometry && model.classes.includes("fire");
  const checksVisibility = !skipVisibility && setup.bindings.needsVisibility(modelId);
  if (!checksFire && !checksVisibility) return model;

  let frame = currentFrame;
  if (currentId !== model.frameId) {
    const bitmap = await readCameraBitmap(model.frameId, signal).catch(() => null);
    try {
      signal.throwIfAborted();
      frame = bitmap ? readBitmap(bitmap, true) : null;
    } finally {
      bitmap?.close();
    }
  }
  let localFire;
  const dimensionMismatch = Boolean(frame && (frame.width !== setup.width || frame.height !== setup.height));
  const checked = frame && !dimensionMismatch
    ? { ...(checksFire ? checkTrainedFireShapes(frame, setup.geometry, model) : model),
      fireOverexposed: box => firePositionIsOverexposed(frame, box),
      ...(checksVisibility && { malfunctionOverexposed: box => malfunctionPositionIsOverexposed(frame, box) }),
      ...(checksFire && setup.cv && { confirmFire: ([x, y, w, h]) => {
        localFire ??= detectFireTokens(setup.cv, frame, setup.geometry);
        return [...localFire.values()].some(({ box }) => {
          const cx = (box.x + box.w / 2) / frame.width, cy = (box.y + box.h / 2) / frame.height;
          return cx >= x && cx <= x + w && cy >= y && cy <= y + h;
        });
      } }) }
    : { ...model, verificationUnavailable: true, ...(dimensionMismatch && { dimensionMismatch: true }),
      ...(checksFire && { classes: model.classes.filter(kind => kind !== "fire"),
        objects: model.objects.filter(item => item.kind !== "fire") }) };
  setup.checkedModels.set(modelId, checked);
  if (setup.checkedModels.size > 2) setup.checkedModels.delete(setup.checkedModels.keys().next().value);
  return checked;
}
