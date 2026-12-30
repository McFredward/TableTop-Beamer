// Built-in Add-ons Registry (`builtin-addons/`).
// Ships official TableTop Beamer boards inside the repository using the EXACT
// same Board Package (`package.json`, schema `tt-beamer.board-package.v4`) and
// Add-on SDK (`index.mjs`) formats as external GitHub community add-ons, so any
// built-in add-on folder can be moved out to its own repository without rewrite.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { BOARD_PACKAGE_SCHEMA, inspectBoardPackageDir } from "./board-package-addon.mjs";

const SAFE_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/i;

function isPathInside(candidate, baseDir) {
  const absCand = path.resolve(candidate);
  const absBase = path.resolve(baseDir);
  if (process.platform === "win32") {
    return absCand.toLowerCase().startsWith(`${absBase.toLowerCase()}${path.sep}`);
  }
  return absCand.startsWith(`${absBase}${path.sep}`);
}

function normalizeRelAssetPath(raw) {
  if (typeof raw !== "string") return "";
  const cleaned = raw.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleaned || cleaned.includes("\0") || cleaned.includes("..")) return "";
  const parts = cleaned.split("/").filter(Boolean);
  if (!parts.length || parts.some(p => p === "." || p === ".." || p.startsWith("."))) return "";
  return parts.join("/");
}

/**
 * Synchronous fallback reader for `readConfiguredBoard()` / `readBoardVideoCodec()`.
 * Looks up a built-in Board Package add-on by boardId without requiring async boot.
 */
export function readBuiltinBoardPackageSync(rootDir, boardId) {
  if (!rootDir || !boardId || !SAFE_ID_RE.test(String(boardId))) return null;
  const builtinDir = path.join(rootDir, "builtin-addons");
  if (!existsSync(builtinDir)) return null;

  // Fast path: folder name matches boardId
  const fastPkg = path.join(builtinDir, String(boardId), "package.json");
  const candidates = [];
  if (existsSync(fastPkg)) {
    candidates.push(fastPkg);
  }
  try {
    for (const entry of readdirSync(builtinDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === String(boardId)) continue;
      const p = path.join(builtinDir, entry.name, "package.json");
      if (existsSync(p)) candidates.push(p);
    }
  } catch {
    return null;
  }

  for (const pkgPath of candidates) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8").replace(/^\uFEFF/, ""));
      if (pkg?.schema !== BOARD_PACKAGE_SCHEMA || !pkg.board || typeof pkg.board !== "object") continue;
      const bid = String(pkg.boardId || pkg.board.boardId || "").trim();
      if (bid === String(boardId)) {
        return {
          ...pkg.board,
          boardId: bid,
          metadata: {
            ...(pkg.board.metadata && typeof pkg.board.metadata === "object" ? pkg.board.metadata : {}),
            builtinAddonId: path.basename(path.dirname(pkgPath)),
          },
        };
      }
    } catch {
      continue;
    }
  }
  return null;
}

