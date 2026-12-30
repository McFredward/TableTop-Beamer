// Secure on-demand installer, updater, and uninstaller for curated TT-Beamer add-ons.
// Supports both:
//   1. Board Package Add-ons (`package.json` with schema `tt-beamer.board-package.v4`):
//      pure board data + media (matching exported `.zip` contents), zero code execution,
//      instant hot-install and hot-update with NO server restart required.
//   2. SDK Add-ons (`index.mjs`): Node.js + browser modules for special boards with
//      custom controls or custom ML/detection models.
// Downloads exact pinned Git commits as tar.gz archives (using the bundled `tar` package,
// no extra dependencies), accepts only regular files and directories, and writes
// `.installed-commit` so developer folders without that marker are never touched.

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { extract } from "tar";
import {
  defineAddonCameraModels,
  defineAddonModels,
  getAddonDataDir,
  GITHUB_RELEASE_ASSET_URL_RE,
  normalizeAddonVersion,
  resolveAddonModelPath,
  resolveAddonModelUrl,
} from "./addon-sdk.mjs";
import { cleanupCameraModelWeights } from "./managed-vision.mjs";
import {
  BOARD_PACKAGE_SCHEMA,
  BOARD_PACKAGE_STATE_FILE,
  inspectBoardPackageDir,
} from "./board-package-addon.mjs";
import {
  EXTENSION_CATALOG,
  loadExtensionCatalog,
  parseGithubAddonSource,
  readDisabledDeveloperAddonIds,
  readLocalCatalogEntries,
  writeLocalCatalogEntries,
} from "./extension-catalog.mjs";

export const INSTALLED_COMMIT_FILE = ".installed-commit";
export const INSTALLED_VERSION_FILE = ".installed-version";

const RETRYABLE_FS_LOCK_CODES = new Set(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"]);

function isRetryableFsLockError(err) {
  return Boolean(err && RETRYABLE_FS_LOCK_CODES.has(err.code));
}

function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function hashFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", chunk => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

async function renameWithRetry(src, dst, { renameFn = rename, delaysMs = [80, 160, 300, 500, 800] } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= delaysMs.length; attempt++) {
    try {
      await renameFn(src, dst);
      return;
    } catch (err) {
      lastErr = err;
      if (!isRetryableFsLockError(err) || attempt === delaysMs.length) {
        throw err;
      }
      await sleepMs(delaysMs[attempt]);
    }
  }
  throw lastErr;
}

async function filesHaveIdenticalBytes(fileA, fileB) {
  try {
    const [stA, stB] = await Promise.all([stat(fileA), stat(fileB)]);
    if (!stA.isFile() || !stB.isFile() || stA.size !== stB.size) return false;
    const [hashA, hashB] = await Promise.all([hashFileSha256(fileA), hashFileSha256(fileB)]);
    return hashA === hashB;
  } catch {
    return false;
  }
}

async function copyFileWithWindowsLockFallback(srcFile, dstFile) {
  if (await filesHaveIdenticalBytes(srcFile, dstFile)) return;
  const delays = [60, 150, 300, 500];
  let lastErr = null;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      await copyFile(srcFile, dstFile);
      return;
    } catch (err) {
      lastErr = err;
      if (!isRetryableFsLockError(err)) throw err;
      if (attempt < delays.length) {
        await sleepMs(delays[attempt]);
      }
    }
  }
  // If overwriting in-place fails due to a read/mmap lock on dstFile, move only
  // that single file aside inside the same directory (Windows often permits renaming
  // a single file even when truncating it fails) and copy the fresh file in.
  const stalePath = `${dstFile}.stale-${randomUUID().slice(0, 8)}`;
  try {
    await rename(dstFile, stalePath);
    await copyFile(srcFile, dstFile);
    await unlink(stalePath).catch(() => {});
    return;
  } catch {
    await rename(stalePath, dstFile).catch(() => {});
  }
  throw lastErr;
}

async function syncDirectoryInPlace(srcDir, destDir) {
  await mkdir(destDir, { recursive: true });
  const expectedRelPaths = new Set();
  const deferredMetaFiles = [];

  async function copyTree(curSrc, curDst, relPrefix = "") {
    const entries = await readdir(curSrc, { withFileTypes: true });
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const srcPath = path.join(curSrc, entry.name);
      const dstPath = path.join(curDst, entry.name);
      expectedRelPaths.add(rel);
      if (entry.isDirectory()) {
        await mkdir(dstPath, { recursive: true });
        await copyTree(srcPath, dstPath, rel);
      } else if (entry.isFile()) {
        if (!relPrefix && (entry.name === INSTALLED_COMMIT_FILE || entry.name === INSTALLED_VERSION_FILE || entry.name === BOARD_PACKAGE_STATE_FILE)) {
          deferredMetaFiles.push({ srcPath, dstPath });
        } else {
          await copyFileWithWindowsLockFallback(srcPath, dstPath);
        }
      }
    }
  }

  await copyTree(srcDir, destDir);

  // Best-effort prune of obsolete files & directories no longer present in the updated add-on.
  async function pruneTree(curDst, relPrefix = "") {
    let entries;
    try {
      entries = await readdir(curDst, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const dstPath = path.join(curDst, entry.name);
      if (!expectedRelPaths.has(rel)) {
        await rm(dstPath, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }).catch(() => {});
      } else if (entry.isDirectory()) {
        await pruneTree(dstPath, rel);
      }
    }
  }

  await pruneTree(destDir);

  // Commit metadata markers LAST so an interrupted update never appears up to date.
  for (const { srcPath, dstPath } of deferredMetaFiles) {
    await copyFileWithWindowsLockFallback(srcPath, dstPath);
  }
}

export async function swapDirectorySafely(newDir, destDir, backupDir, { renameFn = rename, delaysMs = [80, 160, 300, 500, 800] } = {}) {
  try {
    await renameWithRetry(destDir, backupDir, { renameFn, delaysMs });
  } catch (err) {
    if (!isRetryableFsLockError(err)) throw err;
    // Windows NTFS blocks renaming a directory when any child file handle is open
    // (e.g. ONNX mmap, active media stream, AV scanner, or Explorer). Sync in-place
    // instead: unchanged locked files are skipped safely and changed files are updated.
    await syncDirectoryInPlace(newDir, destDir);
    await rm(newDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }).catch(() => {});
    return { mode: "in-place" };
  }
  try {
    await renameWithRetry(newDir, destDir, { renameFn, delaysMs });
  } catch (swapErr) {
    await renameWithRetry(backupDir, destDir, { renameFn, delaysMs }).catch(() => {});
    if (isRetryableFsLockError(swapErr)) {
      await syncDirectoryInPlace(newDir, destDir);
      await rm(newDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }).catch(() => {});
      return { mode: "in-place" };
    }
    throw swapErr;
  }
  await rm(backupDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }).catch(() => {});
  return { mode: "atomic-rename" };
}

const SEMVER_LIKE_RE = /^v?(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/i;

/**
 * Compare two add-on version strings (e.g. "1.0.3" vs "1.0.2", "2026.12" vs "2026.11",
 * "1.4.0" vs "1.4.0-beta.1"). Returns:
 *   - 1  if a > b
 *   - -1 if a < b
 *   - 0  if equal
 *   - null if either string is non-numeric (caller decides policy)
 */
export function compareAddonVersions(rawA, rawB) {
  const a = normalizeAddonVersion(rawA);
  const b = normalizeAddonVersion(rawB);
  if (!a || !b) return null;
  if (a === b) return 0;
  const ma = SEMVER_LIKE_RE.exec(a);
  const mb = SEMVER_LIKE_RE.exec(b);
  if (!ma || !mb) return null;
  const pa = ma[1].split(".").map(Number);
  const pb = mb[1].split(".").map(Number);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const na = pa[i] ?? 0;
    const nb = pb[i] ?? 0;
    if (na !== nb) return na > nb ? 1 : -1;
  }
  const preA = ma[2] || "";
  const preB = mb[2] || "";
  if (preA === preB) return 0;
  // Stable release is newer than any pre-release of the same core version
  if (!preA) return 1;
  if (!preB) return -1;
  const segA = preA.split(".");
  const segB = preB.split(".");
  const preLen = Math.max(segA.length, segB.length);
  for (let i = 0; i < preLen; i += 1) {
    const sa = segA[i];
    const sb = segB[i];
    if (sa === undefined) return -1;
    if (sb === undefined) return 1;
    if (sa === sb) continue;
    const numA = /^\d+$/.test(sa) ? Number(sa) : null;
    const numB = /^\d+$/.test(sb) ? Number(sb) : null;
    if (numA !== null && numB !== null) return numA > numB ? 1 : -1;
    if (numA !== null) return -1;
    if (numB !== null) return 1;
    return sa.localeCompare(sb) > 0 ? 1 : -1;
  }
  return 0;
}
export const LOCAL_SOURCE_FILE = ".local-source.json";
export const MODELS_STATE_FILE = ".ttb-models-state.json";
const MAX_ARCHIVE_BYTES = 500 * 1024 * 1024;
const MAX_MODEL_BYTES = 4 * 1024 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 90_000;
const MODEL_DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;
const GIT_TIMEOUT_MS = 90_000;
const MAIN_CHECK_TTL_MS = 5 * 60 * 1000;
const MAIN_CHECK_ERROR_COOLDOWN_MS = 60 * 1000;
const DEFAULT_TRACKED_BRANCH = "main";
const SAFE_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

async function pathStat(targetPath) {
  try {
    return await stat(targetPath);
  } catch {
    return null;
  }
}

async function readInstalledCommit(extDir) {
  try {
    const raw = await readFile(path.join(extDir, INSTALLED_COMMIT_FILE), "utf8");
    const commit = raw.trim().toLowerCase();
    return /^[0-9a-f]{40}$/.test(commit) ? commit : null;
  } catch {
    return null;
  }
}

async function readInstalledVersion(extDir) {
  try {
    const raw = await readFile(path.join(extDir, INSTALLED_VERSION_FILE), "utf8");
    return normalizeAddonVersion(raw) || null;
  } catch {
    return null;
  }
}

