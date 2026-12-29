// Curated catalog of optional community add-ons for TableTop Beamer.
// Every public entry pins an exact reviewed Git commit SHA so users only ever
// install audited code (add-ons execute inside the TT-Beamer Node.js process).
//
// Operators/developers testing private or local add-ons can place a gitignored
// `config/extensions.local.json` file alongside `config/ai-credentials.local.json`
// (blocked from HTTP static serving by `src/server/static-file-security.mjs`).

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const EXTENSION_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;

/**
 * Public curated add-ons shipped in TableTop Beamer.
 * Add entries here once an add-on repository and its model assets are public
 * and the exact commit has been reviewed.
 */
export const EXTENSION_CATALOG = Object.freeze([
  // Example:
  // {
  //   id: "example-addon",
  //   label: "Example Addon",
  //   name: "Example",
  //   description: "Short description shown under Settings -> Add-ons.",
  //   author: "example-owner",
  //   repository: "example-owner/example-addon",
  //   commit: "<40-char reviewed commit sha>",
  // },
]);

export function normalizeCatalogEntry(raw, { localOverride = false } = {}) {
  if (!raw || typeof raw !== "object") return null;
  const id = typeof raw.id === "string" ? raw.id.trim().toLowerCase() : "";
  const repository = typeof raw.repository === "string" ? raw.repository.trim() : "";
  const commit = typeof raw.commit === "string" ? raw.commit.trim().toLowerCase() : "";
  if (!EXTENSION_ID_RE.test(id) || !REPO_RE.test(repository) || !COMMIT_RE.test(commit)) {
    return null;
  }
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 80) : id;
  const label = typeof raw.label === "string" && raw.label.trim() ? raw.label.trim().slice(0, 80) : `${name} Addon`;
  const description = typeof raw.description === "string" ? raw.description.trim().slice(0, 280) : "";
  const author = typeof raw.author === "string" && raw.author.trim()
    ? raw.author.trim().slice(0, 64)
    : repository.split("/")[0];
  const homepage = typeof raw.homepage === "string" && /^https?:\/\//i.test(raw.homepage.trim())
    ? raw.homepage.trim().slice(0, 240)
    : `https://github.com/${repository}`;

  const entry = {
    id,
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
    if (typeof raw.cloneUrl === "string" && raw.cloneUrl.trim()) {
      entry.cloneUrl = raw.cloneUrl.trim();
    }
    if (typeof raw.archiveUrl === "string" && raw.archiveUrl.trim()) {
      entry.archiveUrl = raw.archiveUrl.trim();
    }
  }
  return entry;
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
  if (localCatalogPath && existsSync(localCatalogPath)) {
    try {
      const rawText = readFileSync(localCatalogPath, "utf8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(rawText);
      const rows = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.extensions) ? parsed.extensions : []);
      for (const raw of rows) {
        const entry = normalizeCatalogEntry(raw, { localOverride: true });
        if (entry) byId.set(entry.id, entry);
      }
    } catch (err) {
      console.warn("[extension-catalog] Failed to parse local catalog:", err?.message || err);
    }
  }
  return [...byId.values()];
}
