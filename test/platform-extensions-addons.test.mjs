import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { create as createTar } from "tar";
import { createPlatformExtensionHost } from "../src/server/platform-extensions.mjs";
import {
  buildVirtualAddonBoard,
  createStaticAssetHandler,
  defineAddon,
  defineAddonBoard,
  isLocalRequest,
  validateAddonManifest,
} from "../src/server/addon-sdk.mjs";
import { validateAddonDirectory } from "../scripts/validate-addon.mjs";
import { loadExtensionCatalog, normalizeCatalogEntry } from "../src/server/extension-catalog.mjs";
import { createExtensionInstaller, INSTALLED_COMMIT_FILE } from "../src/server/extension-installer.mjs";
import { createPlatformRouteHandler } from "../src/server/platform-routes.mjs";
import { resolvePublicStaticFile } from "../src/server/static-file-security.mjs";

const COMMIT_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const COMMIT_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function createFakeRes() {
  const res = {
    statusCode: null,
    headers: {},
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    chunks: [],
    writeHead(code, headers = {}) {
      this.statusCode = code;
      this.headers = { ...this.headers, ...headers };
      this.headersSent = true;
      return this;
    },
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    write(chunk) {
      this.headersSent = true;
      this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    },
    end(chunk) {
      if (chunk !== undefined) this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      this.headersSent = true;
      this.writableEnded = true;
    },
    destroy() {
      this.destroyed = true;
    },
    bodyText() {
      return Buffer.concat(this.chunks).toString("utf8");
    },
  };
  return res;
}

function createFakeReq({ url = "/", method = "GET", body = "", headers = {} } = {}) {
  const req = new EventEmitter();
  req.url = url;
  req.method = method;
  req.headers = { host: "127.0.0.1:8787", ...headers };
  req.resumed = false;
  req.resume = () => { req.resumed = true; };
  req[Symbol.asyncIterator] = async function* () {
    if (body) yield Buffer.from(body, "utf8");
  };
  return req;
}

async function buildTarball(tmpDir, files, { topDir = "repo-commit", addSymlink = false } = {}) {
  const srcRoot = path.join(tmpDir, `src-${Math.random().toString(36).slice(2, 8)}`);
  const pkgRoot = path.join(srcRoot, topDir);
  await mkdir(pkgRoot, { recursive: true });
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(pkgRoot, relPath);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  }
  if (addSymlink) {
    await symlink("/etc/passwd", path.join(pkgRoot, "evil-link"));
  }
  const tarFile = path.join(tmpDir, `archive-${Math.random().toString(36).slice(2, 8)}.tar.gz`);
  await createTar({ gzip: true, file: tarFile, cwd: srcRoot }, [topDir]);
  return tarFile;
}

