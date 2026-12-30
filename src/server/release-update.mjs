import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { extract } from "tar";

const repository = "McFredward/TableTop-Beamer";
const githubApi = `https://api.github.com/repos/${repository}`;
const gitOrigin = `https://github.com/${repository}.git`;
const workDir = ".ttb-update";
const maxDownloadBytes = 2 * 1024 ** 3;
export const UPDATE_EXIT_CODE = 75;

const rootFiles = new Set(["server.mjs", "index.html", "output.html", "package.json", "package-lock.json",
  "start.sh", "start.ps1", "start.bat", "README.md", "CHANGELOG.md", "LICENCE"]);
const distributedDirs = new Set(["src", "scripts", "public", "docs", "resources", "readme-assets", "builtin-addons"]);
const configFiles = new Set(["asset-manifest.json", "camera-models.json", "global-defaults.json", "output-camera.json"]);
const requiredFiles = ["server.mjs", "index.html", "output.html", "start.sh", "start.ps1", "package.json", "package-lock.json"];

function versionParts(tag) {
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(tag ?? "");
  if (!match) return null;
  const parts = match.slice(1).map(Number);
  return parts.every(Number.isSafeInteger) ? parts : null;
}

function compareVersions(left, right) {
  for (let index = 0; index < 3; index++) {
    if (left[index] !== right[index]) return left[index] > right[index] ? 1 : -1;
  }
  return 0;
}

export function newestRelease(releases, installedVersion) {
  let current = versionParts(installedVersion);
  if (!current) return null;
  let latest = null;
  for (const release of releases) {
    if (release.draft || release.prerelease) continue;
    const parts = versionParts(release.tag_name);
    if (!parts || compareVersions(parts, current) <= 0) continue;
    current = parts;
    latest = {
      tag: release.tag_name,
      version: parts.join("."),
      url: `https://github.com/${repository}/releases/tag/${release.tag_name}`,
    };
  }
  return latest;
}

function githubRequest(fetcher, url, timeout) {
  return fetcher(url, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "TT-Beamer update check" },
    signal: AbortSignal.timeout(timeout),
  });
}

function git(cwd, args, onProgress) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => {
      const line = chunk.toString();
      stderr = (stderr + line).slice(-4096);
      if (onProgress) {
        const match = [...line.matchAll(/Receiving objects:\s+(\d+)%/g)].at(-1);
        if (match) onProgress(Number(match[1]));
      }
    });
    child.on("error", reject);
    child.on("close", code => {
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr.trim() || `Git exited with code ${code}.`));
    });
  });
}

async function exists(file) {
  return (await lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
  })) ?? null;
}

