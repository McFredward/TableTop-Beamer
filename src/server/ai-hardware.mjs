/**
 * Cross-platform GPU & VRAM hardware detector + capability evaluator for local AI modules
 * (Battlemap Video Animator I2V & Battlemap Map Editor Inpainting).
 *
 * Works across ANY GPU vendor (NVIDIA CUDA, AMD ROCm/DirectML, Intel Arc, Apple Silicon Metal)
 * on Windows, Linux, and macOS. Evaluates each local AI model against actual detected VRAM
 * so unsupported models/modules are cleanly disabled in Settings -> AI with a clear notice.
 */

import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const AI_MODEL_CATALOG = Object.freeze({
  i2v: Object.freeze([
    Object.freeze({
      id: "wan22-ti2v-5b",
      name: "Wan 2.2 TI2V-5B (Recommended · Balanced)",
      minVramGb: 12,
      recommendedVramGb: 16,
      diskGb: 10,
      vramLabel: "12–16 GB VRAM",
      diskLabel: "~10 GB",
      license: "Apache 2.0",
      loopSupport: "Native First-Last-Frame (FLF2V) seamless loops",
      summary: "Fast local open-weight model ideal for consumer GPUs (RTX 3060 12GB / 4070 / 4080 / RX 7800 XT). Keeps static battlemap geometry rock-solid while animating water, torches, foliage & mist.",
    }),
    Object.freeze({
      id: "wan21-flf2v-14b-fp8",
      name: "Wan 2.1 / 2.2 FLF2V 14B (FP8 / GGUF · Max Quality)",
      minVramGb: 22,
      recommendedVramGb: 24,
      diskGb: 16,
      vramLabel: "24 GB VRAM",
      diskLabel: "~16 GB",
      license: "Apache 2.0",
      loopSupport: "Dedicated First-Last-Frame (FLF2V) architecture",
      summary: "Highest visual fidelity and physically continuous seamless loops (Frame 0 → Frame 0) for 24 GB+ GPUs (RTX 3090 / 4090 / 5090 / RX 7900 XTX).",
    }),
    Object.freeze({
      id: "ltx-video-distilled",
      name: "LTX-Video / LTX-2 Distilled (Fast Draft)",
      minVramGb: 10,
      recommendedVramGb: 16,
      diskGb: 12,
      vramLabel: "10–16 GB VRAM",
      diskLabel: "~12 GB",
      license: "Open Weights",
      loopSupport: "8-step distilled generation + FFmpeg seamless loop crossfade",
      summary: "Very fast generation speed (~30–60s) when paired with the built-in FFmpeg seamless crossfade script (scripts/loop_video.sh).",
    }),
  ]),
  inpaint: Object.freeze([
    Object.freeze({
      id: "flux1-fill-dev-fp8",
      name: "FLUX.1 Fill [dev] (FP8 · Recommended for Battlemaps)",
      minVramGb: 12,
      minVramOffloadGb: 8,
      minRamForOffloadGb: 24,
      recommendedVramGb: 16,
      diskGb: 12,
      vramLabel: "12–16 GB VRAM (8 GB w/ CPU offload)",
      diskLabel: "~12 GB",
      license: "FLUX.1 [dev] Non-Commercial",
      summary: "State-of-the-art mask-based inpainting. Unmasked map pixels stay 100% locked while new objects (campfires, craters, ruins, traps) match the exact art style, lighting, and perspective.",
    }),
    Object.freeze({
      id: "qwen-image-edit-fp8",
      name: "Qwen-Image-Edit (FP8 / GGUF · Apache 2.0)",
      minVramGb: 12,
      recommendedVramGb: 16,
      diskGb: 14,
      vramLabel: "12–16 GB VRAM",
      diskLabel: "~14 GB",
      license: "Apache 2.0",
      summary: "Open-source instruction & mask-assisted editor with strong style consistency and permissive Apache 2.0 license.",
    }),
  ]),
});

