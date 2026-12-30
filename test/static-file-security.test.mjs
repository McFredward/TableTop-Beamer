import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolvePublicStaticFile, verifyRealStaticPath } from "../src/server/static-file-security.mjs";

const ROOT = process.cwd();

test("resolvePublicStaticFile enforces strict allowlist and blocks secrets, logs, dotfiles, server source, and traversal", () => {
  const opts = {
    rootDir: ROOT,
    battlemapsDir: path.join(ROOT, "config", "battlemaps"),
  };

  // Sensitive / private paths MUST be denied (return null -> 403 Forbidden)
  const blocked = [
    "/config/ai-credentials.local.json",
    "/CONFIG/AI-CREDENTIALS.LOCAL.JSON",
    "/config/ai-credentials.local.json?v=1",
    "/config/runtime-output-pi.json",
    "/config/runtime-output-camera.json",
    "/config/runtime-xeno-ai.json",
    "/config/runtime-platform-state.json",
    "/config/runtime-projection-objects.json",
    "/config/runtime-active-animations.json",
    "/config/active-board.json",
    "/config/boards/nemesis-board-a.json",
    "/config/battlemaps/library.json",
    "/config/battlemaps/secret.local.json",
    "/logs/live-session.jsonl",
    "/logs/xeno-ai-thoughts.jsonl",
    "/logs/xeno-ai-last-scan.jpg",
    "/start.log",
    "/.env",
    "/.env.local",
    "/.git/HEAD",
    "/.git/config",
    "/.agents/skills/nemesis-labeling/SKILL.md",
    "/.vision/models/nemesis.onnx",
    "/server.mjs",
    "/package.json",
    "/start.sh",
    "/start.ps1",
    "/src/server/xeno-ai-credentials.mjs",
    "/src/live/hf9-command-pipeline.mjs",
    "/scripts/ai_inpaint_worker.py",
    "/node_modules/ws/package.json",
    "/test/static-file-security.test.mjs",
    // Traversal, backslash, dotfile, null-byte, and percent-encoding bypass attempts
    "/resources/../../config/ai-credentials.local.json",
    "/resources/%2e%2e/config/ai-credentials.local.json",
    "/resources/%2e%2e%2fconfig/ai-credentials.local.json",
    "/config/boards/assets/../../ai-credentials.local.json",
    "/config/battlemaps/../ai-credentials.local.json",
    "/src/app/..\\..\\server.mjs",
    "/resources/.env",
    "/resources/.hidden/secret.txt",
    "/src/app/foo.local.json",
    "/resources/foo.key",
    "/resources/foo.pem",
    "/config/ai-credentials.local.json%00.png",
    "/resources/%E0%A4%A", // malformed percent encoding
    "/resources/",
    "/src/app/",
  ];

  for (const p of blocked) {
    assert.equal(resolvePublicStaticFile(p, p, opts), null, `Expected blocked path to return null: ${p}`);
  }

  // Legitimate public paths MUST resolve inside their expected base directories
  const allowed = [
    ["/", path.join(ROOT, "index.html")],
    ["/index.html", path.join(ROOT, "index.html")],
    ["/ssr", path.join(ROOT, "index.html")],
    ["/output", path.join(ROOT, "output.html")],
    ["/output/", path.join(ROOT, "output.html")],
    ["/output/final", path.join(ROOT, "output.html")],
    ["/src/app.js", path.join(ROOT, "src", "app.js")],
    ["/src/styles.css", path.join(ROOT, "src", "styles.css")],
    ["/src/app/runtime/ui/pi-output.js", path.join(ROOT, "src", "app", "runtime", "ui", "pi-output.js")],
    ["/src/styles/design-system/dashboard.css", path.join(ROOT, "src", "styles", "design-system", "dashboard.css")],
    ["/vendor/calibration-opencv.js", path.join(ROOT, "node_modules", "@techstark", "opencv-js", "dist", "opencv.js")],
    ["/vendor/polygon-clipping.js", path.join(ROOT, "node_modules", "polygon-clipping", "dist", "polygon-clipping.umd.min.js")],
    ["/scripts/setup-pi-output.sh", path.join(ROOT, "scripts", "setup-pi-output.sh")],
    ["/scripts/v4l2-camera-uploader.py", path.join(ROOT, "scripts", "v4l2-camera-uploader.py")],
    ["/scripts/setup-windows-output.ps1", path.join(ROOT, "scripts", "setup-windows-output.ps1")],
    ["/config/global-defaults.json", path.join(ROOT, "config", "global-defaults.json")],
    ["/config/boards/assets/board.jpg", path.join(ROOT, "config", "boards", "assets", "board.jpg")],
    ["/config/battlemaps/tavern.png", path.join(ROOT, "config", "battlemaps", "tavern.png")],
    ["/config/battlemaps/thumbs/tavern.jpg", path.join(ROOT, "config", "battlemaps", "thumbs", "tavern.jpg")],
    ["/resources/xeno-ai/reference/nemesis-pieces-overhead.jpg", path.join(ROOT, "resources", "xeno-ai", "reference", "nemesis-pieces-overhead.jpg")],
    ["/public/vendor/mediasoup-client.min.js", path.join(ROOT, "public", "vendor", "mediasoup-client.min.js")],
  ];

  for (const [reqPath, expectedFile] of allowed) {
    const res = resolvePublicStaticFile(reqPath, reqPath, opts);
    assert.ok(res, `Expected public path to be allowed: ${reqPath}`);
    assert.equal(res.filePath, expectedFile, `Unexpected resolved path for ${reqPath}`);
  }
});

