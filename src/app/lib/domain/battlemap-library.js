// Shared Battlemap Library domain model (ES module used by server & browser).
// Defines default categories, sorting, auto-categorization, remembered per-map
// projection settings, and external portal links.

export const BATTLEMAP_LIBRARY_SCHEMA = "tt-beamer.battlemap-library.v1";
export const BATTLEMAP_CATALOG_SCHEMA = "tt-beamer.map-catalog.v1";

export const DEFAULT_BATTLEMAP_CATEGORIES = Object.freeze([
  Object.freeze({ id: "dungeon", label: "Dungeon & Cave", builtin: true }),
  Object.freeze({ id: "forest", label: "Forest & Wilds", builtin: true }),
  Object.freeze({ id: "town", label: "Town & Tavern", builtin: true }),
  Object.freeze({ id: "ruins", label: "Ruins & Battlefield", builtin: true }),
  Object.freeze({ id: "scifi", label: "Sci-Fi & Ship", builtin: true }),
  Object.freeze({ id: "desert-ice", label: "Desert & Ice", builtin: true }),
  Object.freeze({ id: "wargame-mat", label: "Wargame Mats", builtin: true }),
  Object.freeze({ id: "animated", label: "Animated", builtin: true }),
  Object.freeze({ id: "uncategorized", label: "Uncategorized", builtin: true }),
]);

export const BUILTIN_CATEGORY_IDS = new Set(DEFAULT_BATTLEMAP_CATEGORIES.map(c => c.id));

export const BATTLEMAP_SORT_OPTIONS = Object.freeze([
  Object.freeze({ id: "recent-used", label: "Recently used" }),
  Object.freeze({ id: "newest", label: "Newest added" }),
  Object.freeze({ id: "favorites", label: "Favorites first" }),
  Object.freeze({ id: "name-asc", label: "Name (A–Z)" }),
  Object.freeze({ id: "name-desc", label: "Name (Z–A)" }),
  Object.freeze({ id: "category", label: "Category" }),
  Object.freeze({ id: "size-desc", label: "File size" }),
]);

export const EXTERNAL_PORTAL_LINKS = Object.freeze([
  Object.freeze({
    id: "lostatlas",
    name: "Lost Atlas",
    url: "https://lostatlas.co",
    description: "Search engine across thousands of free RPG battlemaps from community cartographers.",
    badge: "Meta-Search",
  }),
  Object.freeze({
    id: "2minutetabletop",
    name: "2-Minute Tabletop (Free)",
    url: "https://2minutetabletop.com/product-category/free/",
    description: "Hand-drawn fantasy battlemap packs (CC BY-NC 4.0) — download ZIP & drop straight into Library.",
    badge: "CC BY-NC",
  }),
  Object.freeze({
    id: "reddit-battlemaps",
    name: "r/battlemaps",
    url: "https://www.reddit.com/r/battlemaps/",
    description: "Daily community-shared RPG battlemaps — copy image URL or save & drop into Library.",
    badge: "Community",
  }),
  Object.freeze({
    id: "reddit-animated",
    name: "r/animatedbattlemaps",
    url: "https://www.reddit.com/r/animatedbattlemaps/",
    description: "Looping MP4 / WEBM animated battlemaps ready for TableTop Beamer.",
    badge: "Animated",
  }),
]);

export function slugifyCategoryId(raw) {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[ä]/g, "ae")
    .replace(/[ö]/g, "oe")
    .replace(/[ü]/g, "ue")
    .replace(/[ß]/g, "ss")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return cleaned || "uncategorized";
}

export function cleanBattlemapTitle(rawName) {
  const base = String(rawName || "")
    .trim()
    .replace(/\.(?:png|jpe?g|webp|mp4|webm|mov|zip|dd2vtt|uvtt)$/i, "")
    // Strip trailing short base36 upload timestamp suffix like -m9k2p8a1
    .replace(/-[a-z0-9]{7,9}$/i, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!base) return "Battlemap";
  return base.slice(0, 120);
}

export function normalizeTags(rawTags) {
  const arr = Array.isArray(rawTags)
    ? rawTags
    : (typeof rawTags === "string" ? rawTags.split(",") : []);
  const seen = new Set();
  const out = [];
  for (const raw of arr) {
    const t = String(raw || "").trim().toLowerCase().slice(0, 32);
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= 16) break;
  }
  return out;
}

