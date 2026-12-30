// Curated catalog of optional community add-ons for TableTop Beamer.
// Two formats are supported from GitHub repositories:
//   1. Board Package Add-ons (`kind: "board-package"`): pure data + media matching
//      an exported board `.zip` (`package.json` with `tt-beamer.board-package.v4`,
//      `config/boards/assets/...`, `resources/...`). Zero executable code — use
//      this for all standard board games with rooms, objects, animations, and audio.
//   2. SDK Add-ons (`kind: "sdk"`): Node.js + browser modules (`index.mjs`) ONLY
//      for special boards with custom dashboard controls or custom ML/CV models.
// Registered add-ons track the repository's `main` branch; other branches are ignored,
// and updates are detected whenever the add-on's declared `version` on `main` changes.
//
// Operators/developers testing private or local add-ons can place a gitignored
// `config/extensions.local.json` file alongside `config/ai-credentials.local.json`
// (blocked from HTTP static serving by `src/server/static-file-security.mjs`).

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { normalizeAddonVersion } from "./addon-sdk.mjs";

const EXTENSION_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const SAFE_REF_RE = /^[A-Za-z0-9._/@-]+$/;

/**
 * Parse a GitHub repository reference into `{ repository, ref, cloneUrl }`.
 * Accepts:
 *   - https://github.com/owner/repo(.git)
 *   - https://github.com/owner/repo/tree/<branch-or-tag>
 *   - https://github.com/owner/repo/commit/<40-char-sha>
 *   - git@github.com:owner/repo(.git)
 *   - owner/repo
 */
export function parseGithubAddonSource(rawUrl, rawRef = "") {
  const input = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!input) {
    throw Object.assign(new Error("Enter a GitHub repository URL (e.g. https://github.com/owner/repo)."), { statusCode: 400 });
  }
  let repository = "";
  let urlRef = "";
  let sshCloneUrl = "";

  const sshMatch = /^git@github\.com:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(input);
  if (sshMatch) {
    repository = sshMatch[1];
    sshCloneUrl = `git@github.com:${repository}.git`;
  } else if (/^https?:\/\//i.test(input)) {
    let parsed;
    try {
      parsed = new URL(input);
    } catch {
      throw Object.assign(new Error("Invalid GitHub URL."), { statusCode: 400 });
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== "github.com" && host !== "www.github.com") {
      throw Object.assign(new Error("Only github.com repository URLs are supported."), { statusCode: 400 });
    }
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (parts.length < 2) {
      throw Object.assign(new Error("GitHub URL must include owner and repository (https://github.com/owner/repo)."), { statusCode: 400 });
    }
    const owner = parts[0];
    const repo = parts[1].replace(/\.git$/i, "");
    repository = `${owner}/${repo}`;
    if (parts[2] === "tree" && parts.length >= 4) {
      urlRef = parts.slice(3).join("/");
    } else if (parts[2] === "commit" && parts[3]) {
      urlRef = parts[3];
    }
  } else if (REPO_RE.test(input.replace(/\.git$/i, ""))) {
    repository = input.replace(/\.git$/i, "");
  } else {
    throw Object.assign(new Error("Enter a valid GitHub URL (https://github.com/owner/repo) or owner/repo."), { statusCode: 400 });
  }

  if (!REPO_RE.test(repository) || repository.includes("..")) {
    throw Object.assign(new Error("Invalid GitHub repository name."), { statusCode: 400 });
  }

  const ref = (typeof rawRef === "string" && rawRef.trim() ? rawRef.trim() : urlRef).trim();
  if (ref) {
    if (ref.length > 120 || ref.startsWith("-") || ref.includes("..") || !SAFE_REF_RE.test(ref)) {
      throw Object.assign(new Error("Invalid branch, tag, or commit reference."), { statusCode: 400 });
    }
  }

  return {
    repository,
    ref,
    homepage: `https://github.com/${repository}`,
    httpsCloneUrl: `https://github.com/${repository}.git`,
    sshCloneUrl: sshCloneUrl || `git@github.com:${repository}.git`,
    preferSsh: Boolean(sshCloneUrl),
  };
}

