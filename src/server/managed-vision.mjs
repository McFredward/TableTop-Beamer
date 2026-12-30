import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createReadStream, createWriteStream, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { getCameraModelPresets, registerCameraModelPresets } from "./camera-vision.mjs";

const RELEASE_BASE_URL = "https://github.com/McFredward/TableTop-Beamer/releases/download";
const RELEASE_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const VALID_VISION_DEVICES = new Set(["auto", "cpu", "cuda", "migraphx", "directml", "coreml"]);
const EDGECRAFTER_LEGAL_FILES = Object.freeze([
  ["EdgeCrafter-LICENSE.md", "c4ef193229424252f99717c62af22eef637a768cd16139eb5b019934d8372795"],
  ["EdgeCrafter-NOTICE.md", "8ca0bdf4c7f6c17d1b201c4b7936071ac884c7220e9f3cc85d8c992ed6f3d69d"],
]);

function resolveDefaultVisionModelId(root = process.cwd()) {
  const models = getCameraModelPresets();
  if (models.length > 0) return models[0].id;
  if (root) {
    for (const folder of ["extensions"]) {
      const dir = resolve(root, folder);
      if (!existsSync(dir)) continue;
      try {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name.endsWith("-data")) continue;
          const p = resolve(dir, entry.name, "camera-models.json");
          if (!existsSync(p)) continue;
          const parsed = JSON.parse(readFileSync(p, "utf8"));
          if (Array.isArray(parsed?.models) && parsed.models.length > 0) {
            registerCameraModelPresets(parsed.models);
            return parsed.models[0].id;
          }
        }
      } catch { /* ignore */ }
    }
  }
  return "";
}

function getModelCheckpoints(modelId = "", root = process.cwd()) {
  const effectiveId = modelId || resolveDefaultVisionModelId(root);
  let models = getCameraModelPresets();
  let model = (effectiveId ? models.find(m => m.id === effectiveId) : null) || models[0] || null;
  if (!model && effectiveId && root) {
    for (const folder of ["extensions"]) {
      const p = resolve(root, folder, effectiveId, "camera-models.json");
      if (!existsSync(p)) continue;
      try {
        const parsed = JSON.parse(readFileSync(p, "utf8"));
        if (Array.isArray(parsed?.models)) {
          registerCameraModelPresets(parsed.models);
          models = getCameraModelPresets();
          model = models.find(m => m.id === effectiveId) || models[0] || null;
          if (model) break;
        }
      } catch { /* ignore */ }
    }
  }
  const checkpoints = Array.isArray(model?.checkpoints) ? model.checkpoints : [];
  const onnxCheckpoints = checkpoints
    .filter(checkpoint => checkpoint.backend === "onnx" && checkpoint.fileName)
    .map(checkpoint => `.vision/${checkpoint.fileName}`);
  const pthCheckpoints = checkpoints
    .filter(checkpoint => checkpoint.backend !== "onnx" && checkpoint.fileName)
    .map(checkpoint => `.vision/${checkpoint.fileName}`);
  const latestRelease = checkpoints.find(checkpoint => checkpoint.backend === "onnx" && checkpoint.releaseTag && checkpoint.fileName) ?? null;
  const fallbackPth = pthCheckpoints[0] || (effectiveId ? `.vision/${effectiveId}.pth` : "");
  return { model, modelId: model?.id || effectiveId, checkpoints, onnxCheckpoints, pthCheckpoints, fallbackPth, latestRelease };
}

function fileInfo(path) {
  try {
    if (typeof path !== "string") return null;
    const st = statSync(path, { throwIfNoEntry: false });
    return st?.isFile() ? st : null;
  } catch {
    return null;
  }
}

function isFile(path) {
  return Boolean(fileInfo(path));
}