export function normalizeBattlemapSettings(raw) {
  if (!raw || typeof raw !== "object") return {};
  const out = {};
  if (raw.fit === "stretch" || raw.fit === "cover" || raw.fit === "contain") {
    out.fit = raw.fit;
  }
  if (raw.rotationDeg !== undefined && raw.rotationDeg !== null) {
    const rot = Number(raw.rotationDeg);
    if ([0, 90, 180, 270].includes(rot)) out.rotationDeg = rot;
  }
  if (raw.brightness !== undefined && raw.brightness !== null && Number.isFinite(Number(raw.brightness))) {
    out.brightness = Number(Math.max(0.15, Math.min(1.35, Number(raw.brightness))).toFixed(2));
  }
  if (raw.gridKind === "square" || raw.gridKind === "hex" || raw.gridKind === "ruler") {
    out.gridKind = raw.gridKind;
  }
  if (raw.gridSpacing !== undefined && raw.gridSpacing !== null && Number.isFinite(Number(raw.gridSpacing))) {
    const sp = Number(raw.gridSpacing);
    if (sp >= 0.25 && sp <= 200) out.gridSpacing = Number(sp.toFixed(2));
  }
  if (raw.gridUnit === "in" || raw.gridUnit === "cm" || raw.gridUnit === "mm") {
    out.gridUnit = raw.gridUnit;
  }
  if (raw.gridCols !== undefined && raw.gridCols !== null && Number.isFinite(Number(raw.gridCols))) {
    const cols = Math.round(Number(raw.gridCols));
    if (cols >= 2 && cols <= 300) out.gridCols = cols;
  }
  if (raw.gridRows !== undefined && raw.gridRows !== null && Number.isFinite(Number(raw.gridRows))) {
    const rows = Math.round(Number(raw.gridRows));
    if (rows >= 2 && rows <= 300) out.gridRows = rows;
  }
  return out;
}

export function inferCategoryFromMeta({
  title = "",
  fileName = "",
  tags = [],
  mediaType = "image",
  source = "upload",
} = {}) {
  if (source === "polyhaven" || source === "ambientcg") {
    const hay = `${title} ${fileName} ${(tags || []).join(" ")}`.toLowerCase();
    if (/\b(snow|ice|glacier|desert|sand|dune|frost)\b/.test(hay)) return "desert-ice";
    return "wargame-mat";
  }

  const hay = `${title} ${fileName} ${(tags || []).join(" ")}`.toLowerCase();
  if (/\b(sci[- ]?fi|space|starship|spaceship|hull|corridor|cyberpunk|station|bunker|futuristic|alien|deck|mech|hangar|industrial)\b/.test(hay)) {
    return "scifi";
  }
  if (/\b(dungeon|cave|cavern|crypt|tomb|sewer|mine|catacomb|lair|underground|vault|cellar|labyrinth|maze|depths|keep|temple|shrine)\b/.test(hay)) {
    return "dungeon";
  }
  if (/\b(tavern|inn|town|city|village|street|market|castle|manor|house|mansion|shop|harbor|harbour|dock|ship|galley|bridge|plaza|guild)\b/.test(hay)) {
    return "town";
  }
  if (/\b(forest|wood|woods|jungle|swamp|marsh|river|lake|waterfall|glade|camp|road|trail|meadow|clearing|coast|beach|island|grove)\b/.test(hay)) {
    return "forest";
  }
  if (/\b(desert|oasis|dune|canyon|snow|snowy|winter|ice|icy|tundra|glacier|frost|arctic|volcano|lava|magma)\b/.test(hay)) {
    return "desert-ice";
  }
  if (/\b(ruin|ruins|battlefield|war|trench|crater|wasteland|arena|fortress|siege|graveyard|cemetery|ash)\b/.test(hay)) {
    return "ruins";
  }
  if (/\b(mat|grass|dirt|mud|rock|gravel|concrete|asphalt|cobble|ground|terrain|texture|soil)\b/.test(hay)) {
    return "wargame-mat";
  }
  if (mediaType === "video") {
    return "animated";
  }
  return "uncategorized";
}

export function normalizeCustomCategory(raw) {
  if (!raw || typeof raw !== "object") return null;
  const label = String(raw.label || raw.name || "").trim().slice(0, 48);
  if (!label) return null;
  const id = slugifyCategoryId(raw.id || label);
  if (!id || id === "all" || id === "favorites" || BUILTIN_CATEGORY_IDS.has(id)) return null;
  return { id, label, builtin: false };
}

