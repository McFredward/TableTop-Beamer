import { createHash } from "node:crypto";
import { accessSync, constants, createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, openSync, closeSync,
  readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { getCameraModelPresets } from "../src/server/camera-vision.mjs";
import { localVisionOptions } from "../src/server/managed-vision.mjs";

const primaryModel = getCameraModelPresets().find(m => Array.isArray(m.checkpoints) && m.checkpoints.some(c => c.backend === "onnx"));
const edgeCheckpoints = (primaryModel?.checkpoints ?? []).filter(item => item.backend === "onnx");
const edge = edgeCheckpoints.find(item => item.releaseTag) ?? null;
const release = edge ? `https://github.com/McFredward/TableTop-Beamer/releases/download/${edge.releaseTag}` : null;
const files = edge
  ? [
    ["EdgeCrafter-LICENSE.md", "c4ef193229424252f99717c62af22eef637a768cd16139eb5b019934d8372795"],
    ["EdgeCrafter-NOTICE.md", "8ca0bdf4c7f6c17d1b201c4b7936071ac884c7220e9f3cc85d8c992ed6f3d69d"],
    [edge.fileName, edge.checkpointSha256],
  ]
  : [];
const uvVersion = "0.9.28";
const uvArchives = {
  "win32-x64": ["x86_64-pc-windows-msvc.zip", "9cb567fcd92f31431220ce620787043b946c30b9bb46ca213780e5ef471453be"],
  "win32-arm64": ["aarch64-pc-windows-msvc.zip", "081703fa19ae05a49f486f97468f7792e1cdacda403a091b151af7f5bd6f4595"],
  "linux-x64": ["x86_64-unknown-linux-musl.tar.gz", "83cd032167b6b97ac94830608efe11159b3d485654e39fdb0bf84718ef236afe"],
  "linux-arm64": ["aarch64-unknown-linux-musl.tar.gz", "eec3249254efac972d2555ff858f8ed20f05b40fbb38ac83b15cf0a2ccc86749"],
  "darwin-x64": ["x86_64-apple-darwin.tar.gz", "3a8030881d13b824e5168f5e4d060e715e40753249766bda3d52d6771d93b169"],
  "darwin-arm64": ["aarch64-apple-darwin.tar.gz", "12163fe09eb292d3ad1ea0f132a84485c902e2ff360d57562bf676e6615fcba0"],
};
const cpuPackage = "onnxruntime==1.26.0";
const packages = {
  cpu: cpuPackage,
  cuda: "onnxruntime-gpu[cuda,cudnn]==1.26.0",
  directml: "onnxruntime-directml==1.24.4",
};
const rocmVersion = "10.2.0";
const amdPackages = [
  "onnxruntime==1.29.0",
  `onnxruntime-ep-migraphx==1.0.0+rocm${rocmVersion}`,
  `migraphx-libs==2.19.0+rocm${rocmVersion}`,
];
const amdIndexes = ["onnxruntime/", "migraphx/", ""].flatMap(category => [
  "--index", `https://stable.repo.amd.com/rocm/${category}whl-next/`,
]);
const amdArchitectures = new Set(["gfx90a", "gfx942", "gfx950", "gfx1100", "gfx1101", "gfx1102",
  "gfx1150", "gfx1151", "gfx1152", "gfx1153", "gfx1200", "gfx1201"]);
const modules = {
  cpu: "CPUExecutionProvider",
  cuda: "CUDAExecutionProvider",
  directml: "DmlExecutionProvider",
};

export function preferredBackends({ platform, arch, device, nvidiaDriver, amdDevices = [] }) {
  if (device === "cpu") return ["cpu"];
  const windows = platform === "win32" && arch === "x64";
  const linux = platform === "linux" && arch === "x64";
  if (device === "migraphx") return linux ? ["migraphx"] : ["cpu"];
  if (device === "cuda") return windows || linux ? ["cuda"] : ["cpu"];
  if (device === "auto") {
    return [
      ...((windows || linux) && nvidiaDriver >= 570 ? ["cuda"] : []),
      ...(linux && amdDevices.length ? ["migraphx"] : []),
      ...(windows ? ["directml"] : []),
      "cpu",
    ];
  }
  if (device === "directml" && windows) return ["directml"];
  return ["cpu"];
}

export function amdArchitecture(properties) {
  const version = Number(/^gfx_target_version (\d+)$/m.exec(properties)?.[1]);
  if (!version) return null;
  const major = Math.floor(version / 10000);
  const minor = Math.floor(version / 100) % 100;
  const stepping = version % 100;
  const architecture = `gfx${major}${minor.toString(16)}${stepping.toString(16)}`;
  return amdArchitectures.has(architecture) ? architecture : null;
}

function linuxAmdDevices() {
  if (process.platform !== "linux" || process.arch !== "x64") return [];
  const nodes = "/sys/class/kfd/kfd/topology/nodes";
  let entries;
  try {
    accessSync("/dev/kfd", constants.R_OK | constants.W_OK);
    entries = readdirSync(nodes);
  } catch {
    return [];
  }
  const targets = new Set();
  for (const node of entries) {
    try {
      const properties = readFileSync(resolve(nodes, node, "properties"), "utf8");
      const architecture = amdArchitecture(properties);
      const renderNode = /^drm_render_minor (\d+)$/m.exec(properties)?.[1];
      if (!architecture || !renderNode) continue;
      accessSync(`/dev/dri/renderD${renderNode}`, constants.R_OK | constants.W_OK);
      targets.add(architecture);
    } catch {
      // Some KFD topology nodes represent CPUs or GPUs inaccessible to this user.
    }
  }
  return [...targets].sort();
}

function command(command, args, env) {
  const result = spawnSync(command, args, { env, stdio: "inherit", windowsHide: true, timeout: 600_000 });
  if (result.status !== 0) throw result.error ?? new Error(`${basename(command)} exited with ${result.status}`);
}

function probe(python, code) {
  return spawnSync(python, ["-c", code], { windowsHide: true, stdio: "ignore", timeout: 15_000 }).status === 0;
}

async function digest(file) {
  if (!existsSync(file)) return null;
  const hash = createHash("sha256");
  for await (const data of createReadStream(file)) hash.update(data);
  return hash.digest("hex");
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatEta(seconds) {
  const rounded = Math.max(0, Math.ceil(seconds));
  if (rounded < 60) return `${rounded}s`;
  const minutes = Math.floor(rounded / 60);
  const rest = rounded % 60;
  return `${minutes}m ${String(rest).padStart(2, "0")}s`;
}

export function formatDownloadProgress({ name, received, total = 0, elapsedMs = 0, barWidth = 24, compact = false }) {
  const speed = elapsedMs >= 50 && received > 0 ? received / (elapsedMs / 1000) : 0;
  const speedText = speed > 0 ? `${formatBytes(speed)}/s` : "";
  const prefix = compact ? "[vision]" : `[vision] Downloading ${name}`;
  if (total > 0) {
    const ratio = Math.max(0, Math.min(1, received / total));
    const percent = Math.round(ratio * 100);
    const filled = Math.round(ratio * barWidth);
    const bar = "#".repeat(filled) + "-".repeat(barWidth - filled);
    const etaText = speed > 0 && received < total ? `ETA ${formatEta((total - received) / speed)}` : "";
    const meta = [speedText, etaText].filter(Boolean).join("  ");
    if (compact) {
      return `${prefix} [${bar}] ${String(percent).padStart(3)}%  ${formatBytes(received)} / ${formatBytes(total)}${meta ? `  ${meta}` : ""}`;
    }
    return `${prefix} [${bar}] ${String(percent).padStart(3)}% (${formatBytes(received)} / ${formatBytes(total)}${meta ? `, ${meta.replace("  ", ", ")}` : ""})`;
  }
  return `${prefix} ${formatBytes(received)}${speedText ? ` (${speedText})` : ""}`;
}

export async function download(url, path, sha256, {
  fetchImpl = fetch, output = process.stdout, now = Date.now, intervalMs = 100, stallTimeoutMs = 60_000,
} = {}) {
  if ((await digest(path)) === sha256) return;
  const name = basename(path);
  const isTTY = Boolean(output?.isTTY);
  const temporary = `${path}.download-${process.pid}`;
  let wroteInline = false;
  let maxLineWidth = 0;

  const renderLine = (line, done = false) => {
    if (isTTY) {
      const limit = Number.isInteger(output.columns) && output.columns > 20 ? output.columns - 1 : 0;
      const clipped = limit && line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
      const padded = clipped.length < maxLineWidth ? `${clipped}${" ".repeat(maxLineWidth - clipped.length)}` : clipped;
      maxLineWidth = Math.max(maxLineWidth, clipped.length);
      output.write(`\r${padded}${done ? "\n" : ""}`);
      wroteInline = !done;
    } else {
      output.write(`${line}\n`);
    }
  };

  output.write(`[vision] Downloading ${name} …\n`);

  const controller = new AbortController();
  let stallTimer;
  const resetStallTimer = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      controller.abort(new Error(`Download of ${name} stalled for ${Math.round(stallTimeoutMs / 1000)}s`));
    }, stallTimeoutMs);
    stallTimer.unref?.();
  };

  try {
    resetStallTimer();
    const result = await fetchImpl(url, { signal: controller.signal });
    if (!result.ok || !result.body) throw new Error(`Download of ${name} returned HTTP ${result.status}`);
    const contentLength = Number(result.headers?.get?.("content-length") ?? 0);
    const total = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : 0;
    const startedAt = now();
    let received = 0;
    let lastReportAt = 0;
    let lastMilestone = 0;
    const hash = createHash("sha256");

    const tracker = new Transform({
      transform(chunk, _encoding, callback) {
        resetStallTimer();
        hash.update(chunk);
        received += chunk.length;
        const current = now();
        if (isTTY) {
          if (current - lastReportAt >= intervalMs) {
            lastReportAt = current;
            renderLine(formatDownloadProgress({ name, received, total, elapsedMs: current - startedAt, compact: true }));
          }
        } else if (total > 0) {
          const milestone = Math.floor((received / total) * 10);
          if (milestone > lastMilestone && milestone < 10) {
            lastMilestone = milestone;
            renderLine(formatDownloadProgress({ name, received, total, elapsedMs: current - startedAt }));
          }
        } else {
          const milestone = Math.floor(received / (5 * 1024 * 1024));
          if (milestone > lastMilestone) {
            lastMilestone = milestone;
            renderLine(formatDownloadProgress({ name, received, total, elapsedMs: current - startedAt }));
          }
        }
        callback(null, chunk);
      },
    });

    await pipeline(result.body, tracker, createWriteStream(temporary));
    clearTimeout(stallTimer);
    renderLine(formatDownloadProgress({
      name,
      received,
      total: total || received,
      elapsedMs: now() - startedAt,
      compact: isTTY,
    }), true);
    if (hash.digest("hex") !== sha256) throw new Error(`Checksum mismatch for ${name}`);
    renameSync(temporary, path);
  } catch (error) {
    if (wroteInline) output.write("\n");
    throw controller.signal.aborted && controller.signal.reason instanceof Error ? controller.signal.reason : error;
  } finally {
    clearTimeout(stallTimer);
    rmSync(temporary, { force: true });
  }
}

