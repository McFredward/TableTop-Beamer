// TableTop Beamer Server Add-on SDK (v1.0.0)
// Official contract and helpers for community add-ons that integrate natively
// as selectable Boards inside TableTop Beamer's unified Dashboard & Projection shell.

import { readFile } from "node:fs/promises";
import path from "node:path";

export const ADDON_SDK_VERSION = "1.0.0";

const EXTENSION_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const ADDON_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,31}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_RELEASE_TAG_RE = /^[A-Za-z0-9._+-]{1,120}$/;
const SAFE_ASSET_NAME_RE = /^[A-Za-z0-9._-]{1,160}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
export const GITHUB_RELEASE_ASSET_URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/releases\/download\/([^/\s?#]+)\/([^/\s?#]+)$/;

/**
 * Normalize an author-chosen add-on version string (e.g. "1.0.0", "2.1", "2026.12", "v1.3-beta.1").
 * Returns the trimmed version string when valid, or "" otherwise.
 */
export function normalizeAddonVersion(raw) {
  if (typeof raw !== "string" && typeof raw !== "number") return "";
  const v = String(raw).trim();
  return ADDON_VERSION_RE.test(v) ? v : "";
}

export function normalizeAddonModelFileName(raw) {
  const cleaned = String(raw || "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleaned || cleaned.length > 200 || cleaned.includes("\0")) return "";
  const parts = cleaned.split("/");
  if (parts.some(p => !p || p === "." || p === ".." || /[\r\n]/.test(p))) return "";
  return parts.join("/");
}

function slugifyModelId(raw) {
  return String(raw || "")
    .toLowerCase()
    .replace(/\.[^.]+$/, "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

/**
 * Resolve a model's HTTPS GitHub Release download URL given a fallback repository.
 */
export function resolveAddonModelUrl(model, fallbackRepository = "") {
  if (!model || typeof model !== "object") return "";
  if (typeof model.url === "string" && model.url.trim()) {
    return model.url.trim();
  }
  const repo = (typeof model.repository === "string" && model.repository.trim())
    || (typeof fallbackRepository === "string" && fallbackRepository.trim())
    || "";
  const tag = typeof model.releaseTag === "string" ? model.releaseTag.trim() : "";
  const asset = typeof model.asset === "string" ? model.asset.trim() : "";
  if (REPO_RE.test(repo) && SAFE_RELEASE_TAG_RE.test(tag) && SAFE_ASSET_NAME_RE.test(asset)) {
    return `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(asset)}`;
  }
  return "";
}

/**
 * Normalize an add-on's declarative `models` list (GitHub Release weights/assets
 * downloaded automatically into `extensions/<id>-data/` with SHA-256 verification).
 */
export function defineAddonModels(addonId, rawModels, { repository = "" } = {}) {
  if (!Array.isArray(rawModels) || rawModels.length === 0) return [];
  const defaultRepo = REPO_RE.test(String(repository || "").trim()) ? String(repository).trim() : "";
  const out = [];
  const seen = new Set();
  for (let i = 0; i < Math.min(rawModels.length, 16); i += 1) {
    const raw = rawModels[i];
    if (!raw || typeof raw !== "object") continue;

    let url = typeof raw.url === "string" ? raw.url.trim() : "";
    let repo = typeof raw.repository === "string" && REPO_RE.test(raw.repository.trim())
      ? raw.repository.trim()
      : defaultRepo;
    let releaseTag = typeof raw.releaseTag === "string" && SAFE_RELEASE_TAG_RE.test(raw.releaseTag.trim())
      ? raw.releaseTag.trim()
      : "";
    let asset = typeof raw.asset === "string" && SAFE_ASSET_NAME_RE.test(raw.asset.trim())
      ? raw.asset.trim()
      : "";

    if (url) {
      const m = GITHUB_RELEASE_ASSET_URL_RE.exec(url);
      if (m) {
        if (!repo) repo = m[1];
        if (!releaseTag) {
          try { releaseTag = decodeURIComponent(m[2]); } catch { releaseTag = m[2]; }
        }
        if (!asset) {
          try { asset = decodeURIComponent(m[3]); } catch { asset = m[3]; }
        }
      }
    } else if (repo && releaseTag && asset) {
      url = `https://github.com/${repo}/releases/download/${encodeURIComponent(releaseTag)}/${encodeURIComponent(asset)}`;
    }

    const fileName = normalizeAddonModelFileName(raw.fileName || asset || "");
    if (!fileName) continue;
    const baseId = typeof raw.id === "string" && EXTENSION_ID_RE.test(raw.id.trim().toLowerCase())
      ? raw.id.trim().toLowerCase()
      : (slugifyModelId(asset || fileName || raw.name) || `model-${i + 1}`);
    if (seen.has(baseId)) continue;
    seen.add(baseId);

    const name = typeof raw.name === "string" && raw.name.trim()
      ? raw.name.trim().slice(0, 80)
      : (asset || baseId);
    const sha256Raw = typeof raw.sha256 === "string" ? raw.sha256.trim().toLowerCase() : "";
    const sha256 = SHA256_HEX_RE.test(sha256Raw) ? sha256Raw : "";
    const sizeNum = Number(raw.sizeBytes);
    const sizeBytes = Number.isFinite(sizeNum) && sizeNum > 0 ? Math.round(sizeNum) : null;

    out.push({
      id: baseId,
      name,
      ...(repo ? { repository: repo } : {}),
      ...(releaseTag ? { releaseTag } : {}),
      ...(asset ? { asset } : {}),
      ...(url ? { url } : {}),
      fileName,
      ...(sha256 ? { sha256 } : {}),
      ...(sizeBytes ? { sizeBytes } : {}),
      required: raw.required !== false,
    });
  }
  return out;
}
const ALLOWED_SETTINGS_TABS = new Set([
  "board",
  "rooms",
  "areas",
  "objects",
  "animations",
  "projection",
  "system",
  "ai",
  "addons",
]);
const DEFAULT_DISABLED_SETTINGS_TABS = Object.freeze(["rooms", "areas", "objects", "animations"]);
const BUILTIN_AI_MODULE_IDS = new Set(["xeno", "vision", "i2v", "inpaint"]);
const ALLOWED_AI_SCOPE_KINDS = new Set(["cloud", "local", "gpu"]);
const ALLOWED_CALIBRATION_MODES = new Set(["table", "board"]);

const MIME_BY_EXT = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".wasm": "application/wasm",
  ".onnx": "application/octet-stream",
});

/**
 * Normalize an add-on route path (must live under `/extensions/<id>/` with no traversal).
 */
export function normalizeAddonRoutePath(addonId, rawPath) {
  if (typeof rawPath !== "string" || !EXTENSION_ID_RE.test(String(addonId || ""))) return null;
  const trimmed = rawPath.trim();
  const prefix = `/extensions/${addonId}/`;
  if (!trimmed.startsWith(prefix)) return null;
  if (/[\s\0\\]/.test(trimmed) || trimmed.includes("..")) return null;
  return trimmed;
}

/**
 * Normalize a virtual Board definition declared by an add-on.
 * Installed add-ons that declare a board appear directly in the Boards dropdown
 * and mount their custom UI inside TableTop Beamer's unified Dashboard & Stage.
 */
export function defineAddonBoard(addonId, rawBoard) {
  if (!rawBoard || typeof rawBoard !== "object") return null;
  const id = typeof rawBoard.id === "string" && EXTENSION_ID_RE.test(rawBoard.id.trim().toLowerCase())
    ? rawBoard.id.trim().toLowerCase()
    : addonId;
  if (!EXTENSION_ID_RE.test(id)) {
    throw new Error(`Invalid add-on board id '${id}'.`);
  }
  const name = typeof rawBoard.name === "string" && rawBoard.name.trim()
    ? rawBoard.name.trim().slice(0, 80)
    : id;
  const subtitle = typeof rawBoard.subtitle === "string" ? rawBoard.subtitle.trim().slice(0, 120) : "";
  const aspectW = Number(rawBoard.aspectRatio?.[0]);
  const aspectH = Number(rawBoard.aspectRatio?.[1]);
  const imageWidth = Number.isFinite(aspectW) && aspectW > 0 ? Math.round(aspectW * 100) : 1600;
  const imageHeight = Number.isFinite(aspectH) && aspectH > 0 ? Math.round(aspectH * 100) : 900;
  const surfaceColor = typeof rawBoard.surfaceColor === "string" && /^#[0-9a-f]{6}$/i.test(rawBoard.surfaceColor.trim())
    ? rawBoard.surfaceColor.trim()
    : "#000000";

  const disabledSettingsTabs = Array.isArray(rawBoard.disabledSettingsTabs)
    ? [...new Set(rawBoard.disabledSettingsTabs.map(t => String(t || "").trim().toLowerCase()).filter(t => ALLOWED_SETTINGS_TABS.has(t) && t !== "board" && t !== "addons"))]
    : [...DEFAULT_DISABLED_SETTINGS_TABS];

  const camRaw = rawBoard.camera && typeof rawBoard.camera === "object" ? rawBoard.camera : {};
  const rawCamMode = typeof camRaw.mode === "string" ? camRaw.mode.trim().toLowerCase() : "";
  const isLiveCam = rawCamMode === "live" || camRaw.highRes === false || camRaw.liveFpsControl === true;
  const camFps = Number(camRaw.fps);
  const defaultFps = isLiveCam ? 10 : 2;
  const resolvedFps = Number.isFinite(camFps) && camFps >= 1 && camFps <= 20 ? Math.round(camFps) : defaultFps;
  const camera = {
    mode: isLiveCam ? "live" : "highres",
    highRes: isLiveCam
      ? (typeof camRaw.highRes === "boolean" ? camRaw.highRes : resolvedFps <= 2)
      : (camRaw.highRes !== false),
    fps: resolvedFps,
    liveFpsControl: isLiveCam ? (camRaw.liveFpsControl !== false) : Boolean(camRaw.liveFpsControl),
  };

  const rawCalMode = typeof rawBoard.calibrationMode === "string"
    ? rawBoard.calibrationMode.trim().toLowerCase()
    : "";
  const calibrationMode = ALLOWED_CALIBRATION_MODES.has(rawCalMode) ? rawCalMode : "table";

  return {
    id,
    name,
    subtitle,
    imageWidth,
    imageHeight,
    surfaceColor,
    camera,
    calibrationMode,
    disabledSettingsTabs,
    hasCustomStage: rawBoard.hasCustomStage !== false,
    hideClassicBoardPanels: rawBoard.hideClassicBoardPanels !== false,
    hideWargameDock: rawBoard.hideWargameDock !== false,
    hideXenoAiPanel: rawBoard.hideXenoAiPanel !== false,
    hideCameraEffectsSwitch: rawBoard.hideCameraEffectsSwitch !== false,
    showPlatformFeatures: rawBoard.showPlatformFeatures === true,
    projectionManagedByAddon: rawBoard.projectionManagedByAddon === true,
  };
}

/**
 * Normalize optional Settings contributions declared by an add-on (`settings.ai`, `settings.board`, `settings.system`).
 */
export function defineAddonSettings(addonId, rawSettings, { name = addonId, legacySettingsModule = null } = {}) {
  const src = rawSettings && typeof rawSettings === "object" ? rawSettings : {};
  let ai = null;
  if (src.ai && typeof src.ai === "object") {
    const mod = normalizeAddonRoutePath(addonId, src.ai.module);
    const rawId = typeof src.ai.id === "string" && src.ai.id.trim()
      ? src.ai.id.trim().toLowerCase()
      : `${addonId}-ai`;
    const scopeKind = ALLOWED_AI_SCOPE_KINDS.has(String(src.ai.scopeKind || "").trim().toLowerCase())
      ? String(src.ai.scopeKind).trim().toLowerCase()
      : "cloud";
    const defaultScopeLabel = scopeKind === "gpu" ? "Runs on your GPU" : (scopeKind === "local" ? "Local · GPU / CPU" : "Cloud");
    if (mod && EXTENSION_ID_RE.test(rawId) && !BUILTIN_AI_MODULE_IDS.has(rawId)) {
      ai = {
        id: rawId,
        title: typeof src.ai.title === "string" && src.ai.title.trim() ? src.ai.title.trim().slice(0, 64) : `${name} AI`,
        subtitle: typeof src.ai.subtitle === "string" ? src.ai.subtitle.trim().slice(0, 140) : "",
        scopeLabel: typeof src.ai.scopeLabel === "string" && src.ai.scopeLabel.trim()
          ? src.ai.scopeLabel.trim().slice(0, 32)
          : defaultScopeLabel,
        scopeKind,
        usesSharedModelAccess: src.ai.usesSharedModelAccess !== false && scopeKind === "cloud",
        module: mod,
      };
    }
  }
  const board = normalizeAddonRoutePath(addonId, src.board ?? legacySettingsModule);
  const system = normalizeAddonRoutePath(addonId, src.system);
  if (!ai && !board && !system) return null;
  return {
    ...(ai ? { ai } : {}),
    ...(board ? { board } : {}),
    ...(system ? { system } : {}),
  };
}

/**
 * Validate and normalize an add-on manifest exported from `extensions/<id>/index.mjs`.
 */
export function validateAddonManifest(raw) {
  const errors = [];
  if (!raw || typeof raw !== "object") {
    return { ok: false, errors: ["Manifest must export a default object."] };
  }
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!EXTENSION_ID_RE.test(id)) {
    errors.push("`id` must be lowercase alphanumeric + hyphens (1-64 chars), e.g. 'my-addon'.");
  }
  if (typeof raw.name !== "string" || !raw.name.trim()) {
    errors.push("`name` must be a non-empty string.");
  }
  if (!normalizeAddonVersion(raw.version)) {
    errors.push("`version` must be a non-empty version string chosen by the add-on (e.g. '1.0.0', '2.1', '2026.12').");
  }
  if (typeof raw.handleAction !== "function") {
    errors.push("`handleAction(action, payload, ctx)` must be a function.");
  }
  if (raw.handleRequest !== undefined && typeof raw.handleRequest !== "function") {
    errors.push("`handleRequest(req, res, hostApi)` must be a function when provided.");
  }
  if (raw.init !== undefined && typeof raw.init !== "function") {
    errors.push("`init(hostApi)` must be a function when provided.");
  }
  if (raw.dispose !== undefined && typeof raw.dispose !== "function") {
    errors.push("`dispose()` must be a function when provided.");
  }

  for (const field of ["dashboardModule", "outputModule", "outputScript", "settingsModule", "openPath"]) {
    if (raw[field] !== undefined && raw[field] !== null) {
      if (!normalizeAddonRoutePath(id, raw[field])) {
        errors.push(`\`${field}\` must start with '/extensions/${id}/' and contain no '..' or spaces.`);
      }
    }
  }

  if (raw.board !== undefined && raw.board !== null) {
    if (typeof raw.board !== "object") {
      errors.push("`board` must be an object descriptor.");
    } else {
      if (raw.board.id !== undefined && !EXTENSION_ID_RE.test(String(raw.board.id).trim().toLowerCase())) {
        errors.push("`board.id` must be lowercase alphanumeric + hyphens.");
      }
      if (raw.board.calibrationMode !== undefined && !ALLOWED_CALIBRATION_MODES.has(String(raw.board.calibrationMode).trim().toLowerCase())) {
        errors.push("`board.calibrationMode` must be 'table' or 'board'.");
      }
    }
  }

  if (raw.settings !== undefined && raw.settings !== null) {
    if (typeof raw.settings !== "object") {
      errors.push("`settings` must be an object descriptor.");
    } else {
      if (raw.settings.ai !== undefined && raw.settings.ai !== null) {
        if (typeof raw.settings.ai !== "object") {
          errors.push("`settings.ai` must be an object with `{ id, title, module }`.");
        } else {
          if (!normalizeAddonRoutePath(id, raw.settings.ai.module)) {
            errors.push(`\`settings.ai.module\` must start with '/extensions/${id}/' and contain no '..' or spaces.`);
          }
          if (raw.settings.ai.id !== undefined) {
            const aiId = String(raw.settings.ai.id || "").trim().toLowerCase();
            if (!EXTENSION_ID_RE.test(aiId)) {
              errors.push("`settings.ai.id` must be lowercase alphanumeric + hyphens.");
            } else if (BUILTIN_AI_MODULE_IDS.has(aiId)) {
              errors.push(`\`settings.ai.id\` cannot collide with built-in AI module '${aiId}'.`);
            }
          }
          if (raw.settings.ai.scopeKind !== undefined && !ALLOWED_AI_SCOPE_KINDS.has(String(raw.settings.ai.scopeKind).trim().toLowerCase())) {
            errors.push("`settings.ai.scopeKind` must be 'cloud', 'local', or 'gpu'.");
          }
        }
      }
      for (const sField of ["board", "system"]) {
        if (raw.settings[sField] !== undefined && raw.settings[sField] !== null && !normalizeAddonRoutePath(id, raw.settings[sField])) {
          errors.push(`\`settings.${sField}\` must start with '/extensions/${id}/' and contain no '..' or spaces.`);
        }
      }
    }
  }

  if (raw.models !== undefined && raw.models !== null) {
    if (!Array.isArray(raw.models)) {
      errors.push("`models` must be an array of GitHub Release model descriptors.");
    } else if (raw.models.length > 16) {
      errors.push("`models` cannot declare more than 16 entries.");
    } else {
      const seenModelIds = new Set();
      for (let i = 0; i < raw.models.length; i += 1) {
        const m = raw.models[i];
        const prefix = `models[${i}]`;
        if (!m || typeof m !== "object") {
          errors.push(`\`${prefix}\` must be an object.`);
          continue;
        }
        if (m.id !== undefined) {
          const mid = String(m.id || "").trim().toLowerCase();
          if (!EXTENSION_ID_RE.test(mid)) {
            errors.push(`\`${prefix}.id\` must be lowercase alphanumeric + hyphens.`);
          } else if (seenModelIds.has(mid)) {
            errors.push(`Duplicate model id '${mid}' in \`models\`.`);
          } else {
            seenModelIds.add(mid);
          }
        }
        if (m.repository !== undefined && !REPO_RE.test(String(m.repository || "").trim())) {
          errors.push(`\`${prefix}.repository\` must be in 'owner/repo' format.`);
        }
        const hasUrl = typeof m.url === "string" && m.url.trim().length > 0;
        const hasReleasePair = Boolean(m.releaseTag || m.asset);
        if (hasUrl) {
          if (!GITHUB_RELEASE_ASSET_URL_RE.test(m.url.trim())) {
            errors.push(`\`${prefix}.url\` must be a GitHub Release download URL ('https://github.com/<owner>/<repo>/releases/download/<tag>/<asset>').`);
          }
        } else if (hasReleasePair) {
          if (!SAFE_RELEASE_TAG_RE.test(String(m.releaseTag || "").trim())) {
            errors.push(`\`${prefix}.releaseTag\` must be a valid GitHub Release tag (e.g. 'v1.0.0').`);
          }
          if (!SAFE_ASSET_NAME_RE.test(String(m.asset || "").trim())) {
            errors.push(`\`${prefix}.asset\` must be a valid release asset filename (e.g. 'model.onnx').`);
          }
        } else {
          errors.push(`\`${prefix}\` must specify either \`releaseTag\` + \`asset\` or a GitHub Release \`url\`.`);
        }
        if (m.fileName !== undefined && !normalizeAddonModelFileName(m.fileName)) {
          errors.push(`\`${prefix}.fileName\` must be a safe relative path inside extensions/<id>-data/.`);
        }
        if (m.sha256 !== undefined && m.sha256 !== "" && !SHA256_HEX_RE.test(String(m.sha256).trim().toLowerCase())) {
          errors.push(`\`${prefix}.sha256\` must be a 64-character lowercase hex SHA-256 digest.`);
        }
        if (m.sizeBytes !== undefined && m.sizeBytes !== null) {
          const sz = Number(m.sizeBytes);
          if (!Number.isFinite(sz) || sz <= 0) {
            errors.push(`\`${prefix}.sizeBytes\` must be a positive number.`);
          }
        }
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Helper to define a valid TableTop Beamer add-on manifest in `extensions/<id>/index.mjs`.
 */
export function defineAddon(spec) {
  const check = validateAddonManifest(spec);
  if (!check.ok) {
    throw new Error(`Invalid add-on manifest: ${check.errors.join(" ")}`);
  }
  const id = spec.id.trim();
  const board = spec.board ? defineAddonBoard(id, spec.board) : null;
  const settings = defineAddonSettings(id, spec.settings, {
    name: spec.name.trim(),
    legacySettingsModule: spec.settingsModule,
  });
  const models = defineAddonModels(id, spec.models, {
    repository: typeof spec.repository === "string" ? spec.repository : "",
  });
  const outputModule = normalizeAddonRoutePath(id, spec.outputModule ?? spec.outputScript);
  return {
    sdkVersion: spec.sdkVersion || ADDON_SDK_VERSION,
    id,
    name: spec.name.trim().slice(0, 80),
    version: normalizeAddonVersion(spec.version),
    description: String(spec.description || "").slice(0, 280),
    category: String(spec.category || "game").slice(0, 32),
    actions: Array.isArray(spec.actions) ? spec.actions : [],
    board,
    settings,
    models,
    dashboardModule: normalizeAddonRoutePath(id, spec.dashboardModule),
    settingsModule: settings?.board ?? normalizeAddonRoutePath(id, spec.settingsModule),
    outputModule,
    outputScript: outputModule,
    openPath: normalizeAddonRoutePath(id, spec.openPath),
    handleAction: spec.handleAction,
    ...(typeof spec.handleRequest === "function" ? { handleRequest: spec.handleRequest } : {}),
    ...(typeof spec.init === "function" ? { init: spec.init } : {}),
    ...(typeof spec.dispose === "function" ? { dispose: spec.dispose } : {}),
  };
}

/**
 * Returns the persistent add-on data directory (`extensions/<id>-data/`) that
 * sits beside the code folder so updates and removals preserve user data.
 */
export function getAddonDataDir(addonId, extensionsDir = path.join(process.cwd(), "extensions")) {
  if (!EXTENSION_ID_RE.test(String(addonId || ""))) {
    throw new Error(`Invalid add-on id '${addonId}'.`);
  }
  return path.join(extensionsDir, `${addonId}-data`);
}

/**
 * Resolve the absolute on-disk path for a declared model file inside `extensions/<id>-data/`.
 * Rejects path traversal outside the add-on's data directory.
 */
export function resolveAddonModelPath(addonId, modelOrFileName, extensionsDir = path.join(process.cwd(), "extensions")) {
  const dataDir = path.resolve(getAddonDataDir(addonId, extensionsDir));
  const rawFile = typeof modelOrFileName === "string" ? modelOrFileName : modelOrFileName?.fileName;
  const rel = normalizeAddonModelFileName(rawFile);
  if (!rel) {
    throw new Error(`Invalid model fileName '${rawFile || ""}'.`);
  }
  const resolved = path.resolve(dataDir, rel);
  if (!resolved.startsWith(dataDir + path.sep)) {
    throw new Error(`Model fileName escapes add-on data directory: '${rel}'.`);
  }
  return resolved;
}

/**
 * Strict loopback check for local-only add-on routes (hardware/camera/mic/CLI).
 */
export function isLocalRequest(req) {
  if (req?.headers?.["x-forwarded-for"] || req?.headers?.["x-real-ip"]) return false;
  const addr = req?.socket?.remoteAddress || "";
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

/**
 * Build a safe static file handler that serves ONLY explicitly allowed files
 * inside a single client directory (e.g. `page/`), blocking traversal and
 * keeping server code, manifests, and `-data/` closed.
 */
export function createStaticAssetHandler({
  baseUrl,
  rootDir,
  allowedExtensions = [".html", ".js", ".css", ".svg", ".png", ".jpg", ".webp", ".json"],
  indexFile = null,
  cacheControl = "no-store",
} = {}) {
  if (!baseUrl || !baseUrl.endsWith("/")) {
    throw new Error("createStaticAssetHandler requires baseUrl ending with '/'.");
  }
  const resolvedRoot = path.resolve(rootDir);
  const extSet = new Set(allowedExtensions.map(e => (e.startsWith(".") ? e.toLowerCase() : `.${e.toLowerCase()}`)));
  const SAFE_SEGMENT = /^[a-z0-9][a-z0-9._-]*$/i;

  return async function serveStaticAsset(req, res) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      req.resume();
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" }).end("method not allowed");
      return true;
    }
    const pathname = new URL(req.url || "/", "http://localhost").pathname;
    if (!pathname.startsWith(baseUrl)) {
      req.resume();
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("not found");
      return true;
    }
    let rel = pathname.slice(baseUrl.length);
    if (!rel && indexFile) rel = indexFile;
    const segments = rel.split("/").filter(Boolean);
    if (segments.length === 0 || segments.some(seg => !SAFE_SEGMENT.test(seg) || seg === "." || seg === "..")) {
      req.resume();
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("not found");
      return true;
    }
    const ext = path.extname(segments[segments.length - 1]).toLowerCase();
    if (!extSet.has(ext)) {
      req.resume();
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("not found");
      return true;
    }
    const filePath = path.resolve(resolvedRoot, ...segments);
    const relativeCheck = path.relative(resolvedRoot, filePath);
    if (relativeCheck.startsWith("..") || path.isAbsolute(relativeCheck)) {
      req.resume();
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("not found");
      return true;
    }
    const data = await readFile(filePath).catch(() => null);
    req.resume();
    if (!data) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("not found");
      return true;
    }
    res.writeHead(200, {
      "Content-Type": MIME_BY_EXT[ext] || "application/octet-stream",
      "Content-Length": data.length,
      "Cache-Control": cacheControl,
    });
    res.end(req.method === "HEAD" ? undefined : data);
    return true;
  };
}

/**
 * Build a canonical TableTop Beamer board object for a registered add-on board.
 * Lives purely in memory (never written to `config/boards/*.json`).
 */
export function buildVirtualAddonBoard(addonMeta) {
  const board = addonMeta?.board;
  if (!board) return null;
  const w = board.imageWidth || 1600;
  const h = board.imageHeight || 900;
  const fill = board.surfaceColor || "#000000";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="100%" height="100%" fill="${fill}"/></svg>`;
  const imageSrc = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

  return {
    schema: "tt-beamer.board.v2",
    boardId: board.id,
    metadata: {
      name: board.name,
      subtitle: board.subtitle || "",
      imageSrc,
      imageWidth: w,
      imageHeight: h,
      source: "addon",
      addonId: addonMeta.id,
      builtin: false,
      exportable: false,
      deletable: false,
    },
    roomCatalog: [],
    roomClusters: [],
    platform: {
      schema: "tt-beamer.platform.v1",
      gameCategory: "addon",
      features: {
        physicalScale: false,
        measuringTools: false,
        layers: false,
        terrainOcclusion3d: false,
        tableHud: false,
      },
      ...(board.calibrationMode === "table" ? {
        surface: {
          backgroundMode: "blank",
          tableShape: { fitMode: "table-shape", detectedKind: "unknown", contour: null },
        },
      } : {}),
      addon: {
        id: addonMeta.id,
        name: addonMeta.name,
        version: addonMeta.version,
        board,
        settings: addonMeta.settings || null,
        dashboardModule: addonMeta.dashboardModule || null,
        settingsModule: addonMeta.settingsModule || null,
        outputModule: addonMeta.outputModule || addonMeta.outputScript || null,
      },
    },
    insideFx: { animations: [] },
    outsideFx: { enabled: false, animations: [] },
    roomFx: { animations: [] },
  };
}