async function readLocalSourceState(extDir) {
  try {
    const raw = await readFile(path.join(extDir, LOCAL_SOURCE_FILE), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && typeof parsed.sourcePath === "string" && parsed.sourcePath.trim()) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

const SAFE_LOCAL_BRANCH_RE = /^[A-Za-z0-9._/@-]+$/;

async function inspectLocalGitRepo(folderPath) {
  const rawPath = typeof folderPath === "string" ? folderPath.trim().replace(/^["']|["']$/g, "") : "";
  if (!rawPath) {
    throw Object.assign(new Error("Select or enter a local Git repository folder path."), { statusCode: 400 });
  }
  const absFolder = path.resolve(rawPath);
  const folderStat = await pathStat(absFolder);
  if (!folderStat?.isDirectory()) {
    throw Object.assign(new Error(`Folder not found: ${absFolder}`), { statusCode: 404 });
  }

  // Verify this folder itself is a Git repository (has .git directory/file and valid work tree)
  const dotGitStat = await lstat(path.join(absFolder, ".git")).catch(() => null);
  if (!dotGitStat) {
    throw Object.assign(
      new Error(`Folder '${absFolder}' is not a Git repository (.git not found).`),
      { statusCode: 422 },
    );
  }
  try {
    const { stdout: inside } = await runGit(absFolder, ["rev-parse", "--is-inside-work-tree"], 15_000);
    if (inside.trim() !== "true") {
      throw new Error("not a work tree");
    }
  } catch {
    throw Object.assign(
      new Error(`Folder '${absFolder}' is not a valid Git repository.`),
      { statusCode: 422 },
    );
  }

  const { stdout: branchOut } = await runGit(absFolder, ["for-each-ref", "--format=%(refname:short)", "refs/heads"], 15_000);
  const branches = branchOut
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(b => b && !b.startsWith("-") && !b.includes("..") && SAFE_LOCAL_BRANCH_RE.test(b));
  if (!branches.length) {
    throw Object.assign(
      new Error(`Git repository '${absFolder}' has no local branches / commits yet.`),
      { statusCode: 422 },
    );
  }

  let currentBranch = "";
  try {
    const { stdout: curOut } = await runGit(absFolder, ["symbolic-ref", "--short", "HEAD"], 10_000);
    currentBranch = curOut.trim();
  } catch {
    // Detached HEAD
  }
  const defaultBranch = branches.includes(DEFAULT_TRACKED_BRANCH)
    ? DEFAULT_TRACKED_BRANCH
    : (branches.includes(currentBranch) ? currentBranch : branches[0]);

  return {
    ok: true,
    isGitRepo: true,
    path: absFolder,
    branches,
    currentBranch: currentBranch || defaultBranch,
    defaultBranch,
  };
}

async function resolveLocalGitBranchCommit(repoDir, branch) {
  const cleanBranch = String(branch || "").trim();
  if (!cleanBranch || cleanBranch.startsWith("-") || cleanBranch.includes("..") || !SAFE_LOCAL_BRANCH_RE.test(cleanBranch)) {
    throw Object.assign(new Error("Invalid Git branch name."), { statusCode: 400 });
  }
  try {
    const { stdout } = await runGit(repoDir, ["rev-parse", "--verify", `refs/heads/${cleanBranch}^{commit}`], 15_000);
    const sha = stdout.trim().toLowerCase();
    if (COMMIT_SHA_RE.test(sha)) return sha;
  } catch {
    // Branch not found
  }
  throw Object.assign(new Error(`Branch '${cleanBranch}' does not exist in '${repoDir}'.`), { statusCode: 404 });
}

async function archiveLocalGitCommit(repoDir, commit, destTar) {
  await runGit(repoDir, ["archive", "--format=tar.gz", "--prefix=addon/", commit, "-o", destTar], GIT_TIMEOUT_MS);
}

async function readLocalGitFileAtCommit(repoDir, commit, relFile) {
  try {
    const { stdout } = await runGit(repoDir, ["show", `${commit}:${relFile}`], 15_000);
    return stdout;
  } catch {
    return null;
  }
}

export async function pickLocalFolderDialog() {
  const runPicker = (cmd, args, { timeoutMs = 180_000 } = {}) => new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: false, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch {}
      reject(new Error("Folder selection timed out."));
    }, timeoutMs);
    child.stdout.on("data", chunk => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", chunk => { stderr += chunk.toString("utf8"); });
    child.on("error", err => { clearTimeout(timer); reject(err); });
    child.on("close", code => {
      clearTimeout(timer);
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });

  if (process.platform === "win32") {
    const ps = [
      "Add-Type -AssemblyName System.Windows.Forms",
      "$owner = New-Object System.Windows.Forms.Form",
      "$owner.TopMost = $true",
      "$owner.StartPosition = 'CenterScreen'",
      "$owner.Width = 0; $owner.Height = 0",
      "$dlg = New-Object System.Windows.Forms.FolderBrowserDialog",
      "$dlg.Description = 'Select TableTop Beamer Add-on folder'",
      "$dlg.ShowNewFolderButton = $false",
      "$dlg.AutoUpgradeEnabled = $true",
      "$res = $dlg.ShowDialog($owner)",
      "$owner.Dispose()",
      "if ($res -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dlg.SelectedPath) }",
    ].join("\n");
    const encoded = Buffer.from(ps, "utf16le").toString("base64");
    try {
      const { code, stdout } = await runPicker("powershell.exe", ["-NoProfile", "-STA", "-EncodedCommand", encoded]);
      if (code === 0 && stdout) return { ok: true, supported: true, cancelled: false, path: stdout };
      return { ok: true, supported: true, cancelled: true, path: "" };
    } catch {
      return { ok: true, supported: false, cancelled: false, path: "" };
    }
  }

  if (process.platform === "darwin") {
    try {
      const { code, stdout } = await runPicker("osascript", [
        "-e",
        'POSIX path of (choose folder with prompt "Select TableTop Beamer Add-on folder")',
      ]);
      if (code === 0 && stdout) return { ok: true, supported: true, cancelled: false, path: stdout.replace(/\/+$/, "") || "/" };
      return { ok: true, supported: true, cancelled: true, path: "" };
    } catch {
      return { ok: true, supported: false, cancelled: false, path: "" };
    }
  }

  // Linux: try zenity, then kdialog when a graphical session is available
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return { ok: true, supported: false, cancelled: false, path: "" };
  }
  for (const [cmd, args] of [
    ["zenity", ["--file-selection", "--directory", "--title=Select TableTop Beamer Add-on folder"]],
    ["kdialog", ["--getexistingdirectory", process.env.HOME || "/"]],
  ]) {
    try {
      const { code, stdout } = await runPicker(cmd, args);
      if (code === 0 && stdout) return { ok: true, supported: true, cancelled: false, path: stdout };
      if (code === 1) return { ok: true, supported: true, cancelled: true, path: "" };
    } catch {
      // Try next picker
    }
  }
  return { ok: true, supported: false, cancelled: false, path: "" };
}

async function readBoardPackageState(extDir) {
  try {
    const raw = await readFile(path.join(extDir, BOARD_PACKAGE_STATE_FILE), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && parsed.kind === "board-package" && typeof parsed.boardId === "string" && parsed.boardId.trim()) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

async function detectPackageKind(extractDir) {
  const indexPath = path.join(extractDir, "index.mjs");
  const indexInfo = await lstat(indexPath).catch(() => null);
  if (indexInfo && indexInfo.isFile() && !indexInfo.isSymbolicLink()) {
    return { kind: "sdk", indexPath };
  }
  const pkgInfo = await inspectBoardPackageDir(extractDir);
  if (pkgInfo) {
    return { kind: "board-package", pkgInfo };
  }
  return null;
}

function runGit(cwd, args, timeoutMs = GIT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch {}
      reject(new Error(`git ${args[0]} timed out after ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);
    child.stdout.on("data", chunk => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", chunk => { stderr = (stderr + chunk.toString("utf8")).slice(-4096); });
    child.on("error", err => { clearTimeout(timer); reject(err); });
    child.on("close", code => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`git ${args[0]} failed (exit ${code}): ${stderr.trim() || stdout.trim() || "unknown error"}`));
    });
  });
}

async function downloadHttpTarball(url, destFile, fetcher, { onProgress = null } = {}) {
  const response = await fetcher(url, {
    headers: { "User-Agent": "TableTop-Beamer-Addon-Installer" },
    redirect: "follow",
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok || !response.body) {
    throw Object.assign(
      new Error(`Add-on download failed (HTTP ${response.status}).`),
      { statusCode: response.status === 404 ? 404 : 502 },
    );
  }
  const declaredLen = Number(response.headers?.get?.("content-length") || 0);
  if (declaredLen > MAX_ARCHIVE_BYTES) {
    throw Object.assign(new Error("Add-on archive exceeds maximum allowed size."), { statusCode: 413 });
  }
  let received = 0;
  let lastEmit = 0;
  const limiter = new Transform({
    transform(chunk, _enc, cb) {
      received += chunk.length;
      if (received > MAX_ARCHIVE_BYTES) {
        cb(Object.assign(new Error("Add-on archive exceeds maximum allowed size."), { statusCode: 413 }));
        return;
      }
      if (typeof onProgress === "function") {
        const now = Date.now();
        if (now - lastEmit >= 120 || (declaredLen > 0 && received >= declaredLen)) {
          lastEmit = now;
          const percent = declaredLen > 0 ? Math.min(100, Math.round((received / declaredLen) * 100)) : null;
          onProgress({ bytesDownloaded: received, bytesTotal: declaredLen || null, percent });
        }
      }
      cb(null, chunk);
    },
  });
  const bodyStream = typeof response.body.getReader === "function"
    ? Readable.fromWeb(response.body)
    : response.body;
  await pipeline(bodyStream, limiter, createWriteStream(destFile));
  if (typeof onProgress === "function") {
    onProgress({ bytesDownloaded: received, bytesTotal: declaredLen || received, percent: 100 });
  }
}

function formatBytesHuman(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return "";
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${Math.round(n)} B`;
}

async function computeFileSha256(filePath) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(filePath), new Transform({
    transform(chunk, _enc, cb) {
      hash.update(chunk);
      cb();
    },
  }));
  return hash.digest("hex");
}

async function readModelsState(dataDir) {
  try {
    const raw = await readFile(path.join(dataDir, MODELS_STATE_FILE), "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

async function writeModelsState(dataDir, state) {
  await mkdir(dataDir, { recursive: true });
  const target = path.join(dataDir, MODELS_STATE_FILE);
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  await rename(tmp, target);
}

function runGhReleaseDownload({ repository, releaseTag, asset, destFile, cwd }) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "gh",
      ["release", "download", releaseTag, "--repo", repository, "--pattern", asset, "--output", destFile, "--clobber"],
      { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch {}
      reject(new Error("gh release download timed out."));
    }, MODEL_DOWNLOAD_TIMEOUT_MS);
    child.stderr.on("data", chunk => { stderr = (stderr + chunk.toString("utf8")).slice(-2048); });
    child.on("error", err => { clearTimeout(timer); reject(err); });
    child.on("close", code => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`gh release download failed (exit ${code}): ${stderr.trim() || "unknown error"}`));
    });
  });
}

async function downloadModelFile({ url, destPath, expectedSha256 = "", expectedSizeBytes = null, fetcher, onProgress = null, localFallback = null, cwd = process.cwd() }) {
  const partPath = `${destPath}.part-${randomUUID().slice(0, 8)}`;
  await mkdir(path.dirname(destPath), { recursive: true });
  try {
    let actualSha = "";
    let downloadedBytes = 0;

    if (url.startsWith("file://")) {
      const localSrc = fileURLToPath(url);
      const st = await pathStat(localSrc);
      if (!st?.isFile()) {
        throw Object.assign(new Error(`Local model file not found: ${localSrc}`), { statusCode: 404 });
      }
      if (st.size > MAX_MODEL_BYTES) {
        throw Object.assign(new Error("Model file exceeds maximum allowed size."), { statusCode: 413 });
      }
      const hash = createHash("sha256");
      await pipeline(
        createReadStream(localSrc),
        new Transform({
          transform(chunk, _enc, cb) {
            downloadedBytes += chunk.length;
            hash.update(chunk);
            cb(null, chunk);
          },
        }),
        createWriteStream(partPath),
      );
      actualSha = hash.digest("hex");
      onProgress?.({ bytesDownloaded: downloadedBytes, bytesTotal: st.size, percent: 100 });
    } else {
      let response;
      try {
        response = await fetcher(url, {
          headers: { "User-Agent": "TableTop-Beamer-Addon-Installer" },
          redirect: "follow",
          signal: AbortSignal.timeout(MODEL_DOWNLOAD_TIMEOUT_MS),
        });
      } catch (fetchErr) {
        throw Object.assign(new Error(`Model download failed: ${fetchErr?.message || fetchErr}`), { statusCode: 502 });
      }

      if (!response?.ok || !response?.body) {
        if (
          localFallback
          && (response?.status === 404 || response?.status === 403)
          && localFallback.repository
          && localFallback.releaseTag
          && localFallback.asset
        ) {
          onProgress?.({ bytesDownloaded: 0, bytesTotal: expectedSizeBytes || null, percent: null });
          await runGhReleaseDownload({
            repository: localFallback.repository,
            releaseTag: localFallback.releaseTag,
            asset: localFallback.asset,
            destFile: partPath,
            cwd,
          });
          const st = await stat(partPath);
          downloadedBytes = st.size;
          actualSha = await computeFileSha256(partPath);
          onProgress?.({ bytesDownloaded: downloadedBytes, bytesTotal: downloadedBytes, percent: 100 });
        } else {
          throw Object.assign(
            new Error(`Model download failed (HTTP ${response?.status || "network error"}).`),
            { statusCode: response?.status === 404 ? 404 : 502 },
          );
        }
      } else {
        const headerLen = Number(response.headers?.get?.("content-length") || 0);
        const totalBytes = headerLen > 0 ? headerLen : (expectedSizeBytes || 0);
        if (headerLen > MAX_MODEL_BYTES) {
          throw Object.assign(new Error("Model file exceeds maximum allowed size."), { statusCode: 413 });
        }
        const hash = createHash("sha256");
        let lastEmit = 0;
        const meter = new Transform({
          transform(chunk, _enc, cb) {
            downloadedBytes += chunk.length;
            if (downloadedBytes > MAX_MODEL_BYTES) {
              cb(Object.assign(new Error("Model file exceeds maximum allowed size."), { statusCode: 413 }));
              return;
            }
            hash.update(chunk);
            if (typeof onProgress === "function") {
              const now = Date.now();
              if (now - lastEmit >= 120 || (totalBytes > 0 && downloadedBytes >= totalBytes)) {
                lastEmit = now;
                const percent = totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : null;
                onProgress({ bytesDownloaded: downloadedBytes, bytesTotal: totalBytes || null, percent });
              }
            }
            cb(null, chunk);
          },
        });
        const bodyStream = typeof response.body.getReader === "function"
          ? Readable.fromWeb(response.body)
          : response.body;
        await pipeline(bodyStream, meter, createWriteStream(partPath));
        actualSha = hash.digest("hex");
        onProgress?.({ bytesDownloaded: downloadedBytes, bytesTotal: totalBytes || downloadedBytes, percent: 100 });
      }
    }

    if (expectedSha256 && actualSha !== expectedSha256) {
      throw Object.assign(
        new Error(`SHA-256 mismatch: expected ${expectedSha256.slice(0, 12)}…, got ${actualSha.slice(0, 12)}….`),
        { statusCode: 422 },
      );
    }

    await rename(partPath, destPath);
    const finalStat = await stat(destPath);
    return { sha256: actualSha, size: finalStat.size, mtimeMs: finalStat.mtimeMs };
  } catch (err) {
    await unlink(partPath).catch(() => {});
    throw err;
  }
}

