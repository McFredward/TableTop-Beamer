// Live Full-Stack Integration Test against real `server.mjs`:
//   - Verifies real server boots cleanly with modular platform routes & WebSocket sync
//   - Verifies all new ES modules & UI hooks serve cleanly over HTTP
//   - Opens two real WebSocket clients (Player A & Player B) and verifies real-time
//     multi-client role & live ruler synchronization + extension invocations!

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { EXTENSION_CATALOG } from "../src/server/extension-catalog.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SERVER_MJS = path.join(ROOT, "server.mjs");

function findFreePort(startAt = 5120) {
  return new Promise((resolve, reject) => {
    const tryPort = (port) => {
      const srv = net.createServer();
      srv.unref();
      srv.once("error", () => {
        if (port < startAt + 200) tryPort(port + 1);
        else reject(new Error("no free port"));
      });
      srv.listen(port, "127.0.0.1", () => {
        const p = srv.address().port;
        srv.close(() => resolve(p));
      });
    };
    tryPort(startAt);
  });
}

async function spawnRealServer(port, tempDir) {
  const stderr = [];
  const proc = spawn(process.execPath, [SERVER_MJS], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      TT_BEAMER_PLATFORM_STATE_PATH: path.join(tempDir, "platform-state.json"),
      TT_BEAMER_LIVE_LOG_PATH: path.join(tempDir, "live-sync.jsonl"),
      TT_BEAMER_XENO_STATE_PATH: path.join(tempDir, "xeno-state.json"),
      TT_BEAMER_ACTIVE_BOARD_PATH: path.join(tempDir, "active-board.json"),
      TT_BEAMER_BOARDS_DIR: path.join(tempDir, "boards"),
      TT_BEAMER_EXTENSIONS_DIR: path.join(tempDir, "extensions"),
      TT_BEAMER_LOCAL_CATALOG_PATH: path.join(tempDir, "extensions.local.json"),
    },
  });
  proc.stderr.on("data", chunk => stderr.push(chunk));
  let ready = false;
  for (let i = 0; i < 60; i++) {
    await delay(200);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/platform/catalog`);
      if (res.ok) { ready = true; break; }
    } catch { /* waiting */ }
  }
  if (!ready) {
    proc.kill("SIGKILL");
    throw new Error(`server.mjs failed to start on port ${port}: ${Buffer.concat(stderr).toString("utf8")}`);
  }
  return {
    proc,
    stderr: () => Buffer.concat(stderr).toString("utf8"),
    async stop() {
      proc.kill("SIGTERM");
      for (let i = 0; i < 20; i++) {
        if (proc.exitCode !== null) return;
        await delay(100);
      }
      proc.kill("SIGKILL");
    },
  };
}

function encodeClientWsFrame(text) {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, 0x80 | len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81; header[1] = 0x80 | 126; header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81; header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(len), 2);
  }
  const mask = crypto.randomBytes(4);
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}

function connectWs(port, wsPath, origin) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const key = crypto.randomBytes(16).toString("base64");
    const messages = [];
    const waiters = [];
    let upgraded = false;
    let buf = Buffer.alloc(0);

    function dispatchMessage(text) {
      let parsed;
      try { parsed = JSON.parse(text); } catch { return; }
      messages.push(parsed);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(parsed)) {
          const w = waiters.splice(i, 1)[0];
          clearTimeout(w.timer);
          w.resolve(parsed);
        }
      }
    }

    function drainFrames() {
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        if (buf.length < offset + len) return;
        const payload = buf.subarray(offset, offset + len);
        buf = buf.subarray(offset + len);
        if (opcode === 1) dispatchMessage(payload.toString("utf8"));
      }
    }

    socket.on("connect", () => {
      socket.write([
        `GET ${wsPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        `Origin: ${origin}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
        "",
        "",
      ].join("\r\n"));
    });

    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const end = buf.indexOf("\r\n\r\n");
        if (end < 0) return;
        upgraded = true;
        buf = buf.subarray(end + 4);
        resolve({
          messages,
          send: (obj) => socket.write(encodeClientWsFrame(JSON.stringify(obj))),
          waitFor: (pred, timeoutMs = 4000) => {
            const existing = messages.find(pred);
            if (existing) return Promise.resolve(existing);
            return new Promise((res, rej) => {
              const timer = setTimeout(() => rej(new Error("Timed out waiting for WebSocket message")), timeoutMs);
              waiters.push({ pred, resolve: res, timer });
            });
          },
          close: () => { try { socket.destroy(); } catch {} },
        });
      }
      drainFrames();
    });
    socket.on("error", reject);
  });
}

test("Scenario G: Real server.mjs serves all modular platform assets, APIs, and syncs Player A & B over live WebSocket", async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), "ttb-live-platform-"));
  // Seed a stale legacy wargame.json override (like an upgrading v2.3 user has on disk)
  // to prove Core hides orphaned add-on board overrides until the add-on is installed,
  // without deleting the saved user customization file.
  const staleWargamePath = path.join(tempDir, "boards", "wargame.json");
  mkdirSync(path.dirname(staleWargamePath), { recursive: true });
  writeFileSync(staleWargamePath, JSON.stringify({
    schema: "tt-beamer.board-import.v1",
    board: {
      schema: "tt-beamer.board.v2",
      boardId: "wargame",
      metadata: {
        name: "Wargame / RPG",
        imageSrc: "/config/boards/assets/wargame-surface.svg",
        source: "builtin-wargame",
        builtin: true,
        exportable: false,
      },
      roomCatalog: [],
      platform: { schema: "tt-beamer.platform.v1", gameCategory: "wargame" },
    },
  }), "utf8");
  const port = await findFreePort(5210);
  const srv = await spawnRealServer(port, tempDir);
  const baseUrl = `http://127.0.0.1:${port}`;
  let clientA = null;
  let clientB = null;
  let finalOutput = null;

  try {
    // 1. Verify board-agnostic dashboard HTML & every modular add-on ES script loads with HTTP 200
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes("new-board-wizard-dialog"), "index.html must include core new-board-wizard-dialog");
    assert.ok(html.includes("ai-settings-page"), "index.html must include core ai-settings-page");
    assert.ok(!html.includes("dashboard-platform-tools"), "index.html must stay board-agnostic (Wargame injects its own tools DOM)");

    const assets = [
      "/src/app/lib/domain/platform-board.js",
      "/src/app/lib/domain/occlusion-geometry.js",
      "/src/app/lib/domain/spontaneous-tools.js",
      "/src/app/lib/domain/platform-hud.js",
      "/src/app/lib/domain/vision-platform.js",
      "/src/app/runtime/ui/stage-fullscreen.js",
      "/src/app/runtime/ui/new-board-wizard.js",
      "/src/app/runtime/ui/addon-store-modal.js",
      "/src/app/runtime/ui/ai-provider-access.js",
      "/src/app/runtime/ui/ai-studio-settings.js",
    ];
    for (const asset of assets) {
      const r = await fetch(`${baseUrl}${asset}`);
      assert.equal(r.status, 200, `Asset ${asset} must return HTTP 200`);
    }

    // 2. Verify /api/boards, /api/platform/catalog & /api/platform/extensions on a clean 0-addon Core server
    const boardsRes = await (await fetch(`${baseUrl}/api/boards`)).json();
    assert.equal(Array.isArray(boardsRes.boards) ? boardsRes.boards.length : -1, 0, "Stale orphaned config/boards/wargame.json must NOT appear as a hardcoded board when Wargame add-on is uninstalled");
    assert.equal(existsSync(staleWargamePath), true, "Orphaned add-on override JSON must be preserved on disk for reinstall");
    const cat = await (await fetch(`${baseUrl}/api/platform/catalog`)).json();
    assert.equal(cat.ok, true);
    const exts = await (await fetch(`${baseUrl}/api/platform/extensions`)).json();
    assert.equal(exts.ok, true);
    const catalogIds = (exts.available || []).map(e => e.id).sort();
    assert.deepEqual(catalogIds, ["frostpunk", "nemesis", "wargame"], "Official add-on catalog must list all 3 McFredward add-ons");
    assert.ok((exts.available || []).every(e => e.installed === false), "Fresh isolated server starts with 0 add-ons installed");
    assert.ok((exts.available || []).every(e => Boolean(e.category && e.previewImage && Array.isArray(e.tags) && e.tags.length > 0)), "Official add-on entries must include Store category, previewImage, and tags");

    // 3. Connect Player A, Player B, and a real final-output WebSocket (with browser same-origin header)
    clientA = await connectWs(port, "/api/live/ws?role=control", baseUrl);
    clientB = await connectWs(port, "/api/live/ws?role=control", baseUrl);
    finalOutput = await connectWs(port, "/api/live/ws?role=final-output", baseUrl);

    const helloA = await clientA.waitFor(m => m.type === "live-hello");
    const helloB = await clientB.waitFor(m => m.type === "live-hello");
    await finalOutput.waitFor(m => m.type === "live-hello");
    assert.ok(helloA.platform, "live-hello must carry initial platform snapshot");
    assert.ok(helloB.platform, "live-hello must carry initial platform snapshot for client B");

    // 4. Both players register distinct roles & colors
    clientA.send({ type: "platform-role", role: { id: "player-a", label: "Player A", color: "#38bdf8" } });
    clientB.send({ type: "platform-role", role: { id: "player-b", label: "Player B", color: "#f43f5e" } });

    const rolesSeenByB = await clientB.waitFor(
      m => m.type === "platform-state" && Object.keys(m.platform?.clientRoles ?? {}).length >= 2,
    );
    assert.ok(Object.values(rolesSeenByB.platform.clientRoles).some(r => r.id === "player-a"));
    assert.ok(Object.values(rolesSeenByB.platform.clientRoles).some(r => r.id === "player-b"));

    // 5a. Live ruler drag preview streams straight to final-output over WebSocket & HTTP fallback with zero disk I/O!
    clientA.send({
      type: "platform-ruler-preview",
      ruler: {
        start: [0.15, 0.25],
        end: [0.65, 0.55],
        color: "#38bdf8",
        checkLoS: true,
        label: "",
      },
    });
    const wsPreviewOnOutput = await finalOutput.waitFor(
      m => m.type === "platform-ruler-preview" && m.ruler && m.ruler.end?.[0] === 0.65,
    );
    assert.deepEqual(wsPreviewOnOutput.ruler.start, [0.15, 0.25]);
    assert.deepEqual(wsPreviewOnOutput.ruler.end, [0.65, 0.55]);
    assert.equal(wsPreviewOnOutput.ruler.checkLoS, true);

    clientA.send({ type: "platform-ruler-preview", ruler: null });
    const wsPreviewCleared = await finalOutput.waitFor(
      m => m.type === "platform-ruler-preview" && m.ruler === null,
    );
    assert.equal(wsPreviewCleared.ruler, null);

    const httpPreviewRes = await fetch(`${baseUrl}/api/platform/tools/ruler/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ruler: { start: [0.3, 0.3], end: [0.8, 0.7], color: "#f59e0b", checkLoS: true } }),
    });
    assert.equal(httpPreviewRes.status, 204);
    const httpPreviewOnOutput = await finalOutput.waitFor(
      m => m.type === "platform-ruler-preview" && m.ruler && m.ruler.end?.[0] === 0.8,
    );
    assert.deepEqual(httpPreviewOnOutput.ruler.end, [0.8, 0.7]);
    await fetch(`${baseUrl}/api/platform/tools/ruler/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ruler: null }),
    });

    // 5b. Player A commits a tactical ruler -> Player B receives it in real time!
    clientA.send({
      type: "platform-ruler",
      ruler: {
        id: "live-ruler-a",
        start: [0.2, 0.4],
        end: [0.7, 0.4],
        color: "#38bdf8",
        ownerRole: "player-a",
        rangeBands: [6, 12, 18],
        checkLoS: true,
      },
    });
    const rulerBroadcast = await clientB.waitFor(
      m => m.type === "platform-state" && (m.platform?.rulers ?? []).some(r => r.id === "live-ruler-a"),
    );
    const syncedRuler = rulerBroadcast.platform.rulers.find(r => r.id === "live-ruler-a");
    assert.deepEqual(syncedRuler.start, [0.2, 0.4]);
    assert.deepEqual(syncedRuler.end, [0.7, 0.4]);

    // 6. Player B spawns a 9" screen stamp via REST -> Player A sees live WebSocket update!
    const stampRes = await fetch(`${baseUrl}/api/platform/tools/stamp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        stamp: { id: "live-screen-9", kind: "circle", center: [0.5, 0.6], radius: 9, unit: "in", label: '9" SCREEN', ownerRole: "player-b" },
      }),
    });
    assert.equal(stampRes.status, 200);
    const stampBroadcast = await clientA.waitFor(
      m => m.type === "platform-state" && (m.platform?.stamps ?? []).some(s => s.id === "live-screen-9"),
    );
    assert.equal(stampBroadcast.platform.stamps.find(s => s.id === "live-screen-9").radius, 9);

    // 7. Scenario H: Real Headless Chromium E2E test (Dashboard UI + pixel-level 3D occlusion & HUD verification)
    const puppeteer = (await import("puppeteer")).default;
    const { detectChromiumBinary } = await import("../src/server/ssr-browser-detect.mjs");
    const detected = await detectChromiumBinary();
    const browser = await puppeteer.launch({
      headless: true,
      ...(detected?.path ? { executablePath: detected.path } : {}),
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
    try {
      const page = await browser.newPage();
      const pageErrors = [];
      const consoleErrors = [];
      const failedRequests = [];
      page.on("pageerror", err => pageErrors.push(err.message));
      page.on("console", msg => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
      page.on("response", res => { if (res.status() >= 400 && !res.url().includes("favicon")) failedRequests.push(`${res.status()} ${res.url()}`); });
      await page.setViewport({ width: 1280, height: 800 });
      await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded", timeout: 15000 });
      await page.waitForFunction(
        () => Boolean(
          window.TT_BEAMER_NEW_BOARD_WIZARD
          && window.TT_BEAMER_STAGE_FULLSCREEN
          && window.TT_BEAMER_AI_SETTINGS_VIEW
          && window.TT_BEAMER_EXTENSIONS_UI?.openStore
        ),
        { timeout: 10000 },
      );

      // Fresh 0-board Core server: #loading-overlay must dismiss cleanly and #board-empty-state must be visible
      await page.waitForFunction(() => {
        const empty = document.getElementById("board-empty-state");
        const loading = document.getElementById("loading-overlay");
        const loadingHidden = !loading || loading.hidden || loading.classList.contains("is-hidden") || getComputedStyle(loading).display === "none";
        return Boolean(empty && !empty.hidden && loadingHidden);
      }, { timeout: 8000 });

      const coreState = await page.evaluate(() => {
        const isShown = (sel) => {
          const el = document.querySelector(sel);
          if (!el || el.hidden) return false;
          const cs = getComputedStyle(el);
          return cs.display !== "none" && cs.visibility !== "hidden" && el.getBoundingClientRect().height > 0;
        };
        const openAddonsBtn = document.getElementById("empty-state-open-addons");
        const openAddonsRadius = openAddonsBtn ? parseFloat(getComputedStyle(openAddonsBtn).borderTopLeftRadius) : 999;
        return {
          noBoardsAttr: document.body.dataset.noBoards,
          emptyVisible: document.getElementById("board-empty-state")?.hidden === false,
          sidebarGetStartedVisible: isShown("#dashboard-no-boards-panel"),
          quickModeVisible: isShown("#quick-mode-panel"),
          roomAnimVisible: isShown("#room-animation-panel"),
          insideGlobalVisible: isShown("#inside-global-panel"),
          outsideGlobalVisible: isShown("#outside-global-panel"),
          runningOverviewVisible: isShown("#running-overview-panel"),
          openAddonsRadius,
          hasBrowseAddonsCta: Boolean(openAddonsBtn),
          hasNewBoardCta: Boolean(document.getElementById("empty-state-new-board")),
          hasWizardTrigger: Boolean(document.getElementById("new-board-wizard-open")),
          hasWizardDialog: Boolean(document.getElementById("new-board-wizard-dialog")),
          disabledSettingsTabs: ["rooms", "areas", "objects", "animations"].map(id => Boolean(document.getElementById(`settings-subtab-${id}`)?.disabled)),
        };
      });
      assert.equal(coreState.noBoardsAttr, "1", "Body must mark data-no-boards=1 when 0 boards exist");
      assert.equal(coreState.emptyVisible, true, "0-board empty state must be visible when no boards or add-ons are installed");
      assert.equal(coreState.sidebarGetStartedVisible, true, "0-board sidebar must show clean Get started card");
      assert.equal(coreState.quickModeVisible, false, "Tap action panel must be hidden when 0 boards are installed");
      assert.equal(coreState.roomAnimVisible, false, "Room animation panel must be hidden when 0 boards are installed");
      assert.equal(coreState.insideGlobalVisible, false, "Inside global animations panel must be hidden when 0 boards are installed");
      assert.equal(coreState.outsideGlobalVisible, false, "Outside global animations panel must be hidden when 0 boards are installed");
      assert.equal(coreState.runningOverviewVisible, false, "Active animations panel must be hidden when 0 boards are installed");
      assert.ok(coreState.openAddonsRadius <= 12, `Empty-state CTA must use crisp rounded rect (<=12px), not pill; got ${coreState.openAddonsRadius}px`);
      assert.deepEqual(coreState.disabledSettingsTabs, [true, true, true, true], "Rooms, Play areas, Objects, and Animations tabs must be disabled when 0 boards exist");
      assert.equal(coreState.hasBrowseAddonsCta, true, "Empty state must offer Browse Add-ons CTA");
      assert.equal(coreState.hasNewBoardCta, true, "Empty state must offer + New board CTA");
      assert.equal(coreState.hasWizardTrigger, true, "Settings -> Board must expose + New board wizard button");
      assert.equal(coreState.hasWizardDialog, true, "New Board Wizard dialog must exist");

      // Open the Core New Board Wizard popup and verify Board Game (2-step without Wargame add-on) & Import Package (.zip)
      const wizardCheck = await page.evaluate(() => {
        const duplicateImportBlock = document.querySelector(".bundle-import");
        window.TT_BEAMER_NEW_BOARD_WIZARD.open();
        const dialog = document.getElementById("new-board-wizard-dialog");
        const dialogRect = dialog.getBoundingClientRect();
        const cards = [...dialog.querySelectorAll(".platform-category-card")];
        const step1Categories = cards.map(el => el.querySelector("strong")?.textContent);
        const cardGeometry = cards.map(card => {
          const cs = getComputedStyle(card);
          const cr = card.getBoundingClientRect();
          const childrenFit = [...card.children].every(ch => {
            const r = ch.getBoundingClientRect();
            return r.left >= cr.left - 1 && r.right <= cr.right + 1 && r.top >= cr.top - 1 && r.bottom <= cr.bottom + 1;
          });
          const insideDialog = cr.left >= dialogRect.left - 1 && cr.right <= dialogRect.right + 1 &&
            cr.top >= dialogRect.top - 1 && cr.bottom <= dialogRect.bottom + 1;
          return {
            radiusPx: parseFloat(cs.borderTopLeftRadius),
            padTopPx: parseFloat(cs.paddingTop),
            childrenFit,
            insideDialog,
          };
        });

        // Test Import Package (.zip) 2-step flow
        cards[1]?.click();
        document.getElementById("new-board-wizard-next")?.click();
        const pkgHasFile = Boolean(document.getElementById("wizard-package-file"));
        const pkgSubmitText = document.getElementById("new-board-wizard-create")?.textContent || "";

        // Return to Step 1 and verify Board Game 2-step Core flow + layout geometry
        dialog.querySelector(".new-board-wizard-footer-right button")?.click();
        dialog.querySelectorAll(".platform-category-card")[0]?.click();
        document.getElementById("new-board-wizard-next")?.click();
        const step2HasName = Boolean(document.getElementById("wizard-board-name"));
        const step2HasCreate = Boolean(document.getElementById("new-board-wizard-create"));
        const step2FieldLabels = [...dialog.querySelectorAll(".platform-field")].map(field => {
          const fr = field.getBoundingClientRect();
          const lbl = field.querySelector(".platform-field-label");
          const lr = lbl ? lbl.getBoundingClientRect() : null;
          return lr ? { text: lbl.textContent, leftDeltaPx: Math.abs(lr.left - fr.left) } : null;
        }).filter(Boolean);
        const pickerCta = dialog.querySelector(".platform-file-picker .bundle-file-picker-cta");
        const pickerWidthRatio = pickerCta && pickerCta.parentElement
          ? pickerCta.getBoundingClientRect().width / Math.max(1, pickerCta.parentElement.getBoundingClientRect().width)
          : 0;
        const dialogBg = getComputedStyle(dialog).backgroundColor;
        window.TT_BEAMER_NEW_BOARD_WIZARD.close();

        // Verify Core AI Settings empty state with 0 AI add-ons installed
        window.TT_BEAMER_AI_SETTINGS_VIEW.open();
        const aiEmptyVisible = document.getElementById("ai-settings-empty-state")?.hidden === false;
        window.TT_BEAMER_AI_SETTINGS_VIEW.close();

        return {
          noDuplicateImport: !duplicateImportBlock,
          step1Categories,
          cardGeometry,
          pkgHasFile,
          pkgSubmitText,
          step2HasName,
          step2HasCreate,
          step2FieldLabels,
          pickerWidthRatio,
          dialogBg,
          aiEmptyVisible,
          closedAfter: !dialog.open,
        };
      });
      assert.equal(wizardCheck.noDuplicateImport, true, "Duplicate inline Add a board / From image block must be removed");
      assert.deepEqual(wizardCheck.step1Categories, ["Board Game", "Import Package (.zip)"]);
      for (const cg of wizardCheck.cardGeometry) {
        assert.ok(cg.radiusPx <= 14, `Category card must use crisp rounded rect (<=14px), not pill bubble; got ${cg.radiusPx}px`);
        assert.ok(cg.padTopPx >= 10, `Category card must have generous top padding (>=10px), got ${cg.padTopPx}px`);
        assert.equal(cg.childrenFit, true, "Card text must fit strictly inside its card bounds without protruding");
        assert.equal(cg.insideDialog, true, "Card must stay strictly inside dialog bounds");
      }
      assert.equal(wizardCheck.pkgHasFile, true, "Package import flow must show .zip file input");
      assert.equal(wizardCheck.pkgSubmitText, "Import package");
      assert.equal(wizardCheck.step2HasName, true, "Wizard step 2 must show board name input");
      assert.equal(wizardCheck.step2HasCreate, true, "Core wizard step 2 must expose Create board directly when no optional feature provider add-on is installed");
      assert.ok(wizardCheck.step2FieldLabels.length >= 2, "Wizard step 2 must render labeled fields");
      for (const fl of wizardCheck.step2FieldLabels) {
        assert.ok(fl.leftDeltaPx <= 4, `Field label "${fl.text}" must be left-aligned (<=4px from field left), got ${fl.leftDeltaPx}px`);
      }
      assert.ok(wizardCheck.pickerWidthRatio >= 0.95, `Styled file picker should span full field width, got ratio ${wizardCheck.pickerWidthRatio}`);
      assert.ok(!wizardCheck.dialogBg.startsWith("rgba(") || wizardCheck.dialogBg.endsWith(", 1)"), `Wizard dialog must have solid opaque background, got ${wizardCheck.dialogBg}`);
      assert.equal(wizardCheck.aiEmptyVisible, true, "Core AI Settings must show clean empty state when 0 AI add-ons are installed");
      assert.equal(wizardCheck.closedAfter, true, "Wizard dialog must close cleanly");

      // Add-on Store / Library Modal E2E: tiles, favorites, sort, search, filter chips, Installed & Add Custom tabs
      await page.click("#empty-state-open-addons");
      await page.waitForFunction(() => {
        const m = document.getElementById("addon-store-modal");
        return Boolean(m && !m.hidden && m.querySelectorAll(".as-tile").length === 3);
      }, { timeout: 8000 });
      await page.hover('.as-tile[data-addon-id="nemesis"]');
      const hoverTransforms = await page.evaluate(() => {
        const tile = document.querySelector('.as-tile[data-addon-id="nemesis"]');
        const img = tile?.querySelector("img");
        return {
          tileTransform: tile ? getComputedStyle(tile).transform : "",
          imgTransform: img ? getComputedStyle(img).transform : "none",
        };
      });
      assert.equal(hoverTransforms.tileTransform, "none", "Hovering an add-on tile must not shift/pulse the card");
      assert.equal(hoverTransforms.imgTransform, "none", "Hovering an add-on tile must not scale/pulse the thumbnail");

      const storeCheck = await page.evaluate(() => {
        const modal = document.getElementById("addon-store-modal");
        const panel = modal.querySelector(".as-modal");
        const tileIdsInitial = [...modal.querySelectorAll(".as-tile")].map(el => el.dataset.addonId);
        const tileTitlesById = Object.fromEntries(
          [...modal.querySelectorAll(".as-tile")].map(el => [el.dataset.addonId, el.querySelector(".as-tile-title")?.textContent?.trim() || ""]),
        );
        const capBadgesById = Object.fromEntries(
          [...modal.querySelectorAll(".as-tile")].map(el => [
            el.dataset.addonId,
            [...el.querySelectorAll(".as-cap-chip")].map(c => c.dataset.addonCap),
          ]),
        );
        const versions = [...modal.querySelectorAll(".as-version-chip")].map(el => el.textContent.trim());
        const thumbRatios = [...modal.querySelectorAll(".as-tile-thumb-wrap")].map(el => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 ? r.width / r.height : 0;
        });
        const chipRadii = [...modal.querySelectorAll(".as-filter-chip, .as-tile-primary-btn, .as-tile-fav")].map(el =>
          parseFloat(getComputedStyle(el).borderTopLeftRadius),
        );
        const panelBg = getComputedStyle(panel).backgroundColor;

        // Favorite Wargame -> persists to localStorage and jumps to tile #1 under default favorites-first sort
        modal.querySelector('[data-addon-fav="wargame"]')?.click();
        const favBtnActive = modal.querySelector('[data-addon-fav="wargame"]')?.classList.contains("is-fav");
        const idsAfterFav = [...modal.querySelectorAll(".as-tile")].map(el => el.dataset.addonId);
        const persistedFavs = JSON.parse(window.localStorage.getItem("tt-beamer.addons.favorites.v1") || "[]");

        // Filter by Favorites chip
        modal.querySelector('[data-addon-filter="favorites"]')?.click();
        const idsFavFilter = [...modal.querySelectorAll(".as-tile")].map(el => el.dataset.addonId);

        // Filter by Board Games chip
        modal.querySelector('[data-addon-filter="boardgame"]')?.click();
        const idsBoardFilter = [...modal.querySelectorAll(".as-tile")].map(el => el.dataset.addonId);

        // Filter by AI & Models chip
        modal.querySelector('[data-addon-filter="ai"]')?.click();
        const idsAiFilter = [...modal.querySelectorAll(".as-tile")].map(el => el.dataset.addonId);

        // Reset to All and test Sort dropdown (name-desc, name-asc)
        modal.querySelector('[data-addon-filter="all"]')?.click();
        const sortSel = document.getElementById("as-sort-select");
        sortSel.value = "name-desc";
        sortSel.dispatchEvent(new Event("change", { bubbles: true }));
        const idsNameDesc = [...modal.querySelectorAll(".as-tile")].map(el => el.dataset.addonId);
        const persistedSort = window.localStorage.getItem("tt-beamer.addons.sort.v1");

        // Test live search + clear button
        const searchEl = document.getElementById("as-search-input");
        searchEl.value = "frost";
        searchEl.dispatchEvent(new Event("input", { bubbles: true }));
        const idsSearch = [...modal.querySelectorAll(".as-tile")].map(el => el.dataset.addonId);
        modal.querySelector(".as-search-clear-btn")?.click();
        const idsAfterClear = [...modal.querySelectorAll(".as-tile")].map(el => el.dataset.addonId);

        // Click Nemesis tile -> opens Detail View with AI/local model info, highlights, and 4 included boards
        modal.querySelector('.as-tile[data-addon-id="nemesis"] .as-tile-thumb')?.click();
        const detailVisible = !document.getElementById("as-detail-pane")?.hidden;
        const detailTitle = document.querySelector("#as-detail-pane .as-detail-title")?.textContent?.trim() || "";
        const detailAiCount = document.querySelectorAll('#as-detail-pane [data-detail-section="ai"] .as-detail-ai-item').length;
        const detailHighlightCount = document.querySelectorAll('#as-detail-pane [data-detail-section="highlights"] li').length;
        const detailBoardCount = document.querySelectorAll('#as-detail-pane [data-detail-section="boards"] .as-detail-board-row').length;
        document.getElementById("as-detail-back-btn")?.click();
        const returnedToGrid = document.getElementById("as-detail-pane")?.hidden === true && !modal.querySelector(".as-browse-pane")?.hidden;

        // Switch to Installed tab (0 installed -> clean empty state with Browse Store CTA)
        modal.querySelector('[data-addon-store-tab="installed"]')?.click();
        const installedEmptyTitle = modal.querySelector(".as-empty-state h3")?.textContent || "";

        // Switch to Add Custom tab (GitHub URL + Local Git folder forms)
        modal.querySelector('[data-addon-store-tab="custom"]')?.click();
        const hasGhForm = Boolean(document.getElementById("as-custom-github-form"));
        const hasLocalForm = Boolean(document.getElementById("as-custom-local-form"));
        const localSubmitDisabled = Boolean(document.getElementById("as-custom-local-submit")?.disabled);
        const customPaneVisible = !modal.querySelector(".as-custom-pane")?.hidden;

        // Close via × button (and verify user stays on Dashboard, not stranded in Settings)
        document.getElementById("as-close-btn")?.click();
        const closedAfterClick = modal.hidden === true;
        const stayedOnDashboard = document.getElementById("open-dashboard-view")?.classList.contains("active") === true;

        // Verify old sidebar Add-ons panel and legacy custom/local dialogs are completely removed
        const legacySidebarRemoved = !document.getElementById("settings-addons-panel")
          && !document.getElementById("addon-custom-dialog")
          && !document.getElementById("addon-local-dialog");

        // Verify "addons" cannot be restored as a default/persisted Settings subtab (like "animations")
        window.sessionStorage.setItem("tt-beamer.settings-subtab.v1", "addons");
        window.TT_BEAMER_RUNTIME_RUNTIME_CONTROLS?.restoreSettingsSubtabPreference?.();
        document.getElementById("open-settings-view")?.click();
        const settingsDefaultAfterAddonsStored = document.body.dataset.settingsSection;

        // Clicking Settings -> Add-ons opens Store popup directly without switching sidebar away from Board,
        // and clicking it a second time after closing cleanly re-opens the popup
        document.getElementById("settings-subtab-addons")?.click();
        const openedViaSettingsTab = modal.hidden === false && document.body.dataset.settingsSection === "board";
        document.getElementById("as-close-btn")?.click();
        document.getElementById("settings-subtab-addons")?.click();
        const reopenedViaSettingsTab = modal.hidden === false && document.body.dataset.settingsSection === "board";

        // Light mode check + Escape close
        document.body.classList.remove("dir-obsidian-dark");
        document.body.classList.add("dir-obsidian-light");
        const lightBg = getComputedStyle(panel).backgroundColor;
        document.body.classList.remove("dir-obsidian-light");
        document.body.classList.add("dir-obsidian-dark");

        return {
          tileIdsInitial,
          tileTitlesById,
          capBadgesById,
          versions,
          thumbRatios,
          chipRadii,
          panelBg,
          lightBg,
          favBtnActive,
          idsAfterFav,
          persistedFavs,
          idsFavFilter,
          idsBoardFilter,
          idsAiFilter,
          idsNameDesc,
          persistedSort,
          idsSearch,
          idsAfterClear,
          detailVisible,
          detailTitle,
          detailAiCount,
          detailHighlightCount,
          detailBoardCount,
          returnedToGrid,
          installedEmptyTitle,
          hasGhForm,
          hasLocalForm,
          localSubmitDisabled,
          customPaneVisible,
          closedAfterClick,
          stayedOnDashboard,
          legacySidebarRemoved,
          settingsDefaultAfterAddonsStored,
          openedViaSettingsTab,
          reopenedViaSettingsTab,
        };
      });
      await page.keyboard.press("Escape");
      const closedAfterEscape = await page.evaluate(() => document.getElementById("addon-store-modal")?.hidden === true);

      assert.deepEqual(storeCheck.tileIdsInitial, ["frostpunk", "nemesis", "wargame"], "Store must render all 3 official add-ons");
      assert.equal(storeCheck.tileTitlesById.nemesis, "Nemesis & Nemesis Lockdown", "Nemesis tile must use updated title");
      assert.deepEqual(storeCheck.capBadgesById.frostpunk, [], "Frostpunk has no AI/local-model badges");
      assert.deepEqual(storeCheck.capBadgesById.nemesis, ["local-model", "ai"], "Nemesis must show Local model and AI features badges");
      assert.deepEqual(storeCheck.capBadgesById.wargame, ["local-gpu", "ai"], "Wargame must show Local GPU model and AI features badges");
      assert.deepEqual(storeCheck.idsAiFilter.sort(), ["nemesis", "wargame"], "AI & Models filter chip must match AI-enabled add-ons");
      assert.equal(storeCheck.detailVisible, true, "Clicking an add-on tile must open the Detail View");
      assert.equal(storeCheck.detailTitle, "Nemesis & Nemesis Lockdown");
      assert.equal(storeCheck.detailAiCount, 2, "Nemesis Detail View must list both local model and Cloud/CLI AI features");
      assert.ok(storeCheck.detailHighlightCount >= 4, "Nemesis Detail View must list add-on highlights");
      assert.equal(storeCheck.detailBoardCount, 4, "Nemesis Detail View must list all 4 included boards");
      assert.equal(storeCheck.returnedToGrid, true, "Back button in Detail View must return cleanly to Store grid");
      const expectedVersions = EXTENSION_CATALOG.map(entry => `v${entry.version}`);
      assert.deepEqual(storeCheck.versions, expectedVersions, "Store tiles must show clean semantic versions matching EXTENSION_CATALOG");
      for (const ratio of storeCheck.thumbRatios) {
        assert.ok(Math.abs(ratio - 1.6) < 0.12, `Tile thumbnail must maintain 16:10 aspect ratio (~1.6), got ${ratio}`);
      }
      for (const r of storeCheck.chipRadii) {
        assert.ok(r <= 12, `Store buttons/chips must use crisp rounded rect (<=12px), not round pills; got ${r}px`);
      }
      assert.ok(!storeCheck.panelBg.startsWith("rgba(") || storeCheck.panelBg.endsWith(", 1)"), `Dark Store modal must be opaque, got ${storeCheck.panelBg}`);
      assert.ok(!storeCheck.lightBg.startsWith("rgba(") || storeCheck.lightBg.endsWith(", 1)"), `Light Store modal must be opaque, got ${storeCheck.lightBg}`);
      assert.equal(storeCheck.favBtnActive, true, "Clicking favorite star must highlight it");
      assert.deepEqual(storeCheck.idsAfterFav, ["wargame", "frostpunk", "nemesis"], "Favoriting Wargame must promote it to tile #1");
      assert.deepEqual(storeCheck.persistedFavs, ["wargame"], "Favorites must persist to localStorage");
      assert.deepEqual(storeCheck.idsFavFilter, ["wargame"], "Favorites filter chip must isolate favorited tiles");
      assert.deepEqual(storeCheck.idsBoardFilter, ["frostpunk", "nemesis"], "Board Games filter chip must match boardgame add-ons");
      assert.deepEqual(storeCheck.idsNameDesc, ["wargame", "nemesis", "frostpunk"], "Name (Z-A) sort must order tiles descending");
      assert.equal(storeCheck.persistedSort, "name-desc", "Selected sort must persist to localStorage");
      assert.deepEqual(storeCheck.idsSearch, ["frostpunk"], "Live search must filter tiles");
      assert.equal(storeCheck.idsAfterClear.length, 3, "Clearing search must restore all 3 tiles");
      assert.equal(storeCheck.installedEmptyTitle, "No add-ons installed yet");
      assert.equal(storeCheck.hasGhForm, true);
      assert.equal(storeCheck.hasLocalForm, true);
      assert.equal(storeCheck.localSubmitDisabled, true, "Local Git folder submit must stay disabled until a Git repo branch is read");
      assert.equal(storeCheck.customPaneVisible, true);
      assert.equal(storeCheck.closedAfterClick, true, "Clicking close button must hide Store modal");
      assert.equal(storeCheck.stayedOnDashboard, true, "Opening & closing Store from Dashboard empty state must keep user on Dashboard");
      assert.equal(storeCheck.legacySidebarRemoved, true, "Legacy #settings-addons-panel and old custom/local dialogs must be removed from DOM");
      assert.equal(storeCheck.settingsDefaultAfterAddonsStored, "board", "Add-ons must never be restored or selected as default Settings subtab");
      assert.equal(storeCheck.openedViaSettingsTab, true, "Clicking Settings -> Add-ons must open Store modal while keeping Board tab active underneath");
      assert.equal(storeCheck.reopenedViaSettingsTab, true, "Clicking Settings -> Add-ons a second time must re-open Store modal cleanly");
      assert.equal(closedAfterEscape, true, "Pressing Escape must close Store modal");

      // Board-scoped AI Settings check: on 0 boards, shows "No boards installed" (never "No AI add-ons installed"),
      // hides top-right board picker, and hides empty-state cleanly (CSS [hidden] not overridden by display:grid)
      // when a board with AI modules is present.
      const aiScopedCheck = await page.evaluate(() => {
        const aiView = window.TT_BEAMER_AI_SETTINGS_VIEW;
        const aiHub = window.TT_BEAMER_AI_STUDIO_SETTINGS;
        aiView?.open?.();
        const empty0Display = getComputedStyle(document.getElementById("ai-settings-empty-state")).display;
        const empty0Title = document.getElementById("ai-settings-empty-title")?.textContent || "";
        const picker0Display = getComputedStyle(document.getElementById("ai-page-board-picker")).display;

        // Simulate two boards (one with AI, one without) in #board-select & register a test AI module for board-a
        const boardSel = document.getElementById("board-select");
        boardSel.replaceChildren();
        boardSel.disabled = false;
        boardSel.append(new Option("Alpha Board", "alpha-board"), new Option("Beta Board", "beta-board"));
        boardSel.value = "alpha-board";
        aiHub.registerAddonAiModule({
          id: "alpha-ai-test",
          addonId: "alpha-addon",
          boardId: "alpha-board",
          boardIds: ["alpha-board"],
          groupId: "alpha",
          groupLabel: "Alpha Board",
          title: "Alpha Assistant",
          scopeKind: "cloud",
          mount: (host) => { host.textContent = "Alpha mounted"; },
        });
        aiHub.syncBoardContext();

        const picker1Display = getComputedStyle(document.getElementById("ai-page-board-picker")).display;
        const picker1Val = document.getElementById("ai-page-board-select")?.value;
        const empty1Display = getComputedStyle(document.getElementById("ai-settings-empty-state")).display;
        const hub1Display = getComputedStyle(document.getElementById("ai-module-tabs")).display;

        // Switch top-right AI board picker to beta-board (no AI) -> shows board-specific empty state, dashboard stays on alpha-board!
        const aiBoardSel = document.getElementById("ai-page-board-select");
        aiBoardSel.value = "beta-board";
        aiBoardSel.dispatchEvent(new Event("change", { bubbles: true }));
        const dashBoardUnchanged = boardSel.value === "alpha-board";
        const emptyBetaDisplay = getComputedStyle(document.getElementById("ai-settings-empty-state")).display;
        const emptyBetaTitle = document.getElementById("ai-settings-empty-title")?.textContent || "";
        const hubBetaDisplay = getComputedStyle(document.getElementById("ai-module-tabs")).display;

        // Cleanup simulated state
        aiHub.unregisterAddonAiModule("alpha-ai-test");
        aiView?.close?.({ skipReturn: true });
        return {
          empty0Display,
          empty0Title,
          picker0Display,
          picker1Display,
          picker1Val,
          empty1Display,
          hub1Display,
          dashBoardUnchanged,
          emptyBetaDisplay,
          emptyBetaTitle,
          hubBetaDisplay,
        };
      });
      assert.notEqual(aiScopedCheck.empty0Display, "none", "0-board AI Settings must show empty state");
      assert.equal(aiScopedCheck.empty0Title, "No boards installed", "0-board AI Settings must say 'No boards installed', not 'No AI add-ons installed'");
      assert.equal(aiScopedCheck.picker0Display, "none", "0-board AI Settings must hide board picker");
      assert.notEqual(aiScopedCheck.picker1Display, "none", "AI Settings must show top-right board picker when boards exist");
      assert.equal(aiScopedCheck.picker1Val, "alpha-board", "AI Settings board picker must default to the active dashboard board");
      assert.equal(aiScopedCheck.empty1Display, "none", "AI Settings empty state must be completely hidden (display: none) when selected board has AI modules");
      assert.notEqual(aiScopedCheck.hub1Display, "none", "AI module tabs must be visible when selected board has AI modules");
      assert.equal(aiScopedCheck.dashBoardUnchanged, true, "Switching AI Settings top-right board dropdown must NOT change the Dashboard active board");
      assert.notEqual(aiScopedCheck.emptyBetaDisplay, "none", "Switching AI Settings to a non-AI board must show its empty state");
      assert.equal(aiScopedCheck.emptyBetaTitle, "No AI features for Beta Board");
      assert.equal(aiScopedCheck.hubBetaDisplay, "none", "AI module tabs must hide when switched to a board with no AI features");

      // Core 3D occlusion geometry module runs cleanly inside real Chromium
      const occlusionCheck = await page.evaluate(async () => {
        const occMod = await import("/src/app/lib/domain/occlusion-geometry.js");
        const size = { width: 44, height: 30, unit: "in" };
        const ruinPoly = [[0.40, 0.35], [0.62, 0.35], [0.62, 0.42], [0.47, 0.42], [0.47, 0.60], [0.40, 0.60]];
        const masks = occMod.computeBoardOcclusionMasks({
          rooms: [{ id: "ruin", name: "L-Ruin", polygon: ruinPoly, meta: { elevation: { height: 5, unit: "in" } } }],
          rigPose: { projector: { x: 22, y: -8, z: 65, unit: "in" }, camera: { x: 22, y: 15, z: 65, unit: "in" } },
          physicalSize: size,
        });
        return {
          projCount: masks.projectorOcclusionPolygons.length,
          camCount: masks.cameraBlindSpotPolygons.length,
          losCount: masks.losBlockers.length,
        };
      });

      assert.equal(pageErrors.length, 0, `Unexpected browser page errors: ${pageErrors.join("; ")}`);
      assert.equal(failedRequests.length, 0, `Unexpected HTTP >=400 requests on 0-board boot: ${failedRequests.join("; ")}`);
      assert.equal(consoleErrors.length, 0, `Unexpected console errors on 0-board boot: ${consoleErrors.join("; ")}`);
      assert.ok(occlusionCheck.projCount >= 1, "3D occlusion must compute projector shadow polygon");
      assert.ok(occlusionCheck.camCount >= 1, "3D occlusion must compute camera blind-spot polygon");
      assert.ok(occlusionCheck.losCount >= 1, "3D occlusion must compute line-of-sight blocker");
    } finally {
      await browser.close();
    }
  } finally {
    clientA?.close();
    clientB?.close();
    finalOutput?.close();
    await srv.stop();
    rmSync(tempDir, { recursive: true, force: true });
  }
});