/**
 * Public curated add-ons shipped in TableTop Beamer.
 * Add entries here once an add-on repository and its model assets are public
 * and the exact commit has been reviewed.
 */
export const EXTENSION_CATALOG = Object.freeze([
  {
    id: "frostpunk",
    kind: "board-package",
    category: "boardgame",
    version: "1.0.0",
    label: "Frostpunk",
    name: "Frostpunk",
    description: "Frostpunk: The Board Game board layout, hex zones, generator heat and blizzard animations, and audio effects.",
    longDescription: "Complete tabletop projection package for Frostpunk: The Board Game. Includes mapped hex zones around the central Generator, heat-level glow and snowstorm overlays, ambient blizzard soundscapes, and ready-to-trigger room and play-area animations.",
    author: "McFredward",
    repository: "McFredward/tt-beamer-addon-frostpunk",
    previewImage: "https://raw.githubusercontent.com/McFredward/tt-beamer-addon-frostpunk/main/config/boards/assets/frostpunk-mpfzrpgp.png",
    tags: ["board game", "survival", "hex", "animations"],
    includedBoards: [
      { id: "frostpunk", name: "Frostpunk: The Board Game" },
    ],
    highlights: [
      "Pre-mapped hex zones and central Generator area",
      "Coded generator heat, snow, and blizzard animations",
      "Bundled storm and atmosphere sound effects",
      "Hot-installable Board Package (no server restart required)",
    ],
    aiFeatures: [],
  },
  {
    id: "nemesis",
    kind: "sdk",
    category: "boardgame",
    version: "1.0.4",
    label: "Nemesis & Nemesis Lockdown",
    name: "Nemesis & Nemesis Lockdown",
    description: "Nemesis (Boards A/B) and Nemesis: Lockdown (Boards A/B) with local camera piece recognition, ship ambience, and AI Intruder Player.",
    longDescription: "Full SDK add-on for Nemesis and Nemesis: Lockdown across all four official board sides. Combines automated fire, malfunction, slime, power-section, and ship-ambience projection effects with a local overhead camera vision model and an optional AI Intruder Player.",
    author: "McFredward",
    repository: "McFredward/tt-beamer-addon-nemesis",
    previewImage: "https://raw.githubusercontent.com/McFredward/tt-beamer-addon-nemesis/main/config/boards/assets/nemesis-board-b-mosj50c8.jpg",
    tags: ["board game", "sci-fi", "camera ai", "local model", "xeno ai"],
    includedBoards: [
      { id: "nemesis-board-a", name: "Nemesis (Board A)", subtitle: "Original ship layout" },
      { id: "nemesis-board-b", name: "Nemesis (Board B)", subtitle: "Alternate ship layout" },
      { id: "nemesis-lockdown-a", name: "Nemesis: Lockdown (Board A)", subtitle: "Mars facility · Side A" },
      { id: "nemesis-lockdown-b", name: "Nemesis: Lockdown (Board B)", subtitle: "Mars facility · Side B" },
    ],
    highlights: [
      "All 4 official boards (Nemesis A/B and Nemesis: Lockdown A/B)",
      "Fire, malfunction, slime, power-section, and corridor animations",
      "Dynamic ship ambience and event sound engine",
      "Custom Nemesis HUD and automated camera trigger rules",
    ],
    aiFeatures: [
      {
        title: "Camera Piece Recognition",
        description: "Local vision model detects fire, malfunction, noise, intruder, and player tokens on the board to trigger projection effects automatically.",
        scope: "local-model",
        scopeLabel: "Local model",
      },
      {
        title: "AI Intruder Player (Xeno AI)",
        description: "Optional AI opponent and voice narrator supporting Claude Code, Codex, Antigravity, or API keys.",
        scope: "cloud",
        scopeLabel: "Cloud / CLI AI",
        optional: true,
      },
    ],
  },
  {
    id: "wargame",
    kind: "sdk",
    category: "wargame",
    version: "1.0.7",
    label: "Wargame / RPG",
    name: "Wargame / RPG",
    description: "Modular tabletop mode for wargames and RPG battlemaps with table calibration, Fog of War, WebGL2 FX brushes, terrain cutouts, rulers, and Battlemap Library.",
    longDescription: "Transforms any dining or gaming table into a dynamic Tabletop RPG battlemap and miniature wargaming surface. Includes full-table calibration (rectangular, round, or oval tables), interactive Fog of War, WebGL2 FX brushes, 3D terrain cutouts, range & Line-of-Sight rulers, and optional local GPU AI battlemap tools.",
    author: "McFredward",
    repository: "McFredward/tt-beamer-addon-wargame",
    previewImage: "https://raw.githubusercontent.com/McFredward/tt-beamer-addon-wargame/main/config/boards/assets/wargame-preview.jpg",
    tags: ["wargame", "rpg", "battlemaps", "fog of war", "local gpu ai"],
    includedBoards: [
      { id: "wargame", name: "Wargame / RPG", subtitle: "Full-table battlemap & wargaming mode" },
    ],
    highlights: [
      "Automatic and manual full-table calibration (rectangular, round, oval)",
      "Interactive Fog of War, WebGL2 FX brushes (fire, water, poison, magic)",
      "Measurement rulers, Line-of-Sight checks, tactical stamps, and terrain cutouts",
      "Built-in Battlemap Library supporting static images and animated video maps",
    ],
    aiFeatures: [
      {
        title: "Battlemap Animator (Image-to-Video)",
        description: "Turns static RPG or wargame battlemaps into seamless looping projected videos directly on your GPU.",
        scope: "local-gpu",
        scopeLabel: "Local GPU model",
        optional: true,
      },
      {
        title: "Battlemap Create & Edit (Inpainting)",
        description: "Generate new top-down battlemaps from prompts or paint localized AI edits directly onto existing maps.",
        scope: "local-gpu",
        scopeLabel: "Local GPU model",
        optional: true,
      },
    ],
  },
]);

