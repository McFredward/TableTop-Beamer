// src/server/ssr-server-rendering-config.mjs
//
// Validator + read/write helpers for `config/global-defaults.json#serverRendering`.
// Settings are surfaced via the System & Performance UI; the
// server-authoritative live-sync handler (`serverRendering-update` mutation)
// in server.mjs validates patches through this module and persists via the
// shared writer.

import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { readBuiltinBoardPackageSync } from "./builtin-addons.mjs";

// ── Enum value lists ──────────────────────────────────────────────────
export const ENCODER_VALUES = ["auto", "nvenc", "vaapi", "videotoolbox", "x264-software"];
export const RESOLUTION_VALUES = ["auto", "1080p", "720p"];
export const FPS_VALUES = [30, 24, 15];

// Phase 50 (2026-05-24): `qualityPreset` enum replaced with a numeric
// `streamBitrateMbps` slider. Range 2–50 Mbit/s, integer steps. Bitrate
// > BITRATE_SOFT_WARN_MBPS surfaces a non-blocking warning in the UI
// (software encoder may struggle on weak CPUs; operator can override).
export const STREAM_BITRATE_MIN_MBPS = 2;
export const STREAM_BITRATE_MAX_MBPS = 50;
export const STREAM_BITRATE_SOFT_WARN_MBPS = 20;
export const STREAM_BITRATE_DEFAULT_MBPS = 16;

// Optional VP9 peak burst cap (0 = follow global streamBitrateMbps, or
// integer 2–50 Mbit/s). Defaults to 0 (uncapped beyond streamBitrateMbps) so
// busy scenes with fires & sandstorm keep full crispness; operators on slow
// Wi-Fi or weak Pi receivers can dial in a tighter ceiling (e.g. 8 Mbit/s).
export const VP9_MAX_BITRATE_MIN_MBPS = 2;
export const VP9_MAX_BITRATE_MAX_MBPS = 50;
export const VP9_MAX_BITRATE_DEFAULT_MBPS = 0;

// Pi/consumer WebRTC playout smoothing buffer target (ms). 0 keeps browser
// default lowest-latency playout; operators on jittery Wi-Fi can raise it up
// to 250 ms without restarting the stream.
export const RECEIVER_JITTER_BUFFER_MIN_MS = 0;
export const RECEIVER_JITTER_BUFFER_MAX_MS = 250;
export const RECEIVER_JITTER_BUFFER_DEFAULT_MS = 0;

// Phase 32 D-A3: Stream FPS cap. 0 = native (no cap, hardware-bounded).
// Drives the publisher's getDisplayMedia frameRate constraint AND encoder
// bitrate scaling.
export const STREAM_FPS_CAP_VALUES = [30, 45, 60, 0];
export const STREAM_FPS_CAP_DEFAULT = STREAM_FPS_CAP_VALUES[2]; // 60

// Phase 49 gap-closure-15 (2026-05-17): ssrFpsCap removed. Four
// implementation attempts failed in Chrome --headless=new (see
// gap-closure-5/6/13/14 history). Feature reverted; only streamFpsCap
// remains as a working FPS knob (caps the output stream framerate).

// Phase 50 (2026-05-24): codec + content-hint operator levers.
// Bitrate cap alone doesn't move the encoder above ~400 kbps for static
// board content (H.264 rate-control fills only what content needs).
// Two real levers:
//
//   1. codecPreference: H.264 vs VP9. VP9 produces visibly sharper
//      output at the same bitrate (~30-50% more efficient compression).
//   2. contentHint: tells the encoder how to bias rate-control.
//      "detail" → preserve fine spatial detail (board lines, hexagons);
//      "motion" → preserve motion smoothness; "text" → legibility-first.
//
// Both default to operator-can-tune-it in the UI. Defaults chosen for
// the typical board-game-overlay use case.
export const CODEC_VALUES = ["h264", "vp9"];
export const CODEC_DEFAULT = "h264"; // broad compatibility on Pi-side decoders

// Phase 58 hotfix (2026-06-28): per-board codec. The System "Video codec"
// control is now a 3-way MODE, not a single codec:
//   "board" → each board uses its own codec (config/boards/<id>.json.videoCodec)
//   "h264" / "vp9" → force that codec for ALL boards (global override)
// Default mode is "board" so per-board defaults (below) take effect.
export const CODEC_MODE_VALUES = ["board", "h264", "vp9"];
export const CODEC_MODE_DEFAULT = "board";

