// Persistent server-side Battlemap Library storage service.
// Manages config/battlemaps/ media files, library.json metadata index,
// ffmpeg-generated thumbnails in config/battlemaps/thumbs/, ZIP map-pack
// extraction, Universal VTT (.dd2vtt / .uvtt) import, and SSRF-safe URL import.

import { lookup } from "node:dns/promises";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { spawn } from "node:child_process";
import { inflateRawSync } from "node:zlib";
import path from "node:path";
import {
  BATTLEMAP_LIBRARY_SCHEMA,
  BUILTIN_CATEGORY_IDS,
  cleanBattlemapTitle,
  DEFAULT_BATTLEMAP_CATEGORIES,
  getVersionRootId,
  getVersionsForItem,
  inferCategoryFromMeta,
  normalizeBattlemapSettings,
  normalizeCustomCatalog,
  normalizeCustomCategory,
  normalizeLibraryItem,
  normalizeTags,
  slugifyCategoryId,
} from "../app/lib/domain/battlemap-library.js";

const MEDIA_EXT_RE = /\.(png|jpe?g|webp|mp4|webm|mov)$/i;
const VIDEO_EXT_RE = /\.(mp4|webm|mov)$/i;
const UVTT_EXT_RE = /\.(dd2vtt|uvtt)$/i;
const ZIP_EXT_RE = /\.zip$/i;
const MAX_UPLOAD_BYTES = 250 * 1024 * 1024;
const MAX_ZIP_FILES = 24;
const MAX_ZIP_UNCOMPRESSED_BYTES = 250 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Pure-Node Image Header Dimension Probing (PNG / JPEG / WebP)
// ---------------------------------------------------------------------------

export function probeImageDimensionsFromBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR width@16, height@20 (big-endian uint32)
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    return w > 0 && h > 0 ? { width: w, height: h, ext: ".png" } : null;
  }

  // WebP: RIFF....WEBP
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP" && buf.length >= 30) {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8X") {
      const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return w > 0 && h > 0 ? { width: w, height: h, ext: ".webp" } : null;
    }
    if (chunk === "VP8 " && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const w = buf.readUInt16LE(26) & 0x3fff;
      const h = buf.readUInt16LE(28) & 0x3fff;
      return w > 0 && h > 0 ? { width: w, height: h, ext: ".webp" } : null;
    }
    if (chunk === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      const w = (bits & 0x3fff) + 1;
      const h = ((bits >> 14) & 0x3fff) + 1;
      return w > 0 && h > 0 ? { width: w, height: h, ext: ".webp" } : null;
    }
    return { width: null, height: null, ext: ".webp" };
  }

  // JPEG: FF D8
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      while (i < buf.length && buf[i] === 0xff) i++;
      if (i >= buf.length) break;
      const marker = buf[i++];
      if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
      if (marker >= 0xd0 && marker <= 0xd8) continue;
      if (i + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(i);
      if (segLen < 2 || i + segLen > buf.length) break;
      // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
      const isSof = (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      );
      if (isSof && segLen >= 7) {
        const h = buf.readUInt16BE(i + 3);
        const w = buf.readUInt16BE(i + 5);
        return w > 0 && h > 0 ? { width: w, height: h, ext: ".jpg" } : null;
      }
      i += segLen;
    }
    return { width: null, height: null, ext: ".jpg" };
  }

  return null;
}

export function detectImageExtFromBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return ".png";
  if (buf[0] === 0xff && buf[1] === 0xd8) return ".jpg";
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return ".webp";
  // MP4 / MOV: ....ftyp
  if (buf.toString("ascii", 4, 8) === "ftyp") return ".mp4";
  // WebM / EBML: 1A 45 DF A3
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return ".webm";
  // ZIP: PK\x03\x04
  if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) return ".zip";
  return null;
}

// ---------------------------------------------------------------------------
// Pure-Node ZIP Decoder (Stored + DEFLATE, with zip-bomb & traversal guards)
// ---------------------------------------------------------------------------

