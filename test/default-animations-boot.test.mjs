import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

test("server boots cleanly from a missing/0-default board and loads all configured default animations on board switch", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ttb-default-anims-"));
  const boardsDir = path.join(tmpDir, "boards");
  fs.mkdirSync(boardsDir, { recursive: true });
  const activeBoardFile = path.join(tmpDir, "active-board.json");

  // Simulate leftover boardId from another profile that does not exist
  fs.writeFileSync(activeBoardFile, JSON.stringify({ boardId: "nonexistent-zero-default-board" }));

  const redRooms = Array.from({ length: 8 }, (_, i) => ({
    id: `room-r${i + 1}`,
    name: `R${i + 1}`,
    polygon: [[0.1, 0.1], [0.2, 0.1], [0.2, 0.2], [0.1, 0.2]],
  }));
  const blueRooms = Array.from({ length: 8 }, (_, i) => ({
    id: `room-b${i + 1}`,
    name: `B${i + 1}`,
    polygon: [[0.3, 0.1], [0.4, 0.1], [0.4, 0.2], [0.3, 0.2]],
  }));
  const demoBoard = {
    schema: "tt-beamer.board.v2",
    boardId: "demo-default-lamps",
    metadata: { name: "Demo Default Lamps", imageSrc: "" },
    roomCatalog: [...redRooms, ...blueRooms],
    roomClusters: [{ id: "cluster-1", name: "All Rooms", roomIds: [...redRooms, ...blueRooms].map(r => r.id) }],
    roomFx: {
      animations: [
        { id: "red-lamp", name: "Red Lamp", assetType: "coded", assetRef: "solid-color", colorHex: "#ff0000" },
        { id: "blue-lamp", name: "Blue Lamp", assetType: "coded", assetRef: "solid-color", colorHex: "#0000ff" },
      ],
    },
    defaultAnimations: [
      ...redRooms.map(r => ({ scope: "room", roomId: r.id, type: "red-lamp", roomAssetRef: "solid-color", colorHex: "#ff0000" })),
      ...blueRooms.map(r => ({ scope: "room", roomId: r.id, type: "blue-lamp", roomAssetRef: "solid-color", colorHex: "#0000ff" })),
      { scope: "cluster", clusterId: "cluster-1", type: "red-lamp", roomAssetRef: "solid-color", colorHex: "#ff0000" },
    ],
  };
  fs.writeFileSync(path.join(boardsDir, "demo-default-lamps.json"), JSON.stringify({ board: demoBoard }, null, 2));

  const port = 18943;
  const baseUrl = `http://127.0.0.1:${port}`;
  const srv = spawn(process.execPath, ["server.mjs"], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      TT_BEAMER_DISABLE_SSR: "1",
      TT_BEAMER_BOARDS_DIR: boardsDir,
      TT_BEAMER_ACTIVE_BOARD_PATH: activeBoardFile,
      TT_BEAMER_EXTENSIONS_DIR: path.join(tmpDir, "extensions"),
      TT_BEAMER_LOCAL_CATALOG_PATH: path.join(tmpDir, "extensions.local.json"),
      TT_BEAMER_PLATFORM_STATE_PATH: path.join(tmpDir, "platform-state.json"),
      TT_BEAMER_LIVE_LOG_PATH: path.join(tmpDir, "live.jsonl"),
    },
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
    assert.equal(bootState?.session?.snapshot?.selectedBoard, "demo-default-lamps", "Boot must fall back to a valid installed board after a stale boardId");

    // Re-switch via context-update and verify ALL configured default animations start cleanly
    const switchResp = await fetch(`${baseUrl}/api/live/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mutationType: "context-update",
        payload: {
          selectedBoard: "demo-default-lamps",
          selectedLayout: "demo-default-lamps",
          contextSwitchTransactionId: `ctx-demo-${Date.now()}`,
        },
      }),
    });
    assert.equal(switchResp.ok, true);

    const afterState = await (await fetch(`${baseUrl}/api/live/state`)).json();
    const running = afterState?.session?.snapshot?.runtime?.runningAnimations || [];
    const redLamps = running.filter((a) => a.boardId === "demo-default-lamps" && a.scope === "room" && a.colorHex === "#ff0000" && a.roomAssetRef === "solid-color");
    const blueLamps = running.filter((a) => a.boardId === "demo-default-lamps" && a.scope === "room" && a.colorHex === "#0000ff" && a.roomAssetRef === "solid-color");
    assert.equal(redLamps.length, 8, `Expected all 8 red lamps to auto-start, got ${redLamps.length}`);
    assert.equal(blueLamps.length, 8, `Expected all 8 blue lamps to auto-start, got ${blueLamps.length}`);
    assert.ok(running.some((a) => a.scope === "cluster" && a.clusterId === "cluster-1"), "Expected default cluster light to auto-start");
  } finally {
    srv.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 250));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
