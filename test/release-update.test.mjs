import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { create } from "tar";
import { applyPendingRelease, createReleaseUpdater, isLocalUpdateRequest, newestRelease } from "../src/server/release-update.mjs";

const next = { tag_name: "v2.1.0", draft: false, prerelease: false };
const metadata = version => JSON.stringify({ name: "tt-beamer", version });
const blob = value => createHash("sha1").update(`blob ${Buffer.byteLength(value)}\0`).update(value).digest("hex");

async function scratch(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ttb-update-test-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  return dir;
}

async function writeTree(root, entries) {
  await mkdir(root, { recursive: true });
  for (const [file, contents] of Object.entries(entries)) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, contents);
  }
}

async function waitForPhase(updater, phase) {
  for (let count = 0; count < 400; count++) {
    const status = updater.status(true);
    if (status.phase === phase) return status;
    if (status.phase === "failed") assert.fail(status.error);
    await sleep(20);
  }
  assert.fail(`Expected the update phase ${phase}`);
}

test("the release check compares stable version components and ignores drafts and previews", () => {
  const tags = ["v2.1.9", "2.1.10", "v2.1.11-beta.1", "release-9"].map(tag_name => ({ tag_name }));
  assert.equal(newestRelease([...tags, { tag_name: "v2.2.0", draft: true },
    { tag_name: "v9.0.0", prerelease: true }], "2.1.2").version, "2.1.10");
  assert.equal(newestRelease(tags, "2.1.10"), null);
});

test("offline startup does not alter installation state, and update requests are local", async t => {
  const root = await scratch(t);
  const updater = createReleaseUpdater({ root, managed: true, currentVersion: "2.0.0",
    restart: () => assert.fail("Unexpected restart"), fetcher: () => Promise.reject(new Error("offline")) });
  await updater.check();
  assert.equal(updater.status(true).phase, "offline");
  assert.equal(updater.start(), false);
  assert.equal(isLocalUpdateRequest({ socket: { remoteAddress: "127.0.0.1" }, headers: { host: "localhost:4173" } }), true);
  assert.equal(isLocalUpdateRequest({ socket: { remoteAddress: "192.168.0.2", localAddress: "192.168.0.2", localPort: 4173 },
    headers: { host: "192.168.0.2:4173" } }), true);
  assert.equal(isLocalUpdateRequest({ socket: { remoteAddress: "192.168.0.2" }, headers: { host: "localhost:4173" } }), false);
  assert.equal(isLocalUpdateRequest({ socket: { remoteAddress: "127.0.0.1" }, headers: { host: "rebind.example" } }), false);
  assert.equal(isLocalUpdateRequest({ socket: { remoteAddress: "127.0.0.1" },
    headers: { host: "localhost:4173", "x-forwarded-for": "192.168.0.2" } }), false);
});

async function archiveScenario(t, { fail = false } = {}) {
  const dir = await scratch(t);
  const root = path.join(dir, "installed");
  const source = path.join(dir, "bundle");
  const old = { "package.json": metadata("2.0.0"), "index.html": "old dashboard",
    "server.mjs": "old server", "config/boards/edit.json": "my hand edits", "config/boards/default.json": "old default",
    "config/runtime-active-grid.json": "local calibration", "resources/sounds/custom.mp3": "my replacement" };
  const incoming = {
    "package.json": metadata("2.1.0"), "package-lock.json": "{}", "server.mjs": "new server",
    "index.html": "new dashboard", "output.html": "output", "start.sh": "linux", "start.ps1": "windows",
    "config/boards/edit.json": "new printed board", "config/boards/default.json": "new default",
    "config/runtime-active-grid.json": "not for distribution", "resources/sounds/custom.mp3": "replace uploaded audio",
    "resources/sounds/new.mp3": "new release audio", "src/runtime.js": "release code",
    ".env": "not for distribution", ".planning/test.txt": "not for distribution",
  };
  await writeTree(root, old);
  if (fail) await mkdir(path.join(root, "src/runtime.js"), { recursive: true });
  await writeTree(source, incoming);
  const archive = path.join(dir, "release.tgz");
  await create({ cwd: source, prefix: "release-root", gzip: true, file: archive }, Object.keys(incoming));
  const compressed = await readFile(archive);
  let restarted = false;
  const updater = createReleaseUpdater({ root, managed: true, currentVersion: "2.0.0",
    restart: () => { restarted = true; },
    fetcher: async url => {
      if (url.includes("/releases?")) return Response.json([next]);
      if (url.includes("/git/trees/")) return Response.json({ tree: [
        { path: "config/boards/edit.json", type: "blob", sha: blob("original board") },
        { path: "config/boards/default.json", type: "blob", sha: blob("old default") },
        { path: "resources/sounds/custom.mp3", type: "blob", sha: blob("original sound") },
      ] });
      assert.match(url, /\/tarball\/v2\.1\.0$/);
      return new Response(compressed, { headers: { "content-length": String(compressed.length) } });
    },
  });
  await updater.check();
  assert.equal(updater.status(false).canInstall, false);
  assert.equal(updater.status(true).canInstall, true);
  assert.equal(await readFile(path.join(root, "index.html"), "utf8"), old["index.html"]);
  assert.equal(updater.start(), true);
  assert.equal(updater.start(), false);
  const staged = await waitForPhase(updater, "restarting");
  assert.equal(staged.received, compressed.length);
  for (let count = 0; !restarted && count < 120; count++) await sleep(20);
  assert.equal(restarted, true);
  return { root, old, incoming };
}

