// Online Battlemap Source Adapters for TableTop Beamer.
// Connects cleanly (no API keys required; optional Reddit OAuth2 supported) to:
//   - Dyson Logos (WordPress.com Public REST API — 2,200+ hand-drawn RPG battlemaps, 746+ commercial-free)
//   - Dice Grimorium (WordPress REST API — 390+ full-color fantasy battlemaps + Public.zip downloads)
//   - Reddit Battlemaps (Arctic Shift Public Archive API / optional Reddit OAuth2 — r/battlemaps, r/dndmaps,
//     r/FantasyMaps, r/Star_Wars_Maps, r/dungeondraft + animated video posts)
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
    mediaTypes: ["image"],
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
    mediaTypes: ["image"],
    subFilters: [
      { id: "all", label: "All Fantasy Maps" },
      { id: "forest", label: "Forest & Wilds" },
      { id: "dungeon", label: "Dungeon & Cave" },
      { id: "snow", label: "Snow & Ice" },
      { id: "town", label: "Town & Tavern" },
    ],
  }),
  Object.freeze({
    id: "reddit",
    name: "Reddit Battlemaps",
    subtitle: "Community posts from r/battlemaps, r/dndmaps, r/FantasyMaps & animated videos",
    licenseSummary: "Creator Rights · Personal Play",
    kind: "community",
    mediaTypes: ["image", "video"],
    subFilters: [
      { id: "all", label: "All Subreddits" },
      { id: "battlemaps", label: "r/battlemaps" },
      { id: "dndmaps", label: "r/dndmaps" },
      { id: "FantasyMaps", label: "r/FantasyMaps" },
      { id: "Star_Wars_Maps", label: "r/Star_Wars_Maps" },
      { id: "dungeondraft", label: "r/dungeondraft" },
      { id: "animated", label: "Animated / Video" },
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
  redditClientId = process.env.TT_BEAMER_REDDIT_CLIENT_ID || "",
  redditClientSecret = process.env.TT_BEAMER_REDDIT_CLIENT_SECRET || "",
} = {}) {
  const cache = makeCache();
  let redditOAuthToken = { token: "", expiresAt: 0 };

  async function fetchJson(url, { timeoutMs = 12000, ttlMs = CACHE_TTL_MS, cacheKey = null, headers = null } = {}) {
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
          ...(headers || {}),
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
  // 3. Reddit Battlemaps (Arctic Shift Public Archive API + optional Reddit OAuth2)
  // -------------------------------------------------------------------------

  const REDDIT_ALLOWED_SUBS = new Set([
    "battlemaps",
    "dndmaps",
    "FantasyMaps",
    "Star_Wars_Maps",
    "dungeondraft",
    "AnimatedBattlemaps",
  ]);

  function cleanRedditUrl(raw) {
    if (typeof raw !== "string") return "";
    const decoded = decodeHtmlEntities(raw.trim());
    return /^https?:\/\//i.test(decoded) ? decoded : "";
  }

  function pickRedditThumb(post) {
    const resolutions = post?.preview?.images?.[0]?.resolutions;
    if (Array.isArray(resolutions) && resolutions.length) {
      const preferred = resolutions.find(r => Number(r?.width) >= 320 && Number(r?.width) <= 960)
        || resolutions[resolutions.length - 1];
      const u = cleanRedditUrl(preferred?.url);
      if (u) return u;
    }
    const src = cleanRedditUrl(post?.preview?.images?.[0]?.source?.url);
    if (src) return src;
    const thumb = cleanRedditUrl(post?.thumbnail);
    if (thumb && !/\/(?:self|default|nsfw|spoiler|image)$/i.test(thumb)) return thumb;
    return null;
  }

  function extractRedditMedia(post) {
    if (!post || typeof post !== "object") return null;
    if (post.removed_by_category || post.selftext === "[removed]" && !post.url) return null;

    const thumb = pickRedditThumb(post);
    const directUrl = cleanRedditUrl(post.url_overridden_by_dest || post.url);

    // 1. Native Reddit Video (v.redd.it MP4) or Reddit Video Preview
    const rv = post.media?.reddit_video
      || post.secure_media?.reddit_video
      || post.crosspost_parent_list?.[0]?.media?.reddit_video
      || post.preview?.reddit_video_preview;
    if (rv && (rv.fallback_url || rv.scrubber_media_url)) {
      const dl = cleanRedditUrl(rv.fallback_url || rv.scrubber_media_url);
      if (dl) {
        return { mediaType: "video", downloadUrl: dl, thumbUrl: thumb };
      }
    }

    // 2. Animated GIF converted to MP4 by Reddit preview pipeline
    const mp4Variant = cleanRedditUrl(post.preview?.images?.[0]?.variants?.mp4?.source?.url);
    if (mp4Variant) {
      return { mediaType: "video", downloadUrl: mp4Variant, thumbUrl: thumb };
    }

    // 3. Direct MP4 / WEBM video links
    if (directUrl && /\.(?:mp4|webm|mov)(?:\?|$)/i.test(directUrl)) {
      return { mediaType: "video", downloadUrl: directUrl, thumbUrl: thumb };
    }

    // 4. Direct full-res image URL (i.redd.it / i.imgur.com / direct PNG/JPG/WEBP)
    if (directUrl && /\.(?:png|jpe?g|webp)(?:\?|$)/i.test(directUrl)) {
      return { mediaType: "image", downloadUrl: directUrl, thumbUrl: thumb || directUrl };
    }

    // 5. Reddit Gallery posts (extract first valid full-resolution map or MP4 frame)
    if (post.is_gallery && post.media_metadata && typeof post.media_metadata === "object") {
      const order = Array.isArray(post.gallery_data?.items)
        ? post.gallery_data.items.map(it => it?.media_id).filter(Boolean)
        : Object.keys(post.media_metadata);
      for (const mediaId of order) {
        const entry = post.media_metadata[mediaId];
        if (!entry || entry.status === "failed") continue;
        const previews = Array.isArray(entry.p) ? entry.p : [];
        const galleryThumb = cleanRedditUrl(
          (previews.find(p => Number(p?.x) >= 320 && Number(p?.x) <= 960) || previews[previews.length - 1])?.u
          || entry.s?.u,
        ) || thumb;

        if (entry.s?.mp4) {
          const mp4Url = cleanRedditUrl(entry.s.mp4);
          if (mp4Url) return { mediaType: "video", downloadUrl: mp4Url, thumbUrl: galleryThumb };
        }
        const mime = String(entry.m || "").toLowerCase();
        const ext = mime === "image/png" ? "png" : (mime === "image/webp" ? "webp" : (mime === "image/jpeg" || mime === "image/jpg" ? "jpg" : ""));
        if (ext && /^[a-zA-Z0-9_-]+$/.test(String(mediaId))) {
          const fullUrl = `https://i.redd.it/${mediaId}.${ext}`;
          return { mediaType: "image", downloadUrl: fullUrl, thumbUrl: galleryThumb || fullUrl };
        }
        const fallbackU = cleanRedditUrl(entry.s?.u);
        if (fallbackU) {
          return { mediaType: "image", downloadUrl: fallbackU, thumbUrl: galleryThumb || fallbackU };
        }
      }
    }

    // 6. Fallback preview source when Reddit classified the post as an image
    if (post.post_hint === "image") {
      const src = cleanRedditUrl(post.preview?.images?.[0]?.source?.url);
      if (src) return { mediaType: "image", downloadUrl: src, thumbUrl: thumb || src };
    }

    return null;
  }

  function normalizeRedditPost(post, fallbackSub = "battlemaps") {
    const media = extractRedditMedia(post);
    if (!media) return null;
    const sub = String(post.subreddit || fallbackSub || "battlemaps").trim();
    const rawTitle = decodeHtmlEntities(post.title || "Reddit Battlemap");
    const title = rawTitle.slice(0, 120);
    const authorName = post.author && post.author !== "[deleted]" ? `u/${post.author}` : `r/${sub}`;
    const permalink = typeof post.permalink === "string" && post.permalink.startsWith("/")
      ? `https://www.reddit.com${post.permalink}`
      : `https://www.reddit.com/r/${encodeURIComponent(sub)}/comments/${encodeURIComponent(String(post.id || ""))}`;
    const flair = typeof post.link_flair_text === "string" ? post.link_flair_text.trim() : "";
    const isSciFiSub = sub.toLowerCase() === "star_wars_maps";
    const inferred = isSciFiSub
      ? "scifi"
      : inferCategoryFromMeta({
        title,
        tags: [sub, flair, media.mediaType === "video" ? "animated" : ""].filter(Boolean),
        mediaType: media.mediaType,
        source: "reddit",
      });
    const publishedAt = Number.isFinite(Number(post.created_utc)) && Number(post.created_utc) > 0
      ? new Date(Number(post.created_utc) * 1000).toISOString()
      : null;

    return {
      externalKey: `reddit:${post.id || Buffer.from(media.downloadUrl).toString("base64url").slice(0, 16)}`,
      source: "reddit",
      title,
      thumbUrl: media.thumbUrl,
      downloadUrl: media.downloadUrl,
      mediaType: media.mediaType,
      category: inferred,
      tags: normalizeTags(["reddit", `r/${sub}`, flair, media.mediaType === "video" ? "animated" : ""]),
      author: authorName,
      license: `r/${sub} · Creator Rights (Personal Play)`,
      sourceUrl: permalink,
      publishedAt,
      createdUtc: Number(post.created_utc) || 0,
    };
  }

  async function getRedditOAuthAccessToken() {
    if (!redditClientId || !redditClientSecret) return null;
    if (redditOAuthToken.token && Date.now() < redditOAuthToken.expiresAt - 30_000) {
      return redditOAuthToken.token;
    }
    const auth = Buffer.from(`${redditClientId}:${redditClientSecret}`).toString("base64");
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    try {
      const resp = await fetchFn("https://www.reddit.com/api/v1/access_token", {
        method: "POST",
        headers: {
          "Authorization": `Basic ${auth}`,
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": USER_AGENT,
        },
        body: "grant_type=client_credentials",
        signal: ctrl.signal,
      });
      if (!resp.ok) return null;
      const body = await resp.json().catch(() => null);
      if (!body?.access_token) return null;
      redditOAuthToken = {
        token: body.access_token,
        expiresAt: Date.now() + Math.max(60, Number(body.expires_in) || 3600) * 1000,
      };
      return redditOAuthToken.token;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchRedditPostsFromSubreddit(sub, { query = "", limit = 40 } = {}) {
    const safeSub = REDDIT_ALLOWED_SUBS.has(sub) ? sub : "battlemaps";
    const safeLimit = Math.min(45, Math.max(15, Number(limit) || 40));

    // Optional path 1: Official Reddit OAuth2 API when operator configured client credentials
    const oauthToken = await getRedditOAuthAccessToken();
    if (oauthToken) {
      const params = new URLSearchParams({ limit: String(Math.min(80, safeLimit * 2)), raw_json: "1" });
      let oauthUrl;
      if (query.trim()) {
        params.set("q", query.trim());
        params.set("restrict_sr", "1");
        params.set("sort", "relevance");
        oauthUrl = `https://oauth.reddit.com/r/${encodeURIComponent(safeSub)}/search.json?${params.toString()}`;
      } else {
        oauthUrl = `https://oauth.reddit.com/r/${encodeURIComponent(safeSub)}/hot.json?${params.toString()}`;
      }
      try {
        const { data } = await fetchJson(oauthUrl, {
          headers: { Authorization: `Bearer ${oauthToken}` },
          ttlMs: CACHE_TTL_MS,
          cacheKey: `reddit-oauth:${safeSub}:${query.trim().toLowerCase()}:${safeLimit}`,
        });
        const children = Array.isArray(data?.data?.children) ? data.data.children : [];
        return children.map(ch => ch?.data).filter(Boolean);
      } catch {
        /* fall back cleanly to public Reddit archive APIs */
      }
    }

    // Default zero-config path 2: Arctic Shift Public Archive API (keep limit <= 40 so queries stay fast & reliable)
    if (query.trim()) {
      const qParams = new URLSearchParams({
        subreddit: safeSub,
        title: query.trim(),
        limit: String(Math.min(35, safeLimit)),
        sort: "desc",
      });
      try {
        const { data } = await fetchJson(`https://arctic-shift.photon-reddit.com/api/posts/search?${qParams.toString()}`, {
          timeoutMs: 8000,
          ttlMs: CACHE_TTL_MS,
        });
        const rows = Array.isArray(data?.data) ? data.data : [];
        if (rows.length > 0) return rows;
      } catch {
        /* title search can time out on Arctic Shift -> try recent listing + local filter / PullPush fallback */
      }
    }

    const baseParams = new URLSearchParams({
      subreddit: safeSub,
      limit: String(safeLimit),
      sort: "desc",
    });
    const baseUrl = `https://arctic-shift.photon-reddit.com/api/posts/search?${baseParams.toString()}`;
    let lastError = null;
    try {
      const { data } = await fetchJson(baseUrl, { timeoutMs: 10_000, ttlMs: CACHE_TTL_MS });
      const rows = Array.isArray(data?.data) ? data.data : [];
      if (rows.length > 0) return rows;
    } catch (err) {
      lastError = err;
    }

    // Automatic resilient fallback 3: PullPush Public Reddit Archive API (handles Arctic Shift transient 422 timeouts!)
    try {
      const ppParams = new URLSearchParams({
        subreddit: safeSub,
        size: String(safeLimit),
        sort: "desc",
      });
      if (query.trim()) ppParams.set("q", query.trim());
      const ppUrl = `https://api.pullpush.io/reddit/search/submission/?${ppParams.toString()}`;
      const { data } = await fetchJson(ppUrl, { timeoutMs: 10_000, ttlMs: CACHE_TTL_MS });
      const rows = Array.isArray(data?.data) ? data.data : [];
      if (rows.length > 0) return rows;
    } catch (ppErr) {
      if (!lastError) lastError = ppErr;
    }

    if (lastError) throw lastError;
    return [];
  }

  async function browseReddit({ query = "", subFilter = "battlemaps", mediaType = "all", page = 1, perPage = 24 } = {}) {
    const wantVideoMode = subFilter === "animated" || mediaType === "video";
    let rawPosts = [];

    if (subFilter === "animated") {
      // Aggregate video-friendly tabletop map subreddits sequentially (cached!)
      for (const sub of ["dungeondraft", "AnimatedBattlemaps", "battlemaps"]) {
        try {
          const rows = await fetchRedditPostsFromSubreddit(sub, { query, limit: 40 });
          rawPosts.push(...rows.map(p => ({ ...p, subreddit: p.subreddit || sub })));
        } catch { /* keep partial results from healthy subs */ }
      }
    } else if (!subFilter || subFilter === "all") {
      const subs = mediaType === "video"
        ? ["dungeondraft", "AnimatedBattlemaps", "battlemaps"]
        : ["battlemaps", "dndmaps", "FantasyMaps"];
      for (const sub of subs) {
        try {
          const rows = await fetchRedditPostsFromSubreddit(sub, { query, limit: 35 });
          rawPosts.push(...rows.map(p => ({ ...p, subreddit: p.subreddit || sub })));
        } catch { /* keep partial results from healthy subs */ }
      }
    } else {
      const targetSub = REDDIT_ALLOWED_SUBS.has(subFilter) ? subFilter : "battlemaps";
      rawPosts = await fetchRedditPostsFromSubreddit(targetSub, { query, limit: 40 });
      // If user explicitly filtered to Video inside an image-heavy sub like r/battlemaps and got 0 videos,
      // supplement with cached r/dungeondraft video posts so Video discovery returns real animated maps!
      if (mediaType === "video" && targetSub !== "dungeondraft") {
        const hasAnyVid = rawPosts.some(p => extractRedditMedia(p)?.mediaType === "video");
        if (!hasAnyVid) {
          try {
            const extra = await fetchRedditPostsFromSubreddit("dungeondraft", { query, limit: 40 });
            rawPosts = [...rawPosts, ...extra];
          } catch { /* ignore */ }
        }
      }
    }

    const seenKeys = new Set();
    let items = [];
    for (const post of rawPosts) {
      const norm = normalizeRedditPost(post, subFilter === "animated" ? "dungeondraft" : subFilter);
      if (!norm || seenKeys.has(norm.externalKey)) continue;
      seenKeys.add(norm.externalKey);
      items.push(norm);
    }

    // Apply local query tokens cleanly (handles fallback when upstream search wasn't used)
    const qTokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (qTokens.length) {
      items = items.filter(it => {
        const hay = `${it.title} ${it.author || ""} ${(it.tags || []).join(" ")}`.toLowerCase();
        return qTokens.every(tok => hay.includes(tok));
      });
    }

    // Filter by requested media type ("animated" subFilter forces video unless user explicitly chose images)
    const effectiveMediaType = mediaType === "image"
      ? "image"
      : (wantVideoMode ? "video" : "all");
    if (effectiveMediaType !== "all") {
      items = items.filter(it => it.mediaType === effectiveMediaType);
    }

    items.sort((a, b) => (b.createdUtc || 0) - (a.createdUtc || 0));

    const start = (Math.max(1, page) - 1) * perPage;
    const slice = items.slice(start, start + perPage);
    return {
      source: "reddit",
      page: Math.max(1, page),
      total: items.length,
      hasMore: start + perPage < items.length,
      items: slice,
    };
  }

  // -------------------------------------------------------------------------
  // 4. Custom Catalogs (tt-beamer.map-catalog.v1 JSON OR Public GitHub Repo)
  // -------------------------------------------------------------------------

  async function browseCustomCatalog(catalog, { query = "", mediaType = "all", page = 1, perPage = 24 } = {}) {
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
    let filtered = qTokens.length
      ? rawItems.filter((item) => {
        const hay = `${item.title} ${item.category} ${(item.tags || []).join(" ")} ${item.author || ""}`.toLowerCase();
        return qTokens.every(tok => hay.includes(tok));
      })
      : rawItems;
    if (mediaType === "image" || mediaType === "video") {
      filtered = filtered.filter(item => item.mediaType === mediaType);
    }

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

  async function browse({ source = "dysonlogos", query = "", subFilter = "", mediaType = "all", page = 1, perPage = 24 } = {}) {
    const cleanMediaType = mediaType === "image" || mediaType === "video" ? mediaType : "all";
    let result;
    if (source === "dysonlogos") {
      if (cleanMediaType === "video") {
        result = { source: "dysonlogos", page: Math.max(1, page), total: 0, hasMore: false, items: [] };
      } else {
        result = await browseDysonLogos({ query, subFilter: subFilter || "commercial", page, perPage });
      }
    } else if (source === "dicegrimorium") {
      if (cleanMediaType === "video") {
        result = { source: "dicegrimorium", page: Math.max(1, page), total: 0, hasMore: false, items: [] };
      } else {
        result = await browseDiceGrimorium({ query, subFilter: subFilter || "all", page, perPage });
      }
    } else if (source === "reddit") {
      result = await browseReddit({ query, subFilter: subFilter || "battlemaps", mediaType: cleanMediaType, page, perPage });
    } else {
      const customCatalogs = libraryService ? await libraryService.getCustomCatalogs() : [];
      const cat = customCatalogs.find(c => c.id === source);
      if (!cat) throw new Error(`Unknown online source '${source}'.`);
      result = await browseCustomCatalog(cat, { query, mediaType: cleanMediaType, page, perPage });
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