export function normalizeCustomCatalog(raw) {
  if (!raw || typeof raw !== "object") return null;
  const url = String(raw.url || "").trim();
  if (!url) return null;
  const name = String(raw.name || "").trim().slice(0, 80) || "Custom Catalog";
  const id = slugifyCategoryId(raw.id || `${name}-${url.slice(-16)}`);
  return {
    id: id.startsWith("custom-") ? id : `custom-${id}`,
    name,
    url,
    kind: raw.kind === "github" ? "github" : "json",
    addedAt: typeof raw.addedAt === "string" ? raw.addedAt : new Date().toISOString(),
  };
}

export function normalizeLibraryItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  const name = String(raw.name || raw.fileName || "").trim();
  if (!name || !/^[\w.-]+\.(?:png|jpe?g|webp|mp4|webm|mov)$/i.test(name)) return null;
  const mediaType = /\.(?:mp4|webm|mov)$/i.test(name) || raw.mediaType === "video" ? "video" : "image";
  const title = typeof raw.title === "string" && raw.title.trim()
    ? raw.title.trim().slice(0, 120)
    : cleanBattlemapTitle(name);
  const category = typeof raw.category === "string" && raw.category.trim()
    ? slugifyCategoryId(raw.category)
    : inferCategoryFromMeta({ title, fileName: name, tags: raw.tags, mediaType, source: raw.source });
  const src = `/config/battlemaps/${name}`;
  const thumbSrc = typeof raw.thumbSrc === "string" &&
    /^\/config\/battlemaps\/(?:thumbs\/)?[\w.-]+\.(?:png|jpe?g|webp)$/i.test(raw.thumbSrc)
    ? raw.thumbSrc
    : (mediaType === "image" ? src : null);
  const width = Number.isFinite(Number(raw.width)) && Number(raw.width) > 0 ? Math.round(Number(raw.width)) : null;
  const height = Number.isFinite(Number(raw.height)) && Number(raw.height) > 0 ? Math.round(Number(raw.height)) : null;
  const sizeBytes = Number.isFinite(Number(raw.sizeBytes)) && Number(raw.sizeBytes) >= 0 ? Math.round(Number(raw.sizeBytes)) : 0;
  const addedAt = typeof raw.addedAt === "string" && raw.addedAt ? raw.addedAt : (typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString());
  const updatedAt = typeof raw.updatedAt === "string" && raw.updatedAt ? raw.updatedAt : addedAt;
  const lastUsedAt = typeof raw.lastUsedAt === "string" && raw.lastUsedAt ? raw.lastUsedAt : null;
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim().slice(0, 80) : name;
  const rawParentId = typeof raw.parentId === "string" && raw.parentId.trim() ? raw.parentId.trim().slice(0, 80) : null;
  const parentId = rawParentId && rawParentId !== id && rawParentId !== name ? rawParentId : null;
  const rawVerNum = Number(raw.versionNumber);
  const versionNumber = Number.isFinite(rawVerNum) && rawVerNum >= 1 ? Math.round(rawVerNum) : (parentId ? 2 : 1);
  const versionLabel = typeof raw.versionLabel === "string" && raw.versionLabel.trim() ? raw.versionLabel.trim().slice(0, 80) : null;
  const editPrompt = typeof raw.editPrompt === "string" && raw.editPrompt.trim() ? raw.editPrompt.trim().slice(0, 500) : null;
  const editTool = ["rect", "brush", "mixed", "manual", "animate"].includes(raw.editTool) ? raw.editTool : null;
  const editModelId = typeof raw.editModelId === "string" && raw.editModelId.trim() ? raw.editModelId.trim().slice(0, 64) : null;
  return {
    id,
    name,
    title,
    src,
    thumbSrc,
    mediaType,
    category,
    tags: normalizeTags(raw.tags),
    favorite: raw.favorite === true,
    width,
    height,
    sizeBytes,
    addedAt,
    updatedAt,
    lastUsedAt,
    source: typeof raw.source === "string" && raw.source.trim() ? raw.source.trim().slice(0, 48) : "upload",
    ...(parentId ? { parentId } : {}),
    ...(versionNumber > 1 || parentId ? { versionNumber } : { versionNumber: 1 }),
    ...(versionLabel ? { versionLabel } : {}),
    ...(editPrompt ? { editPrompt } : {}),
    ...(editTool ? { editTool } : {}),
    ...(editModelId ? { editModelId } : {}),
    ...(typeof raw.author === "string" && raw.author.trim() ? { author: raw.author.trim().slice(0, 100) } : {}),
    ...(typeof raw.license === "string" && raw.license.trim() ? { license: raw.license.trim().slice(0, 100) } : {}),
    ...(typeof raw.sourceUrl === "string" && /^https?:\/\//i.test(raw.sourceUrl) ? { sourceUrl: raw.sourceUrl.trim().slice(0, 500) } : {}),
    ...(typeof raw.externalKey === "string" && raw.externalKey.trim() ? { externalKey: raw.externalKey.trim().slice(0, 160) } : {}),
    settings: normalizeBattlemapSettings(raw.settings),
  };
}