async function installUv(directory, env) {
  const windows = process.platform === "win32";
  const file = windows ? "uv.exe" : "uv";
  const output = resolve(directory, file);
  if (existsSync(output)) return output;
  const distribution = uvArchives[`${process.platform}-${process.arch}`];
  if (!distribution) throw new Error(`Portable Python is unavailable on ${process.platform}/${process.arch}`);
  const [suffix, sha] = distribution;
  const temporary = mkdtempSync(resolve(directory, "uv-download-"));
  try {
    const name = `uv-${suffix}`;
    const archive = resolve(temporary, name);
    await download(`https://github.com/astral-sh/uv/releases/download/${uvVersion}/${name}`, archive, sha);
    command(windows ? "tar.exe" : "tar", ["-xf", archive, "-C", temporary], env);
    const candidate = [resolve(temporary, file), ...readdirSync(temporary, { withFileTypes: true })
      .filter(entry => entry.isDirectory()).map(entry => resolve(temporary, entry.name, file))].find(existsSync);
    if (!candidate) throw new Error("Portable Python installer archive has no uv executable");
    renameSync(candidate, output);
    return output;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

async function acquire(lock) {
  const deadline = Date.now() + 600_000;
  while (Date.now() < deadline) {
    try {
      const descriptor = openSync(lock, "wx");
      try { writeFileSync(descriptor, String(process.pid)); } finally { closeSync(descriptor); }
      return;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        const owner = Number(readFileSync(lock, "utf8"));
        if (owner > 0) {
          try { process.kill(owner, 0); }
          catch (signalError) {
            if (signalError.code === "ESRCH" && Number(readFileSync(lock, "utf8")) === owner) rmSync(lock, { force: true });
          }
        } else if (Date.now() - statSync(lock).mtimeMs > 3000) {
          rmSync(lock, { force: true });
        }
      } catch (lockError) {
        if (lockError.code === "ENOENT") continue;
        throw lockError;
      }
      await wait(1000);
    }
  }
  throw new Error("Another launcher is still installing the vision runtime");
}

function nvidiaDriver() {
  const { status, stdout } = spawnSync("nvidia-smi", ["--query-gpu=driver_version", "--format=csv,noheader"],
    { windowsHide: true, encoding: "utf8", timeout: 3000 });
  return status === 0 ? stdout.trim().split(/\s+/, 1)[0] : "0";
}

async function provision(root) {
  const directory = resolve(root, ".vision");
  const env = { ...process.env, UV_CACHE_DIR: resolve(directory, "uv-cache"),
    UV_PYTHON_INSTALL_DIR: resolve(directory, "python") };
  let options = localVisionOptions({ root });
  if (!options.checkpointConfigured && edge && release && (!options.modelId || options.modelId === primaryModel?.id)) {
    const installedIndex = edgeCheckpoints.findIndex(item => item.fileName === basename(options.checkpoint));
    const releaseIndex = edgeCheckpoints.indexOf(edge);
    const installed = installedIndex >= 0 && installedIndex <= releaseIndex ? edgeCheckpoints[installedIndex] : null;
    const hasVerifiedLocal = Boolean(installed && (await digest(resolve(root, options.checkpoint))) === installed.checkpointSha256);
    for (const [name, sha] of files) {
      if (hasVerifiedLocal && name === edge.fileName) continue;
      await download(`${release}/${name}`, resolve(directory, name), sha);
    }
    options = localVisionOptions({ root });
  }
  if (!existsSync(resolve(root, options.checkpoint)) || options.pythonConfigured) return;
  let installer;
  const uv = async () => installer ??= await installUv(directory, env);
  if (!probe(options.python, "import sys")) {
    console.log("[vision] Installing a portable Python environment …");
    command(await uv(), ["venv", "--python", "3.12", "--managed-python", resolve(directory, "venv")], env);
  }
  if (!options.checkpoint.toLowerCase().endsWith(".onnx")) {
    if (!probe(options.python, "import rfdetr, torch, torchvision, supervision")) {
      console.log("[vision] Installing the RF-DETR runtime …");
      command(await uv(), ["pip", "install", "--python", options.python, "--index-url",
        "https://download.pytorch.org/whl/cpu", "torch==2.10.0", "torchvision==0.25.0"], env);
      command(await uv(), ["pip", "install", "--python", options.python, "rfdetr==1.12.1", "supervision==0.32.0"], env);
    }
    return;
  }

  const driver = ["auto", "cuda"].includes(options.device) ? nvidiaDriver() : "0";
  const amdDevices = ["auto", "migraphx"].includes(options.device) ? linuxAmdDevices() : [];
  const backends = preferredBackends({ platform: process.platform, arch: process.arch,
    device: options.device, nvidiaDriver: Number.parseInt(driver, 10), amdDevices });
  const amdExtras = ["libraries", "devel", ...amdDevices.map(device => `device-${device}`)];
  const amdRuntime = [...amdPackages, `rocm[${amdExtras.join(",")}]==${rocmVersion}`];
  const stamp = resolve(directory, "onnx-runtime.json");
  const canUse = backend => probe(options.python, backend === "migraphx"
    ? "import onnxruntime, cv2, supervision, PIL, onnxruntime_ep_migraphx, _rocm_sdk_core"
    : `import onnxruntime as ort, cv2, supervision, PIL; assert "${modules[backend]}" in ort.get_available_providers()`);
  const checkpoint = edgeCheckpoints.find(item => item.fileName === basename(options.checkpoint)) ?? edge;
  const runtimeSettings = [backends, packages, backends.includes("migraphx") ? amdRuntime : [], driver];
  const wanted = JSON.stringify([...runtimeSettings, options.checkpoint, checkpoint.checkpointSha256]);
  let prior;
  if (existsSync(stamp)) {
    try { prior = JSON.parse(readFileSync(stamp, "utf8")); } catch {}
  }
  if (prior?.wanted === wanted && backends.includes(prior.backend) && canUse(prior.backend)) return;
  let sameRuntime = false;
  try {
    const previousSettings = JSON.parse(prior?.wanted ?? "[]").slice(0, runtimeSettings.length);
    sameRuntime = JSON.stringify(previousSettings) === JSON.stringify(runtimeSettings);
  } catch { /* Older or unreadable stamps start a fresh setup. */ }

  let discard = options.device === "auto" && backends.length === 1 && prior?.backend !== undefined && prior.backend !== "cpu";
  for (const backend of backends) {
    try {
      if (discard || !canUse(backend) || (backend === "migraphx" && !sameRuntime)) {
        console.log(`[vision] Installing the ${backend} detector runtime …`);
        command(await uv(), ["pip", "uninstall", "--python", options.python,
          "onnxruntime", "onnxruntime-gpu", "onnxruntime-directml", "onnxruntime-ep-migraphx"], env);
        const imaging = probe(options.python, "import cv2") ? [] : ["opencv-python-headless"];
        const runtime = backend === "migraphx" ? [...amdIndexes, ...amdRuntime] : [packages[backend]];
        command(await uv(), ["pip", "install", "--python", options.python,
          ...runtime, "supervision==0.32.0", "Pillow", ...imaging], env);
        if (!canUse(backend)) throw new Error(`The Python runtime could not load ${backend}`);
      }
      writeFileSync(stamp, JSON.stringify({ wanted, backend }), "utf8");
      return;
    } catch (error) {
      if (backend === backends.at(-1)) throw error;
      discard = true;
      console.warn(`[vision] ${backend} setup failed: ${error.message}. Trying another runtime.`);
    }
  }
}

async function main(root) {
  if (process.env.TT_BEAMER_VISION_AUTOSTART === "0") return;
  const directory = resolve(root, ".vision");
  mkdirSync(directory, { recursive: true });
  const lock = resolve(directory, "installer.lock");
  await acquire(lock);
  try { await provision(root); }
  finally { rmSync(lock, { force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(resolve(process.argv[2] ?? process.cwd())).catch(error => {
    console.warn(`[vision] ${error.message}. TT-Beamer will still start.`);
    process.exitCode = 1;
  });
}
