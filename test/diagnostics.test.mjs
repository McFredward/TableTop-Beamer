import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import {
  createDiagnosticCollector,
  readTailText,
  redactSensitiveText,
  rotateLogFileIfOversized,
  sanitizeForJson,
} from "../src/server/diagnostics.mjs";

function simpleZip(entries) {
  // Minimal valid ZIP writer/extractor mirror matching server.mjs buildZipArchive
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.path, "utf8");
    const raw = e.data;
    const comp = deflateRawSync(raw);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    chunks.push(lh, nameBuf, comp);
    central.push({ nameBuf, compLen: comp.length, rawLen: raw.length, offset });
    offset += 30 + nameBuf.length + comp.length;
  }
  const centralStart = offset;
  for (const c of central) {
    const h = Buffer.alloc(46);
    h.writeUInt32LE(0x02014b50, 0);
    h.writeUInt16LE(20, 6);
    h.writeUInt16LE(8, 10);
    h.writeUInt32LE(c.compLen, 20);
    h.writeUInt32LE(c.rawLen, 24);
    h.writeUInt16LE(c.nameBuf.length, 28);
    h.writeUInt32LE(c.offset, 42);
    chunks.push(h, c.nameBuf);
    offset += 46 + c.nameBuf.length;
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(central.length, 8);
  eocd.writeUInt16LE(central.length, 10);
  eocd.writeUInt32LE(offset - centralStart, 12);
  eocd.writeUInt32LE(centralStart, 16);
  chunks.push(eocd);
  return Buffer.concat(chunks);
}

function readZipEntries(buf) {
  const out = new Map();
  let pos = 0;
  while (pos + 30 <= buf.length && buf.readUInt32LE(pos) === 0x04034b50) {
    const method = buf.readUInt16LE(pos + 8);
    const compLen = buf.readUInt32LE(pos + 18);
    const nameLen = buf.readUInt16LE(pos + 26);
    const extraLen = buf.readUInt16LE(pos + 28);
    const name = buf.subarray(pos + 30, pos + 30 + nameLen).toString("utf8");
    const dataStart = pos + 30 + nameLen + extraLen;
    const rawSlice = buf.subarray(dataStart, dataStart + compLen);
    const data = method === 0 ? rawSlice : inflateRawSync(rawSlice);
    out.set(name, data.toString("utf8"));
    pos = dataStart + compLen;
  }
  return out;
}

