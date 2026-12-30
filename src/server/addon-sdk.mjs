// TableTop Beamer Server Add-on SDK (v1.3.0)
// Official contract and helpers for community and built-in add-ons that integrate
// natively as selectable Boards inside TableTop Beamer's unified Dashboard,
// Vision, Audio & Projection shell.

import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

export const ADDON_SDK_VERSION = "1.3.0";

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
  ".gif": "image/gif",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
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

function normalizeAddonBoardRooms(rawRooms) {
  if (!Array.isArray(rawRooms) || rawRooms.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < Math.min(rawRooms.length, 500); i += 1) {
    const r = rawRooms[i];
    if (!r || typeof r !== "object") continue;
    const rid = String(r.id || "").trim().slice(0, 80);
    if (!rid || seen.has(rid)) continue;
    const name = String(r.name || r.label || rid).trim().slice(0, 120);
    let polygon;
    if (Array.isArray(r.polygon) && r.polygon.length >= 3) {
      const pts = r.polygon
        .map(pt => (Array.isArray(pt) && pt.length >= 2 && Number.isFinite(Number(pt[0])) && Number.isFinite(Number(pt[1]))
          ? [Number(pt[0]), Number(pt[1])]
          : null))
        .filter(Boolean);
      if (pts.length >= 3) polygon = pts;
    }
    const x = Number.isFinite(Number(r.x)) ? Number(r.x) : undefined;
    const y = Number.isFinite(Number(r.y)) ? Number(r.y) : undefined;
    if (!polygon && (x === undefined || y === undefined)) continue;
    seen.add(rid);
    const radius = Number.isFinite(Number(r.radius)) && Number(r.radius) > 0 ? Number(r.radius) : undefined;
    out.push({
      id: rid,
      name,
      ...(polygon ? { polygon } : {}),
      ...(x !== undefined ? { x } : {}),
      ...(y !== undefined ? { y } : {}),
      ...(radius !== undefined ? { radius } : {}),
      ...(r.meta && typeof r.meta === "object" ? { meta: r.meta } : {}),
    });
  }
  return out;
}

function normalizeAddonBoardClusters(rawClusters, roomIdsSet) {
  if (!Array.isArray(rawClusters) || rawClusters.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < Math.min(rawClusters.length, 100); i += 1) {
    const c = rawClusters[i];
    if (!c || typeof c !== "object") continue;
    const cid = String(c.clusterId || c.id || "").trim().slice(0, 80);
    if (!cid || seen.has(cid)) continue;
    const roomIds = (Array.isArray(c.roomIds) ? c.roomIds : [])
      .map(v => String(v || "").trim())
      .filter(v => v && roomIdsSet.has(v));
    if (!roomIds.length) continue;
    seen.add(cid);
    out.push({
      clusterId: cid,
      name: String(c.name || cid).trim().slice(0, 80),
      roomIds: [...new Set(roomIds)],
    });
  }
  return out;
}

function normalizeAddonBoardImageSrc(addonId, rawSrc) {
  if (typeof rawSrc !== "string") return "";
  const trimmed = rawSrc.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("data:image/svg+xml;")) return trimmed;
  if (trimmed.startsWith("/config/boards/assets/") && !trimmed.includes("..") && !/[\s\0\\]/.test(trimmed)) return trimmed;
  return normalizeAddonRoutePath(addonId, trimmed) || "";
}

const SOUND_REF_FIELDS = Object.freeze([
  "soundAssetRef",
  "shutdownSoundAssetRef",
  "backgroundSoundAssetRef",
  "clusterSoundAssetRef",
  "clusterShutdownSoundAssetRef",
]);
const ALLOWED_AUDIO_EXTS = Object.freeze([".mp3", ".wav", ".ogg", ".m4a"]);

function isAllowedBoardAssetPath(addonId, rawPath, allowedExts) {
  if (typeof rawPath !== "string") return false;
  const trimmed = rawPath.trim();
  if (!trimmed || /[\s\0\\]/.test(trimmed) || trimmed.includes("..")) return false;
  const lower = trimmed.toLowerCase();
  if (!allowedExts.some(ext => lower.endsWith(ext))) return false;
  if (trimmed.startsWith("/resources/")) return true;
  return Boolean(normalizeAddonRoutePath(addonId, trimmed));
}

function normalizeAddonBoardPlayAreas(rawAreas) {
  if (!Array.isArray(rawAreas) || rawAreas.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < Math.min(rawAreas.length, 32); i += 1) {
    const a = rawAreas[i];
    if (!a || typeof a !== "object") continue;
    const aid = String(a.id || `play-area-${i + 1}`).trim().slice(0, 80);
    if (!aid || seen.has(aid)) continue;
    const normPoly = (pts) => (Array.isArray(pts)
      ? pts.map(p => (Array.isArray(p) && p.length >= 2 && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1]))
        ? [Number(p[0]), Number(p[1])]
        : null)).filter(Boolean)
      : []);
    const polygon = normPoly(a.polygon);
    if (polygon.length < 3) continue;
    seen.add(aid);
    const holes = Array.isArray(a.holes)
      ? a.holes.map(normPoly).filter(ring => ring.length >= 3)
      : [];
    out.push({
      id: aid,
      name: String(a.name || aid).trim().slice(0, 80),
      ...(typeof a.kind === "string" && a.kind.trim() ? { kind: a.kind.trim().slice(0, 32) } : {}),
      polygon,
      ...(holes.length ? { holes } : {}),
    });
  }
  return out;
}

