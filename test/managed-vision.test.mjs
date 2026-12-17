import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { createManagedVision, localVisionOptions } from "../src/server/managed-vision.mjs";
import { amdArchitecture, download, formatDownloadProgress, preferredBackends } from "../scripts/install-vision.mjs";

test("the configured detector starts for its board and recovers from a process exit", () => {
  let time = 0;
  let requested = true;
  let state = { phase: "not-connected" };
  const workers = [];
  const vision = {
    modelStatus: () => state,
    reportModelStatus: ({ phase, error }) => { state = { phase, ...(error && { error }) }; },
    resetModel: () => { state = { phase: "not-connected" }; },
  };
  const managed = createManagedVision({
    root: process.cwd(), python: process.execPath, checkpoint: process.execPath, vision, now: () => time,
    start(executable, args) {
      const worker = new EventEmitter();
      worker.kill = () => { worker.killed = true; };
      workers.push({ executable, worker, args });
      return worker;
    },
  });
  assert.equal(managed.manages("some-other-model"), false);
  state = { phase: "ready" };
  managed.start(4173, { hasCamera: () => false, isRequested: () => requested });
  assert.equal(workers.length, 0);
  state = { phase: "disconnected" };
  managed.refresh();
  assert.equal(workers.length, 1);
  assert.equal(state.phase, "starting");
  assert.equal(workers[0].args[workers[0].args.indexOf("--device") + 1], "cpu");
  workers[0].worker.emit("close", 1);
  assert.deepEqual(state, { phase: "error", error: "worker" });
  time = 4999;
  managed.refresh();
  assert.equal(workers.length, 1);
  time++;
  managed.refresh();
  assert.equal(workers.length, 2);
  workers[1].worker.emit("close", 1);
  assert.equal(state.phase, "error");
  requested = false;
  managed.refresh();
  time += 60_000;
  managed.refresh();
  assert.equal(workers.length, 2);
  managed.stop();
});

