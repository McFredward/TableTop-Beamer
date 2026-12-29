// GitHub-hosted Board Package Add-on adapter.
// Normal board games (artwork, rooms, play areas, objects, animations, audio)
// require ZERO SDK code: authors simply export their board via Settings -> Board
// -> Export Board (.zip) and commit the extracted contents (`package.json`,
// `config/boards/assets/...`, `resources/...`) directly to a GitHub repository.
// TableTop Beamer installs, hot-updates (no restart), and cleanly uninstalls
// those repositories through the exact same Settings -> Add-ons flow.

import { lstat, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { normalizeAddonVersion } from "./addon-sdk.mjs";

export const BOARD_PACKAGE_SCHEMA = "tt-beamer.board-package.v4";
export const BOARD_IMPORT_SCHEMA = "tt-beamer.board-import.v1";
export const BOARD_PACKAGE_STATE_FILE = ".board-package-state.json";
export const BOARD_PACKAGE_STATE_SCHEMA = "tt-beamer.board-package-addon-state.v1";
export const BOARD_PACKAGE_IMAGE_FIELDS = Object.freeze({
  boardImagePath: "imageSrc",
  calibrationImagePath: "calibrationImageSrc",
});

const DEFAULT_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const ALLOWED_IMAGE_EXTS = new Set(["jpg", "jpeg", "png", "webp"]);

function defaultSanitizeBoardFileName(boardId) {
  const safe = String(boardId || "").trim().toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-");
  return safe.replace(/^-|-$/g, "");
}

function isWithinDir(parentDir, targetPath) {
  const resolvedParent = path.resolve(parentDir);
  const resolvedTarget = path.resolve(targetPath);
  return resolvedTarget.startsWith(resolvedParent + path.sep);
}

function normalizeRelPath(raw) {
  const cleaned = String(raw || "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleaned || cleaned.includes("\0")) return "";
  const parts = cleaned.split("/");
  if (parts.some(p => !p || p === "." || p === "..")) return "";
  return parts.join("/");
}

function collectBoardResourceRefs(node, outSet, speechAssetForLanguage) {
  if (!node) return;
  if (typeof node === "string") {
    const trimmed = node.trim();
    if (/^\/?resources\//i.test(trimmed)) {
      const rel = normalizeRelPath(trimmed);
      if (rel && rel.startsWith("resources/")) {
        outSet.add(rel);
        if (typeof speechAssetForLanguage === "function") {
          const withSlash = `/${rel}`;
          for (const lang of ["de", "en"]) {
            const variant = speechAssetForLanguage(withSlash, lang);
            if (variant && variant !== withSlash) {
              const varRel = normalizeRelPath(variant);
              if (varRel && varRel.startsWith("resources/")) outSet.add(varRel);
            }
          }
        }
      }
    }
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectBoardResourceRefs(item, outSet, speechAssetForLanguage);
    return;
  }
  if (typeof node === "object") {
    for (const val of Object.values(node)) collectBoardResourceRefs(val, outSet, speechAssetForLanguage);
  }
}

async function fileExists(targetPath) {
  try {
    const st = await stat(targetPath);
    return st.isFile();
  } catch {
    return false;
  }
}

async function collectRefsFromOtherBoards(boardStorageDir, excludeSafeBoardId, speechAssetForLanguage) {
  const refs = new Set();
  let entries = [];
  try {
    entries = await readdir(boardStorageDir, { withFileTypes: true });
  } catch {
    return refs;
  }
  const excludeName = excludeSafeBoardId ? `${excludeSafeBoardId}.json` : "";
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json") || entry.name.startsWith(".")) continue;
    if (excludeName && entry.name === excludeName) continue;
    try {
      const raw = await readFile(path.join(boardStorageDir, entry.name), "utf8");
      const parsed = JSON.parse(raw);
      collectBoardResourceRefs(parsed?.board ?? parsed, refs, speechAssetForLanguage);
    } catch {
      // Ignore unreadable/corrupt unrelated board files
    }
  }
  return refs;
}

/**
 * Inspect an unpacked directory to determine whether it contains a valid
 * TableTop Beamer exported Board Package (`package.json` with
 * `schema === "tt-beamer.board-package.v4"` and a `board` object).
 * Returns `null` for non-board-package repos (such as npm packages without the schema).
 */
export async function inspectBoardPackageDir(dirPath) {
  const pkgPath = path.join(dirPath, "package.json");
  const pkgInfo = await lstat(pkgPath).catch(() => null);
  if (!pkgInfo || !pkgInfo.isFile() || pkgInfo.isSymbolicLink()) return null;

  let manifest;
  try {
    const raw = await readFile(pkgPath, "utf8");
    manifest = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
  if (!manifest || typeof manifest !== "object") return null;
  if (manifest.schema !== BOARD_PACKAGE_SCHEMA) return null;
  if (!manifest.board || typeof manifest.board !== "object") return null;

  const board = manifest.board;
  const boardId = String(board.boardId || manifest.boardId || "").trim();
  const name = String(board.metadata?.name || boardId || "").trim();
  const version = normalizeAddonVersion(manifest.version ?? board.metadata?.version ?? "");
  const description = String(
    manifest.description
    || board.metadata?.description
    || board.metadata?.subtitle
    || "",
  ).trim().slice(0, 280);

  return {
    manifest,
    boardId,
    name,
    version,
    description,
    boardImagePath: normalizeRelPath(manifest.boardImagePath || ""),
    calibrationImagePath: normalizeRelPath(manifest.calibrationImagePath || ""),
    resourcePaths: Array.isArray(manifest.resourcePaths)
      ? manifest.resourcePaths.map(normalizeRelPath).filter(Boolean)
      : [],
  };
}

/**
 * Validate a Board Package directory on disk (used by `scripts/validate-addon.mjs`).
 */
export async function validateBoardPackageDir(dirPath) {
  const resolved = path.resolve(dirPath);
  const errors = [];
  const warnings = [];

  const indexStat = await lstat(path.join(resolved, "index.mjs")).catch(() => null);
  if (indexStat) {
    errors.push("Board package add-ons must not contain index.mjs (no SDK code allowed for standard board packages).");
  }

  const pkgPath = path.join(resolved, "package.json");
  const pkgStat = await lstat(pkgPath).catch(() => null);
  if (!pkgStat || !pkgStat.isFile() || pkgStat.isSymbolicLink()) {
    return { ok: false, kind: "board-package", errors: [`Missing regular file: ${pkgPath}`], warnings, id: null };
  }

  let manifest;
  try {
    manifest = JSON.parse((await readFile(pkgPath, "utf8")).replace(/^\uFEFF/, ""));
  } catch (err) {
    return { ok: false, kind: "board-package", errors: [`package.json is invalid JSON: ${err?.message || err}`], warnings, id: null };
  }

  if (manifest?.schema !== BOARD_PACKAGE_SCHEMA) {
    errors.push(`package.json schema must be '${BOARD_PACKAGE_SCHEMA}' (found '${manifest?.schema || "none"}'). Re-export via Settings -> Board -> Export Board (.zip).`);
  }
  const board = manifest?.board;
  if (!board || typeof board !== "object") {
    errors.push("package.json must contain a 'board' object.");
    return { ok: false, kind: "board-package", errors, warnings, id: null };
  }

  const boardId = String(board.boardId || manifest.boardId || "").trim();
  const safeId = defaultSanitizeBoardFileName(boardId);
  const version = normalizeAddonVersion(manifest.version ?? board.metadata?.version ?? "");
  if (!safeId) errors.push("board.boardId must be a non-empty valid identifier.");
  if (!version) errors.push("package.json must declare a non-empty 'version' string chosen by the add-on (e.g. '1.0.0', '2.1', '2026.12').");
  if (!String(board.metadata?.name || "").trim()) errors.push("board.metadata.name is required.");
  if (!String(board.metadata?.imageSrc || "").trim()) errors.push("board.metadata.imageSrc is required.");

  // Verify declared image assets exist inside the package directory
  for (const [packageField] of Object.entries(BOARD_PACKAGE_IMAGE_FIELDS)) {
    const rawRel = manifest?.[packageField];
    if (!rawRel) continue;
    const rel = normalizeRelPath(rawRel);
    if (!rel) {
      errors.push(`Invalid path in ${packageField}: '${rawRel}'.`);
      continue;
    }
    const abs = path.join(resolved, rel);
    const st = isWithinDir(resolved, abs) ? await lstat(abs).catch(() => null) : null;
    if (!st || !st.isFile() || st.isSymbolicLink()) {
      errors.push(`Declared ${packageField} '${rel}' is missing or not a regular file.`);
    }
  }

  // Verify declared resourcePaths exist and live strictly under resources/
  const declaredResources = Array.isArray(manifest.resourcePaths) ? manifest.resourcePaths : [];
  for (const rawRel of declaredResources) {
    const rel = normalizeRelPath(rawRel);
    if (!rel || !rel.startsWith("resources/")) {
      errors.push(`Invalid resource path in resourcePaths: '${rawRel}' (must be under resources/).`);
      continue;
    }
    const abs = path.join(resolved, rel);
    const st = isWithinDir(resolved, abs) ? await lstat(abs).catch(() => null) : null;
    if (!st || !st.isFile() || st.isSymbolicLink()) {
      errors.push(`Declared resource '${rel}' is missing or not a regular file.`);
    }
  }

  if (!manifest.boardImagePath) {
    warnings.push("boardImagePath is empty — board artwork relies on an external URL or pre-existing local file.");
  }

  return {
    ok: errors.length === 0,
    kind: "board-package",
    errors,
    warnings,
    id: safeId || null,
    name: String(board.metadata?.name || safeId || "").trim() || null,
    version: version || null,
  };
}

export function createBoardPackageAddonAdapter({
  rootDir = process.cwd(),
  boardStorageDir = path.join(rootDir, "config", "boards"),
  boardAssetsDir = path.join(rootDir, "config", "boards", "assets"),
  resourcesDir = path.join(rootDir, "resources"),
  imageImportMaxBytes = DEFAULT_IMAGE_MAX_BYTES,
  normalizeBoardDefinition = null,
  migratePlayAreaProfile = null,
  playAreaLayoutVersion = 0,
  sanitizeBoardFileName = defaultSanitizeBoardFileName,
  editProjectionProfiles = null,
  saveProjectionProfilesRaw = null,
  speechAssetForLanguage = null,
  isBuiltinBoardId = () => false,
  isSdkBoardId = () => false,
} = {}) {
  async function hasInstalledBoard(boardId) {
    const safeId = sanitizeBoardFileName(boardId);
    if (!safeId) return false;
    return fileExists(path.join(boardStorageDir, `${safeId}.json`));
  }

  async function readBoardOwnerAddonId(safeBoardId) {
    const boardPath = path.join(boardStorageDir, `${safeBoardId}.json`);
    try {
      const parsed = JSON.parse(await readFile(boardPath, "utf8"));
      return typeof parsed?.addonPackageId === "string" ? parsed.addonPackageId : null;
    } catch {
      return null;
    }
  }

  async function resolveTargetBoardId(rawBoardId, { addonId, previousState }) {
    if (previousState?.boardId) {
      const prevSafe = sanitizeBoardFileName(previousState.boardId);
      if (prevSafe && !isBuiltinBoardId(prevSafe) && !isSdkBoardId(prevSafe)) {
        return prevSafe;
      }
    }

    const preferred = sanitizeBoardFileName(rawBoardId) || sanitizeBoardFileName(addonId);
    const isUsable = async (candidate) => {
      if (!candidate) return false;
      if (isBuiltinBoardId(candidate) || isSdkBoardId(candidate)) return false;
      const targetPath = path.join(boardStorageDir, `${candidate}.json`);
      if (!(await fileExists(targetPath))) return true;
      const owner = await readBoardOwnerAddonId(candidate);
      return owner === addonId;
    };

    if (await isUsable(preferred)) return preferred;

    const base = sanitizeBoardFileName(`addon-${addonId}`) || "addon-board";
    if (await isUsable(base)) return base;
    for (let suffix = 2; suffix <= 500; suffix += 1) {
      const candidate = `${base}-${suffix}`;
      if (await isUsable(candidate)) return candidate;
    }
    throw Object.assign(new Error(`Could not allocate a unique board ID for add-on '${addonId}'.`), { statusCode: 409 });
  }

  async function installFromDir(extractDir, { addonId, commit = "", previousState = null } = {}) {
    const pkgInfo = await inspectBoardPackageDir(extractDir);
    if (!pkgInfo) {
      throw Object.assign(
        new Error(`Board package is missing a valid package.json with schema '${BOARD_PACKAGE_SCHEMA}'.`),
        { statusCode: 422 },
      );
    }
    if (!pkgInfo.version) {
      throw Object.assign(
        new Error("Board package package.json must declare a non-empty 'version' string (e.g. '1.0.0')."),
        { statusCode: 422 },
      );
    }

    const manifest = pkgInfo.manifest;
    const incomingBoard = structuredClone(manifest.board);

    let board;
    if (typeof normalizeBoardDefinition === "function") {
      const normalized = normalizeBoardDefinition(incomingBoard, {
        source: "addon-package",
        allowEmptyRoomCatalog: true,
      });
      if (!normalized?.ok) {
        const detail = Array.isArray(normalized?.issues) && normalized.issues.length
          ? `: ${normalized.issues.join("; ")}`
          : "";
        throw Object.assign(new Error(`Board package validation failed${detail}`), { statusCode: 422 });
      }
      board = normalized.board;
    } else {
      const bId = String(incomingBoard?.boardId || manifest.boardId || "").trim();
      const bName = String(incomingBoard?.metadata?.name || "").trim();
      const bImg = String(incomingBoard?.metadata?.imageSrc || "").trim();
      if (!bId || !bName || !bImg) {
        throw Object.assign(new Error("Board package validation failed: boardId, metadata.name, and metadata.imageSrc are required."), { statusCode: 422 });
      }
      board = {
        ...incomingBoard,
        boardId: bId,
        metadata: { ...incomingBoard.metadata, name: bName, imageSrc: bImg, source: "addon-package" },
        roomCatalog: Array.isArray(incomingBoard.roomCatalog) ? incomingBoard.roomCatalog : [],
        roomClusters: Array.isArray(incomingBoard.roomClusters) ? incomingBoard.roomClusters : [],
      };
    }

    if (
      typeof migratePlayAreaProfile === "function"
      && playAreaLayoutVersion > 0
      && !(Number(incomingBoard.playAreaLayoutVersion) >= playAreaLayoutVersion)
    ) {
      Object.assign(board, migratePlayAreaProfile(incomingBoard));
    }

    const originalBoardId = board.boardId;
    await mkdir(boardStorageDir, { recursive: true });
    await mkdir(boardAssetsDir, { recursive: true });

    const targetBoardId = await resolveTargetBoardId(originalBoardId, { addonId, previousState });
    if (targetBoardId !== board.boardId) {
      board.boardId = targetBoardId;
      if (Array.isArray(board.defaultAnimations)) {
        for (const entry of board.defaultAnimations) {
          if (entry && typeof entry === "object") {
            entry.boardId = targetBoardId;
          }
        }
      }
    }

    // Collect every candidate resources/... file from manifest.resourcePaths + board references
    const candidateResources = new Set();
    for (const rel of pkgInfo.resourcePaths) {
      if (rel.startsWith("resources/")) candidateResources.add(rel);
    }
    collectBoardResourceRefs(board, candidateResources, speechAssetForLanguage);

    const prevOwnedResources = new Set(
      Array.isArray(previousState?.installedResources)
        ? previousState.installedResources.map(normalizeRelPath).filter(r => r.startsWith("resources/"))
        : [],
    );
    const otherBoardRefs = prevOwnedResources.size > 0
      ? await collectRefsFromOtherBoards(boardStorageDir, targetBoardId, speechAssetForLanguage)
      : new Set();

    const ownedResources = new Set(prevOwnedResources);
    let resourcesWritten = 0;
    let resourcesSkipped = 0;

    for (const rel of candidateResources) {
      const srcPath = path.join(extractDir, rel);
      const destPath = path.join(rootDir, rel);
      if (!isWithinDir(extractDir, srcPath) || !isWithinDir(resourcesDir, destPath)) {
        resourcesSkipped += 1;
        continue;
      }
      const srcStat = await lstat(srcPath).catch(() => null);
      if (!srcStat || !srcStat.isFile() || srcStat.isSymbolicLink()) {
        resourcesSkipped += 1;
        continue;
      }

      const destExists = await fileExists(destPath);
      if (destExists) {
        // Never overwrite pre-existing resources owned by core or another board;
        // only update a resource if this add-on originally installed it and no other board uses it.
        if (!prevOwnedResources.has(rel) || otherBoardRefs.has(rel)) {
          resourcesSkipped += 1;
          continue;
        }
      }
      await mkdir(path.dirname(destPath), { recursive: true });
      const data = await readFile(srcPath);
      await writeFile(destPath, data);
      ownedResources.add(rel);
      resourcesWritten += 1;
    }

    // Copy board images (`boardImagePath`, `calibrationImagePath`) with deterministic commit-tagged filenames
    const shortCommit = /^[0-9a-f]{7,40}$/i.test(commit) ? commit.slice(0, 8).toLowerCase() : Date.now().toString(36);
    const installedAssets = [];
    for (const [packageField, metadataField] of Object.entries(BOARD_PACKAGE_IMAGE_FIELDS)) {
      const rawCandidate = manifest?.[packageField]
        || (!/^https?:\/\//i.test(String(board?.metadata?.[metadataField] || "").trim())
          ? board?.metadata?.[metadataField]
          : "");
      const rel = normalizeRelPath(rawCandidate || "");
      if (!rel) continue;
      if (rel.startsWith("resources/")) {
        const resDest = path.join(rootDir, rel);
        if (isWithinDir(resourcesDir, resDest) && await fileExists(resDest)) {
          board.metadata[metadataField] = `/${rel}`;
        }
        continue;
      }
      const srcPath = path.join(extractDir, rel);
      if (!isWithinDir(extractDir, srcPath)) continue;
      const srcStat = await lstat(srcPath).catch(() => null);
      if (!srcStat || !srcStat.isFile() || srcStat.isSymbolicLink()) continue;
      if (srcStat.size === 0 || srcStat.size > imageImportMaxBytes) continue;

      const extRaw = path.extname(rel).slice(1).toLowerCase();
      const validExt = ALLOWED_IMAGE_EXTS.has(extRaw) ? extRaw : "png";
      const role = metadataField === "imageSrc" ? "board" : "calibration";
      const fileName = `addon-${sanitizeBoardFileName(addonId) || "pkg"}-${role}-${shortCommit}.${validExt}`;
      const destPath = path.join(boardAssetsDir, fileName);
      if (!isWithinDir(boardAssetsDir, destPath)) continue;
      const imgBuf = await readFile(srcPath);
      await writeFile(destPath, imgBuf);
      board.metadata[metadataField] = `/config/boards/assets/${fileName}`;
      installedAssets.push(`config/boards/assets/${fileName}`);
    }

    // Write unified board JSON atomically with outer `addonPackageId` ownership tag
    const boardPath = path.join(boardStorageDir, `${targetBoardId}.json`);
    const tmpBoardPath = `${boardPath}.tmp-${process.pid}-${Date.now()}`;
    const boardPayload = {
      schema: BOARD_IMPORT_SCHEMA,
      importedAt: new Date().toISOString(),
      addonPackageId: addonId,
      board,
    };
    await writeFile(tmpBoardPath, `${JSON.stringify(boardPayload, null, 2)}\n`, "utf8");
    await rename(tmpBoardPath, boardPath);

    // Merge align-mode projection profiles (existing local user profiles win on update)
    const projectionProfiles = manifest?.projectionProfiles;
    if (
      projectionProfiles
      && typeof projectionProfiles === "object"
      && !Array.isArray(projectionProfiles)
      && typeof editProjectionProfiles === "function"
      && typeof saveProjectionProfilesRaw === "function"
    ) {
      await editProjectionProfiles(async (all) => {
        const existing = all[targetBoardId] && typeof all[targetBoardId] === "object" ? all[targetBoardId] : {};
        all[targetBoardId] = {
          ...projectionProfiles,
          ...existing,
        };
        await saveProjectionProfilesRaw(all);
      });
    }

    // Remove superseded board asset files from the previous commit of this add-on
    const newAssetSet = new Set(installedAssets);
    const prevAssets = Array.isArray(previousState?.installedAssets) ? previousState.installedAssets : [];
    for (const oldRelRaw of prevAssets) {
      const oldRel = normalizeRelPath(oldRelRaw);
      if (!oldRel || newAssetSet.has(oldRel)) continue;
      const oldAbs = path.join(rootDir, oldRel);
      if (!isWithinDir(boardAssetsDir, oldAbs)) continue;
      await unlink(oldAbs).catch(() => {});
    }

    return {
      schema: BOARD_PACKAGE_STATE_SCHEMA,
      kind: "board-package",
      addonId,
      version: pkgInfo.version,
      boardId: targetBoardId,
      originalBoardId,
      boardName: board.metadata.name,
      installedAssets,
      installedResources: [...ownedResources],
      resourcesWritten,
      resourcesSkipped,
      installedAt: new Date().toISOString(),
    };
  }

  async function uninstall(state) {
    if (!state || typeof state !== "object") {
      return { boardId: null, removedBoard: false, assetsRemoved: 0, resourcesRemoved: 0, resourcesKeptShared: 0 };
    }
    const safeBoardId = sanitizeBoardFileName(state.boardId);
    let removedBoard = false;

    if (safeBoardId && !isBuiltinBoardId(safeBoardId) && !isSdkBoardId(safeBoardId)) {
      const boardPath = path.join(boardStorageDir, `${safeBoardId}.json`);
      if (await fileExists(boardPath)) {
        const owner = await readBoardOwnerAddonId(safeBoardId);
        if (!owner || owner === state.addonId) {
          await unlink(boardPath).catch(() => {});
          removedBoard = true;
        }
      }
    }

    let assetsRemoved = 0;
    for (const relRaw of Array.isArray(state.installedAssets) ? state.installedAssets : []) {
      const rel = normalizeRelPath(relRaw);
      if (!rel) continue;
      const abs = path.join(rootDir, rel);
      if (!isWithinDir(boardAssetsDir, abs)) continue;
      try {
        await unlink(abs);
        assetsRemoved += 1;
      } catch {
        // Already removed
      }
    }

    // Only delete resources originally added by this add-on if no remaining board references them
    const remainingRefs = await collectRefsFromOtherBoards(boardStorageDir, null, speechAssetForLanguage);
    let resourcesRemoved = 0;
    let resourcesKeptShared = 0;
    for (const relRaw of Array.isArray(state.installedResources) ? state.installedResources : []) {
      const rel = normalizeRelPath(relRaw);
      if (!rel || !rel.startsWith("resources/")) continue;
      if (remainingRefs.has(rel)) {
        resourcesKeptShared += 1;
        continue;
      }
      const abs = path.join(rootDir, rel);
      if (!isWithinDir(resourcesDir, abs)) continue;
      try {
        await unlink(abs);
        resourcesRemoved += 1;
      } catch {
        // Already gone
      }
    }

    if (
      removedBoard
      && safeBoardId
      && typeof editProjectionProfiles === "function"
      && typeof saveProjectionProfilesRaw === "function"
    ) {
      await editProjectionProfiles(async (all) => {
        if (!Object.hasOwn(all, safeBoardId)) return;
        delete all[safeBoardId];
        await saveProjectionProfilesRaw(all);
      }).catch(() => {});
    }

    return {
      boardId: safeBoardId || null,
      removedBoard,
      assetsRemoved,
      resourcesRemoved,
      resourcesKeptShared,
    };
  }

  return {
    hasInstalledBoard,
    installFromDir,
    uninstall,
  };
}
