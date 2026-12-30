#!/usr/bin/env node
// TableTop Beamer Add-on Validator
// Usage: node scripts/validate-addon.mjs <path-to-addon-dir>
// Verifies manifest contract, board descriptor, route scoping, symlink hygiene,
// and CSS scoping rules before submitting an add-on to the TableTop Beamer catalog.

import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateAddonManifest } from "../src/server/addon-sdk.mjs";
import { inspectBoardPackageDir, validateBoardPackageDir } from "../src/server/board-package-addon.mjs";

const UNSCOPED_CSS_PATTERNS = [
  { re: /(?:^|[\r\n}])\s*body\b/g, msg: "Unscoped `body` selector (scope under `.ttb-addon-<id>` instead)." },
  { re: /(?:^|[\r\n}])\s*\*\s*\{/g, msg: "Global `* { ... }` selector (scope under `.ttb-addon-<id> *` instead)." },
  { re: /(?:^|[\r\n}])\s*(?:button|input|select|label|h1|h2)\b[^{]*\{/g, msg: "Unscoped element selector (`button`/`input`/`select`/`h1`/`h2`) will collide with TableTop Beamer shell." },
  { re: /(?:^|[\r\n}])\s*\.panel\b[^{]*\{/g, msg: "Unscoped `.panel` selector collides with TableTop Beamer panels." },
  { re: /(?:^|[\r\n}])\s*#stage\b/g, msg: "Global `#stage` selector collides with TableTop Beamer's core `#stage`." },
];

const DIRECT_VIDEO_GUM_RE = /\bgetUserMedia\s*\(\s*\{[^}]*\bvideo\b/s;

async function walkFiles(dir, relBase = "") {
  const out = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const abs = path.join(dir, entry.name);
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    const info = await lstat(abs);
    if (info.isSymbolicLink()) {
      out.push({ abs, rel, isSymlink: true });
      continue;
    }
    if (info.isDirectory()) {
      out.push(...await walkFiles(abs, rel));
    } else if (info.isFile()) {
      out.push({ abs, rel, isSymlink: false });
    }
  }
  return out;
}

export async function validateAddonDirectory(targetDir) {
  const resolved = path.resolve(targetDir);
  const errors = [];
  const warnings = [];

  const indexPath = path.join(resolved, "index.mjs");
  const indexStat = await lstat(indexPath).catch(() => null);
  const hasIndex = Boolean(indexStat && indexStat.isFile() && !indexStat.isSymbolicLink());

  // 1. Check symlinks across the entire add-on directory
  const files = await walkFiles(resolved);
  for (const file of files) {
    if (file.isSymlink) {
      errors.push(`Symlink not allowed in add-on package: ${file.rel}`);
    }
  }

  // If no index.mjs is present, validate as a zero-code Board Package Add-on (exported board zip contents).
  if (!hasIndex) {
    const pkgInfo = await inspectBoardPackageDir(resolved);
    if (pkgInfo) {
      const pkgResult = await validateBoardPackageDir(resolved);
      const mergedErrors = [...errors, ...pkgResult.errors];
      return {
        ok: mergedErrors.length === 0,
        kind: "board-package",
        errors: mergedErrors,
        warnings: [...warnings, ...pkgResult.warnings],
        id: pkgResult.id,
        version: pkgResult.version,
      };
    }
    return {
      ok: false,
      kind: "unknown",
      errors: [
        ...errors,
        `Directory is neither an SDK add-on (missing ${indexPath}) nor a Board Package add-on (missing package.json with schema 'tt-beamer.board-package.v4').`,
      ],
      warnings,
      id: null,
    };
  }

  // 2. Import & validate manifest
  let manifest = null;
  try {
    const mod = await import(`${pathToFileURL(indexPath).href}?validate=${Date.now()}`);
    manifest = mod.default ?? mod.extension ?? null;
  } catch (err) {
    errors.push(`Failed to import index.mjs: ${err?.message || err}`);
  }

  if (manifest) {
    const check = validateAddonManifest(manifest);
    errors.push(...check.errors);

    const hasDeclaredBoard = Boolean(manifest.board || (Array.isArray(manifest.boards) && manifest.boards.length > 0));
    if (!hasDeclaredBoard) {
      warnings.push("Add-on does not declare `board` (or `boards`). To appear in the Boards dropdown, add a `board: { id, name, ... }` descriptor.");
    }
    if (hasDeclaredBoard && !manifest.dashboardModule) {
      errors.push("Add-on declares `board` / `boards` without `dashboardModule` (`/extensions/<id>/...`).");
    }
    if (manifest.openPath && !manifest.board) {
      warnings.push("Standalone `openPath` add-ons are deprecated. Register a `board` + `dashboardModule` so the add-on integrates natively inside TableTop Beamer.");
    }
    if (Array.isArray(manifest.models)) {
      for (const m of manifest.models) {
        if (m && typeof m === "object" && !m.sha256) {
          warnings.push(`Model '${m.id || m.asset || m.name || "unnamed"}' does not declare a 'sha256' checksum; add a 64-char SHA-256 digest for download integrity verification.`);
        }
      }
    }
    const LARGE_MODEL_EXT_RE = /\.(?:onnx|pt|pth|safetensors|ckpt|gguf|tflite|bin)$/i;
    for (const file of files) {
      if (file.isSymlink || !LARGE_MODEL_EXT_RE.test(file.rel)) continue;
      const st = await lstat(file.abs).catch(() => null);
      if (st && st.size > 5 * 1024 * 1024) {
        warnings.push(`Large model weight '${file.rel}' (${(st.size / (1024 * 1024)).toFixed(1)} MB) is bundled inside the repo; host it on GitHub Releases and declare it in 'models: [...]' instead.`);
      }
    }

    // Check CSS scoping for integrated stylesheets referenced by dashboardModule
    const cssFiles = files.filter(f => !f.isSymlink && f.rel.endsWith(".css") && /addon|embedded|dashboard/i.test(path.basename(f.rel)));
    for (const cssFile of cssFiles) {
      const content = await readFile(cssFile.abs, "utf8");
      const stripped = content.replace(/\/\*[\s\S]*?\*\//g, "");
      for (const rule of UNSCOPED_CSS_PATTERNS) {
        rule.re.lastIndex = 0;
        if (rule.re.test(stripped)) {
          errors.push(`${cssFile.rel}: ${rule.msg}`);
        }
      }
    }

    // Check that integrated dashboard, output & settings modules exist and never call getUserMedia({ video }) directly
    const clientModuleRoutes = [
      ...(Array.isArray(manifest.bootModules) ? manifest.bootModules : []),
      manifest.dashboardModule,
      manifest.outputModule,
      manifest.outputAudioModule,
      manifest.settings?.ai?.module,
      ...(Array.isArray(manifest.settings?.aiModules) ? manifest.settings.aiModules.map(m => m?.module) : []),
      manifest.settings?.board,
      manifest.settings?.system,
    ].filter(Boolean);
    for (const modRoute of clientModuleRoutes) {
      const modBase = path.basename(modRoute);
      const modFile = files.find(f => !f.isSymlink && path.basename(f.rel) === modBase);
      if (!modFile) {
        errors.push(`Declared client module '${modRoute}' not found in add-on files.`);
        continue;
      }
      const js = await readFile(modFile.abs, "utf8");
      if (DIRECT_VIDEO_GUM_RE.test(js)) {
        errors.push(`${modFile.rel}: Must not call getUserMedia({ video }) directly. Use sdk.camera (/output/ camera feed) instead.`);
      }
    }
  }

  return { ok: errors.length === 0, kind: "sdk", errors, warnings, id: manifest?.id ?? null, version: manifest?.version ?? null };
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isCli) {
  const dirArg = process.argv[2];
  if (!dirArg) {
    console.error("Usage: node scripts/validate-addon.mjs <path-to-addon-dir>");
    process.exit(2);
  }
  const result = await validateAddonDirectory(dirArg);
  for (const w of result.warnings) console.warn(`WARN:  ${w}`);
  for (const e of result.errors) console.error(`ERROR: ${e}`);
  if (result.ok) {
    const label = result.kind === "board-package" ? "Board package add-on" : "SDK add-on";
    const verSuffix = result.version ? ` (${result.version})` : "";
    console.log(`OK: ${label} '${result.id}'${verSuffix} passed all TableTop Beamer checks.`);
    process.exit(0);
  } else {
    console.error(`FAILED: ${result.errors.length} error(s) found.`);
    process.exit(1);
  }
}