// Per-board default codec when a board carries no explicit `videoCodec`.
// Boards can declare their own `videoCodec` ("h264" or "vp9") inside their
// board JSON or built-in add-on package; the generic fallback is "vp9".
// MUST stay in lockstep with the client mirror in lib/shared/config.js.
export function defaultCodecForBoard(_boardId, board = null) {
  const explicit = board?.videoCodec;
  if (typeof explicit === "string" && CODEC_VALUES.includes(explicit)) return explicit;
  return "vp9";
}

export const CONTENT_HINT_VALUES = ["default", "detail", "motion", "text"];
export const CONTENT_HINT_DEFAULT = "detail"; // board content has fine detail

const KNOWN_KEYS = new Set([
  "encoder",
  "streamBitrateMbps",
  "vp9MaxBitrateMbps",
  "receiverJitterBufferMs",
  "resolutionPreference",
  "fpsTarget",
  "streamFpsCap",
  "codecPreference",
  "codecMode",
  "contentHint",
]);

/**
 * Hardware-aware default factory.
 * NVENC / VAAPI / VideoToolbox available  → "balanced" preset, 1080p
 * software-only (x264-software)           → "low-latency" preset, 720p
 *
 * @param {{available?: string[]}} [opts]
 * @returns {{encoder:string, qualityPreset:string, resolutionPreference:string, fpsTarget:number, streamFpsCap:number}}
 */
export function SERVER_RENDERING_DEFAULTS({ available = [] } = {}) {
  // Phase 50 (2026-05-24): default 16 Mbit/s at 1080p / 60-fps cap.
  // Equivalent to the previous "extra-high" preset bitrate. fpsTarget=30
  // is metadata only — the real stream cap is streamFpsCap. Operator
  // can adjust the bitrate slider freely between 2–50 Mbit/s via the
  // Settings → System UI.
  // `available` is kept in the signature for backwards compatibility
  // with callers that hand-roll an encoder list; the default bitrate
  // is the same regardless of the auto-detect result.
  void available;
  return {
    encoder: "auto",
    streamBitrateMbps: STREAM_BITRATE_DEFAULT_MBPS,
    vp9MaxBitrateMbps: VP9_MAX_BITRATE_DEFAULT_MBPS,
    receiverJitterBufferMs: RECEIVER_JITTER_BUFFER_DEFAULT_MS,
    resolutionPreference: "1080p",
    fpsTarget: 30,
    streamFpsCap: STREAM_FPS_CAP_DEFAULT,
    codecPreference: CODEC_DEFAULT,
    codecMode: CODEC_MODE_DEFAULT,
    contentHint: CONTENT_HINT_DEFAULT,
  };
}

/**
 * Validate a partial patch against the five-key schema. Empty `{}` is
 * valid (no-op partial update). Unknown keys are ignored at the apply
 * layer — the validator does NOT reject them; this keeps clients
 * forward-compatible if the schema grows.
 *
 * @param {object} patch
 * @returns {{valid: boolean, reason?: string}}
 */
