// Online Battlemap Source Adapters for TableTop Beamer.
// Connects cleanly (no API keys required) to:
//   - Dyson Logos (WordPress.com Public REST API — 2,200+ hand-drawn RPG battlemaps, 746+ commercial-free)
//   - Dice Grimorium (WordPress REST API — 390+ full-color fantasy battlemaps + Public.zip downloads)
//   - Custom Catalogs (tt-beamer.map-catalog.v1 JSON feeds & public GitHub map repositories)

import path from "node:path";
import {
  cleanBattlemapTitle,
  EXTERNAL_PORTAL_LINKS,
  inferCategoryFromMeta,
  normalizeTags,
} from "../app/lib/domain/battlemap-library.js";
import { assertSafeRemoteUrl } from "./battlemap-library.mjs";

const CACHE_TTL_MS = 15 * 60 * 1000;
const LONG_CACHE_TTL_MS = 30 * 60 * 1000;
const USER_AGENT = "TableTopBeamer/2.2 (+https://github.com/tt-beamer)";

const BUILTIN_SOURCES = Object.freeze([
  Object.freeze({
    id: "dysonlogos",
    name: "Dyson Logos",
    subtitle: "Hand-drawn RPG dungeons, caverns, ruins & buildings (2,200+)",
    licenseSummary: "Free + Commercial (Attribution)",
    kind: "rpg",
    subFilters: [
      { id: "commercial", label: "Commercial-Free (740+)" },
      { id: "all", label: "All Maps (2,200+)" },
      { id: "dungeon", label: "Dungeons" },
      { id: "cavern", label: "Caverns" },
      { id: "urban", label: "Town & Buildings" },
      { id: "ruins", label: "Ruins" },
      { id: "geomorph", label: "Geomorphs" },
    ],
  }),
  Object.freeze({
    id: "dicegrimorium",
    name: "Dice Grimorium",
    subtitle: "Full-color fantasy RPG battlemaps (390+)",
    licenseSummary: "Free Personal Play (Attribution)",
    kind: "rpg",
    subFilters: [
      { id: "all", label: "All Fantasy Maps" },
      { id: "forest", label: "Forest & Wilds" },
      { id: "dungeon", label: "Dungeon & Cave" },
      { id: "snow", label: "Snow & Ice" },
      { id: "town", label: "Town & Tavern" },
    ],
  }),
]);

export function decodeHtmlEntities(str) {
  if (!str) return "";
  return String(str)
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, num) => {
      const code = Number(num);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/\s+/g, " ")
    .trim();
}

function makeCache() {
  const map = new Map();
  return {
    get(key) {
      const hit = map.get(key);
      if (!hit) return null;
      if (Date.now() > hit.expiresAt) {
        map.delete(key);
        return null;
      }
      return hit.value;
    },
    set(key, value, ttlMs = CACHE_TTL_MS) {
      if (map.size > 160) {
        const firstKey = map.keys().next().value;
        if (firstKey !== undefined) map.delete(firstKey);
      }
      map.set(key, { value, expiresAt: Date.now() + ttlMs });
    },
  };
}