async function readJson(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

async function writeJson(file, value) {
  const next = `${file}.tmp`;
  await writeFile(next, JSON.stringify(value));
  await rename(next, file);
}

async function installationMode(root, managed) {
  if (!managed) return { reason: "Open TT-Beamer with its start script to install the update." };
  if (!await exists(path.join(root, ".git"))) return { kind: "archive" };
  try {
    await git(root, ["rev-parse", "--show-toplevel"]);
    return { kind: "git" };
  } catch {
    return { reason: "Git is unavailable for this checkout." };
  }
}

function distributedFile(name) {
  const parts = name.split("/");
  if (!parts.every(part => part && part !== "." && part !== ".." && !/[\\:\0]/.test(part))) return false;
  if (parts.length === 1) return rootFiles.has(name);
  if (distributedDirs.has(parts[0])) {
    return !parts.some(part => part.startsWith(".")) && !name.startsWith("public/vendor/");
  }
  if (parts[0] !== "config") return false;
  if (parts.length === 2) return configFiles.has(parts[1]);
  return ["boards", "camera-model-adapters"].includes(parts[1]);
}

function userDataFile(name) {
  return name.startsWith("config/boards/") || name.startsWith("resources/") ||
    ["config/global-defaults.json", "config/output-camera.json", "config/asset-manifest.json"].includes(name);
}

async function archiveBase(fetcher, version) {
  // GitHub's tree supplies the original file hashes for ZIP installs. A local
  // board or media file that differs from its release copy belongs to the user.
  if (!versionParts(version)) return {};
  try {
    const response = await githubRequest(fetcher, `${githubApi}/git/trees/v${version}?recursive=1`, 6000);
    if (!response.ok) return {};
    const data = await response.json();
    return Object.fromEntries((data.tree ?? []).filter(entry => entry.type === "blob" && userDataFile(entry.path))
      .map(entry => [entry.path, entry.sha]));
  } catch {
    return {};
  }
}

async function stageArchive(fetcher, job, release, currentVersion, report) {
  const base = archiveBase(fetcher, currentVersion);
  const target = path.join(job, "release");
  await mkdir(target);
  const response = await githubRequest(fetcher, `${githubApi}/tarball/${release.tag}`, 30 * 60 * 1000);
  if (!response.ok || !response.body) throw new Error(`GitHub download failed (HTTP ${response.status}).`);
  const length = Number(response.headers.get("content-length")) || null;
  let received = 0;
  let lastReport = 0;
  await pipeline(Readable.fromWeb(response.body), new Transform({
    transform(chunk, _, done) {
      received += chunk.length;
      if (received > maxDownloadBytes) return done(new Error("The release archive exceeds the download limit."));
      if (Date.now() - lastReport > 250) {
        report({ received, total: length });
        lastReport = Date.now();
      }
      done(null, chunk);
    },
  }), extract({
    cwd: target, strip: 1, strict: true,
    filter(name, entry) {
      const relative = name.split("/").slice(1).join("/");
      return entry.type === "File" && distributedFile(relative);
    },
  }));
  report({ received, total: length ?? received });
  for (const file of requiredFiles) {
    if (!(await stat(path.join(target, file))).isFile()) throw new Error(`Release is missing ${file}.`);
  }
  const metadata = await readJson(path.join(target, "package.json"));
  if (metadata.name !== "tt-beamer" || metadata.version !== release.version) {
    throw new Error("The downloaded application version does not match the GitHub release.");
  }
  return { base: await base };
}

async function stageGit(root, release, report) {
  const ref = `refs/tags/${release.tag}`;
  await git(root, ["fetch", "--no-tags", "--no-recurse-submodules", "--progress", gitOrigin,
    `${ref}:${ref}`], percent => report({ percent }));
  const target = (await git(root, ["rev-parse", "FETCH_HEAD^{commit}"])).trim();
  const metadata = JSON.parse(await git(root, ["show", `${target}:package.json`]));
  if (metadata.name !== "tt-beamer" || metadata.version !== release.version) {
    throw new Error("The downloaded application version does not match the GitHub release.");
  }
  try {
    await git(root, ["merge-base", "--is-ancestor", "HEAD", target]);
  } catch {
    throw new Error("This checkout has commits outside the release history. Git left it unchanged.");
  }
  return { target };
}

export function createReleaseUpdater({ root, currentVersion, managed, restart, fetcher = globalThis.fetch }) {
  const bootId = randomUUID();
  const work = path.join(root, workDir);
  let mode;
  let state = { phase: "checking", release: null };
  let result = null;

  async function check() {
    // No installation files are touched unless the operator confirms the update.
    result = await readJson(path.join(work, "result.json")).catch(() => null);
    try {
      const releases = [];
      for (let page = 1; ; page++) {
        const reply = await githubRequest(fetcher, `${githubApi}/releases?per_page=100&page=${page}`, 6000);
        if (!reply.ok) throw new Error(`GitHub response ${reply.status}`);
        releases.push(...await reply.json());
        if (!reply.headers.get("link")?.includes('rel="next"')) break;
      }
      const release = newestRelease(releases, currentVersion);
      mode = release ? await installationMode(root, managed) : null;
      state = { phase: release ? "available" : "current", release };
    } catch {
      state = { phase: "offline", release: null };
    }
  }

  async function download(release) {
    let job;
    try {
      await mkdir(work, { recursive: true });
      job = await mkdtemp(path.join(work, "release-"));
      const report = progress => { state = { ...state, ...progress }; };
      const staged = mode.kind === "git" ? await stageGit(root, release, report)
        : await stageArchive(fetcher, job, release, currentVersion, report);
      await rm(path.join(work, "result.json"), { force: true });
      await writeJson(path.join(work, "pending.json"), {
        kind: mode.kind, version: release.version, job: path.basename(job), ...staged,
      });
      state = { ...state, phase: "restarting" };
      setTimeout(restart, 750);
    } catch (error) {
      if (job) await rm(job, { recursive: true, force: true }).catch(() => {});
      state = { phase: "failed", release, error: error.message };
    }
  }

  return {
    check,
    status(local) {
      return { ...state, currentVersion, bootId, result, canInstall: Boolean(local && mode?.kind),
        reason: !local ? "Open the dashboard on the TT-Beamer server to install." : mode?.reason };
    },
    start() {
      if (!mode?.kind || !["available", "failed"].includes(state.phase)) return false;
      const { release } = state;
      result = null;
      state = { phase: "downloading", release, received: 0, total: null };
      void download(release);
      return true;
    },
  };
}

export function isLocalUpdateRequest(req) {
  const { host, forwarded, "x-forwarded-for": forwardedFor, "x-forwarded-host": forwardedHost } = req.headers;
  if (forwarded || forwardedFor || forwardedHost) return false;
  const peer = req.socket.remoteAddress?.replace(/^::ffff:/i, "");
  const local = req.socket.localAddress?.replace(/^::ffff:/i, "");
  if (peer === "127.0.0.1" || peer === "::1") {
    return /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host ?? "");
  }
  return Boolean(peer && peer === local && (host === local || host === `${local}:${req.socket.localPort}`));
}