export function validateServerRenderingPatch(patch) {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
    return { valid: false, reason: "patch-not-object" };
  }
  if ("encoder" in patch) {
    if (typeof patch.encoder !== "string") return { valid: false, reason: "encoder-wrong-type" };
    if (!ENCODER_VALUES.includes(patch.encoder)) return { valid: false, reason: "encoder-not-in-enum" };
  }
  if ("streamBitrateMbps" in patch) {
    if (typeof patch.streamBitrateMbps !== "number" || !Number.isFinite(patch.streamBitrateMbps)) {
      return { valid: false, reason: "streamBitrateMbps-wrong-type" };
    }
    if (patch.streamBitrateMbps < STREAM_BITRATE_MIN_MBPS
        || patch.streamBitrateMbps > STREAM_BITRATE_MAX_MBPS) {
      return { valid: false, reason: "streamBitrateMbps-out-of-range" };
    }
    if (!Number.isInteger(patch.streamBitrateMbps)) {
      return { valid: false, reason: "streamBitrateMbps-not-integer" };
    }
  }
  if ("vp9MaxBitrateMbps" in patch) {
    if (typeof patch.vp9MaxBitrateMbps !== "number" || !Number.isFinite(patch.vp9MaxBitrateMbps)) {
      return { valid: false, reason: "vp9MaxBitrateMbps-wrong-type" };
    }
    if (!Number.isInteger(patch.vp9MaxBitrateMbps)) {
      return { valid: false, reason: "vp9MaxBitrateMbps-not-integer" };
    }
    if (patch.vp9MaxBitrateMbps !== 0
        && (patch.vp9MaxBitrateMbps < VP9_MAX_BITRATE_MIN_MBPS
            || patch.vp9MaxBitrateMbps > VP9_MAX_BITRATE_MAX_MBPS)) {
      return { valid: false, reason: "vp9MaxBitrateMbps-out-of-range" };
    }
  }
  if ("receiverJitterBufferMs" in patch) {
    if (typeof patch.receiverJitterBufferMs !== "number" || !Number.isFinite(patch.receiverJitterBufferMs)) {
      return { valid: false, reason: "receiverJitterBufferMs-wrong-type" };
    }
    if (!Number.isInteger(patch.receiverJitterBufferMs)) {
      return { valid: false, reason: "receiverJitterBufferMs-not-integer" };
    }
    if (patch.receiverJitterBufferMs < RECEIVER_JITTER_BUFFER_MIN_MS
        || patch.receiverJitterBufferMs > RECEIVER_JITTER_BUFFER_MAX_MS) {
      return { valid: false, reason: "receiverJitterBufferMs-out-of-range" };
    }
  }
  if ("resolutionPreference" in patch) {
    if (typeof patch.resolutionPreference !== "string") return { valid: false, reason: "resolutionPreference-wrong-type" };
    if (!RESOLUTION_VALUES.includes(patch.resolutionPreference)) return { valid: false, reason: "resolutionPreference-not-in-enum" };
  }
  if ("fpsTarget" in patch) {
    // strict number type — string "30" must be rejected
    if (typeof patch.fpsTarget !== "number" || !Number.isFinite(patch.fpsTarget)) {
      return { valid: false, reason: "fpsTarget-wrong-type" };
    }
    if (!FPS_VALUES.includes(patch.fpsTarget)) return { valid: false, reason: "fpsTarget-not-in-enum" };
  }
  // Phase 32 D-A3: streamFpsCap validation — strict finite number from enum.
  if ("streamFpsCap" in patch) {
    if (typeof patch.streamFpsCap !== "number" || !Number.isFinite(patch.streamFpsCap)) {
      return { valid: false, reason: "streamFpsCap-wrong-type" };
    }
    if (!STREAM_FPS_CAP_VALUES.includes(patch.streamFpsCap)) {
      return { valid: false, reason: "streamFpsCap-not-in-enum" };
    }
  }
  // Phase 50 (2026-05-24): codec + content-hint validation.
  if ("codecPreference" in patch) {
    if (typeof patch.codecPreference !== "string") return { valid: false, reason: "codecPreference-wrong-type" };
    if (!CODEC_VALUES.includes(patch.codecPreference)) return { valid: false, reason: "codecPreference-not-in-enum" };
  }
  if ("codecMode" in patch) {
    if (typeof patch.codecMode !== "string") return { valid: false, reason: "codecMode-wrong-type" };
    if (!CODEC_MODE_VALUES.includes(patch.codecMode)) return { valid: false, reason: "codecMode-not-in-enum" };
  }
  if ("contentHint" in patch) {
    if (typeof patch.contentHint !== "string") return { valid: false, reason: "contentHint-wrong-type" };
    if (!CONTENT_HINT_VALUES.includes(patch.contentHint)) return { valid: false, reason: "contentHint-not-in-enum" };
  }
  return { valid: true };
}

/**
 * Apply the patch to a full global-defaults config object. Only the 5
 * known keys flow into `currentCfg.serverRendering`; unknown keys in the
 * patch are silently ignored (defensive against config drift). Top-level
 * keys outside `serverRendering` are preserved untouched.
 *
 * Returns a NEW object — does NOT mutate currentCfg in place.
 *
 * @param {object} currentCfg
 * @param {object} patch
 * @returns {object}
 */
export function applyServerRenderingPatch(currentCfg, patch) {
  const baseCfg = (currentCfg && typeof currentCfg === "object" && !Array.isArray(currentCfg))
    ? currentCfg
    : {};
  const baseSr = (baseCfg.serverRendering && typeof baseCfg.serverRendering === "object" && !Array.isArray(baseCfg.serverRendering))
    ? baseCfg.serverRendering
    : {};
  const next = { ...baseSr };
  if (patch && typeof patch === "object" && !Array.isArray(patch)) {
    for (const key of Object.keys(patch)) {
      if (!KNOWN_KEYS.has(key)) continue;
      next[key] = patch[key];
    }
  }
  return { ...baseCfg, serverRendering: next };
}

/**
 * Read `config/global-defaults.json` and return the serverRendering block,
 * filling missing keys from SERVER_RENDERING_DEFAULTS({available}). ENOENT
 * returns full defaults.
 *
 * @param {object} opts
 * @param {string} opts.rootDir
 * @param {string[]} [opts.available]
 * @returns {Promise<{encoder:string, qualityPreset:string, resolutionPreference:string, fpsTarget:number, streamFpsCap:number}>}
 */
