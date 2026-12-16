import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

test("server boots cleanly from a missing/0-default board and loads all Nemesis B default red lights on board switch", async () => {
  const activeFile = path.join(REPO_ROOT, "config", "runtime-active-animations.json");
  const activeBoardFile = path.join(REPO_ROOT, "config", "active-board.json");
  const prevActive = fs.existsSync(activeFile) ? fs.readFileSync(activeFile, "utf8") : null;
  const prevBoard = fs.existsSync(activeBoardFile) ? fs.readFileSync(activeBoardFile, "utf8") : null;

  // Simulate leftover boardId from another branch/profile that has 0 defaultAnimations (or doesn't exist)
  fs.writeFileSync(activeFile, JSON.stringify({
    schema: "tt-beamer.runtime-active.v1",
    boardId: "nonexistent-zero-default-board",
    runningAnimations: [],
    persistedAt: new Date().toISOString(),
  }));

  const port = 18943;
  const baseUrl = `http://127.0.0.1:${port}`;
  const srv = spawn(process.execPath, ["server.mjs"], {
    cwd: REPO_ROOT,
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", TT_BEAMER_DISABLE_SSR: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`${baseUrl}/api/live/state`);
        if (r.ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }

    const bootState = await (await fetch(`${baseUrl}/api/live/state`)).json();
    assert.ok(bootState?.session?.snapshot?.selectedBoard, "Boot must always select a valid board even after a stale boardId");

    // Switch to nemesis-board-b via context-update and verify ALL 20 default animations (including 8 red lamps!) start!
    const switchResp = await fetch(`${baseUrl}/api/live/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mutationType: "context-update",
        payload: {
          selectedBoard: "nemesis-board-b",
          selectedLayout: "nemesis-board-b",
          contextSwitchTransactionId: `ctx-nemesis-b-${Date.now()}`,
        },
      }),
    });
    assert.equal(switchResp.ok, true);

    const afterState = await (await fetch(`${baseUrl}/api/live/state`)).json();
    const running = afterState?.session?.snapshot?.runtime?.runningAnimations || [];
    const redLamps = running.filter((a) => a.boardId === "nemesis-board-b" && a.colorHex === "#ff0000" && a.roomAssetRef === "solid-color");
    const blueLamps = running.filter((a) => a.boardId === "nemesis-board-b" && a.colorHex === "#0000ff" && a.roomAssetRef === "solid-color");
    assert.equal(redLamps.length, 8, `Expected all 8 red lamps (room-65..72) to auto-start on nemesis-board-b, got ${redLamps.length}`);
    assert.equal(blueLamps.length, 8, `Expected all 8 blue lamps (room-73..81) to auto-start on nemesis-board-b, got ${blueLamps.length}`);
    assert.ok(running.some((a) => a.scope === "cluster" && a.clusterId === "cluster-1"), "Expected default all-rooms cluster light to auto-start");
  } finally {
    srv.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 250));
    if (prevActive !== null) fs.writeFileSync(activeFile, prevActive);
    else if (fs.existsSync(activeFile)) fs.unlinkSync(activeFile);
    if (prevBoard !== null) fs.writeFileSync(activeBoardFile, prevBoard);
    else if (fs.existsSync(activeBoardFile)) fs.unlinkSync(activeBoardFile);
  }
});
