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
import { readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { AI_MODEL_CATALOG, detectAiHardware } from "./ai-hardware.mjs";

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
import collections, json, os, sys, threading, time
from huggingface_hub import HfApi, snapshot_download

repo_id = sys.argv[1]
local_dir = sys.argv[2]
token = os.environ.get("HF_TOKEN") or None

api = HfApi(token=token)
info = api.model_info(repo_id=repo_id, files_metadata=True)
siblings = list(info.siblings or [])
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
    snapshot_download(repo_id=repo_id, local_dir=local_dir, token=token, max_workers=2)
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
        await runCommand(venvPython, ["-c", dlPyScript, repo.hfRepoId, targetDir], {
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
                const etaTxt = formatEtaHuman(state.etaSec);
                if (etaTxt) parts.push(etaTxt);
                if (state.filesTotal > 0) parts.push(`${state.filesDone}/${state.filesTotal} files`);
                if (state.currentFile) parts.push(state.currentFile.slice(0, 42));
                state.detail = parts.join(" · ");
              }
            } catch {}
          },
        });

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
        state.error = err?.message || "Local AI model installation failed.";
        state.stage = cancelled ? "Installation cancelled." : "Installation failed.";
        state.detail = "";
      } finally {
        stopDiskMonitor();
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