function normalizeAddonFxAnimation(addonId, rawAnim, index) {
  if (!rawAnim || typeof rawAnim !== "object") return null;
  const id = String(rawAnim.id || `anim-${index + 1}`).trim().slice(0, 80);
  if (!id) return null;
  const rawType = String(rawAnim.assetType || "coded").trim().toLowerCase();
  const assetType = rawType === "gif" || rawType === "mp4" ? rawType : "coded";
  const out = { ...rawAnim, id, name: String(rawAnim.name || id).trim().slice(0, 80), assetType };
  if (assetType === "gif" || assetType === "mp4") {
    const expectedExt = assetType === "mp4" ? [".mp4"] : [".gif"];
    if (!isAllowedBoardAssetPath(addonId, rawAnim.assetRef, expectedExt)) return null;
    out.assetRef = String(rawAnim.assetRef).trim();
  } else if (typeof rawAnim.assetRef === "string") {
    out.assetRef = rawAnim.assetRef.trim().slice(0, 80);
  }
  for (const field of SOUND_REF_FIELDS) {
    if (rawAnim[field] === undefined || rawAnim[field] === null || rawAnim[field] === "" || rawAnim[field] === "none") continue;
    if (isAllowedBoardAssetPath(addonId, rawAnim[field], ALLOWED_AUDIO_EXTS)) {
      out[field] = String(rawAnim[field]).trim();
    } else {
      out[field] = "none";
    }
  }
  return out;
}

function normalizeAddonFxProfile(addonId, rawProfile, { includeEnabled = false } = {}) {
  if (!rawProfile || typeof rawProfile !== "object") {
    return includeEnabled ? { enabled: false, animations: [] } : { animations: [] };
  }
  const list = Array.isArray(rawProfile) ? rawProfile : (Array.isArray(rawProfile.animations) ? rawProfile.animations : []);
  const animations = [];
  const seen = new Set();
  for (let i = 0; i < Math.min(list.length, 64); i += 1) {
    const norm = normalizeAddonFxAnimation(addonId, list[i], i);
    if (!norm || seen.has(norm.id)) continue;
    seen.add(norm.id);
    animations.push(norm);
  }
  const out = Array.isArray(rawProfile) ? { animations } : { ...rawProfile, animations };
  if (includeEnabled) out.enabled = rawProfile.enabled === true;
  if (typeof out.selectedAnimationId === "string") {
    out.selectedAnimationId = out.selectedAnimationId.trim().slice(0, 80);
  }
  return out;
}

function normalizeAddonDefaultAnimations(addonId, boardId, rawDefaults) {
  if (!Array.isArray(rawDefaults) || rawDefaults.length === 0) return [];
  const out = [];
  for (let i = 0; i < Math.min(rawDefaults.length, 128); i += 1) {
    const entry = rawDefaults[i];
    if (!entry || typeof entry !== "object") continue;
    const scope = String(entry.scope || "room").trim().toLowerCase();
    if (!["room", "cluster", "global"].includes(scope)) continue;
    const type = String(entry.type || "").trim().slice(0, 80);
    if (!type) continue;
    const copy = { ...entry, scope, type, boardId };
    if (typeof copy.soundAssetRef === "string" && copy.soundAssetRef && copy.soundAssetRef !== "none") {
      copy.soundAssetRef = isAllowedBoardAssetPath(addonId, copy.soundAssetRef, ALLOWED_AUDIO_EXTS)
        ? copy.soundAssetRef.trim()
        : "none";
    }
    if (copy.roomAssetType === "gif" || copy.roomAssetType === "mp4") {
      const ext = copy.roomAssetType === "mp4" ? [".mp4"] : [".gif"];
      if (!isAllowedBoardAssetPath(addonId, copy.roomAssetRef, ext)) continue;
      copy.roomAssetRef = String(copy.roomAssetRef).trim();
    }
    out.push(copy);
  }
  return out;
}

export function defineAddonCameraModels(rawModels, { repository = "" } = {}) {
  if (!Array.isArray(rawModels) || rawModels.length === 0) return [];
  const defaultRepo = typeof repository === "string" && REPO_RE.test(repository.trim()) ? repository.trim() : "";
  const out = [];
  const seen = new Set();
  for (let i = 0; i < Math.min(rawModels.length, 8); i += 1) {
    const m = rawModels[i];
    if (!m || typeof m !== "object") continue;
    const mid = typeof m.id === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(m.id.trim())
      ? m.id.trim()
      : "";
    if (!mid || seen.has(mid)) continue;
    seen.add(mid);
    const modelRepo = typeof m.repository === "string" && REPO_RE.test(m.repository.trim())
      ? m.repository.trim()
      : defaultRepo;
    const classes = Array.isArray(m.classes)
      ? [...new Set(m.classes.map(c => String(c || "").trim()).filter(Boolean))].slice(0, 128)
      : [];
    const checkpoints = Array.isArray(m.checkpoints)
      ? m.checkpoints.filter(c => c && typeof c === "object").map(c => {
        const cpRepo = typeof c.repository === "string" && REPO_RE.test(c.repository.trim())
          ? c.repository.trim()
          : modelRepo;
        return { ...c, ...(cpRepo ? { repository: cpRepo } : {}) };
      })
      : [];
    out.push({
      id: mid,
      name: String(m.name || mid).trim().slice(0, 80),
      ...(modelRepo ? { repository: modelRepo } : {}),
      ...(m.effectAliases && typeof m.effectAliases === "object" ? { effectAliases: m.effectAliases } : {}),
      classes,
      checkpoints,
    });
  }
  return out;
}

/**
 * Normalize a virtual Board definition declared by an add-on.
 * Installed add-ons that declare a board appear directly in the Boards dropdown
 * and mount their custom UI inside TableTop Beamer's unified Dashboard & Stage.
 */
