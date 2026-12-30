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
import { existsSync, mkdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { AI_MODEL_CATALOG, detectAiHardware } from "../../../src/server/ai-hardware.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ADDON_SCRIPTS_DIR = path.resolve(__dirname, "..", "scripts");

function formatBytesHuman(bytes) {
  const b = Math.max(0, Number(bytes) || 0);
  if (b >= 1024 ** 3) return `${(b / (1024 ** 3)).toFixed(2)} GB`;
  if (b >= 1024 ** 2) return `${(b / (1024 ** 2)).toFixed(0)} MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(0)} KB`;
  return `${Math.round(b)} B`;
}

function formatSpeedHuman(bps) {
  const v = Number(bps) || 0;
  if (!(v > 1024)) return "";
  if (v >= 1024 ** 2) return `${(v / (1024 ** 2)).toFixed(1)} MB/s`;
  return `${(v / 1024).toFixed(0)} KB/s`;
}

function formatEtaHuman(sec) {
  const s = Math.round(Number(sec) || 0);
  if (!Number.isFinite(s) || s <= 0 || s > 86400) return "";
  if (s < 60) return `~${s}s left`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return rem >= 10 ? `~${m}m ${rem}s left` : `~${m}m left`;
  const h = Math.floor(m / 60);
  return `~${h}h ${m % 60}m left`;
}

function parseSizeToBytes(numStr, unitStr) {
  const n = Number(numStr);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const u = String(unitStr || "").toLowerCase();
  if (u === "gb" || u === "gib") return Math.round(n * 1024 ** 3);
  if (u === "mb" || u === "mib") return Math.round(n * 1024 ** 2);
  if (u === "kb" || u === "kib") return Math.round(n * 1024);
  return Math.round(n);
}

async function computeDirSizeAsync(dirPath, maxEntries = 20000) {
  let total = 0;
  let seen = 0;
  const stack = [dirPath];
  while (stack.length && seen < maxEntries) {
    const cur = stack.pop();
    let entries;
    try {
      entries = await readdir(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (++seen >= maxEntries) break;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        try {
          const st = await stat(full);
          total += st.size || 0;
        } catch {}
      }
    }
  }
  return total;
}

function lowerChildPriority(child) {
  if (!child?.pid) return;
  try {
    os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    /* best effort cross-platform */
  }
}

export const LOCAL_MODEL_REPOS = Object.freeze({
  "wan22-ti2v-5b": Object.freeze({
    module: "i2v",
    hfRepoId: "Wan-AI/Wan2.2-TI2V-5B-Diffusers",
    ignorePatterns: Object.freeze(["assets/*", "examples/*"]),
    gated: false,
    estBytes: Math.round(31.9 * 1024 * 1024 * 1024),
    extraPipPkgs: ["diffusers>=0.32.0", "transformers>=4.49.0", "accelerate>=1.2.0", "safetensors", "huggingface_hub>=0.27.0", "imageio[ffmpeg]", "sentencepiece", "ftfy"],
  }),
  "wan21-flf2v-14b-fp8": Object.freeze({
    module: "i2v",
    // Verified 36-channel BASE (non-Lightning) Wan 2.2 I2V-A14B MoE pre-quantized to 4-bit NF4 (~21.9 GiB):
    // Supports full CFG (active negative prompt!) + native First+Last Frame seamless looping without 4-step Lightning grizzel/exposure pump.
    hfRepoId: "circulus/Wan2.2-I2V-A14B-bnb-diffusers",
    ignorePatterns: Object.freeze(["assets/*", "scheduler/train.txt", ".ipynb_checkpoints/*", "**/.ipynb_checkpoints/*"]),
    gated: false,
    estBytes: Math.round(21.9 * 1024 * 1024 * 1024),
    extraPipPkgs: ["diffusers>=0.35.0", "transformers>=4.49.0", "accelerate>=1.2.0", "safetensors", "huggingface_hub>=0.27.0", "bitsandbytes>=0.45.0", "imageio[ffmpeg]", "sentencepiece", "ftfy"],
  }),
  "ltx-video-distilled": Object.freeze({
    module: "i2v",
    // IMPORTANT: Never point at Lightricks/LTX-Video root archive (236+ GiB of 20 unrelated single-file checkpoints)!
    // Lightricks/LTX-Video-0.9.5 is the clean Diffusers 2B repo (~23.7 GiB total).
    hfRepoId: "Lightricks/LTX-Video-0.9.5",
    ignorePatterns: Object.freeze(["media/*"]),
    gated: false,
    estBytes: Math.round(23.7 * 1024 * 1024 * 1024),
    extraPipPkgs: ["diffusers>=0.32.0", "transformers>=4.48.0", "accelerate>=1.2.0", "safetensors", "huggingface_hub>=0.27.0", "imageio[ffmpeg]", "sentencepiece"],
  }),
  "qwen-image-edit-2511": Object.freeze({
    module: "inpaint",
    hfRepoId: "ovedrive/Qwen-Image-Edit-2511-4bit",
    lightningRepoId: "lightx2v/Qwen-Image-Edit-2511-Lightning",
    lightningFiles: Object.freeze({
      fast: "Qwen-Image-Edit-2511-Lightning-8steps-V1.0-bf16.safetensors",
      turbo: "Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors",
    }),
    gated: false,
    estBytes: Math.round(16.6 * 1024 * 1024 * 1024),
    extraPipPkgs: ["diffusers>=0.37.0", "transformers>=4.51.0", "accelerate>=1.2.0", "safetensors", "huggingface_hub>=0.27.0", "sentencepiece", "bitsandbytes>=0.45.0", "peft>=0.14.0"],
  }),
  "flux2-klein-4b": Object.freeze({
    module: "inpaint",
    hfRepoId: "black-forest-labs/FLUX.2-klein-4B",
    ignorePatterns: Object.freeze(["flux-2-klein-4b.safetensors"]),
    gated: false,
    estBytes: Math.round(14.9 * 1024 * 1024 * 1024),
    extraPipPkgs: ["diffusers>=0.37.0", "transformers>=4.51.0", "accelerate>=1.2.0", "safetensors", "huggingface_hub>=0.27.0", "sentencepiece", "bitsandbytes>=0.45.0"],
  }),
  "flux2-klein-9b": Object.freeze({
    module: "inpaint",
    hfRepoId: "black-forest-labs/FLUX.2-klein-9B",
    ignorePatterns: Object.freeze(["flux-2-klein-9b.safetensors"]),
    gated: true,
    estBytes: Math.round(32.4 * 1024 * 1024 * 1024),
    extraPipPkgs: ["diffusers>=0.37.0", "transformers>=4.51.0", "accelerate>=1.2.0", "safetensors", "huggingface_hub>=0.27.0", "sentencepiece", "bitsandbytes>=0.45.0"],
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

  // Clean up deprecated legacy inpaint weight folders automatically on startup to reclaim disk space!
  for (const legacyId of ["flux1-fill-dev-fp8", "dnd-battlemaps-sdxl", "qwen-image-edit-fp8"]) {
    const legacyDir = path.join(weightsDir, legacyId);
    if (existsSync(legacyDir)) {
      void rm(legacyDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  // Clean up any partial oversized Lightricks/LTX-Video archive downloads (which had 200+ GB of root .safetensors)
  const ltxDir = path.join(weightsDir, "ltx-video-distilled");
  if (existsSync(ltxDir) && !existsSync(path.join(ltxDir, "ready.json"))) {
    void readdir(ltxDir).then(async (entries) => {
      const hasLegacyArchiveBlobs = entries.some(n => /^ltxv-.*\.safetensors(?:\.incomplete)?$/i.test(n) || /^ltx-video-.*\.safetensors(?:\.incomplete)?$/i.test(n));
      if (hasLegacyArchiveBlobs) {
        await rm(ltxDir, { recursive: true, force: true }).catch(() => {});
      }
    }).catch(() => {});
  }

  let activeChild = null;
  let cancelled = false;
  let activeInpaintChild = null;
  let inpaintCancelled = false;
  let activeAnimateChild = null;
  let animateCancelled = false;
  // Grace period after AI downloads/edits so Windows Defender / Wi-Fi settle never triggers camera self-heal
  const AI_BUSY_COOLDOWN_MS = 45_000;
  let lastAiActivityAt = 0;
  const touchAiActivity = () => { lastAiActivityAt = Date.now(); };
  // Persistent warm inpaint worker (keeps quantized model resident in VRAM across edits!)
  const WARM_WORKER_IDLE_MS = 8 * 60 * 1000;
  let warmWorker = null; // { child, rl, readyPromise, onMessage, stderrTail }
  let warmIdleTimer = null;
  const checkedVenvPkgs = new Set();
  const QWEN_2511_LIGHTNING_REPO = "lightx2v/Qwen-Image-Edit-2511-Lightning";
  const QWEN_2511_LIGHTNING_FILENAMES = {
    fast: "Qwen-Image-Edit-2511-Lightning-8steps-V1.0-bf16.safetensors",
    turbo: "Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors",
  };
  const state = {
    installing: false,
    targetModelId: null,
    step: 1, // 1 = Review/Prepare, 2 = Installing, 3 = Done
    phase: "",
    stage: "",
    detail: "",
    progress: 0,
    downloadedBytes: 0,
    totalBytes: 0,
    speedBps: 0,
    etaSec: null,
    currentFile: "",
    filesDone: 0,
    filesTotal: 0,
    error: null,
    finishedAt: null,
  };
  const inpaintJob = {
    running: false,
    mode: "inpaint", // "inpaint" | "generate"
    jobId: null,
    mapId: null,
    modelId: null,
    prompt: "",
    progress: 0,
    stage: "",
    etaSec: null,
    error: null,
    resultItem: null,
    versions: null,
    finishedAt: null,
  };
  const animateJob = {
    running: false,
    jobId: null,
    mapId: null,
    modelId: null,
    prompt: "",
    progress: 0,
    stage: "",
    etaSec: null,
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
      const cat = findCatalogModel(modelId);
      if (existsSync(mp)) {
        try {
          const meta = JSON.parse(readFileSync(mp, "utf8"));
          out[modelId] = {
            installed: true,
            installedAt: meta.installedAt || null,
            hfRepoId: repo.hfRepoId,
            gated: repo.gated,
            estBytes: repo.estBytes,
            diskGb: cat?.diskGb || null,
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
        estBytes: repo.estBytes,
        diskGb: cat?.diskGb || null,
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
      // Always run heavy pip / Python downloaders below normal OS priority so Node.js,
      // SSR streaming and Pi camera ingestion NEVER starve or stutter!
      lowerChildPriority(child);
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

    // Pre-flight free disk space check: never fill up the user's drive to 0 bytes!
    try {
      mkdirSync(baseDir, { recursive: true });
      const fsInfo = statfsSync(baseDir);
      const freeBytes = Number(fsInfo?.bavail || 0) * Number(fsInfo?.bsize || 0);
      const bufferBytes = 2 * 1024 ** 3;
      const existingDir = path.join(weightsDir, cleanId);
      const existingBytes = existsSync(existingDir) ? await computeDirSizeAsync(existingDir, 5000) : 0;
      const remainingNeeded = Math.max(0, (repo.estBytes || 0) - existingBytes) + bufferBytes;
      if (freeBytes > 0 && freeBytes < remainingNeeded) {
        return {
          ok: false,
          statusCode: 507,
          error: `Not enough free disk space: needs ~${formatBytesHuman(remainingNeeded)} free, but only ${formatBytesHuman(freeBytes)} is available on this drive. Remove an unused model or free up disk space first.`,
        };
      }
    } catch {
      /* best effort across filesystems */
    }

    cancelled = false;
    state.installing = true;
    state.targetModelId = cleanId;
    state.step = 2;
    state.phase = "venv";
    state.stage = "Preparing automatic setup…";
    state.detail = "Creating isolated AI environment…";
    state.progress = 4;
    state.downloadedBytes = 0;
    state.totalBytes = repo.estBytes;
    state.speedBps = 0;
    state.etaSec = null;
    state.currentFile = "";
    state.filesDone = 0;
    state.filesTotal = 0;
    state.error = null;
    state.finishedAt = null;

    // Run full install pipeline asynchronously at BELOW_NORMAL OS priority so HTTP, SSR & camera stay rock-solid
    void (async () => {
      let diskMonitorTimer = null;
      const stopDiskMonitor = () => {
        if (diskMonitorTimer) {
          clearInterval(diskMonitorTimer);
          diskMonitorTimer = null;
        }
      };
      try {
        mkdirSync(baseDir, { recursive: true });
        mkdirSync(weightsDir, { recursive: true });

        // Phase 1: Isolated Python venv
        state.step = 2;
        state.phase = "venv";
        if (!existsSync(venvPython)) {
          const hostPy = findHostPython(rootDir, platform);
          state.stage = "Preparing AI engine…";
          state.detail = "Setting up isolated environment (takes ~15s)…";
          state.progress = 8;
          await runCommand(hostPy, ["-m", "venv", venvDir]);
        }
        state.progress = 14;

        // Helper for live pip telemetry (parses Collecting/Downloading/Installing + monitors pip cache & venv growth!)
        const pipCacheDir = path.join(baseDir, "pip-cache");
        mkdirSync(pipCacheDir, { recursive: true });
        const runPipWithTelemetry = async ({ phaseName, stagePrefix, pipArgs, startPct, endPct, estBytes }) => {
          state.phase = phaseName;
          state.stage = `${stagePrefix}…`;
          state.detail = "Resolving packages…";
          state.speedBps = 0;
          state.etaSec = null;
          state.currentFile = "";

          const baseVenvBytes = await computeDirSizeAsync(venvDir);
          const baseCacheBytes = await computeDirSizeAsync(pipCacheDir);
          const baselineBytes = baseVenvBytes + baseCacheBytes;
          const samples = [{ t: Date.now(), b: baselineBytes }];
          let curPkgLabel = "";
          let curPkgTotalBytes = 0;
          let isUnpacking = false;
          let samplingBusy = false;

          stopDiskMonitor();
          diskMonitorTimer = setInterval(async () => {
            if (samplingBusy || cancelled) return;
            samplingBusy = true;
            try {
              const curTotal = (await computeDirSizeAsync(venvDir)) + (await computeDirSizeAsync(pipCacheDir));
              const added = Math.max(0, curTotal - baselineBytes);
              const nowMs = Date.now();
              samples.push({ t: nowMs, b: curTotal });
              while (samples.length > 1 && nowMs - samples[0].t > 5000) samples.shift();
              const dtSec = Math.max(0.5, (nowMs - samples[0].t) / 1000);
              const speed = Math.max(0, (curTotal - samples[0].b) / dtSec);
              state.speedBps = Math.round(speed);
              state.downloadedBytes = added;
              state.totalBytes = Math.max(estBytes, added);

              const frac = Math.min(0.95, added / Math.max(1, estBytes));
              const nextPct = Math.round(startPct + frac * (endPct - startPct));
              if (nextPct > state.progress) state.progress = Math.min(endPct - 1, nextPct);

              const remBytes = Math.max(0, estBytes - added);
              state.etaSec = speed > 20_000 && remBytes > 0 ? Math.round(remBytes / speed) : null;

              const parts = [];
              if (added > 1024 * 1024) parts.push(`${formatBytesHuman(added)} / ~${formatBytesHuman(estBytes)}`);
              const spdTxt = formatSpeedHuman(speed);
              if (spdTxt) parts.push(spdTxt);
              const etaTxt = formatEtaHuman(state.etaSec);
              if (etaTxt && !isUnpacking) parts.push(etaTxt);
              if (curPkgLabel) parts.push(curPkgLabel);
              if (parts.length) state.detail = parts.join(" · ");
            } catch {} finally {
              samplingBusy = false;
            }
          }, 1500);

          try {
            await runCommand(venvPython, ["-m", "pip", "install", "--upgrade", "--progress-bar", "off", ...pipArgs], {
              env: pipEnv,
              onLine: (line) => {
                const trimmed = String(line || "").trim();
                if (!trimmed) return;
                const dlMatch = /^Downloading\s+([^\s]+)(?:\s+\(([\d.]+)\s*([kmg]?i?b)\))?/i.exec(trimmed);
                if (dlMatch) {
                  isUnpacking = false;
                  const rawFile = path.posix.basename(dlMatch[1]);
                  const shortFile = rawFile.split("-")[0] || rawFile;
                  curPkgTotalBytes = dlMatch[2] ? parseSizeToBytes(dlMatch[2], dlMatch[3]) : 0;
                  curPkgLabel = curPkgTotalBytes > 0 ? `${shortFile} (${formatBytesHuman(curPkgTotalBytes)})` : shortFile;
                  state.currentFile = rawFile;
                  state.stage = `${stagePrefix} — downloading ${shortFile}…`;
                  if (state.progress < startPct + 2) state.progress = startPct + 2;
                  return;
                }
                const colMatch = /^Collecting\s+([a-zA-Z0-9._-]+)/i.exec(trimmed);
                if (colMatch) {
                  isUnpacking = false;
                  curPkgLabel = colMatch[1];
                  state.currentFile = colMatch[1];
                  state.detail = `Checking ${colMatch[1]}…`;
                  return;
                }
                if (/^Installing collected packages:/i.test(trimmed)) {
                  isUnpacking = true;
                  state.stage = `${stagePrefix} — unpacking & installing…`;
                  state.progress = Math.max(state.progress, endPct - 3);
                  const pkgPreview = trimmed.replace(/^Installing collected packages:\s*/i, "").split(",").slice(0, 4).join(", ");
                  state.detail = `Installing ${pkgPreview}…`;
                }
              },
            });
          } finally {
            stopDiskMonitor();
          }
          state.progress = endPct;
        };

        const pipEnv = {
          ...process.env,
          PYTHONUNBUFFERED: "1",
          PIP_CACHE_DIR: pipCacheDir,
          PIP_DISABLE_PIP_VERSION_CHECK: "1",
          HF_HUB_DISABLE_SYMLINKS_WARNING: "1",
          ...(hfToken?.trim() ? { HF_TOKEN: hfToken.trim() } : {}),
        };
        const torchArgs = torchInstallArgsForBackend(hw.backend, platform);
        const estTorchBytes = hw.backend === "cuda" ? Math.round(2.8 * 1024 ** 3) : Math.round(0.9 * 1024 ** 3);
        await runPipWithTelemetry({
          phaseName: "torch",
          stagePrefix: "Installing graphics acceleration",
          pipArgs: torchArgs,
          startPct: 14,
          endPct: 38,
          estBytes: estTorchBytes,
        });

        await runPipWithTelemetry({
          phaseName: "packages",
          stagePrefix: "Installing AI components",
          pipArgs: repo.extraPipPkgs,
          startPct: 38,
          endPct: 48,
          estBytes: Math.round(0.45 * 1024 ** 3),
        });

        // On Windows, bitsandbytes 4-bit / transformers 5.x (used by Qwen-Image-Edit 2511 & NF4)
        // expects the `triton` module, provided on PyPI by `triton-windows` matched to PyTorch's minor version.
        if (isWin && (cleanId === "qwen-image-edit-2511" || cleanId === "flux2-klein-4b" || cleanId === "flux2-klein-9b") && !cancelled) {
          try {
            const tritonPy = [
              "import importlib.util, subprocess, sys, torch",
              "if importlib.util.find_spec('triton') is None:",
              "    ver = tuple(int(x) for x in torch.__version__.split('+')[0].split('.')[:2])",
              "    spec = 'triton-windows>=3.2.0,<3.3.0' if ver < (2, 7) else ('triton-windows>=3.3.0,<3.4.0' if ver < (2, 8) else 'triton-windows')",
              "    subprocess.check_call([sys.executable, '-m', 'pip', 'install', '--progress-bar', 'off', spec])",
            ].join("\n");
            state.stage = "Installing Windows GPU kernel support (triton-windows)…";
            state.detail = "One-time setup (~40 MB)";
            await runCommand(venvPython, ["-c", tritonPy], { env: pipEnv });
          } catch {
            /* non-fatal: lazy check in ensureInpaintAccelerationReady retries if needed */
          }
        }

        // Phase 3: Download AI Model Weights with live speed (MB/s), ETA, file count & active filename
        state.phase = "weights";
        state.stage = "Connecting to model server…";
        state.detail = "Checking files & resuming any partial download…";
        state.progress = 50;
        state.speedBps = 0;
        state.etaSec = null;
        state.downloadedBytes = 0;
        state.totalBytes = repo.estBytes;
        const targetDir = path.join(weightsDir, cleanId);
        mkdirSync(targetDir, { recursive: true });

        const dlPyScript = `
import collections, fnmatch, json, os, sys, threading, time
from huggingface_hub import HfApi, snapshot_download

repo_id = sys.argv[1]
local_dir = sys.argv[2]
ignore_patterns = json.loads(sys.argv[3]) if len(sys.argv) > 3 and sys.argv[3] else []
token = os.environ.get("HF_TOKEN") or None

def is_ignored(rfn):
    return any(fnmatch.fnmatch(rfn, pat) for pat in ignore_patterns)

api = HfApi(token=token)
info = api.model_info(repo_id=repo_id, files_metadata=True)
siblings = [s for s in (info.siblings or []) if not is_ignored(getattr(s, "rfilename", "") or "")]
total_bytes = sum((getattr(s, "size", 0) or 0) for s in siblings)
files_total = len([s for s in siblings if (getattr(s, "size", 0) or 0) > 0])
print(json.dumps({"event": "meta", "totalBytes": total_bytes, "filesTotal": files_total}), flush=True)

stop_evt = threading.Event()
samples = collections.deque()

def scan_dir(p):
    tot = 0
    done_files = 0
    newest_name = ""
    newest_mtime = 0.0
    for root, dirs, files in os.walk(p):
        for fn in files:
            if fn.endswith(".lock"):
                continue
            fp = os.path.join(root, fn)
            try:
                st = os.stat(fp)
            except OSError:
                continue
            sz = st.st_size
            tot += sz
            is_temp = fn.endswith(".incomplete") or ".cache" in root.replace("\\\\", "/").split("/")
            if not is_temp and sz > 0:
                done_files += 1
            if st.st_mtime >= newest_mtime and (fn.endswith(".incomplete") or sz >= 512 * 1024):
                newest_mtime = st.st_mtime
                clean_fn = fn[:-11] if fn.endswith(".incomplete") else fn
                newest_name = clean_fn
    return tot, done_files, newest_name

def monitor():
    while not stop_evt.is_set():
        now = time.monotonic()
        cur, done_f, active_fn = scan_dir(local_dir)
        samples.append((now, cur))
        while len(samples) > 1 and (now - samples[0][0]) > 4.5:
            samples.popleft()
        dt = max(0.5, now - samples[0][0])
        speed = max(0.0, (cur - samples[0][1]) / dt)
        eta = int((total_bytes - cur) / speed) if (speed > 10_000 and total_bytes > cur) else None
        print(json.dumps({
            "event": "progress",
            "downloadedBytes": cur,
            "totalBytes": total_bytes,
            "speedBps": int(speed),
            "etaSec": eta,
            "filesDone": min(done_f, files_total) if files_total else done_f,
            "filesTotal": files_total,
            "currentFile": active_fn,
        }), flush=True)
        stop_evt.wait(0.9)

t = threading.Thread(target=monitor, daemon=True)
t.start()
try:
    # max_workers=2 keeps downloads fast while leaving LAN/Wi-Fi headroom for Pi camera & WebRTC stream!
    dl_kwargs = dict(repo_id=repo_id, local_dir=local_dir, token=token, max_workers=2)
    if ignore_patterns:
        dl_kwargs["ignore_patterns"] = ignore_patterns
    snapshot_download(**dl_kwargs)
finally:
    stop_evt.set()
    t.join(timeout=1.5)
final_bytes, final_done, _ = scan_dir(local_dir)
print(json.dumps({
    "event": "done",
    "downloadedBytes": final_bytes,
    "totalBytes": max(total_bytes, final_bytes),
    "filesDone": files_total or final_done,
    "filesTotal": files_total or final_done,
}), flush=True)
`;
        const ignoreJson = JSON.stringify(Array.isArray(repo.ignorePatterns) ? repo.ignorePatterns : []);
        await runCommand(venvPython, ["-c", dlPyScript, repo.hfRepoId, targetDir, ignoreJson], {
          env: pipEnv,
          onLine: (line) => {
            try {
              const msg = JSON.parse(line);
              if (msg.totalBytes > 0) state.totalBytes = msg.totalBytes;
              if (msg.filesTotal > 0) state.filesTotal = msg.filesTotal;
              if (msg.event === "progress" || msg.event === "done") {
                state.downloadedBytes = msg.downloadedBytes || 0;
                state.speedBps = Number(msg.speedBps) || 0;
                state.etaSec = Number.isFinite(Number(msg.etaSec)) ? Number(msg.etaSec) : null;
                state.filesDone = Number(msg.filesDone) || 0;
                if (typeof msg.currentFile === "string") state.currentFile = msg.currentFile;
                const frac = state.totalBytes > 0 ? Math.min(1, state.downloadedBytes / state.totalBytes) : 0;
                state.progress = Math.max(50, Math.min(97, Math.round(50 + frac * 47)));
                state.stage = state.totalBytes > 0
                  ? `Downloading AI model (${formatBytesHuman(state.downloadedBytes)} / ${formatBytesHuman(state.totalBytes)})`
                  : `Downloading AI model (${formatBytesHuman(state.downloadedBytes)})`;
                const parts = [];
                const spdTxt = formatSpeedHuman(state.speedBps);
                if (spdTxt) parts.push(spdTxt);
                if (state.filesTotal > 0) parts.push(`${state.filesDone}/${state.filesTotal} files`);
                if (state.currentFile) parts.push(state.currentFile.slice(0, 42));
                state.detail = parts.join(" · ");
              }
            } catch {}
          },
        });

        // For Qwen-Image-Edit 2511, also pre-fetch the 8-step Lightning LoRA (~850 MB) for ~5x faster edits!
        if (cleanId === "qwen-image-edit-2511" && !cancelled) {
          state.phase = "lora";
          state.stage = "Downloading 8-step Lightning speed adapter…";
          state.detail = `${QWEN_2511_LIGHTNING_FILENAMES.fast} (~850 MB)`;
          state.progress = 95;
          try {
            const loraDir = path.join(targetDir, "lora");
            mkdirSync(loraDir, { recursive: true });
            const loraPy = "import sys; from huggingface_hub import hf_hub_download; hf_hub_download(repo_id=sys.argv[1], filename=sys.argv[2], local_dir=sys.argv[3])";
            await runCommand(venvPython, ["-c", loraPy, QWEN_2511_LIGHTNING_REPO, QWEN_2511_LIGHTNING_FILENAMES.fast, loraDir], { env: pipEnv });
          } catch {
            /* non-fatal: worker falls back gracefully if offline */
          }
        }

        state.phase = "verify";
        state.stage = "Finishing up…";
        state.detail = "Saving installation info…";
        state.speedBps = 0;
        state.etaSec = null;
        state.progress = 98;
        writeFileSync(markerPathFor(cleanId), JSON.stringify({
          modelId: cleanId,
          hfRepoId: repo.hfRepoId,
          backend: hw.backend,
          gpuName: hw.gpuName,
          installedAt: new Date().toISOString(),
        }, null, 2));

        state.phase = "done";
        state.step = 3;
        state.progress = 100;
        state.stage = "Ready to use!";
        state.detail = "";
        state.finishedAt = new Date().toISOString();
      } catch (err) {
        const msg = err?.message || "Local AI model installation failed.";
        state.error = msg;
        state.stage = cancelled ? "Installation cancelled." : "Installation failed.";
        state.detail = "";
        // If download ran out of disk space, immediately reclaim partial files so the host drive never stays choked at 0 bytes!
        if (/not enough space|enospc|os error 112|no space left/i.test(msg)) {
          const partialDir = path.join(weightsDir, cleanId);
          if (existsSync(partialDir) && !existsSync(markerPathFor(cleanId))) {
            try { rmSync(partialDir, { recursive: true, force: true }); } catch {}
          }
          state.error = "Not enough free disk space on this drive — partial download files were automatically cleaned up.";
        }
      } finally {
        stopDiskMonitor();
        touchAiActivity();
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

  function stopWarmWorker({ graceful = true } = {}) {
    if (warmIdleTimer) {
      clearTimeout(warmIdleTimer);
      warmIdleTimer = null;
    }
    const w = warmWorker;
    warmWorker = null;
    if (!w) return;
    w.onMessage = null;
    try {
      if (graceful && w.child && !w.child.killed && w.child.stdin?.writable) {
        w.child.stdin.write(`${JSON.stringify({ cmd: "quit" })}\n`);
      }
    } catch {}
    try {
      if (w.child && !w.child.killed) {
        if (!graceful) w.child.kill("SIGTERM");
        else setTimeout(() => { try { if (!w.child.killed) w.child.kill("SIGTERM"); } catch {} }, 1500).unref();
      }
    } catch {}
  }

  function scheduleWarmWorkerIdleUnload() {
    if (warmIdleTimer) clearTimeout(warmIdleTimer);
    warmIdleTimer = setTimeout(() => {
      if (!inpaintJob.running) {
        stopWarmWorker({ graceful: true });
      }
    }, WARM_WORKER_IDLE_MS);
    warmIdleTimer.unref?.();
  }

  process.once("exit", () => stopWarmWorker({ graceful: false }));

  function removeModel(modelId) {
    const cleanId = String(modelId || "").trim();
    if (!LOCAL_MODEL_REPOS[cleanId]) {
      return { ok: false, statusCode: 400, error: `Unknown local AI model: ${cleanId}` };
    }
    if (state.installing && state.targetModelId === cleanId) {
      return { ok: false, statusCode: 409, error: "Cancel the running download before removing this model." };
    }
    stopWarmWorker({ graceful: false });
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
    stopWarmWorker({ graceful: false });
    inpaintJob.running = false;
    inpaintJob.etaSec = null;
    inpaintJob.stage = "Cancelled.";
    return { ok: true, job: getInpaintJobStatus() };
  }

  function runHelperSubprocess(cmd, args, { env = process.env } = {}) {
    return new Promise((resolve, reject) => {
      if (inpaintCancelled) {
        reject(new Error("AI edit cancelled."));
        return;
      }
      const child = spawn(cmd, args, {
        cwd: rootDir,
        env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      lowerChildPriority(child);
      activeInpaintChild = child;
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => { stdout = (stdout + c.toString("utf8")).slice(-2000); });
      child.stderr.on("data", (c) => { stderr = (stderr + c.toString("utf8")).slice(-2000); });
      child.once("error", (err) => {
        if (activeInpaintChild === child) activeInpaintChild = null;
        reject(err);
      });
      child.once("exit", (code) => {
        if (activeInpaintChild === child) activeInpaintChild = null;
        if (inpaintCancelled) reject(new Error("AI edit cancelled."));
        else if (code === 0) resolve({ stdout, stderr });
        else reject(new Error(stderr.trim().split(/\r?\n/).slice(-2).join(" · ") || `Subprocess exited (${code})`));
      });
    });
  }

  async function ensureInpaintAccelerationReady({ modelId, quantization, speedMode, modelDir }) {
    const pipCacheDir = path.join(baseDir, "pip-cache");
    mkdirSync(pipCacheDir, { recursive: true });
    const env = {
      ...process.env,
      PYTHONUNBUFFERED: "1",
      PIP_CACHE_DIR: pipCacheDir,
      PIP_DISABLE_PIP_VERSION_CHECK: "1",
      HF_HUB_DISABLE_SYMLINKS_WARNING: "1",
    };

    const isQwen2511 = modelId === "qwen-image-edit-2511";
    const isFlux2Klein = modelId === "flux2-klein-4b" || modelId === "flux2-klein-9b";
    const wantsBnb = isQwen2511 || (isFlux2Klein && quantization !== "bf16");
    const wantsLightning = isQwen2511 && (speedMode === "fast" || speedMode === "turbo");
    const wantsTorchao = isFlux2Klein && quantization === "fp8";

    const neededImports = [];
    if (wantsBnb && !checkedVenvPkgs.has("bitsandbytes")) neededImports.push(["bitsandbytes", "bitsandbytes>=0.45.0"]);
    if (wantsLightning && !checkedVenvPkgs.has("peft")) neededImports.push(["peft", "peft>=0.14.0"]);

    // Verify diffusers supports QwenImageEditPlusPipeline & Flux2KleinPipeline (diffusers >= 0.37.0)
    if (!checkedVenvPkgs.has("diffusers_sota")) {
      try {
        const probePipe = [
          "import diffusers, json",
          "ok = hasattr(diffusers, 'QwenImageEditPlusPipeline') and hasattr(diffusers, 'Flux2KleinPipeline')",
          "print(json.dumps({'ok': ok}))",
        ].join("\n");
        const { stdout } = await runHelperSubprocess(venvPython, ["-c", probePipe], { env });
        const info = JSON.parse(stdout.trim() || "{}");
        if (!info.ok) {
          inpaintJob.progress = 7;
          inpaintJob.stage = "Updating AI engine for 2026 models (one-time, ~20s)…";
          await runHelperSubprocess(
            venvPython,
            ["-m", "pip", "install", "--upgrade", "--progress-bar", "off", "diffusers>=0.37.0", "transformers>=4.51.0"],
            { env },
          );
          stopWarmWorker({ graceful: true });
        }
        checkedVenvPkgs.add("diffusers_sota");
      } catch {
        checkedVenvPkgs.add("diffusers_sota");
      }
    }

    if (neededImports.length) {
      try {
        const probeCode = `import importlib.util, json; mods=${JSON.stringify(neededImports.map(x => x[0]))}; print(json.dumps({m: bool(importlib.util.find_spec(m)) for m in mods}))`;
        const { stdout } = await runHelperSubprocess(venvPython, ["-c", probeCode], { env });
        const found = JSON.parse(stdout.trim() || "{}");
        const toInstall = [];
        for (const [mod, spec] of neededImports) {
          if (found[mod]) checkedVenvPkgs.add(mod);
          else toInstall.push(spec);
        }
        if (toInstall.length) {
          inpaintJob.progress = 7;
          inpaintJob.stage = "Installing GPU quantization speedup (one-time, ~20s)…";
          await runHelperSubprocess(venvPython, ["-m", "pip", "install", "--progress-bar", "off", ...toInstall], { env });
          for (const [mod] of neededImports) checkedVenvPkgs.add(mod);
          // Restart warm worker if it was started before these packages existed
          stopWarmWorker({ graceful: true });
        }
      } catch {
        /* non-fatal: worker falls back cleanly if offline or unsupported platform */
      }
    }

    // On Windows, bitsandbytes 4-bit / transformers 5.x requires `triton` (provided by `triton-windows`)
    if (isWin && wantsBnb && !checkedVenvPkgs.has("triton_windows")) {
      try {
        const probeCode = [
          "import importlib.util, json, torch",
          "ver = tuple(int(x) for x in torch.__version__.split('+')[0].split('.')[:2])",
          "has_triton = bool(importlib.util.find_spec('triton'))",
          "print(json.dumps({'ver': list(ver), 'hasTriton': has_triton}))",
        ].join("\n");
        const { stdout } = await runHelperSubprocess(venvPython, ["-c", probeCode], { env });
        const info = JSON.parse(stdout.trim() || "{}");
        if (!info.hasTriton) {
          const ver = Array.isArray(info.ver) ? info.ver : [2, 6];
          const tritonSpec = (ver[0] < 2 || (ver[0] === 2 && ver[1] < 7))
            ? "triton-windows>=3.2.0,<3.3.0"
            : ((ver[0] === 2 && ver[1] < 8) ? "triton-windows>=3.3.0,<3.4.0" : "triton-windows");
          inpaintJob.progress = 8;
          inpaintJob.stage = "Installing Windows GPU kernel support (triton-windows, one-time)…";
          await runHelperSubprocess(
            venvPython,
            ["-m", "pip", "install", "--progress-bar", "off", tritonSpec],
            { env },
          );
          stopWarmWorker({ graceful: true });
        }
        checkedVenvPkgs.add("triton_windows");
      } catch {
        /* retry next run if transient network issue */
      }
    }

    // Always verify any already-installed torchao is compatible with installed PyTorch
    // (PyTorch <=2.6 lacks torch.utils._pytree.register_constant needed by torchao >=0.10)
    if (!checkedVenvPkgs.has("torchao_health") || (wantsTorchao && !checkedVenvPkgs.has("torchao"))) {
      try {
        const probeCode = [
          "import importlib.util, json, torch",
          "ver = tuple(int(x) for x in torch.__version__.split('+')[0].split('.')[:2])",
          "has_spec = bool(importlib.util.find_spec('torchao'))",
          "ok = False",
          "if has_spec:",
          "    try:",
          "        import torchao; ok = True",
          "    except Exception:",
          "        ok = False",
          "print(json.dumps({'ver': list(ver), 'hasSpec': has_spec, 'ok': ok}))",
        ].join("\n");
        const { stdout } = await runHelperSubprocess(venvPython, ["-c", probeCode], { env });
        const info = JSON.parse(stdout.trim() || "{}");
        const ver = Array.isArray(info.ver) ? info.ver : [2, 6];
        const isPre27 = ver[0] < 2 || (ver[0] === 2 && ver[1] < 7);
        const compatibleSpec = isPre27 ? "torchao>=0.8.0,<0.10.0" : "torchao";

        if (info.hasSpec && !info.ok) {
          inpaintJob.progress = 8;
          inpaintJob.stage = "Fixing PyTorch/torchao compatibility (one-time)…";
          if (wantsTorchao) {
            try {
              await runHelperSubprocess(
                venvPython,
                ["-m", "pip", "install", "--force-reinstall", "--no-deps", "--progress-bar", "off", compatibleSpec],
                { env },
              );
            } catch {
              await runHelperSubprocess(venvPython, ["-m", "pip", "uninstall", "-y", "torchao"], { env }).catch(() => {});
            }
          } else {
            await runHelperSubprocess(venvPython, ["-m", "pip", "uninstall", "-y", "torchao"], { env }).catch(() => {});
          }
          stopWarmWorker({ graceful: true });
        } else if (wantsTorchao && !info.hasSpec) {
          inpaintJob.progress = 8;
          inpaintJob.stage = "Installing FP8 Tensor Core engine (one-time)…";
          await runHelperSubprocess(
            venvPython,
            ["-m", "pip", "install", "--progress-bar", "off", compatibleSpec],
            { env },
          );
          stopWarmWorker({ graceful: true });
        }
        checkedVenvPkgs.add("torchao_health");
        if (wantsTorchao) checkedVenvPkgs.add("torchao");
      } catch {
        checkedVenvPkgs.add("torchao_health");
        if (wantsTorchao) checkedVenvPkgs.add("torchao");
      }
    }

    if (wantsLightning) {
      const loraFile = QWEN_2511_LIGHTNING_FILENAMES[speedMode];
      const loraDir = path.join(modelDir, "lora");
      const loraPath = path.join(loraDir, loraFile);
      if (!existsSync(loraPath)) {
        try {
          mkdirSync(loraDir, { recursive: true });
          inpaintJob.progress = 9;
          inpaintJob.stage = `Downloading ${speedMode === "turbo" ? "4-step" : "8-step"} Lightning speed adapter (~850 MB, one-time)…`;
          const dlCode = "import sys; from huggingface_hub import hf_hub_download; hf_hub_download(repo_id=sys.argv[1], filename=sys.argv[2], local_dir=sys.argv[3])";
          await runHelperSubprocess(venvPython, ["-c", dlCode, QWEN_2511_LIGHTNING_REPO, loraFile, loraDir], { env });
        } catch {
          /* non-fatal: worker falls back to standard steps if offline */
        }
      }
    }
  }

  function ensureWarmWorker(workerScript) {
    if (warmWorker && warmWorker.child && !warmWorker.child.killed && warmWorker.child.exitCode === null) {
      return warmWorker.readyPromise.then(() => warmWorker);
    }
    stopWarmWorker({ graceful: false });

    const child = spawn(venvPython, [workerScript, "--serve"], {
      cwd: rootDir,
      env: {
        ...process.env,
        PYTHONUNBUFFERED: "1",
        ...(isWin ? { TORCHINDUCTOR_BUNDLE_TRITON_INTO_FX_GRAPH_CACHE: "0" } : {}),
      },
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    lowerChildPriority(child);
    const rl = readline.createInterface({ input: child.stdout });
    const entry = {
      child,
      rl,
      stderrTail: "",
      onMessage: null,
      readyPromise: null,
    };

    entry.readyPromise = new Promise((resolve, reject) => {
      let settled = false;
      const failReady = (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };
      rl.on("line", (line) => {
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        if (!settled && msg.event === "ready") {
          settled = true;
          resolve(entry);
          return;
        }
        if (typeof entry.onMessage === "function") {
          entry.onMessage(msg);
        }
      });
      child.stderr.on("data", (chunk) => {
        entry.stderrTail = (entry.stderrTail + chunk.toString("utf8")).slice(-2000);
      });
      child.once("error", (err) => {
        if (warmWorker === entry) warmWorker = null;
        failReady(err);
        if (typeof entry.onMessage === "function") {
          entry.onMessage({ event: "crash", error: err?.message || "AI worker error" });
        }
      });
      child.once("exit", (code) => {
        if (warmWorker === entry) warmWorker = null;
        const tail = entry.stderrTail.trim().split(/\r?\n/).slice(-2).join(" · ");
        const errMsg = tail || `Inpaint worker exited (${code})`;
        failReady(new Error(errMsg));
        if (typeof entry.onMessage === "function") {
          entry.onMessage({ event: "crash", error: errMsg });
        }
      });
    });

    warmWorker = entry;
    return entry.readyPromise;
  }

  function startInpaintJob({
    modelId = null,
    mapId,
    imagePath,
    maskBuffer,
    prompt,
    systemPrompt = "",
    negativePrompt = "",
    quantization = "auto",
    speedMode = "fast",
    strength = 0.88,
    steps = 0,
    seed = -1,
    onComplete = null,
  } = {}) {
    if (inpaintJob.running) {
      return { ok: false, statusCode: 409, error: "An AI map edit is already running. Please wait or cancel it first." };
    }
    const installed = readInstalledMap();
    const inpaintIds = ["flux2-klein-9b", "flux2-klein-4b", "qwen-image-edit-2511"];
    const resolvedModelId = (modelId && installed[modelId]?.installed)
      ? modelId
      : (inpaintIds.find(id => installed[id]?.installed) || modelId || "flux2-klein-4b");

    if (!installed[resolvedModelId]?.installed || !existsSync(venvPython)) {
      return {
        ok: false,
        statusCode: 409,
        needsSetup: true,
        modelId: resolvedModelId,
        error: "Battlemap AI Editor is not installed yet. Open Settings → AI and click 'Install model' on a model card.",
      };
    }

    const workerScript = path.resolve(ADDON_SCRIPTS_DIR, "ai_inpaint_worker.py");
    if (!existsSync(workerScript)) {
      return { ok: false, statusCode: 500, error: "AI inpaint worker script is missing." };
    }

    const cleanQuant = ["auto", "nf4", "fp8", "bf16"].includes(String(quantization || "").toLowerCase())
      ? String(quantization).toLowerCase()
      : "auto";
    const cleanSpeed = ["fast", "turbo", "quality"].includes(String(speedMode || "").toLowerCase())
      ? String(speedMode).toLowerCase()
      : "fast";

    const jobId = `inpaint-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
    mkdirSync(jobsDir, { recursive: true });
    const maskPath = path.join(jobsDir, `${jobId}-mask.png`);
    const outputPath = path.join(jobsDir, `${jobId}-out.png`);
    writeFileSync(maskPath, maskBuffer);

    inpaintCancelled = false;
    if (warmIdleTimer) {
      clearTimeout(warmIdleTimer);
      warmIdleTimer = null;
    }
    Object.assign(inpaintJob, {
      running: true,
      mode: "inpaint",
      jobId,
      mapId,
      modelId: resolvedModelId,
      quantization: cleanQuant,
      speedMode: cleanSpeed,
      prompt: String(prompt || "").trim(),
      progress: 5,
      stage: "Starting local AI editor…",
      etaSec: null,
      error: null,
      resultItem: null,
      versions: null,
      finishedAt: null,
    });

    void (async () => {
      try {
        const modelDir = path.join(weightsDir, resolvedModelId);
        await ensureInpaintAccelerationReady({
          modelId: resolvedModelId,
          quantization: cleanQuant,
          speedMode: cleanSpeed,
          modelDir,
        });
        if (inpaintCancelled) throw new Error("AI edit cancelled.");

        const worker = await ensureWarmWorker(workerScript);
        activeInpaintChild = worker.child;

        await new Promise((resolve, reject) => {
          worker.onMessage = (msg) => {
            if (msg.event === "crash") {
              worker.onMessage = null;
              reject(new Error(inpaintCancelled ? "AI edit cancelled." : (msg.error || "AI worker stopped unexpectedly.")));
              return;
            }
            if (msg.jobId && msg.jobId !== jobId) return;
            if (msg.event === "progress") {
              if (typeof msg.pct === "number") inpaintJob.progress = Math.max(0, Math.min(99, Math.round(msg.pct)));
              if (typeof msg.stage === "string" && msg.stage) inpaintJob.stage = msg.stage;
              if ("etaSec" in msg) {
                const etaVal = Number(msg.etaSec);
                inpaintJob.etaSec = (msg.etaSec !== null && Number.isFinite(etaVal) && etaVal > 0) ? Math.round(etaVal) : null;
              }
            } else if (msg.event === "done") {
              worker.onMessage = null;
              inpaintJob.etaSec = null;
              if (typeof msg.stage === "string" && msg.stage) inpaintJob.stage = msg.stage;
              resolve(msg);
            } else if (msg.event === "error") {
              worker.onMessage = null;
              inpaintJob.etaSec = null;
              reject(new Error(msg.error || "AI edit failed."));
            }
          };

          try {
            worker.child.stdin.write(`${JSON.stringify({
              cmd: "inpaint",
              jobId,
              image: imagePath,
              mask: maskPath,
              prompt: String(prompt || "").trim(),
              systemPrompt: String(systemPrompt || "").trim().slice(0, 1800),
              negativePrompt: String(negativePrompt || "").trim().slice(0, 1200),
              modelId: resolvedModelId,
              modelDir,
              output: outputPath,
              quantization: cleanQuant,
              speedMode: cleanSpeed,
              strength: Number(strength) || 0.88,
              steps: Number(steps) || 0,
              seed: Number.isFinite(Number(seed)) ? Math.round(Number(seed)) : -1,
            })}\n`);
          } catch (writeErr) {
            worker.onMessage = null;
            reject(writeErr);
          }
        });

        const outBuf = readFileSync(outputPath);
        if (typeof onComplete === "function") {
          const saved = await onComplete(outBuf, resolvedModelId);
          inpaintJob.resultItem = saved?.item || null;
          inpaintJob.versions = saved?.versions || null;
        }
        inpaintJob.progress = 100;
        inpaintJob.finishedAt = new Date().toISOString();
        scheduleWarmWorkerIdleUnload();
      } catch (err) {
        inpaintJob.error = err?.message || "AI edit failed.";
        inpaintJob.stage = inpaintCancelled ? "Cancelled." : "Edit failed.";
      } finally {
        activeInpaintChild = null;
        touchAiActivity();
        inpaintJob.running = false;
        inpaintJob.etaSec = null;
        try { if (existsSync(maskPath)) rmSync(maskPath, { force: true }); } catch {}
        try { if (existsSync(outputPath)) rmSync(outputPath, { force: true }); } catch {}
      }
    })();

    return { ok: true, job: getInpaintJobStatus() };
  }

  function startGenerateJob({
    modelId = null,
    prompt,
    systemPrompt = "",
    negativePrompt = "",
    aspectRatio = "16:9",
    includeGrid = false,
    quantization = "auto",
    speedMode = "fast",
    steps = 0,
    seed = -1,
    onComplete = null,
  } = {}) {
    if (inpaintJob.running) {
      return { ok: false, statusCode: 409, error: "An AI battlemap job is already running. Please wait or cancel it first." };
    }
    const installed = readInstalledMap();
    const genIds = ["flux2-klein-9b", "flux2-klein-4b", "qwen-image-edit-2511"];
    const resolvedModelId = (modelId && installed[modelId]?.installed)
      ? modelId
      : (genIds.find(id => installed[id]?.installed) || modelId || "flux2-klein-4b");

    if (!installed[resolvedModelId]?.installed || !existsSync(venvPython)) {
      return {
        ok: false,
        statusCode: 409,
        needsSetup: true,
        modelId: resolvedModelId,
        error: "AI Battlemap Generator is not set up yet. Open Settings → AI to install a local model.",
      };
    }

    const workerScript = path.resolve(ADDON_SCRIPTS_DIR, "ai_inpaint_worker.py");
    if (!existsSync(workerScript)) {
      return { ok: false, statusCode: 500, error: "AI worker script is missing." };
    }

    const cleanQuant = ["auto", "nf4", "fp8", "bf16"].includes(String(quantization || "").toLowerCase())
      ? String(quantization).toLowerCase()
      : "auto";
    const cleanSpeed = ["fast", "turbo", "quality"].includes(String(speedMode || "").toLowerCase())
      ? String(speedMode).toLowerCase()
      : "fast";
    const cleanAspect = ["16:9", "4:3", "1:1", "3:4", "9:16"].includes(String(aspectRatio || "").trim())
      ? String(aspectRatio).trim()
      : "16:9";

    const jobId = `gen-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
    mkdirSync(jobsDir, { recursive: true });
    const outputPath = path.join(jobsDir, `${jobId}-out.png`);

    inpaintCancelled = false;
    if (warmIdleTimer) {
      clearTimeout(warmIdleTimer);
      warmIdleTimer = null;
    }
    Object.assign(inpaintJob, {
      running: true,
      mode: "generate",
      jobId,
      mapId: null,
      modelId: resolvedModelId,
      quantization: cleanQuant,
      speedMode: cleanSpeed,
      prompt: String(prompt || "").trim(),
      progress: 5,
      stage: "Starting local AI generator…",
      etaSec: null,
      error: null,
      resultItem: null,
      versions: null,
      finishedAt: null,
    });

    void (async () => {
      try {
        const modelDir = path.join(weightsDir, resolvedModelId);
        await ensureInpaintAccelerationReady({
          modelId: resolvedModelId,
          quantization: cleanQuant,
          speedMode: cleanSpeed,
          modelDir,
        });
        if (inpaintCancelled) throw new Error("AI generation cancelled.");

        const worker = await ensureWarmWorker(workerScript);
        activeInpaintChild = worker.child;

        await new Promise((resolve, reject) => {
          worker.onMessage = (msg) => {
            if (msg.event === "crash") {
              worker.onMessage = null;
              reject(new Error(inpaintCancelled ? "AI generation cancelled." : (msg.error || "AI worker stopped unexpectedly.")));
              return;
            }
            if (msg.jobId && msg.jobId !== jobId) return;
            if (msg.event === "progress") {
              if (typeof msg.pct === "number") inpaintJob.progress = Math.max(0, Math.min(99, Math.round(msg.pct)));
              if (typeof msg.stage === "string" && msg.stage) inpaintJob.stage = msg.stage;
              if ("etaSec" in msg) {
                const etaVal = Number(msg.etaSec);
                inpaintJob.etaSec = (msg.etaSec !== null && Number.isFinite(etaVal) && etaVal > 0) ? Math.round(etaVal) : null;
              }
            } else if (msg.event === "done") {
              worker.onMessage = null;
              inpaintJob.etaSec = null;
              if (typeof msg.stage === "string" && msg.stage) inpaintJob.stage = msg.stage;
              resolve(msg);
            } else if (msg.event === "error") {
              worker.onMessage = null;
              inpaintJob.etaSec = null;
              reject(new Error(msg.error || "AI battlemap generation failed."));
            }
          };

          try {
            worker.child.stdin.write(`${JSON.stringify({
              cmd: "generate",
              jobId,
              prompt: String(prompt || "").trim(),
              systemPrompt: String(systemPrompt || "").trim().slice(0, 1800),
              negativePrompt: String(negativePrompt || "").trim().slice(0, 1200),
              modelId: resolvedModelId,
              modelDir,
              output: outputPath,
              aspectRatio: cleanAspect,
              includeGrid: Boolean(includeGrid),
              quantization: cleanQuant,
              speedMode: cleanSpeed,
              steps: Number(steps) || 0,
              seed: Number.isFinite(Number(seed)) ? Math.round(Number(seed)) : -1,
            })}\n`);
          } catch (writeErr) {
            worker.onMessage = null;
            reject(writeErr);
          }
        });

        const outBuf = readFileSync(outputPath);
        if (typeof onComplete === "function") {
          const saved = await onComplete(outBuf, resolvedModelId);
          inpaintJob.resultItem = saved?.item || null;
          inpaintJob.versions = saved?.versions || null;
        }
        inpaintJob.progress = 100;
        inpaintJob.etaSec = null;
        inpaintJob.finishedAt = new Date().toISOString();
        scheduleWarmWorkerIdleUnload();
      } catch (err) {
        inpaintJob.error = err?.message || "AI battlemap generation failed.";
        inpaintJob.stage = inpaintCancelled ? "Cancelled." : "Generation failed.";
      } finally {
        activeInpaintChild = null;
        touchAiActivity();
        inpaintJob.running = false;
        inpaintJob.etaSec = null;
        try { if (existsSync(outputPath)) rmSync(outputPath, { force: true }); } catch {}
      }
    })();

    return { ok: true, job: getInpaintJobStatus() };
  }

  function getAnimateJobStatus() {
    return { ...animateJob };
  }

  function cancelAnimateJob() {
    animateCancelled = true;
    if (activeAnimateChild && !activeAnimateChild.killed) {
      try { activeAnimateChild.kill("SIGTERM"); } catch {}
    }
    animateJob.running = false;
    animateJob.etaSec = null;
    animateJob.stage = "Cancelled.";
    return { ok: true, job: getAnimateJobStatus() };
  }

  function startAnimateJob({
    modelId = null,
    mapId,
    imagePath,
    prompt = "",
    systemPrompt = "",
    negativePrompt = "",
    category = "",
    quantization = "auto",
    loopStrategy = "flf2v-native",
    durationSec = 4,
    steps = 0,
    seed = -1,
    onComplete = null,
  } = {}) {
    if (animateJob.running || inpaintJob.running) {
      return { ok: false, statusCode: 409, error: "Another local AI job is already running. Please wait or cancel it first." };
    }
    const installed = readInstalledMap();
    const i2vIds = ["ltx-video-distilled", "wan22-ti2v-5b", "wan21-flf2v-14b-fp8"];
    const resolvedModelId = (modelId && i2vIds.includes(modelId) && installed[modelId]?.installed)
      ? modelId
      : (i2vIds.find(id => installed[id]?.installed) || (i2vIds.includes(modelId) ? modelId : "ltx-video-distilled"));

    if (!installed[resolvedModelId]?.installed || !existsSync(venvPython)) {
      return {
        ok: false,
        statusCode: 409,
        needsSetup: true,
        modelId: resolvedModelId,
        error: "Battlemap Video Animator is not installed yet. Open Settings → AI → Battlemap Animator (Video) and install a model.",
      };
    }

    const workerScript = path.resolve(ADDON_SCRIPTS_DIR, "ai_i2v_worker.py");
    if (!existsSync(workerScript)) {
      return { ok: false, statusCode: 500, error: "AI video animator worker script is missing." };
    }

    const cleanQuant = ["auto", "nf4", "fp8", "bf16"].includes(String(quantization || "").toLowerCase())
      ? String(quantization).toLowerCase()
      : "auto";
    const cleanLoop = ["flf2v-native", "ffmpeg-crossfade"].includes(String(loopStrategy || "").toLowerCase())
      ? String(loopStrategy).toLowerCase()
      : "flf2v-native";
    const cleanDuration = Math.max(2, Math.min(6, Number(durationSec) || 4));

    const jobId = `anim-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
    mkdirSync(jobsDir, { recursive: true });
    const outputPath = path.join(jobsDir, `${jobId}-loop.mp4`);

    // Free any resident inpaint model VRAM before starting video generation
    stopWarmWorker({ graceful: false });
    animateCancelled = false;
    Object.assign(animateJob, {
      running: true,
      jobId,
      mapId,
      modelId: resolvedModelId,
      quantization: cleanQuant,
      loopStrategy: cleanLoop,
      prompt: String(prompt || "").trim(),
      progress: 4,
      stage: "Starting local video animator…",
      etaSec: null,
      error: null,
      resultItem: null,
      versions: null,
      finishedAt: null,
    });

    void (async () => {
      try {
        const modelDir = path.join(weightsDir, resolvedModelId);
        const args = [
          workerScript,
          "--job-id", jobId,
          "--model-id", resolvedModelId,
          "--model-dir", modelDir,
          "--image", imagePath,
          "--output", outputPath,
          "--prompt", String(prompt || "").trim(),
          "--system-prompt", String(systemPrompt || "").trim().slice(0, 1800),
          "--negative-prompt", String(negativePrompt || "").trim().slice(0, 1200),
          "--category", String(category || "").trim(),
          "--quantization", cleanQuant,
          "--loop-strategy", cleanLoop,
          "--duration-sec", String(cleanDuration),
          "--steps", String(Number(steps) || 0),
          "--seed", String(Number.isFinite(Number(seed)) ? Math.round(Number(seed)) : -1),
        ];

        await new Promise((resolve, reject) => {
          const child = spawn(venvPython, args, {
            cwd: rootDir,
            env: {
              ...process.env,
              PYTHONUNBUFFERED: "1",
              HF_HUB_DISABLE_SYMLINKS_WARNING: "1",
            },
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
          });
          lowerChildPriority(child);
          activeAnimateChild = child;
          let stderrTail = "";
          let workerErr = "";
          const rl = readline.createInterface({ input: child.stdout });
          rl.on("line", (line) => {
            let msg;
            try { msg = JSON.parse(line); } catch { return; }
            if (msg.jobId && msg.jobId !== jobId) return;
            if (msg.event === "progress") {
              if (typeof msg.pct === "number") animateJob.progress = Math.max(0, Math.min(99, Math.round(msg.pct)));
              if (typeof msg.stage === "string" && msg.stage) animateJob.stage = msg.stage;
              if ("etaSec" in msg) {
                const etaVal = Number(msg.etaSec);
                animateJob.etaSec = (msg.etaSec !== null && Number.isFinite(etaVal) && etaVal > 0) ? Math.round(etaVal) : null;
              }
            } else if (msg.event === "done") {
              animateJob.etaSec = null;
              if (typeof msg.stage === "string" && msg.stage) animateJob.stage = msg.stage;
            } else if (msg.event === "error") {
              workerErr = msg.error || "Video animation failed.";
            }
          });
          child.stderr.on("data", (chunk) => {
            stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
          });
          child.once("error", (err) => {
            if (activeAnimateChild === child) activeAnimateChild = null;
            reject(err);
          });
          child.once("exit", (code) => {
            if (activeAnimateChild === child) activeAnimateChild = null;
            if (animateCancelled) {
              reject(new Error("AI animation cancelled."));
            } else if (code === 0 && !workerErr) {
              resolve();
            } else {
              const tail = stderrTail.trim().split(/\r?\n/).slice(-2).join(" · ");
              reject(new Error(workerErr || tail || `Video worker exited (${code})`));
            }
          });
        });

        const outBuf = readFileSync(outputPath);
        if (typeof onComplete === "function") {
          const saved = await onComplete(outBuf, resolvedModelId);
          animateJob.resultItem = saved?.item || null;
          animateJob.versions = saved?.versions || null;
        }
        animateJob.progress = 100;
        animateJob.etaSec = null;
        animateJob.finishedAt = new Date().toISOString();
      } catch (err) {
        animateJob.error = err?.message || "AI video animation failed.";
        animateJob.stage = animateCancelled ? "Cancelled." : "Animation failed.";
      } finally {
        activeAnimateChild = null;
        touchAiActivity();
        animateJob.running = false;
        animateJob.etaSec = null;
        try { if (existsSync(outputPath)) rmSync(outputPath, { force: true }); } catch {}
      }
    })();

    return { ok: true, job: getAnimateJobStatus() };
  }

  return {
    getStatus,
    startInstall,
    cancelInstall,
    removeModel,
    getInpaintJobStatus,
    startInpaintJob,
    startGenerateJob,
    cancelInpaintJob,
    getAnimateJobStatus,
    startAnimateJob,
    cancelAnimateJob,
    stopWarmWorker,
    isBusy: () => Boolean(state.installing || inpaintJob.running || animateJob.running || (lastAiActivityAt > 0 && (Date.now() - lastAiActivityAt) < AI_BUSY_COOLDOWN_MS)),
  };
}
