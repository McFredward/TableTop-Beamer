/**
 * On-demand Local AI Model Installer & Status Manager for Battlemap Video Animator (I2V)
 * and Battlemap Map Editor (Inpainting).
 *
 * STRICT ZERO-AUTO-DOWNLOAD POLICY:
 *   - 0 bytes are downloaded until the user explicitly confirms installation in the guided
 *     Settings -> AI Setup Popup.
 *   - Always verifies GPU / VRAM compatibility via detectAiHardware() before starting.
 *   - Runs inside an isolated Python venv under <rootDir>/config/ai-models/venv with live
 *     step + byte-level download progress for the guided popup progress bar.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { AI_MODEL_CATALOG, detectAiHardware } from "./ai-hardware.mjs";

export const LOCAL_MODEL_REPOS = Object.freeze({
  "wan22-ti2v-5b": Object.freeze({
    module: "i2v",
    hfRepoId: "Wan-AI/Wan2.2-TI2V-5B-Diffusers",
    gated: false,
    estBytes: 10 * 1024 * 1024 * 1024,
    extraPipPkgs: ["diffusers>=0.32.0", "transformers>=4.49.0", "accelerate>=1.2.0", "safetensors", "huggingface_hub>=0.27.0", "imageio[ffmpeg]", "sentencepiece", "ftfy"],
  }),
  "wan21-flf2v-14b-fp8": Object.freeze({
    module: "i2v",
    hfRepoId: "Wan-AI/Wan2.1-FLF2V-14B-720P-Diffusers",
    gated: false,
    estBytes: 16 * 1024 * 1024 * 1024,
    extraPipPkgs: ["diffusers>=0.32.0", "transformers>=4.49.0", "accelerate>=1.2.0", "safetensors", "huggingface_hub>=0.27.0", "imageio[ffmpeg]", "sentencepiece", "ftfy"],
  }),
  "ltx-video-distilled": Object.freeze({
    module: "i2v",
    hfRepoId: "Lightricks/LTX-Video",
    gated: false,
    estBytes: 12 * 1024 * 1024 * 1024,
    extraPipPkgs: ["diffusers>=0.32.0", "transformers>=4.48.0", "accelerate>=1.2.0", "safetensors", "huggingface_hub>=0.27.0", "imageio[ffmpeg]", "sentencepiece"],
  }),
  "flux1-fill-dev-fp8": Object.freeze({
    module: "inpaint",
    hfRepoId: "black-forest-labs/FLUX.1-Fill-dev",
    gated: true,
    estBytes: 12 * 1024 * 1024 * 1024,
    extraPipPkgs: ["diffusers>=0.32.0", "transformers>=4.48.0", "accelerate>=1.2.0", "safetensors", "huggingface_hub>=0.27.0", "sentencepiece", "protobuf"],
  }),
  "qwen-image-edit-fp8": Object.freeze({
    module: "inpaint",
    hfRepoId: "Qwen/Qwen-Image-Edit",
    gated: false,
    estBytes: 14 * 1024 * 1024 * 1024,
    extraPipPkgs: ["diffusers>=0.33.0", "transformers>=4.50.0", "accelerate>=1.2.0", "safetensors", "huggingface_hub>=0.27.0", "sentencepiece"],
  }),
});

function findCatalogModel(modelId) {
  for (const list of [AI_MODEL_CATALOG.i2v, AI_MODEL_CATALOG.inpaint]) {
    const m = list.find(item => item.id === modelId);
    if (m) return m;
  }
  return null;
}

function findHostPython(rootDir, platform = process.platform) {
  const isWin = platform === "win32";
  const relPy = isWin ? "Scripts/python.exe" : "bin/python";
  const candidates = [
    process.env.TT_BEAMER_AI_PYTHON,
    path.resolve(rootDir, ".vision", "venv", relPy),
    isWin ? "python.exe" : "python3",
    "python",
  ].filter(Boolean);
  for (const c of candidates) {
    if (c.includes(path.sep) && !existsSync(c)) continue;
    return c;
  }
  return isWin ? "python" : "python3";
}

function torchInstallArgsForBackend(backend, platform = process.platform) {
  if (backend === "cuda") {
    return ["torch", "torchvision", "--index-url", "https://download.pytorch.org/whl/cu124"];
  }
  if (backend === "rocm" && platform === "linux") {
    return ["torch", "torchvision", "--index-url", "https://download.pytorch.org/whl/rocm6.2"];
  }
  if (backend === "directml" && platform === "win32") {
    return ["torch", "torchvision", "torch-directml"];
  }
  return ["torch", "torchvision"];
}

export function createAiLocalModelsManager({ rootDir, modelsRootDir = null, platform = process.platform } = {}) {
  const baseDir = modelsRootDir ? path.resolve(modelsRootDir) : path.resolve(rootDir, "config", "ai-models");
  const venvDir = path.join(baseDir, "venv");
  const weightsDir = path.join(baseDir, "weights");
  const jobsDir = path.join(baseDir, "jobs");
  const isWin = platform === "win32";
  const venvPython = path.join(venvDir, isWin ? "Scripts/python.exe" : "bin/python");

  let activeChild = null;
  let cancelled = false;
  let activeInpaintChild = null;
  let inpaintCancelled = false;
  const state = {
    installing: false,
    targetModelId: null,
    step: 1, // 1 = Review/Prepare, 2 = Installing, 3 = Done
    stage: "",
    progress: 0,
    downloadedBytes: 0,
    totalBytes: 0,
    error: null,
    finishedAt: null,
  };
  const inpaintJob = {
    running: false,
    jobId: null,
    mapId: null,
    modelId: null,
    prompt: "",
    progress: 0,
    stage: "",
    error: null,
    resultItem: null,
    versions: null,
    finishedAt: null,
  };

  function markerPathFor(modelId) {
    return path.join(weightsDir, modelId, "ready.json");
  }

  function readInstalledMap() {
    const out = {};
    for (const modelId of Object.keys(LOCAL_MODEL_REPOS)) {
      const mp = markerPathFor(modelId);
      const repo = LOCAL_MODEL_REPOS[modelId];
      if (existsSync(mp)) {
        try {
          const meta = JSON.parse(readFileSync(mp, "utf8"));
          out[modelId] = {
            installed: true,
            installedAt: meta.installedAt || null,
            hfRepoId: repo.hfRepoId,
            gated: repo.gated,
            path: path.relative(rootDir, path.join(weightsDir, modelId)).replace(/\\/g, "/"),
          };
          continue;
        } catch {}
      }
      out[modelId] = {
        installed: false,
        installedAt: null,
        hfRepoId: repo.hfRepoId,
        gated: repo.gated,
        path: null,
      };
    }
    return out;
  }

  function getStatus() {
    return {
      ...state,
      venvReady: existsSync(venvPython),
      models: readInstalledMap(),
    };
  }

  function runCommand(cmd, args, { env = process.env, onLine = null } = {}) {
    return new Promise((resolve, reject) => {
      if (cancelled) {
        reject(new Error("Installation cancelled by user."));
        return;
      }
      const child = spawn(cmd, args, {
        cwd: rootDir,
        env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      activeChild = child;
      let stderrTail = "";
      const rl = readline.createInterface({ input: child.stdout });
      rl.on("line", (line) => {
        if (typeof onLine === "function") onLine(line);
      });
      child.stderr.on("data", (chunk) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
      });
      child.once("error", (err) => {
        if (activeChild === child) activeChild = null;
        reject(err);
      });
      child.once("exit", (code) => {
        if (activeChild === child) activeChild = null;
        if (cancelled) {
          reject(new Error("Installation cancelled by user."));
        } else if (code === 0) {
          resolve();
        } else {
          const tail = stderrTail.trim().split(/\r?\n/).slice(-3).join(" · ");
          reject(new Error(tail || `Command exited with status ${code}`));
        }
      });
    });
  }

  async function startInstall(modelId, { hfToken = "" } = {}) {
    const cleanId = String(modelId || "").trim();
    const repo = LOCAL_MODEL_REPOS[cleanId];
    const catalogModel = findCatalogModel(cleanId);
    if (!repo || !catalogModel) {
      return { ok: false, statusCode: 400, error: `Unknown local AI model: ${cleanId}` };
    }
    if (state.installing) {
      if (state.targetModelId === cleanId) {
        return { ok: true, status: getStatus() };
      }
      return { ok: false, statusCode: 409, error: `Already installing ${state.targetModelId}. Wait or cancel first.` };
    }

    // Strict hardware gate: never allow installing a model that exceeds detected GPU VRAM
    const hw = await detectAiHardware({ forceRefresh: false });
    const modHw = hw?.modules?.[repo.module];
    const modelHw = modHw?.models?.find(m => m.id === cleanId);
    if (!modelHw?.compatible) {
      return {
        ok: false,
        statusCode: 400,
        error: modelHw?.reason || "Hardware requirements not met for this model.",
      };
    }

    cancelled = false;
    state.installing = true;
    state.targetModelId = cleanId;
    state.step = 2;
    state.stage = "Preparing automatic setup…";
    state.progress = 4;
    state.downloadedBytes = 0;
    state.totalBytes = repo.estBytes;
    state.error = null;
    state.finishedAt = null;

    // Run full 3-step install pipeline asynchronously so HTTP returns immediately & popup polls progress
    void (async () => {
      try {
        mkdirSync(baseDir, { recursive: true });
        mkdirSync(weightsDir, { recursive: true });

        // Step 1/2: Isolated environment + graphics runtime
        state.step = 2;
        if (!existsSync(venvPython)) {
          const hostPy = findHostPython(rootDir, platform);
          state.stage = "Preparing AI engine…";
          state.progress = 10;
          await runCommand(hostPy, ["-m", "venv", venvDir]);
        }
        state.progress = 20;

        state.stage = "Installing graphics acceleration…";
        state.progress = 26;
        const pipEnv = {
          ...process.env,
          PIP_DISABLE_PIP_VERSION_CHECK: "1",
          HF_HUB_DISABLE_SYMLINKS_WARNING: "1",
          ...(hfToken?.trim() ? { HF_TOKEN: hfToken.trim() } : {}),
        };
        const torchArgs = torchInstallArgsForBackend(hw.backend, platform);
        await runCommand(venvPython, ["-m", "pip", "install", "--upgrade", ...torchArgs], { env: pipEnv });
        state.progress = 38;

        state.stage = "Installing AI components…";
        await runCommand(venvPython, ["-m", "pip", "install", "--upgrade", ...repo.extraPipPkgs], { env: pipEnv });
        state.progress = 48;

        // Download AI model with live byte-level progress
        state.stage = "Starting model download…";
        state.progress = 50;
        const targetDir = path.join(weightsDir, cleanId);
        mkdirSync(targetDir, { recursive: true });

        const dlPyScript = `
import json, os, sys
from huggingface_hub import HfApi, snapshot_download

repo_id = sys.argv[1]
local_dir = sys.argv[2]
token = os.environ.get("HF_TOKEN") or None

api = HfApi(token=token)
info = api.model_info(repo_id=repo_id, files_metadata=True)
total_bytes = sum((getattr(s, "size", 0) or 0) for s in (info.siblings or []))
print(json.dumps({"event": "meta", "totalBytes": total_bytes}), flush=True)

# Snapshot download with live directory size reporter thread
import threading, time
stop_evt = threading.Event()
def dir_size(p):
    tot = 0
    for root, _, files in os.walk(p):
        for fn in files:
            try:
                tot += os.path.getsize(os.path.join(root, fn))
            except OSError:
                pass
    return tot

def monitor():
    while not stop_evt.is_set():
        cur = dir_size(local_dir)
        print(json.dumps({"event": "progress", "downloadedBytes": cur, "totalBytes": total_bytes}), flush=True)
        stop_evt.wait(0.8)

t = threading.Thread(target=monitor, daemon=True)
t.start()
try:
    snapshot_download(repo_id=repo_id, local_dir=local_dir, token=token, resume_download=True)
finally:
    stop_evt.set()
    t.join(timeout=1.5)
final_bytes = dir_size(local_dir)
print(json.dumps({"event": "done", "downloadedBytes": final_bytes, "totalBytes": max(total_bytes, final_bytes)}), flush=True)
`;
        await runCommand(venvPython, ["-c", dlPyScript, repo.hfRepoId, targetDir], {
          env: pipEnv,
          onLine: (line) => {
            try {
              const msg = JSON.parse(line);
              if (msg.totalBytes > 0) state.totalBytes = msg.totalBytes;
              if (msg.event === "progress" || msg.event === "done") {
                state.downloadedBytes = msg.downloadedBytes || 0;
                const frac = state.totalBytes > 0 ? Math.min(1, state.downloadedBytes / state.totalBytes) : 0;
                state.progress = Math.max(50, Math.min(96, Math.round(50 + frac * 46)));
                const dlGb = (state.downloadedBytes / (1024 ** 3)).toFixed(2);
                const totGb = (state.totalBytes / (1024 ** 3)).toFixed(2);
                state.stage = state.totalBytes > 0
                  ? `Downloading AI model (${dlGb} / ${totGb} GB)…`
                  : `Downloading AI model (${dlGb} GB)…`;
              }
            } catch {}
          },
        });

        state.stage = "Finishing up…";
        state.progress = 98;
        writeFileSync(markerPathFor(cleanId), JSON.stringify({
          modelId: cleanId,
          hfRepoId: repo.hfRepoId,
          backend: hw.backend,
          gpuName: hw.gpuName,
          installedAt: new Date().toISOString(),
        }, null, 2));

        state.step = 3;
        state.progress = 100;
        state.stage = "Ready to use!";
        state.finishedAt = new Date().toISOString();
      } catch (err) {
        state.error = err?.message || "Local AI model installation failed.";
        state.stage = cancelled ? "Installation cancelled." : "Installation failed.";
      } finally {
        state.installing = false;
      }
    })();

    return { ok: true, status: getStatus() };
  }

  function cancelInstall() {
    cancelled = true;
    if (activeChild && !activeChild.killed) {
      try { activeChild.kill("SIGTERM"); } catch {}
    }
    state.installing = false;
    state.stage = "Installation cancelled.";
    return { ok: true, status: getStatus() };
  }

  function removeModel(modelId) {
    const cleanId = String(modelId || "").trim();
    if (!LOCAL_MODEL_REPOS[cleanId]) {
      return { ok: false, statusCode: 400, error: `Unknown local AI model: ${cleanId}` };
    }
    if (state.installing && state.targetModelId === cleanId) {
      return { ok: false, statusCode: 409, error: "Cancel the running download before removing this model." };
    }
    const dir = path.join(weightsDir, cleanId);
    try {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      return { ok: false, statusCode: 500, error: err?.message || "Failed to delete weights." };
    }
    return { ok: true, status: getStatus() };
  }

  function getInpaintJobStatus() {
    return { ...inpaintJob };
  }

  function cancelInpaintJob() {
    inpaintCancelled = true;
    if (activeInpaintChild && !activeInpaintChild.killed) {
      try { activeInpaintChild.kill("SIGTERM"); } catch {}
    }
    inpaintJob.running = false;
    inpaintJob.stage = "Cancelled.";
    return { ok: true, job: getInpaintJobStatus() };
  }

  function startInpaintJob({
    modelId = null,
    mapId,
    imagePath,
    maskBuffer,
    prompt,
    strength = 0.88,
    steps = 28,
    seed = -1,
    onComplete = null,
  } = {}) {
    if (inpaintJob.running) {
      return { ok: false, statusCode: 409, error: "An AI map edit is already running. Please wait or cancel it first." };
    }
    const installed = readInstalledMap();
    const inpaintIds = ["qwen-image-edit-fp8", "flux1-fill-dev-fp8"];
    const resolvedModelId = (modelId && installed[modelId]?.installed)
      ? modelId
      : (inpaintIds.find(id => installed[id]?.installed) || modelId || "qwen-image-edit-fp8");

    if (!installed[resolvedModelId]?.installed || !existsSync(venvPython)) {
      return {
        ok: false,
        statusCode: 409,
        needsSetup: true,
        modelId: resolvedModelId,
        error: "Battlemap AI Editor is not installed yet. Click 'Start automatic setup' to install it.",
      };
    }

    const workerScript = path.resolve(rootDir, "scripts", "ai_inpaint_worker.py");
    if (!existsSync(workerScript)) {
      return { ok: false, statusCode: 500, error: "AI inpaint worker script is missing." };
    }

    const jobId = `inpaint-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
    mkdirSync(jobsDir, { recursive: true });
    const maskPath = path.join(jobsDir, `${jobId}-mask.png`);
    const outputPath = path.join(jobsDir, `${jobId}-out.png`);
    writeFileSync(maskPath, maskBuffer);

    inpaintCancelled = false;
    Object.assign(inpaintJob, {
      running: true,
      jobId,
      mapId,
      modelId: resolvedModelId,
      prompt: String(prompt || "").trim(),
      progress: 5,
      stage: "Starting local AI editor…",
      error: null,
      resultItem: null,
      versions: null,
      finishedAt: null,
    });

    void (async () => {
      try {
        const modelDir = path.join(weightsDir, resolvedModelId);
        const child = spawn(venvPython, [
          workerScript,
          "--image", imagePath,
          "--mask", maskPath,
          "--prompt", String(prompt || "").trim(),
          "--model-id", resolvedModelId,
          "--model-dir", modelDir,
          "--output", outputPath,
          "--strength", String(Number(strength) || 0.88),
          "--steps", String(Number(steps) || 28),
          "--seed", String(Number.isFinite(Number(seed)) ? Math.round(Number(seed)) : -1),
        ], {
          cwd: rootDir,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
        activeInpaintChild = child;
        let stderrTail = "";
        const rl = readline.createInterface({ input: child.stdout });
        rl.on("line", (line) => {
          try {
            const msg = JSON.parse(line);
            if (typeof msg.pct === "number") inpaintJob.progress = Math.max(0, Math.min(99, Math.round(msg.pct)));
            if (typeof msg.stage === "string" && msg.stage) inpaintJob.stage = msg.stage;
          } catch {}
        });
        child.stderr.on("data", (chunk) => {
          stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
        });

        await new Promise((resolve, reject) => {
          child.once("error", reject);
          child.once("exit", (code) => {
            if (inpaintCancelled) reject(new Error("AI edit cancelled."));
            else if (code === 0) resolve();
            else reject(new Error(stderrTail.trim().split(/\r?\n/).slice(-2).join(" · ") || `Inpaint worker exited (${code})`));
          });
        });

        const outBuf = readFileSync(outputPath);
        if (typeof onComplete === "function") {
          const saved = await onComplete(outBuf, resolvedModelId);
          inpaintJob.resultItem = saved?.item || null;
          inpaintJob.versions = saved?.versions || null;
        }
        inpaintJob.progress = 100;
        inpaintJob.stage = "Saved as new version!";
        inpaintJob.finishedAt = new Date().toISOString();
      } catch (err) {
        inpaintJob.error = err?.message || "AI edit failed.";
        inpaintJob.stage = inpaintCancelled ? "Cancelled." : "Edit failed.";
      } finally {
        activeInpaintChild = null;
        inpaintJob.running = false;
        try { if (existsSync(maskPath)) rmSync(maskPath, { force: true }); } catch {}
        try { if (existsSync(outputPath)) rmSync(outputPath, { force: true }); } catch {}
      }
    })();

    return { ok: true, job: getInpaintJobStatus() };
  }

  return {
    getStatus,
    startInstall,
    cancelInstall,
    removeModel,
    getInpaintJobStatus,
    startInpaintJob,
    cancelInpaintJob,
  };
}