async function gitBlobHash(file, size) {
  const hash = createHash("sha1").update(`blob ${size}\0`);
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function filesIn(root, dir = "") {
  const files = [];
  for (const item of await readdir(path.join(root, dir), { withFileTypes: true })) {
    const name = dir ? `${dir}/${item.name}` : item.name;
    if (item.isDirectory()) files.push(...await filesIn(root, name));
    else if (item.isFile() && distributedFile(name)) files.push(name);
  }
  return files;
}

async function safeDestination(root, name) {
  let parent = root;
  for (const segment of name.split("/").slice(0, -1)) {
    parent = path.join(parent, segment);
    const previous = await exists(parent);
    if (!previous) await mkdir(parent);
    else if (!previous.isDirectory()) throw new Error(`Cannot update through ${segment}.`);
  }
  return path.join(root, name);
}

async function installArchive(root, job, base) {
  const incoming = path.join(job, "release");
  const backups = path.join(job, "backup");
  const changes = [];
  try {
    for (const name of await filesIn(incoming)) {
      const next = path.join(incoming, name);
      const target = await safeDestination(root, name);
      const previous = await exists(target);
      if (previous && !previous.isFile()) throw new Error(`Cannot replace ${name}.`);
      if (previous && userDataFile(name) &&
          (!base?.[name] || await gitBlobHash(target, previous.size) !== base[name])) continue;
      const fresh = await stat(next);
      if (previous?.size === fresh.size &&
          await gitBlobHash(target, previous.size) === await gitBlobHash(next, fresh.size)) continue;
      let backup;
      if (previous) {
        backup = path.join(backups, name);
        await mkdir(path.dirname(backup), { recursive: true });
        await rename(target, backup);
      }
      changes.push({ target, backup });
      await rename(next, target);
      if (process.platform !== "win32" && name === "start.sh") await chmod(target, fresh.mode | 0o100);
    }
  } catch (error) {
    for (const { target, backup } of changes.reverse()) {
      await rm(target, { force: true });
      if (backup) await rename(backup, target);
    }
    throw error;
  }
}

async function installGit(root, job, target) {
  if (!/^[\da-f]{40,64}$/.test(target)) throw new Error("Invalid Git release commit.");
  // Keep runtime-edited tracked board data even when the new tag also changes it.
  // Git retains unrelated changes and refuses to overwrite locally edited code.
  const unmerged = (await git(root, ["ls-files", "-u", "-z"])).length;
  if (unmerged) throw new Error("Resolve the current Git merge before updating.");
  const stagedPaths = (await git(root, ["diff", "--cached", "--name-only", "-z"])).split("\0");
  if (stagedPaths.includes("package.json")) throw new Error("Commit the staged package.json change before updating.");
  const dirty = (await git(root, ["diff", "--name-only", "-z", "HEAD"])).split("\0");
  const changedByRelease = new Set((await git(root, ["diff", "--name-only", "-z", "HEAD", target])).split("\0"));
  const retained = [];
  try {
    for (const name of dirty.filter(file => userDataFile(file) && changedByRelease.has(file))) {
      if (stagedPaths.includes(name)) throw new Error(`Commit the staged change to ${name} before updating.`);
      const file = path.join(root, name);
      const previous = await exists(file);
      if (previous && !previous.isFile()) throw new Error(`Cannot preserve ${name}.`);
      const backup = path.join(job, "backup", name);
      if (previous) {
        await mkdir(path.dirname(backup), { recursive: true });
        await copyFile(file, backup);
      }
      retained.push({ file, backup: previous ? backup : null });
      await git(root, ["restore", "--worktree", "--source=HEAD", "--", name]);
    }
    await git(root, ["merge", "--ff-only", "--no-edit", target]);
  } finally {
    for (const { file, backup } of retained) {
      if (backup) {
        await mkdir(path.dirname(file), { recursive: true });
        await copyFile(backup, file);
      } else {
        await rm(file, { force: true });
      }
    }
  }
}

export async function applyPendingRelease(root) {
  const work = path.join(root, workDir);
  const pendingFile = path.join(work, "pending.json");
  const pending = await readJson(pendingFile);
  if (!/^release-[a-zA-Z0-9]+$/.test(pending.job) || !versionParts(pending.version)) {
    throw new Error("Invalid staged release.");
  }
  const job = path.join(work, pending.job);
  try {
    if (pending.kind === "git") await installGit(root, job, pending.target);
    else if (pending.kind === "archive") await installArchive(root, job, pending.base);
    else throw new Error("Unsupported release installation.");
    await writeJson(path.join(work, "result.json"), { ok: true, version: pending.version });
  } catch (error) {
    await writeJson(path.join(work, "result.json"), { ok: false, version: pending.version, error: error.message });
    // Retain backups if a rollback itself could not finish.
    throw error;
  } finally {
    await rm(pendingFile, { force: true });
  }
  await rm(job, { recursive: true, force: true });
}
