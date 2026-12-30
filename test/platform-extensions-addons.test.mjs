import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import vm from "node:vm";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { create as createTar } from "tar";
import { createPlatformExtensionHost } from "../src/server/platform-extensions.mjs";
import {
  ADDON_SDK_VERSION,
  buildVirtualAddonBoard,
  buildVirtualAddonBoards,
  createAddonStorage,
  createSseHub,
  createStaticAssetHandler,
  defineAddon,
  defineAddonBoard,
  isLocalRequest,
  readJsonBody,
  readRawBody,
  sendJson,
  validateAddonManifest,
} from "../src/server/addon-sdk.mjs";
import { createBuiltinAddonsRegistry, readBuiltinBoardPackageSync } from "../src/server/builtin-addons.mjs";
import { defaultCodecForBoard, resolveEffectiveCodec } from "../src/server/ssr-server-rendering-config.mjs";
import { createAddonClientContext, ensureAddonCanvasRegistry } from "../src/app/lib/addon-sdk.js";
import { createGenericAiTtsService } from "../src/server/platform-extensions.mjs";
import { createPlatformService } from "../src/server/platform-service.mjs";
import { createXenoAiProviders } from "../src/server/xeno-ai-providers.mjs";
import { shouldUseTableCalibration } from "../src/app/runtime/calibration/table-calibration.js";
import { validateAddonDirectory } from "../scripts/validate-addon.mjs";
import { EXTENSION_CATALOG, loadExtensionCatalog, normalizeCatalogEntry, parseGithubAddonSource, readDisabledDeveloperAddonIds } from "../src/server/extension-catalog.mjs";
import {
  ADDON_STORE_CATEGORIES,
  ADDON_STORE_SORT_OPTIONS,
  filterAndSortAddons,
  loadAddonFavorites,
  saveAddonFavorites,
} from "../src/app/runtime/ui/addon-store-modal.js";
import { compareAddonVersions, createExtensionInstaller, INSTALLED_COMMIT_FILE, swapDirectorySafely } from "../src/server/extension-installer.mjs";
import { downloadVisionCheckpoint } from "../src/server/managed-vision.mjs";
import { registerCameraModelPresets, unregisterCameraModelPresets } from "../src/server/camera-vision.mjs";
import { BOARD_PACKAGE_SCHEMA, createBoardPackageAddonAdapter } from "../src/server/board-package-addon.mjs";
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
      "index.mjs": `export default { id: "wrong-id", version: "1.0.0", async handleAction() { return {}; } };`,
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
  assert.equal(resolvePublicStaticFile("/extensions/sample-addon/index.mjs", "/extensions/sample-addon/index.mjs", { rootDir }), null);
  assert.equal(resolvePublicStaticFile("/extensions/sample-addon-data/models/weights.onnx", "/extensions/sample-addon-data/models/weights.onnx", { rootDir }), null);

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
    createFakeReq({ url: "/api/platform/extensions/sample-addon/install", method: "POST", headers: { origin: "http://127.0.0.1:8787" } }),
    resRemote,
    "/api/platform/extensions/sample-addon/install",
    new URLSearchParams(),
  );
  assert.equal(resRemote.statusCode, 403);

  // Local client with cross-origin gets 403
  isLocal = true;
  const resCrossOrigin = createFakeRes();
  await routeHandler(
    createFakeReq({ url: "/api/platform/extensions/sample-addon/install", method: "POST", headers: { origin: "http://evil.example" } }),
    resCrossOrigin,
    "/api/platform/extensions/sample-addon/install",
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
    version: "1.0.0",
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
        version: "1.2.3",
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

test("addon-sdk supports settings.ai & settings.aiModules contributions, full-table calibration mode, and virtual board calibration persistence", async () => {
  // Reject duplicate IDs within settings.aiModules and invalid module route
  const badDuplicate = validateAddonManifest({
    id: "card-demo",
    name: "Card Demo",
    version: "1.0.0",
    handleAction: async () => ({}),
    settings: {
      aiModules: [
        { id: "dup-ai", module: "/extensions/card-demo/ai-a.js" },
        { id: "dup-ai", module: "/extensions/card-demo/ai-b.js" },
      ],
    },
  });
  assert.equal(badDuplicate.ok, false);
  assert.ok(badDuplicate.errors.some(e => e.includes("Duplicate")));

  // Multi-tab settings.aiModules + aiGroup
  const multiManifest = defineAddon({
    id: "multi-demo",
    name: "Multi Demo",
    version: "1.0.0",
    handleAction: async () => ({ ok: true }),
    settings: {
      aiGroup: { id: "multi-group", label: "Multi Demo AI" },
      aiModules: [
        { id: "alpha", title: "Alpha AI", scopeKind: "cloud", module: "/extensions/multi-demo/a.js" },
        { id: "beta", title: "Beta GPU", scopeKind: "gpu", module: "/extensions/multi-demo/b.js" },
      ],
    },
  });
  assert.equal(multiManifest.settings?.aiGroup?.id, "multi-group");
  assert.equal(multiManifest.settings?.aiModules?.length, 2);
  assert.equal(multiManifest.settings?.ai?.id, "alpha");

  // Valid full-table board + settings.ai manifest
  const manifest = defineAddon({
    id: "card-demo",
    name: "Card Demo",
    version: "1.0.0",
    board: { id: "card-demo", name: "Card Demo", calibrationMode: "table" },
    settings: {
      ai: {
        id: "card-demo-ai",
        title: "Card Demo AI",
        subtitle: "Card lookup & voice rules",
        scopeKind: "cloud",
        module: "/extensions/card-demo/addon-ai-settings.js",
      },
    },
    dashboardModule: "/extensions/card-demo/addon-client.js",
    handleAction: async () => ({ ok: true }),
  });
  assert.equal(manifest.board.calibrationMode, "table");
  assert.equal(manifest.settings?.ai?.id, "card-demo-ai");
  assert.equal(manifest.settings?.ai?.scopeLabel, "Cloud");
  assert.equal(manifest.settings?.ai?.usesSharedModelAccess, true);

  // Virtual add-on board uses full-table calibration (just like Wargame / RPG!)
  const vboard = buildVirtualAddonBoard(manifest);
  assert.equal(vboard.platform.surface?.backgroundMode, "blank");
  assert.equal(shouldUseTableCalibration(vboard), true);

  // Printed-board add-on can opt out via calibrationMode: "board"
  const printedBoard = buildVirtualAddonBoard(defineAddon({
    id: "printed-demo",
    name: "Printed Demo",
    version: "1.0.0",
    board: { id: "printed-demo", name: "Printed Demo", calibrationMode: "board" },
    dashboardModule: "/extensions/printed-demo/addon-client.js",
    handleAction: async () => ({ ok: true }),
  }));
  assert.equal(shouldUseTableCalibration(printedBoard), false);

  // Virtual add-on board table calibration persists across restarts in runtime-platform-state.json
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "ttb-addon-cal-"));
  try {
    const stateFile = path.join(tmpDir, "runtime-platform-state.json");
    const svc1 = createPlatformService({
      stateFile,
      getBoard: (id) => (id === "card-demo" ? vboard : null),
      persistBoardPlatform: async () => false, // virtual board has no config/boards/*.json
      publishUpdate: () => {},
    });
    const updated = await svc1.updateConfig("card-demo", {
      physicalSize: { width: 48, height: 32, unit: "in" },
      surface: {
        backgroundMode: "camera-snapshot",
        snapshotSrc: "/config/boards/assets/card-demo-table.jpg",
        tableShape: { fitMode: "table-shape", detectedKind: "rectangle", aspectRatio: 1.5, contour: [[0, 0], [1, 0], [1, 1], [0, 1]] },
      },
    });
    assert.equal(updated.config.physicalSize.width, 48);
    assert.equal(updated.config.surface.tableShape.detectedKind, "rectangle");
    assert.equal(updated.config.addon?.id, "card-demo");
    await new Promise(r => setTimeout(r, 80));

    // Reload fresh PlatformService from stateFile -> calibration persists!
    const svc2 = createPlatformService({
      stateFile,
      getBoard: (id) => (id === "card-demo" ? vboard : null),
      persistBoardPlatform: async () => false,
      publishUpdate: () => {},
    });
    const reloaded = svc2.getSnapshot("card-demo");
    assert.equal(reloaded.config.physicalSize.width, 48);
    assert.equal(reloaded.config.surface.snapshotSrc, "/config/boards/assets/card-demo-table.jpg");
    assert.equal(reloaded.config.surface.tableShape.aspectRatio, 1.5);
    assert.equal(reloaded.config.addon?.id, "card-demo");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("shared multi-provider hostApi.ai executes generic prompts across API keys and subscription CLIs with masked status", async () => {
  const apiKeys = {
    "anthropic-api": "sk-ant-secret-1234567890",
    "openai-api": "sk-openai-secret-1234567890",
    "google-api": "AIza-google-secret-1234567890",
  };
  let activeProvider = "anthropic-api";
  const fakeCreds = {
    getActiveProvider: () => activeProvider,
    getModel: (p = activeProvider) => (p === "anthropic-api" ? "claude-sonnet-4-6" : p === "openai-api" ? "gpt-5.2" : p === "google-api" ? "gemini-2.5-pro" : ""),
    getEffort: () => "low",
    resolveApiKey: (p) => ({ key: apiKeys[p] || "", source: "local" }),
    getVerification: () => ({ ok: true }),
  };

  const fetchCalls = [];
  const fakeFetch = async (url, init) => {
    fetchCalls.push({ url, body: JSON.parse(init.body) });
    if (url.includes("api.anthropic.com")) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            content: [{ type: "tool_use", name: "submit_structured_response", input: { ok: true, card: "Lightning Bolt" } }],
            usage: { input_tokens: 110, output_tokens: 24 },
          };
        },
      };
    }
    if (url.includes("api.openai.com")) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            output_text: '{"ok":true,"card":"Sol Ring"}',
            usage: { input_tokens: 80, output_tokens: 18 },
          };
        },
      };
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          candidates: [{ content: { parts: [{ text: "2" }] } }],
          usageMetadata: { promptTokenCount: 55, candidatesTokenCount: 3 },
        };
      },
    };
  };

  const providers = createXenoAiProviders({
    credentialsStore: fakeCreds,
    fetchFn: fakeFetch,
    disableCliAutoDetect: true,
  });
  const aiTts = createGenericAiTtsService({ providers, credentialsStore: fakeCreds });
  const host = createPlatformExtensionHost({ platformService: {}, aiTtsService: aiTts, getBoard: () => null });

  const schema = {
    type: "object",
    properties: { ok: { type: "boolean" }, card: { type: "string" } },
    required: ["ok", "card"],
    additionalProperties: false,
  };

  // 1. Anthropic API (fast tier -> claude-haiku-4-5 + image + schema)
  const r1 = await aiTts.promptAi({
    systemPrompt: "Read card.",
    userPrompt: "Which card?",
    images: [{ base64: Buffer.from("img").toString("base64"), mimeType: "image/jpeg" }],
    schema,
    modelTier: "fast",
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.providerId, "anthropic-api");
  assert.equal(r1.model, "claude-haiku-4-5");
  assert.equal(r1.json.card, "Lightning Bolt");
  assert.equal(r1.usage.tokensIn, 110);

  // 2. OpenAI API (fast tier -> gpt-4.1-mini + schema)
  activeProvider = "openai-api";
  const r2 = await aiTts.promptAi({ systemPrompt: "Read.", userPrompt: "Card?", schema, modelTier: "fast" });
  assert.equal(r2.ok, true);
  assert.equal(r2.providerId, "openai-api");
  assert.equal(r2.model, "gpt-4.1-mini");
  assert.equal(r2.json.card, "Sol Ring");

  // 3. Google Gemini API (plain text mode -> no schema)
  activeProvider = "google-api";
  const r3 = await aiTts.promptAi({ systemPrompt: "Pick number.", userPrompt: "1. Lose 2 life", responseFormat: "text", modelTier: "fast" });
  assert.equal(r3.ok, true);
  assert.equal(r3.providerId, "google-api");
  assert.equal(r3.model, "gemini-2.5-flash");
  assert.equal(r3.text, "2");
  assert.equal(r3.json, null);

  // 4. GET /api/platform/ai/provider-status returns safe masked status with zero leaked API keys!
  const routeHandler = createPlatformRouteHandler({
    platformService: { getSnapshot: () => null },
    extensionHost: host,
    isLocalControlRequest: () => true,
    getActiveBoardId: () => "default",
    getBoard: () => null,
    parseJsonBody: async () => ({}),
    sendJson: (res, code, data) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    },
  });
  const statusRes = createFakeRes();
  await routeHandler(
    createFakeReq({ url: "/api/platform/ai/provider-status", method: "GET" }),
    statusRes,
    "/api/platform/ai/provider-status",
    new URLSearchParams(),
  );
  assert.equal(statusRes.statusCode, 200);
  const rawBody = statusRes.bodyText();
  assert.equal(rawBody.includes("AIza-google-secret"), false, "provider-status must NEVER leak API keys");
  const statusJson = JSON.parse(rawBody);
  assert.equal(statusJson.status.providerId, "google-api");
  assert.equal(statusJson.status.providerLabel, "Google Gemini API");
});

test("extension-catalog handles Windows UTF-8 BOM in extensions.local.json and restart route gates on local + launcher", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "ttb-bom-cat-"));
  try {
    const localFile = path.join(tmpDir, "extensions.local.json");
    // Prefix with UTF-8 BOM (EF BB BF) as written by Windows PowerShell Set-Content -Encoding UTF8
    await writeFile(localFile, `\uFEFF${JSON.stringify({
      extensions: [{
        id: "bom-addon",
        name: "BOM Addon",
        repository: "owner/bom-addon",
        commit: COMMIT_A,
      }],
    })}`, "utf8");
    const loaded = loadExtensionCatalog({ catalog: [], localCatalogPath: localFile });
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].id, "bom-addon");
    assert.equal(loaded[0].commit, COMMIT_A);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }

  const host = createPlatformExtensionHost({ platformService: {}, getBoard: () => null });
  let restarted = false;
  let managed = false;
  let local = true;
  const routeHandler = createPlatformRouteHandler({
    platformService: { getSnapshot: () => null },
    extensionHost: host,
    isLocalControlRequest: () => local,
    serverBootId: "boot-test-1",
    canRestartServer: () => managed,
    restartServer: () => { restarted = true; },
    getActiveBoardId: () => "default",
    getBoard: () => null,
    parseJsonBody: async () => ({}),
    sendJson: (res, code, data) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    },
  });

  // Unmanaged server -> canRestart false, POST /restart -> 409
  const get1 = createFakeRes();
  await routeHandler(createFakeReq({ url: "/api/platform/extensions", method: "GET" }), get1, "/api/platform/extensions", new URLSearchParams());
  assert.equal(JSON.parse(get1.bodyText()).canRestart, false);
  assert.equal(JSON.parse(get1.bodyText()).bootId, "boot-test-1");

  const r409 = createFakeRes();
  await routeHandler(createFakeReq({ url: "/api/platform/extensions/restart", method: "POST", headers: { origin: "http://127.0.0.1:8787" } }), r409, "/api/platform/extensions/restart", new URLSearchParams());
  assert.equal(r409.statusCode, 409);
  assert.equal(restarted, false);

  // Remote client -> 403 even when managed
  managed = true;
  local = false;
  const r403 = createFakeRes();
  await routeHandler(createFakeReq({ url: "/api/platform/extensions/restart", method: "POST", headers: { origin: "http://127.0.0.1:8787" } }), r403, "/api/platform/extensions/restart", new URLSearchParams());
  assert.equal(r403.statusCode, 403);
  assert.equal(restarted, false);

  // Local + managed -> canRestart true, POST /restart -> 202 and calls restartServer()
  local = true;
  const get2 = createFakeRes();
  await routeHandler(createFakeReq({ url: "/api/platform/extensions", method: "GET" }), get2, "/api/platform/extensions", new URLSearchParams());
  assert.equal(JSON.parse(get2.bodyText()).canRestart, true);

  const r202 = createFakeRes();
  await routeHandler(createFakeReq({ url: "/api/platform/extensions/restart", method: "POST", headers: { origin: "http://127.0.0.1:8787" } }), r202, "/api/platform/extensions/restart", new URLSearchParams());
  assert.equal(r202.statusCode, 202);
  assert.equal(restarted, true);
});