export async function readServerRenderingConfig({ rootDir, available = [] }) {
  if (!rootDir) throw new Error("readServerRenderingConfig: rootDir is required");
  const filePath = path.join(rootDir, "config", "global-defaults.json");
  const defaults = SERVER_RENDERING_DEFAULTS({ available });
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    const sr = (parsed && typeof parsed === "object" && parsed.serverRendering && typeof parsed.serverRendering === "object")
      ? parsed.serverRendering
      : {};
    const validBitrate = Number.isFinite(sr.streamBitrateMbps)
      && Number.isInteger(sr.streamBitrateMbps)
      && sr.streamBitrateMbps >= STREAM_BITRATE_MIN_MBPS
      && sr.streamBitrateMbps <= STREAM_BITRATE_MAX_MBPS;
    const validVp9Cap = Number.isFinite(sr.vp9MaxBitrateMbps)
      && Number.isInteger(sr.vp9MaxBitrateMbps)
      && (sr.vp9MaxBitrateMbps === 0
          || (sr.vp9MaxBitrateMbps >= VP9_MAX_BITRATE_MIN_MBPS
              && sr.vp9MaxBitrateMbps <= VP9_MAX_BITRATE_MAX_MBPS));
    const validJitterBuffer = Number.isFinite(sr.receiverJitterBufferMs)
      && Number.isInteger(sr.receiverJitterBufferMs)
      && sr.receiverJitterBufferMs >= RECEIVER_JITTER_BUFFER_MIN_MS
      && sr.receiverJitterBufferMs <= RECEIVER_JITTER_BUFFER_MAX_MS;
    return {
      encoder: typeof sr.encoder === "string" && ENCODER_VALUES.includes(sr.encoder) ? sr.encoder : defaults.encoder,
      streamBitrateMbps: validBitrate ? sr.streamBitrateMbps : defaults.streamBitrateMbps,
      vp9MaxBitrateMbps: validVp9Cap ? sr.vp9MaxBitrateMbps : defaults.vp9MaxBitrateMbps,
      receiverJitterBufferMs: validJitterBuffer ? sr.receiverJitterBufferMs : defaults.receiverJitterBufferMs,
      resolutionPreference: typeof sr.resolutionPreference === "string" && RESOLUTION_VALUES.includes(sr.resolutionPreference) ? sr.resolutionPreference : defaults.resolutionPreference,
      fpsTarget: typeof sr.fpsTarget === "number" && FPS_VALUES.includes(sr.fpsTarget) ? sr.fpsTarget : defaults.fpsTarget,
      streamFpsCap: typeof sr.streamFpsCap === "number" && STREAM_FPS_CAP_VALUES.includes(sr.streamFpsCap) ? sr.streamFpsCap : defaults.streamFpsCap,
      codecPreference: typeof sr.codecPreference === "string" && CODEC_VALUES.includes(sr.codecPreference) ? sr.codecPreference : defaults.codecPreference,
      codecMode: typeof sr.codecMode === "string" && CODEC_MODE_VALUES.includes(sr.codecMode) ? sr.codecMode : defaults.codecMode,
      contentHint: typeof sr.contentHint === "string" && CONTENT_HINT_VALUES.includes(sr.contentHint) ? sr.contentHint : defaults.contentHint,
    };
  } catch (err) {
    if (err && err.code === "ENOENT") return defaults;
    throw err;
  }
}

// ── Per-board codec resolution (Phase 58 hotfix, 2026-06-28) ──
// Single source of truth for the EFFECTIVE codec, used by both the SSR host
// (resolveEncoderConfig) and server.mjs (board-switch restart decision).

const BOARD_ID_SAFE = /^[a-z0-9][a-z0-9_-]*$/i;

async function readActiveBoardIdForCodec(rootDir) {
  try {
    const raw = await readFile(path.join(rootDir, "config", "active-board.json"), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.boardId === "string" && BOARD_ID_SAFE.test(parsed.boardId)) {
      return parsed.boardId;
    }
  } catch { /* missing / unreadable → null */ }
  return null;
}