export function defineAddonBoard(addonId, rawBoard) {
  if (!rawBoard || typeof rawBoard !== "object") return null;
  const srcBoard = rawBoard.rawBoard && typeof rawBoard.rawBoard === "object" ? rawBoard.rawBoard : null;
  const effectiveRawId = rawBoard.id ?? srcBoard?.boardId;
  const id = typeof effectiveRawId === "string" && EXTENSION_ID_RE.test(effectiveRawId.trim().toLowerCase())
    ? effectiveRawId.trim().toLowerCase()
    : addonId;
  if (!EXTENSION_ID_RE.test(id)) {
    throw new Error(`Invalid add-on board id '${id}'.`);
  }
  const name = typeof (rawBoard.name ?? srcBoard?.metadata?.name) === "string" && String(rawBoard.name ?? srcBoard?.metadata?.name).trim()
    ? String(rawBoard.name ?? srcBoard?.metadata?.name).trim().slice(0, 80)
    : id;
  const subtitle = typeof (rawBoard.subtitle ?? srcBoard?.metadata?.subtitle) === "string"
    ? String(rawBoard.subtitle ?? srcBoard?.metadata?.subtitle).trim().slice(0, 120)
    : "";
  const explicitW = Number(rawBoard.imageWidth ?? srcBoard?.metadata?.imageWidth);
  const explicitH = Number(rawBoard.imageHeight ?? srcBoard?.metadata?.imageHeight);
  const aspectW = Number(rawBoard.aspectRatio?.[0]);
  const aspectH = Number(rawBoard.aspectRatio?.[1]);
  const imageWidth = Number.isFinite(explicitW) && explicitW > 0
    ? Math.round(explicitW)
    : (Number.isFinite(aspectW) && aspectW > 0 ? Math.round(aspectW * 100) : 1600);
  const imageHeight = Number.isFinite(explicitH) && explicitH > 0
    ? Math.round(explicitH)
    : (Number.isFinite(aspectH) && aspectH > 0 ? Math.round(aspectH * 100) : 900);
  const surfaceColor = typeof rawBoard.surfaceColor === "string" && /^#[0-9a-f]{6}$/i.test(rawBoard.surfaceColor.trim())
    ? rawBoard.surfaceColor.trim()
    : "#000000";
  const imageSrc = normalizeAddonBoardImageSrc(addonId, rawBoard.imageSrc ?? srcBoard?.metadata?.imageSrc);
  const calibrationImageSrc = normalizeAddonBoardImageSrc(addonId, rawBoard.calibrationImageSrc ?? srcBoard?.metadata?.calibrationImageSrc);
  const rooms = normalizeAddonBoardRooms(rawBoard.rooms ?? rawBoard.roomCatalog ?? srcBoard?.roomCatalog);
  const roomIdSet = new Set(rooms.map(r => r.id));
  const clusters = normalizeAddonBoardClusters(rawBoard.clusters ?? rawBoard.roomClusters ?? srcBoard?.roomClusters, roomIdSet);
  const playAreas = normalizeAddonBoardPlayAreas(rawBoard.playAreas ?? srcBoard?.playAreas);
  const rawSelPlayArea = rawBoard.selectedPlayAreaId ?? srcBoard?.selectedPlayAreaId;
  const selectedPlayAreaId = typeof rawSelPlayArea === "string" && playAreas.some(a => a.id === rawSelPlayArea.trim())
    ? rawSelPlayArea.trim()
    : (playAreas[0]?.id || "");
  const roomFx = (rawBoard.roomFx ?? srcBoard?.roomFx) ? normalizeAddonFxProfile(addonId, rawBoard.roomFx ?? srcBoard?.roomFx) : null;
  const insideFx = (rawBoard.insideFx ?? srcBoard?.insideFx) ? normalizeAddonFxProfile(addonId, rawBoard.insideFx ?? srcBoard?.insideFx) : null;
  const outsideFx = (rawBoard.outsideFx ?? srcBoard?.outsideFx) ? normalizeAddonFxProfile(addonId, rawBoard.outsideFx ?? srcBoard?.outsideFx, { includeEnabled: true }) : null;
  const defaultAnimations = normalizeAddonDefaultAnimations(addonId, id, rawBoard.defaultAnimations ?? srcBoard?.defaultAnimations);
  const rawCodec = rawBoard.videoCodec ?? srcBoard?.videoCodec;
  const videoCodec = (rawCodec === "h264" || rawCodec === "vp9") ? rawCodec : undefined;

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

  const hideClassicBoardPanels = rawBoard.hideClassicBoardPanels !== false;
  const disableBuiltinRoomClick = typeof rawBoard.disableBuiltinRoomClick === "boolean"
    ? rawBoard.disableBuiltinRoomClick
    : hideClassicBoardPanels;
  const cameraEffects = typeof rawBoard.cameraEffects === "boolean"
    ? rawBoard.cameraEffects
    : (typeof rawBoard.hideCameraEffectsSwitch === "boolean"
      ? !rawBoard.hideCameraEffectsSwitch
      : (!hideClassicBoardPanels && !isLiveCam));
  const hideCameraEffectsSwitch = !cameraEffects;

  return {
    id,
    name,
    subtitle,
    imageWidth,
    imageHeight,
    surfaceColor,
    ...(imageSrc ? { imageSrc } : {}),
    ...(calibrationImageSrc ? { calibrationImageSrc } : {}),
    ...(videoCodec ? { videoCodec } : {}),
    ...(rooms.length ? { rooms } : {}),
    ...(clusters.length ? { clusters } : {}),
    ...(playAreas.length ? { playAreas, selectedPlayAreaId } : {}),
    ...(roomFx ? { roomFx } : {}),
    ...(insideFx ? { insideFx } : {}),
    ...(outsideFx ? { outsideFx } : {}),
    ...(defaultAnimations.length ? { defaultAnimations } : {}),
    ...(srcBoard ? { rawBoard: srcBoard } : {}),
    editable: rawBoard.editable === true,
    camera,
    calibrationMode,
    disabledSettingsTabs,
    hasCustomStage: rawBoard.hasCustomStage !== false,
    hideClassicBoardPanels,
    disableBuiltinRoomClick,
    hideWargameDock: rawBoard.hideWargameDock !== false,
    hideXenoAiPanel: rawBoard.hideXenoAiPanel !== false,
    cameraEffects,
    hideCameraEffectsSwitch,
    hideRoomLabels: rawBoard.hideRoomLabels === true,
    showPlatformFeatures: rawBoard.showPlatformFeatures === true,
    projectionManagedByAddon: rawBoard.projectionManagedByAddon === true,
  };
}