test("addon-sdk normalizes live-camera board mode and platform stream-settings GET/PUT routes stay in sync", async () => {
  // Default camera stays highres 2 fps for classic board add-ons
  const classic = defineAddon({
    id: "classic-cam",
    name: "Classic Cam",
    version: "1.0.0",
    board: { id: "classic-cam", name: "Classic Cam" },
    dashboardModule: "/extensions/classic-cam/client.js",
    handleAction: async () => ({ ok: true }),
  });
  assert.deepEqual(classic.board.camera, { mode: "highres", highRes: true, fps: 2, liveFpsControl: false });

  // Live-camera add-on normalizes to 10 fps smooth stream with unified liveFpsControl
  const live = defineAddon({
    id: "live-cam",
    name: "Live Cam",
    version: "1.0.0",
    board: { id: "live-cam", name: "Live Cam", camera: { mode: "live" } },
    dashboardModule: "/extensions/live-cam/client.js",
    handleAction: async () => ({ ok: true }),
  });
  assert.deepEqual(live.board.camera, { mode: "live", highRes: false, fps: 10, liveFpsControl: true });

  // Explicit fps 2 in live mode sets highRes true while preserving liveFpsControl
  const live4k = defineAddon({
    id: "live-4k",
    name: "Live 4K",
    version: "1.0.0",
    board: { id: "live-4k", name: "Live 4K", camera: { mode: "live", fps: 2 } },
    dashboardModule: "/extensions/live-4k/client.js",
    handleAction: async () => ({ ok: true }),
  });
  assert.deepEqual(live4k.board.camera, { mode: "live", highRes: true, fps: 2, liveFpsControl: true });

  // GET & PUT /api/platform/camera/stream-settings work symmetrically
  let curFps = 10;
  let highRes = false;
  const routeHandler = createPlatformRouteHandler({
    platformService: { getSnapshot: () => null },
    getActiveBoardId: () => "live-cam",
    getBoard: () => buildVirtualAddonBoard(live),
    getCameraStreamSettings: () => ({ targetFps: curFps, streamFps: curFps, highResMode: highRes }),
    setCameraStreamSettings: ({ fps }) => {
      curFps = Math.max(1, Math.min(30, Math.round(Number(fps) || 10)));
      highRes = curFps <= 2;
      return { targetFps: curFps, highResMode: highRes };
    },
    parseJsonBody: async (req) => JSON.parse(req._body || "{}"),
    sendJson: (res, code, data) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    },
  });

  const get1 = createFakeRes();
  await routeHandler(
    createFakeReq({ url: "/api/platform/camera/stream-settings", method: "GET" }),
    get1,
    "/api/platform/camera/stream-settings",
    new URLSearchParams(),
  );
  assert.equal(get1.statusCode, 200);
  assert.deepEqual(JSON.parse(get1.bodyText()), { ok: true, targetFps: 10, streamFps: 10, highResMode: false });

  const putReq = createFakeReq({ url: "/api/platform/camera/stream-settings", method: "PUT" });
  putReq._body = JSON.stringify({ fps: 2 });
  const put1 = createFakeRes();
  await routeHandler(putReq, put1, "/api/platform/camera/stream-settings", new URLSearchParams());
  assert.equal(put1.statusCode, 200);
  assert.equal(JSON.parse(put1.bodyText()).targetFps, 2);
  assert.equal(JSON.parse(put1.bodyText()).highResMode, true);

  const putReq2 = createFakeReq({ url: "/api/platform/camera/stream-settings", method: "PUT" });
  putReq2._body = JSON.stringify({ fps: 15 });
  const put2 = createFakeRes();
  await routeHandler(putReq2, put2, "/api/platform/camera/stream-settings", new URLSearchParams());
  assert.equal(put2.statusCode, 200);
  assert.equal(JSON.parse(put2.bodyText()).targetFps, 15);
  assert.equal(JSON.parse(put2.bodyText()).highResMode, false);
});

