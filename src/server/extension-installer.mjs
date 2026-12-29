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
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { copyFile, lstat, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { extract } from "tar";
import {
  BOARD_PACKAGE_SCHEMA,
  BOARD_PACKAGE_STATE_FILE,
  inspectBoardPackageDir,
} from "./board-package-addon.mjs";
import {
  EXTENSION_CATALOG,
  loadExtensionCatalog,
  parseGithubAddonSource,
  readLocalCatalogEntries,
  writeLocalCatalogEntries,
} from "./extension-catalog.mjs";

export const INSTALLED_COMMIT_FILE = ".installed-commit";
const MAX_ARCHIVE_BYTES = 500 * 1024 * 1024;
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
  return {
    id: readStr("id").toLowerCase(),
    name: readStr("name"),
    description: readStr("description"),
  };
}

async function resolveGithubCommitViaGit(cloneUrl, ref, cwd) {
  const args = ref
    ? ["ls-remote", cloneUrl, ref, `refs/heads/${ref}`, `refs/tags/${ref}^{}`, `refs/tags/${ref}`]
    : ["ls-remote", cloneUrl, "HEAD"];
  const { stdout } = await runGit(cwd, args, 30_000);
  const lines = String(stdout || "").split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  for (const line of lines) {
    const sha = line.split(/\s+/)[0]?.toLowerCase() || "";
    if (COMMIT_SHA_RE.test(sha)) return sha;
  }
  return null;
}