export function getVersionRootId(item) {
  if (!item) return "";
  return item.parentId || item.id || item.name || "";
}

export function getVersionsForItem(items = [], itemOrId = null) {
  if (!Array.isArray(items) || !items.length || !itemOrId) return [];
  const target = typeof itemOrId === "string"
    ? items.find(x => x && (x.id === itemOrId || x.name === itemOrId || x.src === itemOrId))
    : itemOrId;
  if (!target) return [];
  const rootId = getVersionRootId(target);
  const family = items.filter(x => x && getVersionRootId(x) === rootId);
  family.sort((a, b) => {
    const aRoot = !a.parentId ? 0 : 1;
    const bRoot = !b.parentId ? 0 : 1;
    if (aRoot !== bRoot) return aRoot - bRoot;
    const va = Number(a.versionNumber) || 1;
    const vb = Number(b.versionNumber) || 1;
    if (va !== vb) return va - vb;
    return String(a.addedAt || "").localeCompare(String(b.addedAt || ""));
  });
  return family;
}

export function groupBattlemapVersions(items = []) {
  const byRoot = new Map();
  const order = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!item) continue;
    const rootId = getVersionRootId(item);
    if (!byRoot.has(rootId)) {
      byRoot.set(rootId, []);
      order.push(rootId);
    }
    byRoot.get(rootId).push(item);
  }
  return order.map((rootId) => {
    const versions = getVersionsForItem(byRoot.get(rootId), byRoot.get(rootId)[0]);
    const root = versions[0] || byRoot.get(rootId)[0];
    return { rootId, root, versions };
  });
}

export function filterAndSortBattlemaps(items = [], {
  category = "all",
  query = "",
  mediaType = "all",
  sortBy = "recent-used",
  favoritesOnly = false,
} = {}) {
  const q = String(query || "").trim().toLowerCase();
  const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
  const filtered = (Array.isArray(items) ? items : []).filter((item) => {
    if (!item) return false;
    if (favoritesOnly && !item.favorite) return false;
    if (category === "favorites") {
      if (!item.favorite) return false;
    } else if (category && category !== "all") {
      if (category === "animated") {
        if (item.category !== "animated" && item.mediaType !== "video") return false;
      } else if (item.category !== category) {
        return false;
      }
    }
    if (mediaType === "image" && item.mediaType !== "image") return false;
    if (mediaType === "video" && item.mediaType !== "video") return false;
    if (tokens.length) {
      const hay = `${item.title || ""} ${item.name || ""} ${item.category || ""} ${(item.tags || []).join(" ")} ${item.author || ""} ${item.source || ""}`.toLowerCase();
      for (const tok of tokens) {
        if (!hay.includes(tok)) return false;
      }
    }
    return true;
  });

  const cmpIsoDesc = (a, b) => String(b || "").localeCompare(String(a || ""));
  const cmpTitle = (a, b) => String(a?.title || a?.name || "").localeCompare(String(b?.title || b?.name || ""), undefined, { sensitivity: "base", numeric: true });

  filtered.sort((a, b) => {
    switch (sortBy) {
      case "newest":
        return cmpIsoDesc(a.addedAt || a.updatedAt, b.addedAt || b.updatedAt) || cmpTitle(a, b);
      case "favorites":
        if (a.favorite !== b.favorite) return a.favorite ? -1 : 1;
        return cmpIsoDesc(a.lastUsedAt || a.addedAt, b.lastUsedAt || b.addedAt) || cmpTitle(a, b);
      case "name-asc":
        return cmpTitle(a, b);
      case "name-desc":
        return cmpTitle(b, a);
      case "category":
        return String(a.category || "").localeCompare(String(b.category || "")) || cmpTitle(a, b);
      case "size-desc":
        return (Number(b.sizeBytes) || 0) - (Number(a.sizeBytes) || 0) || cmpTitle(a, b);
      case "recent-used":
      default: {
        const aUsed = a.lastUsedAt || "";
        const bUsed = b.lastUsedAt || "";
        if (aUsed !== bUsed) return bUsed.localeCompare(aUsed);
        return cmpIsoDesc(a.addedAt || a.updatedAt, b.addedAt || b.updatedAt) || cmpTitle(a, b);
      }
    }
  });
  return filtered;
}

export function formatFileSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}