// Small reservation tolerance (e.g. 12 GB cards often report 11.7-11.9 GiB, 24 GB cards report 23.5-24.0 GiB)
const VRAM_TOLERANCE_GB = 0.6;

function inferVendorFromName(name) {
  const s = String(name || "").toLowerCase();
  if (/nvidia|geforce|rtx|gtx|quadro|tesla|titan/.test(s)) return "nvidia";
  if (/amd|radeon|rx\s*\d|firepro|instinct/.test(s)) return "amd";
  if (/intel|arc\s*[ab]\d|iris|uhd/.test(s)) return "intel";
  if (/apple\s*m\d/.test(s)) return "apple";
  return "unknown";
}

function inferBackend(vendor, platform = process.platform) {
  if (vendor === "nvidia") return "cuda";
  if (vendor === "amd") return platform === "win32" ? "directml" : "rocm";
  if (vendor === "intel") return platform === "win32" ? "directml" : "xpu";
  if (vendor === "apple") return "mps";
  return "cpu";
}

function round1(n) {
  return Math.round((Number(n) || 0) * 10) / 10;
}

/**
 * Pure capability evaluator: takes normalized hardware info and computes exact compatibility
 * flags & user-facing messages for every module and model.
 */
export function evaluateAiHardwareCapabilities(hwInfo = {}) {
  const gpus = Array.isArray(hwInfo.gpus) ? hwInfo.gpus : [];
  const primary = hwInfo.primaryGpu || gpus[0] || (hwInfo.gpuDetected ? {
    name: hwInfo.gpuName || "Detected GPU",
    vendor: hwInfo.vendor || inferVendorFromName(hwInfo.gpuName),
    vramTotalMb: Number(hwInfo.vramTotalMb) || 0,
    vramFreeMb: Number.isFinite(Number(hwInfo.vramFreeMb)) ? Number(hwInfo.vramFreeMb) : null,
    backend: hwInfo.backend || inferBackend(hwInfo.vendor || inferVendorFromName(hwInfo.gpuName)),
  } : null);

  const systemRamMb = Number(hwInfo.systemRamMb) > 0
    ? Number(hwInfo.systemRamMb)
    : Math.round(os.totalmem() / (1024 * 1024));
  const systemRamGb = round1(systemRamMb / 1024);

  const vramTotalMb = primary ? Math.max(0, Number(primary.vramTotalMb) || 0) : 0;
  const vramTotalGb = round1(vramTotalMb / 1024);
  const vramFreeMb = primary && Number.isFinite(Number(primary.vramFreeMb)) ? Math.max(0, Number(primary.vramFreeMb)) : null;
  const vramFreeGb = vramFreeMb !== null ? round1(vramFreeMb / 1024) : null;
  const gpuDetected = Boolean(primary && vramTotalMb >= 512);
  const vendor = primary?.vendor || "none";
  const backend = gpuDetected ? (primary?.backend || inferBackend(vendor)) : "cpu";
  const gpuName = gpuDetected ? String(primary.name || "GPU") : null;

  const evalModel = (m) => {
    const directOk = gpuDetected && (vramTotalGb + VRAM_TOLERANCE_GB) >= m.minVramGb;
    const offloadOk = !directOk && gpuDetected && Number.isFinite(m.minVramOffloadGb)
      && (vramTotalGb + VRAM_TOLERANCE_GB) >= m.minVramOffloadGb
      && systemRamGb >= (m.minRamForOffloadGb || 24);
    const compatible = directOk || offloadOk;
    let reason = "";
    if (!gpuDetected) {
      reason = `Hardware requirements not met — no compatible GPU detected (requires ≥ ${m.minVramGb} GB VRAM).`;
    } else if (!compatible) {
      reason = `Hardware requirements not met — requires ≥ ${m.minVramGb} GB VRAM (detected: ${vramTotalGb.toFixed(1)} GB on ${gpuName}).`;
    } else if (offloadOk) {
      reason = `Compatible via CPU offload (${vramTotalGb.toFixed(1)} GB VRAM + ${systemRamGb.toFixed(0)} GB RAM).`;
    }
    return {
      ...m,
      compatible,
      viaCpuOffload: offloadOk,
      reason,
    };
  };

  const evalModule = (list) => {
    const models = list.map(evalModel);
    const compatibleModels = models.filter(m => m.compatible);
    const minReqVram = Math.min(...list.map(m => Number.isFinite(m.minVramOffloadGb) ? m.minVramOffloadGb : m.minVramGb));
    const compatible = compatibleModels.length > 0;
    // Pick best compatible model (preferring high quality on 24GB+ GPUs like RTX 4090, balanced otherwise)
    let recommendedModelId = list[0]?.id || null;
    if (compatible) {
      if (vramTotalGb >= 21.5 && compatibleModels.some(m => m.id === "wan21-flf2v-14b-fp8")) {
        recommendedModelId = "wan21-flf2v-14b-fp8";
      } else {
        recommendedModelId = compatibleModels[0].id;
      }
    }
    let reason = "";
    if (!gpuDetected) {
      reason = `Hardware requirements not met — no dedicated GPU with ≥ ${minReqVram} GB VRAM detected on this server.`;
    } else if (!compatible) {
      reason = `Hardware requirements not met — detected ${gpuName} (${vramTotalGb.toFixed(1)} GB VRAM), but at least ${minReqVram} GB VRAM is required.`;
    }
    return {
      compatible,
      compatibleCount: compatibleModels.length,
      minRequiredVramGb: minReqVram,
      recommendedModelId,
      reason,
      models,
    };
  };

  return {
    checkedAt: hwInfo.checkedAt || new Date().toISOString(),
    platform: hwInfo.platform || process.platform,
    gpuDetected,
    gpuName,
    vendor,
    backend,
    vramTotalMb,
    vramTotalGb,
    vramFreeMb,
    vramFreeGb,
    systemRamMb,
    systemRamGb,
    gpus: gpus.map(g => ({
      name: g.name,
      vendor: g.vendor,
      backend: g.backend,
      vramTotalMb: g.vramTotalMb,
      vramTotalGb: round1(g.vramTotalMb / 1024),
      vramFreeMb: g.vramFreeMb ?? null,
    })),
    modules: {
      i2v: evalModule(AI_MODEL_CATALOG.i2v),
      inpaint: evalModule(AI_MODEL_CATALOG.inpaint),
    },
  };
}