function normalizeSingleAiModule(addonId, rawAi, { name = addonId, index = 0 } = {}) {
  if (!rawAi || typeof rawAi !== "object") return null;
  const mod = normalizeAddonRoutePath(addonId, rawAi.module);
  const rawId = typeof rawAi.id === "string" && rawAi.id.trim()
    ? rawAi.id.trim().toLowerCase()
    : (index === 0 ? `${addonId}-ai` : `${addonId}-ai-${index + 1}`);
  const scopeKind = ALLOWED_AI_SCOPE_KINDS.has(String(rawAi.scopeKind || "").trim().toLowerCase())
    ? String(rawAi.scopeKind).trim().toLowerCase()
    : "cloud";
  const defaultScopeLabel = scopeKind === "gpu" ? "Runs on your GPU" : (scopeKind === "local" ? "Local · GPU / CPU" : "Cloud");
  if (!mod || !EXTENSION_ID_RE.test(rawId)) return null;
  const boardIds = Array.isArray(rawAi.boardIds)
    ? [...new Set(rawAi.boardIds.map(v => String(v || "").trim().toLowerCase()).filter(Boolean))].slice(0, 16)
    : null;
  return {
    id: rawId,
    title: typeof rawAi.title === "string" && rawAi.title.trim() ? rawAi.title.trim().slice(0, 64) : `${name} AI`,
    subtitle: typeof rawAi.subtitle === "string" ? rawAi.subtitle.trim().slice(0, 140) : "",
    scopeLabel: typeof rawAi.scopeLabel === "string" && rawAi.scopeLabel.trim()
      ? rawAi.scopeLabel.trim().slice(0, 32)
      : defaultScopeLabel,
    scopeKind,
    usesSharedModelAccess: rawAi.usesSharedModelAccess !== false && scopeKind === "cloud",
    ...(boardIds && boardIds.length ? { boardIds } : {}),
    module: mod,
  };
}

/**
 * Normalize optional Settings contributions declared by an add-on (`settings.ai`, `settings.aiGroup`, `settings.aiModules`, `settings.board`, `settings.system`).
 */