test("platform-extensions validates handleRequest, openPath, outputScript, and isolates errors", async () => {
  const host = createPlatformExtensionHost({ platformService: {}, getBoard: () => null });

  assert.throws(() => host.register({
    id: "bad-handler",
    handleAction: async () => ({}),
    handleRequest: "not-a-function",
  }), TypeError);

  const meta = host.register({
    id: "demo-ext",
    name: "Demo Ext",
    openPath: "/extensions/demo-ext/",
    outputScript: "/extensions/demo-ext/output.js",
    handleAction: async () => ({ ok: true }),
    handleRequest: async (req, res) => {
      assert.equal(req.url, "/extensions/demo-ext/api/echo?x=1");
      assert.equal(req.resumed, false, "request body must be unread");
      let raw = "";
      for await (const chunk of req) raw += chunk.toString("utf8");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ received: raw, url: req.url }));
    },
  });

  assert.equal(meta.openPath, "/extensions/demo-ext/");
  assert.equal(meta.outputScript, "/extensions/demo-ext/output.js");
  assert.equal(meta.hasHttpRoutes, true);
  assert.equal("handleRequest" in meta, false, "list/register must never expose handleRequest");

  const listed = host.list().find(e => e.id === "demo-ext");
  assert.ok(listed);
  assert.equal("handleRequest" in listed, false);
  assert.equal(listed.openPath, "/extensions/demo-ext/");
  assert.equal(listed.outputScript, "/extensions/demo-ext/output.js");

  // Invalid openPath / outputScript must be coerced to null
  const clamped = host.register({
    id: "other-ext",
    openPath: "/extensions/demo-ext/", // wrong id prefix
    outputScript: "/extensions/other-ext/../escape.js", // traversal
    handleAction: async () => ({}),
  });
  assert.equal(clamped.openPath, null);
  assert.equal(clamped.outputScript, null);

  // Valid dispatch preserves unread body and exact req.url
  const req1 = createFakeReq({ url: "/extensions/demo-ext/api/echo?x=1", method: "POST", body: '{"ping":1}' });
  const res1 = createFakeRes();
  await host.handleRequest(req1, res1, "/extensions/demo-ext/api/echo");
  assert.equal(res1.statusCode, 200);
  assert.deepEqual(JSON.parse(res1.bodyText()), { received: '{"ping":1}', url: "/extensions/demo-ext/api/echo?x=1" });

  // Unknown id -> 404
  const req404 = createFakeReq({ url: "/extensions/missing/page.html" });
  const res404 = createFakeRes();
  await host.handleRequest(req404, res404, "/extensions/missing/page.html");
  assert.equal(res404.statusCode, 404);
  assert.equal(req404.resumed, true);

  // Extension without handleRequest -> 404
  const reqNoHandler = createFakeReq({ url: "/extensions/other-ext/" });
  const resNoHandler = createFakeRes();
  await host.handleRequest(reqNoHandler, resNoHandler, "/extensions/other-ext");
  assert.equal(resNoHandler.statusCode, 404);

  // Throwing before headers -> 500
  host.register({
    id: "boom-before",
    handleAction: async () => ({}),
    handleRequest: async () => { throw new Error("kaboom"); },
  });
  const res500 = createFakeRes();
  await host.handleRequest(createFakeReq({ url: "/extensions/boom-before/" }), res500, "/extensions/boom-before");
  assert.equal(res500.statusCode, 500);

  // Throwing after headers -> destroy connection cleanly
  host.register({
    id: "boom-after",
    handleAction: async () => ({}),
    handleRequest: async (_req, res) => {
      res.writeHead(200);
      res.write("partial");
      throw new Error("mid-stream");
    },
  });
  const resDestroy = createFakeRes();
  await host.handleRequest(createFakeReq({ url: "/extensions/boom-after/" }), resDestroy, "/extensions/boom-after");
  assert.equal(resDestroy.destroyed, true);

  // Builtin cannot be unregistered; external calls dispose()
  let disposed = false;
  host.register({ id: "core-built", builtin: true, handleAction: async () => ({}) });
  host.register({
    id: "removable",
    handleAction: async () => ({}),
    dispose: async () => { disposed = true; },
  });
  assert.equal(await host.unregister("core-built"), false);
  assert.equal(host.has("core-built"), true);
  assert.equal(await host.unregister("removable"), true);
  assert.equal(disposed, true);
  assert.equal(host.has("removable"), false);
});