async function probeNvidiaSmi(platform = process.platform, env = process.env) {
  const candidates = ["nvidia-smi"];
  if (platform === "win32") {
    const sysRoot = env.SystemRoot || "C:\\Windows";
    candidates.push(
      path.join(sysRoot, "System32", "nvidia-smi.exe"),
      "C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe",
    );
  }
  for (const bin of candidates) {
    if (bin.includes(path.sep) && !existsSync(bin)) continue;
    try {
      const { stdout } = await execFileAsync(bin, [
        "--query-gpu=name,memory.total,memory.free,driver_version",
        "--format=csv,noheader,nounits",
      ], { timeout: 3500, windowsHide: true });
      const lines = String(stdout || "").split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      const out = [];
      for (const line of lines) {
        const parts = line.split(",").map(s => s.trim());
        const name = parts[0];
        const totalMb = Number(parts[1]);
        const freeMb = Number(parts[2]);
        if (!name || !Number.isFinite(totalMb) || totalMb <= 0) continue;
        out.push({
          name,
          vendor: "nvidia",
          backend: "cuda",
          vramTotalMb: Math.round(totalMb),
          vramFreeMb: Number.isFinite(freeMb) ? Math.round(freeMb) : null,
          driver: parts[3] || null,
        });
      }
      if (out.length) return out;
    } catch {
      /* try next candidate */
    }
  }
  return [];
}

