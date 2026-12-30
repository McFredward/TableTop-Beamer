import test from "node:test";
import assert from "node:assert/strict";
import { cameraFrameId, createCameraVision, isLocalCameraRequest, registerCameraModelPresets } from "../src/server/camera-vision.mjs";

registerCameraModelPresets([{
  id: "nemesis",
  name: "Nemesis",
  effectAliases: { alien: ["larva"] },
  classes: ["alien", "larva", "fire"],
  checkpoints: [],
}]);

const jpeg = Buffer.from("ffd8ffc0000b0808700f0001011100ffd9", "hex");
const receivedAt = new Date().toISOString();

function cameraFrame(sequence, generation = 1) {
  return { sequence, generation, receivedAt, jpeg };
}

function prediction(frame, headers = {}) {
  return {
    socket: { remoteAddress: "127.0.0.1" },
    headers: {
      host: "127.0.0.1:4173",
      "content-type": "image/jpeg",
      "content-length": String(jpeg.length),
      "x-camera-frame-id": cameraFrameId(frame),
      "x-vision-model": "seg-2xlarge",
      "x-vision-weights": "pretrained",
      "x-vision-device": "cuda",
      "x-vision-count": "1",
      "x-vision-masks": "1",
      "x-vision-ms": "30.4",
      ...headers,
    },
  };
}

test("vision results retain their exact camera frame and expire across a camera reconnect", async () => {
  let source = cameraFrame(3);
  const vision = createCameraVision({ latestFrame: () => source });
  const parsedFrame = cameraFrame(2);
  const read = async () => jpeg;
  assert.equal(await vision.publish(prediction(parsedFrame), read), 204);
  assert.equal(vision.latestFrame().id, cameraFrameId(parsedFrame));
  assert.equal(vision.latestFrame().headers["X-Vision-Masks"], 1);
  assert.equal(await vision.publish(prediction(parsedFrame), read), 409);
  assert.equal(await vision.publish(prediction(cameraFrame(4)), read), 409);
  source = null;
  assert.equal(vision.latestFrame(), null);
  source = cameraFrame(4, 2);
  assert.equal(vision.latestFrame(), null);
  assert.equal(await vision.publish(prediction(cameraFrame(3)), read), 409);
  assert.equal(await vision.publish(prediction(source), read), 204);
});

test("a preview-only segmentation feed is available to Detections and hidden from animation bindings", () => {
  const source = cameraFrame(2);
  const vision = createCameraVision({ latestFrame: () => source });
  const preview = { variant: "seg-nano", weights: "pretrained", device: "cpu", elapsed: 55 };
  const object = { kind: "cup", confidence: 0.95, box: [0.1, 0.2, 0.1, 0.1], anchor: [0.15, 0.25],
    contours: [[[0.1, 0.2], [0.2, 0.2], [0.2, 0.3], [0.1, 0.3]]] };
  const reading = { frameId: cameraFrameId(source), preview, classes: ["cup"], coverage: [0, 0, 1, 1], objects: [object] };
  assert.equal(vision.publishObjects({ ...reading, previewOnly: true }), 204);
  assert.equal(vision.objectsFor(), null);
  assert.deepEqual(vision.models(), []);
  assert.deepEqual(vision.objectsFor(reading.frameId, undefined, { includePreview: true }), reading);
  assert.equal(vision.publishObjects({ ...reading,
    objects: [{ ...object, contours: [[[0, 0], [1, 0], [1.1, 1]]] }] }), 400);
});

test("only direct loopback clients can view the preview and a browser cannot publish it", async () => {
  const frame = cameraFrame(1);
  const req = prediction(frame);
  assert.equal(isLocalCameraRequest(req), true);
  assert.equal(isLocalCameraRequest({ ...req, socket: { remoteAddress: "192.0.2.3" } }), false);
  assert.equal(isLocalCameraRequest(prediction(frame, { host: "192.0.2.3:4173" })), false);
  assert.equal(isLocalCameraRequest(prediction(frame, { "x-forwarded-for": "192.0.2.3" })), false);
  const vision = createCameraVision({ latestFrame: () => frame });
  const withOrigin = prediction(frame, { origin: "http://127.0.0.1:4173" });
  assert.equal(await vision.publish(withOrigin, () => assert.fail()), 403);
});