const VALID_ADDON_CATEGORIES = new Set(["boardgame", "wargame", "rpg", "utility", "other"]);
const VALID_AI_FEATURE_SCOPES = new Set(["local-model", "local-gpu", "cloud"]);

function normalizeHighlightsList(raw) {
  if (!Array.isArray(raw)) return [];
  return [...new Set(
    raw
      .map(item => (typeof item === "string" ? item.trim().slice(0, 160) : ""))
      .filter(Boolean),
  )].slice(0, 12);
}

function normalizeIncludedBoardsList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const b of raw) {
    if (!b || typeof b !== "object") continue;
    const id = typeof b.id === "string" ? b.id.trim().slice(0, 64) : "";
    const name = typeof b.name === "string" ? b.name.trim().slice(0, 80) : id;
    if (!name) continue;
    const key = (id || name).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const subtitle = typeof b.subtitle === "string" ? b.subtitle.trim().slice(0, 100) : "";
    out.push({ ...(id ? { id } : {}), name, ...(subtitle ? { subtitle } : {}) });
    if (out.length >= 12) break;
  }
  return out;
}

function normalizeAiFeaturesList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const title = typeof item.title === "string" ? item.title.trim().slice(0, 80) : "";
    if (!title) continue;
    const rawScope = typeof item.scope === "string" ? item.scope.trim().toLowerCase() : "cloud";
    const scope = VALID_AI_FEATURE_SCOPES.has(rawScope) ? rawScope : "cloud";
    const description = typeof item.description === "string" ? item.description.trim().slice(0, 260) : "";
    const scopeLabel = typeof item.scopeLabel === "string" && item.scopeLabel.trim()
      ? item.scopeLabel.trim().slice(0, 40)
      : (scope === "local-model" ? "Local model" : (scope === "local-gpu" ? "Local GPU model" : "Cloud / CLI AI"));
    out.push({
      title,
      ...(description ? { description } : {}),
      scope,
      scopeLabel,
      ...(item.optional === true ? { optional: true } : {}),
    });
    if (out.length >= 8) break;
  }
  return out;
}

function normalizePreviewImageUrl(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return "";
  if (trimmed.startsWith("/config/boards/assets/") || trimmed.startsWith("/extensions/")) {
    return trimmed.includes("..") ? "" : trimmed;
  }
  if (/^https:\/\/(?:raw\.githubusercontent\.com|github\.com)\//i.test(trimmed)) {
    return trimmed;
  }
  return "";
}