export function parseZipEntries(buffer, {
  maxEntries = 128,
  maxTotalBytes = MAX_ZIP_UNCOMPRESSED_BYTES,
} = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw new Error("Invalid ZIP archive.");
  }
  let eocd = -1;
  const maxScan = Math.max(0, buffer.length - 65558);
  for (let i = buffer.length - 22; i >= maxScan; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd === -1) throw new Error("Not a valid ZIP archive (missing EOCD).");
  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const centralStart = buffer.readUInt32LE(eocd + 16);
  if (centralStart >= buffer.length) throw new Error("Corrupt ZIP central directory.");

  const entries = [];
  let p = centralStart;
  let totalUncompressed = 0;
  const limit = Math.min(totalEntries, maxEntries);

  for (let i = 0; i < limit; i++) {
    if (p + 46 > buffer.length || buffer.readUInt32LE(p) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(p + 10);
    const compressedSize = buffer.readUInt32LE(p + 20);
    const uncompressedSize = buffer.readUInt32LE(p + 24);
    const nameLen = buffer.readUInt16LE(p + 28);
    const extraLen = buffer.readUInt16LE(p + 30);
    const commentLen = buffer.readUInt16LE(p + 32);
    const localOffset = buffer.readUInt32LE(p + 42);
    const entryPath = buffer.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    p += 46 + nameLen + extraLen + commentLen;

    // Skip directories, macOS metadata, hidden files, and traversal paths
    if (!entryPath || entryPath.endsWith("/")) continue;
    const normalized = entryPath.replace(/\\/g, "/");
    if (normalized.startsWith("/") || normalized.includes("..")) continue;
    const base = path.posix.basename(normalized);
    if (!base || base.startsWith(".") || normalized.includes("__MACOSX/")) continue;

    if (!MEDIA_EXT_RE.test(base) && !UVTT_EXT_RE.test(base)) continue;
    if (method !== 0 && method !== 8) continue;
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) continue;

    const lnl = buffer.readUInt16LE(localOffset + 26);
    const lel = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lnl + lel;
    if (dataStart + compressedSize > buffer.length) continue;

    totalUncompressed += Math.max(compressedSize, uncompressedSize);
    if (totalUncompressed > maxTotalBytes) {
      throw new Error("ZIP archive exceeds maximum uncompressed size limit.");
    }

    const rawData = buffer.subarray(dataStart, dataStart + compressedSize);
    const data = method === 0 ? Buffer.from(rawData) : inflateRawSync(rawData);
    entries.push({ path: normalized, baseName: base, data });
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Universal VTT (.dd2vtt / .uvtt) Parser
// ---------------------------------------------------------------------------

export function parseUniversalVttBuffer(buf, fallbackName = "battlemap") {
  let parsed;
  try {
    parsed = JSON.parse(buf.toString("utf8"));
  } catch {
    throw new Error("Invalid Universal VTT (.dd2vtt / .uvtt) JSON file.");
  }
  if (!parsed || typeof parsed !== "object" || typeof parsed.image !== "string" || !parsed.image.trim()) {
    throw new Error("Universal VTT file is missing embedded map image.");
  }
  const rawImg = parsed.image.trim().replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "");
  const imgBuf = Buffer.from(rawImg, "base64");
  if (!imgBuf.length) throw new Error("Universal VTT embedded image is empty.");
  const ext = detectImageExtFromBuffer(imgBuf) || ".png";
  const dims = probeImageDimensionsFromBuffer(imgBuf);
  const res = parsed.resolution && typeof parsed.resolution === "object" ? parsed.resolution : {};
  const mapSize = res.map_size && typeof res.map_size === "object" ? res.map_size : {};
  const gridCols = Number.isFinite(Number(mapSize.x)) && Number(mapSize.x) >= 2 ? Math.round(Number(mapSize.x)) : null;
  const gridRows = Number.isFinite(Number(mapSize.y)) && Number(mapSize.y) >= 2 ? Math.round(Number(mapSize.y)) : null;

  return {
    buffer: imgBuf,
    ext,
    width: dims?.width ?? null,
    height: dims?.height ?? null,
    title: cleanBattlemapTitle(fallbackName),
    settings: normalizeBattlemapSettings({
      ...(gridCols ? { gridCols } : {}),
      ...(gridRows ? { gridRows } : {}),
      gridKind: "square",
    }),
  };
}

// ---------------------------------------------------------------------------
// SSRF Safety Guard for Remote URLs
// ---------------------------------------------------------------------------