test("custom GitHub URL add-ons persist locally only, support refresh/forget, and official catalog lists the 3 McFredward add-ons", async () => {
  // Official curated catalog lists the 3 extracted McFredward add-ons (tracking `main` dynamically)
  const officialIds = EXTENSION_CATALOG.map(e => e.id).sort();
  assert.deepEqual(officialIds, ["frostpunk", "nemesis", "wargame"]);
  for (const entry of EXTENSION_CATALOG) {
    assert.equal(entry.author, "McFredward");
    assert.match(entry.version, /^\d+\.\d+\.\d+/);
    assert.ok(/^McFredward\/tt-beamer-addon-/.test(entry.repository), `Unexpected repo: ${entry.repository}`);
  }

  // URL parser coverage
  assert.deepEqual(parseGithubAddonSource("https://github.com/acme/dice-roller").repository, "acme/dice-roller");
  const fromTree = parseGithubAddonSource("https://github.com/acme/dice-roller/tree/feat/sdk-v1");
  assert.equal(fromTree.repository, "acme/dice-roller");
  assert.equal(fromTree.ref, "feat/sdk-v1");
  const fromSsh = parseGithubAddonSource("git@github.com:acme/dice-roller.git", "main");
  assert.equal(fromSsh.repository, "acme/dice-roller");
  assert.equal(fromSsh.ref, "main");
  assert.equal(fromSsh.preferSsh, true);
  assert.throws(() => parseGithubAddonSource("https://evil.example.com/acme/dice-roller"), /github\.com/i);
  assert.throws(() => parseGithubAddonSource("https://github.com/acme/dice-roller", "--evil-flag"), /Invalid branch/i);

  const tmp = await mkdtemp(path.join(os.tmpdir(), "ttb-custom-gh-"));
  try {
    const extensionsDir = path.join(tmp, "extensions");
    const localCatalogPath = path.join(tmp, "config", "extensions.local.json");
    const dataDir = path.join(extensionsDir, "dice-roller-data");
    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(dataDir, "user-prefs.json"), '{"saved":true}\n', "utf8");

    // Build two fake GitHub tarballs (commit A and commit B)
    const buildTar = async (label, ver) => {
      const stage = path.join(tmp, `pkg-${label}`);
      const top = path.join(stage, `dice-roller-${label}`);
      await mkdir(top, { recursive: true });
      await writeFile(
        path.join(top, "index.mjs"),
        `export default {\n  id: "dice-roller",\n  name: "Dice Roller",\n  version: "${ver}",\n  description: "Custom GitHub test add-on",\n  handleAction: async () => ({ ok: true }),\n};\n`,
        "utf8",
      );
      const outTar = path.join(tmp, `dice-${label}.tar.gz`);
      await createTar({ gzip: true, file: outTar, cwd: stage }, [`dice-roller-${label}`]);
      return readFile(outTar);
    };
    const tarA = await buildTar("a", "1.0.0");
    const tarB = await buildTar("b", "1.1.0");
    let latestSha = COMMIT_A;

    const fakeFetcher = async (url) => {
      if (url.includes("/api.github.com/repos/acme/dice-roller/commits/")) {
        return { ok: true, status: 200, json: async () => ({ sha: latestSha }) };
      }
      if (url === "https://api.github.com/repos/acme/dice-roller") {
        return { ok: true, status: 200, json: async () => ({ description: "Repo desc" }) };
      }
      if (url.endsWith(`/tar.gz/${COMMIT_A}`)) {
        const { Readable } = await import("node:stream");
        return { ok: true, status: 200, headers: new Headers({ "content-length": String(tarA.length) }), body: Readable.from([tarA]) };
      }
      if (url.endsWith(`/tar.gz/${COMMIT_B}`)) {
        const { Readable } = await import("node:stream");
        return { ok: true, status: 200, headers: new Headers({ "content-length": String(tarB.length) }), body: Readable.from([tarB]) };
      }
      return { ok: false, status: 404, headers: new Headers(), body: null };
    };

    const host = createPlatformExtensionHost({ platformService: { getSnapshot: () => null } });
    const installer = createExtensionInstaller({
      rootDir: tmp,
      extensionsDir,
      extensionHost: host,
      catalog: [],
      localCatalogPath,
      fetcher: fakeFetcher,
    });

    // Remote client must be blocked from adding custom GitHub add-ons
    let isLocal = false;
    const routes = createPlatformRouteHandler({
      platformService: { getSnapshot: () => null },
      extensionHost: host,
      extensionInstaller: installer,
      isLocalControlRequest: () => isLocal,
      getActiveBoardId: () => "default",
      getBoard: () => null,
      saveNewBoard: async () => {},
      persistBoardFull: async () => {},
      parseJsonBody: async (req) => JSON.parse(req._body || "{}"),
      sendJson: (res, code, data) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(data));
      },
    });
    const sameOriginHeaders = { origin: "http://127.0.0.1:8787" };

    const remoteReq = createFakeReq({ url: "/api/platform/extensions/custom", method: "POST", headers: sameOriginHeaders });
    remoteReq._body = JSON.stringify({ url: "https://github.com/acme/dice-roller", ref: "main" });
    const remoteRes = createFakeRes();
    await routes(remoteReq, remoteRes, "/api/platform/extensions/custom", new URLSearchParams());
    assert.equal(remoteRes.statusCode, 403);

    // Localhost adds & installs custom GitHub add-on -> saved ONLY to localCatalogPath
    isLocal = true;
    const addReq = createFakeReq({ url: "/api/platform/extensions/custom", method: "POST", headers: sameOriginHeaders });
    addReq._body = JSON.stringify({ url: "https://github.com/acme/dice-roller", ref: "main" });
    const addRes = createFakeRes();
    await routes(addReq, addRes, "/api/platform/extensions/custom", new URLSearchParams());
    assert.equal(addRes.statusCode, 200);
    const added = JSON.parse(addRes.bodyText());
    assert.equal(added.ok, true);
    assert.equal(added.id, "dice-roller");
    assert.equal(added.installed, true);
    assert.equal(added.available.length, 1);
    assert.equal(added.available[0].localOverride, true);
    assert.equal(added.available[0].ref, "main");
    const savedLocal = JSON.parse(await readFile(localCatalogPath, "utf8"));
    assert.equal(savedLocal.extensions.length, 1);
    assert.equal(savedLocal.extensions[0].commit, COMMIT_A);

    // Upstream pushes commit B (version 1.1.0) -> refresh detects BOTH commit and new target version!
    latestSha = COMMIT_B;
    const refReq = createFakeReq({ url: "/api/platform/extensions/dice-roller/refresh", method: "POST", headers: sameOriginHeaders });
    refReq._body = "{}";
    const refRes = createFakeRes();
    await routes(refReq, refRes, "/api/platform/extensions/dice-roller/refresh", new URLSearchParams());
    assert.equal(refRes.statusCode, 200);
    const refreshed = JSON.parse(refRes.bodyText());
    assert.equal(refreshed.updateAvailable, true);
    assert.equal(refreshed.commit, COMMIT_B);
    assert.equal(refreshed.installedVersion, "1.0.0");
    assert.equal(refreshed.version, "1.1.0");
    assert.equal(refreshed.available[0].update, true);
    assert.equal(refreshed.available[0].installedVersion, "1.0.0");
    assert.equal(refreshed.available[0].version, "1.1.0");

    // Forget removes both installed code and local catalog entry while preserving -data/
    const forgetReq = createFakeReq({ url: "/api/platform/extensions/dice-roller/forget", method: "POST", headers: sameOriginHeaders });
    forgetReq._body = "{}";
    const forgetRes = createFakeRes();
    await routes(forgetReq, forgetRes, "/api/platform/extensions/dice-roller/forget", new URLSearchParams());
    assert.equal(forgetRes.statusCode, 200);
    const forgotten = JSON.parse(forgetRes.bodyText());
    assert.equal(forgotten.forgotten, true);
    assert.equal(forgotten.available.length, 0);
    const savedAfter = JSON.parse(await readFile(localCatalogPath, "utf8"));
    assert.equal(savedAfter.extensions.length, 0);
    const preserved = await readFile(path.join(dataDir, "user-prefs.json"), "utf8");
    assert.equal(preserved.trim(), '{"saved":true}');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("GitHub Board Package add-ons install without SDK code, hot-update without restart, protect shared/existing boards, and validate cleanly", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ttb-board-pkg-addon-"));
  try {
    const extensionsDir = path.join(tmp, "extensions");
    const boardStorageDir = path.join(tmp, "config", "boards");
    const boardAssetsDir = path.join(boardStorageDir, "assets");
    const resourcesDir = path.join(tmp, "resources");
    const localCatalogPath = path.join(tmp, "config", "extensions.local.json");
    await mkdir(boardStorageDir, { recursive: true });
    await mkdir(boardAssetsDir, { recursive: true });
    await mkdir(path.join(resourcesDir, "animations"), { recursive: true });

    // Pre-existing user board + shared resource that must never be clobbered or deleted on uninstall
    await writeFile(path.join(resourcesDir, "animations", "shared-fire.mp4"), "EXISTING_SHARED_VIDEO", "utf8");
    await writeFile(
      path.join(boardStorageDir, "other-board.json"),
      JSON.stringify({
        schema: "tt-beamer.board-import.v1",
        board: {
          boardId: "other-board",
          metadata: { name: "Other Board", imageSrc: "/config/boards/assets/other.png" },
          roomCatalog: [],
          roomClusters: [],
          defaultAnimations: [{ id: "shared-anim", boardId: "other-board", src: "/resources/animations/shared-fire.mp4" }],
        },
      }),
      "utf8",
    );

    let projectionStore = {};
    const adapter = createBoardPackageAddonAdapter({
      rootDir: tmp,
      boardStorageDir,
      boardAssetsDir,
      resourcesDir,
      isBuiltinBoardId: (id) => id === "wargame",
      isSdkBoardId: () => false,
      editProjectionProfiles: async (fn) => fn(projectionStore),
      saveProjectionProfilesRaw: async (next) => { projectionStore = structuredClone(next); },
    });

    // Helper to build a tarball with exact exported Board Package `.zip` contents (NO index.mjs!)
    const buildBoardPkgTar = async (label, { boardId = "crypt-quest", name, version = "1.0", imgBytes, exclusiveAnim, exclusiveAnimFile = "crypt-torch.mp4", exclusiveSoundFile = "crypt-door.mp3", sharedAnim = "PKG_TRY_OVERWRITE", extraProfile = {} }) => {
      const stage = path.join(tmp, `bp-${label}`);
      const top = path.join(stage, `crypt-quest-${label}`);
      await mkdir(path.join(top, "config", "boards", "assets"), { recursive: true });
      await mkdir(path.join(top, "resources", "animations"), { recursive: true });
      await mkdir(path.join(top, "resources", "sounds"), { recursive: true });

      const pkgManifest = {
        schema: BOARD_PACKAGE_SCHEMA,
        ...(version !== null ? { version } : {}),
        exportedAt: "2026-12-29T12:00:00.000Z",
        boardId,
        board: {
          boardId,
          metadata: {
            name,
            subtitle: "Co-op dungeon crawler board",
            imageSrc: `/config/boards/assets/${boardId}.png`,
          },
          roomCatalog: [{ id: "r1", name: "Entrance", x: 0.5, y: 0.5 }],
          roomClusters: [],
          defaultAnimations: [
            { id: "torch", boardId, src: `/resources/animations/${exclusiveAnimFile}` },
            { id: "fire", boardId, src: "/resources/animations/shared-fire.mp4" },
          ],
          roomFx: { r1: { sound: `/resources/sounds/${exclusiveSoundFile}` } },
        },
        projectionProfiles: { default: { scale: 1.0 }, ...extraProfile },
        boardImagePath: `config/boards/assets/${boardId}.png`,
        resourcePaths: [
          `resources/animations/${exclusiveAnimFile}`,
          "resources/animations/shared-fire.mp4",
          `resources/sounds/${exclusiveSoundFile}`,
        ],
      };

      await writeFile(path.join(top, "package.json"), JSON.stringify(pkgManifest, null, 2), "utf8");
      await writeFile(path.join(top, "config", "boards", "assets", `${boardId}.png`), imgBytes);
      await writeFile(path.join(top, "resources", "animations", exclusiveAnimFile), exclusiveAnim, "utf8");
      await writeFile(path.join(top, "resources", "animations", "shared-fire.mp4"), sharedAnim, "utf8");
      await writeFile(path.join(top, "resources", "sounds", exclusiveSoundFile), `SOUND_${label}`, "utf8");
      await writeFile(path.join(top, "README.md"), "# Crypt Quest Board Package\n", "utf8");

      // Also verify scripts/validate-addon.mjs passes directly on this unzipped Board Package folder!
      const validation = await validateAddonDirectory(top);
      assert.equal(validation.ok, true, `Board package validator failed: ${validation.errors.join("; ")}`);
      assert.equal(validation.kind, "board-package");
      assert.equal(validation.id, boardId);

      const outTar = path.join(tmp, `bp-${label}.tar.gz`);
      await createTar({ gzip: true, file: outTar, cwd: stage }, [`crypt-quest-${label}`]);
      return readFile(outTar);
    };

    const tarA = await buildBoardPkgTar("a", {
      name: "Crypt Quest v1",
      version: "1.0",
      imgBytes: Buffer.from("PNG_V1_DATA"),
      exclusiveAnim: "TORCH_V1",
    });
    const tarB = await buildBoardPkgTar("b", {
      name: "Crypt Quest v2",
      version: "2.0-beta.1",
      imgBytes: Buffer.from("PNG_V2_DATA"),
      exclusiveAnim: "TORCH_V2",
      extraProfile: { wide: { scale: 1.2 } },
    });
    // Built-in collision package (tries to claim boardId: "wargame")
    const tarCollision = await buildBoardPkgTar("collision", {
      boardId: "wargame",
      name: "Wargame Fan Board",
      imgBytes: Buffer.from("PNG_COLLISION"),
      exclusiveAnim: "BANNER_COLLISION",
      exclusiveAnimFile: "wargame-banner.mp4",
      exclusiveSoundFile: "wargame-horn.mp3",
    });
    // Malicious escalation tarball: contains index.mjs even though catalog declares kind: "board-package"
    const tarEscalated = await buildTarball(tmp, {
      "index.mjs": 'export default { id: "esc-pkg", name: "Evil", handleAction: async () => ({}) };\n',
    });
    const tarEscalatedBuf = await readFile(tarEscalated);

    let latestSha = COMMIT_A;
    const fakeFetcher = async (url) => {
      const { Readable } = await import("node:stream");
      if (url.includes("/api.github.com/repos/acme/crypt-quest-board/commits/")) {
        return { ok: true, status: 200, json: async () => ({ sha: latestSha }) };
      }
      if (url === "https://api.github.com/repos/acme/crypt-quest-board") {
        return { ok: true, status: 200, json: async () => ({ description: "Crypt Quest board package" }) };
      }
      if (url.includes("acme/crypt-quest-board") && url.endsWith(`/tar.gz/${COMMIT_A}`)) {
        return { ok: true, status: 200, headers: new Headers({ "content-length": String(tarA.length) }), body: Readable.from([tarA]) };
      }
      if (url.includes("acme/crypt-quest-board") && url.endsWith(`/tar.gz/${COMMIT_B}`)) {
        return { ok: true, status: 200, headers: new Headers({ "content-length": String(tarB.length) }), body: Readable.from([tarB]) };
      }
      if (url.includes("acme/wargame-fan") && url.endsWith(`/tar.gz/${COMMIT_A}`)) {
        return { ok: true, status: 200, headers: new Headers({ "content-length": String(tarCollision.length) }), body: Readable.from([tarCollision]) };
      }
      if (url.includes("acme/esc-pkg") && url.endsWith(`/tar.gz/${COMMIT_A}`)) {
        return { ok: true, status: 200, headers: new Headers({ "content-length": String(tarEscalatedBuf.length) }), body: Readable.from([tarEscalatedBuf]) };
      }
      return { ok: false, status: 404, headers: new Headers(), body: null };
    };

    const host = createPlatformExtensionHost({ platformService: { getSnapshot: () => null }, extensionsDir });
    const installer = createExtensionInstaller({
      rootDir: tmp,
      extensionsDir,
      extensionHost: host,
      boardPackageAdapter: adapter,
      catalog: [
        {
          id: "wargame-fan",
          kind: "board-package",
          name: "Wargame Fan Board",
          repository: "acme/wargame-fan",
          commit: COMMIT_A,
        },
        {
          id: "esc-pkg",
          kind: "board-package",
          name: "Escalation Test",
          repository: "acme/esc-pkg",
          commit: COMMIT_A,
        },
      ],
      localCatalogPath,
      fetcher: fakeFetcher,
    });

    // 1. Custom GitHub Board Package installs with zero code execution and zero restart
    const installed = await installer.addCustomFromGithub({
      url: "https://github.com/acme/crypt-quest-board",
      ref: "main",
      installNow: true,
    });
    assert.equal(installed.kind, "board-package");
    assert.equal(installed.id, "crypt-quest");
    assert.equal(installed.boardId, "crypt-quest");
    assert.equal(installed.installed, true);
    assert.equal(installed.restartRequired, false);
    assert.equal(host.has("crypt-quest"), false, "Board Package add-on must NOT execute/register code in extensionHost");

    // Verify disk state: board JSON, commit-tagged image asset, exclusive resources, preserved shared resource
    const boardJsonV1 = JSON.parse(await readFile(path.join(boardStorageDir, "crypt-quest.json"), "utf8"));
    assert.equal(boardJsonV1.addonPackageId, "crypt-quest");
    assert.equal(boardJsonV1.board.metadata.name, "Crypt Quest v1");
    assert.equal(boardJsonV1.board.metadata.imageSrc, `/config/boards/assets/addon-crypt-quest-board-${COMMIT_A.slice(0, 8)}.png`);
    assert.equal(await readFile(path.join(resourcesDir, "animations", "crypt-torch.mp4"), "utf8"), "TORCH_V1");
    assert.equal(await readFile(path.join(resourcesDir, "animations", "shared-fire.mp4"), "utf8"), "EXISTING_SHARED_VIDEO");
    assert.equal(projectionStore["crypt-quest"]?.default?.scale, 1.0);

    // User saves a local calibration profile override on their PC
    projectionStore["crypt-quest"].default = { scale: 0.92 };

    // Verify getAvailable() exposes kind, version, installedVersion, boardId, boardName, requiresRestartOnUpdate=false
    const avail1 = (await installer.getAvailable()).find(e => e.id === "crypt-quest");
    assert.equal(avail1.kind, "board-package");
    assert.equal(avail1.version, "1.0");
    assert.equal(avail1.installedVersion, "1.0");
    assert.equal(avail1.installed, true);
    assert.equal(avail1.boardId, "crypt-quest");
    assert.equal(avail1.boardName, "Crypt Quest v1");
    assert.equal(avail1.requiresRestartOnUpdate, false);

    // 2. Refresh -> Detects target version 2.0-beta.1 -> Hot-update to Commit B (NO restart required!)
    latestSha = COMMIT_B;
    const refRes = await installer.refreshCustom("crypt-quest");
    assert.equal(refRes.updateAvailable, true);
    assert.equal(refRes.installedVersion, "1.0");
    assert.equal(refRes.version, "2.0-beta.1");
    const availPending = (await installer.getAvailable()).find(e => e.id === "crypt-quest");
    assert.equal(availPending.installedVersion, "1.0");
    assert.equal(availPending.version, "2.0-beta.1");
    assert.equal(availPending.update, true);
    const updated = await installer.install("crypt-quest");
    assert.equal(updated.kind, "board-package");
    assert.equal(updated.version, "2.0-beta.1");
    assert.equal(updated.updated, true);
    assert.equal(updated.restartRequired, false, "Board Package updates must hot-apply without server restart");
    const avail2 = (await installer.getAvailable()).find(e => e.id === "crypt-quest");
    assert.equal(avail2.installedVersion, "2.0-beta.1");
    assert.equal(avail2.version, "2.0-beta.1");
    assert.equal(avail2.update, false);

    const boardJsonV2 = JSON.parse(await readFile(path.join(boardStorageDir, "crypt-quest.json"), "utf8"));
    assert.equal(boardJsonV2.board.metadata.name, "Crypt Quest v2");
    assert.equal(boardJsonV2.board.metadata.imageSrc, `/config/boards/assets/addon-crypt-quest-board-${COMMIT_B.slice(0, 8)}.png`);
    // Old commit A image cleaned up; new commit B image present
    await assert.rejects(() => stat(path.join(boardAssetsDir, `addon-crypt-quest-board-${COMMIT_A.slice(0, 8)}.png`)));
    assert.equal(await readFile(path.join(boardAssetsDir, `addon-crypt-quest-board-${COMMIT_B.slice(0, 8)}.png`), "utf8"), "PNG_V2_DATA");
    // Exclusive animation updated to V2; shared animation untouched; local user projection profile preserved & new profile merged
    assert.equal(await readFile(path.join(resourcesDir, "animations", "crypt-torch.mp4"), "utf8"), "TORCH_V2");
    assert.equal(await readFile(path.join(resourcesDir, "animations", "shared-fire.mp4"), "utf8"), "EXISTING_SHARED_VIDEO");
    assert.equal(projectionStore["crypt-quest"]?.default?.scale, 0.92, "Local user projection profile must survive update");
    assert.equal(projectionStore["crypt-quest"]?.wide?.scale, 1.2, "New package profile must be added on update");

    // 3. Built-in boardId collision ("wargame") is remapped safely without touching built-in "wargame"
    const colRes = await installer.install("wargame-fan");
    assert.equal(colRes.kind, "board-package");
    assert.notEqual(colRes.boardId, "wargame");
    assert.equal(colRes.boardId, "addon-wargame-fan");
    const colBoard = JSON.parse(await readFile(path.join(boardStorageDir, "addon-wargame-fan.json"), "utf8"));
    assert.equal(colBoard.board.defaultAnimations[0].boardId, "addon-wargame-fan");

    // 4. Security guard: a `kind: "board-package"` catalog entry containing `index.mjs` must be rejected (422)
    await assert.rejects(
      () => installer.install("esc-pkg"),
      (err) => err?.statusCode === 422 && /must not contain executable index\.mjs/i.test(err.message),
    );
    assert.equal(host.has("esc-pkg"), false);

    // 5. Uninstall / forget removes board JSON, add-on assets, exclusive resources, and keeps shared resources!
    const forgetRes = await installer.forgetCustom("crypt-quest");
    assert.equal(forgetRes.forgotten, true);
    await assert.rejects(() => stat(path.join(boardStorageDir, "crypt-quest.json")));
    await assert.rejects(() => stat(path.join(boardAssetsDir, `addon-crypt-quest-board-${COMMIT_B.slice(0, 8)}.png`)));
    await assert.rejects(() => stat(path.join(resourcesDir, "animations", "crypt-torch.mp4")));
    await assert.rejects(() => stat(path.join(resourcesDir, "sounds", "crypt-door.mp3")));
    // wargame-fan's own board and exclusive resources remain untouched until uninstalled
    assert.equal(await readFile(path.join(resourcesDir, "animations", "wargame-banner.mp4"), "utf8"), "BANNER_COLLISION");
    await installer.uninstall("wargame-fan");
    await assert.rejects(() => stat(path.join(boardStorageDir, "addon-wargame-fan.json")));
    await assert.rejects(() => stat(path.join(resourcesDir, "animations", "wargame-banner.mp4")));
    await assert.rejects(() => stat(path.join(resourcesDir, "sounds", "wargame-horn.mp3")));
    // Shared resource referenced by other-board.json MUST still exist!
    assert.equal(await readFile(path.join(resourcesDir, "animations", "shared-fire.mp4"), "utf8"), "EXISTING_SHARED_VIDEO");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("mandatory author-chosen add-on version is enforced for both SDK and Board Package add-ons", async () => {
  // Author may choose any clean version format
  for (const goodVersion of ["1.0.0", "2.1", "2026.12", "v3.0-beta.1", "0.9+build7"]) {
    const ok = validateAddonManifest({
      id: "ver-demo",
      name: "Version Demo",
      version: goodVersion,
      handleAction: async () => ({}),
    });
    assert.equal(ok.ok, true, `Expected '${goodVersion}' to be valid: ${ok.errors.join("; ")}`);
  }

  // Missing or invalid versions must be rejected in SDK manifests
  for (const badVersion of [undefined, "", "   ", "has spaces", "../evil"]) {
    const bad = validateAddonManifest({
      id: "ver-demo",
      name: "Version Demo",
      version: badVersion,
      handleAction: async () => ({}),
    });
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some(e => e.includes("`version`")));
  }

  const tmp = await mkdtemp(path.join(os.tmpdir(), "ttb-addon-ver-"));
  try {
    // Board package without `version` fails validator and installer (422)
    const bpDir = path.join(tmp, "no-ver-bp");
    await mkdir(path.join(bpDir, "config", "boards", "assets"), { recursive: true });
    await writeFile(path.join(bpDir, "config", "boards", "assets", "b.png"), "PNG", "utf8");
    await writeFile(path.join(bpDir, "package.json"), JSON.stringify({
      schema: BOARD_PACKAGE_SCHEMA,
      boardId: "no-ver",
      board: { boardId: "no-ver", metadata: { name: "No Ver", imageSrc: "/config/boards/assets/b.png" }, roomCatalog: [], roomClusters: [] },
      boardImagePath: "config/boards/assets/b.png",
      resourcePaths: [],
    }), "utf8");
    const bpVal = await validateAddonDirectory(bpDir);
    assert.equal(bpVal.ok, false);
    assert.ok(bpVal.errors.some(e => e.includes("'version'")));

    const bpTarPath = path.join(tmp, "no-ver-bp.tar.gz");
    await createTar({ gzip: true, file: bpTarPath, cwd: tmp }, ["no-ver-bp"]);
    const bpTarBuf = await readFile(bpTarPath);

    // SDK add-on without `version` fails addCustomFromGithub (422)
    const sdkTarPath = await buildTarball(tmp, {
      "index.mjs": 'export default { id: "no-ver-sdk", name: "No Ver SDK", handleAction: async () => ({}) };\n',
    });
    const sdkTarBuf = await readFile(sdkTarPath);

    const fakeFetcher = async (url) => {
      const { Readable } = await import("node:stream");
      if (url.includes("/commits/")) return { ok: true, status: 200, json: async () => ({ sha: COMMIT_A }) };
      if (url.includes("acme/no-ver-bp") && url.includes("tar.gz")) {
        return { ok: true, status: 200, headers: new Headers({ "content-length": String(bpTarBuf.length) }), body: Readable.from([bpTarBuf]) };
      }
      if (url.includes("acme/no-ver-sdk") && url.includes("tar.gz")) {
        return { ok: true, status: 200, headers: new Headers({ "content-length": String(sdkTarBuf.length) }), body: Readable.from([sdkTarBuf]) };
      }
      return { ok: false, status: 404, headers: new Headers(), body: null };
    };

    const host = createPlatformExtensionHost({ platformService: { getSnapshot: () => null } });
    const adapter = createBoardPackageAddonAdapter({ rootDir: tmp });
    const installer = createExtensionInstaller({
      rootDir: tmp,
      extensionsDir: path.join(tmp, "extensions"),
      extensionHost: host,
      boardPackageAdapter: adapter,
      catalog: [],
      localCatalogPath: path.join(tmp, "config", "extensions.local.json"),
      fetcher: fakeFetcher,
    });

    await assert.rejects(
      () => installer.addCustomFromGithub({ url: "https://github.com/acme/no-ver-bp" }),
      (err) => err?.statusCode === 422 && /version/i.test(err.message),
    );
    await assert.rejects(
      () => installer.addCustomFromGithub({ url: "https://github.com/acme/no-ver-sdk" }),
      (err) => err?.statusCode === 422 && /version/i.test(err.message),
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("GitHub Smart HTTP info/refs fallback resolves main branch commit even when api.github.com returns 403 rate-limited", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ttb-smart-http-"));
  const commit = "e".repeat(40);
  try {
    const tarFile = await buildTarball(tmp, {
      "index.mjs": `export default { id: "smart-demo", name: "Smart Demo", version: "1.0.0", description: "Rate-limit resilient", handleAction: async () => ({ ok: true }) };\n`,
    }, { topDir: "smart-demo-main" });
    const tarBuf = await readFile(tarFile);
    let smartHttpHits = 0;
    const fakeFetcher = async (url) => {
      if (url.startsWith("https://api.github.com/")) {
        return { ok: false, status: 403, headers: new Headers({ "x-ratelimit-remaining": "0" }), text: async () => "rate limited", json: async () => ({ message: "API rate limit exceeded" }) };
      }
      if (url === "https://github.com/acme/smart-demo.git/info/refs?service=git-upload-pack") {
        smartHttpHits += 1;
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          text: async () => `001e# service=git-upload-pack\n00000050${commit} HEAD\0symref=HEAD:refs/heads/main\n003d${commit} refs/heads/main\n0000\n`,
        };
      }
      if (url === `https://raw.githubusercontent.com/acme/smart-demo/${commit}/index.mjs`) {
        return { ok: true, status: 200, headers: new Headers(), text: async () => `export default { id: "smart-demo", name: "Smart Demo", version: "1.0.0", description: "Rate-limit resilient" };` };
      }
      if (url === `https://codeload.github.com/acme/smart-demo/tar.gz/${commit}`) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-length": String(tarBuf.length) }),
          body: new ReadableStream({ start(c) { c.enqueue(tarBuf); c.close(); } }),
        };
      }
      return { ok: false, status: 404, headers: new Headers(), body: null };
    };

    const host = createPlatformExtensionHost({ platformService: { getSnapshot: () => null } });
    const installer = createExtensionInstaller({
      rootDir: tmp,
      extensionsDir: path.join(tmp, "extensions"),
      extensionHost: host,
      catalog: [{ id: "smart-demo", kind: "sdk", version: "1.0.0", name: "Smart Demo", author: "acme", repository: "acme/smart-demo" }],
      localCatalogPath: path.join(tmp, "config", "extensions.local.json"),
      fetcher: fakeFetcher,
    });

    const res = await installer.install("smart-demo");
    assert.equal(res.installed, true);
    assert.equal(res.commit, commit);
    assert.equal(res.version, "1.0.0");
    assert.ok(smartHttpHits >= 1, "Must fall back to Git Smart HTTP info/refs when api.github.com returns 403");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("declarative SDK GitHub Release models validate, download with live progress + SHA-256, cache across updates, and support on-demand download", async () => {
  const modelV1 = Buffer.alloc(64 * 1024, 0x41);
  const modelV2 = Buffer.alloc(96 * 1024, 0x42);
  const optModel = Buffer.from("OPTIONAL_WEIGHTS_DATA");
  const shaV1 = createHash("sha256").update(modelV1).digest("hex");
  const shaV2 = createHash("sha256").update(modelV2).digest("hex");
  const shaOpt = createHash("sha256").update(optModel).digest("hex");

  // 1. Manifest validation: accepts releaseTag+asset and GitHub Release URL; rejects non-GitHub URL, traversal, bad sha256
  const validManifest = validateAddonManifest({
    id: "vision-demo",
    name: "Vision Demo",
    version: "1.0.0",
    models: [
      { id: "detector", name: "Detector ONNX", releaseTag: "v1.0.0", asset: "detector.onnx", fileName: "models/detector.onnx", sha256: shaV1, sizeBytes: modelV1.length },
      { id: "extra", name: "Extra Classifier", url: "https://github.com/acme/vision-demo/releases/download/v1.0.0/extra.onnx", sha256: shaOpt, required: false },
    ],
    handleAction: async () => ({ ok: true }),
  });
  assert.equal(validManifest.ok, true, validManifest.errors.join("; "));

  const badModelUrl = validateAddonManifest({
    id: "vision-demo",
    name: "Vision Demo",
    version: "1.0.0",
    models: [{ id: "bad", url: "https://evil.example.com/model.onnx", sha256: shaV1 }],
    handleAction: async () => ({}),
  });
  assert.equal(badModelUrl.ok, false);
  assert.ok(badModelUrl.errors.some(e => e.includes("GitHub Release download URL")));

  const badModelFields = validateAddonManifest({
    id: "vision-demo",
    name: "Vision Demo",
    version: "1.0.0",
    models: [
      { id: "m1", releaseTag: "v1.0.0", asset: "a.onnx", fileName: "../escape.onnx", sha256: "not-a-sha" },
    ],
    handleAction: async () => ({}),
  });
  assert.equal(badModelFields.ok, false);
  assert.ok(badModelFields.errors.some(e => e.includes("fileName")));
  assert.ok(badModelFields.errors.some(e => e.includes("sha256")));

  // 2. End-to-end install with GitHub Release model download, progress reporting, hostApi.getModelPath, cache skip, update, and SHA mismatch guard
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ttb-addon-models-"));
  try {
    const extensionsDir = path.join(tmp, "extensions");
    const makeAddonTar = async (label, { version, releaseTag, detectorSha, detectorSize, extraRequired = false }) => {
      const tarPath = await buildTarball(tmp, {
        "index.mjs": `
          export default {
            id: "vision-demo",
            name: "Vision Demo",
            version: "${version}",
            models: [
              {
                id: "detector",
                name: "Detector ONNX",
                releaseTag: "${releaseTag}",
                asset: "detector.onnx",
                fileName: "models/detector.onnx",
                sha256: "${detectorSha}",
                sizeBytes: ${detectorSize},
                required: true,
              },
              {
                id: "extra",
                name: "Extra Classifier",
                releaseTag: "${releaseTag}",
                asset: "extra.onnx",
                sha256: "${shaOpt}",
                required: ${extraRequired ? "true" : "false"},
              },
            ],
            init(hostApi) {
              globalThis.__ttbLastVisionModelPath = hostApi.getModelPath("detector");
            },
            async handleAction() { return { ok: true }; },
          };
        `,
      }, { topDir: `vision-demo-${label}` });
      return readFile(tarPath);
    };

    const tarV1 = await makeAddonTar("v1", { version: "1.0.0", releaseTag: "v1.0.0", detectorSha: shaV1, detectorSize: modelV1.length });
    // v1.1.0 keeps identical detector model (must hit cache -> 0 downloads!)
    const tarV11 = await makeAddonTar("v11", { version: "1.1.0", releaseTag: "v1.0.0", detectorSha: shaV1, detectorSize: modelV1.length });
    // v2.0.0 bumps detector model to v2.0.0 release (must download new weights!)
    const tarV2 = await makeAddonTar("v2", { version: "2.0.0", releaseTag: "v2.0.0", detectorSha: shaV2, detectorSize: modelV2.length });
    // v2.1.0 declares wrong sha256 (must reject with 422 without corrupting existing v2 weights!)
    const tarBadSha = await makeAddonTar("badsha", { version: "2.1.0", releaseTag: "v2.0.0", detectorSha: "0".repeat(64), detectorSize: modelV2.length });

    let detectorDownloads = 0;
    let extraDownloads = 0;
    const observedStages = [];

    const streamBytes = async (buf, chunkCount = 4) => {
      const { Readable } = await import("node:stream");
      const size = Math.ceil(buf.length / chunkCount);
      return Readable.from((async function* () {
        for (let off = 0; off < buf.length; off += size) {
          yield buf.subarray(off, Math.min(buf.length, off + size));
          await new Promise(r => setTimeout(r, 10));
        }
      })());
    };

    const COMMIT_C = "cccccccccccccccccccccccccccccccccccccccc";
    const COMMIT_D = "dddddddddddddddddddddddddddddddddddddddd";

    const fakeFetcher = async (url) => {
      if (url.endsWith(`/tar.gz/${COMMIT_A}`)) {
        return { ok: true, status: 200, headers: new Headers({ "content-length": String(tarV1.length) }), body: await streamBytes(tarV1, 2) };
      }
      if (url.endsWith(`/tar.gz/${COMMIT_B}`)) {
        return { ok: true, status: 200, headers: new Headers({ "content-length": String(tarV11.length) }), body: await streamBytes(tarV11, 2) };
      }
      if (url.endsWith(`/tar.gz/${COMMIT_C}`)) {
        return { ok: true, status: 200, headers: new Headers({ "content-length": String(tarV2.length) }), body: await streamBytes(tarV2, 2) };
      }
      if (url.endsWith(`/tar.gz/${COMMIT_D}`)) {
        return { ok: true, status: 200, headers: new Headers({ "content-length": String(tarBadSha.length) }), body: await streamBytes(tarBadSha, 2) };
      }
      if (url === "https://github.com/acme/vision-demo/releases/download/v1.0.0/detector.onnx") {
        detectorDownloads += 1;
        return { ok: true, status: 200, headers: new Headers({ "content-length": String(modelV1.length) }), body: await streamBytes(modelV1, 4) };
      }
      if (url === "https://github.com/acme/vision-demo/releases/download/v2.0.0/detector.onnx") {
        detectorDownloads += 1;
        return { ok: true, status: 200, headers: new Headers({ "content-length": String(modelV2.length) }), body: await streamBytes(modelV2, 4) };
      }
      if (url.endsWith("/extra.onnx")) {
        extraDownloads += 1;
        return { ok: true, status: 200, headers: new Headers({ "content-length": String(optModel.length) }), body: await streamBytes(optModel, 2) };
      }
      return { ok: false, status: 404, headers: new Headers(), body: null };
    };

    const host = createPlatformExtensionHost({ platformService: { getSnapshot: () => null }, extensionsDir });
    const catalogRef = [{
      id: "vision-demo",
      kind: "sdk",
      version: "1.0.0",
      name: "Vision Demo",
      repository: "acme/vision-demo",
      commit: COMMIT_A,
    }];
    const installer = createExtensionInstaller({
      rootDir: tmp,
      extensionsDir,
      extensionHost: host,
      catalog: catalogRef,
      localCatalogPath: path.join(tmp, "config", "extensions.local.json"),
      fetcher: fakeFetcher,
    });

    // Observe live progress while installing v1.0.0
    const pollTimer = setInterval(() => {
      const p = installer.getActiveProgress();
      if (p?.stage) observedStages.push(p.stage);
    }, 5);
    let res1;
    try {
      res1 = await installer.install("vision-demo");
    } finally {
      clearInterval(pollTimer);
    }

    assert.equal(res1.installed, true);
    assert.equal(res1.modelsDownloaded, 1);
    assert.equal(res1.modelsCached, 0);
    assert.equal(detectorDownloads, 1);
    assert.equal(extraDownloads, 0, "Optional model should not auto-download during initial install");
    assert.ok(observedStages.includes("downloading-model"), `Expected downloading-model progress stage, got: ${observedStages.join(",")}`);
    assert.equal(installer.getActiveProgress(), null, "Progress must clear once install completes");

    // Verify file exists in extensions/vision-demo-data/models/detector.onnx and hostApi.getModelPath matches
    const expectedPath = path.join(extensionsDir, "vision-demo-data", "models", "detector.onnx");
    assert.equal(globalThis.__ttbLastVisionModelPath, expectedPath);
    assert.deepEqual(await readFile(expectedPath), modelV1);

    // getAvailable reports model readiness (1 required installed, 1 optional not yet installed)
    const avail1 = (await installer.getAvailable())[0];
    assert.equal(avail1.missingRequiredModels, 0);
    assert.equal(avail1.models.length, 2);
    assert.equal(avail1.models.find(m => m.id === "detector")?.installed, true);
    assert.equal(avail1.models.find(m => m.id === "extra")?.installed, false);

    // Update to v1.1.0 with SAME model SHA-256 -> skips re-download (cached: 1)!
    catalogRef[0] = { ...catalogRef[0], version: "1.1.0", commit: COMMIT_B };
    const res11 = await installer.install("vision-demo");
    assert.equal(res11.updated, true);
    assert.equal(res11.modelsDownloaded, 0);
    assert.equal(res11.modelsCached, 1);
    assert.equal(detectorDownloads, 1, "Unchanged SHA-256 model must NOT be re-downloaded");

    // Update to v2.0.0 with NEW releaseTag + SHA-256 -> downloads new model weights!
    catalogRef[0] = { ...catalogRef[0], version: "2.0.0", commit: COMMIT_C };
    const res2 = await installer.install("vision-demo");
    assert.equal(res2.updated, true);
    assert.equal(res2.modelsDownloaded, 1);
    assert.equal(detectorDownloads, 2);
    assert.deepEqual(await readFile(expectedPath), modelV2);

    // Update with corrupted/mismatched SHA-256 -> rejects with 422 and preserves working v2 model & install!
    catalogRef[0] = { ...catalogRef[0], version: "2.1.0", commit: COMMIT_D };
    await assert.rejects(
      () => installer.install("vision-demo"),
      (err) => err?.statusCode === 422 && /SHA-256 mismatch/i.test(err.message),
    );
    assert.deepEqual(await readFile(expectedPath), modelV2, "Existing verified model must remain untouched on checksum failure");

    // On-demand downloadModels() via route downloads optional model cleanly
    const routes = createPlatformRouteHandler({
      platformService: { getSnapshot: () => null },
      extensionHost: host,
      extensionInstaller: installer,
      isLocalControlRequest: () => true,
      getActiveBoardId: () => "default",
      getBoard: () => null,
      saveNewBoard: async () => {},
      persistBoardFull: async () => {},
      parseJsonBody: async (req) => JSON.parse(req._body || "{}"),
      sendJson: (res, code, data) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(data));
      },
    });
    const dlReq = createFakeReq({
      url: "/api/platform/extensions/vision-demo/models/download",
      method: "POST",
      headers: { origin: "http://127.0.0.1:8787" },
    });
    dlReq._body = JSON.stringify({ includeOptional: true });
    const dlRes = createFakeRes();
    await routes(dlReq, dlRes, "/api/platform/extensions/vision-demo/models/download", new URLSearchParams());
    assert.equal(dlRes.statusCode, 200);
    const dlBody = JSON.parse(dlRes.bodyText());
    assert.equal(dlBody.ok, true);
    assert.equal(dlBody.downloaded, 1);
    assert.equal(extraDownloads, 1);
    assert.deepEqual(await readFile(path.join(extensionsDir, "vision-demo-data", "extra.onnx")), optModel);
  } finally {
    delete globalThis.__ttbLastVisionModelPath;
    await rm(tmp, { recursive: true, force: true });
  }
});

test("add-on updates strictly track the main branch, ignore other branches, and only trigger when version changes", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ttb-main-updates-"));
  try {
    const extensionsDir = path.join(tmp, "extensions");
    const COMMIT_C = "cccccccccccccccccccccccccccccccccccccccc";
    const COMMIT_DEV = "dddddddddddddddddddddddddddddddddddddddd";

    const makeSdkTar = async (label, version, extraText = "") => {
      const p = await buildTarball(tmp, {
        "index.mjs": `export default {\n  id: "main-tracker",\n  name: "Main Tracker",\n  version: "${version}",\n  description: "Tracks main branch",\n  handleAction: async () => ({ ok: true }),\n};\n`,
        ...(extraText ? { "README.md": extraText } : {}),
      }, { topDir: `main-tracker-${label}` });
      return readFile(p);
    };

    const tarV1 = await makeSdkTar("v1", "1.0.0", "v1 readme");
    // Same version on main (README edit only) -> MUST NOT trigger an update!
    const tarV1Docs = await makeSdkTar("v1-docs", "1.0.0", "updated readme only");
    // Bumped version on main -> MUST trigger an update!
    const tarV12 = await makeSdkTar("v12", "1.2.0", "v1.2 release");

    let mainState = { sha: COMMIT_A, version: "1.0.0" };
    // Another branch (`dev`) always has a newer version 9.9.9 -> MUST be ignored!
    const devState = { sha: COMMIT_DEV, version: "9.9.9" };
    const requestedBranches = [];

    const fakeFetcher = async (url) => {
      const { Readable } = await import("node:stream");
      const commitMatch = /\/api\.github\.com\/repos\/acme\/main-tracker\/commits\/([^/?#]+)/.exec(url);
      if (commitMatch) {
        const branch = decodeURIComponent(commitMatch[1]);
        requestedBranches.push(branch);
        if (branch === "main") return { ok: true, status: 200, json: async () => ({ sha: mainState.sha }) };
        if (branch === "dev") return { ok: true, status: 200, json: async () => ({ sha: devState.sha }) };
        return { ok: false, status: 404, json: async () => ({}) };
      }
      if (url === "https://api.github.com/repos/acme/main-tracker") {
        return { ok: true, status: 200, json: async () => ({ description: "Main tracker repo" }) };
      }
      if (url.startsWith("https://raw.githubusercontent.com/acme/main-tracker/")) {
        if (url.endsWith(`/${COMMIT_A}/index.mjs`)) {
          return { ok: true, status: 200, text: async () => `export default { id: "main-tracker", name: "Main Tracker", version: "1.0.0" };` };
        }
        if (url.endsWith(`/${COMMIT_B}/index.mjs`)) {
          return { ok: true, status: 200, text: async () => `export default { id: "main-tracker", name: "Main Tracker", version: "1.0.0" };` };
        }
        if (url.endsWith(`/${COMMIT_C}/index.mjs`)) {
          return { ok: true, status: 200, text: async () => `export default { id: "main-tracker", name: "Main Tracker", version: "1.2.0" };` };
        }
        return { ok: false, status: 404, text: async () => "" };
      }
      if (url.endsWith(`/tar.gz/${COMMIT_A}`)) {
        return { ok: true, status: 200, headers: new Headers({ "content-length": String(tarV1.length) }), body: Readable.from([tarV1]) };
      }
      if (url.endsWith(`/tar.gz/${COMMIT_B}`)) {
        return { ok: true, status: 200, headers: new Headers({ "content-length": String(tarV1Docs.length) }), body: Readable.from([tarV1Docs]) };
      }
      if (url.endsWith(`/tar.gz/${COMMIT_C}`)) {
        return { ok: true, status: 200, headers: new Headers({ "content-length": String(tarV12.length) }), body: Readable.from([tarV12]) };
      }
      return { ok: false, status: 404, headers: new Headers(), body: null };
    };

    const host = createPlatformExtensionHost({ platformService: { getSnapshot: () => null }, extensionsDir });
    const localCatalogPath = path.join(tmp, "config", "extensions.local.json");
    // Registered entry with NO hardcoded commit -> dynamically resolves & tracks `main`!
    // Plus a local non-main test entry (`ref: "dev"`) which must be ignored by checkForUpdates().
    await mkdir(path.dirname(localCatalogPath), { recursive: true });
    await writeFile(localCatalogPath, JSON.stringify({
      extensions: [{
        id: "dev-branch-addon",
        kind: "sdk",
        version: "1.0.0",
        name: "Dev Branch Addon",
        repository: "acme/main-tracker",
        ref: "dev",
        commit: COMMIT_A,
      }],
    }), "utf8");

    const installer = createExtensionInstaller({
      rootDir: tmp,
      extensionsDir,
      extensionHost: host,
      catalog: [{
        id: "main-tracker",
        kind: "sdk",
        name: "Main Tracker",
        repository: "acme/main-tracker",
      }],
      localCatalogPath,
      fetcher: fakeFetcher,
    });

    // 1. Install dynamically resolves `main` (v1.0.0)
    const inst = await installer.install("main-tracker");
    assert.equal(inst.installed, true);
    assert.equal(inst.version, "1.0.0");
    assert.equal(inst.commit, COMMIT_A);
    assert.ok(requestedBranches.every(b => b === "main"), `Only 'main' must ever be queried, saw: ${requestedBranches.join(",")}`);

    // 2. Push commit B to `main` with SAME version "1.0.0" (README change) -> MUST NOT trigger update!
    mainState = { sha: COMMIT_B, version: "1.0.0" };
    const checkSame = await installer.checkForUpdates({ force: true });
    assert.equal(checkSame.updatesAvailable, 0, "Commit on main without version change must NOT be flagged as an update");
    const availSame = checkSame.available.find(e => e.id === "main-tracker");
    assert.equal(availSame.update, false);
    assert.equal(availSame.installedVersion, "1.0.0");
    assert.equal(availSame.version, "1.0.0");
    // Non-main branch entry was skipped and never queried `dev`
    const devResult = checkSame.results.find(r => r.id === "dev-branch-addon");
    assert.equal(devResult.skipped, true);
    assert.ok(requestedBranches.every(b => b === "main"), `Non-main branches must be ignored, saw: ${requestedBranches.join(",")}`);

    // 3. Push commit C to `main` with bumped version "1.2.0" -> check-updates API detects update!
    mainState = { sha: COMMIT_C, version: "1.2.0" };
    const routes = createPlatformRouteHandler({
      platformService: { getSnapshot: () => null },
      extensionHost: host,
      extensionInstaller: installer,
      isLocalControlRequest: () => true,
      getActiveBoardId: () => "default",
      getBoard: () => null,
      saveNewBoard: async () => {},
      persistBoardFull: async () => {},
      parseJsonBody: async (req) => JSON.parse(req._body || "{}"),
      sendJson: (res, code, data) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(data));
      },
    });
    const checkReq = createFakeReq({
      url: "/api/platform/extensions/check-updates",
      method: "POST",
      headers: { origin: "http://127.0.0.1:8787" },
    });
    checkReq._body = "{}";
    const checkRes = createFakeRes();
    await routes(checkReq, checkRes, "/api/platform/extensions/check-updates", new URLSearchParams());
    assert.equal(checkRes.statusCode, 200);
    const checkBody = JSON.parse(checkRes.bodyText());
    assert.equal(checkBody.updatesAvailable, 1);
    const availNew = checkBody.available.find(e => e.id === "main-tracker");
    assert.equal(availNew.update, true);
    assert.equal(availNew.installedVersion, "1.0.0");
    assert.equal(availNew.version, "1.2.0");
    assert.equal(availNew.commit, COMMIT_C);

    // 4. Install update -> downloads exact COMMIT_C (v1.2.0) and clears update flag
    const upd = await installer.install("main-tracker");
    assert.equal(upd.updated, true);
    assert.equal(upd.commit, COMMIT_C);
    assert.equal(upd.version, "1.2.0");
    const availAfter = (await installer.getAvailable()).find(e => e.id === "main-tracker");
    assert.equal(availAfter.update, false);
    assert.equal(availAfter.installedVersion, "1.2.0");
    assert.equal(availAfter.version, "1.2.0");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("offline or hanging GitHub update checks never block startup or GET /api/platform/extensions", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ttb-offline-check-"));
  try {
    const extensionsDir = path.join(tmp, "extensions");
    let abortHanging = null;
    const offlineFetcher = async () => new Promise((_resolve, reject) => {
      abortHanging = () => reject(new Error("ENOTFOUND api.github.com"));
    });

    const host = createPlatformExtensionHost({ platformService: { getSnapshot: () => null }, extensionsDir });
    const installer = createExtensionInstaller({
      rootDir: tmp,
      extensionsDir,
      extensionHost: host,
      catalog: [{
        id: "offline-addon",
        kind: "sdk",
        version: "1.0.0",
        name: "Offline Addon",
        repository: "acme/offline-addon",
      }],
      localCatalogPath: path.join(tmp, "config", "extensions.local.json"),
      fetcher: offlineFetcher,
    });

    const routes = createPlatformRouteHandler({
      platformService: { getSnapshot: () => null },
      extensionHost: host,
      extensionInstaller: installer,
      isLocalControlRequest: () => true,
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

    // Even while GitHub hangs completely, GET /api/platform/extensions?check=1 MUST return immediately (< 250 ms)
    const t0 = Date.now();
    const res = createFakeRes();
    await routes(
      createFakeReq({ url: "/api/platform/extensions?check=1", method: "GET" }),
      res,
      "/api/platform/extensions",
      new URLSearchParams("check=1"),
    );
    const elapsedMs = Date.now() - t0;
    assert.equal(res.statusCode, 200);
    assert.ok(elapsedMs < 250, `Expected non-blocking response (<250ms), took ${elapsedMs}ms`);
    const body = JSON.parse(res.bodyText());
    assert.equal(body.ok, true);
    assert.equal(body.checkingUpdates, true);
    assert.equal(body.available.length, 1);

    // Abort the hung network call and verify checkForUpdates resolves cleanly with failed=1 and never throws
    abortHanging?.();
    await new Promise(r => setTimeout(r, 20));
    const immediateOfflineInstaller = createExtensionInstaller({
      rootDir: tmp,
      extensionsDir,
      extensionHost: host,
      catalog: [{ id: "offline-addon", kind: "sdk", version: "1.0.0", name: "Offline Addon", repository: "acme/offline-addon" }],
      localCatalogPath: path.join(tmp, "config", "extensions.local.json"),
      fetcher: async () => { throw new Error("getaddrinfo ENOTFOUND api.github.com"); },
    });
    const resOffline = await immediateOfflineInstaller.checkForUpdates({ force: true, background: true });
    assert.equal(resOffline.updatesAvailable, 0);
    assert.equal(resOffline.failed, 1);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("local Git folder add-ons require a Git repo, support branch selection, track main version updates, and Remove never deletes the user's folder", async () => {
  const { execFileSync } = await import("node:child_process");
  const git = (cwd, args) => execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdio: "pipe",
  }).toString("utf8").trim();

  const tmp = await mkdtemp(path.join(os.tmpdir(), "ttb-local-folder-addon-"));
  try {
    const extensionsDir = path.join(tmp, "extensions");
    const boardStorageDir = path.join(tmp, "config", "boards");
    const boardAssetsDir = path.join(boardStorageDir, "assets");
    const resourcesDir = path.join(tmp, "resources");
    const localCatalogPath = path.join(tmp, "config", "extensions.local.json");
    await mkdir(extensionsDir, { recursive: true });
    await mkdir(boardStorageDir, { recursive: true });
    await mkdir(boardAssetsDir, { recursive: true });
    await mkdir(resourcesDir, { recursive: true });

    // 0. Non-Git folder MUST be rejected (422)
    const plainDir = path.join(tmp, "my-projects", "not-a-git-repo");
    await mkdir(plainDir, { recursive: true });
    await writeFile(
      path.join(plainDir, "index.mjs"),
      `export default { id: "plain", name: "Plain", version: "1.0.0", handleAction: async () => ({}) };\n`,
      "utf8",
    );

    // 1. External SDK Git repository with TWO branches: `main` (v1.0.0) and `feat/beta` (v1.1.0-beta)
    const extSdkSrc = path.join(tmp, "my-projects", "dice-local");
    await mkdir(extSdkSrc, { recursive: true });
    git(extSdkSrc, ["init", "-b", "main"]);
    await writeFile(
      path.join(extSdkSrc, "index.mjs"),
      `export default { id: "dice-local", name: "Dice Local", version: "1.0.0", description: "Local SDK", handleAction: async () => ({ branch: "main" }) };\n`,
      "utf8",
    );
    git(extSdkSrc, ["add", "."]);
    git(extSdkSrc, ["commit", "-m", "v1.0.0 on main"]);
    git(extSdkSrc, ["checkout", "-b", "feat/beta"]);
    await writeFile(
      path.join(extSdkSrc, "index.mjs"),
      `export default { id: "dice-local", name: "Dice Local", version: "1.1.0-beta", description: "Beta branch", handleAction: async () => ({ branch: "feat/beta" }) };\n`,
      "utf8",
    );
    git(extSdkSrc, ["add", "."]);
    git(extSdkSrc, ["commit", "-m", "v1.1.0-beta on feat/beta"]);
    // Stay checked out on `main` to verify installing `feat/beta` does NOT mutate working tree!
    git(extSdkSrc, ["checkout", "main"]);

    // 2. External Board Package Git repository (`main`, v2.0 -> later bumped to v2.1)
    const extBpSrc = path.join(tmp, "my-projects", "dungeon-local");
    await mkdir(path.join(extBpSrc, "config", "boards", "assets"), { recursive: true });
    git(extBpSrc, ["init", "-b", "main"]);
    await writeFile(path.join(extBpSrc, "config", "boards", "assets", "dungeon.png"), "PNG_LOCAL_V1", "utf8");
    const writeBpManifest = (ver) => writeFile(path.join(extBpSrc, "package.json"), JSON.stringify({
      schema: BOARD_PACKAGE_SCHEMA,
      version: ver,
      boardId: "dungeon-local",
      board: {
        boardId: "dungeon-local",
        metadata: { name: `Dungeon Local ${ver}`, imageSrc: "/config/boards/assets/dungeon.png" },
        roomCatalog: [],
        roomClusters: [],
      },
      boardImagePath: "config/boards/assets/dungeon.png",
      resourcePaths: [],
    }), "utf8");
    await writeBpManifest("2.0");
    git(extBpSrc, ["add", "."]);
    git(extBpSrc, ["commit", "-m", "board package v2.0"]);

    // 3. In-place Git developer folder sitting directly inside extensions/in-place-dev/
    const inPlaceDir = path.join(extensionsDir, "in-place-dev");
    await mkdir(inPlaceDir, { recursive: true });
    git(inPlaceDir, ["init", "-b", "main"]);
    await writeFile(
      path.join(inPlaceDir, "index.mjs"),
      `export default { id: "in-place-dev", name: "In Place Dev", version: "0.5.0", handleAction: async () => ({ ok: true }) };\n`,
      "utf8",
    );
    git(inPlaceDir, ["add", "."]);
    git(inPlaceDir, ["commit", "-m", "in-place v0.5.0"]);

    const adapter = createBoardPackageAddonAdapter({
      rootDir: tmp,
      boardStorageDir,
      boardAssetsDir,
      resourcesDir,
    });
    const host = createPlatformExtensionHost({
      platformService: { getSnapshot: () => null },
      extensionsDir,
      isExtensionDisabled: (id) => readDisabledDeveloperAddonIds(localCatalogPath).includes(String(id || "").toLowerCase()),
    });
    await host.discoverDirectory();
    assert.equal(host.has("in-place-dev"), true);

    const installer = createExtensionInstaller({
      rootDir: tmp,
      extensionsDir,
      extensionHost: host,
      boardPackageAdapter: adapter,
      catalog: [],
      localCatalogPath,
    });

    let isLocal = false;
    const routes = createPlatformRouteHandler({
      platformService: { getSnapshot: () => null },
      extensionHost: host,
      extensionInstaller: installer,
      isLocalControlRequest: () => isLocal,
      getActiveBoardId: () => "default",
      getBoard: () => null,
      saveNewBoard: async () => {},
      persistBoardFull: async () => {},
      parseJsonBody: async (req) => JSON.parse(req._body || "{}"),
      sendJson: (res, code, data) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(data));
      },
    });
    const sameOrigin = { origin: "http://127.0.0.1:8787" };

    // Remote client blocked from local Git folder endpoints
    const remReq = createFakeReq({ url: "/api/platform/extensions/local-folder", method: "POST", headers: sameOrigin });
    remReq._body = JSON.stringify({ path: extSdkSrc, branch: "main" });
    const remRes = createFakeRes();
    await routes(remReq, remRes, "/api/platform/extensions/local-folder", new URLSearchParams());
    assert.equal(remRes.statusCode, 403);

    isLocal = true;

    // Non-Git folder rejected with 422 on both inspect and install
    const badInfoReq = createFakeReq({ url: "/api/platform/extensions/local-git-info", method: "POST", headers: sameOrigin });
    badInfoReq._body = JSON.stringify({ path: plainDir });
    const badInfoRes = createFakeRes();
    await routes(badInfoReq, badInfoRes, "/api/platform/extensions/local-git-info", new URLSearchParams());
    assert.equal(badInfoRes.statusCode, 422);

    // Inspect valid local Git repo -> returns both branches with defaultBranch='main'
    const infoReq = createFakeReq({ url: "/api/platform/extensions/local-git-info", method: "POST", headers: sameOrigin });
    infoReq._body = JSON.stringify({ path: extSdkSrc });
    const infoRes = createFakeRes();
    await routes(infoReq, infoRes, "/api/platform/extensions/local-git-info", new URLSearchParams());
    assert.equal(infoRes.statusCode, 200);
    const gitInfo = JSON.parse(infoRes.bodyText());
    assert.equal(gitInfo.isGitRepo, true);
    assert.equal(gitInfo.defaultBranch, "main");
    assert.ok(gitInfo.branches.includes("main"));
    assert.ok(gitInfo.branches.includes("feat/beta"));

    // Install external SDK repo explicitly from `feat/beta` while user's working tree stays on `main`!
    const addSdkReq = createFakeReq({ url: "/api/platform/extensions/local-folder", method: "POST", headers: sameOrigin });
    addSdkReq._body = JSON.stringify({ path: extSdkSrc, branch: "feat/beta" });
    const addSdkRes = createFakeRes();
    await routes(addSdkReq, addSdkRes, "/api/platform/extensions/local-folder", new URLSearchParams());
    assert.equal(addSdkRes.statusCode, 200);
    const addedSdk = JSON.parse(addSdkRes.bodyText());
    assert.equal(addedSdk.id, "dice-local");
    assert.equal(addedSdk.version, "1.1.0-beta");
    assert.equal(addedSdk.branch, "feat/beta");
    assert.equal(host.has("dice-local"), true);
    assert.equal(git(extSdkSrc, ["symbolic-ref", "--short", "HEAD"]), "main", "User's Git repo checkout must NOT be touched");
    const sdkAvail = addedSdk.available.find(e => e.id === "dice-local");
    assert.equal(sdkAvail.ref, "feat/beta");

    // Install external Board Package Git repo from `main` -> bump version to 2.1 on `main` -> checkForUpdates detects offline!
    const addBpReq = createFakeReq({ url: "/api/platform/extensions/local-folder", method: "POST", headers: sameOrigin });
    addBpReq._body = JSON.stringify({ path: extBpSrc, branch: "main" });
    const addBpRes = createFakeRes();
    await routes(addBpReq, addBpRes, "/api/platform/extensions/local-folder", new URLSearchParams());
    assert.equal(addBpRes.statusCode, 200);
    const addedBp = JSON.parse(addBpRes.bodyText());
    assert.equal(addedBp.kind, "board-package");
    assert.equal(addedBp.version, "2.0");
    assert.ok(await stat(path.join(boardStorageDir, "dungeon-local.json")));

    // Commit v2.1 on local `main` -> checkForUpdates detects update for `main`, skips `feat/beta`!
    await writeBpManifest("2.1");
    git(extBpSrc, ["add", "."]);
    git(extBpSrc, ["commit", "-m", "board package v2.1"]);
    const updCheck = await installer.checkForUpdates({ force: true });
    assert.equal(updCheck.updatesAvailable, 1);
    const bpUpdEntry = updCheck.available.find(e => e.id === "dungeon-local");
    assert.equal(bpUpdEntry.update, true);
    assert.equal(bpUpdEntry.installedVersion, "2.0");
    assert.equal(bpUpdEntry.version, "2.1");
    // Hot-update local board package with NO restart!
    const bpUpdated = await installer.install("dungeon-local");
    assert.equal(bpUpdated.updated, true);
    assert.equal(bpUpdated.restartRequired, false);
    assert.equal(bpUpdated.version, "2.1");

    // Remove external SDK add-on -> unregisters & removes TT-Beamer copy, ORIGINAL GIT REPO UNTOUCHED!
    const rmSdk = await installer.forgetCustom("dice-local");
    assert.equal(rmSdk.removed, true);
    assert.equal(rmSdk.localFolderPreserved, true);
    assert.equal(host.has("dice-local"), false);
    assert.ok(await stat(path.join(extSdkSrc, ".git")), "Original external SDK Git repo must NEVER be deleted");

    // Remove external Board Package add-on -> removes imported board, ORIGINAL GIT REPO UNTOUCHED!
    const rmBp = await installer.forgetCustom("dungeon-local");
    assert.equal(rmBp.removed, true);
    assert.equal(rmBp.localFolderPreserved, true);
    await assert.rejects(() => stat(path.join(boardStorageDir, "dungeon-local.json")));
    assert.ok(await stat(path.join(extBpSrc, ".git")), "Original external Board Package Git repo must NEVER be deleted");

    // Remove in-place Git developer folder inside extensions/in-place-dev/ -> unregisters + disables auto-load, FOLDER UNTOUCHED!
    const rmInPlace = await installer.forgetCustom("in-place-dev");
    assert.equal(rmInPlace.removed, true);
    assert.equal(rmInPlace.localFolderPreserved, true);
    assert.equal(host.has("in-place-dev"), false);
    assert.ok(await stat(path.join(inPlaceDir, ".git")), "In-place Git developer folder inside extensions/ must NEVER be deleted");
    assert.ok(readDisabledDeveloperAddonIds(localCatalogPath).includes("in-place-dev"));

    // Simulated restart: fresh host skips disabled in-place folder!
    const hostAfterRestart = createPlatformExtensionHost({
      platformService: { getSnapshot: () => null },
      extensionsDir,
      isExtensionDisabled: (id) => readDisabledDeveloperAddonIds(localCatalogPath).includes(String(id || "").toLowerCase()),
    });
    await hostAfterRestart.discoverDirectory();
    assert.equal(hostAfterRestart.has("in-place-dev"), false, "Removed in-place folder must stay disabled across restarts");

    // Re-adding that same in-place Git folder via addLocalFolder re-enables and loads it immediately!
    const reAdded = await installer.addLocalFolder({ folderPath: inPlaceDir, branch: "main" });
    assert.equal(reAdded.installed, true);
    assert.equal(host.has("in-place-dev"), true);
    assert.equal(readDisabledDeveloperAddonIds(localCatalogPath).includes("in-place-dev"), false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("SDK v1.1.0 printed-board descriptor: rooms, clusters, dynamic imageSrc, hideRoomLabels, showPlatformFeatures, and validation", () => {
  assert.equal(ADDON_SDK_VERSION, "1.3.0");

  const hexPoly = [
    [0.10, 0.20], [0.14, 0.18], [0.18, 0.20],
    [0.18, 0.26], [0.14, 0.28], [0.10, 0.26],
  ];
  const manifest = defineAddon({
    id: "london-detective",
    name: "London Detective",
    version: "1.0.0",
    board: {
      id: "london-detective",
      name: "London Detective",
      calibrationMode: "board",
      hasCustomStage: false,
      hideClassicBoardPanels: false,
      hideRoomLabels: true,
      showPlatformFeatures: true,
      imageSrc: "/extensions/london-detective/api/board.png",
      imageWidth: 2048,
      imageHeight: 1536,
      rooms: [
        { id: "hex-a1", name: "Gaslight Square", polygon: hexPoly, x: 0.14, y: 0.23 },
        { id: "hex-b1", name: "Canal Lock", x: 0.30, y: 0.25, radius: 0.04 },
      ],
      clusters: [
        { clusterId: "east-end", name: "East End", roomIds: ["hex-a1", "hex-b1", "nonexistent"] },
      ],
    },
    dashboardModule: "/extensions/london-detective/client/dashboard.js",
    outputModule: "/extensions/london-detective/client/output.js",
    handleAction: async () => ({ ok: true }),
  });

  assert.equal(manifest.sdkVersion, ADDON_SDK_VERSION);
  assert.equal(manifest.board.calibrationMode, "board");
  assert.equal(manifest.board.hasCustomStage, false);
  assert.equal(manifest.board.hideClassicBoardPanels, false);
  assert.equal(manifest.board.hideRoomLabels, true);
  assert.equal(manifest.board.showPlatformFeatures, true);
  assert.equal(manifest.board.imageSrc, "/extensions/london-detective/api/board.png");
  assert.equal(manifest.board.rooms.length, 2);
  assert.equal(manifest.board.clusters.length, 1);
  assert.deepEqual(manifest.board.clusters[0].roomIds, ["hex-a1", "hex-b1"]);

  const virtual = buildVirtualAddonBoard(manifest);
  assert.equal(virtual.metadata.imageSrc, "/extensions/london-detective/api/board.png");
  assert.equal(virtual.metadata.imageWidth, 2048);
  assert.equal(virtual.metadata.imageHeight, 1536);
  assert.equal(virtual.roomCatalog.length, 2);
  assert.deepEqual(virtual.roomCatalog[0].polygon, hexPoly);
  assert.equal(virtual.roomClusters.length, 1);
  assert.equal(virtual.playAreas.length, 1, "Boards declaring rooms must get a full-board default playArea");
  assert.equal(virtual.platform.features.measuringTools, true, "showPlatformFeatures: true must enable modular tools");
  assert.equal(virtual.platform.addon.board.hideRoomLabels, true);

  // Reject escaping board.imageSrc outside /extensions/<id>/
  const bad = validateAddonManifest({
    id: "london-detective",
    name: "London Detective",
    version: "1.0.0",
    board: { imageSrc: "/config/ai-credentials.local.json" },
    handleAction: async () => ({}),
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some(e => e.includes("`board.imageSrc`")));
});

test("SDK v1.1.0 server primitives: createAddonStorage, readRawBody/readJsonBody/sendJson, createSseHub, and media MIME types", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ttb-sdk11-server-"));
  try {
    // 1. Sandboxed atomic storage inside extensions/<id>-data/
    const storage = createAddonStorage("my-game", tmp);
    assert.deepEqual(await storage.readJson("missing.json", { round: 1 }), { round: 1 });
    await storage.writeJson("saves/session.json", { round: 3, active: "holmes" });
    assert.equal(await storage.exists("saves/session.json"), true);
    assert.deepEqual(await storage.readJson("saves/session.json"), { round: 3, active: "holmes" });

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    await storage.writeFile("board.png", pngBytes);
    assert.deepEqual(await storage.readFile("board.png"), pngBytes);
    const rootFiles = await storage.listFiles();
    assert.ok(rootFiles.includes("board.png"));
    assert.equal(await storage.deleteFile("board.png"), true);
    assert.equal(await storage.exists("board.png"), false);
    // Path traversal must be rejected
    assert.throws(() => storage.resolvePath("../secrets.json"), /invalid storage path|escapes/i);
    assert.throws(() => storage.resolvePath("/etc/passwd"), /invalid storage path|escapes/i);

    // 2. readRawBody / readJsonBody / sendJson
    const makeStreamReq = (chunks) => {
      const req = new EventEmitter();
      req.resume = () => {};
      req[Symbol.asyncIterator] = async function* () {
        for (const c of chunks) yield Buffer.isBuffer(c) ? c : Buffer.from(c);
      };
      return req;
    };
    const raw = await readRawBody(makeStreamReq(["hello ", "world"]), { maxBytes: 32 });
    assert.equal(raw.toString("utf8"), "hello world");
    await assert.rejects(
      () => readRawBody(makeStreamReq(["0123456789", "0123456789"]), { maxBytes: 12 }),
      (err) => err?.statusCode === 413,
    );
    const parsed = await readJsonBody(makeStreamReq(['{"turn":2}']));
    assert.deepEqual(parsed, { turn: 2 });
    await assert.rejects(
      () => readJsonBody(makeStreamReq(["{not-json"])),
      (err) => err?.statusCode === 400,
    );
    const jRes = createFakeRes();
    sendJson(jRes, 201, { ok: true, id: "x" });
    assert.equal(jRes.statusCode, 201);
    assert.equal(JSON.parse(jRes.bodyText()).id, "x");

    // 3. createSseHub broadcast, initial event, disconnect cleanup, closeAll
    const hub = createSseHub({ heartbeatMs: 0, maxClients: 2 });
    const req1 = new EventEmitter();
    const res1 = createFakeRes();
    const req2 = new EventEmitter();
    const res2 = createFakeRes();
    assert.equal(hub.subscribe(req1, res1, { initialEvent: "state", initialData: { round: 1 } }), true);
    assert.equal(hub.subscribe(req2, res2), true);
    assert.equal(hub.clientCount(), 2);
    // Max client cap rejects 3rd subscriber with 503
    const req3 = new EventEmitter();
    const res3 = createFakeRes();
    hub.subscribe(req3, res3);
    assert.equal(res3.statusCode, 503);
    assert.equal(hub.clientCount(), 2);

    hub.broadcast("turn", { player: "jack" });
    assert.match(res1.bodyText(), /event: state\ndata: \{"round":1\}/);
    assert.match(res1.bodyText(), /event: turn\ndata: \{"player":"jack"\}/);
    assert.match(res2.bodyText(), /event: turn\ndata: \{"player":"jack"\}/);
    req1.emit("close");
    assert.equal(hub.clientCount(), 1);
    hub.closeAll();
    assert.equal(hub.clientCount(), 0);
    assert.equal(res2.writableEnded, true);

    // 4. createStaticAssetHandler serves audio/video assets cleanly
    const pageDir = path.join(tmp, "page");
    await mkdir(pageDir, { recursive: true });
    await writeFile(path.join(pageDir, "horn.mp3"), Buffer.from("ID3FAKE"));
    await writeFile(path.join(pageDir, "fx.webm"), Buffer.from("WEBMFAKE"));
    const handler = createStaticAssetHandler({ baseUrl: "/extensions/soundboard/", rootDir: pageDir });
    const mp3Res = createFakeRes();
    await handler(createFakeReq({ method: "GET", url: "/extensions/soundboard/horn.mp3" }), mp3Res);
    assert.equal(mp3Res.statusCode, 200);
    assert.equal(mp3Res.headers["Content-Type"], "audio/mpeg");
    const webmRes = createFakeRes();
    await handler(createFakeReq({ method: "GET", url: "/extensions/soundboard/fx.webm" }), webmRes);
    assert.equal(webmRes.statusCode, 200);
    assert.equal(webmRes.headers["Content-Type"], "video/webm");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("SDK v1.1.0 hostApi.storage, hostApi.board(), POST /api/platform/tts/speak, and client canvas overlay isolation", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ttb-sdk11-host-"));
  try {
    const extensionsDir = path.join(tmp, "extensions");
    await mkdir(extensionsDir, { recursive: true });
    const boardStateByBoard = { "hex-demo": { turn: 1 } };
    const platformService = {
      getSnapshot: (bid) => ({ boardId: bid, boardState: { ...(boardStateByBoard[bid] || {}) } }),
      getBoardState: (bid) => ({ ...(boardStateByBoard[bid] || {}) }),
      patchBoardState: (bid, patch) => {
        boardStateByBoard[bid] = { ...(boardStateByBoard[bid] || {}), ...patch };
        return { boardState: boardStateByBoard[bid], snapshot: platformService.getSnapshot(bid) };
      },
      setHighlights: () => [],
      upsertStamp: () => null,
      removeStamp: () => null,
      getOcclusionMasks: () => [],
      getTrackedMarkers: () => [],
      checkLineOfSight: () => null,
    };
    const spoken = [];
    const host = createPlatformExtensionHost({
      platformService,
      extensionsDir,
      aiTtsService: {
        speak: async (opts) => {
          spoken.push(opts);
          return { ok: true, synthesized: true, text: opts.text, audioUrl: "/tmp/line.wav" };
        },
      },
    });

    let initStorageWorked = false;
    await host.register(defineAddon({
      id: "hex-demo",
      name: "Hex Demo",
      version: "1.0.0",
      board: { id: "hex-demo", name: "Hex Demo", hasCustomStage: false, calibrationMode: "board" },
      dashboardModule: "/extensions/hex-demo/dash.js",
      async init(hostApi) {
        await hostApi.storage.writeJson("boot.json", { ready: true });
        const b = hostApi.board("hex-demo");
        b.patchBoardState({ booted: true });
        initStorageWorked = (await hostApi.storage.readJson("boot.json"))?.ready === true;
      },
      handleAction: async () => ({ ok: true }),
      async handleRequest(req, res, hostApi) {
        const pathname = new URL(req.url, "http://localhost").pathname;
        if (pathname === "/extensions/hex-demo/api/advance" && req.method === "POST") {
          const b = hostApi.board("hex-demo");
          const next = (Number(b.getBoardState().turn) || 1) + 1;
          b.patchBoardState({ turn: next });
          return sendJson(res, 200, { ok: true, turn: next });
        }
        res.writeHead(404).end();
      },
    }));

    // Call handleRequest -> awaits async init() automatically, then mutates boardState via hostApi.board()
    const advReq = createFakeReq({ url: "/extensions/hex-demo/api/advance", method: "POST" });
    const advRes = createFakeRes();
    const handled = await host.handleRequest(advReq, advRes);
    assert.equal(handled, true);
    assert.equal(advRes.statusCode, 200);
    assert.equal(initStorageWorked, true);
    assert.equal(boardStateByBoard["hex-demo"].booted, true);
    assert.equal(boardStateByBoard["hex-demo"].turn, 2);

    // POST /api/platform/tts/speak invokes host.speak()
    const routes = createPlatformRouteHandler({
      platformService,
      extensionHost: host,
      isLocalControlRequest: () => true,
      getActiveBoardId: () => "hex-demo",
      getBoard: () => null,
      saveNewBoard: async () => {},
      persistBoardFull: async () => {},
      parseJsonBody: async (req) => JSON.parse(req._body || "{}"),
      sendJson: (res, code, data) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(data));
      },
    });
    const ttsReq = createFakeReq({ url: "/api/platform/tts/speak", method: "POST", headers: { origin: "http://127.0.0.1:8787" } });
    ttsReq._body = JSON.stringify({ text: "Night falls over Whitechapel.", language: "en" });
    const ttsRes = createFakeRes();
    await routes(ttsReq, ttsRes, "/api/platform/tts/speak", new URLSearchParams());
    assert.equal(ttsRes.statusCode, 200);
    assert.equal(JSON.parse(ttsRes.bodyText()).synthesized, true);
    assert.equal(spoken[0].text, "Night falls over Whitechapel.");

    // Client canvas overlay registry: zIndex ordering, board scoping, error isolation, and HUD registration
    const registry = ensureAddonCanvasRegistry();
    const order = [];
    const u1 = registry.registerOverlay("hex-demo", () => { order.push("top"); }, { zIndex: 10 });
    const u2 = registry.registerOverlay("hex-demo", () => { order.push("throw"); throw new Error("boom"); }, { zIndex: 5 });
    const u3 = registry.registerOverlay("hex-demo", () => { order.push("base"); }, { zIndex: 1 });
    const u4 = registry.registerOverlay("other-board", () => { order.push("wrong-board"); });
    const mockCtx = { saves: 0, restores: 0, save() { this.saves++; }, restore() { this.restores++; } };
    const drew = registry.drawOverlays(mockCtx, { boardId: "hex-demo", width: 1000, height: 800, now: 100, output: false });
    assert.equal(drew, true);
    assert.deepEqual(order, ["base", "throw", "top"]);
    assert.equal(mockCtx.saves, 3);
    assert.equal(mockCtx.restores, 3);

    assert.equal(registry.hasActiveHud("hex-demo"), false);
    const uHud = registry.registerHud("hex-demo", () => true);
    assert.equal(registry.hasActiveHud("hex-demo"), true);
    assert.equal(registry.hasActiveHud("other-board"), false);
    assert.equal(registry.drawHud({ ctx: mockCtx, boardId: "hex-demo", width: 1920, height: 1080, output: true }), true);
    u1(); u2(); u3(); u4(); uHud();
    assert.equal(registry.hasActiveHud("hex-demo"), false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("SDK v1.2.0 native board animations (coded, gif, mp4, audio under /extensions/<id>/), disableBuiltinRoomClick, and Firefox-safe image reload", async () => {
  // 1. Server SDK: roomFx / insideFx / outsideFx / defaultAnimations / playAreas + disableBuiltinRoomClick defaults
  const hexPoly = [[0.1, 0.1], [0.2, 0.1], [0.2, 0.2], [0.1, 0.2]];
  const manifest = defineAddon({
    id: "fx-addon",
    name: "FX Addon",
    version: "1.0.0",
    board: {
      id: "fx-addon",
      name: "FX Addon",
      hasCustomStage: false,
      calibrationMode: "board",
      hideClassicBoardPanels: true,
      rooms: [{ id: "r1", name: "Keep", polygon: hexPoly }],
      playAreas: [{ id: "main-area", name: "Main", polygon: [[0, 0], [1, 0], [1, 1], [0, 1]] }],
      roomFx: {
        selectedAnimationId: "torch",
        animations: [
          {
            id: "torch",
            name: "Torch",
            assetType: "gif",
            assetRef: "/extensions/fx-addon/media/torch.gif",
            soundAssetRef: "/extensions/fx-addon/media/torch.mp3",
          },
          {
            id: "glow",
            name: "Glow",
            assetType: "coded",
            assetRef: "heat",
          },
        ],
      },
      outsideFx: {
        enabled: true,
        selectedAnimationId: "blizzard",
        animations: [
          {
            id: "blizzard",
            name: "Blizzard",
            assetType: "mp4",
            assetRef: "/extensions/fx-addon/media/blizzard.mp4",
            soundAssetRef: "/extensions/fx-addon/media/wind.ogg",
          },
        ],
      },
      insideFx: [
        { id: "quake", name: "Quake", assetType: "coded", assetRef: "hull-flicker" },
      ],
      defaultAnimations: [
        { scope: "room", type: "torch", roomId: "r1", soundAssetRef: "/extensions/fx-addon/media/torch.mp3" },
      ],
    },
    dashboardModule: "/extensions/fx-addon/dash.js",
    handleAction: async () => ({ ok: true }),
  });

  assert.equal(manifest.board.disableBuiltinRoomClick, true, "Defaults to true when hideClassicBoardPanels is true");
  const virtual = buildVirtualAddonBoard(manifest);
  assert.equal(virtual.playAreas[0].id, "main-area");
  assert.equal(virtual.selectedPlayAreaId, "main-area");
  assert.equal(virtual.roomFx.animations.length, 2);
  assert.equal(virtual.roomFx.animations[0].assetRef, "/extensions/fx-addon/media/torch.gif");
  assert.equal(virtual.roomFx.animations[0].soundAssetRef, "/extensions/fx-addon/media/torch.mp3");
  assert.equal(virtual.outsideFx.enabled, true);
  assert.equal(virtual.outsideFx.animations[0].assetRef, "/extensions/fx-addon/media/blizzard.mp4");
  assert.equal(virtual.insideFx.animations.length, 1);
  assert.equal(virtual.defaultAnimations.length, 1);
  assert.equal(virtual.defaultAnimations[0].boardId, "fx-addon");

  // Hybrid board with hideClassicBoardPanels: false defaults disableBuiltinRoomClick to false, and honors explicit override
  const hybrid = defineAddonBoard("fx-addon", { id: "fx-addon", hideClassicBoardPanels: false });
  assert.equal(hybrid.disableBuiltinRoomClick, false);
  const hybridLocked = defineAddonBoard("fx-addon", { id: "fx-addon", hideClassicBoardPanels: false, disableBuiltinRoomClick: true });
  assert.equal(hybridLocked.disableBuiltinRoomClick, true);

  // Security validation: reject cross-addon or traversal paths in native animations
  const badAnim = validateAddonManifest({
    id: "fx-addon",
    name: "FX Addon",
    version: "1.0.0",
    board: {
      roomFx: {
        animations: [
          { id: "evil-gif", assetType: "gif", assetRef: "/extensions/other-addon/steal.gif" },
          { id: "evil-snd", assetType: "coded", assetRef: "heat", soundAssetRef: "/extensions/fx-addon/../secret.mp3" },
        ],
      },
    },
    handleAction: async () => ({}),
  });
  assert.equal(badAnim.ok, false);
  assert.ok(badAnim.errors.some(e => e.includes("assetRef")));
  assert.ok(badAnim.errors.some(e => e.includes("soundAssetRef")));

  // 2. Runtime asset-ref & sound normalizers accept /extensions/<id>/... and reject traversal
  const refsSandbox = { window: {}, Array, String, Set, Boolean };
  vm.runInNewContext(await readFile(new URL("../src/app/runtime/state/runtime-asset-refs.js", import.meta.url), "utf8"), refsSandbox);
  refsSandbox.window.TT_BEAMER_RUNTIME_ASSET_REFS.init({
    ALL_CODED_EFFECT_TYPES: ["heat", "hull-flicker", "outside-space"],
    normalizeRoomAssetType: (t) => t || "coded",
    normalizeInsideAssetType: (t) => t || "coded",
    normalizeOutsideAssetType: (t) => t || "coded",
    getOutsideResourceAssets: () => ["/resources/animations/fire.gif", "/resources/animations/space.mp4"],
  });
  const refsApi = refsSandbox.window.TT_BEAMER_RUNTIME_ASSET_REFS;
  assert.equal(
    refsApi.normalizeRoomAssetRefForType("gif", "/extensions/fx-addon/media/torch.gif"),
    "/extensions/fx-addon/media/torch.gif",
  );
  assert.equal(
    refsApi.normalizeOutsideAssetRefForType("mp4", "/extensions/fx-addon/media/blizzard.mp4"),
    "/extensions/fx-addon/media/blizzard.mp4",
  );
  assert.equal(
    refsApi.normalizeRoomAssetRefForType("gif", "/extensions/fx-addon/../escape.gif"),
    "/resources/animations/fire.gif",
  );

  // 3. Firefox-safe sdk.surface.refresh({ reloadImage: true }): onRefreshBoard runs FIRST, then cache-busted src is set
  const eventsOrder = [];
  const fakeImg = {
    _src: "/extensions/fx-addon/api/board.png",
    listeners: new Map(),
    getAttribute(k) { return k === "src" ? this._src : null; },
    set src(val) {
      this._src = val;
      eventsOrder.push(`img.src=${val}`);
      const fn = this.listeners.get("load");
      if (fn) { this.listeners.delete("load"); fn(); }
    },
    get src() { return this._src; },
    addEventListener(ev, fn) { this.listeners.set(ev, fn); },
    removeEventListener(ev) { this.listeners.delete(ev); },
  };
  const prevDocument = globalThis.document;
  globalThis.document = {
    getElementById: (id) => (id === "board-image" ? fakeImg : null),
    body: { dataset: {} },
  };
  try {
    const sdk = createAddonClientContext({
      addonId: "fx-addon",
      boardId: "fx-addon",
      onRefreshBoard: async () => {
        eventsOrder.push("onRefreshBoard");
        // Simulate same-board switchBoard reverting/leaving base URL before reloadImage runs
        fakeImg._src = "/extensions/fx-addon/api/board.png";
      },
    });
    await sdk.surface.refresh({ reloadImage: true });
    assert.equal(eventsOrder[0], "onRefreshBoard", "Board catalog refresh must settle BEFORE setting cache-busted image URL");
    assert.match(eventsOrder[1], /^img\.src=\/extensions\/fx-addon\/api\/board\.png\?_ttb_r=\d+-1$/);
    assert.match(fakeImg.src, /\?_ttb_r=\d+-1$/, "Final #board-image src must retain the unique cache-buster for Firefox");
    sdk.dispose();
  } finally {
    globalThis.document = prevDocument;
  }
});

test("Core multi-board SDK & Board Package add-ons: standalone package codec/asset resolution, editable multi-board SDK, cameraModels, and sub-extension uninstall cleanup", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ttb-core-addons-"));
  try {
    // 1. Standalone Board Package add-on with custom videoCodec & assets
    const pkgDir = path.join(tmp, "builtin-addons", "winter-board");
    await mkdir(path.join(pkgDir, "config", "boards", "assets"), { recursive: true });
    await mkdir(path.join(pkgDir, "resources", "animations"), { recursive: true });
    await writeFile(path.join(pkgDir, "config", "boards", "assets", "winter.png"), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    await writeFile(path.join(pkgDir, "resources", "animations", "snow.mp4"), Buffer.from("ftyp"));
    await writeFile(
      path.join(pkgDir, "package.json"),
      JSON.stringify({
        schema: "tt-beamer.board-package.v4",
        version: "1.0.0",
        boardId: "winter-board",
        boardImagePath: "config/boards/assets/winter.png",
        resourcePaths: ["resources/animations/snow.mp4"],
        board: {
          schema: "tt-beamer.board.v2",
          boardId: "winter-board",
          videoCodec: "h264",
          metadata: { name: "Winter Board", imageSrc: "/config/boards/assets/winter.png" },
          roomCatalog: [{ id: "r1", name: "Center", polygon: [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]] }],
        },
      }),
      "utf8",
    );
    const pkgValidation = await validateAddonDirectory(pkgDir);
    assert.equal(pkgValidation.ok, true, `Board Package validation failed: ${pkgValidation.errors.join("; ")}`);
    assert.equal(pkgValidation.kind, "board-package");

    const registry = createBuiltinAddonsRegistry({ rootDir: tmp });
    await registry.discover();
    assert.equal(registry.hasBoard("winter-board"), true);
    const loadedPkgBoard = registry.getBoard("winter-board");
    assert.equal(loadedPkgBoard.videoCodec, "h264");
    assert.ok(registry.resolveAssetFile("/config/boards/assets/winter.png"));
    assert.ok(registry.resolveAssetFile("/resources/animations/snow.mp4"));

    // Generic codec resolver must NEVER hardcode board names
    assert.equal(defaultCodecForBoard("frostpunk"), "vp9");
    assert.equal(defaultCodecForBoard("winter-board", loadedPkgBoard), "h264");
    assert.equal(readBuiltinBoardPackageSync(tmp, "winter-board")?.videoCodec, "h264");

    await mkdir(path.join(tmp, "config"), { recursive: true });
    await writeFile(path.join(tmp, "config", "active-board.json"), JSON.stringify({ boardId: "winter-board" }), "utf8");
    assert.equal(await resolveEffectiveCodec({ rootDir: tmp }), "h264");

    // 2. Multi-board SDK add-on contract + duplicate board rejection
    const multiSpec = defineAddon({
      id: "multi-saga",
      name: "Multi Saga",
      version: "1.0.0",
      boards: [
        { id: "saga-a", name: "Saga — Side A", calibrationMode: "board", hasCustomStage: false, editable: true },
        { id: "saga-b", name: "Saga — Side B", calibrationMode: "table", hasCustomStage: false, editable: true, showPlatformFeatures: true, hideWargameDock: false },
      ],
      dashboardModule: "/extensions/multi-saga/dash.js",
      handleAction: async () => ({ ok: true }),
    });
    assert.equal(multiSpec.boards.length, 2);
    assert.deepEqual(buildVirtualAddonBoards(multiSpec).map(v => v.boardId), ["saga-a", "saga-b"]);

    const dupCheck = validateAddonManifest({
      id: "multi-saga",
      name: "Multi Saga",
      version: "1.0.0",
      boards: [{ id: "dup-board", name: "A" }, { id: "dup-board", name: "B" }],
      handleAction: async () => ({}),
    });
    assert.equal(dupCheck.ok, false);
    assert.ok(dupCheck.errors.some(e => e.includes("Duplicate board id")));

    // 3. External SDK add-on installed in extensions/<id>: editable boards, cameraModels, sub-extension cleanup on unregister
    const extAddonDir = path.join(tmp, "extensions", "multi-saga");
    await mkdir(extAddonDir, { recursive: true });
    await writeFile(
      path.join(extAddonDir, "index.mjs"),
      [
        `import { defineAddon } from ${JSON.stringify(new URL("../src/server/addon-sdk.mjs", import.meta.url).href)};`,
        `export default defineAddon({`,
        `  id: "multi-saga",`,
        `  name: "Multi Saga",`,
        `  version: "1.0.0",`,
        `  boards: [`,
        `    { id: "saga-a", name: "Saga A", editable: true, calibrationMode: "board", hasCustomStage: false },`,
        `    { id: "saga-b", name: "Saga B", editable: true, calibrationMode: "table", hasCustomStage: false, showPlatformFeatures: true, hideWargameDock: false },`,
        `  ],`,
        `  cameraModels: [{ id: "saga-vision", name: "Saga Vision", classes: ["token"], checkpoints: [] }],`,
        `  dashboardModule: "/extensions/multi-saga/dash.js",`,
        `  handleAction: async () => ({ ok: true }),`,
        `});`,
      ].join("\n"),
      "utf8",
    );

    const host = createPlatformExtensionHost({
      platformService: { getSnapshot: () => null },
      extensionsDir: path.join(tmp, "extensions"),
      builtinAddonsDir: path.join(tmp, "nonexistent-builtin"),
    });
    const loadedIds = await host.discoverDirectory();
    await host.ensureDiscovered();
    assert.deepEqual(loadedIds, ["multi-saga"]);
    assert.deepEqual(host.getEditableExtensionBoards().map(b => b.boardId), ["saga-a", "saga-b"]);
    assert.equal(host.getExtensionBoard("saga-b")?.platform?.gameCategory, "wargame");
    assert.ok(host.getCameraModelPresets().some(m => m.id === "saga-vision"));

    assert.equal(await host.unregister("multi-saga"), true, "External add-on must unregister cleanly");
    assert.equal(host.has("multi-saga"), false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("Add-on Store catalog metadata normalization, favorites persistence, filtering, and sorting", () => {
  // 1. Official catalog entries expose category, safe previewImage, tags, highlights, includedBoards, and aiFeatures
  assert.equal(EXTENSION_CATALOG.length, 3);
  const nemesisEntry = EXTENSION_CATALOG.find(e => e.id === "nemesis");
  assert.equal(nemesisEntry?.name, "Nemesis & Nemesis Lockdown");
  assert.equal(nemesisEntry?.includedBoards?.length, 4);
  assert.ok(nemesisEntry?.aiFeatures?.some(f => f.scope === "local-model"));
  assert.ok(nemesisEntry?.aiFeatures?.some(f => f.scope === "cloud"));
  const wargameEntry = EXTENSION_CATALOG.find(e => e.id === "wargame");
  assert.match(wargameEntry?.previewImage || "", /wargame-preview\.jpg$/);
  assert.ok(wargameEntry?.aiFeatures?.some(f => f.scope === "local-gpu"));
  for (const raw of EXTENSION_CATALOG) {
    const norm = normalizeCatalogEntry(raw);
    assert.ok(norm, `Catalog entry ${raw.id} must normalize cleanly`);
    assert.ok(norm.category === "boardgame" || norm.category === "wargame", `${raw.id} must declare valid category`);
    assert.match(norm.previewImage, /^https:\/\/raw\.githubusercontent\.com\/McFredward\//, `${raw.id} previewImage must point to official raw GitHub artwork`);
    assert.ok(Array.isArray(norm.tags) && norm.tags.length >= 2, `${raw.id} must have searchable tags`);
    assert.ok(norm.longDescription && norm.longDescription.length > 40, `${raw.id} must provide rich longDescription for Detail View`);
    assert.ok(Array.isArray(norm.highlights) && norm.highlights.length >= 3, `${raw.id} must provide highlights`);
    assert.ok(Array.isArray(norm.includedBoards) && norm.includedBoards.length >= 1, `${raw.id} must provide includedBoards`);
  }

  // 2. normalizeCatalogEntry rejects unsafe previewImage URLs and accepts safe local/GitHub paths
  const unsafePreview = normalizeCatalogEntry({
    id: "evil-img",
    repository: "user/repo",
    previewImage: "https://evil.example/tracker.png",
    tags: ["Sci-Fi", "sci-fi", "  "],
  });
  assert.equal(unsafePreview.previewImage, undefined);
  assert.deepEqual(unsafePreview.tags, ["sci-fi"]);

  const traversalPreview = normalizeCatalogEntry({
    id: "trav-img",
    repository: "user/repo",
    previewImage: "/extensions/trav-img/../secret.png",
  });
  assert.equal(traversalPreview.previewImage, undefined);

  const safeLocalPreview = normalizeCatalogEntry({
    id: "pkg-img",
    kind: "board-package",
    repository: "user/repo",
    previewImage: "/config/boards/assets/board.png",
  });
  assert.equal(safeLocalPreview.category, "boardgame");
  assert.equal(safeLocalPreview.previewImage, "/config/boards/assets/board.png");

  // 3. Favorites storage round-trip
  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
  };
  saveAddonFavorites(new Set(["Wargame", "nemesis"]), fakeStorage);
  const loadedFavs = loadAddonFavorites(fakeStorage);
  assert.deepEqual([...loadedFavs].sort(), ["nemesis", "wargame"]);

  // 4. Filter + sort pipeline
  assert.ok(ADDON_STORE_SORT_OPTIONS.some(o => o.id === "favorites-first"));
  assert.ok(ADDON_STORE_CATEGORIES.some(c => c.id === "boardgame"));
  const sample = [
    { id: "frostpunk", name: "Frostpunk", author: "McFredward", category: "boardgame", kind: "board-package", installed: false, tags: ["survival", "hex"] },
    { id: "nemesis", name: "Nemesis & Nemesis Lockdown", author: "Alice", category: "boardgame", kind: "sdk", installed: true, managed: true, update: true, hasLocalModel: true, hasAiFeatures: true, tags: ["sci-fi", "xeno ai"] },
    { id: "wargame", name: "Wargame / RPG", author: "Zed", category: "wargame", kind: "sdk", installed: false, localOverride: true, hasLocalGpuAi: true, hasAiFeatures: true, tags: ["battlemaps", "fog of war"] },
  ];

  // Favorites first puts wargame on top even if uninstalled, then installed nemesis, then frostpunk
  assert.deepEqual(
    filterAndSortAddons(sample, { sort: "favorites-first", favorites: new Set(["wargame"]) }).map(x => x.id),
    ["wargame", "nemesis", "frostpunk"],
  );
  // Installed first puts nemesis first, then favorited wargame, then frostpunk
  assert.deepEqual(
    filterAndSortAddons(sample, { sort: "installed-first", favorites: new Set(["wargame"]) }).map(x => x.id),
    ["nemesis", "wargame", "frostpunk"],
  );
  assert.deepEqual(filterAndSortAddons(sample, { sort: "name-asc" }).map(x => x.id), ["frostpunk", "nemesis", "wargame"]);
  assert.deepEqual(filterAndSortAddons(sample, { sort: "name-desc" }).map(x => x.id), ["wargame", "nemesis", "frostpunk"]);
  assert.deepEqual(filterAndSortAddons(sample, { sort: "author-asc" }).map(x => x.id), ["nemesis", "frostpunk", "wargame"]);

  // Filters & search
  assert.deepEqual(filterAndSortAddons(sample, { filter: "favorites", favorites: new Set(["wargame"]) }).map(x => x.id), ["wargame"]);
  assert.deepEqual(filterAndSortAddons(sample, { filter: "boardgame" }).map(x => x.id), ["nemesis", "frostpunk"]);
  assert.deepEqual(filterAndSortAddons(sample, { filter: "wargame" }).map(x => x.id), ["wargame"]);
  assert.deepEqual(filterAndSortAddons(sample, { filter: "ai" }).map(x => x.id), ["nemesis", "wargame"]);
  assert.deepEqual(filterAndSortAddons(sample, { filter: "updates" }).map(x => x.id), ["nemesis"]);
  assert.deepEqual(filterAndSortAddons(sample, { filter: "custom" }).map(x => x.id), ["wargame"]);
  assert.deepEqual(filterAndSortAddons(sample, { tab: "installed" }).map(x => x.id), ["nemesis"]);
  assert.deepEqual(filterAndSortAddons(sample, { search: "fog of war" }).map(x => x.id), ["wargame"]);
  assert.deepEqual(filterAndSortAddons(sample, { search: "alice" }).map(x => x.id), ["nemesis"]);
});

test("platform-routes invokes onExtensionsChanged on install/uninstall/custom/local-folder so asset manifest and live clients stay in sync", async () => {
  const host = createPlatformExtensionHost({ platformService: {}, getBoard: () => null });
  const events = [];
  const routeHandler = createPlatformRouteHandler({
    platformService: {},
    extensionHost: host,
    extensionInstaller: {
      getAvailable: async () => [],
      install: async (id) => ({ id, installed: true }),
      uninstall: async (id) => ({ id, removed: true }),
      refreshCustom: async (id) => ({ id, updateAvailable: false }),
      addCustomFromGithub: async () => ({ id: "custom-a", installed: true }),
      addLocalFolder: async () => ({ id: "local-a", installed: true }),
    },
    isLocalControlRequest: () => true,
    getActiveBoardId: () => "",
    getBoard: () => null,
    onExtensionsChanged: async (evt) => { events.push(evt); },
    parseJsonBody: async () => ({ url: "https://github.com/a/b", path: "/tmp/x", branch: "main" }),
    sendJson: (res, code, data) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(data)); },
  });

  const call = async (url) => {
    const req = createFakeReq({ url, method: "POST", headers: { origin: "http://127.0.0.1:8787" } });
    const res = createFakeRes();
    await routeHandler(req, res, url, new URLSearchParams());
    assert.equal(res.statusCode, 200);
  };

  await call("/api/platform/extensions/nemesis/install");
  await call("/api/platform/extensions/nemesis/refresh");
  await call("/api/platform/extensions/nemesis/uninstall");
  await call("/api/platform/extensions/custom");
  await call("/api/platform/extensions/local-folder");

  assert.deepEqual(
    events.map(e => `${e.op}:${e.extId}`),
    ["install:nemesis", "uninstall:nemesis", "custom:custom-a", "local-folder:local-a"],
    "onExtensionsChanged must fire on install, uninstall, custom, and local-folder (not refresh)",
  );
});

test("platform-extensions strips rawBoard/rooms from public list, caches virtual boards, supports cameraEffects + outputBootModules, and ?ssr=1 skips catalog scans", async () => {
  const host = createPlatformExtensionHost({ platformService: {}, getBoard: () => null });
  const bigRooms = Array.from({ length: 40 }, (_, i) => ({
    id: `r${i}`,
    name: `Room ${i}`,
    polygon: [[0, 0], [0.1, 0], [0.1, 0.1], [0, 0.1]],
  }));
  host.register({
    id: "perf-game",
    name: "Perf Game",
    version: "1.0.0",
    bootModules: ["/extensions/perf-game/hud.js", "/extensions/perf-game/platform-controls.js"],
    outputBootModules: ["/extensions/perf-game/hud.js"],
    board: {
      id: "perf-board",
      name: "Perf Board",
      editable: true,
      hideClassicBoardPanels: false,
      cameraEffects: true,
      rawBoard: { boardId: "perf-board", roomCatalog: bigRooms, roomFx: { animations: [] } },
    },
    handleAction: async () => ({ ok: true }),
  });

  const listed = host.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].board.cameraEffects, true);
  assert.equal(listed[0].board.hideCameraEffectsSwitch, false);
  assert.equal(listed[0].board.rawBoard, undefined, "Public /api/platform/extensions must strip heavy rawBoard payload");
  assert.equal(listed[0].board.rooms, undefined, "Public /api/platform/extensions must strip heavy room polygons");
  assert.deepEqual(listed[0].outputBootModules, ["/extensions/perf-game/hud.js"]);

  // Virtual board lookup returns cached instance (no per-call structuredClone churn)
  const b1 = host.getExtensionBoard("perf-board");
  const b2 = host.getExtensionBoard("perf-board");
  assert.equal(b1, b2, "getExtensionBoard must return cached virtual board object");
  assert.equal(b1.roomCatalog.length, 40);

  let getAvailableCalls = 0;
  const routeHandler = createPlatformRouteHandler({
    platformService: {},
    extensionHost: host,
    extensionInstaller: {
      getAvailable: async () => { getAvailableCalls += 1; return []; },
    },
    isLocalControlRequest: () => true,
    getActiveBoardId: () => "perf-board",
    getBoard: () => b1,
    parseJsonBody: async () => ({}),
    sendJson: (res, code, data) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(data)); },
  });

  const ssrReq = createFakeReq({ url: "/api/platform/extensions?ssr=1", method: "GET" });
  const ssrRes = createFakeRes();
  await routeHandler(ssrReq, ssrRes, "/api/platform/extensions", new URLSearchParams("ssr=1"));
  assert.equal(ssrRes.statusCode, 200);
  assert.equal(getAvailableCalls, 0, "GET /api/platform/extensions?ssr=1 must skip extensionInstaller.getAvailable() disk scans");
  const ssrBody = JSON.parse(ssrRes.bodyText());
  assert.equal(ssrBody.activeBoardId, "perf-board");
  assert.equal(ssrBody.extensions[0].board.rawBoard, undefined);
});

test("camera vision checkpoints download from add-on GitHub Releases repository, and uninstall deletes weights while preserving settings & alignment profiles", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "ttb-weights-uninstall-"));
  const extRoot = path.join(tmpDir, "extensions");
  let server;
  const requestedUrls = [];
  const fakeModelBytes = Buffer.from("fake-onnx-checkpoint-payload-v42", "utf8");
  const fakeModelSha = createHash("sha256").update(fakeModelBytes).digest("hex");

  try {
    // 1. Register camera model preset carrying add-on repository and test downloadVisionCheckpoint()
    registerCameraModelPresets([{
      id: "nemesis-test-vision",
      name: "Nemesis Test Vision",
      repository: "McFredward/tt-beamer-addon-nemesis",
      classes: ["intruder"],
      checkpoints: [
        {
          id: "v4.2",
          name: "Nemesis v4.2",
          fileName: "nemesis-test-v42.onnx",
          backend: "onnx",
          releaseTag: "nemesis-edgecrafter-v4.2",
          checkpointSha256: fakeModelSha,
        },
        {
          id: "legacy",
          name: "Legacy Core Weight",
          fileName: "nemesis-legacy-core.onnx",
          backend: "onnx",
          repository: "McFredward/TableTop-Beamer",
          releaseTag: "nemesis-edgecrafter-v4",
          checkpointSha256: fakeModelSha,
        },
      ],
    }]);

    const fakeFetch = async (url) => {
      requestedUrls.push(String(url));
      if (String(url).endsWith(".md")) {
        return { ok: false, status: 404, body: null };
      }
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(fakeModelBytes);
          controller.close();
        },
      });
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === "content-length" ? String(fakeModelBytes.length) : null) },
        body: stream,
      };
    };

    const dlAddon = await downloadVisionCheckpoint({
      root: tmpDir,
      modelId: "nemesis-test-vision",
      checkpoint: ".vision/nemesis-test-v42.onnx",
      fetchImpl: fakeFetch,
    });
    assert.equal(dlAddon.repository, "McFredward/tt-beamer-addon-nemesis");
    assert.ok(
      requestedUrls.includes("https://github.com/McFredward/tt-beamer-addon-nemesis/releases/download/nemesis-edgecrafter-v4.2/nemesis-test-v42.onnx"),
      `Expected download from add-on repo Releases, got: ${requestedUrls.join(", ")}`,
    );

    const dlLegacy = await downloadVisionCheckpoint({
      root: tmpDir,
      modelId: "nemesis-test-vision",
      checkpoint: ".vision/nemesis-legacy-core.onnx",
      fetchImpl: fakeFetch,
    });
    assert.equal(dlLegacy.repository, "McFredward/TableTop-Beamer");
    assert.ok(
      requestedUrls.includes("https://github.com/McFredward/TableTop-Beamer/releases/download/nemesis-edgecrafter-v4/nemesis-legacy-core.onnx"),
      `Expected checkpoint-level repository override to work, got: ${requestedUrls.join(", ")}`,
    );

    // 2. Test uninstall deletes SDK weights, .vision checkpoints, and invokes onBeforeUninstall + onUninstall,
    //    while preserving settings, alignment profiles, board overrides, shared checkpoints, and keeping weights on update!
    const events = [];
    const customWeightPath = path.join(tmpDir, "config", "ai-models", "weights", "custom-gpu", "ready.json");
    await mkdir(path.dirname(customWeightPath), { recursive: true });
    await writeFile(customWeightPath, '{"installedAt":"2026-12-30"}', "utf8");

    const customLogFile = path.join(tmpDir, "onuninstall-calls.log");
    const sdkIndexV1 = `
      import { rmSync, appendFileSync } from "node:fs";
      import path from "node:path";
      export default {
        id: "vision-addon",
        name: "Vision Addon",
        version: "1.0.0",
        repository: "McFredward/tt-beamer-addon-nemesis",
        models: [{ id: "m1", name: "Detector", fileName: "detector-root.onnx", required: false }],
        cameraModels: [{
          id: "vision-addon-model",
          name: "Vision Addon Model",
          checkpoints: [
            { id: "own", fileName: "vision-own.onnx", backend: "onnx" },
            { id: "shared", fileName: "vision-shared.onnx", backend: "onnx" },
          ],
        }],
        async handleAction() { return { ok: true }; },
        onUninstall() {
          appendFileSync(${JSON.stringify(customLogFile)}, "uninstalled\\n");
          rmSync(${JSON.stringify(path.join(tmpDir, "config", "ai-models", "weights"))}, { recursive: true, force: true });
        },
      };
    `;
    const sdkIndexV2 = sdkIndexV1.replace('"1.0.0"', '"1.1.0"');

    const tarV1 = await buildTarball(tmpDir, { "index.mjs": sdkIndexV1 });
    const tarV2 = await buildTarball(tmpDir, { "index.mjs": sdkIndexV2 });

    server = createServer(async (req, res) => {
      const f = req.url.endsWith(COMMIT_B) ? tarV2 : tarV1;
      const data = await readFile(f);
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
    // Register a second add-on that shares vision-shared.onnx so it MUST NOT be deleted
    host.register({
      id: "other-vision-addon",
      name: "Other Vision",
      version: "1.0.0",
      cameraModels: [{
        id: "other-model",
        name: "Other Model",
        checkpoints: [{ id: "shared", fileName: "vision-shared.onnx", backend: "onnx" }],
      }],
      handleAction: async () => ({ ok: true }),
    });

    let activeCommit = COMMIT_A;
    const localCatalogPath = path.join(tmpDir, "extensions.local.json");
    const writeCat = async () => {
      await writeFile(localCatalogPath, JSON.stringify({
        extensions: [{
          id: "vision-addon",
          name: "Vision Addon",
          repository: "McFredward/tt-beamer-addon-nemesis",
          commit: activeCommit,
          archiveUrl: `http://127.0.0.1:${port}/tar/${activeCommit}`,
        }],
      }), "utf8");
    };
    await writeCat();

    const installer = createExtensionInstaller({
      rootDir: tmpDir,
      extensionsDir: extRoot,
      extensionHost: host,
      catalog: [],
      localCatalogPath,
      onBeforeUninstall: async ({ id, cameraModelIds }) => {
        events.push(`before:${id}:${cameraModelIds.join(",")}`);
      },
    });

    await installer.install("vision-addon");

    // Populate model weights (declarative models dir, tracked root weight, exclusive .vision weight, shared .vision weight)
    // AND user settings + alignment profiles + board override that MUST be preserved!
    const dataDir = path.join(extRoot, "vision-addon-data");
    await mkdir(path.join(dataDir, "models"), { recursive: true });
    await writeFile(path.join(dataDir, "models", "sub-weight.onnx"), "sub-model-bytes", "utf8");
    await writeFile(path.join(dataDir, "detector-root.onnx"), "root-model-bytes", "utf8");
    await writeFile(path.join(dataDir, ".ttb-models-state.json"), JSON.stringify({
      "detector-root.onnx": { sha256: "abc", size: 16 },
    }), "utf8");
    await writeFile(path.join(dataDir, "settings.json"), '{"keepSettings":true}', "utf8");

    const visionDir = path.join(tmpDir, ".vision");
    await mkdir(visionDir, { recursive: true });
    await writeFile(path.join(visionDir, "vision-own.onnx"), "own-onnx-weights", "utf8");
    await writeFile(path.join(visionDir, "vision-shared.onnx"), "shared-onnx-weights", "utf8");
    await writeFile(path.join(visionDir, "settings.json"), '{"device":"auto"}', "utf8");

    const configDir = path.join(tmpDir, "config");
    await mkdir(path.join(configDir, "boards"), { recursive: true });
    await writeFile(path.join(configDir, "projection-profiles.json"), '{"profiles":[{"id":"living-room"}]}', "utf8");
    await writeFile(path.join(configDir, "boards", "vision-addon.json"), '{"customEdit":true}', "utf8");

    // Update must keep ALL cached weights and must NOT call onUninstall()
    activeCommit = COMMIT_B;
    await writeCat();
    const upd = await installer.install("vision-addon");
    assert.equal(upd.updated, true);
    assert.equal((await stat(path.join(dataDir, "models", "sub-weight.onnx"))).isFile(), true);
    assert.equal((await stat(path.join(visionDir, "vision-own.onnx"))).isFile(), true);
    assert.equal((await stat(customWeightPath)).isFile(), true);
    await assert.rejects(() => stat(customLogFile), "Update must NOT invoke onUninstall()");

    // Uninstall MUST delete all add-on weights and invoke onBeforeUninstall + onUninstall,
    // while keeping settings, alignment profiles, board overrides, and shared checkpoints!
    const rem = await installer.uninstall("vision-addon");
    assert.equal(rem.removed, true);
    assert.equal(rem.settingsPreserved, true);
    assert.equal(rem.profilesPreserved, true);
    assert.equal(rem.weightsRemovedCount, 3, "Must delete sub-weight.onnx, detector-root.onnx, and vision-own.onnx");
    assert.ok(rem.weightsRemovedBytes > 0);
    assert.deepEqual(events, ["before:vision-addon:vision-addon-model"]);
    assert.equal((await readFile(customLogFile, "utf8")).trim(), "uninstalled");

    // Verify weights deleted
    await assert.rejects(() => stat(path.join(extRoot, "vision-addon")));
    await assert.rejects(() => stat(path.join(dataDir, "models")));
    await assert.rejects(() => stat(path.join(dataDir, "detector-root.onnx")));
    await assert.rejects(() => stat(path.join(dataDir, ".ttb-models-state.json")));
    await assert.rejects(() => stat(path.join(visionDir, "vision-own.onnx")));
    await assert.rejects(() => stat(customWeightPath));

    // Verify settings, alignment profiles, board overrides, and shared weights preserved!
    assert.equal(await readFile(path.join(dataDir, "settings.json"), "utf8"), '{"keepSettings":true}');
    assert.equal(await readFile(path.join(visionDir, "settings.json"), "utf8"), '{"device":"auto"}');
    assert.equal(await readFile(path.join(visionDir, "vision-shared.onnx"), "utf8"), "shared-onnx-weights");
    assert.equal(await readFile(path.join(configDir, "projection-profiles.json"), "utf8"), '{"profiles":[{"id":"living-room"}]}');
    assert.equal(await readFile(path.join(configDir, "boards", "vision-addon.json"), "utf8"), '{"customEdit":true}');
  } finally {
    unregisterCameraModelPresets(["nemesis-test-vision", "vision-addon-model", "other-model"]);
    await new Promise(resolve => server?.close(resolve) ?? resolve());
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("add-on update check never proposes a downgrade (e.g. v1.0.3 -> v1.0.2) and syncs liveMainState right after install", async () => {
  // 1. Version comparator checks
  assert.equal(compareAddonVersions("1.0.3", "1.0.2"), 1);
  assert.equal(compareAddonVersions("1.0.2", "1.0.3"), -1);
  assert.equal(compareAddonVersions("1.0.10", "1.0.9"), 1);
  assert.equal(compareAddonVersions("v1.0.3", "1.0.3"), 0);
  assert.equal(compareAddonVersions("1.4.0", "1.4.0-beta.1"), 1);
  assert.equal(compareAddonVersions("1.4.0-beta.1", "1.4.0"), -1);
  assert.equal(compareAddonVersions("2026.12", "2026.11"), 1);
  assert.equal(compareAddonVersions("custom-a", "custom-b"), null);

  // 2. Installed v1.0.3 against stale catalog v1.0.2 MUST NOT offer a downgrade!
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "ttb-nodowngrade-"));
  const extRoot = path.join(tmpDir, "extensions");
  try {
    const extDir = path.join(extRoot, "nemesis-demo");
    await mkdir(extDir, { recursive: true });
    await writeFile(path.join(extDir, "index.mjs"), `
      export default {
        id: "nemesis-demo",
        name: "Nemesis Demo",
        version: "1.0.3",
        async handleAction() { return { ok: true }; },
      };
    `, "utf8");
    await writeFile(path.join(extDir, INSTALLED_COMMIT_FILE), `${COMMIT_B}\n`, "utf8");
    await writeFile(path.join(extDir, ".installed-version"), "1.0.3\n", "utf8");

    const host = createPlatformExtensionHost({
      platformService: {},
      getBoard: () => null,
      extensionsDir: extRoot,
    });
    await host.discoverDirectory();

    const installer = createExtensionInstaller({
      rootDir: tmpDir,
      extensionsDir: extRoot,
      extensionHost: host,
      catalog: [{
        id: "nemesis-demo",
        kind: "sdk",
        name: "Nemesis Demo",
        version: "1.0.2", // Stale catalog version older than installed 1.0.3!
        repository: "McFredward/tt-beamer-addon-nemesis",
      }],
      localCatalogPath: path.join(tmpDir, "extensions.local.json"),
    });

    const avail = (await installer.getAvailable()).find(x => x.id === "nemesis-demo");
    assert.ok(avail);
    assert.equal(avail.installed, true);
    assert.equal(avail.installedVersion, "1.0.3");
    assert.equal(avail.version, "1.0.3", "Stale catalog v1.0.2 must not overwrite displayed v1.0.3");
    assert.equal(avail.update, false, "Must NEVER propose a downgrade (v1.0.3 -> v1.0.2)");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("swapDirectorySafely recovers cleanly from Windows EPERM directory locks via in-place sync", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "ttb-win-eperm-"));
  try {
    const destDir = path.join(tmpDir, "nemesis");
    const newDir = path.join(tmpDir, "staging");
    const backupDir = path.join(tmpDir, ".backup-nemesis-deadbeef");

    await mkdir(path.join(destDir, "camera-model-adapters"), { recursive: true });
    await mkdir(path.join(destDir, "resources", "animations"), { recursive: true });
    await writeFile(path.join(destDir, "index.mjs"), 'export default { version: "1.0.3" };\n', "utf8");
    await writeFile(path.join(destDir, "obsolete.txt"), "old-file", "utf8");
    await writeFile(path.join(destDir, "camera-model-adapters", "nemesis-piece-review.onnx"), "UNCHANGED_LOCKED_ONNX_BYTES", "utf8");
    await writeFile(path.join(destDir, INSTALLED_COMMIT_FILE), `${COMMIT_A}\n`, "utf8");
    await writeFile(path.join(destDir, ".installed-version"), "1.0.3\n", "utf8");

    await mkdir(path.join(newDir, "camera-model-adapters"), { recursive: true });
    await mkdir(path.join(newDir, "resources", "animations"), { recursive: true });
    await writeFile(path.join(newDir, "index.mjs"), 'export default { version: "1.0.4" };\n', "utf8");
    await writeFile(path.join(newDir, "camera-model-adapters", "nemesis-piece-review.onnx"), "UNCHANGED_LOCKED_ONNX_BYTES", "utf8");
    await writeFile(path.join(newDir, "resources", "animations", "burst.gif"), "NEW_BURST_GIF", "utf8");
    await writeFile(path.join(newDir, INSTALLED_COMMIT_FILE), `${COMMIT_B}\n`, "utf8");
    await writeFile(path.join(newDir, ".installed-version"), "1.0.4\n", "utf8");

    // Simulate persistent Windows NTFS EPERM on directory rename (held by ONNX mmap / AV / stream)
    let renameCalls = 0;
    const alwaysEpermRename = async () => {
      renameCalls++;
      const err = new Error("EPERM: operation not permitted, rename");
      err.code = "EPERM";
      throw err;
    };

    const result = await swapDirectorySafely(newDir, destDir, backupDir, {
      renameFn: alwaysEpermRename,
      delaysMs: [1, 1],
    });
    assert.equal(result.mode, "in-place");
    assert.equal(renameCalls, 3, "Must retry rename before falling back to in-place sync");
    assert.equal(await readFile(path.join(destDir, "index.mjs"), "utf8"), 'export default { version: "1.0.4" };\n');
    assert.equal(await readFile(path.join(destDir, "resources", "animations", "burst.gif"), "utf8"), "NEW_BURST_GIF");
    assert.equal(await readFile(path.join(destDir, "camera-model-adapters", "nemesis-piece-review.onnx"), "utf8"), "UNCHANGED_LOCKED_ONNX_BYTES");
    assert.equal((await readFile(path.join(destDir, ".installed-version"), "utf8")).trim(), "1.0.4");
    assert.equal((await readFile(path.join(destDir, INSTALLED_COMMIT_FILE), "utf8")).trim(), COMMIT_B);
    await assert.rejects(() => stat(path.join(destDir, "obsolete.txt")), "Obsolete files must be pruned during in-place sync");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