async function resolveGithubCommit({ source, fetcher, cwd }) {
  const { repository, ref, httpsCloneUrl, sshCloneUrl, preferSsh } = source;
  if (ref && COMMIT_SHA_RE.test(ref)) {
    return {
      commit: ref.toLowerCase(),
      cloneUrl: preferSsh ? sshCloneUrl : null,
      repoDescription: "",
    };
  }
  // 1. Try public GitHub REST API (zero Git CLI requirement for public repos!)
  if (!preferSsh) {
    const apiRef = ref ? encodeURIComponent(ref) : "HEAD";
    try {
      const [commitRes, repoRes] = await Promise.all([
        fetcher(`https://api.github.com/repos/${repository}/commits/${apiRef}`, {
          headers: {
            "User-Agent": "TableTop-Beamer-Addon-Installer",
            Accept: "application/vnd.github+json",
          },
          signal: AbortSignal.timeout(20_000),
        }),
        fetcher(`https://api.github.com/repos/${repository}`, {
          headers: {
            "User-Agent": "TableTop-Beamer-Addon-Installer",
            Accept: "application/vnd.github+json",
          },
          signal: AbortSignal.timeout(20_000),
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
      // Fall through to git ls-remote fallback (private repos or API rate limits)
    }
  }

  // 2. Fallback to local `git ls-remote` (supports private repos via user's local Git/SSH credentials)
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
  throw Object.assign(
    new Error(`Could not resolve '${repository}'${ref ? ` (ref '${ref}')` : ""} on GitHub. Check the URL/branch, or ensure local Git/SSH access is configured for private repos.`),
    { statusCode: 404 },
  );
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
  try {
    await downloadHttpTarball(url, destTar, fetcher);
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
      const boardPackageState = dirStat?.isDirectory() ? await readBoardPackageState(extDir) : null;
      const developerFolder = Boolean(dirStat?.isDirectory() && !installedCommit);
      const kind = boardPackageState
        ? "board-package"
        : (indexStat?.isFile() ? "sdk" : (entry.kind || "sdk"));

      let installed = false;
      if (boardPackageState) {
        const boardPresent = typeof boardPackageAdapter?.hasInstalledBoard === "function"
          ? await boardPackageAdapter.hasInstalledBoard(boardPackageState.boardId)
          : true;
        installed = Boolean(installedCommit && boardPresent);
      } else {
        installed = Boolean(indexStat?.isFile() && (extensionHost?.has?.(entry.id) || installedCommit || developerFolder));
      }

      const managed = Boolean(installedCommit);
      const update = Boolean(installed && managed && installedCommit !== entry.commit);
      results.push({
        id: entry.id,
        kind,
        label: entry.label,
        name: entry.name,
        description: entry.description,
        author: entry.author,
        repository: entry.repository,
        commit: entry.commit,
        ref: entry.ref || "",
        homepage: entry.homepage,
        boardId: boardPackageState?.boardId || null,
        boardName: boardPackageState?.boardName || entry.name,
        installed,
        installing: inFlightInstall.has(entry.id),
        removing: inFlightRemove.has(entry.id),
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
    const previousBoardPkgState = wasInstalled ? await readBoardPackageState(destDir) : null;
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
        const pkgState = await boardPackageAdapter.installFromDir(extractDir, {
          addonId: entry.id,
          commit: entry.commit,
          previousState: previousBoardPkgState,
        });

        // Store only tiny managed metadata in extensions/<id>/ (no duplicate media copy).
        const stateDir = path.join(workDir, "pkg-state");
        await mkdir(stateDir, { recursive: true });
        await writeFile(path.join(stateDir, INSTALLED_COMMIT_FILE), `${entry.commit}\n`, "utf8");
        await writeFile(path.join(stateDir, BOARD_PACKAGE_STATE_FILE), `${JSON.stringify(pkgState, null, 2)}\n`, "utf8");

        if (!wasInstalled) {
          await rename(stateDir, destDir);
        } else {
          const backupDir = path.join(extensionsDir, `.backup-${entry.id}-${randomUUID().slice(0, 8)}`);
          await rename(destDir, backupDir);
          try {
            await rename(stateDir, destDir);
          } catch (swapErr) {
            await rename(backupDir, destDir).catch(() => {});
            throw swapErr;
          }
          await rm(backupDir, { recursive: true, force: true }).catch(() => {});
        }
        restartNeeded.delete(entry.id);
        return {
          id: entry.id,
          kind: "board-package",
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
            kind: "sdk",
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

      // Managed SDK update: atomic swap preserving extensions/<id>-data/ beside it; user restarts to load updated ESM modules.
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
        kind: "sdk",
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
          dataPreserved: false,
          ...(cleanup ? { cleanup } : {}),
        };
      }
      await extensionHost?.unregister?.(id);
      await rm(destDir, { recursive: true, force: true });
      restartNeeded.delete(id);
      return { id, kind: "sdk", removed: true, dataPreserved: true };
    } finally {
      inFlightRemove.delete(id);
    }
  }

  async function addCustomFromGithub({ url, ref = "", installNow = true } = {}) {
    await extensionHost?.ensureDiscovered?.();
    const source = parseGithubAddonSource(url, ref);
    const resolved = await resolveGithubCommit({ source, fetcher, cwd: rootDir });

    await mkdir(extensionsDir, { recursive: true });
    const probeWorkDir = path.join(extensionsDir, `.probe-${randomUUID().slice(0, 8)}`);
    const tarPath = path.join(probeWorkDir, "addon.tar.gz");
    const extractDir = path.join(probeWorkDir, "unpacked");
    await mkdir(extractDir, { recursive: true });

    let detectedKind = "sdk";
    let manifestFields = { id: "", name: "", description: "" };
    try {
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
          description: detected.pkgInfo.description,
        };
      } else {
        const indexSource = await readFile(detected.indexPath, "utf8");
        manifestFields = extractStaticManifestFields(indexSource);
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
      installResult = await install(addonId);
    }
    return {
      entry: newEntry,
      ...(installResult || { id: addonId, commit: resolved.commit, installed: false }),
    };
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
    const source = parseGithubAddonSource(cur.cloneUrl || cur.homepage || cur.repository, cur.ref || "");
    const resolved = await resolveGithubCommit({ source, fetcher, cwd: rootDir });
    const updatedEntry = {
      ...cur,
      commit: resolved.commit,
      ...(resolved.cloneUrl ? { cloneUrl: resolved.cloneUrl } : {}),
    };
    localEntries[idx] = updatedEntry;
    writeLocalCatalogEntries(localCatalogPath, localEntries);
    const extDir = path.join(extensionsDir, id);
    const installedCommit = await readInstalledCommit(extDir);
    return {
      id,
      previousCommit: cur.commit,
      commit: resolved.commit,
      installedCommit,
      updateAvailable: Boolean(installedCommit && installedCommit !== resolved.commit),
    };
  }

  async function forgetCustom(rawId) {
    const id = typeof rawId === "string" ? rawId.trim().toLowerCase() : "";
    if (!SAFE_ID_RE.test(id)) {
      throw Object.assign(new Error("Invalid add-on id."), { statusCode: 400 });
    }
    const localEntries = readLocalCatalogEntries(localCatalogPath);
    if (!localEntries.some(item => item.id === id)) {
      throw Object.assign(new Error(`Add-on '${id}' is not in the local custom catalog.`), { statusCode: 404 });
    }
    const extDir = path.join(extensionsDir, id);
    const installedCommit = await readInstalledCommit(extDir);
    if (installedCommit) {
      await uninstall(id);
    }
    writeLocalCatalogEntries(localCatalogPath, localEntries.filter(item => item.id !== id));
    return { id, forgotten: true, dataPreserved: true };
  }

  return {
    getAvailable,
    install,
    uninstall,
    addCustomFromGithub,
    refreshCustom,
    forgetCustom,
  };
}