test("handleRequest awaits pending discoverDirectory before routing", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "ttb-ext-disc-"));
  try {
    const extDir = path.join(tmpDir, "slow-ext");
    await mkdir(extDir, { recursive: true });
    await writeFile(path.join(extDir, "index.mjs"), `
      export default {
        id: "slow-ext",
        name: "Slow Ext",
        openPath: "/extensions/slow-ext/",
        async handleAction() { return {}; },
        async handleRequest(_req, res) {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("discovered-ok");
        },
      };
    `, "utf8");

    const host = createPlatformExtensionHost({
      platformService: {},
      getBoard: () => null,
      extensionsDir: tmpDir,
    });
    // Start discovery without awaiting (mirrors server.mjs startup)
    void host.discoverDirectory();

    const res = createFakeRes();
    await host.handleRequest(createFakeReq({ url: "/extensions/slow-ext/" }), res, "/extensions/slow-ext");
    assert.equal(res.statusCode, 200);
    assert.equal(res.bodyText(), "discovered-ok");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("extension-catalog enforces commit format and restricts cloneUrl/archiveUrl to localOverride", async () => {
  const pub = normalizeCatalogEntry({
    id: "sample",
    repository: "user/repo",
    commit: COMMIT_A,
    cloneUrl: "git@github.com:user/private.git",
    archiveUrl: "file:///tmp/x.tar.gz",
  }, { localOverride: false });
  assert.ok(pub);
  assert.equal(pub.cloneUrl, undefined);
  assert.equal(pub.archiveUrl, undefined);

  const badCommit = normalizeCatalogEntry({
    id: "sample",
    repository: "user/repo",
    commit: "main",
  });
  assert.equal(badCommit, null);

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "ttb-cat-"));
  try {
    const localFile = path.join(tmpDir, "extensions.local.json");
    await writeFile(localFile, JSON.stringify({
      extensions: [{
        id: "private-demo",
        name: "Private Demo",
        repository: "owner/private-demo",
        commit: COMMIT_A,
        cloneUrl: "git@github.com:owner/private-demo.git",
      }],
    }), "utf8");
    const entries = loadExtensionCatalog({ rootDir: tmpDir, catalog: [], localCatalogPath: localFile });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].id, "private-demo");
    assert.equal(entries[0].localOverride, true);
    assert.equal(entries[0].cloneUrl, "git@github.com:owner/private-demo.git");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("extension-installer downloads, strips symlinks, coalesces clicks, updates preserving data, protects dev folders, and uninstalls", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "ttb-inst-"));
  const extRoot = path.join(tmpDir, "extensions");
  let downloads = 0;
  let tarV1 = "";
  let tarV2 = "";
  let tarBadId = "";
  let tarNoIndex = "";
  let server;

  try {
    tarV1 = await buildTarball(tmpDir, {
      "index.mjs": `
        export default {
          id: "sample-addon",
          name: "Sample Addon",
          version: "1.0.0",
          openPath: "/extensions/sample-addon/",
          outputScript: "/extensions/sample-addon/output.js",
          async handleAction() { return { v: 1 }; },
          async handleRequest(_req, res) {
            res.writeHead(200, { "Content-Type": "text/plain" });
            res.end("hello-v1");
          },
        };
      `,
      "page/output.js": "export const ready = true;\n",
    }, { addSymlink: true });

    tarV2 = await buildTarball(tmpDir, {
      "index.mjs": `
        export default {
          id: "sample-addon",
          name: "Sample Addon",
          version: "2.0.0",
          openPath: "/extensions/sample-addon/",
          async handleAction() { return { v: 2 }; },
        };
      `,
    });

    tarBadId = await buildTarball(tmpDir, {
      "index.mjs": `export default { id: "wrong-id", async handleAction() { return {}; } };`,
    });

    tarNoIndex = await buildTarball(tmpDir, {
      "README.md": "no index here\n",
    });

    const routes = {
      [`/sample/repo/tar.gz/${COMMIT_A}`]: () => tarV1,
      [`/sample/repo/tar.gz/${COMMIT_B}`]: () => tarV2,
      [`/bad/id/tar.gz/${COMMIT_A}`]: () => tarBadId,
      [`/bad/noindex/tar.gz/${COMMIT_A}`]: () => tarNoIndex,
    };

    server = createServer(async (req, res) => {
      downloads += 1;
      const getPath = routes[req.url];
      if (!getPath) {
        res.writeHead(404).end("not found");
        return;
      }
      const data = await readFile(getPath());
      await new Promise(r => setTimeout(r, 40));
      res.writeHead(200, { "Content-Type": "application/gzip", "Content-Length": data.length });
      res.end(data);
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;

    const host = createPlatformExtensionHost({
      platformService: {},
      getBoard: () => null,
      extensionsDir: extRoot,
    });

    let activeCommit = COMMIT_A;
    const localCatalogPath = path.join(tmpDir, "extensions.local.json");
    const writeCatalog = async () => {
      await writeFile(localCatalogPath, JSON.stringify({
        extensions: [
          {
            id: "sample-addon",
            name: "Sample Addon",
            repository: "sample/repo",
            commit: activeCommit,
            archiveUrl: `http://127.0.0.1:${port}/sample/repo/tar.gz/${activeCommit}`,
          },
          {
            id: "bad-id-addon",
            name: "Bad ID",
            repository: "bad/id",
            commit: COMMIT_A,
            archiveUrl: `http://127.0.0.1:${port}/bad/id/tar.gz/${COMMIT_A}`,
          },
          {
            id: "no-index-addon",
            name: "No Index",
            repository: "bad/noindex",
            commit: COMMIT_A,
            archiveUrl: `http://127.0.0.1:${port}/bad/noindex/tar.gz/${COMMIT_A}`,
          },
          {
            id: "missing-commit-addon",
            name: "Missing Commit",
            repository: "bad/missing",
            commit: COMMIT_A,
            archiveUrl: `http://127.0.0.1:${port}/does-not-exist`,
          },
        ],
      }), "utf8");
    };
    await writeCatalog();

    const installer = createExtensionInstaller({
      rootDir: tmpDir,
      extensionsDir: extRoot,
      extensionHost: host,
      catalog: [],
      localCatalogPath,
    });

    // 1. Concurrent clicks coalesce into ONE download & hot-load immediately
    const [r1, r2] = await Promise.all([installer.install("sample-addon"), installer.install("sample-addon")]);
    assert.equal(downloads, 1, "concurrent clicks must share one download");
    assert.equal(r1.installed, true);
    assert.equal(r1.restartRequired, false);
    assert.deepEqual(r1, r2);
    assert.equal(host.has("sample-addon"), true);

    // Symlink must have been stripped during extraction
    await assert.rejects(() => stat(path.join(extRoot, "sample-addon", "evil-link")));
    const marker = (await readFile(path.join(extRoot, "sample-addon", INSTALLED_COMMIT_FILE), "utf8")).trim();
    assert.equal(marker, COMMIT_A);

    // Hot-loaded route answers immediately without restart
    const liveRes = createFakeRes();
    await host.handleRequest(createFakeReq({ url: "/extensions/sample-addon/" }), liveRes, "/extensions/sample-addon");
    assert.equal(liveRes.statusCode, 200);
    assert.equal(liveRes.bodyText(), "hello-v1");

    // 2. Error cases leave ZERO leftovers in extensions/
    await assert.rejects(() => installer.install("bad-id-addon"), /expected 'bad-id-addon'/);
    await assert.rejects(() => installer.install("no-index-addon"), /valid index\.mjs/);
    await assert.rejects(() => installer.install("missing-commit-addon"), /HTTP 404/);
    const entriesAfterErrors = await readdir(extRoot);
    assert.deepEqual(entriesAfterErrors, ["sample-addon"], "failed installs must leave no temp or partial folders");

    // 3. Managed update swaps folder cleanly, sets restartRequired, and preserves extensions/<id>-data/
    const dataDir = path.join(extRoot, "sample-addon-data");
    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(dataDir, "user-settings.json"), '{"keep":true}', "utf8");

    activeCommit = COMMIT_B;
    await writeCatalog();
    const availBeforeUpdate = (await installer.getAvailable()).find(x => x.id === "sample-addon");
    assert.equal(availBeforeUpdate.update, true);
    assert.equal(availBeforeUpdate.managed, true);

    const upd = await installer.install("sample-addon");
    assert.equal(upd.updated, true);
    assert.equal(upd.restartRequired, true);
    const updatedMarker = (await readFile(path.join(extRoot, "sample-addon", INSTALLED_COMMIT_FILE), "utf8")).trim();
    assert.equal(updatedMarker, COMMIT_B);
    assert.equal(await readFile(path.join(dataDir, "user-settings.json"), "utf8"), '{"keep":true}');

    // 4. Uninstall removes managed folder, unregisters from host, and preserves -data/
    const rem = await installer.uninstall("sample-addon");
    assert.equal(rem.removed, true);
    assert.equal(host.has("sample-addon"), false);
    await assert.rejects(() => stat(path.join(extRoot, "sample-addon")));
    assert.equal(await readFile(path.join(dataDir, "user-settings.json"), "utf8"), '{"keep":true}');

    // 5. Developer folder (no .installed-commit) is protected from install & uninstall (409)
    const devDir = path.join(extRoot, "sample-addon");
    await mkdir(devDir, { recursive: true });
    await writeFile(path.join(devDir, "index.mjs"), `export default { id: "sample-addon", async handleAction() { return {}; } };`, "utf8");
    const availDev = (await installer.getAvailable()).find(x => x.id === "sample-addon");
    assert.equal(availDev.developerFolder, true);
    assert.equal(availDev.managed, false);
    await assert.rejects(() => installer.install("sample-addon"), err => err.statusCode === 409);
    await assert.rejects(() => installer.uninstall("sample-addon"), err => err.statusCode === 409);
  } finally {
    await new Promise(resolve => server?.close(resolve) ?? resolve());
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("security: static allowlist blocks extensions.local.json & extensions/, and install route requires local same-origin", async () => {
  const rootDir = process.cwd();
  assert.equal(resolvePublicStaticFile("/config/extensions.local.json", "/config/extensions.local.json", { rootDir }), null);
  assert.equal(resolvePublicStaticFile("/config/ai-credentials.local.json", "/config/ai-credentials.local.json", { rootDir }), null);
  assert.equal(resolvePublicStaticFile("/extensions/card-table/index.mjs", "/extensions/card-table/index.mjs", { rootDir }), null);
  assert.equal(resolvePublicStaticFile("/extensions/card-table-data/card-net/card-net.onnx", "/extensions/card-table-data/card-net/card-net.onnx", { rootDir }), null);

  const host = createPlatformExtensionHost({ platformService: {}, getBoard: () => null });
  let isLocal = false;
  const routeHandler = createPlatformRouteHandler({
    platformService: {},
    extensionHost: host,
    extensionInstaller: {
      getAvailable: async () => [],
      install: async () => { throw new Error("should not run"); },
      uninstall: async () => { throw new Error("should not run"); },
    },
    isLocalControlRequest: () => isLocal,
    getActiveBoardId: () => "default",
    getBoard: () => null,
    saveNewBoard: async () => {},
    persistBoardFull: async () => {},
    parseJsonBody: async () => ({}),
    sendJson: (res, code, data) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    },
  });

  // Remote client gets 403 on install
  const resRemote = createFakeRes();
  await routeHandler(
    createFakeReq({ url: "/api/platform/extensions/card-table/install", method: "POST", headers: { origin: "http://127.0.0.1:8787" } }),
    resRemote,
    "/api/platform/extensions/card-table/install",
    new URLSearchParams(),
  );
  assert.equal(resRemote.statusCode, 403);

  // Local client with cross-origin gets 403
  isLocal = true;
  const resCrossOrigin = createFakeRes();
  await routeHandler(
    createFakeReq({ url: "/api/platform/extensions/card-table/install", method: "POST", headers: { origin: "http://evil.example" } }),
    resCrossOrigin,
    "/api/platform/extensions/card-table/install",
    new URLSearchParams(),
  );
  assert.equal(resCrossOrigin.statusCode, 403);

  // GET /api/platform/extensions returns localClient flag
  const resGet = createFakeRes();
  await routeHandler(
    createFakeReq({ url: "/api/platform/extensions", method: "GET" }),
    resGet,
    "/api/platform/extensions",
    new URLSearchParams(),
  );
  assert.equal(resGet.statusCode, 200);
  const body = JSON.parse(resGet.bodyText());
  assert.equal(body.ok, true);
  assert.equal(body.localClient, true);
  assert.deepEqual(body.available, []);
});

test("addon-sdk validates manifests, builds virtual boards, serves safe static assets, and rejects unscoped CSS", async () => {
  const manifest = defineAddon({
    id: "mtg-companion",
    name: "MTG Companion",
    description: "Board-integrated card game add-on",
    board: {
      id: "mtg-companion",
      name: "MTG Companion",
      subtitle: "Card game",
      aspectRatio: [16, 9],
      disabledSettingsTabs: ["rooms", "areas", "objects", "animations"],
    },
    dashboardModule: "/extensions/mtg-companion/addon-client.js",
    outputModule: "/extensions/mtg-companion/output.js",
    handleAction: async () => ({ ok: true }),
  });

  const check = validateAddonManifest(manifest);
  assert.equal(check.ok, true);
  assert.equal(manifest.board.id, "mtg-companion");
  assert.deepEqual(manifest.board.disabledSettingsTabs, ["rooms", "areas", "objects", "animations"]);

  // Virtual board synthesized cleanly in memory
  const vboard = buildVirtualAddonBoard(manifest);
  assert.equal(vboard.boardId, "mtg-companion");
  assert.equal(vboard.metadata.addonId, "mtg-companion");
  assert.equal(vboard.metadata.exportable, false);
  assert.equal(vboard.metadata.deletable, false);
  assert.equal(vboard.platform.gameCategory, "addon");
  assert.equal(vboard.platform.addon.dashboardModule, "/extensions/mtg-companion/addon-client.js");

  // Extension host exposes virtual boards cleanly
  const host = createPlatformExtensionHost({ platformService: {}, getBoard: () => null });
  host.register(manifest);
  assert.equal(host.getExtensionBoards().length, 1);
  assert.equal(host.getExtensionBoard("mtg-companion")?.boardId, "mtg-companion");
  assert.equal(host.getExtensionBoard("unknown"), null);

  // isLocalRequest blocks proxied and remote addresses
  assert.equal(isLocalRequest({ socket: { remoteAddress: "127.0.0.1" }, headers: {} }), true);
  assert.equal(isLocalRequest({ socket: { remoteAddress: "127.0.0.1" }, headers: { "x-forwarded-for": "10.0.0.5" } }), false);
  assert.equal(isLocalRequest({ socket: { remoteAddress: "192.168.0.12" }, headers: {} }), false);

  // createStaticAssetHandler serves allowed files and rejects traversal / server files
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "ttb-sdk-val-"));
  try {
    const pageDir = path.join(tmpDir, "page");
    await mkdir(pageDir, { recursive: true });
    await writeFile(path.join(pageDir, "addon-client.js"), "export function mount() {}\n", "utf8");
    await writeFile(path.join(pageDir, "addon-bad.css"), "body { background: red; }\n.panel { color: blue; }\n", "utf8");
    await writeFile(path.join(tmpDir, "index.mjs"), `
      export default {
        id: "sdk-test",
        name: "SDK Test",
        board: { id: "sdk-test", name: "SDK Test" },
        dashboardModule: "/extensions/sdk-test/addon-client.js",
        async handleAction() { return {}; },
      };
    `, "utf8");

    const handler = createStaticAssetHandler({
      baseUrl: "/extensions/sdk-test/",
      rootDir: pageDir,
    });
    const okRes = createFakeRes();
    await handler(createFakeReq({ url: "/extensions/sdk-test/addon-client.js" }), okRes);
    assert.equal(okRes.statusCode, 200);

    const blockedRes = createFakeRes();
    await handler(createFakeReq({ url: "/extensions/sdk-test/../index.mjs" }), blockedRes);
    assert.equal(blockedRes.statusCode, 404);

    // Validator MUST reject unscoped `body` and `.panel` CSS!
    const badResult = await validateAddonDirectory(tmpDir);
    assert.equal(badResult.ok, false);
    assert.ok(badResult.errors.some(e => e.includes("Unscoped `body`")));
    assert.ok(badResult.errors.some(e => e.includes("Unscoped `.panel`")));

    // Fix CSS to scoped selector -> validator passes cleanly
    await writeFile(path.join(pageDir, "addon-bad.css"), ".ttb-addon-sdk-test .box { color: var(--c-text); }\n", "utf8");
    const goodResult = await validateAddonDirectory(tmpDir);
    assert.equal(goodResult.ok, true, goodResult.errors.join("; "));

    // Validator MUST reject direct getUserMedia({ video }) in dashboardModule!
    await writeFile(path.join(pageDir, "addon-client.js"), "export function mount() { navigator.mediaDevices.getUserMedia({ video: true }); }\n", "utf8");
    const gumResult = await validateAddonDirectory(tmpDir);
    assert.equal(gumResult.ok, false);
    assert.ok(gumResult.errors.some(e => e.includes("getUserMedia({ video })")));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