test("verifyRealStaticPath blocks symlink escape pointing to dummy credentials file outside allowed directory", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "ttb-static-symlink-"));
  try {
    const resourcesDir = path.join(tmpRoot, "resources");
    const configDir = path.join(tmpRoot, "config");
    await mkdir(resourcesDir, { recursive: true });
    await mkdir(configDir, { recursive: true });
    const dummyCreds = path.join(configDir, "ai-credentials.local.json");
    await writeFile(dummyCreds, JSON.stringify({ providers: { openai: { apiKey: "DUMMY_KEY_12345" } } }), "utf8");
    const safeFile = path.join(resourcesDir, "safe.txt");
    await writeFile(safeFile, "ok", "utf8");
    const evilLink = path.join(resourcesDir, "leak.txt");
    await symlink(dummyCreds, evilLink);

    const resolvedSafe = resolvePublicStaticFile("/resources/safe.txt", "/resources/safe.txt", { rootDir: tmpRoot });
    assert.ok(resolvedSafe);
    assert.ok(await verifyRealStaticPath(resolvedSafe.filePath, resolvedSafe.allowedBaseDir));

    const resolvedEvil = resolvePublicStaticFile("/resources/leak.txt", "/resources/leak.txt", { rootDir: tmpRoot });
    assert.ok(resolvedEvil);
    assert.equal(
      await verifyRealStaticPath(resolvedEvil.filePath, resolvedEvil.allowedBaseDir),
      null,
      "Symlink escaping resources/ to config/ai-credentials.local.json MUST be blocked",
    );
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test("live HTTP server blocks private files (credentials, logs, .env, .git, server.mjs) over LAN/loopback while serving public UI assets", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "ttb-static-http-"));
  const dummyCredsPath = path.join(tmpDir, "ai-credentials.local.json");
  await writeFile(dummyCredsPath, JSON.stringify({ providers: { openai: { apiKey: "DUMMY_TEST_ONLY" } } }), "utf8");
  const port = 16120 + Math.floor(Math.random() * 200);
  const server = spawn(process.execPath, ["server.mjs"], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOST: "0.0.0.0",
      PORT: String(port),
      TT_BEAMER_SSR_AUTOSTART: "0",
      TT_BEAMER_AI_CREDENTIALS_PATH: dummyCredsPath,
      TT_BEAMER_LIVE_LOG_PATH: path.join(tmpDir, "live.jsonl"),
      TT_BEAMER_PAIRED_CAMERA_PATH: path.join(tmpDir, "cam.json"),
      TT_BEAMER_XENO_STATE_PATH: path.join(tmpDir, "xeno.json"),
      TT_BEAMER_XENO_DISABLE_CLI_PROBE: "1",
    },
    stdio: "ignore",
  });

  try {
    const base = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 60; i++) {
      try {
        if ((await fetch(`${base}/api/health`)).ok) { ready = true; break; }
      } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(ready, "Test server must boot cleanly");

    // Pick a non-loopback IPv4 address on this host if present (simulates request from another LAN device)
    const lanIps = Object.values(os.networkInterfaces())
      .flat()
      .filter(a => a && a.family === "IPv4" && !a.internal)
      .map(a => a.address);
    const origins = lanIps.length ? [base, `http://${lanIps[0]}:${port}`] : [base];

    const mustDeny = [
      "/config/ai-credentials.local.json",
      "/config/active-board.json",
      "/config/runtime-active-animations.json",
      "/logs/xeno-ai-thoughts.jsonl",
      "/.env",
      "/.git/HEAD",
      "/server.mjs",
      "/src/server/xeno-ai-credentials.mjs",
      "/package.json",
      "/resources/../../config/ai-credentials.local.json",
      "/resources/%2e%2e/config/ai-credentials.local.json",
      "/config/battlemaps/../ai-credentials.local.json",
    ];

    for (const origin of origins) {
      for (const p of mustDeny) {
        const resp = await fetch(`${origin}${p}`);
        assert.equal(resp.status, 403, `Expected 403 for ${origin}${p}, got ${resp.status}`);
        const text = await resp.text();
        assert.ok(!text.includes("DUMMY_TEST_ONLY"), `Must never leak credentials on ${p}`);
      }
    }

    // Legitimate frontend & asset routes still work cleanly!
    const probeRel = path.join("resources", "animations", `_security-probe-${process.pid}.gif`);
    const probeAbs = path.join(ROOT, probeRel);
    await mkdir(path.dirname(probeAbs), { recursive: true });
    await writeFile(probeAbs, Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "binary"));
    try {
      const mustAllow = [
        "/",
        "/output/",
        "/src/styles.css",
        "/src/app.js",
        "/config/global-defaults.json",
        "/scripts/setup-pi-output.sh",
        "/scripts/setup-windows-output.ps1",
        "/vendor/polygon-clipping.js",
        `/${probeRel.replaceAll("\\", "/")}`,
      ];
      for (const p of mustAllow) {
        const resp = await fetch(`${base}${p}`);
        assert.equal(resp.status, 200, `Expected 200 for legitimate static asset ${p}, got ${resp.status}`);
      }
    } finally {
      await rm(probeAbs, { force: true }).catch(() => {});
    }

    // HEAD request returns 200 with empty body
    const headResp = await fetch(`${base}/src/styles.css`, { method: "HEAD" });
    assert.equal(headResp.status, 200);
    assert.equal(await headResp.text(), "");
  } finally {
    try { server.kill("SIGTERM"); } catch {}
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});