export function defineAddonSettings(addonId, rawSettings, { name = addonId, legacySettingsModule = null } = {}) {
  const src = rawSettings && typeof rawSettings === "object" ? rawSettings : {};
  const aiModules = [];
  const seenAiIds = new Set();
  const rawList = Array.isArray(src.aiModules)
    ? src.aiModules
    : (src.ai && typeof src.ai === "object" ? [src.ai] : []);
  for (let i = 0; i < Math.min(rawList.length, 8); i += 1) {
    const norm = normalizeSingleAiModule(addonId, rawList[i], { name, index: i });
    if (!norm || seenAiIds.has(norm.id)) continue;
    seenAiIds.add(norm.id);
    aiModules.push(norm);
  }
  const ai = aiModules[0] || null;
  let aiGroup = null;
  if (src.aiGroup && typeof src.aiGroup === "object") {
    const gid = typeof src.aiGroup.id === "string" && EXTENSION_ID_RE.test(src.aiGroup.id.trim().toLowerCase())
      ? src.aiGroup.id.trim().toLowerCase()
      : addonId;
    const glabel = typeof src.aiGroup.label === "string" && src.aiGroup.label.trim()
      ? src.aiGroup.label.trim().slice(0, 80)
      : name;
    aiGroup = { id: gid, label: glabel };
  }
  const board = normalizeAddonRoutePath(addonId, src.board ?? legacySettingsModule);
  const system = normalizeAddonRoutePath(addonId, src.system);
  if (!ai && aiModules.length === 0 && !board && !system) return null;
  return {
    ...(ai ? { ai } : {}),
    ...(aiModules.length ? { aiModules } : {}),
    ...(aiGroup ? { aiGroup } : {}),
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

  for (const field of ["dashboardModule", "outputModule", "outputScript", "outputAudioModule", "settingsModule", "openPath"]) {
    if (raw[field] !== undefined && raw[field] !== null) {
      if (!normalizeAddonRoutePath(id, raw[field])) {
        errors.push(`\`${field}\` must start with '/extensions/${id}/' and contain no '..' or spaces.`);
      }
    }
  }
  if (raw.bootModules !== undefined && raw.bootModules !== null) {
    if (!Array.isArray(raw.bootModules) || raw.bootModules.length > 16) {
      errors.push("`bootModules` must be an array of up to 16 client module routes.");
    } else {
      for (let i = 0; i < raw.bootModules.length; i += 1) {
        if (!normalizeAddonRoutePath(id, raw.bootModules[i])) {
          errors.push(`\`bootModules[${i}]\` must start with '/extensions/${id}/' and contain no '..' or spaces.`);
        }
      }
    }
  }

  function validateBoardDescriptor(rawBoard, labelPrefix) {
    if (typeof rawBoard !== "object" || rawBoard === null || Array.isArray(rawBoard)) {
      errors.push(`\`${labelPrefix}\` must be an object descriptor.`);
      return null;
    }
    const resolvedBoardId = rawBoard.id !== undefined ? String(rawBoard.id).trim().toLowerCase() : id;
    if (rawBoard.id !== undefined && !EXTENSION_ID_RE.test(resolvedBoardId)) {
      errors.push(`\`${labelPrefix}.id\` must be lowercase alphanumeric + hyphens.`);
    }
    if (rawBoard.calibrationMode !== undefined && !ALLOWED_CALIBRATION_MODES.has(String(rawBoard.calibrationMode).trim().toLowerCase())) {
      errors.push(`\`${labelPrefix}.calibrationMode\` must be 'table' or 'board'.`);
    }
    if (rawBoard.imageSrc !== undefined && rawBoard.imageSrc !== null && rawBoard.imageSrc !== "") {
      if (!normalizeAddonBoardImageSrc(id, rawBoard.imageSrc)) {
        errors.push(`\`${labelPrefix}.imageSrc\` must start with '/extensions/${id}/' (or 'data:image/svg+xml;').`);
      }
    }
    if (rawBoard.rooms !== undefined && !Array.isArray(rawBoard.rooms)) {
      errors.push(`\`${labelPrefix}.rooms\` must be an array of room/cell definitions.`);
    }
    for (const fxField of ["roomFx", "insideFx", "outsideFx"]) {
      const fx = rawBoard[fxField];
      if (fx === undefined || fx === null) continue;
      const list = Array.isArray(fx) ? fx : (typeof fx === "object" && Array.isArray(fx.animations) ? fx.animations : null);
      if (!list) {
        errors.push(`\`${labelPrefix}.${fxField}\` must be an animation profile object with an \`animations\` array (or an array of animations).`);
        continue;
      }
      for (let i = 0; i < list.length; i += 1) {
        const anim = list[i];
        if (!anim || typeof anim !== "object") {
          errors.push(`\`${labelPrefix}.${fxField}.animations[${i}]\` must be an object.`);
          continue;
        }
        const t = String(anim.assetType || "coded").trim().toLowerCase();
        if (t === "gif" || t === "mp4") {
          const exts = t === "mp4" ? [".mp4"] : [".gif"];
          if (!isAllowedBoardAssetPath(id, anim.assetRef, exts)) {
            errors.push(`\`${labelPrefix}.${fxField}.animations[${i}].assetRef\` must be a safe '${exts[0]}' path under '/extensions/${id}/' or '/resources/'.`);
          }
        }
        for (const sf of SOUND_REF_FIELDS) {
          if (anim[sf] !== undefined && anim[sf] !== null && anim[sf] !== "" && anim[sf] !== "none") {
            if (!isAllowedBoardAssetPath(id, anim[sf], ALLOWED_AUDIO_EXTS)) {
              errors.push(`\`${labelPrefix}.${fxField}.animations[${i}].${sf}\` must be a safe audio path under '/extensions/${id}/' or '/resources/'.`);
            }
          }
        }
      }
    }
    return resolvedBoardId;
  }

  if (raw.board !== undefined && raw.board !== null) {
    validateBoardDescriptor(raw.board, "board");
  }

  if (raw.boards !== undefined && raw.boards !== null) {
    if (!Array.isArray(raw.boards) || raw.boards.length === 0) {
      errors.push("`boards` must be a non-empty array of board descriptors.");
    } else if (raw.boards.length > 16) {
      errors.push("`boards` cannot declare more than 16 boards.");
    } else {
      const seenBoardIds = new Set();
      for (let i = 0; i < raw.boards.length; i += 1) {
        const bid = validateBoardDescriptor(raw.boards[i], `boards[${i}]`);
        if (bid && seenBoardIds.has(bid)) {
          errors.push(`Duplicate board id '${bid}' in \`boards\`.`);
        } else if (bid) {
          seenBoardIds.add(bid);
        }
      }
    }
  }

  if (raw.settings !== undefined && raw.settings !== null) {
    if (typeof raw.settings !== "object") {
      errors.push("`settings` must be an object descriptor.");
    } else {
      const validateAiSpec = (spec, label) => {
        if (typeof spec !== "object" || spec === null) {
          errors.push(`\`${label}\` must be an object with \`{ id, title, module }\`.`);
          return;
        }
        if (!normalizeAddonRoutePath(id, spec.module)) {
          errors.push(`\`${label}.module\` must start with '/extensions/${id}/' and contain no '..' or spaces.`);
        }
        if (spec.id !== undefined) {
          const aiId = String(spec.id || "").trim().toLowerCase();
          if (!EXTENSION_ID_RE.test(aiId)) {
            errors.push(`\`${label}.id\` must be lowercase alphanumeric + hyphens.`);
          }
        }
        if (spec.scopeKind !== undefined && !ALLOWED_AI_SCOPE_KINDS.has(String(spec.scopeKind).trim().toLowerCase())) {
          errors.push(`\`${label}.scopeKind\` must be 'cloud', 'local', or 'gpu'.`);
        }
      };
      if (raw.settings.ai !== undefined && raw.settings.ai !== null) {
        validateAiSpec(raw.settings.ai, "settings.ai");
      }
      if (raw.settings.aiModules !== undefined && raw.settings.aiModules !== null) {
        if (!Array.isArray(raw.settings.aiModules) || raw.settings.aiModules.length > 8) {
          errors.push("`settings.aiModules` must be an array of up to 8 AI module descriptors.");
        } else {
          const seenAiIds = new Set();
          for (let i = 0; i < raw.settings.aiModules.length; i += 1) {
            validateAiSpec(raw.settings.aiModules[i], `settings.aiModules[${i}]`);
            const aiId = String(raw.settings.aiModules[i]?.id || "").trim().toLowerCase();
            if (aiId && seenAiIds.has(aiId)) {
              errors.push(`Duplicate \`settings.aiModules\` id '${aiId}'.`);
            } else if (aiId) {
              seenAiIds.add(aiId);
            }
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

  for (const listField of ["bootModules", "outputBootModules"]) {
    if (raw[listField] !== undefined && raw[listField] !== null) {
      if (!Array.isArray(raw[listField]) || raw[listField].length > 16) {
        errors.push(`\`${listField}\` must be an array of up to 16 module paths under '/extensions/${id}/'.`);
      } else {
        for (let i = 0; i < raw[listField].length; i += 1) {
          if (!normalizeAddonRoutePath(id, raw[listField][i])) {
            errors.push(`\`${listField}[${i}]\` must start with '/extensions/${id}/' and contain no '..' or spaces.`);
          }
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
  const rawBoards = Array.isArray(spec.boards) && spec.boards.length > 0
    ? spec.boards
    : (spec.board ? [spec.board] : []);
  const boards = rawBoards
    .map(rawB => defineAddonBoard(id, rawB))
    .filter(Boolean);
  const board = boards[0] ?? null;
  const settings = defineAddonSettings(id, spec.settings, {
    name: spec.name.trim(),
    legacySettingsModule: spec.settingsModule,
  });
  const repo = typeof spec.repository === "string" && REPO_RE.test(spec.repository.trim())
    ? spec.repository.trim()
    : "";
  const models = defineAddonModels(id, spec.models, {
    repository: repo,
  });
  const cameraModels = defineAddonCameraModels(spec.cameraModels, {
    repository: repo,
  });
  const outputModule = normalizeAddonRoutePath(id, spec.outputModule ?? spec.outputScript);
  const outputAudioModule = normalizeAddonRoutePath(id, spec.outputAudioModule);
  const bootModules = Array.isArray(spec.bootModules)
    ? [...new Set(spec.bootModules.map(p => normalizeAddonRoutePath(id, p)).filter(Boolean))]
    : [];
  const outputBootModules = Array.isArray(spec.outputBootModules)
    ? [...new Set(spec.outputBootModules.map(p => normalizeAddonRoutePath(id, p)).filter(Boolean))]
    : [];
  const rawPreview = typeof spec.previewImage === "string" ? spec.previewImage.trim() : "";
  const previewImage = (rawPreview && !rawPreview.includes("..") && (rawPreview.startsWith(`/extensions/${id}/`) || rawPreview.startsWith("/config/boards/assets/")))
    ? rawPreview
    : null;
  const longDescription = typeof spec.longDescription === "string" ? spec.longDescription.trim().slice(0, 1600) : "";
  const highlights = Array.isArray(spec.highlights)
    ? [...new Set(spec.highlights.map(h => (typeof h === "string" ? h.trim().slice(0, 160) : "")).filter(Boolean))].slice(0, 12)
    : [];
  const aiFeatures = Array.isArray(spec.aiFeatures)
    ? spec.aiFeatures
      .filter(f => f && typeof f === "object" && typeof f.title === "string" && f.title.trim())
      .map(f => ({
        title: f.title.trim().slice(0, 80),
        ...(typeof f.description === "string" && f.description.trim() ? { description: f.description.trim().slice(0, 260) } : {}),
        scope: ["local-model", "local-gpu", "cloud"].includes(String(f.scope || "").toLowerCase()) ? String(f.scope).toLowerCase() : "cloud",
        ...(typeof f.scopeLabel === "string" && f.scopeLabel.trim() ? { scopeLabel: f.scopeLabel.trim().slice(0, 40) } : {}),
        ...(f.optional === true ? { optional: true } : {}),
      }))
      .slice(0, 8)
    : [];
  return {
    sdkVersion: spec.sdkVersion || ADDON_SDK_VERSION,
    id,
    name: spec.name.trim().slice(0, 80),
    version: normalizeAddonVersion(spec.version),
    description: String(spec.description || "").slice(0, 280),
    ...(longDescription ? { longDescription } : {}),
    ...(highlights.length ? { highlights } : {}),
    ...(aiFeatures.length ? { aiFeatures } : {}),
    category: String(spec.category || "game").slice(0, 32),
    ...(previewImage ? { previewImage } : {}),
    ...(repo ? { repository: repo } : {}),
    actions: Array.isArray(spec.actions) ? spec.actions : [],
    board,
    ...(boards.length > 0 ? { boards } : {}),
    settings,
    models,
    ...(cameraModels.length > 0 ? { cameraModels } : {}),
    ...(bootModules.length > 0 ? { bootModules } : {}),
    ...(outputBootModules.length > 0 ? { outputBootModules } : {}),
    dashboardModule: normalizeAddonRoutePath(id, spec.dashboardModule),
    settingsModule: settings?.board ?? normalizeAddonRoutePath(id, spec.settingsModule),
    outputModule,
    outputScript: outputModule,
    ...(outputAudioModule ? { outputAudioModule } : {}),
    openPath: normalizeAddonRoutePath(id, spec.openPath),
    handleAction: spec.handleAction,
    ...(typeof spec.handleRequest === "function" ? { handleRequest: spec.handleRequest } : {}),
    ...(typeof spec.init === "function" ? { init: spec.init } : {}),
    ...(typeof spec.dispose === "function" ? { dispose: spec.dispose } : {}),
    ...(typeof spec.onUninstall === "function" ? { onUninstall: spec.onUninstall } : {}),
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
 * Safely read a raw HTTP request body with a hard byte cap (rejects with HTTP 413 on overflow).
 */
export async function readRawBody(req, { maxBytes = 10 * 1024 * 1024 } = {}) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw Object.assign(new Error(`Payload too large (max ${maxBytes} bytes).`), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/**
 * Safely read and parse a JSON HTTP request body with size limit (HTTP 400 on invalid JSON, 413 on overflow).
 */
export async function readJsonBody(req, { maxBytes = 1 * 1024 * 1024 } = {}) {
  const raw = await readRawBody(req, { maxBytes });
  const text = raw.toString("utf8").trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error("Invalid JSON request body."), { statusCode: 400 });
  }
}

/**
 * Write a UTF-8 JSON response with `Cache-Control: no-store`.
 */
export function sendJson(res, statusCode, data, extraHeaders = {}) {
  const payload = Buffer.from(JSON.stringify(data), "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": payload.length,
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(payload);
}

/**
 * Create a sandboxed persistent storage helper scoped strictly to `extensions/<id>-data/`.
 * All writes are atomic (`tmp -> rename`) and path traversal outside `-data/` is rejected.
 */
export function createAddonStorage(addonId, extensionsDir = path.join(process.cwd(), "extensions")) {
  const dataDir = path.resolve(getAddonDataDir(addonId, extensionsDir));

  function resolvePath(relPath) {
    const raw = String(relPath || "").trim();
    if (!raw || raw.startsWith("/") || raw.startsWith("\\") || /^[a-z]:/i.test(raw) || path.isAbsolute(raw)) {
      throw Object.assign(new Error(`Invalid storage path '${relPath || ""}': must be a relative path.`), { statusCode: 400 });
    }
    const rel = normalizeAddonModelFileName(raw);
    if (!rel) throw Object.assign(new Error(`Invalid storage path '${relPath || ""}'.`), { statusCode: 400 });
    const abs = path.resolve(dataDir, rel);
    if (!abs.startsWith(dataDir + path.sep)) {
      throw Object.assign(new Error(`Storage path escapes add-on data directory: '${rel}'.`), { statusCode: 400 });
    }
    return abs;
  }

  async function writeFileSafe(relPath, content, { maxBytes = 25 * 1024 * 1024 } = {}) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ""), "utf8");
    if (buf.length > maxBytes) {
      throw Object.assign(new Error(`File exceeds maximum size (${maxBytes} bytes).`), { statusCode: 413 });
    }
    const target = resolvePath(relPath);
    await mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    await writeFile(tmp, buf);
    await rename(tmp, target);
    return { path: target, bytes: buf.length };
  }

  async function readFileSafe(relPath) {
    const target = resolvePath(relPath);
    try {
      return await readFile(target);
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      throw err;
    }
  }

  async function readJson(relPath, fallback = null) {
    const buf = await readFileSafe(relPath);
    if (!buf) return fallback;
    try {
      return JSON.parse(buf.toString("utf8").replace(/^\uFEFF/, ""));
    } catch {
      return fallback;
    }
  }

  async function writeJson(relPath, data) {
    return writeFileSafe(relPath, `${JSON.stringify(data, null, 2)}\n`);
  }

  async function deleteFile(relPath) {
    const target = resolvePath(relPath);
    try {
      await unlink(target);
      return true;
    } catch (err) {
      if (err?.code === "ENOENT") return false;
      throw err;
    }
  }

  async function exists(relPath) {
    const target = resolvePath(relPath);
    try {
      const st = await stat(target);
      return st.isFile();
    } catch {
      return false;
    }
  }

  async function listFiles(relDir = "") {
    const dir = relDir ? resolvePath(relDir) : dataDir;
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      return entries.filter(e => e.isFile() && !e.name.startsWith(".")).map(e => e.name).sort();
    } catch {
      return [];
    }
  }

  return Object.freeze({
    dataDir,
    resolvePath,
    readJson,
    writeJson,
    readFile: readFileSafe,
    writeFile: writeFileSafe,
    deleteFile,
    exists,
    listFiles,
  });
}

/**
 * Create a lightweight Server-Sent Events (SSE) hub for real-time Server -> Dashboard -> /ssr push.
 */
export function createSseHub({ heartbeatMs = 20_000, maxClients = 32 } = {}) {
  const clients = new Set();
  let heartbeatTimer = null;

  function ensureHeartbeat() {
    if (heartbeatTimer || clients.size === 0 || heartbeatMs <= 0) return;
    heartbeatTimer = setInterval(() => {
      for (const client of [...clients]) {
        try {
          client.write(": ping\n\n");
        } catch {
          clients.delete(client);
        }
      }
      if (clients.size === 0 && heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    }, heartbeatMs);
    heartbeatTimer.unref?.();
  }

  function formatEvent(event, data) {
    const payload = typeof data === "string" ? data : JSON.stringify(data);
    const lines = payload.split(/\r?\n/).map(line => `data: ${line}`).join("\n");
    return event ? `event: ${event}\n${lines}\n\n` : `${lines}\n\n`;
  }

  function handleRequest(req, res, { initialEvent = "", initialData = undefined } = {}) {
    if (clients.size >= maxClients) {
      req.resume?.();
      sendJson(res, 503, { error: "Too many active event stream clients." });
      return true;
    }
    req.resume?.();
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");
    if (initialData !== undefined) {
      res.write(formatEvent(initialEvent, initialData));
    }
    clients.add(res);
    ensureHeartbeat();
    const cleanup = () => {
      clients.delete(res);
      if (clients.size === 0 && heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    };
    req.on?.("close", cleanup);
    res.on?.("close", cleanup);
    return true;
  }

  function broadcast(event, data) {
    if (clients.size === 0) return 0;
    const frame = formatEvent(event, data);
    let sent = 0;
    for (const client of [...clients]) {
      try {
        client.write(frame);
        sent += 1;
      } catch {
        clients.delete(client);
      }
    }
    return sent;
  }

  function closeAll() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    for (const client of [...clients]) {
      try { client.end(); } catch {}
    }
    clients.clear();
  }

  return Object.freeze({
    handleRequest,
    subscribe: handleRequest,
    broadcast,
    clientCount: () => clients.size,
    closeAll,
  });
}

/**
 * Build a safe static file handler that serves ONLY explicitly allowed files
 * inside a single client directory (e.g. `page/`), blocking traversal and
 * keeping server code, manifests, and `-data/` closed.
 */
export function createStaticAssetHandler({
  baseUrl,
  rootDir,
  allowedExtensions = [".html", ".js", ".css", ".svg", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".json", ".mp3", ".wav", ".ogg", ".m4a", ".mp4", ".webm", ".wasm", ".woff2"],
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
export function buildVirtualAddonBoard(addonMeta, boardOverride = null) {
  const board = boardOverride || addonMeta?.board;
  if (!board) return null;
  if (board.rawBoard && typeof board.rawBoard === "object") {
    const raw = structuredClone(board.rawBoard);
    const mergedMeta = {
      ...(raw.metadata && typeof raw.metadata === "object" ? raw.metadata : {}),
      name: board.name || raw.metadata?.name || board.id,
      ...(board.subtitle ? { subtitle: board.subtitle } : {}),
      ...(board.imageSrc ? { imageSrc: board.imageSrc } : {}),
      ...(board.calibrationImageSrc ? { calibrationImageSrc: board.calibrationImageSrc } : {}),
      addonId: addonMeta.id,
      builtinAddonId: addonMeta.builtin ? addonMeta.id : undefined,
      builtin: Boolean(addonMeta.builtin),
    };
    return {
      ...raw,
      schema: raw.schema || "tt-beamer.board.v2",
      boardId: board.id,
      metadata: mergedMeta,
      ...(board.videoCodec ? { videoCodec: board.videoCodec } : {}),
      platform: {
        ...(raw.platform && typeof raw.platform === "object" ? raw.platform : {}),
        addon: {
          id: addonMeta.id,
          name: addonMeta.name,
          version: addonMeta.version,
          board: (() => { const { rawBoard: _rb, ...rest } = board; return rest; })(),
          settings: addonMeta.settings || null,
          dashboardModule: addonMeta.dashboardModule || null,
          settingsModule: addonMeta.settingsModule || null,
          outputModule: addonMeta.outputModule || addonMeta.outputScript || null,
          outputAudioModule: addonMeta.outputAudioModule || null,
        },
      },
    };
  }
  const w = board.imageWidth || 1600;
  const h = board.imageHeight || 900;
  const fill = board.surfaceColor || "#000000";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="100%" height="100%" fill="${fill}"/></svg>`;
  const imageSrc = board.imageSrc || `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  const roomCatalog = Array.isArray(board.rooms) ? board.rooms : [];
  const roomClusters = Array.isArray(board.clusters) ? board.clusters : [];
  const playAreas = Array.isArray(board.playAreas) && board.playAreas.length > 0
    ? board.playAreas
    : (roomCatalog.length > 0
      ? [{ id: "play-area-1", name: "Play Area 1", polygon: [[0, 0], [1, 0], [1, 1], [0, 1]] }]
      : []);
  const selectedPlayAreaId = playAreas.length > 0
    ? (board.selectedPlayAreaId && playAreas.some(a => a.id === board.selectedPlayAreaId) ? board.selectedPlayAreaId : playAreas[0].id)
    : undefined;
  const insideFx = board.insideFx ? { animations: [], ...board.insideFx } : { animations: [] };
  const outsideFx = board.outsideFx ? { enabled: false, animations: [], ...board.outsideFx } : { enabled: false, animations: [] };
  const roomFx = board.roomFx ? { animations: [], ...board.roomFx } : { animations: [] };
  const defaultAnimations = Array.isArray(board.defaultAnimations) ? board.defaultAnimations : [];

  return {
    schema: "tt-beamer.board.v2",
    boardId: board.id,
    metadata: {
      name: board.name,
      subtitle: board.subtitle || "",
      imageSrc,
      ...(board.calibrationImageSrc ? { calibrationImageSrc: board.calibrationImageSrc } : {}),
      imageWidth: w,
      imageHeight: h,
      source: addonMeta.builtin ? "builtin-addon" : "addon",
      addonId: addonMeta.id,
      builtin: Boolean(addonMeta.builtin),
      exportable: false,
      deletable: false,
    },
    roomCatalog,
    roomClusters,
    ...(playAreas.length > 0 ? { playAreas, selectedPlayAreaId } : {}),
    ...(board.videoCodec ? { videoCodec: board.videoCodec } : {}),
    platform: {
      schema: "tt-beamer.platform.v1",
      gameCategory: board.showPlatformFeatures && !board.hideWargameDock ? "wargame" : "addon",
      features: {
        physicalScale: board.showPlatformFeatures === true,
        measuringTools: board.showPlatformFeatures === true,
        layers: board.showPlatformFeatures === true,
        terrainOcclusion3d: board.showPlatformFeatures === true,
        tableHud: board.showPlatformFeatures === true,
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
        outputAudioModule: addonMeta.outputAudioModule || null,
      },
    },
    insideFx,
    outsideFx,
    roomFx,
    ...(defaultAnimations.length > 0 ? { defaultAnimations } : {}),
  };
}

/**
 * Build canonical TableTop Beamer board objects for ALL boards declared by an
 * add-on (`boards: [...]` or single `board: {...}`).
 */
export function buildVirtualAddonBoards(addonMeta) {
  const list = Array.isArray(addonMeta?.boards) && addonMeta.boards.length > 0
    ? addonMeta.boards
    : (addonMeta?.board ? [addonMeta.board] : []);
  return list.map(b => buildVirtualAddonBoard(addonMeta, b)).filter(Boolean);
}