async function buildArchiveFromGitClone(cloneUrl, commit, workDir, destTar) {
  const repoDir = path.join(workDir, "git-src");
  await mkdir(repoDir, { recursive: true });
  try {
    await runGit(workDir, ["clone", "--no-checkout", "--filter=blob:none", cloneUrl, repoDir]);
  } catch {
    await rm(repoDir, { recursive: true, force: true });
    await mkdir(repoDir, { recursive: true });
    await runGit(workDir, ["clone", "--no-checkout", cloneUrl, repoDir]);
  }
  // Verify the exact pinned commit exists before archiving
  await runGit(repoDir, ["cat-file", "-e", `${commit}^{commit}`]);
  await runGit(repoDir, ["archive", "--format=tar.gz", "--prefix=addon/", commit, "-o", destTar]);
}

const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;

function slugifyAddonId(raw) {
  const s = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return SAFE_ID_RE.test(s) ? s : "custom-addon";
}

function extractStaticManifestFields(sourceText) {
  const text = String(sourceText || "");
  const readStr = (key) => {
    const m = new RegExp(`\\b${key}\\s*:\\s*(?:"([^"\\\\\\r\\n]{1,280})"|'([^'\\\\\\r\\n]{1,280})')`).exec(text);
    return (m?.[1] || m?.[2] || "").trim();
  };
  let version = normalizeAddonVersion(readStr("version"));
  if (!version) {
    const constMatch = /\bconst\s+(?:ADDON_)?VERSION\s*=\s*(?:"([^"\\\r\n]{1,64})"|'([^'\\\r\n]{1,64})')/.exec(text);
    version = normalizeAddonVersion(constMatch?.[1] || constMatch?.[2] || "");
  }
  return {
    id: readStr("id").toLowerCase(),
    name: readStr("name"),
    version,
    description: readStr("description"),
  };
}