test("the local detector only runs on demand and a fresh request can restart it immediately", t => {
  const root = mkdtempSync(join(tmpdir(), "ttb-vision-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".vision", "venv", "Scripts"), { recursive: true });
  writeFileSync(join(root, ".vision", "nemesis.pth"), "");
  writeFileSync(join(root, ".vision", "venv", "Scripts", "python.exe"), "");
  writeFileSync(join(root, ".vision", "settings.json"), '\uFEFF{"roi":"790,250,2290,1400","tileSize":1280}');
  const options = localVisionOptions({ root, env: {}, platform: "win32" });
  const calls = [];
  let requested = false;
  let state = { phase: "not-connected" };
  const lifecycle = { hasCamera: () => false, isRequested: () => requested };
  const managed = createManagedVision({ ...options, vision: {
    modelStatus: () => state,
    reportModelStatus: ({ modelId, phase }) => {
      assert.deepEqual([modelId, phase], ["nemesis", "starting"]);
      state = { phase };
    },
    resetModel: () => { state = { phase: "not-connected" }; },
  }, start: (executable, args) => {
    const worker = new EventEmitter();
    worker.kill = () => { worker.killed = true; };
    calls.push({ executable, args, worker });
    return worker;
  } });
  t.after(() => managed.stop());
  managed.start(19217, lifecycle);
  managed.refresh();
  assert.equal(calls.length, 0);
  requested = true;
  managed.refresh();
  managed.start(19217, lifecycle);
  assert.equal(calls.length, 1);
  assert.deepEqual(managed.modelIds, ["nemesis"]);
  assert.equal(calls[0].executable, join(root, ".vision", "venv", "Scripts", "python.exe"));
  assert.ok(calls[0].args.includes("19217"));
  assert.ok(calls[0].args.includes("790,250,2290,1400"));
  assert.ok(calls[0].args.includes("1280"));
  assert.ok(calls[0].args.includes("--objects-only"));
  state = { phase: "ready" };
  requested = false;
  managed.refresh();
  assert.equal(calls[0].worker.killed, true);
  assert.equal(state.phase, "not-connected");
  requested = true;
  managed.refresh();
  assert.equal(calls.length, 1);
  // The old worker can report once more as it shuts down.
  state = { phase: "ready" };
  calls[0].worker.emit("close", 0);
  assert.equal(calls.length, 2);
  assert.equal(state.phase, "starting");
  managed.stop();
  assert.equal(calls[1].worker.killed, true);
  assert.equal(localVisionOptions({ root, platform: "win32", env: {
    TT_BEAMER_VISION_AUTOSTART: "0", TT_BEAMER_VISION_DEVICE: "cuda",
  } }).enabled, false);
});

test("the newest installed EdgeCrafter checkpoint is preferred and local overrides are honored", t => {
  const root = mkdtempSync(join(tmpdir(), "ttb-vision-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".vision"));
  writeFileSync(join(root, ".vision", "nemesis.pth"), "");
  writeFileSync(join(root, ".vision", "nemesis-edgecrafter.onnx"), "");
  const options = env => localVisionOptions({ root, env, platform: "win32" });
  assert.equal(options({}).checkpoint, ".vision/nemesis-edgecrafter.onnx");
  assert.equal(options({}).device, "auto");
  writeFileSync(join(root, ".vision", "nemesis-edgecrafter-18.onnx"), "");
  assert.equal(options({}).checkpoint, ".vision/nemesis-edgecrafter-18.onnx");
  writeFileSync(join(root, ".vision", "nemesis-edgecrafter-18-cumulative.onnx"), "");
  assert.equal(options({}).checkpoint, ".vision/nemesis-edgecrafter-18-cumulative.onnx");
  writeFileSync(join(root, ".vision", "nemesis-edgecrafter-22-cumulative.onnx"), "");
  assert.equal(options({}).checkpoint, ".vision/nemesis-edgecrafter-22-cumulative.onnx");
  writeFileSync(join(root, ".vision", "nemesis-edgecrafter-23-cumulative.onnx"), "");
  assert.equal(options({}).checkpoint, ".vision/nemesis-edgecrafter-23-cumulative.onnx");
  writeFileSync(join(root, ".vision", "nemesis-edgecrafter-24-cumulative.onnx"), "");
  assert.equal(options({}).checkpoint, ".vision/nemesis-edgecrafter-24-cumulative.onnx");
  writeFileSync(join(root, ".vision", "nemesis-edgecrafter-24-cumulative-v2.onnx"), "");
  assert.equal(options({}).checkpoint, ".vision/nemesis-edgecrafter-24-cumulative-v2.onnx");
  assert.equal(options({ TT_BEAMER_VISION_CHECKPOINT: ".vision/nemesis-edgecrafter-18.onnx" }).checkpoint,
    ".vision/nemesis-edgecrafter-18.onnx");
  assert.equal(options({ TT_BEAMER_VISION_CHECKPOINT: ".vision/nemesis.pth" }).checkpoint, ".vision/nemesis.pth");
});

test("automatic setup chooses GPU packages for the local platform and keeps a CPU option", () => {
  const options = { arch: "x64", device: "auto", nvidiaDriver: 0 };
  assert.deepEqual(preferredBackends({ ...options, platform: "win32" }), ["directml", "cpu"]);
  assert.deepEqual(preferredBackends({ ...options, platform: "linux", nvidiaDriver: 580 }), ["cuda", "cpu"]);
  assert.deepEqual(preferredBackends({ ...options, platform: "win32", nvidiaDriver: 580 }), ["cuda", "directml", "cpu"]);
  assert.deepEqual(preferredBackends({ ...options, platform: "linux", arch: "arm64" }), ["cpu"]);
  assert.deepEqual(preferredBackends({ ...options, platform: "win32", device: "cpu", nvidiaDriver: 580 }), ["cpu"]);
});

test("Linux prefers working CUDA on a mixed GPU system and considers AMD before CPU", () => {
  const options = { platform: "linux", arch: "x64", device: "auto", nvidiaDriver: 0, amdDevices: ["gfx1100"] };
  assert.deepEqual(preferredBackends(options), ["migraphx", "cpu"]);
  assert.deepEqual(preferredBackends({ ...options, nvidiaDriver: 580 }), ["cuda", "migraphx", "cpu"]);
  assert.deepEqual(preferredBackends({ ...options, nvidiaDriver: 550 }), ["migraphx", "cpu"]);
  assert.deepEqual(preferredBackends({ ...options, nvidiaDriver: 580, device: "cpu" }), ["cpu"]);
  assert.deepEqual(preferredBackends({ ...options, nvidiaDriver: 580, device: "migraphx" }), ["migraphx"]);
  assert.deepEqual(preferredBackends({ ...options, arch: "arm64" }), ["cpu"]);
});

test("KFD target versions select only compatible AMD kernel packages", () => {
  assert.equal(amdArchitecture("drm_render_minor 128\ngfx_target_version 110000\n"), "gfx1100");
  assert.equal(amdArchitecture("gfx_target_version 90010\n"), "gfx90a");
  assert.equal(amdArchitecture("gfx_target_version 110503\n"), "gfx1153");
  assert.equal(amdArchitecture("gfx_target_version 0\n"), null);
  assert.equal(amdArchitecture("gfx_target_version 80003\n"), null);
  assert.equal(amdArchitecture(""), null);
});

test("model download renders a live console progress bar in TTY mode and milestones in non-TTY mode", async t => {
  const root = mkdtempSync(join(tmpdir(), "ttb-dl-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const sampleLine = formatDownloadProgress({
    name: "nemesis-edgecrafter-23-cumulative.onnx",
    received: 5 * 1024 * 1024,
    total: 10 * 1024 * 1024,
    elapsedMs: 2000,
    barWidth: 20,
  });
  assert.match(sampleLine, /\[##########----------\]\s+50%/);
  assert.match(sampleLine, /5\.0 MB \/ 10\.0 MB/);
  assert.match(sampleLine, /2\.5 MB\/s/);
  assert.match(sampleLine, /ETA 2s/);

  const unknownLine = formatDownloadProgress({
    name: "model.onnx",
    received: 2048,
    total: 0,
    elapsedMs: 1000,
  });
  assert.match(unknownLine, /model\.onnx 2\.0 KB \(2\.0 KB\/s\)/);

  const chunks = Array.from({ length: 10 }, (_, i) => Buffer.alloc(1024, 65 + i));
  const payload = Buffer.concat(chunks);
  const sha = createHash("sha256").update(payload).digest("hex");

  const fakeFetch = async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ "content-length": String(payload.length) }),
    body: Readable.from(chunks),
  });

  // 1. TTY mode: inline \r updates + final 100% line with trailing \n
  let clock = 1000;
  const ttyWrites = [];
  const ttyPath = join(root, "tty-model.onnx");
  await download("https://example.test/tty-model.onnx", ttyPath, sha, {
    fetchImpl: fakeFetch,
    output: { isTTY: true, columns: 120, write(text) { ttyWrites.push(text); } },
    now: () => { clock += 150; return clock; },
    intervalMs: 100,
  });
  assert.deepEqual(readFileSync(ttyPath), payload);
  assert.ok(ttyWrites.some(line => line.startsWith("\r") && line.includes("[#")), "expected inline progress bar updates");
  assert.ok(ttyWrites.at(-1).includes("100%") && ttyWrites.at(-1).endsWith("\n"), "expected final 100% newline");

  // 2. Non-TTY mode: newline-delimited milestones without \r control chars
  const logWrites = [];
  const logPath = join(root, "log-model.onnx");
  await download("https://example.test/log-model.onnx", logPath, sha, {
    fetchImpl: fakeFetch,
    output: { isTTY: false, write(text) { logWrites.push(text); } },
    now: () => { clock += 150; return clock; },
  });
  assert.deepEqual(readFileSync(logPath), payload);
  assert.ok(logWrites.every(line => !line.includes("\r") && line.endsWith("\n")));
  assert.ok(logWrites.some(line => line.includes("50%")));
  assert.ok(logWrites.at(-1).includes("100%"));

  // 3. Already-cached file with matching SHA-256 skips fetch completely
  let fetchCalls = 0;
  await download("https://example.test/tty-model.onnx", ttyPath, sha, {
    fetchImpl: async () => { fetchCalls++; return fakeFetch(); },
    output: { isTTY: true, columns: 120, write() {} },
  });
  assert.equal(fetchCalls, 0);

  // 4. Slow steady download outlives stallTimeoutMs because each chunk resets the inactivity timer
  const slowPath = join(root, "slow-model.onnx");
  await download("https://example.test/slow-model.onnx", slowPath, sha, {
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-length": String(payload.length) }),
      body: Readable.from((async function* () {
        for (const chunk of chunks) {
          await new Promise(resolve => setTimeout(resolve, 15));
          yield chunk;
        }
      })()),
    }),
    output: { isTTY: false, write() {} },
    stallTimeoutMs: 60,
  });
  assert.deepEqual(readFileSync(slowPath), payload);

  // 5. Checksum mismatch: cleans up temporary file and does not write destination
  const badPath = join(root, "bad-model.onnx");
  const errWrites = [];
  await assert.rejects(
    download("https://example.test/bad-model.onnx", badPath, "0".repeat(64), {
      fetchImpl: fakeFetch,
      output: { isTTY: true, columns: 80, write(text) { errWrites.push(text); } },
      now: () => { clock += 150; return clock; },
    }),
    /Checksum mismatch/,
  );
  assert.equal(existsSync(badPath), false);
});
