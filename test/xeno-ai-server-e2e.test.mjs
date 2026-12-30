import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");

async function waitForServer(port, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/xeno-ai/catalog`);
      if (res.ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`Server on port ${port} did not become ready within ${timeoutMs}ms`);
}

test("Live server E2E: Xeno AI endpoints, optional board scoping, TTS cards, and local provider status", async () => {
  const port = 14800 + Math.floor(Math.random() * 500);
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "ttb-xeno-e2e-"));
  const runtimeStatePath = path.join(ROOT, "config", "runtime-xeno-ai.json");
  const boardAPath = path.join(ROOT, "config", "boards", "nemesis-board-a.json");
  let origBoardA = null;
  try { origBoardA = await readFile(boardAPath, "utf8"); } catch {}
  let origRuntime = null;
  try { origRuntime = await readFile(runtimeStatePath, "utf8"); } catch {}

  const server = spawn(process.execPath, ["server.mjs"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      TT_BEAMER_SSR_AUTOSTART: "0",
      TT_BEAMER_LIVE_LOG_PATH: path.join(tmpDir, "live.jsonl"),
      TT_BEAMER_XENO_STATE_PATH: path.join(tmpDir, "runtime-xeno-ai.json"),
      TT_BEAMER_AI_CREDENTIALS_PATH: path.join(tmpDir, "ai-credentials.local.json"),
      TT_BEAMER_XENO_DISABLE_CLI_PROBE: "1",
      TT_BEAMER_OUTPUT_CAMERA_IP: "127.0.0.1",
      ANTHROPIC_API_KEY: "sk-ant-e2e-configured-test-key",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    await waitForServer(port);
    const base = `http://127.0.0.1:${port}`;

    // 1. Optional scoping: supported (and OFF by default) on Nemesis A/B & Lockdown A/B, NOT on Frostpunk
    for (const boardId of ["nemesis-board-a", "nemesis-board-b", "nemesis-lockdown-a", "nemesis-lockdown-b"]) {
      const st = await (await fetch(`${base}/api/xeno-ai/state?boardId=${boardId}`)).json();
      assert.equal(st.supported, true, `${boardId} should support AI Xeno Player`);
      assert.equal(st.enabled, false, `${boardId} should default to disabled`);
    }

    const stFrost = await (await fetch(`${base}/api/xeno-ai/state?boardId=frostpunk`)).json();
    assert.equal(stFrost.supported, false);

    // 1b. Camera-required gate: without a live camera frame, enabling and showing on Dashboard MUST be blocked (412 needsCamera: true)
    const noCamEnable = await fetch(`${base}/api/xeno-ai/enable`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ boardId: "nemesis-lockdown-a", enabled: true }),
    });
    assert.equal(noCamEnable.status, 412);
    assert.equal((await noCamEnable.json()).needsCamera, true);

    const noCamVis = await fetch(`${base}/api/xeno-ai/ui-visibility`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ showInDashboard: true }),
    });
    assert.equal(noCamVis.status, 412);
    assert.equal((await noCamVis.json()).needsCamera, true);

    // Helper to push a live camera JPEG frame through the real /api/camera/frame endpoint
    const sampleJpeg = await readFile(path.join(ROOT, "builtin-addons/nemesis/resources/xeno-ai/cards/en/action/action-01.jpg"));
    async function pushLiveCameraFrame() {
      const up = await fetch(`${base}/api/camera/frame`, {
        method: "POST",
        headers: {
          "Content-Type": "image/jpeg",
          "Content-Length": String(sampleJpeg.length),
          Origin: base,
        },
        body: sampleJpeg,
      });
      assert.equal(up.status, 204, "camera frame upload should succeed");
    }
    await pushLiveCameraFrame();

    // Enabling on Lockdown A works cleanly once a camera is streaming
    const enabledLock = await (await fetch(`${base}/api/xeno-ai/enable`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ boardId: "nemesis-lockdown-a", enabled: true }),
    })).json();
    assert.equal(enabledLock.enabled, true);
    assert.equal(enabledLock.match.boardId, "nemesis-lockdown-a");
    assert.equal(enabledLock.match.handCount, 3);
    // Turn back off so Lockdown stays optional
    await fetch(`${base}/api/xeno-ai/enable`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ boardId: "nemesis-lockdown-a", enabled: false }),
    });

    // 2. Enable on Nemesis A -> initializes Round 1 match (3 in hand, 7 in deck, 0 discard, no leaks)
    const enabled = await (await fetch(`${base}/api/xeno-ai/enable`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ boardId: "nemesis-board-a", enabled: true }),
    })).json();
    assert.equal(enabled.enabled, true);
    assert.equal(enabled.match.round, 1);
    assert.equal(enabled.match.handCount, 3);
    assert.equal(enabled.match.deckCount, 7);
    assert.equal(enabled.match.discardCount, 0);
    assert.equal("hand" in enabled.match, false);

    // 3. Config update: toggle Event Phase mode, excludeMetamorphosis house rule & HUD layout
    assert.equal(enabled.config.excludeMetamorphosis, false);
    assert.equal(enabled.match.deckTotalCount, 10);
    const cfgRes = await (await fetch(`${base}/api/xeno-ai/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        boardId: "nemesis-board-a",
        eventPhaseMode: "bag-until-first-encounter",
        excludeMetamorphosis: true,
        hudLayout: { x: 0.72, y: 0.1, width: 0.25, height: 0.78, rotationDeg: 90 },
      }),
    })).json();
    assert.equal(cfgRes.config.eventPhaseMode, "bag-until-first-encounter");
    assert.equal(cfgRes.config.excludeMetamorphosis, true);
    assert.equal(cfgRes.match.deckTotalCount, 9);
    assert.equal(cfgRes.match.handCount + cfgRes.match.deckCount + cfgRes.match.discardCount, 9);
    assert.equal(cfgRes.config.hudLayout.rotationDeg, 90);
    // Toggle excludeMetamorphosis back off -> restores 10-card deck cleanly
    const cfgResBack = await (await fetch(`${base}/api/xeno-ai/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ boardId: "nemesis-board-a", excludeMetamorphosis: false }),
    })).json();
    assert.equal(cfgResBack.config.excludeMetamorphosis, false);
    assert.equal(cfgResBack.match.deckTotalCount, 10);
    assert.equal(cfgResBack.match.handCount + cfgResBack.match.deckCount + cfgResBack.match.discardCount, 10);

    // 4. Static TTS card images served with 200 OK JPEG
    for (const rel of [
      "/resources/xeno-ai/cards/en/action/action-01.jpg",
      "/resources/xeno-ai/cards/en/action/back.jpg",
      "/resources/xeno-ai/cards/en/attack/attack-19.jpg",
      "/resources/xeno-ai/cards/en/event/event-06.jpg",
    ]) {
      const r = await fetch(`${base}${rel}`);
      assert.equal(r.status, 200, `${rel} should return 200`);
      const buf = Buffer.from(await r.arrayBuffer());
      assert.equal(buf[0], 0xff);
      assert.equal(buf[1], 0xd8);
    }

    // 5. Card catalog endpoint returns board-appropriate Event cards (Base=20, Lockdown=28) & calibration-surface returns 200
    const catBase = await (await fetch(`${base}/api/xeno-ai/catalog?boardId=nemesis-board-a`)).json();
    assert.equal(catBase.attackCards.length, 20);
    assert.equal(catBase.eventCards.length, 20);
    const catLockdown = await (await fetch(`${base}/api/xeno-ai/catalog?boardId=nemesis-lockdown-b`)).json();
    assert.equal(catLockdown.eventCards.length, 28);
    const surfRes = await fetch(`${base}/api/xeno-ai/calibration-surface?boardId=nemesis-lockdown-b`);
    assert.equal(surfRes.status, 200);
    const surfJson = await surfRes.json();
    assert.equal(surfJson.ok, true);

    // 6. Local provider status endpoint works & exposes all 6 providers without leaking keys
    const prov = await (await fetch(`${base}/api/xeno-ai/providers`)).json();
    assert.equal(Object.keys(prov.statuses).length, 6);
    assert.ok(prov.statuses["antigravity-cli"]);
    assert.ok(prov.statuses["claude-code-cli"]);
    assert.ok(prov.statuses["codex-cli"]);
    assert.ok(prov.statuses["anthropic-api"]);
    assert.ok(prov.statuses["openai-api"]);
    assert.ok(prov.statuses["google-api"]);
    assert.equal(prov.readiness.ready, true);

    // 7. Switching to unconfigured provider blocks enabling with 412 needsSetup: true
    await pushLiveCameraFrame();
    await fetch(`${base}/api/xeno-ai/providers/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "openai-api" }),
    });
    const blockedRes = await fetch(`${base}/api/xeno-ai/enable`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ boardId: "nemesis-lockdown-b", enabled: true }),
    });
    assert.equal(blockedRes.status, 412);
    const blockedBody = await blockedRes.json();
    assert.equal(blockedBody.needsSetup, true);
  } finally {
    server.kill("SIGTERM");
    await new Promise(r => setTimeout(r, 300));
    if (origBoardA !== null) await writeFile(boardAPath, origBoardA, "utf8");
    else await rm(boardAPath, { force: true });
    if (origRuntime !== null) await writeFile(runtimeStatePath, origRuntime, "utf8");
    else await rm(runtimeStatePath, { force: true });
    await rm(tmpDir, { recursive: true, force: true });
  }
});
