// Live Full-Stack Integration Test against real `server.mjs`:
//   - Verifies real server boots cleanly with modular platform routes & WebSocket sync
//   - Verifies all new ES modules & UI hooks serve cleanly over HTTP
//   - Opens two real WebSocket clients (Player A & Player B) and verifies real-time
//     multi-client role & live ruler synchronization + extension invocations!

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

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
      "/extensions/wargame/runtime-platform-overlay.js",
      "/extensions/wargame/runtime-platform-hud.js",
      "/extensions/wargame/platform-controls.js",
    ];
    for (const asset of assets) {
      const r = await fetch(`${baseUrl}${asset}`);
      assert.equal(r.status, 200, `Asset ${asset} must return HTTP 200`);
    }

    // 2. Verify /api/platform/catalog & /api/platform/state work live on real server
    const cat = await (await fetch(`${baseUrl}/api/platform/catalog`)).json();
    assert.equal(cat.ok, true);
    assert.ok(cat.extensions.some(e => e.id === "roster-importer"));
    assert.ok(cat.extensions.some(e => e.id === "solo-ai-director"));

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
      page.on("pageerror", err => pageErrors.push(err.message));
      await page.setViewport({ width: 1280, height: 800 });
      await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded", timeout: 15000 });
      await page.waitForFunction(
        () => Boolean(window.TT_BEAMER_PLATFORM_OVERLAY && window.TT_BEAMER_PLATFORM_HUD && window.TT_BEAMER_PLATFORM_CONTROLS),
        { timeout: 10000 },
      );

      // Verify safety net: wait for initial platform snapshot to load; because steps 5-6 placed a ruler + stamp on this
      // classic board, the Tools button stays visible so the user can ALWAYS clear them (never gets stuck!).
      await page.waitForFunction(() => document.getElementById("dashboard-platform-tools-button")?.hidden === false, { timeout: 5000 });
      const withActiveStamp = await page.evaluate(() => ({
        toolsHidden: document.getElementById("dashboard-platform-tools-button")?.hidden === true,
        hasWizardTrigger: Boolean(document.getElementById("new-board-wizard-open")),
        hasWizardDialog: Boolean(document.getElementById("new-board-wizard-dialog")),
      }));
      assert.equal(withActiveStamp.toolsHidden, false, "Tools button must stay accessible while active templates/rulers exist so nothing gets stuck");
      assert.equal(withActiveStamp.hasWizardTrigger, true, "Settings -> Board must expose + New board wizard button");
      assert.equal(withActiveStamp.hasWizardDialog, true, "New Board Wizard dialog must exist");

      // Open the New Board Wizard popup and verify:
      //   1. No duplicate inline "Add a board" / "From image" import panel exists in Settings -> Board.
      //   2. Step 1 renders all 4 cards (incl. Import Package (.zip)) with proper rounded-rect radius (NOT 999px pill!)
      //      and EVERY text element strictly inside its card + dialog bounds (no corner overflow!).
      //   3. Package import path uses a clean 2-step flow, Wargame path uses a 3-step flow.
      const wizardCheck = await page.evaluate(() => {
        const duplicateImportBlock = document.querySelector(".bundle-import");
        window.TT_BEAMER_PLATFORM_CONTROLS.openNewBoardWizard();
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

        // Return to Step 1 and verify Board Game 3-step flow + layout geometry
        dialog.querySelector(".new-board-wizard-footer-right button")?.click();
        dialog.querySelectorAll(".platform-category-card")[0]?.click();
        document.getElementById("new-board-wizard-next")?.click();
        const step2HasName = Boolean(document.getElementById("wizard-board-name"));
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

        // Attach a lightweight synthetic image file so Step 2 -> Step 3 validation passes
        const imgInput = document.getElementById("wizard-board-image");
        if (imgInput) {
          const dt = new DataTransfer();
          dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], "test-board.png", { type: "image/png" }));
          imgInput.files = dt.files;
          imgInput.dispatchEvent(new Event("change", { bubbles: true }));
        }

        document.getElementById("new-board-wizard-next")?.click();
        const step3Rows = [...dialog.querySelectorAll(".platform-check-row")].map(row => {
          const inp = row.querySelector('input[type="checkbox"]');
          const copy = row.querySelector(".platform-check-copy");
          const ir = inp.getBoundingClientRect();
          const cr = copy.getBoundingClientRect();
          return {
            inputRight: ir.right,
            copyLeft: cr.left,
            gapPx: cr.left - ir.right,
            centerDeltaPx: Math.abs((cr.top + cr.height / 2) - (ir.top + ir.height / 2)),
          };
        });
        const step3Checkboxes = step3Rows.length;
        const step3HasCreate = Boolean(document.getElementById("new-board-wizard-create"));
        const dialogBg = getComputedStyle(dialog).backgroundColor;
        window.TT_BEAMER_PLATFORM_CONTROLS.closeNewBoardWizard();

        return {
          noDuplicateImport: !duplicateImportBlock,
          step1Categories,
          cardGeometry,
          pkgHasFile,
          pkgSubmitText,
          step2HasName,
          step2FieldLabels,
          pickerWidthRatio,
          step3Rows,
          step3Checkboxes,
          step3HasCreate,
          dialogBg,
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
      assert.ok(wizardCheck.step2FieldLabels.length >= 2, "Wizard step 2 must render labeled fields");
      for (const fl of wizardCheck.step2FieldLabels) {
        assert.ok(fl.leftDeltaPx <= 4, `Field label "${fl.text}" must be left-aligned (<=4px from field left), got ${fl.leftDeltaPx}px`);
      }
      assert.ok(wizardCheck.pickerWidthRatio >= 0.95, `Styled file picker should span full field width, got ratio ${wizardCheck.pickerWidthRatio}`);
      assert.equal(wizardCheck.step3Checkboxes, 5, "Wizard step 3 must show all 5 modular feature checkboxes");
      for (const row of wizardCheck.step3Rows) {
        assert.ok(row.gapPx >= 6 && row.gapPx <= 24, `Toggle label must sit directly beside toggle switch (6-24px gap), got ${row.gapPx}px`);
        assert.ok(row.centerDeltaPx <= 8, `Toggle switch and label text must align on the same horizontal row (<=8px vertical center delta), got ${row.centerDeltaPx}px`);
      }
      const copyLefts = wizardCheck.step3Rows.map(r => r.copyLeft);
      assert.ok(Math.max(...copyLefts) - Math.min(...copyLefts) < 2, `All toggle descriptions must share the exact same left column (zero stagger), got ${copyLefts.join(", ")}`);
      assert.ok(!wizardCheck.dialogBg.startsWith("rgba(") || wizardCheck.dialogBg.endsWith(", 1)"), `Wizard dialog must have solid opaque background, got ${wizardCheck.dialogBg}`);
      assert.equal(wizardCheck.step3HasCreate, true, "Wizard step 3 must show Create board button");
      assert.equal(wizardCheck.closedAfter, true, "Wizard dialog must close cleanly");

      // Clear transient stamp + ruler -> verify classic board hides Tools once transient items are cleared
      // (independent of whichever board happens to be active in config/active-board.json!).
      await fetch(`${baseUrl}/api/platform/tools/stamp`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ all: true }) });
      await fetch(`${baseUrl}/api/platform/tools/ruler`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ all: true }) });
      await page.waitForFunction(() => {
        const s = window.TT_BEAMER_PLATFORM_OVERLAY?.getSnapshot?.();
        return s && (s.stamps?.length ?? 0) === 0 && (s.rulers?.length ?? 0) === 0;
      }, { timeout: 5000 });
      await page.evaluate(() => {
        window.TT_BEAMER_PLATFORM_CONTROLS.applySnapshot({
          boardId: "classic-ui-test",
          config: {
            gameCategory: "boardgame",
            features: { physicalScale: false, measuringTools: false, layers: false, terrainOcclusion3d: false, tableHud: false },
          },
          boardState: {},
          rulers: [],
          stamps: [{ id: "stuck-1", kind: "circle", center: [0.5, 0.5], radius: 3, unit: "in" }],
          highlights: [],
        });
      });
      await page.waitForFunction(() => {
        const dock = document.getElementById("dashboard-modular-tools-dock");
        const btn = document.getElementById("dashboard-platform-tools-button");
        return (dock && !dock.hidden) || (btn && !btn.hidden);
      }, { timeout: 5000 });
      await page.evaluate(() => {
        window.TT_BEAMER_PLATFORM_CONTROLS.applySnapshot({
          boardId: "classic-ui-test",
          config: {
            gameCategory: "boardgame",
            features: { physicalScale: false, measuringTools: false, layers: false, terrainOcclusion3d: false, tableHud: false },
          },
          boardState: {},
          rulers: [],
          stamps: [],
          highlights: [],
        });
      });
      await page.waitForFunction(() => {
        const dock = document.getElementById("dashboard-modular-tools-dock");
        const btn = document.getElementById("dashboard-platform-tools-button");
        return (!dock || dock.hidden) && (!btn || btn.hidden);
      }, { timeout: 5000 });

      // Enable measuringTools on a wargame snapshot -> Tools dock (or drawer on hybrid board) renders cleanly without Role dropdown!
      await page.evaluate(() => {
        window.TT_BEAMER_PLATFORM_CONTROLS.applySnapshot({
          boardId: "wg-ui-test",
          config: {
            gameCategory: "wargame",
            features: { physicalScale: true, measuringTools: true, layers: true, terrainOcclusion3d: false, tableHud: false },
            physicalSize: { width: 44, height: 30, unit: "in" },
            layerPresets: [{ id: "setup", name: "Setup", visibleLayerIds: ["setup"] }, { id: "battle", name: "Active Play", visibleLayerIds: [] }],
          },
          boardState: {},
          rulers: [],
          stamps: [],
          highlights: [],
        });
      });
      await page.waitForFunction(() => {
        const dock = document.getElementById("dashboard-modular-tools-dock");
        const btn = document.getElementById("dashboard-platform-tools-button");
        return (dock && !dock.hidden) || (btn && !btn.hidden);
      }, { timeout: 5000 });
      const dockOpen = await page.$eval("#dashboard-modular-tools-dock", el => !el.hidden);
      if (!dockOpen) await page.click("#dashboard-platform-tools-button");
      const toolsUi = await page.$eval(dockOpen ? "#dashboard-modular-tools-dock" : "#dashboard-platform-tools", el => ({
        visible: !el.hidden,
        text: el.textContent || "",
      }));
      assert.equal(toolsUi.visible, true, "Dashboard Tools panel/dock must open when enabled on a wargame board");
      assert.ok(toolsUi.text.includes("Measure") && toolsUi.text.includes("Radius") && toolsUi.text.includes("Battlemap"), "Tools panel must show prominent Measure, Radius & Battlemap controls");
      assert.ok(!/Player A|Role/i.test(toolsUi.text), "Tools panel must NOT show confusing Player Role dropdown");

      // Pixel-level 3D occlusion masking test in real Chromium HTML5 Canvas 2D!
      const pixelCheck = await page.evaluate(async () => {
        const occMod = await import("/src/app/lib/domain/occlusion-geometry.js");
        const size = { width: 44, height: 30, unit: "in" };
        const ruinPoly = [[0.40, 0.35], [0.62, 0.35], [0.62, 0.42], [0.47, 0.42], [0.47, 0.60], [0.40, 0.60]];
        const masks = occMod.computeBoardOcclusionMasks({
          rooms: [{ id: "ruin", name: "L-Ruin", polygon: ruinPoly, meta: { elevation: { height: 5, unit: "in" } } }],
          rigPose: { projector: { x: 22, y: -8, z: 65, unit: "in" }, camera: { x: 22, y: 15, z: 65, unit: "in" } },
          physicalSize: size,
        });

        const canvas = document.createElement("canvas");
        canvas.width = 640;
        canvas.height = 480;
        const c = canvas.getContext("2d");
        // Paint bright red floor fire everywhere on the board
        c.fillStyle = "rgba(255, 40, 0, 1)";
        c.fillRect(0, 0, 640, 480);

        window.TT_BEAMER_PLATFORM_OVERLAY.setSnapshot({
          boardId: "pixel-test",
          config: {
            physicalSize: size,
            surface: { matContrast: "dark", gridOverlay: { enabled: false } },
            layers: [],
            layerPresets: [],
            occlusionOptions: { maskFloorBy3dTerrain: true, smartLabelClamping: true },
            hud: {
              enabled: true,
              panels: [{
                id: "hud-1",
                title: "LIVE MATCH HUD",
                side: "left",
                offsetX: 0.02,
                offsetY: 0.05,
                width: 0.25,
                height: 0.85,
                accentColor: "#38bdf8",
                widgets: [
                  { id: "r", kind: "counter", label: "Round", stateKey: "round", color: "#f59e0b" },
                  { id: "p", kind: "stepper", label: "Phase", stateKey: "phaseIndex", steps: ["Move", "Shoot", "Fight"], color: "#38bdf8" },
                ],
              }],
            },
          },
          boardState: { round: 2, phaseIndex: 1 },
          rulers: [],
          stamps: [
            // Surface-plane roof effect intentionally painted ON TOP of the ruin roof (at [0.52, 0.38])
            { id: "roof-marker", kind: "circle", center: [0.52, 0.38], radius: 1.5, unit: "in", color: "#00e5ff", fillOpacity: 0.85, renderPlane: "surface" },
          ],
          highlights: [],
          occlusion: {
            projectorOcclusionPolygons: masks.projectorOcclusionPolygons,
            cameraBlindSpotPolygons: masks.cameraBlindSpotPolygons,
            losBlockers: masks.losBlockers,
            scannedMask: null,
          },
        });

        window.TT_BEAMER_PLATFORM_OVERLAY.drawBoardPlatformOverlays(c, { id: "pixel-test", rooms: [] }, {
          width: 640, height: 480, now: 1000, output: true,
        });

        const sample = (nx, ny) => Array.from(c.getImageData(Math.round(nx * 640), Math.round(ny * 480), 1, 1).data);
        // Front floor (in front of ruin): must stay bright red fire
        const frontFloor = sample(0.50, 0.25);
        // Shadow behind top ruin wall (where floor fire would have bled onto wall/roof): must be punched out (A === 0)!
        const shadowedBehind = sample(0.55, 0.45);
        // Roof surface-plane marker (drawn after mask): must be bright cyan!
        const roofSurface = sample(0.52, 0.38);

        // Also render declarative HUD on a separate canvas and verify painted pixels!
        const hudCanvas = document.createElement("canvas");
        hudCanvas.width = 640;
        hudCanvas.height = 480;
        const hctx = hudCanvas.getContext("2d");
        window.TT_BEAMER_PLATFORM_HUD.setSnapshot(window.TT_BEAMER_PLATFORM_OVERLAY.getSnapshot());
        const hudDrawn = window.TT_BEAMER_PLATFORM_HUD.drawProjectorHud({
          now: Date.now(), output: true, targetContext: hctx, targetWidth: 640, targetHeight: 480, board: { id: "pixel-test" },
        });
        const hudData = hctx.getImageData(0, 0, 640, 480).data;
        let nonZeroAlpha = 0;
        for (let i = 3; i < hudData.length; i += 4) if (hudData[i] > 0) nonZeroAlpha++;

        return { frontFloor, shadowedBehind, roofSurface, hudDrawn, hudPaintedPixels: nonZeroAlpha };
      });

      assert.equal(pageErrors.length, 0, `Unexpected browser page errors: ${pageErrors.join("; ")}`);
      assert.ok(pixelCheck.frontFloor[0] > 200 && pixelCheck.frontFloor[3] === 255, `Front floor should be lit red fire, got ${pixelCheck.frontFloor}`);
      assert.equal(pixelCheck.shadowedBehind[3], 0, `Shadowed area behind 3D ruin MUST be punched out (alpha=0) to prevent bleed-through, got ${pixelCheck.shadowedBehind}`);
      assert.ok(pixelCheck.roofSurface[2] > 150 && pixelCheck.roofSurface[3] > 150, `Surface-plane roof effect must remain visible on top of ruin, got ${pixelCheck.roofSurface}`);
      assert.equal(pixelCheck.hudDrawn, true);
      assert.ok(pixelCheck.hudPaintedPixels > 10000, `HUD should paint substantial visible pixels, got ${pixelCheck.hudPaintedPixels}`);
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