export function createBattlemapSourcesService({
  fetchFn = globalThis.fetch,
  libraryService = null,
  allowPrivateUrls = false,
} = {}) {
  const cache = makeCache();

  async function fetchJson(url, { timeoutMs = 12000, ttlMs = CACHE_TTL_MS, cacheKey = null } = {}) {
    const key = cacheKey || url;
    const cached = cache.get(key);
    if (cached) return cached;

    await assertSafeRemoteUrl(url, { allowPrivate: allowPrivateUrls });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await fetchFn(url, {
        headers: {
          "User-Agent": USER_AGENT,
          "Accept": "application/json",
        },
        signal: ctrl.signal,
      });
      if (!resp.ok) {
        throw new Error(`Upstream HTTP ${resp.status} from ${new URL(url).hostname}`);
      }
      const totalHeader = Number(resp.headers?.get?.("x-wp-total") || 0) || null;
      const totalPagesHeader = Number(resp.headers?.get?.("x-wp-totalpages") || 0) || null;
      const data = await resp.json();
      const result = { data, totalHeader, totalPagesHeader };
      cache.set(key, result, ttlMs);
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  // -------------------------------------------------------------------------
  // 1. Dyson Logos (WordPress.com Public REST API)
  // -------------------------------------------------------------------------

  async function getDysonCategoryIds() {
    const cacheKey = "dyson:cats:v2";
    const cached = cache.get(cacheKey);
    if (cached) return cached;

    const { data } = await fetchJson(
      "https://public-api.wordpress.com/wp/v2/sites/dysonlogos.blog/categories?per_page=50&orderby=count&order=desc&_fields=id,name,slug,count",
      { ttlMs: LONG_CACHE_TTL_MS },
    );
    const bySlug = {};
    for (const c of Array.isArray(data) ? data : []) {
      const slug = String(c.slug || "").toLowerCase();
      bySlug[slug] = c.id;
    }
    const ids = {
      commercial: bySlug["commercial-maps"] || 75205030,
      maps: bySlug["maps"] || 1133,
      geomorph: bySlug["geomorph-mapping-challenge"] || 24673612,
      // Pure battlemap tags intersected with the Maps category so non-map blog posts are never returned
      tags: {
        dungeon: 29388,
        cavern: 667980,
        urban: 5409,
        ruins: 216055,
      },
    };
    cache.set(cacheKey, ids, LONG_CACHE_TTL_MS);
    return ids;
  }

  function extractDysonImages(html) {
    const content = String(html || "");
    // Prefer linked full-resolution battlemap files (<a href="...png|jpg|webp">) first
    const hrefUrls = [];
    const srcUrls = [];
    const hrefRe = /href="(https:\/\/[^"]+\.(?:png|jpe?g|webp)(?:\?[^"]*)?)"/gi;
    const srcRe = /src="(https:\/\/[^"]+\.(?:png|jpe?g|webp)(?:\?[^"]*)?)"/gi;
    let m;
    while ((m = hrefRe.exec(content))) hrefUrls.push(m[1]);
    while ((m = srcRe.exec(content))) srcUrls.push(m[1]);

    const filterValid = (list) => {
      const seen = new Set();
      const out = [];
      for (const raw of list) {
        const clean = raw.split("?")[0];
        const lower = clean.toLowerCase();
        if (seen.has(clean)) continue;
        if (
          lower.includes("header.") ||
          lower.includes("-header") ||
          lower.includes("patreon") ||
          lower.includes("gravatar") ||
          lower.includes("emoji") ||
          lower.includes("logo") ||
          lower.includes("banner") ||
          lower.includes("cover") ||
          lower.includes("ko-fi") ||
          lower.includes("drivethru")
        ) {
          continue;
        }
        seen.add(clean);
        out.push(clean);
      }
      return out;
    };

    const linkedCandidates = filterValid(hrefUrls);
    const candidates = linkedCandidates.length ? linkedCandidates : filterValid(srcUrls);
    if (!candidates.length) return null;

    // Prefer VTT-friendly player versions (nogrid / untagged) for tabletop projection
    const score = (u) => {
      const low = u.toLowerCase();
      let s = 0;
      if (low.includes("nogrid") || low.includes("no-grid") || low.includes("gridless")) s += 40;
      if (low.includes("untagged") || low.includes("unlabeled") || low.includes("vtt")) s += 30;
      if (low.endsWith(".png")) s += 12;
      if (low.endsWith(".jpg") || low.endsWith(".jpeg")) s += 8;
      if (low.includes("revised")) s += 5;
      return s;
    };
    candidates.sort((a, b) => score(b) - score(a));
    const bestDownload = candidates[0];
    // For thumbnail, use WordPress.com image proxy sizing (?w=480) for crisp fast tiles
    const thumbUrl = `${bestDownload}?w=480`;
    return { downloadUrl: bestDownload, thumbUrl, variants: candidates.slice(0, 4) };
  }

  async function browseDysonLogos({ query = "", subFilter = "commercial", page = 1, perPage = 24 } = {}) {
    const catIds = await getDysonCategoryIds();
    const params = new URLSearchParams({
      per_page: String(Math.min(36, Math.max(6, perPage))),
      page: String(Math.max(1, page)),
      _fields: "id,title,link,date,categories,content",
    });

    if (subFilter === "commercial") {
      params.set("categories", String(catIds.commercial));
    } else if (subFilter === "geomorph") {
      params.set("categories", String(catIds.geomorph));
    } else {
      // ALWAYS restrict to the Maps category so blog doodles, reviews, and non-map images never appear!
      params.set("categories", String(catIds.maps));
      if (catIds.tags?.[subFilter]) {
        params.set("tags", String(catIds.tags[subFilter]));
      }
    }
    if (query.trim()) params.set("search", query.trim());

    const url = `https://public-api.wordpress.com/wp/v2/sites/dysonlogos.blog/posts?${params.toString()}`;
    const { data, totalHeader, totalPagesHeader } = await fetchJson(url);

    const items = [];
    for (const post of Array.isArray(data) ? data : []) {
      const media = extractDysonImages(post?.content?.rendered);
      if (!media) continue;
      const title = decodeHtmlEntities(post?.title?.rendered || "Dyson Map");
      const isCommercial = Array.isArray(post.categories) && post.categories.includes(catIds.commercial);
      let effectiveCategory;
      if (subFilter === "urban") effectiveCategory = "town";
      else if (subFilter === "ruins") effectiveCategory = "ruins";
      else if (subFilter === "dungeon" || subFilter === "cavern" || subFilter === "geomorph") effectiveCategory = "dungeon";
      else {
        const inferred = inferCategoryFromMeta({ title, source: "dysonlogos" });
        effectiveCategory = inferred === "uncategorized" ? "dungeon" : inferred;
      }
      items.push({
        externalKey: `dysonlogos:${post.id}`,
        source: "dysonlogos",
        title,
        thumbUrl: media.thumbUrl,
        downloadUrl: media.downloadUrl,
        mediaType: "image",
        category: effectiveCategory,
        tags: normalizeTags([
          "dyson-logos",
          "hand-drawn",
          isCommercial ? "commercial-free" : "rpg",
          subFilter !== "all" && subFilter !== "commercial" ? subFilter : "",
        ]),
        author: "Dyson Logos",
        license: isCommercial
          ? "Free Commercial Use (Cartography by Dyson Logos)"
          : "Free Personal Use (Dyson Logos)",
        sourceUrl: post.link || "https://dysonlogos.blog",
        publishedAt: post.date || null,
      });
    }

    return {
      source: "dysonlogos",
      page: Math.max(1, page),
      total: totalHeader || items.length,
      hasMore: totalPagesHeader ? page < totalPagesHeader : items.length >= perPage,
      items,
    };
  }

  // -------------------------------------------------------------------------
  // 2. Dice Grimorium (WordPress REST API — Full-Color Fantasy Maps)
  // -------------------------------------------------------------------------

  function extractDiceGrimoriumMedia(html) {
    const content = String(html || "");
    const zipMatch = /href="(https:\/\/dicegrimorium\.com\/files\/[^"]+\.zip)"/i.exec(content);
    const imgUrls = [];
    const imgRe = /(?:src|href)="(https:\/\/dicegrimorium\.com\/wp-content\/uploads\/[^"]+\.(?:jpe?g|png|webp))"/gi;
    let m;
    while ((m = imgRe.exec(content))) {
      const u = m[1];
      if (!imgUrls.includes(u)) imgUrls.push(u);
    }
    // Prefer sized preview for thumb (faster) and largest/unresized for fallback download
    const sized = imgUrls.find(u => /-\d+x\d+\.(?:jpe?g|png|webp)$/i.test(u));
    const fullImg = imgUrls.find(u => !/-\d+x\d+\.(?:jpe?g|png|webp)$/i.test(u)) || imgUrls[0] || null;
    const thumbUrl = sized || fullImg;
    const downloadUrl = zipMatch?.[1] || fullImg;
    if (!thumbUrl || !downloadUrl) return null;
    return { thumbUrl, downloadUrl, isZip: Boolean(zipMatch?.[1]) };
  }

  async function browseDiceGrimorium({ query = "", subFilter = "all", page = 1, perPage = 24 } = {}) {
    const effectiveQ = query.trim() || (subFilter !== "all" ? subFilter : "");
    const params = new URLSearchParams({
      per_page: String(Math.min(30, Math.max(6, perPage))),
      page: String(Math.max(1, page)),
      _fields: "id,title,link,date,content",
    });
    if (effectiveQ) params.set("search", effectiveQ);

    const url = `https://dicegrimorium.com/wp-json/wp/v2/posts?${params.toString()}`;
    const { data, totalHeader, totalPagesHeader } = await fetchJson(url);

    const items = [];
    for (const post of Array.isArray(data) ? data : []) {
      const media = extractDiceGrimoriumMedia(post?.content?.rendered);
      if (!media) continue;
      const title = decodeHtmlEntities(post?.title?.rendered || "Fantasy Battlemap");
      items.push({
        externalKey: `dicegrimorium:${post.id}`,
        source: "dicegrimorium",
        title,
        thumbUrl: media.thumbUrl,
        downloadUrl: media.downloadUrl,
        mediaType: "image",
        category: inferCategoryFromMeta({ title, source: "dicegrimorium" }),
        tags: normalizeTags(["dice-grimorium", "fantasy", media.isZip ? "pack" : "map"]),
        author: "Dice Grimorium",
        license: "Free Personal Play (Dice Grimorium)",
        sourceUrl: post.link || "https://dicegrimorium.com",
        publishedAt: post.date || null,
        isZipPack: media.isZip,
      });
    }

    return {
      source: "dicegrimorium",
      page: Math.max(1, page),
      total: totalHeader || items.length,
      hasMore: totalPagesHeader ? page < totalPagesHeader : items.length >= perPage,
      items,
    };
  }

  // -------------------------------------------------------------------------
  // 5. Custom Catalogs (tt-beamer.map-catalog.v1 JSON OR Public GitHub Repo)
  // -------------------------------------------------------------------------

  async function browseCustomCatalog(catalog, { query = "", page = 1, perPage = 24 } = {}) {
    let rawItems = [];
    if (catalog.kind === "github") {
      const ghMatch = /github\.com\/([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)/i.exec(catalog.url);
      if (!ghMatch) throw new Error("Invalid GitHub repository URL.");
      const owner = ghMatch[1];
      const repo = ghMatch[2].replace(/\.git$/i, "");

      const { data: repoInfo } = await fetchJson(`https://api.github.com/repos/${owner}/${repo}`, {
        ttlMs: LONG_CACHE_TTL_MS,
      });
      const branch = repoInfo?.default_branch || "main";
      const licenseName = repoInfo?.license?.spdx_id && repoInfo.license.spdx_id !== "NOASSERTION"
        ? repoInfo.license.spdx_id
        : "Check repository license";

      const { data: treeData } = await fetchJson(
        `https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
        { ttlMs: LONG_CACHE_TTL_MS },
      );

      for (const node of Array.isArray(treeData?.tree) ? treeData.tree : []) {
        if (node.type !== "blob" || !node.path) continue;
        if (!/\.(png|jpe?g|webp|mp4|webm|mov)$/i.test(node.path)) continue;
        const low = node.path.toLowerCase();
        if (low.includes("screenshot") || low.includes("logo") || low.includes("banner") || low.includes("install")) continue;
        const encodedPath = node.path.split("/").map(encodeURIComponent).join("/");
        const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${encodeURIComponent(branch)}/${encodedPath}`;
        const isVideo = /\.(mp4|webm|mov)$/i.test(node.path);
        const title = cleanBattlemapTitle(path.posix.basename(node.path));
        const folderTags = node.path.split("/").slice(0, -1).filter(Boolean);
        rawItems.push({
          externalKey: `${catalog.id}:${node.path}`,
          source: catalog.id,
          title,
          thumbUrl: isVideo ? null : rawUrl,
          downloadUrl: rawUrl,
          mediaType: isVideo ? "video" : "image",
          category: inferCategoryFromMeta({ title, fileName: node.path, tags: folderTags, mediaType: isVideo ? "video" : "image", source: catalog.id }),
          tags: normalizeTags([repo, ...folderTags]),
          author: owner,
          license: licenseName,
          sourceUrl: `https://github.com/${owner}/${repo}/blob/${branch}/${encodedPath}`,
        });
      }
    } else {
      const { data } = await fetchJson(catalog.url, { ttlMs: CACHE_TTL_MS });
      const list = Array.isArray(data)
        ? data
        : (Array.isArray(data?.maps) ? data.maps : (Array.isArray(data?.items) ? data.items : []));
      const packAuthor = typeof data?.author === "string" ? data.author : catalog.name;
      const packLicense = typeof data?.license === "string" ? data.license : "Custom Catalog";
      for (let i = 0; i < list.length; i++) {
        const entry = list[i];
        if (!entry || typeof entry !== "object") continue;
        const dl = entry.downloadUrl || entry.url || entry.src;
        if (typeof dl !== "string" || !/^https?:\/\//i.test(dl)) continue;
        const isVideo = entry.mediaType === "video" || /\.(mp4|webm|mov)(\?|$)/i.test(dl);
        const title = String(entry.title || entry.name || `Map ${i + 1}`).trim().slice(0, 120);
        rawItems.push({
          externalKey: `${catalog.id}:${entry.id || i}`,
          source: catalog.id,
          title,
          thumbUrl: typeof entry.thumbUrl === "string" && /^https?:\/\//i.test(entry.thumbUrl) ? entry.thumbUrl : (isVideo ? null : dl),
          downloadUrl: dl,
          mediaType: isVideo ? "video" : "image",
          category: entry.category || inferCategoryFromMeta({ title, tags: entry.tags, mediaType: isVideo ? "video" : "image", source: catalog.id }),
          tags: normalizeTags(entry.tags),
          author: String(entry.author || packAuthor).slice(0, 100),
          license: String(entry.license || packLicense).slice(0, 100),
          sourceUrl: typeof entry.sourceUrl === "string" ? entry.sourceUrl : catalog.url,
        });
      }
    }

    const qTokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const filtered = qTokens.length
      ? rawItems.filter((item) => {
        const hay = `${item.title} ${item.category} ${(item.tags || []).join(" ")} ${item.author || ""}`.toLowerCase();
        return qTokens.every(tok => hay.includes(tok));
      })
      : rawItems;

    const start = (Math.max(1, page) - 1) * perPage;
    const slice = filtered.slice(start, start + perPage);
    return {
      source: catalog.id,
      page: Math.max(1, page),
      total: filtered.length,
      hasMore: start + perPage < filtered.length,
      items: slice,
    };
  }

  // -------------------------------------------------------------------------
  // Public Facade
  // -------------------------------------------------------------------------

  async function listSources() {
    const customCatalogs = libraryService ? await libraryService.getCustomCatalogs() : [];
    const customSources = customCatalogs.map(c => ({
      id: c.id,
      name: c.name,
      subtitle: c.kind === "github" ? `GitHub Repository · ${c.url.replace(/^https?:\/\/github\.com\//i, "")}` : `Custom JSON Catalog · ${c.url}`,
      licenseSummary: "Custom Source",
      kind: "custom",
      custom: true,
      url: c.url,
      subFilters: [],
    }));
    return {
      sources: [...BUILTIN_SOURCES, ...customSources],
      portals: EXTERNAL_PORTAL_LINKS,
    };
  }

  async function browse({ source = "dysonlogos", query = "", subFilter = "", page = 1, perPage = 24 } = {}) {
    let result;
    if (source === "dysonlogos") {
      result = await browseDysonLogos({ query, subFilter: subFilter || "commercial", page, perPage });
    } else if (source === "dicegrimorium") {
      result = await browseDiceGrimorium({ query, subFilter: subFilter || "all", page, perPage });
    } else {
      const customCatalogs = libraryService ? await libraryService.getCustomCatalogs() : [];
      const cat = customCatalogs.find(c => c.id === source);
      if (!cat) throw new Error(`Unknown online source '${source}'.`);
      result = await browseCustomCatalog(cat, { query, page, perPage });
    }

    // Annotate items that are already saved in the local Battlemap Library
    if (libraryService) {
      const lib = await libraryService.list();
      const installedKeys = new Set();
      for (const localItem of lib.items || []) {
        if (!localItem.externalKey) continue;
        installedKeys.add(localItem.externalKey);
        const colonIdx = localItem.externalKey.indexOf(":", localItem.externalKey.indexOf(":") + 1);
        if (colonIdx > 0) installedKeys.add(localItem.externalKey.slice(0, colonIdx));
      }
      result.items = result.items.map(it => ({
        ...it,
        installed: Boolean(it.externalKey && installedKeys.has(it.externalKey)),
      }));
    }

    return result;
  }

  async function downloadToLibrary(payload = {}) {
    if (!libraryService) throw new Error("Battlemap library service is not configured.");
    const source = String(payload.source || "url").trim();
    let downloadUrl = typeof payload.downloadUrl === "string" ? payload.downloadUrl.trim() : "";
    let filename = typeof payload.filename === "string" ? payload.filename.trim() : "";
    let zipEntryFilter = null;

    if (source === "dicegrimorium") {
      // For Dice Grimorium ZIP packs, prefer map JPG/PNG/WEBP files (skip any tiny logos/text)
      zipEntryFilter = (entry) => /\.(?:jpe?g|png|webp)$/i.test(entry.baseName) && entry.data.length >= 25_000;
    }

    if (!downloadUrl) {
      throw new Error("Missing download URL.");
    }

    return libraryService.importFromUrl(downloadUrl, {
      filename: filename || undefined,
      title: payload.title || undefined,
      category: payload.category || undefined,
      tags: payload.tags || [],
      source,
      author: payload.author || undefined,
      license: payload.license || undefined,
      sourceUrl: payload.sourceUrl || downloadUrl,
      externalKey: payload.externalKey || undefined,
      force: payload.force === true,
      zipEntryFilter,
    });
  }

  return {
    listSources,
    browse,
    downloadToLibrary,
  };
}