async function readBoardVideoCodec(rootDir, boardId) {
  if (!boardId || !BOARD_ID_SAFE.test(boardId)) return null;
  try {
    const raw = await readFile(path.join(rootDir, "config", "boards", `${boardId}.json`), "utf8");
    const parsed = JSON.parse(raw);
    const inner = parsed && typeof parsed === "object" ? (parsed.board ?? parsed) : null;
    const vc = inner?.videoCodec;
    if (typeof vc === "string" && CODEC_VALUES.includes(vc)) return vc;
  } catch { /* missing / unreadable → fall through to built-in add-on package */ }
  const builtinBoard = readBuiltinBoardPackageSync(rootDir, boardId);
  if (typeof builtinBoard?.videoCodec === "string" && CODEC_VALUES.includes(builtinBoard.videoCodec)) {
    return builtinBoard.videoCodec;
  }
  return null;
}

/**
 * Resolve the effective SSR codec, honoring the global codec MODE and (in
 * "board" mode) the active board's per-board codec, falling back to the
 * per-board default and finally CODEC_DEFAULT.
 *
 * @param {{rootDir?: string}} [opts]
 * @returns {Promise<"h264"|"vp9">}
 */
export async function resolveEffectiveCodec({ rootDir = process.cwd() } = {}) {
  let codecMode = CODEC_MODE_DEFAULT;
  try {
    const raw = await readFile(path.join(rootDir, "config", "global-defaults.json"), "utf8");
    const sr = JSON.parse(raw)?.serverRendering;
    if (sr && typeof sr.codecMode === "string" && CODEC_MODE_VALUES.includes(sr.codecMode)) {
      codecMode = sr.codecMode;
    }
  } catch { /* missing → board mode default */ }
  if (codecMode === "h264" || codecMode === "vp9") return codecMode;
  const boardId = await readActiveBoardIdForCodec(rootDir);
  return (await readBoardVideoCodec(rootDir, boardId)) || defaultCodecForBoard(boardId) || CODEC_DEFAULT;
}

/**
 * Read full global-defaults.json (for callers preparing a patch round-trip).
 * Returns `{}` on ENOENT.
 *
 * @param {object} opts
 * @param {string} opts.rootDir
 * @returns {Promise<object>}
 */
export async function readFullConfig({ rootDir }) {
  if (!rootDir) throw new Error("readFullConfig: rootDir is required");
  const filePath = path.join(rootDir, "config", "global-defaults.json");
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === "object" && !Array.isArray(parsed)) ? parsed : {};
  } catch (err) {
    if (err && err.code === "ENOENT") return {};
    throw err;
  }
}

/**
 * Write the full config back to disk. Used by callers who already
 * prepared the new shape via applyServerRenderingPatch.
 *
 * @param {object} opts
 * @param {string} opts.rootDir
 * @param {object} opts.fullConfig
 * @returns {Promise<void>}
 */
export async function writeFullConfig({ rootDir, fullConfig }) {
  if (!rootDir) throw new Error("writeFullConfig: rootDir is required");
  const filePath = path.join(rootDir, "config", "global-defaults.json");
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(fullConfig, null, 2)}\n`, "utf8");
}

// ── Phase-13-style debounced writer for the live-sync handler ──────────
//
// The live-sync `serverRendering-update` mutation may fire multiple times
// per second (rapid slider drags in Plan 05's UI). Debounce 200ms so the
// global-defaults.json write rate is bounded. Last-write-wins semantics.
let pendingTimer = null;
let pendingFullCfg = null;
let pendingRootDir = null;
let pendingResolvers = [];
const WRITE_DEBOUNCE_MS = 200;

/**
 * @param {object} opts
 * @param {string} opts.rootDir
 * @param {object} opts.fullConfig
 * @returns {Promise<void>}
 */
export function scheduleServerRenderingWrite({ rootDir, fullConfig }) {
  pendingRootDir = rootDir;
  pendingFullCfg = fullConfig;
  if (pendingTimer) clearTimeout(pendingTimer);
  return new Promise((resolve, reject) => {
    pendingResolvers.push({ resolve, reject });
    pendingTimer = setTimeout(async () => {
      pendingTimer = null;
      const cfg = pendingFullCfg;
      const root = pendingRootDir;
      const resolvers = pendingResolvers;
      pendingFullCfg = null;
      pendingRootDir = null;
      pendingResolvers = [];
      try {
        await writeFullConfig({ rootDir: root, fullConfig: cfg });
        for (const r of resolvers) r.resolve();
      } catch (err) {
        for (const r of resolvers) r.reject(err);
      }
    }, WRITE_DEBOUNCE_MS);
  });
}

/** Test-only reset for module-scoped debounce state. */
export function _resetServerRenderingWriterForTests() {
  if (pendingTimer) clearTimeout(pendingTimer);
  pendingTimer = null;
  pendingFullCfg = null;
  pendingRootDir = null;
  const resolvers = pendingResolvers;
  pendingResolvers = [];
  for (const r of resolvers) r.resolve();
}