export function isPrivateOrReservedIp(ip) {
  const ver = isIP(ip);
  if (ver === 4) {
    const parts = ip.split(".").map(Number);
    if (parts.length !== 4 || parts.some(n => !Number.isFinite(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (ver === 6) {
    const low = ip.toLowerCase();
    if (low === "::" || low === "::1") return true;
    if (low.startsWith("fe80:") || low.startsWith("fc") || low.startsWith("fd")) return true;
    if (low.startsWith("::ffff:")) return isPrivateOrReservedIp(low.slice(7));
    return false;
  }
  return true;
}

export async function assertSafeRemoteUrl(rawUrl, { allowPrivate = false } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    throw new Error("Invalid URL.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Only http:// and https:// URLs are supported.");
  }
  if (allowPrivate) return parsed;
  const host = parsed.hostname.toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("Local or private network URLs are not allowed.");
  }
  if (isIP(host)) {
    if (isPrivateOrReservedIp(host)) throw new Error("Private IP addresses are not allowed.");
    return parsed;
  }
  try {
    const records = await lookup(host, { all: true });
    if (!records.length || records.some(r => isPrivateOrReservedIp(r.address))) {
      throw new Error("URL resolves to a private network address.");
    }
  } catch (err) {
    if (err?.message?.includes("private")) throw err;
    throw new Error(`Could not resolve host '${host}'.`);
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// Main Service Factory
// ---------------------------------------------------------------------------

export function createBattlemapLibraryService({
  battlemapsDir,
  ffmpegBin = "ffmpeg",
  fetchFn = globalThis.fetch,
  allowPrivateUrls = false,
  enableThumbnails = true,
} = {}) {
  if (!battlemapsDir) throw new Error("battlemapsDir is required.");

  const indexPath = path.join(battlemapsDir, "library.json");
  const thumbsDir = path.join(battlemapsDir, "thumbs");

  let state = {
    schema: BATTLEMAP_LIBRARY_SCHEMA,
    items: [],
    customCategories: [],
    customCatalogs: [],
  };
  let loaded = false;
  let writeChain = Promise.resolve();
  const thumbInflight = new Map();

  function getAllCategories() {
    const map = new Map();
    for (const c of DEFAULT_BATTLEMAP_CATEGORIES) map.set(c.id, c);
    for (const c of state.customCategories) {
      if (c?.id && !map.has(c.id)) map.set(c.id, c);
    }
    return Array.from(map.values());
  }

  function sanitizeFileStem(rawName) {
    const clean = path.basename(String(rawName || "battlemap"))
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "");
    return clean || "battlemap";
  }

  async function saveIndex() {
    const payload = {
      schema: BATTLEMAP_LIBRARY_SCHEMA,
      updatedAt: new Date().toISOString(),
      customCategories: state.customCategories,
      customCatalogs: state.customCatalogs,
      items: state.items,
    };
    const json = `${JSON.stringify(payload, null, 2)}\n`;
    writeChain = writeChain.then(async () => {
      await mkdir(battlemapsDir, { recursive: true });
      const tmp = `${indexPath}.tmp-${process.pid}-${Date.now()}`;
      await writeFile(tmp, json, "utf8");
      await rename(tmp, indexPath);
    }).catch((err) => {
      console.warn("[battlemap-library] Could not persist library.json:", err?.message || err);
    });
    return writeChain;
  }

  async function loadIndexOnce() {
    if (loaded) return;
    loaded = true;
    await mkdir(battlemapsDir, { recursive: true });
    try {
      const raw = await readFile(indexPath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        state.customCategories = (Array.isArray(parsed.customCategories) ? parsed.customCategories : [])
          .map(normalizeCustomCategory)
          .filter(Boolean);
        state.customCatalogs = (Array.isArray(parsed.customCatalogs) ? parsed.customCatalogs : [])
          .map(normalizeCustomCatalog)
          .filter(Boolean);
        state.items = (Array.isArray(parsed.items) ? parsed.items : [])
          .map(normalizeLibraryItem)
          .filter(Boolean);
      }
    } catch (err) {
      if (err?.code !== "ENOENT") {
        console.warn("[battlemap-library] Resetting unreadable library.json:", err?.message || err);
      }
    }
  }

  function thumbFileNameFor(mediaFileName) {
    const stem = mediaFileName.replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 96);
    return `${stem}.jpg`;
  }

  function scheduleThumbnail(item) {
    if (!enableThumbnails || !item?.name) return;
    const isVideo = item.mediaType === "video";
    const needsImageThumb = !isVideo && (item.sizeBytes > 280 * 1024 || (item.width && item.width > 1000) || (item.height && item.height > 1000));
    if (!isVideo && !needsImageThumb) return;

    const thumbName = thumbFileNameFor(item.name);
    const thumbAbs = path.join(thumbsDir, thumbName);
    const thumbUrl = `/config/battlemaps/thumbs/${thumbName}`;

    if (existsSync(thumbAbs)) {
      if (item.thumbSrc !== thumbUrl) {
        item.thumbSrc = thumbUrl;
        void saveIndex();
      }
      return;
    }
    if (thumbInflight.has(item.name)) return;

    const srcAbs = path.join(battlemapsDir, item.name);
    const run = (async () => {
      try {
        await mkdir(thumbsDir, { recursive: true });
        const tmpAbs = `${thumbAbs}.tmp-${process.pid}-${Date.now()}.jpg`;
        const runFfmpeg = (args) => new Promise((resolve) => {
          const proc = spawn(ffmpegBin, args, { stdio: "ignore", windowsHide: true });
          const timer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} resolve(false); }, 15000);
          proc.on("error", () => { clearTimeout(timer); resolve(false); });
          proc.on("close", (code) => { clearTimeout(timer); resolve(code === 0); });
        });

        let ok = false;
        if (isVideo) {
          ok = await runFfmpeg([
            "-y", "-hide_banner", "-loglevel", "error",
            "-ss", "0.5", "-i", srcAbs,
            "-frames:v", "1",
            "-vf", "scale='min(480,iw)':-2:flags=lanczos",
            "-q:v", "5", tmpAbs,
          ]);
          if (!ok) {
            ok = await runFfmpeg([
              "-y", "-hide_banner", "-loglevel", "error",
              "-i", srcAbs,
              "-frames:v", "1",
              "-vf", "scale='min(480,iw)':-2:flags=lanczos",
              "-q:v", "5", tmpAbs,
            ]);
          }
        } else {
          ok = await runFfmpeg([
            "-y", "-hide_banner", "-loglevel", "error",
            "-i", srcAbs,
            "-frames:v", "1",
            "-vf", "scale='min(480,iw)':-2:flags=lanczos",
            "-q:v", "5", tmpAbs,
          ]);
        }

        if (ok && existsSync(tmpAbs)) {
          await rename(tmpAbs, thumbAbs);
          const found = state.items.find(x => x.name === item.name);
          if (found) {
            found.thumbSrc = thumbUrl;
            await saveIndex();
          }
        } else {
          await unlink(tmpAbs).catch(() => {});
        }
      } catch {
        // Optional acceleration — fallback to direct image or video icon
      } finally {
        thumbInflight.delete(item.name);
      }
    })();
    thumbInflight.set(item.name, run);
  }

  async function syncWithDisk() {
    await loadIndexOnce();
    await mkdir(battlemapsDir, { recursive: true });
    const entries = await readdir(battlemapsDir).catch(() => []);
    const diskFiles = new Map();

    for (const name of entries) {
      if (!MEDIA_EXT_RE.test(name)) continue;
      const abs = path.join(battlemapsDir, name);
      const st = await stat(abs).catch(() => null);
      if (!st?.isFile()) continue;
      diskFiles.set(name, { abs, st });
    }

    let dirty = false;
    const byName = new Map();
    const kept = [];

    for (const existing of state.items) {
      const disk = diskFiles.get(existing.name);
      if (!disk) {
        dirty = true;
        continue;
      }
      if (existing.sizeBytes !== disk.st.size) {
        existing.sizeBytes = disk.st.size;
        existing.updatedAt = disk.st.mtime.toISOString();
        dirty = true;
      }
      if (existing.mediaType === "image" && (!existing.width || !existing.height)) {
        try {
          const head = await readFile(disk.abs);
          const dims = probeImageDimensionsFromBuffer(head);
          if (dims?.width && dims?.height) {
            existing.width = dims.width;
            existing.height = dims.height;
            dirty = true;
          }
        } catch { /* ignore */ }
      }
      // Verify thumb still exists on disk
      if (existing.thumbSrc?.startsWith("/config/battlemaps/thumbs/")) {
        const thumbName = path.basename(existing.thumbSrc);
        if (!existsSync(path.join(thumbsDir, thumbName))) {
          existing.thumbSrc = existing.mediaType === "image" ? existing.src : null;
          dirty = true;
        }
      }
      byName.set(existing.name, existing);
      kept.push(existing);
    }

    for (const [name, { abs, st }] of diskFiles) {
      if (byName.has(name)) continue;
      const mediaType = VIDEO_EXT_RE.test(name) ? "video" : "image";
      let width = null;
      let height = null;
      if (mediaType === "image") {
        try {
          const buf = await readFile(abs);
          const dims = probeImageDimensionsFromBuffer(buf);
          width = dims?.width ?? null;
          height = dims?.height ?? null;
        } catch { /* ignore */ }
      }
      const title = cleanBattlemapTitle(name);
      const item = normalizeLibraryItem({
        id: name,
        name,
        title,
        mediaType,
        category: inferCategoryFromMeta({ title, fileName: name, mediaType, source: "upload" }),
        width,
        height,
        sizeBytes: st.size,
        addedAt: st.mtime.toISOString(),
        updatedAt: st.mtime.toISOString(),
        source: "upload",
      });
      if (item) {
        kept.push(item);
        dirty = true;
      }
    }

    state.items = kept;
    for (const item of state.items) {
      scheduleThumbnail(item);
    }
    if (dirty) await saveIndex();
    return {
      items: state.items,
      categories: getAllCategories(),
      customCategories: state.customCategories,
      customCatalogs: state.customCatalogs,
    };
  }

  async function saveSingleMediaBuffer({
    buffer,
    originalName,
    ext = null,
    title = null,
    category = null,
    tags = [],
    source = "upload",
    author = null,
    license = null,
    sourceUrl = null,
    externalKey = null,
    settings = null,
    parentId = null,
    versionNumber = null,
    versionLabel = null,
    editPrompt = null,
    editTool = null,
    editModelId = null,
  }) {
    await loadIndexOnce();
    if (!Buffer.isBuffer(buffer) || !buffer.length) {
      throw new Error("Empty battlemap file.");
    }
    if (buffer.length > MAX_UPLOAD_BYTES) {
      throw new Error("Battlemap file exceeds maximum 250 MB limit.");
    }

    const cleanBase = sanitizeFileStem(originalName);
    const extMatch = MEDIA_EXT_RE.exec(cleanBase);
    const resolvedExt = (ext || extMatch?.[0] || detectImageExtFromBuffer(buffer) || "").toLowerCase();
    if (!MEDIA_EXT_RE.test(`x${resolvedExt}`)) {
      throw new Error("Supported battlemap formats: JPG, PNG, WEBP, MP4, WEBM, MOV, ZIP, DD2VTT/UVTT.");
    }

    const stem = (extMatch ? cleanBase.slice(0, -extMatch[0].length) : cleanBase).slice(0, 64) || "battlemap";
    const fileName = `${stem}-${Date.now().toString(36)}${Math.floor(Math.random() * 36).toString(36)}${resolvedExt}`;
    await mkdir(battlemapsDir, { recursive: true });
    await writeFile(path.join(battlemapsDir, fileName), buffer);

    const mediaType = VIDEO_EXT_RE.test(resolvedExt) ? "video" : "image";
    const dims = mediaType === "image" ? probeImageDimensionsFromBuffer(buffer) : null;
    const resolvedTitle = (typeof title === "string" && title.trim())
      ? title.trim().slice(0, 120)
      : cleanBattlemapTitle(originalName || fileName);
    const resolvedTags = normalizeTags(tags);
    const validCatIds = new Set(getAllCategories().map(c => c.id));
    const requestedCat = typeof category === "string" && category.trim() ? slugifyCategoryId(category) : "";
    const resolvedCategory = requestedCat && requestedCat !== "all" && requestedCat !== "favorites" && validCatIds.has(requestedCat)
      ? requestedCat
      : inferCategoryFromMeta({ title: resolvedTitle, fileName, tags: resolvedTags, mediaType, source });

    const nowIso = new Date().toISOString();
    const item = normalizeLibraryItem({
      id: fileName,
      name: fileName,
      title: resolvedTitle,
      mediaType,
      category: resolvedCategory,
      tags: resolvedTags,
      favorite: false,
      width: dims?.width ?? null,
      height: dims?.height ?? null,
      sizeBytes: buffer.length,
      addedAt: nowIso,
      updatedAt: nowIso,
      lastUsedAt: null,
      source,
      author,
      license,
      sourceUrl,
      externalKey,
      parentId,
      versionNumber,
      versionLabel,
      editPrompt,
      editTool,
      editModelId,
      settings: settings ? normalizeBattlemapSettings(settings) : {},
    });

    state.items.unshift(item);
    await saveIndex();
    scheduleThumbnail(item);
    return item;
  }

  async function ingestBuffer(buffer, {
    filename = "battlemap.jpg",
    title = null,
    category = null,
    tags = [],
    source = "upload",
    author = null,
    license = null,
    sourceUrl = null,
    externalKey = null,
    editPrompt = null,
    editModelId = null,
    zipEntryFilter = null,
  } = {}) {
    await loadIndexOnce();
    if (!Buffer.isBuffer(buffer) || !buffer.length) {
      throw new Error("Empty battlemap upload.");
    }

    const lower = String(filename || "").toLowerCase();
    const detectedExt = detectImageExtFromBuffer(buffer);

    // 1. Universal VTT (.dd2vtt / .uvtt)
    if (UVTT_EXT_RE.test(lower)) {
      const parsed = parseUniversalVttBuffer(buffer, title || filename);
      const item = await saveSingleMediaBuffer({
        buffer: parsed.buffer,
        originalName: `${cleanBattlemapTitle(filename)}${parsed.ext}`,
        ext: parsed.ext,
        title: title || parsed.title,
        category,
        tags: [...normalizeTags(tags), "uvtt"],
        source,
        author,
        license,
        sourceUrl,
        externalKey,
        settings: parsed.settings,
      });
      return { items: [item], item };
    }

    // 2. ZIP Map Pack (.zip)
    if (ZIP_EXT_RE.test(lower) || detectedExt === ".zip") {
      let entries = parseZipEntries(buffer);
      if (typeof zipEntryFilter === "function") {
        const filtered = entries.filter(zipEntryFilter);
        if (filtered.length > 0) entries = filtered;
      }
      if (!entries.length) {
        throw new Error("No supported battlemap images, videos, or .dd2vtt files found inside ZIP archive.");
      }
      const imported = [];
      for (const entry of entries.slice(0, MAX_ZIP_FILES)) {
        if (UVTT_EXT_RE.test(entry.baseName)) {
          const parsed = parseUniversalVttBuffer(entry.data, entry.baseName);
          const item = await saveSingleMediaBuffer({
            buffer: parsed.buffer,
            originalName: `${cleanBattlemapTitle(entry.baseName)}${parsed.ext}`,
            ext: parsed.ext,
            title: entries.length === 1 && title ? title : parsed.title,
            category,
            tags: [...normalizeTags(tags), "uvtt"],
            source,
            author,
            license,
            sourceUrl,
            externalKey: externalKey ? (entries.length === 1 ? externalKey : `${externalKey}:${entry.baseName}`) : null,
            settings: parsed.settings,
          });
          imported.push(item);
        } else {
          const entryTitle = entries.length === 1 && title
            ? title
            : (title ? `${title} — ${cleanBattlemapTitle(entry.baseName)}` : cleanBattlemapTitle(entry.baseName));
          const item = await saveSingleMediaBuffer({
            buffer: entry.data,
            originalName: entry.baseName,
            title: entryTitle,
            category,
            tags,
            source,
            author,
            license,
            sourceUrl,
            externalKey: externalKey ? (entries.length === 1 ? externalKey : `${externalKey}:${entry.baseName}`) : null,
          });
          imported.push(item);
        }
      }
      return { items: imported, item: imported[0] };
    }

    // 3. Single Image or Video
    const item = await saveSingleMediaBuffer({
      buffer,
      originalName: filename,
      ext: MEDIA_EXT_RE.exec(lower)?.[0] || detectedExt,
      title,
      category,
      tags,
      source,
      author,
      license,
      sourceUrl,
      externalKey,
      editPrompt,
      editModelId,
    });
    return { items: [item], item };
  }

  async function importFromUrl(rawUrl, meta = {}) {
    await syncWithDisk();

    // If externalKey already downloaded, return existing item cleanly unless force=true
    if (meta.externalKey && !meta.force) {
      const existing = state.items.find(
        x => x.externalKey === meta.externalKey || (x.externalKey && x.externalKey.startsWith(`${meta.externalKey}:`)),
      );
      if (existing) {
        return { items: [existing], item: existing, alreadyExisted: true };
      }
    }

    const parsedUrl = await assertSafeRemoteUrl(rawUrl, { allowPrivate: allowPrivateUrls });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45_000);
    let resp;
    try {
      resp = await fetchFn(parsedUrl.toString(), {
        method: "GET",
        redirect: "follow",
        headers: { "User-Agent": "TableTopBeamer/2.2 (+battlemap-library)" },
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      throw new Error(`Download failed: ${err?.message || err}`);
    }

    try {
      if (!resp.ok) {
        throw new Error(`Remote server returned HTTP ${resp.status}.`);
      }
      if (resp.url && resp.url !== parsedUrl.toString()) {
        await assertSafeRemoteUrl(resp.url, { allowPrivate: allowPrivateUrls });
      }
      const cl = Number(resp.headers?.get?.("content-length") || 0);
      if (cl > MAX_UPLOAD_BYTES) {
        throw new Error("Remote file exceeds 250 MB limit.");
      }

      const arrayBuf = await resp.arrayBuffer();
      const buffer = Buffer.from(arrayBuf);
      if (!buffer.length) throw new Error("Downloaded file was empty.");
      if (buffer.length > MAX_UPLOAD_BYTES) throw new Error("Downloaded file exceeds 250 MB limit.");

      const contentType = String(resp.headers?.get?.("content-type") || "").toLowerCase();
      const cd = String(resp.headers?.get?.("content-disposition") || "");
      const cdMatch = /filename\*?=(?:UTF-8''|")?([^";\r\n]+)/i.exec(cd);
      const urlPathName = path.posix.basename(new URL(resp.url || parsedUrl.toString()).pathname || "");
      let filename = meta.filename || (cdMatch ? decodeURIComponent(cdMatch[1].replace(/"/g, "")) : "") || urlPathName || "battlemap";

      const cleanMime = contentType.split(";")[0].trim();
      const mimeToExt = {
        "image/png": ".png",
        "image/jpeg": ".jpg",
        "image/jpg": ".jpg",
        "image/webp": ".webp",
        "video/mp4": ".mp4",
        "video/webm": ".webm",
        "video/quicktime": ".mov",
        "application/zip": ".zip",
        "application/x-zip-compressed": ".zip",
      };
      if (!MEDIA_EXT_RE.test(filename) && !ZIP_EXT_RE.test(filename) && !UVTT_EXT_RE.test(filename)) {
        const ext = mimeToExt[cleanMime] || detectImageExtFromBuffer(buffer) || "";
        if (ext) {
          const stripped = filename.replace(/\.gif$/i, "").replace(/[^a-zA-Z0-9._-]+/g, "-") || "battlemap";
          filename = `${stripped}${ext}`;
        }
      }

      const result = await ingestBuffer(buffer, {
        ...meta,
        filename,
        source: meta.source || "url",
        sourceUrl: meta.sourceUrl || parsedUrl.toString(),
      });
      return { ...result, alreadyExisted: false };
    } finally {
      clearTimeout(timer);
    }
  }

  async function updateItem(nameOrId, patch = {}) {
    await syncWithDisk();
    const item = state.items.find(x => x.name === nameOrId || x.id === nameOrId || x.src === nameOrId);
    if (!item) return null;

    if (typeof patch.title === "string" && patch.title.trim()) {
      item.title = patch.title.trim().slice(0, 120);
    }
    if (patch.versionLabel !== undefined) {
      const vl = typeof patch.versionLabel === "string" ? patch.versionLabel.trim().slice(0, 80) : "";
      if (vl) item.versionLabel = vl;
      else delete item.versionLabel;
    }
    if (typeof patch.category === "string" && patch.category.trim()) {
      const catId = slugifyCategoryId(patch.category);
      const validIds = new Set(getAllCategories().map(c => c.id));
      if (validIds.has(catId)) item.category = catId;
    }
    if (patch.tags !== undefined) {
      item.tags = normalizeTags(patch.tags);
    }
    if (typeof patch.favorite === "boolean") {
      item.favorite = patch.favorite;
    }
    if (patch.settings === null) {
      item.settings = {};
    } else if (patch.settings && typeof patch.settings === "object") {
      item.settings = normalizeBattlemapSettings({ ...(item.settings ?? {}), ...patch.settings });
    }
    if (patch.touchUsed === true) {
      item.lastUsedAt = new Date().toISOString();
    }
    item.updatedAt = new Date().toISOString();
    await saveIndex();
    return item;
  }

  async function recordMapSettingsBySrc(src, settingsPatch = null, { touchUsed = false } = {}) {
    if (!src || !src.startsWith("/config/battlemaps/")) return null;
    await loadIndexOnce();
    const name = path.basename(src);
    const item = state.items.find(x => x.name === name);
    if (!item) return null;
    if (touchUsed) item.lastUsedAt = new Date().toISOString();
    if (settingsPatch && typeof settingsPatch === "object") {
      const cleanPatch = normalizeBattlemapSettings(settingsPatch);
      if (Object.keys(cleanPatch).length > 0) {
        item.settings = { ...(item.settings ?? {}), ...cleanPatch };
      }
    }
    await saveIndex();
    return item;
  }

  async function getItem(nameOrId) {
    await syncWithDisk();
    return state.items.find(x => x.name === nameOrId || x.id === nameOrId || x.src === nameOrId) || null;
  }

  function getAbsPath(itemOrName) {
    const fileName = typeof itemOrName === "string" ? path.basename(itemOrName) : itemOrName?.name;
    if (!fileName || !/^[\w.-]+\.(?:png|jpe?g|webp|mp4|webm|mov)$/i.test(fileName)) return null;
    return path.join(battlemapsDir, fileName);
  }

  async function listVersions(nameOrId) {
    await syncWithDisk();
    const target = state.items.find(x => x.name === nameOrId || x.id === nameOrId || x.src === nameOrId);
    if (!target) return null;
    const versions = getVersionsForItem(state.items, target);
    const root = versions[0] || target;
    return { rootId: getVersionRootId(root), root, versions };
  }

  async function createVersion(parentNameOrId, {
    buffer,
    originalName = null,
    ext = null,
    versionLabel = null,
    editPrompt = null,
    editTool = null,
    editModelId = null,
    title = null,
    category = null,
    tags = null,
    settings = null,
  } = {}) {
    await syncWithDisk();
    const parent = state.items.find(x => x.name === parentNameOrId || x.id === parentNameOrId || x.src === parentNameOrId);
    if (!parent) {
      throw new Error("Base battlemap not found in library.");
    }
    const existingFamily = getVersionsForItem(state.items, parent);
    const root = existingFamily[0] || parent;
    const rootId = root.id || root.name;
    if (!root.versionLabel) {
      root.versionLabel = "Original";
    }
    if (!root.versionNumber) {
      root.versionNumber = 1;
    }
    const maxVer = existingFamily.reduce((acc, v) => Math.max(acc, Number(v.versionNumber) || 1), 1);
    const nextVer = maxVer + 1;
    const cleanLabel = (typeof versionLabel === "string" && versionLabel.trim())
      ? versionLabel.trim().slice(0, 80)
      : (typeof editPrompt === "string" && editPrompt.trim()
        ? editPrompt.trim().slice(0, 44)
        : `Version ${nextVer}`);
    const resolvedTitle = (typeof title === "string" && title.trim())
      ? title.trim().slice(0, 120)
      : `${root.title || cleanBattlemapTitle(root.name)} (${cleanLabel})`.slice(0, 120);
    const stem = sanitizeFileStem(root.name.replace(/\.[^.]+$/, "")).slice(0, 48);
    const detected = ext || detectImageExtFromBuffer(buffer) || ".png";
    const resolvedName = originalName || `${stem}-v${nextVer}${detected}`;

    const item = await saveSingleMediaBuffer({
      buffer,
      originalName: resolvedName,
      ext: detected,
      title: resolvedTitle,
      category: category || root.category,
      tags: tags !== null ? tags : (root.tags || []),
      source: editTool === "animate" ? "ai-animate" : (editModelId ? "ai-inpaint" : "version"),
      author: root.author || null,
      license: root.license || null,
      sourceUrl: root.sourceUrl || null,
      settings: settings || root.settings || {},
      parentId: rootId,
      versionNumber: nextVer,
      versionLabel: cleanLabel,
      editPrompt: editPrompt || null,
      editTool: editTool || null,
      editModelId: editModelId || null,
    });
    const versions = getVersionsForItem(state.items, root);
    return { item, rootId, root, versions };
  }

  async function deleteItem(nameOrId) {
    await syncWithDisk();
    const idx = state.items.findIndex(x => x.name === nameOrId || x.id === nameOrId);
    const removedItem = idx >= 0 ? state.items[idx] : null;
    const targetName = removedItem ? removedItem.name : path.basename(String(nameOrId || "").trim());
    if (!targetName || !/^[\w.-]+\.(?:png|jpe?g|webp|mp4|webm|mov)$/i.test(targetName)) {
      return { removed: false, name: null };
    }
    await unlink(path.join(battlemapsDir, targetName)).catch(() => {});
    const thumbName = thumbFileNameFor(targetName);
    await unlink(path.join(thumbsDir, thumbName)).catch(() => {});
    if (idx >= 0) {
      state.items.splice(idx, 1);
      // If a root battlemap was deleted while child versions still exist, promote the earliest child so zero versions are orphaned!
      if (removedItem && !removedItem.parentId) {
        const oldRootId = removedItem.id || removedItem.name;
        const children = state.items
          .filter(x => x.parentId === oldRootId)
          .sort((a, b) => (Number(a.versionNumber) || 2) - (Number(b.versionNumber) || 2));
        if (children.length > 0) {
          const newRoot = children[0];
          delete newRoot.parentId;
          for (let i = 1; i < children.length; i++) {
            children[i].parentId = newRoot.id || newRoot.name;
          }
        }
      }
      await saveIndex();
    }
    return { removed: true, name: targetName };
  }

  async function addCategory(label) {
    await loadIndexOnce();
    const cat = normalizeCustomCategory({ label });
    if (!cat) {
      throw new Error("Category name must be non-empty and not duplicate a built-in category.");
    }
    if (!state.customCategories.some(c => c.id === cat.id)) {
      state.customCategories.push(cat);
      await saveIndex();
    }
    return { category: cat, categories: getAllCategories() };
  }

  async function removeCategory(id) {
    await syncWithDisk();
    const targetId = slugifyCategoryId(id);
    if (BUILTIN_CATEGORY_IDS.has(targetId)) {
      throw new Error("Built-in categories cannot be deleted.");
    }
    const before = state.customCategories.length;
    state.customCategories = state.customCategories.filter(c => c.id !== targetId);
    // Reassign maps in removed category to uncategorized
    for (const item of state.items) {
      if (item.category === targetId) item.category = "uncategorized";
    }
    if (state.customCategories.length !== before) await saveIndex();
    return { removed: state.customCategories.length !== before, categories: getAllCategories() };
  }

  async function addCustomCatalog({ name, url, kind = null }) {
    await loadIndexOnce();
    const trimmedUrl = String(url || "").trim();
    const ghMatch = /^(?:https?:\/\/github\.com\/)?([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+?)(?:\.git)?\/?$/i.exec(trimmedUrl);
    const resolvedKind = kind || (ghMatch ? "github" : "json");
    const resolvedUrl = resolvedKind === "github" && ghMatch
      ? `https://github.com/${ghMatch[1]}`
      : trimmedUrl;
    await assertSafeRemoteUrl(resolvedUrl, { allowPrivate: allowPrivateUrls });
    const entry = normalizeCustomCatalog({
      name: name || (ghMatch ? ghMatch[1] : new URL(resolvedUrl).hostname),
      url: resolvedUrl,
      kind: resolvedKind,
    });
    if (!entry) throw new Error("Invalid catalog definition.");
    const existingIdx = state.customCatalogs.findIndex(c => c.url === entry.url);
    if (existingIdx >= 0) state.customCatalogs[existingIdx] = entry;
    else state.customCatalogs.push(entry);
    await saveIndex();
    return { catalog: entry, customCatalogs: state.customCatalogs };
  }

  async function removeCustomCatalog(id) {
    await loadIndexOnce();
    const before = state.customCatalogs.length;
    state.customCatalogs = state.customCatalogs.filter(c => c.id !== id);
    if (state.customCatalogs.length !== before) await saveIndex();
    return { removed: state.customCatalogs.length !== before, customCatalogs: state.customCatalogs };
  }

  async function getCustomCatalogs() {
    await loadIndexOnce();
    return [...state.customCatalogs];
  }

  return {
    list: syncWithDisk,
    getItem,
    getAbsPath,
    listVersions,
    createVersion,
    ingestBuffer,
    importFromUrl,
    updateItem,
    recordMapSettingsBySrc,
    deleteItem,
    addCategory,
    removeCategory,
    addCustomCatalog,
    removeCustomCatalog,
    getCustomCatalogs,
    getAllCategories,
  };
}
