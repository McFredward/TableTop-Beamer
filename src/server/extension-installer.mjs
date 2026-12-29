// Secure on-demand installer, updater, and uninstaller for curated TT-Beamer add-ons.
// Downloads exact pinned Git commits as tar.gz archives (using the bundled `tar` package,
// no extra dependencies), accepts only regular files and directories, writes `.installed-commit`
// so developer folders without that marker are never touched, and hot-loads newly installed
// add-ons into `platformExtensionHost` without restarting the server.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { copyFile, lstat, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { extract } from "tar";
import { EXTENSION_CATALOG, loadExtensionCatalog } from "./extension-catalog.mjs";

export const INSTALLED_COMMIT_FILE = ".installed-commit";
const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 90_000;
const GIT_TIMEOUT_MS = 90_000;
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

async function downloadHttpTarball(url, destFile, fetcher) {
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
  const declaredLen = Number(response.headers.get("content-length") || 0);
  if (declaredLen > MAX_ARCHIVE_BYTES) {
    throw Object.assign(new Error("Add-on archive exceeds maximum allowed size."), { statusCode: 413 });
  }
  let received = 0;
  const limiter = new Transform({
    transform(chunk, _enc, cb) {
      received += chunk.length;
      if (received > MAX_ARCHIVE_BYTES) {
        cb(Object.assign(new Error("Add-on archive exceeds maximum allowed size."), { statusCode: 413 }));
        return;
      }
      cb(null, chunk);
    },
  });
  const bodyStream = typeof response.body.getReader === "function"
    ? Readable.fromWeb(response.body)
    : response.body;
  await pipeline(bodyStream, limiter, createWriteStream(destFile));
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

async function fetchEntryTarball(entry, workDir, destTar, fetcher) {
  if (entry.localOverride && entry.archiveUrl) {
    if (entry.archiveUrl.startsWith("file://")) {
      const localSrc = fileURLToPath(entry.archiveUrl);
      const st = await pathStat(localSrc);
      if (!st?.isFile()) throw Object.assign(new Error(`Local add-on archive not found: ${localSrc}`), { statusCode: 404 });
      if (st.size > MAX_ARCHIVE_BYTES) throw Object.assign(new Error("Add-on archive exceeds maximum allowed size."), { statusCode: 413 });
      await copyFile(localSrc, destTar);
      return;
    }
    await downloadHttpTarball(entry.archiveUrl, destTar, fetcher);
    return;
  }
  if (entry.localOverride && entry.cloneUrl) {
    await buildArchiveFromGitClone(entry.cloneUrl, entry.commit, workDir, destTar);
    return;
  }
  const url = `https://codeload.github.com/${entry.repository}/tar.gz/${entry.commit}`;
  await downloadHttpTarball(url, destTar, fetcher);
}

export function createExtensionInstaller({
  rootDir = process.cwd(),
  extensionsDir = path.join(rootDir, "extensions"),
  extensionHost,
  catalog = EXTENSION_CATALOG,
  localCatalogPath = path.join(rootDir, "config", "extensions.local.json"),
  fetcher = fetch,
} = {}) {
  const inFlightInstall = new Map();
  const inFlightRemove = new Set();
  const restartNeeded = new Set();

  function getCatalogEntries() {
    return loadExtensionCatalog({ rootDir, catalog, localCatalogPath });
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
      const developerFolder = Boolean(dirStat?.isDirectory() && !installedCommit);
      const installed = Boolean(indexStat?.isFile() && (extensionHost?.has?.(entry.id) || installedCommit || developerFolder));
      const managed = Boolean(installedCommit);
      const update = Boolean(installed && managed && installedCommit !== entry.commit);
      results.push({
        id: entry.id,
        label: entry.label,
        name: entry.name,
        description: entry.description,
        author: entry.author,
        repository: entry.repository,
        commit: entry.commit,
        homepage: entry.homepage,
        installed,
        installing: inFlightInstall.has(entry.id),
        removing: inFlightRemove.has(entry.id),
        managed,
        developerFolder,
        installedCommit,
        update,
        restartRequired: restartNeeded.has(entry.id),
        localOverride: Boolean(entry.localOverride),
      });
    }
    return results;
  }

  async function runInstall(entry) {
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

    const wasInstalled = Boolean(existingDir?.isDirectory() && existingCommit);
    await mkdir(extensionsDir, { recursive: true });
    const workDir = path.join(extensionsDir, `.install-${entry.id}-${randomUUID().slice(0, 8)}`);
    const tarPath = path.join(workDir, "addon.tar.gz");
    const extractDir = path.join(workDir, "unpacked");
    await mkdir(extractDir, { recursive: true });

    try {
      await fetchEntryTarball(entry, workDir, tarPath, fetcher);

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

      const indexPath = path.join(extractDir, "index.mjs");
      const indexInfo = await lstat(indexPath).catch(() => null);
      if (!indexInfo || !indexInfo.isFile() || indexInfo.isSymbolicLink()) {
        throw Object.assign(new Error("Downloaded add-on archive does not contain a valid index.mjs."), { statusCode: 422 });
      }

      await writeFile(path.join(extractDir, INSTALLED_COMMIT_FILE), `${entry.commit}\n`, "utf8");

      if (!wasInstalled) {
        await rename(extractDir, destDir);
        try {
          const loaded = await extensionHost.loadExtensionFromDir(destDir, {
            expectedId: entry.id,
            bustCache: true,
          });
          restartNeeded.delete(entry.id);
          return {
            id: entry.id,
            commit: entry.commit,
            installed: true,
            updated: false,
            restartRequired: false,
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

      // Managed update: atomic swap preserving extensions/<id>-data/ beside it; user restarts to load updated ESM modules.
      const backupDir = path.join(extensionsDir, `.backup-${entry.id}-${randomUUID().slice(0, 8)}`);
      await rename(destDir, backupDir);
      try {
        await rename(extractDir, destDir);
      } catch (swapErr) {
        await rename(backupDir, destDir).catch(() => {});
        throw swapErr;
      }
      await rm(backupDir, { recursive: true, force: true }).catch(() => {});
      restartNeeded.add(entry.id);
      return {
        id: entry.id,
        commit: entry.commit,
        installed: true,
        updated: true,
        restartRequired: true,
      };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  function install(rawId) {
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

    const promise = runInstall(entry).finally(() => {
      inFlightInstall.delete(id);
    });
    inFlightInstall.set(id, promise);
    return promise;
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
    if (!installedCommit) {
      throw Object.assign(
        new Error(`Folder extensions/${id} belongs to a local developer (no ${INSTALLED_COMMIT_FILE}); remove it manually.`),
        { statusCode: 409 },
      );
    }
    inFlightRemove.add(id);
    try {
      await extensionHost?.unregister?.(id);
      await rm(destDir, { recursive: true, force: true });
      restartNeeded.delete(id);
      return { id, removed: true, dataPreserved: true };
    } finally {
      inFlightRemove.delete(id);
    }
  }

  return {
    getAvailable,
    install,
    uninstall,
  };
}
