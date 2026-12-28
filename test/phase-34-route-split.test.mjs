// Phase 34 Wave 0 — Contract tests for server-side route split (Track B rails).
//
// These tests pin the POST-34-B behavior of resolveStaticPath() and
// normalizeRoutePath() in server.mjs. Tests marked RED will fail on master
// (before Track B lands) and must flip GREEN when resolveStaticPath() is
// updated to route /ssr → index.html and /output* → output.html.
//
// Strategy: read server.mjs source as a string and assert the target logic
// via regex (same pattern as test/ssr-chromium-flags-merge.test.mjs). This
// avoids the complexity of importing a 4000-line CommonJS-style server module
// with its own process.exit calls.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { resolvePublicStaticFile } from "../src/server/static-file-security.mjs";

const SERVER_SRC = readFileSync("./server.mjs", "utf8");
const ROOT_DIR = process.cwd();

// Verify server.mjs delegates static resolution to the hardened allowlist module
test("resolveStaticPath(/ssr) returns index.html path (post-Track-B)", () => {
  assert.match(SERVER_SRC, /function resolveStaticPath\([\s\S]{0,200}resolvePublicStaticFile/);
  const resolved = resolvePublicStaticFile("/ssr", "/ssr", { rootDir: ROOT_DIR });
  assert.equal(resolved?.filePath, path.join(ROOT_DIR, "index.html"));
});

// Verify /output maps to output.html (thin consumer)
test("resolveStaticPath(/output) returns output.html path (post-Track-B)", () => {
  const resolved = resolvePublicStaticFile("/output", "/output", { rootDir: ROOT_DIR });
  assert.equal(resolved?.filePath, path.join(ROOT_DIR, "output.html"));
});

// Verify /output/final maps to output.html (thin consumer)
test("resolveStaticPath(/output/final) returns output.html path (post-Track-B)", () => {
  const resolved = resolvePublicStaticFile("/output/final", "/output/final", { rootDir: ROOT_DIR });
  assert.equal(resolved?.filePath, path.join(ROOT_DIR, "output.html"));
});

// EXPECTED: GREEN on master (regression)
test("normalizeRoutePath strips ?ssr=1 query (regression)", () => {
  // normalizeRoutePath is a pure function — extract it directly from source
  // and exercise it. This is regression coverage: the behavior must stay
  // correct after 34-B removes ?ssr=1 as a discriminator.
  const marker = "function normalizeRoutePath(";
  const start = SERVER_SRC.indexOf(marker);
  assert.ok(start >= 0, "server.mjs must contain function normalizeRoutePath(");
  let depth = 0;
  let i = SERVER_SRC.indexOf("{", start);
  const bodyStart = i;
  for (; i < SERVER_SRC.length; i++) {
    if (SERVER_SRC[i] === "{") depth++;
    else if (SERVER_SRC[i] === "}") {
      depth--;
      if (depth === 0) { i++; break; }
    }
  }
  const fnSrc = SERVER_SRC.slice(start, i);
  // eslint-disable-next-line no-new-func
  const factory = new Function(`${fnSrc}\nreturn normalizeRoutePath;`);
  const normalizeRoutePath = factory();

  const result = normalizeRoutePath("/output?ssr=1");
  assert.equal(
    result,
    "/output",
    "normalizeRoutePath('/output?ssr=1') must strip the query string and return '/output'.",
  );
  // Additional regression cases.
  assert.equal(normalizeRoutePath("/output/"), "/output", "trailing slash stripped");
  assert.equal(normalizeRoutePath("/"), "/", "root path unchanged");
});
