import path from "node:path";
import { realpath as fsRealpath } from "node:fs/promises";

// Strict deny-by-default static file allowlist for the HTTP server (which binds 0.0.0.0).
// Only explicitly enumerated frontend files, public media/assets, and setup launchers are served.
// Everything else — including /config/ai-credentials.local.json, /config/runtime-*.json, /logs/,
// /.env*, /.git/, /.vision/, /server.mjs, /src/server/, /node_modules/, /test/ — is denied (403).

const BLOCKED_BASENAME_PATTERNS = [
  /^\./,                // any dotfile (.env, .gitignore, .DS_Store, etc.)
  /\.local\.json$/i,    // local secrets/credentials files (ai-credentials.local.json, etc.)
  /^runtime-.*\.json$/i,
  /^library\.json$/i,
  /\.(pem|key|p12|pfx|crt|cer|env|log)$/i,
];

function isPathInsideDir(candidate, baseDir) {
  const resolvedCandidate = path.resolve(candidate);
  const resolvedBase = path.resolve(baseDir);
  if (process.platform === "win32") {
    const lcCand = resolvedCandidate.toLowerCase();
    const lcBase = resolvedBase.toLowerCase();
    return lcCand === lcBase || lcCand.startsWith(`${lcBase}${path.sep}`);
  }
  return resolvedCandidate === resolvedBase || resolvedCandidate.startsWith(`${resolvedBase}${path.sep}`);
}

function normalizeRequestPath(rawInput) {
  if (typeof rawInput !== "string") return null;
  const withoutQuery = rawInput.split(/[?#]/, 1)[0] || "/";
  if (withoutQuery.includes("\0") || /%00/i.test(withoutQuery)) return null;

  let decoded;
  try {
    decoded = decodeURIComponent(withoutQuery);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;

  // Normalize Windows backslashes and collapse duplicate slashes
  const slashNorm = decoded.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  if (!slashNorm.startsWith("/")) return null;

  const segments = slashNorm.split("/").filter(Boolean);
  for (const seg of segments) {
    // Reject traversal segments ("..", ".") and any hidden dotfile/dotdir segment (".git", ".env", ".vision", ...)
    if (seg === "." || seg === ".." || seg.startsWith(".")) return null;
  }

  return {
    canonical: segments.length ? `/${segments.join("/")}` : "/",
    lower: segments.length ? `/${segments.join("/").toLowerCase()}` : "/",
    segments,
  };
}

function isBlockedFileName(fileName) {
  if (!fileName) return true;
  return BLOCKED_BASENAME_PATTERNS.some(re => re.test(fileName));
}

/**
 * Resolve a static HTTP request against a strict public allowlist.
 * Returns `{ filePath, allowedBaseDir }` or `null` (caller MUST respond 403 Forbidden).
 */
export function resolvePublicStaticFile(urlValue, routePath, {
  rootDir,
  battlemapsDir = null,
  boardAssetsDir = null,
} = {}) {
  if (!rootDir) return null;
  const resolvedRoot = path.resolve(rootDir);
  const resolvedBattlemaps = path.resolve(battlemapsDir || path.join(resolvedRoot, "config", "battlemaps"));
  const resolvedBoardAssets = path.resolve(boardAssetsDir || path.join(resolvedRoot, "config", "boards", "assets"));

  const parsed = normalizeRequestPath(urlValue || routePath || "/");
  if (!parsed) return null;

  const { canonical, lower, segments } = parsed;

  // 1. Exact allowlisted files & HTML entrypoints
  const EXACT_FILES = new Map([
    ["/", path.join(resolvedRoot, "index.html")],
    ["/index.html", path.join(resolvedRoot, "index.html")],
    ["/ssr", path.join(resolvedRoot, "index.html")],
    ["/output", path.join(resolvedRoot, "output.html")],
    ["/output/final", path.join(resolvedRoot, "output.html")],
    ["/output.html", path.join(resolvedRoot, "output.html")],
    ["/vendor/calibration-opencv.js", path.join(resolvedRoot, "node_modules", "@techstark", "opencv-js", "dist", "opencv.js")],
    ["/vendor/polygon-clipping.js", path.join(resolvedRoot, "node_modules", "polygon-clipping", "dist", "polygon-clipping.umd.min.js")],
    ["/scripts/setup-pi-output.sh", path.join(resolvedRoot, "scripts", "setup-pi-output.sh")],
    ["/scripts/v4l2-camera-uploader.py", path.join(resolvedRoot, "scripts", "v4l2-camera-uploader.py")],
    ["/scripts/setup-windows-output.ps1", path.join(resolvedRoot, "scripts", "setup-windows-output.ps1")],
    ["/src/app.js", path.join(resolvedRoot, "src", "app.js")],
    ["/src/styles.css", path.join(resolvedRoot, "src", "styles.css")],
    ["/config/global-defaults.json", path.join(resolvedRoot, "config", "global-defaults.json")],
  ]);

  if (EXACT_FILES.has(lower)) {
    const filePath = EXACT_FILES.get(lower);
    return { filePath, allowedBaseDir: path.dirname(filePath) };
  }

  // 2. Strict allowlisted public subdirectories (NO /config/ root, NO /logs/, NO /src/server/, NO /node_modules/, NO /scripts/)
  const ALLOWED_PREFIXES = [
    { prefix: "/src/app/", baseDir: path.join(resolvedRoot, "src", "app") },
    { prefix: "/src/styles/", baseDir: path.join(resolvedRoot, "src", "styles") },
    { prefix: "/public/", baseDir: path.join(resolvedRoot, "public") },
    { prefix: "/resources/", baseDir: path.join(resolvedRoot, "resources") },
    { prefix: "/config/boards/assets/", baseDir: resolvedBoardAssets },
    { prefix: "/config/battlemaps/", baseDir: resolvedBattlemaps },
  ];

  for (const { prefix, baseDir } of ALLOWED_PREFIXES) {
    if (!lower.startsWith(prefix)) continue;
    const rel = canonical.slice(prefix.length);
    if (!rel) return null;
    const fileName = segments[segments.length - 1];
    if (isBlockedFileName(fileName)) return null;
    const resolvedBase = path.resolve(baseDir);
    const resolvedTarget = path.resolve(resolvedBase, rel);
    if (resolvedTarget === resolvedBase || !isPathInsideDir(resolvedTarget, resolvedBase)) {
      return null;
    }
    return { filePath: resolvedTarget, allowedBaseDir: resolvedBase };
  }

  return null;
}

/**
 * Resolve symlinks on disk and verify the real target still stays strictly inside allowedBaseDir.
 * Returns the canonical real file path, or `null` if a symlink escapes the allowed directory.
 */
export async function verifyRealStaticPath(filePath, allowedBaseDir, realpathFn = fsRealpath) {
  const realBase = await realpathFn(allowedBaseDir);
  const realTarget = await realpathFn(filePath);
  if (!isPathInsideDir(realTarget, realBase)) {
    return null;
  }
  return realTarget;
}