test("structured game detections stay attached to a recent camera frame and reject invalid anchors", () => {
  let source = cameraFrame(10);
  const vision = createCameraVision({ latestFrame: () => source });
  const shape = { frameId: cameraFrameId(source), classes: ["fire", "character", "alien", "dice"], coverage: [0, 0, 1, 1],
    objects: [{ kind: "alien", confidence: 0.8, box: [0.1, 0.2, 0.3, 0.3], anchor: [0.2, 0.42] },
      { kind: "dice", confidence: 0.9, box: [0.6, 0.3, 0.03, 0.04], anchor: [0.615, 0.32] }] };
  assert.equal(vision.publishObjects(shape), 204);
  assert.deepEqual(vision.objectsFor(shape.frameId), shape);
  assert.deepEqual(vision.objectsFor(), shape);
  assert.equal(vision.publishObjects(shape), 409);
  assert.equal(vision.publishObjects({ ...shape, objects: [{ ...shape.objects[0], anchor: [1, 1] }] }), 400);
  source = cameraFrame(12, 2);
  assert.equal(vision.objectsFor(shape.frameId), null);
});

test("validated reclassifications keep the discarded marker location", () => {
  const source = cameraFrame(1);
  const vision = createCameraVision({ latestFrame: () => source });
  const reclassifiedFrom = { kind: "malfunction", box: [0.2, 0.3, 0.14, 0.1] };
  const reading = { frameId: cameraFrameId(source), classes: ["alien", "malfunction"], coverage: [0, 0, 1, 1],
    objects: [{ kind: "alien", confidence: 0.9, box: [0.2, 0.34, 0.07, 0.06], anchor: [0.23, 0.39], reclassifiedFrom }] };
  assert.equal(vision.publishObjects(reading), 204);
  assert.deepEqual(vision.objectsFor().objects[0].reclassifiedFrom, reclassifiedFrom);
  const invalid = { ...reading, modelId: "another", objects: [{ ...reading.objects[0],
    reclassifiedFrom: { kind: "malfunction", box: [0.9, 0.3, 0.3, 0.1] } }] };
  assert.equal(vision.publishObjects(invalid), 400);
});

test("separate detectors can report arbitrary trained classes on the same frame", () => {
  const source = cameraFrame(1);
  const vision = createCameraVision({ latestFrame: () => source });
  const base = { frameId: cameraFrameId(source), coverage: [0, 0, 1, 1], objects: [] };
  assert.equal(vision.publishObjects({ ...base, modelId: "nemesis", modelName: "Nemesis", classes: ["fire"] }), 204);
  assert.equal(vision.publishObjects({ ...base, modelId: "custom", classes: ["Gold idol", "Alien Queen"] }), 204);
  assert.equal(vision.publishObjects({ ...base, modelId: "custom", classes: ["duplicate"] }), 409);
  assert.deepEqual(vision.objectsFor(base.frameId, "nemesis").classes, ["fire"]);
  assert.deepEqual(vision.objectsFor(undefined, "custom").classes, ["Gold idol", "Alien Queen"]);
  assert.equal(vision.objectsFor(undefined, "unknown"), null);
  assert.deepEqual(vision.models(), [
    { id: "nemesis", name: "Nemesis", classes: ["fire"] },
    { id: "custom", name: "custom", classes: ["Gold idol", "Alien Queen"] },
  ]);
});

test("EdgeCrafter readings retain the native larva label and carry the registered alarm alias", () => {
  const source = cameraFrame(1);
  const vision = createCameraVision({ latestFrame: () => source });
  const larva = { kind: "larva", confidence: 0.97, box: [0.1, 0.2, 0.05, 0.05], anchor: [0.13, 0.23] };
  const reading = { modelId: "nemesis", frameId: cameraFrameId(source), classes: ["alien", "larva"],
    objects: [larva], coverage: [0, 0, 1, 1],
    preview: { variant: "ecdet-m", weights: "checkpoint", device: "migraphx", elapsed: 150 } };
  assert.equal(vision.publishObjects(reading), 204);
  assert.deepEqual(vision.objectsFor().effectAliases, { alien: ["larva"] });
  assert.deepEqual(vision.objectsFor().objects, [larva]);
  assert.equal(vision.objectsFor().preview.device, "migraphx");
});