test("archive installation takes the verified release and retains local boards, calibration and assets", async t => {
  const { root, old, incoming } = await archiveScenario(t);
  await applyPendingRelease(root);
  for (const file of ["index.html", "server.mjs", "config/boards/default.json", "resources/sounds/new.mp3"]) {
    assert.equal(await readFile(path.join(root, file), "utf8"), incoming[file]);
  }
  for (const file of ["config/boards/edit.json", "config/runtime-active-grid.json", "resources/sounds/custom.mp3"]) {
    assert.equal(await readFile(path.join(root, file), "utf8"), old[file]);
  }
  await assert.rejects(readFile(path.join(root, ".env")), { code: "ENOENT" });
  await assert.rejects(readFile(path.join(root, ".planning/test.txt")), { code: "ENOENT" });
  assert.equal(JSON.parse(await readFile(path.join(root, ".ttb-update/result.json"))).version, "2.1.0");
});

test("an archive installation failure rolls back already replaced application files", async t => {
  const { root, old } = await archiveScenario(t, { fail: true });
  await assert.rejects(applyPendingRelease(root), /Cannot replace src\/runtime.js/);
  assert.equal(await readFile(path.join(root, "server.mjs"), "utf8"), old["server.mjs"]);
  assert.equal(await readFile(path.join(root, "index.html"), "utf8"), old["index.html"]);
  assert.equal(await readFile(path.join(root, "package.json"), "utf8"), old["package.json"]);
  assert.equal(JSON.parse(await readFile(path.join(root, ".ttb-update/result.json"))).ok, false);
});

test("Git installation fast-forwards the release branch while retaining edits to a tracked board", async t => {
  const dir = await scratch(t);
  const remote = path.join(dir, "remote");
  const root = path.join(dir, "app");
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  await writeTree(remote, { "package.json": metadata("2.0.0"), "config/boards/local.json": "old board", "server.mjs": "old server" });
  git(remote, "init", "-b", "master");
  git(remote, "config", "user.email", "test@example.org");
  git(remote, "config", "user.name", "Release test");
  git(remote, "add", ".");
  git(remote, "commit", "-m", "Initial release");
  git(dir, "clone", remote, root);
  await writeTree(remote, { "package.json": metadata("2.1.0"), "config/boards/local.json": "new board", "server.mjs": "new server" });
  git(remote, "commit", "-am", "New release");
  git(remote, "tag", "v2.1.0");
  git(root, "config", `url.${remote}.insteadOf`, "https://github.com/McFredward/TableTop-Beamer.git");
  await writeTree(root, { "config/boards/local.json": "my room outlines", "config/runtime-active-grid.json": "my grid" });
  const updater = createReleaseUpdater({ root, managed: true, currentVersion: "2.0.0",
    restart: () => {}, fetcher: async () => Response.json([next]) });
  git(root, "switch", "-c", "development");
  git(root, "-c", "user.email=test@example.org", "-c", "user.name=Release Test", "commit", "--allow-empty", "-m", "Development work");
  const developmentHead = git(root, "rev-parse", "HEAD");
  await updater.check();
  assert.equal(updater.start(), true);
  assert.match((await waitForPhase(updater, "failed")).error, /commits outside the release history/);
  assert.equal(git(root, "rev-parse", "HEAD"), developmentHead);
  git(root, "switch", "master");
  await updater.check();
  assert.equal(updater.start(), true);
  await waitForPhase(updater, "restarting");
  await applyPendingRelease(root);
  assert.equal(git(root, "branch", "--show-current"), "master");
  assert.equal(git(root, "rev-parse", "HEAD"), git(remote, "rev-parse", "HEAD"));
  assert.equal(git(root, "stash", "list"), "");
  assert.equal(await readFile(path.join(root, "config/boards/local.json"), "utf8"), "my room outlines");
  assert.equal(await readFile(path.join(root, "config/runtime-active-grid.json"), "utf8"), "my grid");
});

test("APP_VERSION in config.js and README badge stay in lockstep with package.json", async () => {
  const pkg = JSON.parse(await readFile("package.json", "utf8"));
  const cfgSrc = await readFile("src/app/lib/shared/config.js", "utf8");
  const readmeSrc = await readFile("README.md", "utf8");
  const cfgMatch = cfgSrc.match(/const APP_VERSION\s*=\s*"([^"]+)"/);
  assert.ok(cfgMatch, "APP_VERSION constant must exist in src/app/lib/shared/config.js");
  assert.equal(cfgMatch[1], pkg.version, "UI APP_VERSION must match package.json version");
  assert.ok(readmeSrc.includes(`version-${pkg.version}-`), "README version badge must match package.json version");
});