export function normalizeCatalogEntry(raw, { localOverride = false } = {}) {
  if (!raw || typeof raw !== "object") return null;
  const id = typeof raw.id === "string" ? raw.id.trim().toLowerCase() : "";
  const repository = typeof raw.repository === "string" ? raw.repository.trim() : "";
  const localPath = localOverride && typeof raw.localPath === "string" ? raw.localPath.trim() : "";
  const rawCommit = typeof raw.commit === "string" ? raw.commit.trim().toLowerCase() : "";
  if (!EXTENSION_ID_RE.test(id)) return null;
  // Official entries always require a valid GitHub `owner/repo`.
  // Local override entries may specify a `localPath` instead of a GitHub repository.
  if (repository && !REPO_RE.test(repository)) return null;
  if (!repository && !localPath) return null;
  // When `commit` is explicitly specified, it must be a valid 40-char SHA.
  // Entries without a static commit dynamically resolve the latest `main` branch commit.
  if (rawCommit && !COMMIT_RE.test(rawCommit)) {
    return null;
  }
  const commit = rawCommit;
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 80) : id;
  const label = typeof raw.label === "string" && raw.label.trim() ? raw.label.trim().slice(0, 80) : `${name} Addon`;
  const description = typeof raw.description === "string" ? raw.description.trim().slice(0, 280) : "";
  const author = typeof raw.author === "string" && raw.author.trim()
    ? raw.author.trim().slice(0, 64)
    : (repository ? repository.split("/")[0] : "");
  const homepage = typeof raw.homepage === "string" && /^https?:\/\//i.test(raw.homepage.trim())
    ? raw.homepage.trim().slice(0, 240)
    : (repository ? `https://github.com/${repository}` : "");

  const kind = raw.kind === "board-package" || raw.kind === "sdk" ? raw.kind : "";
  const rawCat = typeof raw.category === "string" ? raw.category.trim().toLowerCase() : "";
  const category = VALID_ADDON_CATEGORIES.has(rawCat) ? rawCat : (kind === "board-package" ? "boardgame" : "");
  const previewImage = normalizePreviewImageUrl(raw.previewImage);
  const tags = Array.isArray(raw.tags)
    ? [...new Set(raw.tags.map(t => (typeof t === "string" ? t.trim().toLowerCase().slice(0, 32) : "")).filter(Boolean))].slice(0, 8)
    : [];
  const longDescription = typeof raw.longDescription === "string" ? raw.longDescription.trim().slice(0, 1600) : "";
  const highlights = normalizeHighlightsList(raw.highlights);
  const includedBoards = normalizeIncludedBoardsList(raw.includedBoards);
  const aiFeatures = normalizeAiFeaturesList(raw.aiFeatures);
  const version = normalizeAddonVersion(raw.version);
  const entry = {
    id,
    ...(kind ? { kind } : {}),
    ...(category ? { category } : {}),
    ...(version ? { version } : {}),
    ...(previewImage ? { previewImage } : {}),
    ...(tags.length ? { tags } : {}),
    ...(longDescription ? { longDescription } : {}),
    ...(highlights.length ? { highlights } : {}),
    ...(includedBoards.length ? { includedBoards } : {}),
    ...(aiFeatures.length ? { aiFeatures } : {}),
    label,
    name,
    description,
    author,
    repository,
    commit,
    homepage,
    localOverride: Boolean(localOverride),
  };

  // Private/local source overrides are ONLY honored from the operator's local
  // gitignored `config/extensions.local.json`, never from public catalog entries.
  if (localOverride) {
    if (localPath) {
      entry.localPath = localPath;
    }
    if (typeof raw.ref === "string" && raw.ref.trim() && SAFE_REF_RE.test(raw.ref.trim()) && !raw.ref.includes("..")) {
      entry.ref = raw.ref.trim().slice(0, 120);
    }
    if (typeof raw.cloneUrl === "string" && raw.cloneUrl.trim()) {
      entry.cloneUrl = raw.cloneUrl.trim();
    }
    if (typeof raw.archiveUrl === "string" && raw.archiveUrl.trim()) {
      entry.archiveUrl = raw.archiveUrl.trim();
    }
  }
  return entry;
}