async function probeRawGithubMetadata({ repository, commit, kindHint = "", fetcher }) {
  const tryFetchText = async (fileName) => {
    const res = await fetcher(`https://raw.githubusercontent.com/${repository}/${commit}/${fileName}`, {
      headers: { "User-Agent": "TableTop-Beamer-Addon-Installer" },
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null);
    if (!res?.ok || typeof res.text !== "function") return null;
    return res.text().catch(() => null);
  };
  const order = kindHint === "board-package" ? ["package.json", "index.mjs"] : ["index.mjs", "package.json"];
  for (const fileName of order) {
    const text = await tryFetchText(fileName);
    if (!text) continue;
    if (fileName === "index.mjs") {
      const fields = extractStaticManifestFields(text);
      if (fields.version || fields.id || fields.name) {
        return { kind: "sdk", ...fields };
      }
    } else {
      try {
        const parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
        if (parsed?.schema === BOARD_PACKAGE_SCHEMA && parsed?.board && typeof parsed.board === "object") {
          return {
            kind: "board-package",
            id: slugifyAddonId(parsed.board.boardId || parsed.boardId || ""),
            name: String(parsed.board.metadata?.name || parsed.board.boardId || "").trim(),
            version: normalizeAddonVersion(parsed.version ?? parsed.board.metadata?.version ?? ""),
            description: String(parsed.description || parsed.board.metadata?.description || parsed.board.metadata?.subtitle || "").trim().slice(0, 280),
          };
        }
      } catch {
        // Not valid board package JSON
      }
    }
  }
  return null;
}

async function resolveGithubCommitViaGit(cloneUrl, ref, cwd) {
  const targetRef = ref || DEFAULT_TRACKED_BRANCH;
  const args = targetRef === DEFAULT_TRACKED_BRANCH
    ? ["ls-remote", cloneUrl, `refs/heads/${DEFAULT_TRACKED_BRANCH}`]
    : ["ls-remote", cloneUrl, targetRef, `refs/heads/${targetRef}`, `refs/tags/${targetRef}^{}`, `refs/tags/${targetRef}`];
  const { stdout } = await runGit(cwd, args, 30_000);
  const lines = String(stdout || "").split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  for (const line of lines) {
    const sha = line.split(/\s+/)[0]?.toLowerCase() || "";
    if (COMMIT_SHA_RE.test(sha)) return sha;
  }
  return null;
}

async function resolveGithubCommitViaSmartHttp({ repository, ref, fetcher, apiTimeoutMs = 20_000 }) {
  const url = `https://github.com/${repository}.git/info/refs?service=git-upload-pack`;
  const res = await fetcher(url, {
    headers: { "User-Agent": "git/2.45.0 TableTop-Beamer-Addon-Installer" },
    signal: AbortSignal.timeout(apiTimeoutMs),
  });
  if (!res?.ok || typeof res.text !== "function") return null;
  const body = await res.text();
  const targetRefs = ref === DEFAULT_TRACKED_BRANCH
    ? [`refs/heads/${DEFAULT_TRACKED_BRANCH}`]
    : [`refs/heads/${ref}`, `refs/tags/${ref}^{}`, `refs/tags/${ref}`];
  const byRef = new Map();
  for (const rawLine of body.split(/\r?\n/)) {
    const cleaned = rawLine.replace(/^(?:0000)*[0-9a-f]{4}/i, "").split("\0", 1)[0].trim();
    const match = /^([0-9a-f]{40})\s+(\S+)$/i.exec(cleaned);
    if (match) {
      byRef.set(match[2], match[1].toLowerCase());
    }
  }
  for (const candidate of targetRefs) {
    const sha = byRef.get(candidate);
    if (sha && COMMIT_SHA_RE.test(sha)) return sha;
  }
  return null;
}

async function resolveGithubCommit({ source, fetcher, cwd, apiTimeoutMs = 20_000, allowGitFallback = true }) {
  const { repository, httpsCloneUrl, sshCloneUrl, preferSsh } = source;
  // Always default strictly to the `main` branch; other branches are ignored unless
  // an explicit local override ref was specified.
  const ref = (source.ref && String(source.ref).trim()) ? String(source.ref).trim() : DEFAULT_TRACKED_BRANCH;
  if (COMMIT_SHA_RE.test(ref)) {
    return {
      commit: ref.toLowerCase(),
      cloneUrl: preferSsh ? sshCloneUrl : null,
      repoDescription: "",
    };
  }
  // 1. Try public GitHub REST API (zero Git CLI requirement for public repos!)
  if (!preferSsh) {
    const apiRef = encodeURIComponent(ref);
    try {
      const [commitRes, repoRes] = await Promise.all([
        fetcher(`https://api.github.com/repos/${repository}/commits/${apiRef}`, {
          headers: {
            "User-Agent": "TableTop-Beamer-Addon-Installer",
            Accept: "application/vnd.github+json",
          },
          signal: AbortSignal.timeout(apiTimeoutMs),
        }),
        fetcher(`https://api.github.com/repos/${repository}`, {
          headers: {
            "User-Agent": "TableTop-Beamer-Addon-Installer",
            Accept: "application/vnd.github+json",
          },
          signal: AbortSignal.timeout(apiTimeoutMs),
        }).catch(() => null),
      ]);
      if (commitRes.ok) {
        const data = await commitRes.json().catch(() => ({}));
        const sha = typeof data?.sha === "string" ? data.sha.trim().toLowerCase() : "";
        if (COMMIT_SHA_RE.test(sha)) {
          const repoData = repoRes?.ok ? await repoRes.json().catch(() => ({})) : {};
          return {
            commit: sha,
            cloneUrl: null,
            repoDescription: typeof repoData?.description === "string" ? repoData.description.trim() : "",
          };
        }
      }
    } catch {
      // Fall through to Smart HTTP / git ls-remote fallback
    }

    // 1.5. Fallback to Git Smart HTTP info/refs (no Git CLI needed and immune to 60/hr REST API rate limits!)
    try {
      const sha = await resolveGithubCommitViaSmartHttp({ repository, ref, fetcher, apiTimeoutMs });
      if (sha) {
        return {
          commit: sha,
          cloneUrl: null,
          repoDescription: "",
        };
      }
    } catch {
      // Fall through to git ls-remote fallback if permitted
    }
  }

  // 2. Fallback to local `git ls-remote` (only for private/local overrides or explicit installs)
  if (allowGitFallback) {
    const candidates = preferSsh ? [sshCloneUrl, httpsCloneUrl] : [httpsCloneUrl, sshCloneUrl];
    for (const candidateUrl of candidates) {
      try {
        const sha = await resolveGithubCommitViaGit(candidateUrl, ref, cwd);
        if (sha) {
          return {
            commit: sha,
            cloneUrl: candidateUrl,
            repoDescription: "",
          };
        }
      } catch {
        // Try next clone URL
      }
    }
  }
  throw Object.assign(
    new Error(`Could not resolve branch '${ref}' in '${repository}' on GitHub. Make sure the repository has a '${ref}' branch (or check your internet connection).`),
    { statusCode: 404 },
  );
}

async function fetchEntryTarball(entry, workDir, destTar, fetcher, { onProgress = null } = {}) {
  if (entry.localOverride && entry.localPath && !entry.repository) {
    const sha = entry.commit || await resolveLocalGitBranchCommit(entry.localPath, entry.ref || DEFAULT_TRACKED_BRANCH);
    await archiveLocalGitCommit(entry.localPath, sha, destTar);
    const st = await pathStat(destTar);
    if (st?.isFile()) {
      onProgress?.({ bytesDownloaded: st.size, bytesTotal: st.size, percent: 100 });
    }
    return;
  }
  if (entry.localOverride && entry.archiveUrl) {
    if (entry.archiveUrl.startsWith("file://")) {
      const localSrc = fileURLToPath(entry.archiveUrl);
      const st = await pathStat(localSrc);
      if (!st?.isFile()) throw Object.assign(new Error(`Local add-on archive not found: ${localSrc}`), { statusCode: 404 });
      if (st.size > MAX_ARCHIVE_BYTES) throw Object.assign(new Error("Add-on archive exceeds maximum allowed size."), { statusCode: 413 });
      await copyFile(localSrc, destTar);
      onProgress?.({ bytesDownloaded: st.size, bytesTotal: st.size, percent: 100 });
      return;
    }
    await downloadHttpTarball(entry.archiveUrl, destTar, fetcher, { onProgress });
    return;
  }
  if (entry.localOverride && entry.cloneUrl) {
    await buildArchiveFromGitClone(entry.cloneUrl, entry.commit, workDir, destTar);
    return;
  }
  const url = `https://codeload.github.com/${entry.repository}/tar.gz/${entry.commit}`;
  try {
    await downloadHttpTarball(url, destTar, fetcher, { onProgress });
  } catch (err) {
    // For local custom entries pointing at a private repo, retry via local Git credentials automatically.
    if (entry.localOverride && (err?.statusCode === 404 || err?.statusCode === 403)) {
      const fallbackUrls = [`https://github.com/${entry.repository}.git`, `git@github.com:${entry.repository}.git`];
      let lastErr = err;
      for (const fallback of fallbackUrls) {
        try {
          await buildArchiveFromGitClone(fallback, entry.commit, workDir, destTar);
          return;
        } catch (gitErr) {
          lastErr = gitErr;
        }
      }
      throw lastErr;
    }
    throw err;
  }
}

export function createExtensionInstaller({
  rootDir = process.cwd(),
  extensionsDir = path.join(rootDir, "extensions"),
  extensionHost,
  boardPackageAdapter = null,
  onBeforeUpdate = null,
  onBeforeUninstall = null,
  catalog = EXTENSION_CATALOG,
  localCatalogPath = path.join(rootDir, "config", "extensions.local.json"),
  fetcher = fetch,
} = {}) {
  const inFlightInstall = new Map();
  const inFlightModelDownload = new Map();
  const inFlightRemove = new Set();
  const restartNeeded = new Set();
  const installProgressById = new Map();
  const liveMainState = new Map();
  const lastCheckFailedAt = new Map();
  let inFlightUpdateCheck = null;
  let customAddProgress = null;

  function isUpdateAvailable({ installed, managed, installedVersion, targetVersion, installedCommit, targetCommit, fromLiveMain = false }) {
    if (!installed || !managed) return false;
    // Primary rule: updates are recognized strictly when the add-on's declared `version` advances.
    // Commits on `main` without a version bump (e.g. README/CI edits) do NOT trigger updates,
    // and older/stale versions (e.g. static catalog fallback) NEVER propose a downgrade!
    if (installedVersion && targetVersion) {
      if (installedVersion === targetVersion) return false;
      const cmp = compareAddonVersions(targetVersion, installedVersion);
      if (cmp !== null) return cmp > 0;
      return Boolean(fromLiveMain);
    }
    return Boolean(targetCommit && installedCommit && installedCommit !== targetCommit);
  }

  async function probeEntryOnMain(entry, { allowNonMainRef = false, background = false } = {}) {
    // Only check the `main` branch unless explicitly invoked for a custom non-main local ref.
    const explicitRef = entry.localOverride && typeof entry.ref === "string" ? entry.ref.trim() : "";
    if (explicitRef && explicitRef !== DEFAULT_TRACKED_BRANCH && !allowNonMainRef) {
      return null;
    }
    const branch = explicitRef && allowNonMainRef ? explicitRef : DEFAULT_TRACKED_BRANCH;

    // Local Git repository folder (no remote GitHub repository): probe locally via git!
    if (entry.localOverride && entry.localPath && !entry.repository) {
      const sha = await resolveLocalGitBranchCommit(entry.localPath, branch);
      let probedMeta = null;
      const idxText = await readLocalGitFileAtCommit(entry.localPath, sha, "index.mjs");
      if (idxText) {
        const fields = extractStaticManifestFields(idxText);
        probedMeta = { kind: "sdk", ...fields };
      } else {
        const pkgText = await readLocalGitFileAtCommit(entry.localPath, sha, "package.json");
        if (pkgText) {
          try {
            const parsed = JSON.parse(pkgText.replace(/^\uFEFF/, ""));
            if (parsed?.schema === BOARD_PACKAGE_SCHEMA && parsed?.board && typeof parsed.board === "object") {
              probedMeta = {
                kind: "board-package",
                name: String(parsed.board.metadata?.name || parsed.board.boardId || "").trim(),
                version: normalizeAddonVersion(parsed.version ?? parsed.board.metadata?.version ?? ""),
                description: String(parsed.description || parsed.board.metadata?.description || parsed.board.metadata?.subtitle || "").trim().slice(0, 280),
              };
            }
          } catch {}
        }
      }
      const version = normalizeAddonVersion(probedMeta?.version) || normalizeAddonVersion(entry.version) || "";
      const state = {
        commit: sha,
        version,
        kind: probedMeta?.kind || entry.kind || "",
        name: probedMeta?.name || entry.name || "",
        description: probedMeta?.description || entry.description || "",
        cloneUrl: null,
        branch,
        checkedAt: Date.now(),
      };
      liveMainState.set(entry.id, state);
      return state;
    }

    const source = parseGithubAddonSource(
      (entry.localOverride && entry.cloneUrl) || entry.homepage || entry.repository,
      branch,
    );
    const resolved = await resolveGithubCommit({
      source,
      fetcher,
      cwd: rootDir,
      apiTimeoutMs: background ? 8_000 : 20_000,
      allowGitFallback: Boolean(entry.localOverride),
    });

    let probedMeta = null;
    if (!resolved.cloneUrl && !(entry.localOverride && entry.archiveUrl)) {
      probedMeta = await probeRawGithubMetadata({
        repository: entry.repository,
        commit: resolved.commit,
        kindHint: entry.kind || "",
        fetcher,
      });
    }
    if (!probedMeta?.version) {
      await mkdir(extensionsDir, { recursive: true });
      const probeWorkDir = path.join(extensionsDir, `.probe-main-${randomUUID().slice(0, 8)}`);
      const tarPath = path.join(probeWorkDir, "addon.tar.gz");
      const extractDir = path.join(probeWorkDir, "unpacked");
      await mkdir(extractDir, { recursive: true });
      try {
        await fetchEntryTarball({
          ...entry,
          commit: resolved.commit,
          ...(resolved.cloneUrl ? { cloneUrl: resolved.cloneUrl } : {}),
        }, probeWorkDir, tarPath, fetcher);
        await extract({
          file: tarPath,
          cwd: extractDir,
          strip: 1,
          strict: true,
          preserveOwner: false,
          filter: (_entryPath, tarEntry) => tarEntry?.type === "File" || tarEntry?.type === "Directory",
        });
        const detected = await detectPackageKind(extractDir);
        if (detected?.kind === "board-package") {
          probedMeta = {
            kind: "board-package",
            name: detected.pkgInfo.name,
            version: detected.pkgInfo.version,
            description: detected.pkgInfo.description,
          };
        } else if (detected?.kind === "sdk") {
          const fields = extractStaticManifestFields(await readFile(detected.indexPath, "utf8"));
          probedMeta = { kind: "sdk", ...fields };
        }
      } catch {
        // Non-fatal fallback
      } finally {
        await rm(probeWorkDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    const version = normalizeAddonVersion(probedMeta?.version) || normalizeAddonVersion(entry.version) || "";
    const state = {
      commit: resolved.commit,
      version,
      kind: probedMeta?.kind || entry.kind || "",
      name: probedMeta?.name || entry.name || "",
      description: probedMeta?.description || entry.description || "",
      cloneUrl: resolved.cloneUrl || (entry.localOverride ? entry.cloneUrl : null) || null,
      branch,
      checkedAt: Date.now(),
    };
    liveMainState.set(entry.id, state);
    return state;
  }

  async function checkForUpdates({ ids = null, force = false, background = false } = {}) {
    await extensionHost?.ensureDiscovered?.();
    const idFilter = Array.isArray(ids) && ids.length ? new Set(ids.map(v => String(v).toLowerCase())) : null;
    const entries = getCatalogEntries().filter(entry => !idFilter || idFilter.has(entry.id));
    const now = Date.now();
    const results = [];
    let localChanged = false;
    const localRows = readLocalCatalogEntries(localCatalogPath);
    const localById = new Map(localRows.map(r => [r.id, r]));

    await Promise.all(entries.map(async (entry) => {
      // Must have either a GitHub repository or a local Git folder path.
      if (!entry.repository && !entry.localPath) {
        results.push({ id: entry.id, skipped: true, reason: "No repository" });
        return;
      }
      // Non-`main` branches are strictly ignored for automatic update detection.
      const explicitRef = entry.localOverride && typeof entry.ref === "string" ? entry.ref.trim() : "";
      if (explicitRef && explicitRef !== DEFAULT_TRACKED_BRANCH) {
        results.push({ id: entry.id, skipped: true, reason: `Tracking non-main branch '${explicitRef}'` });
        return;
      }
      // Static file:// archive overrides in tests have no live GitHub `main` branch.
      if (entry.localOverride && entry.archiveUrl?.startsWith("file://")) {
        results.push({ id: entry.id, skipped: true, reason: "Local file archive" });
        return;
      }
      const cached = liveMainState.get(entry.id);
      if (!force && cached && (now - cached.checkedAt) < MAIN_CHECK_TTL_MS) {
        results.push({ id: entry.id, cached: true, commit: cached.commit, version: cached.version });
        return;
      }
      const failedAt = lastCheckFailedAt.get(entry.id) || 0;
      if (!force && failedAt && (now - failedAt) < MAIN_CHECK_ERROR_COOLDOWN_MS) {
        results.push({ id: entry.id, ok: false, cachedError: true });
        return;
      }
      try {
        const live = await probeEntryOnMain(entry, { allowNonMainRef: false, background });
        lastCheckFailedAt.delete(entry.id);
        if (live && entry.localOverride && localById.has(entry.id)) {
          const prev = localById.get(entry.id);
          if (prev.commit !== live.commit || (live.version && prev.version !== live.version)) {
            localById.set(entry.id, {
              ...prev,
              commit: live.commit,
              ...(live.version ? { version: live.version } : {}),
              ...(live.name ? { name: live.name } : {}),
              ...(live.description ? { description: live.description } : {}),
              ...(live.cloneUrl ? { cloneUrl: live.cloneUrl } : {}),
            });
            localChanged = true;
          }
        }
        results.push({ id: entry.id, ok: true, commit: live?.commit || null, version: live?.version || null });
      } catch (err) {
        lastCheckFailedAt.set(entry.id, Date.now());
        results.push({ id: entry.id, ok: false, error: err?.message || String(err) });
      }
    }));

    if (localChanged) {
      writeLocalCatalogEntries(localCatalogPath, [...localById.values()]);
    }
    const available = await getAvailable();
    const updatesAvailable = available.filter(item => item.update).length;
    const failed = results.filter(r => r.ok === false).length;
    return {
      checked: results.filter(r => r.ok || r.cached).length,
      failed,
      updatesAvailable,
      results,
      available,
    };
  }

  function triggerBackgroundUpdateCheck() {
    if (inFlightUpdateCheck) return false;
    const entries = getCatalogEntries();
    if (!entries.length) return false;
    const now = Date.now();
    const hasStale = entries.some((entry) => {
      if (!entry.repository && !entry.localPath) return false;
      const explicitRef = entry.localOverride && typeof entry.ref === "string" ? entry.ref.trim() : "";
      if (explicitRef && explicitRef !== DEFAULT_TRACKED_BRANCH) return false;
      if (entry.localOverride && entry.archiveUrl?.startsWith("file://")) return false;
      const cached = liveMainState.get(entry.id);
      if (cached && (now - cached.checkedAt) < MAIN_CHECK_TTL_MS) return false;
      const failedAt = lastCheckFailedAt.get(entry.id) || 0;
      if (failedAt && (now - failedAt) < MAIN_CHECK_ERROR_COOLDOWN_MS) return false;
      return true;
    });
    if (!hasStale) return false;
    inFlightUpdateCheck = checkForUpdates({ force: false, background: true })
      .catch(() => null)
      .finally(() => {
        inFlightUpdateCheck = null;
      });
    return true;
  }

  function isCheckingUpdates() {
    return Boolean(inFlightUpdateCheck);
  }

  function setProgress(id, patch) {
    if (!patch) {
      installProgressById.delete(id);
      return;
    }
    const next = {
      id,
      updatedAt: Date.now(),
      ...patch,
    };
    installProgressById.set(id, next);
  }

  function getActiveProgress() {
    if (customAddProgress) return { ...customAddProgress };
    for (const value of installProgressById.values()) {
      return { ...value };
    }
    return null;
  }

  function getCatalogEntries() {
    return loadExtensionCatalog({ rootDir, catalog, localCatalogPath });
  }

  async function inspectModelsStatus(addonId, models = [], fallbackRepository = "") {
    if (!Array.isArray(models) || models.length === 0) return [];
    const dataDir = getAddonDataDir(addonId, extensionsDir);
    const savedState = await readModelsState(dataDir);
    const out = [];
    for (const m of models) {
      const url = resolveAddonModelUrl(m, fallbackRepository);
      let destPath = "";
      try {
        destPath = resolveAddonModelPath(addonId, m.fileName, extensionsDir);
      } catch {
        continue;
      }
      const st = await pathStat(destPath);
      const stateRow = savedState?.[m.fileName] || null;
      let installed = Boolean(st?.isFile() && st.size > 0);
      if (installed && m.sha256 && stateRow && stateRow.size === st.size && Math.abs((stateRow.mtimeMs || 0) - st.mtimeMs) < 5) {
        installed = stateRow.sha256 === m.sha256;
      }
      out.push({
        id: m.id,
        name: m.name,
        fileName: m.fileName,
        releaseTag: m.releaseTag || "",
        asset: m.asset || "",
        url,
        sizeBytes: m.sizeBytes || null,
        sha256: m.sha256 || "",
        required: m.required !== false,
        installed,
        installedBytes: installed ? st.size : 0,
      });
    }
    return out;
  }

  async function loadDeclaredModelsFromDir(addonDir, addonId, fallbackRepository = "") {
    const indexPath = path.join(addonDir, "index.mjs");
    const st = await pathStat(indexPath);
    if (!st?.isFile()) return [];
    try {
      const url = `${pathToFileURL(indexPath).href}?models=${Date.now()}-${randomUUID().slice(0, 6)}`;
      const mod = await import(url);
      const manifest = mod?.default ?? mod?.extension ?? null;
      return defineAddonModels(addonId, manifest?.models || [], {
        repository: manifest?.repository || fallbackRepository || "",
      });
    } catch {
      return [];
    }
  }

  async function ensureModelsDownloaded({
    addonId,
    models = [],
    fallbackRepository = "",
    localOverride = false,
    includeOptional = false,
    progressTarget = null,
  }) {
    const targets = models.filter(m => includeOptional || m.required !== false);
    if (!targets.length) {
      return { downloaded: 0, cached: 0, total: 0, models: [] };
    }
    const dataDir = getAddonDataDir(addonId, extensionsDir);
    await mkdir(dataDir, { recursive: true });
    const savedState = await readModelsState(dataDir);
    let downloaded = 0;
    let cached = 0;

    const emit = (patch) => {
      setProgress(addonId, patch);
      if (progressTarget === "custom") {
        customAddProgress = { id: addonId, updatedAt: Date.now(), ...patch };
      }
    };

    for (let i = 0; i < targets.length; i += 1) {
      const model = targets[i];
      const url = resolveAddonModelUrl(model, fallbackRepository);
      if (!url) {
        throw Object.assign(
          new Error(`Model '${model.name}' does not specify a valid GitHub Release URL or releaseTag + asset.`),
          { statusCode: 422 },
        );
      }
      if (!url.startsWith("file://") && !GITHUB_RELEASE_ASSET_URL_RE.test(url)) {
        throw Object.assign(
          new Error(`Model '${model.name}' must be hosted on GitHub Releases (https://github.com/<owner>/<repo>/releases/download/<tag>/<asset>).`),
          { statusCode: 422 },
        );
      }
      if (url.startsWith("file://") && !localOverride) {
        throw Object.assign(
          new Error(`Model '${model.name}' cannot use a local file:// URL in a public add-on.`),
          { statusCode: 422 },
        );
      }

      const destPath = resolveAddonModelPath(addonId, model.fileName, extensionsDir);
      const existingStat = await pathStat(destPath);
      const prevRow = savedState?.[model.fileName] || null;
      let alreadyValid = false;
      if (existingStat?.isFile() && existingStat.size > 0) {
        if (model.sha256) {
          if (
            prevRow
            && prevRow.sha256 === model.sha256
            && prevRow.size === existingStat.size
            && Math.abs((prevRow.mtimeMs || 0) - existingStat.mtimeMs) < 5
          ) {
            alreadyValid = true;
          } else {
            emit({
              stage: "verifying-model",
              label: `Verifying ${model.name} (${i + 1}/${targets.length})…`,
              detail: "Checking existing model file",
              percent: null,
              modelIndex: i + 1,
              modelCount: targets.length,
              modelName: model.name,
            });
            const existingSha = await computeFileSha256(destPath).catch(() => "");
            if (existingSha === model.sha256) {
              alreadyValid = true;
              savedState[model.fileName] = {
                sha256: existingSha,
                size: existingStat.size,
                mtimeMs: existingStat.mtimeMs,
                url,
                releaseTag: model.releaseTag || "",
                asset: model.asset || "",
                downloadedAt: new Date().toISOString(),
              };
            }
          }
        } else if (!model.sizeBytes || existingStat.size === model.sizeBytes) {
          alreadyValid = true;
        }
      }

      if (alreadyValid) {
        cached += 1;
        continue;
      }

      emit({
        stage: "downloading-model",
        label: `Downloading model ${model.name} (${i + 1}/${targets.length})…`,
        detail: model.sizeBytes ? `0 B / ${formatBytesHuman(model.sizeBytes)}` : "Connecting to GitHub Releases…",
        percent: 0,
        bytesDownloaded: 0,
        bytesTotal: model.sizeBytes || null,
        modelIndex: i + 1,
        modelCount: targets.length,
        modelName: model.name,
      });

      const info = await downloadModelFile({
        url,
        destPath,
        expectedSha256: model.sha256 || "",
        expectedSizeBytes: model.sizeBytes || null,
        fetcher,
        cwd: rootDir,
        localFallback: localOverride
          ? {
            repository: model.repository || fallbackRepository,
            releaseTag: model.releaseTag || "",
            asset: model.asset || "",
          }
          : null,
        onProgress: ({ bytesDownloaded, bytesTotal, percent }) => {
          const detail = bytesTotal
            ? `${formatBytesHuman(bytesDownloaded)} / ${formatBytesHuman(bytesTotal)}`
            : `${formatBytesHuman(bytesDownloaded)} downloaded`;
          emit({
            stage: "downloading-model",
            label: `Downloading model ${model.name} (${i + 1}/${targets.length})…`,
            detail,
            percent,
            bytesDownloaded,
            bytesTotal,
            modelIndex: i + 1,
            modelCount: targets.length,
            modelName: model.name,
          });
        },
      });

      savedState[model.fileName] = {
        sha256: info.sha256,
        size: info.size,
        mtimeMs: info.mtimeMs,
        url,
        releaseTag: model.releaseTag || "",
        asset: model.asset || "",
        downloadedAt: new Date().toISOString(),
      };
      await writeModelsState(dataDir, savedState);
      downloaded += 1;
    }

    await writeModelsState(dataDir, savedState);
    const statuses = await inspectModelsStatus(addonId, models, fallbackRepository);
    return { downloaded, cached, total: targets.length, models: statuses };
  }

  async function getAvailable() {
    await extensionHost?.ensureDiscovered?.();
    const entries = getCatalogEntries();
    const results = [];
    for (const entry of entries) {
      const extDir = path.join(extensionsDir, entry.id);
      const dirStat = await pathStat(extDir);
      const indexStat = dirStat?.isDirectory() ? await pathStat(path.join(extDir, "index.mjs")) : null;
      const installedCommit = dirStat?.isDirectory() ? await readInstalledCommit(extDir) : null;
      const localSourceState = dirStat?.isDirectory() ? await readLocalSourceState(extDir) : null;
      const boardPackageState = dirStat?.isDirectory() ? await readBoardPackageState(extDir) : null;
      const liveExt = extensionHost?.list?.().find(ext => ext.id === entry.id) || null;
      let installedVersion = dirStat?.isDirectory()
        ? (await readInstalledVersion(extDir)) || normalizeAddonVersion(boardPackageState?.version) || normalizeAddonVersion(liveExt?.version) || null
        : null;
      if (!installedVersion && indexStat?.isFile()) {
        try {
          const idxSrc = await readFile(path.join(extDir, "index.mjs"), "utf8");
          installedVersion = extractStaticManifestFields(idxSrc).version || null;
        } catch {}
      }
      const developerFolder = Boolean(dirStat?.isDirectory() && !installedCommit && !localSourceState?.copiedFromLocal);
      const kind = boardPackageState
        ? "board-package"
        : (indexStat?.isFile() ? "sdk" : (entry.kind || "sdk"));

      let installed = false;
      if (boardPackageState) {
        const boardPresent = typeof boardPackageAdapter?.hasInstalledBoard === "function"
          ? await boardPackageAdapter.hasInstalledBoard(boardPackageState.boardId)
          : true;
        installed = Boolean((installedCommit || localSourceState) && boardPresent);
      } else {
        installed = Boolean(indexStat?.isFile() && (extensionHost?.has?.(entry.id) || installedCommit || localSourceState || developerFolder));
      }

      const declaredModels = kind === "sdk" && Array.isArray(liveExt?.models) ? liveExt.models : [];
      const models = declaredModels.length
        ? await inspectModelsStatus(entry.id, declaredModels, entry.repository)
        : [];
      const missingRequiredModels = models.filter(m => m.required && !m.installed).length;

      const managed = Boolean(installedCommit || localSourceState?.copiedFromLocal);
      const live = liveMainState.get(entry.id) || null;
      const effectiveCommit = live?.commit || entry.commit || "";
      const rawTargetVersion = normalizeAddonVersion(live?.version) || normalizeAddonVersion(entry.version) || "";
      const tracksMain = Boolean(
        (entry.repository || entry.localPath)
        && (!entry.ref || entry.ref === DEFAULT_TRACKED_BRANCH),
      );
      const update = tracksMain
        ? isUpdateAvailable({
          installed,
          managed,
          installedVersion,
          targetVersion: rawTargetVersion,
          installedCommit,
          targetCommit: effectiveCommit,
          fromLiveMain: Boolean(live?.version),
        })
        : false;
      const version = (installedVersion && rawTargetVersion && compareAddonVersions(rawTargetVersion, installedVersion) === -1)
        ? installedVersion
        : (rawTargetVersion || installedVersion || "");
      const progress = installProgressById.get(entry.id) || null;
      const localBoardImageSrc = liveExt?.previewImage
        || liveExt?.board?.imageSrc
        || (Array.isArray(liveExt?.boards) ? liveExt.boards.find(b => b?.imageSrc)?.imageSrc : "")
        || "";
      const previewImage = (installed && localBoardImageSrc)
        ? localBoardImageSrc
        : (entry.previewImage || "");
      const category = entry.category
        || (typeof liveExt?.category === "string" && liveExt.category.trim() ? liveExt.category.trim().toLowerCase() : "")
        || (kind === "board-package" ? "boardgame" : "other");
      const tags = Array.isArray(entry.tags) ? entry.tags : [];
      const longDescription = liveExt?.longDescription || entry.longDescription || "";
      const highlights = (Array.isArray(liveExt?.highlights) && liveExt.highlights.length)
        ? liveExt.highlights
        : (Array.isArray(entry.highlights) ? entry.highlights : []);
      const liveBoardsList = Array.isArray(liveExt?.boards) && liveExt.boards.length
        ? liveExt.boards.map(b => ({ id: b.id, name: b.name || b.id, ...(b.subtitle ? { subtitle: b.subtitle } : {}) }))
        : (liveExt?.board ? [{ id: liveExt.board.id, name: liveExt.board.name || liveExt.board.id, ...(liveExt.board.subtitle ? { subtitle: liveExt.board.subtitle } : {}) }] : []);
      const includedBoards = liveBoardsList.length
        ? liveBoardsList
        : (Array.isArray(entry.includedBoards) && entry.includedBoards.length
          ? entry.includedBoards
          : (boardPackageState?.boardId ? [{ id: boardPackageState.boardId, name: boardPackageState.boardName || entry.name }] : []));
      let aiFeatures = (Array.isArray(liveExt?.aiFeatures) && liveExt.aiFeatures.length)
        ? liveExt.aiFeatures
        : (Array.isArray(entry.aiFeatures) ? entry.aiFeatures : []);
      if (aiFeatures.length === 0 && liveExt) {
        const derived = [];
        if (Array.isArray(liveExt.settings?.aiModules)) {
          for (const mod of liveExt.settings.aiModules) {
            if (!mod?.title) continue;
            const sk = String(mod.scopeKind || "").toLowerCase();
            const scope = sk === "gpu" ? "local-gpu" : (sk === "local" ? "local-model" : "cloud");
            derived.push({
              title: mod.title,
              ...(mod.subtitle ? { description: mod.subtitle } : {}),
              scope,
              scopeLabel: mod.scopeLabel || (scope === "local-gpu" ? "Local GPU model" : (scope === "local-model" ? "Local model" : "Cloud / CLI AI")),
            });
          }
        } else if (liveExt.settings?.ai) {
          derived.push({
            title: liveExt.settings.ai.title || `${entry.name} AI`,
            scope: "cloud",
            scopeLabel: "Cloud / CLI AI",
          });
        }
        if ((models.length > 0 || (Array.isArray(liveExt.cameraModels) && liveExt.cameraModels.length > 0))
          && !derived.some(f => f.scope === "local-model" || f.scope === "local-gpu")) {
          derived.unshift({
            title: "Local Recognition Model",
            description: "Includes a local machine-learning model running on your PC.",
            scope: "local-model",
            scopeLabel: "Local model",
          });
        }
        aiFeatures = derived;
      }
      const hasLocalModel = aiFeatures.some(f => f.scope === "local-model")
        || models.length > 0
        || (Array.isArray(liveExt?.cameraModels) && liveExt.cameraModels.length > 0);
      const hasLocalGpuAi = aiFeatures.some(f => f.scope === "local-gpu");
      const hasAiFeatures = aiFeatures.length > 0;
      results.push({
        id: entry.id,
        kind,
        category,
        tags,
        previewImage,
        ...(longDescription ? { longDescription } : {}),
        ...(highlights.length ? { highlights } : {}),
        ...(includedBoards.length ? { includedBoards } : {}),
        ...(aiFeatures.length ? { aiFeatures } : {}),
        hasLocalModel,
        hasLocalGpuAi,
        hasAiFeatures,
        version,
        installedVersion: installed ? installedVersion : null,
        label: entry.label,
        name: live?.name || entry.name,
        description: live?.description || entry.description,
        author: entry.author,
        repository: entry.repository,
        localPath: entry.localPath || localSourceState?.sourcePath || "",
        commit: effectiveCommit,
        ref: entry.ref || ((entry.repository || entry.localPath) ? DEFAULT_TRACKED_BRANCH : ""),
        homepage: entry.homepage,
        boardId: boardPackageState?.boardId || null,
        boardName: boardPackageState?.boardName || entry.name,
        models,
        missingRequiredModels,
        installed,
        installing: inFlightInstall.has(entry.id),
        downloadingModels: inFlightModelDownload.has(entry.id),
        removing: inFlightRemove.has(entry.id),
        progress,
        managed,
        developerFolder,
        installedCommit,
        update,
        requiresRestartOnUpdate: kind !== "board-package",
        restartRequired: restartNeeded.has(entry.id),
        localOverride: Boolean(entry.localOverride),
      });
    }
    return results;
  }

  async function runInstall(entry, { progressTarget = null } = {}) {
    await extensionHost?.ensureDiscovered?.();
    const destDir = path.join(extensionsDir, entry.id);
    const existingDir = await pathStat(destDir);
    const existingCommit = existingDir?.isDirectory() ? await readInstalledCommit(destDir) : null;
    if (existingDir && !existingCommit) {
      throw Object.assign(
        new Error(`Folder extensions/${entry.id} belongs to a local developer (no ${INSTALLED_COMMIT_FILE}); leaving it untouched.`),
        { statusCode: 409 },
      );
    }

    const emit = (patch) => {
      setProgress(entry.id, patch);
      if (progressTarget === "custom") {
        customAddProgress = { id: entry.id, updatedAt: Date.now(), ...patch };
      }
    };

    // Resolve latest `main` commit if catalog entry tracks `main` dynamically (no static commit)
    // or if `liveMainState` already discovered a newer version on `main`.
    const hasPinnedEntryCommit = Boolean(entry.commit);
    let effectiveEntry = entry;
    const live = liveMainState.get(entry.id) || null;
    if (live?.commit && (!entry.commit || (live.version && live.version !== entry.version))) {
      effectiveEntry = {
        ...entry,
        commit: live.commit,
        ...(live.version ? { version: live.version } : {}),
        ...(live.cloneUrl && entry.localOverride ? { cloneUrl: live.cloneUrl } : {}),
      };
    } else if (!effectiveEntry.commit) {
      emit({
        stage: "resolving",
        label: `Resolving ${entry.name} (${DEFAULT_TRACKED_BRANCH})…`,
        detail: "Checking main branch on GitHub",
        percent: null,
      });
      const resolvedMain = await probeEntryOnMain(entry, { allowNonMainRef: false });
      if (!resolvedMain?.commit) {
        throw Object.assign(new Error(`Could not resolve '${DEFAULT_TRACKED_BRANCH}' branch for '${entry.repository}'.`), { statusCode: 404 });
      }
      liveMainState.set(entry.id, {
        ...(liveMainState.get(entry.id) || {}),
        ...resolvedMain,
        checkedAt: Date.now(),
      });
      effectiveEntry = {
        ...entry,
        commit: resolvedMain.commit,
        ...(resolvedMain.version ? { version: resolvedMain.version } : {}),
        ...(resolvedMain.cloneUrl && entry.localOverride ? { cloneUrl: resolvedMain.cloneUrl } : {}),
      };
    }
    entry = effectiveEntry;

    const wasInstalled = Boolean(existingDir?.isDirectory() && existingCommit);
    const previousBoardPkgState = wasInstalled ? await readBoardPackageState(destDir) : null;
    await mkdir(extensionsDir, { recursive: true });
    const runId = randomUUID().slice(0, 8);
    const workDir = path.join(extensionsDir, `.install-${entry.id}-${runId}`);
    // Staging sits directly inside extensions/ (exact same 2-level depth as extensions/<id>/)
    // so relative SDK imports (`../../src/server/addon-sdk.mjs`) resolve identically before swap!
    const extractDir = path.join(extensionsDir, `.staging-${entry.id}-${runId}`);
    const tarPath = path.join(workDir, "addon.tar.gz");
    await mkdir(workDir, { recursive: true });
    await mkdir(extractDir, { recursive: true });

    try {
      emit({
        stage: "downloading-addon",
        label: wasInstalled ? `Downloading ${entry.name} update…` : `Downloading ${entry.name}…`,
        detail: "Connecting to GitHub…",
        percent: null,
      });
      await fetchEntryTarball(entry, workDir, tarPath, fetcher, {
        onProgress: ({ bytesDownloaded, bytesTotal, percent }) => {
          emit({
            stage: "downloading-addon",
            label: wasInstalled ? `Downloading ${entry.name} update…` : `Downloading ${entry.name}…`,
            detail: bytesTotal
              ? `${formatBytesHuman(bytesDownloaded)} / ${formatBytesHuman(bytesTotal)}`
              : `${formatBytesHuman(bytesDownloaded)} downloaded`,
            percent,
            bytesDownloaded,
            bytesTotal,
          });
        },
      });

      emit({
        stage: "extracting",
        label: `Extracting ${entry.name}…`,
        detail: "Unpacking archive",
        percent: null,
      });
      // Extract ONLY regular files and directories (strip top-level archive folder, reject symlinks/links/devices)
      await extract({
        file: tarPath,
        cwd: extractDir,
        strip: 1,
        strict: true,
        preserveOwner: false,
        filter: (_entryPath, tarEntry) => {
          const kind = tarEntry?.type;
          return kind === "File" || kind === "Directory";
        },
      });

      const detected = await detectPackageKind(extractDir);
      if (!detected) {
        throw Object.assign(
          new Error(`Downloaded archive does not contain a valid index.mjs (SDK add-on) or package.json with schema '${BOARD_PACKAGE_SCHEMA}' (Board Package add-on).`),
          { statusCode: 422 },
        );
      }
      // Security boundary: a catalog entry explicitly declared as a zero-code board package
      // must never silently escalate into executing an `index.mjs` SDK module.
      if (entry.kind === "board-package" && detected.kind !== "board-package") {
        throw Object.assign(
          new Error("Board package add-on must not contain executable index.mjs."),
          { statusCode: 422 },
        );
      }

      if (detected.kind === "board-package") {
        if (!boardPackageAdapter?.installFromDir) {
          throw Object.assign(new Error("Board package add-on installer is unavailable."), { statusCode: 503 });
        }
        emit({
          stage: "loading",
          label: `Installing board package ${entry.name}…`,
          detail: "Copying board artwork and animations",
          percent: 90,
        });
        const pkgState = await boardPackageAdapter.installFromDir(extractDir, {
          addonId: entry.id,
          commit: entry.commit,
          previousState: previousBoardPkgState,
        });

        // Store only tiny managed metadata in extensions/<id>/ (no duplicate media copy).
        const stateDir = path.join(workDir, "pkg-state");
        await mkdir(stateDir, { recursive: true });
        await writeFile(path.join(stateDir, INSTALLED_COMMIT_FILE), `${entry.commit}\n`, "utf8");
        await writeFile(path.join(stateDir, INSTALLED_VERSION_FILE), `${pkgState.version}\n`, "utf8");
        if (entry.localPath) {
          await writeFile(path.join(stateDir, LOCAL_SOURCE_FILE), `${JSON.stringify({
            sourcePath: entry.localPath,
            branch: entry.ref || DEFAULT_TRACKED_BRANCH,
            commit: entry.commit,
            copiedFromLocal: true,
            kind: "board-package",
            version: pkgState.version,
            installedAt: new Date().toISOString(),
          }, null, 2)}\n`, "utf8");
        }
        await writeFile(path.join(stateDir, BOARD_PACKAGE_STATE_FILE), `${JSON.stringify(pkgState, null, 2)}\n`, "utf8");

        if (!wasInstalled) {
          await renameWithRetry(stateDir, destDir);
        } else {
          const backupDir = path.join(extensionsDir, `.backup-${entry.id}-${randomUUID().slice(0, 8)}`);
          await swapDirectorySafely(stateDir, destDir, backupDir);
        }
        if (entry.localOverride && pkgState.version && entry.version !== pkgState.version) {
          const localRows = readLocalCatalogEntries(localCatalogPath);
          const idx = localRows.findIndex(r => r.id === entry.id);
          if (idx >= 0) {
            localRows[idx] = { ...localRows[idx], version: pkgState.version };
            writeLocalCatalogEntries(localCatalogPath, localRows);
          }
        }
        restartNeeded.delete(entry.id);
        if ((!hasPinnedEntryCommit || liveMainState.has(entry.id)) && (!entry.ref || entry.ref === DEFAULT_TRACKED_BRANCH)) {
          liveMainState.set(entry.id, {
            ...(liveMainState.get(entry.id) || {}),
            commit: entry.commit,
            version: pkgState.version,
            checkedAt: Date.now(),
          });
        }
        return {
          id: entry.id,
          kind: "board-package",
          version: pkgState.version,
          commit: entry.commit,
          installed: true,
          updated: wasInstalled,
          restartRequired: false,
          boardId: pkgState.boardId,
          boardName: pkgState.boardName,
          resourcesWritten: pkgState.resourcesWritten,
          resourcesSkipped: pkgState.resourcesSkipped,
        };
      }

      const sdkStaticFields = extractStaticManifestFields(await readFile(detected.indexPath, "utf8"));
      const sdkVersion = sdkStaticFields.version || normalizeAddonVersion(entry.version);
      if (!sdkVersion) {
        throw Object.assign(
          new Error("Add-on index.mjs must declare a non-empty 'version' string (e.g. '1.0.0')."),
          { statusCode: 422 },
        );
      }

      // Download & SHA-256-verify any declared GitHub Release models BEFORE loading/swapping!
      const declaredModels = await loadDeclaredModelsFromDir(extractDir, entry.id, entry.repository);
      let modelSummary = { downloaded: 0, cached: 0, total: 0, models: [] };
      if (declaredModels.length > 0) {
        modelSummary = await ensureModelsDownloaded({
          addonId: entry.id,
          models: declaredModels,
          fallbackRepository: entry.repository,
          localOverride: Boolean(entry.localOverride),
          includeOptional: false,
          progressTarget,
        });
      }

      await writeFile(path.join(extractDir, INSTALLED_COMMIT_FILE), `${entry.commit}\n`, "utf8");
      await writeFile(path.join(extractDir, INSTALLED_VERSION_FILE), `${sdkVersion}\n`, "utf8");
      if (entry.localPath) {
        await writeFile(path.join(extractDir, LOCAL_SOURCE_FILE), `${JSON.stringify({
          sourcePath: entry.localPath,
          branch: entry.ref || DEFAULT_TRACKED_BRANCH,
          commit: entry.commit,
          copiedFromLocal: true,
          kind: "sdk",
          version: sdkVersion,
          installedAt: new Date().toISOString(),
        }, null, 2)}\n`, "utf8");
      }

      if (!wasInstalled) {
        emit({
          stage: "loading",
          label: `Activating ${entry.name}…`,
          detail: "Loading add-on modules",
          percent: 96,
        });
        await rename(extractDir, destDir);
        try {
          const loaded = await extensionHost.loadExtensionFromDir(destDir, {
            expectedId: entry.id,
            bustCache: true,
          });
          const runtimeVersion = normalizeAddonVersion(loaded?.version) || sdkVersion;
          if (runtimeVersion !== sdkVersion) {
            await writeFile(path.join(destDir, INSTALLED_VERSION_FILE), `${runtimeVersion}\n`, "utf8");
          }
          restartNeeded.delete(entry.id);
          if ((!hasPinnedEntryCommit || liveMainState.has(entry.id)) && (!entry.ref || entry.ref === DEFAULT_TRACKED_BRANCH)) {
            liveMainState.set(entry.id, {
              ...(liveMainState.get(entry.id) || {}),
              commit: entry.commit,
              version: runtimeVersion,
              checkedAt: Date.now(),
            });
          }
          return {
            id: entry.id,
            kind: "sdk",
            version: runtimeVersion,
            commit: entry.commit,
            installed: true,
            updated: false,
            restartRequired: false,
            models: modelSummary.models,
            modelsDownloaded: modelSummary.downloaded,
            modelsCached: modelSummary.cached,
            extension: loaded,
          };
        } catch (loadErr) {
          await rm(destDir, { recursive: true, force: true }).catch(() => {});
          throw Object.assign(
            new Error(`Add-on failed to load after download: ${loadErr?.message || loadErr}`),
            { statusCode: 422 },
          );
        }
      }

      // Managed SDK update: release active vision/model file handles first (critical on Windows NTFS),
      // then atomically swap or fall back cleanly to an in-place sync preserving extensions/<id>-data/.
      const liveExt = extensionHost?.list?.().find(ext => ext.id === entry.id) || null;
      const diskCameraModels = await loadDeclaredCameraModelsFromDir(destDir);
      const cameraModelIds = [...new Set([
        ...(Array.isArray(liveExt?.cameraModels) ? liveExt.cameraModels.map(m => m?.id).filter(Boolean) : []),
        ...diskCameraModels.map(m => m?.id).filter(Boolean),
      ])];
      if (typeof onBeforeUpdate === "function") {
        try {
          await onBeforeUpdate({ id: entry.id, cameraModelIds });
        } catch { /* best-effort */ }
      }
      const backupDir = path.join(extensionsDir, `.backup-${entry.id}-${randomUUID().slice(0, 8)}`);
      await swapDirectorySafely(extractDir, destDir, backupDir);
      if (entry.localOverride && sdkVersion && entry.version !== sdkVersion) {
        const localRows = readLocalCatalogEntries(localCatalogPath);
        const idx = localRows.findIndex(r => r.id === entry.id);
        if (idx >= 0) {
          localRows[idx] = { ...localRows[idx], version: sdkVersion };
          writeLocalCatalogEntries(localCatalogPath, localRows);
        }
      }
      restartNeeded.add(entry.id);
      if ((!hasPinnedEntryCommit || liveMainState.has(entry.id)) && (!entry.ref || entry.ref === DEFAULT_TRACKED_BRANCH)) {
        liveMainState.set(entry.id, {
          ...(liveMainState.get(entry.id) || {}),
          commit: entry.commit,
          version: sdkVersion,
          checkedAt: Date.now(),
        });
      }
      return {
        id: entry.id,
        kind: "sdk",
        version: sdkVersion,
        commit: entry.commit,
        installed: true,
        updated: true,
        restartRequired: true,
        models: modelSummary.models,
        modelsDownloaded: modelSummary.downloaded,
        modelsCached: modelSummary.cached,
      };
    } finally {
      setProgress(entry.id, null);
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
      await rm(extractDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  function install(rawId, { progressTarget = null } = {}) {
    const id = typeof rawId === "string" ? rawId.trim().toLowerCase() : "";
    if (!SAFE_ID_RE.test(id)) {
      return Promise.reject(Object.assign(new Error("Invalid add-on id."), { statusCode: 400 }));
    }
    const entry = getCatalogEntries().find(item => item.id === id);
    if (!entry) {
      return Promise.reject(Object.assign(new Error(`Add-on '${id}' is not in the catalog.`), { statusCode: 404 }));
    }
    if (inFlightRemove.has(id)) {
      return Promise.reject(Object.assign(new Error(`Add-on '${id}' is currently being removed.`), { statusCode: 409 }));
    }
    const existing = inFlightInstall.get(id);
    if (existing) return existing;

    const promise = runInstall(entry, { progressTarget }).finally(() => {
      inFlightInstall.delete(id);
    });
    inFlightInstall.set(id, promise);
    return promise;
  }

  function downloadModels(rawId, { includeOptional = true } = {}) {
    const id = typeof rawId === "string" ? rawId.trim().toLowerCase() : "";
    if (!SAFE_ID_RE.test(id)) {
      return Promise.reject(Object.assign(new Error("Invalid add-on id."), { statusCode: 400 }));
    }
    if (inFlightInstall.has(id) || inFlightRemove.has(id)) {
      return Promise.reject(Object.assign(new Error(`Add-on '${id}' is currently busy.`), { statusCode: 409 }));
    }
    const existing = inFlightModelDownload.get(id);
    if (existing) return existing;

    const promise = (async () => {
      await extensionHost?.ensureDiscovered?.();
      const entry = getCatalogEntries().find(item => item.id === id) || null;
      const liveExt = extensionHost?.list?.().find(ext => ext.id === id) || null;
      const extDir = path.join(extensionsDir, id);
      const fallbackRepository = entry?.repository || "";
      let declaredModels = [];
      if ((await pathStat(path.join(extDir, "index.mjs")))?.isFile()) {
        declaredModels = await loadDeclaredModelsFromDir(extDir, id, fallbackRepository);
      }
      if (!declaredModels.length && Array.isArray(liveExt?.models)) {
        declaredModels = liveExt.models;
      }
      if (!declaredModels.length) {
        return { id, downloaded: 0, cached: 0, total: 0, models: [] };
      }
      try {
        const res = await ensureModelsDownloaded({
          addonId: id,
          models: declaredModels,
          fallbackRepository,
          localOverride: Boolean(entry?.localOverride || !entry),
          includeOptional,
        });
        return { id, ...res };
      } finally {
        setProgress(id, null);
      }
    })().finally(() => {
      inFlightModelDownload.delete(id);
    });
    inFlightModelDownload.set(id, promise);
    return promise;
  }

  async function loadDeclaredCameraModelsFromDir(addonDir) {
    const modelsJsonPath = path.join(addonDir, "camera-models.json");
    const st = await pathStat(modelsJsonPath);
    if (!st?.isFile()) return [];
    try {
      const parsed = JSON.parse(await readFile(modelsJsonPath, "utf8"));
      return defineAddonCameraModels(parsed?.models || []);
    } catch {
      return [];
    }
  }

  async function removeAddonModelWeights(addonId, destDir, liveExt) {
    let removedCount = 0;
    let removedBytes = 0;
    const removedFiles = [];

    // 1. Delete declarative SDK model weights under extensions/<id>-data/models/ (and any
    //    tracked model fileNames in .ttb-models-state.json), preserving all other settings/data
    //    files in extensions/<id>-data/!
    const dataDir = getAddonDataDir(addonId, extensionsDir);
    const dataStat = await pathStat(dataDir);
    if (dataStat?.isDirectory()) {
      const declaredModels = [
        ...(Array.isArray(liveExt?.models) ? liveExt.models : []),
        ...(await loadDeclaredModelsFromDir(destDir, addonId)),
      ];
      const savedState = await readModelsState(dataDir);
      const trackedFileNames = new Set();
      for (const m of declaredModels) {
        if (m?.fileName) trackedFileNames.add(m.fileName);
      }
      for (const key of Object.keys(savedState || {})) {
        if (typeof key === "string" && key.trim()) {
          trackedFileNames.add(key.trim());
        }
      }
      for (const fileName of trackedFileNames) {
        let absPath;
        try {
          absPath = resolveAddonModelPath(addonId, fileName, extensionsDir);
        } catch {
          continue;
        }
        const st = await pathStat(absPath);
        if (!st?.isFile()) continue;
        try {
          await unlink(absPath);
          removedCount += 1;
          removedBytes += st.size;
          removedFiles.push(path.relative(rootDir, absPath));
        } catch { /* ignore */ }
      }
      // Also clean any remaining files inside extensions/<id>-data/models/ (dedicated weights folder)
      const modelsSubDir = path.join(dataDir, "models");
      const modelsSubStat = await pathStat(modelsSubDir);
      if (modelsSubStat?.isDirectory()) {
        try {
          const walkCount = async (dir) => {
            for (const ent of await readdir(dir, { withFileTypes: true })) {
              const abs = path.join(dir, ent.name);
              if (ent.isDirectory()) await walkCount(abs);
              else if (ent.isFile()) {
                const fst = await pathStat(abs);
                removedCount += 1;
                removedBytes += fst?.size || 0;
                removedFiles.push(path.relative(rootDir, abs));
              }
            }
          };
          await walkCount(modelsSubDir);
          await rm(modelsSubDir, { recursive: true, force: true });
        } catch { /* ignore */ }
      }
      await unlink(path.join(dataDir, MODELS_STATE_FILE)).catch(() => {});
      // Remove empty dataDir ONLY if completely empty (keeps settings/DBs intact!)
      try {
        const remaining = await readdir(dataDir);
        if (remaining.length === 0) await rmdir(dataDir);
      } catch { /* ignore */ }
    }

    // 2. Delete camera vision model weights (.vision/*.onnx / .pth) owned exclusively by this add-on,
    //    preserving .vision/settings.json, .vision/venv/, and any checkpoints used by other add-ons.
    const addonCameraModels = [
      ...(Array.isArray(liveExt?.cameraModels) ? liveExt.cameraModels : []),
      ...(await loadDeclaredCameraModelsFromDir(destDir)),
    ];
    if (addonCameraModels.length > 0) {
      const keepFileNames = new Set();
      for (const other of extensionHost?.list?.() || []) {
        if (!other || other.id === addonId || !Array.isArray(other.cameraModels)) continue;
        for (const m of other.cameraModels) {
          if (m?.id) keepFileNames.add(`${m.id}.pth`);
          for (const cp of Array.isArray(m?.checkpoints) ? m.checkpoints : []) {
            if (cp?.fileName) keepFileNames.add(cp.fileName);
          }
        }
      }
      const visionCleanup = cleanupCameraModelWeights({
        root: rootDir,
        cameraModels: addonCameraModels,
        keepFileNames,
      });
      removedCount += visionCleanup.removedFiles.length;
      removedBytes += visionCleanup.removedBytes;
      removedFiles.push(...visionCleanup.removedFiles);
    }

    return { removedCount, removedBytes, removedFiles };
  }

  async function uninstall(rawId) {
    await extensionHost?.ensureDiscovered?.();
    const id = typeof rawId === "string" ? rawId.trim().toLowerCase() : "";
    if (!SAFE_ID_RE.test(id)) {
      throw Object.assign(new Error("Invalid add-on id."), { statusCode: 400 });
    }
    if (inFlightInstall.has(id)) {
      throw Object.assign(new Error(`Add-on '${id}' is currently installing.`), { statusCode: 409 });
    }
    if (inFlightRemove.has(id)) {
      throw Object.assign(new Error(`Add-on '${id}' is already being removed.`), { statusCode: 409 });
    }
    const destDir = path.join(extensionsDir, id);
    const existingDir = await pathStat(destDir);
    if (!existingDir?.isDirectory()) {
      throw Object.assign(new Error(`Add-on '${id}' is not installed.`), { statusCode: 404 });
    }
    const installedCommit = await readInstalledCommit(destDir);
    const localSourceState = await readLocalSourceState(destDir);
    if (!installedCommit && !localSourceState?.copiedFromLocal) {
      throw Object.assign(
        new Error(`Folder extensions/${id} belongs to a local developer (no ${INSTALLED_COMMIT_FILE}); remove it manually.`),
        { statusCode: 409 },
      );
    }
    inFlightRemove.add(id);
    try {
      const boardPkgState = await readBoardPackageState(destDir);
      if (boardPkgState) {
        const cleanup = await boardPackageAdapter?.uninstall?.(boardPkgState);
        await rm(destDir, { recursive: true, force: true });
        restartNeeded.delete(id);
        return {
          id,
          kind: "board-package",
          boardId: boardPkgState.boardId,
          removed: true,
          localFolderPreserved: Boolean(localSourceState?.sourcePath),
          dataPreserved: false,
          settingsPreserved: true,
          profilesPreserved: true,
          weightsRemovedCount: 0,
          weightsRemovedBytes: 0,
          ...(cleanup ? { cleanup } : {}),
        };
      }
      const liveExt = extensionHost?.list?.().find(ext => ext.id === id) || null;
      const diskCameraModels = await loadDeclaredCameraModelsFromDir(destDir);
      const cameraModelIds = [...new Set([
        ...(Array.isArray(liveExt?.cameraModels) ? liveExt.cameraModels.map(m => m?.id).filter(Boolean) : []),
        ...diskCameraModels.map(m => m?.id).filter(Boolean),
      ])];
      if (typeof onBeforeUninstall === "function") {
        try {
          await onBeforeUninstall({ id, cameraModelIds });
        } catch { /* best-effort */ }
      }
      await extensionHost?.unregister?.(id, { uninstall: true });
      const weightCleanup = await removeAddonModelWeights(id, destDir, liveExt);
      await rm(destDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
      restartNeeded.delete(id);
      return {
        id,
        kind: "sdk",
        removed: true,
        localFolderPreserved: Boolean(localSourceState?.sourcePath),
        dataPreserved: true,
        settingsPreserved: true,
        profilesPreserved: true,
        weightsRemovedCount: weightCleanup.removedCount,
        weightsRemovedBytes: weightCleanup.removedBytes,
      };
    } finally {
      inFlightRemove.delete(id);
    }
  }

  async function addLocalFolder({ folderPath, branch = "" } = {}) {
    await extensionHost?.ensureDiscovered?.();
    const repoInfo = await inspectLocalGitRepo(folderPath);
    const absFolder = repoInfo.path;
    const chosenBranch = (typeof branch === "string" && branch.trim())
      ? branch.trim()
      : repoInfo.defaultBranch;
    const commit = await resolveLocalGitBranchCommit(absFolder, chosenBranch);

    await mkdir(extensionsDir, { recursive: true });
    const probeRunId = randomUUID().slice(0, 8);
    const probeWorkDir = path.join(extensionsDir, `.probe-local-${probeRunId}`);
    const probeTarPath = path.join(probeWorkDir, "addon.tar.gz");
    const probeExtractDir = path.join(probeWorkDir, "unpacked");
    await mkdir(probeExtractDir, { recursive: true });

    let detectedKind = "sdk";
    let addonId = "";
    let addonName = "";
    let addonVersion = "";
    let addonDesc = "";

    try {
      await archiveLocalGitCommit(absFolder, commit, probeTarPath);
      await extract({
        file: probeTarPath,
        cwd: probeExtractDir,
        strip: 1,
        strict: true,
        preserveOwner: false,
        filter: (_entryPath, tarEntry) => tarEntry?.type === "File" || tarEntry?.type === "Directory",
      });
      const detected = await detectPackageKind(probeExtractDir);
      if (!detected) {
        throw Object.assign(
          new Error(`Branch '${chosenBranch}' in '${absFolder}' is neither a Board Package add-on (missing package.json with schema '${BOARD_PACKAGE_SCHEMA}') nor an SDK add-on (missing index.mjs).`),
          { statusCode: 422 },
        );
      }
      detectedKind = detected.kind;
      const folderSlug = path.basename(absFolder) || "local-addon";
      if (detected.kind === "board-package") {
        addonId = slugifyAddonId(detected.pkgInfo.boardId || folderSlug);
        addonName = detected.pkgInfo.name || folderSlug;
        addonVersion = detected.pkgInfo.version;
        addonDesc = detected.pkgInfo.description || "Board package from local Git repository.";
        if (!addonVersion) {
          throw Object.assign(
            new Error(`Board Package '${absFolder}' (${chosenBranch}) must declare a non-empty 'version' string in package.json (e.g. "1.0.0").`),
            { statusCode: 422 },
          );
        }
      } else {
        const idxSrc = await readFile(detected.indexPath, "utf8");
        const fields = extractStaticManifestFields(idxSrc);
        addonId = SAFE_ID_RE.test(fields.id) ? fields.id : slugifyAddonId(folderSlug);
        addonName = fields.name || folderSlug;
        addonVersion = fields.version;
        addonDesc = fields.description || "Add-on from local Git repository.";
        if (!addonVersion) {
          throw Object.assign(
            new Error(`SDK Add-on '${absFolder}' (${chosenBranch}) must declare a non-empty 'version' string in index.mjs (e.g. version: "1.0.0").`),
            { statusCode: 422 },
          );
        }
      }
    } finally {
      await rm(probeWorkDir, { recursive: true, force: true }).catch(() => {});
    }

    if (inFlightInstall.has(addonId) || inFlightRemove.has(addonId)) {
      throw Object.assign(new Error(`Add-on '${addonId}' is currently busy.`), { statusCode: 409 });
    }

    const destDir = path.resolve(extensionsDir, addonId);
    const isInPlaceFolder = path.resolve(absFolder) === destDir;
    const prevDisabled = readDisabledDeveloperAddonIds(localCatalogPath).filter(v => v !== addonId);
    const existingLocal = readLocalCatalogEntries(localCatalogPath).filter(item => item.id !== addonId);

    const newEntry = {
      id: addonId,
      kind: detectedKind,
      version: addonVersion,
      label: detectedKind === "board-package" ? addonName : `${addonName} Addon`,
      name: addonName,
      description: addonDesc,
      localPath: absFolder,
      ref: chosenBranch,
      commit,
      localOverride: true,
    };

    customAddProgress = {
      id: addonId,
      stage: "loading",
      label: `Installing ${addonName} (${chosenBranch})…`,
      detail: absFolder,
      percent: null,
      updatedAt: Date.now(),
    };

    try {
      // Special case: Git repo is ALREADY sitting directly inside extensions/<id>/ —
      // load in place without overwriting or copying over itself, and never delete on Remove!
      if (isInPlaceFolder && detectedKind === "sdk") {
        const declaredModels = await loadDeclaredModelsFromDir(destDir, addonId, "");
        let modelSummary = { downloaded: 0, cached: 0, total: 0, models: [] };
        if (declaredModels.length > 0) {
          modelSummary = await ensureModelsDownloaded({
            addonId,
            models: declaredModels,
            fallbackRepository: "",
            localOverride: true,
            includeOptional: false,
            progressTarget: "custom",
          });
        }
        const loaded = await extensionHost.loadExtensionFromDir(destDir, {
          expectedId: addonId,
          bustCache: true,
        });
        const finalVersion = normalizeAddonVersion(loaded?.version) || addonVersion;
        newEntry.version = finalVersion;
        newEntry.name = loaded?.name || addonName;
        newEntry.description = loaded?.description || addonDesc;
        writeLocalCatalogEntries(localCatalogPath, [...existingLocal, newEntry], { disabledIds: prevDisabled });
        restartNeeded.delete(addonId);
        return {
          entry: newEntry,
          id: addonId,
          kind: "sdk",
          version: finalVersion,
          commit,
          branch: chosenBranch,
          installed: true,
          updated: false,
          restartRequired: false,
          localPath: absFolder,
          models: modelSummary.models,
          modelsDownloaded: modelSummary.downloaded,
          modelsCached: modelSummary.cached,
          extension: loaded,
        };
      }

      // External local Git repository: register locally and install cleanly via `git archive`
      // from the exact selected branch commit (zero mutation of user's working tree!).
      writeLocalCatalogEntries(localCatalogPath, [...existingLocal, newEntry], { disabledIds: prevDisabled });
      liveMainState.set(addonId, {
        commit,
        version: addonVersion,
        kind: detectedKind,
        name: addonName,
        description: addonDesc,
        cloneUrl: null,
        branch: chosenBranch,
        checkedAt: Date.now(),
      });
      const installResult = await install(addonId, { progressTarget: "custom" });
      return {
        entry: newEntry,
        branch: chosenBranch,
        localPath: absFolder,
        ...installResult,
      };
    } finally {
      customAddProgress = null;
      setProgress(addonId, null);
    }
  }

  async function addCustomFromGithub({ url, ref = "", installNow = true } = {}) {
    await extensionHost?.ensureDiscovered?.();
    const source = parseGithubAddonSource(url, ref);
    customAddProgress = {
      id: "__custom__",
      stage: "resolving",
      label: `Resolving ${source.repository}…`,
      detail: source.ref ? `Ref: ${source.ref}` : "Checking default branch on GitHub",
      percent: null,
      updatedAt: Date.now(),
    };
    try {
      const resolved = await resolveGithubCommit({ source, fetcher, cwd: rootDir });

      await mkdir(extensionsDir, { recursive: true });
      const probeWorkDir = path.join(extensionsDir, `.probe-${randomUUID().slice(0, 8)}`);
      const tarPath = path.join(probeWorkDir, "addon.tar.gz");
      const extractDir = path.join(probeWorkDir, "unpacked");
      await mkdir(extractDir, { recursive: true });

      let detectedKind = "sdk";
      let manifestFields = { id: "", name: "", version: "", description: "" };
      try {
        customAddProgress = {
          id: "__custom__",
          stage: "probing",
          label: `Inspecting ${source.repository}…`,
          detail: `Commit ${resolved.commit.slice(0, 7)}`,
          percent: null,
          updatedAt: Date.now(),
        };
        await fetchEntryTarball({
          id: slugifyAddonId(source.repository.split("/")[1]),
          repository: source.repository,
          commit: resolved.commit,
          localOverride: true,
          ...(resolved.cloneUrl ? { cloneUrl: resolved.cloneUrl } : {}),
        }, probeWorkDir, tarPath, fetcher);

        await extract({
          file: tarPath,
          cwd: extractDir,
          strip: 1,
          strict: true,
          preserveOwner: false,
          filter: (_entryPath, tarEntry) => tarEntry?.type === "File" || tarEntry?.type === "Directory",
        });
        const detected = await detectPackageKind(extractDir);
        if (!detected) {
          throw Object.assign(
            new Error(`Repository '${source.repository}' is neither a Board Package add-on (missing package.json with schema '${BOARD_PACKAGE_SCHEMA}') nor an SDK add-on (missing index.mjs).`),
            { statusCode: 422 },
          );
        }
        detectedKind = detected.kind;
        if (detected.kind === "board-package") {
          manifestFields = {
            id: slugifyAddonId(detected.pkgInfo.boardId),
            name: detected.pkgInfo.name,
            version: detected.pkgInfo.version,
            description: detected.pkgInfo.description,
          };
          if (!manifestFields.version) {
            throw Object.assign(
              new Error(`Board Package '${source.repository}' must declare a non-empty 'version' string in package.json (e.g. "1.0.0").`),
              { statusCode: 422 },
            );
          }
        } else {
          const indexSource = await readFile(detected.indexPath, "utf8");
          manifestFields = extractStaticManifestFields(indexSource);
          if (!manifestFields.version) {
            throw Object.assign(
              new Error(`SDK Add-on '${source.repository}' must declare a non-empty 'version' string in index.mjs (e.g. version: "1.0.0").`),
              { statusCode: 422 },
            );
          }
        }
      } finally {
        await rm(probeWorkDir, { recursive: true, force: true }).catch(() => {});
      }

      const repoSlug = source.repository.split("/")[1] || "custom-addon";
      const addonId = SAFE_ID_RE.test(manifestFields.id) ? manifestFields.id : slugifyAddonId(repoSlug);
      const addonName = manifestFields.name || repoSlug;
      const addonDesc = manifestFields.description
        || resolved.repoDescription
        || (detectedKind === "board-package"
          ? `Board package from ${source.repository}.`
          : `Custom local add-on from ${source.repository}.`);
      const newEntry = {
        id: addonId,
        kind: detectedKind,
        version: manifestFields.version,
        label: detectedKind === "board-package" ? addonName : `${addonName} Addon`,
        name: addonName,
        description: addonDesc,
        author: source.repository.split("/")[0],
        repository: source.repository,
        commit: resolved.commit,
        homepage: source.homepage,
        ...(source.ref ? { ref: source.ref } : {}),
        ...(resolved.cloneUrl ? { cloneUrl: resolved.cloneUrl } : {}),
        localOverride: true,
      };

      const existingLocal = readLocalCatalogEntries(localCatalogPath).filter(item => item.id !== addonId);
      writeLocalCatalogEntries(localCatalogPath, [...existingLocal, newEntry]);

      let installResult = null;
      if (installNow) {
        installResult = await install(addonId, { progressTarget: "custom" });
      }
      return {
        entry: newEntry,
        ...(installResult || { id: addonId, commit: resolved.commit, installed: false }),
      };
    } finally {
      customAddProgress = null;
    }
  }

  async function refreshCustom(rawId) {
    const id = typeof rawId === "string" ? rawId.trim().toLowerCase() : "";
    if (!SAFE_ID_RE.test(id)) {
      throw Object.assign(new Error("Invalid add-on id."), { statusCode: 400 });
    }
    const localEntries = readLocalCatalogEntries(localCatalogPath);
    const idx = localEntries.findIndex(item => item.id === id);
    if (idx < 0) {
      throw Object.assign(new Error(`Add-on '${id}' is not a custom local add-on.`), { statusCode: 404 });
    }
    const cur = localEntries[idx];
    // Refresh strictly checks the `main` branch (ignoring other branches).
    const explicitRef = typeof cur.ref === "string" ? cur.ref.trim() : "";
    if (explicitRef && explicitRef !== DEFAULT_TRACKED_BRANCH) {
      const extDir = path.join(extensionsDir, id);
      const installedCommit = await readInstalledCommit(extDir);
      const boardPkgState = await readBoardPackageState(extDir);
      const installedVersion = (await readInstalledVersion(extDir))
        || normalizeAddonVersion(boardPkgState?.version)
        || normalizeAddonVersion(extensionHost?.list?.().find(e => e.id === id)?.version)
        || null;
      return {
        id,
        ignoredBranch: explicitRef,
        previousCommit: cur.commit,
        commit: cur.commit,
        previousVersion: cur.version || null,
        version: cur.version || null,
        installedCommit,
        installedVersion,
        updateAvailable: false,
      };
    }

    const live = await probeEntryOnMain({ ...cur, ref: DEFAULT_TRACKED_BRANCH }, { allowNonMainRef: false });
    const nextCommit = live?.commit || cur.commit;
    const nextVersion = normalizeAddonVersion(live?.version) || cur.version || "";
    const updatedEntry = {
      ...cur,
      ref: DEFAULT_TRACKED_BRANCH,
      commit: nextCommit,
      ...(nextVersion ? { version: nextVersion } : {}),
      ...(live?.name ? { name: live.name } : {}),
      ...(live?.description ? { description: live.description } : {}),
      ...(live?.cloneUrl ? { cloneUrl: live.cloneUrl } : {}),
    };
    localEntries[idx] = updatedEntry;
    writeLocalCatalogEntries(localCatalogPath, localEntries);
    const extDir = path.join(extensionsDir, id);
    const installedCommit = await readInstalledCommit(extDir);
    const boardPkgState = await readBoardPackageState(extDir);
    const installedVersion = (await readInstalledVersion(extDir))
      || normalizeAddonVersion(boardPkgState?.version)
      || normalizeAddonVersion(extensionHost?.list?.().find(e => e.id === id)?.version)
      || null;
    const updateAvailable = isUpdateAvailable({
      installed: Boolean(installedCommit),
      managed: Boolean(installedCommit),
      installedVersion,
      targetVersion: nextVersion,
      installedCommit,
      targetCommit: nextCommit,
      fromLiveMain: Boolean(live?.version),
    });
    return {
      id,
      previousCommit: cur.commit,
      commit: nextCommit,
      previousVersion: cur.version || null,
      version: nextVersion || null,
      installedCommit,
      installedVersion,
      updateAvailable,
    };
  }

  async function forgetCustom(rawId) {
    await extensionHost?.ensureDiscovered?.();
    const id = typeof rawId === "string" ? rawId.trim().toLowerCase() : "";
    if (!SAFE_ID_RE.test(id)) {
      throw Object.assign(new Error("Invalid add-on id."), { statusCode: 400 });
    }
    const localEntries = readLocalCatalogEntries(localCatalogPath);
    const inLocalCatalog = localEntries.some(item => item.id === id);
    const extDir = path.join(extensionsDir, id);
    const dirStat = await pathStat(extDir);
    const installedCommit = dirStat?.isDirectory() ? await readInstalledCommit(extDir) : null;
    const localSourceState = dirStat?.isDirectory() ? await readLocalSourceState(extDir) : null;
    const isLoadedDeveloperFolder = Boolean(dirStat?.isDirectory() && !installedCommit && !localSourceState?.copiedFromLocal);

    if (!inLocalCatalog && !isLoadedDeveloperFolder && !extensionHost?.has?.(id)) {
      throw Object.assign(new Error(`Add-on '${id}' is not installed locally.`), { statusCode: 404 });
    }

    let nextDisabled = readDisabledDeveloperAddonIds(localCatalogPath);
    let localFolderPreserved = false;
    let uninstallResult = null;

    if (installedCommit || localSourceState?.copiedFromLocal) {
      // GitHub-downloaded add-on OR TT-Beamer's internal copy of an external local folder:
      // removes ONLY TT-Beamer's copy/imported board; original external local folder is NEVER touched!
      uninstallResult = await uninstall(id);
      localFolderPreserved = Boolean(localSourceState?.sourcePath);
    } else {
      // In-place local folder inside extensions/<id>/: unregister from TT-Beamer and disable auto-load
      // WITHOUT deleting the user's folder on disk!
      await extensionHost?.unregister?.(id);
      if (dirStat?.isDirectory() && !nextDisabled.includes(id)) {
        nextDisabled = [...nextDisabled, id];
      }
      localFolderPreserved = true;
      restartNeeded.delete(id);
    }

    writeLocalCatalogEntries(
      localCatalogPath,
      localEntries.filter(item => item.id !== id),
      { disabledIds: nextDisabled },
    );
    return {
      id,
      forgotten: true,
      removed: true,
      localFolderPreserved,
      dataPreserved: true,
      settingsPreserved: true,
      profilesPreserved: true,
      weightsRemovedCount: uninstallResult?.weightsRemovedCount || 0,
      weightsRemovedBytes: uninstallResult?.weightsRemovedBytes || 0,
    };
  }

  return {
    getAvailable,
    getActiveProgress,
    checkForUpdates,
    triggerBackgroundUpdateCheck,
    isCheckingUpdates,
    install,
    downloadModels,
    uninstall,
    addCustomFromGithub,
    addLocalFolder,
    inspectLocalGitRepo,
    pickLocalFolderDialog,
    refreshCustom,
    forgetCustom,
  };
}