async function probeLinuxDrmSysfs() {
  const drmDir = "/sys/class/drm";
  if (!existsSync(drmDir)) return [];
  const out = [];
  try {
    const entries = readdirSync(drmDir).filter(e => /^card\d+$/.test(e));
    for (const card of entries) {
      const devDir = path.join(drmDir, card, "device");
      const vramPath = path.join(devDir, "mem_info_vram_total");
      if (!existsSync(vramPath)) continue;
      const bytes = Number(readFileSync(vramPath, "utf8").trim());
      if (!Number.isFinite(bytes) || bytes < 256 * 1024 * 1024) continue;
      let vendorHex = "";
      try { vendorHex = readFileSync(path.join(devDir, "vendor"), "utf8").trim().toLowerCase(); } catch {}
      const vendor = vendorHex === "0x1002" ? "amd" : vendorHex === "0x10de" ? "nvidia" : vendorHex === "0x8086" ? "intel" : "unknown";
      let usedBytes = null;
      try {
        const u = Number(readFileSync(path.join(devDir, "mem_info_vram_used"), "utf8").trim());
        if (Number.isFinite(u) && u >= 0) usedBytes = u;
      } catch {}
      let name = vendor === "amd" ? "AMD Radeon GPU" : vendor === "intel" ? "Intel Arc GPU" : "Linux DRM GPU";
      try {
        const prod = readFileSync(path.join(devDir, "product_name"), "utf8").trim();
        if (prod) name = prod;
      } catch {}
      const totalMb = Math.round(bytes / (1024 * 1024));
      out.push({
        name,
        vendor,
        backend: inferBackend(vendor, "linux"),
        vramTotalMb: totalMb,
        vramFreeMb: usedBytes !== null ? Math.max(0, Math.round((bytes - usedBytes) / (1024 * 1024))) : null,
      });
    }
  } catch {
    /* ignore sysfs read errors */
  }
  return out;
}