export function createBuiltinAddonsRegistry({
  rootDir,
  builtinAddonsDir = path.join(rootDir, "builtin-addons"),
} = {}) {
  const packagesById = new Map();       // addonId -> record
  const packagesByBoardId = new Map();  // boardId -> record
  const sdkDirs = [];                   // [{ id, dirPath }]
  const assetRouteMap = new Map();      // "/config/boards/assets/..." or "/resources/..." -> { filePath, allowedBaseDir }
  const resourcePathsSet = new Set();   // "/resources/..."
  let discoverPromise = null;

  function registerPackageAsset(pkgDir, relPath) {
    const rel = normalizeRelAssetPath(relPath);
    if (!rel) return;
    if (!rel.startsWith("config/boards/assets/") && !rel.startsWith("resources/")) return;
    const abs = path.resolve(pkgDir, ...rel.split("/"));
    if (!isPathInside(abs, pkgDir)) return;
    try {
      if (!statSync(abs).isFile()) return;
    } catch {
      return;
    }
    const route = `/${rel}`;
    if (!assetRouteMap.has(route)) {
      assetRouteMap.set(route, { filePath: abs, allowedBaseDir: path.resolve(pkgDir) });
    }
    if (route.startsWith("/resources/")) {
      resourcePathsSet.add(route);
    }
  }

  async function scanDir() {
    packagesById.clear();
    packagesByBoardId.clear();
    sdkDirs.length = 0;
    assetRouteMap.clear();
    resourcePathsSet.clear();

    let entries = [];
    try {
      entries = await readdir(builtinAddonsDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.name.startsWith(".") || !SAFE_ID_RE.test(entry.name)) continue;
      const dirPath = path.join(builtinAddonsDir, entry.name);
      const info = await lstat(dirPath).catch(() => null);
      if (!info || info.isSymbolicLink() || !info.isDirectory()) continue;

      const indexStat = await lstat(path.join(dirPath, "index.mjs")).catch(() => null);
      if (indexStat && indexStat.isFile() && !indexStat.isSymbolicLink()) {
        sdkDirs.push({ id: entry.name.toLowerCase(), dirPath });
        continue;
      }

      const pkgInfo = await inspectBoardPackageDir(dirPath).catch(() => null);
      if (!pkgInfo) continue;

      let pkg;
      try {
        const raw = await readFile(path.join(dirPath, "package.json"), "utf8");
        pkg = JSON.parse(raw.replace(/^\uFEFF/, ""));
      } catch {
        continue;
      }
      if (!pkg || pkg.schema !== BOARD_PACKAGE_SCHEMA || !pkg.board || typeof pkg.board !== "object") continue;

      const addonId = entry.name.toLowerCase();
      const boardId = String(pkg.boardId || pkg.board.boardId || addonId).trim();
      if (!boardId || !SAFE_ID_RE.test(boardId)) continue;

      const board = {
        ...pkg.board,
        boardId,
        metadata: {
          ...(pkg.board.metadata && typeof pkg.board.metadata === "object" ? pkg.board.metadata : {}),
          builtinAddonId: addonId,
          builtin: true,
        },
      };

      // Register all package assets so server static routes & resource pickers resolve seamlessly.
      if (typeof pkg.boardImagePath === "string") registerPackageAsset(dirPath, pkg.boardImagePath);
      if (typeof pkg.calibrationImagePath === "string") registerPackageAsset(dirPath, pkg.calibrationImagePath);
      if (typeof board.metadata?.imageSrc === "string") registerPackageAsset(dirPath, board.metadata.imageSrc);
      if (typeof board.metadata?.calibrationImageSrc === "string") registerPackageAsset(dirPath, board.metadata.calibrationImageSrc);
      if (Array.isArray(pkg.resourcePaths)) {
        for (const r of pkg.resourcePaths) registerPackageAsset(dirPath, r);
      }

      const record = {
        id: addonId,
        kind: "board-package",
        builtin: true,
        version: pkgInfo.version || String(pkg.version || "1.0.0"),
        name: pkgInfo.name || board.metadata?.name || addonId,
        description: pkgInfo.description || board.metadata?.subtitle || "",
        boardId,
        boardName: board.metadata?.name || addonId,
        dirPath,
        board,
        projectionProfiles: pkg.projectionProfiles && typeof pkg.projectionProfiles === "object"
          ? pkg.projectionProfiles
          : null,
      };
      packagesById.set(addonId, record);
      packagesByBoardId.set(boardId, record);
    }
  }

  function ensureDiscovered() {
    if (!discoverPromise) {
      discoverPromise = scanDir().catch((err) => {
        console.warn("[builtin-addons] discovery failed:", err?.message || err);
      });
    }
    return discoverPromise;
  }

  async function discover() {
    discoverPromise = scanDir();
    return discoverPromise;
  }

  function getBoards() {
    return [...packagesByBoardId.values()].map(rec => structuredClone(rec.board));
  }

  function getBoard(boardId) {
    const rec = packagesByBoardId.get(String(boardId || "").trim());
    return rec ? structuredClone(rec.board) : null;
  }

  function hasBoard(boardId) {
    return packagesByBoardId.has(String(boardId || "").trim());
  }

  function listBoardPackageMetas() {
    return [...packagesById.values()].map(rec => ({
      id: rec.id,
      kind: "board-package",
      builtin: true,
      installed: true,
      managed: false,
      developerFolder: false,
      update: false,
      restartRequired: false,
      requiresRestartOnUpdate: false,
      version: rec.version,
      installedVersion: rec.version,
      name: rec.name,
      label: rec.name,
      description: rec.description,
      boardId: rec.boardId,
      boardName: rec.boardName,
      models: [],
      missingRequiredModels: 0,
    }));
  }

  function resolveAssetFile(routePath) {
    if (typeof routePath !== "string") return null;
    const clean = routePath.split(/[?#]/, 1)[0];
    return assetRouteMap.get(clean) || null;
  }

  function listResourcePaths() {
    return [...resourcePathsSet];
  }

  function getProjectionProfiles(boardId) {
    const rec = packagesByBoardId.get(String(boardId || "").trim());
    return rec?.projectionProfiles ? structuredClone(rec.projectionProfiles) : null;
  }

  return {
    discover,
    ensureDiscovered,
    getBoards,
    getBoard,
    hasBoard,
    listBoardPackageMetas,
    listSdkDirs: () => [...sdkDirs],
    resolveAssetFile,
    listResourcePaths,
    getProjectionProfiles,
  };
}