function readVisionSettingsFile(root) {
  try {
    const parsed = JSON.parse(readFileSync(resolve(root, ".vision/settings.json"), "utf8").replace(/^\uFEFF/, ""));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (error) {
    if (error.code !== "ENOENT") console.warn("[vision] Could not read .vision/settings.json:", error.message);
    return {};
  }
}

function normalizeVisionRelPath(raw) {
  if (typeof raw !== "string") return "";
  const cleaned = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  return cleaned;
}

function presetCheckpointId(checkpoint, fallbackId = "model") {
  return `.vision/${checkpoint.fileName || `${fallbackId}.pth`}`;
}

function listCustomVisionCheckpoints(root, knownIds) {
  const visionDir = resolve(root, ".vision");
  let entries;
  try {
    entries = readdirSync(visionDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const custom = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    if (name.startsWith(".") || name.includes(".download-")) continue;
    const lower = name.toLowerCase();
    if (!lower.endsWith(".onnx") && !lower.endsWith(".pth")) continue;
    const id = `.vision/${name}`;
    if (knownIds.has(id)) continue;
    const st = fileInfo(resolve(visionDir, name));
    custom.push({
      id,
      fileName: name,
      name: `${name} (Custom checkpoint)`,
      variant: lower.endsWith(".onnx") ? "onnx" : "rf-detr",
      backend: lower.endsWith(".onnx") ? "onnx" : "rfdetr",
      releaseTag: null,
      classCount: null,
      downloadable: false,
      downloadUrl: null,
      checkpointSha256: null,
      installed: true,
      sizeBytes: st ? st.size : null,
      mtimeMs: st ? st.mtimeMs : 0,
      isLatestRelease: false,
      isCustom: true,
    });
  }
  custom.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0) || a.fileName.localeCompare(b.fileName));
  return custom;
}

export function inspectVisionSettings({ root, env = process.env, platform = process.platform }) {
  const settings = readVisionSettingsFile(root);
  const options = localVisionOptions({ root, env, platform });
  const envCheckpointOverride = Boolean(env.TT_BEAMER_VISION_CHECKPOINT);
  const envDeviceOverride = Boolean(env.TT_BEAMER_VISION_DEVICE);
  const configuredCheckpointRaw = typeof settings.checkpoint === "string" && settings.checkpoint.trim()
    ? normalizeVisionRelPath(settings.checkpoint) : null;
  const effectiveConfiguredCheckpoint = envCheckpointOverride
    ? normalizeVisionRelPath(env.TT_BEAMER_VISION_CHECKPOINT)
    : configuredCheckpointRaw;
  const selectedMode = effectiveConfiguredCheckpoint ? "manual" : "auto";
  const resolvedCheckpoint = normalizeVisionRelPath(options.checkpoint);
  const { modelId: resolvedModelId, checkpoints: presetList, onnxCheckpoints, fallbackPth, latestRelease } = getModelCheckpoints(options.modelId, root);
  const autoInstalledPreset = onnxCheckpoints.find(file => isFile(resolve(root, file)))
    || (fallbackPth && isFile(resolve(root, fallbackPth)) ? fallbackPth : null);
  const autoCheckpoint = autoInstalledPreset
    || (latestRelease ? presetCheckpointId(latestRelease, resolvedModelId || "model") : fallbackPth);

  const knownIds = new Set();
  const checkpoints = presetList.map((item) => {
    const id = presetCheckpointId(item, resolvedModelId || "model");
    knownIds.add(id);
    const fullPath = resolve(root, id);
    const st = fileInfo(fullPath);
    const fileName = item.fileName || `${resolvedModelId || "model"}.pth`;
    const downloadable = Boolean(item.releaseTag && item.fileName && item.checkpointSha256);
    const isLatestRelease = Boolean(latestRelease && item === latestRelease);
    return {
      id,
      fileName,
      name: item.name || fileName,
      variant: item.variant || "",
      backend: item.backend === "onnx" ? "onnx" : "rfdetr",
      releaseTag: item.releaseTag || null,
      classCount: Array.isArray(item.classes) ? item.classes.length : null,
      downloadable,
      downloadUrl: downloadable ? `${RELEASE_BASE_URL}/${item.releaseTag}/${item.fileName}` : null,
      checkpointSha256: item.checkpointSha256 || null,
      installed: Boolean(st),
      sizeBytes: st ? st.size : null,
      isLatestRelease,
      isCustom: false,
    };
  });

  const customCheckpoints = listCustomVisionCheckpoints(root, knownIds);
  const allCheckpoints = [...checkpoints, ...customCheckpoints];

  if (effectiveConfiguredCheckpoint && !allCheckpoints.some(c => c.id === effectiveConfiguredCheckpoint)) {
    const st = fileInfo(resolve(root, effectiveConfiguredCheckpoint));
    const fileName = effectiveConfiguredCheckpoint.split("/").pop() || effectiveConfiguredCheckpoint;
    allCheckpoints.push({
      id: effectiveConfiguredCheckpoint,
      fileName,
      name: `${fileName} (Configured path)`,
      variant: effectiveConfiguredCheckpoint.toLowerCase().endsWith(".onnx") ? "onnx" : "rf-detr",
      backend: effectiveConfiguredCheckpoint.toLowerCase().endsWith(".onnx") ? "onnx" : "rfdetr",
      releaseTag: null,
      classCount: null,
      downloadable: false,
      downloadUrl: null,
      checkpointSha256: null,
      installed: Boolean(st),
      sizeBytes: st ? st.size : null,
      isLatestRelease: false,
      isCustom: true,
    });
  }

  const autoEntry = allCheckpoints.find(c => c.id === autoCheckpoint) || null;
  const resolvedEntry = allCheckpoints.find(c => c.id === resolvedCheckpoint) || null;

  return {
    modelId: options.modelId || resolvedModelId || "",
    enabled: options.enabled,
    autostartDisabled: env.TT_BEAMER_VISION_AUTOSTART === "0",
    selectedMode,
    configuredCheckpoint: effectiveConfiguredCheckpoint,
    resolvedCheckpoint,
    resolvedName: resolvedEntry?.name || resolvedCheckpoint,
    resolvedInstalled: isFile(resolve(root, resolvedCheckpoint)),
    autoCheckpoint,
    autoName: autoEntry?.name || autoCheckpoint,
    autoInstalled: Boolean(autoInstalledPreset),
    configuredDevice: typeof settings.device === "string" && VALID_VISION_DEVICES.has(settings.device)
      ? settings.device : "auto",
    device: options.device,
    pythonReady: isFile(resolve(root, options.python)),
    envCheckpointOverride,
    envDeviceOverride,
    checkpoints: allCheckpoints,
  };
}