async function probeWindowsRegistryGpus() {
  // Uses 64-bit HardwareInformation.qwMemorySize so >4 GB GPUs (RTX 4090 24GB, RX 7900 XTX 24GB,
  // Intel Arc 16GB) report their TRUE VRAM instead of WMI AdapterRAM's 32-bit 4 GB cap!
  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
$out = @()
$paths = Get-ChildItem 'HKLM:\\SYSTEM\\ControlSet001\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}' | Where-Object { $_.PSChildName -match '^\\d{4}$' }
foreach ($p in $paths) {
  $props = Get-ItemProperty -Path $p.PSPath
  $name = $props.DriverDesc
  if (-not $name) { continue }
  $bytes = 0
  if ($props.'HardwareInformation.qwMemorySize') {
    $bytes = [int64]$props.'HardwareInformation.qwMemorySize'
  } elseif ($props.'HardwareInformation.MemorySize') {
    $raw = $props.'HardwareInformation.MemorySize'
    if ($raw -is [byte[]] -and $raw.Length -ge 4) { $bytes = [BitConverter]::ToUInt32($raw, 0) }
    else { $bytes = [int64]$raw }
  }
  if ($bytes -gt 0) {
    $out += [PSCustomObject]@{ name = [string]$name; vramTotalMb = [math]::Round($bytes / 1MB) }
  }
}
if ($out.Count -eq 0) {
  $wmi = Get-CimInstance Win32_VideoController
  foreach ($g in $wmi) {
    if ($g.Name -and $g.AdapterRAM -gt 0) {
      $out += [PSCustomObject]@{ name = [string]$g.Name; vramTotalMb = [math]::Round([int64]$g.AdapterRAM / 1MB) }
    }
  }
}
$out | ConvertTo-Json -Compress
`;
  try {
    const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psScript], {
      timeout: 5000,
      windowsHide: true,
    });
    const raw = String(stdout || "").trim();
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list
      .filter(g => g?.name && Number(g.vramTotalMb) >= 256)
      .map(g => {
        const vendor = inferVendorFromName(g.name);
        return {
          name: String(g.name).trim(),
          vendor,
          backend: inferBackend(vendor, "win32"),
          vramTotalMb: Math.round(Number(g.vramTotalMb)),
          vramFreeMb: null,
        };
      });
  } catch {
    return [];
  }
}

async function probeMacOsGpus() {
  try {
    const { stdout } = await execFileAsync("system_profiler", ["SPDisplaysDataType", "-json"], { timeout: 4000 });
    const parsed = JSON.parse(String(stdout || "{}"));
    const displays = Array.isArray(parsed?.SPDisplaysDataType) ? parsed.SPDisplaysDataType : [];
    const out = [];
    for (const d of displays) {
      const name = String(d?.sppci_model || d?._name || "").trim();
      if (!name) continue;
      if (/apple\s*m\d/i.test(name)) {
        // Apple Silicon Unified Memory: ~75% available to Metal/MPS GPU workloads
        const unifiedMb = Math.round((os.totalmem() / (1024 * 1024)) * 0.75);
        out.push({ name, vendor: "apple", backend: "mps", vramTotalMb: unifiedMb, vramFreeMb: null });
      } else {
        const vramStr = String(d?.spdisplays_vram || d?.spdisplays_vram_shared || "");
        const m = vramStr.match(/(\d+(?:\.\d+)?)\s*(GB|MB)/i);
        if (m) {
          const mb = m[2].toUpperCase() === "GB" ? Math.round(Number(m[1]) * 1024) : Math.round(Number(m[1]));
          const vendor = inferVendorFromName(name);
          out.push({ name, vendor, backend: inferBackend(vendor, "darwin"), vramTotalMb: mb, vramFreeMb: null });
        }
      }
    }
    return out;
  } catch {
    return [];
  }
}

let cachedReport = null;
let cachedAtMs = 0;

/**
 * Probes the server PC's GPU(s) & VRAM across Windows/Linux/macOS (NVIDIA, AMD, Intel, Apple)
 * and evaluates compatibility for all local AI modules.
 */
export async function detectAiHardware({ forceRefresh = false, env = process.env, platform = process.platform } = {}) {
  // Deterministic test override via environment variable
  if (typeof env?.TT_BEAMER_AI_GPU_OVERRIDE_JSON === "string" && env.TT_BEAMER_AI_GPU_OVERRIDE_JSON.trim()) {
    try {
      const override = JSON.parse(env.TT_BEAMER_AI_GPU_OVERRIDE_JSON);
      return evaluateAiHardwareCapabilities({ ...override, platform });
    } catch {
      /* ignore invalid JSON override */
    }
  }

  const now = Date.now();
  if (!forceRefresh && cachedReport && (now - cachedAtMs) < 60_000) {
    return cachedReport;
  }

  let gpus = [];
  // 1. Try nvidia-smi first (most accurate real-time total + free VRAM on NVIDIA Linux & Windows)
  const nv = await probeNvidiaSmi(platform, env);
  if (nv.length) gpus.push(...nv);

  // 2. Also probe non-NVIDIA GPUs (AMD Radeon / Intel Arc / Apple Silicon)
  if (platform === "linux") {
    const drm = await probeLinuxDrmSysfs();
    for (const g of drm) {
      if (g.vendor === "nvidia" && nv.length) continue; // avoid duplicate with nvidia-smi
      gpus.push(g);
    }
  } else if (platform === "win32") {
    const winGpus = await probeWindowsRegistryGpus();
    for (const g of winGpus) {
      if (g.vendor === "nvidia" && nv.length) continue;
      gpus.push(g);
    }
  } else if (platform === "darwin") {
    const macGpus = await probeMacOsGpus();
    gpus.push(...macGpus);
  }

  // Sort by largest VRAM first so dedicated GPU (e.g. RTX 4090) beats integrated graphics
  gpus.sort((a, b) => (b.vramTotalMb || 0) - (a.vramTotalMb || 0));

  const report = evaluateAiHardwareCapabilities({
    platform,
    gpus,
    primaryGpu: gpus[0] || null,
    systemRamMb: Math.round(os.totalmem() / (1024 * 1024)),
    checkedAt: new Date().toISOString(),
  });

  cachedReport = report;
  cachedAtMs = now;
  return report;
}