export function readLocalCatalogState(localCatalogPath) {
  if (!localCatalogPath || !existsSync(localCatalogPath)) {
    return { extensions: [], disabledIds: [] };
  }
  try {
    const rawText = readFileSync(localCatalogPath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(rawText);
    const rows = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.extensions) ? parsed.extensions : []);
    const out = [];
    for (const raw of rows) {
      const entry = normalizeCatalogEntry(raw, { localOverride: true });
      if (entry) out.push(entry);
    }
    const disabledRaw = Array.isArray(parsed?.disabledIds) ? parsed.disabledIds : [];
    const disabledIds = [...new Set(
      disabledRaw
        .map(v => (typeof v === "string" ? v.trim().toLowerCase() : ""))
        .filter(v => EXTENSION_ID_RE.test(v)),
    )];
    return { extensions: out, disabledIds };
  } catch (err) {
    console.warn("[extension-catalog] Failed to parse local catalog:", err?.message || err);
    return { extensions: [], disabledIds: [] };
  }
}

export function readLocalCatalogEntries(localCatalogPath) {
  return readLocalCatalogState(localCatalogPath).extensions;
}

export function readDisabledDeveloperAddonIds(localCatalogPath) {
  return readLocalCatalogState(localCatalogPath).disabledIds;
}

export function writeLocalCatalogEntries(localCatalogPath, entries, { disabledIds = null } = {}) {
  if (!localCatalogPath) throw new Error("Missing localCatalogPath.");
  const dir = path.dirname(localCatalogPath);
  mkdirSync(dir, { recursive: true });
  const prevDisabled = disabledIds === null ? readDisabledDeveloperAddonIds(localCatalogPath) : disabledIds;
  const cleanDisabled = [...new Set(
    (Array.isArray(prevDisabled) ? prevDisabled : [])
      .map(v => (typeof v === "string" ? v.trim().toLowerCase() : ""))
      .filter(v => EXTENSION_ID_RE.test(v)),
  )];
  const clean = [];
  const seen = new Set();
  for (const raw of Array.isArray(entries) ? entries : []) {
    const norm = normalizeCatalogEntry(raw, { localOverride: true });
    if (!norm || seen.has(norm.id)) continue;
    seen.add(norm.id);
    const serialized = {
      id: norm.id,
      ...(norm.kind ? { kind: norm.kind } : {}),
      ...(norm.version ? { version: norm.version } : {}),
      label: norm.label,
      name: norm.name,
      description: norm.description,
      ...(norm.author ? { author: norm.author } : {}),
      ...(norm.repository ? { repository: norm.repository } : {}),
      ...(norm.commit ? { commit: norm.commit } : {}),
      ...(norm.homepage ? { homepage: norm.homepage } : {}),
      ...(norm.localPath ? { localPath: norm.localPath } : {}),
      ...(norm.ref ? { ref: norm.ref } : {}),
      ...(norm.cloneUrl ? { cloneUrl: norm.cloneUrl } : {}),
      ...(norm.archiveUrl ? { archiveUrl: norm.archiveUrl } : {}),
    };
    clean.push(serialized);
  }
  const payload = {
    extensions: clean,
    ...(cleanDisabled.length ? { disabledIds: cleanDisabled } : {}),
  };
  const tmpPath = `${localCatalogPath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  renameSync(tmpPath, localCatalogPath);
  return clean;
}

export function loadExtensionCatalog({
  rootDir = process.cwd(),
  catalog = EXTENSION_CATALOG,
  localCatalogPath = path.join(rootDir, "config", "extensions.local.json"),
} = {}) {
  const byId = new Map();
  for (const raw of Array.isArray(catalog) ? catalog : []) {
    const entry = normalizeCatalogEntry(raw, { localOverride: false });
    if (entry) byId.set(entry.id, entry);
  }
  for (const entry of readLocalCatalogEntries(localCatalogPath)) {
    byId.set(entry.id, entry);
  }
  return [...byId.values()];
}