export function saveVisionSettings({ root, checkpoint, device, env = process.env, platform = process.platform }) {
  const settings = readVisionSettingsFile(root);
  const next = { ...settings };

  if (checkpoint !== undefined) {
    if (checkpoint === null || checkpoint === "" || checkpoint === "auto") {
      delete next.checkpoint;
    } else {
      const normalized = normalizeVisionRelPath(checkpoint);
      const { checkpoints: presetList, modelId: resolvedModelId } = getModelCheckpoints(settings.modelId, root);
      const presetIds = new Set(presetList.map(c => presetCheckpointId(c, resolvedModelId || "model")));
      const isPreset = presetIds.has(normalized);
      const customMatch = /^\.vision\/([^/\\]+\.(?:onnx|pth))$/i.exec(normalized);
      const isSafeCustomFile = Boolean(
        customMatch && !customMatch[1].startsWith(".") && !customMatch[1].includes("..")
        && isFile(resolve(root, normalized)),
      );
      if (!isPreset && !isSafeCustomFile) {
        throw new Error("Invalid vision checkpoint selection");
      }
      next.checkpoint = normalized;
    }
  }

  if (device !== undefined) {
    if (device === null || device === "" || device === "auto") {
      delete next.device;
    } else if (typeof device === "string" && VALID_VISION_DEVICES.has(device)) {
      next.device = device;
    } else {
      throw new Error("Invalid vision accelerator device");
    }
  }

  const visionDir = resolve(root, ".vision");
  mkdirSync(visionDir, { recursive: true });
  writeFileSync(resolve(visionDir, "settings.json"), `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return inspectVisionSettings({ root, env, platform });
}

async function fileSha256(path) {
  if (!isFile(path)) return null;
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function downloadVerifiedFile(url, targetPath, expectedSha256, { onProgress, fetchImpl = fetch } = {}) {
  if (expectedSha256 && (await fileSha256(targetPath)) === expectedSha256) {
    const st = fileInfo(targetPath);
    onProgress?.({ receivedBytes: st?.size || 0, totalBytes: st?.size || 0, percent: 100 });
    return;
  }
  const tempPath = `${targetPath}.download-${process.pid}-${Date.now()}`;
  const controller = new AbortController();
  let stallTimer;
  const resetStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => controller.abort(new Error("Download stalled for 60s")), 60_000);
    stallTimer.unref?.();
  };
  try {
    resetStall();
    const res = await fetchImpl(url, { signal: controller.signal });
    if (!res.ok || !res.body) throw new Error(`Download failed with HTTP ${res.status}`);
    const contentLength = Number(res.headers?.get?.("content-length") ?? 0);
    const totalBytes = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : 0;
    let receivedBytes = 0;
    const hash = createHash("sha256");
    const tracker = new Transform({
      transform(chunk, _enc, cb) {
        resetStall();
        hash.update(chunk);
        receivedBytes += chunk.length;
        const percent = totalBytes > 0 ? Math.min(99, Math.round((receivedBytes / totalBytes) * 100)) : 0;
        onProgress?.({ receivedBytes, totalBytes, percent });
        cb(null, chunk);
      },
    });
    await pipeline(res.body, tracker, createWriteStream(tempPath));
    clearTimeout(stallTimer);
    if (expectedSha256 && hash.digest("hex") !== expectedSha256) {
      throw new Error("Downloaded checkpoint failed SHA-256 verification");
    }
    renameSync(tempPath, targetPath);
    onProgress?.({ receivedBytes, totalBytes: totalBytes || receivedBytes, percent: 100 });
  } finally {
    clearTimeout(stallTimer);
    rmSync(tempPath, { force: true });
  }
}

export async function downloadVisionCheckpoint({ root, checkpoint, modelId = "", onProgress, fetchImpl = fetch }) {
  const normalized = normalizeVisionRelPath(checkpoint);
  const { model, checkpoints: presetList, modelId: resolvedModelId } = getModelCheckpoints(modelId, root);
  const preset = presetList.find(item => presetCheckpointId(item, resolvedModelId || "model") === normalized);
  if (!preset || !preset.releaseTag || !preset.fileName || !preset.checkpointSha256) {
    throw new Error("Selected checkpoint is not an official downloadable release");
  }
  const visionDir = resolve(root, ".vision");
  mkdirSync(visionDir, { recursive: true });
  const rawRepo = typeof preset.repository === "string" && preset.repository.trim()
    ? preset.repository.trim()
    : (typeof model?.repository === "string" && model.repository.trim() ? model.repository.trim() : "");
  const releaseRepo = rawRepo && RELEASE_REPO_RE.test(rawRepo) ? rawRepo : "";
  const baseUrl = releaseRepo
    ? `https://github.com/${releaseRepo}/releases/download/${encodeURIComponent(preset.releaseTag)}`
    : `${RELEASE_BASE_URL}/${encodeURIComponent(preset.releaseTag)}`;
  if (preset.backend === "onnx") {
    for (const [legalFile, legalSha] of EDGECRAFTER_LEGAL_FILES) {
      try {
        await downloadVerifiedFile(`${baseUrl}/${legalFile}`, resolve(visionDir, legalFile), legalSha, { fetchImpl });
      } catch {
        // Older releases may omit license/notice helper files; checkpoint SHA verification still enforces integrity.
      }
    }
  }
  await downloadVerifiedFile(
    `${baseUrl}/${preset.fileName}`,
    resolve(visionDir, preset.fileName),
    preset.checkpointSha256,
    { onProgress, fetchImpl },
  );
  return {
    id: presetCheckpointId(preset, resolvedModelId || "model"),
    fileName: preset.fileName,
    name: preset.name,
    repository: releaseRepo || "McFredward/TableTop-Beamer",
  };
}

/**
 * Delete downloaded `.vision/<fileName>` camera model weights belonging exclusively
 * to an uninstalled add-on. Preserves `.vision/settings.json`, `.vision/venv/`,
 * and any checkpoints referenced by other still-installed add-ons.
 */
export function cleanupCameraModelWeights({ root = process.cwd(), cameraModels = [], keepFileNames = new Set() } = {}) {
  const visionDir = resolve(root, ".vision");
  if (!existsSync(visionDir)) return { removedFiles: [], removedBytes: 0 };
  const keep = new Set([...keepFileNames].map(f => String(f || "").trim().toLowerCase()).filter(Boolean));
  const candidates = new Set();
  for (const model of Array.isArray(cameraModels) ? cameraModels : []) {
    if (!model || typeof model !== "object") continue;
    if (typeof model.id === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(model.id.trim())) {
      candidates.add(`${model.id.trim()}.pth`);
    }
    for (const cp of Array.isArray(model.checkpoints) ? model.checkpoints : []) {
      const fn = typeof cp?.fileName === "string" ? cp.fileName.trim() : "";
      if (fn && !fn.includes("/") && !fn.includes("\\") && !fn.includes("..") && /\.(?:onnx|pth)$/i.test(fn)) {
        candidates.add(fn);
      }
    }
  }
  const removedFiles = [];
  let removedBytes = 0;
  for (const fileName of candidates) {
    if (keep.has(fileName.toLowerCase())) continue;
    const abs = resolve(visionDir, fileName);
    if (!abs.startsWith(visionDir + (visionDir.endsWith("\\") || visionDir.endsWith("/") ? "" : process.platform === "win32" ? "\\" : "/"))) {
      continue;
    }
    const st = fileInfo(abs);
    if (!st) continue;
    try {
      rmSync(abs, { force: true });
      removedFiles.push(`.vision/${fileName}`);
      removedBytes += st.size;
    } catch { /* ignore locked/already-deleted file */ }
  }
  return { removedFiles, removedBytes };
}

function stopWorker(worker, synchronous = false) {
  if (!worker || worker.killed) return;
  // A Windows venv launches the interpreter through a redirector.
  if (process.platform === "win32" && worker.pid) {
    const args = ["/F", "/T", "/PID", String(worker.pid)];
    const options = { windowsHide: true, stdio: "ignore" };
    if (!synchronous) {
      const taskkill = spawn("taskkill.exe", args, options);
      taskkill.on("error", () => worker.kill());
      taskkill.once("close", code => { if (code !== 0) worker.kill(); });
      return;
    }
    if (spawnSync("taskkill.exe", args, { ...options, timeout: 3000 }).status === 0) return;
  }
  worker.kill();
}

export function localVisionOptions({ root, env = process.env, platform = process.platform }) {
  const settings = readVisionSettingsFile(root);
  const localPython = resolve(root, ".vision", platform === "win32" ? "venv/Scripts/python.exe" : "venv/bin/python");
  const installedPython = platform === "win32" && env.LOCALAPPDATA
    ? resolve(env.LOCALAPPDATA, "tt-beamer-vision", "Scripts/python.exe") : undefined;
  const get = (key, envKey) => env[envKey] || (typeof settings[key] === "string" ? settings[key] : undefined);
  const explicitPython = get("python", "TT_BEAMER_VISION_PYTHON");
  const explicitCheckpoint = get("checkpoint", "TT_BEAMER_VISION_CHECKPOINT");
  const { onnxCheckpoints, fallbackPth, modelId: resolvedModelId } = getModelCheckpoints(get("modelId", "TT_BEAMER_VISION_MODEL_ID"), root);
  const checkpoint = explicitCheckpoint || onnxCheckpoints
    .find(file => isFile(resolve(root, file))) || fallbackPth;
  const onnx = Boolean(checkpoint) && checkpoint.toLowerCase().endsWith(".onnx");
  const python = explicitPython || (!onnx && !isFile(localPython) && isFile(installedPython) ? installedPython : localPython);
  const enabled = env.TT_BEAMER_VISION_AUTOSTART === "0" ? false : Boolean(
    env.TT_BEAMER_VISION_AUTOSTART === "1" || explicitPython || explicitCheckpoint || (checkpoint && isFile(resolve(root, checkpoint))),
  );
  return { root, enabled, python, checkpoint, modelId: get("modelId", "TT_BEAMER_VISION_MODEL_ID") || resolvedModelId || undefined,
    pythonConfigured: Boolean(explicitPython), checkpointConfigured: Boolean(explicitCheckpoint),
    device: get("device", "TT_BEAMER_VISION_DEVICE") ?? (onnx ? "auto" : "cpu"), roi: get("roi", "TT_BEAMER_VISION_ROI"),
    tileSize: get("tileSize", "TT_BEAMER_VISION_TILE_SIZE") || (Number.isSafeInteger(settings.tileSize) ? settings.tileSize : undefined) };
}

export function createManagedVision({ root, python, checkpoint, modelId = "", device = "cpu", roi, tileSize, vision,
  enabled = Boolean(python || checkpoint), start = spawn, now = Date.now }) {
  let current = {
    python,
    checkpoint,
    executable: python && resolve(root, python),
    weights: checkpoint && resolve(root, checkpoint),
    modelId: modelId || resolveDefaultVisionModelId(root),
    device: device || "cpu",
    roi,
    tileSize,
    enabled: Boolean(enabled),
  };
  const manages = id => current.enabled && id === current.modelId;
  let child;
  let timer;
  let phase;
  let phaseSince = 0;
  let retryAt = 0;
  let retryDelay = 5000;
  let requested = false;
  let stopping = false;
  let shuttingDown = false;
  let tick;

  function retry(error) {
    if (error) vision.reportModelStatus({ modelId: current.modelId, phase: "error", error });
    retryAt = now() + retryDelay;
    retryDelay = Math.min(retryDelay * 2, 60_000);
  }

  function ensure(hasCamera, port) {
    if (stopping || !current.enabled) return;
    const { modelId: activeModelId, device: activeDevice, executable, weights, roi: activeRoi, tileSize: activeTileSize } = current;
    const status = vision.modelStatus(activeModelId);
    const time = now();
    if (status.phase === "ready") retryDelay = 5000;
    if (child) {
      if (status.phase !== phase || status.phase === "ready" || !hasCamera) {
        phase = status.phase;
        phaseSince = time;
      } else if (time - phaseSince >= (phase === "loading" && (activeDevice === "migraphx" || activeDevice === "auto")
        ? 600_000 : 120_000) && !child.killed) {
        console.warn("[vision] Managed detector stopped making progress. Restarting it.");
        phaseSince = time;
        stopWorker(child);
      }
      return;
    }
    if (time < retryAt || !["not-connected", "disconnected", "error"].includes(status.phase)) return;
    try {
      if (!isFile(weights)) {
        console.warn(`[vision] Trained checkpoint missing: ${weights ?? "(no checkpoint configured)"}`);
        retry("checkpoint");
        return;
      }
      if (!isFile(executable)) {
        console.warn(`[vision] Python runtime missing: ${executable ?? ".vision/venv"}`);
        retry("dependencies");
        return;
      }
      if (!VALID_VISION_DEVICES.has(activeDevice)) { retry("device"); return; }
      console.log(`[vision] Starting ${activeModelId} detector on ${activeDevice}.`);
      const worker = start(executable, [resolve(root, "scripts/stream_board_vision.py"), "--port", String(port),
        "--game", "--objects-only", "--checkpoint", weights, "--model-id", activeModelId, "--device", activeDevice, "--max-fps", "1",
        ...(activeRoi ? ["--roi", activeRoi] : []), ...(activeTileSize ? ["--tile-size", String(activeTileSize)] : [])],
      { cwd: root, windowsHide: true, stdio: ["ignore", "inherit", "inherit"], env: {
        ...process.env, PYTHONUNBUFFERED: "1",
        ...(activeDevice === "cpu" ? { OMP_NUM_THREADS: process.env.OMP_NUM_THREADS ?? "4",
          MKL_NUM_THREADS: process.env.MKL_NUM_THREADS ?? "4" } : {}),
      } });
      child = worker;
      phase = "starting";
      phaseSince = time;
      vision.reportModelStatus({ modelId: activeModelId, phase });
      worker.on("error", error => console.warn(`[vision] Could not run the managed detector: ${error.message}`));
      worker.once("close", () => {
        if (child !== worker) return;
        child = undefined;
        if (shuttingDown) return;
        if (stopping) {
          stopping = false;
          vision.resetModel(activeModelId);
          tick?.();
        } else {
          retry(vision.modelStatus(activeModelId).phase === "error" ? null : "worker");
        }
      });
    } catch (error) {
      console.warn(`[vision] Could not start the managed detector: ${error.message}`);
      retry("worker");
    }
  }

  return {
    manages,
    get modelIds() {
      return current.enabled ? [current.modelId] : [];
    },
    config() {
      return {
        enabled: current.enabled,
        modelId: current.modelId,
        checkpoint: current.checkpoint,
        device: current.device,
        python: current.python,
      };
    },
    reconfigure(next = {}) {
      if (shuttingDown) return;
      const nextPython = next.python !== undefined ? next.python : current.python;
      const nextCheckpoint = next.checkpoint !== undefined ? next.checkpoint : current.checkpoint;
      const nextModelId = next.modelId || current.modelId || resolveDefaultVisionModelId(root);
      const nextDevice = next.device || current.device || "cpu";
      const nextRoi = next.roi !== undefined ? next.roi : current.roi;
      const nextTileSize = next.tileSize !== undefined ? next.tileSize : current.tileSize;
      const nextEnabled = next.enabled !== undefined ? Boolean(next.enabled) : Boolean(nextPython || nextCheckpoint);
      const nextExecutable = nextPython && resolve(root, nextPython);
      const nextWeights = nextCheckpoint && resolve(root, nextCheckpoint);

      const changed = nextEnabled !== current.enabled
        || nextModelId !== current.modelId
        || nextDevice !== current.device
        || nextExecutable !== current.executable
        || nextWeights !== current.weights
        || nextRoi !== current.roi
        || nextTileSize !== current.tileSize;

      const prevModelId = current.modelId;
      current = {
        python: nextPython,
        checkpoint: nextCheckpoint,
        executable: nextExecutable,
        weights: nextWeights,
        modelId: nextModelId,
        device: nextDevice,
        roi: nextRoi,
        tileSize: nextTileSize,
        enabled: nextEnabled,
      };

      if (!changed) return;
      retryAt = 0;
      retryDelay = 5000;
      if (child && !stopping) {
        stopping = true;
        stopWorker(child);
      } else {
        vision.resetModel(prevModelId);
        if (nextModelId !== prevModelId) vision.resetModel(nextModelId);
        if (tick) {
          if (current.enabled && !timer) {
            timer = setInterval(tick, 2000).unref();
          }
          tick();
        }
      }
    },
    start(port, { hasCamera, isRequested }) {
      if (shuttingDown || tick) return;
      tick = () => {
        if (shuttingDown) return;
        if (!current.enabled) {
          if (requested || child) {
            requested = false;
            retryAt = 0;
            retryDelay = 5000;
            if (child && !stopping) {
              stopping = true;
              stopWorker(child);
            }
            vision.resetModel(current.modelId);
          }
          return;
        }
        if (isRequested()) {
          requested = true;
          ensure(hasCamera(), port);
        } else if (requested) {
          requested = false;
          retryAt = 0;
          retryDelay = 5000;
          if (child && !stopping) {
            stopping = true;
            stopWorker(child);
          }
          vision.resetModel(current.modelId);
        }
      };
      if (current.enabled) {
        tick();
        timer = setInterval(tick, 2000).unref();
      }
    },
    refresh() { tick?.(); },
    stop() {
      if (shuttingDown) return;
      shuttingDown = true;
      clearInterval(timer);
      stopWorker(child, true);
    },
  };
}