test("redactSensitiveText strips API keys, tokens, passwords, and local usernames", () => {
  const sample = [
    "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
    "OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop",
    "ANTHROPIC_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwx",
    "GEMINI=AIzaSyA1234567890abcdefghijklmno",
    "HF=hf_AbCdEfGhIjKlMnOpQrStUvWx",
    "GH=ghp_1234567890abcdefghijklmno12345",
    '{"apiKey":"super-secret-value","hfToken":"hf_12345678901234567890","safe":"ok"}',
    "sshpass -p example-ssh-pass-123 ssh user@198.51.100.10",
    "https://admin:hunter2@example.local/api",
    "Path C:\\Users\\Alice\\Downloads\\map.png and /home/bob/tt-beamer/server.mjs",
  ].join("\n");

  const clean = redactSensitiveText(sample);
  assert.doesNotMatch(clean, /eyJhbGci/);
  assert.doesNotMatch(clean, /sk-proj-1234/);
  assert.doesNotMatch(clean, /sk-ant-api03/);
  assert.doesNotMatch(clean, /AIzaSyA1234/);
  assert.doesNotMatch(clean, /hf_AbCdEf/);
  assert.doesNotMatch(clean, /ghp_123456/);
  assert.doesNotMatch(clean, /super-secret-value/);
  assert.doesNotMatch(clean, /example-ssh-pass-123/);
  assert.match(clean, /sshpass -p \[REDACTED\] ssh user@198\.51\.100\.10/);
  assert.doesNotMatch(clean, /hunter2/);
  assert.doesNotMatch(clean, /Alice/);
  assert.doesNotMatch(clean, /\/home\/bob\//);
  assert.match(clean, /C:\\Users\\<user>\\Downloads\\map\.png/);
  assert.match(clean, /\/home\/<user>\/tt-beamer\/server\.mjs/);
  assert.match(clean, /"safe":"ok"/);

  const obj = sanitizeForJson({ apiKey: "secret", nested: { password: "pw", path: "/home/alice/x" } });
  assert.equal(obj.apiKey, "[REDACTED]");
  assert.equal(obj.nested.password, "[REDACTED]");
  assert.equal(obj.nested.path, "/home/<user>/x");
});

test("rotateLogFileIfOversized rotates large logs and readTailText bounds output cleanly", t => {
  const dir = mkdtempSync(path.join(tmpdir(), "ttb-diag-rot-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logFile = path.join(dir, "live-sync.jsonl");

  writeFileSync(logFile, "line1\nline2\nline3\nline4\nline5\n", "utf8");
  assert.equal(rotateLogFileIfOversized(logFile, 1024), false);
  const tail = readTailText(logFile, { maxBytes: 1024, maxLines: 2 });
  assert.equal(tail.text.trim(), "line4\nline5");

  assert.equal(rotateLogFileIfOversized(logFile, 10), true);
  assert.equal(readFileSync(path.join(dir, "live-sync.previous.jsonl"), "utf8").includes("line5"), true);
});

test("createDiagnosticCollector bundles server logs, previous crash logs, browser errors, and redacts secrets", t => {
  const root = mkdtempSync(path.join(tmpdir(), "ttb-diag-bundle-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "logs"), { recursive: true });
  mkdirSync(path.join(root, ".vision"), { recursive: true });
  writeFileSync(path.join(root, "start.log"), "Server started on C:\\Users\\Alice\\tt-beamer\n", "utf8");
  writeFileSync(path.join(root, "logs", "start.previous.log"), "Previous crash with hf_1234567890abcdefghij\n", "utf8");
  writeFileSync(path.join(root, "logs", "live-sync.jsonl"), '{"event":"boot"}\n{"event":"ok"}\n', "utf8");
  writeFileSync(path.join(root, ".vision", "settings.json"), JSON.stringify({ checkpoint: ".vision/nemesis.onnx", device: "auto" }), "utf8");

  let nowMs = Date.parse("2026-12-18T17:00:00Z");
  const collector = createDiagnosticCollector({
    rootDir: root,
    liveLogPath: path.join(root, "logs", "live-sync.jsonl"),
    appVersion: "2.3.0",
    now: () => new Date(nowMs),
  });

  collector.pushServerLine("info", ["Booted with key sk-proj-99999999999999999999"]);
  collector.recordClientEntries([
    { source: "dashboard", level: "error", message: "WebRTC failed on /home/bob/app", url: "/" },
    { source: "dashboard", level: "error", message: "WebRTC failed on /home/bob/app", url: "/" },
    { source: "output", level: "warn", message: "[58] boomerang-degraded", url: "/output/" },
  ], { userAgent: "TestAgent/1.0" });

  const sum = collector.summary();
  assert.equal(sum.serverLineCount, 1);
  assert.equal(sum.clientLogCount, 2, "identical rapid client errors should be deduplicated with repeatCount");
  assert.equal(sum.browserErrorCount, 1);
  assert.equal(sum.hasPreviousSessionLog, true);

  const { filename, zipBuffer } = collector.buildBundle({
    buildZip: simpleZip,
    getSystemSnapshot: () => ({ selectedBoard: "wargame", apiToken: "must-redact" }),
  });
  assert.match(filename, /^tt-beamer-diagnostics-v2\.3\.0-\d{8}-\d{6}Z\.zip$/);
  const files = readZipEntries(zipBuffer);
  assert.ok(files.has("README.txt"));
  assert.ok(files.has("system-summary.json"));
  assert.ok(files.has("server-console-buffer.log"));
  assert.ok(files.has("client-browser-errors.jsonl"));
  assert.ok(files.has("start.log"));
  assert.ok(files.has("start.previous.log"));
  assert.ok(files.has("live-sync.tail.jsonl"));
  assert.ok(files.has("vision-settings.json"));

  const sys = JSON.parse(files.get("system-summary.json"));
  assert.equal(sys.appVersion, "2.3.0");
  assert.equal(sys.selectedBoard, "wargame");
  assert.equal(sys.apiToken, "[REDACTED]");
  assert.doesNotMatch(files.get("server-console-buffer.log"), /sk-proj-9999/);
  assert.doesNotMatch(files.get("start.log"), /Alice/);
  assert.doesNotMatch(files.get("start.previous.log"), /hf_123456/);
  assert.doesNotMatch(files.get("client-browser-errors.jsonl"), /\/home\/bob\//);
  assert.match(files.get("client-browser-errors.jsonl"), /"repeatCount":2/);
});

test("launchers preserve previous start.log for crash diagnostics before truncating", () => {
  const sh = readFileSync(path.resolve("start.sh"), "utf8");
  const ps1 = readFileSync(path.resolve("start.ps1"), "utf8");
  assert.match(sh, /start\.previous\.log/, "start.sh must preserve previous start.log");
  assert.match(ps1, /start\.previous\.log/, "start.ps1 must preserve previous start.log");
  assert.match(ps1, /start\.previous\.log\.err/, "start.ps1 must preserve previous start.log.err");
});

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

test("live server E2E: /api/diagnostics/client-log, /summary, and /bundle serve a redacted ZIP archive", async t => {
  const port = await freePort();
  const tempLogDir = mkdtempSync(path.join(tmpdir(), "ttb-diag-e2e-"));
  const liveLogPath = path.join(tempLogDir, "live-sync.jsonl");
  t.after(() => rmSync(tempLogDir, { recursive: true, force: true }));

  const proc = spawn(process.execPath, ["server.mjs"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      TT_BEAMER_SSR_ENABLE: "0",
      TT_BEAMER_VISION_AUTOSTART: "0",
      TT_BEAMER_LIVE_LOG_PATH: liveLogPath,
    },
    stdio: "ignore",
  });
  t.after(() => { try { proc.kill("SIGTERM"); } catch {} });

  const baseUrl = `http://127.0.0.1:${port}`;
  let healthy = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) { healthy = true; break; }
    } catch {}
    await new Promise(r => setTimeout(r, 150));
  }
  assert.equal(healthy, true, "server did not become healthy in time");

  // Cross-origin POST must be blocked
  const badOrigin = await fetch(`${baseUrl}/api/diagnostics/client-log`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "http://evil.example" },
    body: JSON.stringify({ source: "dashboard", level: "error", message: "blocked" }),
  });
  assert.equal(badOrigin.status, 403);

  // Same-origin POST records browser error
  const postRes = await fetch(`${baseUrl}/api/diagnostics/client-log`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: baseUrl },
    body: JSON.stringify({
      entries: [
        { source: "dashboard", level: "error", message: "Test failure with sk-proj-secret1234567890abcdef", url: "/" },
      ],
    }),
  });
  assert.equal(postRes.status, 204);

  const sumRes = await fetch(`${baseUrl}/api/diagnostics/summary`);
  assert.equal(sumRes.status, 200);
  const sumData = await sumRes.json();
  assert.equal(sumData.ok, true);
  assert.ok(sumData.summary.browserErrorCount >= 1);

  const zipRes = await fetch(`${baseUrl}/api/diagnostics/bundle`);
  assert.equal(zipRes.status, 200);
  assert.equal(zipRes.headers.get("content-type"), "application/zip");
  assert.match(zipRes.headers.get("content-disposition") || "", /tt-beamer-diagnostics-v.+\.zip/);
  const zipBuf = Buffer.from(await zipRes.arrayBuffer());
  assert.equal(zipBuf.readUInt32LE(0), 0x04034b50, "response must be a valid ZIP archive");

  const entries = readZipEntries(zipBuf);
  assert.ok(entries.has("README.txt"));
  assert.ok(entries.has("system-summary.json"));
  assert.ok(entries.has("server-console-buffer.log"));
  assert.ok(entries.has("client-browser-errors.jsonl"));
  const clientText = entries.get("client-browser-errors.jsonl");
  assert.match(clientText, /Test failure with \[REDACTED_API_KEY\]/);
  assert.doesNotMatch(clientText, /secret1234567890/);
});