test("model progress tracks real startup and requires a fresh result to show ready", () => {
  let now = Date.parse(receivedAt);
  const source = cameraFrame(1);
  const vision = createCameraVision({ latestFrame: () => source }, () => now);
  assert.deepEqual(vision.modelStatus("nemesis"), { phase: "not-connected" });
  assert.equal(vision.reportModelStatus({ modelId: "nemesis", phase: "loading" }), 204);
  assert.deepEqual(vision.modelStatus("nemesis"), { phase: "loading" });
  assert.equal(vision.reportModelStatus({ modelId: "nemesis", phase: "ready" }), 400);
  assert.equal(vision.reportModelStatus({ modelId: "nemesis", phase: "running" }), 204);
  assert.deepEqual(vision.modelStatus("nemesis"), { phase: "stalled" });
  assert.equal(vision.publishObjects({ modelId: "nemesis", frameId: cameraFrameId(source),
    classes: ["fire"], objects: [], coverage: [0, 0, 1, 1] }), 204);
  assert.equal(vision.modelStatus("nemesis").phase, "ready");
  now += 12_001;
  assert.equal(vision.modelStatus("nemesis").phase, "disconnected");
  assert.equal(vision.reportModelStatus({ modelId: "nemesis", phase: "error", error: "checkpoint" }), 204);
  assert.deepEqual(vision.modelStatus("nemesis"), { phase: "error", error: "checkpoint" });
});

test("original frames can be recovered by id for exact preview overlays", () => {
  let source = cameraFrame(1);
  const vision = createCameraVision({ latestFrame: () => source });
  const original = source;
  vision.rememberSource(original);
  source = cameraFrame(2);
  assert.equal(vision.sourceFor(cameraFrameId(original)), original);
  assert.equal(vision.sourceFor(cameraFrameId(source)), source);
  source = cameraFrame(3, 2);
  assert.equal(vision.sourceFor(cameraFrameId(original)), null);
});

test("camera previews do not evict a frame still needed by inference", () => {
  let source = cameraFrame(1);
  const vision = createCameraVision({ latestFrame: () => source });
  const original = source;
  vision.rememberSource(original, { inference: true });
  for (let sequence = 2; sequence <= 10; sequence++) {
    source = cameraFrame(sequence);
    vision.rememberSource(source);
  }
  assert.equal(vision.sourceFor(cameraFrameId(cameraFrame(2))), null);
  assert.equal(vision.publishObjects({ frameId: cameraFrameId(original), classes: ["fire"],
    coverage: [0, 0, 1, 1], objects: [] }), 204);
  assert.equal(vision.sourceFor(cameraFrameId(original)), original);
  source = cameraFrame(1, 2);
  assert.equal(vision.sourceFor(cameraFrameId(original)), null);
});

test("a reserved inference frame has time for a slow CPU pass and still expires", async () => {
  let now = Date.parse(receivedAt);
  const original = cameraFrame(1);
  const source = cameraFrame(2);
  const vision = createCameraVision({ latestFrame: () => source }, () => now);
  vision.rememberSource(original, { inference: true });
  const detection = { frameId: cameraFrameId(original), classes: ["fire"], coverage: [0, 0, 1, 1], objects: [] };
  now += 6500;
  assert.equal(vision.publishObjects({ ...detection, frameId: cameraFrameId(source) }), 409);
  assert.equal(vision.publishObjects(detection), 204);
  assert.equal(await vision.publish(prediction(original), async () => jpeg), 204);
  assert.deepEqual(vision.objectsFor(), detection);
  assert.equal(vision.sourceFor(detection.frameId), original);
  now += 1501;
  assert.equal(vision.objectsFor(), null);
  assert.equal(vision.latestFrame(), null);
  assert.equal(vision.sourceFor(detection.frameId), null);
});

test("model readiness spans an inference gap without making older readings actionable", () => {
  let now = Date.parse(receivedAt);
  let source = cameraFrame(1);
  const vision = createCameraVision({ latestFrame: () => source }, () => now);
  vision.rememberSource(source, { inference: true });
  const reading = { frameId: cameraFrameId(source), modelId: "nemesis", classes: ["malfunction"],
    coverage: [0, 0, 1, 1], objects: [] };
  now += 5300;
  assert.equal(vision.publishObjects(reading), 204);
  vision.reportModelStatus({ modelId: "nemesis", phase: "running" });
  now += 3000;
  assert.equal(vision.objectsFor(undefined, "nemesis"), null);
  assert.equal(vision.objectsFor(reading.frameId, "nemesis"), null);
  assert.equal(vision.modelStatus("nemesis").phase, "ready");
  source = cameraFrame(1, 2);
  assert.equal(vision.modelStatus("nemesis").phase, "stalled");
  source = cameraFrame(2);
  now += 6000;
  assert.equal(vision.modelStatus("nemesis").phase, "stalled");
});
