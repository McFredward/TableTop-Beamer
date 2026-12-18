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

export const AI_QUANTIZATION_IDS = Object.freeze(["auto", "nf4", "fp8", "bf16"]);

const QUANT_META = Object.freeze({
  nf4: Object.freeze({
    id: "nf4",
    label: "4-bit NF4 (Fastest · Low VRAM)",
    shortLabel: "4-bit NF4",
    description: "4-bit bitsandbytes quantization. Fits comfortably in consumer GPU VRAM with near-original quality.",
  }),
  fp8: Object.freeze({
    id: "fp8",
    label: "8-bit FP8 (High Precision)",
    shortLabel: "8-bit FP8",
    description: "8-bit FP8 / Int8 weight quantization. Uses Ada / Hopper FP8 Tensor Cores when supported.",
  }),
  bf16: Object.freeze({
    id: "bf16",
    label: "Full Precision BF16 (Unquantized)",
    shortLabel: "BF16 (Full)",
    description: "Original unquantized 16-bit weights. Highest theoretical precision, very high VRAM requirement.",
  }),
});

export const AI_MODEL_CATALOG = Object.freeze({
  i2v: Object.freeze([
    Object.freeze({
      id: "wan22-ti2v-5b",
      name: "Wan 2.2 TI2V-5B (Balanced)",
      simpleLabel: "Wan 2.2 TI2V-5B",
      minVramGb: 12,
      recommendedVramGb: 16,
      diskGb: 32,
      vramLabel: "12+ GB VRAM",
      diskLabel: "~32 GB Disk",
      license: "Apache 2.0",
      loopSupport: "Seamless loop",
      summary: "Great quality and speed for 12–16 GB graphics cards. Animates water, fire, and foliage while keeping the map sharp.",
      quantizationProfiles: Object.freeze({
        nf4: Object.freeze({ vramGb: 8, vramOffloadGb: 6 }),
        fp8: Object.freeze({ vramGb: 12, vramOffloadGb: 9 }),
        bf16: Object.freeze({ vramGb: 20, vramOffloadGb: 14 }),
      }),
    }),
    Object.freeze({
      id: "wan21-flf2v-14b-fp8",
      name: "Wan 2.2 I2V-A14B (High Quality · 4-bit)",
      simpleLabel: "Wan 2.2 I2V-A14B",
      minVramGb: 22,
      recommendedVramGb: 24,
      diskGb: 22,
      vramLabel: "24 GB VRAM",
      diskLabel: "~22 GB Disk",
      license: "Apache 2.0",
      loopSupport: "Seamless loop",
      summary: "Flagship 27B Dual-Expert MoE video model (pre-quantized 4-bit NF4) for 24 GB graphics cards (RTX 3090 / 4090 / 5090). Compact ~22 GB download with top visual coherence.",
      preferredAutoQuant: "nf4",
      quantizationProfiles: Object.freeze({
        nf4: Object.freeze({ vramGb: 16, vramOffloadGb: 12 }),
        fp8: Object.freeze({ vramGb: 24, vramOffloadGb: 18 }),
        bf16: Object.freeze({ vramGb: 40, vramOffloadGb: 30 }),
      }),
    }),
    Object.freeze({
      id: "ltx-video-distilled",
      name: "LTX-Video 0.9.5 (Fast)",
      simpleLabel: "LTX-Video 0.9.5",
      minVramGb: 10,
      recommendedVramGb: 16,
      diskGb: 24,
      vramLabel: "10+ GB VRAM",
      diskLabel: "~24 GB Disk",
      license: "Open Weights",
      loopSupport: "Fast + crossfade loop",
      summary: "Fastest clip generation (~30–60s) with automatic seamless loop fade. Smallest video model download (~24 GB disk).",
      quantizationProfiles: Object.freeze({
        nf4: Object.freeze({ vramGb: 8, vramOffloadGb: 6 }),
        fp8: Object.freeze({ vramGb: 10, vramOffloadGb: 8 }),
        bf16: Object.freeze({ vramGb: 16, vramOffloadGb: 12 }),
      }),
    }),
  ]),
  inpaint: Object.freeze([
    Object.freeze({
      id: "flux2-klein-4b",
      name: "FLUX.2 Klein 4B (Fast & Zero Account · Recommended)",
      simpleLabel: "FLUX.2 Klein 4B",
      minVramGb: 10,
      minVramOffloadGb: 8,
      minRamForOffloadGb: 16,
      recommendedVramGb: 16,
      diskGb: 15,
      vramLabel: "10+ GB VRAM (8 GB w/ RAM)",
      diskLabel: "~15 GB Disk",
      license: "Apache 2.0",
      summary: "Ultra-fast 2026 4-step unified model by Black Forest Labs. Battlemap inpainting AND prompt-to-battlemap generation (~3–5s warm on RTX 4090, no account needed).",
      quantizationProfiles: Object.freeze({
        nf4: Object.freeze({ vramGb: 9, vramOffloadGb: 6 }),
        fp8: Object.freeze({ vramGb: 12, vramOffloadGb: 8 }),
        bf16: Object.freeze({ vramGb: 16, vramOffloadGb: 11 }),
      }),
    }),
    Object.freeze({
      id: "flux2-klein-9b",
      name: "FLUX.2 Klein 9B (Higher World Context · HF Token)",
      simpleLabel: "FLUX.2 Klein 9B",
      minVramGb: 12,
      minVramOffloadGb: 8,
      minRamForOffloadGb: 24,
      recommendedVramGb: 20,
      diskGb: 33,
      vramLabel: "12+ GB VRAM (20+ GB ideal)",
      diskLabel: "~33 GB Disk",
      license: "FLUX Non-Commercial",
      hfLicenseUrl: "https://huggingface.co/black-forest-labs/FLUX.2-klein-9B",
      summary: "Larger 9B unified 4-step FLUX.2 model with Qwen3-8B encoder for stronger spatial scale & seamless edge integration (~5–8s warm on RTX 4090). Requires free HuggingFace token.",
      preferredAutoQuant: "nf4",
      quantizationProfiles: Object.freeze({
        nf4: Object.freeze({ vramGb: 12, vramOffloadGb: 8 }),
        fp8: Object.freeze({ vramGb: 18, vramOffloadGb: 12 }),
        bf16: Object.freeze({ vramGb: 35, vramOffloadGb: 24 }),
      }),
    }),
    Object.freeze({
      id: "qwen-image-edit-2511",
      name: "Qwen-Image-Edit 2511 (20B Vision-Language Editor)",
      simpleLabel: "Qwen-Image-Edit 2511",
      minVramGb: 12,
      minVramOffloadGb: 8,
      minRamForOffloadGb: 24,
      recommendedVramGb: 20,
      diskGb: 17,
      vramLabel: "12+ GB VRAM (8 GB w/ RAM)",
      diskLabel: "~17 GB Disk",
      license: "CC-BY-NC-SA 4.0 (4-bit)",
      summary: "20B vision-language map editor (pre-quantized 4-bit NF4 + Lightning 4/8-step) for complex prompt instructions. No account needed.",
      preferredAutoQuant: "nf4",
      quantizationProfiles: Object.freeze({
        nf4: Object.freeze({ vramGb: 18, vramOffloadGb: 10 }),
        fp8: Object.freeze({ vramGb: 28, vramOffloadGb: 20 }),
        bf16: Object.freeze({ vramGb: 56, vramOffloadGb: 42 }),
      }),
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

  const evalQuantOptions = (m) => {
    const profiles = m.quantizationProfiles || {
      nf4: { vramGb: Math.max(8, m.minVramGb), vramOffloadGb: Math.max(6, m.minVramOffloadGb || m.minVramGb) },
      fp8: { vramGb: Math.max(12, Math.round(m.minVramGb * 1.4)), vramOffloadGb: Math.max(10, m.minVramGb) },
      bf16: { vramGb: Math.max(20, Math.round(m.minVramGb * 2.4)), vramOffloadGb: Math.max(16, Math.round(m.minVramGb * 1.8)) },
    };
    // Highest precision that fits cleanly in GPU VRAM; inpaint models prefer 4-bit NF4 (bfloat16 compute)
    // on <=24 GB consumer GPUs to avoid int8 precision collapse and keep VRAM headroom fast & clean.
    let recommendedQuantization = "nf4";
    if (gpuDetected) {
      if ((vramTotalGb + VRAM_TOLERANCE_GB) >= (profiles.bf16?.vramGb || 999)) {
        recommendedQuantization = "bf16";
      } else if (m.preferredAutoQuant && profiles[m.preferredAutoQuant]) {
        recommendedQuantization = m.preferredAutoQuant;
      } else {
        for (const qid of ["bf16", "fp8", "nf4"]) {
          const p = profiles[qid];
          if (p && (vramTotalGb + VRAM_TOLERANCE_GB) >= p.vramGb) {
            recommendedQuantization = qid;
            break;
          }
        }
      }
    }

    const concrete = ["nf4", "fp8", "bf16"].map((qid) => {
      const meta = QUANT_META[qid];
      const p = profiles[qid] || { vramGb: m.minVramGb, vramOffloadGb: m.minVramOffloadGb || m.minVramGb };
      const exceedsVram = !gpuDetected || (vramTotalGb + VRAM_TOLERANCE_GB) < p.vramGb;
      const severeOverflow = !gpuDetected || (vramTotalGb + VRAM_TOLERANCE_GB) < p.vramOffloadGb;
      let warning = "";
      if (!gpuDetected) {
        warning = `Needs ~${p.vramGb} GB GPU VRAM — no compatible graphics card detected.`;
      } else if (severeOverflow) {
        warning = `Requires ~${p.vramGb} GB VRAM (detected: ${vramTotalGb.toFixed(1)} GB on ${gpuName}). Exceeds GPU memory even with CPU offload — generation will be very slow or fail.`;
      } else if (exceedsVram) {
        warning = `Needs ~${p.vramGb} GB VRAM for full GPU speed (detected: ${vramTotalGb.toFixed(1)} GB on ${gpuName}). Exceeds VRAM and will offload to system RAM (noticeably slower).`;
      }
      return {
        id: qid,
        label: meta.label,
        shortLabel: meta.shortLabel,
        description: meta.description,
        vramGb: p.vramGb,
        vramOffloadGb: p.vramOffloadGb,
        exceedsVram,
        severeOverflow,
        needsOffload: exceedsVram,
        recommended: qid === recommendedQuantization,
        warning,
      };
    });

    const rec = concrete.find(o => o.id === recommendedQuantization) || concrete[0];
    const autoOption = {
      id: "auto",
      label: `Automatic (${rec.shortLabel} · ~${rec.vramGb} GB)`,
      shortLabel: `Auto (${rec.shortLabel})`,
      description: `Automatically chooses ${rec.shortLabel} to fit your detected GPU without VRAM overflow.`,
      resolvedId: rec.id,
      vramGb: rec.vramGb,
      vramOffloadGb: rec.vramOffloadGb,
      exceedsVram: rec.exceedsVram,
      severeOverflow: rec.severeOverflow,
      needsOffload: rec.needsOffload,
      recommended: true,
      warning: rec.warning,
    };

    return {
      recommendedQuantization,
      quantizationOptions: [autoOption, ...concrete],
    };
  };

  const evalModel = (m) => {
    const directOk = gpuDetected && (vramTotalGb + VRAM_TOLERANCE_GB) >= m.minVramGb;
    const offloadOk = !directOk && gpuDetected && Number.isFinite(m.minVramOffloadGb)
      && (vramTotalGb + VRAM_TOLERANCE_GB) >= m.minVramOffloadGb
      && systemRamGb >= (m.minRamForOffloadGb || 24);
    const compatible = directOk || offloadOk;
    let reason = "";
    if (!gpuDetected) {
      reason = `Needs a graphics card with at least ${m.minVramGb} GB VRAM.`;
    } else if (!compatible) {
      reason = `Needs at least ${m.minVramGb} GB VRAM (found ${vramTotalGb.toFixed(1)} GB on ${gpuName}).`;
    } else if (offloadOk) {
      reason = `Supported using GPU + system memory (${vramTotalGb.toFixed(1)} GB VRAM + ${systemRamGb.toFixed(0)} GB RAM).`;
    }
    const { recommendedQuantization, quantizationOptions } = evalQuantOptions(m);
    return {
      ...m,
      compatible,
      viaCpuOffload: offloadOk,
      reason,
      recommendedQuantization,
      quantizationOptions,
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
      reason = `Hardware requirements not met — needs a graphics card with at least ${minReqVram} GB VRAM.`;
    } else if (!compatible) {
      reason = `Hardware requirements not met — found ${gpuName} (${vramTotalGb.toFixed(1)} GB VRAM), needs at least ${minReqVram} GB.`;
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
